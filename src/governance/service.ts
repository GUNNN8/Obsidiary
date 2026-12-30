import fs from 'node:fs';
import path from 'node:path';
import {
  formatLocalDate,
  formatLocalIsoTimestamp,
  getUserConfigPath,
  isLocalEndpointUrl,
  parseMemoryTarget,
  resolveConfig,
  resolveEffectiveConfigForVaultPath,
  toForwardSlash,
  toMemoryUri,
  type ObsidiaryConfig,
} from '../config.js';
import { ObsidiaryDatabase } from '../index/db.js';
import {
  cosineSimilarity,
  createEmbeddingProviderFromConfig,
  deleteEmbeddingsForNote,
  EmbeddingSyncQueue,
  loadCachedEmbeddingsMap,
  syncNoteEmbeddings,
} from '../index/embeddings.js';
import { getMentionSuggestionsForNote } from '../index/mentions.js';
import {
  computeStaleDays,
  recallMemories,
  resolveProjectForCwd,
} from '../index/search.js';
import {
  removeSingleNoteInDb,
  syncVaultIndex,
  upsertSingleNoteInDb,
  type SyncSummary,
} from '../index/sync.js';
import {
  buildUnicodeFtsQuery,
  computeTokenSet,
  jaccardSimilarity,
} from '../index/tokenizer.js';
import {
  MemoryConflictError,
  MemoryShrinkGuardError,
  type DeleteMemoryInput,
  type DeleteMemoryResult,
  type DreamDeltaBrief,
  type DreamDeltaWorkItem,
  type DreamForgetCandidate,
  type DreamGateCheckResult,
  type DreamReport,
  type EmbeddingProvider,
  type EmbeddingSyncSummary,
  type GraphNeighborhood,
  type MemoryDomain,
  type MemoryFrontmatter,
  type MemoryRelation,
  type MemoryType,
  type MergeMemoriesInput,
  type MergeMemoriesResult,
  type PatchMemoryObservationsInput,
  type ReadNoteResult,
  type RecallOptions,
  type RecallResult,
  type RelationType,
  type SaveMemoryInput,
  type SaveMemoryResult,
  type SimilarNoteCandidate,
  type StructuredObservationInput,
  type UpdateMemoryInput,
} from '../types.js';
import {
  acquireDreamLock,
  clearDreamPending,
  evaluateDreamGate,
  isDailyAlreadyPromoted,
  markDailyPromotedInMeta,
  readDreamPending,
  setMetaValue,
  type DreamGateOptions,
} from './dream-gate.js';
import {
  appendStructuredMemoryBody,
  canonicalizeMarkdownWikilinks,
  composeStructuredMemoryBody,
  deriveSummary,
  mergeSummaryOnAppend,
  normalizeRelationType,
  normalizeSummaryHook,
  normalizeWikilinkTarget,
  parseWikilink,
  patchMarkdownObservations,
  serializeMemoryMarkdown,
  syncRelationsSection,
} from '../vault/frontmatter.js';
import { isRestorableVaultRelPath } from '../vault/git-history.js';
import {
  ObsidiaryHistoryDatabase,
  type HistoryDeleteSummary,
  type HistoryPruneSummary,
  type HistoryRevisionDetail,
  type HistoryRevisionSummary,
  type HistoryStats,
  type RecordRevisionInput,
} from '../vault/history-db.js';
import { atomicWriteFileSync, recordVaultWriteActivity, withVaultWriteLock } from '../vault/lock.js';
import {
  stripVolatileHotHeader,
  syncAllManagedClientHotFiles,
  writeHotMemoryIndex,
  type HotIndexNoteRow,
} from '../vault/hot-index.js';
import { registerObsidianVault } from '../vault/obsidian-registry.js';
import { scaffoldVault, type ScaffoldResult } from '../vault/scaffold.js';
import {
  assertPathInsideVault,
  deleteNoteFile,
  generateMemoryId,
  GitSnapshotQueue,
  moveNoteAtomic,
  readParsedNote,
  resolveNoteRelativePath,
  tryGitSnapshot,
  writeNoteAtomic,
} from '../vault/store.js';

const RELATIVE_DATE_REGEX =
  /(昨天|前天|今天|明天|上周|本周|下周|上个月|下个月|最近几天|前几天|\byesterday\b|\btoday\b|\btomorrow\b|\blast week\b|\bnext week\b|\blast month\b|\brecently\b)/i;

interface RawDbNote {
  id: string;
  rel_path: string;
  title: string;
  title_lower: string;
  stem_lower: string;
  type: MemoryType;
  domain: MemoryDomain;
  project: string | null;
  visibility: MemoryFrontmatter['visibility'];
  status: MemoryFrontmatter['status'];
  pinned: number;
  confidence: MemoryFrontmatter['confidence'];
  summary: string;
  context: string | null;
  consolidation_count: number;
  body: string;
  tags_json: string;
  anchors_json: string;
  workspace_paths_json: string;
  valid_from: string;
  valid_until: string | null;
  superseded_by: string | null;
  source_agent: string;
  created: string;
  updated: string;
  verified_at: string | null;
  content_hash: string;
}

function readUserConfigSnapshot(): string {
  const cfgPath = getUserConfigPath();
  try {
    if (!fs.existsSync(cfgPath)) return '__MISSING__';
    const stat = fs.statSync(cfgPath);
    if (stat.size <= 32 * 1024) {
      return `${cfgPath}\0${fs.readFileSync(cfgPath, 'utf8')}`;
    }
    return `${cfgPath}\0${stat.mtimeMs}:${stat.size}`;
  } catch {
    return '__ERR__';
  }
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String).filter((s) => s.trim().length > 0) : [];
  } catch {
    return [];
  }
}

function isUriAnchor(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value);
}

function stripAnchorSuffix(value: string): string {
  const noHash = value.replace(/#.*$/, '').trim();
  if (!noHash || /^[A-Za-z]:\d+$/.test(noHash)) return noHash;
  return noHash.replace(/:\d+(?::\d+)?$/, '').trim();
}

function isWinAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value);
}

function isPosixAbsolutePath(value: string): boolean {
  return /^\/(?!\/)/.test(value);
}

function isSamePlatformAbsolutePath(value: string): boolean {
  return process.platform === 'win32' ? isWinAbsolutePath(value) : isPosixAbsolutePath(value);
}

function isForeignPlatformAbsolutePath(value: string): boolean {
  return process.platform === 'win32' ? isPosixAbsolutePath(value) : isWinAbsolutePath(value);
}

function cleanUniquePaths(values: string[]): string[] {
  return [...new Set(values.map((v) => v.trim()).filter((v) => v.length > 0))];
}

function inspectDiskAnchorsAndWorkspaces(params: {
  anchors?: string[];
  workspacePaths?: string[];
  vaultWorkspacePath?: string;
}): { missingAnchors: string[]; missingWorkspacePaths: string[] } {
  const missingWorkspacePaths: string[] = [];
  const missingAnchors: string[] = [];

  const noteWsPaths = cleanUniquePaths(params.workspacePaths ?? []);
  for (const wp of noteWsPaths) {
    if (!isSamePlatformAbsolutePath(wp)) continue;
    if (!fs.existsSync(wp)) {
      missingWorkspacePaths.push(wp);
    }
  }

  // Never fall back to process.cwd() or vaultPath to prevent false positives on global notes / virtual test paths
  const candidateRoots = cleanUniquePaths([
    ...noteWsPaths,
    ...(params.vaultWorkspacePath ? [params.vaultWorkspacePath] : []),
  ]);
  const existingRoots = candidateRoots.filter(
    (r) => isSamePlatformAbsolutePath(r) && fs.existsSync(r),
  );

  for (const rawAnchor of cleanUniquePaths(params.anchors ?? [])) {
    if (isUriAnchor(rawAnchor)) continue;
    const clean = stripAnchorSuffix(rawAnchor);
    if (!clean || isForeignPlatformAbsolutePath(clean)) continue;
    if (isSamePlatformAbsolutePath(clean)) {
      if (!fs.existsSync(clean)) {
        missingAnchors.push(rawAnchor);
      }
      continue;
    }
    if (existingRoots.length === 0) continue;
    const existsInAnyRoot = existingRoots.some((root) => fs.existsSync(path.resolve(root, clean)));
    if (!existsInAnyRoot) {
      missingAnchors.push(rawAnchor);
    }
  }

  return { missingAnchors, missingWorkspacePaths };
}

export class ObsidiaryService {
  config: ObsidiaryConfig;
  database: ObsidiaryDatabase;
  embeddingProvider: EmbeddingProvider;
  private readonly customEmbeddingProvider: boolean;
  private readonly tracksGlobalVaultPath: boolean;
  private readonly asyncGit: boolean;
  private readonly asyncEmbeddings: boolean;
  private gitQueue: GitSnapshotQueue;
  private embeddingQueue: EmbeddingSyncQueue;
  private historyDb?: ObsidiaryHistoryDatabase;
  private lastUserConfigSnapshot: string;

  constructor(
    config: ObsidiaryConfig,
    embeddingProvider?: EmbeddingProvider,
    options?: {
      asyncGit?: boolean;
      asyncEmbeddings?: boolean;
      deferDatabaseIfUninitialized?: boolean;
    },
  ) {
    this.config = config;
    this.customEmbeddingProvider = Boolean(embeddingProvider);
    this.tracksGlobalVaultPath =
      !config.workspaceVaultSlug &&
      toForwardSlash(path.resolve(config.vaultPath)).toLowerCase() ===
        toForwardSlash(path.resolve(resolveConfig().vaultPath)).toLowerCase();
    this.embeddingProvider = embeddingProvider ?? createEmbeddingProviderFromConfig(config);
    this.asyncGit = options?.asyncGit ?? true;
    this.asyncEmbeddings = options?.asyncEmbeddings ?? this.asyncGit;
    this.gitQueue = new GitSnapshotQueue(config);
    const vaultInitialized =
      fs.existsSync(config.vaultPath) && fs.existsSync(path.join(config.vaultPath, 'MEMORY.md'));
    const initialDbPath =
      options?.deferDatabaseIfUninitialized && !vaultInitialized ? ':memory:' : config.indexPath;
    this.database = new ObsidiaryDatabase(initialDbPath);
    this.embeddingQueue = new EmbeddingSyncQueue(this.database, this.embeddingProvider);
    this.lastUserConfigSnapshot = readUserConfigSnapshot();
  }

  /**
   * Hot-reloads runtime configuration (Dream 2.1, V2 Embeddings, Git/DSH toggles)
   * without restarting the live MCP Server or local Control Plane process.
   */
  reloadConfig(nextConfig?: ObsidiaryConfig): ObsidiaryConfig {
    const updated =
      nextConfig ??
      (this.tracksGlobalVaultPath
        ? resolveConfig()
        : resolveEffectiveConfigForVaultPath(this.config.vaultPath));
    this.embeddingQueue.cancel();
    try {
      this.gitQueue.flushSync();
    } catch {
      // ignore flush failures during reload
    }
    this.config = updated;
    const updatedInitialized =
      fs.existsSync(updated.vaultPath) && fs.existsSync(path.join(updated.vaultPath, 'MEMORY.md'));
    const shouldReopenDiskDb =
      this.database.dbPath !== updated.indexPath &&
      (this.database.dbPath !== ':memory:' || updatedInitialized);
    if (shouldReopenDiskDb) {
      try {
        this.database.close();
      } catch {
        // ignore close error on vault path switch
      }
      this.database = new ObsidiaryDatabase(updated.indexPath);
    }
    this.gitQueue = new GitSnapshotQueue(updated);
    if (!this.customEmbeddingProvider) {
      this.embeddingProvider = createEmbeddingProviderFromConfig(updated);
    }
    this.embeddingQueue = new EmbeddingSyncQueue(this.database, this.embeddingProvider);
    if (this.historyDb && this.historyDb.dbPath !== updated.history.historyPath) {
      try {
        this.historyDb.close();
      } catch {
        // ignore close error on path switch
      }
      this.historyDb = undefined;
    }
    this.lastUserConfigSnapshot = readUserConfigSnapshot();
    return updated;
  }

  private toUri(relPath: string): string {
    return toMemoryUri(relPath, this.config.workspaceVaultSlug);
  }

  private isSqliteHistoryEnabled(): boolean {
    const b = this.config.history.backend;
    return b === 'sqlite' || b === 'both';
  }

  private getOrOpenHistoryDb(): ObsidiaryHistoryDatabase {
    if (!this.historyDb) {
      this.historyDb = new ObsidiaryHistoryDatabase(this.config.history.historyPath);
    }
    return this.historyDb;
  }

  private recordHistoryRevision(input: RecordRevisionInput): number | undefined {
    if (!this.isSqliteHistoryEnabled()) return undefined;
    try {
      return this.getOrOpenHistoryDb().recordRevision(input);
    } catch {
      // Fail-open: snapshot errors must never block primary memory writes
      return undefined;
    }
  }

  /**
   * Cheaply detects cross-process edits to ~/.obsidiary/config.json (e.g. saved from Antigravity MCP App
   * while a separate `obsidiary ui` or DSH MCP server is running) and hot-reloads in <0.1ms.
   */
  reloadConfigIfChanged(): boolean {
    const current = readUserConfigSnapshot();
    if (current === this.lastUserConfigSnapshot) {
      return false;
    }
    this.reloadConfig();
    return true;
  }

  close(): void {
    this.embeddingQueue.cancel();
    try {
      this.gitQueue.flushSync();
    } catch {
      // never fail close on snapshot flush
    }
    try {
      this.historyDb?.close();
    } catch {
      // ignore history db close error
    }
    this.historyDb = undefined;
    this.database.close();
  }

  async closeAsync(): Promise<void> {
    try {
      await this.embeddingQueue.flushAsync();
    } catch {
      // ignore embedding flush errors during shutdown
    }
    try {
      await this.gitQueue.flushAsync();
    } catch {
      // ignore flush errors during shutdown
    }
    try {
      this.historyDb?.close();
    } catch {
      // ignore history db close error
    }
    this.historyDb = undefined;
    this.database.close();
  }

  private isEmbeddingProviderLocal(): boolean {
    const provider = this.embeddingProvider as EmbeddingProvider & { isLocal?: () => boolean };
    if (typeof provider.isLocal === 'function') {
      return provider.isLocal();
    }
    if (!this.config.embedding.enabled || this.config.embedding.provider === 'none') {
      return true;
    }
    return isLocalEndpointUrl(this.config.embedding.baseUrl);
  }

  private isDreamTargetRemote(): boolean {
    const llm = this.config.dream.llm;
    if (!llm?.baseUrl?.trim() || !llm.model?.trim()) {
      return false;
    }
    const mainLocal = isLocalEndpointUrl(llm.baseUrl);
    const fastLocal = llm.fastBaseUrl?.trim() ? isLocalEndpointUrl(llm.fastBaseUrl) : mainLocal;
    return !mainLocal || !fastLocal;
  }

  private queueNoteEmbedding(noteId: string, visibility: MemoryFrontmatter['visibility']): void {
    if (visibility === 'private') {
      deleteEmbeddingsForNote(this.database, noteId);
      return;
    }
    if (visibility === 'local-only' && !this.isEmbeddingProviderLocal()) {
      deleteEmbeddingsForNote(this.database, noteId);
      return;
    }
    if (!this.asyncEmbeddings) return;
    this.embeddingQueue.enqueue(noteId);
  }

