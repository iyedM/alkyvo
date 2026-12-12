use serde::{Deserialize, Deserializer, Serialize};
use std::fmt;
use thiserror::Error;

/// Typed payload ports connecting nodes across an Alkyvo workflow DAG.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PortType {
    BinaryBlob,
    AudioPcm,
    ImageRgba,
    ExtractedText,
    SubtitleTrack,
    StructuredJson,
}

impl PortType {
    pub fn as_str(&self) -> &'static str {
        match self {
            PortType::BinaryBlob => "BinaryBlob",
            PortType::AudioPcm => "AudioPcm",
            PortType::ImageRgba => "ImageRgba",
            PortType::ExtractedText => "ExtractedText",
            PortType::SubtitleTrack => "SubtitleTrack",
            PortType::StructuredJson => "StructuredJson",
        }
    }

    /// Port compatibility matrix adhering strictly to `ARCHITECTURE.md` Section 2.1:
    /// 1. `source == target` is always `true`.
    /// 2. `target == BinaryBlob` is always `true` (any typed payload can be serialized/exported).
    /// 3. `source == BinaryBlob` is compatible with `AudioPcm`, `ImageRgba`, and `ExtractedText`
    ///    when `target_kind` is a decoder/extractor or unified AI node.
    /// 4. `SubtitleTrack -> ExtractedText` and `StructuredJson -> ExtractedText` are `true`.
    pub fn is_compatible(source: PortType, target: PortType, target_kind: NodeKind) -> bool {
        if source == target {
            return true;
        }
        if target == PortType::BinaryBlob {
            return true;
        }
        if source == PortType::BinaryBlob
            && matches!(
                target,
                PortType::AudioPcm | PortType::ImageRgba | PortType::ExtractedText
            )
            && matches!(
                target_kind,
                NodeKind::AudioDecode
                    | NodeKind::WhisperTranscribe
                    | NodeKind::ImageDecode
                    | NodeKind::AiBackgroundRemoval
                    | NodeKind::RustImageTransform
                    | NodeKind::PdfOcrExtractor
            )
        {
            return true;
        }
        matches!(
            (source, target),
            (PortType::SubtitleTrack, PortType::ExtractedText)
                | (PortType::StructuredJson, PortType::ExtractedText)
        )
    }
}

impl fmt::Display for PortType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Complete catalog of Alkyvo workflow processing nodes (`ARCHITECTURE.md` Section 2.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum NodeKind {
    FileInput,
    AudioDecode,
    WhisperTranscribe,
    SubtitleFormatter,
    TextSummarizer,
    ImageDecode,
    AiBackgroundRemoval,
    RustImageTransform,
    ImageEncode,
    PdfOcrExtractor,
    StructuredDataParser,
    CloudSyncExport,
}

impl NodeKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            NodeKind::FileInput => "FileInput",
            NodeKind::AudioDecode => "AudioDecode",
            NodeKind::WhisperTranscribe => "WhisperTranscribe",
            NodeKind::SubtitleFormatter => "SubtitleFormatter",
            NodeKind::TextSummarizer => "TextSummarizer",
            NodeKind::ImageDecode => "ImageDecode",
            NodeKind::AiBackgroundRemoval => "AiBackgroundRemoval",
            NodeKind::RustImageTransform => "RustImageTransform",
            NodeKind::ImageEncode => "ImageEncode",
            NodeKind::PdfOcrExtractor => "PdfOcrExtractor",
            NodeKind::StructuredDataParser => "StructuredDataParser",
            NodeKind::CloudSyncExport => "CloudSyncExport",
        }
    }

    pub fn input_port(&self) -> Option<PortType> {
        match self {
            NodeKind::FileInput => None,
            NodeKind::AudioDecode => Some(PortType::BinaryBlob),
            NodeKind::WhisperTranscribe => Some(PortType::AudioPcm),
            NodeKind::SubtitleFormatter => Some(PortType::SubtitleTrack),
            NodeKind::TextSummarizer => Some(PortType::ExtractedText),
            NodeKind::ImageDecode => Some(PortType::BinaryBlob),
            NodeKind::AiBackgroundRemoval => Some(PortType::ImageRgba),
            NodeKind::RustImageTransform => Some(PortType::ImageRgba),
            NodeKind::ImageEncode => Some(PortType::ImageRgba),
            NodeKind::PdfOcrExtractor => Some(PortType::BinaryBlob),
            NodeKind::StructuredDataParser => Some(PortType::ExtractedText),
            NodeKind::CloudSyncExport => Some(PortType::BinaryBlob),
        }
    }

    pub fn output_port(&self) -> PortType {
        match self {
            NodeKind::FileInput => PortType::BinaryBlob,
            NodeKind::AudioDecode => PortType::AudioPcm,
            NodeKind::WhisperTranscribe => PortType::SubtitleTrack,
            NodeKind::SubtitleFormatter => PortType::ExtractedText,
            NodeKind::TextSummarizer => PortType::StructuredJson,
            NodeKind::ImageDecode => PortType::ImageRgba,
            NodeKind::AiBackgroundRemoval => PortType::ImageRgba,
            NodeKind::RustImageTransform => PortType::ImageRgba,
            NodeKind::ImageEncode => PortType::BinaryBlob,
            NodeKind::PdfOcrExtractor => PortType::ExtractedText,
            NodeKind::StructuredDataParser => PortType::StructuredJson,
            NodeKind::CloudSyncExport => PortType::BinaryBlob,
        }
    }

    pub fn default_target(&self) -> ExecutionTarget {
        match self {
            NodeKind::WhisperTranscribe | NodeKind::AiBackgroundRemoval => {
                ExecutionTarget::LocalWebGpu
            }
            NodeKind::FileInput
            | NodeKind::AudioDecode
            | NodeKind::SubtitleFormatter
            | NodeKind::TextSummarizer
            | NodeKind::ImageDecode
            | NodeKind::RustImageTransform
            | NodeKind::ImageEncode
            | NodeKind::PdfOcrExtractor
            | NodeKind::StructuredDataParser
            | NodeKind::CloudSyncExport => ExecutionTarget::LocalWasmSimd,
        }
    }
}

