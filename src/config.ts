import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DREAM_REASONING_EFFORTS,
  EMBEDDING_PROVIDER_KINDS,
  SNAPSHOT_BACKENDS,
  WORKSPACE_VAULT_DREAM_MODES,
  WORKSPACE_VAULT_EMBEDDING_MODES,
  WORKSPACE_VAULT_ENGINE_MODES,
  type DreamConfig,
  type DreamLlmEndpointConfig,
  type DreamReasoningEffort,
  type EmbeddingConfig,
  type EmbeddingProviderKind,
  type HistoryConfig,
  type SnapshotBackend,
  type WorkspaceVaultBinding,
  type WorkspaceVaultDreamMode,
  type WorkspaceVaultEmbeddingMode,
  type WorkspaceVaultEngineMode,
} from './types.js';
import { atomicWriteFileSync, withVaultWriteLock } from './vault/lock.js';

export interface ResolvedHistoryConfig {
  backend: SnapshotBackend;
  historyPath: string;
  maxRevisionsPerNote: number;
  retentionDays: number;
  maxTotalBytes: number;
}

export interface ResolvedEmbeddingConfig {
  enabled: boolean;
  provider: EmbeddingProviderKind;
  baseUrl: string;
  model: string;
  apiKeyEnv?: string;
  apiKey?: string;
  queryPrefix?: string;
  minSimilarity: number;
  timeoutMs: number;
  batchSize: number;
}

export interface ResolvedDreamConfig {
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
  llm?: DreamLlmEndpointConfig;
}

export interface ObsidiaryConfig {
  vaultPath: string;
  /** Set only for workspace-scoped isolated vaults (Stage 23). Undefined for the global shared vault. */
  workspaceVaultSlug?: string;
  /** Bound project workspace root directory for workspace-scoped vaults (used as fallback anchor root). */
  workspacePath?: string;
  indexPath: string;
  lockPath: string;
  tmpDir: string;
  gitAutoSnapshot: boolean;
  syncDshAgentsMd: boolean;
  dshAgentsMdPath: string;
  memoryMdMaxLines: number;
  memoryMdMaxBytes: number;
  dream: ResolvedDreamConfig;
  embedding: ResolvedEmbeddingConfig;
  history: ResolvedHistoryConfig;
}

export interface PersistedUserConfig {
  vaultPath?: string;
  gitAutoSnapshot?: boolean;
  syncDshAgentsMd?: boolean;
  syncClientHotFiles?: boolean;
  dream?: DreamConfig;
  embedding?: EmbeddingConfig;
  history?: HistoryConfig;
  workspaceVaults?: WorkspaceVaultBinding[];
}

export function isLocalEndpointUrl(rawUrl?: string): boolean {
  if (!rawUrl?.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host === 'host.docker.internal'
    );
  } catch {
    return false;
  }
}

export function getDefaultWorkspaceVaultPath(slug: string): string {
  const cfgDir = path.dirname(getUserConfigPath());
  return toForwardSlash(path.join(cfgDir, 'vaults', slug));
}

export function getDefaultVaultPath(): string {
  return toForwardSlash(path.join(os.homedir(), 'ObsidiaryVault'));
}

export const DEFAULT_VAULT_PATH = getDefaultVaultPath();

export function getUserConfigPath(): string {
  const override = process.env.OBSIDIARY_CONFIG_PATH?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.obsidiary', 'config.json');
}

export function normalizeFsPath(p: string): string {
  const trimmed = p.trim();
  // Normalize Windows drive paths consistently even when running on Linux/macOS (cross-OS Vault sync & tests)
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return path.win32.normalize(trimmed).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }
  const resolved = path.resolve(trimmed).replace(/\\/g, '/').replace(/\/+$/, '');
  // On Windows, drive letters and paths are case-insensitive; normalize drive + case for matching
  if (process.platform === 'win32') {
    return resolved.toLowerCase();
  }
  return resolved;
}