  findActiveNoteByTitle(title: string): { id: string; relPath: string; title: string; contentHash: string } | undefined {
    this.ensureSynced(false);
    const row = this.database.db
      .prepare(
        "SELECT id, rel_path, title, content_hash FROM notes WHERE title_lower = ? AND status = 'active' AND visibility != 'private' LIMIT 1",
      )
      .get(title.trim().toLowerCase()) as
      | { id: string; rel_path: string; title: string; content_hash: string }
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      relPath: row.rel_path,
      title: row.title,
      contentHash: row.content_hash,
    };
  }

  markDailyPromoted(relPath: string, contentHash: string): void {
    markDailyPromotedInMeta(this.database, relPath, contentHash);
  }

  async syncEmbeddings(options?: {
    noteIds?: string[];
    force?: boolean;
    timeoutMs?: number;
  }): Promise<EmbeddingSyncSummary> {
    this.reloadConfigIfChanged();
    this.ensureSynced(false);
    return syncNoteEmbeddings(this.database, this.embeddingProvider, options);
  }

  private captureGitSnapshot(message: string): { gitSnapshot?: string; gitSnapshotQueued?: boolean } {
    if (!this.config.gitAutoSnapshot) return {};
    if (this.asyncGit) {
      return this.gitQueue.enqueue(message) ? { gitSnapshotQueued: true } : {};
    }
    const rev = tryGitSnapshot(this.config, message);
    return rev ? { gitSnapshot: rev } : {};
  }

  initVault(options?: { initGit?: boolean }): {
    scaffold: ScaffoldResult;
    sync: SyncSummary;
    hotIndexBytes: number;
    obsidianRegistry: ReturnType<typeof registerObsidianVault>;
  } {
    const scaffold = scaffoldVault(this.config, options);
    if (this.database.dbPath !== this.config.indexPath) {
      this.embeddingQueue.cancel();
      try {
        this.database.close();
      } catch {
        // ignore close error switching from deferred memory db
      }
      this.database = new ObsidiaryDatabase(this.config.indexPath);
      this.embeddingQueue = new EmbeddingSyncQueue(this.database, this.embeddingProvider);
    }
    const sync = syncVaultIndex(this.config, this.database, { force: true });
    const hotMd = this.refreshHotIndex({ forceWrite: true });
    const obsidianRegistry = registerObsidianVault(this.config.vaultPath);
    return {
      scaffold,
      sync,
      hotIndexBytes: Buffer.byteLength(hotMd, 'utf8'),
      obsidianRegistry,
    };
  }

  ensureSynced(force = false): SyncSummary {
    return syncVaultIndex(this.config, this.database, { force });
  }

  refreshHotIndex(options?: { forceWrite?: boolean }): string {
    const rows = this.database.db
      .prepare(`
        SELECT
          n.id, n.rel_path, n.title, n.type, n.domain, n.project,
          n.workspace_paths_json, n.visibility, n.status, n.pinned,
          n.summary, n.updated,
          COALESCE(a.access_count, 0) AS access_count,
          (
            (SELECT COUNT(*) FROM edges e1 WHERE e1.src_id = n.id AND e1.dst_id IS NOT NULL) +
            (SELECT COUNT(*) FROM edges e2 WHERE e2.dst_id = n.id)
          ) AS degree
        FROM notes n
        LEFT JOIN access_stats a ON a.note_id = n.id
      `)
      .all() as unknown as {
      id: string;
      rel_path: string;
      title: string;
      type: MemoryType;
      domain: MemoryDomain;
      project: string | null;
      workspace_paths_json: string;
      visibility: MemoryFrontmatter['visibility'];
      status: MemoryFrontmatter['status'];
      pinned: number;
      summary: string;
      updated: string;
      access_count: number;
      degree: number;
    }[];

    const hotRows: HotIndexNoteRow[] = rows.map((r) => {
      let workspacePaths: string[] = [];
      try {
        const parsed = JSON.parse(r.workspace_paths_json);
        if (Array.isArray(parsed)) workspacePaths = parsed.map(String);
      } catch {
        workspacePaths = [];
      }
      return {
        id: r.id,
        relPath: r.rel_path,
        title: r.title,
        type: r.type,
        domain: r.domain,
        ...(r.project ? { project: r.project } : {}),
        workspacePaths,
        visibility: r.visibility,
        status: r.status,
        pinned: r.pinned === 1,
        summary: r.summary,
        updated: r.updated,
        degree: r.degree,
        accessCount: r.access_count,
      };
    });

    const { markdown: hotMd, changed } = writeHotMemoryIndex(this.config, hotRows, {
      forceWrite: options?.forceWrite,
    });
    if (this.config.syncDshAgentsMd && (changed || options?.forceWrite)) {
      try {
        syncAllManagedClientHotFiles(this.config, hotMd);
      } catch {
        // Never fail core memory ops if external agent instruction file is temporarily locked
      }
    }
    return hotMd;
  }

  bootstrapContext(params?: {
    cwd?: string;
    domain?: MemoryDomain;
    includePrivate?: boolean;
  }): {
    vaultPath: string;
    matchedProject?: string;
    hotIndex: string;
    projectContext?: {
      project: string;
      notes: { id: string; uri: string; title: string; summary: string; relPath: string }[];
    };
    domainContext?: {
      domain: MemoryDomain;
      notes: { id: string; uri: string; title: string; summary: string; relPath: string }[];
    };
  } {
    this.ensureSynced(false);
    const memoryMdPath = path.join(this.config.vaultPath, 'MEMORY.md');
    let hotIndex = fs.existsSync(memoryMdPath)
      ? fs.readFileSync(memoryMdPath, 'utf8')
      : this.refreshHotIndex();

    const lastDreamRow = this.database.db
      .prepare('SELECT value FROM meta_info WHERE key = ?')
      .get('last_dream_at') as { value: string } | undefined;
    const dailyRow = this.database.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM notes WHERE LOWER(rel_path) LIKE '00-inbox/daily/%' AND status = 'active' AND visibility != 'private'",
      )
      .get() as { cnt: number } | undefined;
    const daysSinceDream = lastDreamRow ? computeStaleDays(lastDreamRow.value) : 0;
    const dailyPending = dailyRow?.cnt ?? 0;
    if ((lastDreamRow && daysSinceDream >= 7) || dailyPending >= 5) {
      hotIndex = `${hotIndex.trimEnd()}\n\n> 提示：${lastDreamRow && daysSinceDream >= 7 ? `距上次 Dream 整理已 ${daysSinceDream} 天` : `收件箱有 ${dailyPending} 篇待整理流水`}，可运行 \`memory_dream\` 归并流水与自动归档旧记忆。\n`;
    }

    const includePrivate = Boolean(params?.includePrivate);
    const matched = resolveProjectForCwd(this.database, params?.cwd);

    let projectContext:
      | {
          project: string;
          notes: { id: string; uri: string; title: string; summary: string; relPath: string }[];
        }
      | undefined;

    if (matched) {
      const projRows = this.database.db
        .prepare(`
          SELECT id, rel_path, title, summary
          FROM notes
          WHERE project = ? AND status = 'active' AND (? = 1 OR visibility != 'private')
          ORDER BY pinned DESC, updated DESC
          LIMIT 8
        `)
        .all(matched.project, includePrivate ? 1 : 0) as unknown as {
        id: string;
        rel_path: string;
        title: string;
        summary: string;
      }[];

      if (projRows.length > 0) {
        projectContext = {
          project: matched.project,
          notes: projRows.map((r) => ({
            id: r.id,
            uri: this.toUri(r.rel_path),
            title: r.title,
            summary: r.summary,
            relPath: r.rel_path,
          })),
        };
      }
    }

    let domainContext:
      | {
          domain: MemoryDomain;
          notes: { id: string; uri: string; title: string; summary: string; relPath: string }[];
        }
      | undefined;

    if (params?.domain) {
      const domRows = this.database.db
        .prepare(`
          SELECT id, rel_path, title, summary
          FROM notes
          WHERE domain = ? AND status = 'active' AND (? = 1 OR visibility != 'private')
          ORDER BY pinned DESC, updated DESC
          LIMIT 8
        `)
        .all(params.domain, includePrivate ? 1 : 0) as unknown as {
        id: string;
        rel_path: string;
        title: string;
        summary: string;
      }[];
      if (domRows.length > 0) {
        domainContext = {
          domain: params.domain,
          notes: domRows.map((r) => ({
            id: r.id,
            uri: this.toUri(r.rel_path),
            title: r.title,
            summary: r.summary,
            relPath: r.rel_path,
          })),
        };
      }
    }

    return {
      vaultPath: this.config.vaultPath,
      ...(matched ? { matchedProject: matched.project } : {}),
      hotIndex,
      ...(projectContext ? { projectContext } : {}),
      ...(domainContext ? { domainContext } : {}),
    };
  }

  async recall(options: RecallOptions): Promise<RecallResult> {
    this.reloadConfigIfChanged();
    this.ensureSynced(false);
    const result = await recallMemories(this.database, options, this.embeddingProvider);
    // Record mild ACT-R reinforcement for top direct hits (skipped in read-only hooks)
    if (options.recordAccess !== false) {
      const topIds = result.hits.slice(0, 3).map((h) => h.id);
      if (topIds.length > 0) {
        try {
          this.database.recordAccess(topIds, formatLocalIsoTimestamp());
        } catch {
          // ignore read-only contention
        }
      }
    }
    return result;
  }

  private buildObsidianLinkResolver(allowPrivate: boolean): {
    resolve: (rawTarget: string) => { target: string; alias?: string; noteId: string; title: string } | null;
    resolveRow: (row: {
      rel_path: string;
      title: string;
      title_lower: string;
      stem_lower: string;
      visibility: string;
    }) => { target: string; alias?: string };
  } {
    type LinkRow = {
      id: string;
      rel_path: string;
      title: string;
      title_lower: string;
      stem_lower: string;
      status: string;
      visibility: string;
    };
    const allVisible = this.database.db
      .prepare(
        `SELECT id, rel_path, title, title_lower, stem_lower, status, visibility
         FROM notes
         WHERE (? = 1 OR visibility != 'private') AND LOWER(rel_path) NOT LIKE '00-inbox/captures/%'`,
      )
      .all(allowPrivate ? 1 : 0) as unknown as LinkRow[];

    const stemCounts = new Map<string, number>();
    for (const r of allVisible) {
      stemCounts.set(r.stem_lower, (stemCounts.get(r.stem_lower) ?? 0) + 1);
    }

    const activeRows = allVisible.filter((r) => r.status === 'active');
    const byKey = new Map<string, LinkRow>();
    // Index active notes first so title/stem collisions always favor active notes
    for (const r of activeRows) {
      const relNoExt = toForwardSlash(r.rel_path).replace(/\.md$/i, '');
      byKey.set(r.id.toLowerCase(), r);
      byKey.set(relNoExt.toLowerCase(), r);
      byKey.set(toForwardSlash(r.rel_path).toLowerCase(), r);
      byKey.set(r.title_lower, r);
      if ((stemCounts.get(r.stem_lower) ?? 0) === 1 && !byKey.has(r.stem_lower)) {
        byKey.set(r.stem_lower, r);
      }
    }
    // Allow explicit id/relPath lookup for non-active notes without polluting bare title lookup
    for (const r of allVisible) {
      if (r.status === 'active') continue;
      const relNoExt = toForwardSlash(r.rel_path).replace(/\.md$/i, '');
      if (!byKey.has(r.id.toLowerCase())) byKey.set(r.id.toLowerCase(), r);
      if (!byKey.has(relNoExt.toLowerCase())) byKey.set(relNoExt.toLowerCase(), r);
      if (!byKey.has(toForwardSlash(r.rel_path).toLowerCase())) {
        byKey.set(toForwardSlash(r.rel_path).toLowerCase(), r);
      }
    }

    const formatRow = (row: {
      rel_path: string;
      title: string;
      title_lower: string;
      stem_lower: string;
    }): { target: string; alias?: string } => {
      const relNoExt = toForwardSlash(row.rel_path).replace(/\.md$/i, '');
      const needsPath =
        row.stem_lower !== row.title_lower ||
        (stemCounts.get(row.stem_lower) ?? 0) > 1 ||
        row.stem_lower === 'index';
      if (!needsPath) {
        return { target: row.title };
      }
      return { target: relNoExt, alias: row.title };
    };

    const resolve = (
      rawTarget: string,
    ): { target: string; alias?: string; noteId: string; title: string } | null => {
      const parsed = parseMemoryTarget(rawTarget);
      const key = parsed.value.toLowerCase();
      const keyNoExt = key.replace(/\.md$/i, '');
      const hit = byKey.get(key) ?? byKey.get(keyNoExt);
      if (!hit) return null;
      const formatted = formatRow(hit);
      return {
        ...formatted,
        noteId: hit.id,
        title: hit.title,
      };
    };

    return {
      resolve,
      resolveRow: (row) => {
        if (!allowPrivate && row.visibility === 'private') {
          return { target: row.title };
        }
        return formatRow(row);
      },
    };
  }

  private canonicalizeRelationsList(
    relations: MemoryRelation[],
    linkResolver: ReturnType<ObsidiaryService['buildObsidianLinkResolver']>,
  ): MemoryRelation[] {
    const relMap = new Map<string, MemoryRelation>();
    for (const r of relations) {
      const parsedLink = parseWikilink(r.target);
      const rawTarget = parsedLink.target;
      if (!rawTarget) continue;
      const resolved = linkResolver.resolve(rawTarget);
      const nextTarget = resolved ? resolved.target : rawTarget;
      const explicitAlias = r.alias ?? parsedLink.alias;
      const keepExplicitAlias =
        Boolean(explicitAlias) &&
        explicitAlias!.toLowerCase() !== rawTarget.toLowerCase() &&
        explicitAlias!.toLowerCase() !== nextTarget.toLowerCase();
      const nextAlias = resolved
        ? keepExplicitAlias
          ? explicitAlias
          : resolved.alias
        : explicitAlias;
      const relType = normalizeRelationType(r.type);
      const key = `${relType}::${nextTarget.toLowerCase()}`;
      if (!relMap.has(key)) {
        relMap.set(key, {
          type: relType,
          target: nextTarget,
          ...(nextAlias ? { alias: nextAlias } : {}),
        });
      }
    }
    return [...relMap.values()];
  }

  /**
   * Scans active Vault notes and rewrites bare `[[Title]]` wikilinks whose target filename
   * differs from its YAML title (or has stem collisions) into Obsidian-native `[[rel/path|Title]]`
   * links. Strictly idempotent and records history.sqlite snapshots for every modified note.
   */
  repairObsidianLinks(options?: { includePrivate?: boolean }): {
    scanned: number;
    updated: number;
    unchanged: number;
    updatedFiles: string[];
  } {
    this.ensureSynced(false);
    const includePrivate = options?.includePrivate === true;
    const rows = this.database.db
      .prepare(
        `SELECT id, rel_path, visibility
         FROM notes
         WHERE status = 'active'
           AND LOWER(rel_path) NOT LIKE '00-inbox/captures/%'
           AND (? = 1 OR visibility != 'private')
         ORDER BY rel_path ASC`,
      )
      .all(includePrivate ? 1 : 0) as unknown as {
      id: string;
      rel_path: string;
      visibility: string;
    }[];

    const sharedResolver = this.buildObsidianLinkResolver(false);
    const privateResolver = includePrivate ? this.buildObsidianLinkResolver(true) : sharedResolver;
    const now = formatLocalIsoTimestamp();
    const updatedFiles: string[] = [];

    for (const row of rows) {
      const parsed = readParsedNote(this.config.vaultPath, row.rel_path);
      if (!parsed) continue;
      const resolver = parsed.meta.visibility === 'private' ? privateResolver : sharedResolver;

      if (!parsed.hasFrontmatter) {
        const nextRaw = canonicalizeMarkdownWikilinks(parsed.raw, resolver.resolve);
        if (nextRaw === parsed.raw) continue;
        withVaultWriteLock(this.config.lockPath, () => {
          atomicWriteFileSync(parsed.absPath, nextRaw, { tmpDir: this.config.tmpDir });
          recordVaultWriteActivity(this.config.vaultPath);
        });
        const reloaded = readParsedNote(this.config.vaultPath, parsed.relPath);
        if (reloaded) {
          upsertSingleNoteInDb(this.database, reloaded, parsed.meta.id);
          this.recordHistoryRevision({
            noteId: reloaded.meta.id,
            relPath: reloaded.relPath,
            title: reloaded.meta.title,
            action: 'update',
            message: `repair(obsidian-links): ${reloaded.meta.title}`,
            sourceAgent: 'cli',
            beforeContent: parsed.raw,
            afterContent: reloaded.raw,
            visibility: reloaded.meta.visibility,
          });
          updatedFiles.push(reloaded.relPath);
        }
        continue;
      }

      const prevRelations = parsed.meta.relations ?? [];
      const nextRelations =
        prevRelations.length > 0
          ? this.canonicalizeRelationsList(prevRelations, resolver)
          : prevRelations;
      const relationsChanged =
        prevRelations.length !== nextRelations.length ||
        prevRelations.some(
          (r, idx) =>
            r.type !== nextRelations[idx]?.type ||
            r.target !== nextRelations[idx]?.target ||
            (r.alias ?? '') !== (nextRelations[idx]?.alias ?? ''),
        );

      let supersededChanged = false;
      let nextSupersededBy = parsed.meta.superseded_by;
      let nextSupersededAlias = parsed.meta.superseded_by_alias;
      if (parsed.meta.superseded_by) {
        const resolvedSup = resolver.resolve(parsed.meta.superseded_by);
        if (
          resolvedSup &&
          (resolvedSup.target !== parsed.meta.superseded_by ||
            (resolvedSup.alias ?? '') !== (parsed.meta.superseded_by_alias ?? ''))
        ) {
          supersededChanged = true;
          nextSupersededBy = resolvedSup.target;
          nextSupersededAlias = resolvedSup.alias;
        }
      }

      const nextBody = canonicalizeMarkdownWikilinks(parsed.body, resolver.resolve);
      const bodyChanged = nextBody !== parsed.body;
      if (!relationsChanged && !supersededChanged && !bodyChanged) {
        continue;
      }

      const nextMeta: MemoryFrontmatter = { ...parsed.meta };
      if (relationsChanged) {
        nextMeta.relations = nextRelations;
      }
      if (supersededChanged) {
        nextMeta.superseded_by = nextSupersededBy;
        if (nextSupersededAlias) {
          nextMeta.superseded_by_alias = nextSupersededAlias;
        } else {
          delete nextMeta.superseded_by_alias;
        }
      }
      const previewRaw = serializeMemoryMarkdown(nextMeta, nextBody);
      if (previewRaw === parsed.raw) continue;

      nextMeta.updated = now;
      const written = writeNoteAtomic(this.config, parsed.relPath, nextMeta, nextBody);
      upsertSingleNoteInDb(this.database, written, parsed.meta.id);
      this.recordHistoryRevision({
        noteId: written.meta.id,
        relPath: written.relPath,
        title: written.meta.title,
        action: 'update',
        message: `repair(obsidian-links): ${written.meta.title}`,
        sourceAgent: 'cli',
        beforeContent: parsed.raw,
        afterContent: written.raw,
        visibility: written.meta.visibility,
      });
      updatedFiles.push(written.relPath);
    }

    if (updatedFiles.length > 0) {
      this.refreshHotIndex();
      this.captureGitSnapshot(`repair(obsidian-links): canonicalized ${updatedFiles.length} note(s)`);
    }

    return {
      scanned: rows.length,
      updated: updatedFiles.length,
      unchanged: rows.length - updatedFiles.length,
      updatedFiles,
    };
  }

  private resolveTargetNoteRow(target: string): RawDbNote | undefined {
    const parsed = parseMemoryTarget(target);
    const db = this.database.db;

    if (parsed.kind === 'id') {
      return db.prepare('SELECT * FROM notes WHERE id = ?').get(parsed.value) as unknown as
        | RawDbNote
        | undefined;
    }
    if (parsed.kind === 'relPath') {
      const exact = db
        .prepare('SELECT * FROM notes WHERE LOWER(rel_path) = LOWER(?)')
        .get(parsed.value) as unknown as RawDbNote | undefined;
      if (exact) return exact;
    }

    const lower = parsed.value.toLowerCase();
    const escapedLower = lower.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    return (
      (db.prepare('SELECT * FROM notes WHERE title_lower = ?').get(lower) as unknown as
        | RawDbNote
        | undefined) ??
      (db.prepare('SELECT * FROM notes WHERE stem_lower = ?').get(lower) as unknown as
        | RawDbNote
        | undefined) ??
      (db
        .prepare("SELECT * FROM notes WHERE LOWER(rel_path) LIKE ? ESCAPE '\\' LIMIT 1")
        .get(`%/${escapedLower}.md`) as unknown as RawDbNote | undefined)
    );
  }

  readNotes(
    targets: string[],
    options?: { includePrivate?: boolean },
  ): { found: ReadNoteResult[]; missing: string[]; blockedPrivate: string[] } {
    this.ensureSynced(false);
    const includePrivate = Boolean(options?.includePrivate);
    const found: ReadNoteResult[] = [];
    const missing: string[] = [];
    const blockedPrivate: string[] = [];
    const accessedIds: string[] = [];

    for (const target of targets) {
      const row = this.resolveTargetNoteRow(target);
      if (!row) {
        missing.push(target);
        continue;
      }
      if (!includePrivate && row.visibility === 'private') {
        blockedPrivate.push(target);
        continue;
      }

      const parsed = readParsedNote(this.config.vaultPath, row.rel_path);
      if (!parsed) {
        missing.push(target);
        continue;
      }

      const outgoingRows = this.database.db
        .prepare(`
          SELECT e.dst_id, COALESCE(n.title, e.dst_raw) AS target_title, e.relation_type
          FROM edges e
          LEFT JOIN notes n ON n.id = e.dst_id
          WHERE e.src_id = ? AND (? = 1 OR n.visibility IS NULL OR n.visibility != 'private')
        `)
        .all(row.id, includePrivate ? 1 : 0) as unknown as {
        dst_id: string | null;
        target_title: string;
        relation_type: RelationType;
      }[];

      const backlinkRows = this.database.db
        .prepare(`
          SELECT n.id AS src_id, n.title AS src_title, n.rel_path AS src_rel_path, e.relation_type
          FROM edges e
          JOIN notes n ON n.id = e.src_id
          WHERE e.dst_id = ? AND (? = 1 OR n.visibility != 'private')
        `)
        .all(row.id, includePrivate ? 1 : 0) as unknown as {
        src_id: string;
        src_title: string;
        src_rel_path: string;
        relation_type: RelationType;
      }[];

      const staleDays = computeStaleDays(parsed.meta.verified_at ?? parsed.meta.updated);
      const hintParts: string[] = [];
      if ((parsed.meta.anchors && parsed.meta.anchors.length > 0 && staleDays >= 7) || staleDays >= 30) {
        hintParts.push(`此记忆距上次核验已 ${staleDays} 天；如涉及实时代码、配置或项目状态，请先核验现状再行动。`);
      }
      const diskProbe = inspectDiskAnchorsAndWorkspaces({
        anchors: parsed.meta.anchors,
        workspacePaths: parsed.meta.workspace_paths,
        vaultWorkspacePath: this.config.workspacePath,
      });
      if (diskProbe.missingAnchors.length > 0) {
        hintParts.push(
          `检测到磁盘锚点缺失：[${diskProbe.missingAnchors.join(', ')}]；请核验后用 memory_update 修正或清空 anchors。`,
        );
      }
      if (diskProbe.missingWorkspacePaths.length > 0) {
        hintParts.push(
          `检测到失效 workspace_paths：[${diskProbe.missingWorkspacePaths.join(', ')}]；请用 memory_update 修正或传 [] 清空。`,
        );
      }
      const verificationHint = hintParts.length > 0 ? hintParts.join(' ') : undefined;

      accessedIds.push(row.id);
      found.push({
        id: parsed.meta.id,
        uri: this.toUri(parsed.relPath),
        title: parsed.meta.title,
        relPath: parsed.relPath,
        contentHash: parsed.contentHash,
        meta: parsed.meta,
        body: parsed.body.trim(),
        observations: parsed.observations,
        outgoing: outgoingRows.map((o) => ({
          targetId: o.dst_id,
          targetTitle: o.target_title,
          relationType: o.relation_type,
        })),
        backlinks: backlinkRows.map((b) => ({
          sourceId: b.src_id,
          sourceTitle: b.src_title,
          sourceRelPath: b.src_rel_path,
          relationType: b.relation_type,
        })),
        staleDays,
        ...(verificationHint ? { verificationHint } : {}),
      });
    }

    if (accessedIds.length > 0) {
      try {
        this.database.recordAccess(accessedIds, formatLocalIsoTimestamp());
      } catch {
        // ignore
      }
    }

    return { found, missing, blockedPrivate };
  }

  private findSimilarNotes(
    title: string,
    content: string,
    domain: MemoryDomain,
    excludeId?: string,
    type?: MemoryType,
  ): SimilarNoteCandidate[] {
    const querySet = computeTokenSet(`${title}\n${content.slice(0, 600)}`);
    const db = this.database.db;
    const ftsQuery = buildUnicodeFtsQuery(`${title} ${content.slice(0, 300)}`);

    const isNormative =
      type === 'preference' ||
      type === 'feedback' ||
      type === 'decision' ||
      domain === 'profile' ||
      domain === 'work' ||
      domain === 'tech';
    const candidateDomains: MemoryDomain[] = isNormative
      ? [...new Set<MemoryDomain>([domain, 'profile', 'work', 'tech'])]
      : [domain];
    const domainPlaceholders = candidateDomains.map(() => '?').join(', ');

    type CandidateRow = {
      id: string;
      title: string;
      rel_path: string;
      type: MemoryType;
      domain: MemoryDomain;
      summary: string;
      context: string | null;
      anchors_json: string;
      body: string;
    };

    const candidateMap = new Map<string, CandidateRow>();
    if (ftsQuery) {
      try {
        const ftsHits = db
          .prepare(`
            SELECT n.id, n.title, n.rel_path, n.type, n.domain, n.summary, n.context, n.anchors_json, n.body
            FROM notes_fts f
            JOIN notes n ON n.id = f.note_id
            WHERE notes_fts MATCH ? AND n.domain IN (${domainPlaceholders}) AND n.status = 'active' AND n.visibility != 'private'
            ORDER BY bm25(notes_fts, 5.0, 3.0, 2.5, 2.0, 1.0) ASC
            LIMIT 30
          `)
          .all(ftsQuery, ...candidateDomains) as unknown as CandidateRow[];
        for (const r of ftsHits) candidateMap.set(r.id, r);
      } catch {
        // Fallback below if FTS query syntax fails
      }
    }

    const exactRow = db
      .prepare(`
        SELECT id, title, rel_path, type, domain, summary, context, anchors_json, body
        FROM notes
        WHERE title_lower = ? AND domain IN (${domainPlaceholders}) AND status = 'active' AND visibility != 'private'
        LIMIT 1
      `)
      .get(title.toLowerCase(), ...candidateDomains) as unknown as CandidateRow | undefined;
    if (exactRow) candidateMap.set(exactRow.id, exactRow);

    if (candidateMap.size === 0) {
      const fallbackRows = db
        .prepare(`
          SELECT id, title, rel_path, type, domain, summary, context, anchors_json, body
          FROM notes
          WHERE domain IN (${domainPlaceholders}) AND status = 'active' AND visibility != 'private'
          ORDER BY updated DESC
          LIMIT 30
        `)
        .all(...candidateDomains) as unknown as CandidateRow[];
      for (const r of fallbackRows) candidateMap.set(r.id, r);
    }

    const queryTitleSet = computeTokenSet(title);
    const matches: SimilarNoteCandidate[] = [];
    for (const r of candidateMap.values()) {
      if (excludeId && r.id === excludeId) continue;
      const noteTitleSet = computeTokenSet(r.title);
      const noteSet = computeTokenSet(`${r.title}\n${r.summary}\n${r.body.slice(0, 600)}`);
      const fullSim = jaccardSimilarity(querySet, noteSet);
      const titleSim = jaccardSimilarity(queryTitleSet, noteTitleSet);
      let topicOverlapScore = 0;
      if (queryTitleSet.size >= 3 && noteTitleSet.size >= 3) {
        let qInNote = 0;
        for (const t of queryTitleSet) {
          if (noteSet.has(t)) qInNote++;
        }
        let nInQuery = 0;
        for (const t of noteTitleSet) {
          if (querySet.has(t)) nInQuery++;
        }
        const biContainment = 0.5 * (qInNote / queryTitleSet.size + nInQuery / noteTitleSet.size);
        topicOverlapScore = biContainment * 0.72;
      }
      const sim = Math.max(fullSim, titleSim * 0.92, topicOverlapScore);
      const minSim = r.domain === domain ? 0.35 : 0.34;
      if (sim >= minSim || r.title.toLowerCase() === title.toLowerCase()) {
        const anchors = parseJsonStringArray(r.anchors_json);
        matches.push({
          id: r.id,
          title: r.title,
          relPath: r.rel_path,
          type: r.type,
          domain: r.domain,
          summary: r.summary,
          ...(r.context ? { context: r.context } : {}),
          ...(anchors.length > 0 ? { anchors } : {}),
          score: Number(sim.toFixed(3)),
        });
      }
    }
    matches.sort((a, b) => b.score - a.score);
    return matches.slice(0, 5);
  }

  saveMemory(
    input: SaveMemoryInput,
    options?: { includePrivate?: boolean },
  ): SaveMemoryResult {
    this.ensureSynced(false);
    const includePrivate = Boolean(options?.includePrivate);
    const now = formatLocalIsoTimestamp();
    const mode = input.mode ?? 'upsert';
    const cleanTitle = input.title.trim();
    if (!cleanTitle) throw new Error('title is required');
    const hasStructuredBody =
      Boolean(input.content?.trim()) ||
      Boolean(input.observations && input.observations.length > 0) ||
      Boolean(input.why?.trim()) ||
      Boolean(input.howToApply?.trim());
    if (!hasStructuredBody) {
      throw new Error('content or structured observations/why/howToApply is required');
    }

    const composedSnippet = composeStructuredMemoryBody({
      title: cleanTitle,
      content: input.content,
      observations: input.observations,
      why: input.why,
      howToApply: input.howToApply,
      includeHeading: false,
    }).trim();

    const composedFull = composeStructuredMemoryBody({
      title: cleanTitle,
      content: input.content,
      observations: input.observations,
      why: input.why,
      howToApply: input.howToApply,
      includeHeading: true,
    });

    // Inside a Workspace Vault, default `project` to the workspace vault slug for project notes
    // so omitting `project` lands in `30-Projects/<slug>/<title>.md` instead of `30-Projects/<title>/<title>.md`.
    const effectiveProject =
      input.project?.trim() ||
      (this.config.workspaceVaultSlug && (input.domain === 'project' || input.type === 'project')
        ? this.config.workspaceVaultSlug
        : undefined);

    // Check existing exact title or target path match
    const targetRelPath = resolveNoteRelativePath({
      title: cleanTitle,
      type: input.type,
      domain: input.domain,
      project: effectiveProject,
    });

    const existingByTitle = this.database.db
      .prepare('SELECT * FROM notes WHERE title_lower = ? AND status = \'active\' LIMIT 1')
      .get(cleanTitle.toLowerCase()) as unknown as RawDbNote | undefined;
    const existingByPath = this.database.db
      .prepare('SELECT * FROM notes WHERE LOWER(rel_path) = LOWER(?) LIMIT 1')
      .get(targetRelPath) as unknown as RawDbNote | undefined;

    const existingRow = mode === 'create' ? undefined : existingByTitle ?? existingByPath;
    if (existingRow && !includePrivate && existingRow.visibility === 'private') {
      throw new Error(`Refusing to modify private memory: ${cleanTitle}`);
    }

    const effectiveVisibility = input.visibility ?? existingRow?.visibility ?? 'shared';
    const linkResolver = this.buildObsidianLinkResolver(
      includePrivate && effectiveVisibility === 'private',
    );
    const normalizedRelations: MemoryRelation[] = this.canonicalizeRelationsList(
      (input.relations ?? []).map((r) => {
        const parsedLink = parseWikilink(r.target);
        return {
          type: normalizeRelationType(r.type),
          target: parsedLink.target,
          ...(parsedLink.alias ? { alias: parsedLink.alias } : {}),
        };
      }),
      linkResolver,
    );

    let action: SaveMemoryResult['action'] = 'created';
    let finalRelPath = targetRelPath;
    let finalMeta: MemoryFrontmatter;
    let finalBody: string;
    let beforeRaw: string | null = null;

    if (existingRow) {
      const parsedExisting = readParsedNote(this.config.vaultPath, existingRow.rel_path);
      if (!parsedExisting) {
        throw new Error(`Indexed file missing on disk: ${existingRow.rel_path}`);
      }
      beforeRaw = parsedExisting.raw;
      finalRelPath = parsedExisting.relPath;
      const mergedTags = [...new Set([...parsedExisting.meta.tags, ...(input.tags ?? []).map((t) => t.toLowerCase().replace(/^#/, ''))])];
      const mergedAnchors = [...new Set([...(parsedExisting.meta.anchors ?? []), ...(input.anchors ?? [])])];
      const mergedWorkspaces = [...new Set([...(parsedExisting.meta.workspace_paths ?? []), ...(input.workspacePaths ?? [])])];

      // Merge relations without duplicates (canonicalizing both legacy and incoming targets for Obsidian)
      const mergedRelations = this.canonicalizeRelationsList(
        [...(parsedExisting.meta.relations ?? []), ...normalizedRelations],
        linkResolver,
      );

      // Stage 18.1 + 19A Safe-by-Default invariant:
      // 1) When `mode === 'upsert'` passes ONLY incremental structured fields without `content`, merge safely.
      // 2) Even when `content` IS supplied under default `mode === 'upsert'`, if targeting a protected
      //    evergreen / multi-observation note with noticeably shorter content (<75%), auto-merge incrementally
      //    instead of wiping out existing prose. Explicit `mode: 'overwrite'` bypasses this auto-merge.
      const isIncrementalStructuredUpsert =
        mode === 'upsert' &&
        !input.content?.trim() &&
        (Boolean(input.observations && input.observations.length > 0) ||
          Boolean(input.why?.trim()) ||
          Boolean(input.howToApply?.trim()));
      const isProtectedEvergreen =
        parsedExisting.relPath.toLowerCase().startsWith('10-profile/') ||
        parsedExisting.meta.pinned === true ||
        parsedExisting.observations.length >= 2 ||
        parsedExisting.body.trim().length >= 220;
      const isShrinkingContentUpsert =
        mode === 'upsert' &&
        Boolean(input.content?.trim()) &&
        isProtectedEvergreen &&
        composedFull.trim().length < parsedExisting.body.trim().length * 0.75;
      const shouldMergeIncrementally =
        mode === 'append' || isIncrementalStructuredUpsert || isShrinkingContentUpsert;

      if (shouldMergeIncrementally) {
        action = 'appended';
        finalBody = appendStructuredMemoryBody(parsedExisting.body, {
          content: input.content,
          observations: input.observations,
          why: input.why,
          howToApply: input.howToApply,
        });
      } else {
        action = 'updated';
        finalBody = composedFull;
      }

      const nextContext = input.context?.trim() || parsedExisting.meta.context;
      const incomingSummary = input.summary?.trim();
      const nextSummary = shouldMergeIncrementally
        ? mergeSummaryOnAppend(
            parsedExisting.meta.summary,
            incomingSummary || composedSnippet,
            cleanTitle,
          )
        : incomingSummary
          ? normalizeSummaryHook(incomingSummary, cleanTitle)
          : deriveSummary(finalBody, cleanTitle);
      finalMeta = {
        ...parsedExisting.meta,
        title: cleanTitle,
        type: input.type,
        domain: input.domain,
        ...(effectiveProject ?? parsedExisting.meta.project
          ? { project: effectiveProject ?? parsedExisting.meta.project }
          : {}),
        ...(mergedWorkspaces.length > 0 ? { workspace_paths: mergedWorkspaces } : {}),
        visibility: input.visibility ?? parsedExisting.meta.visibility,
        status: 'active',
        pinned: input.pinned ?? parsedExisting.meta.pinned,
        confidence: input.confidence ?? parsedExisting.meta.confidence,
        summary: nextSummary,
        ...(nextContext ? { context: nextContext } : {}),
        tags: mergedTags,
        ...(mergedAnchors.length > 0 ? { anchors: mergedAnchors } : {}),
        ...(mergedRelations.length > 0 ? { relations: mergedRelations } : {}),
        source_agent: input.sourceAgent ?? parsedExisting.meta.source_agent,
        updated: now,
        verified_at: now,
      };
    } else {
      // Avoid accidental overwrite if mode === 'create' and filename exists
      if (fs.existsSync(path.join(this.config.vaultPath, finalRelPath))) {
        const ext = path.extname(finalRelPath);
        const base = finalRelPath.slice(0, -ext.length);
        finalRelPath = `${base}-${Date.now().toString(36)}${ext}`;
      }

      finalBody = composedFull;

      finalMeta = {
        id: generateMemoryId(cleanTitle),
        title: cleanTitle,
        type: input.type,
        domain: input.domain,
        ...(effectiveProject ? { project: effectiveProject } : {}),
        ...(input.workspacePaths && input.workspacePaths.length > 0
          ? { workspace_paths: input.workspacePaths }
          : {}),
        visibility: input.visibility ?? 'shared',
        status: 'active',
        ...(input.pinned ? { pinned: true } : {}),
        confidence: input.confidence ?? 'high',
        summary: input.summary?.trim()
          ? normalizeSummaryHook(input.summary, cleanTitle)
          : deriveSummary(finalBody, cleanTitle),
        ...(input.context?.trim() ? { context: input.context.trim() } : {}),
        tags: [...new Set((input.tags ?? []).map((t) => t.toLowerCase().replace(/^#/, '')))],
        ...(input.anchors && input.anchors.length > 0 ? { anchors: input.anchors } : {}),
        ...(normalizedRelations.length > 0 ? { relations: normalizedRelations } : {}),
        valid_from: input.validFrom ?? now,
        source_agent: input.sourceAgent ?? 'agent',
        created: now,
        updated: now,
        verified_at: now,
      };
    }

    finalBody = canonicalizeMarkdownWikilinks(finalBody, linkResolver.resolve);
    const similarNotes = this.findSimilarNotes(
      cleanTitle,
      finalBody,
      input.domain,
      finalMeta.id,
      input.type,
    );
    const incomingIsNormative =
      input.type === 'preference' || input.type === 'feedback' || input.type === 'decision';
    const conflictingCandidates = similarNotes.filter(
      (n) =>
        incomingIsNormative ||
        n.type === 'preference' ||
        n.type === 'feedback' ||
        n.type === 'decision',
    );
    const potentialConflictHint =
      conflictingCandidates.length > 0
        ? `检测到 ${conflictingCandidates.length} 篇主题高度相近的既有活跃记忆（${conflictingCandidates
            .slice(0, 2)
            .map(
              (c) =>
                `《${c.title}》[${c.relPath}]${c.anchors && c.anchors.length > 0 ? ` (关联外部文件: ${c.anchors.join(', ')})` : ''}`,
            )
            .join('；')}）。请核对本次写入是否与既有记忆或宿主外部规则文件存在偏好反转/边界冲突：若存在冲突且用户尚未明确取舍，请主动通过宿主提问卡工具（首项置顶标注 "(Recommended)"）或正文编号方案（首项标注 "（推荐）"）询问用户应采用「全局替代（并同步外部规则文件）」「分场景共存（COEXIST 补齐 context）」还是「仅本次会话临时生效」。`
        : undefined;

    const written = writeNoteAtomic(this.config, finalRelPath, finalMeta, finalBody);
    upsertSingleNoteInDb(this.database, written, existingRow?.id);
    this.queueNoteEmbedding(written.meta.id, written.meta.visibility);
    this.refreshHotIndex();
    this.recordHistoryRevision({
      noteId: written.meta.id,
      relPath: written.relPath,
      title: written.meta.title,
      action: action === 'created' ? 'create' : action === 'appended' ? 'append' : 'update',
      message: `memory(${action}): ${written.meta.title}`,
      sourceAgent: written.meta.source_agent,
      beforeContent: beforeRaw,
      afterContent: written.raw,
      visibility: written.meta.visibility,
    });
    const snap = this.captureGitSnapshot(
      `memory(${action}): ${written.meta.title} [${written.meta.source_agent}]`,
    );

    return {
      action,
      id: written.meta.id,
      uri: this.toUri(written.relPath),
      relPath: written.relPath,
      title: written.meta.title,
      similarNotes,
      ...(potentialConflictHint ? { potentialConflictHint } : {}),
      hotIndexSynced: true,
      ...snap,
    };
  }

  private moveToArchiveFolder(params: {
    relPath: string;
    noteId: string;
    nextStatus: MemoryFrontmatter['status'];
    sourceAgent?: string;
    now: string;
  }) {
    const parsed = readParsedNote(this.config.vaultPath, params.relPath);
    if (!parsed) {
      throw new Error(`Memory file missing on disk: ${params.relPath}`);
    }
    let archiveRelPath = parsed.relPath.toLowerCase().startsWith('90-archive/')
      ? parsed.relPath
      : `90-Archive/${parsed.relPath}`;
    if (
      archiveRelPath.toLowerCase() !== parsed.relPath.toLowerCase() &&
      fs.existsSync(path.join(this.config.vaultPath, archiveRelPath))
    ) {
      const ext = path.extname(archiveRelPath);
      const base = archiveRelPath.slice(0, -ext.length);
      archiveRelPath = `${base}-${Date.now().toString(36)}${ext}`;
    }

    const nextMeta: MemoryFrontmatter = {
      ...parsed.meta,
      status: params.nextStatus,
      pinned: false,
      updated: params.now,
      ...(params.sourceAgent ? { source_agent: params.sourceAgent } : {}),
    };
    const moved = moveNoteAtomic(this.config, parsed.relPath, archiveRelPath, nextMeta, parsed.body);
    upsertSingleNoteInDb(this.database, moved, params.noteId);
    return moved;
  }

  updateMemory(
    input: UpdateMemoryInput,
    options?: { includePrivate?: boolean },
  ): {
    id: string;
    uri: string;
    relPath: string;
    title: string;
    status: MemoryFrontmatter['status'];
    validUntil?: string;
    supersededBy?: string;
    gitSnapshot?: string;
    gitSnapshotQueued?: boolean;
  } {
    this.ensureSynced(false);
    const includePrivate = Boolean(options?.includePrivate);
    const row = this.resolveTargetNoteRow(input.target);
    if (!row) {
      throw new Error(`Memory not found: ${input.target}`);
    }
    if (!includePrivate && row.visibility === 'private') {
      throw new Error(`Refusing to update private memory: ${input.target}`);
    }
    const parsed = readParsedNote(this.config.vaultPath, row.rel_path);
    if (!parsed) {
      throw new Error(`Memory file missing on disk: ${row.rel_path}`);
    }
    if (input.expectedContentHash && parsed.contentHash !== input.expectedContentHash) {
      throw new MemoryConflictError(parsed.relPath, input.expectedContentHash, parsed.contentHash);
    }

    const now = formatLocalIsoTimestamp();
    const nextMeta: MemoryFrontmatter = { ...parsed.meta };
    let nextBody = parsed.body;

    const hasSurgicalOp =
      input.appendContent !== undefined ||
      input.findText !== undefined ||
      input.sectionHeading !== undefined;
    if (input.content !== undefined && hasSurgicalOp) {
      throw new Error(
        'Cannot combine full `content` replacement with surgical edit parameters (`appendContent`, `findText`, `sectionHeading`).',
      );
    }

    if (input.title !== undefined) nextMeta.title = input.title.trim();

    if (input.content !== undefined) {
      const candidateBody = input.content.trim().startsWith('#')
        ? `${input.content.trim()}\n`
        : `# ${nextMeta.title}\n\n${input.content.trim()}\n`;
      const prevLen = parsed.body.trim().length;
      const nextLen = candidateBody.trim().length;
      const isProtectedEvergreen =
        parsed.relPath.toLowerCase().startsWith('10-profile/') ||
        parsed.meta.pinned === true ||
        prevLen >= 300;
      if (
        isProtectedEvergreen &&
        prevLen > 0 &&
        nextLen < prevLen * 0.5 &&
        !(input.expectedContentHash && input.allowShrink === true)
      ) {
        throw new MemoryShrinkGuardError(parsed.relPath, prevLen, nextLen);
      }
      nextBody = candidateBody;
    } else if (hasSurgicalOp) {
      if (input.findText !== undefined) {
        if (input.replaceText === undefined) {
          throw new Error('`replaceText` is required when `findText` is provided');
        }
        const expectedCount =
          typeof input.expectedReplacements === 'number' && input.expectedReplacements >= 1
            ? Math.floor(input.expectedReplacements)
            : 1;
        const needle = input.findText;
        if (!needle) {
          throw new Error('`findText` must be non-empty');
        }
        const parts = nextBody.split(needle);
        const matchCount = parts.length - 1;
        if (matchCount !== expectedCount) {
          throw new Error(
            `find_text matched ${matchCount} time(s) in "${parsed.relPath}", expected ${expectedCount}. Read the note or provide a more specific find_text.`,
          );
        }
        nextBody = parts.join(input.replaceText);
      }
      if (input.sectionHeading !== undefined) {
        if (input.sectionContent === undefined) {
          throw new Error('`sectionContent` is required when `sectionHeading` is provided');
        }
        const targetHeading = input.sectionHeading.replace(/^#+\s*/, '').trim();
        if (!targetHeading) {
          throw new Error('`sectionHeading` must be non-empty');
        }
        const lines = nextBody.replace(/\r\n/g, '\n').split('\n');
        let startIdx = -1;
        let headingLevel = 2;
        for (let i = 0; i < lines.length; i++) {
          const m = /^(#{2,4})\s+(.+?)\s*$/.exec(lines[i]!);
          if (m && m[2]!.trim().toLowerCase() === targetHeading.toLowerCase()) {
            startIdx = i;
            headingLevel = m[1]!.length;
            break;
          }
        }
        const cleanSectionBody = input.sectionContent.trim();
        if (startIdx !== -1) {
          let endIdx = lines.length;
          for (let i = startIdx + 1; i < lines.length; i++) {
            const m = /^(#{1,4})\s+/.exec(lines[i]!);
            if (m && m[1]!.length <= headingLevel) {
              endIdx = i;
              break;
            }
          }
          const before = lines.slice(0, startIdx + 1);
          const after = lines.slice(endIdx);
          const rebuilt = [
            ...before,
            ...(cleanSectionBody ? [cleanSectionBody] : []),
            ...(after.length > 0 ? ['', ...after] : []),
          ];
          nextBody = `${rebuilt.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
        } else {
          nextBody = `${nextBody.trimEnd()}\n\n## ${targetHeading}\n${cleanSectionBody}\n`;
        }
      }
      if (input.appendContent !== undefined && input.appendContent.trim().length > 0) {
        nextBody = appendStructuredMemoryBody(nextBody, { content: input.appendContent.trim() });
      }
    }

    if (input.summary !== undefined) {
      nextMeta.summary = normalizeSummaryHook(input.summary, nextMeta.title);
    } else if (input.content !== undefined) {
      nextMeta.summary = deriveSummary(nextBody, nextMeta.title);
    }
    if (input.context !== undefined) {
      const cleanCtx = input.context.trim();
      if (cleanCtx) nextMeta.context = cleanCtx;
      else delete nextMeta.context;
    }
    if (input.consolidationCount !== undefined) {
      nextMeta.consolidation_count = Math.max(0, Math.floor(input.consolidationCount));
    }
    if (input.tags !== undefined) {
      nextMeta.tags = [...new Set(input.tags.map((t) => t.toLowerCase().replace(/^#/, '')))];
    }
    if (input.workspacePaths !== undefined) {
      const cleanWorkspaces = cleanUniquePaths(input.workspacePaths);
      if (cleanWorkspaces.length > 0) nextMeta.workspace_paths = cleanWorkspaces;
      else delete nextMeta.workspace_paths;
    }
    if (input.anchors !== undefined) {
      const cleanAnchors = cleanUniquePaths(input.anchors);
      if (cleanAnchors.length > 0) nextMeta.anchors = cleanAnchors;
      else delete nextMeta.anchors;
    }
    if (input.domain !== undefined) nextMeta.domain = input.domain;
    if (input.project !== undefined) {
      const cleanProject = input.project.trim();
      if (cleanProject) nextMeta.project = cleanProject;
    }
    if (input.visibility !== undefined) nextMeta.visibility = input.visibility;
    if (input.pinned !== undefined) nextMeta.pinned = input.pinned;
    if (input.confidence !== undefined) nextMeta.confidence = input.confidence;
    if (input.status !== undefined) nextMeta.status = input.status;
    if (input.verified) nextMeta.verified_at = now;

    // Bi-temporal non-destructive invalidation (Zep / Graphiti style)
    const updateLinkResolver = this.buildObsidianLinkResolver(
      includePrivate && nextMeta.visibility === 'private',
    );
    if (nextMeta.relations && nextMeta.relations.length > 0) {
      nextMeta.relations = this.canonicalizeRelationsList(nextMeta.relations, updateLinkResolver);
    }
    if (input.supersededBy) {
      const targetRow = this.resolveTargetNoteRow(input.supersededBy);
      if (targetRow && !includePrivate && targetRow.visibility === 'private') {
        throw new Error(
          `Refusing to reference private memory as superseded_by: ${input.supersededBy}`,
        );
      }
      const formattedSuperseded = targetRow
        ? updateLinkResolver.resolveRow(targetRow)
        : { target: normalizeWikilinkTarget(input.supersededBy) };
      nextMeta.status = 'superseded';
      nextMeta.superseded_by = formattedSuperseded.target;
      if (formattedSuperseded.alias) {
        nextMeta.superseded_by_alias = formattedSuperseded.alias;
      } else {
        delete nextMeta.superseded_by_alias;
      }
      nextMeta.valid_until = input.validUntil ?? now;
      nextMeta.pinned = false;
    } else if (input.validUntil) {
      nextMeta.valid_until = input.validUntil;
    }

    nextBody = canonicalizeMarkdownWikilinks(nextBody, updateLinkResolver.resolve);
    if (input.sourceAgent) nextMeta.source_agent = input.sourceAgent;
    nextMeta.updated = now;

    // When a note is superseded, immediately move it out of active folders into 90-Archive/
    // so Obsidian active views stay clean while preserving full bi-temporal history (asOf lookup).
    let written;
    if (input.supersededBy && !parsed.relPath.toLowerCase().startsWith('90-archive/')) {
      let archiveRelPath = `90-Archive/${parsed.relPath}`;
      if (fs.existsSync(path.join(this.config.vaultPath, archiveRelPath))) {
        const ext = path.extname(archiveRelPath);
        const base = archiveRelPath.slice(0, -ext.length);
        archiveRelPath = `${base}-${Date.now().toString(36)}${ext}`;
      }
      written = moveNoteAtomic(this.config, parsed.relPath, archiveRelPath, nextMeta, nextBody);
      upsertSingleNoteInDb(this.database, written, parsed.meta.id);
      deleteEmbeddingsForNote(this.database, written.meta.id);
    } else {
      written = writeNoteAtomic(this.config, parsed.relPath, nextMeta, nextBody);
      upsertSingleNoteInDb(this.database, written, parsed.meta.id);
      this.queueNoteEmbedding(written.meta.id, written.meta.visibility);
    }
    this.refreshHotIndex();
    this.recordHistoryRevision({
      noteId: written.meta.id,
      relPath: written.relPath,
      title: written.meta.title,
      action: input.supersededBy ? 'supersede' : 'update',
      message: input.supersededBy
        ? `memory(supersede): ${written.meta.title} -> ${written.meta.superseded_by ?? ''}`
        : `memory(update): ${written.meta.title} -> ${written.meta.status}`,
      sourceAgent: written.meta.source_agent,
      beforeContent: parsed.raw,
      afterContent: written.raw,
      visibility: written.meta.visibility,
    });
    const snap = this.captureGitSnapshot(
      `memory(update): ${written.meta.title} -> ${written.meta.status}`,
    );

    return {
      id: written.meta.id,
      uri: this.toUri(written.relPath),
      relPath: written.relPath,
      title: written.meta.title,
      status: written.meta.status,
      ...(written.meta.valid_until ? { validUntil: written.meta.valid_until } : {}),
      ...(written.meta.superseded_by ? { supersededBy: written.meta.superseded_by } : {}),
      ...snap,
    };
  }

  /**
   * Anti-recursive-drift atomic observation patcher for Auto-Dream 2.1 L2:
   * patches specific observation bullets, exact relative-date lines, or context scope
   * without rewriting surrounding narrative prose.
   */
  patchMemoryObservations(input: PatchMemoryObservationsInput): {
    id: string;
    uri: string;
    relPath: string;
    title: string;
    changed: boolean;
    changes: string[];
    consolidationCount: number;
  } {
    this.ensureSynced(false);
    const row = this.resolveTargetNoteRow(input.target);
    if (!row) {
      throw new Error(`Memory not found: ${input.target}`);
    }
    if (row.visibility === 'private') {
      throw new Error(`Refusing to auto-patch private memory: ${input.target}`);
    }
    const parsed = readParsedNote(this.config.vaultPath, row.rel_path);
    if (!parsed) {
      throw new Error(`Memory file missing on disk: ${row.rel_path}`);
    }
    if (input.expectedContentHash && parsed.contentHash !== input.expectedContentHash) {
      throw new MemoryConflictError(parsed.relPath, input.expectedContentHash, parsed.contentHash);
    }

    const patched = patchMarkdownObservations(parsed.body, {
      addObservations: input.addObservations,
      removeObservationSubstrings: input.removeObservationSubstrings,
      replaceLines: input.replaceLines,
    });

    const nextMeta: MemoryFrontmatter = { ...parsed.meta };
    const changes = [...patched.changes];
    let metaChanged = false;

    if (input.context !== undefined) {
      const cleanCtx = input.context.trim();
      if (cleanCtx && cleanCtx !== nextMeta.context) {
        nextMeta.context = cleanCtx;
        metaChanged = true;
        changes.push(`context="${cleanCtx}"`);
      }
    }
    if (input.summary !== undefined && input.summary.trim() && input.summary.trim() !== nextMeta.summary) {
      nextMeta.summary = input.summary.trim();
      metaChanged = true;
      changes.push('updated summary');
    }
    if (input.tags && input.tags.length > 0) {
      const merged = [
        ...new Set([...nextMeta.tags, ...input.tags.map((t) => t.toLowerCase().replace(/^#/, ''))]),
      ];
      if (merged.length !== nextMeta.tags.length) {
        nextMeta.tags = merged;
        metaChanged = true;
        changes.push('merged tags');
      }
    }

    const changed = patched.changed || metaChanged;
    if (!changed) {
      return {
        id: parsed.meta.id,
        uri: this.toUri(parsed.relPath),
        relPath: parsed.relPath,
        title: parsed.meta.title,
        changed: false,
        changes: [],
        consolidationCount: parsed.meta.consolidation_count ?? 0,
      };
    }

    const now = formatLocalIsoTimestamp();
    if (input.incrementConsolidation !== false) {
      nextMeta.consolidation_count = (parsed.meta.consolidation_count ?? 0) + 1;
    }
    if (input.verified) {
      nextMeta.verified_at = now;
    }
    if (input.sourceAgent) {
      nextMeta.source_agent = input.sourceAgent;
    }
    nextMeta.updated = now;

    const patchLinkResolver = this.buildObsidianLinkResolver(false);
    const canonicalPatchedBody = canonicalizeMarkdownWikilinks(
      patched.body,
      patchLinkResolver.resolve,
    );
    if (nextMeta.relations && nextMeta.relations.length > 0) {
      nextMeta.relations = this.canonicalizeRelationsList(nextMeta.relations, patchLinkResolver);
    }
    const written = writeNoteAtomic(this.config, parsed.relPath, nextMeta, canonicalPatchedBody);
    upsertSingleNoteInDb(this.database, written, parsed.meta.id);
    this.queueNoteEmbedding(written.meta.id, written.meta.visibility);
    this.refreshHotIndex();
    this.recordHistoryRevision({
      noteId: written.meta.id,
      relPath: written.relPath,
      title: written.meta.title,
      action: 'patch',
      message: `dream(patch): ${written.meta.title} (${changes.join(', ')})`,
      sourceAgent: written.meta.source_agent,
      beforeContent: parsed.raw,
      afterContent: written.raw,
      visibility: written.meta.visibility,
    });
    this.captureGitSnapshot(`dream(patch): ${written.meta.title}`);

    return {
      id: written.meta.id,
      uri: this.toUri(written.relPath),
      relPath: written.relPath,
      title: written.meta.title,
      changed: true,
      changes,
      consolidationCount: written.meta.consolidation_count ?? 0,
    };
  }

  /**
   * True deduplication for synonymous duplicates (`MERGE`):
   * atomically merges loser's unique tags, anchors, workspace_paths, relations, and observations
   * into winner (with private guard + CAS optimistic locking), writes winner FIRST,
   * and ONLY after winner is safely persisted archives (when `archiveLoser: true`, e.g. automated Dream)
   * or deletes the redundant loser file (backed by history/Git).
   */
  mergeMemories(
    input: MergeMemoriesInput & { archiveLoser?: boolean },
  ): MergeMemoriesResult & { archivedLoserRelPath?: string } {
    this.ensureSynced(false);
    const winnerRow = this.resolveTargetNoteRow(input.winner);
    if (!winnerRow) throw new Error(`Winner memory not found: ${input.winner}`);
    const loserRow = this.resolveTargetNoteRow(input.loser);
    if (!loserRow) throw new Error(`Loser memory not found: ${input.loser}`);
    if (winnerRow.id === loserRow.id) {
      throw new Error(`Cannot merge a memory into itself: ${winnerRow.title}`);
    }
    if (!input.includePrivate && (winnerRow.visibility === 'private' || loserRow.visibility === 'private')) {
      throw new Error('Refusing to merge private memory via MCP/Dream');
    }

    const parsedWinner = readParsedNote(this.config.vaultPath, winnerRow.rel_path);
    if (!parsedWinner) throw new Error(`Winner file missing on disk: ${winnerRow.rel_path}`);
    const parsedLoser = readParsedNote(this.config.vaultPath, loserRow.rel_path);
    if (!parsedLoser) throw new Error(`Loser file missing on disk: ${loserRow.rel_path}`);

    if (input.expectedWinnerHash && parsedWinner.contentHash !== input.expectedWinnerHash) {
      throw new MemoryConflictError(
        parsedWinner.relPath,
        input.expectedWinnerHash,
        parsedWinner.contentHash,
      );
    }
    if (input.expectedLoserHash && parsedLoser.contentHash !== input.expectedLoserHash) {
      throw new MemoryConflictError(
        parsedLoser.relPath,
        input.expectedLoserHash,
        parsedLoser.contentHash,
      );
    }

    // Carry over explicit addObservations AND preserve any structured observations on loser not already covered
    const loserObservations: StructuredObservationInput[] = parsedLoser.observations.map((o) => ({
      category: o.category,
      text: o.text,
      ...(o.tags.length > 0 ? { tags: o.tags } : {}),
    }));
    const obsToMerge: StructuredObservationInput[] = [];
    const seenObsTexts: string[] = [];
    for (const obs of [...(input.addObservations ?? []), ...loserObservations]) {
      const normText = obs.text.trim().toLowerCase();
      if (!normText) continue;
      const alreadyCovered = seenObsTexts.some(
        (existing) =>
          existing === normText ||
          (normText.length >= 6 && existing.includes(normText)) ||
          (existing.length >= 6 && normText.includes(existing)),
      );
      if (!alreadyCovered) {
        seenObsTexts.push(normText);
        obsToMerge.push(obs);
      }
    }

    const patched = patchMarkdownObservations(parsedWinner.body, {
      addObservations: obsToMerge,
    });
    const changesApplied = [...patched.changes];

    const mergedTags = [...new Set([...parsedWinner.meta.tags, ...parsedLoser.meta.tags])];
    if (mergedTags.length > parsedWinner.meta.tags.length) changesApplied.push('merged tags');

    const mergedAnchors = [
      ...new Set([...(parsedWinner.meta.anchors ?? []), ...(parsedLoser.meta.anchors ?? [])]),
    ];
    if (mergedAnchors.length > (parsedWinner.meta.anchors?.length ?? 0)) {
      changesApplied.push('merged anchors');
    }

    const mergedWorkspaces = [
      ...new Set([
        ...(parsedWinner.meta.workspace_paths ?? []),
        ...(parsedLoser.meta.workspace_paths ?? []),
      ]),
    ];

    const mergeLinkResolver = this.buildObsidianLinkResolver(
      parsedWinner.meta.visibility === 'private',
    );
    const excludedTargets = new Set<string>([
      parsedLoser.meta.title.toLowerCase(),
      parsedWinner.meta.title.toLowerCase(),
      parsedLoser.meta.id.toLowerCase(),
      parsedWinner.meta.id.toLowerCase(),
      toForwardSlash(parsedLoser.relPath).replace(/\.md$/i, '').toLowerCase(),
      toForwardSlash(parsedWinner.relPath).replace(/\.md$/i, '').toLowerCase(),
    ]);
    const mergedRelations = this.canonicalizeRelationsList(
      [...(parsedWinner.meta.relations ?? []), ...(parsedLoser.meta.relations ?? [])],
      mergeLinkResolver,
    ).filter((r) => !excludedTargets.has(r.target.toLowerCase()));
    if (mergedRelations.length > (parsedWinner.meta.relations?.length ?? 0)) {
      changesApplied.push('merged relations');
    }

    const now = formatLocalIsoTimestamp();
    const nextWinnerMeta: MemoryFrontmatter = {
      ...parsedWinner.meta,
      ...(mergedWorkspaces.length > 0 ? { workspace_paths: mergedWorkspaces } : {}),
      ...(input.summary?.trim()
        ? { summary: normalizeSummaryHook(input.summary, parsedWinner.meta.title) }
        : {}),
      tags: mergedTags,
      ...(mergedAnchors.length > 0 ? { anchors: mergedAnchors } : {}),
      ...(mergedRelations.length > 0 ? { relations: mergedRelations } : {}),
      consolidation_count: (parsedWinner.meta.consolidation_count ?? 0) + 1,
      ...(input.sourceAgent ? { source_agent: input.sourceAgent } : {}),
      updated: now,
      verified_at: now,
    };

    const canonicalMergedBody = canonicalizeMarkdownWikilinks(
      patched.body,
      mergeLinkResolver.resolve,
    );

    // Step 1: Atomically persist winner FIRST (never remove/archive loser if winner write fails!)
    const writtenWinner = writeNoteAtomic(
      this.config,
      parsedWinner.relPath,
      nextWinnerMeta,
      canonicalMergedBody,
    );
    upsertSingleNoteInDb(this.database, writtenWinner, parsedWinner.meta.id);
    this.queueNoteEmbedding(writtenWinner.meta.id, writtenWinner.meta.visibility);

    // Step 2: Archive (automated Dream) or delete (manual dedup) redundant loser file & clear embeddings
    let archivedLoserRelPath: string | undefined;
    let loserAfterContent: string | null = null;
    if (input.archiveLoser) {
      const archivedLoser = this.moveToArchiveFolder({
        relPath: parsedLoser.relPath,
        noteId: parsedLoser.meta.id,
        nextStatus: 'archived',
        sourceAgent: input.sourceAgent,
        now,
      });
      archivedLoserRelPath = archivedLoser.relPath;
      loserAfterContent = archivedLoser.raw;
      deleteEmbeddingsForNote(this.database, parsedLoser.meta.id);
    } else {
      deleteNoteFile(this.config, parsedLoser.relPath);
      removeSingleNoteInDb(this.database, parsedLoser.meta.id);
      deleteEmbeddingsForNote(this.database, parsedLoser.meta.id);
    }

    this.refreshHotIndex();
    this.recordHistoryRevision({
      noteId: writtenWinner.meta.id,
      relPath: writtenWinner.relPath,
      title: writtenWinner.meta.title,
      action: 'merge_winner',
      message: `memory(merge): 合并「${parsedLoser.meta.title}」至「${writtenWinner.meta.title}」`,
      sourceAgent: writtenWinner.meta.source_agent,
      beforeContent: parsedWinner.raw,
      afterContent: writtenWinner.raw,
      visibility: writtenWinner.meta.visibility,
    });
    this.recordHistoryRevision({
      noteId: parsedLoser.meta.id,
      relPath: archivedLoserRelPath ?? parsedLoser.relPath,
      title: parsedLoser.meta.title,
      action: 'merge_loser',
      message: archivedLoserRelPath
        ? `memory(merge-archived): 已并入「${writtenWinner.meta.title}」并归档至 ${archivedLoserRelPath}`
        : `memory(merge-removed): 已并入「${writtenWinner.meta.title}」并移除冗余副本`,
      sourceAgent: input.sourceAgent ?? 'agent',
      beforeContent: parsedLoser.raw,
      afterContent: loserAfterContent,
      visibility: parsedLoser.meta.visibility,
    });
    const snap = this.captureGitSnapshot(
      `memory(merge): ${parsedLoser.meta.title} -> ${writtenWinner.meta.title}`,
    );

    return {
      action: 'merged',
      winnerId: writtenWinner.meta.id,
      winnerUri: this.toUri(writtenWinner.relPath),
      winnerRelPath: writtenWinner.relPath,
      winnerTitle: writtenWinner.meta.title,
      removedLoserId: parsedLoser.meta.id,
      removedLoserRelPath: parsedLoser.relPath,
      removedLoserTitle: parsedLoser.meta.title,
      ...(archivedLoserRelPath ? { archivedLoserRelPath } : {}),
      changesApplied,
      consolidationCount: writtenWinner.meta.consolidation_count ?? 1,
      hotIndexSynced: true,
      ...snap,
    };
  }

  deleteMemory(input: DeleteMemoryInput): DeleteMemoryResult {
    this.ensureSynced(false);
    const row = this.resolveTargetNoteRow(input.target);
    if (!row) {
      throw new Error(`Memory not found: ${input.target}`);
    }
    if (!input.includePrivate && row.visibility === 'private') {
      throw new Error(`Refusing to delete private memory via MCP: ${input.target}`);
    }

    const mode = input.mode ?? 'permanent';
    const now = formatLocalIsoTimestamp();
    const reasonSuffix = input.reason ? ` - ${input.reason}` : '';
    const beforeDeleteRaw = readParsedNote(this.config.vaultPath, row.rel_path)?.raw ?? null;

    if (mode === 'archive') {
      const moved = this.moveToArchiveFolder({
        relPath: row.rel_path,
        noteId: row.id,
        nextStatus: 'archived',
        sourceAgent: input.sourceAgent,
        now,
      });
      deleteEmbeddingsForNote(this.database, row.id);
      this.refreshHotIndex();
      this.recordHistoryRevision({
        noteId: moved.meta.id,
        relPath: moved.relPath,
        title: moved.meta.title,
        action: 'archive',
        message: `memory(archive): ${moved.meta.title}${reasonSuffix}`,
        sourceAgent: input.sourceAgent ?? moved.meta.source_agent,
        beforeContent: beforeDeleteRaw,
        afterContent: moved.raw,
        visibility: moved.meta.visibility,
      });
      const snap = this.captureGitSnapshot(`memory(archive): ${moved.meta.title}${reasonSuffix}`);
      return {
        action: 'archived',
        id: moved.meta.id,
        uri: this.toUri(moved.relPath),
        relPath: row.rel_path,
        archivedRelPath: moved.relPath,
        title: moved.meta.title,
        hotIndexSynced: true,
        ...snap,
      };
    }

    deleteNoteFile(this.config, row.rel_path);
    removeSingleNoteInDb(this.database, row.id);
    deleteEmbeddingsForNote(this.database, row.id);
    this.refreshHotIndex();
    this.recordHistoryRevision({
      noteId: row.id,
      relPath: row.rel_path,
      title: row.title,
      action: 'delete',
      message: `memory(delete): ${row.title}${reasonSuffix}`,
      sourceAgent: input.sourceAgent ?? row.source_agent,
      beforeContent: beforeDeleteRaw,
      afterContent: null,
      visibility: row.visibility,
    });
    const snap = this.captureGitSnapshot(`memory(delete): ${row.title}${reasonSuffix}`);
    return {
      action: 'deleted',
      id: row.id,
      uri: this.toUri(row.rel_path),
      relPath: row.rel_path,
      title: row.title,
      hotIndexSynced: true,
      ...snap,
    };
  }

  linkMemories(
    params: {
      from: string;
      to: string;
      relationType: RelationType;
      action?: 'add' | 'remove';
      sourceAgent?: string;
      includePrivate?: boolean;
    },
    options?: { includePrivate?: boolean },
  ): {
    fromId: string;
    fromTitle: string;
    toTarget: string;
    toResolvedId: string | null;
    relationType: RelationType;
    action: 'add' | 'remove';
  } {
    this.ensureSynced(false);
    const includePrivate = Boolean(options?.includePrivate ?? params.includePrivate);
    const fromRow = this.resolveTargetNoteRow(params.from);
    if (!fromRow) throw new Error(`Source memory not found: ${params.from}`);
    if (!includePrivate && fromRow.visibility === 'private') {
      throw new Error(`Refusing to link private memory: ${params.from}`);
    }
    const parsedFrom = readParsedNote(this.config.vaultPath, fromRow.rel_path);
    if (!parsedFrom) throw new Error(`Source file missing: ${fromRow.rel_path}`);

    const toRow = this.resolveTargetNoteRow(params.to);
    if (toRow && !includePrivate && toRow.visibility === 'private') {
      throw new Error(`Refusing to link to private memory: ${params.to}`);
    }
    const linkResolver = this.buildObsidianLinkResolver(
      includePrivate && parsedFrom.meta.visibility === 'private',
    );
    const canonicalTo = toRow
      ? linkResolver.resolveRow(toRow)
      : { target: normalizeWikilinkTarget(params.to) };
    const toTargetLabel = toRow ? toRow.title : canonicalTo.target;
    const relType = normalizeRelationType(params.relationType);
    const action = params.action ?? 'add';

    const existingRels = this.canonicalizeRelationsList(
      parsedFrom.meta.relations ?? [],
      linkResolver,
    );
    const matchTargets = new Set<string>([
      canonicalTo.target.toLowerCase(),
      toTargetLabel.toLowerCase(),
      normalizeWikilinkTarget(params.to).toLowerCase(),
    ]);
    let nextRels: MemoryRelation[];
    if (action === 'remove') {
      nextRels = existingRels.filter(
        (r) => !(r.type === relType && matchTargets.has(r.target.toLowerCase())),
      );
    } else {
      const exists = existingRels.some(
        (r) => r.type === relType && matchTargets.has(r.target.toLowerCase()),
      );
      nextRels = exists
        ? existingRels
        : [
            ...existingRels,
            {
              type: relType,
              target: canonicalTo.target,
              ...(canonicalTo.alias ? { alias: canonicalTo.alias } : {}),
            },
          ];
    }

    const nextMeta: MemoryFrontmatter = {
      ...parsedFrom.meta,
      relations: nextRels,
      updated: formatLocalIsoTimestamp(),
    };
    const nextBody = syncRelationsSection(
      canonicalizeMarkdownWikilinks(parsedFrom.body, linkResolver.resolve),
      nextRels,
    );
    const written = writeNoteAtomic(this.config, parsedFrom.relPath, nextMeta, nextBody);
    upsertSingleNoteInDb(this.database, written, parsedFrom.meta.id);
    this.refreshHotIndex();
    this.recordHistoryRevision({
      noteId: parsedFrom.meta.id,
      relPath: parsedFrom.relPath,
      title: parsedFrom.meta.title,
      action: 'link',
      message: `memory(link): ${parsedFrom.meta.title} --${relType}--> ${toTargetLabel}`,
      sourceAgent: params.sourceAgent ?? parsedFrom.meta.source_agent,
      beforeContent: parsedFrom.raw,
      afterContent: written.raw,
      visibility: parsedFrom.meta.visibility,
    });
    this.captureGitSnapshot(`memory(link): ${parsedFrom.meta.title} -> ${toTargetLabel}`);

    return {
      fromId: parsedFrom.meta.id,
      fromTitle: parsedFrom.meta.title,
      toTarget: toTargetLabel,
      toResolvedId: toRow?.id ?? null,
      relationType: relType,
      action,
    };
  }

  inspectGraph(params?: {
    center?: string;
    depth?: number;
    domain?: MemoryDomain;
    limit?: number;
    includePrivate?: boolean;
  }): GraphNeighborhood {
    this.ensureSynced(false);
    const db = this.database.db;
    const includePrivate = Boolean(params?.includePrivate);
    const limit = Math.max(1, Math.min(80, params?.limit ?? 25));
    const maxDepth = Math.max(1, Math.min(3, params?.depth ?? 2));

    const allNotes = db
      .prepare(`
        SELECT id, rel_path, title, domain, type, visibility, status
        FROM notes
        WHERE status != 'archived' AND (? = 1 OR visibility != 'private')
      `)
      .all(includePrivate ? 1 : 0) as unknown as {
      id: string;
      rel_path: string;
      title: string;
      domain: MemoryDomain;
      type: MemoryType;
      visibility: MemoryFrontmatter['visibility'];
      status: MemoryFrontmatter['status'];
    }[];

    const noteMap = new Map(allNotes.map((n) => [n.id, n]));
    const domainCounts: Record<string, number> = {};
    for (const n of allNotes) {
      domainCounts[n.domain] = (domainCounts[n.domain] ?? 0) + 1;
    }

    const allEdges = db
      .prepare('SELECT src_id, dst_id, dst_raw, relation_type, is_typed FROM edges')
      .all() as unknown as {
      src_id: string;
      dst_id: string | null;
      dst_raw: string;
      relation_type: RelationType;
      is_typed: number;
    }[];

    const visibleEdges = allEdges.filter(
      (e) => noteMap.has(e.src_id) && (e.dst_id === null || noteMap.has(e.dst_id)),
    );

    const degreeMap = new Map<string, number>();
    for (const e of visibleEdges) {
      degreeMap.set(e.src_id, (degreeMap.get(e.src_id) ?? 0) + 1);
      if (e.dst_id) degreeMap.set(e.dst_id, (degreeMap.get(e.dst_id) ?? 0) + 1);
    }

    if (params?.center) {
      const centerRow = this.resolveTargetNoteRow(params.center);
      if (!centerRow || !noteMap.has(centerRow.id)) {
        throw new Error(`Graph center not found: ${params.center}`);
      }
      const hopMap = new Map<string, number>([[centerRow.id, 0]]);
      let frontier = new Set<string>([centerRow.id]);

      for (let hop = 1; hop <= maxDepth; hop++) {
        const next = new Set<string>();
        for (const e of visibleEdges) {
          if (e.dst_id && frontier.has(e.src_id) && !hopMap.has(e.dst_id)) {
            hopMap.set(e.dst_id, hop);
            next.add(e.dst_id);
          }
          if (e.dst_id && frontier.has(e.dst_id) && !hopMap.has(e.src_id)) {
            hopMap.set(e.src_id, hop);
            next.add(e.src_id);
          }
        }
        frontier = next;
        if (frontier.size === 0 || hopMap.size >= limit) break;
      }

      const selectedIds = new Set([...hopMap.keys()].slice(0, limit));
      const nodes = [...selectedIds]
        .map((id) => {
          const n = noteMap.get(id)!;
          return {
            id: n.id,
            uri: this.toUri(n.rel_path),
            title: n.title,
            domain: n.domain,
            type: n.type,
            relPath: n.rel_path,
            degree: degreeMap.get(n.id) ?? 0,
            hop: hopMap.get(id) ?? 0,
          };
        })
        .sort((a, b) => a.hop - b.hop || b.degree - a.degree);

      const edges = visibleEdges
        .filter((e) => selectedIds.has(e.src_id) && (e.dst_id === null || selectedIds.has(e.dst_id)))
        .map((e) => ({
          fromId: e.src_id,
          fromTitle: noteMap.get(e.src_id)?.title ?? e.src_id,
          toId: e.dst_id,
          toTitle: (e.dst_id ? noteMap.get(e.dst_id)?.title : undefined) ?? e.dst_raw,
          relationType: e.relation_type,
          isTyped: e.is_typed === 1,
        }));

      const c = noteMap.get(centerRow.id)!;
      return {
        center: {
          id: c.id,
          uri: this.toUri(c.rel_path),
          title: c.title,
          domain: c.domain,
          type: c.type,
          relPath: c.rel_path,
        },
        nodes,
        edges,
        domainCounts,
      };
    }

    // Overview mode: top hub nodes (optionally filtered by domain)
    const filteredNotes = params?.domain
      ? allNotes.filter((n) => n.domain === params.domain)
      : allNotes;

    const topNodes = filteredNotes
      .map((n) => ({
        id: n.id,
        uri: this.toUri(n.rel_path),
        title: n.title,
        domain: n.domain,
        type: n.type,
        relPath: n.rel_path,
        degree: degreeMap.get(n.id) ?? 0,
        hop: 0,
      }))
      .sort((a, b) => b.degree - a.degree || a.title.localeCompare(b.title))
      .slice(0, limit);

    const topIds = new Set(topNodes.map((n) => n.id));
    const edges = visibleEdges
      .filter((e) => topIds.has(e.src_id) && (e.dst_id === null || topIds.has(e.dst_id)))
      .slice(0, 80)
      .map((e) => ({
        fromId: e.src_id,
        fromTitle: noteMap.get(e.src_id)?.title ?? e.src_id,
        toId: e.dst_id,
        toTitle: (e.dst_id ? noteMap.get(e.dst_id)?.title : undefined) ?? e.dst_raw,
        relationType: e.relation_type,
        isTyped: e.is_typed === 1,
      }));

    return {
      nodes: topNodes,
      edges,
      domainCounts,
    };
  }

  appendDailyLog(params: {
    content: string;
    domain?: MemoryDomain;
    tags?: string[];
    sourceAgent?: string;
  }): { relPath: string; uri: string; date: string } {
    this.ensureSynced(false);
    const today = formatLocalDate();
    const now = formatLocalIsoTimestamp();
    const relPath = `00-Inbox/daily/${today}.md`;
    const timeStr = now.slice(11, 16);
    const domainTag = params.domain ? `[${params.domain}] ` : '';
    const extraTags = (params.tags ?? [])
      .map((t) => `#${t.replace(/^#/, '')}`)
      .join(' ');
    const agentBadge = params.sourceAgent ? `*(${params.sourceAgent})*` : '';
    const logLinkResolver = this.buildObsidianLinkResolver(false);
    const canonicalLogContent = canonicalizeMarkdownWikilinks(
      params.content.trim(),
      logLinkResolver.resolve,
    );
    const entryLine = `- ${timeStr} ${domainTag}${canonicalLogContent}${extraTags ? ` ${extraTags}` : ''}${agentBadge ? ` ${agentBadge}` : ''}`;

    const existing = readParsedNote(this.config.vaultPath, relPath);
    if (existing && existing.meta.visibility === 'private') {
      throw new Error(`Refusing to append to private daily log: ${relPath}`);
    }
    let written;
    if (existing) {
      const nextMeta: MemoryFrontmatter = {
        ...existing.meta,
        updated: now,
        tags: [...new Set([...existing.meta.tags, ...(params.tags ?? []).map((t) => t.toLowerCase())])],
      };
      const nextBody = `${existing.body.trimEnd()}\n${entryLine}\n`;
      written = writeNoteAtomic(this.config, relPath, nextMeta, nextBody);
    } else {
      const meta: MemoryFrontmatter = {
        id: `mem_daily_${today.replace(/-/g, '')}`,
        title: `每日流水 ${today}`,
        type: 'episodic',
        domain: params.domain ?? 'work',
        visibility: 'shared',
        status: 'active',
        confidence: 'medium',
        summary: `${today} 会话流水与待整理观察`,
        tags: [...new Set(['daily', 'inbox', ...(params.tags ?? []).map((t) => t.toLowerCase())])],
        valid_from: now,
        source_agent: params.sourceAgent ?? 'agent',
        created: now,
        updated: now,
        verified_at: now,
      };
      const body = `# 每日流水 ${today}\n\n${entryLine}\n`;
      written = writeNoteAtomic(this.config, relPath, meta, body);
    }

    upsertSingleNoteInDb(this.database, written, existing?.meta.id);
    this.recordHistoryRevision({
      noteId: written.meta.id,
      relPath: written.relPath,
      title: written.meta.title,
      action: 'log',
      message: `memory(log): ${relPath}`,
      sourceAgent: params.sourceAgent ?? 'agent',
      beforeContent: existing?.raw ?? null,
      afterContent: written.raw,
      visibility: written.meta.visibility,
    });
    this.captureGitSnapshot(`memory(log): ${relPath}`);
    return { relPath, uri: this.toUri(relPath), date: today };
  }

  checkDreamGate(options?: DreamGateOptions): DreamGateCheckResult {
    const excludeLocalOnly = options?.excludeLocalOnly ?? this.isDreamTargetRemote();
    // Run cheapest time_gate & scan_throttle checks before touching disk
    const fastCheck = evaluateDreamGate(this.config.vaultPath, this.database, {
      ...options,
      excludeLocalOnly,
      recordScanThrottle: false,
    });
    if (
      !fastCheck.eligible &&
      (fastCheck.blockedBy === 'write_quiescence' ||
        fastCheck.blockedBy === 'time_gate' ||
        fastCheck.blockedBy === 'scan_throttle')
    ) {
      return fastCheck;
    }

    // Time/throttle gates passed: sync vault deltas so external Obsidian edits count toward signal_gate
    this.ensureSynced(false);
    return evaluateDreamGate(this.config.vaultPath, this.database, {
      ...options,
      excludeLocalOnly,
    });
  }

  private queryDreamFtsCandidates(
    note: RawDbNote,
    noteMap: Map<string, RawDbNote>,
    options: { sameDomainOnly: boolean; limit: number; excludeLocalOnly?: boolean },
  ): RawDbNote[] {
    const ftsQuery = buildUnicodeFtsQuery(`${note.title} ${note.summary} ${note.body.slice(0, 240)}`);
    if (!ftsQuery) return [];
    const visibilityClause = options.excludeLocalOnly
      ? "n.visibility NOT IN ('private', 'local-only')"
      : "n.visibility != 'private'";
    try {
      const sql = options.sameDomainOnly
        ? `
          SELECT n.id
          FROM notes_fts f
          JOIN notes n ON n.id = f.note_id
          WHERE notes_fts MATCH ? AND n.domain = ? AND n.status = 'active' AND ${visibilityClause} AND n.id != ?
          ORDER BY bm25(notes_fts, 5.0, 3.0, 2.5, 2.0, 1.0) ASC
          LIMIT ?
        `
        : `
          SELECT n.id
          FROM notes_fts f
          JOIN notes n ON n.id = f.note_id
          WHERE notes_fts MATCH ? AND n.status = 'active' AND ${visibilityClause} AND n.id != ?
          ORDER BY bm25(notes_fts, 5.0, 3.0, 2.5, 2.0, 1.0) ASC
          LIMIT ?
        `;
      const rows = (
        options.sameDomainOnly
          ? this.database.db.prepare(sql).all(ftsQuery, note.domain, note.id, options.limit)
          : this.database.db.prepare(sql).all(ftsQuery, note.id, options.limit)
      ) as unknown as { id: string }[];

      const out: RawDbNote[] = [];
      for (const r of rows) {
        const matched = noteMap.get(r.id);
        if (matched) out.push(matched);
      }
      return out;
    } catch {
      return [];
    }
  }

  /**
   * Auto-Dream 2.0: 4-gate eligibility + dead-PID-safe lock & rollback,
   * O(Delta) FTS5 incremental duplicate/orphan detection (scales to 10k+ notes),
   * natural forgetting archival, and hard-quota L2 DreamDeltaBrief.
   */
  dream(options?: {
    applySafe?: boolean;
    autoForget?: boolean;
    respectGate?: boolean;
    externalLockHeld?: boolean;
    clearPending?: boolean;
    scope?: 'incremental' | 'full';
    minHours?: number;
    scanThrottleMinutes?: number;
    minChangedNotes?: number;
    minPendingDaily?: number;
    quiescenceSeconds?: number;
    maxItemsPerCategory?: number;
    staleDaysThreshold?: number;
    dailyExpireDays?: number;
    dormantExpireDays?: number;
    excludeLocalOnly?: boolean;
    nowMs?: number;
  }): DreamReport {
    const startedAt = Date.now();
    const nowMs = options?.nowMs ?? Date.now();
    const applySafe = Boolean(options?.applySafe);
    const autoForget = options?.autoForget ?? applySafe;
    const respectGate = Boolean(options?.respectGate);
    const externalLockHeld = Boolean(options?.externalLockHeld);
    const excludeLocalOnly = options?.excludeLocalOnly ?? this.isDreamTargetRemote();
    const staleThreshold = options?.staleDaysThreshold ?? 30;
    const dailyExpireDays = options?.dailyExpireDays ?? 14;
    const dormantExpireDays = options?.dormantExpireDays ?? 90;
    const maxItems = Math.max(1, Math.min(20, options?.maxItemsPerCategory ?? 5));
    const safeActionsApplied: string[] = [];
    const forgettingApplied: DreamReport['forgettingApplied'] = [];

    let gateResult: DreamGateCheckResult | undefined;
    let lockHandle: ReturnType<typeof acquireDreamLock> = null;

    if (respectGate) {
      gateResult = this.checkDreamGate({
        minHours: options?.minHours,
        scanThrottleMinutes: options?.scanThrottleMinutes,
        minChangedNotes: options?.minChangedNotes,
        minPendingDaily: options?.minPendingDaily,
        quiescenceSeconds: options?.quiescenceSeconds,
        excludeLocalOnly,
        skipLockCheck: externalLockHeld,
        nowMs,
      });

      if (!gateResult.eligible) {
        return {
          generatedAt: formatLocalIsoTimestamp(new Date(nowMs)),
          vaultPath: this.config.vaultPath,
          skipped: true,
          scope: 'incremental',
          durationMs: Date.now() - startedAt,
          ...(gateResult.lastDreamAt
            ? {
                lastDreamAt: gateResult.lastDreamAt,
                daysSinceLastDream: computeStaleDays(gateResult.lastDreamAt, nowMs),
              }
            : {}),
          gate: gateResult,
          stats: {
            totalNotes: 0,
            activeNotes: 0,
            supersededNotes: 0,
            archivedNotes: 0,
            privateNotes: 0,
            totalEdges: 0,
            byDomain: {},
            byType: {},
          },
          inboxDailyPending: [],
          orphanNotes: [],
          brokenLinks: [],
          duplicateCandidates: [],
          staleNotes: [],
          relativeDateWarnings: [],
          forgetCandidates: [],
          forgettingApplied: [],
          deltaBrief: {
            needsSemanticLlm: false,
            scope: 'incremental',
            dirtyNotesScanned: 0,
            workItems: [],
            overflowCounts: { daily: 0, duplicates: 0, relativeDates: 0, stale: 0, orphans: 0 },
            estimatedLlmInputChars: 0,
          },
          safeActionsApplied: [],
        };
      }

      if (!externalLockHeld) {
        lockHandle = acquireDreamLock(this.config.vaultPath, this.database, { nowMs });
        if (!lockHandle) {
          const busyGate: DreamGateCheckResult = {
            ...gateResult,
            eligible: false,
            blockedBy: 'lock_busy',
            reason: '已有 Dream 进程正在运行，跳过并发执行',
          };
          return {
            generatedAt: formatLocalIsoTimestamp(new Date(nowMs)),
            vaultPath: this.config.vaultPath,
            skipped: true,
            scope: 'incremental',
            durationMs: Date.now() - startedAt,
            ...(busyGate.lastDreamAt
              ? {
                  lastDreamAt: busyGate.lastDreamAt,
                  daysSinceLastDream: computeStaleDays(busyGate.lastDreamAt, nowMs),
                }
              : {}),
            gate: busyGate,
            stats: {
              totalNotes: 0,
              activeNotes: 0,
              supersededNotes: 0,
              archivedNotes: 0,
              privateNotes: 0,
              totalEdges: 0,
              byDomain: {},
              byType: {},
            },
            inboxDailyPending: [],
            orphanNotes: [],
            brokenLinks: [],
            duplicateCandidates: [],
            staleNotes: [],
            relativeDateWarnings: [],
            forgetCandidates: [],
            forgettingApplied: [],
            deltaBrief: {
              needsSemanticLlm: false,
              scope: 'incremental',
              dirtyNotesScanned: 0,
              workItems: [],
              overflowCounts: { daily: 0, duplicates: 0, relativeDates: 0, stale: 0, orphans: 0 },
              estimatedLlmInputChars: 0,
            },
            safeActionsApplied: [],
          };
        }
        if (lockHandle.staleReclaimed) {
          safeActionsApplied.push('Reclaimed stale/dead-PID .dream.lock before starting Dream cycle.');
        }
      }
    }

    try {
      if (applySafe && options?.scope === 'full') {
        this.ensureSynced(true);
        safeActionsApplied.push('Rebuilt local SQLite FTS5 & knowledge-graph index from Markdown source of truth.');
      } else {
        const sync = this.ensureSynced(false);
        if (applySafe) {
          safeActionsApplied.push(
            `Synchronized local SQLite FTS5 & knowledge-graph index (${sync.indexed} updated, ${sync.removed} removed, ${sync.unchanged} unchanged).`,
          );
        }
      }

      const db = this.database.db;
      const lastDreamRow = db
        .prepare('SELECT value FROM meta_info WHERE key = ?')
        .get('last_dream_at') as { value: string } | undefined;
      const lastDreamAt = lastDreamRow?.value;
      const daysSinceLastDream = lastDreamAt ? computeStaleDays(lastDreamAt, nowMs) : undefined;
      const effectiveScope: 'incremental' | 'full' =
        options?.scope ?? (respectGate && lastDreamAt ? 'incremental' : 'full');

      const notes = db.prepare('SELECT * FROM notes').all() as unknown as RawDbNote[];
      const edges = db
        .prepare('SELECT src_id, dst_id, dst_raw, relation_type FROM edges')
        .all() as unknown as {
        src_id: string;
        dst_id: string | null;
        dst_raw: string;
        relation_type: RelationType;
      }[];
      const accessRows = db
        .prepare('SELECT note_id, access_count FROM access_stats')
        .all() as unknown as { note_id: string; access_count: number }[];
      const accessMap = new Map(accessRows.map((a) => [a.note_id, a.access_count]));

      const byDomain: Record<string, number> = {};
      const byType: Record<string, number> = {};
      let activeNotes = 0;
      let supersededNotes = 0;
      let archivedNotes = 0;
      let privateNotes = 0;

      for (const n of notes) {
        byDomain[n.domain] = (byDomain[n.domain] ?? 0) + 1;
        byType[n.type] = (byType[n.type] ?? 0) + 1;
        if (n.status === 'active') activeNotes++;
        if (n.status === 'superseded') supersededNotes++;
        if (n.status === 'archived') archivedNotes++;
        if (n.visibility === 'private') privateNotes++;
      }

      // Broken links + connected node tracking
      const noteMap = new Map(notes.map((n) => [n.id, n]));
      const brokenLinks: DreamReport['brokenLinks'] = [];
      const connectedIds = new Set<string>();
      for (const e of edges) {
        if (e.dst_id) {
          connectedIds.add(e.src_id);
          connectedIds.add(e.dst_id);
        } else {
          const src = noteMap.get(e.src_id);
          if (src && src.status === 'active' && src.visibility !== 'private') {
            brokenLinks.push({
              sourceId: src.id,
              sourceTitle: src.title,
              sourceRelPath: src.rel_path,
              missingTarget: e.dst_raw,
            });
          }
        }
      }

      // Natural forgetting candidate detection (non-destructive archival to 90-Archive/)
      const PROTECTED_TYPES = new Set<MemoryType>(['profile', 'preference', 'feedback', 'entity']);
      const forgetCandidates: DreamForgetCandidate[] = [];

      for (const n of notes) {
        if (n.visibility === 'private') continue;
        if (n.rel_path.toLowerCase().startsWith('90-archive/')) continue;
        if (n.rel_path.toLowerCase() === 'welcome.md') continue;

        const staleDays = computeStaleDays(n.verified_at ?? n.updated, nowMs);
        const accessCount = accessMap.get(n.id) ?? 0;

        if (n.status === 'superseded' && staleDays >= 30) {
          forgetCandidates.push({
            id: n.id,
            title: n.title,
            relPath: n.rel_path,
            reason: 'superseded_cleanup',
            staleDays,
            accessCount,
            detail: `已被替代且超过 ${staleDays} 天，建议移入 90-Archive/ 保持活跃目录整洁`,
          });
          continue;
        }

        if (n.status !== 'active') continue;

        if (n.rel_path.toLowerCase().startsWith('00-inbox/daily/') && staleDays >= dailyExpireDays) {
          forgetCandidates.push({
            id: n.id,
            title: n.title,
            relPath: n.rel_path,
            reason: 'expired_daily_inbox',
            staleDays,
            accessCount,
            detail: `每日流水超过 ${dailyExpireDays} 天（已 ${staleDays} 天），建议归档至 90-Archive/`,
          });
          continue;
        }

        const dormantLimit = n.confidence === 'low' ? Math.min(45, dormantExpireDays) : dormantExpireDays;
        if (
          !n.pinned &&
          !PROTECTED_TYPES.has(n.type) &&
          !n.rel_path.toLowerCase().startsWith('00-inbox/') &&
          !connectedIds.has(n.id) &&
          accessCount <= 1 &&
          staleDays >= dormantLimit
        ) {
          forgetCandidates.push({
            id: n.id,
            title: n.title,
            relPath: n.rel_path,
            reason: 'dormant_low_value',
            staleDays,
            accessCount,
            detail: `孤岛节点、非置顶、访问次数 ${accessCount} 且沉睡 ${staleDays} 天（阈值 ${dormantLimit} 天），建议自然归档`,
          });
        }
      }

      if (applySafe && autoForget && forgetCandidates.length > 0) {
        const nowIso = formatLocalIsoTimestamp(new Date(nowMs));
        for (const c of forgetCandidates) {
          try {
            const beforeParsed = readParsedNote(this.config.vaultPath, c.relPath);
            const moved = this.moveToArchiveFolder({
              relPath: c.relPath,
              noteId: c.id,
              nextStatus: c.reason === 'superseded_cleanup' ? 'superseded' : 'archived',
              now: nowIso,
            });
            deleteEmbeddingsForNote(this.database, c.id);
            this.recordHistoryRevision({
              noteId: c.id,
              relPath: c.relPath,
              title: c.title,
              action: 'archive',
              message: `dream(auto-forget): ${c.reason} -> ${moved.relPath}`,
              sourceAgent: 'dream-worker',
              visibility: beforeParsed?.meta.visibility ?? 'shared',
              beforeContent: beforeParsed?.raw,
              afterContent: moved.raw,
            });
            forgettingApplied.push({
              id: c.id,
              title: c.title,
              oldRelPath: c.relPath,
              newRelPath: moved.relPath,
              reason: c.reason,
            });
            if (c.reason !== 'superseded_cleanup') {
              activeNotes = Math.max(0, activeNotes - 1);
              archivedNotes += 1;
            }
          } catch {
            // Ignore single-file move failure to keep dream resilient
          }
        }
        if (forgettingApplied.length > 0) {
          safeActionsApplied.push(
            `Auto-forgot/archived ${forgettingApplied.length} expired or dormant note(s) into 90-Archive/.`,
          );
        }
      }

      const forgottenIds = new Set(forgettingApplied.map((f) => f.id));

      // Phase 2: Gather remaining unpromoted inbox/daily pending items (excludes capture drafts, private, local-only when remote, & already-promoted hashes)
      const inboxDailyPending = notes
        .filter((n) => {
          const lower = n.rel_path.toLowerCase();
          if (forgottenIds.has(n.id) || n.status !== 'active') return false;
          if (n.visibility === 'private' || (excludeLocalOnly && n.visibility === 'local-only')) {
            return false;
          }
          if (!lower.startsWith('00-inbox/') || lower.startsWith('00-inbox/captures/')) return false;
          if (isDailyAlreadyPromoted(this.database, n.rel_path, n.content_hash)) return false;
          return true;
        })
        .map((n) => ({
          relPath: n.rel_path,
          updated: n.updated,
          lineCount: n.body.split(/\r?\n/).filter((l) => l.trim().length > 0).length,
        }))
        .sort((a, b) => b.updated.localeCompare(a.updated));

      const activePublic = notes.filter(
        (n) =>
          !forgottenIds.has(n.id) &&
          n.status === 'active' &&
          n.visibility !== 'private' &&
          (!excludeLocalOnly || n.visibility !== 'local-only') &&
          !n.rel_path.toLowerCase().startsWith('00-inbox/') &&
          n.rel_path.toLowerCase() !== 'welcome.md',
      );
      const activePublicMap = new Map(activePublic.map((n) => [n.id, n]));

      // Incremental dirty set (Delta): notes modified since last_dream_at (or all notes on full scan)
      const dirtyNotes =
        effectiveScope === 'incremental' && lastDreamAt
          ? activePublic.filter((n) => n.updated > lastDreamAt)
          : activePublic;

      // Lazy tokenSet cache: only tokenize notes actually touched by FTS candidate comparison
      const tokenSets = new Map<string, Set<string>>();
      const getTokenSet = (n: RawDbNote): Set<string> => {
        let cached = tokenSets.get(n.id);
        if (!cached) {
          cached = computeTokenSet(`${n.title}\n${n.summary}\n${n.body.slice(0, 600)}`);
          tokenSets.set(n.id, cached);
        }
        return cached;
      };

      // Optional 0ms in-memory V2 semantic vector cache (zero HTTP calls during Dream L1; strictly scoped to eligible active non-private notes)
      const cachedVectors = this.embeddingProvider.isAvailable()
        ? loadCachedEmbeddingsMap(this.database, this.embeddingProvider.id, activePublicMap)
        : new Map<string, Float32Array>();

      // O(K * log N) Orphan notes + FTS5-backed & semantic vector link suggestions
      const aboutMeProfileNote = activePublic.find(
        (c) => c.rel_path.toLowerCase() === '10-profile/about-me.md',
      );
      const rawOrphans = activePublic
        .filter((n) => !connectedIds.has(n.id))
        .sort((a, b) => b.updated.localeCompare(a.updated));
      const orphanLimit = Math.max(12, maxItems * 2);
      const orphanNotes: DreamReport['orphanNotes'] = [];
      for (const n of rawOrphans.slice(0, orphanLimit)) {
        const setA = getTokenSet(n);
        const ftsCandidates = this.queryDreamFtsCandidates(n, activePublicMap, {
          sameDomainOnly: false,
          limit: 12,
          excludeLocalOnly,
        });
        const suggMap = new Map<string, { id: string; title: string; sim: number }>();
        // 0ms high-precision implicit entity mention candidates (isolated table; zero impact on edges/forgetting)
        for (const m of getMentionSuggestionsForNote(this.database.db, n.id, 3)) {
          if (m.id === n.id) continue;
          const mentionNote = noteMap.get(m.id);
          if (!mentionNote || mentionNote.status !== 'active' || mentionNote.visibility === 'private') {
            continue;
          }
          if (excludeLocalOnly && mentionNote.visibility === 'local-only') {
            continue;
          }
          const score = 0.95 + Math.min(0.04, m.matchCount * 0.01);
          suggMap.set(m.id, { id: m.id, title: m.title, sim: score });
        }
        for (const other of ftsCandidates) {
          if (other.id === n.id) continue;
          const sim = jaccardSimilarity(setA, getTokenSet(other));
          if (sim >= 0.14) suggMap.set(other.id, { id: other.id, title: other.title, sim });
        }
        const vecA = cachedVectors.get(n.id);
        if (vecA) {
          for (const other of activePublic.slice(0, 500)) {
            if (other.id === n.id) continue;
            const vecB = cachedVectors.get(other.id);
            if (!vecB) continue;
            const cos = cosineSimilarity(vecA, vecB);
            if (cos >= 0.58) {
              const prev = suggMap.get(other.id);
              if (!prev || cos > prev.sim) {
                suggMap.set(other.id, { id: other.id, title: other.title, sim: cos });
              }
            }
          }
        }
        // Lightweight prior: isolated 10-Profile/* notes (except about-me itself) suggest linking back to about-me
        if (
          aboutMeProfileNote &&
          aboutMeProfileNote.id !== n.id &&
          n.rel_path.toLowerCase().startsWith('10-profile/') &&
          n.rel_path.toLowerCase() !== '10-profile/about-me.md' &&
          !suggMap.has(aboutMeProfileNote.id)
        ) {
          suggMap.set(aboutMeProfileNote.id, {
            id: aboutMeProfileNote.id,
            title: aboutMeProfileNote.title,
            sim: 0.9,
          });
        }
        const suggestions = [...suggMap.values()].sort((a, b) => b.sim - a.sim);
        orphanNotes.push({
          id: n.id,
          title: n.title,
          relPath: n.rel_path,
          domain: n.domain,
          suggestedLinks: suggestions.slice(0, 3).map(({ id, title }) => ({ id, title })),
        });
      }

      // O(Delta * log N) FTS5-backed + in-memory semantic vector duplicate & conflict detection
      const duplicateCandidates: DreamReport['duplicateCandidates'] = [];
      const checkedLexicalPairs = new Set<string>();
      const emittedDupPairs = new Set<string>();
      const dupSourceLimit = effectiveScope === 'incremental' ? 200 : 400;
      const dupSources = [...dirtyNotes]
        .sort((a, b) => b.updated.localeCompare(a.updated))
        .slice(0, dupSourceLimit);

      const titleTokenSets = new Map<string, Set<string>>();
      const getTitleTokenSet = (n: RawDbNote): Set<string> => {
        let cached = titleTokenSets.get(n.id);
        if (!cached) {
          cached = computeTokenSet(n.title);
          titleTokenSets.set(n.id, cached);
        }
        return cached;
      };

      const activeByDomain = new Map<string, RawDbNote[]>();
      if (cachedVectors.size > 0) {
        for (const n of activePublic) {
          const list = activeByDomain.get(n.domain);
          if (list) list.push(n);
          else activeByDomain.set(n.domain, [n]);
        }
      }

      for (const a of dupSources) {
        const setA = getTokenSet(a);
        const titleA = getTitleTokenSet(a);
        const ftsCandidates = this.queryDreamFtsCandidates(a, activePublicMap, {
          sameDomainOnly: true,
          limit: 15,
          excludeLocalOnly,
        });
        for (const b of ftsCandidates) {
          if (a.id === b.id) continue;
          // Skip pairs already explicitly scoped to distinct scenarios (resolved COEXIST)
          const ctxA = a.context?.trim().toLowerCase();
          const ctxB = b.context?.trim().toLowerCase();
          if (ctxA && ctxB && ctxA !== ctxB) continue;
          const pairKey = a.id < b.id ? `${a.id}::${b.id}` : `${b.id}::${a.id}`;
          if (checkedLexicalPairs.has(pairKey) || emittedDupPairs.has(pairKey)) continue;
          checkedLexicalPairs.add(pairKey);
          const sim = jaccardSimilarity(setA, getTokenSet(b));
          const titleSim = jaccardSimilarity(titleA, getTitleTokenSet(b));
          const isCandidate = sim >= 0.42 || (titleSim >= 0.5 && sim >= 0.28);
          if (isCandidate) {
            emittedDupPairs.add(pairKey);
            const combined = Math.max(sim, Number(((sim + titleSim) / 2).toFixed(3)));
            duplicateCandidates.push({
              noteA: { id: a.id, title: a.title, relPath: a.rel_path },
              noteB: { id: b.id, title: b.title, relPath: b.rel_path },
              similarity: Number(combined.toFixed(3)),
            });
          }
        }

        // Semantic duplicate/evolution detection (catches cross-lingual/synonymous paraphrases and tech<->project migrations)
        const vecA = cachedVectors.get(a.id);
        if (vecA) {
          const isTechProjectWork = (d: MemoryDomain): boolean =>
            d === 'tech' || d === 'project' || d === 'work';
          const candidateDomains: MemoryDomain[] = isTechProjectWork(a.domain)
            ? ['tech', 'project', 'work']
            : [a.domain];
          const peers: RawDbNote[] = [];
          for (const dom of candidateDomains) {
            for (const row of activeByDomain.get(dom) ?? []) {
              peers.push(row);
              if (peers.length >= 500) break;
            }
            if (peers.length >= 500) break;
          }
          for (const b of peers) {
            if (a.id === b.id) continue;
            const ctxA = a.context?.trim().toLowerCase();
            const ctxB = b.context?.trim().toLowerCase();
            if (ctxA && ctxB && ctxA !== ctxB) continue;
            const pairKey = a.id < b.id ? `${a.id}::${b.id}` : `${b.id}::${a.id}`;
            if (emittedDupPairs.has(pairKey)) continue;
            const vecB = cachedVectors.get(b.id);
            if (!vecB) continue;
            const isEntityPair =
              a.type === 'entity' ||
              b.type === 'entity' ||
              a.domain === 'entity' ||
              b.domain === 'entity';
            const semanticThreshold = isEntityPair ? 0.84 : 0.68;
            const cos = cosineSimilarity(vecA, vecB);
            if (cos >= semanticThreshold) {
              emittedDupPairs.add(pairKey);
              duplicateCandidates.push({
                noteA: { id: a.id, title: a.title, relPath: a.rel_path },
                noteB: { id: b.id, title: b.title, relPath: b.rel_path },
                similarity: Number(cos.toFixed(3)),
              });
            }
          }
        }
      }
      duplicateCandidates.sort((a, b) => b.similarity - a.similarity);

      // Stale notes (all activePublic, cheap timestamp + disk anchor liveness check) & read-only bloated note advisory
      const staleNotes: DreamReport['staleNotes'] = [];
      const brokenWorkspacePaths: NonNullable<DreamReport['brokenWorkspacePaths']> = [];
      const bloatedNotes: NonNullable<DreamReport['bloatedNotes']> = [];
      for (const n of activePublic) {
        if (n.body.length > 3500) {
          bloatedNotes.push({
            id: n.id,
            title: n.title,
            relPath: n.rel_path,
            charCount: n.body.length,
          });
        }
        const staleDays = computeStaleDays(n.verified_at ?? n.updated, nowMs);
        const anchors = parseJsonStringArray(n.anchors_json);
        const workspacePaths = parseJsonStringArray(n.workspace_paths_json);
        const diskProbe = inspectDiskAnchorsAndWorkspaces({
          anchors,
          workspacePaths,
          vaultWorkspacePath: this.config.workspacePath,
        });
        if (diskProbe.missingWorkspacePaths.length > 0) {
          brokenWorkspacePaths.push({
            id: n.id,
            title: n.title,
            relPath: n.rel_path,
            missingPaths: diskProbe.missingWorkspacePaths,
          });
        }
        if (staleDays < staleThreshold && diskProbe.missingAnchors.length === 0) continue;
        staleNotes.push({
          id: n.id,
          title: n.title,
          relPath: n.rel_path,
          staleDays,
          anchors,
          ...(diskProbe.missingAnchors.length > 0
            ? { missingAnchors: diskProbe.missingAnchors }
            : {}),
        });
      }
      staleNotes.sort((a, b) => {
        const aMiss = a.missingAnchors && a.missingAnchors.length > 0 ? 1 : 0;
        const bMiss = b.missingAnchors && b.missingAnchors.length > 0 ? 1 : 0;
        if (aMiss !== bMiss) return bMiss - aMiss;
        const aAnch = a.anchors.length > 0 ? 1 : 0;
        const bAnch = b.anchors.length > 0 ? 1 : 0;
        if (aAnch !== bAnch) return bAnch - aAnch;
        return b.staleDays - a.staleDays;
      });
      bloatedNotes.sort((a, b) => b.charCount - a.charCount);

      const relativeDateWarnings: DreamReport['relativeDateWarnings'] = [];
      for (const n of dirtyNotes) {
        const lines = n.body.split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx++) {
          const line = lines[idx]!;
          const match = RELATIVE_DATE_REGEX.exec(line);
          if (match) {
            relativeDateWarnings.push({
              id: n.id,
              title: n.title,
              relPath: n.rel_path,
              line: idx + 1,
              matchedPhrase: match[1]!,
              excerpt: line.trim().slice(0, 120),
            });
            break;
          }
        }
      }

      // Build hard-quota L2 DreamDeltaBrief so semantic LLM pass is strictly bounded in tokens & latency
      const workItems: DreamDeltaWorkItem[] = [];
      for (const item of inboxDailyPending.slice(0, maxItems)) {
        workItems.push({
          kind: 'promote_daily',
          summary: `提炼每日流水 ${item.relPath}（${item.lineCount} 行）`,
          targets: [{ relPath: item.relPath, uri: this.toUri(item.relPath) }],
          detail: '读取流水内容，甄别高价值长期偏好/原则/决策并用 memory_save(upsert) 晋升',
        });
      }
      for (const dup of duplicateCandidates.slice(0, maxItems)) {
        workItems.push({
          kind: 'resolve_duplicate',
          summary: `核查疑似重复：${dup.noteA.title} ↔ ${dup.noteB.title}（相似度 ${dup.similarity}）`,
          targets: [
            { id: dup.noteA.id, title: dup.noteA.title, relPath: dup.noteA.relPath, uri: this.toUri(dup.noteA.relPath) },
            { id: dup.noteB.id, title: dup.noteB.title, relPath: dup.noteB.relPath, uri: this.toUri(dup.noteB.relPath) },
          ],
          detail: '若语义重复，合并后对旧篇执行 memory_update({ target, superseded_by })',
        });
      }
      for (const rd of relativeDateWarnings.slice(0, maxItems)) {
        workItems.push({
          kind: 'normalize_relative_date',
          summary: `相对日期转绝对日期：${rd.title} L${rd.line}（「${rd.matchedPhrase}」）`,
          targets: [{ id: rd.id, title: rd.title, relPath: rd.relPath, uri: this.toUri(rd.relPath) }],
          detail: `结合该笔记 created 时间改写「${rd.excerpt}」`,
        });
      }
      const anchoredStale = staleNotes.filter(
        (s) => s.anchors.length > 0 || (s.missingAnchors?.length ?? 0) > 0,
      );
      for (const st of anchoredStale.slice(0, maxItems)) {
        const missNote =
          st.missingAnchors && st.missingAnchors.length > 0
            ? `（缺失锚点：${st.missingAnchors.join(', ')}）`
            : '';
        workItems.push({
          kind: 'verify_stale',
          summary: `核验陈旧项目记忆：${st.title}（${st.staleDays} 天未核验）${missNote}`,
          targets: [{ id: st.id, title: st.title, relPath: st.relPath, uri: this.toUri(st.relPath) }],
          detail: `检查关联锚点 ${st.anchors.join(', ')} 是否仍准确，确认后标记 verified=true 或 supersede`,
        });
      }
      const dirtyIds = new Set(dirtyNotes.map((d) => d.id));
      const linkableOrphans = orphanNotes.filter(
        (o) =>
          o.suggestedLinks.length > 0 &&
          (effectiveScope !== 'incremental' ||
            !lastDreamAt ||
            dirtyIds.has(o.id) ||
            o.suggestedLinks.some((s) => dirtyIds.has(s.id))),
      );
      for (const orp of linkableOrphans.slice(0, maxItems)) {
        workItems.push({
          kind: 'link_orphan',
          summary: `为孤岛笔记织网：${orp.title} → ${orp.suggestedLinks.map((s) => s.title).join(' / ')}`,
          targets: [{ id: orp.id, title: orp.title, relPath: orp.relPath, uri: this.toUri(orp.relPath) }],
          detail: '判断语义关联并用 memory_link 建立带类型关系边',
        });
      }

      // Merge any still-active L1-staged Tier 2 pending workItems so delegated subagents
      // see duplicate/relative-date items even after L1 already advanced last_dream_at
      if (!options?.clearPending) {
        const pending = readDreamPending(this.config.vaultPath, nowMs);
        if (pending?.workItems && pending.workItems.length > 0) {
          const existingKeys = new Set(
            workItems.map(
              (w) => `${w.kind}::${w.targets.map((t) => t.relPath.toLowerCase()).sort().join('|')}`,
            ),
          );
          const activeRelPaths = new Set(
            notes
              .filter(
                (n) =>
                  !forgottenIds.has(n.id) &&
                  n.status === 'active' &&
                  n.visibility !== 'private' &&
                  (!excludeLocalOnly || n.visibility !== 'local-only'),
              )
              .map((n) => n.rel_path.toLowerCase()),
          );
          for (const pw of pending.workItems) {
            const targetsStillActive =
              pw.targets.length > 0 &&
              pw.targets.every((t) => activeRelPaths.has(t.relPath.toLowerCase()));
            if (!targetsStillActive) continue;
            const key = `${pw.kind}::${pw.targets.map((t) => t.relPath.toLowerCase()).sort().join('|')}`;
            if (!existingKeys.has(key)) {
              existingKeys.add(key);
              workItems.push(pw);
            }
          }
        }
      }

      // Exclude verify_stale from needsSemanticLlm so background LLM/Tier-2 subagents (without repo shell access) never loop
      const llmActionableItems = workItems.filter((w) => w.kind !== 'verify_stale');
      const deltaBrief: DreamDeltaBrief = {
        needsSemanticLlm: llmActionableItems.length > 0,
        scope: effectiveScope,
        dirtyNotesScanned: dirtyNotes.length,
        workItems,
        overflowCounts: {
          daily: Math.max(0, inboxDailyPending.length - maxItems),
          duplicates: Math.max(0, duplicateCandidates.length - maxItems),
          relativeDates: Math.max(0, relativeDateWarnings.length - maxItems),
          stale: Math.max(0, anchoredStale.length - maxItems),
          orphans: Math.max(0, linkableOrphans.length - maxItems),
        },
        estimatedLlmInputChars: JSON.stringify(workItems).length,
      };

      const generatedAt = formatLocalIsoTimestamp(new Date(nowMs));
      if (applySafe) {
        setMetaValue(this.database, 'last_dream_at', generatedAt);
        setMetaValue(this.database, 'last_dream_scan_at', undefined);
        if (options?.clearPending || !deltaBrief.needsSemanticLlm) {
          clearDreamPending(this.config.vaultPath);
        }
        this.refreshHotIndex({ forceWrite: true });
        safeActionsApplied.push('Regenerated <=200-line MEMORY.md hot pointer index (and synced connected client rule blocks).');
        if (this.isSqliteHistoryEnabled()) {
          const pruned = this.pruneHistory({ nowMs });
          if (pruned.deletedRevisions > 0 || pruned.deletedBlobs > 0) {
            safeActionsApplied.push(
              `Pruned ${pruned.deletedRevisions} expired history revision(s) and ${pruned.deletedBlobs} orphan blob(s).`,
            );
          }
        }
        this.gitQueue.flushSync();
        const rev = tryGitSnapshot(this.config, 'dream: safe memory index, forgetting & snapshot consolidation');
        if (rev) {
          safeActionsApplied.push(`Created Git safety snapshot (${rev}).`);
        }
      }

      return {
        generatedAt,
        vaultPath: this.config.vaultPath,
        skipped: false,
        scope: effectiveScope,
        durationMs: Date.now() - startedAt,
        ...(lastDreamAt ? { lastDreamAt, daysSinceLastDream } : {}),
        ...(gateResult ? { gate: gateResult } : {}),
        stats: {
          totalNotes: notes.length,
          activeNotes,
          supersededNotes,
          archivedNotes,
          privateNotes,
          totalEdges: edges.length,
          byDomain,
          byType,
        },
        inboxDailyPending: inboxDailyPending.slice(0, 15),
        orphanNotes: orphanNotes.slice(0, 20),
        brokenLinks: brokenLinks.slice(0, 30),
        duplicateCandidates: duplicateCandidates.slice(0, 15),
        staleNotes: staleNotes.slice(0, 20),
        ...(brokenWorkspacePaths.length > 0
          ? { brokenWorkspacePaths: brokenWorkspacePaths.slice(0, 20) }
          : {}),
        ...(bloatedNotes.length > 0 ? { bloatedNotes: bloatedNotes.slice(0, 10) } : {}),
        relativeDateWarnings: relativeDateWarnings.slice(0, 20),
        forgetCandidates: forgetCandidates.slice(0, 30),
        forgettingApplied,
        deltaBrief,
        safeActionsApplied,
      };
    } catch (err) {
      lockHandle?.release({ rollbackWatermark: true, database: this.database });
      throw err;
    } finally {
      lockHandle?.release();
    }
  }

  getHotIndexOverview(): {
    lines: number;
    maxLines: number;
    bytes: number;
    maxBytes: number;
    estimatedTokens: number;
    stableContent: string;
  } {
    this.ensureSynced(false);
    const memoryMdPath = path.join(this.config.vaultPath, 'MEMORY.md');
    const raw = fs.existsSync(memoryMdPath)
      ? fs.readFileSync(memoryMdPath, 'utf8')
      : this.refreshHotIndex({ forceWrite: false });
    const stableContent = stripVolatileHotHeader(raw);
    const lines = raw ? raw.split(/\r?\n/).length : 0;
    const bytes = Buffer.byteLength(raw, 'utf8');
    // Rough cross-lingual estimate: CJK ~1.4 chars/token, ASCII ~4 chars/token -> bytes/2.5 is a realistic conservative budget gauge
    const estimatedTokens = Math.max(1, Math.round(Buffer.byteLength(stableContent, 'utf8') / 2.6));
    return {
      lines,
      maxLines: this.config.memoryMdMaxLines,
      bytes,
      maxBytes: this.config.memoryMdMaxBytes,
      estimatedTokens,
      stableContent,
    };
  }

  listArchivedNotes(options?: { includePrivate?: boolean }): {
    id: string;
    uri: string;
    relPath: string;
    title: string;
    domain: MemoryDomain;
    type: MemoryType;
    status: MemoryFrontmatter['status'];
    visibility: MemoryFrontmatter['visibility'];
    summary: string;
    updated: string;
    validUntil?: string;
    supersededBy?: string;
  }[] {
    this.ensureSynced(false);
    const includePrivate = Boolean(options?.includePrivate);
    const rows = this.database.db
      .prepare(`
        SELECT id, rel_path, title, domain, type, status, visibility, summary, updated, valid_until, superseded_by
        FROM notes
        WHERE (LOWER(rel_path) LIKE '90-archive/%' OR status IN ('archived', 'superseded'))
        ORDER BY updated DESC
      `)
      .all() as unknown as {
      id: string;
      rel_path: string;
      title: string;
      domain: MemoryDomain;
      type: MemoryType;
      status: MemoryFrontmatter['status'];
      visibility: MemoryFrontmatter['visibility'];
      summary: string;
      updated: string;
      valid_until: string | null;
      superseded_by: string | null;
    }[];

    return rows
      .filter((r) => includePrivate || r.visibility !== 'private')
      .map((r) => ({
        id: r.id,
        uri: this.toUri(r.rel_path),
        relPath: r.rel_path,
        title: r.title,
        domain: r.domain,
        type: r.type,
        status: r.status,
        visibility: r.visibility,
        summary: r.summary,
        updated: r.updated,
        ...(r.valid_until ? { validUntil: r.valid_until } : {}),
        ...(r.superseded_by ? { supersededBy: r.superseded_by } : {}),
      }));
  }

  restoreArchivedNote(
    target: string,
    options?: { includePrivate?: boolean },
  ): {
    id: string;
    uri: string;
    previousRelPath: string;
    relPath: string;
    title: string;
    status: 'active';
    gitSnapshot?: string;
    gitSnapshotQueued?: boolean;
  } {
    this.ensureSynced(false);
    const row = this.resolveTargetNoteRow(target);
    if (!row) {
      throw new Error(`Archived memory not found: ${target}`);
    }
    if (!options?.includePrivate && row.visibility === 'private') {
      throw new Error(`Refusing to restore private memory without explicit local permission: ${target}`);
    }
    const parsed = readParsedNote(this.config.vaultPath, row.rel_path);
    if (!parsed) {
      throw new Error(`Archived memory file missing on disk: ${row.rel_path}`);
    }

    const now = formatLocalIsoTimestamp();
    const nextMeta: MemoryFrontmatter = { ...parsed.meta };
    nextMeta.status = 'active';
    delete nextMeta.valid_until;
    delete nextMeta.superseded_by;
    delete nextMeta.superseded_by_alias;
    nextMeta.updated = now;

    let targetRelPath = parsed.relPath;
    if (parsed.relPath.toLowerCase().startsWith('90-archive/')) {
      const stripped = parsed.relPath.slice('90-Archive/'.length);
      targetRelPath =
        stripped && stripped.toLowerCase().endsWith('.md')
          ? stripped
          : resolveNoteRelativePath({
              title: nextMeta.title,
              type: nextMeta.type,
              domain: nextMeta.domain,
              project: nextMeta.project,
            });
      if (
        targetRelPath.toLowerCase() !== parsed.relPath.toLowerCase() &&
        fs.existsSync(path.join(this.config.vaultPath, targetRelPath))
      ) {
        const ext = path.extname(targetRelPath);
        const base = targetRelPath.slice(0, -ext.length);
        targetRelPath = `${base}-restored-${Date.now().toString(36)}${ext}`;
      }
    }

    const written = moveNoteAtomic(
      this.config,
      parsed.relPath,
      targetRelPath,
      nextMeta,
      parsed.body,
    );
    upsertSingleNoteInDb(this.database, written, parsed.meta.id);
    this.queueNoteEmbedding(written.meta.id, written.meta.visibility);
    this.refreshHotIndex({ forceWrite: true });
    this.recordHistoryRevision({
      noteId: written.meta.id,
      relPath: written.relPath,
      title: written.meta.title,
      action: 'restore',
      message: `memory(restore): 从归档还原「${written.meta.title}」`,
      sourceAgent: 'console',
      beforeContent: parsed.raw,
      afterContent: written.raw,
      visibility: written.meta.visibility,
    });
    const snap = this.captureGitSnapshot(`memory(restore): ${written.meta.title}`);

    return {
      id: written.meta.id,
      uri: this.toUri(written.relPath),
      previousRelPath: parsed.relPath,
      relPath: written.relPath,
      title: written.meta.title,
      status: 'active',
      ...snap,
    };
  }

  getHistoryStats(): HistoryStats {
    return this.getOrOpenHistoryDb().getStats();
  }

  listHistoryRevisions(options?: {
    relPath?: string;
    query?: string;
    action?: string;
    actions?: string[];
    limit?: number;
    offset?: number;
    includePrivate?: boolean;
  }): {
    stats: HistoryStats;
    totalMatched: number;
    limit: number;
    offset: number;
    revisions: HistoryRevisionSummary[];
  } {
    return this.getOrOpenHistoryDb().listRevisions(options);
  }

  getHistoryRevisionDetail(
    id: number,
    options?: { includePrivate?: boolean },
  ): HistoryRevisionDetail | null {
    return this.getOrOpenHistoryDb().getRevisionDetail(id, options);
  }

  pruneHistory(options?: { nowMs?: number }): HistoryPruneSummary {
    return this.getOrOpenHistoryDb().prune({
      maxRevisionsPerNote: this.config.history.maxRevisionsPerNote,
      retentionDays: this.config.history.retentionDays,
      maxTotalBytes: this.config.history.maxTotalBytes,
      nowMs: options?.nowMs,
    });
  }

  deleteHistoryRevisions(
    ids: number[],
    options?: { includePrivate?: boolean },
  ): HistoryDeleteSummary {
    return this.getOrOpenHistoryDb().deleteRevisions(ids, options);
  }

  restoreHistoryRevision(
    id: number,
    side: 'before' | 'after',
    options?: { includePrivate?: boolean },
  ): {
    revisionId: number;
    side: 'before' | 'after';
    relPath: string;
    title: string;
    bytesWritten: number;
    newRevisionId?: number;
    gitSnapshot?: string;
  } {
    const db = this.getOrOpenHistoryDb();
    const { revision, content } = db.getRevisionContent(id, side, {
      includePrivate: options?.includePrivate ?? true,
    });
    const normalizedRel = toForwardSlash(revision.relPath).replace(/^\/+/, '');
    if (!isRestorableVaultRelPath(normalizedRel)) {
      throw new Error(`Refusing to restore disallowed path: ${revision.relPath}`);
    }

    const { absPath } = assertPathInsideVault(this.config.vaultPath, normalizedRel, { action: 'write' });

    const currentContent = fs.existsSync(absPath) ? fs.readFileSync(absPath, 'utf8') : null;
    withVaultWriteLock(this.config.lockPath, () => {
      atomicWriteFileSync(absPath, content, { tmpDir: this.config.tmpDir });
      recordVaultWriteActivity(this.config.vaultPath);
    });

    this.ensureSynced(false);
    const parsedAfter = readParsedNote(this.config.vaultPath, normalizedRel);
    if (parsedAfter) {
      this.queueNoteEmbedding(parsedAfter.meta.id, parsedAfter.meta.visibility);
    }
    this.refreshHotIndex({ forceWrite: true });

    const newRevisionId = this.recordHistoryRevision({
      noteId: parsedAfter?.meta.id ?? revision.noteId,
      relPath: normalizedRel,
      title: parsedAfter?.meta.title ?? revision.title,
      action: 'history_restore',
      message: `memory(history-restore): 恢复「${revision.title}」至快照 #${id} (${side === 'before' ? '变更前' : '变更后'})`,
      sourceAgent: 'console',
      beforeContent: currentContent,
      afterContent: content,
      visibility: parsedAfter?.meta.visibility ?? revision.visibility,
    });

    const gitRev = tryGitSnapshot(
      this.config,
      `memory(history-restore): ${normalizedRel} <- #${id}(${side})`,
    );

    return {
      revisionId: id,
      side,
      relPath: normalizedRel,
      title: parsedAfter?.meta.title ?? revision.title,
      bytesWritten: Buffer.byteLength(content, 'utf8'),
      ...(newRevisionId !== undefined ? { newRevisionId } : {}),
      ...(gitRev ? { gitSnapshot: gitRev } : {}),
    };
  }

  getGraphSnapshot(options?: {
    includeArchived?: boolean;
    includeMentions?: boolean;
    includePrivate?: boolean;
  }): {
    nodes: {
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
    }[];
    edges: {
      srcId: string;
      dstId: string;
      relationType: string;
      isTyped: boolean;
      kind: 'explicit' | 'mention';
      matchCount?: number;
      validUntil?: string;
    }[];
    stats: {
      totalNodes: number;
      explicitEdges: number;
      mentionEdges: number;
      orphanCount: number;
      domainCounts: Record<string, number>;
    };
  } {
    this.ensureSynced(false);
    const includeArchived = options?.includeArchived === true;
    const includeMentions = options?.includeMentions !== false;
    const includePrivate = options?.includePrivate === true;

    const db = this.database.db;
    const rawNodes = db
      .prepare(`
        SELECT
          n.id,
          n.rel_path,
          n.title,
          n.domain,
          n.type,
          n.project,
          n.status,
          n.visibility,
          n.pinned,
          n.summary,
          n.tags_json,
          n.updated,
          COALESCE(a.access_count, 0) AS access_count,
          CASE WHEN ne.note_id IS NOT NULL THEN 1 ELSE 0 END AS has_embedding
        FROM notes n
        LEFT JOIN access_stats a ON a.note_id = n.id
        LEFT JOIN note_embeddings ne ON ne.note_id = n.id
        WHERE n.status != 'draft'
          AND n.rel_path NOT LIKE '00-Inbox/daily/%'
          AND (? = 1 OR n.visibility != 'private')
          AND (? = 1 OR n.status = 'active')
        ORDER BY n.pinned DESC, COALESCE(a.access_count, 0) DESC, n.updated DESC
      `)
      .all(includePrivate ? 1 : 0, includeArchived ? 1 : 0) as unknown as {
      id: string;
      rel_path: string;
      title: string;
      domain: string;
      type: string;
      project: string | null;
      status: string;
      visibility: string;
      pinned: number;
      summary: string;
      tags_json: string;
      updated: string;
      access_count: number;
      has_embedding: number;
    }[];

    const visibleIds = new Set(rawNodes.map((r) => r.id));
    const degreeMap = new Map<string, number>();
    const explicitPairSet = new Set<string>();
    const edges: {
      srcId: string;
      dstId: string;
      relationType: string;
      isTyped: boolean;
      kind: 'explicit' | 'mention';
      matchCount?: number;
      validUntil?: string;
    }[] = [];

    const rawEdges = db
      .prepare(`
        SELECT src_id, dst_id, relation_type, is_typed, valid_until
        FROM edges
        WHERE dst_id IS NOT NULL
      `)
      .all() as unknown as {
      src_id: string;
      dst_id: string;
      relation_type: string;
      is_typed: number;
      valid_until: string | null;
    }[];

    const seenExplicit = new Set<string>();
    let explicitEdges = 0;
    for (const e of rawEdges) {
      if (e.src_id === e.dst_id) continue;
      if (!visibleIds.has(e.src_id) || !visibleIds.has(e.dst_id)) continue;
      const dedupKey = `${e.src_id}|${e.dst_id}|${e.relation_type}`;
      if (seenExplicit.has(dedupKey)) continue;
      seenExplicit.add(dedupKey);
      explicitEdges++;
      degreeMap.set(e.src_id, (degreeMap.get(e.src_id) ?? 0) + 1);
      degreeMap.set(e.dst_id, (degreeMap.get(e.dst_id) ?? 0) + 1);
      explicitPairSet.add(`${e.src_id}|${e.dst_id}`);
      explicitPairSet.add(`${e.dst_id}|${e.src_id}`);
      edges.push({
        srcId: e.src_id,
        dstId: e.dst_id,
        relationType: e.relation_type || 'related',
        isTyped: e.is_typed === 1,
        kind: 'explicit',
        ...(e.valid_until ? { validUntil: e.valid_until } : {}),
      });
    }

    let mentionEdges = 0;
    if (includeMentions) {
      const rawMentions = db
        .prepare(`SELECT src_id, dst_id, match_count FROM entity_mentions`)
        .all() as unknown as {
        src_id: string;
        dst_id: string;
        match_count: number;
      }[];
      for (const m of rawMentions) {
        if (m.src_id === m.dst_id) continue;
        if (!visibleIds.has(m.src_id) || !visibleIds.has(m.dst_id)) continue;
        if (explicitPairSet.has(`${m.src_id}|${m.dst_id}`)) continue;
        mentionEdges++;
        edges.push({
          srcId: m.src_id,
          dstId: m.dst_id,
          relationType: 'mentions',
          isTyped: false,
          kind: 'mention',
          matchCount: m.match_count,
        });
      }
    }

    const domainCounts: Record<string, number> = {};
    let orphanCount = 0;
    const nodes = rawNodes.map((r) => {
      const degree = degreeMap.get(r.id) ?? 0;
      if (degree === 0) orphanCount++;
      const dom = r.domain || 'other';
      domainCounts[dom] = (domainCounts[dom] ?? 0) + 1;
      let tags: string[] = [];
      try {
        const parsed = JSON.parse(r.tags_json);
        if (Array.isArray(parsed)) tags = parsed.filter((t): t is string => typeof t === 'string');
      } catch {
        // ignore malformed tags
      }
      return {
        id: r.id,
        relPath: r.rel_path,
        title: r.title,
        domain: dom,
        type: r.type,
        ...(r.project ? { project: r.project } : {}),
        status: r.status,
        visibility: r.visibility,
        pinned: r.pinned === 1,
        summary: r.summary,
        tags,
        accessCount: r.access_count,
        hasEmbedding: r.has_embedding === 1,
        degree,
        updated: r.updated,
      };
    });

    nodes.sort((a, b) => b.degree - a.degree || b.accessCount - a.accessCount || a.title.localeCompare(b.title));

    return {
      nodes,
      edges,
      stats: {
        totalNodes: nodes.length,
        explicitEdges,
        mentionEdges,
        orphanCount,
        domainCounts,
      },
    };
  }
}
