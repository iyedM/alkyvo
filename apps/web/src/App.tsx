import React, { useCallback, useEffect, useState } from 'react';
import { opfsClearAll } from './engine';
import {
  useStudioTelemetry,
  type SampleAssetId,
  type StudioViewId,
} from './hooks/useStudioState';
import { CommandPalette } from './components/CommandPalette';
import { StudioHeader } from './components/StudioHeader';
import { EngineMonitorPage } from './pages/EngineMonitorPage';
import { QuickStudioPage } from './pages/QuickStudioPage';
import { WorkflowBuilderPage } from './pages/WorkflowBuilderPage';

export const App: React.FC = () => {
  const telemetry = useStudioTelemetry();

  const [activeView, setActiveView] = useState<StudioViewId>('quick');
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);

  const [externalSampleRequest, setExternalSampleRequest] = useState<{
    id: SampleAssetId;
    nonce: number;
  } | null>(null);
  const [externalPresetRequest, setExternalPresetRequest] = useState<{
    presetId: string;
    nonce: number;
  } | null>(null);
  const [externalBenchmarkNonce, setExternalBenchmarkNonce] = useState(0);
  const [opfsRefreshNonce, setOpfsRefreshNonce] = useState(0);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage((cur) => (cur === msg ? null : cur));
    }, 2800);
  }, []);

  // Global Ctrl+K / Cmd+K Command Palette Shortcut
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleQuickRunSample = useCallback((sampleId: SampleAssetId) => {
    setActiveView('quick');
    setExternalSampleRequest((prev) => ({
      id: sampleId,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
  }, []);

  const handleSelectWorkflowPreset = useCallback((presetId: string) => {
    setActiveView('workflow');
    setExternalPresetRequest((prev) => ({
      presetId,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
  }, []);

  const handleTriggerBenchmark = useCallback(() => {
    setActiveView('monitor');
    setExternalBenchmarkNonce((n) => n + 1);
  }, []);

  const handlePurgeOpfs = useCallback(async () => {
    await opfsClearAll();
    setOpfsRefreshNonce((n) => n + 1);
    await telemetry.refreshTelemetry();
    showToast('Cache & stockage local OPFS purgés');
  }, [showToast, telemetry]);

  return (
    <div className="bg-studio-grid flex min-h-screen flex-col bg-[#07090E] text-slate-100">
      {/* Subtle Top Ambient Radial Glow */}
      <div className="pointer-events-none fixed inset-x-0 top-0 z-0 h-72 bg-[radial-gradient(ellipse_60%_50%_at_50%_-15%,rgba(34,211,238,0.12),transparent)]" />

      <StudioHeader
        activeView={activeView}
        onSelectView={setActiveView}
        telemetry={telemetry}
        onOpenCommandPalette={() => setCommandPaletteOpen(true)}
      />

      <main className="relative z-10 flex-1">
        {activeView === 'quick' ? (
          <QuickStudioPage
            telemetry={telemetry}
            externalSampleRequest={externalSampleRequest}
          />
        ) : null}

        {activeView === 'workflow' ? (
          <WorkflowBuilderPage
            telemetry={telemetry}
            externalPresetRequest={externalPresetRequest}
          />
        ) : null}

        {activeView === 'monitor' ? (
          <EngineMonitorPage
            telemetry={telemetry}
            externalBenchmarkNonce={externalBenchmarkNonce}
            opfsRefreshNonce={opfsRefreshNonce}
          />
        ) : null}
      </main>

      {/* Command Palette (Ctrl+K / Cmd+K) */}
      <CommandPalette
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        onNavigate={setActiveView}
        onQuickRunSample={handleQuickRunSample}
        onSelectWorkflowPreset={handleSelectWorkflowPreset}
        onTriggerBenchmark={handleTriggerBenchmark}
        onPurgeOpfs={handlePurgeOpfs}
        onRefreshTelemetry={async () => {
          await telemetry.refreshTelemetry();
          showToast('Télémétrie matérielle & Cloud actualisée');
        }}
      />

      {/* Non-intrusive Toast Notification */}
      {toastMessage ? (
        <div className="animate-fade-in fixed bottom-5 right-5 z-50 rounded-xl border border-cyan-400/35 bg-[#0D111A]/95 px-4 py-2.5 font-mono text-xs text-cyan-200 shadow-2xl backdrop-blur-md">
          {toastMessage}
        </div>
      ) : null}
    </div>
  );
};

export default App;
