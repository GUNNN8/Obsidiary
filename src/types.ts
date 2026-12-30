export const MEMORY_DOMAINS = [
  'profile',
  'life',
  'learning',
  'work',
  'tech',
  'project',
  'entity',
] as const;

export type MemoryDomain = (typeof MEMORY_DOMAINS)[number];

export const MEMORY_TYPES = [
  'profile',
  'preference',
  'feedback',
  'project',
  'decision',
  'reference',
  'concept',
  'fact',
  'entity',
  'episodic',
] as const;

export type MemoryType = (typeof MEMORY_TYPES)[number];

export const MEMORY_VISIBILITIES = ['shared', 'local-only', 'private'] as const;
export type MemoryVisibility = (typeof MEMORY_VISIBILITIES)[number];

export const MEMORY_STATUSES = ['active', 'draft', 'superseded', 'archived'] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const MEMORY_CONFIDENCES = ['high', 'medium', 'low'] as const;
export type MemoryConfidence = (typeof MEMORY_CONFIDENCES)[number];

export const RELATION_TYPES = [
  'related',
  'depends_on',
  'requires',
  'part_of',
  'supersedes',
  'superseded_by',
  'contradicts',
  'learned_from',
  'uses',
] as const;

export type RelationType = (typeof RELATION_TYPES)[number];

export interface MemoryRelation {
  type: RelationType;
  target: string; // normalized note title / id / path without [[ ]] or |alias
  alias?: string; // optional display label for Obsidian [[path|alias]] links
}

export interface MemoryObservation {
  category: string;
  text: string;
  tags: string[];
  line: number;
}

export interface StructuredObservationInput {
  category: string;
  text: string;
  context?: string;
  tags?: string[];
}

export interface MemoryFrontmatter {
  id: string;
  title: string;
  type: MemoryType;
  domain: MemoryDomain;
  project?: string;
  workspace_paths?: string[];
  visibility: MemoryVisibility;
  status: MemoryStatus;
  pinned?: boolean;
  confidence: MemoryConfidence;
  summary: string;
  context?: string;
  consolidation_count?: number;
  tags: string[];
  anchors?: string[];
  relations?: MemoryRelation[];
  valid_from: string;
  valid_until?: string;
  superseded_by?: string;
  superseded_by_alias?: string;
  source_agent: string;
  created: string;
  updated: string;
  verified_at?: string;
}

export interface ParsedMemoryNote {
  meta: MemoryFrontmatter;
  body: string;
  raw: string;
  relPath: string; // forward-slash relative path inside vault
  absPath: string;
  hasFrontmatter: boolean;
  observations: MemoryObservation[];
  inlineRelations: MemoryRelation[];
  wikilinks: string[];
  inlineTags: string[];
  mtimeMs: number;
  size: number;
  contentHash: string;
}

export interface GraphEdge {
  srcId: string;
  dstId: string | null;
  dstRaw: string;
  relationType: RelationType;
  isTyped: boolean;
  validFrom: string;
  validUntil: string | null;
}

export interface RecallOptions {
  query: string;
  cwd?: string;
  domain?: MemoryDomain;
  project?: string;
  types?: MemoryType[];
  depth?: number; // 0 = lexical only, 1-2 = PPR graph spreading activation
  limit?: number;
  asOf?: string; // ISO timestamp for bi-temporal point-in-time query
  includeArchived?: boolean;
  includeDrafts?: boolean; // Default false; capture drafts stay isolated from active recall
  includePrivate?: boolean; // ALWAYS false for MCP tools; opt-in only for local human CLI
  recordAccess?: boolean; // Default true; set false for read-only hooks (PreInvocation)
  vectorTimeoutMs?: number; // Optional tight timeout override for vector query embedding (e.g. 1200ms in PreInvocation)
  minVectorSimilarity?: number; // Optional cosine threshold override (default from config, 0.45)
  skipVector?: boolean; // Optional: force pure lexical+PPR recall without remote/local embedding calls (Stage 23 local-only privacy clamp)
}

export interface RecallScoreBreakdown {
  bm25Rank?: number;
  bm25Score?: number;
  trigramRank?: number;
  lexicalCoverage?: number;
  matchedTermsCount?: number;
  queryTermsCount?: number;
  titleMatched?: boolean;
  pprScore?: number;
  vectorScore?: number;
  rrfScore: number;
  activationMultiplier: number;
  finalScore: number;
}

