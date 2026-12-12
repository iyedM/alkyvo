import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Cloud,
  Cpu,
  Database,
  Download,
  FolderOpen,
  Gauge,
  HardDrive,
  Loader2,
  Play,
  Radio,
  RefreshCw,
  Server,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  opfsClearAll,
  opfsDeleteFile,
  opfsListFiles,
  opfsReadFile,
  runNativeWasmBenchmark,
} from '../engine';
import {
  formatBytes,
  triggerBlobDownload,
  type StudioTelemetryState,
} from '../hooks/useStudioState';
import type {
  JobStatus,
  OpfsFileEntry,
  WasmBenchmarkResult,
  WsEvent,
} from '../types/alkyvo';

interface EngineMonitorPageProps {
  telemetry: StudioTelemetryState;
  externalBenchmarkNonce: number;
  opfsRefreshNonce: number;
}

function summarizeWsEvent(ev: WsEvent): { badgeClass: string; text: string } {
  switch (ev.type) {
    case 'WelcomeSnapshot':
      return {
        badgeClass: 'border-cyan-400/30 bg-cyan-500/12 text-cyan-200',
        text: `Snapshot initial reçu (${ev.payload.recent_jobs.length} jobs, ${ev.payload.stats.total_jobs} total)`,
      };
    case 'JobQueued':
      return {
        badgeClass: 'border-amber-400/30 bg-amber-500/12 text-amber-200',
        text: `Job ${ev.payload.job_id} mis en file (${ev.payload.workflow_name})`,
      };
    case 'JobStarted':
      return {
        badgeClass: 'border-sky-400/30 bg-sky-500/12 text-sky-200',
        text: `Job ${ev.payload.job_id} démarré sur Worker #${ev.payload.worker_id}`,
      };
    case 'NodeProgress':
      return {
        badgeClass: 'border-violet-400/30 bg-violet-500/12 text-violet-200',
        text: `${ev.payload.label} [${ev.payload.status}] ${ev.payload.progress_pct}% (${ev.payload.elapsed_ms} ms)`,
      };
    case 'JobCompleted':
      return {
        badgeClass: 'border-emerald-400/30 bg-emerald-500/12 text-emerald-200',
        text: `Job ${ev.payload.job.id} terminé en ${ev.payload.job.elapsed_ms} ms (${ev.payload.job.output_artifacts.length} artefacts)`,
      };
    case 'JobFailed':
      return {
        badgeClass: 'border-rose-400/30 bg-rose-500/12 text-rose-200',
        text: `Job ${ev.payload.job_id} en échec : ${ev.payload.error}`,
      };
    case 'StatsUpdated':
      return {
        badgeClass: 'border-slate-400/30 bg-slate-500/12 text-slate-300',
        text: `Stats mises à jour — Ratio Local 0 € : ${Math.round(ev.payload.local_zero_euro_ratio * 100)}%`,
      };
  }
}

function getJobStatusBadge(status: JobStatus): string {
  switch (status) {
    case 'Completed':
      return 'border-emerald-400/30 bg-emerald-500/12 text-emerald-300';
    case 'Cached':
      return 'border-amber-400/30 bg-amber-500/12 text-amber-200';
    case 'Running':
      return 'border-cyan-400/30 bg-cyan-500/12 text-cyan-200';
    case 'Queued':
      return 'border-slate-400/30 bg-slate-500/15 text-slate-300';
    case 'Failed':
      return 'border-rose-400/30 bg-rose-500/12 text-rose-300';
  }
}

