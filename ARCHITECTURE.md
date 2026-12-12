# ALKYVO — Architecture & Shared Technical Contract

**Alkyvo** is a high-performance hybrid SaaS platform and visual workflow studio for **Media (Audio, Image)** and **Document (PDF, OCR, Structured Data)** processing, powered by a shared **Rust + WebAssembly + WebGPU** client engine (`0 €` server cost) and an asynchronous **Cloud Rust (`Axum` + `Tokio` + `SQLite WAL`)** worker cluster.

All crates, Web Workers, REST APIs, WebSocket streams, and UI views MUST strictly conform to the schemas, function signatures, and protocols defined in this contract.

---

## 1. Monorepo Layout

```text
alkyvo/
├── ARCHITECTURE.md               # Shared technical contract (this document)
├── Cargo.toml                    # Rust workspace (resolver = "2", LTO + opt-level 3)
├── crates/
│   ├── alkyvo-core/              # Pure Rust core (x86_64/ARM64 native + wasm32-unknown-unknown)
│   ├── alkyvo-wasm/              # wasm-bindgen bridge exposing alkyvo-core to Web Workers
│   └── alkyvo-server/            # Cloud Rust Backend (Axum, Tokio, SQLite WAL, Jobs, WebSockets)
├── apps/
│   └── web/                      # Hybrid Studio Frontend (Vite + React + TS strict + Tailwind + @xyflow/react)
└── scripts/
    ├── build-all.sh              # Full build pipeline (Wasm + Rust Server + Frontend)
    └── verify-e2e.sh             # Automated real-binary fixture generation & E2E verification
```

---

## 2. Shared Domain Model (`alkyvo-core` & `apps/web/src/types/alkyvo.ts`)

### 2.1 Typed Ports (`PortType`)
Serialized as exact `PascalCase` strings:
- `"BinaryBlob"` — Raw binary file or encoded media/document bytes
- `"AudioPcm"` — Decoded mono `f32` PCM audio samples (16 kHz normalized for Whisper)
- `"ImageRgba"` — Decoded RGBA8 image buffer or encoded image frame
- `"ExtractedText"` — UTF-8 plain text, Markdown, CSV, or formatted SRT/VTT content
- `"SubtitleTrack"` — Timestamped transcription segments (`Vec<SubtitleSegment>`)
- `"StructuredJson"` — Structured document/summary JSON (`tables`, `amounts`, `dates`, `entities`, `summary`)

#### Port Compatibility Matrix (`PortType::is_compatible(source, target)`)
1. `source == target` is always `true`.
2. `target == BinaryBlob` is always `true` (any typed payload can be serialized/exported into binary bytes by export sinks).
3. `source == BinaryBlob` is compatible with `AudioPcm`, `ImageRgba`, and `ExtractedText` when the target node is a decoder/extractor or unified AI node (`AudioDecode`, `WhisperTranscribe`, `ImageDecode`, `AiBackgroundRemoval`, `RustImageTransform`, `PdfOcrExtractor`).
4. `SubtitleTrack` -> `ExtractedText` and `StructuredJson` -> `ExtractedText` are `true`.

### 2.2 Node Catalog (`NodeKind`)
Serialized as exact `PascalCase` strings:

