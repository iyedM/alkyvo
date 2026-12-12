import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  Download,
  FileCode2,
  ListChecks,
  MessageSquareText,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Sparkles,
  Volume2,
} from 'lucide-react';
import { formatTimestampClock, triggerBlobDownload } from '../hooks/useStudioState';
import type { AudioPipelineOutput } from '../types/alkyvo';
import { ExecutionTargetBadge, LatencyPill } from './ExecutionBadge';

interface AudioTranscriptStudioProps {
  fileName: string;
  audioSource: File | Blob | Uint8Array;
  output: AudioPipelineOutput;
}

export const AudioTranscriptStudio: React.FC<AudioTranscriptStudioProps> = ({
  fileName,
  audioSource,
  output,
}) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const waveformRef = useRef<HTMLDivElement | null>(null);
  const segmentRefs = useRef<Record<number, HTMLButtonElement | null>>({});

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  const [mediaDurationSec, setMediaDurationSec] = useState(
    output.duration_secs > 0 ? output.duration_secs : 0,
  );
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [inspectorTab, setInspectorTab] = useState<'segments' | 'srt' | 'vtt'>('segments');

  const audioUrl = useMemo(() => {
    let blob: Blob;
    if (audioSource instanceof Uint8Array) {
      const copy = new Uint8Array(audioSource.byteLength);
      copy.set(audioSource);
      blob = new Blob([copy.buffer], { type: 'audio/wav' });
    } else {
      blob = audioSource;
    }
    return URL.createObjectURL(blob);
  }, [audioSource]);

  useEffect(() => {
    return () => URL.revokeObjectURL(audioUrl);
  }, [audioUrl]);

  useEffect(() => {
    setIsPlaying(false);
    setCurrentTimeSec(0);
    setMediaDurationSec(output.duration_secs > 0 ? output.duration_secs : 0);
  }, [output]);

  const effectiveDuration = Math.max(
    0.1,
    mediaDurationSec > 0 ? mediaDurationSec : output.duration_secs || 1,
  );

  // Smooth 60fps playhead synchronization while playing
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;
    const tick = () => {
      if (audioRef.current) {
        setCurrentTimeSec(audioRef.current.currentTime);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying]);

  const currentTimeMs = currentTimeSec * 1000;

  const activeSegmentIndex = useMemo(() => {
    for (let i = 0; i < output.segments.length; i++) {
      const seg = output.segments[i];
      if (currentTimeMs >= seg.start_ms && currentTimeMs <= seg.end_ms + 120) {
        return i;
      }
    }
    return -1;
  }, [currentTimeMs, output.segments]);

  // Smooth auto-scroll active segment inside transcript viewport
  useEffect(() => {
    if (activeSegmentIndex >= 0 && inspectorTab === 'segments') {
      const el = segmentRefs.current[activeSegmentIndex];
      el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [activeSegmentIndex, inspectorTab]);

  const togglePlay = async () => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      try {
        await el.play();
        setIsPlaying(true);
      } catch {
        setIsPlaying(false);
      }
    } else {
      el.pause();
      setIsPlaying(false);
    }
  };

  const seekToSeconds = useCallback(
    (targetSec: number, autoPlay = false) => {
      const clamped = Math.max(0, Math.min(effectiveDuration, targetSec));
      setCurrentTimeSec(clamped);
      const el = audioRef.current;
      if (el) {
        el.currentTime = clamped;
        if (autoPlay && el.paused) {
          void el.play().then(() => setIsPlaying(true)).catch(() => undefined);
        }
      }
    },
    [effectiveDuration],
  );

  const handleWaveformClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seekToSeconds(ratio * effectiveDuration, true);
  };

  const cyclePlaybackRate = () => {
    const rates = [1, 1.25, 1.5, 2];
    const next = rates[(rates.indexOf(playbackRate) + 1) % rates.length];
    setPlaybackRate(next);
    if (audioRef.current) {
      audioRef.current.playbackRate = next;
    }
  };

  // Normalize waveform bars (64..96 crisp peaks)
  const normalizedPeaks = useMemo(() => {
    const raw =
      Array.isArray(output.peaks) && output.peaks.length > 0
        ? output.peaks
        : new Array<number>(72).fill(0.35);
    const maxVal = Math.max(0.05, ...raw.map((v) => Math.abs(v)));
    return raw.map((v) => Math.max(0.1, Math.min(1, Math.abs(v) / maxVal)));
  }, [output.peaks]);

  const baseName = fileName.replace(/\.[^.]+$/, '') || 'alkyvo-transcript';

  const handleExport = (format: 'srt' | 'vtt' | 'txt' | 'json') => {
    if (format === 'srt') {
      triggerBlobDownload(output.srt, `${baseName}.srt`, 'application/x-subrip');
    } else if (format === 'vtt') {
      triggerBlobDownload(output.vtt, `${baseName}.vtt`, 'text/vtt');
    } else if (format === 'txt') {
      triggerBlobDownload(output.clean_text, `${baseName}.txt`, 'text/plain');
    } else {
      const payload = {
        file: fileName,
        blake3_hash: output.blake3_hash,
        target: output.target,
        model_id: output.model_id,
        duration_secs: output.duration_secs,
        summary: output.summary,
        segments: output.segments,
      };
      triggerBlobDownload(
        JSON.stringify(payload, null, 2),
        `${baseName}.json`,
        'application/json',
      );
    }
  };

  const progressRatio = Math.max(0, Math.min(1, currentTimeSec / effectiveDuration));

  return (
    <div
      data-testid="audio-transcript-studio"
      className="studio-panel animate-fade-in overflow-hidden rounded-2xl"
    >
      {/* Hidden Native HTML5 Audio Element */}
      <audio
        ref={audioRef}
        src={audioUrl}
        preload="metadata"
        onLoadedMetadata={(e) => {
          const dur = e.currentTarget.duration;
          if (Number.isFinite(dur) && dur > 0) {
            setMediaDurationSec(dur);
          }
        }}
        onTimeUpdate={(e) => setCurrentTimeSec(e.currentTarget.currentTime)}
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onEnded={() => setIsPlaying(false)}
      />

      {/* Top Header & 1-Click Export Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] bg-[#0B0F17] px-4 py-3 sm:px-5">
        <div className="flex flex-wrap items-center gap-2.5">
          <Volume2 className="h-4 w-4 text-cyan-400" />
          <span className="text-xs font-semibold text-white">{fileName}</span>
          <ExecutionTargetBadge target={output.target} />
          <LatencyPill ms={output.elapsed_ms} cached={output.cached} />
          <span className="rounded border border-white/10 bg-white/[0.03] px-2 py-0.5 font-mono text-[11px] text-slate-400">
            {output.model_id}
          </span>
        </div>

        {/* 1-Click .SRT / .VTT / .TXT / .JSON Downloads */}
        <div className="flex flex-wrap items-center gap-1.5">
          {(['srt', 'vtt', 'txt', 'json'] as const).map((fmt) => (
            <button
              key={fmt}
              type="button"
              data-testid={`download-audio-${fmt}`}
              onClick={() => handleExport(fmt)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 font-mono text-[11px] font-semibold uppercase transition-all ${
                fmt === 'srt'
                  ? 'border-cyan-400/40 bg-cyan-500/18 text-cyan-200 hover:bg-cyan-500/28'
                  : 'border-white/10 bg-white/[0.04] text-slate-200 hover:border-white/25 hover:bg-white/[0.08]'
              }`}
            >
              <Download className="h-3 w-3" />
              <span>.{fmt}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Synchronized Transport + Interactive Rust Wasm Waveform */}
      <div className="border-b border-white/[0.08] bg-gradient-to-b from-[#0E1320] to-[#0A0E17] px-4 py-4 sm:px-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center">
          {/* Transport Buttons */}
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              data-testid="audio-play-toggle"
              onClick={() => {
                void togglePlay();
              }}
              className="flex h-10 w-10 items-center justify-center rounded-full bg-gradient-to-br from-cyan-400 to-sky-500 text-slate-950 shadow-[0_0_20px_-4px_rgba(34,211,238,0.75)] transition-transform hover:scale-105"
              aria-label={isPlaying ? 'Pause' : 'Lecture'}
            >
              {isPlaying ? (
                <Pause className="h-4 w-4 fill-current" />
              ) : (
                <Play className="ml-0.5 h-4 w-4 fill-current" />
              )}
            </button>

            <button
              type="button"
              onClick={() => seekToSeconds(currentTimeSec - 5)}
              title="Reculer de 5s"
              className="rounded-lg border border-white/10 bg-white/[0.04] p-2 text-slate-300 hover:bg-white/[0.08] hover:text-white"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={() => seekToSeconds(currentTimeSec + 5)}
              title="Avancer de 5s"
              className="rounded-lg border border-white/10 bg-white/[0.04] p-2 text-slate-300 hover:bg-white/[0.08] hover:text-white"
            >
              <RotateCw className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={cyclePlaybackRate}
              className="rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1.5 font-mono text-[11px] font-medium text-slate-300 hover:bg-white/[0.08] hover:text-white"
            >
              {playbackRate}×
            </button>

            <div className="ml-1 font-mono text-xs text-slate-300">
              <span className="text-cyan-300">{formatTimestampClock(currentTimeMs)}</span>
              <span className="mx-1 text-slate-600">/</span>
              <span className="text-slate-400">
                {formatTimestampClock(effectiveDuration * 1000)}
              </span>
            </div>
          </div>

          {/* Click-to-Seek Rust Wasm Waveform */}
          <div
            ref={waveformRef}
            data-testid="audio-waveform-bars"
            onClick={handleWaveformClick}
            role="slider"
            tabIndex={0}
            aria-label="Forme d'onde audio interactive (cliquer pour naviguer)"
            aria-valuemin={0}
            aria-valuemax={Math.round(effectiveDuration)}
            aria-valuenow={Math.round(currentTimeSec)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft') seekToSeconds(currentTimeSec - 2);
              if (e.key === 'ArrowRight') seekToSeconds(currentTimeSec + 2);
            }}
            className="group relative flex h-16 flex-1 cursor-pointer items-center gap-[2px] rounded-xl border border-white/[0.07] bg-[#07090E]/90 px-3 py-2 transition-colors hover:border-cyan-400/30"
          >
            {normalizedPeaks.map((peak, idx) => {
              const barPos = (idx + 0.5) / normalizedPeaks.length;
              const played = barPos <= progressRatio;
              const heightPct = Math.round(16 + peak * 82);
              return (
                <div
                  key={idx}
                  className="flex h-full flex-1 items-center justify-center"
                >
                  <div
                    style={{ height: `${heightPct}%` }}
                    className={`w-full min-w-[2px] max-w-[6px] rounded-full transition-colors duration-75 ${
                      played
                        ? 'bg-gradient-to-t from-cyan-500 to-emerald-300 shadow-[0_0_8px_rgba(34,211,238,0.45)]'
                        : 'bg-slate-700/75 group-hover:bg-slate-600'
                    }`}
                  />
                </div>
              );
            })}

            {/* Playhead Cursor Line */}
            <div
              className="pointer-events-none absolute inset-y-1 w-[2px] rounded-full bg-cyan-300 shadow-[0_0_10px_rgba(34,211,238,0.9)]"
              style={{ left: `calc(12px + (100% - 24px) * ${progressRatio})` }}
            />
          </div>
        </div>
      </div>

      {/* Main Split Content: Left = Synchronized Transcript / Subtitles, Right = Executive Summary & Analytics */}
      <div className="grid grid-cols-1 divide-y divide-white/[0.08] lg:grid-cols-12 lg:divide-x lg:divide-y-0">
        {/* Left 7 Cols: Interactive Transcript & Raw SRT/VTT Inspector */}
        <div className="flex flex-col lg:col-span-7">
          <div className="flex items-center justify-between border-b border-white/[0.06] bg-[#0A0E16] px-4 py-2.5">
            <div className="flex items-center gap-1 rounded-lg border border-white/[0.08] bg-[#07090E] p-0.5">
              <button
                type="button"
                onClick={() => setInspectorTab('segments')}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  inspectorTab === 'segments'
                    ? 'bg-white/10 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <MessageSquareText className="h-3.5 w-3.5 text-cyan-400" />
                <span>Segments Live ({output.segments.length})</span>
              </button>
              <button
                type="button"
                onClick={() => setInspectorTab('srt')}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-mono text-[11px] transition-colors ${
                  inspectorTab === 'srt'
                    ? 'bg-white/10 text-cyan-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <FileCode2 className="h-3.5 w-3.5" />
                <span>.SRT</span>
              </button>
              <button
                type="button"
                onClick={() => setInspectorTab('vtt')}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-mono text-[11px] transition-colors ${
                  inspectorTab === 'vtt'
                    ? 'bg-white/10 text-cyan-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <FileCode2 className="h-3.5 w-3.5" />
                <span>.VTT</span>
              </button>
            </div>

            <span className="text-[11px] text-slate-500">
              Cliquer un segment pour écouter
            </span>
          </div>

          <div className="max-h-[360px] min-h-[260px] overflow-y-auto p-4">
            {inspectorTab === 'segments' ? (
              <div className="space-y-2">
                {output.segments.map((seg, idx) => {
                  const isActive = idx === activeSegmentIndex;
                  return (
                    <button
                      key={`${seg.index}-${seg.start_ms}`}
                      ref={(el) => {
                        segmentRefs.current[idx] = el;
                      }}
                      type="button"
                      data-testid={`transcript-segment-${idx}`}
                      onClick={() => seekToSeconds(seg.start_ms / 1000, true)}
                      className={`group flex w-full items-start gap-3 rounded-xl border p-3 text-left transition-all ${
                        isActive
                          ? 'border-cyan-400/50 bg-cyan-500/12 shadow-[0_0_24px_-8px_rgba(34,211,238,0.5)]'
                          : 'border-white/[0.06] bg-white/[0.02] hover:border-white/15 hover:bg-white/[0.05]'
                      }`}
                    >
                      <span
                        className={`mt-0.5 shrink-0 rounded-md border px-2 py-0.5 font-mono text-[11px] ${
                          isActive
                            ? 'border-cyan-400/40 bg-cyan-400/20 text-cyan-200'
                            : 'border-white/10 bg-[#07090E] text-slate-400 group-hover:text-cyan-300'
                        }`}
                      >
                        {formatTimestampClock(seg.start_ms)}
                      </span>
                      <p
                        className={`text-sm leading-relaxed ${
                          isActive ? 'font-medium text-white' : 'text-slate-200'
                        }`}
                      >
                        {seg.text}
                      </p>
                    </button>
                  );
                })}
              </div>
            ) : (
              <pre className="overflow-x-auto rounded-xl border border-white/[0.07] bg-[#07090E] p-3.5 font-mono text-xs leading-relaxed text-slate-300">
                {inspectorTab === 'srt' ? output.srt : output.vtt}
              </pre>
            )}
          </div>
        </div>

        {/* Right 5 Cols: Executive Summary, Key Takeaways & Speaking Analytics */}
        <div className="flex flex-col gap-4 bg-[#0A0E16]/60 p-4 sm:p-5 lg:col-span-5">
          {/* Metrics Grid */}
          <div className="grid grid-cols-3 gap-2.5">
            <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3">
              <div className="text-[11px] text-slate-400">Mots</div>
              <div className="mt-1 font-mono text-base font-semibold text-white">
                {output.summary.word_count}
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3">
              <div className="text-[11px] text-slate-400">Débit vocal</div>
              <div className="mt-1 font-mono text-base font-semibold text-cyan-300">
                {Math.round(output.summary.estimated_wpm)} <span className="text-xs">WPM</span>
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3">
              <div className="text-[11px] text-slate-400">Durée</div>
              <div className="mt-1 font-mono text-base font-semibold text-emerald-300">
                {effectiveDuration.toFixed(1)}s
              </div>
            </div>
          </div>

          {/* Executive Summary */}
          <div className="rounded-xl border border-white/[0.07] bg-[#07090E]/90 p-3.5">
            <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-cyan-300">
              <Sparkles className="h-3.5 w-3.5" />
              <span>Synthèse Exécutive (Rust Wasm)</span>
            </div>
            <p className="text-xs leading-relaxed text-slate-300">
              {output.summary.summary || output.clean_text}
            </p>
          </div>

          {/* Key Takeaways */}
          {output.summary.key_points.length > 0 ? (
            <div className="rounded-xl border border-white/[0.07] bg-[#07090E]/90 p-3.5">
              <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                <ListChecks className="h-3.5 w-3.5 text-emerald-400" />
                <span>Points Clés ({output.summary.key_points.length})</span>
              </div>
              <ul className="space-y-2">
                {output.summary.key_points.map((pt, i) => (
                  <li key={i} className="flex items-start gap-2 text-xs text-slate-300">
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    <span>{pt}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {/* Chapters if available */}
          {output.summary.chapters && output.summary.chapters.length > 0 ? (
            <div className="rounded-xl border border-white/[0.07] bg-[#07090E]/90 p-3.5">
              <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                <Clock className="h-3.5 w-3.5 text-violet-400" />
                <span>Chapitres Temporels</span>
              </div>
              <div className="space-y-1.5">
                {output.summary.chapters.map((ch, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => seekToSeconds(ch.start_ms / 1000, true)}
                    className="flex w-full items-center justify-between rounded-lg border border-white/[0.05] bg-white/[0.02] px-2.5 py-1.5 text-left text-xs text-slate-300 hover:border-cyan-400/30 hover:text-white"
                  >
                    <span className="truncate">{ch.title}</span>
                    <span className="ml-2 shrink-0 font-mono text-[10px] text-cyan-300">
                      {formatTimestampClock(ch.start_ms)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
};