export interface RecallHit {
  id: string;
  uri: string;
  vault?: string; // 'global' or workspace vault slug (Stage 23)
  title: string;
  relPath: string;
  type: MemoryType;
  domain: MemoryDomain;
  project?: string;
  status: MemoryStatus;
  visibility: MemoryVisibility;
  confidence: MemoryConfidence;
  pinned: boolean;
  summary: string;
  snippet: string;
  tags: string[];
  anchors: string[];
  validFrom: string;
  validUntil?: string;
  supersededBy?: string;
  updated: string;
  verifiedAt?: string;
  staleDays: number;
  accessCount: number;
  matchedVia: ('bm25' | 'trigram' | 'ppr_graph' | 'vector')[];
  connectedVia?: { fromTitle: string; relationType: string }[];
  score: RecallScoreBreakdown;
}

export interface RecallResult {
  query: string;
  asOf: string;
  matchedProject?: string;
  totalIndexed: number;
  hits: RecallHit[];
}

export interface ReadNoteResult {
  id: string;
  uri: string;
  vault?: string; // 'global' or workspace vault slug (Stage 23)
  title: string;
  relPath: string;
  contentHash: string;
  meta: MemoryFrontmatter;
  body: string;
  observations: MemoryObservation[];
  outgoing: { targetId: string | null; targetTitle: string; relationType: RelationType }[];
  backlinks: { sourceId: string; sourceTitle: string; sourceRelPath: string; relationType: RelationType }[];
  staleDays: number;
  verificationHint?: string;
}

export interface SaveMemoryInput {
  title: string;
  content?: string;
  type: MemoryType;
  domain: MemoryDomain;
  summary?: string;
  context?: string;
  observations?: StructuredObservationInput[];
  why?: string;
  howToApply?: string;
  project?: string;
  workspacePaths?: string[];
  tags?: string[];
  relations?: MemoryRelation[];
  anchors?: string[];
  visibility?: MemoryVisibility;
  pinned?: boolean;
  confidence?: MemoryConfidence;
  validFrom?: string;
  mode?: 'upsert' | 'create' | 'append' | 'overwrite';
  sourceAgent?: string;
}

export interface SimilarNoteCandidate {
  id: string;
  title: string;
  relPath: string;
  type?: MemoryType;
  domain?: MemoryDomain;
  summary?: string;
  context?: string;
  anchors?: string[];
  score: number;
}

export interface SaveMemoryResult {
  action: 'created' | 'updated' | 'appended';
  id: string;
  uri: string;
  relPath: string;
  title: string;
  similarNotes: SimilarNoteCandidate[];
  potentialConflictHint?: string;
  hotIndexSynced: boolean;
  gitSnapshot?: string;
  gitSnapshotQueued?: boolean;
}

export interface DeleteMemoryInput {
  target: string; // id, relPath, title, or memory:// URI
  mode?: 'permanent' | 'archive';
  reason?: string;
  sourceAgent?: string;
  includePrivate?: boolean;
}

export interface DeleteMemoryResult {
  action: 'deleted' | 'archived';
  id: string;
  uri: string;
  relPath: string;
  archivedRelPath?: string;
  title: string;
  hotIndexSynced: boolean;
  gitSnapshot?: string;
  gitSnapshotQueued?: boolean;
}

export interface MergeMemoriesInput {
  winner: string; // id, relPath, title, or memory:// URI of note to keep
  loser: string; // id, relPath, title, or memory:// URI of redundant duplicate to merge and remove
  addObservations?: StructuredObservationInput[];
  summary?: string;
  expectedWinnerHash?: string;
  expectedLoserHash?: string;
  sourceAgent?: string;
  includePrivate?: boolean;
}

export interface MergeMemoriesResult {
  action: 'merged';
  winnerId: string;
  winnerUri: string;
  winnerRelPath: string;
  winnerTitle: string;
  removedLoserId: string;
  removedLoserRelPath: string;
  removedLoserTitle: string;
  changesApplied: string[];
  consolidationCount: number;
  hotIndexSynced: boolean;
  gitSnapshot?: string;
  gitSnapshotQueued?: boolean;
}

export interface UpdateMemoryInput {
  target: string; // id, relPath, title, or memory:// URI
  title?: string;
  content?: string;
  appendContent?: string;
  findText?: string;
  replaceText?: string;
  expectedReplacements?: number;
  sectionHeading?: string;
  sectionContent?: string;
  allowShrink?: boolean;
  summary?: string;
  context?: string;
  consolidationCount?: number;
  expectedContentHash?: string; // CAS optimistic lock: refuse write if note changed concurrently
  tags?: string[];
  workspacePaths?: string[];
  anchors?: string[];
  domain?: MemoryDomain;
  project?: string;
  status?: MemoryStatus;
  visibility?: MemoryVisibility;
  pinned?: boolean;
  confidence?: MemoryConfidence;
  verified?: boolean;
  supersededBy?: string;
  validUntil?: string;
  sourceAgent?: string;
}

