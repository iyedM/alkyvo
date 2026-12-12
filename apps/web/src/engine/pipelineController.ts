import { OFFICIAL_WORKFLOW_PRESETS } from '../presets/workflows';
import type {
  AudioPipelineOutput,
  ClientHardwareProfile,
  DagGraph,
  DagNode,
  DocumentPipelineOutput,
  ExecutionPlan,
  ExecutionTarget,
  HardwareDiagnostics,
  ImagePipelineOptions,
  ImagePipelineOutput,
  JobRecord,
  NodeKind,
  RoutingPolicy,
  StructuredDocumentResult,
  SubtitleSegment,
  TranscriptSummaryResult,
  WavMetadata,
  WorkerProgressEvent,
} from '../types/alkyvo';
import {
  apiDownloadFileBytes,
  apiReportLocalTelemetry,
  apiSubmitCloudJob,
  apiUploadFile,
  apiWaitForCloudJob,
} from './apiClient';
import { probeClientHardware } from './hardware';
import { opfsReadFile, opfsWriteFile } from './opfs';
import { extractImageTextViaOcr, extractPdfTextAndPreview } from './pdfOcr';
import {
  computeCacheKeyWasm,
  getWasmModule,
  hashBytesBlake3,
  planWorkflowDag,
} from './wasmClient';
import {
  cloneToArrayBuffer,
  formatToMime,
  readEncodedImageDimensions,
  toStandaloneArrayBuffer,
  type MediaWorkerRequest,
  type MediaWorkerResponse,
  type WorkerDocumentParsePayload,
  type WorkerImageResultPayload,
} from './workerProtocol';

// ============================================================================
// Public Option & Result Types
// ============================================================================

export interface AudioPipelineOptions {
  routing_policy?: RoutingPolicy;
  model_id?: string;
  language?: string;
  offset_ms?: number;
  max_chars_per_line?: number;
  bypass_cache?: boolean;
  onProgress?: (event: WorkerProgressEvent) => void;
}

export interface ExtendedImagePipelineOptions extends Partial<ImagePipelineOptions> {
  routing_policy?: RoutingPolicy;
  model_id?: string;
  bypass_cache?: boolean;
  onProgress?: (event: WorkerProgressEvent) => void;
}

export interface RecomposeImageParams {
  original: File | Blob | Uint8Array;
  mask_alpha: Uint8Array;
  mask_width: number;
  mask_height: number;
  options: Partial<ImagePipelineOptions>;
  mime_type?: string;
  blake3_hash?: string;
}

export interface DocumentPipelineOptions {
  routing_policy?: RoutingPolicy;
  ocr_lang?: string;
  bypass_cache?: boolean;
  onProgress?: (event: WorkerProgressEvent) => void;
}

export interface DagNodeExecutionReport {
  node_id: string;
  kind: NodeKind;
  label: string;
  target: ExecutionTarget;
  status: 'Completed' | 'Cached' | 'Failed';
  elapsed_ms: number;
  cache_key: string;
  output_summary: string;
}

export interface WorkflowExecutionResult {
  workflow_id: string;
  plan: ExecutionPlan;
  total_elapsed_ms: number;
  target_summary: ExecutionTarget;
  node_reports: Record<string, DagNodeExecutionReport>;
  audio_output?: AudioPipelineOutput;
  image_output?: ImagePipelineOutput;
  document_output?: DocumentPipelineOutput;
  cloud_job?: JobRecord;
}

export interface ExecuteWorkflowOptions {
  hardware?: ClientHardwareProfile;
  bypass_cache?: boolean;
  onProgress?: (event: WorkerProgressEvent) => void;
}

// ============================================================================
// Dedicated Media Web Worker Pool
// ============================================================================

interface PendingWorkerJob {
  requestId: string;
  request: MediaWorkerRequest;
  transfer: Transferable[];
  onProgress?: (event: WorkerProgressEvent) => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  resolve: (value: any) => void;
  reject: (reason: Error) => void;
}

interface PooledWorkerSlot {
  id: number;
  worker: Worker;
  activeJob: PendingWorkerJob | null;
}

class MediaWorkerPool {
  private readonly maxWorkers: number;
  private readonly slots: PooledWorkerSlot[] = [];
  private readonly waitQueue: PendingWorkerJob[] = [];
  private nextSlotId = 1;
  private nextReqCounter = 1;

  constructor() {
    const cores =
      typeof navigator !== 'undefined' && navigator.hardwareConcurrency
        ? navigator.hardwareConcurrency
        : 2;
    this.maxWorkers = Math.min(4, Math.max(2, cores));
  }

  nextRequestId(prefix: string): string {
    return `${prefix}_${Date.now()}_${this.nextReqCounter++}`;
  }

  dispatch<T>(
    request: MediaWorkerRequest,
    transfer: Transferable[] = [],
    onProgress?: (event: WorkerProgressEvent) => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const job: PendingWorkerJob = {
        requestId: request.requestId,
        request,
        transfer,
        onProgress,
        resolve,
        reject,
      };

      const idleSlot = this.slots.find((s) => s.activeJob === null);
      if (idleSlot) {
        this.assignJobToSlot(idleSlot, job);
        return;
      }

      if (this.slots.length < this.maxWorkers) {
        const newSlot = this.spawnSlot();
        this.assignJobToSlot(newSlot, job);
        return;
      }

      this.waitQueue.push(job);
    });
  }

  terminateAll(): void {
    for (const slot of this.slots) {
      if (slot.activeJob) {
        slot.activeJob.reject(new Error('Media worker pool terminated'));
        slot.activeJob = null;
      }
      slot.worker.terminate();
    }
    this.slots.length = 0;

    while (this.waitQueue.length > 0) {
      const queued = this.waitQueue.shift()!;
      queued.reject(new Error('Media worker pool terminated'));
    }
  }

  private spawnSlot(): PooledWorkerSlot {
    const worker = new Worker(new URL('./workers/media.worker.ts', import.meta.url), {
      type: 'module',
    });

    const slot: PooledWorkerSlot = {
      id: this.nextSlotId++,
      worker,
      activeJob: null,
    };

    worker.onmessage = (event: MessageEvent<MediaWorkerResponse>) => {
      const msg = event.data;
      const job = slot.activeJob;
      if (!msg || !job || msg.requestId !== job.requestId) {
        return;
      }

      if (msg.type === 'PROGRESS') {
        job.onProgress?.(msg.event);
        return;
      }

      slot.activeJob = null;
      if (msg.type === 'ERROR') {
        job.reject(new Error(msg.error));
      } else {
        job.resolve(msg.payload);
      }

      this.pumpQueue(slot);
    };

    worker.onerror = (errEvt) => {
      const failedJob = slot.activeJob;
      slot.activeJob = null;
      const idx = this.slots.indexOf(slot);
      if (idx !== -1) {
        this.slots.splice(idx, 1);
      }
      try {
        worker.terminate();
      } catch {
        // Ignore terminate error
      }

      if (failedJob) {
        failedJob.reject(
          new Error(errEvt.message || 'Unhandled error inside media.worker.ts'),
        );
      }

      if (this.waitQueue.length > 0 && this.slots.length < this.maxWorkers) {
        const replacement = this.spawnSlot();
        this.pumpQueue(replacement);
      }
    };

    this.slots.push(slot);
    return slot;
  }

  private assignJobToSlot(slot: PooledWorkerSlot, job: PendingWorkerJob): void {
    slot.activeJob = job;
    slot.worker.postMessage(job.request, job.transfer);
  }

  private pumpQueue(slot: PooledWorkerSlot): void {
    if (slot.activeJob !== null) {
      return;
    }
    const nextJob = this.waitQueue.shift();
    if (nextJob) {
      this.assignJobToSlot(slot, nextJob);
    }
  }
}

const workerPool = new MediaWorkerPool();

export function terminateMediaWorkerPool(): void {
  workerPool.terminateAll();
}

// ============================================================================
// Shared Input Normalization, Hardware Cache & Media Format Helpers
// ============================================================================

let cachedHardwareDiagnostics: HardwareDiagnostics | null = null;

async function getHardwareProfile(fileSizeBytes: number): Promise<HardwareDiagnostics> {
  if (!cachedHardwareDiagnostics) {
    cachedHardwareDiagnostics = await probeClientHardware(fileSizeBytes);
  }
  return {
    ...cachedHardwareDiagnostics,
    file_size_bytes: fileSizeBytes,
  };
}

interface NormalizedBinaryInput {
  bytes: Uint8Array;
  fileName: string;
  mimeType: string;
}

function sanitizeFileName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^_+/, '');
  return cleaned.length > 0 ? cleaned : `asset_${Date.now()}.bin`;
}

function detectMimeFromBytesAndName(bytes: Uint8Array, fileName: string, fallback: string): string {
  if (bytes.byteLength >= 12) {
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    ) {
      return 'image/png';
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      return 'image/jpeg';
    }
    if (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
    if (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x41 &&
      bytes[10] === 0x56 &&
      bytes[11] === 0x45
    ) {
      return 'audio/wav';
    }
    if (
      bytes[0] === 0x25 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x44 &&
      bytes[3] === 0x46 &&
      bytes[4] === 0x2d
    ) {
      return 'application/pdf';
    }
  }

  const lower = fileName.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.webm')) return 'audio/webm';
  if (lower.endsWith('.flac')) return 'audio/flac';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.txt') || lower.endsWith('.md') || lower.endsWith('.csv')) {
    return 'text/plain';
  }
  return fallback;
}

