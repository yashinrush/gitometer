import type { RateLimitInfo } from '../types';

/**
 * Tiny external store for GitHub REST API quota.
 * Updated from `X-RateLimit-*` response headers on every API call and from
 * `GET /rate_limit` (which does not itself count against the quota).
 */

let state: RateLimitInfo = {
  limit: 60,
  remaining: 60,
  resetAt: 0,
  authenticated: false,
  updatedAt: 0,
};

const listeners = new Set<() => void>();

function emit(next: RateLimitInfo) {
  state = next;
  listeners.forEach((l) => l());
}

export function subscribeRateLimit(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getRateLimit(): RateLimitInfo {
  return state;
}

/** Record quota from a GitHub API response. Safe to call with any response. */
export function recordRateLimitHeaders(headers: Headers, authenticated: boolean): void {
  const limit = Number(headers.get('x-ratelimit-limit'));
  const remaining = Number(headers.get('x-ratelimit-remaining'));
  const reset = Number(headers.get('x-ratelimit-reset'));
  if (!Number.isFinite(limit) || !Number.isFinite(remaining) || !headers.get('x-ratelimit-limit')) return;
  emit({
    limit,
    remaining,
    resetAt: Number.isFinite(reset) ? reset * 1000 : state.resetAt,
    authenticated,
    updatedAt: Date.now(),
  });
}

/** True when we know the unauthenticated/authenticated core quota is spent and not yet reset. */
export function isRateLimited(): boolean {
  return state.updatedAt > 0 && state.remaining <= 0 && state.resetAt > Date.now();
}

/** Fetch current quota. `/rate_limit` is free and never decrements the core quota. */
export async function refreshRateLimit(token?: string): Promise<RateLimitInfo> {
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json' };
  if (token) headers['Authorization'] = `token ${token}`;
  try {
    const res = await fetch('https://api.github.com/rate_limit', { headers });
    if (!res.ok) return state;
    const data = await res.json();
    const core = data?.resources?.core ?? data?.rate;
    if (core) {
      emit({
        limit: Number(core.limit) || state.limit,
        remaining: Number(core.remaining),
        resetAt: Number(core.reset) * 1000,
        authenticated: Boolean(token),
        updatedAt: Date.now(),
      });
    }
  } catch {
    // Network failure: keep last known snapshot.
  }
  return state;
}
