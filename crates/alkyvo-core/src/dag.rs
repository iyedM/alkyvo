use crate::cache::{blake3_hash_bytes, compute_node_cache_key_value};
use crate::types::{
    ClientHardwareProfile, CoreError, DagGraph, DagNode, ExecutionPlan, ExecutionTarget, NodeKind,
    PlannedNode, PortType, RoutingPolicy,
};
use std::collections::{HashMap, HashSet};

/// Hybrid routing & cost/latency estimator assigning each node to `LocalWebGpu`,
/// `LocalWasmSimd`, or `CloudRustWorker`.
pub struct ExecutionPlanner;

impl ExecutionPlanner {
    /// Selects optimal `ExecutionTarget` and human-readable explanation for a single node.
    pub fn assign_target(
        node: &DagNode,
        policy: RoutingPolicy,
        hardware: &ClientHardwareProfile,
    ) -> (ExecutionTarget, String) {
        match policy {
            RoutingPolicy::ForceCloud => (
                ExecutionTarget::CloudRustWorker,
                "Routing policy ForceCloud selected asynchronous Cloud Rust worker cluster"
                    .to_string(),
            ),
            RoutingPolicy::ForceLocal => {
                if matches!(
                    node.kind,
                    NodeKind::WhisperTranscribe | NodeKind::AiBackgroundRemoval
                ) && hardware.has_webgpu
                {
                    (
                        ExecutionTarget::LocalWebGpu,
                        "Routing policy ForceLocal selected local WebGPU zero-cost inference"
                            .to_string(),
                    )
                } else {
                    (
                        ExecutionTarget::LocalWasmSimd,
                        "Routing policy ForceLocal selected local Rust/Wasm zero-cost pipeline"
                            .to_string(),
                    )
                }
            }
            RoutingPolicy::AutoHybrid => {
                if let Some(override_target) = node.override_target {
                    if override_target == ExecutionTarget::LocalWebGpu && !hardware.has_webgpu {
                        return (
                            ExecutionTarget::LocalWasmSimd,
                            "Node override requested LocalWebGpu; falling back to LocalWasmSimd (no WebGPU adapter)".to_string(),
                        );
                    }
                    return (
                        override_target,
                        format!("Explicit node override selected {}", override_target),
                    );
                }

                let is_heavy_ai = matches!(
                    node.kind,
                    NodeKind::WhisperTranscribe | NodeKind::AiBackgroundRemoval
                );

                if is_heavy_ai {
                    // Offload oversized payloads (> 100 MB) when good uplink is available
                    if hardware.file_size_bytes > 100 * 1024 * 1024
                        && hardware.network_bandwidth_mbps >= 20.0
                    {
                        return (
                            ExecutionTarget::CloudRustWorker,
                            "Large media payload (> 100 MB) with fast uplink; offloaded to Cloud Rust worker".to_string(),
                        );
                    }

                    if hardware.has_webgpu && hardware.vram_estimate_mb >= 2048 && !hardware.is_mobile {
                        return (
                            ExecutionTarget::LocalWebGpu,
                            format!(
                                "WebGPU adapter available ({} MB VRAM >= 2048 MB); zero-cost local inference selected",
                                hardware.vram_estimate_mb
                            ),
                        );
                    }

                    if hardware.has_webgpu
                        && hardware.vram_estimate_mb >= 1536
                        && hardware.file_size_bytes <= 32 * 1024 * 1024
                    {
                        return (
                            ExecutionTarget::LocalWebGpu,
                            format!(
                                "WebGPU adapter available ({} MB VRAM); zero-cost local inference selected",
                                hardware.vram_estimate_mb
                            ),
                        );
                    }

                    // No adequate WebGPU: decide between multi-core Wasm SIMD vs Cloud Rust offload
                    if (hardware.is_mobile && hardware.hardware_concurrency < 4)
                        || (hardware.hardware_concurrency <= 2
                            && hardware.network_bandwidth_mbps >= 25.0)
                        || hardware.file_size_bytes > 32 * 1024 * 1024
                    {
                        return (
                            ExecutionTarget::CloudRustWorker,
                            "WebGPU unavailable on constrained device/large file; offloaded to Cloud Rust worker".to_string(),
                        );
                    }

                    return (
                        ExecutionTarget::LocalWasmSimd,
                        "WebGPU unavailable; multi-core CPU Wasm SIMD fallback selected (0 EUR server cost)".to_string(),
                    );
                }

                // Pure Rust Wasm / media / document processing nodes
                if hardware.file_size_bytes > 200 * 1024 * 1024 && node.kind != NodeKind::FileInput
                {
                    return (
                        ExecutionTarget::CloudRustWorker,
                        "Payload exceeds 200 MB browser memory budget; routed to streaming Cloud Rust worker".to_string(),
                    );
                }

                let reason = if hardware.wasm_simd_supported {
                    "Deterministic Rust Wasm SIMD pipeline selected (0 EUR server cost)"
                } else {
                    "Local Rust WebAssembly pipeline selected (0 EUR server cost)"
                };
                (ExecutionTarget::LocalWasmSimd, reason.to_string())
            }
        }
    }

