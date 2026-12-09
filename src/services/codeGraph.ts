/**
 * Code dependency graph: parses import statements from fetched source files
 * (JS/TS, Python, Go, Rust), resolves them to files in the repository tree, and
 * computes graph analytics (PageRank, fan-in/out, import cycles, entry points,
 * external services). Everything here is evidence from code — no guessing.
 */
import type { RepoTreeItem } from '../types';

export type ExternalCategory =
  | 'database'
  | 'cache'
  | 'ai'
  | 'queue'
  | 'http'
  | 'auth'
  | 'cloud'
  | 'payments'
  | 'search'
  | 'messaging';

export interface FileEdge {
  from: string;
  to: string;
  /** 1-based line of the first import statement creating this edge. */
  line: number;
  specifier: string;
}

export interface ExternalUse {
  /** Package / module name as imported. */
  name: string;
  /** Human label, e.g. "PostgreSQL". Packages sharing a label are merged. */
  label: string;
  category: ExternalCategory;
  importers: string[];
}

export interface CodeGraph {
  /** Source files that were parsed. */
  files: string[];
  totalSourceFiles: number;
  edges: FileEdge[];
  out: Map<string, Set<string>>;
  in: Map<string, Set<string>>;
  /** Notable external services keyed by label. */
  externals: Map<string, ExternalUse>;
  /** All external packages per file (for the inspector). */
  externalsByFile: Map<string, string[]>;
  /** PageRank (importance of being depended upon), normalized so max = 1. */
  rank: Map<string, number>;
  /** Import cycles: strongly connected components with more than one file. */
  cycles: string[][];
  /** File → index of its cycle in `cycles`. */
  cycleOf: Map<string, number>;
  entryPoints: string[];
  /** First sentence of a file's leading doc comment / docstring. */
  docs: Map<string, string>;
  unresolved: number;
  /** A few unresolved relative imports (file: specifier) for diagnostics. */
  unresolvedSamples: string[];
}

/* ------------------------------------------------------------------ */
/* Language detection                                                   */
/* ------------------------------------------------------------------ */

type Lang = 'js' | 'py' | 'go' | 'rs';
const JS_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte'];

export function langOf(path: string): Lang | null {
  if (/\.(?:[cm]?[jt]sx?|vue|svelte)$/i.test(path) && !/\.d\.[cm]?ts$/i.test(path)) return 'js';
  if (/\.pyi?$/i.test(path)) return 'py';
  if (/\.go$/i.test(path)) return 'go';
  if (/\.rs$/i.test(path)) return 'rs';
  return null;
}

const IGNORED_DIR = /(^|\/)(node_modules|dist|build|out|\.next|vendor|third_party|__pycache__|\.venv|venv|target|coverage)\//;
const TEST_FILE = /(^|\/)(tests?|__tests__|spec|e2e|cypress|__mocks__|fixtures?|testdata)\/|[._-](test|spec)\.[a-z]+$|_test\.go$|(^|\/)test_[^/]+\.py$|(^|\/)conftest\.py$|(^|\/)tests?\.rs$/i;
/** Code that ships alongside the product but is not its architecture (docs snippets, demos, benchmarks…). */
const AUXILIARY_DIR = /(^|\/)(examples?|samples?|demos?|docs?(_src)?|documentation|tutorials?(_src)?|benchmarks?|bench|stories|storybook|\.storybook|playground|sandbox|website|scripts?|tools|\.github|\.husky)\//i;

/** Build/lint tooling configs are code, but not the system's architecture. */
const TOOLING_FILE = /(^|\/)\.[^/]+$|(^|\/)[\w-]+\.config\.[cm]?[jt]s$|(^|\/)(eslint|prettier|postcss|tailwind|babel|commitlint|lint-staged|stylelint|jest|vitest|playwright)rc(\.[a-z]+)?$|(^|\/)(gulpfile|gruntfile|setup)\.[cm]?[jt]s$/i;

export function isAnalyzableSource(path: string, includeAuxiliary = false): boolean {
  return (
    langOf(path) !== null &&
    !IGNORED_DIR.test(path) &&
    !TEST_FILE.test(path) &&
    !TOOLING_FILE.test(path) &&
    (includeAuxiliary || !AUXILIARY_DIR.test(path))
  );
}

/* ------------------------------------------------------------------ */
/* Helpers                                                              */
/* ------------------------------------------------------------------ */

const dirname = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

function normalize(path: string): string {
  const out: string[] = [];
  for (const seg of path.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

/** Blank out comments while preserving offsets (so line numbers stay correct). */
function stripJsComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, pre: string) => pre + ' '.repeat(m.length - pre.length));
}

function stripHashComments(src: string): string {
  return src.replace(/(^|[ \t])#[^\n]*/g, (m, pre: string) => pre + ' '.repeat(m.length - pre.length));
}

function lineAt(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i++) if (src.charCodeAt(i) === 10) line++;
  return line;
}

