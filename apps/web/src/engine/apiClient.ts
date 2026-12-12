import type {
  ClientHardwareProfile,
  DagGraph,
  ExecutionPlan,
  ExecutionTarget,
  JobRecord,
  PlatformStats,
  StoredFileRecord,
  WorkerProgressEvent,
  WsEvent,
} from '../types/alkyvo';
import { cloneToArrayBuffer } from './workerProtocol';

export interface ServerHealthResponse {
  status: string;
  version: string;
  uptime_secs: number;
  sqlite_wal: boolean;
  max_workers: number;
  active_workers: number;
  queue_capacity: number;
  queued_jobs: number;
  local_llm_available: boolean;
}

export interface LocalTelemetryPayload {
  target: ExecutionTarget;
  bytes_processed: number;
  elapsed_ms: number;
  saved_eur: number;
}

export interface SubmitCloudJobParams {
  file_id?: string | null;
  dag: DagGraph;
  input_text?: string;
  params?: Record<string, unknown>;
}

export type WsConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

const API_PREFIX = '/api/v1';

// Internal bus allowing `apiWaitForCloudJob` to receive instant zero-latency WebSocket node updates
const internalWsTapListeners = new Set<(event: WsEvent) => void>();

async function parseErrorMessage(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) {
      return `HTTP ${res.status} ${res.statusText}`;
    }
    try {
      const parsed = JSON.parse(text) as { error?: string; message?: string };
      if (typeof parsed.error === 'string' && parsed.error.length > 0) {
        return parsed.error;
      }
      if (typeof parsed.message === 'string' && parsed.message.length > 0) {
        return parsed.message;
      }
    } catch {
      // Plain text error body
    }
    return text.slice(0, 300);
  } catch {
    return `HTTP ${res.status} ${res.statusText}`;
  }
}

async function apiFetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res));
  }
  return (await res.json()) as T;
}

export async function apiGetHealth(): Promise<ServerHealthResponse> {
  return apiFetchJson<ServerHealthResponse>(`${API_PREFIX}/health`);
}

export async function apiGetStats(): Promise<PlatformStats> {
  return apiFetchJson<PlatformStats>(`${API_PREFIX}/stats`);
}

/**
 * Reports a local `0 €` WebGPU/Wasm execution to `alkyvo-server` telemetry.
 * Strictly non-throwing so offline/local-only studio operation is never interrupted.
 */
export async function apiReportLocalTelemetry(payload: LocalTelemetryPayload): Promise<void> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 4000);
  try {
    await fetch(`${API_PREFIX}/stats/telemetry`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch {
    // Best-effort telemetry: swallow offline network errors silently
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function apiUploadFile(
  file: File | Blob | Uint8Array,
  fileName?: string,
  mimeType?: string,
): Promise<StoredFileRecord> {
  const formData = new FormData();

  if (typeof File !== 'undefined' && file instanceof File) {
    formData.append('file', file, fileName ?? file.name);
  } else if (file instanceof Uint8Array) {
    const blob = new Blob([cloneToArrayBuffer(file)], {
      type: mimeType ?? 'application/octet-stream',
    });
    formData.append('file', blob, fileName ?? 'upload.bin');
  } else {
    const resolvedName = fileName ?? 'upload.bin';
    formData.append('file', file, resolvedName);
  }

  const res = await fetch(`${API_PREFIX}/files`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
    },
    body: formData,
  });

  if (!res.ok) {
    throw new Error(await parseErrorMessage(res));
  }

  return (await res.json()) as StoredFileRecord;
}

export async function apiListFiles(): Promise<StoredFileRecord[]> {
  const raw = await apiFetchJson<StoredFileRecord[] | { files?: StoredFileRecord[] }>(
    `${API_PREFIX}/files`,
  );
  if (Array.isArray(raw)) {
    return raw;
  }
  return Array.isArray(raw?.files) ? raw.files : [];
}

export async function apiDownloadFileBytes(downloadUrl: string): Promise<Uint8Array> {
  const normalizedUrl = downloadUrl.startsWith('/') || downloadUrl.startsWith('http')
    ? downloadUrl
    : `${API_PREFIX}/files/${encodeURIComponent(downloadUrl)}/download`;

  const res = await fetch(normalizedUrl);
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res));
  }
  const buf = await res.arrayBuffer();
  return new Uint8Array(buf);
}

