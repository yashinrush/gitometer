import { envFromProcess, handleStatus } from './_lib/aiProxy.js';

/** Vercel Function: reports which AI providers the server can use (never the keys). */
export function GET(): Response {
  return handleStatus(envFromProcess());
}
