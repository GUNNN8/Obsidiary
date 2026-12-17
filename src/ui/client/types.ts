export interface DoctorCheck {
  id: string;
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorReportView {
  ok: boolean;
  vaultPath: string;
  configPath: string;
  checks: DoctorCheck[];
  stats?: {
    totalNotes: number;
    activeNotes: number;
    supersededNotes: number;
    archivedNotes: number;
    privateNotes: number;
    totalEdges: number;
    byDomain: Record<string, number>;
    byType: Record<string, number>;
  };
  embeddingCoverage?: {
    eligibleNotes: number;
    embeddedNotes: number;
    upToDateNotes: number;
    dims?: number;
  };
  dreamTier: {
    tier: 'tier1_openai_api' | 'tier2_host_subagent' | 'tier3_manual';
    summary: string;
  };
  pendingDream: {
    createdAt: string;
    expiresAt: string;
    workItemsCount: number;
    summary: string;
  } | null;
}

export interface SanitizedConfigView {
  configPath: string;
  vaultPath: string;
  gitAutoSnapshot: boolean;
  syncDshAgentsMd: boolean;
  history: {
    backend: 'sqlite' | 'git' | 'both' | 'off';
    historyPath: string;
    maxRevisionsPerNote: number;
    retentionDays: number;
    maxTotalBytes: number;
  };
  dream: {
    activeTier: 'tier1_openai_api' | 'tier2_host_subagent' | 'tier3_manual';
    activeSummary: string;
    enabled: boolean;
    autoTriggerOnStop: boolean;
    autoTriggerOnSessionStart: boolean;
    minHours: number;
    scanThrottleMinutes: number;
    minChangedNotes: number;
    minPendingDaily: number;
    quiescenceSeconds: number;
    maxItemsPerCategory: number;
    tier2HostDelegation: boolean;
    preferredHostSubagentModel: 'flash_lite' | 'flash' | 'inherit';
    llm: {
      configured: boolean;
      baseUrl: string;
      model: string;
      fastModel: string;
      consolidationModel: string;
      reasoningEffort: string;
      fastReasoningEffort: string;
      consolidationReasoningEffort: string;
      timeoutMs: number;
      maxTokens: number;
      apiKeyEnv: string;
      envKeyPresent: boolean;
      hasInlineApiKey: boolean;
      inlineApiKeyMasked?: string;
      envOverrideActive: boolean;
      isLocal: boolean;
    };
  };
  embedding: {
    enabled: boolean;
    provider: 'none' | 'ollama' | 'openai';
    baseUrl: string;
    model: string;
    apiKeyEnv: string;
    envKeyPresent: boolean;
    hasInlineApiKey: boolean;
    inlineApiKeyMasked?: string;
    envOverrideActive: boolean;
    queryPrefix: string;
    minSimilarity: number;
    timeoutMs: number;
    batchSize: number;
    isLocal: boolean;
  };
}

export interface DreamGateView {
  eligible: boolean;
  blockedBy?: 'write_quiescence' | 'time_gate' | 'scan_throttle' | 'signal_gate' | 'lock_busy' | string;
  reason: string;
  lastDreamAt?: string;
  hoursSinceLastDream?: number;
  minHours: number;
  scanThrottleMinutes: number;
  changedNotesSinceLastDream: number;
  minChangedNotes: number;
  pendingDailyCount: number;
  minPendingDaily: number;
  quiescenceSeconds?: number;
  secondsSinceLastWrite?: number;
  lockHolderPid?: number;
}

export interface DreamL2ActionLogView {
  kind: string;
  modelUsed: string;
  outcome: 'applied' | 'skipped' | 'error' | string;
  decision?: string;
  detail: string;
}

export interface DreamWorkerResult {
  ranAt?: string;
  trigger?: string;
  tier?: 'tier1_openai_api' | 'tier2_host_subagent' | 'tier3_manual' | string;
  skipped: boolean;
  skipReason?: string;
  waitedQuiescenceMs?: number;
  l1Report?: {
    skipped?: boolean;
    scope?: 'incremental' | 'full' | string;
    gate?: DreamGateView;
    forgettingApplied?: unknown[];
    deltaBrief?: {
      needsSemanticLlm?: boolean;
      dirtyNotesScanned?: number;
      workItems?: unknown[];
    };
  };
  l2Actions?: DreamL2ActionLogView[];
  pendingWritten?: boolean;
  durationMs?: number;
}

export interface HotIndexOverview {
  lines: number;
  maxLines: number;
  bytes: number;
  maxBytes: number;
  estimatedTokens: number;
  stableContent: string;
}

export interface AgentDetectionView {
  target: string;
  label: string;
  detected: boolean;
  installed: boolean;
  capabilities: string[];
  detail: string;
  configPaths: string[];
}

export interface WorkspaceVaultSummaryView {
  slug: string;
  workspacePath: string;
  vaultPath: string;
  engineMode: 'local-only' | 'host-tier2' | 'inherit';
  dreamMode?: 'local-only' | 'host-tier2' | 'inherit';
  embeddingMode?: 'local-only' | 'inherit' | 'off';
  strictLock: boolean;
  createdAt: string;
  updatedAt: string;
  initialized: boolean;
  activeNotes: number;
  totalNotes: number;
  totalEdges: number;
}

export interface DashboardState {
  surface: 'mcp-app' | 'web-http';
  activeVaultId?: string;
  activeWorkspaceVault?: Omit<WorkspaceVaultSummaryView, 'initialized' | 'activeNotes' | 'totalNotes' | 'totalEdges'> | null;
  workspaceVaults?: WorkspaceVaultSummaryView[];
  vaultInitialized: boolean;
  defaultVaultPath: string;
  config: SanitizedConfigView;
  globalConfig?: SanitizedConfigView;
  doctor: DoctorReportView;
  hotIndex: HotIndexOverview;
  dreamGate: DreamGateView;
  pendingDream: DoctorReportView['pendingDream'];
  archivedCount: number;
  agents: AgentDetectionView[];
}

export interface RecallSimulationResponse {
  durationMs: number;
  recall: {
    query: string;
    totalIndexed: number;
    matchedProject?: string;
    hits: {
      id: string;
      uri: string;
      relPath: string;
      title: string;
      domain: string;
      type: string;
      status: string;
      summary: string;
      snippet: string;
      updated: string;
      staleDays: number;
      accessCount: number;
      matchedVia: string[];
      connectedVia?: { fromId: string; fromTitle: string; relationType: string }[];
      score: {
        bm25Rank?: number;
        trigramRank?: number;
        vectorScore?: number;
        pprScore?: number;
        actrBoost: number;
        projectBoost: number;
        finalScore: number;
      };
    }[];
  };
  preRecall: {
    wouldInject: boolean;
    skipReason?: string;
    thresholds: {
      minFinalScore: number;
      minVectorOnlyScore: number;
      minPprOnlyScore: number;
      maxTotalChars: number;
      configuredMinSimilarity: number;
    };
    candidates: {
      id: string;
      title: string;
      relPath: string;
      accepted: boolean;
      reason: string;
      finalScore: number;
      vectorScore?: number;
      pprScore?: number;
      matchedVia: string[];
    }[];
    injectedChars: number;
    previewText: string;
  };
}

export interface ArchiveItemView {
  id: string;
  uri: string;
  relPath: string;
  title: string;
  domain: string;
  type: string;
  status: string;
  visibility: string;
  summary: string;
  updated: string;
  validUntil?: string;
  supersededBy?: string;
}

export interface HistoryStatsView {
  historyPath: string;
  revisionCount: number;
  blobCount: number;
  compressedBytes: number;
  rawBytes: number;
  dbFileBytes: number;
}

export interface HistoryRevisionView {
  id: number;
  createdAt: string;
  noteId?: string;
  relPath: string;
  title: string;
  action: string;
  message: string;
  sourceAgent: string;
  visibility: string;
  hasBefore: boolean;
  hasAfter: boolean;
  beforeBytes?: number;
  afterBytes?: number;
}

export interface HistoryRevisionDetailView {
  revision: HistoryRevisionView;
  diff: string;
  diffTruncated: boolean;
  canRestoreBefore: boolean;
  canRestoreAfter: boolean;
}

export interface GitHistoryView {
  isGitRepo: boolean;
  branch?: string;
  commits: {
    hash: string;
    shortHash: string;
    date: string;
    message: string;
    files: string[];
  }[];
}

export interface GitCommitDetailView {
  hash: string;
  shortHash: string;
  date: string;
  message: string;
  files: { status: string; path: string; restorable: boolean }[];
  diff: string;
  diffTruncated: boolean;
}

export interface GraphNodeView {
  id: string;
  relPath: string;
  title: string;
  domain: string;
  type: string;
  project?: string;
  status: string;
  visibility: string;
  pinned: boolean;
  summary: string;
  tags: string[];
  accessCount: number;
  hasEmbedding: boolean;
  degree: number;
  updated: string;
  isTag?: boolean;
}

export interface GraphEdgeView {
  srcId: string;
  dstId: string;
  relationType: string;
  isTyped: boolean;
  kind: 'explicit' | 'mention' | 'tag';
  matchCount?: number;
  validUntil?: string;
}

export interface GraphSnapshotView {
  nodes: GraphNodeView[];
  edges: GraphEdgeView[];
  stats: {
    totalNodes: number;
    explicitEdges: number;
    mentionEdges: number;
    orphanCount: number;
    domainCounts: Record<string, number>;
  };
}
