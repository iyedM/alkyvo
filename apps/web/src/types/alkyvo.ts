// Shared TypeScript contract strictly mirroring ARCHITECTURE.md

export type PortType =
  | 'BinaryBlob'
  | 'AudioPcm'
  | 'ImageRgba'
  | 'ExtractedText'
  | 'SubtitleTrack'
  | 'StructuredJson';

export type NodeKind =
  | 'FileInput'
  | 'AudioDecode'
  | 'WhisperTranscribe'
  | 'SubtitleFormatter'
  | 'TextSummarizer'
  | 'ImageDecode'
  | 'AiBackgroundRemoval'
  | 'RustImageTransform'
  | 'ImageEncode'
  | 'PdfOcrExtractor'
  | 'StructuredDataParser'
  | 'CloudSyncExport';

export type ExecutionTarget = 'LocalWebGpu' | 'LocalWasmSimd' | 'CloudRustWorker';

export type RoutingPolicy = 'AutoHybrid' | 'ForceLocal' | 'ForceCloud';

export interface ClientHardwareProfile {
  has_webgpu: boolean;
  vram_estimate_mb: number;
  hardware_concurrency: number;
  is_mobile: boolean;
  network_bandwidth_mbps: number;
  file_size_bytes: number;
  cross_origin_isolated: boolean;
  wasm_simd_supported: boolean;
}

export interface HardwareDiagnostics extends ClientHardwareProfile {
  gpu_vendor: string;
  gpu_architecture: string;
  gpu_description: string;
  max_buffer_size_mb: number;
  opfs_available: boolean;
  storage_quota_mb: number;
  storage_usage_mb: number;
  user_agent: string;
}

export interface NodePosition {
  x: number;
  y: number;
}

export interface DagNode {
  id: string;
  kind: NodeKind;
  label: string;
  params: Record<string, unknown>;
  position: NodePosition;
  override_target?: ExecutionTarget | null;
}

export interface DagEdge {
  id: string;
  source: string;
  source_port: string;
  target: string;
  target_port: string;
}

export interface DagGraph {
  id: string;
  name: string;
  description?: string;
  routing_policy: RoutingPolicy;
  nodes: DagNode[];
  edges: DagEdge[];
}

export interface PlannedNode {
  node_id: string;
  kind: NodeKind;
  label: string;
  stage_index: number;
  assigned_target: ExecutionTarget;
  cache_key: string;
  estimated_latency_ms: number;
  estimated_cloud_cost_saved_eur: number;
  reason: string;
}

export interface ExecutionPlan {
  workflow_id: string;
  is_valid: boolean;
  stages: string[][];
  ordered_nodes: PlannedNode[];
  total_estimated_ms: number;
  total_saved_eur: number;
  local_ratio: number;
}

export interface SubtitleSegment {
  index: number;
  start_ms: number;
  end_ms: number;
  text: string;
  confidence?: number;
}

export interface TranscriptChapter {
  title: string;
  start_ms: number;
  end_ms: number;
}

export interface TranscriptSummaryResult {
  clean_text: string;
  summary: string;
  key_points: string[];
  word_count: number;
  duration_secs: number;
  estimated_wpm: number;
  chapters: TranscriptChapter[];
}

export interface WavMetadata {
  sample_rate: number;
  channels: number;
  bits_per_sample: number;
  duration_secs: number;
  total_frames: number;
  peaks: number[];
}

export interface AudioPipelineOutput {
  blake3_hash: string;
  target: ExecutionTarget;
  model_id: string;
  elapsed_ms: number;
  duration_secs: number;
  peaks: number[];
  segments: SubtitleSegment[];
  srt: string;
  vtt: string;
  clean_text: string;
  summary: TranscriptSummaryResult;
  cached: boolean;
}

export type BackdropMode = 'transparent' | 'solid' | 'gradient';

export interface ImagePipelineOptions {
  backdrop_mode: BackdropMode;
  solid_color?: [number, number, number, number];
  gradient_end_color?: [number, number, number, number];
  feather_radius?: number;
  resize_width?: number | null;
  resize_height?: number | null;
  brightness?: number;
  contrast?: number;
  grayscale?: boolean;
  output_format?: 'png' | 'webp' | 'jpeg';
  use_ai_cutout?: boolean;
}

