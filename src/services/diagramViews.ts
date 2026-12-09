import { refOf } from '../types';
import type {
  ArchitectureEdge,
  ArchitectureGraph,
  ArchitectureNode,
  ArchitectureSubsystem,
  RepoMetadata,
  RepoTreeItem,
} from '../types';
import {
  compileDiagramGraph,
  escapeMermaidText,
  mermaidNodeId,
} from './diagramEngine';
import type { DiagramGraphEdge, DiagramGraphNode, DiagramGraphSchema } from './diagramEngine';

const SUBSYSTEM_PALETTE = ['#3b82f6', '#f59e0b', '#10b981', '#f43f5e', '#6366f1', '#14b8a6'];

const TYPE_STAGE_LABEL: Record<ArchitectureNode['type'], string> = {
  external: 'Ingress',
  ui: 'Interface',
  api: 'API & Routing',
  service: 'Processing',
  worker: 'Async Workers',
  data: 'Persistence',
  config: 'Configuration',
};

function shapeForType(type: string): DiagramGraphNode['shape'] {
  if (type === 'external') return 'circle';
  if (type === 'data') return 'database';
  if (type === 'worker') return 'queue';
  return 'box';
}

function repoParts(meta: RepoMetadata) {
  const [username = meta.owner, repo = meta.name] = meta.fullName.split('/');
  return { username, repo, branch: refOf(meta) };
}

/** Swap the flowchart direction header (`flowchart TD|LR|...`). */
export function withDirection(source: string, direction: 'TD' | 'LR'): string {
  return source.replace(/^(\s*(?:%%.*\n\s*)*)(flowchart|graph)\s+(TD|TB|LR|RL|BT)\b/m, `$1$2 ${direction}`);
}

/* ------------------------------------------------------------------ */
/* Data-flow / pipeline perspective                                     */
/* ------------------------------------------------------------------ */

/**
 * Re-layers the architecture graph as a left-to-right pipeline: BFS from entry points
 * (external actors / zero in-degree nodes) assigns each component a stage, edges are
 * numbered in traversal order, and back-edges are drawn dashed as responses/callbacks.
 */
