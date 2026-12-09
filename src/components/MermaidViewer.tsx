import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Copy, Check, Maximize2, Minimize2, MousePointer, Hand, AlertCircle, Minus, Plus, ScanSearch, RotateCcw, ShieldAlert,
} from 'lucide-react';
import { renderMermaidChain } from '../services/mermaidRender';

export interface MermaidViewerProps {
  mermaidCode: string;
  /** Alternative sources tried in order when `mermaidCode` fails to parse/render. */
  fallbackSources?: string[];
  /** Identity of the diagram (repo + view). View resets & auto-fits only when this changes. */
  viewKey?: string;
  isDark?: boolean;
  zoomEnabled?: boolean;
  /** Called with the Mermaid vertex id (e.g. `node_api_router`). */
  onNodeClick?: (mermaidNodeId: string) => void;
  /** Mermaid vertex id to focus: its incoming/outgoing edges are highlighted, the rest dimmed. */
  focusNodeId?: string | null;
  /** Search matches (Mermaid vertex ids). `null` = search inactive. */
  matchNodeIds?: Set<string> | null;
  /** Preview mode: canvas only (no ribbon/toolbar/shortcuts), fills its parent, auto-fits. */
  compact?: boolean;
}

interface ViewState {
  scale: number;
  x: number;
  y: number;
}

const MIN_SCALE = 0.15;
const MAX_SCALE = 4;
const DRAG_THRESHOLD = 5;
const clampScale = (s: number) => Math.min(Math.max(s, MIN_SCALE), MAX_SCALE);

/** Extract [from, to] Mermaid vertex ids from an edge `data-id` like `L_node_a_node_b_0`. */
function parseEdgeEndpoints(edgeEl: Element, nodeIds: Set<string>): [string, string] | null {
  // Older Mermaid versions: classes LS-<from> LE-<to>
  const cls = edgeEl.getAttribute('class') || '';
  const ls = cls.match(/\bLS-(\S+)/)?.[1];
  const le = cls.match(/\bLE-(\S+)/)?.[1];
  if (ls && le && nodeIds.has(ls) && nodeIds.has(le)) return [ls, le];

  const raw = edgeEl.getAttribute('data-id') || edgeEl.id || '';
  const body = raw.replace(/^.*?\bL[_-]/, '').replace(/[_-]\d+$/, '');
  for (const from of nodeIds) {
    if (body.startsWith(`${from}_`)) {
      const to = body.slice(from.length + 1);
      if (nodeIds.has(to)) return [from, to];
    }
  }
  return null;
}

function vertexIdOf(el: Element): string {
  const dataId = el.getAttribute('data-id');
  if (dataId) return dataId;
  return el.id.match(/flowchart-(.+)-\d+$/)?.[1] ?? el.id;
}

