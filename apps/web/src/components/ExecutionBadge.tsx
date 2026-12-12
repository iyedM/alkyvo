import React from 'react';
import { Cloud, Cpu, Sparkles, Zap } from 'lucide-react';
import type { ExecutionTarget, PortType } from '../types/alkyvo';

interface ExecutionTargetBadgeProps {
  target: ExecutionTarget;
  compact?: boolean;
  className?: string;
}

export const ExecutionTargetBadge: React.FC<ExecutionTargetBadgeProps> = ({
  target,
  compact = false,
  className = '',
}) => {
  if (target === 'LocalWebGpu') {
    return (
      <span
        data-testid="badge-target-webgpu"
        className={`inline-flex items-center gap-1.5 rounded-full border border-emerald-400/30 bg-emerald-500/12 px-2.5 py-0.5 font-mono text-[11px] font-medium tracking-tight text-emerald-300 shadow-[0_0_14px_-4px_rgba(16,185,129,0.5)] ${className}`}
      >
        <Sparkles className="h-3 w-3 text-emerald-400" />
        <span>{compact ? 'LOCAL 0 € · GPU' : 'LOCAL 0 € · WebGPU'}</span>
      </span>
    );
  }

  if (target === 'LocalWasmSimd') {
    return (
      <span
        data-testid="badge-target-wasm"
        className={`inline-flex items-center gap-1.5 rounded-full border border-cyan-400/30 bg-cyan-500/12 px-2.5 py-0.5 font-mono text-[11px] font-medium tracking-tight text-cyan-200 ${className}`}
      >
        <Cpu className="h-3 w-3 text-cyan-400" />
        <span>{compact ? 'LOCAL 0 € · Wasm' : 'LOCAL 0 € · Wasm SIMD'}</span>
      </span>
    );
  }

  return (
    <span
      data-testid="badge-target-cloud"
      className={`inline-flex items-center gap-1.5 rounded-full border border-violet-400/35 bg-violet-500/15 px-2.5 py-0.5 font-mono text-[11px] font-medium tracking-tight text-violet-200 ${className}`}
    >
      <Cloud className="h-3 w-3 text-violet-400" />
      <span>CLOUD RUST</span>
    </span>
  );
};

interface LatencyPillProps {
  ms: number;
  cached?: boolean;
  prefix?: string;
  className?: string;
}

export const LatencyPill: React.FC<LatencyPillProps> = ({
  ms,
  cached = false,
  prefix,
  className = '',
}) => {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[11px] font-medium ${
        cached
          ? 'border-amber-400/30 bg-amber-500/12 text-amber-200'
          : 'border-white/10 bg-white/[0.04] text-slate-300'
      } ${className}`}
    >
      <Zap className={`h-2.5 w-2.5 ${cached ? 'text-amber-400' : 'text-cyan-400'}`} />
      {prefix ? <span className="text-slate-400">{prefix}</span> : null}
      <span>{cached ? `${Math.max(1, Math.round(ms))} ms · CACHE` : `${Math.round(ms)} ms`}</span>
    </span>
  );
};

const PORT_STYLES: Record<PortType, { bg: string; dot: string; label: string }> = {
  BinaryBlob: {
    bg: 'border-slate-400/25 bg-slate-500/15 text-slate-300',
    dot: 'bg-slate-300',
    label: 'BinaryBlob',
  },
  AudioPcm: {
    bg: 'border-amber-400/30 bg-amber-500/12 text-amber-200',
    dot: 'bg-amber-400',
    label: 'AudioPcm',
  },
  ImageRgba: {
    bg: 'border-fuchsia-400/30 bg-fuchsia-500/12 text-fuchsia-200',
    dot: 'bg-fuchsia-400',
    label: 'ImageRgba',
  },
  ExtractedText: {
    bg: 'border-sky-400/30 bg-sky-500/12 text-sky-200',
    dot: 'bg-sky-400',
    label: 'ExtractedText',
  },
  SubtitleTrack: {
    bg: 'border-cyan-400/30 bg-cyan-500/12 text-cyan-200',
    dot: 'bg-cyan-400',
    label: 'SubtitleTrack',
  },
  StructuredJson: {
    bg: 'border-emerald-400/30 bg-emerald-500/12 text-emerald-200',
    dot: 'bg-emerald-400',
    label: 'StructuredJson',
  },
};

export function getPortAccentHex(port: PortType | null): string {
  switch (port) {
    case 'AudioPcm':
      return '#fbbf24';
    case 'ImageRgba':
      return '#e879f9';
    case 'ExtractedText':
      return '#38bdf8';
    case 'SubtitleTrack':
      return '#22d3ee';
    case 'StructuredJson':
      return '#34d399';
    case 'BinaryBlob':
    default:
      return '#94a3b8';
  }
}

export const PortTypeBadge: React.FC<{ port: PortType; className?: string }> = ({
  port,
  className = '',
}) => {
  const style = PORT_STYLES[port] ?? PORT_STYLES.BinaryBlob;
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] leading-none ${style.bg} ${className}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${style.dot}`} />
      <span>{style.label}</span>
    </span>
  );
};