const NODE_BUILTINS = new Set(
  'assert async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns domain events fs http http2 https inspector module net os path perf_hooks process punycode querystring readline repl stream string_decoder sys timers tls trace_events tty url util v8 vm wasi worker_threads zlib'.split(' ')
);
const PY_STDLIB = new Set(
  '__future__ abc argparse array ast asyncio base64 binascii bisect builtins calendar cmath codecs collections colorsys concurrent configparser contextlib contextvars copy csv ctypes dataclasses datetime decimal difflib dis email enum errno faulthandler fcntl filecmp fnmatch fractions ftplib functools gc getopt getpass gettext glob gzip hashlib heapq hmac html http imaplib importlib inspect io ipaddress itertools json keyword linecache locale logging lzma mailbox math mimetypes mmap multiprocessing netrc numbers operator optparse os pathlib pdb pickle pkgutil platform plistlib pprint profile pstats pty queue quopri random re readline reprlib resource sched secrets select selectors shelve shlex shutil signal site smtplib socket socketserver sqlite3 ssl stat statistics string stringprep struct subprocess sys sysconfig tarfile tempfile textwrap threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc types typing typing_extensions unicodedata unittest urllib uuid venv warnings wave weakref webbrowser xml xmlrpc zipfile zipimport zlib zoneinfo'.split(' ')
);
const RUST_BUILTIN = new Set(['std', 'core', 'alloc', 'crate', 'self', 'super']);

/* ------------------------------------------------------------------ */
/* External service catalog                                             */
/* ------------------------------------------------------------------ */

const EXTERNAL_CATALOG: Array<[RegExp, string, ExternalCategory]> = [
  [/^(pg|postgres|pg-promise|psycopg2?|asyncpg|@neondatabase\/serverless|github\.com\/jackc\/pgx.*|github\.com\/lib\/pq)$/, 'PostgreSQL', 'database'],
  [/^(mysql2?|pymysql|mysqlclient|github\.com\/go-sql-driver\/mysql)$/, 'MySQL', 'database'],
  [/^(mongodb|mongoose|pymongo|motor|go\.mongodb\.org\/mongo-driver.*)$/, 'MongoDB', 'database'],
  [/^(sqlite3|better-sqlite3|@libsql\/client|aiosqlite|rusqlite)$/, 'SQLite', 'database'],
  [/^(@prisma\/client|prisma)$/, 'Prisma ORM', 'database'],
  [/^(drizzle-orm)$/, 'Drizzle ORM', 'database'],
  [/^(typeorm|sequelize|knex|kysely|objection|mikro-orm|@mikro-orm\/core)$/, 'SQL ORM', 'database'],
  [/^(sqlalchemy|sqlmodel|peewee|tortoise|gorm\.io\/gorm|diesel|sqlx|sea-orm)$/, 'SQL ORM', 'database'],
  [/^(@supabase\/supabase-js|supabase)$/, 'Supabase', 'database'],
  [/^(firebase|firebase-admin|@firebase\/.*|google\.cloud\.firestore)$/, 'Firebase', 'cloud'],
  [/^(duckdb|@duckdb\/.*)$/, 'DuckDB', 'database'],
  [/^(redis|ioredis|@upstash\/redis|aioredis|github\.com\/redis\/go-redis.*|github\.com\/go-redis\/redis.*)$/, 'Redis', 'cache'],
  [/^(memcached|pymemcache)$/, 'Memcached', 'cache'],
  [/^(openai)$/, 'OpenAI API', 'ai'],
  [/^(@anthropic-ai\/sdk|anthropic)$/, 'Anthropic API', 'ai'],
  [/^(@google\/genai|@google\/generative-ai|google-generativeai|google\.genai|google\.generativeai)$/, 'Google Gemini', 'ai'],
  [/^(langchain|@langchain\/.*|langchain_core|langchain_community|langgraph|@langchain\/langgraph)$/, 'LangChain', 'ai'],
  [/^(llama_index|llamaindex)$/, 'LlamaIndex', 'ai'],
  [/^(ai|@ai-sdk\/.*)$/, 'Vercel AI SDK', 'ai'],
  [/^(ollama|groq-sdk|groq|mistralai|@mistralai\/mistralai|cohere|cohere-ai|replicate|together)$/, 'LLM API', 'ai'],
  [/^(transformers|torch|tensorflow|@tensorflow\/tfjs|onnxruntime|onnxruntime-node|sentence_transformers)$/, 'ML Runtime', 'ai'],
  [/^(bullmq|bull|bee-queue|agenda|celery|rq|dramatiq|huey|kombu|amqplib|pika|kafkajs|confluent_kafka|nats|@aws-sdk\/client-sqs|github\.com\/hibiken\/asynq)$/, 'Job Queue', 'queue'],
  [/^(axios|node-fetch|got|ky|undici|superagent|requests|httpx|aiohttp|urllib3|reqwest)$/, 'HTTP Client', 'http'],
  [/^(next-auth|@auth\/.*|passport|passport-.*|jsonwebtoken|jose|@clerk\/.*|lucia|better-auth|authlib|jwt|pyjwt|python-jose|bcrypt|bcryptjs|argon2)$/, 'Auth', 'auth'],
  [/^(@aws-sdk\/.*|aws-sdk|boto3|botocore|aioboto3)$/, 'AWS', 'cloud'],
  [/^(@google-cloud\/.*|google\.cloud)$/, 'Google Cloud', 'cloud'],
  [/^(@azure\/.*|azure)$/, 'Azure', 'cloud'],
  [/^(cloudinary|uploadthing|@vercel\/blob)$/, 'File Storage', 'cloud'],
  [/^(stripe|@stripe\/.*|paypal-rest-sdk|@paypal\/.*|lemonsqueezy|@lemonsqueezy\/.*)$/, 'Payments', 'payments'],
  [/^(@elastic\/elasticsearch|elasticsearch|algoliasearch|meilisearch|typesense)$/, 'Search Engine', 'search'],
  [/^(@pinecone-database\/pinecone|pinecone|pinecone-client|chromadb|weaviate|weaviate-client|qdrant_client|@qdrant\/js-client-rest|pgvector|faiss)$/, 'Vector DB', 'search'],
  [/^(nodemailer|@sendgrid\/mail|sendgrid|resend|postmark|mailgun|smtplib)$/, 'Email', 'messaging'],
  [/^(twilio)$/, 'SMS (Twilio)', 'messaging'],
  [/^(@slack\/.*|slack_sdk|slack_bolt|discord\.js|discord|telegraf|grammy|telegram|python-telegram-bot)$/, 'Chat Platform', 'messaging'],
  [/^(socket\.io|socket\.io-client|ws|websockets|@socket\.io\/.*)$/, 'WebSockets', 'messaging'],
];

