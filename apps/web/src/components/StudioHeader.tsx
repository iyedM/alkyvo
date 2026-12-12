import React from 'react';
import {
  Activity,
  Command,
  Cpu,
  GitBranch,
  Radio,
  ShieldCheck,
  Sparkles,
  Wand2,
} from 'lucide-react';
import type { StudioTelemetryState, StudioViewId } from '../hooks/useStudioState';

interface StudioHeaderProps {
  activeView: StudioViewId;
  onSelectView: (view: StudioViewId) => void;
  telemetry: StudioTelemetryState;
  onOpenCommandPalette: () => void;
}

export const StudioHeader: React.FC<StudioHeaderProps> = ({
  activeView,
  onSelectView,
  telemetry,
  onOpenCommandPalette,
}) => {
  const { hardware, wsConnected, totalSavingsEur } = telemetry;

  const navItems: Array<{
    id: StudioViewId;
    testId: string;
    label: string;
    badge?: string;
    icon: React.ReactNode;
  }> = [
    {
      id: 'quick',
      testId: 'nav-quick-studio',
      label: 'Quick Studio',
      badge: '1-Click & Batch',
      icon: <Wand2 className="h-3.5 w-3.5" />,
    },
    {
      id: 'workflow',
      testId: 'nav-workflow-builder',
      label: 'Workflow Builder',
      badge: 'DAG',
      icon: <GitBranch className="h-3.5 w-3.5" />,
    },
    {
      id: 'monitor',
      testId: 'nav-engine-monitor',
      label: 'Engine Monitor',
      icon: <Activity className="h-3.5 w-3.5" />,
    },
  ];

  return (
    <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#07090E]/88 backdrop-blur-xl">
      <div className="mx-auto flex h-14 max-w-[1680px] items-center justify-between gap-3 px-4 lg:px-6">
        {/* Brand Identity */}
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => onSelectView('quick')}
            className="group flex items-center gap-2.5 text-left focus:outline-none"
          >
            <div className="relative flex h-8 w-8 items-center justify-center rounded-lg border border-cyan-400/35 bg-gradient-to-br from-cyan-500/25 via-sky-500/10 to-violet-500/25 shadow-[0_0_22px_-5px_rgba(34,211,238,0.55)] transition-transform duration-150 group-hover:scale-105">
              <div className="h-3.5 w-3.5 rotate-45 rounded-[3px] border-[1.75px] border-cyan-300 bg-cyan-400/20" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-bold tracking-[0.14em] text-white">ALKYVO</span>
                <span className="rounded border border-cyan-400/25 bg-cyan-400/10 px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-wider text-cyan-300">
                  v0.1
                </span>
              </div>
              <p className="hidden text-[11px] text-slate-400 sm:block">
                Hybrid WebGPU · Rust Wasm Studio
              </p>
            </div>
          </button>
        </div>

        {/* Main Navigation Segmented Switcher */}
        <nav
          aria-label="Navigation principale Alkyvo Studio"
          className="flex items-center rounded-xl border border-white/[0.08] bg-[#0D111A] p-1 shadow-inner"
        >
          {navItems.map((item) => {
            const isActive = activeView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={item.testId}
                onClick={() => onSelectView(item.id)}
                className={`flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-medium transition-all duration-150 ${
                  isActive
                    ? 'bg-gradient-to-b from-white/[0.11] to-white/[0.06] text-white shadow-[0_1px_0_0_rgba(255,255,255,0.12)_inset,0_4px_12px_-4px_rgba(0,0,0,0.6)] ring-1 ring-cyan-400/30'
                    : 'text-slate-400 hover:bg-white/[0.04] hover:text-slate-200'
                }`}
              >
                <span className={isActive ? 'text-cyan-300' : 'text-slate-400'}>{item.icon}</span>
                <span>{item.label}</span>
                {item.badge ? (
                  <span
                    className={`hidden rounded px-1.5 py-0.5 font-mono text-[10px] xl:inline-block ${
                      isActive
                        ? 'bg-cyan-400/15 text-cyan-200'
                        : 'bg-white/[0.04] text-slate-500'
                    }`}
                  >
                    {item.badge}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>

        {/* Live Telemetry Status Pills & Command Palette Trigger */}
        <div className="flex items-center gap-2">
          {/* WebGPU / Wasm SIMD Pill */}
          <div
            data-testid="status-hardware-pill"
            title={hardware.gpu_description}
            className={`hidden items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] lg:inline-flex ${
              hardware.has_webgpu
                ? 'border-emerald-400/25 bg-emerald-500/10 text-emerald-300'
                : 'border-cyan-400/25 bg-cyan-500/10 text-cyan-300'
            }`}
          >
            {hardware.has_webgpu ? (
              <>
                <Sparkles className="h-3 w-3 text-emerald-400" />
                <span>WebGPU</span>
              </>
            ) : (
              <>
                <Cpu className="h-3 w-3 text-cyan-400" />
                <span>Wasm SIMD</span>
              </>
            )}
          </div>

          {/* COOP/COEP Isolation Pill */}
          <div
            data-testid="status-coop-coep-pill"
            title={
              hardware.cross_origin_isolated
                ? 'Cross-Origin Isolated (COOP: same-origin + COEP: credentialless)'
                : 'Mode standard non isolé'
            }
            className={`hidden items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] xl:inline-flex ${
              hardware.cross_origin_isolated
                ? 'border-sky-400/25 bg-sky-500/10 text-sky-200'
                : 'border-amber-400/25 bg-amber-500/10 text-amber-200'
            }`}
          >
            <ShieldCheck className="h-3 w-3" />
            <span>{hardware.cross_origin_isolated ? 'COOP/COEP Isolated' : 'COOP Standard'}</span>
          </div>

          {/* Cloud Rust WebSocket Status */}
          <button
            type="button"
            onClick={() => onSelectView('monitor')}
            data-testid="status-ws-pill"
            title={
              wsConnected
                ? 'Connecté en temps réel à alkyvo-server (WebSocket /api/v1/ws)'
                : 'Moteur Local 0 € autonome (reconnexion Cloud WS en arrière-plan)'
            }
            className={`hidden items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] transition-colors md:inline-flex ${
              wsConnected
                ? 'border-violet-400/30 bg-violet-500/12 text-violet-200 hover:bg-violet-500/20'
                : 'border-white/10 bg-white/[0.04] text-slate-400 hover:text-slate-200'
            }`}
          >
            <span className="relative flex h-2 w-2">
              {wsConnected ? (
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
              ) : null}
              <span
                className={`relative inline-flex h-2 w-2 rounded-full ${
                  wsConnected ? 'bg-emerald-400' : 'bg-slate-500'
                }`}
              />
            </span>
            <Radio className="h-3 w-3 opacity-80" />
            <span>{wsConnected ? 'Cloud WS' : 'Local Offline'}</span>
          </button>

          {/* LOCAL 0 € Savings Counter */}
          <div
            data-testid="status-savings-pill"
            className="hidden items-center gap-1.5 rounded-full border border-emerald-400/30 bg-emerald-500/10 px-2.5 py-1 font-mono text-[11px] font-medium text-emerald-200 sm:inline-flex"
          >
            <span className="text-emerald-400">LOCAL 0 €</span>
            <span className="text-white/25">·</span>
            <span>{totalSavingsEur.toFixed(3)} € saved</span>
          </div>

          {/* Command Palette Trigger */}
          <button
            type="button"
            data-testid="open-command-palette"
            onClick={onOpenCommandPalette}
            className="flex items-center gap-2 rounded-lg border border-white/[0.1] bg-[#0D111A] px-2.5 py-1.5 text-xs text-slate-300 transition-all hover:border-cyan-400/40 hover:bg-white/[0.06] hover:text-white"
          >
            <Command className="h-3.5 w-3.5 text-cyan-400" />
            <span className="hidden font-mono text-[11px] sm:inline">Ctrl+K</span>
          </button>
        </div>
      </div>
    </header>
  );
};