| `NodeKind` | Input `PortType` | Output `PortType` | Default Target Preference | Description |
|---|---|---|---|---|
| `"FileInput"` | *(none)* | `"BinaryBlob"` | `LocalWasmSimd` | Ingests user binary file(s) from OPFS or upload |
| `"AudioDecode"` | `"BinaryBlob"` | `"AudioPcm"` | `LocalWasmSimd` | Decodes WAV/audio to 16 kHz mono `f32` PCM + peaks |
| `"WhisperTranscribe"` | `"AudioPcm"` | `"SubtitleTrack"` | `LocalWebGpu` | Multilingual Whisper AI transcription with timestamps |
| `"SubtitleFormatter"` | `"SubtitleTrack"` | `"ExtractedText"` | `LocalWasmSimd` | Rust/Wasm precision `.srt` / `.vtt` formatter |
| `"TextSummarizer"` | `"ExtractedText"` | `"StructuredJson"` | `LocalWasmSimd` | Key points, stats, chapters & executive summary |
| `"ImageDecode"` | `"BinaryBlob"` | `"ImageRgba"` | `LocalWasmSimd` | Decodes PNG/JPEG/WebP into RGBA pixels |
| `"AiBackgroundRemoval"` | `"ImageRgba"` | `"ImageRgba"` | `LocalWebGpu` | Vision AI (`Xenova/modnet`) foreground alpha segmentation |
| `"RustImageTransform"` | `"ImageRgba"` | `"ImageRgba"` | `LocalWasmSimd` | Rust resize, crop, contrast/brightness, backdrop fill |
| `"ImageEncode"` | `"ImageRgba"` | `"BinaryBlob"` | `LocalWasmSimd` | Encodes RGBA to PNG, lossless WebP, or JPEG |
| `"PdfOcrExtractor"` | `"BinaryBlob"` | `"ExtractedText"` | `LocalWasmSimd` | Multi-page PDF (`pdfjs-dist`) & image OCR (`tesseract.js`) |
| `"StructuredDataParser"` | `"ExtractedText"` | `"StructuredJson"` | `LocalWasmSimd` | Rust parser for tables (CSV/MD), amounts, dates & entities |
| `"CloudSyncExport"` | `"BinaryBlob"` | `"BinaryBlob"` | `LocalWasmSimd` | Exports artifact locally and/or syncs to `alkyvo-server` |

### 2.3 Execution Targets & Routing Policy
- `ExecutionTarget`: `"LocalWebGpu"` | `"LocalWasmSimd"` | `"CloudRustWorker"`
- `RoutingPolicy`: `"AutoHybrid"` | `"ForceLocal"` | `"ForceCloud"`

### 2.4 Client Hardware Profile (`ClientHardwareProfile`)
```json
{
  "has_webgpu": true,
  "vram_estimate_mb": 4096,
  "hardware_concurrency": 8,
  "is_mobile": false,
  "network_bandwidth_mbps": 150.0,
  "file_size_bytes": 4194304,
  "cross_origin_isolated": true,
  "wasm_simd_supported": true
}
```

### 2.5 DAG Graph Schema (`DagGraph`)
```json
{
  "id": "wf-audio-studio",
  "name": "Whisper AI Audio Transcription & Subtitles",
  "description": "Decode audio, run Whisper WebGPU transcription, emit SRT/VTT and structured summary.",
  "routing_policy": "AutoHybrid",
  "nodes": [
    {
      "id": "n-input",
      "kind": "FileInput",
      "label": "Audio File Input",
      "params": {},
      "position": { "x": 60.0, "y": 180.0 },
      "override_target": null
    }
  ],
  "edges": [
    {
      "id": "e-1",
      "source": "n-input",
      "source_port": "out",
      "target": "n-decode",
      "target_port": "in"
    }
  ]
}
```

### 2.6 Execution Plan Output (`ExecutionPlan`)
Returned by `DagEngine::validate_and_plan` (in `alkyvo-core`, `alkyvo-wasm`, and `POST /api/v1/dag/plan`):
```json
{
  "workflow_id": "wf-audio-studio",
  "is_valid": true,
  "stages": [["n-input"], ["n-decode"], ["n-whisper"], ["n-srt", "n-summary"], ["n-export"]],
  "ordered_nodes": [
    {
      "node_id": "n-whisper",
      "kind": "WhisperTranscribe",
      "label": "Whisper AI",
      "stage_index": 2,
      "assigned_target": "LocalWebGpu",
      "cache_key": "8f1c...",
      "estimated_latency_ms": 950,
      "estimated_cloud_cost_saved_eur": 0.018,
      "reason": "WebGPU adapter available (>= 2048 MB VRAM); zero-cost local inference selected"
    }
  ],
  "total_estimated_ms": 1420,
  "total_saved_eur": 0.024,
  "local_ratio": 1.0
}
```