    /// Estimates execution latency (ms) and cloud compute cost saved (EUR) for a planned node.
    pub fn estimate_metrics(
        kind: NodeKind,
        target: ExecutionTarget,
        file_size_bytes: u64,
    ) -> (u64, f64) {
        let file_mb = (file_size_bytes as f64 / (1024.0 * 1024.0)).clamp(0.25, 512.0);

        let latency_ms: u64 = match (kind, target) {
            (NodeKind::FileInput, ExecutionTarget::CloudRustWorker) => {
                45 + (file_mb * 16.0).round() as u64
            }
            (NodeKind::FileInput, _) => 8 + (file_mb * 2.0).round() as u64,

            (NodeKind::AudioDecode, ExecutionTarget::CloudRustWorker) => {
                35 + (file_mb * 5.0).round() as u64
            }
            (NodeKind::AudioDecode, _) => 22 + (file_mb * 6.0).round() as u64,

            (NodeKind::WhisperTranscribe, ExecutionTarget::LocalWebGpu) => {
                650 + (file_mb * 75.0).round() as u64
            }
            (NodeKind::WhisperTranscribe, ExecutionTarget::LocalWasmSimd) => {
                1800 + (file_mb * 210.0).round() as u64
            }
            (NodeKind::WhisperTranscribe, ExecutionTarget::CloudRustWorker) => {
                760 + (file_mb * 80.0).round() as u64
            }

            (NodeKind::SubtitleFormatter, ExecutionTarget::CloudRustWorker) => 18,
            (NodeKind::SubtitleFormatter, _) => 4,

            (NodeKind::TextSummarizer, ExecutionTarget::CloudRustWorker) => 32,
            (NodeKind::TextSummarizer, _) => 12,

            (NodeKind::ImageDecode, ExecutionTarget::CloudRustWorker) => {
                28 + (file_mb * 4.0).round() as u64
            }
            (NodeKind::ImageDecode, _) => 18 + (file_mb * 4.0).round() as u64,

            (NodeKind::AiBackgroundRemoval, ExecutionTarget::LocalWebGpu) => {
                310 + (file_mb * 35.0).round() as u64
            }
            (NodeKind::AiBackgroundRemoval, ExecutionTarget::LocalWasmSimd) => {
                960 + (file_mb * 105.0).round() as u64
            }
            (NodeKind::AiBackgroundRemoval, ExecutionTarget::CloudRustWorker) => {
                400 + (file_mb * 42.0).round() as u64
            }

            (NodeKind::RustImageTransform, ExecutionTarget::CloudRustWorker) => {
                36 + (file_mb * 5.0).round() as u64
            }
            (NodeKind::RustImageTransform, _) => 22 + (file_mb * 5.0).round() as u64,

            (NodeKind::ImageEncode, ExecutionTarget::CloudRustWorker) => {
                38 + (file_mb * 5.0).round() as u64
            }
            (NodeKind::ImageEncode, _) => 26 + (file_mb * 5.0).round() as u64,

            (NodeKind::PdfOcrExtractor, ExecutionTarget::CloudRustWorker) => {
                270 + (file_mb * 38.0).round() as u64
            }
            (NodeKind::PdfOcrExtractor, _) => 230 + (file_mb * 42.0).round() as u64,

            (NodeKind::StructuredDataParser, ExecutionTarget::CloudRustWorker) => {
                25 + (file_mb * 2.0).round() as u64
            }
            (NodeKind::StructuredDataParser, _) => 10 + (file_mb * 2.0).round() as u64,

            (NodeKind::CloudSyncExport, ExecutionTarget::CloudRustWorker) => {
                50 + (file_mb * 12.0).round() as u64
            }
            (NodeKind::CloudSyncExport, _) => 10,
        };

        let saved_eur = if target.is_local() {
            let raw = match kind {
                NodeKind::WhisperTranscribe => 0.014 + file_mb * 0.001,
                NodeKind::AiBackgroundRemoval => 0.012 + file_mb * 0.0008,
                NodeKind::PdfOcrExtractor => 0.008 + file_mb * 0.0006,
                NodeKind::AudioDecode
                | NodeKind::ImageDecode
                | NodeKind::RustImageTransform
                | NodeKind::ImageEncode => 0.002,
                NodeKind::SubtitleFormatter
                | NodeKind::TextSummarizer
                | NodeKind::StructuredDataParser => 0.0015,
                NodeKind::FileInput | NodeKind::CloudSyncExport => 0.001,
            };
            round_6(raw)
        } else {
            0.0
        };

        (latency_ms, saved_eur)
    }

