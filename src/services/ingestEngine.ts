import { IngestOptions, IngestStats, RepoMetadata, RepoTreeItem } from '../types';

/**
 * Checks whether a path matches a wildcard pattern like `*.md` or `src/*`
 */
function matchesPattern(path: string, pattern: string): boolean {
  let p = pattern.trim();
  if (!p) return false;

  // Convert glob pattern to RegExp
  // Replace ** with a placeholder, then * with [^/]*, then restore ** as .*
  const regexStr = p
    .replace(/\./g, '\\.')
    .replace(/\*\*/g, '___DOUBLE_STAR___')
    .replace(/\*/g, '[^/]*')
    .replace(/___DOUBLE_STAR___/g, '.*');

  const regex = new RegExp(`^${regexStr}$`, 'i');
  return regex.test(path) || path.includes(p.replace(/\*/g, ''));
}

/**
 * Filter tree items based on user IngestOptions
 */
export function filterTreeItems(
  items: RepoTreeItem[],
  options: IngestOptions
): RepoTreeItem[] {
  const { patternType, includePatterns, excludePatterns, maxFileSizeKb, includeGitignore } = options;

  const defaultIgnored = [
    '.git/',
    'node_modules/',
    '__pycache__/',
    '.venv/',
    'venv/',
    'dist/',
    'build/',
    '.next/',
    '.nuxt/',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'bun.lock',
    'poetry.lock',
  ];

  const includes = includePatterns
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const excludes = excludePatterns
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return items.filter((item) => {
    // Check gitignore / common build artifacts
    if (!includeGitignore) {
      if (defaultIgnored.some((ign) => item.path.includes(ign) || item.path.startsWith(ign))) {
        return false;
      }
    }

    // Size limit for blobs
    if (item.type === 'blob' && item.size) {
      if (item.size > maxFileSizeKb * 1024) {
        return false;
      }
    }

    // Pattern filtering
    if (patternType === 'include' && includes.length > 0) {
      const matched = includes.some((p) => matchesPattern(item.path, p));
      if (!matched) return false;
    }

    if (patternType === 'exclude' && excludes.length > 0) {
      const matched = excludes.some((p) => matchesPattern(item.path, p));
      if (matched) return false;
    }

    return true;
  });
}

/**
 * Builds a visual ASCII directory tree representation (like tree command)
 */
export function buildAsciiTree(items: RepoTreeItem[]): string {
  if (items.length === 0) return '(empty)';

  interface TreeNode {
    name: string;
    path: string;
    isDir: boolean;
    children: Record<string, TreeNode>;
  }

  const root: TreeNode = { name: '', path: '', isDir: true, children: {} };

  for (const item of items) {
    const parts = item.path.split('/');
    let curr = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isLast = i === parts.length - 1;
      const isDir = !isLast || item.type === 'tree';

      if (!curr.children[part]) {
        curr.children[part] = {
          name: part,
          path: parts.slice(0, i + 1).join('/'),
          isDir,
          children: {},
        };
      }
      curr = curr.children[part];
    }
  }

  const lines: string[] = [];

  function printNode(node: TreeNode, prefix: string) {
    const childKeys = Object.keys(node.children).sort((a, b) => {
      const nodeA = node.children[a];
      const nodeB = node.children[b];
      if (nodeA.isDir && !nodeB.isDir) return -1;
      if (!nodeA.isDir && nodeB.isDir) return 1;
      return a.localeCompare(b);
    });

    for (let i = 0; i < childKeys.length; i++) {
      const key = childKeys[i];
      const child = node.children[key];
      const isLastChild = i === childKeys.length - 1;
      const pointer = isLastChild ? '└── ' : '├── ';
      const line = `${prefix}${pointer}${child.name}${child.isDir ? '/' : ''}`;
      lines.push(line);

      const nextPrefix = prefix + (isLastChild ? '    ' : '│   ');
      printNode(child, nextPrefix);
    }
  }

  printNode(root, '');
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* Token estimation                                                     */
/* ------------------------------------------------------------------ */