export const EngineMonitorPage: React.FC<EngineMonitorPageProps> = ({
  telemetry,
  externalBenchmarkNonce,
  opfsRefreshNonce,
}) => {
  const {
    hardware,
    wasmVersion,
    wsConnected,
    wsState,
    wsEvents,
    serverHealth,
    platformStats,
    recentJobs,
    totalSavingsEur,
    sessionLocalExecutions,
    refreshTelemetry,
    clearWsEvents,
  } = telemetry;

  const [bufferSizeKb, setBufferSizeKb] = useState<number>(4096);
  const [benchmarkRunning, setBenchmarkRunning] = useState(false);
  const [benchmarkResult, setBenchmarkResult] = useState<WasmBenchmarkResult | null>(null);
  const [benchmarkError, setBenchmarkError] = useState<string | null>(null);

  const [opfsFiles, setOpfsFiles] = useState<OpfsFileEntry[]>([]);
  const [opfsLoading, setOpfsLoading] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);

  const handledBenchNonceRef = useRef<number>(0);

  const loadOpfsFiles = useCallback(async () => {
    setOpfsLoading(true);
    try {
      const entries = await opfsListFiles();
      setOpfsFiles(entries);
    } finally {
      setOpfsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOpfsFiles();
  }, [loadOpfsFiles, opfsRefreshNonce]);

  const handleRunBenchmark = useCallback(
    async (sizeKb = bufferSizeKb) => {
      setBenchmarkRunning(true);
      setBenchmarkError(null);
      try {
        const res = await runNativeWasmBenchmark(sizeKb);
        setBenchmarkResult(res);
      } catch (err) {
        setBenchmarkError(err instanceof Error ? err.message : String(err));
      } finally {
        setBenchmarkRunning(false);
      }
    },
    [bufferSizeKb],
  );

  // Triggered from Command Palette
  useEffect(() => {
    if (
      externalBenchmarkNonce > 0 &&
      externalBenchmarkNonce !== handledBenchNonceRef.current
    ) {
      handledBenchNonceRef.current = externalBenchmarkNonce;
      void handleRunBenchmark(4096);
    }
  }, [externalBenchmarkNonce, handleRunBenchmark]);

  const handlePurgeOpfs = async () => {
    setOpfsLoading(true);
    try {
      await opfsClearAll();
      await loadOpfsFiles();
      await refreshTelemetry();
    } finally {
      setOpfsLoading(false);
    }
  };

  const handleDownloadOpfsEntry = async (entry: OpfsFileEntry) => {
    try {
      const bytes = await opfsReadFile(entry.path);
      triggerBlobDownload(bytes, entry.name);
    } catch (err) {
      console.error(err);
    }
  };

  const handleDeleteOpfsEntry = async (entry: OpfsFileEntry) => {
    await opfsDeleteFile(entry.path);
    await loadOpfsFiles();
  };

  const handleManualRefresh = async () => {
    setRefreshingAll(true);
    try {
      await Promise.all([refreshTelemetry(), loadOpfsFiles()]);
    } finally {
      setRefreshingAll(false);
    }
  };

  const totalOpfsBytes = opfsFiles.reduce((acc, f) => acc + f.size_bytes, 0);
  const localRatioPct = platformStats
    ? Math.round(platformStats.local_zero_euro_ratio * 100)
    : 100;

  return (
    <div
      data-testid="engine-monitor-page"
      className="mx-auto max-w-[1680px] space-y-5 px-4 py-5 lg:px-6"
    >
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-base font-semibold tracking-tight text-white sm:text-lg">
            Telemetry & Hybrid Engine Monitor
          </h1>
          <p className="text-xs text-slate-400">
            Diagnostics matériels WebGPU / Wasm SIMD128, benchmark natif Rust, stockage OPFS et télémétrie temps réel Cloud Rust.
          </p>
        </div>

        <button
          type="button"
          data-testid="monitor-refresh-btn"
          disabled={refreshingAll}
          onClick={() => {
            void handleManualRefresh();
          }}
          className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-[#0D111A] px-3.5 py-2 text-xs font-medium text-slate-200 transition-colors hover:border-cyan-400/40 hover:text-white disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 text-cyan-400 ${refreshingAll ? 'animate-spin' : ''}`} />
          <span>Actualiser Télémétrie</span>
        </button>
      </div>

      {/* Section 1: Hardware & Browser Isolation Matrix */}
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
        {/* Card 1: WebGPU Adapter */}
        <div className="studio-panel rounded-2xl p-4">
          <div className="flex items-center justify-between">
            <span className="font-mono text-[11px] uppercase tracking-wider text-slate-400">
              Accélérateur WebGPU
            </span>
            <Sparkles
              className={`h-4 w-4 ${hardware.has_webgpu ? 'text-emerald-400' : 'text-slate-500'}`}
            />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-base font-semibold text-white">
              {hardware.has_webgpu ? hardware.gpu_vendor : 'Fallback Wasm CPU'}
            </span>
            {hardware.has_webgpu ? (
              <span className="rounded border border-emerald-400/30 bg-emerald-500/12 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                ACTIF
              </span>
            ) : null}
          </div>
          <p className="mt-1 truncate text-xs text-slate-400" title={hardware.gpu_description}>
            {hardware.gpu_description}
          </p>
          <div className="mt-3 flex items-center justify-between border-t border-white/[0.06] pt-2.5 font-mono text-[11px] text-slate-300">
            <span>VRAM ~{hardware.vram_estimate_mb} MB</span>
            <span className="text-slate-500">Buf {hardware.max_buffer_size_mb} MB</span>
          </div>
        </div>

        {/* Card 2: Rust WebAssembly SIMD128 */}
        <div className="studio-panel rounded-2xl p-4">
          <div className="flex items-center justify-between">
            <span className="font-mono text-[11px] uppercase tracking-wider text-slate-400">
              Rust Wasm SIMD128
            </span>
            <Cpu className="h-4 w-4 text-cyan-400" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-base font-semibold text-white">
              {hardware.wasm_simd_supported ? 'Vector 128-bit ISA' : 'Scalar Wasm32'}
            </span>
            <span className="rounded border border-cyan-400/30 bg-cyan-500/12 px-1.5 py-0.5 font-mono text-[10px] text-cyan-200">
              {wasmVersion ? `v${wasmVersion}` : 'alkyvo-wasm'}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            {hardware.hardware_concurrency} threads logiques · Downlink ~{hardware.network_bandwidth_mbps} Mbps
          </p>
          <div className="mt-3 flex items-center justify-between border-t border-white/[0.06] pt-2.5 font-mono text-[11px] text-cyan-300">
            <span>BLAKE3 + RGBA8 + WAV</span>
            <span className="text-emerald-300">0 € Local</span>
          </div>
        </div>

        {/* Card 3: COOP / COEP Cross-Origin Isolation */}
        <div className="studio-panel rounded-2xl p-4">
          <div className="flex items-center justify-between">
            <span className="font-mono text-[11px] uppercase tracking-wider text-slate-400">
              Isolation COOP / COEP
            </span>
            <ShieldCheck
              className={`h-4 w-4 ${
                hardware.cross_origin_isolated ? 'text-sky-400' : 'text-amber-400'
              }`}
            />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-base font-semibold text-white">
              {hardware.cross_origin_isolated ? 'Isolé (Sécurisé)' : 'Standard'}
            </span>
            <span
              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                hardware.cross_origin_isolated
                  ? 'border-sky-400/30 bg-sky-500/12 text-sky-200'
                  : 'border-amber-400/30 bg-amber-500/12 text-amber-200'
              }`}
            >
              crossOriginIsolated={String(hardware.cross_origin_isolated)}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            COOP: same-origin · COEP: credentialless
          </p>
          <div className="mt-3 flex items-center justify-between border-t border-white/[0.06] pt-2.5 font-mono text-[11px] text-slate-300">
            <span>Workers Haute Précision</span>
            <span className="text-sky-300">Zero-Copy</span>
          </div>
        </div>

        {/* Card 4: OPFS & Hybrid Cost Savings */}
        <div className="studio-panel rounded-2xl p-4">
          <div className="flex items-center justify-between">
            <span className="font-mono text-[11px] uppercase tracking-wider text-slate-400">
              OPFS & Économies 0 €
            </span>
            <HardDrive className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="font-mono text-lg font-bold text-emerald-300">
              {totalSavingsEur.toFixed(3)} €
            </span>
            <span className="text-xs text-slate-400">économisés</span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            OPFS {hardware.opfs_available ? 'Actif' : 'Mémoire Fallback'} ·{' '}
            {hardware.storage_usage_mb} / {hardware.storage_quota_mb} MB
          </p>
          <div className="mt-3 flex items-center justify-between border-t border-white/[0.06] pt-2.5 font-mono text-[11px] text-slate-300">
            <span>{opfsFiles.length} objets OPFS</span>
            <span className="text-emerald-300">{localRatioPct}% Local 0 €</span>
          </div>
        </div>
      </div>

      {/* Section 2: Native Rust Wasm Benchmark + OPFS Storage Explorer */}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
        {/* Native Rust Wasm Benchmark Runner (6 Cols) */}
        <div className="studio-panel flex flex-col justify-between rounded-2xl p-5 xl:col-span-6">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-cyan-400/30 bg-cyan-500/12">
                  <Gauge className="h-4 w-4 text-cyan-400" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-white">
                    Benchmark Natif Rust WebAssembly
                  </h2>
                  <p className="text-xs text-slate-400">
                    Exécute <code className="font-mono text-cyan-300">run_wasm_benchmark</code> en temps réel dans votre navigateur
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <div className="flex rounded-lg border border-white/[0.08] bg-[#07090E] p-0.5">
                  {[
                    { kb: 1024, label: '1 MB' },
                    { kb: 4096, label: '4 MB' },
                    { kb: 8192, label: '8 MB' },
                  ].map((opt) => (
                    <button
                      key={opt.kb}
                      type="button"
                      onClick={() => setBufferSizeKb(opt.kb)}
                      className={`rounded-md px-2 py-1 font-mono text-[11px] transition-colors ${
                        bufferSizeKb === opt.kb
                          ? 'bg-white/12 text-white'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  data-testid="run-wasm-benchmark-btn"
                  disabled={benchmarkRunning}
                  onClick={() => {
                    void handleRunBenchmark(bufferSizeKb);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-400 to-sky-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 shadow-[0_0_20px_-5px_rgba(34,211,238,0.7)] transition-all hover:brightness-110 disabled:opacity-50"
                >
                  {benchmarkRunning ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Play className="h-3.5 w-3.5 fill-current" />
                  )}
                  <span>Lancer Benchmark</span>
                </button>
              </div>
            </div>

            {benchmarkError ? (
              <div className="mt-4 rounded-xl border border-rose-400/30 bg-rose-500/10 p-3 font-mono text-xs text-rose-200">
                {benchmarkError}
              </div>
            ) : null}

            {/* Benchmark Metrics Display */}
            <div className="mt-5 space-y-3.5">
              {/* Metric 1: BLAKE3 */}
              <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3.5">
                <div className="flex items-baseline justify-between">
                  <span className="text-xs font-medium text-slate-300">
                    Hachage Cryptographique BLAKE3
                  </span>
                  <span
                    data-testid="bench-blake3-mbps"
                    className="font-mono text-base font-bold text-cyan-300"
                  >
                    {benchmarkResult ? `${benchmarkResult.blake3_mbps.toFixed(1)} Mo/s` : '— Mo/s'}
                  </span>
                </div>
                <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-white/[0.06]">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-cyan-500 to-sky-300 transition-all duration-500"
                    style={{
                      width: benchmarkResult
                        ? `${Math.min(100, Math.max(12, (benchmarkResult.blake3_mbps / 900) * 100))}%`
                        : '0%',
                    }}
                  />
                </div>
              </div>

              {/* Metric 2: RGBA Alpha Compositor */}
              <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3.5">
                <div className="flex items-baseline justify-between">
                  <span className="text-xs font-medium text-slate-300">
                    Compositeur Alpha Matte RGBA8 SIMD
                  </span>
                  <span
                    data-testid="bench-image-mpixels"
                    className="font-mono text-base font-bold text-fuchsia-300"
                  >
                    {benchmarkResult
                      ? `${benchmarkResult.image_mpixels_per_sec.toFixed(1)} MPx/s`
                      : '— MPx/s'}
                  </span>
                </div>
                <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-white/[0.06]">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-fuchsia-500 to-violet-300 transition-all duration-500"
                    style={{
                      width: benchmarkResult
                        ? `${Math.min(100, Math.max(12, (benchmarkResult.image_mpixels_per_sec / 250) * 100))}%`
                        : '0%',
                    }}
                  />
                </div>
              </div>

              {/* Metric 3: DAG Topological Planner */}
              <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3.5">
                <div className="flex items-baseline justify-between">
                  <span className="text-xs font-medium text-slate-300">
                    Planificateur Topologique DAG + Clés BLAKE3
                  </span>
                  <span
                    data-testid="bench-dag-us"
                    className="font-mono text-base font-bold text-emerald-300"
                  >
                    {benchmarkResult ? `${benchmarkResult.dag_plan_us.toFixed(1)} µs` : '— µs'}
                  </span>
                </div>
                <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-white/[0.06]">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-teal-300 transition-all duration-500"
                    style={{
                      width: benchmarkResult ? '92%' : '0%',
                    }}
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="mt-4 flex items-center justify-between border-t border-white/[0.07] pt-3 font-mono text-[11px] text-slate-400">
            <span>Buffer testé : {(bufferSizeKb / 1024).toFixed(0)} MB</span>
            <span>
              Temps total :{' '}
              <strong className="text-white">
                {benchmarkResult ? `${benchmarkResult.total_elapsed_ms.toFixed(1)} ms` : '—'}
              </strong>
            </span>
          </div>
        </div>

        {/* OPFS Storage Explorer (6 Cols) */}
        <div className="studio-panel flex flex-col overflow-hidden rounded-2xl xl:col-span-6">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] bg-[#0B0F17] px-5 py-3.5">
            <div className="flex items-center gap-2.5">
              <FolderOpen className="h-4 w-4 text-emerald-400" />
              <div>
                <h2 className="text-sm font-semibold text-white">
                  Explorateur Origin Private File System (OPFS)
                </h2>
                <p className="font-mono text-[11px] text-slate-400">
                  {opfsFiles.length} fichier(s) · {formatBytes(totalOpfsBytes)} mis en cache localement
                </p>
              </div>
            </div>

            <button
              type="button"
              data-testid="purge-opfs-btn"
              disabled={opfsLoading || opfsFiles.length === 0}
              onClick={() => {
                void handlePurgeOpfs();
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/35 bg-rose-500/12 px-3 py-1.5 text-xs font-medium text-rose-200 transition-colors hover:bg-rose-500/22 disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>Purger le cache OPFS</span>
            </button>
          </div>

          <div className="max-h-[310px] min-h-[240px] flex-1 overflow-y-auto">
            {opfsFiles.length === 0 ? (
              <div className="flex h-full min-h-[240px] flex-col items-center justify-center p-6 text-center text-xs text-slate-500">
                <Database className="mb-2 h-7 w-7 text-slate-600" />
                <p>Aucun fichier OPFS en cache pour le moment.</p>
                <p className="mt-1 text-[11px] text-slate-600">
                  Exécutez un traitement dans Quick Studio ou Workflow Builder pour observer la mise en cache déterministe BLAKE3.
                </p>
              </div>
            ) : (
              <table className="w-full border-collapse text-left text-xs">
                <thead className="sticky top-0 bg-[#0A0E16] font-mono text-[10px] uppercase text-slate-400">
                  <tr className="border-b border-white/[0.06]">
                    <th className="px-4 py-2">Chemin OPFS</th>
                    <th className="px-3 py-2">Taille</th>
                    <th className="px-4 py-2 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05]">
                  {opfsFiles.map((entry) => (
                    <tr key={entry.path} className="hover:bg-white/[0.025]">
                      <td className="max-w-[280px] truncate px-4 py-2.5 font-mono text-[11px] text-slate-200">
                        {entry.path}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] text-cyan-300">
                        {formatBytes(entry.size_bytes)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            title="Télécharger depuis OPFS"
                            onClick={() => {
                              void handleDownloadOpfsEntry(entry);
                            }}
                            className="rounded border border-white/10 bg-white/[0.04] p-1 text-slate-300 hover:text-cyan-300"
                          >
                            <Download className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            title="Supprimer cet objet"
                            onClick={() => {
                              void handleDeleteOpfsEntry(entry);
                            }}
                            className="rounded border border-white/10 bg-white/[0.04] p-1 text-slate-400 hover:text-rose-300"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>

      {/* Section 3: Cloud Rust Cluster (/health + /stats) & Live WebSocket Stream */}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
        {/* Cloud Rust Cluster Health & Local vs Cloud Ratio (5 Cols) */}
        <div className="studio-panel space-y-4 rounded-2xl p-5 xl:col-span-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <Server className="h-4 w-4 text-violet-400" />
              <h2 className="text-sm font-semibold text-white">
                Cluster Cloud Rust (Axum · Tokio · SQLite WAL)
              </h2>
            </div>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${
                serverHealth?.status === 'ok'
                  ? 'border-emerald-400/30 bg-emerald-500/12 text-emerald-300'
                  : 'border-white/10 bg-white/[0.04] text-slate-400'
              }`}
            >
              {serverHealth?.status === 'ok'
                ? `ONLINE · v${serverHealth.version}`
                : 'MODE LOCAL AUTONOME'}
            </span>
          </div>

          {/* Local 0 € vs Cloud Rust Execution Split Bar */}
          <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3.5">
            <div className="mb-2 flex items-center justify-between text-xs">
              <span className="font-medium text-emerald-300">
                LOCAL 0 € ({platformStats?.local_executions ?? sessionLocalExecutions} exéc.)
              </span>
              <span className="font-medium text-violet-300">
                CLOUD RUST ({platformStats?.cloud_executions ?? 0} jobs)
              </span>
            </div>
            <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-violet-500/30">
              <div
                className="h-full bg-gradient-to-r from-emerald-400 to-cyan-400 transition-all duration-500"
                style={{ width: `${localRatioPct}%` }}
              />
            </div>
            <div className="mt-2 flex items-center justify-between font-mono text-[11px] text-slate-400">
              <span>
                Volume traité :{' '}
                <strong className="text-slate-200">
                  {formatBytes(platformStats?.total_bytes_processed ?? 0)}
                </strong>
              </span>
              <span>
                Hits Cache BLAKE3 :{' '}
                <strong className="text-amber-300">
                  {platformStats?.cached_jobs ?? 0}
                </strong>
              </span>
            </div>
          </div>

          {/* Health Metrics Grid */}
          <div className="grid grid-cols-2 gap-2.5 font-mono text-xs">
            <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3">
              <div className="text-[10px] text-slate-400">WORKERS TOKIO</div>
              <div className="mt-1 text-sm font-semibold text-white">
                {serverHealth
                  ? `${serverHealth.active_workers} / ${serverHealth.max_workers} actifs`
                  : '—'}
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3">
              <div className="text-[10px] text-slate-400">FILE MPSC BACKPRESSURE</div>
              <div className="mt-1 text-sm font-semibold text-white">
                {serverHealth
                  ? `${serverHealth.queued_jobs} / ${serverHealth.queue_capacity}`
                  : '—'}
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3">
              <div className="text-[10px] text-slate-400">SQLITE JOURNAL</div>
              <div className="mt-1 text-sm font-semibold text-emerald-300">
                {serverHealth ? (serverHealth.sqlite_wal ? 'WAL Activé' : 'Standard') : '—'}
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3">
              <div className="text-[10px] text-slate-400">UPTIME SERVEUR</div>
              <div className="mt-1 text-sm font-semibold text-cyan-300">
                {serverHealth ? `${serverHealth.uptime_secs}s` : '—'}
              </div>
            </div>
          </div>
        </div>

        {/* Live WebSocket Event Stream (7 Cols) */}
        <div className="studio-panel flex flex-col overflow-hidden rounded-2xl xl:col-span-7">
          <div className="flex items-center justify-between border-b border-white/[0.08] bg-[#0B0F17] px-5 py-3.5">
            <div className="flex items-center gap-2.5">
              <Radio
                className={`h-4 w-4 ${wsConnected ? 'text-emerald-400' : 'text-slate-500'}`}
              />
              <div>
                <h2 className="text-sm font-semibold text-white">
                  Flux Télémétrie WebSocket Temps Réel (/api/v1/ws)
                </h2>
                <p className="font-mono text-[11px] text-slate-400">
                  État : <span className="text-cyan-300">{wsState}</span> · {wsEvents.length}{' '}
                  événement(s) capturés
                </p>
              </div>
            </div>

            {wsEvents.length > 0 ? (
              <button
                type="button"
                onClick={clearWsEvents}
                className="rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 font-mono text-[11px] text-slate-400 hover:text-white"
              >
                Effacer
              </button>
            ) : null}
          </div>

          <div className="max-h-[265px] min-h-[210px] flex-1 space-y-1.5 overflow-y-auto bg-[#07090E]/90 p-3.5 font-mono text-xs">
            {wsEvents.length === 0 ? (
              <div className="flex h-44 flex-col items-center justify-center text-center text-slate-500">
                <Activity className="mb-2 h-6 w-6 text-slate-600" />
                <span>En attente d’événements WebSocket depuis alkyvo-server…</span>
              </div>
            ) : (
              wsEvents.map((item) => {
                const summary = summarizeWsEvent(item.event);
                return (
                  <div
                    key={item.id}
                    className="flex items-start gap-2.5 rounded-lg border border-white/[0.05] bg-white/[0.02] px-3 py-2"
                  >
                    <span className="shrink-0 text-[10px] text-slate-500">
                      {item.receivedAt}
                    </span>
                    <span
                      className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${summary.badgeClass}`}
                    >
                      {item.event.type}
                    </span>
                    <span className="text-[11px] text-slate-200">{summary.text}</span>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* Section 4: Recent Cloud Rust Jobs & Artifact Downloads Table */}
      <div className="studio-panel overflow-hidden rounded-2xl">
        <div className="flex items-center justify-between border-b border-white/[0.08] bg-[#0B0F17] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <Cloud className="h-4 w-4 text-violet-400" />
            <h2 className="text-sm font-semibold text-white">
              Historique des Jobs Cloud Rust ({recentJobs.length})
            </h2>
          </div>
          <span className="font-mono text-[11px] text-slate-400">
            Déduplication BLAKE3 + Streaming ReaderStream
          </span>
        </div>

        {recentJobs.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">
            Aucun job Cloud Rust exécuté pour l’instant (les exécutions « Forcer Cloud Rust » apparaîtront ici avec leurs liens d’artefacts).
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="bg-[#0A0E16] font-mono text-[10px] uppercase text-slate-400">
                <tr className="border-b border-white/[0.06]">
                  <th className="px-4 py-2.5">Job ID</th>
                  <th className="px-4 py-2.5">Workflow</th>
                  <th className="px-4 py-2.5">Statut</th>
                  <th className="px-4 py-2.5">Clé Cache BLAKE3</th>
                  <th className="px-4 py-2.5">Latence / Débit</th>
                  <th className="px-4 py-2.5">Artefacts</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05]">
                {recentJobs.map((job) => (
                  <tr key={job.id} className="hover:bg-white/[0.02]">
                    <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[11px] text-slate-300">
                      {job.id.slice(0, 14)}
                    </td>
                    <td className="px-4 py-2.5 font-medium text-white">
                      {job.workflow_name}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <span
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${getJobStatusBadge(
                          job.status,
                        )}`}
                      >
                        {job.status === 'Completed' || job.status === 'Cached' ? (
                          <CheckCircle2 className="h-3 w-3" />
                        ) : null}
                        <span>{job.status}</span>
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[11px] text-slate-400">
                      {job.cache_key ? `${job.cache_key.slice(0, 12)}…` : '—'}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[11px] text-cyan-300">
                      {job.elapsed_ms} ms
                      {job.throughput_mbps > 0
                        ? ` · ${job.throughput_mbps.toFixed(1)} Mo/s`
                        : ''}
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="flex flex-wrap gap-1.5">
                        {job.output_artifacts.length > 0 ? (
                          job.output_artifacts.map((art) => (
                            <a
                              key={art.file_id + art.label}
                              href={art.download_url}
                              download
                              className="inline-flex items-center gap-1 rounded-md border border-cyan-400/30 bg-cyan-500/12 px-2 py-0.5 font-mono text-[10px] text-cyan-200 hover:bg-cyan-500/22"
                            >
                              <Download className="h-3 w-3" />
                              <span>{art.label}</span>
                            </a>
                          ))
                        ) : (
                          <span className="font-mono text-[10px] text-slate-500">
                            JSON inline
                          </span>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
