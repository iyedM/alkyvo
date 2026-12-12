import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  applyEdgeChanges,
  applyNodeChanges,
  type Connection,
  type Edge,
  type EdgeChange,
  type NodeChange,
  type NodeTypes,
} from '@xyflow/react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  CloudUpload,
  Cpu,
  FileUp,
  FolderKanban,
  Loader2,
  Play,
  Plus,
  Sparkles,
  Trash2,
  Wand2,
} from 'lucide-react';
import {
  apiListWorkflows,
  apiSaveWorkflow,
  executeWorkflowDag,
  planWorkflowDag,
  type WorkflowExecutionResult,
} from '../engine';
import {
  SAMPLE_ASSETS,
  fetchSampleFile,
  formatBytes,
  type SampleAssetId,
  type StudioTelemetryState,
} from '../hooks/useStudioState';
import {
  NODE_CATALOG,
  OFFICIAL_WORKFLOW_PRESETS,
  type NodeCatalogEntry,
} from '../presets/workflows';
import type {
  DagGraph,
  ExecutionPlan,
  ExecutionTarget,
  NodeKind,
  RoutingPolicy,
  WorkerProgressEvent,
} from '../types/alkyvo';
import { AudioTranscriptStudio } from '../components/AudioTranscriptStudio';
import {
  CustomDagNode,
  type AlkyvoFlowNode,
  type NodeRuntimeStatus,
} from '../components/CustomDagNode';
import { DocumentInspectorStudio } from '../components/DocumentInspectorStudio';
import {
  ExecutionTargetBadge,
  LatencyPill,
  PortTypeBadge,
  getPortAccentHex,
} from '../components/ExecutionBadge';
import { ImageCompareStudio } from '../components/ImageCompareStudio';

const NODE_TYPES: NodeTypes = {
  alkyvoNode: CustomDagNode,
};

const CATEGORIES: Array<NodeCatalogEntry['category']> = [
  'Input / Output',
  'Audio & Speech AI',
  'Vision & Image AI',
  'Document & OCR AI',
];

function inferWorkflowSampleId(dag: DagGraph): SampleAssetId {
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
    kinds.has('ImageDecode')
  ) {
    return 'image';
  }
  return 'document';
}

interface NodeRuntimeInfo {
  status: NodeRuntimeStatus;
  actualMs?: number;
  target?: ExecutionTarget;
  outputSummary?: string;
}

interface WorkflowBuilderPageProps {
  telemetry: StudioTelemetryState;
  externalPresetRequest: { presetId: string; nonce: number } | null;
}