### 2.7 Deterministic Content-Addressable Cache (`BLAKE3`)
Cache keys are 64-char lowercase hexadecimal `BLAKE3` digests:
`BLAKE3(input_hash + "::" + node_kind + "::" + canonical_sorted_params_json)`
JSON parameters MUST be canonicalized by recursively sorting object keys alphabetically (`BTreeMap`) prior to hashing so key ordering differences never cause cache misses.

---

## 3. `alkyvo-wasm` Exported API Contract (`crates/alkyvo-wasm`)

Built with `wasm-pack build crates/alkyvo-wasm --target web --release --out-dir ../../apps/web/src/wasm-pkg`.

Exact `#[wasm_bindgen]` exports:
1. `wasm_version() -> String`
2. `validate_and_plan_dag(dag_json: &str, hardware_json: &str, input_hash: &str) -> Result<String, JsValue>`
   - Validates topology (cycle detection, missing nodes, disconnected invalid ports) and returns serialized `ExecutionPlan` JSON.
3. `blake3_hash_bytes(data: &[u8]) -> String`
   - Zero-copy slice hash returning 64-char hex digest.
4. `WasmStreamingHasher` (`#[wasm_bindgen]` struct):
   - `#[wasm_bindgen(constructor)] pub fn new() -> WasmStreamingHasher`
   - `pub fn update(&mut self, chunk: &[u8])`
   - `pub fn finalize(&self) -> String`
5. `compute_node_cache_key(input_hash: &str, node_kind: &str, params_json: &str) -> Result<String, JsValue>`
6. `process_image_wasm(image_bytes: &[u8], ops_json: &str) -> Result<Vec<u8>, JsValue>`
   - `ImageTransformParams` JSON:
     ```json
     {
       "resize_width": 1280,
       "resize_height": null,
       "preserve_aspect": true,
       "crop": null,
       "brightness": 0,
       "contrast": 0.0,
       "grayscale": false,
       "backdrop_color": null,
       "output_format": "png"
     }
     ```
7. `compose_alpha_mask_wasm(image_bytes: &[u8], mask_alpha: &[u8], mask_width: u32, mask_height: u32, options_json: &str) -> Result<Vec<u8>, JsValue>`
   - Composites AI foreground alpha matte (`0..=255` single-channel bytes of dimensions `mask_width x mask_height`) over original encoded image bytes.
   - `AlphaComposeOptions` JSON:
     ```json
     {
       "backdrop_mode": "transparent",
       "solid_color": [15, 23, 42, 255],
       "gradient_end_color": [56, 189, 248, 255],
       "feather_radius": 1,
       "resize_width": null,
       "resize_height": null,
       "output_format": "png"
     }
     ```
8. `decode_wav_pcm_wasm(wav_bytes: &[u8], target_sample_rate: u32) -> Result<Float32Array / Vec<f32>, JsValue>` & `extract_wav_metadata_wasm(wav_bytes: &[u8], num_peaks: usize) -> Result<String, JsValue>`
   - Pure-Rust WAV parser + stereo-to-mono downmixer + linear/Windowed resampler to `16000` Hz `Vec<f32>` (exposed as `Float32Array` in JS) + waveform peaks JSON (`sample_rate`, `channels`, `duration_secs`, `peaks: Vec<f32>`).
9. `format_subtitles_wasm(segments_json: &str, format: &str, offset_ms: i64, max_chars_per_line: usize) -> Result<String, JsValue>`
   - `segments_json`: `Array<{ index?: number, start_ms: number, end_ms: number, text: string, confidence?: number }>`
   - `format`: `"srt"` | `"vtt"` | `"txt"`
10. `summarize_transcript_wasm(segments_json: &str) -> Result<String, JsValue>`
    - Returns JSON `{ clean_text, summary, key_points, word_count, duration_secs, estimated_wpm, chapters }`.
