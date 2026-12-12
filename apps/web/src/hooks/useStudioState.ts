import { useCallback, useEffect, useRef, useState } from 'react';
import {
  apiGetHealth,
  apiGetStats,
  apiListJobs,
  connectTelemetrySocket,
  getWasmModule,
  probeClientHardware,
  type ServerHealthResponse,
  type WsConnectionState,
} from '../engine';
import type {
  HardwareDiagnostics,
  JobRecord,
  PlatformStats,
  WsEvent,
} from '../types/alkyvo';

export type StudioViewId = 'quick' | 'workflow' | 'monitor';

export type MediaPipelineKind = 'image' | 'audio' | 'document';

export type SampleAssetId = 'image' | 'audio' | 'document';

export interface SampleAssetDefinition {
  id: SampleAssetId;
  kind: MediaPipelineKind;
  label: string;
  shortLabel: string;
  fileName: string;
  url: string;
  mimeType: string;
  description: string;
}

export const SAMPLE_ASSETS: Record<SampleAssetId, SampleAssetDefinition> = {
  image: {
    id: 'image',
    kind: 'image',
    label: 'Portrait Studio (.png)',
    shortLabel: 'sample_subject.png',
    fileName: 'sample_subject.png',
    url: '/samples/sample_subject.png',
    mimeType: 'image/png',
    description: 'Détourage Vision IA + recomposition Rust Wasm SIMD < 15 ms',
  },
  audio: {
    id: 'audio',
    kind: 'audio',
    label: 'Voix Whisper (.wav)',
    shortLabel: 'sample_voice.wav',
    fileName: 'sample_voice.wav',
    url: '/samples/sample_voice.wav',
    mimeType: 'audio/wav',
    description: 'Décodage PCM 16 kHz + transcription Whisper WebGPU + SRT/VTT',
  },
  document: {
    id: 'document',
    kind: 'document',
    label: 'Facture Structurée (.pdf)',
    shortLabel: 'sample_invoice.pdf',
    fileName: 'sample_invoice.pdf',
    url: '/samples/sample_invoice.pdf',
    mimeType: 'application/pdf',
    description: 'Extraction PDF.js / OCR Wasm + tables CSV, montants & JSON',
  },
};

export async function fetchSampleFile(assetId: SampleAssetId): Promise<File> {
  const def = SAMPLE_ASSETS[assetId];
  const res = await fetch(def.url);
  if (!res.ok) {
    throw new Error(`Impossible de charger le fichier d'exemple ${def.url} (HTTP ${res.status})`);
  }
  const buf = await res.arrayBuffer();
  return new File([buf], def.fileName, { type: def.mimeType });
}