export interface ImagePipelineOutput {
  blake3_hash: string;
  target: ExecutionTarget;
  model_id: string;
  elapsed_ms: number;
  original_width: number;
  original_height: number;
  output_width: number;
  output_height: number;
  output_bytes: Uint8Array;
  output_mime: string;
  mask_alpha?: Uint8Array;
  mask_width?: number;
  mask_height?: number;
  opfs_path?: string;
  cached: boolean;
}

export interface ExtractedTable {
  headers: string[];
  rows: string[][];
}

export interface ExtractedAmount {
  raw: string;
  value: number;
  currency: string;
}

export interface KeyValuePair {
  key: string;
  value: string;
}

export interface StructuredDocumentResult {
  clean_markdown: string;
  csv: string;
  tables: ExtractedTable[];
  amounts: ExtractedAmount[];
  dates: string[];
  emails: string[];
  urls: string[];
  key_values: KeyValuePair[];
  summary: string;
  stats: {
    char_count: number;
    word_count: number;
    line_count: number;
    table_count: number;
  };
}

export interface DocumentPipelineOutput {
  blake3_hash: string;
  target: ExecutionTarget;
  engine: 'pdfjs+rust-wasm' | 'tesseract-ocr+rust-wasm' | 'cloud-rust';
  elapsed_ms: number;
  page_count: number;
  raw_text: string;
  structured: StructuredDocumentResult;
  preview_image_url?: string;
  cached: boolean;
}

export interface WasmBenchmarkResult {
  blake3_mbps: number;
  image_mpixels_per_sec: number;
  dag_plan_us: number;
  total_elapsed_ms: number;
}

export type JobStatus = 'Queued' | 'Running' | 'Completed' | 'Failed' | 'Cached';

export interface JobArtifact {
  label: string;
  mime_type: string;
  file_id: string;
  download_url: string;
  size_bytes: number;
}

export interface JobRecord {
  id: string;
  workflow_id: string;
  workflow_name: string;
  input_file_id: string | null;
  status: JobStatus;
  cache_key: string;
  progress_pct: number;
  current_node_id: string | null;
  elapsed_ms: number;
  throughput_mbps: number;
  output_artifacts: JobArtifact[];
  result_json: unknown;
  error: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface StoredFileRecord {
  id: string;
  blake3_hash: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  deduplicated: boolean;
  download_url: string;
  created_at: string;
}

export interface PlatformStats {
  total_jobs: number;
  cached_jobs: number;
  local_executions: number;
  cloud_executions: number;
  local_bytes_processed: number;
  cloud_bytes_processed: number;
  total_bytes_processed: number;
  estimated_time_saved_ms: number;
  estimated_cost_saved_eur: number;
  local_zero_euro_ratio: number;
  active_workers: number;
  max_workers: number;
  queue_depth: number;
}

export type WsEvent =
  | { type: 'WelcomeSnapshot'; payload: { stats: PlatformStats; recent_jobs: JobRecord[] } }
  | { type: 'JobQueued'; payload: { job_id: string; workflow_name: string; cache_key: string } }
  | { type: 'JobStarted'; payload: { job_id: string; worker_id: number } }
  | {
      type: 'NodeProgress';
      payload: {
        job_id: string;
        node_id: string;
        node_kind: NodeKind;
        label: string;
        status: 'Running' | 'Completed' | 'Cached' | 'Failed';
        progress_pct: number;
        elapsed_ms: number;
        throughput_mbps: number;
        target: ExecutionTarget;
      };
    }
  | { type: 'JobCompleted'; payload: { job: JobRecord } }
  | { type: 'JobFailed'; payload: { job_id: string; error: string } }
  | { type: 'StatsUpdated'; payload: PlatformStats };

export interface WorkerProgressEvent {
  stage: string;
  progress_pct: number;
  detail?: string;
  model_loading?: boolean;
  node_id?: string;
  target?: ExecutionTarget;
  elapsed_ms?: number;
}

export interface OpfsFileEntry {
  name: string;
  path: string;
  size_bytes: number;
  last_modified: number;
}
