import React, { useMemo, useState } from 'react';
import {
  Sparkles,
  Copy,
  Check,
  Layers,
  ListOrdered,
  Download,
  Send,
  FileText,
  ScrollText,
  Landmark,
  Package,
  X,
} from 'lucide-react';
import type {
  AgentRulesFlavor,
  ArchitectureGraph,
  RepoMetadata,
  RepoTreeItem,
  ReverseMode,
  ReversePromptResult,
  TargetAgent,
} from '../types';
import {
  adrToMarkdown,
  buildPrdDocument,
  buildSpecDocument,
  generateAgentRules,
  inferAdrs,
  slugify,
} from '../services/forgeDocs';
import { createZip, downloadBlob, downloadText } from '../services/zipWriter';

interface ReverseTabProps {
  metadata: RepoMetadata;
  reverseResult: ReversePromptResult;
  targetAgent: TargetAgent;
  setTargetAgent: (agent: TargetAgent) => void;
  tree: RepoTreeItem[];
  readme: string;
  contents: Record<string, string>;
  graph?: ArchitectureGraph;
}

const AGENTS: { id: TargetAgent; name: string; icon: string; desc: string }[] = [
  { id: 'cursor', name: 'Cursor Composer', icon: '⚡', desc: 'Optimized for Cursor agentic vibe coding' },
  { id: 'claude', name: 'Claude Code', icon: '🤖', desc: 'Formatted for Anthropic Claude Code terminal' },
  { id: 'windsurf', name: 'Windsurf Cascade', icon: '🏄', desc: 'Direct instructions for Cascade AI' },
  { id: 'copilot', name: 'GitHub Copilot', icon: '🐙', desc: 'Production scaffolding prompt' },
  { id: 'chatgpt', name: 'ChatGPT 4o', icon: '💬', desc: 'Step-by-step reasoning prompt' },
];

const MODES: Array<{ id: ReverseMode; label: string; icon: React.ReactNode; file?: string }> = [
  { id: 'vibe', label: 'Vibe Prompt', icon: <Sparkles className="w-3.5 h-3.5" /> },
  { id: 'prd', label: 'PRD', icon: <FileText className="w-3.5 h-3.5" />, file: 'PRD.md' },
  { id: 'spec', label: 'Tech Spec', icon: <Layers className="w-3.5 h-3.5" />, file: 'SPEC.md' },
  { id: 'roadmap', label: 'Roadmap', icon: <ListOrdered className="w-3.5 h-3.5" />, file: 'ROADMAP.md' },
  { id: 'rules', label: 'Agent Rules', icon: <ScrollText className="w-3.5 h-3.5" /> },
  { id: 'adr', label: 'ADRs', icon: <Landmark className="w-3.5 h-3.5" /> },
];

const RULE_FLAVORS: Array<{ id: AgentRulesFlavor; file: string; label: string }> = [
  { id: 'cursorrules', file: '.cursorrules', label: 'Cursor' },
  { id: 'claude', file: 'CLAUDE.md', label: 'Claude Code' },
  { id: 'windsurfrules', file: '.windsurfrules', label: 'Windsurf' },
];