export function classifyExternal(name: string): { label: string; category: ExternalCategory } | null {
  for (const [re, label, category] of EXTERNAL_CATALOG) if (re.test(name)) return { label, category };
  return null;
}

/* ------------------------------------------------------------------ */
/* Resolution context                                                   */
/* ------------------------------------------------------------------ */

interface Resolver {
  fileSet: Set<string>;
  dirFiles: Map<string, string[]>;
  aliases: Array<{ prefix: string; targets: string[] }>;
  workspaces: Map<string, string>;
  pyRoots: string[];
  pyTopPackages: Set<string>;
  goModule: string | null;
  rustCrate: string | null;
}

function stripJsonComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"\\])\/\/[^\n]*/g, '$1').replace(/,(\s*[}\]])/g, '$1');
}

function buildResolver(tree: RepoTreeItem[], contents: Record<string, string>): Resolver {
  const files = tree.filter((t) => t.type === 'blob').map((t) => t.path);
  const fileSet = new Set(files);
  const dirFiles = new Map<string, string[]>();
  for (const f of files) {
    const d = dirname(f);
    if (!dirFiles.has(d)) dirFiles.set(d, []);
    dirFiles.get(d)!.push(f);
  }

  // tsconfig/jsconfig path aliases (any loaded config, relative to its directory)
  const aliases: Resolver['aliases'] = [];
  for (const [path, text] of Object.entries(contents)) {
    if (!/(^|\/)(tsconfig|jsconfig)[^/]*\.json$/.test(path)) continue;
    try {
      const json = JSON.parse(stripJsonComments(text));
      const base = normalize(`${dirname(path)}/${json.compilerOptions?.baseUrl ?? '.'}`);
      for (const [key, targets] of Object.entries<string[]>(json.compilerOptions?.paths ?? {})) {
        aliases.push({
          prefix: key.replace(/\*$/, ''),
          targets: targets.map((t) => normalize(`${base}/${t.replace(/\*$/, '')}`)),
        });
      }
    } catch {
      // malformed tsconfig: ignore
    }
  }
  // Conventional aliases when no config was loaded
  const hasSrc = files.some((f) => f.startsWith('src/'));
  aliases.push({ prefix: '@/', targets: [hasSrc ? 'src' : ''] }, { prefix: '~/', targets: [hasSrc ? 'src' : ''] }, { prefix: '#/', targets: [hasSrc ? 'src' : ''] });
  aliases.sort((a, b) => b.prefix.length - a.prefix.length);

  // Monorepo workspace packages: name → directory
  const workspaces = new Map<string, string>();
  for (const [path, text] of Object.entries(contents)) {
    if (!path.endsWith('package.json') || !path.includes('/')) continue;
    try {
      const name = JSON.parse(text).name;
      if (typeof name === 'string') workspaces.set(name, dirname(path));
    } catch {
      // ignore
    }
  }

  // Python package roots: directories that contain top-level packages
  const pyInits = files.filter((f) => f.endsWith('__init__.py'));
  const pyTopPackages = new Set<string>();
  const pyRoots = new Set<string>(['']);
  for (const init of pyInits) {
    const pkgDir = dirname(init);
    const parent = dirname(pkgDir);
    if (!fileSet.has(`${parent ? parent + '/' : ''}__init__.py`)) {
      pyRoots.add(parent);
      pyTopPackages.add(pkgDir.split('/').pop()!);
    }
  }
  for (const f of files) if (f.endsWith('.py') && !f.includes('/')) pyTopPackages.add(f.replace(/\.py$/, ''));
  ['src', 'lib', 'python'].forEach((r) => files.some((f) => f.startsWith(`${r}/`) && f.endsWith('.py')) && pyRoots.add(r));

  const goMod = contents['go.mod'];
  const goModule = goMod?.match(/^\s*module\s+(\S+)/m)?.[1] ?? null;
  // Binaries reach their own library through the crate name (`use my_crate::x`).
  const cargoName = contents['Cargo.toml']?.match(/\[package\][^[]*?\bname\s*=\s*"([^"]+)"/)?.[1];
  const rustCrate = cargoName ? cargoName.replace(/-/g, '_') : null;

  return { fileSet, dirFiles, aliases, workspaces, pyRoots: [...pyRoots], pyTopPackages, goModule, rustCrate };
}

