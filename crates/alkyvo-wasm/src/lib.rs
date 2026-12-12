use alkyvo_core::audio_proc::{decode_wav_to_mono_f32, extract_wav_metadata};
use alkyvo_core::cache::StreamingHasher;
use alkyvo_core::dag::DagEngine;
use alkyvo_core::doc_proc::extract_structured_document;
use alkyvo_core::image_proc::{
    compose_alpha_mask, compose_rgba_buffer_in_place, process_image_bytes, AlphaComposeOptions,
    ImageTransformParams,
};
use alkyvo_core::subtitle_proc::{format_subtitles, summarize_transcript, SubtitleSegment};
use alkyvo_core::types::{
    ClientHardwareProfile, DagEdge, DagGraph, DagNode, NodeKind, NodePosition, RoutingPolicy,
    WasmBenchmarkResult,
};
use std::hint::black_box;
use wasm_bindgen::prelude::*;
#[cfg(target_arch = "wasm32")]
use wasm_bindgen::JsCast;

#[wasm_bindgen(start)]
pub fn init_panic_hook() {
    console_error_panic_hook::set_once();
}

fn to_js_err(err: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&err.to_string())
}

/// 1. Returns the semantic version of the compiled Alkyvo Rust/Wasm engine.
#[wasm_bindgen]
pub fn wasm_version() -> String {
    alkyvo_core::core_version().to_string()
}

/// 2. Validates DAG topology, port compatibility, and cycle-freedom, returning serialized `ExecutionPlan` JSON.
#[wasm_bindgen]
pub fn validate_and_plan_dag(
    dag_json: &str,
    hardware_json: &str,
    input_hash: &str,
) -> Result<String, JsValue> {
    let dag: DagGraph = serde_json::from_str(dag_json)
        .map_err(|e| to_js_err(format!("Invalid DagGraph JSON: {}", e)))?;
    let hardware: ClientHardwareProfile = if hardware_json.trim().is_empty() {
        ClientHardwareProfile::default()
    } else {
        serde_json::from_str(hardware_json)
            .map_err(|e| to_js_err(format!("Invalid ClientHardwareProfile JSON: {}", e)))?
    };

    let plan = DagEngine::validate_and_plan(&dag, &hardware, input_hash).map_err(to_js_err)?;
    serde_json::to_string(&plan).map_err(to_js_err)
}

/// 3. Computes a 64-character lowercase hex BLAKE3 digest over raw bytes.
#[wasm_bindgen]
pub fn blake3_hash_bytes(data: &[u8]) -> String {
    alkyvo_core::cache::blake3_hash_bytes(data)
}

/// 4. Incremental streaming BLAKE3 hasher for large chunked OPFS / File streams.
#[wasm_bindgen]
#[derive(Default)]
pub struct WasmStreamingHasher {
    inner: StreamingHasher,
}

#[wasm_bindgen]
impl WasmStreamingHasher {
    #[wasm_bindgen(constructor)]
    pub fn new() -> WasmStreamingHasher {
        WasmStreamingHasher {
            inner: StreamingHasher::new(),
        }
    }

    pub fn update(&mut self, chunk: &[u8]) {
        self.inner.update(chunk);
    }

    pub fn finalize(&self) -> String {
        self.inner.finalize()
    }
}

/// 5. Computes canonical content-addressable node cache key:
/// `BLAKE3(input_hash + "::" + node_kind + "::" + canonical_sorted_params_json)`.
#[wasm_bindgen]
pub fn compute_node_cache_key(
    input_hash: &str,
    node_kind: &str,
    params_json: &str,
) -> Result<String, JsValue> {
    alkyvo_core::cache::compute_node_cache_key(input_hash, node_kind, params_json)
        .map_err(to_js_err)
}

/// 6. Executes pure-Rust image decode, crop, Lanczos3 resize, color LUT transform, and PNG/WebP/JPEG encode.
#[wasm_bindgen]
pub fn process_image_wasm(image_bytes: &[u8], ops_json: &str) -> Result<Vec<u8>, JsValue> {
    let params: ImageTransformParams = if ops_json.trim().is_empty() {
        ImageTransformParams::default()
    } else {
        serde_json::from_str(ops_json)
            .map_err(|e| to_js_err(format!("Invalid ImageTransformParams JSON: {}", e)))?
    };
    process_image_bytes(image_bytes, &params).map_err(to_js_err)
}