export function buildDataFlowGraph(graph: ArchitectureGraph, meta: RepoMetadata): ArchitectureGraph {
  const ids = new Set(graph.nodes.map((n) => n.id));
  const edges = graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to);
  const indeg = new Map<string, number>();
  const outdeg = new Map<string, number>();
  for (const e of edges) {
    indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
    outdeg.set(e.from, (outdeg.get(e.from) ?? 0) + 1);
  }

  let sources = graph.nodes.filter(
    (n) => (n.type === 'external' && (outdeg.get(n.id) ?? 0) > 0) || ((indeg.get(n.id) ?? 0) === 0 && (outdeg.get(n.id) ?? 0) > 0)
  );
  if (sources.length === 0 && graph.nodes.length > 0) {
    sources = [[...graph.nodes].sort((a, b) => (outdeg.get(b.id) ?? 0) - (outdeg.get(a.id) ?? 0))[0]];
  }

  // BFS stage assignment
  const depth = new Map<string, number>();
  const queue: string[] = [];
  for (const s of sources) {
    depth.set(s.id, 0);
    queue.push(s.id);
  }
  const order: ArchitectureEdge[] = [];
  const seenEdges = new Set<ArchitectureEdge>();
  while (queue.length) {
    const id = queue.shift()!;
    for (const e of edges) {
      if (e.from !== id || seenEdges.has(e)) continue;
      seenEdges.add(e);
      order.push(e);
      if (!depth.has(e.to)) {
        depth.set(e.to, (depth.get(id) ?? 0) + 1);
        queue.push(e.to);
      }
    }
  }
  // Edges never reached by BFS (side channels) keep their original order at the end.
  for (const e of edges) if (!seenEdges.has(e)) order.push(e);

  const maxDepth = Math.max(0, ...depth.values());
  const stageOf = (id: string) => (depth.has(id) ? depth.get(id)! : -1);

  const stageIds = [...new Set(graph.nodes.map((n) => stageOf(n.id)))].sort((a, b) => {
    if (a === -1) return 1;
    if (b === -1) return -1;
    return a - b;
  });

  const stageLabel = (stage: number) => {
    if (stage === -1) return 'Side channels';
    const members = graph.nodes.filter((n) => stageOf(n.id) === stage);
    const counts = new Map<string, number>();
    members.forEach((m) => counts.set(m.type, (counts.get(m.type) ?? 0) + 1));
    const dominant = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] as ArchitectureNode['type'] | undefined;
    const name = stage === 0 ? 'Ingress' : dominant ? TYPE_STAGE_LABEL[dominant] : 'Processing';
    return `Stage ${stage + 1} · ${name}${stage === maxDepth && stage > 0 ? ' (sink)' : ''}`;
  };

  const groups = stageIds.map((s) => ({ id: s === -1 ? 'stage_side' : `stage_${s}`, label: stageLabel(s) }));
  const groupIdFor = (id: string) => (stageOf(id) === -1 ? 'stage_side' : `stage_${stageOf(id)}`);

  const schemaNodes: DiagramGraphNode[] = graph.nodes.map((n) => ({
    id: n.id,
    label: n.label,
    type: n.type,
    groupId: groupIdFor(n.id),
    path: n.path,
    shape: shapeForType(n.type),
    description: n.description,
  }));

  let step = 0;
  const schemaEdges: DiagramGraphEdge[] = order.map((e) => {
    const backward = stageOf(e.to) !== -1 && stageOf(e.from) !== -1 && stageOf(e.to) <= stageOf(e.from);
    const label = e.label ? `${++step}. ${e.label}` : `${++step}`;
    return { from: e.from, to: e.to, label, style: backward || e.isDashed ? 'dashed' : 'solid' };
  });

  const schema: DiagramGraphSchema = { groups, nodes: schemaNodes, edges: schemaEdges };
  const mermaidSource = withDirection(compileDiagramGraph({ graph: schema, ...repoParts(meta) }), 'LR');

  const subsystems: ArchitectureSubsystem[] = groups.map((g, i) => ({
    id: g.id,
    name: g.label,
    color: SUBSYSTEM_PALETTE[i % SUBSYSTEM_PALETTE.length],
    nodeIds: schemaNodes.filter((n) => n.groupId === g.id).map((n) => n.id),
  }));

  return {
    title: `${meta.name} Data Flow`,
    summary: `Request-to-response pipeline for ${meta.fullName}: ${groups.length} stages derived by traversing ${order.length} relationships from ${sources.length} entry point${sources.length === 1 ? '' : 's'}. Numbered edges show traversal order; dashed edges flow backwards (responses, callbacks) or are side channels.`,
    nodes: graph.nodes.map((n) => ({ ...n, subsystem: stageLabel(stageOf(n.id)) })),
    edges: schemaEdges.map((e) => ({ from: e.from, to: e.to, label: e.label ?? undefined, isDashed: e.style === 'dashed' })),
    subsystems,
    mermaidSource,
  };
}

/* ------------------------------------------------------------------ */
/* File hierarchy / module map perspective                              */
/* ------------------------------------------------------------------ */

const MAX_TOP_DIRS = 8;
const MAX_CHILD_DIRS = 5;
const IGNORED_DIRS = /^(node_modules|dist|build|out|coverage|\.git|\.next|\.venv|venv|__pycache__)$/i;

function moduleType(path: string): ArchitectureNode['type'] {
  const p = path.toLowerCase();
  if (/(component|page|view|screen|ui|layout|template|app\/)/.test(p)) return 'ui';
  if (/(api|route|controller|handler|endpoint|server)/.test(p)) return 'api';
  if (/(db|model|schema|migration|store|storage|repositor|entity)/.test(p)) return 'data';
  if (/(worker|job|queue|task|cron)/.test(p)) return 'worker';
  if (/(^|\/)(\.github|config|scripts?|tools?|infra|deploy|docker|\.vscode)/.test(p)) return 'config';
  return 'service';
}

interface DirStats {
  files: number;
  bytes: number;
  exts: Map<string, number>;
}

/**
 * Structural breakdown: repository root → top-level modules → their largest sub-modules,
 * annotated with file counts, plus dashed coupling edges derived from the architecture graph.
 */
