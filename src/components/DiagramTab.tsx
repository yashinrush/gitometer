import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import {
  Code, Copy, Check, Download, Info, ExternalLink, ChevronDown,
  Sparkles, Layers, Box, ArrowRight, X, Eye, FileText, CheckCircle2,
  Loader2, RefreshCw, LayoutGrid, Network, Clapperboard, Scan, Image as ImageIcon,
  Search, Workflow, FolderTree, Crosshair, SquareArrowOutUpRight, GitFork, ShieldCheck, Gauge, Shuffle,
} from 'lucide-react';
import type { CodeGraph } from '../services/codeGraph';
import { buildCodeArchitecture, buildDependencyGraph } from '../services/codeArchitecture';
import { CodeMapInsights } from './CodeMapInsights';
import type { DeepScanState } from './CodeMapInsights';
import type {
  ArchitectureGraph,
  ArchitectureNode,
  CodeMapView,
  RepoMetadata,
  RepoTreeItem,
} from '../types';
import { refOf } from '../types';
import { MermaidViewer } from './MermaidViewer';
import { ExplainerVideoModal } from './ExplainerVideoModal';
import {
  exportMermaidSvgAsPng,
  exportSvgMarkupAsPng,
  downloadSvg,
  getReadmePictureMarkdown,
  getReadmeBadgeMarkdown,
} from '../services/diagramExport';
import { mermaidNodeId } from '../services/diagramEngine';
import {
  buildDataFlowGraph,
  buildModuleMapGraph,
  buildSafeMermaid,
  placeholderMermaid,
  stripRiskyMermaid,
  withDirection,
} from '../services/diagramViews';
import { renderExportSvg, withLayout } from '../services/mermaidRender';
import { githubUrlFor } from '../services/github';

// Generation Stage Progress interface
export interface GenerationStatus {
  currentStage: 'ingesting' | 'ranking' | 'analyzing' | 'compiling' | 'complete';
  stageIndex: number;
  logs: string[];
  isGenerating: boolean;
  error?: string | null;
  isAi?: boolean;
}

const STAGES = [
  { id: 'ingesting', label: 'Ingesting Repository', icon: <Layers className="w-3.5 h-3.5" /> },
  { id: 'ranking',   label: 'Architectural Relevance', icon: <Box className="w-3.5 h-3.5" /> },
  { id: 'analyzing', label: 'AI Subsystem Analysis', icon: <Sparkles className="w-3.5 h-3.5" /> },
  { id: 'compiling', label: 'Compiling Mermaid Graph', icon: <Network className="w-3.5 h-3.5" /> },
  { id: 'complete',  label: 'Diagram Complete', icon: <CheckCircle2 className="w-3.5 h-3.5" /> },
];

type LayoutEngine = 'elk' | 'dagre';
// Default engine per view, chosen by measurement: Dagre spreads grouped top-down views wide
// (~1.5x larger fit than ELK), ELK packs left-right graphs ~2x more compactly than Dagre.
const VIEWS: Array<{ id: CodeMapView; label: string; hint: string; icon: React.ReactNode; direction: 'TD' | 'LR'; layout: LayoutEngine }> = [
  { id: 'system', label: 'System Architecture', hint: 'Subsystems, APIs, storage', icon: <Network className="w-3.5 h-3.5" />, direction: 'TD', layout: 'dagre' },
  { id: 'dataflow', label: 'Data Flow', hint: 'Request → response pipeline', icon: <Workflow className="w-3.5 h-3.5" />, direction: 'LR', layout: 'elk' },
  { id: 'dependencies', label: 'Dependencies', hint: 'File-level import graph parsed from source (cycles in red)', icon: <GitFork className="w-3.5 h-3.5" />, direction: 'LR', layout: 'elk' },
  { id: 'modules', label: 'Module Map', hint: 'File hierarchy breakdown', icon: <FolderTree className="w-3.5 h-3.5" />, direction: 'TD', layout: 'dagre' },
];

type Detail = 'compact' | 'standard' | 'detailed';
const DETAIL_NODES: Record<Detail, { system: number; deps: number }> = {
  compact: { system: 12, deps: 20 },
  standard: { system: 20, deps: 36 },
  detailed: { system: 32, deps: 60 },
};

interface NodeInspectorDrawerProps {
  node: ArchitectureNode | null;
  graph: ArchitectureGraph;
  githubUrl: string | null;
  codeGraph?: CodeGraph;
  onClose: () => void;
  onJump: (nodeId: string) => void;
}