/// 7. Composites an AI foreground alpha matte (`0..=255`, `mask_width x mask_height`) over encoded image bytes.
#[wasm_bindgen]
pub fn compose_alpha_mask_wasm(
    image_bytes: &[u8],
    mask_alpha: &[u8],
    mask_width: u32,
    mask_height: u32,
    options_json: &str,
) -> Result<Vec<u8>, JsValue> {
    let opts: AlphaComposeOptions = if options_json.trim().is_empty() {
        AlphaComposeOptions::default()
    } else {
        serde_json::from_str(options_json)
            .map_err(|e| to_js_err(format!("Invalid AlphaComposeOptions JSON: {}", e)))?
    };
    compose_alpha_mask(image_bytes, mask_alpha, mask_width, mask_height, &opts).map_err(to_js_err)
}

/// 8a. Decodes RIFF/WAVE bytes into normalized mono `f32` PCM resampled to `target_sample_rate` (e.g. 16000 Hz),
/// exposed to JavaScript / Web Workers as a `Float32Array`.
#[wasm_bindgen]
pub fn decode_wav_pcm_wasm(
    wav_bytes: &[u8],
    target_sample_rate: u32,
) -> Result<Vec<f32>, JsValue> {
    let (pcm, _) = decode_wav_to_mono_f32(wav_bytes, target_sample_rate, 0).map_err(to_js_err)?;
    Ok(pcm)
}

/// 8b. Extracts WAV stream metadata and `num_peaks` normalized waveform envelope buckets as JSON.
#[wasm_bindgen]
pub fn extract_wav_metadata_wasm(wav_bytes: &[u8], num_peaks: usize) -> Result<String, JsValue> {
    let peaks_count = if num_peaks == 0 { 96 } else { num_peaks };
    let meta = extract_wav_metadata(wav_bytes, peaks_count).map_err(to_js_err)?;
    serde_json::to_string(&meta).map_err(to_js_err)
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "number | bigint")]
    pub type OffsetMsArg;
}

fn parse_offset_ms(val: &JsValue) -> Result<i64, JsValue> {
    if val.is_undefined() || val.is_null() {
        return Ok(0);
    }
    if let Some(num) = val.as_f64() {
        if !num.is_finite() {
            return Err(to_js_err("offset_ms must be a finite number"));
        }
        return Ok(num.round() as i64);
    }
    if val.is_bigint() {
        let bi = js_sys::BigInt::new(val).map_err(|_| to_js_err("Invalid BigInt offset_ms"))?;
        let s: String = bi
            .to_string(10)
            .map_err(|_| to_js_err("Failed to format BigInt offset_ms"))?
            .into();
        return s
            .parse::<i64>()
            .map_err(|e| to_js_err(format!("offset_ms BigInt out of i64 range: {}", e)));
    }
    Err(to_js_err("offset_ms must be a number or bigint"))
}

/// 9. Formats timestamped `SubtitleSegment` JSON array into `.srt`, `.vtt`, or `.txt`.
#[wasm_bindgen]
pub fn format_subtitles_wasm(
    segments_json: &str,
    format: &str,
    offset_ms: &OffsetMsArg,
    max_chars_per_line: usize,
) -> Result<String, JsValue> {
    let parsed_offset = parse_offset_ms(offset_ms.as_ref())?;
    let segments: Vec<SubtitleSegment> = serde_json::from_str(segments_json)
        .map_err(|e| to_js_err(format!("Invalid SubtitleSegment array JSON: {}", e)))?;
    format_subtitles(&segments, format, parsed_offset, max_chars_per_line).map_err(to_js_err)
}

