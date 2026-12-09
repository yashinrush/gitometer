/**
 * Turns a parsed CodeGraph into diagrams:
 *  - buildCodeArchitecture: a curated system view (ranked components grouped by module,
 *    edges aggregated from real imports, external services detected from imports)
 *  - buildDependencyGraph: a file-level import graph with cycles highlighted
 */
import { refOf } from '../types';
import type {
  ArchitectureEdge,
  ArchitectureGraph,
  ArchitectureNode,
  GraphInsights,
  RepoMetadata,
} from '../types';
import { compileDiagramGraph, scoreSourcePath } from './diagramEngine';
import type { DiagramGraphEdge, DiagramGraphGroup, DiagramGraphNode, DiagramGraphSchema } from './diagramEngine';
import type { CodeGraph, ExternalCategory } from './codeGraph';
import { isMachineEndpoint } from './codeGraph';

const SUBSYSTEM_PALETTE = ['#3b82f6', '#f59e0b', '#10b981', '#f43f5e', '#6366f1', '#14b8a6'];
const CONTAINERS = new Set(['src', 'lib', 'libs', 'internal', 'pkg', 'source', 'sources', 'code', 'modules']);
const PACKAGE_DIRS = new Set(['packages', 'apps', 'crates', 'services', 'plugins', 'extensions']);

/* ------------------------------------------------------------------ */
/* Shared helpers                                                       */
/* ------------------------------------------------------------------ */

function moduleKey(path: string, depthBoost = 0): string {
  const dirs = path.split('/').slice(0, -1);
  if (dirs.length === 0) return '(root)';
  const key: string[] = [];
  let i = 0;
  if (PACKAGE_DIRS.has(dirs[0]) && dirs[1]) return dirs.slice(0, 2).join('/');
  while (i < dirs.length && CONTAINERS.has(dirs[i])) key.push(dirs[i++]);
  for (let take = 0; take < 1 + depthBoost && i < dirs.length; take++) key.push(dirs[i++]);
  return key.join('/') || '(root)';
}

/** Partition files into modules; split any module holding most of the code one level deeper. */
function partitionModules(files: string[]): Map<string, string> {
  const assign = new Map(files.map((f) => [f, moduleKey(f)]));
  for (let pass = 0; pass < 2; pass++) {
    const counts = new Map<string, number>();
    assign.forEach((m) => counts.set(m, (counts.get(m) ?? 0) + 1));
    for (const [mod, n] of counts) {
      if (n < 8 || n / files.length < 0.45) continue;
      for (const [f, m] of assign) {
        if (m !== mod) continue;
        const deeper = moduleKey(f, pass + 1);
        if (deeper !== mod) assign.set(f, deeper);
      }
    }
  }
  return assign;
}

const titleCase = (s: string) =>
  s
    .replace(/[-_]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());

function moduleLabel(mod: string): string {
  if (mod === '(root)') return 'Repository Root';
  const parts = mod.split('/');
  if (PACKAGE_DIRS.has(parts[0]) && parts[1]) return `${parts[1]} · ${parts[0].replace(/s$/, '')}`;
  const meaningful = parts.filter((p) => !CONTAINERS.has(p));
  return meaningful.length ? meaningful.map(titleCase).join(' / ') : `Core · ${mod}/`;
}

const GENERIC_NAMES = /^(index|main|mod|__init__|__main__|app|page|layout|route|server|client|lib|init|core|types?|utils?|helpers?)$/i;

/** Next.js / SvelteKit-style file routes are labeled by their URL: "Page /[user]/[repo]". */
function routeLabel(path: string): string | null {
  const m = path.match(/(?:^|\/)(?:app|pages|routes)\/(.*?)\/?(page|route|layout|\+page|\+server|\+layout)\.[cm]?[jt]sx?$/);
  if (!m) return null;
  const url = `/${m[1].split('/').filter((s) => s && !/^\(.*\)$/.test(s)).join('/')}`;
  const kind = m[2].replace('+', '');
  return `${kind === 'server' ? 'Route' : titleCase(kind)} ${url}`;
}

function nodeLabel(path: string): string {
  const route = routeLabel(path);
  if (route) return route;
  const parts = path.split('/');
  const file = parts[parts.length - 1];
  const base = file.replace(/\.[^.]+$/, '');
  if (!GENERIC_NAMES.test(base)) return titleCase(base);
  const parent = parts[parts.length - 2];
  // "src/index.ts" → "index.ts"; "api/index.ts" → "Api"; "auth/server.ts" → "Auth Server"
  if (!parent || CONTAINERS.has(parent)) return file;
  if (/^(index|__init__|mod)$/i.test(base) || parent.toLowerCase() === base.toLowerCase()) return titleCase(parent);
  return `${titleCase(parent)} ${titleCase(base)}`;
}