const ConnectionList: React.FC<{
  title: string;
  icon: React.ReactNode;
  empty: string;
  tone: string;
  items: Array<{ id: string; label: string; edgeLabel?: string; evidence?: string }>;
  onJump: (id: string) => void;
}> = ({ title, icon, empty, tone, items, onJump }) => (
  <div>
    <div className="flex items-center gap-1.5 mb-1.5">
      {icon}
      <span className="text-xs font-bold text-zinc-200 uppercase tracking-wider">
        {title} ({items.length})
      </span>
    </div>
    {items.length === 0 ? (
      <p className="text-xs text-zinc-400 italic">{empty}</p>
    ) : (
      <div className="space-y-1.5">
        {items.map((item, i) => (
          <button
            key={`${item.id}-${i}`}
            onClick={() => onJump(item.id)}
            className={`w-full text-left p-2 rounded-lg bg-[#1a1338] border-l-4 ${tone} border-y border-r border-black text-xs flex items-center justify-between gap-2 hover:bg-[#241a4d] transition-colors`}
            title={item.evidence ? `Evidence: import in ${item.evidence}` : 'Focus this component'}
          >
            <span className="font-semibold text-zinc-50 truncate">
              {item.label}
              {item.evidence && <span className="ml-1.5 text-[9px] font-mono font-bold text-emerald-300" aria-label="verified by import">✓ code</span>}
            </span>
            {item.edgeLabel && (
              <span className="font-mono text-[10px] text-purple-200 px-1.5 py-0.5 rounded bg-black/40 border border-purple-500/30 shrink-0">
                {item.edgeLabel}
              </span>
            )}
          </button>
        ))}
      </div>
    )}
  </div>
);

