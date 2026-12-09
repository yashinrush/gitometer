import { refOf } from '../types';
import type { DataSource, RepoMetadata, RepoTreeItem } from '../types';
import { DEMO_REPOSITORIES } from './demoData';
import { isRateLimited, recordRateLimitHeaders } from './rateLimit';
import { isLikelyBinary } from './ingestEngine';

export interface ParsedRepoInput {
  owner: string;
  repo: string;
  branch?: string;
  subpath?: string;
}

export function parseRepoInput(input: string): ParsedRepoInput | null {
  if (!input) return null;
  let cleaned = input.trim();

  // Strip git:// or git@
  cleaned = cleaned.replace(/^git@github\.com:/, 'https://github.com/');
  cleaned = cleaned.replace(/^git:\/\//, 'https://');

  // Handle URL or slug
  try {
    if (cleaned.startsWith('http://') || cleaned.startsWith('https://')) {
      const url = new URL(cleaned);
      const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/');
      if (parts.length >= 2) {
        const owner = parts[0];
        const repo = parts[1].replace(/\.git$/, '');
        let branch: string | undefined;
        let subpath: string | undefined;

        if (parts[2] === 'tree' && parts[3]) {
          branch = parts[3];
          if (parts.length > 4) {
            subpath = parts.slice(4).join('/');
          }
        }
        return { owner, repo, branch, subpath };
      } else if (parts.length === 1 && parts[0]) {
        const term = parts[0].toLowerCase();
        if (term === 'rushclaw' || term === 'rushclaw.ai') {
          return { owner: 'yashinrush', repo: 'RushClaw.AI' };
        }
        if (term === 'fastapi') {
          return { owner: 'fastapi', repo: 'fastapi' };
        }
        if (term === 'gitdiagram') {
          return { owner: 'ahmedkhaleel2004', repo: 'gitdiagram' };
        }
        if (term === 'gitingest') {
          return { owner: 'coderamp-labs', repo: 'gitingest' };
        }
        if (term === 'shadcn' || term === 'shadcn-ui') {
          return { owner: 'shadcn-ui', repo: 'ui' };
        }
        if (term === 'react') {
          return { owner: 'facebook', repo: 'react' };
        }
        if (term === 'tailwindcss') {
          return { owner: 'tailwindlabs', repo: 'tailwindcss' };
        }
      }
    } else {
      // Slug format: owner/repo or owner/repo/tree/branch
      const parts = cleaned.replace(/^\/+|\/+$/g, '').split('/');
      if (parts.length >= 2) {
        const owner = parts[0];
        const repo = parts[1].replace(/\.git$/, '');
        let branch: string | undefined;
        let subpath: string | undefined;

        if (parts[2] === 'tree' && parts[3]) {
          branch = parts[3];
          if (parts.length > 4) {
            subpath = parts.slice(4).join('/');
          }
        }
        return { owner, repo, branch, subpath };
      }
    }
  } catch {
    return null;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const API = 'https://api.github.com';
const JSDELIVR_DATA = 'https://data.jsdelivr.com/v1/packages/gh';
const RAW = 'https://raw.githubusercontent.com';

class RateLimitError extends Error {}
class NotFoundError extends Error {}

function apiHeaders(token?: string, accept = 'application/vnd.github+json'): Record<string, string> {
  const headers: Record<string, string> = { Accept: accept };
  if (token) headers['Authorization'] = `token ${token}`;
  return headers;
}

/** GitHub API fetch that records quota and classifies rate-limit / not-found failures. */
async function apiFetch(path: string, token?: string, accept?: string): Promise<Response> {
  if (!token && isRateLimited()) {
    throw new RateLimitError('GitHub API quota exhausted');
  }
  const res = await fetch(`${API}${path}`, { headers: apiHeaders(token, accept) });
  recordRateLimitHeaders(res.headers, Boolean(token));
  if (res.ok) return res;
  const remaining = res.headers.get('x-ratelimit-remaining');
  if (res.status === 429 || (res.status === 403 && remaining === '0')) {
    throw new RateLimitError('GitHub API rate limit reached');
  }
  if (res.status === 404) {
    throw new NotFoundError(`Not found: ${path}`);
  }
  throw new Error(`GitHub API error: ${res.status} ${res.statusText}`);
}

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

export function rawFileUrl(owner: string, repo: string, ref: string, path: string): string {
  return `${RAW}/${owner}/${repo}/${encodePath(ref)}/${encodePath(path)}`;
}

/** Link to a file (blob) or directory (tree) on github.com at the analyzed ref. */
export function githubUrlFor(meta: RepoMetadata, path: string, isDir = false): string {
  return `https://github.com/${meta.fullName}/${isDir ? 'tree' : 'blob'}/${encodePath(refOf(meta))}/${encodePath(path)}`;
}

export { isLikelyBinary };

/** Run async work over items with bounded concurrency. Results keep input order. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < items.length) {
      if (signal?.aborted) return;
      const i = next++;
      results[i] = await fn(items[i], i);
      done++;
      onProgress?.(done, items.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const EXT_LANGUAGE: Record<string, string> = {
  ts: 'TypeScript', tsx: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  py: 'Python', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', swift: 'Swift', rb: 'Ruby', php: 'PHP',
  cs: 'C#', cpp: 'C++', cc: 'C++', c: 'C', h: 'C', scala: 'Scala', ex: 'Elixir', exs: 'Elixir',
  vue: 'Vue', svelte: 'Svelte', dart: 'Dart', lua: 'Lua', zig: 'Zig',
};

function inferLanguage(tree: RepoTreeItem[]): string {
  const counts = new Map<string, number>();
  for (const item of tree) {
    if (item.type !== 'blob') continue;
    const ext = item.path.split('.').pop()?.toLowerCase() ?? '';
    const lang = EXT_LANGUAGE[ext];
    if (lang) counts.set(lang, (counts.get(lang) ?? 0) + (item.size || 1));
  }
  let best = 'Unknown';
  let max = 0;
  for (const [lang, n] of counts) {
    if (n > max) {
      best = lang;
      max = n;
    }
  }
  return best;
}

/** Add synthetic directory entries so CDN listings look like a recursive git tree. */
function withDirectories(files: RepoTreeItem[]): RepoTreeItem[] {
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.path.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  const dirItems: RepoTreeItem[] = [...dirs].map((path) => ({
    path,
    mode: '040000',
    type: 'tree',
    sha: '',
    selected: true,
  }));
  return [...dirItems, ...files].sort((a, b) => a.path.localeCompare(b.path));
}

/* ------------------------------------------------------------------ */
/* Source: GitHub REST API                                              */
/* ------------------------------------------------------------------ */

async function apiMetadata(owner: string, repo: string, token?: string): Promise<RepoMetadata> {
  const res = await apiFetch(`/repos/${owner}/${repo}`, token);
  const data = await res.json();
  return {
    owner: data.owner.login,
    name: data.name,
    fullName: data.full_name,
    description: data.description || 'No description provided.',
    stars: data.stargazers_count,
    forks: data.forks_count,
    openIssues: data.open_issues_count,
    defaultBranch: data.default_branch || 'main',
    language: data.language || 'Unknown',
    license: data.license?.spdx_id || data.license?.name,
    topics: data.topics || [],
    htmlUrl: data.html_url,
    updatedAt: data.updated_at,
    sizeKb: data.size,
    source: 'api',
  };
}

async function apiTree(
  owner: string,
  repo: string,
  ref: string,
  token?: string
): Promise<{ tree: RepoTreeItem[]; truncated: boolean }> {
  const res = await apiFetch(`/repos/${owner}/${repo}/git/trees/${encodePath(ref)}?recursive=1`, token);
  const data = await res.json();
  const tree: RepoTreeItem[] = Array.isArray(data.tree)
    ? data.tree
        .filter((item: any) => item.type === 'blob' || item.type === 'tree')
        .map((item: any) => ({
          path: item.path,
          mode: item.mode,
          type: item.type === 'tree' ? 'tree' : 'blob',
          sha: item.sha,
          size: item.size || 0,
          url: item.url,
          selected: true,
        }))
    : [];
  return { tree, truncated: Boolean(data.truncated) };
}

/* ------------------------------------------------------------------ */
/* Source: jsDelivr + raw.githubusercontent.com (no API quota)          */
/* ------------------------------------------------------------------ */

async function cdnTree(owner: string, repo: string, ref: string): Promise<RepoTreeItem[]> {
  const res = await fetch(`${JSDELIVR_DATA}/${owner}/${repo}@${encodeURIComponent(ref)}?structure=flat`);
  if (res.status === 404) throw new NotFoundError(`Ref "${ref}" not found on CDN`);
  if (!res.ok) {
    let message = `CDN listing failed (${res.status})`;
    try {
      const body = await res.json();
      if (body?.message) message = `CDN: ${body.message}`;
    } catch {
      // ignore
    }
    throw new Error(message);
  }
  const data = await res.json();
  const files: RepoTreeItem[] = (data.files ?? []).map((f: { name: string; size?: number; hash?: string }) => ({
    path: f.name.replace(/^\//, ''),
    mode: '100644',
    type: 'blob' as const,
    sha: f.hash ?? '',
    size: f.size ?? 0,
    selected: true,
  }));
  return withDirectories(files);
}

/** Resolve a working ref on the CDN by trying the requested one, then common defaults. */
async function cdnResolveTree(
  owner: string,
  repo: string,
  preferred: string[]
): Promise<{ ref: string; tree: RepoTreeItem[] }> {
  const candidates = [...new Set([...preferred.filter(Boolean), 'main', 'master'])];
  let lastError: unknown = null;
  for (const ref of candidates) {
    try {
      return { ref, tree: await cdnTree(owner, repo, ref) };
    } catch (err) {
      lastError = err;
      if (!(err instanceof NotFoundError)) break;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`Could not resolve ${owner}/${repo} on the CDN.`);
}

/** Fetch a single file's text from the raw CDN (no API quota). Throws on failure. */
export async function fetchFileContent(
  owner: string,
  repo: string,
  path: string,
  ref = 'main'
): Promise<string> {
  const slug = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
  const demo = DEMO_REPOSITORIES[slug]?.sampleFiles?.[path];
  if (demo) return demo;

  const res = await fetch(rawFileUrl(owner, repo, ref, path));
  if (!res.ok) throw new Error(`Failed to fetch ${path}: ${res.status}`);
  return await res.text();
}

async function fetchReadme(owner: string, repo: string, ref: string, tree: RepoTreeItem[]): Promise<string> {
  const candidates = tree
    .filter((t) => t.type === 'blob' && /^readme(\.(md|mdx|markdown|rst|txt))?$/i.test(t.path))
    .sort((a, b) => (/\.md$/i.test(a.path) ? -1 : 0) - (/\.md$/i.test(b.path) ? -1 : 0));
  for (const c of candidates) {
    try {
      return await fetchFileContent(owner, repo, c.path, ref);
    } catch {
      // try next
    }
  }
  return `# ${repo}\nNo README found.`;
}

/* ------------------------------------------------------------------ */
/* Public: full repository load with automatic fallback                */
/* ------------------------------------------------------------------ */

export interface LoadedRepository {
  metadata: RepoMetadata;
  tree: RepoTreeItem[];
  readme: string;
  sampleFiles: Record<string, string>;
  source: DataSource;
  warnings: string[];
}

export async function loadRepository(
  parsed: ParsedRepoInput,
  token?: string,
  onStage?: (message: string) => void
): Promise<LoadedRepository> {
  const { owner, repo } = parsed;
  const slug = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
  const warnings: string[] = [];

  let metadata: RepoMetadata | null = null;
  let tree: RepoTreeItem[] | null = null;
  let source: DataSource = 'api';

  // 1. Preferred path: GitHub REST API (2 requests).
  try {
    onStage?.('Querying GitHub API for repository metadata…');
    metadata = await apiMetadata(owner, repo, token);
    const ref = parsed.branch || metadata.defaultBranch;
    onStage?.(`Fetching recursive tree for ${ref}…`);
    const result = await apiTree(owner, repo, ref, token);
    tree = result.tree;
    metadata = { ...metadata, ref };
    if (result.truncated) {
      warnings.push('GitHub truncated the tree (very large repository); some files are not listed.');
    }
  } catch (err) {
    if (err instanceof NotFoundError && metadata && parsed.branch) {
      throw new Error(`Branch or tag "${parsed.branch}" was not found in ${metadata.fullName}.`);
    }
    if (err instanceof NotFoundError && !metadata) {
      // Repo-level 404: either private or does not exist. CDN cannot help with private repos,
      // but a typo'd ref is handled by the CDN resolver below.
      if (!token) warnings.push('Repository not visible to the API (private repos require a token).');
    } else if (err instanceof RateLimitError) {
      warnings.push('GitHub API rate limit reached — switched to zero-quota CDN mode.');
    } else {
      warnings.push(`GitHub API unavailable (${(err as Error).message}) — using CDN mode.`);
    }
  }

  // 2. Fallback: jsDelivr listing + raw CDN, zero GitHub API quota.
  if (!tree) {
    try {
      onStage?.('Loading tree from jsDelivr CDN (no API quota)…');
      const preferred = [parsed.branch ?? '', metadata?.defaultBranch ?? ''];
      const resolved = await cdnResolveTree(owner, repo, preferred);
      tree = resolved.tree;
      source = 'cdn';
      metadata = metadata
        ? { ...metadata, ref: resolved.ref, source: 'cdn' }
        : {
            owner,
            name: repo,
            fullName: `${owner}/${repo}`,
            description: 'Loaded in CDN mode — GitHub metadata (stars, topics) unavailable while rate limited.',
            stars: 0,
            forks: 0,
            openIssues: 0,
            defaultBranch: resolved.ref,
            ref: resolved.ref,
            language: inferLanguage(tree),
            topics: [],
            htmlUrl: `https://github.com/${owner}/${repo}`,
            updatedAt: new Date().toISOString(),
            sizeKb: Math.round(tree.reduce((s, t) => s + (t.size || 0), 0) / 1024),
            source: 'cdn',
          };
    } catch (cdnErr) {
      const demo = DEMO_REPOSITORIES[slug];
      if (demo) {
        return {
          metadata: { ...demo.metadata, source: 'demo' },
          tree: demo.tree,
          readme: demo.readme,
          sampleFiles: demo.sampleFiles,
          source: 'demo',
          warnings: [...warnings, 'Live data unavailable — showing bundled demo snapshot.'],
        };
      }
      throw new Error(
        `Could not load ${owner}/${repo}. ${(cdnErr as Error).message}. ` +
          'Check the name/branch, or add a GitHub token in Settings for private repositories.'
      );
    }
  }

  if (!metadata || !tree) {
    throw new Error(`Could not load ${owner}/${repo}.`);
  }

  // Optional sub-directory scoping from /tree/<ref>/<subpath> URLs.
  if (parsed.subpath) {
    const prefix = parsed.subpath.replace(/\/+$/, '') + '/';
    const scoped = tree.filter((t) => t.path.startsWith(prefix));
    if (scoped.length > 0) tree = scoped;
  }

  const ref = refOf(metadata);
  onStage?.('Fetching README from raw CDN…');
  const readme = await fetchReadme(owner, repo, ref, tree);

  return { metadata, tree, readme, sampleFiles: {}, source, warnings };
}

/** Fetch many files from raw CDN with bounded concurrency; failures are skipped. */
export async function fetchFileContents(
  meta: RepoMetadata,
  paths: string[],
  options: { concurrency?: number; onProgress?: (done: number, total: number) => void; signal?: AbortSignal } = {}
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const ref = refOf(meta);
  await mapWithConcurrency(
    paths,
    options.concurrency ?? 8,
    async (path) => {
      try {
        out[path] = await fetchFileContent(meta.owner, meta.name, path, ref);
      } catch {
        // skip unreadable file
      }
    },
    options.onProgress,
    options.signal
  );
  return out;
}

/* ------------------------------------------------------------------ */
/* Branches & tags                                                      */
/* ------------------------------------------------------------------ */

export interface RepoRefs {
  branches: string[];
  tags: string[];
  source: DataSource;
}

export async function listRepoRefs(owner: string, repo: string, token?: string): Promise<RepoRefs> {
  try {
    const [b, t] = await Promise.all([
      apiFetch(`/repos/${owner}/${repo}/branches?per_page=100`, token).then((r) => r.json()),
      apiFetch(`/repos/${owner}/${repo}/tags?per_page=50`, token).then((r) => r.json()),
    ]);
    return {
      branches: (b as Array<{ name: string }>).map((x) => x.name),
      tags: (t as Array<{ name: string }>).map((x) => x.name),
      source: 'api',
    };
  } catch {
    // CDN can list tags (not branches) without using API quota.
    try {
      const res = await fetch(`${JSDELIVR_DATA}/${owner}/${repo}`);
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      const versions: unknown[] = Array.isArray(data.versions) ? data.versions : [];
      const tags = versions
        .map((v) => (typeof v === 'string' ? v : (v as { version?: string })?.version))
        .filter((v): v is string => Boolean(v))
        .slice(0, 50);
      return { branches: [], tags, source: 'cdn' };
    } catch {
      return { branches: [], tags: [], source: 'cdn' };
    }
  }
}