export async function apiPlanDagCloud(
  dag: DagGraph,
  hardware: ClientHardwareProfile,
  inputHash?: string,
): Promise<ExecutionPlan> {
  return apiFetchJson<ExecutionPlan>(`${API_PREFIX}/dag/plan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      dag,
      hardware,
      input_hash: inputHash ?? '0'.repeat(64),
    }),
  });
}

export async function apiSubmitCloudJob(params: SubmitCloudJobParams): Promise<JobRecord> {
  return apiFetchJson<JobRecord>(`${API_PREFIX}/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file_id: params.file_id ?? null,
      dag: params.dag,
      ...(params.input_text !== undefined ? { input_text: params.input_text } : {}),
      ...(params.params !== undefined ? { params: params.params } : {}),
    }),
  });
}

export async function apiListJobs(limit = 50): Promise<JobRecord[]> {
  const raw = await apiFetchJson<JobRecord[] | { jobs?: JobRecord[] }>(
    `${API_PREFIX}/jobs?limit=${Math.max(1, Math.trunc(limit))}`,
  );
  if (Array.isArray(raw)) {
    return raw;
  }
  return Array.isArray(raw?.jobs) ? raw.jobs : [];
}

export async function apiGetJob(jobId: string): Promise<JobRecord> {
  return apiFetchJson<JobRecord>(`${API_PREFIX}/jobs/${encodeURIComponent(jobId)}`);
}

export async function apiWaitForCloudJob(
  jobId: string,
  onProgress?: (event: WorkerProgressEvent) => void,
  timeoutMs = 180_000,
): Promise<JobRecord> {
  const startMs = Date.now();

  return new Promise<JobRecord>((resolve, reject) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      settled = true;
      internalWsTapListeners.delete(onWsEvent);
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    };

    const finishResolve = (job: JobRecord) => {
      if (settled) return;
      cleanup();
      onProgress?.({
        stage: job.status === 'Cached' ? 'Cloud Rust BLAKE3 cache hit' : 'Cloud Rust job completed',
        progress_pct: 100,
        target: 'CloudRustWorker',
        elapsed_ms: job.elapsed_ms,
      });
      resolve(job);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      cleanup();
      reject(err);
    };

    const onWsEvent = (ev: WsEvent) => {
      if (settled) return;
      if (ev.type === 'NodeProgress' && ev.payload.job_id === jobId) {
        onProgress?.({
          stage: `${ev.payload.label} (${ev.payload.status})`,
          progress_pct: ev.payload.progress_pct,
          node_id: ev.payload.node_id,
          target: ev.payload.target,
          elapsed_ms: ev.payload.elapsed_ms,
        });
      } else if (ev.type === 'JobCompleted' && ev.payload.job.id === jobId) {
        finishResolve(ev.payload.job);
      } else if (ev.type === 'JobFailed' && ev.payload.job_id === jobId) {
        finishReject(new Error(ev.payload.error || `Cloud job ${jobId} failed`));
      }
    };

    internalWsTapListeners.add(onWsEvent);

    const pollOnce = async () => {
      if (settled) return;
      if (Date.now() - startMs > timeoutMs) {
        finishReject(new Error(`Timed out waiting for Cloud Rust job ${jobId}`));
        return;
      }

      try {
        const job = await apiGetJob(jobId);
        if (settled) return;

        if (job.status === 'Completed' || job.status === 'Cached') {
          finishResolve(job);
          return;
        }
        if (job.status === 'Failed') {
          finishReject(new Error(job.error || `Cloud Rust job ${jobId} failed`));
          return;
        }

        onProgress?.({
          stage:
            job.status === 'Queued'
              ? 'Queued on Cloud Rust worker cluster'
              : 'Executing on Cloud Rust worker',
          progress_pct: Math.max(5, Math.min(98, job.progress_pct || 15)),
          node_id: job.current_node_id ?? undefined,
          target: 'CloudRustWorker',
          elapsed_ms: job.elapsed_ms,
        });
      } catch (err) {
        // Allow transient poll retry while within timeout window
        if (Date.now() - startMs > timeoutMs) {
          finishReject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      }

      if (!settled) {
        pollTimer = setTimeout(() => {
          void pollOnce();
        }, 320);
      }
    };

    void pollOnce();
  });
}