/// 10. Summarizes timestamped `SubtitleSegment` JSON into executive summary, key points, WPM, and chapters.
#[wasm_bindgen]
pub fn summarize_transcript_wasm(segments_json: &str) -> Result<String, JsValue> {
    let val: serde_json::Value = serde_json::from_str(segments_json)
        .map_err(|e| to_js_err(format!("Invalid transcript segments JSON: {}", e)))?;

    let (segments, max_kp): (Vec<SubtitleSegment>, usize) = match val {
        serde_json::Value::Array(_) => {
            let segs: Vec<SubtitleSegment> = serde_json::from_value(val)
                .map_err(|e| to_js_err(format!("Invalid SubtitleSegment items: {}", e)))?;
            (segs, 5)
        }
        serde_json::Value::Object(mut map) => {
            let max_kp = map
                .get("max_key_points")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize)
                .unwrap_or(5);
            let seg_val = map
                .remove("segments")
                .ok_or_else(|| to_js_err("Expected array or object with 'segments' field"))?;
            let segs: Vec<SubtitleSegment> = serde_json::from_value(seg_val)
                .map_err(|e| to_js_err(format!("Invalid SubtitleSegment items: {}", e)))?;
            (segs, max_kp)
        }
        _ => {
            return Err(to_js_err(
                "Expected JSON array of SubtitleSegment objects",
            ));
        }
    };

    let result = summarize_transcript(&segments, max_kp);
    serde_json::to_string(&result).map_err(to_js_err)
}

/// 11. Extracts clean Markdown, RFC-4180 CSV, tables, monetary amounts, dates, emails, URLs, and key-values.
#[wasm_bindgen]
pub fn extract_structured_document_wasm(raw_text: &str) -> Result<String, JsValue> {
    let structured = extract_structured_document(raw_text);
    serde_json::to_string(&structured).map_err(to_js_err)
}

/// 12. Executes real native Wasm BLAKE3 hashing, RGBA alpha composition, and DAG topological planning
/// inside the browser/Worker and returns `{ blake3_mbps, image_mpixels_per_sec, dag_plan_us, total_elapsed_ms }`.
#[wasm_bindgen]
pub fn run_wasm_benchmark(buffer_size_kb: usize) -> Result<String, JsValue> {
    let total_start = now_ms();

    // 1. BLAKE3 Throughput Benchmark
    let clamped_kb = if buffer_size_kb == 0 {
        1024
    } else {
        buffer_size_kb.clamp(64, 16_384)
    };
    let byte_len = clamped_kb * 1024;
    let mut hash_buf: Vec<u8> = (0..byte_len)
        .map(|i| ((i.wrapping_mul(31).wrapping_add(17)) & 0xFF) as u8)
        .collect();

    let t_b3_start = now_ms();
    let mut b3_iters = 0usize;
    loop {
        hash_buf[b3_iters % byte_len] = hash_buf[b3_iters % byte_len].wrapping_add(1);
        let digest = alkyvo_core::cache::blake3_hash_bytes(black_box(&hash_buf));
        black_box(digest);
        b3_iters += 1;
        let elapsed = now_ms() - t_b3_start;
        if (b3_iters >= 8 && elapsed >= 14.0) || b3_iters >= 512 {
            break;
        }
    }
    let b3_elapsed_ms = (now_ms() - t_b3_start).max(0.25);
    let total_mb = ((byte_len * b3_iters) as f64) / (1024.0 * 1024.0);
    let blake3_mbps = round_2(total_mb / (b3_elapsed_ms / 1000.0));

    // 2. RGBA Alpha Composition Throughput Benchmark (512x512 = 262,144 pixels per pass)
    let pixels_per_frame = 512usize * 512usize;
    let mut rgba_buf: Vec<u8> = (0..(pixels_per_frame * 4))
        .map(|i| ((i.wrapping_mul(13).wrapping_add(7)) & 0xFF) as u8)
        .collect();
    let mask_buf: Vec<u8> = (0..pixels_per_frame)
        .map(|i| ((i.wrapping_mul(7)) & 0xFF) as u8)
        .collect();

    let t_img_start = now_ms();
    let mut img_iters = 0usize;
    loop {
        compose_rgba_buffer_in_place(
            black_box(&mut rgba_buf),
            black_box(&mask_buf),
            [15, 23, 42, 255],
        );
        img_iters += 1;
        let elapsed = now_ms() - t_img_start;
        if (img_iters >= 8 && elapsed >= 14.0) || img_iters >= 512 {
            break;
        }
    }
    let img_elapsed_ms = (now_ms() - t_img_start).max(0.25);
    let total_mpixels = ((pixels_per_frame * img_iters) as f64) / 1_000_000.0;
    let image_mpixels_per_sec = round_2(total_mpixels / (img_elapsed_ms / 1000.0));

    // 3. DAG Topological Validation & Chained Cache Planning Benchmark
    let bench_dag = build_benchmark_dag();
    let bench_hw = ClientHardwareProfile::default();

    let t_dag_start = now_ms();
    let mut dag_iters = 0usize;
    loop {
        let plan = DagEngine::validate_and_plan(
            black_box(&bench_dag),
            black_box(&bench_hw),
            "bench_blake3_seed_0123456789abcdef",
        )
        .map_err(to_js_err)?;
        black_box(plan);
        dag_iters += 1;
        let elapsed = now_ms() - t_dag_start;
        if (dag_iters >= 32 && elapsed >= 8.0) || dag_iters >= 2048 {
            break;
        }
    }
    let dag_elapsed_ms = (now_ms() - t_dag_start).max(0.05);
    let dag_plan_us = round_2((dag_elapsed_ms * 1000.0) / (dag_iters as f64));

    let total_elapsed_ms = round_2((now_ms() - total_start).max(0.5));

    let res = WasmBenchmarkResult {
        blake3_mbps,
        image_mpixels_per_sec,
        dag_plan_us,
        total_elapsed_ms,
    };
    serde_json::to_string(&res).map_err(to_js_err)
}

