import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import type {
  ActiveTab,
  AppSettings,
  ArchitectureGraph,
  IngestOptions,
  IngestResult,
  RepoMetadata,
  RepoSnapshot,
  RepoTreeItem,
  ReversePromptResult,
  TargetAgent,
} from './types';
import { refOf } from './types';
import { DEMO_REPOSITORIES } from './services/demoData';
import {
  fetchFileContent,
  fetchFileContents,
  loadRepository,
  parseRepoInput,
} from './services/github';
import {
  buildAsciiTree,
  buildPromptDigest,
  calculateIngestStats,
  fileImportance,
  filterTreeItems,
  isLikelyBinary,
} from './services/ingestEngine';
import { generateArchitectureGraph, scoreSourcePath } from './services/diagramEngine';
import { loadServerAiStatus, serverAi } from './services/aiTransport';
import type { ServerAiStatus } from './services/aiTransport';
import { buildCodeGraph, crawlArchitectureSample } from './services/codeGraph';
import { buildCodeArchitecture, insightsFromCodeGraph } from './services/codeArchitecture';
import { generateReversePrompt } from './services/reverseEngine';
import {
  generateAiArchitecture,
  generateAiReversePrd,
} from './services/geminiService';
import {
  clearHistory,
  loadHistory,
  patchSnapshot,
  removeSnapshot,
  upsertSnapshot,
} from './services/historyStore';

import { Navbar } from './components/Navbar';
import { HeroInput } from './components/HeroInput';
import { StatsBar } from './components/StatsBar';
import { OmniDashboard } from './components/OmniDashboard';
import { IngestTab } from './components/IngestTab';
import type { ContentProgress } from './components/IngestTab';
import { DiagramTab } from './components/DiagramTab';
import type { GenerationStatus } from './components/DiagramTab';
import { ReverseTab } from './components/ReverseTab';
import { SettingsModal } from './components/SettingsModal';
import { RateLimitPill } from './components/RateLimitPill';
import { HistoryDrawer } from './components/HistoryDrawer';
import { BranchSwitcher } from './components/BranchSwitcher';
import PatternWaves from './components/PatternWaves';

const AUTO_PREFETCH_FILES = 60;
const MANUAL_FETCH_LIMIT = 400;
const CONTENT_CHUNK = 25;

const ANALYSIS_SAMPLE_FILES = 80;
const DEEP_SCAN_FILES = 300;

const repoKeyOf = (meta: RepoMetadata) => `${meta.fullName}@${refOf(meta)}`;

