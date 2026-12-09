import React, { useEffect, useMemo, useState } from 'react';
import { X, ExternalLink, Copy, Check, Loader2, FileCode, AlertCircle } from 'lucide-react';
import 'highlight.js/styles/github-dark.css';
import { estimateTokens, fileImportance, importanceTier, languageForPath } from '../services/ingestEngine';

export interface FilePreviewModalProps {
  path: string;
  content: string | null;
  loading: boolean;
  error: string | null;
  sizeBytes?: number;
  githubUrl: string;
  onClose: () => void;
  onRetry: () => void;
}

const MAX_HIGHLIGHT_CHARS = 200_000;
const MAX_RENDER_CHARS = 600_000;

type Hljs = typeof import('highlight.js').default;
let hljsPromise: Promise<Hljs> | null = null;
const loadHljs = () => (hljsPromise ??= import('highlight.js/lib/common').then((m) => m.default as Hljs));

const TIER_STYLE: Record<string, string> = {
  core: 'bg-emerald-300 text-black',
  support: 'bg-sky-300 text-black',
  low: 'bg-amber-300 text-black',
  noise: 'bg-rose-300 text-black',
};

const FilePreviewModal: React.FC<FilePreviewModalProps> = ({
  path,
  content,
  loading,
  error,
  sizeBytes,
  githubUrl,
  onClose,
  onRetry,
}) => {
  // Highlighted HTML is tagged with its source text so a stale result is never shown.
  const [highlighted, setHighlighted] = useState<{ src: string; html: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const display = content && content.length > MAX_RENDER_CHARS ? content.slice(0, MAX_RENDER_CHARS) : content;
  const truncated = Boolean(content && content.length > MAX_RENDER_CHARS);
  const lineCount = useMemo(() => (display ? display.split('\n').length : 0), [display]);
  const tokens = content ? estimateTokens(content) : sizeBytes ? estimateTokens(sizeBytes) : 0;
  const score = fileImportance(path);
  const tier = importanceTier(score);

  const html = highlighted && highlighted.src === display ? highlighted.html : null;

  useEffect(() => {
    if (!display || display.length > MAX_HIGHLIGHT_CHARS) return;
    let cancelled = false;
    loadHljs()
      .then((hljs) => {
        if (cancelled) return;
        const lang = languageForPath(path);
        const result =
          lang && hljs.getLanguage(lang)
            ? hljs.highlight(display, { language: lang, ignoreIllegals: true })
            : hljs.highlightAuto(display);
        setHighlighted({ src: display, html: result.value });
      })
      .catch(() => {
        // fall back to plain text
      });
    return () => {
      cancelled = true;
    };
  }, [display, path]);

  useEffect(() => {
    const fn = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, [onClose]);

  const handleCopy = async () => {
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // clipboard unavailable
    }
  };

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center p-3 sm:p-6" role="dialog" aria-modal="true" aria-label={`Preview ${path}`}>
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
      <div className="relative w-full max-w-5xl h-[85vh] flex flex-col rounded-lg border-[3px] border-black bg-[#0c0917] shadow-[8px_8px_0_#000] overflow-hidden text-zinc-100">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b-[3px] border-black bg-[#150f38]">
          <div className="flex items-center gap-2 min-w-0">
            <FileCode className="w-4 h-4 text-purple-300 shrink-0" />
            <span className="font-mono text-sm font-bold text-white truncate" title={path}>
              {path}
            </span>
          </div>
          <div className="flex items-center gap-1.5 text-[11px] font-mono">
            <span className="px-2 py-0.5 rounded border border-black bg-purple-300 text-black font-bold">≈{tokens.toLocaleString()} tokens</span>
            {lineCount > 0 && <span className="px-2 py-0.5 rounded border border-black bg-zinc-200 text-black font-bold">{lineCount.toLocaleString()} lines</span>}
            <span className={`px-2 py-0.5 rounded border border-black font-bold ${TIER_STYLE[tier]}`} title={`Context importance score ${score}/100`}>
              {tier} · {score}
            </span>
            <button onClick={handleCopy} disabled={!content} className="ml-1 inline-flex items-center gap-1 px-2 py-1 rounded border-2 border-black bg-white text-black font-bold disabled:opacity-50">
              {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              {copied ? 'Copied' : 'Copy'}
            </button>
            <a href={githubUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 px-2 py-1 rounded border-2 border-black bg-purple-400 text-black font-bold">
              <ExternalLink className="w-3.5 h-3.5" />
              GitHub
            </a>
            <button onClick={onClose} aria-label="Close preview" className="inline-flex items-center justify-center w-7 h-7 rounded border-2 border-black bg-white text-black">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-auto">
          {loading && (
            <div className="h-full flex items-center justify-center gap-2 text-sm text-purple-200">
              <Loader2 className="w-5 h-5 animate-spin" />
              Fetching from raw.githubusercontent.com…
            </div>
          )}
          {!loading && error && (
            <div className="h-full flex flex-col items-center justify-center gap-3 text-center p-6">
              <AlertCircle className="w-8 h-8 text-rose-400" />
              <p className="text-sm font-bold text-rose-200">{error}</p>
              <button onClick={onRetry} className="px-3 py-1.5 rounded border-2 border-black bg-rose-300 text-black text-xs font-bold">
                Retry
              </button>
            </div>
          )}
          {!loading && !error && display !== null && (
            <div className="flex min-w-fit font-mono text-[12px] leading-[1.6]">
              <pre aria-hidden="true" className="sticky left-0 select-none text-right pr-3 pl-3 py-3 text-zinc-500 bg-[#0a0714] border-r border-white/10">
                {Array.from({ length: lineCount }, (_, i) => i + 1).join('\n')}
              </pre>
              <pre className="flex-1 py-3 px-4 whitespace-pre">
                {html !== null ? (
                  <code className="hljs !bg-transparent !p-0" dangerouslySetInnerHTML={{ __html: html }} />
                ) : (
                  <code className="text-zinc-100">{display}</code>
                )}
              </pre>
            </div>
          )}
        </div>
        {truncated && (
          <div className="px-4 py-2 border-t-2 border-black bg-amber-300 text-black text-xs font-bold">
            Preview truncated to {MAX_RENDER_CHARS.toLocaleString()} characters; the digest uses the full file.
          </div>
        )}
        {display !== null && display.length > MAX_HIGHLIGHT_CHARS && !truncated && (
          <div className="px-4 py-2 border-t-2 border-black bg-zinc-200 text-black text-xs font-bold">Large file: syntax highlighting skipped for performance.</div>
        )}
      </div>
    </div>
  );
};

export default FilePreviewModal;
