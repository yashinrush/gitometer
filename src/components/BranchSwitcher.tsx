import React, { useEffect, useRef, useState } from 'react';
import { GitBranch, Tag, ChevronDown, Loader2, Check } from 'lucide-react';
import type { RepoMetadata } from '../types';
import { refOf } from '../types';
import { listRepoRefs, type RepoRefs } from '../services/github';

interface BranchSwitcherProps {
  metadata: RepoMetadata;
  token?: string;
  disabled?: boolean;
  onSwitch: (ref: string) => void;
}

const COMMON = ['main', 'master', 'dev', 'develop'];

/** Pick or type a branch / tag and re-analyze the repository at that ref. */
export const BranchSwitcher: React.FC<BranchSwitcherProps> = ({ metadata, token, disabled, onSwitch }) => {
  const [open, setOpen] = useState(false);
  // Refs belong to one repository; keying by name discards them when the repo changes.
  const [loadedRefs, setLoadedRefs] = useState<{ repo: string; refs: RepoRefs } | null>(null);
  const refs = loadedRefs?.repo === metadata.fullName ? loadedRefs.refs : null;
  const [loading, setLoading] = useState(false);
  const [custom, setCustom] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const current = refOf(metadata);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (next && !refs && metadata.source !== 'demo') {
      setLoading(true);
      try {
        const repo = metadata.fullName;
        setLoadedRefs({ repo, refs: await listRepoRefs(metadata.owner, metadata.name, token) });
      } finally {
        setLoading(false);
      }
    }
  };

  const pick = (ref: string) => {
    setOpen(false);
    setCustom('');
    if (ref && ref !== current) onSwitch(ref);
  };

  const branches = refs?.branches.length ? refs.branches : COMMON;

  return (
    <div className="relative" ref={rootRef}>
      <button
        type="button"
        onClick={toggle}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        title="Switch branch or tag"
        className="h-9 inline-flex items-center gap-1.5 rounded border-2 border-black bg-white dark:bg-[#150f26] px-2.5 text-xs font-bold font-mono gm-title shadow-[2px_2px_0_#000] disabled:opacity-50"
      >
        <GitBranch className="w-3.5 h-3.5" />
        <span className="max-w-[9rem] truncate">{current}</span>
        <ChevronDown className={`w-3 h-3 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div className="absolute right-0 top-full mt-1.5 z-50 w-64 rounded-md border-2 border-black bg-white dark:bg-[#120d24] shadow-[4px_4px_0_#000] overflow-hidden">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              pick(custom.trim());
            }}
            className="p-2 border-b-2 border-black"
          >
            <input
              autoFocus
              value={custom}
              onChange={(e) => setCustom(e.target.value)}
              placeholder="Type a branch, tag or commit…"
              aria-label="Custom ref"
              className="gm-input w-full px-2 py-1.5 font-mono"
            />
          </form>
          <div className="max-h-72 overflow-y-auto py-1" role="listbox">
            {loading && (
              <div className="flex items-center gap-2 px-3 py-2 text-xs gm-muted">
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading refs…
              </div>
            )}
            {!loading && (
              <>
                <div className="px-3 pt-1 pb-0.5 text-[10px] font-black uppercase tracking-wider gm-muted">
                  Branches{refs?.branches.length ? '' : ' (common)'}
                </div>
                {branches.map((b) => (
                  <button key={`b-${b}`} role="option" aria-selected={b === current} onClick={() => pick(b)} className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs font-mono gm-title hover:bg-purple-200 dark:hover:bg-purple-900/50">
                    <GitBranch className="w-3 h-3 shrink-0" />
                    <span className="truncate flex-1">{b}</span>
                    {b === metadata.defaultBranch && <span className="text-[9px] font-sans font-bold gm-muted">default</span>}
                    {b === current && <Check className="w-3 h-3 text-emerald-600" />}
                  </button>
                ))}
                {refs && refs.tags.length > 0 && (
                  <>
                    <div className="px-3 pt-2 pb-0.5 text-[10px] font-black uppercase tracking-wider gm-muted">Tags</div>
                    {refs.tags.map((t) => (
                      <button key={`t-${t}`} role="option" aria-selected={t === current} onClick={() => pick(t)} className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs font-mono gm-title hover:bg-purple-200 dark:hover:bg-purple-900/50">
                        <Tag className="w-3 h-3 shrink-0" />
                        <span className="truncate flex-1">{t}</span>
                        {t === current && <Check className="w-3 h-3 text-emerald-600" />}
                      </button>
                    ))}
                  </>
                )}
                {refs?.source === 'cdn' && <p className="px-3 py-2 text-[10px] gm-muted">API quota exhausted — branch list unavailable; tags via CDN. Type any branch above.</p>}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
