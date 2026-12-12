import React, { useEffect, useMemo, useState } from 'react';
import {
  Braces,
  Calendar,
  Check,
  Coins,
  Copy,
  Download,
  FileSpreadsheet,
  FileText,
  KeyRound,
  Mail,
  ZoomIn,
} from 'lucide-react';
import { triggerBlobDownload } from '../hooks/useStudioState';
import type { DocumentPipelineOutput } from '../types/alkyvo';
import { ExecutionTargetBadge, LatencyPill } from './ExecutionBadge';

interface DocumentInspectorStudioProps {
  fileName: string;
  documentSource?: File | Blob | Uint8Array;
  output: DocumentPipelineOutput;
}

export const DocumentInspectorStudio: React.FC<DocumentInspectorStudioProps> = ({
  fileName,
  documentSource,
  output,
}) => {
  const [activeTab, setActiveTab] = useState<'tables' | 'entities' | 'markdown'>('tables');
  const [zoomed, setZoomed] = useState(false);
  const [copied, setCopied] = useState(false);

  // Fallback image URL if source itself is an image scan and preview_image_url is absent
  const fallbackImageUrl = useMemo(() => {
    if (output.preview_image_url || !documentSource) return null;
    if (documentSource instanceof Blob && documentSource.type.startsWith('image/')) {
      return URL.createObjectURL(documentSource);
    }
    return null;
  }, [documentSource, output.preview_image_url]);

  useEffect(() => {
    return () => {
      if (fallbackImageUrl) {
        URL.revokeObjectURL(fallbackImageUrl);
      }
    };
  }, [fallbackImageUrl]);

  const previewUrl = output.preview_image_url ?? fallbackImageUrl;
  const { structured } = output;
  const baseName = fileName.replace(/\.[^.]+$/, '') || 'alkyvo-document';

  const handleDownload = (format: 'csv' | 'json' | 'md') => {
    if (format === 'csv') {
      const csvContent =
        structured.csv && structured.csv.trim().length > 0
          ? structured.csv
          : structured.key_values.map((kv) => `"${kv.key}","${kv.value}"`).join('\n');
      triggerBlobDownload(csvContent, `${baseName}.csv`, 'text/csv');
    } else if (format === 'json') {
      const payload = {
        file: fileName,
        blake3_hash: output.blake3_hash,
        engine: output.engine,
        target: output.target,
        page_count: output.page_count,
        structured: output.structured,
      };
      triggerBlobDownload(
        JSON.stringify(payload, null, 2),
        `${baseName}.json`,
        'application/json',
      );
    } else {
      triggerBlobDownload(
        structured.clean_markdown || output.raw_text,
        `${baseName}.md`,
        'text/markdown',
      );
    }
  };

  const handleCopyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard errors in headless environments
    }
  };

  return (
    <div
      data-testid="document-inspector-studio"
      className="studio-panel animate-fade-in overflow-hidden rounded-2xl"
    >
      {/* Top Document Studio Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] bg-[#0B0F17] px-4 py-3 sm:px-5">
        <div className="flex flex-wrap items-center gap-2.5">
          <FileText className="h-4 w-4 text-emerald-400" />
          <span className="text-xs font-semibold text-white">{fileName}</span>
          <ExecutionTargetBadge target={output.target} />
          <LatencyPill ms={output.elapsed_ms} cached={output.cached} />
          <span className="rounded border border-emerald-400/25 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
            {output.engine}
          </span>
          <span className="rounded border border-white/10 bg-white/[0.03] px-2 py-0.5 font-mono text-[11px] text-slate-400">
            {output.page_count} {output.page_count > 1 ? 'pages' : 'page'}
          </span>
        </div>

        {/* 1-Click .CSV / .JSON / .MD Downloads */}
        <div className="flex flex-wrap items-center gap-1.5">
          {(['csv', 'json', 'md'] as const).map((fmt) => (
            <button
              key={fmt}
              type="button"
              data-testid={`download-doc-${fmt}`}
              onClick={() => handleDownload(fmt)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 font-mono text-[11px] font-semibold uppercase transition-all ${
                fmt === 'csv'
                  ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
                  : 'border-white/10 bg-white/[0.04] text-slate-200 hover:border-white/25 hover:bg-white/[0.08]'
              }`}
            >
              <Download className="h-3 w-3" />
              <span>.{fmt}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Split View: Left = PDF / Scan Visual Preview, Right = Structured Tabs */}
      <div className="grid grid-cols-1 divide-y divide-white/[0.08] lg:grid-cols-12 lg:divide-x lg:divide-y-0">
        {/* Left Pane (5 Cols): Visual Document / Scan Preview */}
        <div className="flex flex-col bg-[#080B12] lg:col-span-5">
          <div className="flex items-center justify-between border-b border-white/[0.06] px-4 py-2.5">
            <div className="flex items-center gap-2 text-xs text-slate-400">
              <span>Aperçu Visuel</span>
              <span className="font-mono text-[10px] text-slate-500">
                BLAKE3 {output.blake3_hash.slice(0, 10)}…
              </span>
            </div>
            {previewUrl ? (
              <button
                type="button"
                onClick={() => setZoomed((z) => !z)}
                className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2 py-1 text-[11px] text-slate-300 hover:text-white"
              >
                <ZoomIn className="h-3 w-3 text-cyan-400" />
                <span>{zoomed ? '100%' : '140%'}</span>
              </button>
            ) : null}
          </div>

          <div className="flex max-h-[470px] min-h-[320px] flex-1 items-center justify-center overflow-auto bg-alpha-checkerboard p-4">
            {previewUrl ? (
              <img
                src={previewUrl}
                alt={`Aperçu page 1 de ${fileName}`}
                className={`rounded-lg border border-white/15 bg-white shadow-2xl transition-transform duration-200 ${
                  zoomed ? 'max-w-none scale-125' : 'max-h-[420px] w-auto object-contain'
                }`}
              />
            ) : (
              <div className="w-full max-w-md rounded-xl border border-white/10 bg-[#0D111A]/95 p-4 shadow-xl">
                <div className="mb-2 flex items-center justify-between border-b border-white/[0.07] pb-2">
                  <span className="font-mono text-[11px] text-emerald-300">
                    TEXTE EXTRAIT · {output.page_count} PAGE(S)
                  </span>
                  <span className="font-mono text-[10px] text-slate-500">
                    {structured.stats.char_count} chars
                  </span>
                </div>
                <pre className="max-h-[330px] overflow-y-auto whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-slate-300">
                  {output.raw_text || structured.clean_markdown}
                </pre>
              </div>
            )}
          </div>
        </div>

        {/* Right Pane (7 Cols): Tabbed Structured Data Inspector */}
        <div className="flex flex-col lg:col-span-7">
          {/* Inspector Tabs + Document Stats */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] bg-[#0A0E16] px-4 py-2.5">
            <div className="flex items-center gap-1 rounded-lg border border-white/[0.08] bg-[#07090E] p-0.5">
              <button
                type="button"
                data-testid="doc-tab-tables"
                onClick={() => setActiveTab('tables')}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  activeTab === 'tables'
                    ? 'bg-white/12 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-400" />
                <span>Tables & CSV ({structured.tables.length})</span>
              </button>

              <button
                type="button"
                data-testid="doc-tab-entities"
                onClick={() => setActiveTab('entities')}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  activeTab === 'entities'
                    ? 'bg-white/12 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Braces className="h-3.5 w-3.5 text-cyan-400" />
                <span>
                  Entities & JSON ({structured.amounts.length + structured.key_values.length})
                </span>
              </button>

              <button
                type="button"
                data-testid="doc-tab-markdown"
                onClick={() => setActiveTab('markdown')}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  activeTab === 'markdown'
                    ? 'bg-white/12 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <FileText className="h-3.5 w-3.5 text-violet-400" />
                <span>Markdown</span>
              </button>
            </div>

            <div className="flex items-center gap-2 font-mono text-[11px] text-slate-400">
              <span>{structured.stats.word_count} mots</span>
              <span>·</span>
              <span>{structured.stats.line_count} lignes</span>
            </div>
          </div>

          {/* Tab Content Body */}
          <div className="max-h-[470px] min-h-[320px] flex-1 overflow-y-auto p-4 sm:p-5">
            {activeTab === 'tables' ? (
              <div className="space-y-4">
                {structured.tables.length > 0 ? (
                  structured.tables.map((tbl, tIdx) => (
                    <div
                      key={tIdx}
                      className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#07090E]"
                    >
                      <div className="flex items-center justify-between border-b border-white/[0.06] bg-white/[0.02] px-3.5 py-2">
                        <span className="font-mono text-[11px] font-semibold text-emerald-300">
                          TABLE #{tIdx + 1} ({tbl.rows.length} lignes)
                        </span>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full border-collapse text-left text-xs">
                          <thead>
                            <tr className="border-b border-white/[0.07] bg-white/[0.03] text-slate-300">
                              {tbl.headers.map((h, hIdx) => (
                                <th
                                  key={hIdx}
                                  className="px-3.5 py-2 font-semibold tracking-wide"
                                >
                                  {h}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-white/[0.05]">
                            {tbl.rows.map((row, rIdx) => (
                              <tr key={rIdx} className="hover:bg-white/[0.02]">
                                {row.map((cell, cIdx) => (
                                  <td
                                    key={cIdx}
                                    className="px-3.5 py-2 font-mono text-[11px] text-slate-300"
                                  >
                                    {cell}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  ))
                ) : (
                  <div className="rounded-xl border border-white/[0.07] bg-[#07090E]/80 p-4 text-xs text-slate-400">
                    Aucune grille tabulaire multi-colonnes détectée — consultez les paires Clé / Valeur et montants extraits dans <strong className="text-slate-200">Entities & JSON</strong>.
                  </div>
                )}

                {structured.csv && structured.csv.trim().length > 0 ? (
                  <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3.5">
                    <div className="mb-2 flex items-center justify-between">
                      <span className="font-mono text-[11px] font-semibold text-slate-300">
                        EXPORT CSV GÉNÉRÉ (RUST WASM)
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          void handleCopyText(structured.csv);
                        }}
                        className="inline-flex items-center gap-1 rounded border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[11px] text-slate-300 hover:text-white"
                      >
                        {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                        <span>{copied ? 'Copié' : 'Copier CSV'}</span>
                      </button>
                    </div>
                    <pre className="overflow-x-auto font-mono text-[11px] leading-relaxed text-emerald-200/90">
                      {structured.csv}
                    </pre>
                  </div>
                ) : null}
              </div>
            ) : null}

            {activeTab === 'entities' ? (
              <div className="space-y-4">
                {/* Summary Banner */}
                {structured.summary ? (
                  <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3.5 text-xs leading-relaxed text-slate-300">
                    <span className="mr-2 font-semibold text-cyan-300">Résumé :</span>
                    {structured.summary}
                  </div>
                ) : null}

                {/* Extracted Monetary Amounts */}
                {structured.amounts.length > 0 ? (
                  <div>
                    <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                      <Coins className="h-3.5 w-3.5 text-emerald-400" />
                      <span>Montants Monétaires ({structured.amounts.length})</span>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {structured.amounts.map((amt, i) => (
                        <div
                          key={i}
                          className="rounded-lg border border-emerald-400/25 bg-emerald-500/10 px-3 py-1.5 font-mono text-xs text-emerald-200"
                        >
                          <span className="font-semibold">{amt.value.toFixed(2)}</span>{' '}
                          <span className="text-emerald-400">{amt.currency}</span>
                          <span className="ml-2 text-[10px] text-emerald-300/70">({amt.raw})</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                {/* Dates & Emails */}
                {structured.dates.length > 0 || structured.emails.length > 0 ? (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {structured.dates.length > 0 ? (
                      <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3">
                        <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-slate-300">
                          <Calendar className="h-3.5 w-3.5 text-cyan-400" />
                          <span>Dates ({structured.dates.length})</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {structured.dates.map((d, idx) => (
                            <span
                              key={idx}
                              className="rounded border border-cyan-400/25 bg-cyan-500/10 px-2 py-0.5 font-mono text-[11px] text-cyan-200"
                            >
                              {d}
                            </span>
                          ))}
                        </div>
                      </div>
                    ) : null}

                    {structured.emails.length > 0 ? (
                      <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3">
                        <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-slate-300">
                          <Mail className="h-3.5 w-3.5 text-violet-400" />
                          <span>Emails ({structured.emails.length})</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {structured.emails.map((em, idx) => (
                            <span
                              key={idx}
                              className="rounded border border-violet-400/25 bg-violet-500/10 px-2 py-0.5 font-mono text-[11px] text-violet-200"
                            >
                              {em}
                            </span>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* Key-Value Pairs */}
                {structured.key_values.length > 0 ? (
                  <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3.5">
                    <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                      <KeyRound className="h-3.5 w-3.5 text-amber-400" />
                      <span>Champs Clé / Valeur ({structured.key_values.length})</span>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {structured.key_values.map((kv, idx) => (
                        <div
                          key={idx}
                          className="flex items-baseline justify-between gap-2 rounded-lg border border-white/[0.05] bg-white/[0.02] px-2.5 py-1.5 text-xs"
                        >
                          <span className="truncate text-slate-400">{kv.key}</span>
                          <span className="font-mono text-[11px] font-medium text-slate-100">
                            {kv.value}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                {/* Raw Structured JSON */}
                <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-3.5">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="font-mono text-[11px] font-semibold text-slate-400">
                      STRUCTURED JSON PAYLOAD
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        void handleCopyText(JSON.stringify(structured, null, 2));
                      }}
                      className="inline-flex items-center gap-1 rounded border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[11px] text-slate-300 hover:text-white"
                    >
                      {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                      <span>{copied ? 'Copié' : 'Copier JSON'}</span>
                    </button>
                  </div>
                  <pre className="max-h-56 overflow-auto font-mono text-[11px] leading-relaxed text-slate-300">
                    {JSON.stringify(structured, null, 2)}
                  </pre>
                </div>
              </div>
            ) : null}

            {activeTab === 'markdown' ? (
              <div className="rounded-xl border border-white/[0.07] bg-[#07090E] p-4">
                <div className="mb-3 flex items-center justify-between border-b border-white/[0.06] pb-2">
                  <span className="font-mono text-[11px] font-semibold text-violet-300">
                    MARKDOWN NORMALISÉ
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      void handleCopyText(structured.clean_markdown || output.raw_text);
                    }}
                    className="inline-flex items-center gap-1 rounded border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[11px] text-slate-300 hover:text-white"
                  >
                    {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                    <span>{copied ? 'Copié' : 'Copier Markdown'}</span>
                  </button>
                </div>
                <pre className="whitespace-pre-wrap font-mono text-xs leading-relaxed text-slate-200">
                  {structured.clean_markdown || output.raw_text}
                </pre>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
};