function tryJsFile(r: Resolver, base: string): string | null {
  if (r.fileSet.has(base) && langOf(base)) return base;
  // ESM TypeScript: "./x.js" refers to "./x.ts"
  const swapped = base.replace(/\.(m|c)?jsx?$/, '');
  if (swapped !== base) {
    for (const ext of ['.ts', '.tsx', '.mts', '.cts']) if (r.fileSet.has(swapped + ext)) return swapped + ext;
  }
  for (const ext of JS_EXTS) if (r.fileSet.has(base + ext)) return base + ext;
  for (const ext of JS_EXTS) if (r.fileSet.has(`${base}/index${ext}`)) return `${base}/index${ext}`;
  return null;
}

function packageName(spec: string): string {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

type Resolved = { internal: string } | { external: string } | null;

function resolveJs(r: Resolver, spec: string, from: string): Resolved {
  if (!spec || /^(https?:|data:|virtual:|\0|\/\/)/.test(spec) || spec.startsWith('node:')) return null;
  if (spec.startsWith('.')) {
    const hit = tryJsFile(r, normalize(`${dirname(from)}/${spec}`));
    return hit ? { internal: hit } : null;
  }
  if (spec.startsWith('/')) {
    const hit = tryJsFile(r, normalize(spec));
    return hit ? { internal: hit } : null;
  }
  for (const a of r.aliases) {
    if (!spec.startsWith(a.prefix)) continue;
    const rest = spec.slice(a.prefix.length);
    for (const t of a.targets) {
      const hit = tryJsFile(r, normalize(`${t}/${rest}`));
      if (hit) return { internal: hit };
    }
  }
  // Path-alias style specifiers are always internal; if they did not resolve, they are unresolved — never a package.
  if (/^[~#]/.test(spec) || spec.startsWith('@/')) return null;
  const pkg = packageName(spec);
  const ws = r.workspaces.get(pkg);
  if (ws !== undefined) {
    const sub = spec.slice(pkg.length).replace(/^\//, '');
    const hit =
      tryJsFile(r, normalize(`${ws}/${sub}`)) ??
      tryJsFile(r, normalize(`${ws}/src/${sub || 'index'}`)) ??
      tryJsFile(r, normalize(`${ws}/src`)) ??
      tryJsFile(r, normalize(ws));
    if (hit) return { internal: hit };
  }
  // baseUrl-style bare import ("components/Button") that exists under src/
  const viaSrc = tryJsFile(r, normalize(`src/${spec}`));
  if (viaSrc && !NODE_BUILTINS.has(pkg)) return { internal: viaSrc };
  if (NODE_BUILTINS.has(pkg)) return null;
  return { external: pkg };
}

function tryPyModule(r: Resolver, modPath: string): string | null {
  for (const root of r.pyRoots) {
    const base = normalize(`${root}/${modPath}`);
    if (r.fileSet.has(`${base}.py`)) return `${base}.py`;
    if (r.fileSet.has(`${base}/__init__.py`)) return `${base}/__init__.py`;
  }
  return null;
}

function resolvePy(r: Resolver, module: string, names: string[], from: string): Resolved[] {
  const level = module.match(/^\.*/)![0].length;
  const modName = module.slice(level);
  const modPath = modName.replace(/\./g, '/');
  if (level > 0) {
    let base = dirname(from);
    for (let i = 1; i < level; i++) base = dirname(base);
    const prefix = normalize(`${base}/${modPath}`);
    const subs = names
      .map((n) => {
        const p = normalize(`${prefix}/${n}`);
        return r.fileSet.has(`${p}.py`) ? `${p}.py` : r.fileSet.has(`${p}/__init__.py`) ? `${p}/__init__.py` : null;
      })
      .filter((x): x is string => Boolean(x));
    if (subs.length) return subs.map((s) => ({ internal: s }));
    const self = r.fileSet.has(`${prefix}.py`) ? `${prefix}.py` : r.fileSet.has(`${prefix}/__init__.py`) ? `${prefix}/__init__.py` : null;
    return self ? [{ internal: self }] : [];
  }
  const top = modName.split('.')[0];
  if (PY_STDLIB.has(top)) return [];
  const subs = names.map((n) => tryPyModule(r, `${modPath}/${n}`)).filter((x): x is string => Boolean(x));
  if (subs.length) return subs.map((s) => ({ internal: s }));
  // Longest importable prefix: a.b.c → a/b/c, a/b, a
  const segs = modPath.split('/');
  for (let i = segs.length; i > 0; i--) {
    const hit = tryPyModule(r, segs.slice(0, i).join('/'));
    if (hit) return [{ internal: hit }];
  }
  if (r.pyTopPackages.has(top)) return [];
  // google.genai / google.cloud keep two segments so they can be classified
  const ext = top === 'google' ? modName.split('.').slice(0, 2).join('.') : top;
  return [{ external: ext }];
}

function goRepresentative(r: Resolver, dir: string): string | null {
  const files = (r.dirFiles.get(dir) ?? []).filter((f) => f.endsWith('.go') && !f.endsWith('_test.go'));
  if (!files.length) return null;
  const name = dir.split('/').pop();
  return files.find((f) => f.endsWith(`/${name}.go`)) ?? files.find((f) => f.endsWith('/main.go')) ?? files.sort()[0];
}

/* ------------------------------------------------------------------ */
/* Parsing                                                              */
/* ------------------------------------------------------------------ */

interface RawImport {
  resolved: Resolved;
  line: number;
  specifier: string;
}

function parseJs(r: Resolver, path: string, text: string): RawImport[] {
  const src = stripJsComments(text);
  const out: RawImport[] = [];
  const patterns = [
    /(?:^|[;\n}])\s*import\s+(?:type\s+)?(?:[\w*${}\s,]+?\s+from\s+)?['"]([^'"\n]+)['"]/g,
    /(?:^|[;\n}])\s*export\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\s+['"]([^'"\n]+)['"]/g,
    /\b(?:require|import)\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of src.matchAll(re)) {
      out.push({ resolved: resolveJs(r, m[1], path), line: lineAt(src, m.index ?? 0), specifier: m[1] });
    }
  }
  return out;
}

function parsePy(r: Resolver, path: string, text: string): RawImport[] {
  const src = stripHashComments(text);
  const out: RawImport[] = [];
  for (const m of src.matchAll(/^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n]+)/gm)) {
    const names = m[2]
      .replace(/[()\\]/g, ' ')
      .split(',')
      .map((n) => n.trim().split(/\s+/)[0])
      .filter((n) => n && n !== '*');
    for (const res of resolvePy(r, m[1], names, path)) out.push({ resolved: res, line: lineAt(src, m.index ?? 0), specifier: m[1] });
  }
  for (const m of src.matchAll(/^[ \t]*import[ \t]+([\w.]+(?:[ \t]+as[ \t]+\w+)?(?:[ \t]*,[ \t]*[\w.]+(?:[ \t]+as[ \t]+\w+)?)*)/gm)) {
    for (const part of m[1].split(',')) {
      const mod = part.trim().split(/\s+/)[0];
      for (const res of resolvePy(r, mod, [], path)) out.push({ resolved: res, line: lineAt(src, m.index ?? 0), specifier: mod });
    }
  }
  return out;
}

