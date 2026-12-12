# ALKYVO — Hybrid WebGPU, Rust Wasm & Cloud Workflow Studio

**Alkyvo** is a high-performance SaaS platform and visual workflow studio for **Audio, Vision/Image, and Document/PDF Intelligence**, engineered around a shared **Rust + WebAssembly SIMD + WebGPU** browser engine (`0 €` marginal server cost) paired with an asynchronous **Cloud Rust (`Axum` + `Tokio` + `SQLite WAL` + `WebSockets`)** worker cluster and **100% open-weight AI models**.

---

## Key Capabilities

- **Zero-Freeze `60 fps` Client Engine (`WebGPU` + `Wasm SIMD128` + `OPFS`)**:
  - Dedicated **Web Worker Pool** executing heavy neural inference and Rust binary processing completely off the main UI thread using zero-copy `Transferable` `ArrayBuffer` transfers and streaming storage in the browser's **Origin Private File System (`OPFS`)**.
  - `COOP: same-origin` + `COEP: credentialless` isolation enabling `SharedArrayBuffer` / high-resolution memory & multi-threaded Wasm while seamlessly streaming open-weight ONNX models from HuggingFace CDN.
- **Open-Weight AI Pipelines Coupled with Pure Rust WebAssembly**:
  1. **Audio & Speech AI**: Real-time WAV/audio PCM decoding & resampling (`16 kHz` mono + waveform peak envelopes) in Rust Wasm → multilingual speech recognition with timestamps (`Whisper` via `@huggingface/transformers` WebGPU/Wasm) → sub-millisecond `.srt` / `.vtt` subtitle generation & executive summary in `alkyvo-wasm`.
  2. **Vision & Studio Cutout AI**: Foreground alpha matte segmentation (`MODNet` via WebGPU/Wasm) → `< 15 ms` Rust Wasm bilinear alpha compositing, separable feathering, Lanczos3 resize, color grading, and transparent `PNG` / lossless `WebP` encoding.
  3. **Document, PDF & Scan OCR Intelligence**: Multi-page PDF layout extraction (`pdfjs-dist`) and scanned image Wasm OCR (`tesseract.js`) → Rust Wasm structured parser extracting RFC-4180 `CSV` & `Markdown` tables, monetary amounts, dates, emails, key-value metadata, and `JSON`.
- **Smart Hybrid DAG Execution Router (`DagEngine` & `ExecutionPlanner`)**:
  - Shared pure-Rust topological planner (`crates/alkyvo-core`) validating typed ports, detecting cycles, computing Kahn parallel execution stages, chaining canonical `BLAKE3` content-addressable cache keys, and dynamically routing nodes across `LocalWebGpu`, `LocalWasmSimd`, and `CloudRustWorker`.
- **Asynchronous Cloud Rust Cluster (`crates/alkyvo-server`)**:
  - Streaming multipart file uploads with incremental `O(1)`-RAM `BLAKE3` hashing and automatic content-addressable blob deduplication.
  - Bounded `tokio::sync::mpsc` + `Semaphore` worker pool with HTTP `429` backpressure, `SQLite WAL` persistence, deterministic `BLAKE3` artifact cache hits, and real-time `WebSocket` node progress telemetry (`/api/v1/ws`).

---

## Monorepo Architecture

```text
alkyvo/
├── ARCHITECTURE.md               # Shared technical contract (DAG schemas, Wasm exports, REST & WS API)
├── Cargo.toml                    # Rust workspace (resolver = "2", LTO + opt-level 3 + Wasm SIMD128)
├── crates/
│   ├── alkyvo-core/              # Pure Rust core shared between x86_64/ARM64 Server & wasm32 Browser
│   ├── alkyvo-wasm/              # wasm-bindgen bridge compiled to apps/web/src/wasm-pkg
│   └── alkyvo-server/            # Cloud Rust Backend (Axum, Tokio, SQLite WAL, Jobs, WebSockets)
├── apps/
│   └── web/                      # Hybrid Studio Frontend (Vite + React 18 + TS strict + Tailwind v4 + @xyflow/react)
└── scripts/
    ├── generate-fixtures.py      # Real binary test fixture generator (.wav, .png, .pdf)
    ├── build-all.sh              # Full production build pipeline (Rust tests + Wasm + Server + Web)
    └── verify-e2e.sh             # End-to-end automated verification (REST, BLAKE3 dedup, Jobs, Cache, WS)
```

---

## Quick Start

### Prerequisites
- **Rust** (`stable`) + `wasm32-unknown-unknown` target + `wasm-pack`
- **Node.js** `>= 20` & `npm`
- **Python 3** (for E2E fixture generation & verification suite)

### 1. Full Production Build
```bash
./scripts/build-all.sh
```

### 2. Run Automated E2E Verification Suite
```bash
./scripts/verify-e2e.sh
```

### 3. Launch Hybrid Studio Locally
Terminal 1 — **Cloud Rust Backend** (`http://127.0.0.1:3001`):
```bash
cargo run --release -p alkyvo-server
```

Terminal 2 — **WebGPU & Wasm Studio Frontend** (`http://localhost:5173`):
```bash
cd apps/web
npm run dev
```

Press **`Ctrl+K`** (or **`⌘K`**) anywhere in the Studio to open the Command Palette, switch between **Quick Studio**, **Visual Workflow Builder**, and **Telemetry & Hybrid Engine Monitor**, load real binary sample files, or run the native WebAssembly SIMD benchmark.