/** Common LLM heuristic for code: ~3.8 characters per token. */
export const CHARS_PER_TOKEN = 3.8;
/** Characters of per-file overhead in a digest (separator lines, header, tree line). */
const PER_FILE_OVERHEAD_CHARS = 110;

export function estimateTokens(text: string | number): number {
  const chars = typeof text === 'number' ? text : text.length;
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** Characters this file contributes to a digest: real content if loaded, else its byte size. */
export function fileCharCost(item: RepoTreeItem, contents: Record<string, string>): number {
  if (item.type !== 'blob' || isLikelyBinary(item.path)) return 0;
  const body = contents[item.path];
  return (body !== undefined ? body.length : item.size || 0) + item.path.length + PER_FILE_OVERHEAD_CHARS;
}

export function fileTokenCost(item: RepoTreeItem, contents: Record<string, string>): number {
  return estimateTokens(fileCharCost(item, contents));
}

/**
 * Computes statistical metrics: tokens, chars, size, file counts.
 * Tokens are estimated for every selected text file (loaded content when available,
 * otherwise byte size), so the number reflects the full digest, not just fetched files.
 */
export function calculateIngestStats(
  items: RepoTreeItem[],
  fileContents: Record<string, string>,
  _treeText?: string
): IngestStats {
  const blobs = items.filter((i) => i.type === 'blob');
  const dirs = new Set<string>();
  for (const b of blobs) {
    const parts = b.path.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }

  let totalSizeKb = 0;
  let charCount = 400; // digest header
  for (const b of blobs) {
    totalSizeKb += (b.size || 0) / 1024;
    charCount += fileCharCost(b, fileContents);
  }

  return {
    fileCount: blobs.length,
    dirCount: dirs.size,
    totalSizeKb: Math.round(totalSizeKb * 10) / 10,
    tokenCount: estimateTokens(charCount),
    charCount,
  };
}

/* ------------------------------------------------------------------ */
/* Importance scoring & token budget compression                        */
/* ------------------------------------------------------------------ */

const BINARY_EXT =
  /\.(png|jpe?g|gif|webp|avif|bmp|ico|icns|tiff?|psd|ai|sketch|fig|mp3|mp4|m4a|wav|ogg|flac|webm|mov|avi|mkv|zip|tar|gz|tgz|bz2|xz|7z|rar|jar|war|class|so|dylib|dll|exe|bin|wasm|pdf|docx?|xlsx?|pptx?|woff2?|ttf|otf|eot|pyc|pyo|db|sqlite3?|parquet|npy|npz|pkl|pt|onnx|h5|ckpt|safetensors|lockb)$/i;

export function isLikelyBinary(path: string): boolean {
  return BINARY_EXT.test(path);
}

const LOCKFILE =
  /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|uv\.lock|Cargo\.lock|go\.sum|composer\.lock|Gemfile\.lock|Pipfile\.lock|flake\.lock|mix\.lock)$/i;
const MANIFEST =
  /(?:^|\/)(?:package\.json|tsconfig[^/]*\.json|Cargo\.toml|go\.mod|pyproject\.toml|requirements[^/]*\.txt|setup\.py|build\.gradle(?:\.kts)?|pom\.xml|composer\.json|Gemfile|Dockerfile|docker-compose[^/]*\.ya?ml|vite\.config\.[cm]?[jt]s|next\.config\.[cm]?[jt]s)$/i;
const SOURCE =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|cs|cpp|cc|c|h|hpp|rb|php|ex|exs|scala|vue|svelte|dart|lua|sql|graphql|proto)$/i;

export type ImportanceTier = 'core' | 'support' | 'low' | 'noise';