/// Safe high-resolution clock across Browser Main Thread, Dedicated Web Workers, and Node.js
/// without touching `std::time::Instant` on `wasm32-unknown-unknown`.
fn now_ms() -> f64 {
    #[cfg(target_arch = "wasm32")]
    {
        let global = js_sys::global();
        if let Ok(perf) = js_sys::Reflect::get(&global, &JsValue::from_str("performance")) {
            if !perf.is_undefined() && !perf.is_null() {
                if let Ok(now_prop) = js_sys::Reflect::get(&perf, &JsValue::from_str("now")) {
                    if let Some(now_fn) = now_prop.dyn_ref::<js_sys::Function>() {
                        if let Ok(val) = now_fn.call0(&perf) {
                            if let Some(ms) = val.as_f64() {
                                if ms.is_finite() {
                                    return ms;
                                }
                            }
                        }
                    }
                }
            }
        }
        js_sys::Date::now()
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        use std::time::{SystemTime, UNIX_EPOCH};
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs_f64() * 1000.0)
            .unwrap_or(0.0)
    }
}

fn round_2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn build_benchmark_dag() -> DagGraph {
    let mk_node = |id: &str, kind: NodeKind, params: serde_json::Value| DagNode {
        id: id.to_string(),
        kind,
        label: id.to_string(),
        params,
        position: NodePosition { x: 0.0, y: 0.0 },
        override_target: None,
    };
    let mk_edge = |id: &str, src: &str, dst: &str| DagEdge {
        id: id.to_string(),
        source: src.to_string(),
        source_port: "out".to_string(),
        target: dst.to_string(),
        target_port: "in".to_string(),
    };

    DagGraph {
        id: "wf-bench".to_string(),
        name: "Wasm Benchmark Hybrid Pipeline".to_string(),
        description: "6-node diamond audio AI workflow".to_string(),
        routing_policy: RoutingPolicy::AutoHybrid,
        nodes: vec![
            mk_node("n1", NodeKind::FileInput, serde_json::json!({"source": "opfs"})),
            mk_node(
                "n2",
                NodeKind::AudioDecode,
                serde_json::json!({"target_sample_rate": 16000, "peak_buckets": 96}),
            ),
            mk_node(
                "n3",
                NodeKind::WhisperTranscribe,
                serde_json::json!({"model": "Xenova/whisper-tiny", "language": "auto"}),
            ),
            mk_node(
                "n4",
                NodeKind::SubtitleFormatter,
                serde_json::json!({"format": "srt", "max_chars_per_line": 42}),
            ),
            mk_node(
                "n5",
                NodeKind::TextSummarizer,
                serde_json::json!({"max_key_points": 5}),
            ),
            mk_node(
                "n6",
                NodeKind::CloudSyncExport,
                serde_json::json!({"sync_cloud": false}),
            ),
        ],
        edges: vec![
            mk_edge("e1", "n1", "n2"),
            mk_edge("e2", "n2", "n3"),
            mk_edge("e3", "n3", "n4"),
            mk_edge("e4", "n3", "n5"),
            mk_edge("e5", "n4", "n6"),
            mk_edge("e6", "n5", "n6"),
        ],
    }
}