const WorkflowBuilderInner: React.FC<WorkflowBuilderPageProps> = ({
  telemetry,
  externalPresetRequest,
}) => {
  const [dag, setDag] = useState<DagGraph>(() =>
    structuredClone(OFFICIAL_WORKFLOW_PRESETS[1]),
  );
  const [cloudWorkflows, setCloudWorkflows] = useState<DagGraph[]>([]);
  const [plan, setPlan] = useState<ExecutionPlan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);

  const [flowNodes, setFlowNodes] = useState<AlkyvoFlowNode[]>([]);
  const [flowEdges, setFlowEdges] = useState<Edge[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);

  const [inputFile, setInputFile] = useState<File | null>(null);
  const [loadingSample, setLoadingSample] = useState(false);

  const [isExecuting, setIsExecuting] = useState(false);
  const [execStageLabel, setExecStageLabel] = useState<string>('');
  const [execProgressPct, setExecProgressPct] = useState<number>(0);
  const [execError, setExecError] = useState<string | null>(null);
  const [nodeRuntimeMap, setNodeRuntimeMap] = useState<Record<string, NodeRuntimeInfo>>({});
  const [executionResult, setExecutionResult] = useState<WorkflowExecutionResult | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [savingCloud, setSavingCloud] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const nodeSeqRef = useRef(100);
  const handledPresetNonceRef = useRef(0);

  // Load saved workflows from Cloud Rust server if reachable
  const refreshCloudWorkflows = useCallback(async () => {
    try {
      const list = await apiListWorkflows();
      setCloudWorkflows(list);
    } catch {
      // Offline local mode — official presets remain available
    }
  }, []);

  useEffect(() => {
    void refreshCloudWorkflows();
  }, [refreshCloudWorkflows]);

  // Combined workflow presets (Official + custom Cloud saved)
  const allPresets = useMemo(() => {
    const map = new Map<string, DagGraph>();
    for (const official of OFFICIAL_WORKFLOW_PRESETS) {
      map.set(official.id, official);
    }
    for (const remote of cloudWorkflows) {
      if (!map.has(remote.id)) {
        map.set(remote.id, remote);
      }
    }
    return Array.from(map.values());
  }, [cloudWorkflows]);

  const loadPresetGraph = useCallback((graph: DagGraph) => {
    const cloned = structuredClone(graph);
    setDag(cloned);
    setSelectedNodeId(null);
    setNodeRuntimeMap({});
    setExecutionResult(null);
    setExecError(null);
    setDrawerOpen(false);
  }, []);

  // Handle Command Palette preset selection
  useEffect(() => {
    if (
      externalPresetRequest &&
      externalPresetRequest.nonce !== handledPresetNonceRef.current
    ) {
      handledPresetNonceRef.current = externalPresetRequest.nonce;
      const match = allPresets.find((p) => p.id === externalPresetRequest.presetId);
      if (match) {
        loadPresetGraph(match);
      }
    }
  }, [allPresets, externalPresetRequest, loadPresetGraph]);

  // Live Rust Wasm DAG Validation & Execution Planning
  useEffect(() => {
    let cancelled = false;

    const runPlanner = async () => {
      try {
        const hwProfile = {
          ...telemetry.hardware,
          file_size_bytes: inputFile?.size ?? 1024 * 512,
        };
        const computedPlan = await planWorkflowDag(dag, hwProfile);
        if (cancelled) return;
        if (!computedPlan.is_valid) {
          setPlan(computedPlan);
          setPlanError(
            'Topologie DAG invalide détectée par alkyvo-wasm (cycle ou ports incompatibles).',
          );
        } else {
          setPlan(computedPlan);
          setPlanError(null);
        }
      } catch (err) {
        if (cancelled) return;
        setPlan(null);
        setPlanError(err instanceof Error ? err.message : String(err));
      }
    };

    void runPlanner();
    return () => {
      cancelled = true;
    };
  }, [dag, inputFile?.size, telemetry.hardware]);

  // Sync DagGraph + ExecutionPlan + Runtime Status -> ReactFlow Nodes & Edges
  useEffect(() => {
    const plannedMap = new Map(
      (plan?.ordered_nodes ?? []).map((pn) => [pn.node_id, pn]),
    );

    setFlowNodes((prevFlowNodes) => {
      const prevPosMap = new Map(prevFlowNodes.map((fn) => [fn.id, fn.position]));
      const prevSelMap = new Map(prevFlowNodes.map((fn) => [fn.id, fn.selected]));

      return dag.nodes.map((dn) => {
        const planned = plannedMap.get(dn.id);
        const runtime = nodeRuntimeMap[dn.id];
        const catalog = NODE_CATALOG[dn.kind];
        const fallbackTarget: ExecutionTarget =
          dag.routing_policy === 'ForceCloud'
            ? 'CloudRustWorker'
            : dn.override_target ?? catalog.defaultTarget;

        return {
          id: dn.id,
          type: 'alkyvoNode',
          position: prevPosMap.get(dn.id) ?? dn.position,
          selected: prevSelMap.get(dn.id) ?? dn.id === selectedNodeId,
          data: {
            kind: dn.kind,
            label: dn.label,
            params: dn.params,
            overrideTarget: dn.override_target ?? null,
            assignedTarget: runtime?.target ?? planned?.assigned_target ?? fallbackTarget,
            estimatedMs: planned?.estimated_latency_ms ?? 25,
            actualMs: runtime?.actualMs,
            stageIndex: planned?.stage_index,
            cacheKey: planned?.cache_key,
            reason: planned?.reason,
            runtimeStatus: runtime?.status ?? 'Idle',
            outputSummary: runtime?.outputSummary,
          },
        };
      });
    });

    const nodeKindById = new Map(dag.nodes.map((n) => [n.id, n.kind]));

    setFlowEdges(
      dag.edges.map((de) => {
        const srcKind = nodeKindById.get(de.source);
        const outPort = srcKind ? NODE_CATALOG[srcKind].outputPort : 'BinaryBlob';
        const strokeColor = isExecuting
          ? '#22d3ee'
          : planError
            ? '#fb7185'
            : getPortAccentHex(outPort);

        return {
          id: de.id,
          source: de.source,
          target: de.target,
          sourceHandle: 'out',
          targetHandle: 'in',
          animated: isExecuting,
          style: {
            stroke: strokeColor,
            strokeWidth: isExecuting ? 2.5 : 2,
          },
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color: strokeColor,
            width: 16,
            height: 16,
          },
        };
      }),
    );
  }, [dag, isExecuting, nodeRuntimeMap, plan, planError, selectedNodeId]);

  const handleNodesChange = useCallback(
    (changes: NodeChange<AlkyvoFlowNode>[]) => {
      setFlowNodes((nds) => applyNodeChanges(changes, nds));

      const removedIds = changes
        .filter((c) => c.type === 'remove')
        .map((c) => c.id);

      if (removedIds.length > 0) {
        const removedSet = new Set(removedIds);
        setDag((prev) => ({
          ...prev,
          nodes: prev.nodes.filter((n) => !removedSet.has(n.id)),
          edges: prev.edges.filter(
            (e) => !removedSet.has(e.source) && !removedSet.has(e.target),
          ),
        }));
        if (selectedNodeId && removedSet.has(selectedNodeId)) {
          setSelectedNodeId(null);
        }
      }
    },
    [selectedNodeId],
  );

  const handleNodeDragStop = useCallback(
    (_evt: React.MouseEvent | MouseEvent | TouchEvent, draggedNode: AlkyvoFlowNode) => {
      setDag((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) =>
          n.id === draggedNode.id
            ? {
                ...n,
                position: {
                  x: Math.round(draggedNode.position.x),
                  y: Math.round(draggedNode.position.y),
                },
              }
            : n,
        ),
      }));
    },
    [],
  );

  const handleEdgesChange = useCallback((changes: EdgeChange<Edge>[]) => {
    setFlowEdges((eds) => applyEdgeChanges(changes, eds));

    const removedIds = changes
      .filter((c) => c.type === 'remove')
      .map((c) => c.id);

    if (removedIds.length > 0) {
      const removedSet = new Set(removedIds);
      setDag((prev) => ({
        ...prev,
        edges: prev.edges.filter((e) => !removedSet.has(e.id)),
      }));
    }
  }, []);

  const handleConnect = useCallback((connection: Connection) => {
    if (!connection.source || !connection.target) return;
    const src = connection.source;
    const tgt = connection.target;

    setDag((prev) => {
      const exists = prev.edges.some(
        (e) => e.source === src && e.target === tgt,
      );
      if (exists) return prev;
      return {
        ...prev,
        edges: [
          ...prev.edges,
          {
            id: `e_${src}_${tgt}_${Date.now()}`,
            source: src,
            source_port: connection.sourceHandle || 'out',
            target: tgt,
            target_port: connection.targetHandle || 'in',
          },
        ],
      };
    });
  }, []);

  const handleAddCatalogNode = (kind: NodeKind) => {
    const entry = NODE_CATALOG[kind];
    const seq = nodeSeqRef.current++;
    const newNodeId = `n_${kind.toLowerCase()}_${seq}`;
    const maxX = dag.nodes.reduce((acc, n) => Math.max(acc, n.position.x), 80);

    setDag((prev) => ({
      ...prev,
      nodes: [
        ...prev.nodes,
        {
          id: newNodeId,
          kind,
          label: entry.label,
          params: structuredClone(entry.defaultParams),
          position: {
            x: Math.min(1180, maxX + 120),
            y: 140 + ((seq % 3) * 70),
          },
          override_target: null,
        },
      ],
    }));
    setSelectedNodeId(newNodeId);
  };

  const handleDeleteSelectedNode = () => {
    if (!selectedNodeId) return;
    const idToDelete = selectedNodeId;
    setDag((prev) => ({
      ...prev,
      nodes: prev.nodes.filter((n) => n.id !== idToDelete),
      edges: prev.edges.filter(
        (e) => e.source !== idToDelete && e.target !== idToDelete,
      ),
    }));
    setSelectedNodeId(null);
  };

  const matchingSampleId = useMemo(() => inferWorkflowSampleId(dag), [dag]);
  const matchingSample = SAMPLE_ASSETS[matchingSampleId];

  const handleLoadMatchingSample = async (): Promise<File> => {
    setLoadingSample(true);
    try {
      const file = await fetchSampleFile(matchingSampleId);
      setInputFile(file);
      return file;
    } finally {
      setLoadingSample(false);
    }
  };

  const handleSaveToCloud = async () => {
    setSavingCloud(true);
    setSaveFeedback(null);
    try {
      const payload: DagGraph = {
        ...dag,
        id: dag.id.startsWith('wf-') && OFFICIAL_WORKFLOW_PRESETS.some((p) => p.id === dag.id)
          ? `${dag.id}-custom-${Date.now().toString(36)}`
          : dag.id,
      };
      const saved = await apiSaveWorkflow(payload);
      setDag(saved);
      await refreshCloudWorkflows();
      setSaveFeedback('Sauvegardé sur Cloud Rust');
      setTimeout(() => setSaveFeedback(null), 2600);
    } catch (err) {
      setSaveFeedback(
        err instanceof Error ? `Mode local (${err.message})` : 'Serveur Cloud hors-ligne',
      );
      setTimeout(() => setSaveFeedback(null), 3000);
    } finally {
      setSavingCloud(false);
    }
  };

  const handleExecuteDag = async () => {
    if (planError) return;
    setExecError(null);

    let fileToRun = inputFile;
    if (!fileToRun) {
      try {
        fileToRun = await handleLoadMatchingSample();
      } catch (err) {
        setExecError(
          err instanceof Error
            ? err.message
            : "Veuillez sélectionner un fichier d'entrée",
        );
        return;
      }
    }

    setIsExecuting(true);
    setExecProgressPct(4);
    setExecStageLabel('Planification topologique BLAKE3…');
    setNodeRuntimeMap({});

    const onProgress = (ev: WorkerProgressEvent) => {
      setExecProgressPct(Math.max(5, Math.min(100, Math.round(ev.progress_pct))));
      setExecStageLabel(ev.detail ? `${ev.stage} — ${ev.detail}` : ev.stage);

      if (ev.node_id) {
        const isDone =
          ev.stage.toLowerCase().startsWith('completed') || ev.progress_pct >= 100;
        setNodeRuntimeMap((prev) => ({
          ...prev,
          [ev.node_id!]: {
            status: isDone ? 'Completed' : 'Running',
            actualMs: ev.elapsed_ms ?? prev[ev.node_id!]?.actualMs,
            target: ev.target ?? prev[ev.node_id!]?.target,
            outputSummary: prev[ev.node_id!]?.outputSummary,
          },
        }));
      }
    };

    try {
      const res = await executeWorkflowDag(
        dag,
        fileToRun,
        {
          hardware: {
            ...telemetry.hardware,
            file_size_bytes: fileToRun.size,
          },
          onProgress,
        },
      );

      const finalRuntimeMap: Record<string, NodeRuntimeInfo> = {};
      for (const [nodeId, rep] of Object.entries(res.node_reports)) {
        finalRuntimeMap[nodeId] = {
          status:
            rep.status === 'Cached'
              ? 'Cached'
              : rep.status === 'Failed'
                ? 'Failed'
                : 'Completed',
          actualMs: rep.elapsed_ms,
          target: rep.target,
          outputSummary: rep.output_summary,
        };
      }

      if (res.target_summary !== 'CloudRustWorker') {
        telemetry.recordLocalExecution(res.plan.total_saved_eur || 0.022);
      } else {
        void telemetry.refreshTelemetry();
      }

      setNodeRuntimeMap(finalRuntimeMap);
      setExecutionResult(res);
      setExecProgressPct(100);
      setExecStageLabel(`Workflow terminé en ${res.total_elapsed_ms} ms`);
      setDrawerOpen(true);
    } catch (err) {
      setExecError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsExecuting(false);
    }
  };

  const selectedDagNode = useMemo(
    () => dag.nodes.find((n) => n.id === selectedNodeId) ?? null,
    [dag.nodes, selectedNodeId],
  );

  return (
    <div
      data-testid="workflow-builder-page"
      className="mx-auto flex max-w-[1680px] flex-col gap-3 px-4 py-4 lg:px-6"
    >
      {/* Top Workflow Builder Toolbar */}
      <div className="studio-panel flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3">
        {/* Left: Preset Switcher + Editable Workflow Title + Save to Cloud */}
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-1.5">
            <FolderKanban className="h-4 w-4 text-cyan-400" />
            <select
              aria-label="Choisir un preset de workflow DAG"
              data-testid="workflow-preset-select"
              value={allPresets.some((p) => p.id === dag.id) ? dag.id : ''}
              onChange={(e) => {
                const chosen = allPresets.find((p) => p.id === e.target.value);
                if (chosen) loadPresetGraph(chosen);
              }}
              className="rounded-lg border border-white/[0.1] bg-[#07090E] px-2.5 py-1.5 text-xs font-medium text-white focus:border-cyan-400 focus:outline-none"
            >
              {!allPresets.some((p) => p.id === dag.id) ? (
                <option value="">Personnalisé : {dag.name}</option>
              ) : null}
              {allPresets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>

          <input
            type="text"
            aria-label="Nom du workflow"
            value={dag.name}
            onChange={(e) => setDag((prev) => ({ ...prev, name: e.target.value }))}
            className="w-48 rounded-lg border border-white/[0.08] bg-[#07090E]/70 px-2.5 py-1.5 text-xs text-slate-200 focus:border-cyan-400/50 focus:outline-none sm:w-56"
          />

          <button
            type="button"
            data-testid="workflow-save-cloud"
            disabled={savingCloud}
            onClick={() => {
              void handleSaveToCloud();
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-violet-400/40 hover:bg-violet-500/12 disabled:opacity-50"
          >
            {savingCloud ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-400" />
            ) : (
              <CloudUpload className="h-3.5 w-3.5 text-violet-400" />
            )}
            <span>Sauvegarder Cloud</span>
          </button>

          {saveFeedback ? (
            <span className="font-mono text-[11px] text-emerald-300">{saveFeedback}</span>
          ) : null}
        </div>

        {/* Right: Routing Policy + Sample / File Input + Execute DAG Button */}
        <div className="flex flex-wrap items-center gap-2">
          {/* Routing Policy */}
          <div className="flex items-center rounded-xl border border-white/[0.08] bg-[#07090E] p-0.5">
            {(
              [
                {
                  val: 'AutoHybrid',
                  label: 'Auto Hybride',
                  icon: <Sparkles className="h-3 w-3 text-emerald-400" />,
                },
                {
                  val: 'ForceLocal',
                  label: 'Forcer Local 0 €',
                  icon: <Cpu className="h-3 w-3 text-cyan-400" />,
                },
                {
                  val: 'ForceCloud',
                  label: 'Forcer Cloud Rust',
                  icon: <Cloud className="h-3 w-3 text-violet-400" />,
                },
              ] as const
            ).map((opt) => (
              <button
                key={opt.val}
                type="button"
                data-testid={`dag-routing-${opt.val}`}
                onClick={() =>
                  setDag((prev) => ({ ...prev, routing_policy: opt.val as RoutingPolicy }))
                }
                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                  dag.routing_policy === opt.val
                    ? 'bg-white/12 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.icon}
                <span>{opt.label}</span>
              </button>
            ))}
          </div>

          {/* Input File Picker + 1-Click Matching Sample */}
          <input
            ref={fileInputRef}
            type="file"
            accept=".png,.jpg,.jpeg,.webp,.wav,.mp3,.ogg,.m4a,.webm,.flac,.pdf,.txt,.md,.csv"
            className="hidden"
            data-testid="workflow-file-input"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) setInputFile(f);
              e.target.value = '';
            }}
          />

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#07090E] px-2.5 py-1.5 text-xs text-slate-300 hover:border-cyan-400/40 hover:text-white"
          >
            <FileUp className="h-3.5 w-3.5 text-cyan-400" />
            <span className="max-w-[140px] truncate">
              {inputFile ? `${inputFile.name} (${formatBytes(inputFile.size)})` : 'Choisir fichier…'}
            </span>
          </button>

          <button
            type="button"
            data-testid="workflow-load-sample"
            disabled={loadingSample}
            onClick={() => {
              void handleLoadMatchingSample();
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/30 bg-cyan-500/12 px-2.5 py-1.5 font-mono text-[11px] text-cyan-200 hover:bg-cyan-500/20 disabled:opacity-50"
          >
            {loadingSample ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Wand2 className="h-3 w-3" />
            )}
            <span>Essayer {matchingSample.shortLabel}</span>
          </button>

          {/* Execute DAG Primary CTA */}
          <button
            type="button"
            data-testid="workflow-execute-btn"
            disabled={isExecuting || Boolean(planError)}
            onClick={() => {
              void handleExecuteDag();
            }}
            className="inline-flex items-center gap-2 rounded-lg bg-gradient-to-r from-cyan-400 via-sky-400 to-emerald-400 px-4 py-1.5 text-xs font-semibold text-slate-950 shadow-[0_0_22px_-4px_rgba(34,211,238,0.75)] transition-all hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isExecuting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Exécution ({execProgressPct}%)</span>
              </>
            ) : (
              <>
                <Play className="h-3.5 w-3.5 fill-current" />
                <span>Exécuter le DAG</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Main Studio Canvas Workspace: Left Node Library + Center @xyflow/react Canvas */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        {/* Left Node Library & Selected Node Inspector (3 Cols) */}
        <aside className="studio-panel flex max-h-[600px] flex-col overflow-hidden rounded-2xl lg:col-span-3">
          {selectedDagNode ? (
            /* Selected Node Parameter & Target Inspector */
            <div className="flex flex-1 flex-col overflow-y-auto p-3.5">
              <div className="mb-3 flex items-center justify-between border-b border-white/[0.08] pb-2.5">
                <div>
                  <div className="font-mono text-[10px] font-semibold uppercase text-cyan-300">
                    Inspecteur de Nœud
                  </div>
                  <div className="text-xs font-semibold text-white">
                    {selectedDagNode.kind}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedNodeId(null)}
                  className="rounded border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[11px] text-slate-300 hover:text-white"
                >
                  Catalogue
                </button>
              </div>

              <div className="space-y-3 text-xs">
                <label className="block space-y-1">
                  <span className="text-[11px] text-slate-400">Libellé du nœud</span>
                  <input
                    type="text"
                    value={selectedDagNode.label}
                    onChange={(e) => {
                      const val = e.target.value;
                      setDag((prev) => ({
                        ...prev,
                        nodes: prev.nodes.map((n) =>
                          n.id === selectedDagNode.id ? { ...n, label: val } : n,
                        ),
                      }));
                    }}
                    className="w-full rounded-lg border border-white/10 bg-[#07090E] px-2.5 py-1.5 text-xs text-white focus:border-cyan-400 focus:outline-none"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-[11px] text-slate-400">
                    Cible d’exécution (Override)
                  </span>
                  <select
                    value={selectedDagNode.override_target ?? ''}
                    onChange={(e) => {
                      const val = e.target.value
                        ? (e.target.value as ExecutionTarget)
                        : null;
                      setDag((prev) => ({
                        ...prev,
                        nodes: prev.nodes.map((n) =>
                          n.id === selectedDagNode.id
                            ? { ...n, override_target: val }
                            : n,
                        ),
                      }));
                    }}
                    className="w-full rounded-lg border border-white/10 bg-[#07090E] px-2.5 py-1.5 text-xs text-white focus:border-cyan-400 focus:outline-none"
                  >
                    <option value="">Auto (Planificateur Rust)</option>
                    <option value="LocalWebGpu">LOCAL 0 € · WebGPU</option>
                    <option value="LocalWasmSimd">LOCAL 0 € · Wasm SIMD</option>
                    <option value="CloudRustWorker">CLOUD RUST Worker</option>
                  </select>
                </label>

                {/* Quick Contextual Node Parameters */}
                {selectedDagNode.kind === 'ImageEncode' ? (
                  <label className="block space-y-1">
                    <span className="text-[11px] text-slate-400">Format d’encodage</span>
                    <select
                      value={String(selectedDagNode.params.output_format ?? 'png')}
                      onChange={(e) =>
                        setDag((prev) => ({
                          ...prev,
                          nodes: prev.nodes.map((n) =>
                            n.id === selectedDagNode.id
                              ? {
                                  ...n,
                                  params: { ...n.params, output_format: e.target.value },
                                }
                              : n,
                          ),
                        }))
                      }
                      className="w-full rounded-lg border border-white/10 bg-[#07090E] px-2.5 py-1.5 font-mono text-xs text-white"
                    >
                      <option value="png">PNG (Alpha sans perte)</option>
                      <option value="webp">WebP</option>
                    </select>
                  </label>
                ) : null}

                {selectedDagNode.kind === 'RustImageTransform' ? (
                  <label className="block space-y-1">
                    <span className="text-[11px] text-slate-400">Mode de fond (Backdrop)</span>
                    <select
                      value={String(selectedDagNode.params.backdrop_mode ?? 'transparent')}
                      onChange={(e) =>
                        setDag((prev) => ({
                          ...prev,
                          nodes: prev.nodes.map((n) =>
                            n.id === selectedDagNode.id
                              ? {
                                  ...n,
                                  params: { ...n.params, backdrop_mode: e.target.value },
                                }
                              : n,
                          ),
                        }))
                      }
                      className="w-full rounded-lg border border-white/10 bg-[#07090E] px-2.5 py-1.5 font-mono text-xs text-white"
                    >
                      <option value="transparent">Transparent</option>
                      <option value="solid">Couleur unie Obsidian</option>
                      <option value="gradient">Cyber Gradient</option>
                    </select>
                  </label>
                ) : null}

                {selectedDagNode.kind === 'CloudSyncExport' ? (
                  <label className="flex items-center justify-between rounded-lg border border-white/[0.08] bg-[#07090E] px-3 py-2">
                    <span className="text-xs text-slate-300">Sync vers Cloud Rust</span>
                    <input
                      type="checkbox"
                      checked={Boolean(selectedDagNode.params.sync_cloud)}
                      onChange={(e) =>
                        setDag((prev) => ({
                          ...prev,
                          nodes: prev.nodes.map((n) =>
                            n.id === selectedDagNode.id
                              ? {
                                  ...n,
                                  params: { ...n.params, sync_cloud: e.target.checked },
                                }
                              : n,
                          ),
                        }))
                      }
                      className="h-4 w-4 accent-cyan-400"
                    />
                  </label>
                ) : null}

                {/* Planned Reason & Deterministic BLAKE3 Key */}
                {plan ? (
                  (() => {
                    const pn = plan.ordered_nodes.find(
                      (p) => p.node_id === selectedDagNode.id,
                    );
                    if (!pn) return null;
                    return (
                      <div className="space-y-1.5 rounded-xl border border-white/[0.07] bg-[#07090E] p-3">
                        <div className="font-mono text-[10px] text-cyan-300">
                          DÉCISION DU PLANIFICATEUR RUST
                        </div>
                        <p className="text-[11px] leading-relaxed text-slate-300">
                          {pn.reason}
                        </p>
                        <div className="pt-1 font-mono text-[10px] text-slate-500">
                          Cache Key : {pn.cache_key.slice(0, 18)}…
                        </div>
                      </div>
                    );
                  })()
                ) : null}

                <button
                  type="button"
                  data-testid="delete-selected-dag-node"
                  onClick={handleDeleteSelectedNode}
                  className="mt-2 inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-rose-400/30 bg-rose-500/12 px-3 py-2 text-xs font-medium text-rose-200 hover:bg-rose-500/20"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Supprimer ce nœud</span>
                </button>
              </div>
            </div>
          ) : (
            /* 12-Node Catalog Library */
            <div className="flex flex-1 flex-col overflow-hidden">
              <div className="border-b border-white/[0.08] bg-[#0B0F17] px-3.5 py-2.5">
                <div className="text-xs font-semibold text-white">
                  Bibliothèque de Nœuds (12)
                </div>
                <p className="text-[11px] text-slate-400">
                  Cliquez pour ajouter un opérateur typé au graphe
                </p>
              </div>

              <div className="flex-1 space-y-3.5 overflow-y-auto p-3">
                {CATEGORIES.map((category) => {
                  const entries = Object.values(NODE_CATALOG).filter(
                    (e) => e.category === category,
                  );
                  return (
                    <div key={category}>
                      <div className="mb-1.5 px-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        {category}
                      </div>
                      <div className="space-y-1.5">
                        {entries.map((entry) => (
                          <button
                            key={entry.kind}
                            type="button"
                            data-testid={`add-node-${entry.kind}`}
                            onClick={() => handleAddCatalogNode(entry.kind)}
                            className="group flex w-full flex-col gap-1.5 rounded-xl border border-white/[0.07] bg-white/[0.025] p-2.5 text-left transition-all hover:border-cyan-400/40 hover:bg-white/[0.06]"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-xs font-medium text-slate-100 group-hover:text-white">
                                {entry.label}
                              </span>
                              <Plus className="h-3.5 w-3.5 shrink-0 text-slate-400 group-hover:text-cyan-400" />
                            </div>
                            <div className="flex items-center justify-between gap-1">
                              {entry.inputPort ? (
                                <PortTypeBadge port={entry.inputPort} />
                              ) : (
                                <span className="font-mono text-[9px] text-slate-500">
                                  SOURCE
                                </span>
                              )}
                              <span className="font-mono text-[10px] text-slate-600">
                                →
                              </span>
                              <PortTypeBadge port={entry.outputPort} />
                            </div>
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </aside>

        {/* Center @xyflow/react Visual DAG Canvas (9 Cols) */}
        <div className="studio-panel relative flex h-[600px] flex-col overflow-hidden rounded-2xl lg:col-span-9">
          {/* Live Execution Progress Overlay Banner */}
          {isExecuting ? (
            <div className="absolute left-4 right-4 top-3 z-20 flex items-center justify-between gap-3 rounded-xl border border-cyan-400/40 bg-[#080C15]/92 px-4 py-2 backdrop-blur-md">
              <div className="flex items-center gap-2.5 text-xs text-cyan-200">
                <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
                <span className="font-medium">{execStageLabel}</span>
              </div>
              <span className="font-mono text-xs font-semibold text-cyan-300">
                {execProgressPct}%
              </span>
            </div>
          ) : null}

          {execError ? (
            <div className="absolute left-4 right-4 top-3 z-20 flex items-center justify-between gap-3 rounded-xl border border-rose-400/40 bg-rose-950/90 px-4 py-2 text-xs text-rose-200 backdrop-blur-md">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
                <span>{execError}</span>
              </div>
              <button
                type="button"
                onClick={() => setExecError(null)}
                className="font-mono text-[11px] underline"
              >
                Fermer
              </button>
            </div>
          ) : null}

          <div className="flex-1">
            <ReactFlow
              nodes={flowNodes}
              edges={flowEdges}
              nodeTypes={NODE_TYPES}
              onNodesChange={handleNodesChange}
              onEdgesChange={handleEdgesChange}
              onNodeDragStop={handleNodeDragStop}
              onConnect={handleConnect}
              onNodeClick={(_e, node) => setSelectedNodeId(node.id)}
              onPaneClick={() => setSelectedNodeId(null)}
              fitView
              fitViewOptions={{ padding: 0.22 }}
              minZoom={0.35}
              maxZoom={1.75}
              deleteKeyCode={['Backspace', 'Delete']}
              colorMode="dark"
            >
              <Background
                variant={BackgroundVariant.Dots}
                gap={22}
                size={1.2}
                color="rgba(148, 163, 184, 0.22)"
              />
              <Controls position="bottom-left" />
              <MiniMap
                position="bottom-right"
                pannable
                zoomable
                nodeColor={(node) => {
                  const target = (node.data as { assignedTarget?: ExecutionTarget })
                    ?.assignedTarget;
                  if (target === 'LocalWebGpu') return '#10b981';
                  if (target === 'CloudRustWorker') return '#8b5cf6';
                  return '#22d3ee';
                }}
              />
            </ReactFlow>
          </div>

          {/* Bottom Live Rust Wasm Planner Summary Bar */}
          <div
            data-testid="dag-planner-summary-bar"
            className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.08] bg-[#090D16] px-4 py-2.5"
          >
            {planError ? (
              <div
                data-testid="dag-validation-error"
                className="flex items-center gap-2 text-xs font-medium text-rose-300"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
                <span>Validation Rust Wasm : {planError}</span>
              </div>
            ) : plan ? (
              <>
                <div className="flex flex-wrap items-center gap-3 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium text-emerald-300">
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                    <span>DAG Valide</span>
                  </span>
                  <span className="text-white/20">·</span>
                  <span className="font-mono text-[11px] text-slate-300">
                    Étapes topologiques :{' '}
                    <strong className="text-white">{plan.stages.length}</strong>
                  </span>
                  <span className="text-white/20">·</span>
                  <span className="font-mono text-[11px] text-slate-300">
                    Latence estimée :{' '}
                    <strong className="text-cyan-300">{plan.total_estimated_ms} ms</strong>
                  </span>
                  <span className="text-white/20">·</span>
                  <span className="font-mono text-[11px] text-slate-300">
                    Coût Cloud économisé :{' '}
                    <strong className="text-emerald-300">
                      {plan.total_saved_eur.toFixed(3)} €
                    </strong>
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <span className="rounded-full border border-emerald-400/30 bg-emerald-500/12 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-300">
                    {Math.round(plan.local_ratio * 100)}% LOCAL 0 €
                  </span>
                </div>
              </>
            ) : (
              <span className="font-mono text-xs text-slate-400">
                Initialisation du planificateur Rust Wasm…
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Expandable Execution Output Inspector Drawer */}
      {executionResult ? (
        <div
          data-testid="workflow-output-drawer"
          className="studio-panel overflow-hidden rounded-2xl"
        >
          <button
            type="button"
            onClick={() => setDrawerOpen((o) => !o)}
            className="flex w-full items-center justify-between bg-[#0B0F17] px-5 py-3.5 text-left transition-colors hover:bg-white/[0.03]"
          >
            <div className="flex flex-wrap items-center gap-3">
              <CheckCircle2 className="h-4 w-4 text-emerald-400" />
              <span className="text-xs font-semibold text-white">
                Résultat d’Exécution du Workflow DAG
              </span>
              <ExecutionTargetBadge target={executionResult.target_summary} />
              <LatencyPill ms={executionResult.total_elapsed_ms} />
              <span className="font-mono text-[11px] text-slate-400">
                {Object.keys(executionResult.node_reports).length} nœuds exécutés
              </span>
            </div>
            <div className="flex items-center gap-1.5 text-xs text-cyan-300">
              <span>{drawerOpen ? 'Masquer' : 'Inspecter la sortie'}</span>
              {drawerOpen ? (
                <ChevronDown className="h-4 w-4" />
              ) : (
                <ChevronUp className="h-4 w-4" />
              )}
            </div>
          </button>

          {drawerOpen ? (
            <div className="space-y-4 border-t border-white/[0.08] p-4 sm:p-5">
              {/* Node Execution Timeline Chips */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {Object.values(executionResult.node_reports).map((rep) => (
                  <div
                    key={rep.node_id}
                    className="flex flex-col justify-between gap-1.5 rounded-xl border border-white/[0.07] bg-[#07090E] p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-semibold text-white">
                        {rep.label}
                      </span>
                      <LatencyPill
                        ms={rep.elapsed_ms}
                        cached={rep.status === 'Cached'}
                      />
                    </div>
                    <p className="truncate text-[11px] text-slate-400">
                      {rep.output_summary}
                    </p>
                    <div className="flex items-center justify-between pt-0.5">
                      <ExecutionTargetBadge target={rep.target} compact />
                      <span className="font-mono text-[10px] text-slate-500">
                        #{rep.cache_key.slice(0, 8)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>

              {/* Embedded Interactive Media / Document Studio */}
              {executionResult.image_output && inputFile ? (
                <ImageCompareStudio
                  fileName={inputFile.name}
                  originalSource={inputFile}
                  output={executionResult.image_output}
                />
              ) : null}

              {executionResult.audio_output && inputFile ? (
                <AudioTranscriptStudio
                  fileName={inputFile.name}
                  audioSource={inputFile}
                  output={executionResult.audio_output}
                />
              ) : null}

              {executionResult.document_output ? (
                <DocumentInspectorStudio
                  fileName={inputFile?.name ?? 'workflow-document.pdf'}
                  documentSource={inputFile ?? undefined}
                  output={executionResult.document_output}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

export const WorkflowBuilderPage: React.FC<WorkflowBuilderPageProps> = (props) => {
  return (
    <ReactFlowProvider>
      <WorkflowBuilderInner {...props} />
    </ReactFlowProvider>
  );
};