/** 0–100 score of how useful a file is as LLM context. */
export function fileImportance(path: string): number {
  const p = path.toLowerCase();
  const name = p.split('/').pop() ?? p;
  const depth = p.split('/').length;

  if (isLikelyBinary(p)) return 0;
  if (LOCKFILE.test(path)) return 2;
  if (/\.(min\.(js|css)|map|snap)$/.test(p) || /(^|\/)(dist|build|out|coverage|\.next|vendor|third_party)\//.test(p)) return 4;
  if (/(^|\/)(generated|__generated__|gen)\//.test(p) || /\.generated\.|\.d\.ts$|_pb2(_grpc)?\.py$|\.pb(\.gw)?\.go$/.test(p)) return 8;
  if (/\.(svg|csv|tsv|ndjson|xml)$/.test(p) || /(^|\/)(fixtures?|testdata|__fixtures__|mocks?|__mocks__|snapshots?)\//.test(p)) return 12;
  if (/(^|\/)(assets|static|public|locales?|i18n)\//.test(p) && !SOURCE.test(p)) return 14;
  if (/(^|\/)(tests?|__tests__|spec|e2e|cypress)\//.test(p) || /[._-](test|spec)\.[a-z]+$/.test(name)) return 28;
  if (/^readme(\.|$)/.test(name)) return depth === 1 ? 92 : 40;
  if (/\.(md|mdx|rst|txt)$/.test(p) || /(^|\/)docs?\//.test(p)) return 32;
  if (/(^|\/)\.(github|gitlab|circleci|vscode|idea|husky)\//.test(p)) return 30;
  if (MANIFEST.test(path)) return depth === 1 ? 88 : 70;
  if (SOURCE.test(p)) {
    let score = 64 - Math.min(depth, 8) * 2;
    if (/^(main|index|app|server|cli|lib|mod|__init__|program)\./.test(name)) score += 14;
    if (/(route|router|handler|controller|service|engine|store|model|schema|api|client|core)/.test(name)) score += 8;
    if (/(util|helper|constant|type)s?\./.test(name)) score -= 4;
    return Math.max(40, Math.min(score, 86));
  }
  // Configs and other text
  return /\.(json|ya?ml|toml|ini|cfg|env\.example)$/.test(p) ? 36 : 26;
}

export function importanceTier(score: number): ImportanceTier {
  if (score >= 60) return 'core';
  if (score >= 30) return 'support';
  if (score >= 10) return 'low';
  return 'noise';
}

export interface BudgetResult {
  /** Blob paths to deselect so the digest fits the budget. */
  deselected: Set<string>;
  tokensBefore: number;
  tokensAfter: number;
  fits: boolean;
}

/**
 * Greedily drop the least important (then largest) files until the digest fits `budgetTokens`.
 * Operates on the currently filtered tree; always starts from "everything selected".
 */
export function compressToBudget(
  items: RepoTreeItem[],
  contents: Record<string, string>,
  budgetTokens: number
): BudgetResult {
  const blobs = items.filter((i) => i.type === 'blob');
  const stats = calculateIngestStats(blobs, contents);
  let total = stats.tokenCount;
  const tokensBefore = total;
  const deselected = new Set<string>();

  const ranked = blobs
    .map((b) => ({ path: b.path, score: fileImportance(b.path), cost: fileTokenCost(b, contents) }))
    .sort((a, b) => a.score - b.score || b.cost - a.cost);

  for (const f of ranked) {
    if (total <= budgetTokens) break;
    deselected.add(f.path);
    total -= f.cost;
  }

  return { deselected, tokensBefore, tokensAfter: Math.max(total, 0), fits: total <= budgetTokens };
}

/* ------------------------------------------------------------------ */
/* Digest formats                                                       */
/* ------------------------------------------------------------------ */

const FENCE_LANG: Record<string, string> = {
  ts: 'ts', tsx: 'tsx', js: 'js', jsx: 'jsx', mjs: 'js', cjs: 'js', py: 'python', go: 'go', rs: 'rust',
  java: 'java', kt: 'kotlin', swift: 'swift', rb: 'ruby', php: 'php', cs: 'csharp', cpp: 'cpp', cc: 'cpp',
  c: 'c', h: 'c', hpp: 'cpp', scala: 'scala', ex: 'elixir', exs: 'elixir', vue: 'vue', svelte: 'svelte',
  json: 'json', yml: 'yaml', yaml: 'yaml', toml: 'toml', md: 'markdown', mdx: 'mdx', html: 'html',
  css: 'css', scss: 'scss', sql: 'sql', sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell',
  dockerfile: 'dockerfile', graphql: 'graphql', proto: 'protobuf', xml: 'xml', lua: 'lua', dart: 'dart',
};

export function languageForPath(path: string): string {
  const name = path.split('/').pop()?.toLowerCase() ?? '';
  if (name === 'dockerfile') return 'dockerfile';
  if (name === 'makefile') return 'makefile';
  return FENCE_LANG[name.split('.').pop() ?? ''] ?? '';
}

function withReadme(files: Record<string, string>, readme?: string): Array<[string, string]> {
  const entries = Object.entries(files);
  const hasReadme = entries.some(([p]) => /^readme(\.|$)/i.test(p));
  return readme && !hasReadme ? [['README.md', readme], ...entries] : entries;
}

/** Claude-optimized multi-document XML (Anthropic long-context prompting format). */
export function buildXmlDigest(
  metadata: RepoMetadata,
  treeText: string,
  files: Record<string, string>,
  readme?: string
): string {
  const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const docs = withReadme(files, readme).map(
    ([path, content], i) =>
      `<document index="${i + 2}">\n<source>${escapeAttr(path)}</source>\n<document_content>\n${content}\n</document_content>\n</document>`
  );
  return [
    `<documents repository="${escapeAttr(metadata.fullName)}" ref="${escapeAttr(metadata.ref || metadata.defaultBranch)}">`,
    `<document index="1">\n<source>DIRECTORY_STRUCTURE</source>\n<document_content>\nRepository: ${metadata.fullName}\nDescription: ${metadata.description}\nPrimary language: ${metadata.language}\n\n${treeText}\n</document_content>\n</document>`,
    ...docs,
    `</documents>`,
  ].join('\n');
}

/** Markdown code-block format (ChatGPT / Cursor friendly). */
export function buildMarkdownDigest(
  metadata: RepoMetadata,
  treeText: string,
  files: Record<string, string>,
  readme?: string
): string {
  const parts = [
    `# ${metadata.fullName}`,
    '',
    `> ${metadata.description}`,
    '',
    `- **URL:** ${metadata.htmlUrl}`,
    `- **Ref:** \`${metadata.ref || metadata.defaultBranch}\``,
    `- **Primary language:** ${metadata.language}`,
    '',
    '## Directory structure',
    '',
    '```text',
    treeText,
    '```',
    '',
    '## Files',
  ];
  for (const [path, content] of withReadme(files, readme)) {
    // Use a fence longer than any backtick run inside the file.
    const longest = Math.max(2, ...(content.match(/`+/g) ?? []).map((m) => m.length));
    const fence = '`'.repeat(longest + 1);
    parts.push('', `### \`${path}\``, '', `${fence}${languageForPath(path)}`, content, fence);
  }
  return parts.join('\n');
}

/**
 * Builds the full LLM-optimized prompt digest string
 */
export function buildPromptDigest(
  metadata: RepoMetadata,
  treeText: string,
  fileContents: Record<string, string>,
  readmeContent?: string
): string {
  const parts: string[] = [];

  parts.push(`================================================================`);
  parts.push(`Repository: ${metadata.fullName}`);
  parts.push(`URL: ${metadata.htmlUrl}`);
  parts.push(`Description: ${metadata.description}`);
  parts.push(`Primary Language: ${metadata.language}`);
  parts.push(`================================================================\n`);

  parts.push(`Directory Structure:`);
  parts.push(treeText);
  parts.push(`\n================================================================`);
  parts.push(`File Contents:`);
  parts.push(`================================================================\n`);

  if (readmeContent && !fileContents['README.md']) {
    parts.push(`================================================`);
    parts.push(`File: README.md`);
    parts.push(`================================================`);
    parts.push(readmeContent);
    parts.push(``);
  }

  for (const [path, content] of Object.entries(fileContents)) {
    parts.push(`================================================`);
    parts.push(`File: ${path}`);
    parts.push(`================================================`);
    parts.push(content);
    parts.push(``);
  }

  return parts.join('\n');
}