export function toForwardSlash(p: string): string {
  return p.replace(/\\/g, '/');
}

export function formatLocalIsoTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absOffset = Math.abs(offsetMin);
  const tzH = pad(Math.floor(absOffset / 60));
  const tzM = pad(absOffset % 60);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${tzH}:${tzM}`;
}

export function formatLocalDate(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const WINDOWS_RESERVED_FILENAME_REGEX = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export function slugify(input: string): string {
  const trimmed = input.trim().toLowerCase();
  // Preserve CJK characters, ASCII alphanumerics, and hyphens so Chinese filenames stay clean and readable in Obsidian
  const cleaned = trimmed
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  const clipped = cleaned.slice(0, 80) || 'untitled';
  return WINDOWS_RESERVED_FILENAME_REGEX.test(clipped) ? `ws-${clipped}` : clipped;
}

/**
 * Produces an Obsidian-friendly, cross-platform safe note filename stem that preserves
 * original casing, CJK characters, and single spaces so `[[Title]]` resolves natively
 * in Obsidian without turning spaces into hyphens.
 */
export function sanitizeNoteFilename(input: string): string {
  const cleaned = input
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f#[\]^]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+/, '')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!cleaned) return 'untitled';
  const clipped = cleaned.slice(0, 80).replace(/^[. ]+/, '').replace(/[. ]+$/g, '').trim();
  if (!clipped) return 'untitled';
  const baseStem = (clipped.split('.')[0] ?? '').trim();
  if (!WINDOWS_RESERVED_FILENAME_REGEX.test(baseStem)) {
    return clipped;
  }
  return clipped.includes('.') ? `note-${clipped}` : `${clipped} note`;
}

export function toMemoryUri(relPath: string, vaultSlug?: string): string {
  const clean = toForwardSlash(relPath).replace(/\.md$/i, '').replace(/^\/+/, '');
  const slug = vaultSlug?.trim();
  if (slug && slug !== 'global') {
    return `memory://@${slug}/${clean}`;
  }
  return `memory://${clean}`;
}

function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function parseMemoryTarget(target: string): {
  kind: 'id' | 'relPath' | 'title';
  value: string;
  vaultSlug?: string;
} {
  const withoutWikilink = target.trim().replace(/^\[\[/, '').replace(/\]\]$/, '').split('|')[0]?.trim() ?? '';
  const trimmed = withoutWikilink.split('#')[0]?.trim() ?? '';
  if (trimmed.startsWith('memory://')) {
    let rest = trimmed.slice('memory://'.length).replace(/^\/+/, '');
    let vaultSlug: string | undefined;
    if (rest.startsWith('@')) {
      const slashIdx = rest.indexOf('/');
      if (slashIdx > 1) {
        vaultSlug = rest.slice(1, slashIdx).trim();
        rest = rest.slice(slashIdx + 1).replace(/^\/+/, '');
      }
    }
    if (rest.startsWith('id/')) {
      return { kind: 'id', value: rest.slice(3), ...(vaultSlug ? { vaultSlug } : {}) };
    }
    if (rest.startsWith('title/')) {
      return {
        kind: 'title',
        value: safeDecodeUriComponent(rest.slice(6)),
        ...(vaultSlug ? { vaultSlug } : {}),
      };
    }
    const rel = /\.md$/i.test(rest) ? rest : `${rest}.md`;
    return { kind: 'relPath', value: toForwardSlash(rel), ...(vaultSlug ? { vaultSlug } : {}) };
  }
  if (/^(mem|note)_[a-zA-Z0-9_-]+$/.test(trimmed)) {
    return { kind: 'id', value: trimmed };
  }
  if (trimmed.includes('/') || trimmed.includes('\\') || /\.md$/i.test(trimmed)) {
    const rel = /\.md$/i.test(trimmed) ? trimmed : `${trimmed}.md`;
    return { kind: 'relPath', value: toForwardSlash(rel).replace(/^\/+/, '') };
  }
  return { kind: 'title', value: trimmed };
}