impl fmt::Display for NodeKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Compute target where a workflow node is scheduled to execute.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ExecutionTarget {
    LocalWebGpu,
    LocalWasmSimd,
    CloudRustWorker,
}

impl ExecutionTarget {
    pub fn as_str(&self) -> &'static str {
        match self {
            ExecutionTarget::LocalWebGpu => "LocalWebGpu",
            ExecutionTarget::LocalWasmSimd => "LocalWasmSimd",
            ExecutionTarget::CloudRustWorker => "CloudRustWorker",
        }
    }

    pub fn is_local(&self) -> bool {
        matches!(
            self,
            ExecutionTarget::LocalWebGpu | ExecutionTarget::LocalWasmSimd
        )
    }
}

impl fmt::Display for ExecutionTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// High-level execution routing policy for a workflow DAG.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
pub enum RoutingPolicy {
    #[default]
    AutoHybrid,
    ForceLocal,
    ForceCloud,
}

impl RoutingPolicy {
    pub fn as_str(&self) -> &'static str {
        match self {
            RoutingPolicy::AutoHybrid => "AutoHybrid",
            RoutingPolicy::ForceLocal => "ForceLocal",
            RoutingPolicy::ForceCloud => "ForceCloud",
        }
    }
}

impl fmt::Display for RoutingPolicy {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

fn default_concurrency() -> u32 {
    4
}

fn default_bandwidth_mbps() -> f64 {
    100.0
}

pub(crate) fn deserialize_u64_lenient<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: Deserializer<'de>,
{
    let val = serde_json::Value::deserialize(deserializer)?;
    match val {
        serde_json::Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                Ok(u)
            } else if let Some(i) = n.as_i64() {
                Ok(i.max(0) as u64)
            } else if let Some(f) = n.as_f64() {
                Ok(f.max(0.0).round() as u64)
            } else {
                Ok(0)
            }
        }
        serde_json::Value::Null => Ok(0),
        other => Err(serde::de::Error::custom(format!(
            "expected integer or number, got {}",
            other
        ))),
    }
}

pub(crate) fn deserialize_u32_lenient<'de, D>(deserializer: D) -> Result<u32, D::Error>
where
    D: Deserializer<'de>,
{
    let u = deserialize_u64_lenient(deserializer)?;
    Ok(u.min(u32::MAX as u64) as u32)
}

pub(crate) fn deserialize_string_or_null<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    let opt = Option::<String>::deserialize(deserializer)?;
    Ok(opt.unwrap_or_default())
}

/// Real-time client browser/device capability profile (`ARCHITECTURE.md` Section 2.4).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ClientHardwareProfile {
    #[serde(default)]
    pub has_webgpu: bool,
    #[serde(default, deserialize_with = "deserialize_u64_lenient")]
    pub vram_estimate_mb: u64,
    #[serde(
        default = "default_concurrency",
        deserialize_with = "deserialize_u32_lenient"
    )]
    pub hardware_concurrency: u32,
    #[serde(default)]
    pub is_mobile: bool,
    #[serde(default = "default_bandwidth_mbps")]
    pub network_bandwidth_mbps: f64,
    #[serde(default, deserialize_with = "deserialize_u64_lenient")]
    pub file_size_bytes: u64,
    #[serde(default)]
    pub cross_origin_isolated: bool,
    #[serde(default)]
    pub wasm_simd_supported: bool,
}

