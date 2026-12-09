import React, { useState } from 'react';
import {
  ShieldCheck, Sparkles, FileSearch, RefreshCcw, ChevronDown, AlertTriangle, Flame, Plug, DoorOpen, Loader2, Radar,
} from 'lucide-react';
import type { GraphInsights } from '../types';

export interface DeepScanState {
  active: boolean;
  done: number;
  total: number;
}

interface Props {
  insights?: GraphInsights;
  onFocusPath: (path: string) => void;
  onShowCycles: () => void;
  onDeepScan?: () => void;
  deepScan?: DeepScanState;
}

const SOURCE_META: Record<GraphInsights['source'], { label: string; tone: string; icon: React.ReactNode; hint: string }> = {
  ai: {
    label: 'AI + code-verified',
    tone: 'bg-emerald-300 text-black',
    icon: <Sparkles className="w-3.5 h-3.5" />,
    hint: 'Gemini drew the diagram from README + source; every edge was checked against the parsed import graph.',
  },
  code: {
    label: 'Built from code',
    tone: 'bg-sky-300 text-black',
    icon: <ShieldCheck className="w-3.5 h-3.5" />,
    hint: 'Every component and arrow comes from parsed import statements — no guessing.',
  },
  heuristic: {
    label: 'Heuristic (low evidence)',
    tone: 'bg-amber-300 text-black',
    icon: <AlertTriangle className="w-3.5 h-3.5" />,
    hint: 'Too few resolvable imports were found; components are inferred from file names. Try Deep scan or Regenerate with AI.',
  },
};

const CATEGORY_TONE: Record<string, string> = {
  database: 'bg-amber-200',
  cache: 'bg-orange-200',
  ai: 'bg-fuchsia-200',
  queue: 'bg-rose-200',
  http: 'bg-sky-200',
  auth: 'bg-lime-200',
  cloud: 'bg-indigo-200',
  payments: 'bg-emerald-200',
  search: 'bg-teal-200',
  messaging: 'bg-violet-200',
};

const short = (p: string) => (p.length > 42 ? `…${p.slice(-40)}` : p);

