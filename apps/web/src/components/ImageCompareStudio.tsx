import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  Download,
  Layers,
  Loader2,
  Sliders,
  Sparkles,
} from 'lucide-react';
import { recomposeImageBackdrop, runImagePipeline } from '../engine';
import { formatBytes, triggerBlobDownload } from '../hooks/useStudioState';
import type { BackdropMode, ImagePipelineOutput } from '../types/alkyvo';
import { ExecutionTargetBadge, LatencyPill } from './ExecutionBadge';

export type BackdropPresetId = 'transparent' | 'obsidian' | 'white' | 'cyber';

interface BackdropPreset {
  id: BackdropPresetId;
  label: string;
  mode: BackdropMode;
  solidColor: [number, number, number, number];
  gradientEndColor: [number, number, number, number];
  swatchClass: string;
}

const BACKDROP_PRESETS: BackdropPreset[] = [
  {
    id: 'transparent',
    label: 'Transparent',
    mode: 'transparent',
    solidColor: [15, 23, 42, 255],
    gradientEndColor: [56, 189, 248, 255],
    swatchClass: 'bg-alpha-checkerboard border-white/25',
  },
  {
    id: 'obsidian',
    label: 'Obsidian (#0F172A)',
    mode: 'solid',
    solidColor: [15, 23, 42, 255],
    gradientEndColor: [15, 23, 42, 255],
    swatchClass: 'bg-[#0F172A] border-slate-500/50',
  },
  {
    id: 'white',
    label: 'Pure White (#FFFFFF)',
    mode: 'solid',
    solidColor: [255, 255, 255, 255],
    gradientEndColor: [255, 255, 255, 255],
    swatchClass: 'bg-white border-white/60',
  },
  {
    id: 'cyber',
    label: 'Cyber Gradient',
    mode: 'gradient',
    solidColor: [15, 23, 42, 255],
    gradientEndColor: [56, 189, 248, 255],
    swatchClass: 'bg-gradient-to-br from-[#0F172A] via-cyan-700 to-[#38BDF8] border-cyan-400/50',
  },
];

interface ImageCompareStudioProps {
  fileName: string;
  originalSource: File | Blob | Uint8Array;
  output: ImagePipelineOutput;
  onOutputUpdated?: (updated: ImagePipelineOutput) => void;
}

