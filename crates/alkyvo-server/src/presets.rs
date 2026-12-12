use alkyvo_core::{DagEdge, DagGraph, DagNode, NodeKind, NodePosition, RoutingPolicy};
use serde_json::json;

fn node(
    id: &str,
    kind: NodeKind,
    label: &str,
    params: serde_json::Value,
    x: f64,
    y: f64,
) -> DagNode {
    DagNode {
        id: id.to_string(),
        kind,
        label: label.to_string(),
        params,
        position: NodePosition { x, y },
        override_target: None,
    }
}

fn edge(id: &str, source: &str, target: &str) -> DagEdge {
    DagEdge {
        id: id.to_string(),
        source: source.to_string(),
        source_port: "out".to_string(),
        target: target.to_string(),
        target_port: "in".to_string(),
    }
}

/// Returns the 3 official production workflow presets matching `apps/web/src/presets/workflows.ts`
/// and `ARCHITECTURE.md` Section 4.1.9.
pub fn official_workflow_presets() -> Vec<DagGraph> {
    vec![
        DagGraph {
            id: "wf-audio-whisper".to_string(),
            name: "Whisper AI Audio → Subtitles & Summary".to_string(),
            description: "Decodes WAV/MP3 audio, runs Whisper AI speech recognition on WebGPU, and generates synchronized .srt/.vtt subtitles plus structured key points.".to_string(),
            routing_policy: RoutingPolicy::AutoHybrid,
            nodes: vec![
                node(
                    "n-input",
                    NodeKind::FileInput,
                    "Audio Source",
                    json!({ "accept": "audio/*" }),
                    40.0,
                    170.0,
                ),
                node(
                    "n-decode",
                    NodeKind::AudioDecode,
                    "16kHz PCM Decode",
                    json!({ "target_sample_rate": 16000 }),
                    300.0,
                    170.0,
                ),
                node(
                    "n-whisper",
                    NodeKind::WhisperTranscribe,
                    "Whisper AI (WebGPU)",
                    json!({ "model": "Xenova/whisper-tiny", "language": "auto" }),
                    570.0,
                    170.0,
                ),
                node(
                    "n-srt",
                    NodeKind::SubtitleFormatter,
                    "SRT / VTT Formatter",
                    json!({ "format": "srt", "offset_ms": 0, "max_chars_per_line": 42 }),
                    860.0,
                    80.0,
                ),
                node(
                    "n-summary",
                    NodeKind::TextSummarizer,
                    "Executive Summary",
                    json!({ "max_key_points": 5 }),
                    860.0,
                    260.0,
                ),
                node(
                    "n-export",
                    NodeKind::CloudSyncExport,
                    "Export Subtitles & JSON",
                    json!({ "sync_cloud": false }),
                    1150.0,
                    170.0,
                ),
            ],
            edges: vec![
                edge("e1", "n-input", "n-decode"),
                edge("e2", "n-decode", "n-whisper"),
                edge("e3", "n-whisper", "n-srt"),
                edge("e4", "n-whisper", "n-summary"),
                edge("e5", "n-srt", "n-export"),
                edge("e6", "n-summary", "n-export"),
            ],
        },
        DagGraph {
            id: "wf-image-cutout".to_string(),
            name: "Vision AI Cutout → Rust Wasm Studio Backdrop".to_string(),
            description: "Segments foreground subject with Vision AI, composites alpha matte in Rust WebAssembly, applies color/resize transforms, and exports crisp PNG/WebP.".to_string(),
            routing_policy: RoutingPolicy::AutoHybrid,
            nodes: vec![
                node(
                    "n-img-in",
                    NodeKind::FileInput,
                    "Image Batch Input",
                    json!({ "accept": "image/*" }),
                    40.0,
                    170.0,
                ),
                node(
                    "n-img-dec",
                    NodeKind::ImageDecode,
                    "RGBA8 Decode",
                    json!({}),
                    280.0,
                    170.0,
                ),
                node(
                    "n-img-ai",
                    NodeKind::AiBackgroundRemoval,
                    "MODNet AI Cutout",
                    json!({ "model": "Xenova/modnet", "feather_radius": 1 }),
                    520.0,
                    170.0,
                ),
                node(
                    "n-img-xform",
                    NodeKind::RustImageTransform,
                    "Rust Alpha & Resize",
                    json!({ "backdrop_mode": "transparent", "brightness": 0, "contrast": 4 }),
                    780.0,
                    170.0,
                ),
                node(
                    "n-img-enc",
                    NodeKind::ImageEncode,
                    "PNG / WebP Encode",
                    json!({ "output_format": "png" }),
                    1030.0,
                    170.0,
                ),
                node(
                    "n-img-exp",
                    NodeKind::CloudSyncExport,
                    "Studio Export",
                    json!({ "sync_cloud": false }),
                    1270.0,
                    170.0,
                ),
            ],
            edges: vec![
                edge("ei1", "n-img-in", "n-img-dec"),
                edge("ei2", "n-img-dec", "n-img-ai"),
                edge("ei3", "n-img-ai", "n-img-xform"),
                edge("ei4", "n-img-xform", "n-img-enc"),
                edge("ei5", "n-img-enc", "n-img-exp"),
            ],
        },
        DagGraph {
            id: "wf-doc-intelligence".to_string(),
            name: "PDF & Scan OCR → Structured Tables, CSV & JSON".to_string(),
            description: "Extracts multi-page PDF layouts or scanned images via Wasm OCR, parses tables, amounts, and dates in Rust, and syncs structured JSON/CSV.".to_string(),
            routing_policy: RoutingPolicy::AutoHybrid,
            nodes: vec![
                node(
                    "n-doc-in",
                    NodeKind::FileInput,
                    "PDF / Scan Input",
                    json!({ "accept": ".pdf,image/*" }),
                    60.0,
                    170.0,
                ),
                node(
                    "n-doc-ocr",
                    NodeKind::PdfOcrExtractor,
                    "PDF.js / Tesseract OCR",
                    json!({ "ocr_lang": "eng+fra" }),
                    360.0,
                    170.0,
                ),
                node(
                    "n-doc-parse",
                    NodeKind::StructuredDataParser,
                    "Rust Structured Parser",
                    json!({ "extract_tables": true, "extract_entities": true }),
                    680.0,
                    170.0,
                ),
                node(
                    "n-doc-exp",
                    NodeKind::CloudSyncExport,
                    "CSV / JSON / Cloud Sync",
                    json!({ "sync_cloud": true }),
                    1000.0,
                    170.0,
                ),
            ],
            edges: vec![
                edge("ed1", "n-doc-in", "n-doc-ocr"),
                edge("ed2", "n-doc-ocr", "n-doc-parse"),
                edge("ed3", "n-doc-parse", "n-doc-exp"),
            ],
        },
    ]
}
