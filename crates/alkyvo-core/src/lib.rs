//! Alkyvo shared core library (native `x86_64`/`aarch64` + `wasm32-unknown-unknown`).

pub mod audio_proc;
pub mod cache;
pub mod dag;
pub mod doc_proc;
pub mod image_proc;
pub mod subtitle_proc;
pub mod types;

pub use audio_proc::{
    decode_wav_to_mono_f32, detect_speech_segments_vad, extract_wav_metadata, WavMetadata,
};
pub use cache::{
    blake3_hash_bytes, canonicalize_json, canonicalize_json_value, compute_node_cache_key,
    compute_node_cache_key_value, StreamingHasher,
};
pub use dag::{validate_and_plan, DagEngine, ExecutionPlanner};
pub use doc_proc::{
    extract_structured_document, extract_text_from_pdf_bytes, DocumentStats, ExtractedAmount,
    ExtractedTable, KeyValuePair, StructuredDocumentResult,
};
pub use image_proc::{
    compose_alpha_mask, compose_rgba_buffer_in_place, estimate_foreground_alpha_mask,
    inspect_image_dimensions, process_image_bytes, AlphaComposeOptions, CropRect, ImageDimensions,
    ImageTransformParams,
};
pub use subtitle_proc::{
    format_subtitles, summarize_transcript, SubtitleSegment, TranscriptChapter,
    TranscriptSummaryResult,
};
pub use types::{
    ClientHardwareProfile, CoreError, DagEdge, DagGraph, DagNode, ExecutionPlan, ExecutionTarget,
    NodeKind, NodePosition, PlannedNode, PortType, RoutingPolicy, WasmBenchmarkResult,
};

pub fn core_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}