    pub fn validate_and_plan(
        dag: &DagGraph,
        hardware: &ClientHardwareProfile,
        input_hash: &str,
    ) -> Result<ExecutionPlan, CoreError> {
        DagEngine::validate_and_plan(dag, hardware, input_hash)
    }
}

/// Directed Acyclic Graph validator, Kahn parallel topological stage planner,
/// and chained BLAKE3 cache key generator.
pub struct DagEngine;

impl DagEngine {
    pub fn validate_and_plan(
        dag: &DagGraph,
        hardware: &ClientHardwareProfile,
        input_hash: &str,
    ) -> Result<ExecutionPlan, CoreError> {
        if dag.nodes.is_empty() {
            return Err(CoreError::EmptyDag);
        }

        let n = dag.nodes.len();
        let mut id_to_idx: HashMap<&str, usize> = HashMap::with_capacity(n);

        for (idx, node) in dag.nodes.iter().enumerate() {
            let trimmed = node.id.trim();
            if trimmed.is_empty() || id_to_idx.insert(node.id.as_str(), idx).is_some() {
                return Err(CoreError::DuplicateNodeId(node.id.clone()));
            }
        }

        let mut adj: Vec<Vec<usize>> = vec![Vec::new(); n];
        let mut parents: Vec<Vec<usize>> = vec![Vec::new(); n];
        let mut in_degree: Vec<usize> = vec![0; n];
        let mut seen_pairs: HashSet<(usize, usize)> = HashSet::with_capacity(dag.edges.len());

        for edge in &dag.edges {
            let &src_idx =
                id_to_idx
                    .get(edge.source.as_str())
                    .ok_or_else(|| CoreError::MissingNode {
                        edge_id: edge.id.clone(),
                        node_id: edge.source.clone(),
                    })?;

            let &dst_idx =
                id_to_idx
                    .get(edge.target.as_str())
                    .ok_or_else(|| CoreError::MissingNode {
                        edge_id: edge.id.clone(),
                        node_id: edge.target.clone(),
                    })?;

            if src_idx == dst_idx {
                return Err(CoreError::CycleDetected(format!(
                    "{} -> {}",
                    edge.source, edge.target
                )));
            }

            let src_node = &dag.nodes[src_idx];
            let dst_node = &dag.nodes[dst_idx];

            let src_port = src_node.kind.output_port();
            let dst_port =
                dst_node
                    .kind
                    .input_port()
                    .ok_or_else(|| CoreError::NodeHasNoInputPort {
                        node_id: dst_node.id.clone(),
                        kind: dst_node.kind.as_str().to_string(),
                    })?;

            if !PortType::is_compatible(src_port, dst_port, dst_node.kind) {
                return Err(CoreError::IncompatiblePorts {
                    edge_id: edge.id.clone(),
                    source_kind: src_node.kind.as_str().to_string(),
                    source_port: src_port,
                    target_kind: dst_node.kind.as_str().to_string(),
                    target_port: dst_port,
                });
            }

            if seen_pairs.insert((src_idx, dst_idx)) {
                adj[src_idx].push(dst_idx);
                parents[dst_idx].push(src_idx);
                in_degree[dst_idx] += 1;
            }
        }

        // Kahn's algorithm grouped into parallel execution stages (BFS topological levels)
        let mut frontier: Vec<usize> = (0..n).filter(|&i| in_degree[i] == 0).collect();
        let mut stages: Vec<Vec<String>> = Vec::new();
        let mut stage_indices: Vec<(usize, usize)> = Vec::with_capacity(n); // (node_idx, stage_idx)
        let mut visited_count = 0usize;

        while !frontier.is_empty() {
            let stage_idx = stages.len();
            let mut stage_node_ids = Vec::with_capacity(frontier.len());
            let mut next_frontier = Vec::new();

            for &u in &frontier {
                visited_count += 1;
                stage_node_ids.push(dag.nodes[u].id.clone());
                stage_indices.push((u, stage_idx));

                for &v in &adj[u] {
                    in_degree[v] -= 1;
                    if in_degree[v] == 0 {
                        next_frontier.push(v);
                    }
                }
            }

            // Keep deterministic ordering within each parallel stage
            next_frontier.sort_unstable();
            stages.push(stage_node_ids);
            frontier = next_frontier;
        }

        if visited_count < n {
            let cycle_nodes: Vec<String> = (0..n)
                .filter(|&i| in_degree[i] > 0)
                .map(|i| dag.nodes[i].id.clone())
                .collect();
            return Err(CoreError::CycleDetected(cycle_nodes.join(", ")));
        }

        // Compute chained deterministic BLAKE3 cache keys & hybrid execution assignments
        let mut node_cache_keys: Vec<String> = vec![String::new(); n];
        let mut ordered_nodes: Vec<PlannedNode> = Vec::with_capacity(n);
        let mut stage_max_latency: Vec<u64> = vec![0; stages.len()];
        let mut total_saved_eur = 0.0f64;
        let mut local_count = 0usize;

        for &(node_idx, stage_idx) in &stage_indices {
            let node = &dag.nodes[node_idx];

            let upstream_hash = if parents[node_idx].is_empty() {
                input_hash.to_string()
            } else if parents[node_idx].len() == 1 {
                node_cache_keys[parents[node_idx][0]].clone()
            } else {
                let mut parent_hashes: Vec<&str> = parents[node_idx]
                    .iter()
                    .map(|&p| node_cache_keys[p].as_str())
                    .collect();
                parent_hashes.sort_unstable();
                let joined = parent_hashes.join("+");
                blake3_hash_bytes(joined.as_bytes())
            };

            let cache_key =
                compute_node_cache_key_value(&upstream_hash, node.kind.as_str(), &node.params);
            node_cache_keys[node_idx] = cache_key.clone();

            let (assigned_target, reason) =
                ExecutionPlanner::assign_target(node, dag.routing_policy, hardware);
            let (estimated_latency_ms, estimated_cloud_cost_saved_eur) =
                ExecutionPlanner::estimate_metrics(
                    node.kind,
                    assigned_target,
                    hardware.file_size_bytes,
                );

            if estimated_latency_ms > stage_max_latency[stage_idx] {
                stage_max_latency[stage_idx] = estimated_latency_ms;
            }
            total_saved_eur += estimated_cloud_cost_saved_eur;
            if assigned_target.is_local() {
                local_count += 1;
            }

            ordered_nodes.push(PlannedNode {
                node_id: node.id.clone(),
                kind: node.kind,
                label: node.label.clone(),
                stage_index: stage_idx,
                assigned_target,
                cache_key,
                estimated_latency_ms,
                estimated_cloud_cost_saved_eur,
                reason,
            });
        }

        let total_estimated_ms: u64 = stage_max_latency.iter().sum();
        let local_ratio = round_4(local_count as f64 / ordered_nodes.len() as f64);

        Ok(ExecutionPlan {
            workflow_id: dag.id.clone(),
            is_valid: true,
            stages,
            ordered_nodes,
            total_estimated_ms,
            total_saved_eur: round_6(total_saved_eur),
            local_ratio,
        })
    }
}