async function normalizeBinaryInput(
  input: File | Blob | Uint8Array,
  defaultName: string,
  defaultMime: string,
): Promise<NormalizedBinaryInput> {
  if (input instanceof Uint8Array) {
    const copy = new Uint8Array(input.byteLength);
    copy.set(input);
    const mimeType = detectMimeFromBytesAndName(copy, defaultName, defaultMime);
    return { bytes: copy, fileName: defaultName, mimeType };
  }

  const fileName =
    typeof File !== 'undefined' && input instanceof File && input.name
      ? sanitizeFileName(input.name)
      : defaultName;
  const arr = await input.arrayBuffer();
  const bytes = new Uint8Array(arr);
  const mimeType =
    input.type && input.type.length > 0
      ? input.type
      : detectMimeFromBytesAndName(bytes, fileName, defaultMime);

  return { bytes, fileName, mimeType };
}

function isRiffWav(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 44 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  );
}

function isPdfBytes(bytes: Uint8Array, fileName: string, mimeType: string): boolean {
  if (
    bytes.byteLength >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return true;
  }
  return mimeType === 'application/pdf' || fileName.toLowerCase().endsWith('.pdf');
}

function normalizeImageOptions(partial?: Partial<ImagePipelineOptions>): ImagePipelineOptions {
  return {
    backdrop_mode: partial?.backdrop_mode ?? 'transparent',
    solid_color: partial?.solid_color ?? [15, 23, 42, 255],
    gradient_end_color: partial?.gradient_end_color ?? [56, 189, 248, 255],
    feather_radius: partial?.feather_radius ?? 1,
    resize_width: partial?.resize_width ?? null,
    resize_height: partial?.resize_height ?? null,
    brightness: partial?.brightness ?? 0,
    contrast: partial?.contrast ?? 0,
    grayscale: partial?.grayscale ?? false,
    output_format: partial?.output_format ?? 'png',
    use_ai_cutout: partial?.use_ai_cutout ?? true,
  };
}

/**
 * Decodes compressed browser audio formats (.mp3, .ogg, .m4a, .webm, .flac)
 * to 16,000 Hz mono Float32Array via AudioContext + OfflineAudioContext.
 */