11. `extract_structured_document_wasm(raw_text: &str) -> Result<String, JsValue>`
    - Returns JSON `StructuredDocumentResult`:
      ```json
      {
        "clean_markdown": "...",
        "csv": "...",
        "tables": [{ "headers": ["Item", "Amount"], "rows": [["License", "250.00 EUR"]] }],
        "amounts": [{ "raw": "250.00 EUR", "value": 250.0, "currency": "EUR" }],
        "dates": ["2026-12-12"],
        "emails": ["contact@alkyvo.io"],
        "urls": [],
        "key_values": [{ "key": "Invoice", "value": "INV-2026-042" }],
        "summary": "...",
        "stats": { "char_count": 512, "word_count": 78, "line_count": 18, "table_count": 1 }
      }
      ```
12. `run_wasm_benchmark(buffer_size_kb: usize) -> Result<String, JsValue>`
    - Executes real BLAKE3 hashing, RGBA alpha composition, and DAG topological planning inside Wasm and returns `{ blake3_mbps, image_mpixels_per_sec, dag_plan_us, total_elapsed_ms }`.

---

## 4. `alkyvo-server` REST & WebSocket Contract (`crates/alkyvo-server`)

- **Default Bind:** `0.0.0.0:3001` (env `ALKYVO_PORT=3001`, `ALKYVO_DATA_DIR=./data`)
- **Required Security & COEP Compatibility Headers on ALL responses:**
  - `Access-Control-Allow-Origin: *` (or request origin)
  - `Cross-Origin-Resource-Policy: cross-origin` (critical so browsers with `COEP: credentialless` can fetch images, audio, and downloads directly)

### 4.1 REST Endpoints

1. `GET /api/v1/health`
   - Response `200 OK`:
     ```json
     {
       "status": "ok",
       "version": "0.1.0",
       "uptime_secs": 42,
       "sqlite_wal": true,
       "max_workers": 4,
       "active_workers": 0,
       "queue_capacity": 128,
       "queued_jobs": 0,
       "local_llm_available": false
     }
     ```

2. `POST /api/v1/files` (`multipart/form-data`, field `"file"`)
   - Streams chunks directly to disk (`data/storage/tmp/upload-<uuid>`) while updating `blake3::Hasher` incrementally (O(1) RAM), then atomically deduplicates into `data/storage/blobs/<blake3_hash>`.
   - Response `201 Created`:
     ```json
     {
       "id": "file_...",
       "blake3_hash": "a94f...",
       "original_name": "sample.wav",
       "mime_type": "audio/wav",
       "size_bytes": 128044,
       "deduplicated": false,
       "download_url": "/api/v1/files/file_.../download",
       "created_at": "2026-12-12T20:00:00Z"
     }
     ```

3. `GET /api/v1/files` — Lists stored files (most recent first).
4. `GET /api/v1/files/:id/download` — Streams file bytes from disk (`ReaderStream`) with accurate `Content-Type` and `Content-Disposition`.

5. `POST /api/v1/dag/plan`
   - Body: `{ "dag": DagGraph, "hardware": ClientHardwareProfile, "input_hash": "..." }`
   - Response `200 OK`: `ExecutionPlan`

6. `POST /api/v1/jobs`
   - Submits an asynchronous Cloud Rust job (`file_id`, `dag`, optional `input_text` or `params`).
   - Checks deterministic `BLAKE3` artifact cache in SQLite first (`status: "Cached"` if hit); otherwise enqueues on bounded `mpsc` queue (returns `429` if backpressure threshold reached).
   - Response `202 Accepted` (or `200 OK` if instant cache hit): `JobRecord`:
     ```json
     {
       "id": "job_...",
       "workflow_id": "wf-image-studio",
       "workflow_name": "Image Studio Pipeline",
       "input_file_id": "file_...",
       "status": "Queued",
       "cache_key": "4b92...",
       "progress_pct": 0,
       "current_node_id": null,
       "elapsed_ms": 0,
       "throughput_mbps": 0.0,
       "output_artifacts": [],
       "result_json": null,
       "error": null,
       "created_at": "2026-12-12T20:00:01Z",
       "completed_at": null
     }
     ```
   - `JobStatus`: `"Queued"` | `"Running"` | `"Completed"` | `"Failed"` | `"Cached"`

