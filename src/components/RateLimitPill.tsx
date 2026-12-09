import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { Gauge, CloudOff } from 'lucide-react';
import type { DataSource } from '../types';
import { getRateLimit, refreshRateLimit, subscribeRateLimit } from '../services/rateLimit';

interface RateLimitPillProps {
  token?: string;
  source?: DataSource;
}

function formatReset(resetAt: number): string {
  const ms = resetAt - Date.now();
  if (ms <= 0) return 'now';
  const mins = Math.ceil(ms / 60_000);
  return mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
}

/** Live GitHub REST quota indicator. Click to refresh (the /rate_limit call is free). */
export const RateLimitPill: React.FC<RateLimitPillProps> = ({ token, source }) => {
  const info = useSyncExternalStore(subscribeRateLimit, getRateLimit);
  const [, tick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    refreshRateLimit(token);
  }, [token]);

  // Re-render every 30s so the reset countdown stays current.
  useEffect(() => {
    const id = window.setInterval(() => tick((n) => n + 1), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const known = info.updatedAt > 0;
  const ratio = known ? info.remaining / Math.max(1, info.limit) : 1;
  const exhausted = known && info.remaining <= 0 && info.resetAt > Date.now();
  const tone = !known
    ? 'bg-zinc-200 text-black'
    : exhausted
    ? 'bg-rose-400 text-black'
    : ratio <= 0.25
    ? 'bg-amber-300 text-black'
    : 'bg-emerald-300 text-black';

  const title = [
    known
      ? `GitHub API: ${info.remaining}/${info.limit} requests left (${info.authenticated ? 'token' : 'unauthenticated'})`
      : 'GitHub API quota not yet known',
    info.resetAt ? `Resets in ${formatReset(info.resetAt)} (${new Date(info.resetAt).toLocaleTimeString()})` : '',
    source === 'cdn' ? 'Current repo loaded via jsDelivr + raw CDN (does not use API quota).' : '',
    exhausted ? 'Quota exhausted — new analyses automatically use CDN mode.' : '',
    'Click to refresh.',
  ]
    .filter(Boolean)
    .join('\n');

  return (
    <button
      type="button"
      onClick={async () => {
        setRefreshing(true);
        await refreshRateLimit(token);
        setRefreshing(false);
      }}
      title={title}
      aria-label={title}
      className={`hidden md:inline-flex h-9 items-center gap-1.5 rounded-md border-2 border-black px-2 text-[11px] font-bold font-mono shadow-[2px_2px_0_#000] transition-transform active:translate-x-[1px] active:translate-y-[1px] ${tone} ${refreshing ? 'opacity-70' : ''}`}
    >
      {source === 'cdn' || exhausted ? <CloudOff className="w-3.5 h-3.5" /> : <Gauge className="w-3.5 h-3.5" />}
      <span>{known ? `${info.remaining}/${info.limit}` : 'API —'}</span>
      {known && info.remaining < info.limit && info.resetAt > Date.now() && <span className="font-semibold opacity-80">↻{formatReset(info.resetAt)}</span>}
      {source === 'cdn' && <span className="rounded bg-black px-1 text-[9px] text-white">CDN</span>}
    </button>
  );
};