async function decodeAudioTo16kMonoBrowser(
  audioBytes: Uint8Array,
): Promise<{ pcm16k: Float32Array; durationSecs: number }> {
  const AudioCtxCtor =
    typeof AudioContext !== 'undefined'
      ? AudioContext
      : (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;

  if (!AudioCtxCtor || typeof OfflineAudioContext === 'undefined') {
    throw new Error('Web Audio API (AudioContext / OfflineAudioContext) is unavailable for non-WAV decoding');
  }

  const audioCtx = new AudioCtxCtor();
  try {
    const decoded = await audioCtx.decodeAudioData(cloneToArrayBuffer(audioBytes));
    const targetSampleRate = 16000;
    const targetFrames = Math.max(1, Math.ceil(decoded.duration * targetSampleRate));
    const offlineCtx = new OfflineAudioContext(1, targetFrames, targetSampleRate);

    const source = offlineCtx.createBufferSource();
    source.buffer = decoded;
    source.connect(offlineCtx.destination);
    source.start(0);

    const rendered = await offlineCtx.startRendering();
    const channelData = rendered.getChannelData(0);
    const ownedPcm = new Float32Array(channelData.length);
    ownedPcm.set(channelData);

    return {
      pcm16k: ownedPcm,
      durationSecs: decoded.duration,
    };
  } finally {
    await audioCtx.close().catch(() => undefined);
  }
}

async function stageInputInOpfs(fileName: string, bytes: Uint8Array): Promise<void> {
  try {
    await opfsWriteFile(`inputs/${sanitizeFileName(fileName)}`, bytes);
  } catch {
    // Non-fatal OPFS staging error
  }
}

async function readOpfsJson<T>(path: string): Promise<T | null> {
  try {
    const raw = await opfsReadFile(path);
    const text = new TextDecoder().decode(raw);
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

async function writeOpfsJson(path: string, value: unknown): Promise<void> {
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    await opfsWriteFile(path, bytes);
  } catch {
    // Non-fatal cache write failure
  }
}

// ============================================================================
// Cloud Rust Job Dispatchers & Output Parsers
// ============================================================================

async function runAudioViaCloud(
  norm: NormalizedBinaryInput,
  blake3Hash: string,
  opts: AudioPipelineOptions,
  onProgress?: (event: WorkerProgressEvent) => void,
): Promise<{ output: AudioPipelineOutput; job: JobRecord }> {
  const t0 = performance.now();
  onProgress?.({
    stage: 'Uploading audio to Cloud Rust server',
    progress_pct: 10,
    target: 'CloudRustWorker',
  });

  const stored = await apiUploadFile(norm.bytes, norm.fileName, norm.mimeType);
  const baseDag = structuredClone(OFFICIAL_WORKFLOW_PRESETS[0]);
  baseDag.routing_policy = 'ForceCloud';

  const jobSubmitted = await apiSubmitCloudJob({
    file_id: stored.id,
    dag: baseDag,
    params: {
      offset_ms: opts.offset_ms ?? 0,
      max_chars_per_line: opts.max_chars_per_line ?? 42,
      language: opts.language ?? 'auto',
    },
  });

  const completedJob =
    jobSubmitted.status === 'Completed' || jobSubmitted.status === 'Cached'
      ? jobSubmitted
      : await apiWaitForCloudJob(jobSubmitted.id, onProgress);

  const resObj = (completedJob.result_json ?? {}) as Record<string, unknown>;
  let segments: SubtitleSegment[] = Array.isArray(resObj.segments)
    ? (resObj.segments as SubtitleSegment[])
    : [];

  let srt = typeof resObj.srt === 'string' ? resObj.srt : '';
  let vtt = typeof resObj.vtt === 'string' ? resObj.vtt : '';
  let durationSecs =
    typeof resObj.duration_secs === 'number' ? resObj.duration_secs : 0;
  let peaks: number[] = Array.isArray(resObj.peaks) ? (resObj.peaks as number[]) : [];
  let summary = resObj.summary as TranscriptSummaryResult | undefined;

  // Download .srt / .vtt artifacts if server emitted them as file artifacts
  for (const artifact of completedJob.output_artifacts) {
    if (!srt && (artifact.label.toLowerCase().includes('srt') || artifact.mime_type.includes('subrip'))) {
      const srtBytes = await apiDownloadFileBytes(artifact.download_url);
      srt = new TextDecoder().decode(srtBytes);
    } else if (!vtt && (artifact.label.toLowerCase().includes('vtt') || artifact.mime_type.includes('vtt'))) {
      const vttBytes = await apiDownloadFileBytes(artifact.download_url);
      vtt = new TextDecoder().decode(vttBytes);
    }
  }

  // Fill any missing formatted fields using shared deterministic Rust Wasm core
  if (segments.length === 0 || !srt || !vtt || !summary) {
    try {
      const wasm = await getWasmModule();
      if (isRiffWav(norm.bytes) && (peaks.length === 0 || durationSecs === 0)) {
        const meta = JSON.parse(wasm.extract_wav_metadata_wasm(norm.bytes, 96)) as WavMetadata;
        if (durationSecs === 0) durationSecs = meta.duration_secs;
        if (peaks.length === 0) peaks = meta.peaks;
      }
      if (segments.length === 0) {
        segments = [
          {
            index: 1,
            start_ms: 0,
            end_ms: Math.max(1000, Math.round(durationSecs * 1000)),
            text:
              typeof resObj.clean_text === 'string' && resObj.clean_text.length > 0
                ? resObj.clean_text
                : `Cloud Rust processed audio (${norm.fileName})`,
          },
        ];
      }
      const segJson = JSON.stringify(segments);
      if (!srt) {
        srt = wasm.format_subtitles_wasm(
          segJson,
          'srt',
          opts.offset_ms ?? 0,
          opts.max_chars_per_line ?? 42,
        );
      }
      if (!vtt) {
        vtt = wasm.format_subtitles_wasm(
          segJson,
          'vtt',
          opts.offset_ms ?? 0,
          opts.max_chars_per_line ?? 42,
        );
      }
      if (!summary || typeof summary !== 'object' || !('clean_text' in summary)) {
        summary = JSON.parse(wasm.summarize_transcript_wasm(segJson)) as TranscriptSummaryResult;
      }
    } catch {
      // Fallback summary object if Wasm not required
    }
  }

  const finalSummary: TranscriptSummaryResult = summary ?? {
    clean_text: segments.map((s) => s.text).join(' '),
    summary: segments.map((s) => s.text).join(' '),
    key_points: segments.slice(0, 3).map((s) => s.text),
    word_count: segments.reduce((acc, s) => acc + s.text.split(/\s+/).filter(Boolean).length, 0),
    duration_secs: durationSecs,
    estimated_wpm: 130,
    chapters: [],
  };

  const elapsedMs = completedJob.elapsed_ms > 0
    ? completedJob.elapsed_ms
    : Math.max(1, Math.round(performance.now() - t0));

  return {
    job: completedJob,
    output: {
      blake3_hash: stored.blake3_hash || blake3Hash,
      target: 'CloudRustWorker',
      model_id: 'cloud-rust-audio',
      elapsed_ms: elapsedMs,
      duration_secs: durationSecs,
      peaks: peaks.length > 0 ? peaks : new Array<number>(64).fill(0.35),
      segments,
      srt,
      vtt,
      clean_text: finalSummary.clean_text,
      summary: finalSummary,
      cached: completedJob.status === 'Cached',
    },
  };
}

async function runImageViaCloud(
  norm: NormalizedBinaryInput,
  blake3Hash: string,
  imgOptions: ImagePipelineOptions,
  onProgress?: (event: WorkerProgressEvent) => void,
): Promise<{ output: ImagePipelineOutput; job: JobRecord }> {
  const t0 = performance.now();
  onProgress?.({
    stage: 'Uploading image to Cloud Rust server',
    progress_pct: 10,
    target: 'CloudRustWorker',
  });

  const stored = await apiUploadFile(norm.bytes, norm.fileName, norm.mimeType);
  const dag = structuredClone(OFFICIAL_WORKFLOW_PRESETS[1]);
  dag.routing_policy = 'ForceCloud';

  for (const node of dag.nodes) {
    if (node.kind === 'AiBackgroundRemoval') {
      node.params = {
        ...node.params,
        feather_radius: imgOptions.feather_radius ?? 1,
        enabled: imgOptions.use_ai_cutout !== false,
      };
    } else if (node.kind === 'RustImageTransform') {
      node.params = {
        ...node.params,
        backdrop_mode: imgOptions.backdrop_mode,
        solid_color: imgOptions.solid_color,
        gradient_end_color: imgOptions.gradient_end_color,
        resize_width: imgOptions.resize_width ?? null,
        resize_height: imgOptions.resize_height ?? null,
        brightness: imgOptions.brightness ?? 0,
        contrast: imgOptions.contrast ?? 0,
        grayscale: imgOptions.grayscale ?? false,
      };
    } else if (node.kind === 'ImageEncode') {
      node.params = {
        ...node.params,
        output_format: imgOptions.output_format ?? 'png',
      };
    }
  }

  const submitted = await apiSubmitCloudJob({
    file_id: stored.id,
    dag,
    params: imgOptions as unknown as Record<string, unknown>,
  });

  const completedJob =
    submitted.status === 'Completed' || submitted.status === 'Cached'
      ? submitted
      : await apiWaitForCloudJob(submitted.id, onProgress);

  const imgArtifact =
    completedJob.output_artifacts.find((a) => a.mime_type.startsWith('image/')) ??
    completedJob.output_artifacts[0];

  if (!imgArtifact) {
    throw new Error('Cloud Rust image job completed without an output image artifact');
  }

  const outputBytes = await apiDownloadFileBytes(imgArtifact.download_url);
  const origDims = readEncodedImageDimensions(norm.bytes);
  const outDims = readEncodedImageDimensions(outputBytes);
  const originalWidth = origDims?.width ?? outDims?.width ?? 0;
  const originalHeight = origDims?.height ?? outDims?.height ?? 0;
  const outputWidth = outDims?.width ?? originalWidth;
  const outputHeight = outDims?.height ?? originalHeight;

  const ext = imgOptions.output_format ?? 'png';
  const opfsPath = `outputs/cloud-image-${blake3Hash.slice(0, 12)}.${ext}`;
  await opfsWriteFile(opfsPath, outputBytes).catch(() => undefined);

  const elapsedMs = completedJob.elapsed_ms > 0
    ? completedJob.elapsed_ms
    : Math.max(1, Math.round(performance.now() - t0));

  return {
    job: completedJob,
    output: {
      blake3_hash: stored.blake3_hash || blake3Hash,
      target: 'CloudRustWorker',
      model_id: 'cloud-rust-image',
      elapsed_ms: elapsedMs,
      original_width: originalWidth,
      original_height: originalHeight,
      output_width: outputWidth,
      output_height: outputHeight,
      output_bytes: outputBytes,
      output_mime: imgArtifact.mime_type || formatToMime(imgOptions.output_format),
      opfs_path: opfsPath,
      cached: completedJob.status === 'Cached',
    },
  };
}

async function runDocumentViaCloud(
  norm: NormalizedBinaryInput,
  blake3Hash: string,
  opts: DocumentPipelineOptions,
  onProgress?: (event: WorkerProgressEvent) => void,
): Promise<{ output: DocumentPipelineOutput; job: JobRecord }> {
  const t0 = performance.now();
  let preExtractedText: string | undefined;
  let pageCount = 1;
  let previewImageUrl: string | undefined;

  // Pre-extract visual layout / OCR in browser if input is PDF or image scan so Cloud Rust parser has full fidelity
  if (isPdfBytes(norm.bytes, norm.fileName, norm.mimeType)) {
    try {
      const pdfRes = await extractPdfTextAndPreview(norm.bytes, onProgress);
      preExtractedText = pdfRes.rawText;
      pageCount = pdfRes.pageCount;
      previewImageUrl = pdfRes.previewImageUrl;
    } catch {
      // Allow server-side extraction if browser PDF render skipped
    }
  } else if (norm.mimeType.startsWith('image/')) {
    try {
      const ocrRes = await extractImageTextViaOcr(
        norm.bytes,
        norm.mimeType,
        opts.ocr_lang ?? 'eng',
        onProgress,
      );
      preExtractedText = ocrRes.rawText;
      previewImageUrl = ocrRes.previewImageUrl;
    } catch {
      // Allow server-side fallback
    }
  }

  onProgress?.({
    stage: 'Uploading document to Cloud Rust server',
    progress_pct: 45,
    target: 'CloudRustWorker',
  });

  const stored = await apiUploadFile(norm.bytes, norm.fileName, norm.mimeType);
  const dag = structuredClone(OFFICIAL_WORKFLOW_PRESETS[2]);
  dag.routing_policy = 'ForceCloud';

  const submitted = await apiSubmitCloudJob({
    file_id: stored.id,
    dag,
    input_text: preExtractedText,
  });

  const completedJob =
    submitted.status === 'Completed' || submitted.status === 'Cached'
      ? submitted
      : await apiWaitForCloudJob(submitted.id, onProgress);

  const resJson = (completedJob.result_json ?? {}) as Record<string, unknown>;
  let structured: StructuredDocumentResult | undefined;

  if (
    resJson &&
    typeof resJson === 'object' &&
    'clean_markdown' in resJson &&
    Array.isArray(resJson.tables)
  ) {
    structured = resJson as unknown as StructuredDocumentResult;
  } else if (
    resJson.structured &&
    typeof resJson.structured === 'object' &&
    'clean_markdown' in (resJson.structured as Record<string, unknown>)
  ) {
    structured = resJson.structured as StructuredDocumentResult;
  }

  const rawText =
    typeof resJson.raw_text === 'string' && resJson.raw_text.length > 0
      ? resJson.raw_text
      : preExtractedText ?? '';

  if (!structured) {
    const wasm = await getWasmModule();
    structured = JSON.parse(
      wasm.extract_structured_document_wasm(rawText),
    ) as StructuredDocumentResult;
  }

  const elapsedMs = completedJob.elapsed_ms > 0
    ? completedJob.elapsed_ms
    : Math.max(1, Math.round(performance.now() - t0));

  return {
    job: completedJob,
    output: {
      blake3_hash: stored.blake3_hash || blake3Hash,
      target: 'CloudRustWorker',
      engine: 'cloud-rust',
      elapsed_ms: elapsedMs,
      page_count: typeof resJson.page_count === 'number' ? resJson.page_count : pageCount,
      raw_text: rawText,
      structured,
      preview_image_url: previewImageUrl,
      cached: completedJob.status === 'Cached',
    },
  };
}

// ============================================================================
// Public 1-Click Studio Pipelines
// ============================================================================

export async function runAudioPipeline(
  input: File | Blob | Uint8Array,
  optionsOrProgress?: AudioPipelineOptions | ((event: WorkerProgressEvent) => void),
  onProgressArg?: (event: WorkerProgressEvent) => void,
): Promise<AudioPipelineOutput> {
  const opts: AudioPipelineOptions =
    typeof optionsOrProgress === 'function' ? {} : (optionsOrProgress ?? {});
  const onProgress =
    typeof optionsOrProgress === 'function'
      ? optionsOrProgress
      : (onProgressArg ?? opts.onProgress);

  const norm = await normalizeBinaryInput(input, 'audio.wav', 'audio/wav');
  await stageInputInOpfs(norm.fileName, norm.bytes);

  const routingPolicy: RoutingPolicy = opts.routing_policy ?? 'AutoHybrid';
  const modelId = opts.model_id ?? 'Xenova/whisper-tiny';
  const language = opts.language ?? 'auto';
  const offsetMs = opts.offset_ms ?? 0;
  const maxCharsPerLine = opts.max_chars_per_line ?? 42;

  const blake3Hash = await hashBytesBlake3(norm.bytes);
  const cacheKey = await computeCacheKeyWasm(blake3Hash, 'AudioPipeline', {
    routingPolicy,
    modelId,
    language,
    offsetMs,
    maxCharsPerLine,
  });

  const cachePath = `cache/audio-${cacheKey}.json`;
  if (!opts.bypass_cache) {
    const cached = await readOpfsJson<AudioPipelineOutput>(cachePath);
    if (cached && cached.srt && Array.isArray(cached.segments)) {
      onProgress?.({
        stage: 'Instant BLAKE3 OPFS cache hit',
        progress_pct: 100,
        target: cached.target,
        elapsed_ms: 1,
      });
      return { ...cached, cached: true };
    }
  }

  if (routingPolicy === 'ForceCloud') {
    const { output } = await runAudioViaCloud(norm, blake3Hash, opts, onProgress);
    await writeOpfsJson(cachePath, output);
    return output;
  }

  const hw = await getHardwareProfile(norm.bytes.byteLength);

  try {
    const requestId = workerPool.nextRequestId('audio');
    let result: AudioPipelineOutput;

    if (isRiffWav(norm.bytes)) {
      const wavTransferBuf = cloneToArrayBuffer(norm.bytes);
      result = await workerPool.dispatch<AudioPipelineOutput>(
        {
          type: 'RUN_AUDIO',
          requestId,
          audioBytes: wavTransferBuf,
          blake3HashHint: blake3Hash,
          preferWebGpu: hw.has_webgpu,
          modelId,
          language,
          offsetMs,
          maxCharsPerLine,
        },
        [wavTransferBuf],
        onProgress,
      );
    } else {
      onProgress?.({
        stage: 'Decoding compressed audio to 16 kHz mono PCM',
        progress_pct: 10,
        target: 'LocalWasmSimd',
      });
      const decoded = await decodeAudioTo16kMonoBrowser(norm.bytes);
      const pcmBuffer = toStandaloneArrayBuffer(decoded.pcm16k);
      result = await workerPool.dispatch<AudioPipelineOutput>(
        {
          type: 'RUN_AUDIO',
          requestId,
          pcm16kBuffer: pcmBuffer,
          pcm16kLength: decoded.pcm16k.length,
          durationSecsHint: decoded.durationSecs,
          blake3HashHint: blake3Hash,
          preferWebGpu: hw.has_webgpu,
          modelId,
          language,
          offsetMs,
          maxCharsPerLine,
        },
        [pcmBuffer],
        onProgress,
      );
    }

    await writeOpfsJson(cachePath, result);
    await opfsWriteFile(
      `outputs/subtitles-${blake3Hash.slice(0, 10)}.srt`,
      new TextEncoder().encode(result.srt),
    ).catch(() => undefined);

    void apiReportLocalTelemetry({
      target: result.target,
      bytes_processed: norm.bytes.byteLength,
      elapsed_ms: result.elapsed_ms,
      saved_eur: 0.024,
    });

    return result;
  } catch (localErr) {
    if (routingPolicy === 'AutoHybrid') {
      const { output } = await runAudioViaCloud(norm, blake3Hash, opts, onProgress);
      await writeOpfsJson(cachePath, output);
      return output;
    }
    throw localErr;
  }
}

interface CachedImageMeta {
  blake3_hash: string;
  target: ExecutionTarget;
  model_id: string;
  elapsed_ms: number;
  original_width: number;
  original_height: number;
  output_width: number;
  output_height: number;
  output_mime: string;
  mask_width?: number;
  mask_height?: number;
  opfs_path?: string;
  has_mask: boolean;
}

export async function runImagePipeline(
  input: File | Blob | Uint8Array,
  optionsOrProgress?: ExtendedImagePipelineOptions | ((event: WorkerProgressEvent) => void),
  onProgressArg?: (event: WorkerProgressEvent) => void,
): Promise<ImagePipelineOutput> {
  const rawOpts: ExtendedImagePipelineOptions =
    typeof optionsOrProgress === 'function' ? {} : (optionsOrProgress ?? {});
  const onProgress =
    typeof optionsOrProgress === 'function'
      ? optionsOrProgress
      : (onProgressArg ?? rawOpts.onProgress);

  const norm = await normalizeBinaryInput(input, 'image.png', 'image/png');
  await stageInputInOpfs(norm.fileName, norm.bytes);

  const routingPolicy: RoutingPolicy = rawOpts.routing_policy ?? 'AutoHybrid';
  const modelId = rawOpts.model_id ?? 'Xenova/modnet';
  const imgOptions = normalizeImageOptions(rawOpts);

  const blake3Hash = await hashBytesBlake3(norm.bytes);
  const cacheKey = await computeCacheKeyWasm(blake3Hash, 'ImagePipeline', {
    routingPolicy,
    modelId,
    ...imgOptions,
  });

  const metaCachePath = `cache/img-meta-${cacheKey}.json`;
  const binCachePath = `cache/img-out-${cacheKey}.bin`;
  const maskCachePath = `cache/img-mask-${blake3Hash}.bin`;

  if (!rawOpts.bypass_cache) {
    const cachedMeta = await readOpfsJson<CachedImageMeta>(metaCachePath);
    if (cachedMeta) {
      try {
        const outputBytes = await opfsReadFile(binCachePath);
        let maskAlpha: Uint8Array | undefined;
        if (cachedMeta.has_mask) {
          maskAlpha = await opfsReadFile(maskCachePath).catch(() => undefined);
        }
        onProgress?.({
          stage: 'Instant BLAKE3 OPFS cache hit',
          progress_pct: 100,
          target: cachedMeta.target,
          elapsed_ms: 1,
        });
        return {
          blake3_hash: cachedMeta.blake3_hash,
          target: cachedMeta.target,
          model_id: cachedMeta.model_id,
          elapsed_ms: cachedMeta.elapsed_ms,
          original_width: cachedMeta.original_width,
          original_height: cachedMeta.original_height,
          output_width: cachedMeta.output_width,
          output_height: cachedMeta.output_height,
          output_bytes: outputBytes,
          output_mime: cachedMeta.output_mime,
          mask_alpha: maskAlpha,
          mask_width: cachedMeta.mask_width,
          mask_height: cachedMeta.mask_height,
          opfs_path: cachedMeta.opfs_path,
          cached: true,
        };
      } catch {
        // Cache binary missing; proceed to fresh compute
      }
    }
  }

  if (routingPolicy === 'ForceCloud') {
    const { output } = await runImageViaCloud(norm, blake3Hash, imgOptions, onProgress);
    return output;
  }

  const hw = await getHardwareProfile(norm.bytes.byteLength);

  try {
    const requestId = workerPool.nextRequestId('image');
    const transferImageBuf = cloneToArrayBuffer(norm.bytes);

    const workerRes = await workerPool.dispatch<WorkerImageResultPayload>(
      {
        type: 'RUN_IMAGE',
        requestId,
        imageBytes: transferImageBuf,
        mimeType: norm.mimeType,
        options: imgOptions,
        preferWebGpu: hw.has_webgpu,
        modelId,
      },
      [transferImageBuf],
      onProgress,
    );

    const outputBytes = new Uint8Array(workerRes.output_buffer);
    const maskAlpha = workerRes.mask_buffer ? new Uint8Array(workerRes.mask_buffer) : undefined;
    const ext = imgOptions.output_format ?? 'png';
    const opfsPath = `outputs/cutout-${blake3Hash.slice(0, 12)}.${ext}`;

    await Promise.all([
      opfsWriteFile(opfsPath, outputBytes).catch(() => undefined),
      opfsWriteFile(binCachePath, outputBytes).catch(() => undefined),
      maskAlpha
        ? opfsWriteFile(maskCachePath, maskAlpha).catch(() => undefined)
        : Promise.resolve(),
      writeOpfsJson(metaCachePath, {
        blake3_hash: workerRes.blake3_hash,
        target: workerRes.target,
        model_id: workerRes.model_id,
        elapsed_ms: workerRes.elapsed_ms,
        original_width: workerRes.original_width,
        original_height: workerRes.original_height,
        output_width: workerRes.output_width,
        output_height: workerRes.output_height,
        output_mime: workerRes.output_mime,
        mask_width: workerRes.mask_width,
        mask_height: workerRes.mask_height,
        opfs_path: opfsPath,
        has_mask: Boolean(maskAlpha),
      } satisfies CachedImageMeta),
    ]);

    void apiReportLocalTelemetry({
      target: workerRes.target,
      bytes_processed: norm.bytes.byteLength,
      elapsed_ms: workerRes.elapsed_ms,
      saved_eur: 0.019,
    });

    return {
      blake3_hash: workerRes.blake3_hash,
      target: workerRes.target,
      model_id: workerRes.model_id,
      elapsed_ms: workerRes.elapsed_ms,
      original_width: workerRes.original_width,
      original_height: workerRes.original_height,
      output_width: workerRes.output_width,
      output_height: workerRes.output_height,
      output_bytes: outputBytes,
      output_mime: workerRes.output_mime,
      mask_alpha: maskAlpha,
      mask_width: workerRes.mask_width,
      mask_height: workerRes.mask_height,
      opfs_path: opfsPath,
      cached: false,
    };
  } catch (localErr) {
    if (routingPolicy === 'AutoHybrid') {
      const { output } = await runImageViaCloud(norm, blake3Hash, imgOptions, onProgress);
      return output;
    }
    throw localErr;
  }
}

function isRecomposeParamsObject(
  arg: File | Blob | Uint8Array | RecomposeImageParams,
): arg is RecomposeImageParams {
  return (
    typeof arg === 'object' &&
    arg !== null &&
    !(arg instanceof Uint8Array) &&
    (typeof Blob === 'undefined' || !(arg instanceof Blob)) &&
    'original' in arg &&
    'mask_alpha' in arg
  );
}

/**
 * Ultra-fast (< 15 ms) Rust Wasm alpha matte re-composition for interactive backdrop,
 * color, feather, resize, and output format switching without re-running neural inference.
 */
export async function recomposeImageBackdrop(
  originalOrParams: File | Blob | Uint8Array | RecomposeImageParams,
  maskAlphaArg?: Uint8Array,
  maskWidthArg?: number,
  maskHeightArg?: number,
  optionsArg?: Partial<ImagePipelineOptions>,
): Promise<ImagePipelineOutput> {
  let originalInput: File | Blob | Uint8Array;
  let maskAlpha: Uint8Array;
  let maskWidth: number;
  let maskHeight: number;
  let partialOpts: Partial<ImagePipelineOptions> | undefined;
  let blake3Hint: string | undefined;

  if (isRecomposeParamsObject(originalOrParams)) {
    originalInput = originalOrParams.original;
    maskAlpha = originalOrParams.mask_alpha;
    maskWidth = originalOrParams.mask_width;
    maskHeight = originalOrParams.mask_height;
    partialOpts = originalOrParams.options;
    blake3Hint = originalOrParams.blake3_hash;
  } else {
    if (!maskAlphaArg || typeof maskWidthArg !== 'number' || typeof maskHeightArg !== 'number') {
      throw new Error(
        'recomposeImageBackdrop requires (original, maskAlpha, maskWidth, maskHeight, options)',
      );
    }
    originalInput = originalOrParams;
    maskAlpha = maskAlphaArg;
    maskWidth = maskWidthArg;
    maskHeight = maskHeightArg;
    partialOpts = optionsArg;
  }

  const norm = await normalizeBinaryInput(originalInput, 'original.png', 'image/png');
  const imgOptions = normalizeImageOptions(partialOpts);
  const requestId = workerPool.nextRequestId('recompose');

  // Clone buffers before zero-copy transfer so caller's cached maskAlpha & original remain intact for repeated switches
  const origBuf = cloneToArrayBuffer(norm.bytes);
  const maskBuf = cloneToArrayBuffer(maskAlpha);

  const workerRes = await workerPool.dispatch<WorkerImageResultPayload>(
    {
      type: 'RECOMPOSE_IMAGE',
      requestId,
      originalBytes: origBuf,
      mimeType: norm.mimeType,
      maskAlphaBuffer: maskBuf,
      maskWidth,
      maskHeight,
      options: imgOptions,
      blake3HashHint: blake3Hint,
    },
    [origBuf, maskBuf],
  );

  const outputBytes = new Uint8Array(workerRes.output_buffer);
  const preservedMask = workerRes.mask_buffer
    ? new Uint8Array(workerRes.mask_buffer)
    : maskAlpha;

  const ext = imgOptions.output_format ?? 'png';
  const opfsPath = `outputs/cutout-${workerRes.blake3_hash.slice(0, 12)}.${ext}`;
  await opfsWriteFile(opfsPath, outputBytes).catch(() => undefined);

  return {
    blake3_hash: workerRes.blake3_hash,
    target: 'LocalWasmSimd',
    model_id: workerRes.model_id,
    elapsed_ms: workerRes.elapsed_ms,
    original_width: workerRes.original_width,
    original_height: workerRes.original_height,
    output_width: workerRes.output_width,
    output_height: workerRes.output_height,
    output_bytes: outputBytes,
    output_mime: workerRes.output_mime,
    mask_alpha: preservedMask,
    mask_width: maskWidth,
    mask_height: maskHeight,
    opfs_path: opfsPath,
    cached: false,
  };
}

export async function runDocumentPipeline(
  input: File | Blob | Uint8Array,
  optionsOrProgress?: DocumentPipelineOptions | ((event: WorkerProgressEvent) => void),
  onProgressArg?: (event: WorkerProgressEvent) => void,
): Promise<DocumentPipelineOutput> {
  const opts: DocumentPipelineOptions =
    typeof optionsOrProgress === 'function' ? {} : (optionsOrProgress ?? {});
  const onProgress =
    typeof optionsOrProgress === 'function'
      ? optionsOrProgress
      : (onProgressArg ?? opts.onProgress);

  const t0 = performance.now();
  const norm = await normalizeBinaryInput(input, 'document.pdf', 'application/pdf');
  await stageInputInOpfs(norm.fileName, norm.bytes);

  const routingPolicy: RoutingPolicy = opts.routing_policy ?? 'AutoHybrid';
  const ocrLang = opts.ocr_lang ?? 'eng';

  const blake3Hash = await hashBytesBlake3(norm.bytes);
  const cacheKey = await computeCacheKeyWasm(blake3Hash, 'DocumentPipeline', {
    routingPolicy,
    ocrLang,
  });

  const cachePath = `cache/doc-${cacheKey}.json`;
  if (!opts.bypass_cache) {
    const cached = await readOpfsJson<DocumentPipelineOutput>(cachePath);
    if (cached && cached.structured && typeof cached.raw_text === 'string') {
      onProgress?.({
        stage: 'Instant BLAKE3 OPFS cache hit',
        progress_pct: 100,
        target: cached.target,
        elapsed_ms: 1,
      });
      return { ...cached, cached: true };
    }
  }

  if (routingPolicy === 'ForceCloud') {
    const { output } = await runDocumentViaCloud(norm, blake3Hash, opts, onProgress);
    await writeOpfsJson(cachePath, output);
    return output;
  }

  try {
    let rawText = '';
    let pageCount = 1;
    let previewImageUrl: string | undefined;
    let engine: DocumentPipelineOutput['engine'] = 'pdfjs+rust-wasm';

    if (isPdfBytes(norm.bytes, norm.fileName, norm.mimeType)) {
      const pdfExtracted = await extractPdfTextAndPreview(norm.bytes, onProgress);
      rawText = pdfExtracted.rawText;
      pageCount = pdfExtracted.pageCount;
      previewImageUrl = pdfExtracted.previewImageUrl;
      engine = pdfExtracted.usedOcrFallback
        ? 'tesseract-ocr+rust-wasm'
        : 'pdfjs+rust-wasm';
    } else if (norm.mimeType.startsWith('image/')) {
      const ocrExtracted = await extractImageTextViaOcr(
        norm.bytes,
        norm.mimeType,
        ocrLang,
        onProgress,
      );
      rawText = ocrExtracted.rawText;
      pageCount = 1;
      previewImageUrl = ocrExtracted.previewImageUrl;
      engine = 'tesseract-ocr+rust-wasm';
    } else {
      rawText = new TextDecoder().decode(norm.bytes);
      pageCount = 1;
      engine = 'pdfjs+rust-wasm';
    }

    const requestId = workerPool.nextRequestId('doc');
    const parsed = await workerPool.dispatch<WorkerDocumentParsePayload>(
      {
        type: 'RUN_DOCUMENT_PARSE',
        requestId,
        rawText,
      },
      [],
      onProgress,
    );

    const elapsedMs = Math.max(1, Math.round(performance.now() - t0));
    const output: DocumentPipelineOutput = {
      blake3_hash: blake3Hash,
      target: 'LocalWasmSimd',
      engine,
      elapsed_ms: elapsedMs,
      page_count: pageCount,
      raw_text: rawText,
      structured: parsed.structured,
      preview_image_url: previewImageUrl,
      cached: false,
    };

    await Promise.all([
      writeOpfsJson(cachePath, output),
      opfsWriteFile(
        `outputs/doc-${blake3Hash.slice(0, 10)}.md`,
        new TextEncoder().encode(parsed.structured.clean_markdown),
      ).catch(() => undefined),
      parsed.structured.csv
        ? opfsWriteFile(
            `outputs/doc-${blake3Hash.slice(0, 10)}.csv`,
            new TextEncoder().encode(parsed.structured.csv),
          ).catch(() => undefined)
        : Promise.resolve(),
    ]);

    void apiReportLocalTelemetry({
      target: 'LocalWasmSimd',
      bytes_processed: norm.bytes.byteLength,
      elapsed_ms: elapsedMs,
      saved_eur: 0.015,
    });

    return output;
  } catch (localErr) {
    if (routingPolicy === 'AutoHybrid') {
      const { output } = await runDocumentViaCloud(norm, blake3Hash, opts, onProgress);
      await writeOpfsJson(cachePath, output);
      return output;
    }
    throw localErr;
  }
}

// ============================================================================
// Visual Workflow Builder DAG Executor (`@xyflow/react`)
// ============================================================================

interface DagRuntimeContext {
  audioPcm?: Float32Array;
  audioDurationSecs?: number;
  audioPeaks?: number[];
  audioResult?: AudioPipelineOutput;
  segments?: SubtitleSegment[];
  srt?: string;
  vtt?: string;
  transcriptSummary?: TranscriptSummaryResult;
  imageOriginalBytes?: Uint8Array;
  imageOriginalMime?: string;
  imageCurrentBytes?: Uint8Array;
  imageCurrentMime?: string;
  imageMaskAlpha?: Uint8Array;
  imageMaskWidth?: number;
  imageMaskHeight?: number;
  imageResult?: ImagePipelineOutput;
  rawText?: string;
  pageCount?: number;
  previewImageUrl?: string;
  docEngine?: DocumentPipelineOutput['engine'];
  structuredDoc?: StructuredDocumentResult;
  documentResult?: DocumentPipelineOutput;
}

function classifyWorkflowDomain(dag: DagGraph): 'audio' | 'image' | 'document' | 'generic' {
  const kinds = new Set(dag.nodes.map((n) => n.kind));
  if (
    kinds.has('WhisperTranscribe') ||
    kinds.has('AudioDecode') ||
    kinds.has('SubtitleFormatter')
  ) {
    return 'audio';
  }
  if (
    kinds.has('AiBackgroundRemoval') ||
    kinds.has('RustImageTransform') ||
    kinds.has('ImageDecode') ||
    kinds.has('ImageEncode')
  ) {
    return 'image';
  }
  if (kinds.has('PdfOcrExtractor') || kinds.has('StructuredDataParser')) {
    return 'document';
  }
  return 'generic';
}

export async function executeWorkflowDag(
  dag: DagGraph,
  inputFile: File | Blob | Uint8Array,
  optionsOrProgress?: ExecuteWorkflowOptions | ((event: WorkerProgressEvent) => void),
  onProgressArg?: (event: WorkerProgressEvent) => void,
): Promise<WorkflowExecutionResult> {
  const opts: ExecuteWorkflowOptions =
    typeof optionsOrProgress === 'function' ? {} : (optionsOrProgress ?? {});
  const onProgress =
    typeof optionsOrProgress === 'function'
      ? optionsOrProgress
      : (onProgressArg ?? opts.onProgress);

  const workflowStart = performance.now();
  const norm = await normalizeBinaryInput(inputFile, 'workflow-input.bin', 'application/octet-stream');
  await stageInputInOpfs(norm.fileName, norm.bytes);

  const inputHash = await hashBytesBlake3(norm.bytes);
  const hardware = opts.hardware ?? (await getHardwareProfile(norm.bytes.byteLength));
  const plan = await planWorkflowDag(dag, hardware, inputHash);

  if (!plan.is_valid) {
    throw new Error(`Workflow "${dag.name}" contains an invalid DAG topology`);
  }

  const nodeById = new Map<string, DagNode>(dag.nodes.map((n) => [n.id, n]));
  const plannedById = new Map(plan.ordered_nodes.map((p) => [p.node_id, p]));
  const nodeReports: Record<string, DagNodeExecutionReport> = {};
  const domain = classifyWorkflowDomain(dag);

  const computeNodes = plan.ordered_nodes.filter(
    (n) => n.kind !== 'FileInput' && n.kind !== 'CloudSyncExport',
  );
  const isFullCloudExecution =
    dag.routing_policy === 'ForceCloud' ||
    (computeNodes.length > 0 &&
      computeNodes.every((n) => n.assigned_target === 'CloudRustWorker'));

  // Full Cloud Rust Cluster Execution Path
  if (isFullCloudExecution) {
    for (const inputNode of plan.ordered_nodes.filter((n) => n.kind === 'FileInput')) {
      onProgress?.({
        stage: `Staging ${inputNode.label}`,
        progress_pct: 6,
        node_id: inputNode.node_id,
        target: 'CloudRustWorker',
        elapsed_ms: 2,
      });
    }

    let preExtractedDocText: string | undefined;
    let docPageCount = 1;
    let docPreviewUrl: string | undefined;

    if (domain === 'document') {
      if (isPdfBytes(norm.bytes, norm.fileName, norm.mimeType)) {
        const pdfRes = await extractPdfTextAndPreview(norm.bytes, onProgress).catch(() => null);
        if (pdfRes) {
          preExtractedDocText = pdfRes.rawText;
          docPageCount = pdfRes.pageCount;
          docPreviewUrl = pdfRes.previewImageUrl;
        }
      } else if (norm.mimeType.startsWith('image/')) {
        const ocrNode = dag.nodes.find((n) => n.kind === 'PdfOcrExtractor');
        const lang = typeof ocrNode?.params?.ocr_lang === 'string' ? ocrNode.params.ocr_lang : 'eng';
        const ocrRes = await extractImageTextViaOcr(norm.bytes, norm.mimeType, lang, onProgress).catch(
          () => null,
        );
        if (ocrRes) {
          preExtractedDocText = ocrRes.rawText;
          docPreviewUrl = ocrRes.previewImageUrl;
        }
      }
    }

    const storedFile = await apiUploadFile(norm.bytes, norm.fileName, norm.mimeType);
    const submittedJob = await apiSubmitCloudJob({
      file_id: storedFile.id,
      dag,
      input_text: preExtractedDocText,
    });

    const completedJob =
      submittedJob.status === 'Completed' || submittedJob.status === 'Cached'
        ? submittedJob
        : await apiWaitForCloudJob(submittedJob.id, onProgress);

    const perNodeMs = Math.max(
      1,
      Math.round((completedJob.elapsed_ms || 20) / Math.max(1, plan.ordered_nodes.length)),
    );

    for (let i = 0; i < plan.ordered_nodes.length; i++) {
      const pn = plan.ordered_nodes[i];
      const pct = Math.round(((i + 1) / plan.ordered_nodes.length) * 100);
      nodeReports[pn.node_id] = {
        node_id: pn.node_id,
        kind: pn.kind,
        label: pn.label,
        target: 'CloudRustWorker',
        status: completedJob.status === 'Cached' ? 'Cached' : 'Completed',
        elapsed_ms: perNodeMs,
        cache_key: pn.cache_key,
        output_summary: 'Executed on Cloud Rust worker cluster',
      };
      onProgress?.({
        stage: `Completed ${pn.label}`,
        progress_pct: pct,
        node_id: pn.node_id,
        target: 'CloudRustWorker',
        elapsed_ms: perNodeMs,
      });
    }

    let audioOutput: AudioPipelineOutput | undefined;
    let imageOutput: ImagePipelineOutput | undefined;
    let documentOutput: DocumentPipelineOutput | undefined;

    if (domain === 'image' && completedJob.output_artifacts.length > 0) {
      const art =
        completedJob.output_artifacts.find((a) => a.mime_type.startsWith('image/')) ??
        completedJob.output_artifacts[0];
      const outBytes = await apiDownloadFileBytes(art.download_url);
      const origDims = readEncodedImageDimensions(norm.bytes);
      const outDims = readEncodedImageDimensions(outBytes);
      imageOutput = {
        blake3_hash: storedFile.blake3_hash || inputHash,
        target: 'CloudRustWorker',
        model_id: 'cloud-rust-image',
        elapsed_ms: completedJob.elapsed_ms,
        original_width: origDims?.width ?? outDims?.width ?? 0,
        original_height: origDims?.height ?? outDims?.height ?? 0,
        output_width: outDims?.width ?? origDims?.width ?? 0,
        output_height: outDims?.height ?? origDims?.height ?? 0,
        output_bytes: outBytes,
        output_mime: art.mime_type || 'image/png',
        cached: completedJob.status === 'Cached',
      };
    } else if (domain === 'document') {
      const wasm = await getWasmModule();
      const resObj = (completedJob.result_json ?? {}) as Record<string, unknown>;
      const rawText =
        typeof resObj.raw_text === 'string' && resObj.raw_text.length > 0
          ? resObj.raw_text
          : preExtractedDocText ?? '';
      const structured =
        resObj && 'clean_markdown' in resObj && Array.isArray(resObj.tables)
          ? (resObj as unknown as StructuredDocumentResult)
          : (JSON.parse(wasm.extract_structured_document_wasm(rawText)) as StructuredDocumentResult);
      documentOutput = {
        blake3_hash: storedFile.blake3_hash || inputHash,
        target: 'CloudRustWorker',
        engine: 'cloud-rust',
        elapsed_ms: completedJob.elapsed_ms,
        page_count: docPageCount,
        raw_text: rawText,
        structured,
        preview_image_url: docPreviewUrl,
        cached: completedJob.status === 'Cached',
      };
    } else if (domain === 'audio') {
      const wasm = await getWasmModule();
      const resObj = (completedJob.result_json ?? {}) as Record<string, unknown>;
      const segments: SubtitleSegment[] = Array.isArray(resObj.segments)
        ? (resObj.segments as SubtitleSegment[])
        : [
            {
              index: 1,
              start_ms: 0,
              end_ms: 2000,
              text: typeof resObj.clean_text === 'string' ? resObj.clean_text : norm.fileName,
            },
          ];
      const segJson = JSON.stringify(segments);
      const srt =
        typeof resObj.srt === 'string'
          ? resObj.srt
          : wasm.format_subtitles_wasm(segJson, 'srt', 0, 42);
      const vtt =
        typeof resObj.vtt === 'string'
          ? resObj.vtt
          : wasm.format_subtitles_wasm(segJson, 'vtt', 0, 42);
      const summary =
        resObj.summary && typeof resObj.summary === 'object'
          ? (resObj.summary as TranscriptSummaryResult)
          : (JSON.parse(wasm.summarize_transcript_wasm(segJson)) as TranscriptSummaryResult);
      audioOutput = {
        blake3_hash: storedFile.blake3_hash || inputHash,
        target: 'CloudRustWorker',
        model_id: 'cloud-rust-audio',
        elapsed_ms: completedJob.elapsed_ms,
        duration_secs: summary.duration_secs,
        peaks: Array.isArray(resObj.peaks) ? (resObj.peaks as number[]) : new Array<number>(64).fill(0.4),
        segments,
        srt,
        vtt,
        clean_text: summary.clean_text,
        summary,
        cached: completedJob.status === 'Cached',
      };
    }

    return {
      workflow_id: dag.id,
      plan,
      total_elapsed_ms: Math.max(1, Math.round(performance.now() - workflowStart)),
      target_summary: 'CloudRustWorker',
      node_reports: nodeReports,
      audio_output: audioOutput,
      image_output: imageOutput,
      document_output: documentOutput,
      cloud_job: completedJob,
    };
  }

  // Topological Stage-by-Stage Local & Hybrid Execution Path
  const ctx: DagRuntimeContext = {
    imageOriginalBytes: norm.bytes,
    imageOriginalMime: norm.mimeType,
    imageCurrentBytes: norm.bytes,
    imageCurrentMime: norm.mimeType,
  };

  let completedNodeCount = 0;
  const totalNodeCount = Math.max(1, plan.ordered_nodes.length);
  let usedWebGpu = false;

  const executeSingleNode = async (nodeId: string): Promise<void> => {
    const node = nodeById.get(nodeId);
    const planned = plannedById.get(nodeId);
    if (!node || !planned) {
      return;
    }

    const nodeStart = performance.now();
    const startPct = Math.min(95, Math.round((completedNodeCount / totalNodeCount) * 100));
    let actualTarget: ExecutionTarget =
      planned.assigned_target === 'CloudRustWorker' && dag.routing_policy === 'ForceLocal'
        ? 'LocalWasmSimd'
        : planned.assigned_target;

    onProgress?.({
      stage: `Running ${node.label}`,
      progress_pct: startPct,
      node_id: node.id,
      target: actualTarget,
      elapsed_ms: 0,
    });

    let outputSummary = 'Completed';

    switch (node.kind) {
      case 'FileInput': {
        actualTarget = 'LocalWasmSimd';
        outputSummary = `Ingested ${(norm.bytes.byteLength / 1024).toFixed(1)} KB (BLAKE3 ${inputHash.slice(0, 10)}…)`;
        break;
      }

      case 'AudioDecode': {
        actualTarget = 'LocalWasmSimd';
        const targetRate =
          typeof node.params.target_sample_rate === 'number'
            ? node.params.target_sample_rate
            : 16000;
        const peakBuckets =
          typeof node.params.peak_buckets === 'number' ? node.params.peak_buckets : 96;

        if (isRiffWav(norm.bytes)) {
          const wasm = await getWasmModule();
          ctx.audioPcm = wasm.decode_wav_pcm_wasm(norm.bytes, targetRate);
          const meta = JSON.parse(
            wasm.extract_wav_metadata_wasm(norm.bytes, peakBuckets),
          ) as WavMetadata;
          ctx.audioDurationSecs = meta.duration_secs;
          ctx.audioPeaks = meta.peaks;
        } else {
          const dec = await decodeAudioTo16kMonoBrowser(norm.bytes);
          ctx.audioPcm = dec.pcm16k;
          ctx.audioDurationSecs = dec.durationSecs;
        }
        outputSummary = `Decoded ${ctx.audioPcm.length} mono samples (${(ctx.audioDurationSecs ?? 0).toFixed(2)}s)`;
        break;
      }

      case 'WhisperTranscribe': {
        const modelId =
          typeof node.params.model === 'string' ? node.params.model : 'Xenova/whisper-tiny';
        const language =
          typeof node.params.language === 'string' ? node.params.language : 'auto';
        const preferGpu =
          hardware.has_webgpu && planned.assigned_target !== 'LocalWasmSimd';

        const reqId = workerPool.nextRequestId('dag_whisper');
        let audioRes: AudioPipelineOutput;

        if (ctx.audioPcm) {
          const pcmCopy = cloneToArrayBuffer(ctx.audioPcm);
          audioRes = await workerPool.dispatch<AudioPipelineOutput>(
            {
              type: 'RUN_AUDIO',
              requestId: reqId,
              pcm16kBuffer: pcmCopy,
              pcm16kLength: ctx.audioPcm.length,
              durationSecsHint: ctx.audioDurationSecs,
              blake3HashHint: inputHash,
              preferWebGpu: preferGpu,
              modelId,
              language,
              nodeIds: { whisper: node.id },
            },
            [pcmCopy],
            onProgress,
          );
        } else if (isRiffWav(norm.bytes)) {
          const wavCopy = cloneToArrayBuffer(norm.bytes);
          audioRes = await workerPool.dispatch<AudioPipelineOutput>(
            {
              type: 'RUN_AUDIO',
              requestId: reqId,
              audioBytes: wavCopy,
              blake3HashHint: inputHash,
              preferWebGpu: preferGpu,
              modelId,
              language,
              nodeIds: { whisper: node.id },
            },
            [wavCopy],
            onProgress,
          );
        } else {
          const dec = await decodeAudioTo16kMonoBrowser(norm.bytes);
          const pcmCopy = toStandaloneArrayBuffer(dec.pcm16k);
          audioRes = await workerPool.dispatch<AudioPipelineOutput>(
            {
              type: 'RUN_AUDIO',
              requestId: reqId,
              pcm16kBuffer: pcmCopy,
              pcm16kLength: dec.pcm16k.length,
              durationSecsHint: dec.durationSecs,
              blake3HashHint: inputHash,
              preferWebGpu: preferGpu,
              modelId,
              language,
              nodeIds: { whisper: node.id },
            },
            [pcmCopy],
            onProgress,
          );
        }

        actualTarget = audioRes.target;
        if (actualTarget === 'LocalWebGpu') usedWebGpu = true;
        ctx.audioResult = audioRes;
        ctx.segments = audioRes.segments;
        ctx.srt = audioRes.srt;
        ctx.vtt = audioRes.vtt;
        ctx.transcriptSummary = audioRes.summary;
        ctx.audioDurationSecs = audioRes.duration_secs;
        ctx.audioPeaks = audioRes.peaks;
        outputSummary = `Transcribed ${audioRes.segments.length} timestamped segments`;
        break;
      }

      case 'SubtitleFormatter': {
        actualTarget = 'LocalWasmSimd';
        const wasm = await getWasmModule();
        const segs = ctx.segments ?? [];
        const offsetMs = typeof node.params.offset_ms === 'number' ? node.params.offset_ms : 0;
        const maxChars =
          typeof node.params.max_chars_per_line === 'number'
            ? node.params.max_chars_per_line
            : 42;
        const segJson = JSON.stringify(segs);
        ctx.srt = wasm.format_subtitles_wasm(segJson, 'srt', offsetMs, maxChars);
        ctx.vtt = wasm.format_subtitles_wasm(segJson, 'vtt', offsetMs, maxChars);
        if (ctx.audioResult) {
          ctx.audioResult = { ...ctx.audioResult, srt: ctx.srt, vtt: ctx.vtt };
        }
        outputSummary = `Formatted SRT (${ctx.srt.length} chars) & WebVTT`;
        break;
      }

      case 'TextSummarizer': {
        actualTarget = 'LocalWasmSimd';
        const wasm = await getWasmModule();
        const segs =
          ctx.segments ??
          (ctx.rawText
            ? [{ index: 1, start_ms: 0, end_ms: 1000, text: ctx.rawText }]
            : []);
        const sumJson = wasm.summarize_transcript_wasm(JSON.stringify(segs));
        ctx.transcriptSummary = JSON.parse(sumJson) as TranscriptSummaryResult;
        if (ctx.audioResult) {
          ctx.audioResult = {
            ...ctx.audioResult,
            summary: ctx.transcriptSummary,
            clean_text: ctx.transcriptSummary.clean_text,
          };
        }
        outputSummary = `Extracted ${ctx.transcriptSummary.key_points.length} key points (${ctx.transcriptSummary.word_count} words)`;
        break;
      }

      case 'ImageDecode': {
        actualTarget = 'LocalWasmSimd';
        const dims = readEncodedImageDimensions(norm.bytes);
        ctx.imageOriginalBytes = norm.bytes;
        ctx.imageOriginalMime = norm.mimeType;
        ctx.imageCurrentBytes = norm.bytes;
        ctx.imageCurrentMime = norm.mimeType;
        outputSummary = dims
          ? `Decoded ${dims.width}×${dims.height} frame`
          : `Validated image buffer (${norm.bytes.byteLength} bytes)`;
        break;
      }

      case 'AiBackgroundRemoval': {
        const modelId =
          typeof node.params.model === 'string' ? node.params.model : 'Xenova/modnet';
        const featherRadius =
          typeof node.params.feather_radius === 'number' ? node.params.feather_radius : 1;
        const preferGpu =
          hardware.has_webgpu && planned.assigned_target !== 'LocalWasmSimd';
        const srcBytes = ctx.imageOriginalBytes ?? norm.bytes;
        const srcBuf = cloneToArrayBuffer(srcBytes);

        const segRes = await workerPool.dispatch<WorkerImageResultPayload>(
          {
            type: 'RUN_IMAGE',
            requestId: workerPool.nextRequestId('dag_cutout'),
            imageBytes: srcBuf,
            mimeType: ctx.imageOriginalMime ?? norm.mimeType,
            options: normalizeImageOptions({
              backdrop_mode: 'transparent',
              feather_radius: featherRadius,
              use_ai_cutout: true,
              output_format: 'png',
            }),
            preferWebGpu: preferGpu,
            modelId,
            nodeIds: { cutout: node.id },
          },
          [srcBuf],
          onProgress,
        );

        actualTarget = segRes.target;
        if (actualTarget === 'LocalWebGpu') usedWebGpu = true;
        const outBytes = new Uint8Array(segRes.output_buffer);
        const maskBytes = segRes.mask_buffer ? new Uint8Array(segRes.mask_buffer) : undefined;
        ctx.imageCurrentBytes = outBytes;
        ctx.imageCurrentMime = segRes.output_mime;
        ctx.imageMaskAlpha = maskBytes;
        ctx.imageMaskWidth = segRes.mask_width;
        ctx.imageMaskHeight = segRes.mask_height;
        ctx.imageResult = {
          blake3_hash: segRes.blake3_hash,
          target: segRes.target,
          model_id: segRes.model_id,
          elapsed_ms: segRes.elapsed_ms,
          original_width: segRes.original_width,
          original_height: segRes.original_height,
          output_width: segRes.output_width,
          output_height: segRes.output_height,
          output_bytes: outBytes,
          output_mime: segRes.output_mime,
          mask_alpha: maskBytes,
          mask_width: segRes.mask_width,
          mask_height: segRes.mask_height,
          cached: false,
        };
        outputSummary = `Segmented ${segRes.output_width}×${segRes.output_height} alpha matte`;
        break;
      }

      case 'RustImageTransform': {
        actualTarget = 'LocalWasmSimd';
        const xformOptions = normalizeImageOptions({
          backdrop_mode:
            (node.params.backdrop_mode as ImagePipelineOptions['backdrop_mode']) ??
            'transparent',
          solid_color: Array.isArray(node.params.solid_color)
            ? (node.params.solid_color as [number, number, number, number])
            : undefined,
          gradient_end_color: Array.isArray(node.params.gradient_end_color)
            ? (node.params.gradient_end_color as [number, number, number, number])
            : undefined,
          resize_width:
            typeof node.params.resize_width === 'number' ? node.params.resize_width : null,
          resize_height:
            typeof node.params.resize_height === 'number' ? node.params.resize_height : null,
          brightness:
            typeof node.params.brightness === 'number' ? node.params.brightness : 0,
          contrast: typeof node.params.contrast === 'number' ? node.params.contrast : 0,
          grayscale: Boolean(node.params.grayscale),
          output_format: 'png',
          use_ai_cutout: false,
        });

        if (
          ctx.imageMaskAlpha &&
          ctx.imageMaskWidth &&
          ctx.imageMaskHeight &&
          ctx.imageOriginalBytes
        ) {
          const recomposed = await recomposeImageBackdrop({
            original: ctx.imageOriginalBytes,
            mask_alpha: ctx.imageMaskAlpha,
            mask_width: ctx.imageMaskWidth,
            mask_height: ctx.imageMaskHeight,
            options: xformOptions,
            blake3_hash: inputHash,
          });
          ctx.imageCurrentBytes = recomposed.output_bytes;
          ctx.imageCurrentMime = recomposed.output_mime;
          ctx.imageResult = {
            ...recomposed,
            target: ctx.imageResult?.target ?? 'LocalWasmSimd',
            model_id: ctx.imageResult?.model_id ?? recomposed.model_id,
          };
        } else {
          const srcBuf = cloneToArrayBuffer(ctx.imageCurrentBytes ?? norm.bytes);
          const xformRes = await workerPool.dispatch<WorkerImageResultPayload>(
            {
              type: 'RUN_IMAGE',
              requestId: workerPool.nextRequestId('dag_xform'),
              imageBytes: srcBuf,
              mimeType: ctx.imageCurrentMime ?? norm.mimeType,
              options: xformOptions,
              preferWebGpu: false,
              nodeIds: { transform: node.id },
            },
            [srcBuf],
            onProgress,
          );
          const outBytes = new Uint8Array(xformRes.output_buffer);
          ctx.imageCurrentBytes = outBytes;
          ctx.imageCurrentMime = xformRes.output_mime;
          ctx.imageResult = {
            blake3_hash: xformRes.blake3_hash,
            target: 'LocalWasmSimd',
            model_id: xformRes.model_id,
            elapsed_ms: xformRes.elapsed_ms,
            original_width: xformRes.original_width,
            original_height: xformRes.original_height,
            output_width: xformRes.output_width,
            output_height: xformRes.output_height,
            output_bytes: outBytes,
            output_mime: xformRes.output_mime,
            cached: false,
          };
        }
        outputSummary = `Transformed frame (${ctx.imageResult?.output_width}×${ctx.imageResult?.output_height})`;
        break;
      }

      case 'ImageEncode': {
        actualTarget = 'LocalWasmSimd';
        const targetFmt =
          (node.params.output_format as 'png' | 'webp' | 'jpeg' | undefined) ?? 'png';
        const targetMime = formatToMime(targetFmt);
        if (ctx.imageCurrentBytes && ctx.imageCurrentMime !== targetMime) {
          const srcBuf = cloneToArrayBuffer(ctx.imageCurrentBytes);
          const encRes = await workerPool.dispatch<WorkerImageResultPayload>(
            {
              type: 'RUN_IMAGE',
              requestId: workerPool.nextRequestId('dag_enc'),
              imageBytes: srcBuf,
              mimeType: ctx.imageCurrentMime ?? 'image/png',
              options: normalizeImageOptions({
                output_format: targetFmt,
                use_ai_cutout: false,
              }),
              preferWebGpu: false,
              nodeIds: { encode: node.id },
            },
            [srcBuf],
            onProgress,
          );
          const encodedBytes = new Uint8Array(encRes.output_buffer);
          ctx.imageCurrentBytes = encodedBytes;
          ctx.imageCurrentMime = encRes.output_mime;
          if (ctx.imageResult) {
            ctx.imageResult = {
              ...ctx.imageResult,
              output_bytes: encodedBytes,
              output_mime: encRes.output_mime,
            };
          }
        }
        outputSummary = `Encoded ${targetFmt.toUpperCase()} (${((ctx.imageCurrentBytes?.byteLength ?? 0) / 1024).toFixed(1)} KB)`;
        break;
      }

      case 'PdfOcrExtractor': {
        actualTarget = 'LocalWasmSimd';
        const ocrLang =
          typeof node.params.ocr_lang === 'string' ? node.params.ocr_lang : 'eng';
        if (isPdfBytes(norm.bytes, norm.fileName, norm.mimeType)) {
          const pdfRes = await extractPdfTextAndPreview(norm.bytes, onProgress, node.id);
          ctx.rawText = pdfRes.rawText;
          ctx.pageCount = pdfRes.pageCount;
          ctx.previewImageUrl = pdfRes.previewImageUrl;
          ctx.docEngine = pdfRes.usedOcrFallback
            ? 'tesseract-ocr+rust-wasm'
            : 'pdfjs+rust-wasm';
        } else if (norm.mimeType.startsWith('image/')) {
          const ocrRes = await extractImageTextViaOcr(
            norm.bytes,
            norm.mimeType,
            ocrLang,
            onProgress,
            node.id,
          );
          ctx.rawText = ocrRes.rawText;
          ctx.pageCount = 1;
          ctx.previewImageUrl = ocrRes.previewImageUrl;
          ctx.docEngine = 'tesseract-ocr+rust-wasm';
        } else {
          ctx.rawText = new TextDecoder().decode(norm.bytes);
          ctx.pageCount = 1;
          ctx.docEngine = 'pdfjs+rust-wasm';
        }
        outputSummary = `Extracted ${ctx.rawText.length} chars across ${ctx.pageCount} page(s)`;
        break;
      }

      case 'StructuredDataParser': {
        actualTarget = 'LocalWasmSimd';
        const textToParse = ctx.rawText ?? new TextDecoder().decode(norm.bytes);
        const parsed = await workerPool.dispatch<WorkerDocumentParsePayload>(
          {
            type: 'RUN_DOCUMENT_PARSE',
            requestId: workerPool.nextRequestId('dag_docparse'),
            rawText: textToParse,
            nodeId: node.id,
          },
          [],
          onProgress,
        );
        ctx.structuredDoc = parsed.structured;
        ctx.documentResult = {
          blake3_hash: inputHash,
          target: 'LocalWasmSimd',
          engine: ctx.docEngine ?? 'pdfjs+rust-wasm',
          elapsed_ms: parsed.elapsed_ms,
          page_count: ctx.pageCount ?? 1,
          raw_text: textToParse,
          structured: parsed.structured,
          preview_image_url: ctx.previewImageUrl,
          cached: false,
        };
        outputSummary = `Parsed ${parsed.structured.tables.length} table(s), ${parsed.structured.amounts.length} amount(s)`;
        break;
      }

      case 'CloudSyncExport': {
        let exportBytes: Uint8Array;
        let exportName: string;
        let exportMime: string;

        if (ctx.imageCurrentBytes && domain === 'image') {
          exportBytes = ctx.imageCurrentBytes;
          exportMime = ctx.imageCurrentMime ?? 'image/png';
          const ext = exportMime.includes('webp')
            ? 'webp'
            : exportMime.includes('jpeg')
              ? 'jpg'
              : 'png';
          exportName = `workflow-${inputHash.slice(0, 10)}.${ext}`;
        } else if (ctx.srt && domain === 'audio') {
          exportBytes = new TextEncoder().encode(ctx.srt);
          exportMime = 'application/x-subrip';
          exportName = `workflow-${inputHash.slice(0, 10)}.srt`;
        } else if (ctx.structuredDoc && domain === 'document') {
          exportBytes = new TextEncoder().encode(
            JSON.stringify(ctx.structuredDoc, null, 2),
          );
          exportMime = 'application/json';
          exportName = `workflow-${inputHash.slice(0, 10)}.json`;
        } else {
          exportBytes = norm.bytes;
          exportMime = norm.mimeType;
          exportName = norm.fileName;
        }

        await opfsWriteFile(`outputs/${exportName}`, exportBytes).catch(() => undefined);

        if (Boolean(node.params.sync_cloud) && dag.routing_policy !== 'ForceLocal') {
          try {
            await apiUploadFile(exportBytes, exportName, exportMime);
            actualTarget = 'CloudRustWorker';
            outputSummary = `Exported to OPFS & synced to Cloud Rust (${exportName})`;
          } catch {
            actualTarget = 'LocalWasmSimd';
            outputSummary = `Exported locally to OPFS (${exportName})`;
          }
        } else {
          actualTarget = 'LocalWasmSimd';
          outputSummary = `Exported locally to OPFS (${exportName})`;
        }
        break;
      }
    }

    const nodeElapsedMs = Math.max(1, Math.round(performance.now() - nodeStart));
    completedNodeCount++;
    const donePct = Math.min(100, Math.round((completedNodeCount / totalNodeCount) * 100));

    nodeReports[node.id] = {
      node_id: node.id,
      kind: node.kind,
      label: node.label,
      target: actualTarget,
      status: 'Completed',
      elapsed_ms: nodeElapsedMs,
      cache_key: planned.cache_key,
      output_summary: outputSummary,
    };

    onProgress?.({
      stage: `Completed ${node.label}`,
      progress_pct: donePct,
      node_id: node.id,
      target: actualTarget,
      elapsed_ms: nodeElapsedMs,
    });
  };

  for (const stage of plan.stages) {
    await Promise.all(stage.map((nodeId) => executeSingleNode(nodeId)));
  }

  const totalElapsedMs = Math.max(1, Math.round(performance.now() - workflowStart));
  const summaryTarget: ExecutionTarget = usedWebGpu ? 'LocalWebGpu' : 'LocalWasmSimd';

  if (ctx.audioResult) {
    ctx.audioResult = { ...ctx.audioResult, elapsed_ms: totalElapsedMs };
  }
  if (ctx.imageResult) {
    ctx.imageResult = { ...ctx.imageResult, elapsed_ms: totalElapsedMs };
  }
  if (ctx.documentResult) {
    ctx.documentResult = { ...ctx.documentResult, elapsed_ms: totalElapsedMs };
  }

  void apiReportLocalTelemetry({
    target: summaryTarget,
    bytes_processed: norm.bytes.byteLength,
    elapsed_ms: totalElapsedMs,
    saved_eur: plan.total_saved_eur > 0 ? plan.total_saved_eur : 0.02,
  });

  return {
    workflow_id: dag.id,
    plan,
    total_elapsed_ms: totalElapsedMs,
    target_summary: summaryTarget,
    node_reports: nodeReports,
    audio_output: ctx.audioResult,
    image_output: ctx.imageResult,
    document_output: ctx.documentResult,
  };
}