7. `GET /api/v1/jobs` — Lists recent jobs (`?limit=50`).
8. `GET /api/v1/jobs/:id` — Returns complete `JobRecord` including `output_artifacts` (`Array<{ label, mime_type, file_id, download_url, size_bytes }>`).

9. `GET /api/v1/workflows` & `POST /api/v1/workflows` & `GET /api/v1/workflows/:id` & `DELETE /api/v1/workflows/:id`
   - Pre-seeded with 3 official production templates:
     1. `wf-audio-whisper`: *File Input → Audio Decode → Whisper AI → Subtitle Formatter (.srt/.vtt) + Text Summarizer → Export*
     2. `wf-image-cutout`: *File Input → Image Decode → AI Background Removal → Rust Wasm Transform & Backdrop → Image Encode → Export*
     3. `wf-doc-intelligence`: *File Input → PDF/OCR Extractor → Structured Data Parser → Cloud Sync Export*

10. `GET /api/v1/stats` & `POST /api/v1/stats/telemetry`
    - `GET /api/v1/stats` returns:
      ```json
      {
        "total_jobs": 12,
        "cached_jobs": 3,
        "local_executions": 9,
        "cloud_executions": 3,
        "local_bytes_processed": 15400200,
        "cloud_bytes_processed": 4120000,
        "total_bytes_processed": 19520200,
        "estimated_time_saved_ms": 18400,
        "estimated_cost_saved_eur": 0.42,
        "local_zero_euro_ratio": 0.75,
        "active_workers": 0,
        "max_workers": 4,
        "queue_depth": 0
      }
      ```
    - `POST /api/v1/stats/telemetry` accepts `{ "target": "LocalWebGpu" | "LocalWasmSimd", "bytes_processed": 128000, "elapsed_ms": 340, "saved_eur": 0.015 }` when the browser finishes a local `0 €` execution.

### 4.2 WebSocket Telemetry Protocol (`GET /api/v1/ws`)
JSON tagged union (`{ "type": "...", "payload": { ... } }`):
- `"WelcomeSnapshot"` — `{ stats: PlatformStats, recent_jobs: JobRecord[] }`
- `"JobQueued"` — `{ job_id, workflow_name, cache_key }`
- `"JobStarted"` — `{ job_id, worker_id }`
- `"NodeProgress"` — `{ job_id, node_id, node_kind, label, status, progress_pct, elapsed_ms, throughput_mbps, target }`
- `"JobCompleted"` — `{ job: JobRecord }`
- `"JobFailed"` — `{ job_id, error }`
- `"StatsUpdated"` — `PlatformStats`

---

## 5. Browser Engine & Studio Frontend (`apps/web`)

### 5.1 Isolation & Vite Configuration
Both `server.headers` and `preview.headers` in `apps/web/vite.config.ts` MUST set:
```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
```
And proxy `/api` (with `ws: true`) to `http://127.0.0.1:3001`.