function ensureSecureConfigDir(cfgDir: string): void {
  if (process.platform !== 'win32') {
    fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    const resolvedDir = path.resolve(cfgDir);
    const isSharedRoot =
      resolvedDir === path.resolve(os.tmpdir()) ||
      resolvedDir === path.resolve(os.homedir()) ||
      resolvedDir === path.parse(resolvedDir).root;
    if (!isSharedRoot) {
      try {
        fs.chmodSync(cfgDir, 0o700);
      } catch {
        // Ignore chmod failures on filesystems that do not support POSIX permissions
      }
    }
  } else {
    fs.mkdirSync(cfgDir, { recursive: true });
  }
}

export function loadUserConfigStrict(cfgPath = getUserConfigPath()): PersistedUserConfig {
  let raw: string;
  try {
    raw = fs.readFileSync(cfgPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw err;
  }
  if (!raw.trim()) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Refusing to overwrite corrupt config file "${toForwardSlash(cfgPath)}" (invalid JSON: ${detail}). Please repair or restore config.json before saving.`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `Refusing to overwrite corrupt config file "${toForwardSlash(cfgPath)}" (expected a JSON object). Please repair or restore config.json before saving.`,
    );
  }
  return parsed as PersistedUserConfig;
}

export function loadUserConfig(): PersistedUserConfig {
  const cfgPath = getUserConfigPath();
  if (!fs.existsSync(cfgPath)) return {};
  try {
    const raw = fs.readFileSync(cfgPath, 'utf8');
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as PersistedUserConfig)
      : {};
  } catch {
    return {};
  }
}

function writeUserConfigFileUnlocked(cfgPath: string, cfg: PersistedUserConfig): void {
  const cfgDir = path.dirname(cfgPath);
  ensureSecureConfigDir(cfgDir);
  const serialized = JSON.stringify(cfg, null, 2) + '\n';
  if (process.platform !== 'win32') {
    atomicWriteFileSync(cfgPath, serialized, { mode: 0o600 });
    try {
      fs.chmodSync(cfgPath, 0o600);
    } catch {
      // Ignore chmod failures on filesystems that do not support POSIX permissions
    }
  } else {
    atomicWriteFileSync(cfgPath, serialized);
  }
}

export function writeUserConfigFile(cfg: PersistedUserConfig): void {
  const cfgPath = getUserConfigPath();
  ensureSecureConfigDir(path.dirname(cfgPath));
  withVaultWriteLock(`${cfgPath}.lock`, () => {
    writeUserConfigFileUnlocked(cfgPath, cfg);
  });
}

export function saveUserConfig(patch: PersistedUserConfig): void {
  const cfgPath = getUserConfigPath();
  ensureSecureConfigDir(path.dirname(cfgPath));
  withVaultWriteLock(`${cfgPath}.lock`, () => {
    const existing = loadUserConfigStrict(cfgPath);
    const merged: PersistedUserConfig = {
      ...existing,
      ...patch,
      ...(patch.dream !== undefined
        ? { dream: { ...(existing.dream ?? {}), ...patch.dream } }
        : {}),
      ...(patch.embedding !== undefined
        ? { embedding: { ...(existing.embedding ?? {}), ...patch.embedding } }
        : {}),
      ...(patch.history !== undefined
        ? { history: { ...(existing.history ?? {}), ...patch.history } }
        : {}),
    };
    writeUserConfigFileUnlocked(cfgPath, merged);
  });
}

function parseReasoningEffort(raw?: string): DreamReasoningEffort | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().toLowerCase();
  return (DREAM_REASONING_EFFORTS as readonly string[]).includes(clean)
    ? (clean as DreamReasoningEffort)
    : undefined;
}

function resolveDreamLlmConfig(
  persisted?: DreamLlmEndpointConfig,
  override?: DreamLlmEndpointConfig,
): DreamLlmEndpointConfig | undefined {
  const envBase = process.env.OBSIDIARY_DREAM_BASE_URL?.trim();
  const envModel = process.env.OBSIDIARY_DREAM_MODEL?.trim();
  const envApiKey = process.env.OBSIDIARY_DREAM_API_KEY?.trim();
  const envFastModel = process.env.OBSIDIARY_DREAM_FAST_MODEL?.trim();
  const envConsModel = process.env.OBSIDIARY_DREAM_CONSOLIDATION_MODEL?.trim();
  const envReasoning = parseReasoningEffort(process.env.OBSIDIARY_DREAM_REASONING_EFFORT);
  const envFastReasoning = parseReasoningEffort(process.env.OBSIDIARY_DREAM_FAST_REASONING_EFFORT);
  const envConsReasoning = parseReasoningEffort(
    process.env.OBSIDIARY_DREAM_CONSOLIDATION_REASONING_EFFORT,
  );

  const baseSource: Partial<DreamLlmEndpointConfig> = override
    ? override.baseUrl && persisted?.baseUrl && override.baseUrl !== persisted.baseUrl
      ? { ...override }
      : { ...(persisted ?? {}), ...override }
    : { ...(persisted ?? {}) };

  const merged: Partial<DreamLlmEndpointConfig> = {
    ...baseSource,
    ...(envBase ? { baseUrl: envBase } : {}),
    ...(envModel ? { model: envModel } : {}),
    ...(envApiKey ? { apiKey: envApiKey } : {}),
    ...(envFastModel ? { fastModel: envFastModel } : {}),
    ...(envConsModel ? { consolidationModel: envConsModel } : {}),
    ...(envReasoning ? { reasoningEffort: envReasoning } : {}),
    ...(envFastReasoning ? { fastReasoningEffort: envFastReasoning } : {}),
    ...(envConsReasoning ? { consolidationReasoningEffort: envConsReasoning } : {}),
  };

  if (!merged.baseUrl?.trim() || !merged.model?.trim()) {
    return undefined;
  }

  const reasoningEffort = parseReasoningEffort(merged.reasoningEffort);
  const fastReasoningEffort = parseReasoningEffort(merged.fastReasoningEffort);
  const consolidationReasoningEffort = parseReasoningEffort(merged.consolidationReasoningEffort);

  return {
    baseUrl: merged.baseUrl.trim(),
    model: merged.model.trim(),
    ...(merged.apiKeyEnv?.trim() ? { apiKeyEnv: merged.apiKeyEnv.trim() } : {}),
    ...(merged.apiKey?.trim() ? { apiKey: merged.apiKey.trim() } : {}),
    ...(merged.fastModel?.trim() ? { fastModel: merged.fastModel.trim() } : {}),
    ...(merged.consolidationModel?.trim()
      ? { consolidationModel: merged.consolidationModel.trim() }
      : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(fastReasoningEffort ? { fastReasoningEffort } : {}),
    ...(consolidationReasoningEffort ? { consolidationReasoningEffort } : {}),
    ...(merged.fastBaseUrl?.trim() ? { fastBaseUrl: merged.fastBaseUrl.trim() } : {}),
    ...(merged.fastApiKeyEnv?.trim() ? { fastApiKeyEnv: merged.fastApiKeyEnv.trim() } : {}),
    ...(merged.fastApiKey?.trim() ? { fastApiKey: merged.fastApiKey.trim() } : {}),
    ...(typeof merged.timeoutMs === 'number' && merged.timeoutMs > 0
      ? { timeoutMs: merged.timeoutMs }
      : {}),
    ...(typeof merged.maxTokens === 'number' && merged.maxTokens > 0
      ? { maxTokens: merged.maxTokens }
      : {}),
  };
}

function resolveDreamConfig(
  persisted?: DreamConfig,
  override?: DreamConfig,
): ResolvedDreamConfig {
  const src: DreamConfig = {
    ...(persisted ?? {}),
    ...(override ?? {}),
  };
  const llm =
    override && 'llm' in override && override.llm === undefined
      ? undefined
      : resolveDreamLlmConfig(persisted?.llm, override?.llm);

  return {
    enabled: src.enabled ?? true,
    autoTriggerOnStop: src.autoTriggerOnStop ?? true,
    autoTriggerOnSessionStart: src.autoTriggerOnSessionStart ?? true,
    minHours: src.minHours ?? 24,
    scanThrottleMinutes: src.scanThrottleMinutes ?? 10,
    minChangedNotes: src.minChangedNotes ?? 5,
    minPendingDaily: src.minPendingDaily ?? 3,
    quiescenceSeconds: src.quiescenceSeconds ?? 45,
    maxItemsPerCategory: src.maxItemsPerCategory ?? 5,
    tier2HostDelegation: src.tier2HostDelegation ?? true,
    preferredHostSubagentModel: src.preferredHostSubagentModel ?? 'flash_lite',
    ...(llm ? { llm } : {}),
  };
}

function parseEmbeddingProviderKind(raw?: string): EmbeddingProviderKind | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().toLowerCase();
  return (EMBEDDING_PROVIDER_KINDS as readonly string[]).includes(clean)
    ? (clean as EmbeddingProviderKind)
    : undefined;
}

function resolveEmbeddingConfig(
  persisted?: EmbeddingConfig,
  override?: EmbeddingConfig,
): ResolvedEmbeddingConfig {
  const envProvider = parseEmbeddingProviderKind(process.env.OBSIDIARY_EMBEDDING_PROVIDER);
  const envBaseUrl = process.env.OBSIDIARY_EMBEDDING_BASE_URL?.trim();
  const envModel = process.env.OBSIDIARY_EMBEDDING_MODEL?.trim();
  const envApiKey = process.env.OBSIDIARY_EMBEDDING_API_KEY?.trim();
  const envDisabled = process.env.OBSIDIARY_DISABLE_EMBEDDINGS === '1';

  const merged: EmbeddingConfig = {
    ...(persisted ?? {}),
    ...(override ?? {}),
    ...(envProvider ? { provider: envProvider } : {}),
    ...(envBaseUrl ? { baseUrl: envBaseUrl } : {}),
    ...(envModel ? { model: envModel } : {}),
    ...(envApiKey ? { apiKey: envApiKey } : {}),
  };

  const provider: EmbeddingProviderKind =
    override?.provider !== undefined
      ? override.provider
      : envDisabled
        ? 'none'
        : parseEmbeddingProviderKind(merged.provider) ?? 'none';

  const defaultBaseUrl = provider === 'ollama' ? 'http://127.0.0.1:11434' : '';
  const baseUrl = (merged.baseUrl?.trim() || defaultBaseUrl).replace(/\/+$/, '');
  const model = merged.model?.trim() || '';
  const enabled =
    (override?.provider !== undefined ? override.provider !== 'none' : !envDisabled) &&
    merged.enabled !== false &&
    provider !== 'none' &&
    Boolean(baseUrl) &&
    Boolean(model);

  return {
    enabled,
    provider,
    baseUrl,
    model,
    ...(merged.apiKeyEnv?.trim() ? { apiKeyEnv: merged.apiKeyEnv.trim() } : {}),
    ...(merged.apiKey?.trim() ? { apiKey: merged.apiKey.trim() } : {}),
    ...(merged.queryPrefix !== undefined ? { queryPrefix: merged.queryPrefix } : {}),
    minSimilarity:
      typeof merged.minSimilarity === 'number' && merged.minSimilarity >= 0 && merged.minSimilarity <= 1
        ? merged.minSimilarity
        : 0.45,
    timeoutMs:
      typeof merged.timeoutMs === 'number' && merged.timeoutMs > 0 ? merged.timeoutMs : 5000,
    batchSize:
      typeof merged.batchSize === 'number' && merged.batchSize > 0
        ? Math.min(64, Math.floor(merged.batchSize))
        : 16,
  };
}

function parseSnapshotBackend(raw?: string): SnapshotBackend | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().toLowerCase();
  return (SNAPSHOT_BACKENDS as readonly string[]).includes(clean)
    ? (clean as SnapshotBackend)
    : undefined;
}

function resolveDefaultHistoryPath(vaultPath: string): string {
  const envOverride = process.env.OBSIDIARY_HISTORY_PATH?.trim();
  if (envOverride) {
    return path.resolve(envOverride);
  }
  const normalizedVault = normalizeFsPath(vaultPath);
  const normalizedTmp = normalizeFsPath(os.tmpdir());
  // Keep ephemeral test vaults self-contained so test cleanup leaves zero stray files in ~/.obsidiary/history
  if (normalizedVault.startsWith(`${normalizedTmp}/`) || normalizedVault === normalizedTmp) {
    return path.join(vaultPath, '.obsidiary', 'history.sqlite');
  }
  const hash = crypto.createHash('sha1').update(normalizedVault).digest('hex').slice(0, 12);
  return path.join(os.homedir(), '.obsidiary', 'history', `${hash}.sqlite`);
}

function resolveHistoryConfig(
  vaultPath: string,
  persisted?: HistoryConfig,
  override?: HistoryConfig,
  legacyGitOverride?: boolean,
  legacyGitPersisted?: boolean,
  historyPathOverride?: string,
): ResolvedHistoryConfig {
  const src: HistoryConfig = {
    ...(persisted ?? {}),
    ...(override ?? {}),
  };
  const explicitBackend =
    parseSnapshotBackend(override?.backend) ??
    parseSnapshotBackend(process.env.OBSIDIARY_SNAPSHOT_BACKEND) ??
    parseSnapshotBackend(persisted?.backend);

  const backend: SnapshotBackend =
    explicitBackend ??
    (legacyGitOverride === true || (legacyGitOverride === undefined && legacyGitPersisted === true)
      ? 'both'
      : 'sqlite');

  const maxRevisionsPerNote =
    typeof src.maxRevisionsPerNote === 'number' && Number.isFinite(src.maxRevisionsPerNote)
      ? Math.max(1, Math.min(500, Math.floor(src.maxRevisionsPerNote)))
      : 30;
  const retentionDays =
    typeof src.retentionDays === 'number' && Number.isFinite(src.retentionDays)
      ? Math.max(1, Math.min(3650, Math.floor(src.retentionDays)))
      : 90;
  const maxTotalBytes =
    typeof src.maxTotalBytes === 'number' && Number.isFinite(src.maxTotalBytes)
      ? Math.max(256 * 1024, Math.min(2 * 1024 * 1024 * 1024, Math.floor(src.maxTotalBytes)))
      : 50 * 1024 * 1024;

  return {
    backend,
    historyPath: historyPathOverride ? path.resolve(historyPathOverride) : resolveDefaultHistoryPath(vaultPath),
    maxRevisionsPerNote,
    retentionDays,
    maxTotalBytes,
  };
}

export function resolveConfig(
  overrides?: Partial<
    Pick<ObsidiaryConfig, 'vaultPath' | 'gitAutoSnapshot' | 'syncDshAgentsMd'>
  > & {
    syncClientHotFiles?: boolean;
    dream?: DreamConfig;
    embedding?: EmbeddingConfig;
    history?: HistoryConfig;
    historyPath?: string;
  },
): ObsidiaryConfig {
  const userCfg = loadUserConfig();
  const envVault = process.env.OBSIDIARY_VAULT_PATH;
  const vaultPath = path.resolve(
    overrides?.vaultPath ?? envVault ?? userCfg.vaultPath ?? getDefaultVaultPath(),
  );
  const obsidiaryHiddenDir = path.join(vaultPath, '.obsidiary');
  const indexPath = process.env.OBSIDIARY_INDEX_PATH
    ? path.resolve(process.env.OBSIDIARY_INDEX_PATH)
    : path.join(obsidiaryHiddenDir, 'index.sqlite');
  const lockPath = path.join(obsidiaryHiddenDir, '.write.lock');
  const tmpDir = path.join(obsidiaryHiddenDir, '.tmp');
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const dshAgentsMdPath = path.join(dshHome, 'AGENTS.md');
  const history = resolveHistoryConfig(
    vaultPath,
    userCfg.history,
    overrides?.history,
    overrides?.gitAutoSnapshot,
    userCfg.gitAutoSnapshot,
    overrides?.historyPath,
  );
  const gitAutoSnapshot =
    overrides?.gitAutoSnapshot !== undefined
      ? overrides.gitAutoSnapshot
      : history.backend === 'git' || history.backend === 'both';

  return {
    vaultPath,
    indexPath,
    lockPath,
    tmpDir,
    gitAutoSnapshot,
    syncDshAgentsMd:
      overrides?.syncClientHotFiles ??
      overrides?.syncDshAgentsMd ??
      userCfg.syncClientHotFiles ??
      userCfg.syncDshAgentsMd ??
      true,
    dshAgentsMdPath,
    memoryMdMaxLines: 200,
    memoryMdMaxBytes: 16 * 1024,
    dream: resolveDreamConfig(userCfg.dream, overrides?.dream),
    embedding: resolveEmbeddingConfig(userCfg.embedding, overrides?.embedding),
    history,
  };
}

/**
 * Resolves effective per-vault Auto-Dream and Embedding policies, staying backward-compatible
 * with preset-only bindings that only specify `engineMode`.
 */
export function resolveEffectiveWorkspaceVaultPolicies(
  binding: Pick<WorkspaceVaultBinding, 'engineMode' | 'dreamMode' | 'embeddingMode'>,
): {
  engineMode: WorkspaceVaultEngineMode;
  dreamMode: WorkspaceVaultDreamMode;
  embeddingMode: WorkspaceVaultEmbeddingMode;
} {
  const baseEngine: WorkspaceVaultEngineMode = (
    WORKSPACE_VAULT_ENGINE_MODES as readonly string[]
  ).includes(binding.engineMode)
    ? binding.engineMode
    : 'inherit';

  const dreamMode: WorkspaceVaultDreamMode =
    binding.dreamMode && (WORKSPACE_VAULT_DREAM_MODES as readonly string[]).includes(binding.dreamMode)
      ? binding.dreamMode
      : baseEngine;

  const embeddingMode: WorkspaceVaultEmbeddingMode =
    binding.embeddingMode &&
    (WORKSPACE_VAULT_EMBEDDING_MODES as readonly string[]).includes(binding.embeddingMode)
      ? binding.embeddingMode
      : baseEngine === 'inherit'
        ? 'inherit'
        : 'local-only';

  const engineMode: WorkspaceVaultEngineMode =
    dreamMode === 'inherit' && embeddingMode === 'inherit'
      ? 'inherit'
      : dreamMode === 'host-tier2'
        ? 'host-tier2'
        : dreamMode === 'inherit'
          ? 'inherit'
          : 'local-only';

  return { engineMode, dreamMode, embeddingMode };
}

/**
 * Resolves an isolated ObsidiaryConfig for a workspace-bound vault:
 * - Always disables global managed client hot-file syncing (syncDshAgentsMd=false) so local vaults never leak into ~/.dsh/AGENTS.md.
 * - Independently applies `dreamMode` (`local-only` | `host-tier2` | `inherit`) and `embeddingMode` (`local-only` | `inherit` | `off`),
 *   reusing global credentials/endpoints without duplicating API key forms.
 */
export function resolveWorkspaceVaultConfig(
  binding: WorkspaceVaultBinding,
  baseConfig?: ObsidiaryConfig,
): ObsidiaryConfig {
  const base = baseConfig ?? resolveConfig({ syncDshAgentsMd: false });
  const wsVaultPath = path.resolve(binding.vaultPath);
  const wsObsidiaryDir = path.join(wsVaultPath, '.obsidiary');
  const wsIndexPath = path.join(wsObsidiaryDir, 'index.sqlite');
  const wsHistoryPath = path.join(wsObsidiaryDir, 'history.sqlite');
  const resolved = resolveConfig({
    vaultPath: wsVaultPath,
    syncDshAgentsMd: false,
    dream: base.dream,
    embedding: base.embedding,
    history: base.history,
    historyPath: wsHistoryPath,
  });

  const { dreamMode, embeddingMode } = resolveEffectiveWorkspaceVaultPolicies(binding);

  let embedding: ResolvedEmbeddingConfig = resolved.embedding;
  if (embeddingMode === 'off') {
    embedding = {
      ...resolved.embedding,
      enabled: false,
      provider: 'none',
    };
  } else if (embeddingMode === 'local-only') {
    const allowLocalEmbedding =
      resolved.embedding.enabled && isLocalEndpointUrl(resolved.embedding.baseUrl);
    embedding = allowLocalEmbedding
      ? resolved.embedding
      : {
          ...resolved.embedding,
          enabled: false,
          provider: 'none',
        };
  }

  let dream: ResolvedDreamConfig = resolved.dream;
  if (dreamMode === 'local-only') {
    const allowLocalDreamLlm = Boolean(
      resolved.dream.llm && isLocalEndpointUrl(resolved.dream.llm.baseUrl),
    );
    let clampedLlm: DreamLlmEndpointConfig | undefined;
    if (allowLocalDreamLlm && resolved.dream.llm) {
      clampedLlm = { ...resolved.dream.llm };
      if (clampedLlm.fastBaseUrl && !isLocalEndpointUrl(clampedLlm.fastBaseUrl)) {
        delete clampedLlm.fastBaseUrl;
        delete clampedLlm.fastApiKey;
        delete clampedLlm.fastApiKeyEnv;
      }
    }
    dream = {
      ...resolved.dream,
      tier2HostDelegation: false,
      ...(clampedLlm ? { llm: clampedLlm } : { llm: undefined }),
    };
  } else if (dreamMode === 'host-tier2') {
    dream = {
      ...resolved.dream,
      llm: undefined,
      tier2HostDelegation: true,
    };
  }

  return {
    ...resolved,
    indexPath: wsIndexPath,
    history: {
      ...resolved.history,
      historyPath: wsHistoryPath,
    },
    workspaceVaultSlug: binding.slug,
    workspacePath: binding.workspacePath,
    syncDshAgentsMd: false,
    embedding,
    dream,
  };
}

/**
 * Resolves config for an arbitrary vaultPath, automatically applying Workspace Vault isolation
 * (including `local-only` zero-cloud-egress clamping) whenever `vaultPath` belongs to a registered Workspace Vault.
 */
export function resolveEffectiveConfigForVaultPath(vaultPath: string): ObsidiaryConfig {
  const persisted = loadUserConfig();
  const list = Array.isArray(persisted.workspaceVaults) ? persisted.workspaceVaults : [];
  const normTarget = normalizeFsPath(vaultPath);
  const matched = list.find(
    (b) =>
      b &&
      typeof b.vaultPath === 'string' &&
      b.vaultPath.trim() &&
      normalizeFsPath(b.vaultPath) === normTarget,
  );
  if (matched) {
    return resolveWorkspaceVaultConfig(matched);
  }
  return resolveConfig({ vaultPath });
}