export const ImageCompareStudio: React.FC<ImageCompareStudioProps> = ({
  fileName,
  originalSource,
  output,
  onOutputUpdated,
}) => {
  const [currentOutput, setCurrentOutput] = useState<ImagePipelineOutput>(output);
  const [splitPct, setSplitPct] = useState(50);
  const [isDragging, setIsDragging] = useState(false);

  const [presetId, setPresetId] = useState<BackdropPresetId>('transparent');
  const [featherRadius, setFeatherRadius] = useState<number>(1);
  const [contrast, setContrast] = useState<number>(0);
  const [outputFormat, setOutputFormat] = useState<'png' | 'webp'>(
    output.output_mime.includes('webp') ? 'webp' : 'png',
  );
  const [recomposing, setRecomposing] = useState(false);
  const [recomposeLatencyMs, setRecomposeLatencyMs] = useState<number | null>(null);
  const [recomposeError, setRecomposeError] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const latestReqRef = useRef(0);

  // Sync when switching to a different batch item
  useEffect(() => {
    setCurrentOutput(output);
    setOutputFormat(output.output_mime.includes('webp') ? 'webp' : 'png');
    setRecomposeLatencyMs(null);
    setRecomposeError(null);
  }, [output]);

  // Create safe Object URL for original source
  const originalUrl = useMemo(() => {
    let blob: Blob;
    if (originalSource instanceof Uint8Array) {
      const copy = new Uint8Array(originalSource.byteLength);
      copy.set(originalSource);
      blob = new Blob([copy.buffer], { type: 'image/png' });
    } else {
      blob = originalSource;
    }
    return URL.createObjectURL(blob);
  }, [originalSource]);

  useEffect(() => {
    return () => URL.revokeObjectURL(originalUrl);
  }, [originalUrl]);

  // Create safe Object URL for current processed output
  const outputUrl = useMemo(() => {
    const copy = new Uint8Array(currentOutput.output_bytes.byteLength);
    copy.set(currentOutput.output_bytes);
    const blob = new Blob([copy.buffer], { type: currentOutput.output_mime || 'image/png' });
    return URL.createObjectURL(blob);
  }, [currentOutput.output_bytes, currentOutput.output_mime]);

  useEffect(() => {
    return () => URL.revokeObjectURL(outputUrl);
  }, [outputUrl]);

  const updateSplitFromClientX = useCallback((clientX: number) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const rawPct = ((clientX - rect.left) / rect.width) * 100;
    setSplitPct(Math.max(2, Math.min(98, rawPct)));
  }, []);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    setIsDragging(true);
    updateSplitFromClientX(e.clientX);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDragging) return;
    updateSplitFromClientX(e.clientX);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isDragging) {
      setIsDragging(false);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
    }
  };

  const applyStudioTransform = useCallback(
    async (
      nextPresetId: BackdropPresetId,
      nextFeather: number,
      nextContrast: number,
      nextFormat: 'png' | 'webp',
    ) => {
      const preset =
        BACKDROP_PRESETS.find((p) => p.id === nextPresetId) ?? BACKDROP_PRESETS[0];
      const reqSeq = ++latestReqRef.current;
      setRecomposing(true);
      setRecomposeError(null);
      const t0 = performance.now();

      try {
        let updated: ImagePipelineOutput;
        if (
          currentOutput.mask_alpha &&
          currentOutput.mask_width &&
          currentOutput.mask_height
        ) {
          updated = await recomposeImageBackdrop({
            original: originalSource,
            mask_alpha: currentOutput.mask_alpha,
            mask_width: currentOutput.mask_width,
            mask_height: currentOutput.mask_height,
            blake3_hash: currentOutput.blake3_hash,
            options: {
              backdrop_mode: preset.mode,
              solid_color: preset.solidColor,
              gradient_end_color: preset.gradientEndColor,
              feather_radius: nextFeather,
              contrast: nextContrast,
              output_format: nextFormat,
              use_ai_cutout: false,
            },
          });
        } else {
          // Re-transform current output bytes via Rust Wasm when raw mask_alpha wasn't attached (e.g. Cloud artifact)
          updated = await runImagePipeline(currentOutput.output_bytes, {
            routing_policy: 'ForceLocal',
            backdrop_mode: preset.mode,
            solid_color: preset.solidColor,
            gradient_end_color: preset.gradientEndColor,
            feather_radius: nextFeather,
            contrast: nextContrast,
            output_format: nextFormat,
            use_ai_cutout: false,
            bypass_cache: true,
          });
        }

        if (reqSeq !== latestReqRef.current) return;
        const measuredMs = Math.max(1, Math.round(performance.now() - t0));
        setRecomposeLatencyMs(updated.elapsed_ms > 0 ? updated.elapsed_ms : measuredMs);
        setCurrentOutput(updated);
        onOutputUpdated?.(updated);
      } catch (err) {
        if (reqSeq !== latestReqRef.current) return;
        setRecomposeError(err instanceof Error ? err.message : String(err));
      } finally {
        if (reqSeq === latestReqRef.current) {
          setRecomposing(false);
        }
      }
    },
    [currentOutput, onOutputUpdated, originalSource],
  );

  const handleSelectBackdrop = (id: BackdropPresetId) => {
    setPresetId(id);
    void applyStudioTransform(id, featherRadius, contrast, outputFormat);
  };

  const handleFeatherChange = (val: number) => {
    setFeatherRadius(val);
    void applyStudioTransform(presetId, val, contrast, outputFormat);
  };

  const handleContrastCommit = (val: number) => {
    setContrast(val);
    void applyStudioTransform(presetId, featherRadius, val, outputFormat);
  };

  const handleFormatSwitch = (fmt: 'png' | 'webp') => {
    setOutputFormat(fmt);
    void applyStudioTransform(presetId, featherRadius, contrast, fmt);
  };

  const handleDownload = () => {
    const baseName = fileName.replace(/\.[^.]+$/, '') || 'alkyvo-cutout';
    const ext = currentOutput.output_mime.includes('webp') ? 'webp' : 'png';
    triggerBlobDownload(
      currentOutput.output_bytes,
      `${baseName}_alkyvo.${ext}`,
      currentOutput.output_mime,
    );
  };

  return (
    <div
      data-testid="image-compare-studio"
      className="studio-panel animate-fade-in overflow-hidden rounded-2xl"
    >
      {/* Top Studio Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] bg-[#0B0F17] px-4 py-3 sm:px-5">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-xs font-semibold text-white">{fileName}</span>
          <ExecutionTargetBadge target={currentOutput.target} />
          <LatencyPill
            ms={recomposeLatencyMs ?? currentOutput.elapsed_ms}
            cached={currentOutput.cached && recomposeLatencyMs === null}
            prefix={recomposeLatencyMs !== null ? 'Recompose' : undefined}
          />
          <span className="rounded border border-white/10 bg-white/[0.03] px-2 py-0.5 font-mono text-[11px] text-slate-400">
            {currentOutput.output_width}×{currentOutput.output_height} ·{' '}
            {formatBytes(currentOutput.output_bytes.byteLength)}
          </span>
          <span className="hidden font-mono text-[10px] text-slate-500 xl:inline">
            BLAKE3 {currentOutput.blake3_hash.slice(0, 12)}…
          </span>
        </div>

        <button
          type="button"
          data-testid="download-image-output"
          onClick={handleDownload}
          className="inline-flex items-center gap-2 rounded-lg bg-gradient-to-r from-cyan-500 to-sky-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 shadow-[0_0_20px_-5px_rgba(34,211,238,0.65)] transition-all hover:brightness-110"
        >
          <Download className="h-3.5 w-3.5" />
          <span>Télécharger .{outputFormat.toUpperCase()}</span>
        </button>
      </div>

      {/* Interactive Before / After Split Viewport */}
      <div className="relative bg-alpha-checkerboard p-4 sm:p-6">
        <div
          ref={stageRef}
          data-testid="before-after-slider-stage"
          role="slider"
          tabIndex={0}
          aria-label="Comparateur Avant / Après détourage IA"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(splitPct)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') setSplitPct((p) => Math.max(2, p - 4));
            if (e.key === 'ArrowRight') setSplitPct((p) => Math.min(98, p + 4));
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          className="relative mx-auto flex h-[360px] max-w-4xl cursor-ew-resize select-none items-center justify-center overflow-hidden rounded-xl border border-white/[0.1] shadow-2xl sm:h-[430px]"
          style={{ touchAction: 'none' }}
        >
          {/* AFTER Layer (Processed Cutout + Rust Wasm Backdrop) */}
          <img
            src={outputUrl}
            alt="Après détourage IA et recomposition Rust Wasm"
            draggable={false}
            className="pointer-events-none h-full w-full object-contain"
          />

          {/* BEFORE Layer (Original Image clipped to splitPct%) */}
          <div
            className="pointer-events-none absolute inset-0 bg-[#0B0E16]"
            style={{
              clipPath: `inset(0 ${100 - splitPct}% 0 0)`,
            }}
          >
            <img
              src={originalUrl}
              alt="Image originale avant traitement"
              draggable={false}
              className="h-full w-full object-contain"
            />
          </div>

          {/* Corner Tags */}
          <div className="pointer-events-none absolute left-3 top-3 rounded-md border border-white/15 bg-black/65 px-2.5 py-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-slate-200 backdrop-blur-md">
            Original
          </div>
          <div className="pointer-events-none absolute right-3 top-3 inline-flex items-center gap-1.5 rounded-md border border-cyan-400/35 bg-[#070B12]/80 px-2.5 py-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-cyan-200 backdrop-blur-md">
            <Sparkles className="h-3 w-3 text-cyan-400" />
            <span>AI Cutout · Rust Wasm</span>
          </div>

          {/* Vertical Split Handle */}
          <div
            className="pointer-events-none absolute inset-y-0 z-10 w-[2px] bg-cyan-400 shadow-[0_0_16px_rgba(34,211,238,0.9)]"
            style={{ left: `${splitPct}%` }}
          >
            <div className="absolute left-1/2 top-1/2 flex h-9 w-9 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-cyan-300/70 bg-[#0D111A]/95 text-cyan-300 shadow-[0_0_24px_rgba(34,211,238,0.7)]">
              <ArrowLeftRight className="h-4 w-4" />
            </div>
          </div>

          {/* Live Recomposition Spinner Pill */}
          {recomposing ? (
            <div className="pointer-events-none absolute bottom-3 right-3 inline-flex items-center gap-1.5 rounded-full border border-cyan-400/30 bg-[#090D16]/90 px-3 py-1 font-mono text-[11px] text-cyan-200">
              <Loader2 className="h-3 w-3 animate-spin text-cyan-400" />
              <span>Rust Wasm SIMD…</span>
            </div>
          ) : null}
        </div>
      </div>

      {/* Instant < 15 ms Rust Wasm Backdrop & Transform Toolbar */}
      <div className="border-t border-white/[0.08] bg-[#0B0F17] px-4 py-3.5 sm:px-5">
        <div className="flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between">
          {/* Backdrop Presets */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="mr-1 inline-flex items-center gap-1.5 text-xs font-medium text-slate-400">
              <Layers className="h-3.5 w-3.5 text-cyan-400" />
              Fond Studio :
            </span>
            {BACKDROP_PRESETS.map((preset) => {
              const active = presetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`backdrop-preset-${preset.id}`}
                  onClick={() => handleSelectBackdrop(preset.id)}
                  className={`inline-flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-all ${
                    active
                      ? 'border-cyan-400/50 bg-cyan-500/14 text-white shadow-[0_0_15px_-5px_rgba(34,211,238,0.5)]'
                      : 'border-white/[0.08] bg-white/[0.03] text-slate-300 hover:border-white/20 hover:bg-white/[0.06]'
                  }`}
                >
                  <span className={`h-3.5 w-3.5 rounded-full border ${preset.swatchClass}`} />
                  <span>{preset.label}</span>
                </button>
              );
            })}
          </div>

          {/* Feather, Contrast & Output Format */}
          <div className="flex flex-wrap items-center gap-4">
            {/* Feather Radius 0..4 */}
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1 text-xs text-slate-400">
                <Sliders className="h-3.5 w-3.5 text-slate-400" />
                Contour :
              </span>
              <div className="flex rounded-lg border border-white/[0.08] bg-[#07090E] p-0.5">
                {[0, 1, 2, 3, 4].map((r) => (
                  <button
                    key={r}
                    type="button"
                    onClick={() => handleFeatherChange(r)}
                    className={`rounded-md px-2 py-0.5 font-mono text-[11px] transition-colors ${
                      featherRadius === r
                        ? 'bg-cyan-500/20 text-cyan-200'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {r}px
                  </button>
                ))}
              </div>
            </div>

            {/* Contrast Slider */}
            <label className="flex items-center gap-2 text-xs text-slate-400">
              <span>Contraste</span>
              <input
                type="range"
                min={-25}
                max={35}
                step={5}
                value={contrast}
                onChange={(e) => handleContrastCommit(Number(e.target.value))}
                className="h-1.5 w-24 cursor-pointer accent-cyan-400"
              />
              <span className="w-8 font-mono text-[11px] text-slate-300">
                {contrast > 0 ? `+${contrast}` : contrast}
              </span>
            </label>

            {/* Format Selector PNG / WebP */}
            <div className="flex items-center rounded-lg border border-white/[0.08] bg-[#07090E] p-0.5">
              {(['png', 'webp'] as const).map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  data-testid={`format-select-${fmt}`}
                  onClick={() => handleFormatSwitch(fmt)}
                  className={`rounded-md px-2.5 py-1 font-mono text-[11px] font-semibold uppercase transition-colors ${
                    outputFormat === fmt
                      ? 'bg-white/12 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {fmt}
                </button>
              ))}
            </div>
          </div>
        </div>

        {recomposeError ? (
          <p className="mt-2 text-xs text-rose-400">
            Erreur de recomposition Wasm : {recomposeError}
          </p>
        ) : null}
      </div>
    </div>
  );
};