export interface PatchMemoryObservationsInput {
  target: string;
  addObservations?: StructuredObservationInput[];
  removeObservationSubstrings?: string[];
  replaceLines?: { line: number; oldText: string; newText: string }[];
  context?: string;
  summary?: string;
  tags?: string[];
  expectedContentHash?: string; // CAS optimistic lock: skip/refuse if foreground modified note concurrently
  incrementConsolidation?: boolean;
  verified?: boolean;
  sourceAgent?: string;
}

export class MemoryConflictError extends Error {
  readonly target: string;
  readonly expectedHash: string;
  readonly actualHash: string;

  constructor(target: string, expectedHash: string, actualHash: string) {
    super(
      `Optimistic lock mismatch (CAS) for "${target}": expected contentHash=${expectedHash.slice(0, 10)}, actual=${actualHash.slice(0, 10)}`,
    );
    this.name = 'MemoryConflictError';
    this.target = target;
    this.expectedHash = expectedHash;
    this.actualHash = actualHash;
  }
}

export class MemoryShrinkGuardError extends Error {
  readonly target: string;
  readonly previousChars: number;
  readonly nextChars: number;

  constructor(target: string, previousChars: number, nextChars: number) {
    super(
      `Evergreen Shrink Guard blocked full replacement of "${target}" (${previousChars} -> ${nextChars} chars, >50% shrink). Use append_content / find_text+replace_text / section_heading for safe local edits, or pass both expected_content_hash and allow_shrink=true after reading the note.`,
    );
    this.name = 'MemoryShrinkGuardError';
    this.target = target;
    this.previousChars = previousChars;
    this.nextChars = nextChars;
  }
}

export interface GraphNeighborhood {
  center?: {
    id: string;
    uri: string;
    title: string;
    domain: MemoryDomain;
    type: MemoryType;
    relPath: string;
  };
  nodes: {
    id: string;
    uri: string;
    title: string;
    domain: MemoryDomain;
    type: MemoryType;
    relPath: string;
    degree: number;
    hop: number;
  }[];
  edges: {
    fromId: string;
    fromTitle: string;
    toId: string | null;
    toTitle: string;
    relationType: RelationType;
    isTyped: boolean;
  }[];
  domainCounts: Record<string, number>;
}

export interface DreamForgetCandidate {
  id: string;
  title: string;
  relPath: string;
  reason: 'expired_daily_inbox' | 'dormant_low_value' | 'superseded_cleanup';
  staleDays: number;
  accessCount: number;
  detail: string;
}

export type DreamGateBlockReason =
  | 'write_quiescence'
  | 'time_gate'
  | 'scan_throttle'
  | 'signal_gate'
  | 'lock_busy';

export interface DreamGateCheckResult {
  eligible: boolean;
  blockedBy?: DreamGateBlockReason;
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
  staleLockReclaimed?: boolean;
}

export const DREAM_REASONING_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'omit',
] as const;

export type DreamReasoningEffort = (typeof DREAM_REASONING_EFFORTS)[number];

export interface DreamLlmEndpointConfig {
  baseUrl: string;
  apiKeyEnv?: string;
  apiKey?: string;
  model: string;
  fastModel?: string;
  consolidationModel?: string;
  reasoningEffort?: DreamReasoningEffort;
  fastReasoningEffort?: DreamReasoningEffort;
  consolidationReasoningEffort?: DreamReasoningEffort;
  fastBaseUrl?: string;
  fastApiKeyEnv?: string;
  fastApiKey?: string;
  timeoutMs?: number;
  maxTokens?: number;
}

export interface DreamConfig {
  enabled?: boolean;
  autoTriggerOnStop?: boolean;
  autoTriggerOnSessionStart?: boolean;
  minHours?: number;
  scanThrottleMinutes?: number;
  minChangedNotes?: number;
  minPendingDaily?: number;
  quiescenceSeconds?: number;
  maxItemsPerCategory?: number;
  tier2HostDelegation?: boolean;
  preferredHostSubagentModel?: 'flash_lite' | 'flash' | 'inherit';
  llm?: DreamLlmEndpointConfig;
}

