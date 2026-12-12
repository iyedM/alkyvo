import React, { memo } from 'react';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import {
  AlertCircle,
  CheckCircle2,
  FileText,
  HardDriveDownload,
  Image as ImageIcon,
  Loader2,
  Mic,
} from 'lucide-react';
import { NODE_CATALOG } from '../presets/workflows';
import type { ExecutionTarget, NodeKind } from '../types/alkyvo';
import {
  ExecutionTargetBadge,
  LatencyPill,
  PortTypeBadge,
  getPortAccentHex,
} from './ExecutionBadge';

export type NodeRuntimeStatus = 'Idle' | 'Running' | 'Completed' | 'Cached' | 'Failed';

export interface AlkyvoNodeData extends Record<string, unknown> {
  kind: NodeKind;
  label: string;
  params: Record<string, unknown>;
  overrideTarget: ExecutionTarget | null;
  assignedTarget: ExecutionTarget;
  estimatedMs: number;
  actualMs?: number;
  stageIndex?: number;
  cacheKey?: string;
  reason?: string;
  runtimeStatus: NodeRuntimeStatus;
  outputSummary?: string;
}

export type AlkyvoFlowNode = Node<AlkyvoNodeData, 'alkyvoNode'>;

function getCategoryStyle(category: string): {
  headerBorder: string;
  badgeBg: string;
  icon: React.ReactNode;
} {
  switch (category) {
    case 'Audio & Speech AI':
      return {
        headerBorder: 'border-amber-400/35 from-amber-500/14 via-amber-500/5 to-transparent',
        badgeBg: 'text-amber-300',
        icon: <Mic className="h-3.5 w-3.5 text-amber-400" />,
      };
    case 'Vision & Image AI':
      return {
        headerBorder: 'border-fuchsia-400/35 from-fuchsia-500/14 via-fuchsia-500/5 to-transparent',
        badgeBg: 'text-fuchsia-300',
        icon: <ImageIcon className="h-3.5 w-3.5 text-fuchsia-400" />,
      };
    case 'Document & OCR AI':
      return {
        headerBorder: 'border-emerald-400/35 from-emerald-500/14 via-emerald-500/5 to-transparent',
        badgeBg: 'text-emerald-300',
        icon: <FileText className="h-3.5 w-3.5 text-emerald-400" />,
      };
    default:
      return {
        headerBorder: 'border-cyan-400/35 from-cyan-500/14 via-cyan-500/5 to-transparent',
        badgeBg: 'text-cyan-300',
        icon: <HardDriveDownload className="h-3.5 w-3.5 text-cyan-400" />,
      };
  }
}

const CustomDagNodeComponent: React.FC<NodeProps<AlkyvoFlowNode>> = ({ data, selected }) => {
  const catalogEntry = NODE_CATALOG[data.kind];
  const catStyle = getCategoryStyle(catalogEntry.category);

  const ringClass =
    data.runtimeStatus === 'Running'
      ? 'border-cyan-400 ring-2 ring-cyan-400/45 animate-pulse-ring'
      : data.runtimeStatus === 'Completed'
        ? 'border-emerald-400/55 ring-1 ring-emerald-400/25'
        : data.runtimeStatus === 'Cached'
          ? 'border-amber-400/55 ring-1 ring-amber-400/25'
          : data.runtimeStatus === 'Failed'
            ? 'border-rose-400/60 ring-1 ring-rose-400/30'
            : selected
              ? 'border-cyan-400/70 ring-2 ring-cyan-400/30'
              : 'border-white/[0.11] hover:border-white/25';

  const displayedMs =
    typeof data.actualMs === 'number' ? data.actualMs : data.estimatedMs;

  return (
    <div
      data-testid={`dag-node-${data.kind}`}
      className={`relative w-[248px] rounded-xl border bg-[#0C101A]/96 shadow-[0_14px_34px_-12px_rgba(0,0,0,0.85)] backdrop-blur-md transition-all duration-150 ${ringClass}`}
    >
      {/* Typed Input Handle */}
      {catalogEntry.inputPort ? (
        <Handle
          type="target"
          position={Position.Left}
          id="in"
          style={{
            width: 11,
            height: 11,
            background: getPortAccentHex(catalogEntry.inputPort),
            border: '2px solid #07090E',
          }}
        />
      ) : null}

      {/* Category Accent Header */}
      <div
        className={`flex items-center justify-between gap-2 rounded-t-xl border-b border-white/[0.07] bg-gradient-to-r px-3 py-2 ${catStyle.headerBorder}`}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {catStyle.icon}
          <span className={`truncate font-mono text-[10px] font-semibold uppercase tracking-wider ${catStyle.badgeBg}`}>
            {data.kind}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {typeof data.stageIndex === 'number' ? (
            <span className="rounded bg-black/40 px-1.5 py-0.5 font-mono text-[9px] text-slate-400">
              S{data.stageIndex + 1}
            </span>
          ) : null}
          {data.runtimeStatus === 'Running' ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-cyan-400" />
          ) : data.runtimeStatus === 'Completed' || data.runtimeStatus === 'Cached' ? (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
          ) : data.runtimeStatus === 'Failed' ? (
            <AlertCircle className="h-3.5 w-3.5 text-rose-400" />
          ) : null}
        </div>
      </div>

      {/* Node Body */}
      <div className="space-y-2.5 p-3">
        <div>
          <div className="truncate text-xs font-semibold text-white">{data.label}</div>
          <div className="mt-0.5 line-clamp-1 text-[10px] text-slate-400">
            {data.outputSummary || catalogEntry.description}
          </div>
        </div>

        {/* Live Execution Target + Latency */}
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <ExecutionTargetBadge target={data.assignedTarget} compact />
          <LatencyPill
            ms={displayedMs}
            cached={data.runtimeStatus === 'Cached'}
            prefix={typeof data.actualMs === 'number' ? undefined : '~'}
          />
        </div>

        {/* Typed Input / Output Port Badges */}
        <div className="flex items-center justify-between gap-1 border-t border-white/[0.06] pt-2">
          <div>
            {catalogEntry.inputPort ? (
              <PortTypeBadge port={catalogEntry.inputPort} />
            ) : (
              <span className="font-mono text-[9px] text-slate-500">SOURCE</span>
            )}
          </div>
          <span className="font-mono text-[10px] text-slate-600">→</span>
          <div>
            <PortTypeBadge port={catalogEntry.outputPort} />
          </div>
        </div>
      </div>

      {/* Typed Output Handle */}
      <Handle
        type="source"
        position={Position.Right}
        id="out"
        style={{
          width: 11,
          height: 11,
          background: getPortAccentHex(catalogEntry.outputPort),
          border: '2px solid #07090E',
        }}
      />
    </div>
  );
};

export const CustomDagNode = memo(CustomDagNodeComponent);