export function buildModuleMapGraph(
  meta: RepoMetadata,
  tree: RepoTreeItem[],
  architecture?: ArchitectureGraph
): ArchitectureGraph {
  const stats = new Map<string, DirStats>();
  const bump = (dir: string, item: RepoTreeItem) => {
    const s = stats.get(dir) ?? { files: 0, bytes: 0, exts: new Map() };
    s.files++;
    s.bytes += item.size || 0;
    const ext = item.path.includes('.') ? item.path.split('.').pop()!.toLowerCase() : '';
    if (ext && ext.length <= 6) s.exts.set(ext, (s.exts.get(ext) ?? 0) + 1);
    stats.set(dir, s);
  };

  let rootFiles = 0;
  for (const item of tree) {
    if (item.type !== 'blob') continue;
    const parts = item.path.split('/');
    if (parts.some((p) => IGNORED_DIRS.test(p))) continue;
    if (parts.length === 1) {
      rootFiles++;
      continue;
    }
    bump(parts[0], item);
    if (parts.length > 2) bump(`${parts[0]}/${parts[1]}`, item);
  }

  const topDirs = [...stats.entries()]
    .filter(([p]) => !p.includes('/'))
    .sort((a, b) => b[1].files - a[1].files);
  const shownTop = topDirs.slice(0, MAX_TOP_DIRS);
  const hiddenTop = topDirs.slice(MAX_TOP_DIRS);

  const describe = (path: string, s: DirStats) => {
    const exts = [...s.exts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([e]) => `.${e}`);
    return `${s.files} files · ${Math.max(1, Math.round(s.bytes / 1024))} KB${exts.length ? ` · mostly ${exts.join(', ')}` : ''} — ${path}/`;
  };

  const rootId = 'mod_root';
  const nodes: DiagramGraphNode[] = [
    { id: rootId, label: meta.name, type: 'external', groupId: null, path: null, shape: 'circle', description: `Repository root (${rootFiles} top-level files)` },
  ];
  const archNodes: ArchitectureNode[] = [
    { id: rootId, label: meta.name, path: null, type: 'external', subsystem: 'Repository', description: `Repository root of ${meta.fullName} with ${rootFiles} top-level files.` },
  ];
  const groups: DiagramGraphSchema['groups'] = [];
  const edges: DiagramGraphEdge[] = [];
  const modulePaths: Array<{ id: string; path: string }> = [];

  for (const [dir, s] of shownTop) {
    const groupId = `grp_${dir}`;
    const topId = `mod_${dir}`;
    groups.push({ id: groupId, label: `${dir}/` });
    nodes.push({ id: topId, label: `${dir}/ · ${s.files}`, type: 'directory', groupId, path: dir, shape: 'box', description: describe(dir, s) });
    archNodes.push({ id: topId, label: `${dir}/`, path: dir, type: moduleType(dir), subsystem: `${dir}/`, description: describe(dir, s) });
    edges.push({ from: rootId, to: topId, style: 'solid' });
    modulePaths.push({ id: topId, path: dir });

    const children = [...stats.entries()]
      .filter(([p]) => p.startsWith(`${dir}/`))
      .sort((a, b) => b[1].files - a[1].files);
    for (const [child, cs] of children.slice(0, MAX_CHILD_DIRS)) {
      const childId = `mod_${child}`;
      const name = child.split('/')[1];
      nodes.push({ id: childId, label: `${name}/ · ${cs.files}`, type: 'directory', groupId, path: child, shape: 'box', description: describe(child, cs) });
      archNodes.push({ id: childId, label: `${name}/`, path: child, type: moduleType(child), subsystem: `${dir}/`, description: describe(child, cs) });
      edges.push({ from: topId, to: childId, style: 'solid' });
      modulePaths.push({ id: childId, path: child });
    }
    if (children.length > MAX_CHILD_DIRS) {
      const moreId = `modmore__${dir}`;
      const rest = children.slice(MAX_CHILD_DIRS);
      nodes.push({ id: moreId, label: `+${rest.length} more`, type: 'directory', groupId, path: dir, shape: 'box', description: `${rest.length} smaller sub-modules in ${dir}/` });
      archNodes.push({ id: moreId, label: `+${rest.length} more in ${dir}/`, path: dir, type: 'config', subsystem: `${dir}/`, description: rest.map(([p, st]) => `${p}/ (${st.files})`).join(', ') });
      edges.push({ from: topId, to: moreId, style: 'dashed' });
    }
  }
  if (hiddenTop.length) {
    nodes.push({ id: 'mod__hidden', label: `+${hiddenTop.length} more dirs`, type: 'directory', groupId: null, path: null, shape: 'box', description: hiddenTop.map(([p]) => `${p}/`).join(', ') });
    archNodes.push({ id: 'mod__hidden', label: `+${hiddenTop.length} more top-level dirs`, path: null, type: 'config', subsystem: 'Repository', description: hiddenTop.map(([p, st]) => `${p}/ (${st.files})`).join(', ') });
    edges.push({ from: rootId, to: 'mod__hidden', style: 'dashed' });
  }

  // Coupling: architecture edges whose endpoints live in different modules.
  if (architecture) {
    const deepest = (path: string | null) => {
      if (!path) return null;
      let best: { id: string; path: string } | null = null;
      for (const m of modulePaths) {
        if ((path === m.path || path.startsWith(`${m.path}/`)) && (!best || m.path.length > best.path.length)) best = m;
      }
      return best?.id ?? null;
    };
    const byId = new Map(architecture.nodes.map((n) => [n.id, n]));
    const coupling = new Map<string, number>();
    for (const e of architecture.edges) {
      const a = deepest(byId.get(e.from)?.path ?? null);
      const b = deepest(byId.get(e.to)?.path ?? null);
      if (a && b && a !== b) coupling.set(`${a}|${b}`, (coupling.get(`${a}|${b}`) ?? 0) + 1);
    }
    [...coupling.entries()]
      .sort((x, y) => y[1] - x[1])
      .slice(0, 16)
      .forEach(([key, count]) => {
        const [from, to] = key.split('|');
        edges.push({ from, to, label: count > 1 ? `uses ×${count}` : 'uses', style: 'dashed' });
      });
  }

  const schema: DiagramGraphSchema = { groups, nodes, edges };
  const mermaidSource = compileDiagramGraph({ graph: schema, ...repoParts(meta) });

  return {
    title: `${meta.name} Module Map`,
    summary: `Structural breakdown of ${meta.fullName}: ${shownTop.length} top-level modules${hiddenTop.length ? ` (+${hiddenTop.length} smaller)` : ''} and their largest sub-modules, sized by file count. Dashed "uses" edges show cross-module coupling inferred from the architecture graph.`,
    nodes: archNodes,
    edges: edges.map((e) => ({ from: e.from, to: e.to, label: e.label ?? undefined, isDashed: e.style === 'dashed' })),
    subsystems: groups.map((g, i) => ({
      id: g.id,
      name: g.label,
      color: SUBSYSTEM_PALETTE[i % SUBSYSTEM_PALETTE.length],
      nodeIds: nodes.filter((n) => n.groupId === g.id).map((n) => n.id),
    })),
    mermaidSource,
  };
}