impl Default for ClientHardwareProfile {
    fn default() -> Self {
        Self {
            has_webgpu: true,
            vram_estimate_mb: 4096,
            hardware_concurrency: 8,
            is_mobile: false,
            network_bandwidth_mbps: 150.0,
            file_size_bytes: 4_194_304,
            cross_origin_isolated: true,
            wasm_simd_supported: true,
        }
    }
}

/// 2D visual canvas coordinates for a node in the workflow studio.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
pub struct NodePosition {
    #[serde(default)]
    pub x: f64,
    #[serde(default)]
    pub y: f64,
}

fn default_empty_object() -> serde_json::Value {
    serde_json::Value::Object(serde_json::Map::new())
}

fn default_out_port() -> String {
    "out".to_string()
}

fn default_in_port() -> String {
    "in".to_string()
}

/// A single processing node inside a `DagGraph`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DagNode {
    pub id: String,
    pub kind: NodeKind,
    pub label: String,
    #[serde(default = "default_empty_object")]
    pub params: serde_json::Value,
    #[serde(default)]
    pub position: NodePosition,
    #[serde(default)]
    pub override_target: Option<ExecutionTarget>,
}

/// Directed edge connecting `source` node's output port to `target` node's input port.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DagEdge {
    pub id: String,
    pub source: String,
    #[serde(default = "default_out_port")]
    pub source_port: String,
    pub target: String,
    #[serde(default = "default_in_port")]
    pub target_port: String,
}

/// Complete workflow graph specification (`ARCHITECTURE.md` Section 2.5).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DagGraph {
    pub id: String,
    pub name: String,
    #[serde(default, deserialize_with = "deserialize_string_or_null")]
    pub description: String,
    #[serde(default)]
    pub routing_policy: RoutingPolicy,
    pub nodes: Vec<DagNode>,
    #[serde(default)]
    pub edges: Vec<DagEdge>,
}

/// Scheduled node execution metadata inside an `ExecutionPlan`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlannedNode {
    pub node_id: String,
    pub kind: NodeKind,
    pub label: String,
    pub stage_index: usize,
    pub assigned_target: ExecutionTarget,
    pub cache_key: String,
    pub estimated_latency_ms: u64,
    pub estimated_cloud_cost_saved_eur: f64,
    pub reason: String,
}

/// Validated topological execution plan & hybrid routing assignment (`ARCHITECTURE.md` Section 2.6).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExecutionPlan {
    pub workflow_id: String,
    pub is_valid: bool,
    pub stages: Vec<Vec<String>>,
    pub ordered_nodes: Vec<PlannedNode>,
    pub total_estimated_ms: u64,
    pub total_saved_eur: f64,
    pub local_ratio: f64,
}

/// Native WebAssembly benchmark output (`ARCHITECTURE.md` Section 3.12).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WasmBenchmarkResult {
    pub blake3_mbps: f64,
    pub image_mpixels_per_sec: f64,
    pub dag_plan_us: f64,
    pub total_elapsed_ms: f64,
}