export const CodeMapInsights: React.FC<Props> = ({ insights, onFocusPath, onShowCycles, onDeepScan, deepScan }) => {
  const [open, setOpen] = useState(false);
  if (!insights) return null;
  const src = SOURCE_META[insights.source];
  const coverage = insights.totalSourceFiles ? Math.round((insights.analyzedFiles / insights.totalSourceFiles) * 100) : 0;
  const ev = insights.evidenceBacked;
  // Only worth offering when a meaningful number of source files remain unparsed.
  const canDeepScan = Boolean(onDeepScan) && insights.totalSourceFiles - insights.analyzedFiles >= 3;

  return (
    <div className="neo-card p-3 sm:p-4 space-y-3">
      {/* Summary chips */}
      <div className="flex flex-wrap items-center gap-2">
        <span title={src.hint} className={`inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border-2 border-black text-[11px] font-black ${src.tone}`}>
          {src.icon}
          {src.label}
        </span>
        <span className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-white/15 bg-black/30 text-[11px] font-bold text-zinc-100" title="Source files parsed for imports (examples, docs, tests and generated code are excluded)">
          <FileSearch className="w-3.5 h-3.5 text-purple-300" />
          {insights.analyzedFiles}/{insights.totalSourceFiles} files parsed ({coverage}%)
        </span>
        <span className="inline-flex items-center h-7 px-2.5 rounded-md border border-white/15 bg-black/30 text-[11px] font-bold text-zinc-100" title="Resolved file→file import relationships">
          {insights.importEdges} import edges
        </span>
        {ev && ev.total > 0 && (
          <span
            className={`inline-flex items-center h-7 px-2.5 rounded-md border text-[11px] font-bold ${ev.backed / ev.total >= 0.6 ? 'border-emerald-500/60 bg-emerald-950/50 text-emerald-200' : 'border-amber-500/60 bg-amber-950/50 text-amber-200'}`}
            title="AI-drawn edges between file-backed components that have a matching import in the code"
          >
            {ev.backed}/{ev.total} AI edges backed by imports
          </span>
        )}
        <button
          onClick={onShowCycles}
          disabled={!insights.cycles.length}
          className={`inline-flex items-center gap-1 h-7 px-2.5 rounded-md border text-[11px] font-bold ${insights.cycles.length ? 'border-rose-500/70 bg-rose-950/60 text-rose-200 hover:bg-rose-900/60' : 'border-emerald-500/50 bg-emerald-950/40 text-emerald-200'}`}
          title={insights.cycles.length ? 'Show the import cycles in the Dependencies view' : 'No circular imports found'}
        >
          <RefreshCcw className="w-3.5 h-3.5" />
          {insights.cycles.length ? `${insights.cycles.length} import cycle${insights.cycles.length > 1 ? 's' : ''}` : 'No cycles'}
        </button>

        <div className="ml-auto flex items-center gap-2">
          {canDeepScan && (
            <button
              onClick={onDeepScan}
              disabled={deepScan?.active}
              className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border-2 border-black bg-purple-400 text-black text-[11px] font-black disabled:opacity-70"
              title="Fetch and parse up to 300 more source files from the raw CDN (no API quota), then rebuild the diagram"
            >
              {deepScan?.active ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Radar className="w-3.5 h-3.5" />}
              {deepScan?.active ? `Scanning ${deepScan.done}/${deepScan.total}` : 'Deep scan'}
            </button>
          )}
          <button onClick={() => setOpen((v) => !v)} className="inline-flex items-center gap-1 h-7 px-2 rounded-md border border-white/15 bg-black/30 text-[11px] font-bold text-zinc-100" aria-expanded={open}>
            Details
            <ChevronDown className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
          </button>
        </div>
      </div>

      {open && (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3 text-xs">
          <section className="rounded-lg border border-white/10 bg-black/30 p-3 space-y-1.5">
            <h4 className="flex items-center gap-1.5 text-[11px] font-black uppercase tracking-wider text-zinc-200">
              <Flame className="w-3.5 h-3.5 text-orange-300" /> Hotspots (most imported)
            </h4>
            {insights.hotspots.length === 0 && <p className="text-zinc-400 italic">None found</p>}
            {insights.hotspots.map((h) => (
              <button key={h.path} onClick={() => onFocusPath(h.path)} className="w-full flex items-center justify-between gap-2 rounded px-1.5 py-1 text-left hover:bg-white/10" title={h.path}>
                <span className="font-mono text-[11px] text-zinc-100 truncate">{short(h.path)}</span>
                <span className="shrink-0 font-mono text-[10px] text-orange-200">←{h.fanIn} · →{h.fanOut}</span>
              </button>
            ))}
          </section>

          <section className="rounded-lg border border-white/10 bg-black/30 p-3 space-y-1.5">
            <h4 className="flex items-center gap-1.5 text-[11px] font-black uppercase tracking-wider text-zinc-200">
              <RefreshCcw className="w-3.5 h-3.5 text-rose-300" /> Import cycles
            </h4>
            {insights.cycles.length === 0 && <p className="text-emerald-300">✓ No circular dependencies</p>}
            {insights.cycles.slice(0, 5).map((c, i) => (
              <button key={i} onClick={() => onFocusPath(c[0])} className="w-full rounded px-1.5 py-1 text-left hover:bg-white/10" title={c.join(' ↔ ')}>
                <span className="font-mono text-[10px] text-rose-200 break-all">{c.slice(0, 3).map(short).join(' ↔ ')}{c.length > 3 ? ` +${c.length - 3}` : ''}</span>
              </button>
            ))}
          </section>

          <section className="rounded-lg border border-white/10 bg-black/30 p-3 space-y-1.5">
            <h4 className="flex items-center gap-1.5 text-[11px] font-black uppercase tracking-wider text-zinc-200">
              <Plug className="w-3.5 h-3.5 text-fuchsia-300" /> External services
            </h4>
            {insights.externals.length === 0 && <p className="text-zinc-400 italic">No databases, AI APIs, queues or SaaS SDKs imported</p>}
            <div className="flex flex-wrap gap-1.5">
              {insights.externals.map((e) => (
                <span key={e.label} className={`inline-flex items-center gap-1 rounded border border-black px-1.5 py-0.5 text-[10px] font-bold text-black ${CATEGORY_TONE[e.category] ?? 'bg-zinc-200'}`} title={`${e.category} · package "${e.name}" · ${e.importers} importer(s)`}>
                  {e.label}
                  <span className="opacity-60">×{e.importers}</span>
                </span>
              ))}
            </div>
          </section>

          <section className="rounded-lg border border-white/10 bg-black/30 p-3 space-y-1.5">
            <h4 className="flex items-center gap-1.5 text-[11px] font-black uppercase tracking-wider text-zinc-200">
              <DoorOpen className="w-3.5 h-3.5 text-sky-300" /> Entry points
            </h4>
            {insights.entryPoints.length === 0 && <p className="text-zinc-400 italic">None detected</p>}
            {insights.entryPoints.map((p) => (
              <button key={p} onClick={() => onFocusPath(p)} className="w-full rounded px-1.5 py-1 text-left font-mono text-[11px] text-sky-100 hover:bg-white/10 truncate" title={p}>
                {short(p)}
              </button>
            ))}
            {insights.orphans > 0 && <p className="pt-1 text-[10px] text-zinc-400">{insights.orphans} parsed file(s) have no internal imports in or out.</p>}
          </section>
        </div>
      )}
    </div>
  );
};
