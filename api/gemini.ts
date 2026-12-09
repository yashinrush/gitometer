import { envFromProcess, handleGemini } from './_lib/aiProxy.js';

/** Vercel Function: server-side proxy to Google Gemini (key: GEMINI_API_KEY). */
export async function POST(request: Request): Promise<Response> {
  return handleGemini(request, envFromProcess());
}