export const ReverseTab: React.FC<ReverseTabProps> = ({
  metadata,
  reverseResult,
  targetAgent,
  setTargetAgent,
  tree,
  readme,
  contents,
  graph,
}) => {
  const [mode, setMode] = useState<ReverseMode>('vibe');
  const [flavor, setFlavor] = useState<AgentRulesFlavor>('claude');
  const [copied, setCopied] = useState<string | null>(null);
  const [customInstruction, setCustomInstruction] = useState('');
  const [userPromptModifier, setUserPromptModifier] = useState('');

  const adrs = useMemo(() => inferAdrs(metadata, tree, contents, readme), [metadata, tree, contents, readme]);
  const rulesCtx = useMemo(
    () => ({ metadata, tree, contents, stack: reverseResult.inferredStack, graph }),
    [metadata, tree, contents, reverseResult.inferredStack, graph]
  );

  const docs = useMemo(() => {
    const prd = buildPrdDocument(metadata, reverseResult, readme, graph);
    const spec = buildSpecDocument(metadata, reverseResult, graph, adrs);
    const adrMarkdown = adrs.map((a) => adrToMarkdown(a, metadata)).join('\n---\n\n');
    return { prd, spec, adrMarkdown };
  }, [metadata, reverseResult, readme, graph, adrs]);

  const rulesText = useMemo(() => generateAgentRules(flavor, rulesCtx), [flavor, rulesCtx]);

  const baseContent =
    mode === 'vibe'
      ? reverseResult.vibePrompt
      : mode === 'prd'
      ? docs.prd
      : mode === 'spec'
      ? docs.spec
      : mode === 'roadmap'
      ? reverseResult.roadmap
      : mode === 'rules'
      ? rulesText
      : docs.adrMarkdown;

  const displayContent = userPromptModifier && mode !== 'adr' ? `${baseContent}\n\n## Additional Instructions\n${userPromptModifier}` : baseContent;

  const currentFileName =
    mode === 'rules'
      ? RULE_FLAVORS.find((f) => f.id === flavor)!.file
      : mode === 'adr'
      ? 'ADRS.md'
      : mode === 'vibe'
      ? 'VIBE_PROMPT.md'
      : MODES.find((m) => m.id === mode)?.file ?? `${mode}.md`;

  const copy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      // clipboard unavailable
    }
  };

  const withModifier = (text: string) => (userPromptModifier ? `${text}\n\n## Additional Instructions\n${userPromptModifier}` : text);

  const downloadBundle = () => {
    const files = [
      { name: 'PRD.md', content: withModifier(docs.prd) },
      { name: 'SPEC.md', content: withModifier(docs.spec) },
      { name: 'ROADMAP.md', content: withModifier(reverseResult.roadmap) },
      { name: 'VIBE_PROMPT.md', content: withModifier(reverseResult.vibePrompt) },
      ...RULE_FLAVORS.map((f) => ({ name: f.file, content: withModifier(generateAgentRules(f.id, rulesCtx)) })),
      ...adrs.map((a) => ({ name: `docs/adr/${a.id.replace('ADR-', '')}-${slugify(a.title)}.md`, content: adrToMarkdown(a, metadata) })),
    ];
    downloadBlob(createZip(files), `${metadata.name}-promptforge-docs.zip`);
  };

  const handleApplyCustomInstruction = (e: React.FormEvent) => {
    e.preventDefault();
    if (customInstruction.trim()) setUserPromptModifier(customInstruction.trim());
  };

  return (
    <div className="mx-auto max-w-5xl px-4 sm:px-8 space-y-6 pb-16">
      {/* Header */}
      <div className="neo-card p-6 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-md border-2 border-black bg-pink-400 flex items-center justify-center text-black shadow-[2px_2px_0_#000]">
              <Sparkles className="w-6 h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-xl sm:text-2xl font-black tracking-tight gm-title">PromptForge Generator</h2>
                <span className="new-badge">REVERSE</span>
              </div>
              <p className="text-xs sm:text-sm gm-text font-medium mt-0.5">
                Reverse engineer <strong className="gm-title">{metadata.fullName}</strong> into PRDs, specs, ADRs and agent instructions.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button onClick={downloadBundle} className="neo-action-btn-primary py-2 text-xs" title="PRD.md, SPEC.md, ROADMAP.md, agent rules and docs/adr/*.md">
              <Package className="w-4 h-4" />
              Download docs bundle (.zip)
            </button>
            {(['prd', 'spec', 'roadmap'] as const).map((m) => {
              const file = MODES.find((x) => x.id === m)!.file!;
              const content = m === 'prd' ? docs.prd : m === 'spec' ? docs.spec : reverseResult.roadmap;
              return (
                <button key={m} onClick={() => downloadText(withModifier(content), file, 'text/markdown;charset=utf-8')} className="neo-action-btn !min-h-[36px] py-1.5 text-xs">
                  <Download className="w-3.5 h-3.5" />
                  {file}
                </button>
              );
            })}
          </div>
        </div>

        {/* Target agent */}
        <div className="pt-2 border-t-2 border-black space-y-2">
          <span className="gm-label">Target AI Agent Platform</span>
          <div className="flex flex-wrap gap-2">
            {AGENTS.map((agent) => (
              <button key={agent.id} type="button" onClick={() => setTargetAgent(agent.id)} aria-pressed={targetAgent === agent.id} className="gm-chip !h-9" title={agent.desc}>
                <span>{agent.icon}</span>
                <span>{agent.name}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="pt-2 flex flex-wrap items-center gap-1.5 text-xs">
          <span className="gm-label mr-1">Inferred Stack:</span>
          {reverseResult.inferredStack.map((tech) => (
            <span key={tech} className="px-2 py-0.5 rounded border border-black bg-white dark:bg-[#0c0917] text-[11px] font-bold gm-title shadow-[1px_1px_0_#000]">
              {tech}
            </span>
          ))}
        </div>
      </div>

      {/* Mode switcher */}
      <div className="neo-card p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Output type">
            {MODES.map((m) => (
              <button key={m.id} role="tab" aria-selected={mode === m.id} onClick={() => setMode(m.id)} className="gm-chip">
                {m.icon}
                <span>{m.label}</span>
              </button>
            ))}
          </div>
          <div className="text-xs font-mono gm-muted">
            {displayContent.length.toLocaleString()} chars • ~{displayContent.split(/\s+/).length.toLocaleString()} words
          </div>
        </div>

        {mode === 'rules' && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <span className="gm-label mr-1">Format:</span>
            {RULE_FLAVORS.map((f) => (
              <button key={f.id} onClick={() => setFlavor(f.id)} aria-pressed={flavor === f.id} className="gm-chip !h-8 font-mono">
                {f.file}
                <span className="font-sans font-medium opacity-80">({f.label})</span>
              </button>
            ))}
          </div>
        )}

        {mode !== 'adr' && (
          <form onSubmit={handleApplyCustomInstruction} className="flex gap-2 pt-1">
            <input
              type="text"
              placeholder="Add a steering instruction (e.g. 'Build in Next.js App Router with TypeScript')..."
              value={customInstruction}
              onChange={(e) => setCustomInstruction(e.target.value)}
              className="gm-input flex-1 px-3 py-1.5 shadow-[2px_2px_0_#000]"
            />
            <button type="submit" className="neo-action-btn !min-h-[34px] !py-1 !px-3 text-xs">
              <Send className="w-3 h-3" />
              Apply
            </button>
            {userPromptModifier && (
              <button type="button" onClick={() => setUserPromptModifier('')} className="neo-action-btn !min-h-[34px] !py-1 !px-2 text-xs" title="Remove instruction">
                <X className="w-3 h-3" />
              </button>
            )}
          </form>
        )}
      </div>

      {/* ADR cards */}
      {mode === 'adr' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {adrs.map((adr) => (
            <article key={adr.id} className="neo-card p-4 space-y-2.5">
              <div className="flex items-start justify-between gap-2">
                <h3 className="text-sm font-black gm-title leading-snug">
                  <span className="font-mono text-purple-700 dark:text-purple-300">{adr.id}</span> · {adr.title}
                </h3>
                <span
                  className={`shrink-0 px-2 py-0.5 rounded border border-black text-[10px] font-black ${
                    adr.status === 'Accepted' ? 'bg-emerald-300 text-black' : 'bg-amber-300 text-black'
                  }`}
                  title={adr.status === 'Inferred' ? 'Lower confidence — confirm with maintainers' : 'Strong evidence in repository'}
                >
                  {adr.status}
                </span>
              </div>
              <p className="text-xs gm-text leading-relaxed">
                <strong className="gm-title">Context: </strong>
                {adr.context}
              </p>
              <p className="text-xs gm-text leading-relaxed">
                <strong className="gm-title">Decision: </strong>
                {adr.decision}
              </p>
              <ul className="text-xs gm-text space-y-0.5">
                {adr.consequences.map((c) => (
                  <li key={c} className={c.startsWith('+') ? 'text-emerald-700 dark:text-emerald-300' : c.startsWith('−') ? 'text-rose-700 dark:text-rose-300' : ''}>
                    {c}
                  </li>
                ))}
              </ul>
              {adr.evidence.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {adr.evidence.map((e) => (
                    <code key={e} className="px-1.5 py-0.5 rounded border border-black bg-white dark:bg-[#0c0917] text-[10px] gm-title">
                      {e}
                    </code>
                  ))}
                </div>
              )}
              <button onClick={() => downloadText(adrToMarkdown(adr, metadata), `${adr.id}-${slugify(adr.title)}.md`, 'text/markdown;charset=utf-8')} className="neo-action-btn !min-h-[28px] !py-0.5 !px-2 text-[11px]">
                <Download className="w-3 h-3" />
                Download .md
              </button>
            </article>
          ))}
        </div>
      )}

      {/* Main viewer */}
      <div className="neo-card p-5 space-y-3">
        <div className="flex items-center justify-between pb-2 border-b-2 border-black">
          <span className="text-xs font-bold gm-title font-mono">{currentFileName}</span>
          <div className="flex items-center gap-1.5">
            <button onClick={() => downloadText(displayContent, currentFileName, 'text/markdown;charset=utf-8')} className="neo-action-btn !min-h-[28px] !py-0.5 !px-2.5 text-xs">
              <Download className="w-3.5 h-3.5" />
              Download
            </button>
            <button onClick={() => copy('main', displayContent)} className="neo-action-btn-primary !min-h-[28px] !py-0.5 !px-2.5 text-xs">
              {copied === 'main' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copied === 'main' ? 'Copied' : mode === 'vibe' ? `Copy for ${AGENTS.find((a) => a.id === targetAgent)?.name.split(' ')[0]}` : 'Copy'}</span>
            </button>
          </div>
        </div>

        <div className="gm-code p-4 font-mono text-xs h-[480px] overflow-y-auto leading-relaxed select-text">
          <pre className="whitespace-pre-wrap">{displayContent}</pre>
        </div>
      </div>
    </div>
  );
};