/* ------------------------------------------------------------------ */
/* Render-failure fallbacks                                             */
/* ------------------------------------------------------------------ */

/** Level 1: drop constructs that most often break parsing (links, styling, comments). */
export function stripRiskyMermaid(source: string): string {
  return source
    .split('\n')
    .filter((line) => !/^\s*(click\s|classDef\s|class\s|style\s|linkStyle\s|%%)/.test(line))
    .join('\n');
}

const SAFE_LABEL = (s: string, max = 48) =>
  (s || 'node')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9 ._/:+-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max) || 'node';

/**
 * Level 2: rebuild a minimal, guaranteed-parseable flowchart from structured data.
 * Vertex ids are preserved so node clicks / highlighting still map to graph nodes.
 */
export function buildSafeMermaid(graph: ArchitectureGraph, direction: 'TD' | 'LR' = 'TD'): string {
  const lines = [`flowchart ${direction}`];
  const ids = new Set<string>();
  for (const n of graph.nodes) {
    const id = mermaidNodeId(n.id);
    if (ids.has(id)) continue;
    ids.add(id);
    lines.push(`  ${id}["${SAFE_LABEL(n.label)}"]`);
  }
  for (const e of graph.edges) {
    const from = mermaidNodeId(e.from);
    const to = mermaidNodeId(e.to);
    if (!ids.has(from) || !ids.has(to) || from === to) continue;
    const arrow = e.isDashed ? '-.->' : '-->';
    lines.push(e.label ? `  ${from} ${arrow}|"${SAFE_LABEL(e.label, 32)}"| ${to}` : `  ${from} ${arrow} ${to}`);
  }
  if (ids.size === 0) lines.push('  empty["No components detected"]');
  return lines.join('\n');
}

/** Level 3: last-resort placeholder so the canvas is never blank. */
export function placeholderMermaid(message: string): string {
  return `flowchart TD\n  placeholder["${escapeMermaidText(message)}"]`;
}