const NodeInspectorDrawer: React.FC<NodeInspectorDrawerProps> = ({ node, graph, githubUrl, codeGraph, onClose, onJump }) => {
  if (!node) return null;

  const labelOf = (id: string) => graph.nodes.find((n) => n.id === id)?.label ?? id;
  const incoming = graph.edges.filter((e) => e.to === node.id).map((e) => ({ id: e.from, label: labelOf(e.from), edgeLabel: e.label, evidence: e.evidencePath ?? undefined }));
  const outgoing = graph.edges.filter((e) => e.from === node.id).map((e) => ({ id: e.to, label: labelOf(e.to), edgeLabel: e.label, evidence: e.evidencePath ?? undefined }));
  // Code facts for the file behind this node (when it was parsed).
  const file = node.path && codeGraph?.files.includes(node.path) ? node.path : null;
  const facts = file && codeGraph
    ? {
        fanIn: codeGraph.in.get(file)?.size ?? 0,
        fanOut: codeGraph.out.get(file)?.size ?? 0,
        externals: codeGraph.externalsByFile.get(file) ?? [],
        cycle: codeGraph.cycleOf.has(file) ? codeGraph.cycles[codeGraph.cycleOf.get(file)!] : null,
        doc: codeGraph.docs.get(file),
        importers: [...(codeGraph.in.get(file) ?? [])].slice(0, 6),
      }
    : null;

  return (
    <div
      className="fixed inset-y-0 right-0 z-[110] w-full max-w-sm bg-[#0d0924] border-l-2 border-black shadow-[-8px_0_0_#000] flex flex-col overflow-hidden text-zinc-100"
      data-node-inspector
    >
      <div className="flex items-center justify-between p-4 border-b-2 border-black bg-[#150f38]">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-3 h-3 rounded-full bg-[hsl(var(--neo-button))] shrink-0 animate-pulse" />
          <span className="font-mono text-xs font-black text-purple-200 uppercase tracking-widest truncate">Component Inspector</span>
        </div>
        <button onClick={onClose} className="p-1.5 rounded-lg border border-white/10 hover:bg-white/10 text-zinc-300 hover:text-white transition-colors" title="Close inspector (Esc)">
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-4 space-y-4 text-sm">
        <div className="space-y-1">
          <h3 className="text-lg font-black text-white leading-tight">{node.label}</h3>
          <div className="flex flex-wrap gap-1.5 pt-1">
            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold border border-black bg-purple-500/25 text-purple-100">{node.type.toUpperCase()}</span>
            {node.subsystem && <span className="px-2 py-0.5 rounded-full text-[10px] font-bold border border-black bg-sky-500/25 text-sky-100">{node.subsystem}</span>}
          </div>
        </div>

        {node.path && (
          <div className="p-3 rounded-lg bg-[#1a1338] border border-black space-y-1.5">
            <div className="text-[10px] font-mono text-zinc-300 uppercase tracking-wider flex items-center gap-1">
              <FileText className="w-3 h-3 text-purple-300" />
              Source Location
            </div>
            <div className="font-mono text-xs text-emerald-300 break-all">{node.path}</div>
          </div>
        )}

        {node.description && (
          <div className="space-y-1">
            <div className="text-[10px] font-mono text-zinc-300 uppercase tracking-wider">Responsibility</div>
            <p className="text-xs text-zinc-100 leading-relaxed bg-black/30 p-2.5 rounded-lg border border-black">{node.description}</p>
          </div>
        )}

        {facts && (
          <div className="space-y-2 p-3 rounded-lg bg-[#10192e] border border-sky-500/30">
            <div className="text-[10px] font-mono text-sky-200 uppercase tracking-wider flex items-center gap-1">
              <ShieldCheck className="w-3 h-3" /> From parsed source code
            </div>
            <div className="grid grid-cols-2 gap-2 text-center">
              <div className="rounded bg-black/40 p-1.5">
                <div className="text-base font-black text-white">{facts.fanIn}</div>
                <div className="text-[9px] uppercase text-zinc-300 font-bold">imported by</div>
              </div>
              <div className="rounded bg-black/40 p-1.5">
                <div className="text-base font-black text-white">{facts.fanOut}</div>
                <div className="text-[9px] uppercase text-zinc-300 font-bold">imports</div>
              </div>
            </div>
            {facts.cycle && (
              <p className="text-[11px] font-bold text-rose-200 bg-rose-950/60 border border-rose-500/50 rounded p-2">
                ⚠ Part of an import cycle with {facts.cycle.length - 1} other file(s): {facts.cycle.filter((f) => f !== file).slice(0, 3).map((f) => f.split('/').pop()).join(', ')}
              </p>
            )}
            {facts.externals.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {facts.externals.slice(0, 12).map((x) => (
                  <code key={x} className="px-1.5 py-0.5 rounded bg-black/50 border border-white/10 text-[10px] text-zinc-100">{x}</code>
                ))}
              </div>
            )}
            {facts.importers.length > 0 && (
              <div className="text-[10px] text-zinc-300">
                <span className="font-bold">Imported by:</span>{' '}
                <span className="font-mono">{facts.importers.map((f) => f.split('/').pop()).join(', ')}{facts.fanIn > facts.importers.length ? ` +${facts.fanIn - facts.importers.length}` : ''}</span>
              </div>
            )}
          </div>
        )}

        <div className="flex items-center gap-3 text-[10px] font-mono text-zinc-300">
          <span className="inline-flex items-center gap-1"><span className="inline-block w-4 h-0.5 bg-sky-400" /> incoming</span>
          <span className="inline-flex items-center gap-1"><span className="inline-block w-4 h-0.5 bg-amber-400" /> outgoing</span>
        </div>

        <ConnectionList
          title="Called by"
          icon={<ArrowRight className="w-3.5 h-3.5 text-sky-400 rotate-180" />}
          empty="No incoming edges (entry point)"
          tone="border-l-sky-400"
          items={incoming}
          onJump={onJump}
        />
        <ConnectionList
          title="Calls"
          icon={<ArrowRight className="w-3.5 h-3.5 text-amber-400" />}
          empty="No outgoing edges (leaf component)"
          tone="border-l-amber-400"
          items={outgoing}
          onJump={onJump}
        />

        {githubUrl && (
          <a
            href={githubUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-center gap-2 w-full py-2.5 rounded-lg border-2 border-black bg-purple-400 hover:bg-purple-300 text-black font-bold text-xs shadow-[2px_2px_0_#000] active:translate-x-0.5 active:translate-y-0.5 transition-all mt-4"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            Open on GitHub
          </a>
        )}
      </div>
    </div>
  );
};

const StageStepper: React.FC<{ status: GenerationStatus }> = ({ status }) => (
  <div className="neo-card p-4 space-y-3 border-2 border-black">
    <div className="flex items-center justify-between">
      <span className="text-xs font-black text-white uppercase tracking-wider flex items-center gap-1.5">
        <Sparkles className={`w-3.5 h-3.5 text-purple-300 ${status.isGenerating ? 'animate-spin' : ''}`} />
        AI Architectural Synthesis Pipeline
      </span>
      <span className="text-[11px] font-mono text-purple-200">Stage {status.stageIndex + 1} of 5</span>
    </div>
    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 pt-1">
      {STAGES.map((stage, i) => {
        const isComplete = i < status.stageIndex || status.currentStage === 'complete';
        const isCurrent = STAGES[status.stageIndex]?.id === stage.id && status.currentStage !== 'complete';
        return (
          <div
            key={stage.id}
            className={`p-2.5 rounded-lg border flex flex-col items-center justify-center gap-1 text-center transition-all ${
              isComplete ? 'border-emerald-500/60 bg-emerald-950/40 text-emerald-200' : isCurrent ? 'border-purple-400 bg-purple-950/60 text-white animate-pulse' : 'border-white/10 bg-white/5 text-zinc-400'
            }`}
          >
            <div className="flex items-center justify-center">
              {isComplete ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : isCurrent ? <Loader2 className="w-3.5 h-3.5 animate-spin text-purple-300" /> : stage.icon}
            </div>
            <span className="text-[10px] font-bold leading-tight truncate w-full">{stage.label}</span>
          </div>
        );
      })}
    </div>
    {status.error && <p className="text-[11px] font-mono text-amber-300">{status.error}</p>}
    {status.logs.length > 0 && (
      <div className="p-2.5 rounded-lg bg-black/60 border border-white/10 font-mono text-[10px] text-zinc-200 space-y-1 max-h-24 overflow-y-auto">
        {status.logs.map((log, idx) => (
          <div key={idx} className="flex items-center gap-1.5">
            <span className="text-purple-300">›</span>
            <span>{log}</span>
          </div>
        ))}
      </div>
    )}
  </div>
);

export interface DiagramTabProps {
  metadata: RepoMetadata;
  graph: ArchitectureGraph;
  tree: RepoTreeItem[];
  isDark?: boolean;
  onRegenerate?: () => void;
  generationStatus?: GenerationStatus;
  geminiKey?: string;
  openAiKey?: string;
  /** Parsed import graph of the analyzed source files. */
  codeGraph?: CodeGraph;
  onDeepScan?: () => void;
  deepScan?: DeepScanState;
}

const TOOLBAR_BTN = 'neo-action-btn !min-h-[36px] !py-1 !px-2.5 text-xs flex items-center gap-1';

export const DiagramTab: React.FC<DiagramTabProps> = ({
  metadata,
  graph,
  tree,
  isDark = true,
  onRegenerate,
  generationStatus,
  geminiKey,
  openAiKey,
  codeGraph,
  onDeepScan,
  deepScan,
}) => {
  const [view, setView] = useState<CodeMapView>('system');
  const [detail, setDetail] = useState<Detail>('standard');
  const [layoutOverride, setLayoutOverride] = useState<LayoutEngine | null>(null);
  const [pendingFocus, setPendingFocus] = useState<string | null>(null);
  const [directionOverride, setDirectionOverride] = useState<'TD' | 'LR' | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [openOnClick, setOpenOnClick] = useState(true);
  const [showSourceCode, setShowSourceCode] = useState(false);
  const [copiedMermaid, setCopiedMermaid] = useState(false);
  const [copiedMarkdown, setCopiedMarkdown] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [showInfo, setShowInfo] = useState(false);
  const [showVideoModal, setShowVideoModal] = useState(false);
  const [zoomingEnabled, setZoomingEnabled] = useState(true);
  const exportMenuRef = useRef<HTMLDivElement>(null);

  const repoKey = `${metadata.fullName}@${refOf(metadata)}`;
  const viewMeta = VIEWS.find((v) => v.id === view)!;
  const direction = directionOverride ?? viewMeta.direction;
  const layout = layoutOverride ?? viewMeta.layout;

  // System graph: a code-derived graph is rebuilt at the chosen detail level; AI graphs are used as-is.
  const systemGraph = useMemo<ArchitectureGraph>(() => {
    if (graph.insights?.source === 'code' && codeGraph) {
      return buildCodeArchitecture(metadata, codeGraph, { maxNodes: DETAIL_NODES[detail].system }) ?? graph;
    }
    return graph;
  }, [graph, codeGraph, metadata, detail]);

  const dependencyGraph = useMemo(
    () => (codeGraph ? buildDependencyGraph(metadata, codeGraph, DETAIL_NODES[detail].deps) : null),
    [codeGraph, metadata, detail]
  );

  // Perspective-specific graph (all derived views keep vertex ids stable for inspection).
  const viewGraph = useMemo<ArchitectureGraph>(() => {
    try {
      if (view === 'dataflow') return buildDataFlowGraph(systemGraph, metadata);
      if (view === 'modules') return buildModuleMapGraph(metadata, tree, systemGraph);
      if (view === 'dependencies' && dependencyGraph) return dependencyGraph;
    } catch (err) {
      console.warn('CodeMap view build failed, using system view:', err);
    }
    return systemGraph;
  }, [view, systemGraph, dependencyGraph, metadata, tree]);
  const dependenciesUnavailable = view === 'dependencies' && !dependencyGraph;

  const baseSource = useMemo(() => withDirection(viewGraph.mermaidSource, direction), [viewGraph, direction]);
  const diagramSource = useMemo(() => withLayout(baseSource, layout), [baseSource, layout]);
  const fallbackSources = useMemo(
    () => [
      ...(layout === 'dagre' ? [] : [baseSource]), // ELK failure → same diagram on the default layout engine
      stripRiskyMermaid(baseSource),
      buildSafeMermaid(viewGraph, direction),
      placeholderMermaid(`${metadata.fullName}: diagram unavailable (see Mermaid source)`),
    ],
    [baseSource, layout, viewGraph, direction, metadata.fullName]
  );

  const nodesByMermaidId = useMemo(() => {
    const map = new Map<string, ArchitectureNode>();
    viewGraph.nodes.forEach((n) => map.set(mermaidNodeId(n.id), n));
    return map;
  }, [viewGraph]);

  const dirPaths = useMemo(() => new Set(tree.filter((t) => t.type === 'tree').map((t) => t.path)), [tree]);
  const urlForNode = useCallback(
    (node: ArchitectureNode | undefined | null) =>
      node?.path ? githubUrlFor(metadata, node.path, dirPaths.has(node.path) || view === 'modules') : null,
    [metadata, dirPaths, view]
  );

  // Reset transient selection when the repository changes (derived during render, no effect).
  const [selectionRepo, setSelectionRepo] = useState(repoKey);
  if (selectionRepo !== repoKey) {
    setSelectionRepo(repoKey);
    setSelectedId(null);
  }

  const changeView = (next: CodeMapView) => {
    setView(next);
    setSelectedId(null);
    setDirectionOverride(null);
    setLayoutOverride(null);
  };

  // Focus a file from the insights panel: select it here, or in the Dependencies view where every central file appears.
  const nodeIdForPath = useCallback(
    (g: ArchitectureGraph, path: string) => g.nodes.find((n) => n.path === path)?.id ?? null,
    []
  );
  const focusPath = (path: string) => {
    const here = nodeIdForPath(viewGraph, path);
    if (here) {
      setSelectedId(mermaidNodeId(here));
      return;
    }
    if (dependencyGraph) {
      changeView('dependencies');
      setPendingFocus(path);
    }
  };
  if (pendingFocus && view === 'dependencies' && viewGraph === dependencyGraph) {
    const id = nodeIdForPath(viewGraph, pendingFocus);
    setPendingFocus(null);
    if (id) setSelectedId(mermaidNodeId(id));
  }
  const showCycles = () => {
    if (!codeGraph?.cycles.length || !dependencyGraph) return;
    changeView('dependencies'); // cycles are drawn as red edges there
    setPendingFocus(codeGraph.cycles[0][0]);
  };

  const selectedNode = selectedId ? nodesByMermaidId.get(selectedId) ?? null : null;

  const matchIds = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    const out = new Set<string>();
    viewGraph.nodes.forEach((n) => {
      const hay = `${n.label} ${n.path ?? ''} ${n.description} ${n.subsystem} ${n.type}`.toLowerCase();
      if (hay.includes(q)) out.add(mermaidNodeId(n.id));
    });
    return out;
  }, [query, viewGraph]);

  const handleNodeClick = useCallback(
    (mermaidId: string) => {
      setSelectedId(mermaidId);
      const node = nodesByMermaidId.get(mermaidId);
      const url = urlForNode(node);
      if (openOnClick && url) window.open(url, '_blank', 'noopener,noreferrer');
    },
    [nodesByMermaidId, urlForNode, openOnClick]
  );

  const jumpTo = (nodeId: string) => setSelectedId(mermaidNodeId(nodeId));

  // Esc closes the inspector.
  useEffect(() => {
    const fn = (e: KeyboardEvent) => e.key === 'Escape' && setSelectedId(null);
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, []);

  const flash = (msg: string) => {
    setExportStatus(msg);
    window.setTimeout(() => setExportStatus(null), 3500);
  };

  const handleCopyMermaid = async () => {
    try {
      await navigator.clipboard.writeText(diagramSource);
      setCopiedMermaid(true);
      setTimeout(() => setCopiedMermaid(false), 2000);
      setShowExportMenu(false);
    } catch {
      flash('Clipboard unavailable');
    }
  };

  const handleCopyReadmeMarkdown = async (kind: 'picture' | 'badge') => {
    const md = kind === 'picture' ? getReadmePictureMarkdown(metadata.fullName) : getReadmeBadgeMarkdown(metadata.fullName);
    try {
      await navigator.clipboard.writeText(md);
      setCopiedMarkdown(true);
      setTimeout(() => setCopiedMarkdown(false), 2000);
      setShowExportMenu(false);
    } catch {
      flash('Clipboard unavailable');
    }
  };

  // Scoped to the diagram canvas so toolbar icon <svg>s inside the viewer are never picked up.
  const liveSvg = () => document.querySelector('[data-mermaid-viewer] [data-diagram-canvas] > svg') as SVGSVGElement | null;
  const fileBase = `${metadata.name}-${view}`;

  const handleExportSvg = async () => {
    setShowExportMenu(false);
    try {
      downloadSvg(await renderExportSvg(diagramSource), `${fileBase}.svg`);
    } catch {
      const svg = liveSvg();
      if (svg) downloadSvg(new XMLSerializer().serializeToString(svg), `${fileBase}.svg`);
      else flash('SVG export failed');
    }
  };

  const handleExportPng = async (scale: number) => {
    setShowExportMenu(false);
    flash(`Rendering ${scale}× PNG…`);
    try {
      const markup = await renderExportSvg(diagramSource);
      await exportSvgMarkupAsPng(markup, { isDark: true, repository: metadata.fullName, scale, filename: `${fileBase}@${scale}x.png` });
      flash(`PNG (${scale}×) downloaded`);
    } catch (err) {
      console.warn('Export render failed; falling back to live canvas SVG:', err);
      const svg = liveSvg();
      try {
        if (!svg) throw new Error('No diagram on canvas');
        await exportMermaidSvgAsPng(svg, true, metadata.fullName);
        flash('PNG downloaded (live canvas)');
      } catch (fallbackErr) {
        console.error('PNG export failed:', fallbackErr);
        flash('PNG export failed — try SVG instead');
      }
    }
  };

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) setShowExportMenu(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const isGenerating = generationStatus?.isGenerating;

  return (
    <div className="studio-dark mx-auto max-w-6xl px-2 sm:px-8 space-y-4 pb-16">
      {/* Result Toolbar */}
      <div className="neo-card p-3 sm:p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <a
            href={`https://github.com/${metadata.fullName}/tree/${encodeURIComponent(refOf(metadata))}`}
            target="_blank"
            rel="noopener noreferrer"
            className="neo-action-btn !min-h-[38px] !py-1 !px-3.5 flex items-center gap-2 font-black text-sm tracking-wide truncate"
            title="Open repository on GitHub"
          >
            <svg className="w-4 h-4 fill-current shrink-0" viewBox="0 0 24 24" aria-hidden="true">
              <path fillRule="evenodd" clipRule="evenodd" d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z" />
            </svg>
            <span className="truncate">{metadata.fullName}</span>
            <ExternalLink className="w-3 h-3 text-purple-300 shrink-0" />
          </a>
          <span className="hidden sm:inline-flex items-center px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-white/5 border border-white/15 text-zinc-200">
            {refOf(metadata)}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={() => setShowVideoModal(true)}
            className="neo-action-btn !min-h-[36px] !py-1 !px-3 !bg-gradient-to-r !from-purple-600 !to-indigo-600 !text-white text-xs font-black flex items-center gap-1.5 hover:brightness-110 active:scale-95 transition-all"
            title="Watch 60-second synchronized animated video"
          >
            <Clapperboard className="w-3.5 h-3.5" />
            <span>Video</span>
          </button>

          <button type="button" onClick={() => setShowInfo(!showInfo)} className={TOOLBAR_BTN} title="View architectural explanation">
            <Info className="w-3.5 h-3.5 text-purple-300" />
            <span>Info</span>
            <ChevronDown className={`w-3 h-3 transition-transform ${showInfo ? 'rotate-180' : ''}`} />
          </button>

          <button
            type="button"
            onClick={() => setZoomingEnabled(!zoomingEnabled)}
            className={`${TOOLBAR_BTN} ${!zoomingEnabled ? 'opacity-70' : ''}`}
            title={zoomingEnabled ? 'Disable scroll-wheel zoom (page scrolls instead)' : 'Enable scroll-wheel zoom'}
          >
            <Scan className="w-3.5 h-3.5 text-sky-300" />
            <span className="hidden sm:inline">{zoomingEnabled ? 'Wheel zoom: on' : 'Wheel zoom: off'}</span>
          </button>

          <button type="button" onClick={() => setDirectionOverride(direction === 'TD' ? 'LR' : 'TD')} className={TOOLBAR_BTN} title="Toggle Top-Down / Left-Right layout">
            <LayoutGrid className="w-3.5 h-3.5" />
            <span className="font-bold">{direction}</span>
          </button>

          <button type="button" onClick={() => setShowSourceCode(!showSourceCode)} className={TOOLBAR_BTN} title="Inspect Mermaid diagram syntax">
            <Code className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Mermaid</span>
          </button>

          {onRegenerate && (
            <button
              type="button"
              onClick={onRegenerate}
              disabled={isGenerating}
              className="neo-action-btn !min-h-[36px] !py-1 !px-3 text-xs font-bold disabled:opacity-50 flex items-center gap-1.5"
              title="Regenerate diagram with Gemini"
            >
              {isGenerating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              <span className="hidden sm:inline">Regenerate</span>
            </button>
          )}

          <div className="relative" ref={exportMenuRef}>
            <button
              type="button"
              onClick={() => setShowExportMenu(!showExportMenu)}
              className="neo-action-btn-primary !min-h-[36px] !py-1 !px-3 text-xs font-black flex items-center gap-1.5"
              title="Export diagram"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export</span>
              <ChevronDown className={`w-3 h-3 transition-transform ${showExportMenu ? 'rotate-180' : ''}`} />
            </button>

            {showExportMenu && (
              <div className="absolute right-0 top-full mt-1.5 w-60 p-1.5 z-40 space-y-1 rounded-lg bg-[#120d31] border-2 border-black shadow-[6px_6px_0_#000]">
                {[2, 4].map((s) => (
                  <button key={s} onClick={() => handleExportPng(s)} className="w-full text-left px-3 py-2 rounded-md text-xs font-bold text-white hover:bg-purple-600/40 flex items-center gap-2 transition-colors">
                    <ImageIcon className="w-3.5 h-3.5 text-sky-300" />
                    <span>Download PNG ({s}× {s === 4 ? 'high-res' : 'standard'})</span>
                  </button>
                ))}
                <button onClick={handleExportSvg} className="w-full text-left px-3 py-2 rounded-md text-xs font-bold text-white hover:bg-purple-600/40 flex items-center gap-2 transition-colors">
                  <Download className="w-3.5 h-3.5 text-emerald-300" />
                  <span>Download SVG (vector)</span>
                </button>
                <button onClick={handleCopyMermaid} className="w-full text-left px-3 py-2 rounded-md text-xs font-bold text-white hover:bg-purple-600/40 flex items-center gap-2 transition-colors">
                  {copiedMermaid ? <Check className="w-3.5 h-3.5 text-emerald-300" /> : <Copy className="w-3.5 h-3.5 text-purple-300" />}
                  <span>{copiedMermaid ? 'Mermaid Copied!' : 'Copy Mermaid Code'}</span>
                </button>
                <div className="border-t border-white/10 my-1" />
                <button onClick={() => handleCopyReadmeMarkdown('picture')} className="w-full text-left px-3 py-2 rounded-md text-xs font-bold text-zinc-100 hover:bg-purple-600/40 flex items-center gap-2 transition-colors">
                  <FileText className="w-3.5 h-3.5 text-amber-300" />
                  <span>{copiedMarkdown ? 'Copied!' : 'README Image Markdown'}</span>
                </button>
                <button onClick={() => handleCopyReadmeMarkdown('badge')} className="w-full text-left px-3 py-2 rounded-md text-xs font-bold text-zinc-100 hover:bg-purple-600/40 flex items-center gap-2 transition-colors">
                  <CheckCircle2 className="w-3.5 h-3.5 text-purple-300" />
                  <span>README Badge Markdown</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Perspective switcher + node search */}
      <div className="neo-card p-3 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Diagram perspective">
          {VIEWS.map((v) => (
            <button
              key={v.id}
              role="tab"
              aria-selected={view === v.id}
              onClick={() => changeView(v.id)}
              title={v.hint}
              className={`h-9 px-3 rounded-md border-2 border-black text-xs font-bold flex items-center gap-1.5 transition-all ${
                view === v.id ? 'bg-purple-400 text-black shadow-[2px_2px_0_#000]' : 'bg-[#1a1338] text-zinc-100 hover:bg-[#241a4d]'
              }`}
            >
              {v.icon}
              {v.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <div className="relative flex-1 lg:w-72">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-400" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && matchIds && matchIds.size > 0) setSelectedId([...matchIds][0]);
                if (e.key === 'Escape') setQuery('');
              }}
              placeholder="Search nodes (label, path, type)…"
              aria-label="Search diagram nodes"
              className="w-full h-9 pl-8 pr-16 rounded-md border-2 border-black bg-[#0c0917] text-xs font-medium text-white placeholder-zinc-400 focus:outline-none focus:ring-2 focus:ring-purple-400"
            />
            {matchIds && (
              <span className={`absolute right-2 top-1/2 -translate-y-1/2 text-[10px] font-mono font-bold ${matchIds.size ? 'text-emerald-300' : 'text-rose-300'}`}>
                {matchIds.size} match{matchIds.size === 1 ? '' : 'es'}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => setOpenOnClick((v) => !v)}
            title="Open the node's file on GitHub in a new tab when clicked"
            className={`h-9 px-2.5 rounded-md border-2 border-black text-[11px] font-bold flex items-center gap-1 whitespace-nowrap ${
              openOnClick ? 'bg-emerald-400 text-black' : 'bg-[#1a1338] text-zinc-200'
            }`}
          >
            <SquareArrowOutUpRight className="w-3.5 h-3.5" />
            GitHub on click
          </button>
          {selectedId && (
            <button type="button" onClick={() => setSelectedId(null)} className="h-9 px-2.5 rounded-md border-2 border-black bg-amber-300 text-black text-[11px] font-bold flex items-center gap-1" title="Clear focus">
              <Crosshair className="w-3.5 h-3.5" />
              Clear
            </button>
          )}
        </div>
      </div>

      {/* Detail level + layout engine */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-1">
        <div className="flex items-center gap-1.5" role="radiogroup" aria-label="Detail level">
          <Gauge className="w-3.5 h-3.5 text-purple-300" />
          <span className="text-[11px] font-black uppercase tracking-wider text-zinc-200 mr-1">Detail</span>
          {(['compact', 'standard', 'detailed'] as Detail[]).map((d) => (
            <button
              key={d}
              role="radio"
              aria-checked={detail === d}
              onClick={() => setDetail(d)}
              disabled={view !== 'dependencies' && graph.insights?.source !== 'code'}
              title={
                view !== 'dependencies' && graph.insights?.source !== 'code'
                  ? 'Detail applies to code-built diagrams and the Dependencies view (AI diagrams have a fixed size)'
                  : `${view === 'dependencies' ? DETAIL_NODES[d].deps : DETAIL_NODES[d].system} components`
              }
              className={`h-7 px-2.5 rounded-md border-2 border-black text-[11px] font-bold capitalize disabled:opacity-40 ${
                detail === d ? 'bg-purple-400 text-black' : 'bg-[#1a1338] text-zinc-100 hover:bg-[#241a4d]'
              }`}
            >
              {d}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1.5" role="radiogroup" aria-label="Layout engine">
          <Shuffle className="w-3.5 h-3.5 text-purple-300" />
          <span className="text-[11px] font-black uppercase tracking-wider text-zinc-200 mr-1">Layout</span>
          {([
            ['elk', 'ELK (compact)', 'Layered layout with merged edge routes — most compact and readable for dense graphs'],
            ['dagre', 'Dagre (classic)', 'Mermaid default layout'],
          ] as const).map(([id, label, hint]) => (
            <button
              key={id}
              role="radio"
              aria-checked={layout === id}
              onClick={() => setLayoutOverride(id)}
              title={hint}
              className={`h-7 px-2.5 rounded-md border-2 border-black text-[11px] font-bold ${
                layout === id ? 'bg-purple-400 text-black' : 'bg-[#1a1338] text-zinc-100 hover:bg-[#241a4d]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-3 text-[10px] font-mono text-zinc-300 ml-auto" aria-label="Edge legend">
          <span className="inline-flex items-center gap-1"><span className="inline-block w-5 h-[3px] bg-purple-300" />import</span>
          <span className="inline-flex items-center gap-1"><span className="inline-block w-5 h-[5px] bg-purple-300" />heavy (×3+)</span>
          <span className="inline-flex items-center gap-1"><span className="inline-block w-5 border-t-2 border-dashed border-purple-300" />external / optional</span>
          <span className="inline-flex items-center gap-1"><span className="inline-block w-5 border-t-2 border-dashed border-rose-400" />cycle</span>
        </div>
      </div>

      <CodeMapInsights
        insights={viewGraph.insights ?? graph.insights}
        onFocusPath={focusPath}
        onShowCycles={showCycles}
        onDeepScan={onDeepScan}
        deepScan={deepScan}
      />

      {dependenciesUnavailable && (
        <div role="status" className="rounded-md border-2 border-black bg-amber-300 px-3 py-2 text-xs font-bold text-black">
          Not enough resolvable imports were parsed to draw a dependency graph{onDeepScan ? ' — try Deep scan' : ''}. Showing the system view instead.
        </div>
      )}

      {exportStatus && (
        <div role="status" className="rounded-md border-2 border-black bg-purple-400 px-3 py-1.5 text-xs font-bold text-black shadow-[2px_2px_0_#000] w-fit">
          {exportStatus}
        </div>
      )}

      {generationStatus && (isGenerating || generationStatus.error) && <StageStepper status={generationStatus} />}

      {showInfo && (
        <div className="neo-card p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-white/10 pb-3">
            <span className="text-sm font-black text-white flex items-center gap-2">
              <Info className="w-4 h-4 text-purple-300" />
              {viewMeta.label} — Analysis
            </span>
            <span className="text-[11px] font-mono text-emerald-300 flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5" />
              Paths validated against repo tree
            </span>
          </div>
          <p className="text-sm text-zinc-100 leading-relaxed font-medium bg-black/30 p-3 rounded-lg border border-black">
            {viewGraph.summary || `${metadata.fullName} architectural map.`}
          </p>
          {viewGraph.subsystems.length > 0 && (
            <div className="space-y-1.5">
              <span className="text-[11px] font-mono font-bold text-zinc-300 uppercase tracking-wider">
                Groups ({viewGraph.subsystems.length})
              </span>
              <div className="flex flex-wrap gap-2">
                {viewGraph.subsystems.map((s) => (
                  <span
                    key={s.id}
                    className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold border shadow-sm text-zinc-50"
                    style={{ background: `${s.color}33`, borderColor: s.color }}
                  >
                    <span className="w-2 h-2 rounded-full" style={{ background: s.color }} />
                    {s.name} ({s.nodeIds.length})
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {showSourceCode && (
        <div className="neo-card overflow-hidden !p-0">
          <div className="flex items-center justify-between p-3 border-b-2 border-black bg-[#150f38]">
            <span className="text-xs font-bold text-zinc-100 flex items-center gap-1.5">
              <Code className="w-3.5 h-3.5 text-purple-300" />
              Mermaid Source — {viewMeta.label}
            </span>
            <button onClick={handleCopyMermaid} className="flex items-center gap-1.5 px-3 py-1 rounded-md border border-black bg-purple-600 text-xs font-bold text-white hover:bg-purple-500 transition-colors">
              {copiedMermaid ? <Check className="w-3 h-3 text-emerald-300" /> : <Copy className="w-3 h-3" />}
              {copiedMermaid ? 'Copied!' : 'Copy Code'}
            </button>
          </div>
          <pre className="text-[11px] font-mono text-emerald-300 bg-[#0c0920] p-4 overflow-x-auto max-h-72 leading-relaxed">{diagramSource}</pre>
        </div>
      )}

      {/* Main Interactive Diagram Canvas */}
      <div className="relative">
        <div data-mermaid-viewer>
          <MermaidViewer
            mermaidCode={diagramSource}
            fallbackSources={fallbackSources}
            viewKey={`${repoKey}::${view}::${detail}::${layout}`}
            isDark={isDark}
            zoomEnabled={zoomingEnabled}
            onNodeClick={handleNodeClick}
            focusNodeId={selectedId}
            matchNodeIds={selectedId ? null : matchIds}
          />
        </div>

        {!selectedNode && (
          <div className="absolute bottom-5 left-1/2 -translate-x-1/2 pointer-events-none">
            <div className="flex items-center gap-2 px-3.5 py-1.5 rounded-full border border-purple-500/40 bg-black/80 backdrop-blur text-[11px] text-purple-100 font-semibold shadow-lg whitespace-nowrap">
              <Eye className="w-3.5 h-3.5 text-purple-300" />
              Click a node to trace its edges{openOnClick ? ' & open it on GitHub' : ''}
            </div>
          </div>
        )}

        <NodeInspectorDrawer
          node={selectedNode}
          graph={viewGraph}
          codeGraph={codeGraph}
          githubUrl={urlForNode(selectedNode)}
          onClose={() => setSelectedId(null)}
          onJump={jumpTo}
        />
      </div>

      <div className="grid grid-cols-3 gap-3">
        {[
          { label: 'Components', value: viewGraph.nodes.length, icon: <Box className="w-3.5 h-3.5" /> },
          { label: 'Relationships', value: viewGraph.edges.length, icon: <ArrowRight className="w-3.5 h-3.5" /> },
          { label: view === 'dataflow' ? 'Stages' : view === 'modules' ? 'Modules' : 'Subsystems', value: viewGraph.subsystems.length, icon: <Layers className="w-3.5 h-3.5" /> },
        ].map(({ label, value, icon }) => (
          <div key={label} className="neo-card p-3.5 text-center">
            <div className="flex items-center justify-center gap-1 text-purple-300 mb-1">{icon}</div>
            <div className="text-2xl font-black text-white">{value}</div>
            <div className="text-[10px] text-zinc-300 font-bold uppercase tracking-wider">{label}</div>
          </div>
        ))}
      </div>

      <ExplainerVideoModal
        isOpen={showVideoModal}
        onClose={() => setShowVideoModal(false)}
        metadata={metadata}
        graph={graph}
        isDark={isDark}
        geminiKey={geminiKey}
        openAiKey={openAiKey}
      />
    </div>
  );
};