function parseGo(r: Resolver, path: string, text: string): RawImport[] {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/\/\/[^\n]*/g, '');
  const out: RawImport[] = [];
  const specs: Array<[string, number]> = [];
  for (const m of src.matchAll(/^\s*import\s+(?:[\w.]+\s+)?"([^"]+)"/gm)) specs.push([m[1], lineAt(src, m.index ?? 0)]);
  for (const block of src.matchAll(/^\s*import\s*\(([\s\S]*?)\)/gm)) {
    const startLine = lineAt(src, block.index ?? 0);
    block[1].split('\n').forEach((l, i) => {
      const m = l.match(/"([^"]+)"/);
      if (m) specs.push([m[1], startLine + i]);
    });
  }
  for (const [spec, line] of specs) {
    let resolved: Resolved = null;
    if (r.goModule && (spec === r.goModule || spec.startsWith(`${r.goModule}/`))) {
      const rep = goRepresentative(r, spec.slice(r.goModule.length + 1));
      resolved = rep && rep !== path ? { internal: rep } : null;
    } else if (spec.includes('.')) {
      const parts = spec.split('/');
      resolved = { external: parts[0].includes('.') && parts.length >= 3 ? parts.slice(0, 3).join('/') : spec };
    }
    out.push({ resolved, line, specifier: spec });
  }
  return out;
}

function parseRust(r: Resolver, path: string, text: string): RawImport[] {
  const src = stripJsComments(text);
  const out: RawImport[] = [];
  const dir = dirname(path);
  const crateRoot = path.includes('src/') ? path.slice(0, path.indexOf('src/') + 3) : dir;
  for (const m of src.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/gm)) {
    const own = /\/(main|lib|mod)\.rs$/.test(`/${path}`) ? dir : normalize(`${dir}/${path.split('/').pop()!.replace(/\.rs$/, '')}`);
    const cand = [`${own}/${m[1]}.rs`, `${own}/${m[1]}/mod.rs`].map(normalize).find((c) => r.fileSet.has(c));
    out.push({ resolved: cand ? { internal: cand } : null, line: lineAt(src, m.index ?? 0), specifier: `mod ${m[1]}` });
  }
  for (const m of src.matchAll(/^\s*(?:pub\s+)?use\s+([\w:]+)/gm)) {
    const segs = m[1].split('::');
    const ownCrate = r.rustCrate !== null && segs[0] === r.rustCrate;
    if (segs[0] === 'crate' || ownCrate) {
      const root = ownCrate ? 'src' : crateRoot;
      let hit: string | null = null;
      for (let i = segs.length; i > 1 && !hit; i--) {
        const p = normalize(`${root}/${segs.slice(1, i).join('/')}`);
        hit = r.fileSet.has(`${p}.rs`) ? `${p}.rs` : r.fileSet.has(`${p}/mod.rs`) ? `${p}/mod.rs` : null;
      }
      if (!hit && ownCrate && r.fileSet.has('src/lib.rs')) hit = 'src/lib.rs';
      out.push({ resolved: hit && hit !== path ? { internal: hit } : null, line: lineAt(src, m.index ?? 0), specifier: m[1] });
    } else if (!RUST_BUILTIN.has(segs[0])) {
      out.push({ resolved: { external: segs[0].replace(/_/g, '-') }, line: lineAt(src, m.index ?? 0), specifier: m[1] });
    }
  }
  return out;
}

