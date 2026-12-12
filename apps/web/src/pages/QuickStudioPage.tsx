import React, { useCallback, useEffect, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  AlertCircle,
  Archive,
  CheckCircle2,
  Cloud,
  Cpu,
  FileText,
  Image as ImageIcon,
  Layers,
  Loader2,
  Mic,
  Sparkles,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import {
  runAudioPipeline,
  runDocumentPipeline,
  runImagePipeline,
} from '../engine';
import {
  SAMPLE_ASSETS,
  detectPipelineKind,
  fetchSampleFile,
  formatBytes,
  triggerBlobDownload,
  type MediaPipelineKind,
  type SampleAssetId,
  type StudioTelemetryState,
} from '../hooks/useStudioState';
import type {
  AudioPipelineOutput,
  DocumentPipelineOutput,
  ExecutionTarget,
  ImagePipelineOutput,
  RoutingPolicy,
  WorkerProgressEvent,
} from '../types/alkyvo';
import { AudioTranscriptStudio } from '../components/AudioTranscriptStudio';
import { DocumentInspectorStudio } from '../components/DocumentInspectorStudio';
import { ExecutionTargetBadge, LatencyPill } from '../components/ExecutionBadge';
import { ImageCompareStudio } from '../components/ImageCompareStudio';

export interface BatchQueueItem {
  id: string;
  file: File;
  kind: MediaPipelineKind;
  routingPolicy: RoutingPolicy;
  status: 'queued' | 'running' | 'completed' | 'failed';
  progressPct: number;
  stageLabel: string;
  modelLoading?: boolean;
  liveTarget?: ExecutionTarget;
  imageOutput?: ImagePipelineOutput;
  audioOutput?: AudioPipelineOutput;
  documentOutput?: DocumentPipelineOutput;
  error?: string;
}

interface QuickStudioPageProps {
  telemetry: StudioTelemetryState;
  externalSampleRequest: { id: SampleAssetId; nonce: number } | null;
}

const ROUTING_OPTIONS: Array<{
  value: RoutingPolicy;
  label: string;
  hint: string;
  icon: React.ReactNode;
}> = [
  {
    value: 'AutoHybrid',
    label: 'Auto Hybride',
    hint: 'Local 0 € prioritaire + fallback Cloud Rust',
    icon: <Sparkles className="h-3.5 w-3.5 text-emerald-400" />,
  },
  {
    value: 'ForceLocal',
    label: 'Forcer Local 0 €',
    hint: '100 % navigateur (WebGPU + Rust Wasm SIMD)',
    icon: <Cpu className="h-3.5 w-3.5 text-cyan-400" />,
  },
  {
    value: 'ForceCloud',
    label: 'Forcer Cloud Rust',
    hint: 'Cluster asynchrone Axum / Tokio',
    icon: <Cloud className="h-3.5 w-3.5 text-violet-400" />,
  },
];

export const QuickStudioPage: React.FC<QuickStudioPageProps> = ({
  telemetry,
  externalSampleRequest,
}) => {
  const [routingPolicy, setRoutingPolicy] = useState<RoutingPolicy>('AutoHybrid');
  const [treatImagesAsOcr, setTreatImagesAsOcr] = useState(false);
  const [items, setItems] = useState<BatchQueueItem[]>([]);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [loadingSampleId, setLoadingSampleId] = useState<string | null>(null);
  const [zippingBatch, setZippingBatch] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const activeRunnersRef = useRef<Set<string>>(new Set());
  const nextIdCounterRef = useRef(1);
  const handledExternalNonceRef = useRef<number>(0);

  const enqueueFiles = useCallback(
    (files: File[], explicitKinds?: MediaPipelineKind[]) => {
      if (files.length === 0) return;
      const created: BatchQueueItem[] = files.map((file, index) => {
        const autoKind = explicitKinds?.[index] ?? detectPipelineKind(file);
        const resolvedKind: MediaPipelineKind =
          autoKind === 'image' && treatImagesAsOcr ? 'document' : autoKind;
        return {
          id: `batch_${Date.now()}_${nextIdCounterRef.current++}`,
          file,
          kind: resolvedKind,
          routingPolicy,
          status: 'queued',
          progressPct: 0,
          stageLabel: 'En file d’attente…',
        };
      });

      setItems((prev) => [...created, ...prev]);
      setSelectedItemId((prevSelected) => prevSelected ?? created[0].id);
    },
    [routingPolicy, treatImagesAsOcr],
  );

  // Execute queued items asynchronously (up to 2 concurrent jobs so batch queue stays responsive at 60fps)
  const executeSingleBatchItem = useCallback(
    async (item: BatchQueueItem) => {
      const onProgress = (ev: WorkerProgressEvent) => {
        setItems((prev) =>
          prev.map((entry) =>
            entry.id === item.id
              ? {
                  ...entry,
                  status: 'running',
                  progressPct: Math.max(4, Math.min(99, Math.round(ev.progress_pct))),
                  stageLabel: ev.detail ? `${ev.stage} — ${ev.detail}` : ev.stage,
                  modelLoading: ev.model_loading,
                  liveTarget: ev.target ?? entry.liveTarget,
                }
              : entry,
          ),
        );
      };

      setItems((prev) =>
        prev.map((entry) =>
          entry.id === item.id
            ? {
                ...entry,
                status: 'running',
                progressPct: 5,
                stageLabel: 'Initialisation BLAKE3 & OPFS…',
              }
            : entry,
        ),
      );

      try {
        if (item.kind === 'image') {
          const out = await runImagePipeline(item.file, {
            routing_policy: item.routingPolicy,
            backdrop_mode: 'transparent',
            feather_radius: 1,
            output_format: 'png',
            use_ai_cutout: true,
            onProgress,
          });
          if (out.target !== 'CloudRustWorker') {
            telemetry.recordLocalExecution(0.019);
          }
          setItems((prev) =>
            prev.map((entry) =>
              entry.id === item.id
                ? {
                    ...entry,
                    status: 'completed',
                    progressPct: 100,
                    stageLabel: 'Détourage Vision IA terminé',
                    liveTarget: out.target,
                    imageOutput: out,
                  }
                : entry,
            ),
          );
          setSelectedItemId((cur) => cur ?? item.id);
        } else if (item.kind === 'audio') {
          const out = await runAudioPipeline(item.file, {
            routing_policy: item.routingPolicy,
            onProgress,
          });
          if (out.target !== 'CloudRustWorker') {
            telemetry.recordLocalExecution(0.024);
          }
          setItems((prev) =>
            prev.map((entry) =>
              entry.id === item.id
                ? {
                    ...entry,
                    status: 'completed',
                    progressPct: 100,
                    stageLabel: `Transcrit (${out.segments.length} segments)`,
                    liveTarget: out.target,
                    audioOutput: out,
                  }
                : entry,
            ),
          );
          setSelectedItemId((cur) => cur ?? item.id);
        } else {
          const out = await runDocumentPipeline(item.file, {
            routing_policy: item.routingPolicy,
            ocr_lang: 'eng',
            onProgress,
          });
          if (out.target !== 'CloudRustWorker') {
            telemetry.recordLocalExecution(0.015);
          }
          setItems((prev) =>
            prev.map((entry) =>
              entry.id === item.id
                ? {
                    ...entry,
                    status: 'completed',
                    progressPct: 100,
                    stageLabel: `Extrait (${out.page_count} page${out.page_count > 1 ? 's' : ''})`,
                    liveTarget: out.target,
                    documentOutput: out,
                  }
                : entry,
            ),
          );
          setSelectedItemId((cur) => cur ?? item.id);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setItems((prev) =>
          prev.map((entry) =>
            entry.id === item.id
              ? {
                  ...entry,
                  status: 'failed',
                  progressPct: 100,
                  stageLabel: 'Échec du pipeline',
                  error: message,
                }
              : entry,
          ),
        );
      } finally {
        activeRunnersRef.current.delete(item.id);
      }
    },
    [telemetry],
  );

  // Queue scheduler effect
  useEffect(() => {
    const MAX_CONCURRENCY = 2;
    if (activeRunnersRef.current.size >= MAX_CONCURRENCY) return;

    const availableSlots = MAX_CONCURRENCY - activeRunnersRef.current.size;
    const queuedItems = items
      .filter((it) => it.status === 'queued' && !activeRunnersRef.current.has(it.id))
      .slice(0, availableSlots);

    for (const nextItem of queuedItems) {
      activeRunnersRef.current.add(nextItem.id);
      void executeSingleBatchItem(nextItem);
    }
  }, [executeSingleBatchItem, items]);

  const handleLoadSample = useCallback(
    async (sampleId: SampleAssetId) => {
      try {
        setLoadingSampleId(sampleId);
        const file = await fetchSampleFile(sampleId);
        const def = SAMPLE_ASSETS[sampleId];
        const newItem: BatchQueueItem = {
          id: `batch_${Date.now()}_${nextIdCounterRef.current++}`,
          file,
          kind: def.kind,
          routingPolicy,
          status: 'queued',
          progressPct: 0,
          stageLabel: 'En file d’attente…',
        };
        setItems((prev) => [newItem, ...prev]);
        setSelectedItemId(newItem.id);
      } catch (err) {
        console.error(err);
      } finally {
        setLoadingSampleId(null);
      }
    },
    [routingPolicy],
  );

  const handleLoadFullSampleBatch = async () => {
    try {
      setLoadingSampleId('batch');
      const [imgFile, wavFile, pdfFile] = await Promise.all([
        fetchSampleFile('image'),
        fetchSampleFile('audio'),
        fetchSampleFile('document'),
      ]);
      const batchItems: BatchQueueItem[] = [
        {
          id: `batch_${Date.now()}_${nextIdCounterRef.current++}`,
          file: imgFile,
          kind: 'image',
          routingPolicy,
          status: 'queued',
          progressPct: 0,
          stageLabel: 'En file d’attente…',
        },
        {
          id: `batch_${Date.now()}_${nextIdCounterRef.current++}`,
          file: wavFile,
          kind: 'audio',
          routingPolicy,
          status: 'queued',
          progressPct: 0,
          stageLabel: 'En file d’attente…',
        },
        {
          id: `batch_${Date.now()}_${nextIdCounterRef.current++}`,
          file: pdfFile,
          kind: 'document',
          routingPolicy,
          status: 'queued',
          progressPct: 0,
          stageLabel: 'En file d’attente…',
        },
      ];
      setItems((prev) => [...batchItems, ...prev]);
      setSelectedItemId(batchItems[0].id);
    } finally {
      setLoadingSampleId(null);
    }
  };

  // Handle Command Palette 1-click sample triggers
  useEffect(() => {
    if (
      externalSampleRequest &&
      externalSampleRequest.nonce !== handledExternalNonceRef.current
    ) {
      handledExternalNonceRef.current = externalSampleRequest.nonce;
      void handleLoadSample(externalSampleRequest.id);
    }
  }, [externalSampleRequest, handleLoadSample]);

  const completedItems = items.filter((i) => i.status === 'completed');

  const handleDownloadBatchZip = async () => {
    if (completedItems.length < 2) return;
    setZippingBatch(true);
    try {
      const zip = new JSZip();
      completedItems.forEach((item, idx) => {
        const stem =
          item.file.name.replace(/\.[^.]+$/, '') || `item_${idx + 1}`;
        const prefix = `${String(idx + 1).padStart(2, '0')}_${stem}`;

        if (item.imageOutput) {
          const ext = item.imageOutput.output_mime.includes('webp') ? 'webp' : 'png';
          zip.file(`${prefix}_cutout.${ext}`, item.imageOutput.output_bytes);
        } else if (item.audioOutput) {
          zip.file(`${prefix}.srt`, item.audioOutput.srt);
          zip.file(`${prefix}.vtt`, item.audioOutput.vtt);
          zip.file(`${prefix}_transcript.txt`, item.audioOutput.clean_text);
          zip.file(
            `${prefix}_summary.json`,
            JSON.stringify(item.audioOutput.summary, null, 2),
          );
        } else if (item.documentOutput) {
          zip.file(
            `${prefix}.md`,
            item.documentOutput.structured.clean_markdown || item.documentOutput.raw_text,
          );
          if (item.documentOutput.structured.csv) {
            zip.file(`${prefix}.csv`, item.documentOutput.structured.csv);
          }
          zip.file(
            `${prefix}_structured.json`,
            JSON.stringify(item.documentOutput.structured, null, 2),
          );
        }
      });

      const zipBlob = await zip.generateAsync({ type: 'blob' });
      triggerBlobDownload(
        zipBlob,
        `alkyvo_batch_${completedItems.length}_files.zip`,
        'application/zip',
      );
    } finally {
      setZippingBatch(false);
    }
  };

  const activeItem =
    items.find((it) => it.id === selectedItemId) ?? items[0] ?? null;

  const renderKindIcon = (kind: MediaPipelineKind) => {
    if (kind === 'image') return <ImageIcon className="h-4 w-4 text-fuchsia-400" />;
    if (kind === 'audio') return <Mic className="h-4 w-4 text-amber-400" />;
    return <FileText className="h-4 w-4 text-emerald-400" />;
  };

  return (
    <div
      data-testid="quick-studio-page"
      className="mx-auto max-w-[1680px] space-y-5 px-4 py-5 lg:px-6"
    >
      {/* Top Studio Controls + Multi-File Dropzone Card */}
      <div className="studio-panel rounded-2xl p-4 sm:p-5">
        <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-base font-semibold tracking-tight text-white sm:text-lg">
                Quick Studio — Traitement Hybride 1-Clic & Lot
              </h1>
              <span className="rounded-full border border-emerald-400/30 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                0 € SERVER COST
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-400">
              Déposez vos images, fichiers audio ou documents PDF/scans — auto-détection instantanée, cache déterministe BLAKE3/OPFS et zéro blocage UI 60fps.
            </p>
          </div>

          {/* Routing Policy Switcher + Image OCR Toggle */}
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="Politique de routage hybride"
              className="flex items-center rounded-xl border border-white/[0.08] bg-[#07090E] p-1"
            >
              {ROUTING_OPTIONS.map((opt) => {
                const active = routingPolicy === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    data-testid={`quick-routing-${opt.value}`}
                    title={opt.hint}
                    onClick={() => setRoutingPolicy(opt.value)}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-all ${
                      active
                        ? 'bg-white/10 text-white ring-1 ring-cyan-400/30'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {opt.icon}
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => setTreatImagesAsOcr((v) => !v)}
              title="Basculer l'auto-détection des images entre Détourage Vision IA et Scan OCR Document"
              className={`rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors ${
                treatImagesAsOcr
                  ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200'
                  : 'border-white/[0.08] bg-[#07090E] text-slate-400 hover:text-slate-200'
              }`}
            >
              {treatImagesAsOcr ? 'Images → Scan OCR' : 'Images → Détourage IA'}
            </button>
          </div>
        </div>

        {/* Drag & Drop Multi-File Zone + 1-Click Real Binary Samples */}
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
          {/* Dropzone (7 Cols) */}
          <div
            data-testid="quick-studio-dropzone"
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragOver(true);
            }}
            onDragLeave={() => setIsDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragOver(false);
              const dropped = Array.from(e.dataTransfer.files);
              enqueueFiles(dropped);
            }}
            onClick={() => fileInputRef.current?.click()}
            className={`group flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-7 text-center transition-all xl:col-span-7 ${
              isDragOver
                ? 'border-cyan-400 bg-cyan-500/10 shadow-[0_0_30px_-8px_rgba(34,211,238,0.5)]'
                : 'border-white/[0.12] bg-[#080B12]/90 hover:border-cyan-400/45 hover:bg-white/[0.03]'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".png,.jpg,.jpeg,.webp,.wav,.mp3,.ogg,.m4a,.webm,.flac,.pdf,.txt,.md,.csv"
              className="hidden"
              data-testid="quick-studio-file-input"
              onChange={(e) => {
                const selected = e.target.files ? Array.from(e.target.files) : [];
                enqueueFiles(selected);
                e.target.value = '';
              }}
            />
            <div className="mb-2.5 flex h-11 w-11 items-center justify-center rounded-xl border border-cyan-400/30 bg-cyan-500/12 text-cyan-300 transition-transform duration-150 group-hover:scale-105">
              <UploadCloud className="h-5 w-5" />
            </div>
            <p className="text-sm font-medium text-white">
              Glissez-déposez 1 à N fichiers ou{' '}
              <span className="text-cyan-300 underline decoration-cyan-400/40 underline-offset-4">
                parcourir votre disque
              </span>
            </p>
            <p className="mt-1 font-mono text-[11px] text-slate-400">
              PNG · JPG · WebP · WAV · MP3 · OGG · PDF (Traitement en lot asynchrone)
            </p>
          </div>

          {/* 1-Click Real Binary Sample Loaders (5 Cols) */}
          <div className="flex flex-col justify-between rounded-xl border border-white/[0.08] bg-[#080B12]/90 p-3.5 xl:col-span-5">
            <div className="mb-2.5 flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-200">
                Essayer avec un vrai fichier (.png / .wav / .pdf)
              </span>
              <button
                type="button"
                data-testid="sample-btn-batch"
                disabled={loadingSampleId !== null}
                onClick={() => {
                  void handleLoadFullSampleBatch();
                }}
                className="inline-flex items-center gap-1 rounded-md border border-cyan-400/30 bg-cyan-500/12 px-2 py-0.5 font-mono text-[10px] font-semibold text-cyan-200 hover:bg-cyan-500/20 disabled:opacity-50"
              >
                {loadingSampleId === 'batch' ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Layers className="h-3 w-3" />
                )}
                <span>Lot 3 fichiers</span>
              </button>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3 xl:grid-cols-1">
              {(['image', 'audio', 'document'] as const).map((sampleId) => {
                const sample = SAMPLE_ASSETS[sampleId];
                const isLoading = loadingSampleId === sampleId;
                return (
                  <button
                    key={sample.id}
                    type="button"
                    data-testid={`sample-btn-${sample.id}`}
                    disabled={loadingSampleId !== null}
                    onClick={() => {
                      void handleLoadSample(sample.id);
                    }}
                    className="flex items-center justify-between gap-2.5 rounded-lg border border-white/[0.07] bg-white/[0.025] px-3 py-2 text-left transition-all hover:border-cyan-400/40 hover:bg-white/[0.06] disabled:opacity-50"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      {isLoading ? (
                        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-cyan-400" />
                      ) : (
                        renderKindIcon(sample.kind)
                      )}
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-white">
                          {sample.label}
                        </div>
                        <div className="truncate text-[11px] text-slate-400">
                          {sample.description}
                        </div>
                      </div>
                    </div>
                    <span className="hidden shrink-0 rounded border border-white/10 bg-[#07090E] px-1.5 py-0.5 font-mono text-[10px] text-cyan-300 sm:inline">
                      1-Clic
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Batch Queue & Active Interactive Studio Workspace */}
      {items.length > 0 ? (
        <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
          {/* Batch Queue Panel (3 Cols on XL) */}
          <div className="studio-panel flex flex-col overflow-hidden rounded-2xl xl:col-span-3">
            <div className="flex items-center justify-between border-b border-white/[0.08] bg-[#0B0F17] px-4 py-3">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-white">
                  File Batch ({completedItems.length}/{items.length})
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                {completedItems.length >= 2 ? (
                  <button
                    type="button"
                    data-testid="download-batch-zip"
                    disabled={zippingBatch}
                    onClick={() => {
                      void handleDownloadBatchZip();
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/40 bg-emerald-500/18 px-2.5 py-1 font-mono text-[11px] font-semibold text-emerald-200 transition-all hover:bg-emerald-500/28 disabled:opacity-50"
                  >
                    {zippingBatch ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Archive className="h-3 w-3" />
                    )}
                    <span>Télécharger le lot (.zip)</span>
                  </button>
                ) : null}

                <button
                  type="button"
                  onClick={() => {
                    setItems([]);
                    setSelectedItemId(null);
                  }}
                  title="Vider la file"
                  className="rounded-lg border border-white/10 bg-white/[0.03] p-1.5 text-slate-400 hover:text-rose-300"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <div className="max-h-[560px] divide-y divide-white/[0.06] overflow-y-auto">
              {items.map((item) => {
                const isSelected = activeItem?.id === item.id;
                const elapsedMs =
                  item.imageOutput?.elapsed_ms ??
                  item.audioOutput?.elapsed_ms ??
                  item.documentOutput?.elapsed_ms;
                const cachedFlag =
                  item.imageOutput?.cached ??
                  item.audioOutput?.cached ??
                  item.documentOutput?.cached ??
                  false;

                return (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`batch-item-${item.id}`}
                    onClick={() => setSelectedItemId(item.id)}
                    className={`flex w-full flex-col gap-2 px-4 py-3 text-left transition-colors ${
                      isSelected
                        ? 'bg-cyan-500/10 ring-1 ring-inset ring-cyan-400/30'
                        : 'hover:bg-white/[0.03]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        {renderKindIcon(item.kind)}
                        <span className="truncate text-xs font-medium text-white">
                          {item.file.name}
                        </span>
                      </div>

                      {item.status === 'running' || item.status === 'queued' ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-cyan-400" />
                      ) : item.status === 'completed' ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                      ) : (
                        <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                      )}
                    </div>

                    {/* Live Progress Bar */}
                    {item.status === 'running' || item.status === 'queued' ? (
                      <div className="space-y-1">
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.07]">
                          <div
                            className="h-full rounded-full bg-gradient-to-r from-cyan-400 to-emerald-400 transition-all duration-200"
                            style={{ width: `${Math.max(6, item.progressPct)}%` }}
                          />
                        </div>
                        <div className="flex items-center justify-between text-[11px] text-slate-400">
                          <span className="truncate">{item.stageLabel}</span>
                          <span className="ml-2 shrink-0 font-mono text-[10px] text-cyan-300">
                            {item.progressPct}%
                          </span>
                        </div>
                      </div>
                    ) : null}

                    {item.status === 'completed' ? (
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        {item.liveTarget ? (
                          <ExecutionTargetBadge target={item.liveTarget} compact />
                        ) : null}
                        {typeof elapsedMs === 'number' ? (
                          <LatencyPill ms={elapsedMs} cached={cachedFlag} />
                        ) : null}
                      </div>
                    ) : null}

                    {item.status === 'failed' ? (
                      <p className="line-clamp-2 text-[11px] text-rose-300">
                        {item.error || 'Erreur inattendue'}
                      </p>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Active Specialized Studio Inspector (9 Cols on XL) */}
          <div className="xl:col-span-9">
            {activeItem ? (
              activeItem.status === 'completed' ? (
                activeItem.kind === 'image' && activeItem.imageOutput ? (
                  <ImageCompareStudio
                    fileName={activeItem.file.name}
                    originalSource={activeItem.file}
                    output={activeItem.imageOutput}
                    onOutputUpdated={(updated) => {
                      setItems((prev) =>
                        prev.map((entry) =>
                          entry.id === activeItem.id
                            ? { ...entry, imageOutput: updated, liveTarget: updated.target }
                            : entry,
                        ),
                      );
                    }}
                  />
                ) : activeItem.kind === 'audio' && activeItem.audioOutput ? (
                  <AudioTranscriptStudio
                    fileName={activeItem.file.name}
                    audioSource={activeItem.file}
                    output={activeItem.audioOutput}
                  />
                ) : activeItem.documentOutput ? (
                  <DocumentInspectorStudio
                    fileName={activeItem.file.name}
                    documentSource={activeItem.file}
                    output={activeItem.documentOutput}
                  />
                ) : null
              ) : activeItem.status === 'failed' ? (
                <div className="studio-panel flex flex-col items-center justify-center rounded-2xl p-10 text-center">
                  <AlertCircle className="mb-3 h-9 w-9 text-rose-400" />
                  <h3 className="text-sm font-semibold text-white">
                    Échec du traitement pour {activeItem.file.name}
                  </h3>
                  <p className="mt-1.5 max-w-lg font-mono text-xs text-rose-300">
                    {activeItem.error}
                  </p>
                </div>
              ) : (
                <div className="studio-panel flex min-h-[360px] flex-col items-center justify-center rounded-2xl p-10 text-center">
                  <div className="relative mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-cyan-400/30 bg-cyan-500/12">
                    <Loader2 className="h-7 w-7 animate-spin text-cyan-400" />
                  </div>
                  <h3 className="text-sm font-semibold text-white">
                    {activeItem.file.name}{' '}
                    <span className="font-mono text-xs text-slate-400">
                      ({formatBytes(activeItem.file.size)})
                    </span>
                  </h3>
                  <p className="mt-1.5 text-xs text-cyan-300">{activeItem.stageLabel}</p>
                  <div className="mt-4 h-2 w-72 max-w-full overflow-hidden rounded-full bg-white/[0.08]">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-cyan-400 via-sky-400 to-emerald-400 transition-all duration-200"
                      style={{ width: `${Math.max(8, activeItem.progressPct)}%` }}
                    />
                  </div>
                  {activeItem.modelLoading ? (
                    <p className="mt-2 font-mono text-[11px] text-slate-400">
                      Téléchargement initial du modèle ONNX / WebGPU mis en cache dans le navigateur…
                    </p>
                  ) : null}
                </div>
              )
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
};
