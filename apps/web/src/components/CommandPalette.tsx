import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  CornerDownLeft,
  FileText,
  Gauge,
  GitBranch,
  Image as ImageIcon,
  Mic,
  RefreshCw,
  Search,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { OFFICIAL_WORKFLOW_PRESETS } from '../presets/workflows';
import type { SampleAssetId, StudioViewId } from '../hooks/useStudioState';

interface CommandAction {
  id: string;
  group: 'Navigation' | 'Échantillons Réels (1-Clic)' | 'Workflows DAG' | 'Moteur & Cache OPFS';
  title: string;
  subtitle: string;
  shortcut?: string;
  keywords: string;
  icon: React.ReactNode;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onNavigate: (view: StudioViewId) => void;
  onQuickRunSample: (sampleId: SampleAssetId) => void;
  onSelectWorkflowPreset: (presetId: string) => void;
  onTriggerBenchmark: () => void;
  onPurgeOpfs: () => Promise<void>;
  onRefreshTelemetry: () => Promise<void>;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onClose,
  onNavigate,
  onQuickRunSample,
  onSelectWorkflowPreset,
  onTriggerBenchmark,
  onPurgeOpfs,
  onRefreshTelemetry,
}) => {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const actions = useMemo<CommandAction[]>(
    () => [
      {
        id: 'nav-quick',
        group: 'Navigation',
        title: 'Ouvrir Quick Studio (1-Click & Batch)',
        subtitle: 'Détourage IA, transcription Whisper WebGPU & OCR PDF en lot',
        shortcut: 'G 1',
        keywords: 'quick studio batch image audio pdf cut',
        icon: <Wand2 className="h-4 w-4 text-cyan-400" />,
        run: () => onNavigate('quick'),
      },
      {
        id: 'nav-workflow',
        group: 'Navigation',
        title: 'Ouvrir Visual Workflow Builder (DAG)',
        subtitle: 'Éditeur nodal @xyflow/react connecté au planificateur Rust Wasm',
        shortcut: 'G 2',
        keywords: 'workflow builder dag nodes graph xyflow',
        icon: <GitBranch className="h-4 w-4 text-violet-400" />,
        run: () => onNavigate('workflow'),
      },
      {
        id: 'nav-monitor',
        group: 'Navigation',
        title: 'Ouvrir Engine Monitor & Télémétrie',
        subtitle: 'WebGPU, Wasm SIMD128, Benchmark natif, OPFS & flux WebSocket Cloud',
        shortcut: 'G 3',
        keywords: 'engine monitor telemetry benchmark webgpu wasm opfs',
        icon: <Activity className="h-4 w-4 text-emerald-400" />,
        run: () => onNavigate('monitor'),
      },
      {
        id: 'sample-image',
        group: 'Échantillons Réels (1-Clic)',
        title: 'Tester Détourage Vision IA — sample_subject.png',
        subtitle: 'Exécute MODNet + recomposition alpha Rust Wasm < 15 ms',
        keywords: 'sample image png cutout background removal portrait',
        icon: <ImageIcon className="h-4 w-4 text-fuchsia-400" />,
        run: () => onQuickRunSample('image'),
      },
      {
        id: 'sample-audio',
        group: 'Échantillons Réels (1-Clic)',
        title: 'Tester Transcription Whisper — sample_voice.wav',
        subtitle: 'Décode WAV 16 kHz + Whisper WebGPU + sous-titres .srt / .vtt',
        keywords: 'sample audio wav whisper speech transcription srt vtt',
        icon: <Mic className="h-4 w-4 text-amber-400" />,
        run: () => onQuickRunSample('audio'),
      },
      {
        id: 'sample-document',
        group: 'Échantillons Réels (1-Clic)',
        title: 'Tester Extraction Facture PDF — sample_invoice.pdf',
        subtitle: 'Extrait layout PDF.js + parseur Rust tables CSV, montants & JSON',
        keywords: 'sample pdf invoice document ocr csv json table',
        icon: <FileText className="h-4 w-4 text-emerald-400" />,
        run: () => onQuickRunSample('document'),
      },
      ...OFFICIAL_WORKFLOW_PRESETS.map((preset) => ({
        id: `preset-${preset.id}`,
        group: 'Workflows DAG' as const,
        title: `Charger DAG : ${preset.name}`,
        subtitle: preset.description ?? 'Template officiel Alkyvo Studio',
        keywords: `preset dag workflow ${preset.id} ${preset.name}`,
        icon: <GitBranch className="h-4 w-4 text-cyan-300" />,
        run: () => onSelectWorkflowPreset(preset.id),
      })),
      {
        id: 'engine-benchmark',
        group: 'Moteur & Cache OPFS',
        title: 'Exécuter le Benchmark Natif Rust Wasm (4 MB)',
        subtitle: 'Mesure BLAKE3 (Mo/s), Compositeur Alpha RGBA (MPx/s) & DAG (µs)',
        shortcut: '⌘ B',
        keywords: 'benchmark rust wasm blake3 simd speed test',
        icon: <Gauge className="h-4 w-4 text-cyan-400" />,
        run: () => onTriggerBenchmark(),
      },
      {
        id: 'engine-purge-opfs',
        group: 'Moteur & Cache OPFS',
        title: 'Purger le Cache & Stockage OPFS Local',
        subtitle: 'Vide navigator.storage.getDirectory() (artefacts & caches BLAKE3)',
        keywords: 'clear purge cache opfs storage reset',
        icon: <Trash2 className="h-4 w-4 text-rose-400" />,
        run: () => {
          void onPurgeOpfs();
        },
      },
      {
        id: 'engine-refresh',
        group: 'Moteur & Cache OPFS',
        title: 'Actualiser le Profil Matériel & Télémétrie Cloud',
        subtitle: 'Re-sonde WebGPU, quota OPFS, /api/v1/health & /api/v1/stats',
        keywords: 'refresh reload hardware health stats telemetry',
        icon: <RefreshCw className="h-4 w-4 text-sky-400" />,
        run: () => {
          void onRefreshTelemetry();
        },
      },
    ],
    [
      onNavigate,
      onQuickRunSample,
      onSelectWorkflowPreset,
      onTriggerBenchmark,
      onPurgeOpfs,
      onRefreshTelemetry,
    ],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (a) =>
        a.title.toLowerCase().includes(q) ||
        a.subtitle.toLowerCase().includes(q) ||
        a.group.toLowerCase().includes(q) ||
        a.keywords.toLowerCase().includes(q),
    );
  }, [actions, query]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIndex(0);
      const timer = setTimeout(() => inputRef.current?.focus(), 15);
      return () => clearTimeout(timer);
    }
  }, [open]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  if (!open) return null;

  const executeItem = (item: CommandAction | undefined) => {
    if (!item) return;
    onClose();
    item.run();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filtered.length > 0) {
        setSelectedIndex((prev) => (prev + 1) % filtered.length);
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length > 0) {
        setSelectedIndex((prev) => (prev - 1 + filtered.length) % filtered.length);
      }
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      executeItem(filtered[selectedIndex]);
    }
  };

  // Group filtered items while preserving flat index for keyboard highlight
  const groupedSections: Array<{ group: string; items: Array<{ item: CommandAction; flatIdx: number }> }> = [];
  filtered.forEach((item, idx) => {
    const last = groupedSections[groupedSections.length - 1];
    if (last && last.group === item.group) {
      last.items.push({ item, flatIdx: idx });
    } else {
      groupedSections.push({ group: item.group, items: [{ item, flatIdx: idx }] });
    }
  });

  return (
    <div
      data-testid="command-palette-overlay"
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/70 px-4 pt-[12vh] backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Palette de commandes Alkyvo"
        onKeyDown={handleKeyDown}
        className="animate-modal-pop w-full max-w-2xl overflow-hidden rounded-2xl border border-white/[0.12] bg-[#0D111A] shadow-[0_28px_80px_-12px_rgba(0,0,0,0.85),0_0_0_1px_rgba(34,211,238,0.12)]"
      >
        {/* Search Bar */}
        <div className="flex items-center gap-3 border-b border-white/[0.08] px-4 py-3.5">
          <Search className="h-4 w-4 shrink-0 text-cyan-400" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Rechercher une vue, un fichier d'exemple, un workflow DAG ou benchmark..."
            data-testid="command-palette-input"
            className="w-full bg-transparent text-sm text-white placeholder-slate-500 focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-white/10 bg-white/[0.04] p-1 text-slate-400 hover:text-white"
            aria-label="Fermer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Results List */}
        <div className="max-h-[58vh] overflow-y-auto p-2">
          {groupedSections.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-500">
              Aucune commande ne correspond à « {query} »
            </div>
          ) : (
            groupedSections.map((sec) => (
              <div key={sec.group} className="mb-2 last:mb-0">
                <div className="px-3 py-1.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  {sec.group}
                </div>
                <div className="space-y-0.5">
                  {sec.items.map(({ item, flatIdx }) => {
                    const active = flatIdx === selectedIndex;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onMouseEnter={() => setSelectedIndex(flatIdx)}
                        onClick={() => executeItem(item)}
                        className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left transition-colors ${
                          active
                            ? 'bg-cyan-500/14 text-white ring-1 ring-cyan-400/30'
                            : 'text-slate-300 hover:bg-white/[0.04]'
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <div
                            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${
                              active
                                ? 'border-cyan-400/35 bg-cyan-500/15'
                                : 'border-white/[0.08] bg-white/[0.03]'
                            }`}
                          >
                            {item.icon}
                          </div>
                          <div className="min-w-0">
                            <div className="truncate text-xs font-medium text-slate-100">
                              {item.title}
                            </div>
                            <div className="truncate text-[11px] text-slate-400">
                              {item.subtitle}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-2">
                          {item.shortcut ? (
                            <span className="rounded border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                              {item.shortcut}
                            </span>
                          ) : null}
                          {active ? (
                            <CornerDownLeft className="h-3.5 w-3.5 text-cyan-400" />
                          ) : null}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Footer Hints */}
        <div className="flex items-center justify-between border-t border-white/[0.07] bg-[#090C13] px-4 py-2 text-[11px] text-slate-500">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                ↑↓
              </kbd>
              Naviguer
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                Entrée
              </kbd>
              Exécuter
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                Échap
              </kbd>
              Fermer
            </span>
          </div>
          <span className="font-mono text-[10px] text-cyan-400/80">
            ALKYVO · Hybrid WebGPU + Wasm
          </span>
        </div>
      </div>
    </div>
  );
};