export const MermaidViewer: React.FC<MermaidViewerProps> = ({
  mermaidCode,
  fallbackSources = [],
  viewKey = '',
  zoomEnabled = true,
  onNodeClick,
  focusNodeId = null,
  matchNodeIds = null,
  compact = false,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const svgWrapperRef = useRef<HTMLDivElement>(null);

  const [view, setView] = useState<ViewState>({ scale: 0.85, x: 0, y: 0 });
  const viewRef = useRef(view);
  viewRef.current = view;

  const [isDragging, setIsDragging] = useState(false);
  const dragRef = useRef<{ startX: number; startY: number; originX: number; originY: number; moved: boolean } | null>(null);
  const suppressClickRef = useRef(false);

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [panMode, setPanMode] = useState(true);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [svgHtml, setSvgHtml] = useState<string>('');
  const [isRendering, setIsRendering] = useState(false);
  const [renderLevel, setRenderLevel] = useState(0);
  const [renderErrors, setRenderErrors] = useState<string[]>([]);

  const renderSeqRef = useRef(0);
  const lastViewKeyRef = useRef<string | null>(null);
  const pendingFitRef = useRef(true);

  // A new repository / perspective → fit once the next render lands.
  if (lastViewKeyRef.current !== viewKey) {
    lastViewKeyRef.current = viewKey;
    pendingFitRef.current = true;
  }

  /* ---------------- Rendering with stale-guard + fallback ladder ---------------- */
  const fallbackKey = fallbackSources.join('\u0000');
  useEffect(() => {
    if (!mermaidCode) return;
    const seq = ++renderSeqRef.current;
    setIsRendering(true);
    setError(null);

    renderMermaidChain([mermaidCode, ...fallbackSources])
      .then(({ svg, level, errors }) => {
        if (seq !== renderSeqRef.current) return; // a newer diagram superseded this one
        setSvgHtml(svg);
        setRenderLevel(level);
        setRenderErrors(errors);
      })
      .catch((err: Error) => {
        if (seq !== renderSeqRef.current) return;
        console.error('Mermaid render failed at every fallback level:', err);
        setError(err.message || 'Failed to render diagram.');
      })
      .finally(() => {
        if (seq === renderSeqRef.current) setIsRendering(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mermaidCode, fallbackKey]);

  /* ---------------- Fit / reset ---------------- */
  const computeFit = useCallback((): ViewState | null => {
    const container = containerRef.current;
    const svgEl = svgWrapperRef.current?.querySelector('svg');
    if (!container || !svgEl) return null;
    const vb = svgEl.viewBox?.baseVal;
    const w = vb && vb.width > 0 ? vb.width : svgEl.getBoundingClientRect().width / viewRef.current.scale;
    const h = vb && vb.height > 0 ? vb.height : svgEl.getBoundingClientRect().height / viewRef.current.scale;
    if (!w || !h) return null;
    const rect = container.getBoundingClientRect();
    const pad = 56;
    const fit = Math.min((rect.width - pad) / w, (rect.height - pad) / h, 1.25);
    return { scale: clampScale(fit), x: 0, y: 0 };
  }, []);

  const handleFit = useCallback(() => {
    const next = computeFit();
    if (next) setView(next);
  }, [computeFit]);

  const handleReset = () => setView({ scale: 1, x: 0, y: 0 });

  // Normalize injected SVG sizing, then auto-fit if this is a new diagram identity.
  useLayoutEffect(() => {
    const svgEl = svgWrapperRef.current?.querySelector('svg');
    if (!svgEl) return;
    const vb = svgEl.viewBox?.baseVal;
    if (vb && vb.width > 0 && vb.height > 0) {
      svgEl.style.maxWidth = 'none';
      svgEl.style.width = `${vb.width}px`;
      svgEl.style.height = `${vb.height}px`;
    }
    if (pendingFitRef.current) {
      pendingFitRef.current = false;
      const next = computeFit();
      if (next) setView(next);
    }
  }, [svgHtml, computeFit]);

  /* ---------------- Wheel zoom (non-passive, cursor-anchored) ---------------- */
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!zoomEnabled || compact) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left - rect.width / 2;
      const py = e.clientY - rect.top - rect.height / 2;
      const prev = viewRef.current;
      const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018));
      const scale = clampScale(prev.scale * factor);
      const k = scale / prev.scale;
      setView({ scale, x: px - (px - prev.x) * k, y: py - (py - prev.y) * k });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomEnabled, compact]);

  const zoomBy = (factor: number) =>
    setView((v) => {
      const scale = clampScale(v.scale * factor);
      const k = scale / v.scale;
      return { scale, x: v.x * k, y: v.y * k };
    });

  /* ---------------- Drag to pan ---------------- */
  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    suppressClickRef.current = false;
    dragRef.current = { startX: e.clientX, startY: e.clientY, originX: view.x, originY: view.y, moved: false };
    if (panMode) setIsDragging(true);
  };
  const handleMouseMove = (e: React.MouseEvent) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD) d.moved = true;
    if (panMode && d.moved) setView((v) => ({ ...v, x: d.originX + dx, y: d.originY + dy }));
  };
  const endDrag = () => {
    if (dragRef.current?.moved) suppressClickRef.current = true;
    dragRef.current = null;
    setIsDragging(false);
  };

  /* ---------------- Node clicks (delegated) ---------------- */
  const handleCanvasClick = (e: React.MouseEvent) => {
    const nodeEl = (e.target as Element).closest?.('g.node');
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      if (nodeEl) e.preventDefault(); // block Mermaid's link navigation after a drag
      return;
    }
    if (!nodeEl) return;
    // Mermaid wraps linked nodes in <a>; we open links ourselves (new tab) instead of navigating away.
    e.preventDefault();
    e.stopPropagation();
    onNodeClick?.(vertexIdOf(nodeEl));
    nodeEl.classList.add('clicked-node');
    window.setTimeout(() => nodeEl.classList.remove('clicked-node'), 400);
  };

  /* ---------------- Highlighting: focus edges / search matches ---------------- */
  const matchKey = matchNodeIds ? [...matchNodeIds].sort().join('|') : null;
  useLayoutEffect(() => {
    const root = svgWrapperRef.current;
    if (!root || !svgHtml) return;
    const CLASSES = ['cm-dim', 'cm-focus', 'cm-neighbor', 'cm-match', 'cm-edge-in', 'cm-edge-out'];
    root.querySelectorAll(CLASSES.map((c) => `.${c}`).join(',')).forEach((el) => el.classList.remove(...CLASSES));
    root.classList.toggle('cm-has-focus', Boolean(focusNodeId) || matchNodeIds !== null);

    const nodeEls = new Map<string, Element>();
    root.querySelectorAll('g.node').forEach((n) => nodeEls.set(vertexIdOf(n), n));
    const nodeIds = new Set(nodeEls.keys());

    const edgeEls = Array.from(root.querySelectorAll('path[data-edge="true"], path.flowchart-link'));
    const edgeInfo = edgeEls.map((el) => ({ el, ends: parseEdgeEndpoints(el, nodeIds), id: el.getAttribute('data-id') }));
    const labelsById = new Map<string, Element>();
    root.querySelectorAll('g.edgeLabel').forEach((g) => {
      const id = g.querySelector('[data-id]')?.getAttribute('data-id');
      if (id) labelsById.set(id, g);
    });
    const mark = (edge: (typeof edgeInfo)[number], cls: string) => {
      edge.el.classList.add(cls);
      if (edge.id) labelsById.get(edge.id)?.classList.add(cls);
    };

    if (focusNodeId && nodeIds.has(focusNodeId)) {
      const neighbors = new Set<string>();
      for (const edge of edgeInfo) {
        if (!edge.ends) {
          mark(edge, 'cm-dim');
          continue;
        }
        const [from, to] = edge.ends;
        if (from === focusNodeId) {
          mark(edge, 'cm-edge-out');
          neighbors.add(to);
        } else if (to === focusNodeId) {
          mark(edge, 'cm-edge-in');
          neighbors.add(from);
        } else {
          mark(edge, 'cm-dim');
        }
      }
      nodeEls.forEach((el, id) => {
        el.classList.add(id === focusNodeId ? 'cm-focus' : neighbors.has(id) ? 'cm-neighbor' : 'cm-dim');
      });
    } else if (matchNodeIds) {
      nodeEls.forEach((el, id) => el.classList.add(matchNodeIds.has(id) ? 'cm-match' : 'cm-dim'));
      for (const edge of edgeInfo) {
        const keep = edge.ends && matchNodeIds.has(edge.ends[0]) && matchNodeIds.has(edge.ends[1]);
        if (!keep) mark(edge, 'cm-dim');
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [svgHtml, focusNodeId, matchKey]);

  /* ---------------- Keyboard: F fullscreen, Esc exit, 0 fit ---------------- */
  useEffect(() => {
    if (compact) return; // previews must not react to global shortcuts
    const fn = (e: KeyboardEvent) => {
      const tag = (document.activeElement?.tagName || '').toLowerCase();
      const typing = tag === 'input' || tag === 'textarea' || (document.activeElement as HTMLElement | null)?.isContentEditable;
      if (e.key === 'Escape' && isFullscreen) setIsFullscreen(false);
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'f' || e.key === 'F') setIsFullscreen((p) => !p);
      if (e.key === '0') handleFit();
    };
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, [isFullscreen, handleFit, compact]);

  // Re-fit after entering/leaving fullscreen (container size changes).
  useEffect(() => {
    const t = window.setTimeout(handleFit, 60);
    return () => window.clearTimeout(t);
  }, [isFullscreen, handleFit]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(mermaidCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // clipboard unavailable
    }
  };

  const retry = () => {
    setError(null);
    setSvgHtml('');
    renderSeqRef.current++;
    const seq = renderSeqRef.current;
    setIsRendering(true);
    renderMermaidChain([mermaidCode, ...fallbackSources])
      .then(({ svg, level, errors }) => {
        if (seq !== renderSeqRef.current) return;
        setSvgHtml(svg);
        setRenderLevel(level);
        setRenderErrors(errors);
      })
      .catch((err: Error) => seq === renderSeqRef.current && setError(err.message))
      .finally(() => seq === renderSeqRef.current && setIsRendering(false));
  };

  return (
    <div
      className={`relative w-full border-2 border-black overflow-hidden flex flex-col transition-all duration-300 ${
        compact
          ? 'h-full border-none rounded-none'
          : isFullscreen
          ? 'fixed inset-0 z-[100] w-screen h-screen rounded-none border-none'
          : 'rounded-xl h-[620px]'
      }`}
      style={{ background: '#070512', boxShadow: compact ? 'none' : '4px 4px 0 #000' }}
    >
      {/* Top Header / Mode Ribbon */}
      <div className={`${compact ? 'hidden' : 'flex'} border-b-2 border-black px-3.5 py-2.5 items-center justify-between gap-3 z-20 shrink-0 bg-[#0e0a24]`}>
        <div className="flex items-center gap-1.5">
          <div className="flex items-center bg-[#150f38] border border-[#302166] rounded-md overflow-hidden">
            <button
              onClick={() => setPanMode(true)}
              title="Pan / Navigation mode"
              className={`p-1.5 sm:px-2.5 sm:py-1.5 text-xs font-bold flex items-center gap-1.5 transition-colors ${
                panMode ? 'bg-purple-600 text-white shadow-sm' : 'text-zinc-300 hover:text-white'
              }`}
            >
              <Hand className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Pan</span>
            </button>
            <button
              onClick={() => setPanMode(false)}
              title="Select / Inspect mode"
              className={`p-1.5 sm:px-2.5 sm:py-1.5 text-xs font-bold flex items-center gap-1.5 transition-colors ${
                !panMode ? 'bg-purple-600 text-white shadow-sm' : 'text-zinc-300 hover:text-white'
              }`}
            >
              <MousePointer className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Inspect</span>
            </button>
          </div>

          <div className="hidden md:flex items-center text-[10px] font-mono text-zinc-400 pl-2">
            <span>{zoomEnabled ? 'Scroll to zoom • ' : ''}Drag to pan • Click node to inspect • 0 = fit</span>
          </div>
          {renderLevel > 0 && (
            <span
              title={`Original diagram failed to render; showing simplified fallback (level ${renderLevel}).\n${renderErrors.join('\n')}`}
              className="ml-1 inline-flex items-center gap-1 rounded border border-amber-500/60 bg-amber-950/60 px-1.5 py-0.5 text-[10px] font-bold text-amber-300"
            >
              <ShieldAlert className="w-3 h-3" />
              Safe mode L{renderLevel}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            onClick={handleCopy}
            title="Copy Mermaid source"
            className="p-1.5 sm:px-2.5 sm:py-1.5 rounded-md bg-[#150f38] border border-[#302166] text-xs font-bold text-zinc-200 hover:text-white transition-colors flex items-center gap-1"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            <span className="hidden sm:inline">{copied ? 'Copied' : 'Copy'}</span>
          </button>
          <button
            onClick={() => setIsFullscreen((p) => !p)}
            title="Toggle fullscreen (F)"
            className="p-1.5 sm:px-2.5 sm:py-1.5 rounded-md bg-[#150f38] border border-[#302166] text-xs font-bold text-zinc-200 hover:text-white transition-colors flex items-center gap-1"
          >
            {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
            <span className="hidden sm:inline">{isFullscreen ? 'Exit' : 'Full'}</span>
          </button>
        </div>
      </div>

      {/* Main Canvas Viewport */}
      <div
        ref={containerRef}
        className={`mermaid-container flex-1 relative overflow-hidden select-none ${
          panMode ? (isDragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-default'
        }`}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={endDrag}
        onMouseLeave={endDrag}
        onClickCapture={handleCanvasClick}
      >
        {/* Floating PanZoom Toolbar */}
        <div className={`pointer-events-none absolute top-3.5 right-3.5 z-20 items-center gap-2 ${compact ? 'hidden' : 'flex'}`} onMouseDown={(e) => e.stopPropagation()}>
          <div className="pointer-events-auto flex items-center overflow-hidden rounded-full border border-black/30 bg-[#120d31]/90 shadow-[0_10px_30px_rgba(0,0,0,0.5)] ring-1 ring-white/10 backdrop-blur-md">
            <button type="button" aria-label="Zoom out" onClick={() => zoomBy(1 / 1.2)} className="flex h-9 w-9 items-center justify-center text-zinc-100 hover:bg-white/10 active:scale-95 transition-all">
              <Minus size={15} />
            </button>
            <div className="min-w-14 border-x border-white/10 px-2.5 text-center text-[11px] font-mono font-bold tracking-wider text-purple-200">
              {Math.round(view.scale * 100)}%
            </div>
            <button type="button" aria-label="Zoom in" onClick={() => zoomBy(1.2)} className="flex h-9 w-9 items-center justify-center text-zinc-100 hover:bg-white/10 active:scale-95 transition-all">
              <Plus size={15} />
            </button>
          </div>
          <button
            type="button"
            onClick={handleFit}
            title="Fit diagram to screen (0)"
            className="pointer-events-auto inline-flex h-9 items-center gap-1.5 rounded-full border border-black/30 bg-[#120d31]/90 px-3 text-[11px] font-bold tracking-wider text-purple-100 uppercase shadow-[0_10px_30px_rgba(0,0,0,0.5)] ring-1 ring-white/10 backdrop-blur-md hover:bg-[#1a1442] active:scale-95 transition-all"
          >
            <ScanSearch size={14} />
            Fit
          </button>
          <button
            type="button"
            onClick={handleReset}
            title="Reset view to 100%"
            aria-label="Reset view"
            className="pointer-events-auto inline-flex h-9 w-9 items-center justify-center rounded-full border border-black/30 bg-[#120d31]/90 text-purple-100 shadow-[0_10px_30px_rgba(0,0,0,0.5)] ring-1 ring-white/10 backdrop-blur-md hover:bg-[#1a1442] active:scale-95 transition-all"
          >
            <RotateCcw size={14} />
          </button>
        </div>

        {isRendering && !svgHtml && (
          <div className="absolute inset-0 flex items-center justify-center z-10 bg-[#070512]/80 backdrop-blur-sm">
            <div className="flex flex-col items-center gap-3">
              <div className="w-8 h-8 border-2 border-purple-500 border-t-transparent rounded-full animate-spin" />
              <p className="text-xs text-purple-200 font-mono tracking-wide">Compiling Mermaid vectors...</p>
            </div>
          </div>
        )}
        {isRendering && svgHtml && (
          <div className="absolute bottom-3 left-3 z-20 flex items-center gap-2 rounded-full border border-purple-500/40 bg-black/70 px-3 py-1 text-[10px] font-mono text-purple-200">
            <div className="w-3 h-3 border-2 border-purple-400 border-t-transparent rounded-full animate-spin" />
            Updating diagram…
          </div>
        )}

        {error && !isRendering && (
          <div className="absolute inset-0 flex items-center justify-center z-10 p-6">
            <div className="p-6 rounded-xl bg-[#1a0e1c] border-2 border-rose-500/60 max-w-md text-center space-y-3 shadow-[4px_4px_0_#000]">
              <AlertCircle className="w-8 h-8 text-rose-400 mx-auto" />
              <p className="text-sm text-rose-100 font-bold">Diagram could not be rendered</p>
              <p className="text-xs text-rose-200/80 font-mono break-words">{error}</p>
              <button onClick={retry} className="px-3 py-1.5 rounded bg-rose-900 text-rose-100 text-xs font-bold border border-rose-700 hover:bg-rose-800">
                Retry render
              </button>
            </div>
          </div>
        )}

        {svgHtml && !error && (
          <div
            ref={svgWrapperRef}
            data-diagram-canvas
            style={{
              transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
              transformOrigin: 'center center',
              transition: isDragging ? 'none' : 'transform 70ms ease-out',
            }}
            className="absolute inset-0 flex items-center justify-center select-none"
            dangerouslySetInnerHTML={{ __html: svgHtml }}
          />
        )}
      </div>

      {isFullscreen && (
        <div className="absolute top-16 left-1/2 -translate-x-1/2 px-4 py-1.5 rounded-full border border-purple-500/40 bg-black/75 backdrop-blur text-xs text-purple-100 font-medium pointer-events-none shadow-xl">
          Press <kbd className="font-mono bg-purple-900/60 px-1.5 py-0.5 rounded text-white border border-purple-500/40">F</kbd> or{' '}
          <kbd className="font-mono bg-purple-900/60 px-1.5 py-0.5 rounded text-white border border-purple-500/40">Esc</kbd> to exit fullscreen
        </div>
      )}
    </div>
  );
};