function extractDoc(path: string, text: string): string | null {
  const head = text.slice(0, 3000);
  let raw: string | undefined;
  const lang = langOf(path);
  if (lang === 'py') raw = head.match(/^\s*(?:#[^\n]*\n\s*)*(?:"""|''')([\s\S]*?)(?:"""|''')/)?.[1];
  else if (lang === 'go') raw = head.match(/((?:^\/\/[^\n]*\n)+)\s*package\s/m)?.[1]?.replace(/^\/\/\s?/gm, '');
  else {
    raw = head.match(/^\s*(?:(?:'use [a-z]+'|"use [a-z]+");?\s*)?\/\*\*?([\s\S]*?)\*\//)?.[1]?.replace(/^\s*\*\s?/gm, '');
    raw ??= head.match(/^((?:\s*\/\/[^\n]*\n)+)/)?.[1]?.replace(/^\s*\/\/\s?/gm, '');
  }
  if (!raw) return null;
  const text1 = raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^(@|eslint|prettier|copyright|license|spdx|#!|ts-|tslint|biome|jshint|\$)/i.test(l))
    .join(' ');
  const sentence = text1.match(/^(.{20,180}?[.!?])(\s|$)/)?.[1] ?? text1.slice(0, 160);
  return sentence.length >= 12 ? sentence : null;
}

/* ------------------------------------------------------------------ */
/* Analytics                                                            */
/* ------------------------------------------------------------------ */

function pageRank(files: string[], out: Map<string, Set<string>>): Map<string, number> {
  const n = files.length;
  const rank = new Map(files.map((f) => [f, 1 / Math.max(1, n)]));
  const d = 0.85;
  for (let iter = 0; iter < 30; iter++) {
    const next = new Map(files.map((f) => [f, (1 - d) / n]));
    let dangling = 0;
    for (const f of files) {
      const targets = out.get(f);
      if (!targets || targets.size === 0) dangling += rank.get(f)!;
      else for (const t of targets) next.set(t, next.get(t)! + (d * rank.get(f)!) / targets.size);
    }
    for (const f of files) next.set(f, next.get(f)! + (d * dangling) / n);
    rank.clear();
    next.forEach((v, k) => rank.set(k, v));
  }
  const max = Math.max(1e-12, ...rank.values());
  rank.forEach((v, k) => rank.set(k, v / max));
  return rank;
}

/** Tarjan's strongly connected components (iterative, safe for deep graphs). */
function findCycles(files: string[], out: Map<string, Set<string>>): string[][] {
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const result: string[][] = [];

  for (const start of files) {
    if (idx.has(start)) continue;
    const work: Array<{ v: string; it: Iterator<string> }> = [];
    const visit = (v: string) => {
      idx.set(v, index);
      low.set(v, index);
      index++;
      stack.push(v);
      onStack.add(v);
      work.push({ v, it: (out.get(v) ?? new Set<string>()).values() });
    };
    visit(start);
    while (work.length) {
      const frame = work[work.length - 1];
      const nxt = frame.it.next();
      if (!nxt.done) {
        const w = nxt.value;
        if (!idx.has(w)) visit(w);
        else if (onStack.has(w)) low.set(frame.v, Math.min(low.get(frame.v)!, idx.get(w)!));
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1].v;
        low.set(parent, Math.min(low.get(parent)!, low.get(frame.v)!));
      }
      if (low.get(frame.v) === idx.get(frame.v)) {
        const comp: string[] = [];
        let w: string;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          comp.push(w);
        } while (w !== frame.v);
        if (comp.length > 1) result.push(comp.sort());
      }
    }
  }
  return result.sort((a, b) => b.length - a.length);
}

/** File routes that serve machines (sitemap.xml, llms.txt, OG images…), not people. */
export function isMachineEndpoint(path: string): boolean {
  return /\/[^/]+\.(md|txt|xml|json|ico|png|webmanifest)\//.test(path) || /\/(opengraph-image|twitter-image|sitemap|robots|manifest|icon|apple-icon|\.well-known)(\/|\.|$)/.test(path);
}

/** Likely user-facing entry files, worth fetching first. */
const ENTRY_SEED = /(^|\/)(app\/(page|layout)|pages\/(index|_app)|main|__main__|cli|server|app|index|manage)\.[a-z]+$|(^|\/)cmd\/[^/]+\/main\.go$|(^|\/)src\/(main|lib)\.rs$/;

const ENTRY_NAME = /^(main|index|app|server|cli|__main__|manage|wsgi|asgi|program|bootstrap|entry|start)\.[a-z]+$/i;

function detectEntryPoints(files: string[], inMap: Map<string, Set<string>>, out: Map<string, Set<string>>): string[] {
  const fanOut = (f: string) => out.get(f)?.size ?? 0;
  const entries = files.filter((f) => {
    const name = f.split('/').pop()!;
    const depth = f.split('/').length;
    const noImporters = (inMap.get(f)?.size ?? 0) === 0;
    if (/(^|\/)cmd\/[^/]+\/main\.go$/.test(f) || /(^|\/)src\/(main|bin\/[^/]+)\.rs$/.test(f)) return true;
    if (/(^|\/)app\/(.*\/)?(page|layout|route)\.[jt]sx?$/.test(f) && depth <= 4) return /layout|route/.test(name) || depth <= 3;
    if (ENTRY_NAME.test(name) && depth <= 3 && noImporters && fanOut(f) > 0) return true;
    return false;
  });
  // User-facing entries first (root page/layout, CLI mains), machine endpoints (sitemap.xml, llms.txt…) last,
  // then by how much code each one orchestrates.
  const priority = (f: string) =>
    (/(^|\/)app\/(page|layout)\.[jt]sx?$/.test(f) ? 100 : 0) +
    (/(^|\/)(main|__main__|cli|server|app|index)\.[a-z]+$/.test(f) && f.split('/').length <= 2 ? 60 : 0) +
    (/\/app\/api\//.test(f) ? 10 : 0) -
    (isMachineEndpoint(f) ? 80 : 0) +
    Math.min(fanOut(f), 20);
  return entries.sort((a, b) => priority(b) - priority(a)).slice(0, 8);
}

/* ------------------------------------------------------------------ */
/* Public API                                                           */
/* ------------------------------------------------------------------ */

const MAX_PARSE_CHARS = 250_000;

/** Repos whose code lives mostly in examples/docs (e.g. a docs-only repo) analyze everything. */
function shouldIncludeAuxiliary(tree: RepoTreeItem[]): boolean {
  const blobs = tree.filter((t) => t.type === 'blob');
  return blobs.filter((t) => isAnalyzableSource(t.path)).length < 5;
}

export function buildCodeGraph(tree: RepoTreeItem[], contents: Record<string, string>): CodeGraph {
  const r = buildResolver(tree, contents);
  const aux = shouldIncludeAuxiliary(tree);
  const totalSourceFiles = tree.filter((t) => t.type === 'blob' && isAnalyzableSource(t.path, aux)).length;
  const files = Object.keys(contents)
    .filter((p) => isAnalyzableSource(p, aux) && r.fileSet.has(p) && contents[p].length <= MAX_PARSE_CHARS)
    .sort();
  const fileSet = new Set(files);

  const out = new Map<string, Set<string>>();
  const inMap = new Map<string, Set<string>>();
  const edges: FileEdge[] = [];
  const externals = new Map<string, ExternalUse>();
  const externalsByFile = new Map<string, string[]>();
  const docs = new Map<string, string>();
  let unresolved = 0;
  const unresolvedSamples: string[] = [];

  for (const path of files) {
    const text = contents[path];
    const lang = langOf(path)!;
    const imports = lang === 'js' ? parseJs(r, path, text) : lang === 'py' ? parsePy(r, path, text) : lang === 'go' ? parseGo(r, path, text) : parseRust(r, path, text);
    const doc = extractDoc(path, text);
    if (doc) docs.set(path, doc);

    const seen = new Set<string>();
    const exts = new Set<string>();
    for (const imp of imports) {
      if (!imp.resolved) {
        // Assets/styles/data imports are expected to be non-code; only count missing code modules.
        if (imp.specifier.startsWith('.') && !NON_CODE_IMPORT.test(imp.specifier)) {
          unresolved++;
          if (unresolvedSamples.length < 15) unresolvedSamples.push(`${path}: ${imp.specifier}`);
        }
        continue;
      }
      if ('external' in imp.resolved) {
        const name = imp.resolved.external;
        exts.add(name);
        const cls = classifyExternal(name);
        if (cls) {
          const use = externals.get(cls.label) ?? { name, label: cls.label, category: cls.category, importers: [] };
          if (!use.importers.includes(path)) use.importers.push(path);
          externals.set(cls.label, use);
        }
        continue;
      }
      const to = imp.resolved.internal;
      // Only edges between analyzed files are meaningful for analytics; others still count as resolved.
      if (to === path || seen.has(to) || !fileSet.has(to)) continue;
      seen.add(to);
      edges.push({ from: path, to, line: imp.line, specifier: imp.specifier });
      if (!out.has(path)) out.set(path, new Set());
      out.get(path)!.add(to);
      if (!inMap.has(to)) inMap.set(to, new Set());
      inMap.get(to)!.add(path);
    }
    if (exts.size) externalsByFile.set(path, [...exts].sort());
  }

  const rank = pageRank(files, out);
  const cycles = findCycles(files, out);
  const cycleOf = new Map<string, number>();
  cycles.forEach((c, i) => c.forEach((f) => cycleOf.set(f, i)));

  return {
    files,
    totalSourceFiles,
    edges,
    out,
    in: inMap,
    externals,
    externalsByFile,
    rank,
    cycles,
    cycleOf,
    entryPoints: detectEntryPoints(files, inMap, out),
    docs,
    unresolved,
    unresolvedSamples,
  };
}

const NON_CODE_IMPORT = /\.(css|scss|sass|less|styl|svg|png|jpe?g|gif|webp|avif|ico|json|md|mdx|html|txt|wasm|woff2?|ttf|glsl|vert|frag|yaml|yml|toml|csv)(\?.*)?$/i;

/* ------------------------------------------------------------------ */
/* Import-guided sampling                                               */
/* ------------------------------------------------------------------ */

function parseFile(r: Resolver, path: string, text: string): RawImport[] {
  const lang = langOf(path);
  if (lang === 'js') return parseJs(r, path, text);
  if (lang === 'py') return parsePy(r, path, text);
  if (lang === 'go') return parseGo(r, path, text);
  if (lang === 'rs') return parseRust(r, path, text);
  return [];
}

/** Internal files imported by fetched code that have not been fetched yet, with reference counts. */
export function discoverUnfetchedImports(tree: RepoTreeItem[], contents: Record<string, string>): Map<string, number> {
  const r = buildResolver(tree, contents);
  const aux = shouldIncludeAuxiliary(tree);
  const sizes = new Map(tree.map((t) => [t.path, t.size ?? 0]));
  const wanted = new Map<string, number>();
  for (const [path, text] of Object.entries(contents)) {
    if (!isAnalyzableSource(path, true) || text.length > MAX_PARSE_CHARS) continue;
    for (const imp of parseFile(r, path, text)) {
      if (!imp.resolved || !('internal' in imp.resolved)) continue;
      const to = imp.resolved.internal;
      if (contents[to] !== undefined || !isAnalyzableSource(to, aux) || (sizes.get(to) ?? 0) > MAX_PARSE_CHARS) continue;
      wanted.set(to, (wanted.get(to) ?? 0) + 1);
    }
  }
  return wanted;
}

export interface CrawlOptions {
  /** Total source files to hold after the crawl (configs not counted). */
  budget: number;
  /** Already-fetched contents to extend (e.g. for a deep scan). */
  initial?: Record<string, string>;
  /** Path importance for seeding (higher = more central by name/location). */
  score: (path: string) => number;
  onProgress?: (fetched: number, budget: number) => void;
}

/**
 * Build the analysis sample by following imports instead of guessing by filename:
 *  1. seed with configs, the best-scored files, and the best file of every top-level module (breadth);
 *  2. repeatedly fetch the not-yet-fetched files that fetched code imports, most-referenced first.
 * The result is the connected core of the codebase, so the import graph is dense and representative.
 */
export async function crawlArchitectureSample(
  tree: RepoTreeItem[],
  fetchMany: (paths: string[]) => Promise<Record<string, string>>,
  options: CrawlOptions
): Promise<Record<string, string>> {
  const contents: Record<string, string> = { ...options.initial };
  const sourceCount = () => Object.keys(contents).filter((p) => isAnalyzableSource(p, true)).length;
  const ranked = analysisCandidates(tree, options.score);
  const attempted = new Set(Object.keys(contents));
  const fetchInto = async (paths: string[]) => {
    const fresh = paths.filter((p) => !attempted.has(p));
    if (!fresh.length) return 0;
    fresh.forEach((p) => attempted.add(p)); // never retry a file that failed to download
    Object.assign(contents, await fetchMany(fresh));
    options.onProgress?.(sourceCount(), options.budget);
    return fresh.length;
  };

  // Configs first: tsconfig paths / go.mod / Cargo.toml are needed to resolve imports.
  const configs = tree.filter((t) => t.type === 'blob' && CONFIG_FILES_FOR_ANALYSIS.test(t.path)).map((t) => t.path).slice(0, 12);
  const seedCount = Math.max(12, Math.round(options.budget * 0.3));
  const topModules = new Map<string, string>();
  for (const p of ranked) {
    const mod = p.split('/').slice(0, p.split('/').length > 2 ? 2 : 1).join('/');
    if (!topModules.has(mod)) topModules.set(mod, p);
  }
  const entrySeeds = ranked.filter((p) => ENTRY_SEED.test(p) && p.split('/').length <= 4 && !isMachineEndpoint(p)).slice(0, 8);
  const seeds = [...new Set([...entrySeeds, ...ranked.slice(0, seedCount), ...[...topModules.values()].slice(0, 16)])];
  await fetchInto([...configs, ...seeds].slice(0, configs.length + Math.max(0, options.budget - sourceCount())));

  for (let round = 0; round < 8 && sourceCount() < options.budget; round++) {
    const wanted = [...discoverUnfetchedImports(tree, contents).entries()]
      .sort((a, b) => b[1] - a[1] || options.score(b[0]) - options.score(a[0]))
      .map(([p]) => p);
    const room = options.budget - sourceCount();
    // When imports are exhausted, widen with the next best-ranked files (unexplored modules).
    const fresh = (list: string[]) => list.filter((p) => !attempted.has(p));
    const next = fresh(wanted).length ? fresh(wanted).slice(0, Math.min(room, 60)) : fresh(ranked).slice(0, Math.min(room, 30));
    if (!next.length || (await fetchInto(next)) === 0) break;
  }
  return contents;
}

/** Is there an import (either direction) between files under pathA and pathB (files or directories)? */
export function findImportEvidence(cg: CodeGraph, pathA: string, pathB: string): FileEdge | null {
  const under = (file: string, p: string) => file === p || file.startsWith(`${p.replace(/\/$/, '')}/`);
  for (const e of cg.edges) {
    if ((under(e.from, pathA) && under(e.to, pathB)) || (under(e.from, pathB) && under(e.to, pathA))) return e;
  }
  return null;
}

/** Source paths worth fetching for analysis, best first. */
export function analysisCandidates(tree: RepoTreeItem[], score: (path: string) => number): string[] {
  const aux = shouldIncludeAuxiliary(tree);
  return tree
    .filter((t) => t.type === 'blob' && isAnalyzableSource(t.path, aux) && (t.size ?? 0) <= MAX_PARSE_CHARS)
    .map((t) => t.path)
    .sort((a, b) => score(b) - score(a));
}

export const CONFIG_FILES_FOR_ANALYSIS = /^(?:[^/]+\/)?(?:package\.json|tsconfig[^/]*\.json|jsconfig\.json)$|^(go\.mod|Cargo\.toml|pyproject\.toml|requirements\.txt|setup\.py)$/;