export type DreamExecutionTier =
  | 'tier1_openai_api'
  | 'tier2_host_subagent'
  | 'tier3_manual';

export interface DreamPendingPayload {
  createdAt: string;
  expiresAt: string;
  notifiedAt?: string;
  tier: DreamExecutionTier;
  preferredModel: 'flash_lite' | 'flash' | 'inherit';
  workItemsCount: number;
  summaries: string[];
  workItems?: DreamDeltaWorkItem[];
  trigger: string;
}

export type DreamConflictDecision =
  | 'SUPERSEDE'
  | 'COEXIST'
  | 'MERGE'
  | 'KEEP_SEPARATE';

export interface DreamL2ActionLog {
  kind: DreamDeltaWorkItem['kind'];
  modelUsed: string;
  outcome: 'applied' | 'skipped' | 'error';
  decision?: DreamConflictDecision;
  detail: string;
}

export interface DreamWorkerResult {
  ranAt: string;
  trigger: string;
  tier: DreamExecutionTier;
  skipped: boolean;
  skipReason?: string;
  waitedQuiescenceMs: number;
  l1Report?: DreamReport;
  l2Actions: DreamL2ActionLog[];
  pendingWritten?: boolean;
  durationMs: number;
}

export interface DreamDeltaWorkItem {
  kind:
    | 'promote_daily'
    | 'resolve_duplicate'
    | 'normalize_relative_date'
    | 'verify_stale'
    | 'link_orphan';
  summary: string;
  targets: { id?: string; title?: string; relPath: string; uri: string }[];
  detail: string;
}

export interface DreamDeltaBrief {
  needsSemanticLlm: boolean;
  scope: 'incremental' | 'full';
  dirtyNotesScanned: number;
  workItems: DreamDeltaWorkItem[];
  overflowCounts: {
    daily: number;
    duplicates: number;
    relativeDates: number;
    stale: number;
    orphans: number;
  };
  estimatedLlmInputChars: number;
}

export interface DreamReport {
  generatedAt: string;
  vaultPath: string;
  skipped?: boolean;
  scope?: 'incremental' | 'full';
  durationMs?: number;
  lastDreamAt?: string;
  daysSinceLastDream?: number;
  gate?: DreamGateCheckResult;
  stats: {
    totalNotes: number;
    activeNotes: number;
    supersededNotes: number;
    archivedNotes: number;
    privateNotes: number;
    totalEdges: number;
    byDomain: Record<string, number>;
    byType: Record<string, number>;
  };
  inboxDailyPending: { relPath: string; updated: string; lineCount: number }[];
  orphanNotes: {
    id: string;
    title: string;
    relPath: string;
    domain: MemoryDomain;
    suggestedLinks: { id: string; title: string }[];
  }[];
  brokenLinks: { sourceId: string; sourceTitle: string; sourceRelPath: string; missingTarget: string }[];
  duplicateCandidates: {
    noteA: { id: string; title: string; relPath: string };
    noteB: { id: string; title: string; relPath: string };
    similarity: number;
  }[];
  staleNotes: {
    id: string;
    title: string;
    relPath: string;
    staleDays: number;
    anchors: string[];
    missingAnchors?: string[];
  }[];
  brokenWorkspacePaths?: {
    id: string;
    title: string;
    relPath: string;
    missingPaths: string[];
  }[];
  bloatedNotes?: {
    id: string;
    title: string;
    relPath: string;
    charCount: number;
  }[];
  relativeDateWarnings: {
    id: string;
    title: string;
    relPath: string;
    line: number;
    matchedPhrase: string;
    excerpt: string;
  }[];
  forgetCandidates: DreamForgetCandidate[];
  forgettingApplied: {
    id: string;
    title: string;
    oldRelPath: string;
    newRelPath: string;
    reason: DreamForgetCandidate['reason'];
  }[];
  deltaBrief?: DreamDeltaBrief;
  safeActionsApplied: string[];
}

export const SNAPSHOT_BACKENDS = ['sqlite', 'git', 'both', 'off'] as const;
export type SnapshotBackend = (typeof SNAPSHOT_BACKENDS)[number];

export interface HistoryConfig {
  backend?: SnapshotBackend;
  maxRevisionsPerNote?: number;
  retentionDays?: number;
  maxTotalBytes?: number;
}

export const EMBEDDING_PROVIDER_KINDS = ['none', 'ollama', 'openai'] as const;
export type EmbeddingProviderKind = (typeof EMBEDDING_PROVIDER_KINDS)[number];