export function detectPipelineKind(file: File): MediaPipelineKind {
  const lower = file.name.toLowerCase();
  const mime = (file.type || '').toLowerCase();

  if (
    mime === 'application/pdf' ||
    lower.endsWith('.pdf') ||
    lower.endsWith('.txt') ||
    lower.endsWith('.md') ||
    lower.endsWith('.csv')
  ) {
    return 'document';
  }

  if (
    mime.startsWith('audio/') ||
    lower.endsWith('.wav') ||
    lower.endsWith('.mp3') ||
    lower.endsWith('.ogg') ||
    lower.endsWith('.m4a') ||
    lower.endsWith('.webm') ||
    lower.endsWith('.flac')
  ) {
    return 'audio';
  }

  if (
    mime.startsWith('image/') ||
    lower.endsWith('.png') ||
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.webp')
  ) {
    return 'image';
  }

  return 'document';
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatTimestampClock(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '00:00.0';
  const totalTenths = Math.floor(ms / 100);
  const tenths = totalTenths % 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const secs = totalSeconds % 60;
  const mins = Math.floor(totalSeconds / 60);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

export function triggerBlobDownload(
  content: Uint8Array | Blob | string,
  fileName: string,
  mimeType = 'application/octet-stream',
): void {
  let blob: Blob;
  if (content instanceof Blob) {
    blob = content;
  } else if (typeof content === 'string') {
    blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
  } else {
    const copy = new Uint8Array(content.byteLength);
    copy.set(content);
    blob = new Blob([copy.buffer], { type: mimeType });
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export interface WsEventLogItem {
  id: string;
  receivedAt: string;
  event: WsEvent;
}

const DEFAULT_HARDWARE: HardwareDiagnostics = {
  has_webgpu: false,
  vram_estimate_mb: 2048,
  hardware_concurrency: typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4,
  is_mobile: false,
  network_bandwidth_mbps: 120,
  file_size_bytes: 0,
  cross_origin_isolated:
    typeof window !== 'undefined' ? Boolean(window.crossOriginIsolated) : false,
  wasm_simd_supported: true,
  gpu_vendor: 'Probing...',
  gpu_architecture: 'wasm-simd128',
  gpu_description: 'Initialisation du profil matériel...',
  max_buffer_size_mb: 256,
  opfs_available: true,
  storage_quota_mb: 0,
  storage_usage_mb: 0,
  user_agent: typeof navigator !== 'undefined' ? navigator.userAgent : 'browser',
};

export interface StudioTelemetryState {
  hardware: HardwareDiagnostics;
  hardwareReady: boolean;
  wasmVersion: string | null;
  wsConnected: boolean;
  wsState: WsConnectionState;
  wsEvents: WsEventLogItem[];
  serverHealth: ServerHealthResponse | null;
  platformStats: PlatformStats | null;
  recentJobs: JobRecord[];
  sessionLocalSavingsEur: number;
  sessionLocalExecutions: number;
  totalSavingsEur: number;
  recordLocalExecution: (savedEur?: number) => void;
  refreshTelemetry: () => Promise<void>;
  clearWsEvents: () => void;
}

export function useStudioTelemetry(): StudioTelemetryState {
  const [hardware, setHardware] = useState<HardwareDiagnostics>(DEFAULT_HARDWARE);
  const [hardwareReady, setHardwareReady] = useState(false);
  const [wasmVersion, setWasmVersion] = useState<string | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [wsState, setWsState] = useState<WsConnectionState>('connecting');
  const [wsEvents, setWsEvents] = useState<WsEventLogItem[]>([]);
  const [serverHealth, setServerHealth] = useState<ServerHealthResponse | null>(null);
  const [platformStats, setPlatformStats] = useState<PlatformStats | null>(null);
  const [recentJobs, setRecentJobs] = useState<JobRecord[]>([]);
  const [sessionLocalSavingsEur, setSessionLocalSavingsEur] = useState(0);
  const [sessionLocalExecutions, setSessionLocalExecutions] = useState(0);
  const eventSeqRef = useRef(1);

  const refreshTelemetry = useCallback(async () => {
    const [hwResult, wasmRes, healthRes, statsRes, jobsRes] = await Promise.allSettled([
      probeClientHardware(),
      getWasmModule().then((m) => m.wasm_version()),
      apiGetHealth(),
      apiGetStats(),
      apiListJobs(30),
    ]);

    if (hwResult.status === 'fulfilled') {
      setHardware(hwResult.value);
      setHardwareReady(true);
    }
    if (wasmRes.status === 'fulfilled') {
      setWasmVersion(wasmRes.value);
    }
    if (healthRes.status === 'fulfilled') {
      setServerHealth(healthRes.value);
    }
    if (statsRes.status === 'fulfilled') {
      setPlatformStats(statsRes.value);
    }
    if (jobsRes.status === 'fulfilled') {
      setRecentJobs(jobsRes.value);
    }
  }, []);

  useEffect(() => {
    void refreshTelemetry();
  }, [refreshTelemetry]);

  useEffect(() => {
    const disconnect = connectTelemetrySocket(
      (ev) => {
        const now = new Date();
        const timeStr = now.toTimeString().slice(0, 8);
        const id = `ws_${Date.now()}_${eventSeqRef.current++}`;
        setWsEvents((prev) => [{ id, receivedAt: timeStr, event: ev }, ...prev.slice(0, 59)]);

        if (ev.type === 'WelcomeSnapshot') {
          setPlatformStats(ev.payload.stats);
          setRecentJobs(ev.payload.recent_jobs);
        } else if (ev.type === 'StatsUpdated') {
          setPlatformStats(ev.payload);
        } else if (ev.type === 'JobCompleted') {
          setRecentJobs((prev) => {
            const filtered = prev.filter((j) => j.id !== ev.payload.job.id);
            return [ev.payload.job, ...filtered].slice(0, 30);
          });
          void apiGetStats()
            .then((s) => setPlatformStats(s))
            .catch(() => undefined);
        } else if (ev.type === 'JobQueued' || ev.type === 'JobFailed') {
          void apiListJobs(30)
            .then((jobs) => setRecentJobs(jobs))
            .catch(() => undefined);
        }
      },
      (connected, state) => {
        setWsConnected(connected);
        setWsState(state);
        if (connected) {
          void apiGetHealth()
            .then((h) => setServerHealth(h))
            .catch(() => undefined);
        }
      },
    );

    return () => {
      disconnect();
    };
  }, []);

  const recordLocalExecution = useCallback((savedEur = 0.021) => {
    setSessionLocalSavingsEur((prev) => Math.round((prev + savedEur) * 1000) / 1000);
    setSessionLocalExecutions((prev) => prev + 1);
    void apiGetStats()
      .then((s) => setPlatformStats(s))
      .catch(() => undefined);
  }, []);

  const clearWsEvents = useCallback(() => {
    setWsEvents([]);
  }, []);

  const totalSavingsEur =
    platformStats && platformStats.estimated_cost_saved_eur > 0
      ? Math.max(platformStats.estimated_cost_saved_eur, sessionLocalSavingsEur)
      : sessionLocalSavingsEur;

  return {
    hardware,
    hardwareReady,
    wasmVersion,
    wsConnected,
    wsState,
    wsEvents,
    serverHealth,
    platformStats,
    recentJobs,
    sessionLocalSavingsEur,
    sessionLocalExecutions,
    totalSavingsEur,
    recordLocalExecution,
    refreshTelemetry,
    clearWsEvents,
  };
}
