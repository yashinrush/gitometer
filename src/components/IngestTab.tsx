import React, { Suspense, lazy, useCallback, useMemo, useState } from 'react';
import {
  Copy,
  Download,
  Check,
  Filter,
  Sliders,
  Folder,
  CheckSquare,
  Square,
  ScanEye,
  FileCode,
  Search,
  Gauge,
  Eye,
  CloudDownload,
  Loader2,
  Scissors,
} from 'lucide-react';
import type { IngestOptions, IngestResult, RepoMetadata, RepoTreeItem } from '../types';
import {
  buildMarkdownDigest,
  buildXmlDigest,
  compressToBudget,
  fileImportance,
  fileTokenCost,
  importanceTier,
  isLikelyBinary,
} from '../services/ingestEngine';
import { githubUrlFor } from '../services/github';
import { downloadText } from '../services/zipWriter';

const FilePreviewModal = lazy(() => import('./FilePreviewModal'));

export interface ContentProgress {
  active: boolean;
  done: number;
  total: number;
}

interface IngestTabProps {
  metadata: RepoMetadata;
  /** Filtered tree items with `selected` flags. */
  tree: RepoTreeItem[];
  hiddenCount: number;
  ingestResult: IngestResult;
  readme: string;
  contents: Record<string, string>;
  options: IngestOptions;
  setOptions: React.Dispatch<React.SetStateAction<IngestOptions>>;
  onToggleItemSelection: (path: string) => void;
  onSelectAll: () => void;
  onDeselectAll: () => void;
  onApplyDeselection: (deselected: Set<string>) => void;
  onLoadContents: () => void;
  contentProgress: ContentProgress;
  onFetchFile: (path: string) => Promise<string>;
}

type DigestFormat = 'plain' | 'xml' | 'markdown';

const BUDGET_PRESETS = [
  { tokens: 32_000, label: '32k', hint: 'Claude Small' },
  { tokens: 128_000, label: '128k', hint: 'GPT-4o' },
  { tokens: 200_000, label: '200k', hint: 'Claude 3.7' },
  { tokens: 1_000_000, label: '1M', hint: 'Gemini 2.5' },
];
const MIN_BUDGET = 4_000;
const MAX_BUDGET = 2_000_000;
const MAX_TREE_ROWS = 1500;

const fmtTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
// Log-scale slider mapping so 4k…2M is usable.
const toSlider = (t: number) => Math.round((Math.log(t / MIN_BUDGET) / Math.log(MAX_BUDGET / MIN_BUDGET)) * 1000);
const fromSlider = (v: number) => Math.round((MIN_BUDGET * Math.pow(MAX_BUDGET / MIN_BUDGET, v / 1000)) / 1000) * 1000;

const TIER_DOT: Record<string, string> = {
  core: 'bg-emerald-500',
  support: 'bg-sky-500',
  low: 'bg-amber-500',
  noise: 'bg-rose-500',
};

