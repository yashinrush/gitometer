/**
 * How the browser reaches AI providers.
 *
 * - A key the user typed into Settings is used directly from the browser (it is theirs and
 *   stays in their localStorage).
 * - Otherwise requests go through this deployment's server proxy (/api/gemini, /api/openai),
 *   which holds GEMINI_API_KEY / OPENAI_API_KEY as server-only environment variables.
 *   No API key is ever compiled into the client bundle.
 */

export interface ServerAiStatus {
  gemini: boolean;
  openai: boolean;
}

let current: ServerAiStatus = { gemini: false, openai: false };
let statusPromise: Promise<ServerAiStatus> | null = null;

/** Ask the server which providers it can proxy. Cached; failures mean "none". */
export function loadServerAiStatus(): Promise<ServerAiStatus> {
  statusPromise ??= fetch('/api/ai-status', { headers: { Accept: 'application/json' } })
    .then(async (res) => {
      const type = res.headers.get('content-type') || '';
      if (!res.ok || !type.includes('application/json')) return current;
      const data = await res.json();
      current = { gemini: Boolean(data?.gemini), openai: Boolean(data?.openai) };
      return current;
    })
    .catch(() => current);
  return statusPromise;
}

export function serverAi(): ServerAiStatus {
  return current;
}

export function geminiGenerate(model: string, body: unknown, userKey?: string): Promise<Response> {
  const key = userKey?.trim();
  if (key) {
    return fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body),
    });
  }
  return fetch('/api/gemini', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, body }),
  });
}

const OPENAI_PATHS = { chat: 'chat/completions', speech: 'audio/speech' } as const;

export function openAiRequest(endpoint: keyof typeof OPENAI_PATHS, body: unknown, userKey?: string): Promise<Response> {
  const key = userKey?.trim();
  if (key) {
    return fetch(`https://api.openai.com/v1/${OPENAI_PATHS[endpoint]}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
  }
  return fetch('/api/openai', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint, body }),
  });
}
