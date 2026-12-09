/**
 * Server-side AI proxy shared by the Vercel functions in /api and the Vite dev server.
 *
 * API keys are read from server-only environment variables (GEMINI_API_KEY, OPENAI_API_KEY)
 * and never reach the browser. Guards keep the endpoints from being used as an open relay:
 *  - same-origin requests only (plus ALLOWED_ORIGINS, comma-separated)
 *  - allowlisted Gemini model names and OpenAI endpoints/models
 *  - request size limits
 *
 * Files under api/_lib are not exposed as routes by Vercel (underscore prefix).
 */

export interface ProxyEnv {
  GEMINI_API_KEY?: string;
  OPENAI_API_KEY?: string;
  ALLOWED_ORIGINS?: string;
}

const MAX_BODY_BYTES = 512 * 1024;
/** Stay under the function's maxDuration (60s in vercel.json) so a hung provider yields a clean 504. */
const UPSTREAM_TIMEOUT_MS = 50_000;

async function fetchUpstream(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  } catch (err) {
    const timedOut = (err as Error)?.name === 'TimeoutError';
    return json(timedOut ? 504 : 502, {
      error: { message: timedOut ? 'AI provider timed out' : 'AI provider unreachable' },
    });
  }
}
const GEMINI_MODEL = /^gemini-[a-z0-9.-]{1,60}$/;
const OPENAI_ENDPOINTS: Record<string, { path: string; models: RegExp }> = {
  chat: { path: 'chat/completions', models: /^gpt-4o-mini$|^gpt-4o$|^gpt-4\.1-mini$/ },
  speech: { path: 'audio/speech', models: /^tts-1(-hd)?$|^gpt-4o-mini-tts$/ },
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function hostOf(value: string | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return null;
  }
}

/** Accept only browser requests from this deployment (or explicitly allowed origins). */
export function isAllowedOrigin(request: Request, env: ProxyEnv): boolean {
  const own = (request.headers.get('x-forwarded-host') || request.headers.get('host') || '').toLowerCase();
  const allowed = new Set(
    (env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((o) => hostOf(o.trim()) ?? o.trim().toLowerCase())
      .filter(Boolean)
  );
  const origin = hostOf(request.headers.get('origin'));
  if (origin) return origin === own || allowed.has(origin);
  // Some same-origin requests omit Origin; fall back to the fetch metadata / referer.
  if (request.headers.get('sec-fetch-site') === 'same-origin') return true;
  const referer = hostOf(request.headers.get('referer'));
  return Boolean(referer && (referer === own || allowed.has(referer)));
}

async function readJson(request: Request): Promise<{ ok: true; value: any } | { ok: false; response: Response }> {
  const length = Number(request.headers.get('content-length') || 0);
  if (length > MAX_BODY_BYTES) return { ok: false, response: json(413, { error: 'Request too large' }) };
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return { ok: false, response: json(413, { error: 'Request too large' }) };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, response: json(400, { error: 'Invalid JSON' }) };
  }
}

/** GET /api/ai-status → which server-side AI providers are configured (never the keys). */
export function handleStatus(env: ProxyEnv): Response {
  return json(200, { gemini: Boolean(env.GEMINI_API_KEY?.trim()), openai: Boolean(env.OPENAI_API_KEY?.trim()) });
}

/** POST /api/gemini  { model, body } → Gemini generateContent response (status passed through). */
export async function handleGemini(request: Request, env: ProxyEnv): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed' });
  if (!isAllowedOrigin(request, env)) return json(403, { error: 'Forbidden origin' });
  const key = env.GEMINI_API_KEY?.trim();
  if (!key) return json(503, { error: 'Gemini is not configured on the server (GEMINI_API_KEY).' });

  const parsed = await readJson(request);
  if (!parsed.ok) return parsed.response;
  const { model, body } = parsed.value ?? {};
  if (typeof model !== 'string' || !GEMINI_MODEL.test(model)) return json(400, { error: 'Unsupported model' });
  if (!body || typeof body !== 'object' || !Array.isArray(body.contents)) return json(400, { error: 'Invalid request body' });

  const upstream = await fetchUpstream(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({ contents: body.contents, generationConfig: body.generationConfig }),
  });
  return new Response(upstream.body, {
    status: upstream.status,
    headers: { 'Content-Type': upstream.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store' },
  });
}

/** POST /api/openai  { endpoint: 'chat' | 'speech', body } → OpenAI response (JSON or audio). */
export async function handleOpenAi(request: Request, env: ProxyEnv): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed' });
  if (!isAllowedOrigin(request, env)) return json(403, { error: 'Forbidden origin' });
  const key = env.OPENAI_API_KEY?.trim();
  if (!key) return json(503, { error: { message: 'OpenAI is not configured on the server (OPENAI_API_KEY).' } });

  const parsed = await readJson(request);
  if (!parsed.ok) return parsed.response;
  const { endpoint, body } = parsed.value ?? {};
  const target = typeof endpoint === 'string' ? OPENAI_ENDPOINTS[endpoint] : undefined;
  if (!target) return json(400, { error: { message: 'Unsupported endpoint' } });
  if (!body || typeof body !== 'object' || typeof body.model !== 'string' || !target.models.test(body.model)) {
    return json(400, { error: { message: 'Unsupported model' } });
  }

  const upstream = await fetchUpstream(`https://api.openai.com/v1/${target.path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  return new Response(upstream.body, {
    status: upstream.status,
    headers: { 'Content-Type': upstream.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store' },
  });
}

export function envFromProcess(): ProxyEnv {
  const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return {
    GEMINI_API_KEY: p?.env?.GEMINI_API_KEY,
    OPENAI_API_KEY: p?.env?.OPENAI_API_KEY,
    ALLOWED_ORIGINS: p?.env?.ALLOWED_ORIGINS,
  };
}