/// Top-level convenience wrapper calling `DagEngine::validate_and_plan`.
pub fn validate_and_plan(
    dag: &DagGraph,
    hardware: &ClientHardwareProfile,
    input_hash: &str,
) -> Result<ExecutionPlan, CoreError> {
    DagEngine::validate_and_plan(dag, hardware, input_hash)
}

fn round_6(val: f64) -> f64 {
    (val * 1_000_000.0).round() / 1_000_000.0
}

fn round_4(val: f64) -> f64 {
    (val * 10_000.0).round() / 10_000.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{DagEdge, NodePosition};
    use serde_json::json;

    fn make_node(id: &str, kind: NodeKind, params: serde_json::Value) -> DagNode {
        DagNode {
            id: id.to_string(),
            kind,
            label: id.to_string(),
            params,
            position: NodePosition { x: 0.0, y: 0.0 },
            override_target: None,
        }
    }

    fn make_edge(id: &str, source: &str, target: &str) -> DagEdge {
        DagEdge {
            id: id.to_string(),
            source: source.to_string(),
            source_port: "out".to_string(),
            target: target.to_string(),
            target_port: "in".to_string(),
        }
    }

    fn sample_audio_whisper_dag() -> DagGraph {
        DagGraph {
            id: "wf-audio-whisper".to_string(),
            name: "Whisper Audio Pipeline".to_string(),
            description: "Audio transcription & summary".to_string(),
            routing_policy: RoutingPolicy::AutoHybrid,
            nodes: vec![
                make_node("n-input", NodeKind::FileInput, json!({"accept": "audio/*"})),
                make_node(
                    "n-decode",
                    NodeKind::AudioDecode,
                    json!({"target_sample_rate": 16000}),
                ),
                make_node(
                    "n-whisper",
                    NodeKind::WhisperTranscribe,
                    json!({"model": "Xenova/whisper-tiny", "language": "auto"}),
                ),
                make_node(
                    "n-srt",
                    NodeKind::SubtitleFormatter,
                    json!({"format": "srt", "max_chars_per_line": 42}),
                ),
                make_node(
                    "n-summary",
                    NodeKind::TextSummarizer,
                    json!({"max_key_points": 5}),
                ),
                make_node(
                    "n-export",
                    NodeKind::CloudSyncExport,
                    json!({"sync_cloud": false}),
                ),
            ],
            edges: vec![
                make_edge("e1", "n-input", "n-decode"),
                make_edge("e2", "n-decode", "n-whisper"),
                make_edge("e3", "n-whisper", "n-srt"),
                make_edge("e4", "n-whisper", "n-summary"),
                make_edge("e5", "n-srt", "n-export"),
                make_edge("e6", "n-summary", "n-export"),
            ],
        }
    }

    #[test]
    fn test_parallel_topological_stages_and_webgpu_routing() {
        let dag = sample_audio_whisper_dag();
        let hw = ClientHardwareProfile::default();
        let plan = validate_and_plan(&dag, &hw, "a94f8811").unwrap();

        assert!(plan.is_valid);
        assert_eq!(
            plan.stages,
            vec![
                vec!["n-input"],
                vec!["n-decode"],
                vec!["n-whisper"],
                vec!["n-srt", "n-summary"],
                vec!["n-export"],
            ]
        );
        assert_eq!(plan.local_ratio, 1.0);
        assert!(plan.total_saved_eur > 0.02);
        assert!(plan.total_estimated_ms > 500);

        let whisper_node = plan
            .ordered_nodes
            .iter()
            .find(|n| n.node_id == "n-whisper")
            .unwrap();
        assert_eq!(whisper_node.assigned_target, ExecutionTarget::LocalWebGpu);
        assert_eq!(whisper_node.stage_index, 2);
        assert_eq!(whisper_node.cache_key.len(), 64);
    }

    #[test]
    fn test_hybrid_offload_on_constrained_mobile_and_force_policies() {
        let mut dag = sample_audio_whisper_dag();
        let constrained_mobile = ClientHardwareProfile {
            has_webgpu: false,
            vram_estimate_mb: 0,
            hardware_concurrency: 2,
            is_mobile: true,
            network_bandwidth_mbps: 80.0,
            file_size_bytes: 8 * 1024 * 1024,
            cross_origin_isolated: false,
            wasm_simd_supported: true,
        };

        let hybrid_plan = validate_and_plan(&dag, &constrained_mobile, "hash1").unwrap();
        let whisper = hybrid_plan
            .ordered_nodes
            .iter()
            .find(|n| n.node_id == "n-whisper")
            .unwrap();
        assert_eq!(whisper.assigned_target, ExecutionTarget::CloudRustWorker);
        assert_eq!(whisper.estimated_cloud_cost_saved_eur, 0.0);
        assert!(hybrid_plan.local_ratio > 0.5 && hybrid_plan.local_ratio < 1.0);

        // ForceCloud
        dag.routing_policy = RoutingPolicy::ForceCloud;
        let cloud_plan = validate_and_plan(&dag, &ClientHardwareProfile::default(), "hash1").unwrap();
        assert_eq!(cloud_plan.local_ratio, 0.0);
        assert_eq!(cloud_plan.total_saved_eur, 0.0);

        // ForceLocal
        dag.routing_policy = RoutingPolicy::ForceLocal;
        let local_plan = validate_and_plan(&dag, &constrained_mobile, "hash1").unwrap();
        assert_eq!(local_plan.local_ratio, 1.0);
    }

    #[test]
    fn test_chained_cache_keys_propagate_only_downstream() {
        let mut dag1 = sample_audio_whisper_dag();
        let mut dag2 = sample_audio_whisper_dag();
        // Change params ONLY on n-summary
        dag2.nodes[4].params = json!({"max_key_points": 8});

        let hw = ClientHardwareProfile::default();
        let p1 = validate_and_plan(&dag1, &hw, "input_digest_01").unwrap();
        let p2 = validate_and_plan(&dag2, &hw, "input_digest_01").unwrap();

        let key = |plan: &ExecutionPlan, id: &str| {
            plan.ordered_nodes
                .iter()
                .find(|n| n.node_id == id)
                .unwrap()
                .cache_key
                .clone()
        };

        // Sibling branch n-srt and upstream n-whisper MUST remain identical
        assert_eq!(key(&p1, "n-whisper"), key(&p2, "n-whisper"));
        assert_eq!(key(&p1, "n-srt"), key(&p2, "n-srt"));
        // Modified node n-summary and downstream sink n-export MUST change
        assert_ne!(key(&p1, "n-summary"), key(&p2, "n-summary"));
        assert_ne!(key(&p1, "n-export"), key(&p2, "n-export"));

        // Key order difference in params MUST NOT change cache key
        dag1.nodes[2].params = json!({"language": "auto", "model": "Xenova/whisper-tiny"});
        let p1_reordered = validate_and_plan(&dag1, &hw, "input_digest_01").unwrap();
        assert_eq!(key(&p1, "n-export"), key(&p1_reordered, "n-export"));
    }

    #[test]
    fn test_cycle_detection_and_invalid_graphs() {
        let hw = ClientHardwareProfile::default();

        // Empty DAG
        let empty = DagGraph {
            id: "empty".into(),
            name: "Empty".into(),
            description: String::new(),
            routing_policy: RoutingPolicy::AutoHybrid,
            nodes: vec![],
            edges: vec![],
        };
        assert_eq!(validate_and_plan(&empty, &hw, "x"), Err(CoreError::EmptyDag));

        // Cycle between ImageTransform and AiBackgroundRemoval
        let cyclic = DagGraph {
            id: "cycle".into(),
            name: "Cycle".into(),
            description: String::new(),
            routing_policy: RoutingPolicy::AutoHybrid,
            nodes: vec![
                make_node("in", NodeKind::FileInput, json!({})),
                make_node("ai", NodeKind::AiBackgroundRemoval, json!({})),
                make_node("xf", NodeKind::RustImageTransform, json!({})),
            ],
            edges: vec![
                make_edge("e1", "in", "ai"),
                make_edge("e2", "ai", "xf"),
                make_edge("e3", "xf", "ai"),
            ],
        };
        let err = validate_and_plan(&cyclic, &hw, "x").unwrap_err();
        assert!(matches!(err, CoreError::CycleDetected(_)));

        // Incompatible port: AudioDecode (AudioPcm) -> ImageEncode (ImageRgba)
        let bad_ports = DagGraph {
            id: "bad-ports".into(),
            name: "Bad Ports".into(),
            description: String::new(),
            routing_policy: RoutingPolicy::AutoHybrid,
            nodes: vec![
                make_node("in", NodeKind::FileInput, json!({})),
                make_node("aud", NodeKind::AudioDecode, json!({})),
                make_node("img", NodeKind::ImageEncode, json!({})),
            ],
            edges: vec![make_edge("e1", "in", "aud"), make_edge("e2", "aud", "img")],
        };
        let err = validate_and_plan(&bad_ports, &hw, "x").unwrap_err();
        assert!(matches!(err, CoreError::IncompatiblePorts { .. }));

        // Duplicate node ID
        let dup = DagGraph {
            id: "dup".into(),
            name: "Dup".into(),
            description: String::new(),
            routing_policy: RoutingPolicy::AutoHybrid,
            nodes: vec![
                make_node("n1", NodeKind::FileInput, json!({})),
                make_node("n1", NodeKind::ImageDecode, json!({})),
            ],
            edges: vec![],
        };
        assert!(matches!(
            validate_and_plan(&dup, &hw, "x"),
            Err(CoreError::DuplicateNodeId(_))
        ));

        // Missing target node
        let missing = DagGraph {
            id: "missing".into(),
            name: "Missing".into(),
            description: String::new(),
            routing_policy: RoutingPolicy::AutoHybrid,
            nodes: vec![make_node("n1", NodeKind::FileInput, json!({}))],
            edges: vec![make_edge("e1", "n1", "ghost")],
        };
        assert!(matches!(
            validate_and_plan(&missing, &hw, "x"),
            Err(CoreError::MissingNode { .. })
        ));

        // Incoming edge into FileInput (no input port)
        let into_source = DagGraph {
            id: "into-src".into(),
            name: "Into Source".into(),
            description: String::new(),
            routing_policy: RoutingPolicy::AutoHybrid,
            nodes: vec![
                make_node("n1", NodeKind::FileInput, json!({})),
                make_node("n2", NodeKind::FileInput, json!({})),
            ],
            edges: vec![make_edge("e1", "n1", "n2")],
        };
        assert!(matches!(
            validate_and_plan(&into_source, &hw, "x"),
            Err(CoreError::NodeHasNoInputPort { .. })
        ));
    }

    #[test]
    fn test_image_cutout_and_doc_intelligence_presets_and_node_override() {
        let hw = ClientHardwareProfile::default();

        let mut cutout_ai = make_node("n-img-ai", NodeKind::AiBackgroundRemoval, json!({}));
        cutout_ai.override_target = Some(ExecutionTarget::CloudRustWorker);

        let image_dag = DagGraph {
            id: "wf-image-cutout".into(),
            name: "Vision AI Cutout".into(),
            description: String::new(),
            routing_policy: RoutingPolicy::AutoHybrid,
            nodes: vec![
                make_node("n-img-in", NodeKind::FileInput, json!({})),
                make_node("n-img-dec", NodeKind::ImageDecode, json!({})),
                cutout_ai,
                make_node("n-img-xform", NodeKind::RustImageTransform, json!({})),
                make_node("n-img-enc", NodeKind::ImageEncode, json!({})),
                make_node("n-img-exp", NodeKind::CloudSyncExport, json!({})),
            ],
            edges: vec![
                make_edge("ei1", "n-img-in", "n-img-dec"),
                make_edge("ei2", "n-img-dec", "n-img-ai"),
                make_edge("ei3", "n-img-ai", "n-img-xform"),
                make_edge("ei4", "n-img-xform", "n-img-enc"),
                make_edge("ei5", "n-img-enc", "n-img-exp"),
            ],
        };

        let img_plan = validate_and_plan(&image_dag, &hw, "img_hash").unwrap();
        assert_eq!(img_plan.stages.len(), 6);
        let ai_planned = img_plan
            .ordered_nodes
            .iter()
            .find(|n| n.node_id == "n-img-ai")
            .unwrap();
        assert_eq!(ai_planned.assigned_target, ExecutionTarget::CloudRustWorker);

        let doc_dag = DagGraph {
            id: "wf-doc-intelligence".into(),
            name: "PDF & Scan OCR".into(),
            description: String::new(),
            routing_policy: RoutingPolicy::AutoHybrid,
            nodes: vec![
                make_node("n-doc-in", NodeKind::FileInput, json!({})),
                make_node("n-doc-ocr", NodeKind::PdfOcrExtractor, json!({})),
                make_node("n-doc-parse", NodeKind::StructuredDataParser, json!({})),
                make_node("n-doc-exp", NodeKind::CloudSyncExport, json!({})),
            ],
            edges: vec![
                make_edge("ed1", "n-doc-in", "n-doc-ocr"),
                make_edge("ed2", "n-doc-ocr", "n-doc-parse"),
                make_edge("ed3", "n-doc-parse", "n-doc-exp"),
            ],
        };
        let doc_plan = validate_and_plan(&doc_dag, &hw, "doc_hash").unwrap();
        assert_eq!(doc_plan.stages.len(), 4);
        assert_eq!(doc_plan.local_ratio, 1.0);
    }
}