export interface EmbeddingConfig {
  enabled?: boolean;
  provider?: EmbeddingProviderKind;
  baseUrl?: string;
  model?: string;
  apiKeyEnv?: string;
  apiKey?: string;
  queryPrefix?: string;
  minSimilarity?: number;
  timeoutMs?: number;
  batchSize?: number;
}

export interface EmbeddingSyncSummary {
  providerId: string;
  available: boolean;
  embedded: number;
  skipped: number;
  removed: number;
  errors: number;
  durationMs: number;
  errorMessage?: string;
}

/**
 * V2 semantic embedding provider interface supporting local Ollama (/api/embed)
 * and any OpenAI-compatible (/v1/embeddings) server.
 */
export interface EmbeddingProvider {
  readonly id: string;
  readonly dimensions: number;
  isAvailable(): boolean;
  embed(
    texts: string[],
    options?: { isQuery?: boolean; timeoutMs?: number },
  ): Promise<Float32Array[]>;
}

export class NullEmbeddingProvider implements EmbeddingProvider {
  readonly id = 'none';
  readonly dimensions = 0;

  isAvailable(): boolean {
    return false;
  }

  async embed(
    _texts: string[],
    _options?: { isQuery?: boolean; timeoutMs?: number },
  ): Promise<Float32Array[]> {
    return [];
  }
}

export const WORKSPACE_VAULT_ENGINE_MODES = ['local-only', 'host-tier2', 'inherit'] as const;
export type WorkspaceVaultEngineMode = (typeof WORKSPACE_VAULT_ENGINE_MODES)[number];

export const WORKSPACE_VAULT_DREAM_MODES = ['local-only', 'host-tier2', 'inherit'] as const;
export type WorkspaceVaultDreamMode = (typeof WORKSPACE_VAULT_DREAM_MODES)[number];

export const WORKSPACE_VAULT_EMBEDDING_MODES = ['local-only', 'inherit', 'off'] as const;
export type WorkspaceVaultEmbeddingMode = (typeof WORKSPACE_VAULT_EMBEDDING_MODES)[number];

export interface WorkspaceVaultBinding {
  slug: string;
  workspacePath: string;
  vaultPath: string;
  engineMode: WorkspaceVaultEngineMode;
  dreamMode?: WorkspaceVaultDreamMode;
  embeddingMode?: WorkspaceVaultEmbeddingMode;
  strictLock: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceVaultSummary extends WorkspaceVaultBinding {
  dreamMode: WorkspaceVaultDreamMode;
  embeddingMode: WorkspaceVaultEmbeddingMode;
  initialized: boolean;
  activeNotes: number;
  totalNotes: number;
  totalEdges: number;
}

export interface ObsidianRegistryOpResult {
  status:
    | 'registered'
    | 'already-registered'
    | 'unregistered'
    | 'not-found'
    | 'not-installed'
    | 'skipped'
    | 'error';
  configPath?: string;
  vaultId?: string;
  removedCount?: number;
  obsidianRunning: boolean;
  reason?: string;
  error?: string;
}

export interface ObsidianRegistrySyncResult {
  status: 'synced' | 'up-to-date' | 'not-installed' | 'skipped' | 'error';
  configPath?: string;
  registered: string[];
  alreadyPresent: string[];
  skippedMissingDir: string[];
  obsidianRunning: boolean;
  reason?: string;
  error?: string;
}

export interface WorkspaceVaultCreateResult {
  created: boolean;
  alreadyExists: boolean;
  binding: WorkspaceVaultBinding;
  appliedDefaults: {
    vaultPathDefaulted: boolean;
    engineModeDefaulted: boolean;
    dreamModeDefaulted: boolean;
    embeddingModeDefaulted: boolean;
    strictLockDefaulted: boolean;
  };
  obsidianRegistry?: ObsidianRegistryOpResult;
  message: string;
}

export class WorkspaceVaultAccessError extends Error {
  readonly code:
    | 'VAULT_REQUIRED_IN_WORKSPACE'
    | 'VAULT_NOT_FOUND'
    | 'CROSS_WORKSPACE_FORBIDDEN'
    | 'STRICT_LOCK_FORBIDDEN'
    | 'URI_VAULT_MISMATCH'
    | 'CROSS_BOUNDARY_WRITE_BLOCKED';

  constructor(
    code: WorkspaceVaultAccessError['code'],
    message: string,
  ) {
    const formatted = message.includes(`[${code}]`) ? message : `[${code}] ${message}`;
    super(formatted);
    this.name = 'WorkspaceVaultAccessError';
    this.code = code;
  }
}