### 5.2 Browser Engine Modules (`apps/web/src/engine/`)
- `hardware.ts`: Probes `navigator.gpu` (`requestAdapter`, adapter info, `maxBufferSize` / `maxStorageBufferBindingSize` VRAM heuristic), `navigator.hardwareConcurrency`, `window.crossOriginIsolated`, WebAssembly SIMD validation, and `navigator.storage.estimate()`. Returns `ClientHardwareProfile` + rich `HardwareDiagnostics`.
- `opfs.ts`: Streaming read/write/list/delete/clear over `navigator.storage.getDirectory()` (*Origin Private File System*) with graceful fallback to IndexedDB/Memory only if OPFS is unavailable in restricted contexts.
- `wasmClient.ts`: Loads `apps/web/src/wasm-pkg/alkyvo_wasm.js` singleton inside main thread or Web Workers.
- `workers/media.worker.ts` & `workerPool.ts`: Dedicated Web Worker pool executing off-main-thread:
  1. **Audio Pipeline**: Rust Wasm WAV decoding (or pre-decoded `Float32Array` transferred zero-copy for MP3/WebM) → `@huggingface/transformers` `automatic-speech-recognition` (`onnx-community/whisper-tiny` or `Xenova/whisper-tiny` with `device: "webgpu"` and automatic `"wasm"` fallback, streaming model download progress events) → `alkyvo-wasm` `.srt`, `.vtt`, `.txt`, and structured summary.
  2. **Vision Pipeline**: `@huggingface/transformers` background removal (`Xenova/modnet` via `AutoModel` + `AutoProcessor` or `image-segmentation` pipeline with `device: "webgpu"` / `"wasm"` fallback) → extracts raw alpha mask bytes → passes directly to `alkyvo-wasm` `compose_alpha_mask_wasm` for crisp alpha compositing (transparent, solid color, gradient) and batch resize/encode to PNG/WebP.
  3. **Document Pipeline**: Multi-page PDF text & layout extraction via `pdfjs-dist` (for `.pdf`) or real Wasm OCR via `tesseract.js` (for `.png`/`.jpg`/`.webp` document scans) → `alkyvo-wasm` `extract_structured_document_wasm` producing Markdown, CSV, structured tables, amounts, dates, and JSON.
- `dagRunner.ts`: Executes any `DagGraph` end-to-end according to `ExecutionPlan` — running `LocalWebGpu` / `LocalWasmSimd` stages inside the Web Worker pool (using OPFS + `BLAKE3` cache) and dispatching `CloudRustWorker` stages (or `ForceCloud` workflows) to `alkyvo-server` via `/api/v1/files` + `/api/v1/jobs` while streaming live node telemetry!

### 5.3 Three Studio Views (`apps/web/src/pages/` & `components/`)
1. **Quick Studio (1-Click & Batch Consumer Mode)**:
   - Drag-and-drop 1..N files (Audio, Image, PDF/Scan) with auto-detection & batch queue.
   - Interactive **Before / After Image Comparison Slider** + backdrop switcher (Transparent checkerboard, Studio Dark, Pure White, Electric Gradient) + 1-click PNG/WebP download.
   - Interactive **Synchronized Audio Player** with Rust-extracted waveform visualization, clickable live-highlighted transcript segments, and 1-click `.srt`, `.vtt`, `.txt`, `.json` export.
   - **Document Inspector** split view: PDF/Scan preview on the left, structured tabs (`Markdown`, `Tables & CSV`, `Entities & JSON`) on the right.
2. **Visual Workflow Builder (`@xyflow/react` Pro SaaS Mode)**:
   - Node canvas connected live to `alkyvo-wasm` `validate_and_plan_dag`.
   - Palette to add nodes, connect typed ports (invalid cycles/port mismatches rejected live by Rust `DagEngine`), switch routing mode (`Auto Hybride`, `Forcer Local WebGPU/Wasm`, `Forcer Cloud Rust`), load/save presets via `/api/v1/workflows`, and execute real files with animated edges, live latency badges (`ms`), and **`LOCAL 0 €`** vs **`CLOUD RUST`** badges on every node.
3. **Telemetry & Hybrid Engine Monitor**:
   - Real-time diagnostics for `WebGPU`, `Wasm SIMD`, `crossOriginIsolated`, `OPFS` quota/files, live `WebSocket` stream from `alkyvo-server`, interactive **Run Native Wasm Benchmark** button, job history, throughput `Mo/s`, and `Local 0 €` vs `Cloud` savings metrics.
   - Global `Ctrl+K` / `Cmd+K` Command Palette (Raycast/Linear aesthetic) for instant view switching, preset loading, benchmark trigger, and OPFS cache management.
