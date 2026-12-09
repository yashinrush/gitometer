import type {
  AgentRulesFlavor,
  ArchitectureDecisionRecord,
  ArchitectureGraph,
  RepoMetadata,
  RepoTreeItem,
  ReversePromptResult,
} from '../types';
import { rankSourcePaths } from './diagramEngine';

/* ------------------------------------------------------------------ */
/* Repository signals                                                   */
/* ------------------------------------------------------------------ */

export interface RepoSignals {
  paths: string[];
  /** Paths excluding examples, docs, tests and fixtures — used as architecture evidence. */
  primaryPaths: string[];
  /** All declared dependencies (runtime + dev + peer). */
  deps: Set<string>;
  /** Runtime dependencies only (package.json `dependencies`, Python/Go/Rust manifests). */
  runtimeDeps: Set<string>;
  scripts: Record<string, string>;
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun' | 'pip' | 'poetry' | 'uv' | 'cargo' | 'go' | null;
  hasManifestContent: boolean;
}

function parsePythonDeps(text: string): string[] {
  const names: string[] = [];
  for (const line of text.split('\n')) {
    const m = line.trim().match(/^["']?([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?\s*(?:[<>=!~;].*)?["']?,?$/);
    if (m && !line.trim().startsWith('#') && !/^(name|version|description|requires-python|readme|license)\b/.test(m[1])) {
      names.push(m[1].toLowerCase());
    }
  }
  return names;
}

export function collectSignals(tree: RepoTreeItem[], contents: Record<string, string>): RepoSignals {
  const paths = tree.filter((t) => t.type === 'blob').map((t) => t.path);
  const primaryPaths = paths.filter((p) => !NON_PRIMARY.test(p));
  const has = (re: RegExp) => paths.some((p) => re.test(p));
  const deps = new Set<string>();
  const runtimeDeps = new Set<string>();
  let scripts: Record<string, string> = {};
  let hasManifestContent = false;

  const pkg = contents['package.json'];
  if (pkg) {
    try {
      const json = JSON.parse(pkg);
      hasManifestContent = true;
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
        Object.keys(json[field] ?? {}).forEach((d) => deps.add(d.toLowerCase()));
      }
      Object.keys(json.dependencies ?? {}).forEach((d) => runtimeDeps.add(d.toLowerCase()));
      scripts = json.scripts ?? {};
    } catch {
      // ignore malformed package.json
    }
  }
  for (const file of ['requirements.txt', 'pyproject.toml', 'requirements-dev.txt']) {
    if (contents[file]) {
      hasManifestContent = true;
      parsePythonDeps(contents[file]).forEach((d) => {
        deps.add(d);
        if (!file.includes('dev')) runtimeDeps.add(d);
      });
    }
  }
  if (contents['go.mod']) {
    hasManifestContent = true;
    for (const m of contents['go.mod'].matchAll(/^\s*([\w.-]+\/[\w./-]+)\s+v/gm)) {
      deps.add(m[1].toLowerCase());
      runtimeDeps.add(m[1].toLowerCase());
    }
  }
  if (contents['Cargo.toml']) {
    hasManifestContent = true;
    for (const m of contents['Cargo.toml'].matchAll(/^\s*([a-z0-9_-]+)\s*=/gim)) {
      deps.add(m[1].toLowerCase());
      runtimeDeps.add(m[1].toLowerCase());
    }
  }

  const packageManager: RepoSignals['packageManager'] = has(/^pnpm-lock\.yaml$/)
    ? 'pnpm'
    : has(/^yarn\.lock$/)
    ? 'yarn'
    : has(/^bun\.lockb?$/)
    ? 'bun'
    : has(/^package(-lock)?\.json$/)
    ? 'npm'
    : has(/^uv\.lock$/)
    ? 'uv'
    : has(/^poetry\.lock$/)
    ? 'poetry'
    : has(/^(requirements[^/]*\.txt|pyproject\.toml|setup\.py)$/)
    ? 'pip'
    : has(/^Cargo\.toml$/)
    ? 'cargo'
    : has(/^go\.mod$/)
    ? 'go'
    : null;

  return { paths, primaryPaths, deps, runtimeDeps, scripts, packageManager, hasManifestContent };
}

const NON_PRIMARY = /(^|\/)(examples?|demos?|samples?|docs?|documentation|website|tests?|__tests__|spec|e2e|fixtures?|testdata|playground|sandbox|benchmarks?|\.github)\//i;
/** Evidence paths: ignores examples/docs/tests so sample apps don't masquerade as the project's architecture. */
const pathMatches = (s: RepoSignals, re: RegExp, limit = 3) => s.primaryPaths.filter((p) => re.test(p)).slice(0, limit);
const hasRuntimeDep = (s: RepoSignals, ...names: string[]) => names.some((n) => s.runtimeDeps.has(n));
const STATE_LIBRARIES = new Set(['redux', 'zustand', 'jotai', 'recoil', 'mobx', 'pinia', 'vuex', 'valtio', 'xstate', 'effector']);
const hasDep = (s: RepoSignals, ...names: string[]) => names.some((n) => s.deps.has(n));

/* ------------------------------------------------------------------ */
/* Architecture Decision Records                                        */
/* ------------------------------------------------------------------ */

interface AdrCandidate extends Omit<ArchitectureDecisionRecord, 'id' | 'status'> {
  confidence: number;
}

function detectFrontend(s: RepoSignals): AdrCandidate | null {
  const next = pathMatches(s, /(^|\/)next\.config\.[cm]?[jt]s$/);
  if (next.length || hasDep(s, 'next')) {
    return {
      title: 'Use Next.js as the application framework',
      context: 'The product needs server-rendered and client-interactive pages, routing, and an API surface without maintaining a separate backend for the web tier.',
      decision: 'Adopt Next.js (React) with file-system routing; colocate UI routes and server handlers in the same project.',
      consequences: ['+ SSR/SSG and routing come built-in', '+ One deployable for UI and lightweight APIs', '− Framework conventions (app/ vs pages/) shape the folder layout', '− Server/client boundary must be managed explicitly'],
      alternatives: ['React + Vite SPA with a separate API', 'Remix', 'Astro'],
      evidence: [...next, ...pathMatches(s, /(^|\/)app\/(page|layout)\.[jt]sx?$/, 2)],
      confidence: 0.95,
    };
  }
  const vite = pathMatches(s, /(^|\/)vite\.config\.[cm]?[jt]s$/);
  const react = hasDep(s, 'react') || s.primaryPaths.some((p) => p.endsWith('.tsx') || p.endsWith('.jsx'));
  if (vite.length && react) {
    return {
      title: 'Build the client as a React single-page app on Vite',
      context: 'The interface is highly interactive and can run entirely in the browser; fast local iteration (HMR) and a lean production bundle matter more than server rendering.',
      decision: 'Use React for component composition and Vite for dev server and bundling.',
      consequences: ['+ Near-instant HMR and simple static deployment', '+ Large React component ecosystem', '− No SSR: SEO and first paint depend on client JS', '− Secrets cannot live in client code; external APIs are called from the browser'],
      alternatives: ['Next.js (SSR)', 'Create React App (deprecated)', 'SvelteKit'],
      evidence: [...vite, ...pathMatches(s, /(^|\/)src\/(main|App)\.[jt]sx?$/, 2)],
      confidence: 0.9,
    };
  }
  if (hasDep(s, 'vue', 'nuxt') || s.paths.some((p) => p.endsWith('.vue'))) {
    return {
      title: 'Use Vue for the user interface',
      context: 'The UI needs reactive components with approachable single-file component ergonomics.',
      decision: 'Build views as Vue single-file components (.vue).',
      consequences: ['+ Template/script/style colocated per component', '− Smaller ecosystem than React for some niches'],
      alternatives: ['React', 'Svelte'],
      evidence: pathMatches(s, /\.vue$/),
      confidence: 0.85,
    };
  }
  if (hasDep(s, 'svelte', '@sveltejs/kit') || s.paths.some((p) => p.endsWith('.svelte'))) {
    return {
      title: 'Use Svelte for the user interface',
      context: 'The UI benefits from compile-time reactivity and minimal runtime overhead.',
      decision: 'Author components in Svelte.',
      consequences: ['+ Small bundles, little boilerplate', '− Fewer third-party component libraries'],
      alternatives: ['React', 'Vue'],
      evidence: pathMatches(s, /\.svelte$/),
      confidence: 0.85,
    };
  }
  return null;
}

function detectBackend(s: RepoSignals): AdrCandidate | null {
  const table: Array<[string[], RegExp, string, string, string[]]> = [
    [['fastapi'], /(^|\/)(fastapi|main\.py|app\.py)/i, 'FastAPI', 'Typed request/response models (Pydantic) and async handlers with auto-generated OpenAPI docs.', ['Flask', 'Django REST Framework', 'Starlette directly']],
    [['django'], /(^|\/)(manage\.py|settings\.py)$/, 'Django', 'Batteries-included web framework with ORM, admin and auth.', ['FastAPI', 'Flask']],
    [['flask'], /(^|\/)app\.py$/, 'Flask', 'Minimal WSGI micro-framework with explicit extensions.', ['FastAPI', 'Django']],
    [['@nestjs/core'], /\.module\.ts$/, 'NestJS', 'Opinionated, DI-based Node framework with modules/controllers/providers.', ['Express', 'Fastify']],
    [['express'], /(^|\/)(server|app|index)\.[jt]s$/, 'Express', 'Minimal, middleware-driven HTTP server for Node.js.', ['Fastify', 'Hono', 'NestJS']],
    [['fastify'], /(^|\/)(server|app)\.[jt]s$/, 'Fastify', 'High-throughput Node HTTP server with schema-based validation.', ['Express', 'Hono']],
    [['hono'], /(^|\/)(server|index)\.[jt]s$/, 'Hono', 'Edge-friendly, Web-standards HTTP framework.', ['Express', 'Fastify']],
    [['github.com/gin-gonic/gin'], /\.go$/, 'Gin (Go)', 'Fast HTTP router with middleware for Go services.', ['net/http', 'Echo', 'Fiber']],
    [['axum', 'actix-web'], /\.rs$/, 'Axum/Actix (Rust)', 'Type-safe async HTTP services on Tokio.', ['Rocket', 'Warp']],
  ];
  for (const [deps, re, name, why, alts] of table) {
    if (hasDep(s, ...deps)) {
      return {
        title: `Serve the backend API with ${name}`,
        context: 'The system exposes programmatic endpoints that need routing, validation and a predictable request lifecycle.',
        decision: `Use ${name}: ${why}`,
        consequences: [`+ ${name} conventions give contributors a familiar structure`, '+ Mature middleware/plugin ecosystem', `− Coupling to ${name} lifecycle and extension APIs`],
        alternatives: alts,
        evidence: pathMatches(s, re, 3),
        confidence: 0.9,
      };
    }
  }
  return null;
}

function detectLanguage(s: RepoSignals, meta: RepoMetadata): AdrCandidate | null {
  const tsconfig = pathMatches(s, /(^|\/)tsconfig[^/]*\.json$/);
  if (tsconfig.length) {
    return {
      title: 'Adopt TypeScript for static typing',
      context: 'A multi-module codebase with shared data contracts between services and UI is prone to shape mismatches that only surface at runtime.',
      decision: 'Write source in TypeScript and keep shared domain types in dedicated type modules; type-check in CI/build.',
      consequences: ['+ Contracts are enforced at compile time and refactors are safer', '+ Better editor tooling and agent comprehension', '− Build step and type maintenance overhead'],
      alternatives: ['JavaScript + JSDoc', 'Flow'],
      evidence: [...tsconfig, ...pathMatches(s, /(^|\/)types?\/(index)?\.ts$|\.d\.ts$/, 2)],
      confidence: 0.85,
    };
  }
  const typed = pathMatches(s, /(^|\/)(mypy\.ini|py\.typed|pyrightconfig\.json)$/);
  if (typed.length || hasDep(s, 'mypy', 'pyright')) {
    return {
      title: 'Enforce static typing in Python',
      context: 'Dynamic typing makes large Python codebases hard to refactor safely.',
      decision: 'Use type hints throughout and check them with mypy/pyright.',
      consequences: ['+ Earlier error detection', '− Annotation upkeep for dynamic code paths'],
      alternatives: ['Untyped Python with tests only'],
      evidence: typed,
      confidence: 0.7,
    };
  }
  if (meta.language && meta.language !== 'Unknown') {
    return {
      title: `Implement the system primarily in ${meta.language}`,
      context: `The majority of source files are ${meta.language}, indicating a deliberate single-language core to keep tooling and hiring simple.`,
      decision: `Standardize on ${meta.language} for core logic; introduce other languages only at clear boundaries.`,
      consequences: ['+ One toolchain for build, lint and test', '− Some tasks may fit other ecosystems better'],
      alternatives: ['Polyglot services per bounded context'],
      evidence: rankSourcePaths(s.paths.map((path) => ({ path, type: 'blob', mode: '', sha: '' })), 3),
      confidence: 0.5,
    };
  }
  return null;
}

function detectStyling(s: RepoSignals): AdrCandidate | null {
  const tw = pathMatches(s, /(^|\/)tailwind\.config\.[cm]?[jt]s$/);
  if (tw.length || hasDep(s, 'tailwindcss', '@tailwindcss/vite')) {
    return {
      title: 'Style with utility-first Tailwind CSS',
      context: 'UI styling must stay consistent across many components without a growing, conflicting global stylesheet.',
      decision: 'Use Tailwind utilities in markup, with a small set of component classes and theme tokens (CSS variables) for shared patterns.',
      consequences: ['+ Design tokens applied consistently; dead CSS is purged', '+ Fast iteration directly in components', '− Long class lists; conventions needed for reusable patterns'],
      alternatives: ['CSS Modules', 'styled-components / Emotion', 'Vanilla Extract'],
      evidence: [...tw, ...pathMatches(s, /(^|\/)(index|globals?|app)\.css$/, 2)],
      confidence: 0.8,
    };
  }
  if (hasDep(s, 'styled-components', '@emotion/react')) {
    return {
      title: 'Use CSS-in-JS for component styling',
      context: 'Styles must be scoped to components and react to props/theme.',
      decision: 'Use styled-components/Emotion with a shared theme provider.',
      consequences: ['+ Scoped, dynamic styles', '− Runtime cost and SSR setup'],
      alternatives: ['Tailwind CSS', 'CSS Modules'],
      evidence: [],
      confidence: 0.7,
    };
  }
  return null;
}

function detectState(s: RepoSignals, meta: RepoMetadata): AdrCandidate | null {
  // A state-management library's own repo should not get an "app state" decision.
  if (STATE_LIBRARIES.has(meta.name.toLowerCase())) return null;
  const libs: Array<[string[], string, string]> = [
    [['@reduxjs/toolkit', 'redux'], 'Redux Toolkit', 'a single predictable store with slices and devtools'],
    [['zustand'], 'Zustand', 'small hook-based stores without providers'],
    [['jotai', 'recoil'], 'atomic state (Jotai/Recoil)', 'fine-grained atoms that minimize re-renders'],
    [['mobx'], 'MobX', 'observable state with automatic dependency tracking'],
    [['pinia', 'vuex'], 'Pinia/Vuex', 'centralized reactive stores for Vue'],
  ];
  const server = hasRuntimeDep(s, '@tanstack/react-query', 'swr');
  for (const [deps, name, why] of libs) {
    if (hasRuntimeDep(s, ...deps)) {
      return {
        title: `Manage client state with ${name}`,
        context: 'Multiple distant components read and mutate shared application state.',
        decision: `Use ${name} for ${why}${server ? '; server cache is handled separately by a query library' : ''}.`,
        consequences: ['+ Shared state is explicit and debuggable', '− Additional abstraction to learn'],
        alternatives: ['React Context + useReducer', 'Lift state to a root component'],
        evidence: pathMatches(s, /(^|\/)(store|stores|state|slices?)\//),
        confidence: 0.8,
      };
    }
  }
  if (hasRuntimeDep(s, 'react', 'react-dom') && s.hasManifestContent) {
    return {
      title: 'Keep state in React components instead of a global store',
      context: 'Application state is mostly owned by a root component and passed down; no global state library is declared in the dependencies.',
      decision: 'Use React hooks (useState/useMemo/useCallback) at the root, pass props down, and persist small preferences to localStorage.',
      consequences: ['+ No extra dependency; data flow is easy to trace', '− Root component grows large; prop drilling across deep trees', '− Revisit (Zustand/Redux) if cross-cutting state grows'],
      alternatives: ['Zustand', 'Redux Toolkit', 'React Context'],
      evidence: pathMatches(s, /(^|\/)src\/App\.[jt]sx?$/, 1),
      confidence: 0.6,
    };
  }
  return null;
}

function detectPersistence(s: RepoSignals): AdrCandidate | null {
  const options: Array<[string[], RegExp, string, string]> = [
    [['prisma', '@prisma/client'], /(^|\/)schema\.prisma$/, 'Prisma ORM', 'a schema-first, type-safe database client with migrations'],
    [['drizzle-orm'], /(^|\/)drizzle\.config\.[jt]s$/, 'Drizzle ORM', 'SQL-like, type-safe queries with lightweight migrations'],
    [['typeorm'], /(entity|entities)\//, 'TypeORM', 'decorator-based entities and repositories'],
    [['mongoose'], /(^|\/)models?\//, 'MongoDB via Mongoose', 'document models with schema validation'],
    [['sqlalchemy', 'sqlmodel'], /(^|\/)(models?|db)\//, 'SQLAlchemy', 'a mature Python ORM / SQL toolkit'],
    [['@supabase/supabase-js', 'supabase'], /(^|\/)supabase\//, 'Supabase (Postgres)', 'managed Postgres with auth and row-level security'],
    [['redis', 'ioredis', '@upstash/redis'], /redis/i, 'Redis', 'low-latency caching and ephemeral state'],
  ];
  for (const [deps, re, name, why] of options) {
    if (hasDep(s, ...deps) || pathMatches(s, re).length > 0 && deps.some((d) => s.paths.some((p) => p.toLowerCase().includes(d.split('/').pop()!)))) {
      return {
        title: `Persist data with ${name}`,
        context: 'The system must store and query durable data with consistent schemas.',
        decision: `Use ${name}: ${why}.`,
        consequences: ['+ Schema and data access live in one well-known layer', '− Vendor/library lock-in at the data layer', '− Migrations must be managed with deployments'],
        alternatives: ['Raw SQL with a query builder', 'Alternative ORM', 'Managed document store'],
        evidence: pathMatches(s, re),
        confidence: 0.8,
      };
    }
  }
  // Real schema migrations are code/SQL files (not e.g. docs/migrations/*.md upgrade guides).
  const migrations = pathMatches(s, /(^|\/)(migrations?|alembic)\/.+\.(sql|py|ts|js|go|rb|exs)$/);
  if (migrations.length) {
    return {
      title: 'Version the database schema with migrations',
      context: 'Schema changes must be reproducible across environments.',
      decision: 'Keep ordered migration files in the repository and apply them during deployment.',
      consequences: ['+ Auditable schema history', '− Requires discipline for backward-compatible changes'],
      alternatives: ['Schema-less storage', 'Manual DDL'],
      evidence: migrations,
      confidence: 0.6,
    };
  }
  return null;
}

function detectTooling(s: RepoSignals): AdrCandidate | null {
  const mono = pathMatches(s, /^(pnpm-workspace\.yaml|turbo\.json|nx\.json|lerna\.json)$/);
  if (mono.length) {
    return {
      title: 'Organize the codebase as a monorepo',
      context: 'Several packages/apps share code and must be versioned and released together.',
      decision: `Use a workspace monorepo (${mono.join(', ')}) with shared packages and task orchestration.`,
      consequences: ['+ Atomic cross-package changes and shared tooling', '− More complex CI caching and dependency boundaries'],
      alternatives: ['Polyrepo per package'],
      evidence: mono,
      confidence: 0.85,
    };
  }
  return null;
}

function detectTesting(s: RepoSignals): AdrCandidate | null {
  const tests: Array<[string[], RegExp, string]> = [
    [['vitest'], /(^|\/)vitest\.config\.[cm]?[jt]s$|\.(test|spec)\.[cm]?[jt]sx?$/, 'Vitest'],
    [['jest'], /(^|\/)jest\.config\.[cm]?[jt]s$|\.(test|spec)\.[cm]?[jt]sx?$/, 'Jest'],
    [['@playwright/test'], /(^|\/)playwright\.config\.[cm]?[jt]s$/, 'Playwright'],
    [['pytest'], /(^|\/)(conftest\.py|test_[^/]+\.py)$/, 'pytest'],
  ];
  for (const [deps, re, name] of tests) {
    // Test files live under tests/ — search all paths here, not just primary ones.
    const ev = s.paths.filter((p) => re.test(p)).slice(0, 3);
    if (hasDep(s, ...deps) || (ev.length && name === 'pytest')) {
      return {
        title: `Verify behavior with ${name}`,
        context: 'Regressions must be caught before release without slow manual QA.',
        decision: `Use ${name} as the primary test runner and keep tests next to (or mirroring) source modules.`,
        consequences: ['+ Fast feedback in CI and locally', '− Test suite maintenance as features evolve'],
        alternatives: ['Alternative runner', 'Manual QA only'],
        evidence: ev,
        confidence: 0.7,
      };
    }
  }
  return null;
}

function detectDeployment(s: RepoSignals): AdrCandidate | null {
  const docker = pathMatches(s, /(^|\/)(Dockerfile|docker-compose[^/]*\.ya?ml|compose\.ya?ml)$/);
  if (docker.length) {
    return {
      title: 'Package and run services as containers',
      context: 'The system has runtime dependencies that must behave identically in development, CI and production.',
      decision: 'Ship Docker images; use Compose for multi-service local environments.',
      consequences: ['+ Reproducible environments, portable deployment', '− Image size/build time and container security upkeep'],
      alternatives: ['Platform buildpacks (Heroku/Render)', 'Serverless functions'],
      evidence: docker,
      confidence: 0.8,
    };
  }
  const platform = pathMatches(s, /^(vercel\.json|netlify\.toml|fly\.toml|render\.ya?ml|app\.yaml|wrangler\.toml)$/);
  if (platform.length) {
    return {
      title: `Deploy on a managed platform (${platform[0]})`,
      context: 'The team prefers zero-ops hosting with preview deployments over managing servers.',
      decision: `Use the platform configured in ${platform[0]}.`,
      consequences: ['+ Preview deploys and managed scaling', '− Platform limits and lock-in'],
      alternatives: ['Self-hosted containers', 'Static hosting + separate API'],
      evidence: platform,
      confidence: 0.75,
    };
  }
  return null;
}

function detectAi(s: RepoSignals, readme: string): AdrCandidate | null {
  const providers: Array<[string[], RegExp, string]> = [
    [['@anthropic-ai/sdk', 'anthropic'], /anthropic|claude/i, 'Anthropic Claude'],
    [['openai'], /openai|gpt-?4/i, 'OpenAI'],
    [['@google/genai', '@google/generative-ai', 'google-generativeai', 'google-genai'], /gemini/i, 'Google Gemini'],
    [['langchain', '@langchain/core'], /langchain/i, 'LangChain'],
  ];
  for (const [deps, re, name] of providers) {
    const ev = pathMatches(s, new RegExp(re.source, 'i'));
    if (hasDep(s, ...deps) || ev.length > 0 || (re.test(readme) && /\b(llm|ai|model)\b/i.test(readme))) {
      return {
        title: `Delegate reasoning tasks to ${name} with deterministic fallbacks`,
        context: 'Some features (summarization, generation, analysis) are infeasible to hand-code but LLM calls are slow, metered and can fail.',
        decision: `Call ${name} with structured (JSON) outputs, validate responses against the known data, and fall back to deterministic logic when the call fails or is unavailable.`,
        consequences: ['+ High-leverage features with graceful degradation', '− API cost/latency; API keys must never ship in public client bundles', '− Output must be validated (hallucinated paths/ids)'],
        alternatives: ['Self-hosted open models', 'Rule-based heuristics only'],
        evidence: ev,
        confidence: 0.65,
      };
    }
  }
  return null;
}

export function inferAdrs(
  meta: RepoMetadata,
  tree: RepoTreeItem[],
  contents: Record<string, string>,
  readme: string
): ArchitectureDecisionRecord[] {
  const s = collectSignals(tree, contents);
  const candidates = [
    detectFrontend(s),
    detectBackend(s),
    detectPersistence(s),
    detectState(s, meta),
    detectStyling(s),
    detectAi(s, readme),
    detectTooling(s),
    detectTesting(s),
    detectDeployment(s),
    detectLanguage(s, meta),
  ].filter((c): c is AdrCandidate => c !== null);

  const chosen = candidates.sort((a, b) => b.confidence - a.confidence).slice(0, 5);

  // Guarantee at least 3 records with a structural fallback.
  if (chosen.length < 3) {
    const top = [...new Set(s.paths.filter((p) => p.includes('/')).map((p) => p.split('/')[0]))].slice(0, 6);
    chosen.push({
      title: 'Organize code by top-level responsibility',
      context: 'Contributors must find code quickly and understand ownership boundaries.',
      decision: `Group modules into top-level directories by concern${top.length ? ` (${top.map((t) => `${t}/`).join(', ')})` : ''}.`,
      consequences: ['+ Predictable navigation', '− Cross-cutting features touch several directories'],
      alternatives: ['Feature-sliced folders', 'Flat layout'],
      evidence: top.map((t) => `${t}/`),
      confidence: 0.3,
    });
  }
  if (chosen.length < 3) {
    chosen.push({
      title: 'Document the project through a root README',
      context: 'New users and contributors need a single entry point describing purpose, setup and usage.',
      decision: 'Maintain a root README as the canonical onboarding document.',
      consequences: ['+ Low-friction onboarding', '− Can drift from code without review discipline'],
      alternatives: ['Dedicated docs site'],
      evidence: pathMatches(s, /^readme(\.[a-z]+)?$/i, 1),
      confidence: 0.2,
    });
  }

  return chosen.map((c, i) => ({
    id: `ADR-${String(i + 1).padStart(3, '0')}`,
    status: c.confidence >= 0.8 && c.evidence.length > 0 ? 'Accepted' : 'Inferred',
    title: c.title,
    context: c.context,
    decision: c.decision,
    consequences: c.consequences,
    alternatives: c.alternatives,
    evidence: c.evidence,
  }));
}

export function adrToMarkdown(adr: ArchitectureDecisionRecord, meta: RepoMetadata): string {
  return `# ${adr.id}: ${adr.title}

- **Status:** ${adr.status}${adr.status === 'Inferred' ? ' (reverse-engineered from repository evidence; confirm with maintainers)' : ''}
- **Repository:** ${meta.fullName}@${meta.ref || meta.defaultBranch}

## Context
${adr.context}

## Decision
${adr.decision}

## Consequences
${adr.consequences.map((c) => `- ${c}`).join('\n')}

## Alternatives considered
${adr.alternatives.map((a) => `- ${a}`).join('\n')}

## Evidence
${adr.evidence.length ? adr.evidence.map((e) => `- \`${e}\``).join('\n') : '- Inferred from overall repository structure'}
`;
}

/* ------------------------------------------------------------------ */
/* Agent rules: .cursorrules / CLAUDE.md / .windsurfrules               */
/* ------------------------------------------------------------------ */

const DIR_PURPOSE: Array<[RegExp, string]> = [
  [/^(src|lib|app|pkg|internal|core)$/i, 'primary source code'],
  [/^(components?|ui|views?|pages|screens)$/i, 'UI components / views'],
  [/^(api|routes?|controllers?|handlers?|server)$/i, 'API routes and request handlers'],
  [/^(services?|domain|engine|usecases?)$/i, 'business logic / services'],
  [/^(models?|db|database|schemas?|entities|migrations?|prisma)$/i, 'data models and persistence'],
  [/^(tests?|__tests__|spec|e2e)$/i, 'automated tests'],
  [/^(docs?|documentation)$/i, 'documentation'],
  [/^(scripts?|tools?|bin)$/i, 'developer scripts and tooling'],
  [/^(public|static|assets)$/i, 'static assets'],
  [/^\.github$/i, 'CI workflows and GitHub config'],
  [/^(config|configs|settings)$/i, 'configuration'],
  [/^(packages|apps|services)$/i, 'workspace packages / apps'],
  [/^(types?|interfaces)$/i, 'shared type definitions'],
  [/^(hooks)$/i, 'reusable hooks'],
  [/^(utils?|helpers|common|shared)$/i, 'shared utilities'],
];

function directoryMap(tree: RepoTreeItem[]): string[] {
  const counts = new Map<string, number>();
  for (const t of tree) {
    if (t.type !== 'blob' || !t.path.includes('/')) continue;
    const top = t.path.split('/')[0];
    if (/^(node_modules|dist|build|\.git)$/.test(top)) continue;
    counts.set(top, (counts.get(top) ?? 0) + 1);
  }
  const subs = new Map<string, Set<string>>();
  for (const t of tree) {
    const parts = t.path.split('/');
    if (t.type === 'blob' && parts.length > 2) {
      if (!subs.has(parts[0])) subs.set(parts[0], new Set());
      subs.get(parts[0])!.add(parts[1]);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([dir, n]) => {
      const purpose = DIR_PURPOSE.find(([re]) => re.test(dir))?.[1];
      const children = [...(subs.get(dir) ?? [])]
        .map((c) => ({ c, purpose: DIR_PURPOSE.find(([re]) => re.test(c))?.[1] }))
        .filter((x) => x.purpose)
        .slice(0, 4)
        .map((x) => `\`${dir}/${x.c}/\` (${x.purpose})`);
      return `- \`${dir}/\` — ${purpose ?? 'module'} (${n} files)${children.length ? `; includes ${children.join(', ')}` : ''}`;
    });
}

function commandList(s: RepoSignals): string[] {
  const pm = s.packageManager;
  const run = pm === 'pnpm' ? 'pnpm' : pm === 'yarn' ? 'yarn' : pm === 'bun' ? 'bun run' : 'npm run';
  const install = pm === 'pnpm' ? 'pnpm install' : pm === 'yarn' ? 'yarn' : pm === 'bun' ? 'bun install' : 'npm install';
  const out: string[] = [];
  const scriptNames = Object.keys(s.scripts);
  if (scriptNames.length) {
    out.push(`- Install: \`${install}\``);
    for (const name of ['dev', 'start', 'build', 'test', 'lint', 'typecheck', 'format', 'preview']) {
      if (s.scripts[name]) out.push(`- ${name[0].toUpperCase() + name.slice(1)}: \`${run} ${name}\` → \`${s.scripts[name]}\``);
    }
    if (s.paths.includes('tsconfig.json') && !s.scripts.typecheck) out.push('- Typecheck: `npx tsc --noEmit`');
  } else if (pm === 'npm' || pm === 'pnpm' || pm === 'yarn' || pm === 'bun') {
    out.push(`- Install: \`${install}\``, `- Dev: \`${run} dev\` (verify script names in package.json)`);
  } else if (pm === 'pip' || pm === 'poetry' || pm === 'uv') {
    out.push(
      pm === 'poetry' ? '- Install: `poetry install`' : pm === 'uv' ? '- Install: `uv sync`' : '- Install: `pip install -r requirements.txt` (or `pip install -e .`)',
      '- Test: `pytest`'
    );
  } else if (pm === 'cargo') {
    out.push('- Build: `cargo build`', '- Test: `cargo test`', '- Lint: `cargo clippy`');
  } else if (pm === 'go') {
    out.push('- Build: `go build ./...`', '- Test: `go test ./...`', '- Vet: `go vet ./...`');
  }
  return out.length ? out : ['- See README for build and run instructions.'];
}

function conventions(s: RepoSignals, stack: string[]): string[] {
  const out: string[] = [];
  if (s.paths.some((p) => /(^|\/)tsconfig[^/]*\.json$/.test(p))) out.push('Write all new code in TypeScript; keep shared contracts in the existing types module rather than redefining shapes inline.');
  if (stack.includes('Tailwind CSS') || hasDep(s, 'tailwindcss', '@tailwindcss/vite')) out.push('Style with Tailwind utilities and the existing CSS variables/tokens; do not introduce a second styling system.');
  if (hasDep(s, 'react')) out.push('Use function components and hooks; colocate component state, lift it only when siblings need it.');
  if (s.paths.some((p) => /\.(test|spec)\.[jt]sx?$/.test(p))) out.push('Place tests next to the module they cover using the existing `*.test.*` / `*.spec.*` naming.');
  else if (s.paths.some((p) => /(^|\/)tests?\//.test(p))) out.push('Add tests under the existing `tests/` tree, mirroring the source layout.');
  if (s.paths.some((p) => /(^|\/)(\.eslintrc|eslint\.config|\.oxlintrc|biome\.json)/.test(p))) out.push('Respect the configured linter; fix lint warnings rather than disabling rules.');
  if (s.paths.some((p) => /(^|\/)(ruff\.toml|\.flake8|setup\.cfg)$/.test(p)) || hasDep(s, 'ruff', 'black')) out.push('Format and lint Python with the configured tools (ruff/black); keep type hints on public functions.');
  out.push('Match the surrounding code style (naming, file layout, error handling) before introducing new patterns.');
  return out;
}

function subsystemsSection(graph?: ArchitectureGraph): string[] {
  if (!graph || graph.subsystems.length === 0) return [];
  return graph.subsystems.slice(0, 6).map((sub) => {
    const members = graph.nodes
      .filter((n) => sub.nodeIds.includes(n.id))
      .slice(0, 5)
      .map((n) => (n.path ? `${n.label} (\`${n.path}\`)` : n.label));
    return `- **${sub.name}**: ${members.join(', ')}`;
  });
}

export interface RulesContext {
  metadata: RepoMetadata;
  tree: RepoTreeItem[];
  contents: Record<string, string>;
  stack: string[];
  graph?: ArchitectureGraph;
}

export function generateAgentRules(flavor: AgentRulesFlavor, ctx: RulesContext): string {
  const { metadata, tree, contents, stack, graph } = ctx;
  const s = collectSignals(tree, contents);
  const dirs = directoryMap(tree);
  const cmds = commandList(s);
  const conv = conventions(s, stack);
  const subs = subsystemsSection(graph);
  const entry = rankSourcePaths(tree, 8);
  const guardrails = [
    'Never hand-edit lockfiles, build output (`dist/`, `build/`) or generated code; regenerate them with the proper tool.',
    'Never commit secrets; read API keys from environment variables or user settings.',
    'Keep changes minimal and scoped to the request; do not reformat unrelated files.',
    `Before finishing, run the build/typecheck${s.scripts.test || s.paths.some((p) => /test/.test(p)) ? ' and tests' : ''} and fix any failures you introduced.`,
  ];

  if (flavor === 'cursorrules') {
    return `You are an expert ${stack.slice(0, 4).join(', ')} engineer working on ${metadata.fullName}.

Project: ${metadata.description}

Tech stack:
${stack.map((t) => `- ${t}`).join('\n')}

Project structure:
${dirs.join('\n')}

Key entry points:
${entry.map((p) => `- ${p}`).join('\n')}
${subs.length ? `\nArchitecture (subsystems → components):\n${subs.join('\n')}\n` : ''}
Commands:
${cmds.join('\n')}

Code style and conventions:
${conv.map((c) => `- ${c}`).join('\n')}

Rules:
${guardrails.map((g) => `- ${g}`).join('\n')}
- Prefer editing existing modules over creating parallel implementations.
- When unsure how something works, read the referenced entry point before changing it.
`;
  }

  if (flavor === 'claude') {
    return `# CLAUDE.md

This file guides Claude Code when working in **${metadata.fullName}**.

## Project
${metadata.description}

**Stack:** ${stack.join(' · ')}

## Commands
${cmds.join('\n')}

## Architecture
${dirs.join('\n')}
${subs.length ? `\n### Subsystems\n${subs.join('\n')}\n` : ''}
### Start reading here
${entry.map((p) => `- \`${p}\``).join('\n')}

## Conventions
${conv.map((c) => `- ${c}`).join('\n')}

## Guardrails
${guardrails.map((g) => `- ${g}`).join('\n')}
`;
  }

  // windsurfrules
  return `# Windsurf Rules — ${metadata.fullName}

<project_context>
${metadata.description}
Stack: ${stack.join(', ')}
</project_context>

## Repository map
${dirs.join('\n')}
${subs.length ? `\n## Architecture subsystems\n${subs.join('\n')}\n` : ''}
## Workflow
${cmds.join('\n')}
- Plan multi-file changes in Cascade before editing; confirm the plan touches only the needed modules.

## Coding standards
${conv.map((c) => `- ${c}`).join('\n')}

## Guardrails
${guardrails.map((g) => `- ${g}`).join('\n')}
`;
}

/* ------------------------------------------------------------------ */
/* PRD / SPEC documents                                                 */
/* ------------------------------------------------------------------ */

function readmeIntro(readme: string): string {
  const paragraphs = readme
    .replace(/<[^>]+>/g, ' ')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith('#') && !p.startsWith('[![') && !p.startsWith('![') && !p.startsWith('```') && p.length > 60);
  return paragraphs[0]?.replace(/\s+/g, ' ').slice(0, 700) ?? '';
}

export function buildPrdDocument(meta: RepoMetadata, reverse: ReversePromptResult, readme: string, graph?: ArchitectureGraph): string {
  const intro = readmeIntro(readme);
  const caps = reverse.keyCapabilities.length ? reverse.keyCapabilities : ['Core workflow described in README'];
  const actors = graph?.nodes.filter((n) => n.type === 'external').map((n) => n.label) ?? [];
  return `# Product Requirements Document: ${meta.name}

> Reverse-engineered by Gitometer PromptForge from \`${meta.fullName}@${meta.ref || meta.defaultBranch}\`. Statements are inferred from code and docs — validate with product owners.

## 1. Overview
${meta.description}
${intro ? `\n${intro}\n` : ''}
## 2. Problem & Goals
- **Problem:** Users need ${meta.description.replace(/\.$/, '').toLowerCase()} without assembling it from scratch.
- **Goal:** Deliver the capabilities below with a fast, reliable experience.
- **Goal:** Keep the system modular so capabilities can evolve independently.

## 3. Target Users
${actors.length ? actors.map((a) => `- ${a}`).join('\n') : '- Primary users described in the README\n- Developers integrating or extending the project'}
${meta.topics.length ? `\nDomain topics: ${meta.topics.map((t) => `\`${t}\``).join(', ')}` : ''}

## 4. Functional Requirements
${caps.map((c, i) => `${i + 1}. **FR-${i + 1}:** ${c}`).join('\n')}

## 5. Key User Journeys
${caps.slice(0, 3).map((c, i) => `${i + 1}. A user wants to ${c.charAt(0).toLowerCase() + c.slice(1).replace(/\.$/, '')} → they provide input → the system processes it → they receive and can act on the result.`).join('\n')}

## 6. Non-Functional Requirements
- **Performance:** Interactive actions respond in under 200 ms; long-running work shows progress.
- **Reliability:** External service failures degrade gracefully with clear messaging.
- **Security:** No secrets in client bundles; validate all external input.
- **Accessibility:** Keyboard navigable, sufficient color contrast in all themes.

## 7. Success Metrics
- Task completion rate for the primary journey
- Time-to-first-result for new users
- Error rate / failed operations per session

## 8. Out of Scope (initial release)
- Features not evidenced in the repository or README
- Multi-tenant administration unless present in source

## 9. Open Questions
- Which capabilities are must-have for v1 vs. later?
- What are the expected scale limits (users, data size)?
`;
}

export function buildSpecDocument(
  meta: RepoMetadata,
  reverse: ReversePromptResult,
  graph: ArchitectureGraph | undefined,
  adrs: ArchitectureDecisionRecord[]
): string {
  const parts = [reverse.prdSpec.trim()];
  if (graph && graph.nodes.length) {
    parts.push(
      `\n## Architecture (CodeMap)\n${graph.summary}\n`,
      ...graph.subsystems.map((sub) => {
        const members = graph.nodes.filter((n) => sub.nodeIds.includes(n.id));
        return `### ${sub.name}\n${members.map((n) => `- **${n.label}**${n.path ? ` (\`${n.path}\`)` : ''} — ${n.description}`).join('\n')}`;
      })
    );
    const byId = new Map(graph.nodes.map((n) => [n.id, n.label]));
    const keyEdges = graph.edges.slice(0, 20).map((e) => `- ${byId.get(e.from) ?? e.from} → ${byId.get(e.to) ?? e.to}${e.label ? ` _(${e.label})_` : ''}`);
    if (keyEdges.length) parts.push(`\n### Key interactions\n${keyEdges.join('\n')}`);
  }
  if (adrs.length) {
    parts.push(
      `\n## Architecture Decisions\n| ID | Decision | Status |\n|---|---|---|\n${adrs.map((a) => `| ${a.id} | ${a.title} | ${a.status} |`).join('\n')}\n\nSee \`docs/adr/\` for full records.`
    );
  }
  parts.push(`\n---\n_Generated by Gitometer PromptForge from ${meta.htmlUrl}_`);
  return parts.join('\n');
}

export function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
}
