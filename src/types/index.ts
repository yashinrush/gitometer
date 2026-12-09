export interface RepoMetadata {
  owner: string;
  name: string;
  fullName: string;
  description: string;
  stars: number;
  forks: number;
  openIssues: number;
  defaultBranch: string;
  language: string;
  license?: string;
  topics: string[];
  htmlUrl: string;
  updatedAt: string;
  sizeKb: number;
  /** The branch / tag / commit actually analyzed (defaults to defaultBranch). */
  ref?: string;
  /** Where repository data came from: GitHub REST API, CDN fallback (jsDelivr + raw), or bundled demo. */
  source?: DataSource;
}

export type DataSource = 'api' | 'cdn' | 'demo';

/** Resolve the git ref to use for links and raw file fetches. */
export function refOf(meta: Pick<RepoMetadata, 'ref' | 'defaultBranch'>): string {
  return meta.ref || meta.defaultBranch || 'main';
}

export interface RateLimitInfo {
  limit: number;
  remaining: number;
  /** Epoch milliseconds when the quota resets. */
  resetAt: number;
  authenticated: boolean;
  /** Epoch milliseconds when this snapshot was taken; 0 = never fetched. */
  updatedAt: number;
}

export interface RepoTreeItem {
  path: string;
  mode: string;
  type: 'blob' | 'tree';
  sha: string;
  size?: number;
  url?: string;
  selected?: boolean;
}

export interface IngestOptions {
  includePatterns: string;
  excludePatterns: string;
  maxFileSizeKb: number;
  patternType: 'exclude' | 'include';
  includeGitignore: boolean;
}

export interface IngestStats {
  fileCount: number;
  dirCount: number;
  totalSizeKb: number;
  tokenCount: number;
  charCount: number;
}

export interface IngestResult {
  stats: IngestStats;
  treeText: string;
  digestText: string;
  selectedPaths: string[];
}

export interface ArchitectureNode {
  id: string;
  label: string;
  path: string | null;
  type: 'ui' | 'api' | 'service' | 'data' | 'worker' | 'external' | 'config';
  subsystem: string;
  description: string;
}

export interface ArchitectureEdge {
  from: string;
  to: string;
  label?: string;
  isDashed?: boolean;
  evidencePath?: string | null;
}

export interface ArchitectureSubsystem {
  id: string;
  name: string;
  color: string;
  nodeIds: string[];
}

export interface ArchitectureGraph {
  title: string;
  summary: string;
  nodes: ArchitectureNode[];
  edges: ArchitectureEdge[];
  subsystems: ArchitectureSubsystem[];
  mermaidSource: string;
  /** Code-analysis facts behind the diagram (absent for legacy/heuristic graphs). */
  insights?: GraphInsights;
}

export interface GraphInsights {
  /** ai = Gemini graph validated against code; code = built from parsed imports; heuristic = filename guesses. */
  source: 'ai' | 'code' | 'heuristic';
  analyzedFiles: number;
  totalSourceFiles: number;
  /** Resolved internal file→file import relationships. */
  importEdges: number;
  /** For AI graphs: how many drawn edges are backed by an import in the code. */
  evidenceBacked?: { backed: number; total: number };
  /** Import cycles (strongly connected components), as file paths. */
  cycles: string[][];
  hotspots: Array<{ path: string; fanIn: number; fanOut: number }>;
  externals: Array<{ name: string; label: string; category: string; importers: number }>;
  entryPoints: string[];
  /** Analyzed files with no internal imports in or out. */
  orphans: number;
}

export type CodeMapView = 'system' | 'dataflow' | 'dependencies' | 'modules';

export type TargetAgent = 'cursor' | 'claude' | 'windsurf' | 'copilot' | 'chatgpt';

export type ReverseMode = 'vibe' | 'prd' | 'spec' | 'roadmap' | 'rules' | 'adr';

export type AgentRulesFlavor = 'cursorrules' | 'claude' | 'windsurfrules';

export interface ArchitectureDecisionRecord {
  id: string;
  title: string;
  status: 'Accepted' | 'Inferred';
  context: string;
  decision: string;
  consequences: string[];
  alternatives: string[];
  /** Repository paths that support this inference. */
  evidence: string[];
}

export interface RepoSnapshot {
  key: string;
  savedAt: number;
  metadata: RepoMetadata;
  tree: RepoTreeItem[];
  readme: string;
  sampleFiles: Record<string, string>;
  graph?: ArchitectureGraph;
  reverse?: Partial<Record<TargetAgent, ReversePromptResult>>;
}

export interface ReversePromptResult {
  vibePrompt: string;
  prdSpec: string;
  roadmap: string;
  inferredStack: string[];
  keyCapabilities: string[];
}

export type ActiveTab = 'home' | 'codelens' | 'codemap' | 'promptforge';

export interface AppSettings {
  githubToken: string;
  openAiKey: string;
  anthropicKey: string;
  geminiKey: string;
  theme: 'dark' | 'light';
}