function nodeType(path: string, isEntry: boolean): ArchitectureNode['type'] {
  const p = path.toLowerCase();
  if (/(worker|job|queue|task|cron|scheduler|consumer)/.test(p)) return 'worker';
  if (/(model|schema|entity|entities|repositor|store|db|database|storage|migration|dao|orm)/.test(p)) return 'data';
  if (/(route|router|controller|handler|endpoint|api|server|middleware|webhook|resolver|graphql)/.test(p)) return 'api';
  if (/(component|page|view|screen|layout|ui\/|widget|template|\.vue$|\.svelte$|\.tsx$|\.jsx$)/.test(p)) return 'ui';
  if (/(config|settings|constant|env)/.test(p)) return 'config';
  return isEntry ? 'api' : 'service';
}

const UTILITY = /(^|\/)(utils?|helpers?|types?|constants?|interfaces?|typings|common|shared)(\/|\.|$)|\.d\.ts$/i;
const DOMAIN_LEAF = /(service|store|storage|db|database|client|engine|repositor|model|schema|api|queue|cache|provider|adapter|gateway)/i;

function edgeVerb(targetPath: string, targetType: ArchitectureNode['type']): string {
  // Judge by the target's own name (+ parent dir), never the whole path: "fastapi/x.py" is not an API client.
  const parts = targetPath.toLowerCase().split('/');
  const name = parts.slice(-2).join('/');
  const file = parts[parts.length - 1];
  if (UTILITY.test(name)) return /types?|interfaces?|typings|\.d\.ts/.test(name) ? 'uses types' : 'uses';
  if (/^(config|settings|env|constants?)\b/.test(file) || /(^|\/)config\//.test(name)) return 'reads config';
  if (/(client|sdk|fetch|http|request)/.test(file)) return 'calls';
  if (targetType === 'data') return /model|schema|entity/.test(name) ? 'uses models' : 'reads/writes';
  if (targetType === 'worker') return 'dispatches';
  if (targetType === 'ui') return 'renders';
  if (/(route|router|controller|handler|endpoint)/.test(name)) return 'routes to';
  return 'uses';
}

const EXTERNAL_VERB: Record<ExternalCategory, string> = {
  database: 'queries',
  cache: 'caches',
  ai: 'prompts',
  queue: 'enqueues',
  http: 'HTTP calls',
  auth: 'authenticates',
  cloud: 'uses',
  payments: 'charges',
  search: 'searches',
  messaging: 'sends',
};

export function insightsFromCodeGraph(cg: CodeGraph, source: GraphInsights['source']): GraphInsights {
  const degree = (f: string) => (cg.in.get(f)?.size ?? 0) + (cg.out.get(f)?.size ?? 0);
  return {
    source,
    analyzedFiles: cg.files.length,
    totalSourceFiles: cg.totalSourceFiles,
    importEdges: cg.edges.length,
    cycles: cg.cycles,
    hotspots: [...cg.files]
      .filter((f) => (cg.in.get(f)?.size ?? 0) > 1)
      .sort((a, b) => (cg.in.get(b)?.size ?? 0) - (cg.in.get(a)?.size ?? 0))
      .slice(0, 8)
      .map((path) => ({ path, fanIn: cg.in.get(path)?.size ?? 0, fanOut: cg.out.get(path)?.size ?? 0 })),
    externals: [...cg.externals.values()]
      .sort((a, b) => b.importers.length - a.importers.length)
      .map((e) => ({ name: e.name, label: e.label, category: e.category, importers: e.importers.length })),
    entryPoints: cg.entryPoints,
    orphans: cg.files.filter((f) => degree(f) === 0).length,
  };
}

/** Enough real import data to draw a trustworthy diagram? */
export function hasUsableCodeGraph(cg: CodeGraph | null | undefined): cg is CodeGraph {
  return Boolean(cg && cg.files.length >= 3 && cg.edges.length >= 3);
}

function shapeFor(type: ArchitectureNode['type']): DiagramGraphNode['shape'] {
  if (type === 'data') return 'database';
  if (type === 'worker') return 'queue';
  if (type === 'external') return 'circle';
  return 'box';
}

/* ------------------------------------------------------------------ */
/* System architecture from code                                        */
/* ------------------------------------------------------------------ */

export interface CodeArchitectureOptions {
  /** Approximate number of component nodes (excluding actor and externals). */
  maxNodes?: number;
}

export function buildCodeArchitecture(
  meta: RepoMetadata,
  cg: CodeGraph,
  options: CodeArchitectureOptions = {}
): ArchitectureGraph | null {
  if (!hasUsableCodeGraph(cg)) return null;
  const maxNodes = options.maxNodes ?? 20;
  const modules = partitionModules(cg.files);
  const entrySet = new Set(cg.entryPoints);
  const fanIn = (f: string) => cg.in.get(f)?.size ?? 0;
  const fanOut = (f: string) => cg.out.get(f)?.size ?? 0;

  // Architectural importance: being depended upon (PageRank), orchestrating (fan-out),
  // being an entry point, and GitDiagram-style path scoring. Utilities/types are demoted:
  // they have high fan-in but add noise to a system view.
  const score = new Map<string, number>();
  for (const f of cg.files) {
    let s = (cg.rank.get(f) ?? 0) * 35 + Math.min(fanIn(f), 12) * 2 + Math.min(fanOut(f), 10) * 2.5 + scoreSourcePath(f) * 0.6;
    if (entrySet.has(f) && !isMachineEndpoint(f)) s += 30;
    if (isMachineEndpoint(f)) s *= 0.5;
    if (UTILITY.test(f)) s *= 0.45;
    // Leaf modules (imported a lot, import nothing) are usually constants/helpers, not architecture —
    // unless they are clearly domain infrastructure (storage, clients, engines…).
    else if (fanOut(f) === 0 && !DOMAIN_LEAF.test(f)) s *= 0.6;
    if (fanIn(f) + fanOut(f) === 0) s *= 0.3;
    score.set(f, s);
  }
  const byScore = (a: string, b: string) => score.get(b)! - score.get(a)!;
  let ranked: string[];
  let selected: Set<string>;
  const repOf = new Map<string, string>();
  // Go imports target packages (directories), so files inside one package never import each other:
  // draw Go code one node per package.
  const goMode = cg.files.filter((f) => f.endsWith('.go')).length > cg.files.length / 2;
  const packageOf = (f: string) => (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '(root)');

  if (goMode) {
    const pkgFiles = new Map<string, string[]>();
    cg.files.forEach((f) => pkgFiles.set(packageOf(f), [...(pkgFiles.get(packageOf(f)) ?? []), f]));
    const pkgScore = (p: string) => pkgFiles.get(p)!.reduce((s, f) => s + score.get(f)!, 0);
    const pkgs = [...pkgFiles.keys()].sort((a, b) => pkgScore(b) - pkgScore(a)).slice(0, maxNodes);
    const reps = pkgs.map((p) => [...pkgFiles.get(p)!].sort(byScore)[0]);
    selected = new Set(reps);
    ranked = [...reps].sort(byScore);
    cg.files.forEach((f) => {
      const rep = reps[pkgs.indexOf(packageOf(f))];
      if (rep) repOf.set(f, rep);
    });
  } else {
    // Disconnected files carry no architectural relationships; leave them out when enough connected ones exist.
    const connectedCount = cg.files.filter((f) => fanIn(f) + fanOut(f) > 0).length;
    ranked = [...cg.files]
      .filter((f) => connectedCount < Math.min(6, maxNodes / 2) || fanIn(f) + fanOut(f) > 0 || entrySet.has(f))
      .sort(byScore);

    // Select top nodes with a per-module cap (no single folder — e.g. 40 Next.js routes — may flood the
    // view), then guarantee every substantial module at least one representative.
    const perModuleCap = Math.max(3, Math.round(maxNodes / 4));
    const perModule = new Map<string, number>();
    selected = new Set<string>();
    for (const f of ranked) {
      if (selected.size >= maxNodes) break;
      const mod = modules.get(f)!;
      if ((perModule.get(mod) ?? 0) >= perModuleCap) continue;
      selected.add(f);
      perModule.set(mod, (perModule.get(mod) ?? 0) + 1);
    }
    const moduleSizes = new Map<string, number>();
    modules.forEach((m) => moduleSizes.set(m, (moduleSizes.get(m) ?? 0) + 1));
    for (const [mod, size] of moduleSizes) {
      if (size < 2 || [...selected].some((f) => modules.get(f) === mod)) continue;
      const best = ranked.find((f) => modules.get(f) === mod);
      if (best && selected.size < maxNodes + 5) selected.add(best);
    }

    // Every analyzed file maps onto a representative selected node in its module.
    for (const f of cg.files) {
      if (selected.has(f)) repOf.set(f, f);
      else {
        const rep = ranked.find((c) => selected.has(c) && modules.get(c) === modules.get(f));
        if (rep) repOf.set(f, rep);
      }
    }
  }
  const goPackageLabel = (f: string) => {
    const pkg = packageOf(f);
    return pkg === '(root)' ? `${meta.name} · main` : pkg.split('/').pop()!;
  };

  // Aggregate file imports onto representative pairs.
  const pair = new Map<string, { from: string; to: string; weight: number; direct: boolean; evidence: string; cycle: boolean }>();
  for (const e of cg.edges) {
    const a = repOf.get(e.from);
    const b = repOf.get(e.to);
    if (!a || !b || a === b) continue;
    const key = `${a}|${b}`;
    const cur = pair.get(key) ?? { from: a, to: b, weight: 0, direct: false, evidence: e.from, cycle: false };
    cur.weight++;
    if (e.from === a && e.to === b) {
      cur.direct = true;
      cur.evidence = e.from;
    }
    const ca = cg.cycleOf.get(e.from);
    if (ca !== undefined && ca === cg.cycleOf.get(e.to)) cur.cycle = true;
    pair.set(key, cur);
  }
  // Keep the strongest edges (edges into utility/leaf helpers count half), but never leave a
  // connected node without its best edge.
  const edgeStrength = (e: { to: string; weight: number; direct: boolean }) =>
    (e.direct ? 1.5 : 1) * e.weight * (UTILITY.test(e.to) || (fanOut(e.to) === 0 && !DOMAIN_LEAF.test(e.to)) ? 0.5 : 1);
  const all = [...pair.values()].sort((x, y) => edgeStrength(y) - edgeStrength(x));
  const budget = Math.round(maxNodes * 2.2);
  const kept = new Set(all.slice(0, budget));
  for (const n of selected) {
    if ([...kept].some((e) => e.from === n || e.to === n)) continue;
    const best = all.find((e) => e.from === n || e.to === n);
    if (best) kept.add(best);
  }

  // Nodes & groups
  const groupsUsed = new Map<string, DiagramGraphGroup>();
  const nodes: DiagramGraphNode[] = [];
  const archNodes: ArchitectureNode[] = [];
  const idOf = (path: string) => `f_${path}`;
  const typeOf = new Map<string, ArchitectureNode['type']>();
  for (const f of ranked.filter((x) => selected.has(x))) {
    const mod = modules.get(f)!;
    const groupId = `grp_${mod}`;
    if (!groupsUsed.has(groupId)) groupsUsed.set(groupId, { id: groupId, label: moduleLabel(mod), description: mod });
    const type = nodeType(f, entrySet.has(f));
    typeOf.set(f, type);
    const doc = cg.docs.get(f);
    const represented = [...repOf.entries()].filter(([file, rep]) => rep === f && file !== f).length;
    const facts = `imported by ${fanIn(f)} · imports ${fanOut(f)}${entrySet.has(f) ? ' · entry point' : ''}${represented ? ` · edges also summarize ${represented} other file(s) in ${moduleLabel(mod)}` : ''}`;
    // Go: one node per package, linked to the package directory.
    const pkg = packageOf(f);
    const label = goMode ? goPackageLabel(f) : nodeLabel(f);
    const path = goMode && pkg !== '(root)' ? pkg : f;
    const description = goMode ? `Go package ${pkg === '(root)' ? '(root)' : pkg} · ${facts}` : doc ? `${doc} (${facts})` : `${f}: ${facts}`;
    nodes.push({ id: idOf(f), label, type: goMode && pkg !== '(root)' ? 'directory' : type, groupId, path, shape: shapeFor(type), description: doc ?? facts });
    archNodes.push({ id: idOf(f), label, path, type, subsystem: moduleLabel(mod), description });
  }
  // Two components must never look identical: disambiguate repeated labels with their file name.
  const labelCount = new Map<string, number>();
  nodes.forEach((n) => labelCount.set(n.label, (labelCount.get(n.label) ?? 0) + 1));
  nodes.forEach((n, i) => {
    if ((labelCount.get(n.label) ?? 0) > 1 && n.path) {
      const unique = `${n.label} · ${n.path.split('/').slice(-2).join('/')}`;
      n.label = unique;
      archNodes[i].label = unique;
    }
  });

  const edges: DiagramGraphEdge[] = [];
  for (const e of kept) {
    const verb = edgeVerb(e.to, typeOf.get(e.to) ?? 'service');
    edges.push({
      from: idOf(e.from),
      to: idOf(e.to),
      label: e.weight > 1 ? `${verb} ×${e.weight}` : verb,
      style: e.cycle ? 'cycle' : e.weight >= 3 ? 'thick' : 'solid',
      evidencePath: e.evidence,
    });
  }

  // Actor → entry points
  // Entry points in priority order (user-facing first); machine endpoints are not things a user "requests".
  const entries = cg.entryPoints.filter((f) => selected.has(f) && !isMachineEndpoint(f)).slice(0, 3);
  const roots = entries.length ? entries : ranked.filter((f) => selected.has(f) && fanIn(f) === 0 && fanOut(f) > 0).slice(0, 2);
  if (roots.length) {
    nodes.push({ id: 'actor_user', label: 'User', type: 'external', groupId: null, path: null, shape: 'circle', description: 'Person or client using the system' });
    archNodes.push({ id: 'actor_user', label: 'User', path: null, type: 'external', subsystem: 'External', description: 'Person or client that starts the main workflows.' });
    for (const r of roots) {
      const t = typeOf.get(r);
      edges.unshift({ from: 'actor_user', to: idOf(r), label: t === 'ui' ? 'uses' : /cli|main|__main__/.test(r) ? 'runs' : 'requests', style: 'solid' });
    }
  }

  // External services
  const externals = [...cg.externals.values()].sort((a, b) => b.importers.length - a.importers.length).slice(0, 6);
  if (externals.length) groupsUsed.set('grp_external', { id: 'grp_external', label: 'External Services' });
  for (const ext of externals) {
    const extId = `ext_${ext.label}`;
    const type: ArchitectureNode['type'] = 'external';
    const isStore = ext.category === 'database' || ext.category === 'cache' || ext.category === 'search';
    nodes.push({ id: extId, label: ext.label, type: isStore ? 'data' : 'external', groupId: 'grp_external', path: null, shape: isStore ? 'database' : 'hexagon', description: `${ext.name} (${ext.category})` });
    archNodes.push({ id: extId, label: ext.label, path: null, type, subsystem: 'External Services', description: `${ext.category} dependency via \`${ext.name}\`, imported by ${ext.importers.length} file(s).` });
    const reps = new Map<string, number>();
    ext.importers.forEach((f) => {
      const rep = repOf.get(f);
      if (rep) reps.set(rep, (reps.get(rep) ?? 0) + 1);
    });
    [...reps.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .forEach(([rep, n]) => edges.push({ from: idOf(rep), to: extId, label: n > 1 ? `${EXTERNAL_VERB[ext.category]} ×${n}` : EXTERNAL_VERB[ext.category], style: 'dashed', evidencePath: rep }));
  }

  const groups = [...groupsUsed.values()];
  const schema: DiagramGraphSchema = { groups, nodes, edges };
  const [username = meta.owner, repo = meta.name] = meta.fullName.split('/');
  const mermaidSource = compileDiagramGraph({ graph: schema, username, repo, branch: refOf(meta) });

  const topHub = [...cg.files].sort((a, b) => fanIn(b) - fanIn(a))[0];
  const summary =
    `${meta.fullName}: ${selected.size} core components across ${groups.filter((g) => g.id !== 'grp_external').length} modules, ` +
    `derived from ${cg.edges.length} import relationships in ${cg.files.length} parsed source files` +
    `${cg.totalSourceFiles > cg.files.length ? ` (of ${cg.totalSourceFiles})` : ''}. ` +
    (cg.entryPoints.length ? `Entry points: ${cg.entryPoints.slice(0, 3).join(', ')}. ` : '') +
    (topHub ? `Most depended-upon: ${topHub} (imported by ${fanIn(topHub)} files). ` : '') +
    (externals.length ? `External services: ${externals.map((e) => e.label).join(', ')}. ` : '') +
    (cg.cycles.length ? `${cg.cycles.length} import cycle(s) detected (red edges).` : 'No import cycles detected.');

  const archEdges: ArchitectureEdge[] = edges.map((e) => ({
    from: e.from,
    to: e.to,
    label: e.label ?? undefined,
    isDashed: e.style === 'dashed' || e.style === 'cycle',
    evidencePath: e.evidencePath ?? undefined,
  }));

  return {
    title: `${meta.name} Architecture`,
    summary,
    nodes: archNodes,
    edges: archEdges,
    subsystems: groups.map((g, i) => ({
      id: g.id,
      name: g.label,
      color: g.id === 'grp_external' ? '#a1a1aa' : SUBSYSTEM_PALETTE[i % SUBSYSTEM_PALETTE.length],
      nodeIds: nodes.filter((n) => n.groupId === g.id).map((n) => n.id),
    })),
    mermaidSource,
    insights: insightsFromCodeGraph(cg, 'code'),
  };
}

/* ------------------------------------------------------------------ */
/* File-level dependency graph                                          */
/* ------------------------------------------------------------------ */

export function buildDependencyGraph(meta: RepoMetadata, cg: CodeGraph, maxNodes = 36): ArchitectureGraph | null {
  if (!hasUsableCodeGraph(cg)) return null;
  const modules = partitionModules(cg.files);
  const degree = (f: string) => (cg.in.get(f)?.size ?? 0) + (cg.out.get(f)?.size ?? 0);
  // Connected files only, ranked by importance; always include every cycle member that fits.
  const connected = cg.files.filter((f) => degree(f) > 0);
  const ranked = connected.sort((a, b) => (cg.rank.get(b) ?? 0) + degree(b) * 0.02 - ((cg.rank.get(a) ?? 0) + degree(a) * 0.02));
  const selected = new Set<string>();
  cg.cycles.flat().forEach((f) => selected.size < Math.floor(maxNodes / 2) && selected.add(f));
  for (const f of ranked) {
    if (selected.size >= maxNodes) break;
    selected.add(f);
  }

  const idOf = (p: string) => `d_${p}`;
  const groupsUsed = new Map<string, DiagramGraphGroup>();
  const nodes: DiagramGraphNode[] = [];
  const archNodes: ArchitectureNode[] = [];
  for (const f of selected) {
    const mod = modules.get(f)!;
    const gid = `dgrp_${mod}`;
    if (!groupsUsed.has(gid)) groupsUsed.set(gid, { id: gid, label: moduleLabel(mod) });
    const inCycle = cg.cycleOf.has(f);
    const type = nodeType(f, cg.entryPoints.includes(f));
    const fileName = f.split('/').pop()!;
    nodes.push({ id: idOf(f), label: fileName, type, groupId: gid, path: f, shape: 'box', description: null });
    archNodes.push({
      id: idOf(f),
      label: fileName,
      path: f,
      type,
      subsystem: moduleLabel(mod),
      description: `${cg.docs.get(f) ? cg.docs.get(f) + ' ' : ''}Imported by ${cg.in.get(f)?.size ?? 0} · imports ${cg.out.get(f)?.size ?? 0}${inCycle ? ' · ⚠ in an import cycle' : ''}`,
    });
  }

  const edges: DiagramGraphEdge[] = cg.edges
    .filter((e) => selected.has(e.from) && selected.has(e.to))
    .map((e) => {
      const ca = cg.cycleOf.get(e.from);
      const cyc = ca !== undefined && ca === cg.cycleOf.get(e.to);
      return { from: idOf(e.from), to: idOf(e.to), label: null, style: cyc ? 'cycle' : 'solid', evidencePath: e.from };
    });

  const groups = [...groupsUsed.values()];
  const [username = meta.owner, repo = meta.name] = meta.fullName.split('/');
  const mermaidSource = compileDiagramGraph({ graph: { groups, nodes, edges }, username, repo, branch: refOf(meta) });

  return {
    title: `${meta.name} Dependency Graph`,
    summary: `File-level import graph: the ${selected.size} most central of ${cg.files.length} parsed files, ${edges.length} direct imports between them, grouped by module. Arrows point from importer to imported file.${cg.cycles.length ? ` Red dashed edges are import cycles (${cg.cycles.length} found) — candidates for refactoring.` : ''}`,
    nodes: archNodes,
    edges: edges.map((e) => ({ from: e.from, to: e.to, isDashed: e.style === 'cycle', evidencePath: e.evidencePath ?? undefined })),
    subsystems: groups.map((g, i) => ({
      id: g.id,
      name: g.label,
      color: SUBSYSTEM_PALETTE[i % SUBSYSTEM_PALETTE.length],
      nodeIds: nodes.filter((n) => n.groupId === g.id).map((n) => n.id),
    })),
    mermaidSource,
    insights: insightsFromCodeGraph(cg, 'code'),
  };
}
