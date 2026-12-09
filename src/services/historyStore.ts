import type { RepoSnapshot, RepoTreeItem } from '../types';

const STORAGE_KEY = 'gitometer_history_v1';
export const MAX_HISTORY = 10;
const MAX_TREE_ITEMS = 6000;
const MAX_README_CHARS = 20_000;
const MAX_SAMPLE_CHARS = 320_000; // enough to keep the CodeMap analysis sample (import graph) on restore

function read(): RepoSnapshot[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Persist, evicting the oldest entries until the payload fits the storage quota. */
function write(entries: RepoSnapshot[]): RepoSnapshot[] {
  let list = entries.slice(0, MAX_HISTORY);
  while (list.length > 0) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
      return list;
    } catch {
      list = list.slice(0, -1);
    }
  }
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // storage unavailable
  }
  return [];
}

/** Drop fields we can recompute (sha/url/mode) so 10 large repos fit in ~5MB. */
function compactTree(tree: RepoTreeItem[]): RepoTreeItem[] {
  return tree.slice(0, MAX_TREE_ITEMS).map((t) => ({
    path: t.path,
    type: t.type,
    size: t.size,
    mode: '',
    sha: '',
  }));
}

function compactSamples(samples: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  let budget = MAX_SAMPLE_CHARS;
  for (const [path, text] of Object.entries(samples)) {
    if (budget <= 0) break;
    const slice = text.slice(0, Math.min(budget, 20_000));
    out[path] = slice;
    budget -= slice.length;
  }
  return out;
}

export function loadHistory(): RepoSnapshot[] {
  return read().sort((a, b) => b.savedAt - a.savedAt);
}

export function upsertSnapshot(snapshot: RepoSnapshot): RepoSnapshot[] {
  const existing = read().find((e) => e.key === snapshot.key);
  const entry: RepoSnapshot = {
    ...existing,
    ...snapshot,
    tree: compactTree(snapshot.tree),
    readme: snapshot.readme.slice(0, MAX_README_CHARS),
    sampleFiles: compactSamples(snapshot.sampleFiles),
    // Keep previously cached AI output unless the new snapshot carries its own.
    graph: snapshot.graph ?? existing?.graph,
    reverse: { ...existing?.reverse, ...snapshot.reverse },
    savedAt: Date.now(),
  };
  const others = read().filter((e) => e.key !== snapshot.key);
  return write([entry, ...others]);
}

/** Merge AI results into an existing entry without bumping its position. */
export function patchSnapshot(key: string, patch: Pick<Partial<RepoSnapshot>, 'graph' | 'reverse'>): RepoSnapshot[] {
  const list = read();
  const idx = list.findIndex((e) => e.key === key);
  if (idx === -1) return list;
  const current = list[idx];
  list[idx] = {
    ...current,
    graph: patch.graph ?? current.graph,
    reverse: { ...current.reverse, ...patch.reverse },
  };
  return write(list);
}

export function removeSnapshot(key: string): RepoSnapshot[] {
  return write(read().filter((e) => e.key !== key));
}

export function clearHistory(): RepoSnapshot[] {
  return write([]);
}