export const IngestTab: React.FC<IngestTabProps> = ({
  metadata,
  tree,
  hiddenCount,
  ingestResult,
  readme,
  contents,
  options,
  setOptions,
  onToggleItemSelection,
  onSelectAll,
  onDeselectAll,
  onApplyDeselection,
  onLoadContents,
  contentProgress,
  onFetchFile,
}) => {
  const [copied, setCopied] = useState<string | null>(null);
  const [searchFilter, setSearchFilter] = useState('');
  const [format, setFormat] = useState<DigestFormat>('plain');
  const [budget, setBudget] = useState(128_000);
  const [budgetNote, setBudgetNote] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ path: string; content: string | null; loading: boolean; error: string | null; size?: number } | null>(null);

  const selectedSet = useMemo(() => new Set(ingestResult.selectedPaths), [ingestResult.selectedPaths]);
  const selectedContents = useMemo(() => {
    const out: Record<string, string> = {};
    for (const p of ingestResult.selectedPaths) if (contents[p] !== undefined) out[p] = contents[p];
    return out;
  }, [ingestResult.selectedPaths, contents]);

  const selectedTextFiles = useMemo(
    () => tree.filter((t) => t.type === 'blob' && selectedSet.has(t.path) && !isLikelyBinary(t.path)),
    [tree, selectedSet]
  );
  const loadedCount = selectedTextFiles.filter((t) => contents[t.path] !== undefined).length;
  const missingCount = selectedTextFiles.length - loadedCount;

  const digestFor = useCallback(
    (f: DigestFormat) =>
      f === 'xml'
        ? buildXmlDigest(metadata, ingestResult.treeText, selectedContents, readme)
        : f === 'markdown'
        ? buildMarkdownDigest(metadata, ingestResult.treeText, selectedContents, readme)
        : ingestResult.digestText,
    [metadata, ingestResult.treeText, ingestResult.digestText, selectedContents, readme]
  );
  const activeDigest = useMemo(() => digestFor(format), [digestFor, format]);
  const PREVIEW_LIMIT = 150_000;

  const copy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setCopied('error');
      setTimeout(() => setCopied(null), 2000);
    }
  };

  const download = (f: DigestFormat) => {
    const ext = f === 'xml' ? 'xml' : f === 'markdown' ? 'md' : 'txt';
    const type = f === 'xml' ? 'application/xml;charset=utf-8' : f === 'markdown' ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8';
    downloadText(digestFor(f), `${metadata.name}-codelens-digest.${ext}`, type);
  };

  /* ---------------- Token budget ---------------- */
  const budgetPlan = useMemo(() => compressToBudget(tree, contents, budget), [tree, contents, budget]);
  const usagePct = Math.min(100, Math.round((ingestResult.stats.tokenCount / budget) * 100));
  const over = ingestResult.stats.tokenCount > budget;

  const applyBudget = () => {
    onApplyDeselection(budgetPlan.deselected);
    setBudgetNote(
      budgetPlan.fits
        ? `Fitted to ${fmtTokens(budget)}: dropped ${budgetPlan.deselected.size} low-importance file(s), ≈${fmtTokens(budgetPlan.tokensAfter)} tokens.`
        : `Could not fully fit ${fmtTokens(budget)} — even core files exceed it (≈${fmtTokens(budgetPlan.tokensAfter)}).`
    );
    setTimeout(() => setBudgetNote(null), 6000);
  };

  /* ---------------- File preview ---------------- */
  const openPreview = async (item: RepoTreeItem) => {
    const cached = contents[item.path];
    setPreview({ path: item.path, content: cached ?? null, loading: cached === undefined, error: null, size: item.size });
    if (cached !== undefined) return;
    try {
      const text = await onFetchFile(item.path);
      setPreview((p) => (p && p.path === item.path ? { ...p, content: text, loading: false } : p));
    } catch (err) {
      setPreview((p) => (p && p.path === item.path ? { ...p, loading: false, error: (err as Error).message || 'Could not load file' } : p));
    }
  };

  const filteredTree = useMemo(() => {
    const q = searchFilter.trim().toLowerCase();
    return q ? tree.filter((item) => item.path.toLowerCase().includes(q)) : tree;
  }, [tree, searchFilter]);
  const visibleRows = filteredTree.slice(0, MAX_TREE_ROWS);

  const FORMAT_TABS: Array<{ id: DigestFormat; label: string; hint: string }> = [
    { id: 'plain', label: 'Plain', hint: 'gitingest-style text' },
    { id: 'xml', label: '<documents> XML', hint: 'Claude-optimized' },
    { id: 'markdown', label: 'Markdown', hint: 'ChatGPT / Cursor' },
  ];

  return (
    <div className="mx-auto max-w-6xl px-4 sm:px-8 space-y-6 pb-16">
      {/* Header */}
      <div className="neo-card p-6 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-md border-2 border-black bg-purple-400 flex items-center justify-center text-black shadow-[2px_2px_0_#000]">
              <ScanEye className="w-6 h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-xl sm:text-2xl font-black tracking-tight gm-title">CodeLens Ingestion</h2>
                <span className="new-badge">CODELENS</span>
              </div>
              <p className="text-xs sm:text-sm gm-text font-medium mt-0.5">
                Prompt-ready context from <strong className="gm-title">{metadata.fullName}</strong>
                <span className="font-mono"> @{metadata.ref || metadata.defaultBranch}</span>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button onClick={() => copy('xml', digestFor('xml'))} className="neo-action-btn-primary !min-h-[36px] py-1.5 text-xs" title="Anthropic <documents> format">
              {copied === 'xml' ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              {copied === 'xml' ? 'Copied!' : 'Copy XML (Claude)'}
            </button>
            <button onClick={() => copy('markdown', digestFor('markdown'))} className="neo-action-btn !min-h-[36px] py-1.5 text-xs" title="Markdown code blocks">
              {copied === 'markdown' ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              {copied === 'markdown' ? 'Copied!' : 'Copy Markdown'}
            </button>
            <button onClick={() => download('plain')} className="neo-action-btn !min-h-[36px] py-1.5 text-xs">
              <Download className="w-4 h-4" />
              .txt
            </button>
            <button onClick={() => download(format === 'plain' ? 'markdown' : format)} className="neo-action-btn !min-h-[36px] py-1.5 text-xs" title="Download in the selected preview format">
              <Download className="w-4 h-4" />
              .{format === 'xml' ? 'xml' : 'md'}
            </button>
          </div>
        </div>

        {/* Options Row */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-2">
          <div className="gm-well p-3">
            <label className="gm-label mb-1.5 flex items-center gap-1.5">
              <Filter className="w-3 h-3" />
              Pattern Matching
            </label>
            <div className="flex gap-1.5">
              <select
                value={options.patternType}
                onChange={(e) => setOptions((prev) => ({ ...prev, patternType: e.target.value as 'exclude' | 'include' }))}
                className="gm-input px-2 py-1 font-bold"
                aria-label="Pattern type"
              >
                <option value="exclude">Exclude</option>
                <option value="include">Include</option>
              </select>
              <input
                type="text"
                placeholder="*.md, src/, tests/*"
                aria-label="Patterns"
                value={options.patternType === 'exclude' ? options.excludePatterns : options.includePatterns}
                onChange={(e) =>
                  setOptions((prev) => ({
                    ...prev,
                    [options.patternType === 'exclude' ? 'excludePatterns' : 'includePatterns']: e.target.value,
                  }))
                }
                className="gm-input flex-1 min-w-0 px-2.5 py-1"
              />
            </div>
          </div>

          <div className="gm-well p-3">
            <div className="flex items-center justify-between mb-1.5">
              <label className="gm-label flex items-center gap-1.5" htmlFor="max-size">
                <Sliders className="w-3 h-3" />
                Include files under
              </label>
              <span className="px-1.5 py-0.5 rounded border border-black bg-purple-400 text-black font-mono text-[10px] font-bold">{options.maxFileSizeKb} kB</span>
            </div>
            <input
              id="max-size"
              type="range"
              min="5"
              max="500"
              step="5"
              value={options.maxFileSizeKb}
              onChange={(e) => setOptions((prev) => ({ ...prev, maxFileSizeKb: Number(e.target.value) }))}
              className="w-full accent-purple-500 cursor-pointer"
            />
          </div>

          <div className="gm-well p-3">
            <label className="gm-label mb-1.5 flex items-center gap-1.5" htmlFor="tree-search">
              <Search className="w-3 h-3" />
              Filter Tree
            </label>
            <input
              id="tree-search"
              type="text"
              placeholder="Search filename or path..."
              value={searchFilter}
              onChange={(e) => setSearchFilter(e.target.value)}
              className="gm-input w-full px-2.5 py-1"
            />
          </div>
        </div>
      </div>

      {/* Token Budget Compressor */}
      <div className="neo-card p-5 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Gauge className="w-5 h-5 text-purple-600 dark:text-purple-300" />
            <span className="text-sm font-black gm-title">Token Budget Compressor</span>
            <span className="text-xs gm-muted hidden sm:inline">— drops locks, assets, generated & low-value files first</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {BUDGET_PRESETS.map((p) => (
              <button key={p.tokens} onClick={() => setBudget(p.tokens)} aria-pressed={budget === p.tokens} className="gm-chip" title={p.hint}>
                {p.label} <span className="font-medium opacity-80">({p.hint})</span>
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-center">
          <div className="lg:col-span-5 flex items-center gap-3">
            <input
              type="range"
              min={0}
              max={1000}
              value={toSlider(budget)}
              onChange={(e) => setBudget(fromSlider(Number(e.target.value)))}
              aria-label="Custom token budget"
              className="flex-1 accent-purple-500 cursor-pointer"
            />
            <span className="w-20 text-right font-mono text-sm font-black gm-title">{fmtTokens(budget)}</span>
          </div>
          <div className="lg:col-span-5 space-y-1">
            <div className="h-3 rounded-full border-2 border-black bg-white dark:bg-[#0c0917] overflow-hidden" role="progressbar" aria-valuenow={usagePct} aria-valuemin={0} aria-valuemax={100}>
              <div className={`h-full ${over ? 'bg-rose-500' : usagePct > 80 ? 'bg-amber-400' : 'bg-emerald-500'}`} style={{ width: `${usagePct}%` }} />
            </div>
            <div className="text-[11px] font-mono gm-text">
              Current ≈{fmtTokens(ingestResult.stats.tokenCount)} / {fmtTokens(budget)}{' '}
              {over ? (
                <span className="font-bold text-rose-600 dark:text-rose-400">over by {fmtTokens(ingestResult.stats.tokenCount - budget)}</span>
              ) : (
                <span className="font-bold text-emerald-700 dark:text-emerald-400">fits</span>
              )}
              {budgetPlan.deselected.size > 0 && <span className="gm-muted"> · fitting would drop {budgetPlan.deselected.size} file(s)</span>}
            </div>
          </div>
          <div className="lg:col-span-2 flex lg:justify-end">
            <button onClick={applyBudget} className="neo-action-btn-primary !min-h-[36px] py-1.5 text-xs w-full lg:w-auto">
              <Scissors className="w-4 h-4" />
              Fit to budget
            </button>
          </div>
        </div>
        {budgetNote && (
          <p role="status" className="text-xs font-bold gm-text">
            {budgetNote}
          </p>
        )}
        <div className="flex flex-wrap gap-3 text-[11px] gm-muted font-semibold">
          {(['core', 'support', 'low', 'noise'] as const).map((t) => (
            <span key={t} className="inline-flex items-center gap-1">
              <span className={`w-2 h-2 rounded-full ${TIER_DOT[t]}`} />
              {t}
            </span>
          ))}
          <span>· token counts are estimates (~3.8 chars/token); unfetched files use byte size</span>
        </div>
      </div>

      {/* Main 2-column */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Tree */}
        <div className="lg:col-span-5 neo-card p-4 space-y-3">
          <div className="flex items-center justify-between pb-2 border-b-2 border-black">
            <div className="text-xs font-bold gm-title">
              Repository Tree ({filteredTree.length.toLocaleString()} items{hiddenCount > 0 ? `, ${hiddenCount.toLocaleString()} filtered out` : ''})
            </div>
            <div className="flex items-center gap-1.5">
              <button onClick={onSelectAll} className="neo-action-btn !min-h-[28px] !py-0.5 !px-2 text-[10px]">
                Select All
              </button>
              <button onClick={onDeselectAll} className="neo-action-btn !min-h-[28px] !py-0.5 !px-2 text-[10px]">
                Clear
              </button>
            </div>
          </div>

          <div className="h-[460px] overflow-y-auto space-y-0.5 font-mono text-xs pr-1">
            {visibleRows.map((item) => {
              const isSelected = item.selected !== false;
              const isDir = item.type === 'tree';
              const score = isDir ? null : fileImportance(item.path);
              const tokens = isDir ? null : fileTokenCost(item, contents);
              return (
                <div
                  key={item.path}
                  className={`group flex items-center gap-1.5 px-1.5 py-1 rounded transition-colors ${isSelected ? 'gm-row-selected' : 'opacity-50 hover:opacity-80'}`}
                >
                  <button
                    onClick={() => onToggleItemSelection(item.path)}
                    aria-label={`${isSelected ? 'Deselect' : 'Select'} ${item.path}`}
                    title={isDir ? 'Toggle folder and all its contents' : 'Toggle file'}
                    className="shrink-0"
                  >
                    {isSelected ? <CheckSquare className="w-3.5 h-3.5 text-purple-600 dark:text-purple-300" /> : <Square className="w-3.5 h-3.5 gm-muted" />}
                  </button>
                  {isDir ? <Folder className="w-3.5 h-3.5 text-amber-500 shrink-0" /> : <FileCode className="w-3.5 h-3.5 text-purple-500 dark:text-purple-300 shrink-0" />}
                  {isDir ? (
                    <button onClick={() => onToggleItemSelection(item.path)} className="truncate flex-1 text-left gm-text font-medium">
                      {item.path}/
                    </button>
                  ) : (
                    <button
                      onClick={() => openPreview(item)}
                      className="truncate flex-1 text-left gm-text font-medium hover:underline decoration-purple-500"
                      title={`Preview ${item.path}`}
                    >
                      {item.path}
                    </button>
                  )}
                  {score !== null && <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${TIER_DOT[importanceTier(score)]}`} title={`Importance ${score}/100`} />}
                  {tokens !== null && tokens > 0 && (
                    <span className="text-[10px] gm-muted shrink-0 w-12 text-right" title="Estimated tokens">
                      {fmtTokens(tokens)}
                    </span>
                  )}
                  {!isDir && (
                    <button onClick={() => openPreview(item)} className="opacity-0 group-hover:opacity-100 focus:opacity-100 shrink-0" aria-label={`Preview ${item.path}`}>
                      <Eye className="w-3.5 h-3.5 gm-muted" />
                    </button>
                  )}
                </div>
              );
            })}
            {filteredTree.length > MAX_TREE_ROWS && (
              <p className="p-2 text-[11px] gm-muted">
                Showing first {MAX_TREE_ROWS.toLocaleString()} of {filteredTree.length.toLocaleString()} — refine the filter to see more.
              </p>
            )}
          </div>
        </div>

        {/* Digest */}
        <div className="lg:col-span-7 neo-card p-4 space-y-3 flex flex-col">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b-2 border-black">
            <div className="flex items-center gap-1.5" role="tablist" aria-label="Digest format">
              {FORMAT_TABS.map((t) => (
                <button key={t.id} role="tab" aria-selected={format === t.id} onClick={() => setFormat(t.id)} className="gm-chip !h-7 !text-[11px]" title={t.hint}>
                  {t.label}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1.5">
              <span className="px-1.5 py-0.5 rounded border border-black bg-purple-400 text-black font-mono text-[10px] font-bold">≈{fmtTokens(ingestResult.stats.tokenCount)} tokens</span>
              <button onClick={() => copy('tree', ingestResult.treeText)} className="neo-action-btn !min-h-[28px] !py-0.5 !px-2 text-[10px]">
                {copied === 'tree' ? 'Tree Copied!' : 'Copy Tree'}
              </button>
            </div>
          </div>

          {/* Content loading status */}
          <div className="gm-well px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="gm-text font-semibold">
              File contents loaded: <strong className="gm-title">{loadedCount.toLocaleString()}</strong> / {selectedTextFiles.length.toLocaleString()} selected text files
              {missingCount > 0 && <span className="gm-muted"> (missing files are listed in the tree but not inlined)</span>}
            </span>
            {contentProgress.active ? (
              <span className="inline-flex items-center gap-1.5 font-bold gm-title">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                {contentProgress.done}/{contentProgress.total}
              </span>
            ) : (
              missingCount > 0 && (
                <button onClick={onLoadContents} className="gm-chip !h-7 !text-[11px]" title="Fetch from raw.githubusercontent.com (no API quota)">
                  <CloudDownload className="w-3.5 h-3.5" />
                  Load {Math.min(missingCount, 400)} file{missingCount === 1 ? '' : 's'}
                </button>
              )
            )}
          </div>
          {contentProgress.active && (
            <div className="h-1.5 rounded-full bg-black/10 dark:bg-white/10 overflow-hidden">
              <div className="h-full bg-purple-500 transition-all" style={{ width: `${(contentProgress.done / Math.max(1, contentProgress.total)) * 100}%` }} />
            </div>
          )}

          <div className="gm-code p-3.5 font-mono text-[11px] h-[360px] overflow-y-auto leading-relaxed select-text">
            <pre className="whitespace-pre-wrap">
              {activeDigest.length > PREVIEW_LIMIT ? `${activeDigest.slice(0, PREVIEW_LIMIT)}\n\n… preview truncated (${fmtTokens(Math.round(activeDigest.length / 3.8))} tokens total) — copy or download for the full digest.` : activeDigest}
            </pre>
          </div>

          <div className="pt-1 flex flex-wrap items-center justify-between gap-2 text-xs gm-text font-semibold">
            <span>
              {ingestResult.stats.fileCount.toLocaleString()} files · {ingestResult.stats.dirCount.toLocaleString()} dirs · {ingestResult.stats.totalSizeKb.toLocaleString()} kB
            </span>
            <button onClick={() => copy('active', activeDigest)} className="neo-action-btn-primary !min-h-[34px] !py-1 !px-4 text-xs font-bold">
              {copied === 'active' ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              {copied === 'active' ? 'Copied to Clipboard!' : copied === 'error' ? 'Clipboard blocked' : `Copy ${FORMAT_TABS.find((t) => t.id === format)?.label}`}
            </button>
          </div>
        </div>
      </div>

      {preview && (
        <Suspense fallback={null}>
          <FilePreviewModal
            path={preview.path}
            content={preview.content}
            loading={preview.loading}
            error={preview.error}
            sizeBytes={preview.size}
            githubUrl={githubUrlFor(metadata, preview.path)}
            onClose={() => setPreview(null)}
            onRetry={() => {
              const item = tree.find((t) => t.path === preview.path);
              if (item) openPreview(item);
            }}
          />
        </Suspense>
      )}
    </div>
  );
};
