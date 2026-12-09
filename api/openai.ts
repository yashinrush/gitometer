import { envFromProcess, handleOpenAi } from './_lib/aiProxy.js';

/** Vercel Function: server-side proxy to OpenAI chat + speech (key: OPENAI_API_KEY). */
export async function POST(request: Request): Promise<Response> {
  return handleOpenAi(request, envFromProcess());
}