export const App: React.FC = () => {
  // Keys here are only ones the user typed into Settings. Deployment keys live on the server
  // (GEMINI_API_KEY / OPENAI_API_KEY) behind /api proxies and are never bundled into the client.
  const [settings, setSettings] = useState<AppSettings>(() => {
    const defaults: AppSettings = { githubToken: '', openAiKey: '', anthropicKey: '', geminiKey: '', theme: 'dark' };
    try {
      const saved = localStorage.getItem('gitometer_settings');
      if (saved) return { ...defaults, ...JSON.parse(saved) };
    } catch {
      // ignore corrupt settings
    }
    return defaults;
  });

  const [serverAiStatus, setServerAiStatus] = useState<ServerAiStatus>(() => serverAi());
  useEffect(() => {
    loadServerAiStatus().then(setServerAiStatus);
  }, []);

  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<ActiveTab>('home');
  const [targetAgent, setTargetAgent] = useState<TargetAgent>('cursor');
  const [wavePreset, setWavePreset] = useState<'silk' | 'ocean' | 'lines' | 'terminal' | 'mesh'>('silk');
  const [showWaves, setShowWaves] = useState<boolean>(true);

  // Default featured repository
  const defaultRepo = 'fastapi/fastapi';
  const [repoInput, setRepoInput] = useState<string>(defaultRepo);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);

  const [metadata, setMetadata] = useState<RepoMetadata>({ ...DEMO_REPOSITORIES[defaultRepo].metadata, source: 'demo' });
  const [rawTree, setRawTree] = useState<RepoTreeItem[]>(DEMO_REPOSITORIES[defaultRepo].tree);
  const [readme, setReadme] = useState<string>(DEMO_REPOSITORIES[defaultRepo].readme);
  /** Small set of ranked source excerpts used as AI context. Set once per load. */
  const [sampleFiles, setSampleFiles] = useState<Record<string, string>>(DEMO_REPOSITORIES[defaultRepo].sampleFiles);
  /** Growing cache of fetched file contents used by CodeLens digests and previews. */
  const [contents, setContents] = useState<Record<string, string>>(DEMO_REPOSITORIES[defaultRepo].sampleFiles);
  /** Paths the user (or budget compressor) excluded. Kept separate so the tree stays referentially stable. */
  const [deselected, setDeselected] = useState<Set<string>>(() => new Set());
  const [contentProgress, setContentProgress] = useState<ContentProgress>({ active: false, done: 0, total: 0 });

  const [history, setHistory] = useState<RepoSnapshot[]>(() => loadHistory());
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);

  const [ingestOptions, setIngestOptions] = useState<IngestOptions>({
    includePatterns: '',
    excludePatterns: '*.png, *.jpg, *.svg, *.lock',
    maxFileSizeKb: 50,
    patternType: 'exclude',
    includeGitignore: false,
  });

  const [isDark, setIsDark] = useState<boolean>(() => settings.theme !== 'light');
  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDark);
  }, [isDark]);

  const repoKey = repoKeyOf(metadata);
  const repoKeyRef = useRef(repoKey);
  repoKeyRef.current = repoKey;
  const geminiKey = settings.geminiKey?.trim() || '';
  /** Gemini is usable with the user's own key or through the server proxy. */
  const geminiAvailable = Boolean(geminiKey) || serverAiStatus.gemini;

  // Race guards & caches
  const analysisSeq = useRef(0);
  const contentAbort = useRef<AbortController | null>(null);
  const graphCache = useRef(new Map<string, ArchitectureGraph>());
  const reverseCache = useRef(new Map<string, ReversePromptResult>());

  /* ------------------------------------------------------------------ */
  /* File contents (raw CDN, zero API quota)                              */
  /* ------------------------------------------------------------------ */
  const loadContents = useCallback(async (meta: RepoMetadata, paths: string[]) => {
    contentAbort.current?.abort();
    const controller = new AbortController();
    contentAbort.current = controller;
    const key = repoKeyOf(meta);
    if (paths.length === 0) return;

    let done = 0;
    setContentProgress({ active: true, done: 0, total: paths.length });
    for (let i = 0; i < paths.length; i += CONTENT_CHUNK) {
      if (controller.signal.aborted || repoKeyRef.current !== key) break;
      const chunk = paths.slice(i, i + CONTENT_CHUNK);
      const result = await fetchFileContents(meta, chunk, {
        concurrency: 8,
        signal: controller.signal,
        onProgress: () => setContentProgress({ active: true, done: ++done, total: paths.length }),
      });
      if (controller.signal.aborted || repoKeyRef.current !== key) break;
      setContents((prev) => ({ ...prev, ...result }));
    }
    if (contentAbort.current === controller) setContentProgress({ active: false, done, total: paths.length });
  }, []);

  /** Highest-importance text files that are selectable and not yet loaded. */
  const pickContentCandidates = useCallback(
    (tree: RepoTreeItem[], have: Record<string, string>, excluded: Set<string>, limit: number) =>
      filterTreeItems(tree, ingestOptions)
        .filter((t) => t.type === 'blob' && !excluded.has(t.path) && !isLikelyBinary(t.path) && have[t.path] === undefined)
        .sort((a, b) => fileImportance(b.path) - fileImportance(a.path))
        .slice(0, limit)
        .map((t) => t.path),
    [ingestOptions]
  );

  /* ------------------------------------------------------------------ */
  /* Repository analysis                                                  */
  /* ------------------------------------------------------------------ */
  const handleAnalyze = useCallback(
    async (inputUrl: string, refOverride?: string) => {
      const parsed = parseRepoInput(inputUrl);
      if (!parsed) {
        setError('Please enter a valid GitHub URL or owner/repo slug.');
        return;
      }
      if (refOverride) parsed.branch = refOverride;

      const seq = ++analysisSeq.current;
      contentAbort.current?.abort();
      setIsLoading(true);
      setError(null);

      try {
        const loaded = await loadRepository(parsed, settings.githubToken);
        if (seq !== analysisSeq.current) return; // superseded by a newer analysis

        // Architecture sample: the most important source files + configs (for import resolution),
        // fetched from the raw CDN (no API quota). Parsed into a dependency graph for CodeMap
        // and used as excerpts/evidence for the AI.
        const samples =
          loaded.source === 'demo'
            ? loaded.sampleFiles
            : await crawlArchitectureSample(loaded.tree, (paths) => fetchFileContents(loaded.metadata, paths, { concurrency: 10 }), {
                budget: ANALYSIS_SAMPLE_FILES,
                score: scoreSourcePath,
              });
        if (seq !== analysisSeq.current) return;

        const tree = loaded.tree.map((t) => ({ ...t, selected: true }));
        setMetadata(loaded.metadata);
        setRawTree(tree);
        setReadme(loaded.readme);
        setSampleFiles(samples);
        setContents(samples);
        setDeselected(new Set());
        setWarnings(loaded.warnings);
        setRepoInput(loaded.metadata.fullName);

        if (loaded.source !== 'demo') {
          setHistory(
            upsertSnapshot({
              key: repoKeyOf(loaded.metadata),
              savedAt: Date.now(),
              metadata: loaded.metadata,
              tree,
              readme: loaded.readme,
              sampleFiles: samples,
            })
          );
          // Warm CodeLens with the most important files in the background.
          repoKeyRef.current = repoKeyOf(loaded.metadata);
          void loadContents(loaded.metadata, pickContentCandidates(tree, samples, new Set(), AUTO_PREFETCH_FILES));
        }
      } catch (err) {
        if (seq !== analysisSeq.current) return;
        setError((err as Error)?.message || 'Failed to analyze repository.');
      } finally {
        if (seq === analysisSeq.current) setIsLoading(false);
      }
    },
    [settings.githubToken, loadContents, pickContentCandidates]
  );

  const restoreSnapshot = useCallback((entry: RepoSnapshot) => {
    analysisSeq.current++; // cancel any in-flight analysis
    contentAbort.current?.abort();
    if (entry.graph) graphCache.current.set(entry.key, entry.graph);
    for (const [agent, result] of Object.entries(entry.reverse ?? {})) {
      if (result) reverseCache.current.set(`${entry.key}|${agent}`, result);
    }
    setMetadata(entry.metadata);
    setRawTree(entry.tree.map((t) => ({ ...t, selected: true })));
    setReadme(entry.readme);
    setSampleFiles(entry.sampleFiles);
    setContents(entry.sampleFiles);
    setDeselected(new Set());
    setWarnings([]);
    setError(null);
    setIsLoading(false);
    setContentProgress({ active: false, done: 0, total: 0 });
    setRepoInput(entry.metadata.fullName);
    setIsHistoryOpen(false);
  }, []);

  /* ------------------------------------------------------------------ */
  /* CodeLens selection                                                   */
  /* ------------------------------------------------------------------ */
  const handleToggleItemSelection = useCallback(
    (path: string) => {
      setDeselected((prev) => {
        const next = new Set(prev);
        const item = rawTree.find((t) => t.path === path);
        const affected =
          item?.type === 'tree' ? rawTree.filter((t) => t.path === path || t.path.startsWith(`${path}/`)).map((t) => t.path) : [path];
        const deselecting = !prev.has(path);
        affected.forEach((p) => (deselecting ? next.add(p) : next.delete(p)));
        return next;
      });
    },
    [rawTree]
  );
  const handleSelectAll = () => setDeselected(new Set());
  const handleDeselectAll = () => setDeselected(new Set(rawTree.map((t) => t.path)));

  const filteredTree = useMemo(() => filterTreeItems(rawTree, ingestOptions), [rawTree, ingestOptions]);
  const treeWithSelection = useMemo(
    () => filteredTree.map((item) => ({ ...item, selected: !deselected.has(item.path) })),
    [filteredTree, deselected]
  );

  const ingestResult: IngestResult = useMemo(() => {
    const selectedBlobs = treeWithSelection.filter((i) => i.type === 'blob' && i.selected);
    const asciiTree = buildAsciiTree(selectedBlobs);
    const stats = calculateIngestStats(selectedBlobs, contents);
    const selectedContents: Record<string, string> = {};
    for (const b of selectedBlobs) if (contents[b.path] !== undefined) selectedContents[b.path] = contents[b.path];
    return {
      stats,
      treeText: asciiTree,
      digestText: buildPromptDigest(metadata, asciiTree, selectedContents, readme),
      selectedPaths: selectedBlobs.map((s) => s.path),
    };
  }, [treeWithSelection, contents, metadata, readme]);

  const handleLoadSelectedContents = () => {
    void loadContents(metadata, pickContentCandidates(rawTree, contents, deselected, MANUAL_FETCH_LIMIT));
  };

  const handleFetchFile = useCallback(
    async (path: string) => {
      const text = await fetchFileContent(metadata.owner, metadata.name, path, refOf(metadata));
      setContents((prev) => ({ ...prev, [path]: text }));
      return text;
    },
    [metadata]
  );

  /* ------------------------------------------------------------------ */
  /* CodeMap: deterministic baseline + cached Gemini enrichment           */
  /* ------------------------------------------------------------------ */
  /** Import graph parsed from the architecture sample (stable per load / deep scan). */
  const codeGraph = useMemo(() => buildCodeGraph(rawTree, sampleFiles), [rawTree, sampleFiles]);
  const baselineGraph = useCallback(
    (): ArchitectureGraph =>
      /rushclaw/i.test(metadata.fullName) // hand-curated profile
        ? generateArchitectureGraph(metadata, rawTree)
        : buildCodeArchitecture(metadata, codeGraph) ?? {
            ...generateArchitectureGraph(metadata, rawTree),
            insights: { ...insightsFromCodeGraph(codeGraph, 'heuristic') },
          },
    [metadata, rawTree, codeGraph]
  );

  const [architectureGraph, setArchitectureGraph] = useState<ArchitectureGraph>(() => generateArchitectureGraph(metadata, rawTree));
  const [deepScan, setDeepScan] = useState<ContentProgress>({ active: false, done: 0, total: 0 });
  const [codemapGenStatus, setCodemapGenStatus] = useState<GenerationStatus>({
    currentStage: 'complete',
    stageIndex: 4,
    logs: [],
    isGenerating: false,
    error: null,
    isAi: false,
  });

  useEffect(() => {
    const cached = graphCache.current.get(repoKey);
    if (cached) {
      setArchitectureGraph(cached);
      return;
    }
    setArchitectureGraph(baselineGraph());
    if (!geminiAvailable) return;

    let cancelled = false;
    generateAiArchitecture(metadata, rawTree, readme, geminiKey, sampleFiles, codeGraph)
      .then((aiGraph) => {
        if (cancelled || !aiGraph?.nodes?.length) return;
        graphCache.current.set(repoKey, aiGraph);
        setArchitectureGraph(aiGraph);
        setHistory(patchSnapshot(repoKey, { graph: aiGraph }));
      })
      .catch((err) => console.warn('Gemini architecture enrichment failed:', err));
    return () => {
      cancelled = true;
    };
    // repoKey identifies metadata+ref; rawTree/readme/sampleFiles (→ codeGraph) change together on load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoKey, rawTree, readme, codeGraph, geminiKey, geminiAvailable]);

  /** Parse more of the codebase (next-most-important source files) and rebuild the diagram. */
  const handleDeepScan = useCallback(async () => {
    const meta = metadata;
    const key = repoKeyOf(meta);
    if (meta.source === 'demo') return;
    setDeepScan({ active: true, done: codeGraph.files.length, total: DEEP_SCAN_FILES });
    // Keep following imports from what is already parsed, up to a much larger budget.
    const all = await crawlArchitectureSample(rawTree, (paths) => fetchFileContents(meta, paths, { concurrency: 10 }), {
      budget: DEEP_SCAN_FILES,
      initial: sampleFiles,
      score: scoreSourcePath,
      onProgress: (done, total) => repoKeyRef.current === key && setDeepScan({ active: true, done, total }),
    });
    if (repoKeyRef.current !== key) return;
    graphCache.current.delete(key); // force a rebuild (and AI re-validation) with the larger sample
    setSampleFiles(all);
    setContents((prev) => ({ ...prev, ...all }));
    setDeepScan({ active: false, done: Object.keys(all).length, total: DEEP_SCAN_FILES });
  }, [metadata, rawTree, sampleFiles, codeGraph.files.length]);

  const handleRegenerateCodemap = useCallback(async () => {
    const key = repoKey;
    const stillCurrent = () => repoKeyRef.current === key;
    setCodemapGenStatus({ currentStage: 'ingesting', stageIndex: 0, logs: [`Parsed ${codeGraph.files.length} source files · ${codeGraph.edges.length} import edges`], isGenerating: true, error: null, isAi: true });
    setArchitectureGraph(baselineGraph());
    if (!geminiAvailable) {
      setCodemapGenStatus({ currentStage: 'complete', stageIndex: 4, logs: [], isGenerating: false, error: 'No Gemini key: add one in Settings or set GEMINI_API_KEY on the server. Showing the code-built diagram.', isAi: false });
      return;
    }
    try {
      setCodemapGenStatus((s) => ({ ...s, currentStage: 'ranking', stageIndex: 1, logs: [...s.logs, 'Ranking source files by architectural importance…'] }));
      await new Promise((r) => setTimeout(r, 300));
      setCodemapGenStatus((s) => ({ ...s, currentStage: 'analyzing', stageIndex: 2, logs: [...s.logs, 'Calling Gemini for architecture analysis…'] }));
      const aiGraph = await generateAiArchitecture(metadata, rawTree, readme, geminiKey, sampleFiles, codeGraph);
      if (!stillCurrent()) return; // user switched repositories meanwhile
      setCodemapGenStatus((s) => ({ ...s, currentStage: 'compiling', stageIndex: 3, logs: [...s.logs, 'Validating paths and compiling Mermaid…'] }));
      if (aiGraph?.nodes?.length) {
        graphCache.current.set(key, aiGraph);
        setArchitectureGraph(aiGraph);
        setHistory(patchSnapshot(key, { graph: aiGraph }));
      }
      setCodemapGenStatus({ currentStage: 'complete', stageIndex: 4, logs: ['Architecture diagram ready.'], isGenerating: false, error: null, isAi: true });
    } catch (err) {
      if (!stillCurrent()) return;
      setCodemapGenStatus((s) => ({ ...s, currentStage: 'complete', stageIndex: 4, isGenerating: false, error: (err as Error)?.message ?? 'AI generation failed. Using fallback diagram.' }));
    }
  }, [repoKey, metadata, rawTree, readme, geminiKey, geminiAvailable, sampleFiles, codeGraph, baselineGraph]);

  /* ------------------------------------------------------------------ */
  /* PromptForge: deterministic baseline + cached Gemini enrichment       */
  /* ------------------------------------------------------------------ */
  const [reverseResult, setReverseResult] = useState<ReversePromptResult>(() => generateReversePrompt(metadata, rawTree, readme, targetAgent));

  useEffect(() => {
    const cacheKey = `${repoKey}|${targetAgent}`;
    const cached = reverseCache.current.get(cacheKey);
    if (cached) {
      setReverseResult(cached);
      return;
    }
    setReverseResult(generateReversePrompt(metadata, rawTree, readme, targetAgent));
    if (!geminiAvailable) return;

    let cancelled = false;
    generateAiReversePrd(metadata, rawTree, readme, targetAgent, geminiKey)
      .then((aiReverse) => {
        if (cancelled || !aiReverse?.vibePrompt) return;
        reverseCache.current.set(cacheKey, aiReverse);
        setReverseResult(aiReverse);
        setHistory(patchSnapshot(repoKey, { reverse: { [targetAgent]: aiReverse } }));
      })
      .catch((err) => console.warn('Gemini PRD enrichment failed:', err));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoKey, rawTree, readme, targetAgent, geminiKey, geminiAvailable]);

  const handleSaveSettings = (newSettings: AppSettings) => {
    setSettings(newSettings);
    try {
      localStorage.setItem('gitometer_settings', JSON.stringify(newSettings));
    } catch {
      // storage unavailable
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[hsl(var(--background))] text-[hsl(var(--foreground))] selection:bg-purple-500/30 transition-colors">
      <Navbar
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        openSettings={() => setIsSettingsOpen(true)}
        isDark={isDark}
        setIsDark={setIsDark}
        onOpenHistory={() => setIsHistoryOpen(true)}
        historyCount={history.length}
        statusSlot={<RateLimitPill token={settings.githubToken} source={metadata.source} />}
      />

      <main className="relative flex-1 pb-16">
        {showWaves && (
          <div className="absolute top-0 left-0 right-0 h-[640px] overflow-hidden pointer-events-none z-0 select-none">
            <PatternWaves
              preset={wavePreset}
              color={isDark ? '#c49bed' : '#7c3aed'}
              backgroundColor="transparent"
              fade="bottom"
              fadeSize={0.45}
              opacity={isDark ? 0.32 : 0.18}
              interactive
              cursorSize={65}
              cursorStrength={0.55}
              speed={0.25}
            />
          </div>
        )}

        <HeroInput
          currentUrl={repoInput}
          onAnalyze={handleAnalyze}
          isLoading={isLoading}
          error={error}
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          wavePreset={wavePreset}
          setWavePreset={setWavePreset}
          showWaves={showWaves}
          setShowWaves={setShowWaves}
        />

        <StatsBar
          metadata={metadata}
          stats={ingestResult.stats}
          graph={architectureGraph}
          warnings={warnings}
          refSlot={
            <BranchSwitcher
              metadata={metadata}
              token={settings.githubToken}
              disabled={isLoading}
              onSwitch={(ref) => handleAnalyze(metadata.fullName, ref)}
            />
          }
        />

        {activeTab === 'home' && (
          <OmniDashboard
            metadata={metadata}
            tree={rawTree}
            ingestResult={ingestResult}
            graph={architectureGraph}
            reverseResult={reverseResult}
            setActiveTab={setActiveTab}
            isDark={isDark}
          />
        )}

        {activeTab === 'codelens' && (
          <IngestTab
            metadata={metadata}
            tree={treeWithSelection}
            hiddenCount={rawTree.length - filteredTree.length}
            ingestResult={ingestResult}
            readme={readme}
            contents={contents}
            options={ingestOptions}
            setOptions={setIngestOptions}
            onToggleItemSelection={handleToggleItemSelection}
            onSelectAll={handleSelectAll}
            onDeselectAll={handleDeselectAll}
            onApplyDeselection={(set) => setDeselected(new Set(set))}
            onLoadContents={handleLoadSelectedContents}
            contentProgress={contentProgress}
            onFetchFile={handleFetchFile}
          />
        )}

        {activeTab === 'codemap' && (
          <DiagramTab
            metadata={metadata}
            graph={architectureGraph}
            tree={rawTree}
            isDark={isDark}
            onRegenerate={handleRegenerateCodemap}
            generationStatus={codemapGenStatus}
            codeGraph={codeGraph}
            onDeepScan={metadata.source === 'demo' ? undefined : handleDeepScan}
            deepScan={deepScan}
            geminiKey={settings.geminiKey}
            openAiKey={settings.openAiKey}
          />
        )}

        {activeTab === 'promptforge' && (
          <ReverseTab
            metadata={metadata}
            reverseResult={reverseResult}
            targetAgent={targetAgent}
            setTargetAgent={setTargetAgent}
            tree={rawTree}
            readme={readme}
            contents={contents}
            graph={architectureGraph}
          />
        )}
      </main>

      <footer className="w-full border-t-2 sm:border-t-[3px] border-black bg-[hsl(var(--neo-panel))] py-8 px-4 transition-colors">
        <div className="max-w-4xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-4 text-xs font-semibold text-gray-700 dark:text-neutral-300">
          <div className="flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-full bg-purple-500 animate-pulse border border-black"></span>
            <span>Gitometer • CodeLens • CodeMap • PromptForge</span>
          </div>
          <div className="flex items-center gap-4">
            <button onClick={() => setIsSettingsOpen(true)} className="hover:underline hover:text-black dark:hover:text-white">
              API Token Settings
            </button>
            <span>•</span>
            <span>Developer Intelligence Platform</span>
          </div>
        </div>
      </footer>

      <SettingsModal isOpen={isSettingsOpen} onClose={() => setIsSettingsOpen(false)} settings={settings} onSave={handleSaveSettings} />

      <HistoryDrawer
        isOpen={isHistoryOpen}
        onClose={() => setIsHistoryOpen(false)}
        entries={history}
        currentKey={repoKey}
        onRestore={restoreSnapshot}
        onRemove={(key) => setHistory(removeSnapshot(key))}
        onClear={() => setHistory(clearHistory())}
      />
    </div>
  );
};

export default App;