/// Unified domain error type for `alkyvo-core`.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum CoreError {
    #[error("Empty DAG: workflow must contain at least one node")]
    EmptyDag,

    #[error("Duplicate or invalid node ID '{0}' in DAG")]
    DuplicateNodeId(String),

    #[error("Edge '{edge_id}' references unknown node '{node_id}'")]
    MissingNode { edge_id: String, node_id: String },

    #[error("Node '{node_id}' ({kind}) is a source node and cannot accept incoming edges")]
    NodeHasNoInputPort { node_id: String, kind: String },

    #[error("Incompatible port connection on edge '{edge_id}': {source_kind} ({source_port}) -> {target_kind} ({target_port})")]
    IncompatiblePorts {
        edge_id: String,
        source_kind: String,
        source_port: PortType,
        target_kind: String,
        target_port: PortType,
    },

    #[error("Cycle detected in workflow DAG involving nodes: {0}")]
    CycleDetected(String),

    #[error("Invalid JSON payload: {0}")]
    InvalidJson(String),

    #[error("Image processing error: {0}")]
    ImageError(String),

    #[error("Audio processing error: {0}")]
    AudioError(String),

    #[error("Subtitle formatting error: {0}")]
    SubtitleError(String),

    #[error("Document processing error: {0}")]
    DocumentError(String),

    #[error("Invalid argument: {0}")]
    InvalidArgument(String),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_port_and_node_serialization_exact_pascal_case() {
        let ports = [
            (PortType::BinaryBlob, "\"BinaryBlob\""),
            (PortType::AudioPcm, "\"AudioPcm\""),
            (PortType::ImageRgba, "\"ImageRgba\""),
            (PortType::ExtractedText, "\"ExtractedText\""),
            (PortType::SubtitleTrack, "\"SubtitleTrack\""),
            (PortType::StructuredJson, "\"StructuredJson\""),
        ];
        for (port, expected) in ports {
            assert_eq!(serde_json::to_string(&port).unwrap(), expected);
            let parsed: PortType = serde_json::from_str(expected).unwrap();
            assert_eq!(parsed, port);
        }

        let kinds = [
            (NodeKind::FileInput, "\"FileInput\""),
            (NodeKind::AudioDecode, "\"AudioDecode\""),
            (NodeKind::WhisperTranscribe, "\"WhisperTranscribe\""),
            (NodeKind::SubtitleFormatter, "\"SubtitleFormatter\""),
            (NodeKind::TextSummarizer, "\"TextSummarizer\""),
            (NodeKind::ImageDecode, "\"ImageDecode\""),
            (NodeKind::AiBackgroundRemoval, "\"AiBackgroundRemoval\""),
            (NodeKind::RustImageTransform, "\"RustImageTransform\""),
            (NodeKind::ImageEncode, "\"ImageEncode\""),
            (NodeKind::PdfOcrExtractor, "\"PdfOcrExtractor\""),
            (NodeKind::StructuredDataParser, "\"StructuredDataParser\""),
            (NodeKind::CloudSyncExport, "\"CloudSyncExport\""),
        ];
        for (kind, expected) in kinds {
            assert_eq!(serde_json::to_string(&kind).unwrap(), expected);
            let parsed: NodeKind = serde_json::from_str(expected).unwrap();
            assert_eq!(parsed, kind);
        }
    }

    #[test]
    fn test_port_compatibility_matrix() {
        // Rule 1: Identical types
        assert!(PortType::is_compatible(
            PortType::AudioPcm,
            PortType::AudioPcm,
            NodeKind::WhisperTranscribe
        ));

        // Rule 2: Target BinaryBlob accepts any payload (export sink)
        assert!(PortType::is_compatible(
            PortType::ExtractedText,
            PortType::BinaryBlob,
            NodeKind::CloudSyncExport
        ));
        assert!(PortType::is_compatible(
            PortType::StructuredJson,
            PortType::BinaryBlob,
            NodeKind::CloudSyncExport
        ));

        // Rule 3: BinaryBlob -> unified AI / decoder nodes
        assert!(PortType::is_compatible(
            PortType::BinaryBlob,
            PortType::AudioPcm,
            NodeKind::WhisperTranscribe
        ));
        assert!(PortType::is_compatible(
            PortType::BinaryBlob,
            PortType::ImageRgba,
            NodeKind::AiBackgroundRemoval
        ));
        assert!(!PortType::is_compatible(
            PortType::BinaryBlob,
            PortType::ExtractedText,
            NodeKind::StructuredDataParser
        ));

        // Rule 4: SubtitleTrack & StructuredJson -> ExtractedText
        assert!(PortType::is_compatible(
            PortType::SubtitleTrack,
            PortType::ExtractedText,
            NodeKind::TextSummarizer
        ));
        assert!(PortType::is_compatible(
            PortType::StructuredJson,
            PortType::ExtractedText,
            NodeKind::TextSummarizer
        ));

        // Invalid mismatches
        assert!(!PortType::is_compatible(
            PortType::AudioPcm,
            PortType::ImageRgba,
            NodeKind::AiBackgroundRemoval
        ));
        assert!(!PortType::is_compatible(
            PortType::ImageRgba,
            PortType::SubtitleTrack,
            NodeKind::SubtitleFormatter
        ));
    }

    #[test]
    fn test_hardware_profile_minimal_json_deserialization() {
        let json = r#"{
            "has_webgpu": true,
            "vram_estimate_mb": 2048.5,
            "hardware_concurrency": 8,
            "is_mobile": false,
            "network_bandwidth_mbps": 120.0,
            "file_size_bytes": 1048576
        }"#;
        let hw: ClientHardwareProfile = serde_json::from_str(json).unwrap();
        assert!(hw.has_webgpu);
        assert_eq!(hw.vram_estimate_mb, 2049);
        assert!(!hw.cross_origin_isolated);
        assert!(!hw.wasm_simd_supported);
    }
}