function unwrapDagGraphRecord(item: unknown): DagGraph | null {
  if (!item || typeof item !== 'object') {
    return null;
  }
  const obj = item as Record<string, unknown>;
  if (Array.isArray(obj.nodes) && Array.isArray(obj.edges) && typeof obj.id === 'string') {
    return obj as unknown as DagGraph;
  }
  if (obj.dag && typeof obj.dag === 'object') {
    return unwrapDagGraphRecord(obj.dag);
  }
  if (typeof obj.dag_json === 'string') {
    try {
      return unwrapDagGraphRecord(JSON.parse(obj.dag_json));
    } catch {
      return null;
    }
  }
  return null;
}

export async function apiListWorkflows(): Promise<DagGraph[]> {
  const raw = await apiFetchJson<unknown>(`${API_PREFIX}/workflows`);
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { workflows?: unknown[] }).workflows)
      ? (raw as { workflows: unknown[] }).workflows
      : [];

  const graphs: DagGraph[] = [];
  for (const item of list) {
    const graph = unwrapDagGraphRecord(item);
    if (graph) {
      graphs.push(graph);
    }
  }
  return graphs;
}

export async function apiSaveWorkflow(dag: DagGraph): Promise<DagGraph> {
  const saved = await apiFetchJson<unknown>(`${API_PREFIX}/workflows`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(dag),
  });
  return unwrapDagGraphRecord(saved) ?? dag;
}

export async function apiDeleteWorkflow(id: string): Promise<void> {
  const res = await fetch(`${API_PREFIX}/workflows/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(await parseErrorMessage(res));
  }
}

function resolveTelemetryWsUrl(): string {
  if (typeof window === 'undefined' || !window.location) {
    return 'ws://127.0.0.1:3001/api/v1/ws';
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}${API_PREFIX}/ws`;
}

export function connectTelemetrySocket(
  onEvent: (event: WsEvent) => void,
  onStatusChange?: (connected: boolean, state: WsConnectionState) => void,
): () => void {
  if (typeof WebSocket === 'undefined') {
    onStatusChange?.(false, 'disconnected');
    return () => undefined;
  }

  let disposed = false;
  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;

  const scheduleReconnect = () => {
    if (disposed) return;
    const baseDelay = Math.min(15_000, 600 * Math.pow(1.8, reconnectAttempt));
    const jitter = Math.round(Math.random() * 250);
    reconnectAttempt++;
    onStatusChange?.(false, 'reconnecting');

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      openConnection();
    }, baseDelay + jitter);
  };

  const openConnection = () => {
    if (disposed) return;
    onStatusChange?.(false, reconnectAttempt === 0 ? 'connecting' : 'reconnecting');

    try {
      const ws = new WebSocket(resolveTelemetryWsUrl());
      socket = ws;

      ws.onopen = () => {
        if (disposed) {
          ws.close();
          return;
        }
        reconnectAttempt = 0;
        onStatusChange?.(true, 'connected');
      };

      ws.onmessage = (msgEvt) => {
        if (disposed || typeof msgEvt.data !== 'string') {
          return;
        }
        try {
          const parsed = JSON.parse(msgEvt.data) as WsEvent;
          if (parsed && typeof parsed === 'object' && 'type' in parsed) {
            for (const tap of internalWsTapListeners) {
              try {
                tap(parsed);
              } catch {
                // Isolate tap listener failures
              }
            }
            onEvent(parsed);
          }
        } catch {
          // Ignore malformed non-JSON frames
        }
      };

      ws.onerror = () => {
        // Browser always invokes onclose right after onerror
      };

      ws.onclose = () => {
        if (socket === ws) {
          socket = null;
        }
        if (disposed) {
          onStatusChange?.(false, 'disconnected');
          return;
        }
        scheduleReconnect();
      };
    } catch {
      scheduleReconnect();
    }
  };

  openConnection();

  return () => {
    disposed = true;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (socket) {
      const active = socket;
      socket = null;
      try {
        active.onclose = null;
        active.close();
      } catch {
        // Ignore close errors
      }
    }
    onStatusChange?.(false, 'disconnected');
  };
}
