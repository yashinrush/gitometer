import React, { useEffect } from 'react';
import { History, X, Trash2, GitBranch, Star, Sparkles, CloudOff } from 'lucide-react';
import type { RepoSnapshot } from '../types';
import { refOf } from '../types';

interface HistoryDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  entries: RepoSnapshot[];
  currentKey: string;
  onRestore: (entry: RepoSnapshot) => void;
  onRemove: (key: string) => void;
  onClear: () => void;
}

function timeAgo(ts: number): string {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export const HistoryDrawer: React.FC<HistoryDrawerProps> = ({ isOpen, onClose, entries, currentKey, onRestore, onRemove, onClear }) => {
  useEffect(() => {
    if (!isOpen) return;
    const fn = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[90]" role="dialog" aria-modal="true" aria-label="Analysis history">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <aside className="absolute inset-y-0 left-0 w-full max-w-sm flex flex-col border-r-[3px] border-black bg-[hsl(var(--neo-panel))] shadow-[8px_0_0_#000]">
        <div className="flex items-center justify-between px-4 py-3 border-b-[3px] border-black">
          <div className="flex items-center gap-2">
            <History className="w-4 h-4 gm-title" />
            <span className="font-black gm-title">Analysis History</span>
            <span className="text-[11px] font-mono gm-muted">{entries.length}/10</span>
          </div>
          <button onClick={onClose} aria-label="Close history" className="w-8 h-8 inline-flex items-center justify-center rounded-md border-2 border-black bg-white text-black">
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="px-4 py-2 text-[11px] gm-muted border-b border-black/20">
          Restores instantly from this browser — no re-fetching and no repeat AI calls. Stored locally only.
        </p>

        <div className="flex-1 overflow-y-auto p-3 space-y-2">
          {entries.length === 0 && <p className="p-4 text-sm gm-muted text-center">No analyses yet. Analyze a repository to save it here.</p>}
          {entries.map((entry) => {
            const isCurrent = entry.key === currentKey;
            const fileCount = entry.tree.filter((t) => t.type === 'blob').length;
            return (
              <div
                key={entry.key}
                className={`group relative rounded-md border-2 border-black p-3 shadow-[2px_2px_0_#000] transition-transform ${
                  isCurrent ? 'bg-purple-300 text-black' : 'bg-white dark:bg-[#150f26] hover:-translate-y-0.5'
                }`}
              >
                <button onClick={() => onRestore(entry)} className="w-full text-left space-y-1" disabled={isCurrent}>
                  <div className="flex items-center gap-1.5 pr-7">
                    <span className={`font-black text-sm truncate ${isCurrent ? 'text-black' : 'gm-title'}`}>{entry.metadata.fullName}</span>
                  </div>
                  <div className={`flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] font-mono ${isCurrent ? 'text-black/80' : 'gm-muted'}`}>
                    <span className="inline-flex items-center gap-1">
                      <GitBranch className="w-3 h-3" />
                      {refOf(entry.metadata)}
                    </span>
                    {entry.metadata.stars > 0 && (
                      <span className="inline-flex items-center gap-1">
                        <Star className="w-3 h-3" />
                        {entry.metadata.stars.toLocaleString()}
                      </span>
                    )}
                    <span>{fileCount.toLocaleString()} files</span>
                    <span>{timeAgo(entry.savedAt)}</span>
                  </div>
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {entry.graph && (
                      <span className="inline-flex items-center gap-1 rounded border border-black bg-emerald-300 px-1.5 text-[10px] font-bold text-black">
                        <Sparkles className="w-2.5 h-2.5" /> CodeMap cached
                      </span>
                    )}
                    {entry.reverse && Object.keys(entry.reverse).length > 0 && (
                      <span className="rounded border border-black bg-sky-300 px-1.5 text-[10px] font-bold text-black">
                        PromptForge × {Object.keys(entry.reverse).length}
                      </span>
                    )}
                    {entry.metadata.source === 'cdn' && (
                      <span className="inline-flex items-center gap-1 rounded border border-black bg-amber-300 px-1.5 text-[10px] font-bold text-black">
                        <CloudOff className="w-2.5 h-2.5" /> CDN
                      </span>
                    )}
                    {isCurrent && <span className="rounded border border-black bg-black px-1.5 text-[10px] font-bold text-white">current</span>}
                  </div>
                </button>
                <button
                  onClick={() => onRemove(entry.key)}
                  aria-label={`Remove ${entry.metadata.fullName} from history`}
                  className="absolute top-2 right-2 w-7 h-7 inline-flex items-center justify-center rounded border-2 border-black bg-white text-black opacity-70 hover:opacity-100 hover:bg-rose-300"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            );
          })}
        </div>

        {entries.length > 0 && (
          <div className="p-3 border-t-[3px] border-black">
            <button onClick={onClear} className="w-full h-9 rounded-md border-2 border-black bg-rose-300 text-black text-xs font-bold shadow-[2px_2px_0_#000]">
              Clear all history
            </button>
          </div>
        )}
      </aside>
    </div>
  );
};
