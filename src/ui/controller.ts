import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_TARGETS,
  connectTargets,
  detectInstalledAgents,
  disconnectTargets,
  resolveDefaultConnectEnv,
  type AgentTarget,
  type ConnectEnvironment,
} from '../adapters/connect.js';
import {
  getDefaultVaultPath,
  getUserConfigPath,
  loadUserConfig,
  resolveConfig,
  resolveWorkspaceVaultConfig,
  toForwardSlash,
  writeUserConfigFile,
  type PersistedUserConfig,
} from '../config.js';
import { getObsidiaryProjectRoot, runDoctorReport } from '../governance/doctor.js';
import { evaluateDreamGate, readDreamPending } from '../governance/dream-gate.js';
import { isLocalBaseUrl, resolveDreamTier } from '../governance/dream-llm.js';
import { runDreamWorker } from '../governance/dream-worker.js';
import { ObsidiaryService } from '../governance/service.js';
import {
  createWorkspaceVault,
  findWorkspaceVaultByRef,
  inspectWorkspaceVaultSummaries,
  removeWorkspaceVault,
  syncAllVaultsToObsidian,
  updateWorkspaceVault,
  type WorkspaceVaultRouter,
} from '../governance/workspace-vaults.js';
import { formatObsidianRegistryNote } from '../vault/obsidian-registry.js';
import {
  cleanPreRecallInput,
  compactPreRecallNoteExcerpt,
  isTrivialInput,
  PRE_RECALL_MAX_PER_NOTE_CHARS,
  PRE_RECALL_MAX_TOTAL_CHARS,
  PRE_RECALL_MIN_FINAL_SCORE,
  PRE_RECALL_MIN_PPR_ONLY_SCORE,
  PRE_RECALL_MIN_VECTOR_ONLY_SCORE,
  PRE_RECALL_VECTOR_TIMEOUT_MS,
  selectPreRecallHits,
} from '../hooks/pre-recall-core.js';
import {
  getEmbeddingCoverageStats,
  HttpEmbeddingProvider,
} from '../index/embeddings.js';
import {
  DREAM_REASONING_EFFORTS,
  EMBEDDING_PROVIDER_KINDS,
  MEMORY_DOMAINS,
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
  type MemoryDomain,
  type SnapshotBackend,
  type WorkspaceVaultBinding,
  type WorkspaceVaultDreamMode,
  type WorkspaceVaultEmbeddingMode,
  type WorkspaceVaultEngineMode,
} from '../types.js';
import {
  getVaultGitCommitDetail,
  listVaultGitHistory,
  restoreVaultFileFromGit,
} from '../vault/git-history.js';
import { readParsedNote, tryGitSnapshot } from '../vault/store.js';
import { openBrowserUrl } from './http-server.js';

export const CONTROL_PLANE_ACTIONS = [
  'get_dashboard_state',
  'get_graph_snapshot',
  'run_doctor',
  'save_config',
  'test_dream_llm',
  'test_embedding',
  'list_ollama_models',
  'run_embed',
  'run_reindex',
  'detect_agents',
  'run_connect',
  'disconnect_agents',
  'init_vault',
  'run_dream',
  'simulate_recall',
  'list_archive',
  'preview_note',
  'restore_archive',
  'delete_note',
  'list_history',
  'history_detail',
  'restore_history',
  'prune_history',
  'delete_history',
  'list_git_history',
  'git_commit_detail',
  'git_restore_file',
  'list_workspace_vaults',
  'create_workspace_vault',
  'update_workspace_vault',
  'remove_workspace_vault',
  'sync_obsidian_vaults',
  'open_web_ui',
] as const;

export type ControlPlaneAction = (typeof CONTROL_PLANE_ACTIONS)[number];

export interface ControlPlaneContext {
  service: ObsidiaryService;
  router?: WorkspaceVaultRouter;
  projectRoot?: string;
  connectEnv?: ConnectEnvironment;
  surface: 'mcp-app' | 'web-http';
  ensureWebUiUrl?: () => Promise<string | undefined>;
  openBrowser?: (url: string) => boolean;
}

function maskSecret(secret?: string): string | undefined {
  const clean = secret?.trim();
  if (!clean) return undefined;
  if (clean.length <= 6) return '••••••';
  return `${clean.slice(0, 3)}••••${clean.slice(-4)}`;
}

function envVarPresent(envName?: string): boolean {
  const name = envName?.trim();
  if (!name) return false;
  return Boolean(process.env[name]?.trim());
}

function parseReasoningEffort(raw: unknown): DreamReasoningEffort | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase();
  return (DREAM_REASONING_EFFORTS as readonly string[]).includes(clean)
    ? (clean as DreamReasoningEffort)
    : undefined;
}

function parseProviderKind(raw: unknown): EmbeddingProviderKind | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase();
  return (EMBEDDING_PROVIDER_KINDS as readonly string[]).includes(clean)
    ? (clean as EmbeddingProviderKind)
    : undefined;
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function asOptionalString(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const t = val.trim();
  return t.length > 0 ? t : undefined;
}

function asOptionalNumber(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '' && Number.isFinite(Number(val))) {
    return Number(val);
  }
  return undefined;
}

function asOptionalBoolean(val: unknown): boolean | undefined {
  if (typeof val === 'boolean') return val;
  if (val === 'true' || val === '1') return true;
  if (val === 'false' || val === '0') return false;
  return undefined;
}

function expandHomePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function buildSanitizedConfigView(service: ObsidiaryService) {
  const persisted = loadUserConfig();
  const effective = service.config;
  const dreamTier = resolveDreamTier(effective);

  const persistedLlm = persisted.dream?.llm;
  const effectiveLlm = effective.dream.llm;
  const persistedEmb = persisted.embedding;
  const effectiveEmb = effective.embedding;

  return {
    configPath: toForwardSlash(getUserConfigPath()),
    vaultPath: toForwardSlash(effective.vaultPath),
    gitAutoSnapshot: effective.gitAutoSnapshot,
    syncDshAgentsMd: effective.syncDshAgentsMd,
    history: {
      backend: effective.history.backend,
      historyPath: toForwardSlash(effective.history.historyPath),
      maxRevisionsPerNote: effective.history.maxRevisionsPerNote,
      retentionDays: effective.history.retentionDays,
      maxTotalBytes: effective.history.maxTotalBytes,
    },
    dream: {
      activeTier: dreamTier.tier,
      activeSummary: dreamTier.summary,
      enabled: effective.dream.enabled,
      autoTriggerOnStop: effective.dream.autoTriggerOnStop,
      autoTriggerOnSessionStart: effective.dream.autoTriggerOnSessionStart,
      minHours: effective.dream.minHours,
      scanThrottleMinutes: effective.dream.scanThrottleMinutes,
      minChangedNotes: effective.dream.minChangedNotes,
      minPendingDaily: effective.dream.minPendingDaily,
      quiescenceSeconds: effective.dream.quiescenceSeconds,
      maxItemsPerCategory: effective.dream.maxItemsPerCategory,
      tier2HostDelegation: effective.dream.tier2HostDelegation,
      preferredHostSubagentModel: effective.dream.preferredHostSubagentModel,
      llm: effectiveLlm
        ? {
            configured: true,
            baseUrl: effectiveLlm.baseUrl,
            model: effectiveLlm.model,
            fastModel: effectiveLlm.fastModel ?? '',
            consolidationModel: effectiveLlm.consolidationModel ?? '',
            reasoningEffort: effectiveLlm.reasoningEffort ?? '',
            fastReasoningEffort: effectiveLlm.fastReasoningEffort ?? 'none',
            consolidationReasoningEffort: effectiveLlm.consolidationReasoningEffort ?? 'low',
            timeoutMs: effectiveLlm.timeoutMs ?? 30_000,
            maxTokens: effectiveLlm.maxTokens ?? 1200,
            apiKeyEnv: effectiveLlm.apiKeyEnv ?? '',
            envKeyPresent: envVarPresent(effectiveLlm.apiKeyEnv),
            hasInlineApiKey: Boolean(persistedLlm?.apiKey?.trim()),
            inlineApiKeyMasked: maskSecret(persistedLlm?.apiKey),
            envOverrideActive: Boolean(
              process.env.OBSIDIARY_DREAM_BASE_URL ||
                process.env.OBSIDIARY_DREAM_MODEL ||
                process.env.OBSIDIARY_DREAM_API_KEY,
            ),
            isLocal: isLocalBaseUrl(effectiveLlm.baseUrl),
          }
        : {
            configured: false,
            baseUrl: '',
            model: '',
            fastModel: '',
            consolidationModel: '',
            reasoningEffort: '',
            fastReasoningEffort: 'none',
            consolidationReasoningEffort: 'low',
            timeoutMs: 30_000,
            maxTokens: 1200,
            apiKeyEnv: '',
            envKeyPresent: false,
            hasInlineApiKey: false,
            inlineApiKeyMasked: undefined,
            envOverrideActive: false,
            isLocal: false,
          },
    },
    embedding: {
      enabled: effectiveEmb.enabled,
      provider: effectiveEmb.provider,
      baseUrl: effectiveEmb.baseUrl,
      model: effectiveEmb.model,
      apiKeyEnv: effectiveEmb.apiKeyEnv ?? '',
      envKeyPresent: envVarPresent(effectiveEmb.apiKeyEnv),
      hasInlineApiKey: Boolean(persistedEmb?.apiKey?.trim()),
      inlineApiKeyMasked: maskSecret(persistedEmb?.apiKey),
      envOverrideActive: Boolean(
        process.env.OBSIDIARY_EMBEDDING_PROVIDER ||
          process.env.OBSIDIARY_EMBEDDING_BASE_URL ||
          process.env.OBSIDIARY_EMBEDDING_MODEL ||
          process.env.OBSIDIARY_EMBEDDING_API_KEY,
      ),
      queryPrefix: effectiveEmb.queryPrefix ?? '',
      minSimilarity: effectiveEmb.minSimilarity,
      timeoutMs: effectiveEmb.timeoutMs,
      batchSize: effectiveEmb.batchSize,
      isLocal: effectiveEmb.baseUrl ? isLocalBaseUrl(effectiveEmb.baseUrl) : false,
    },
  };
}

function writeFullUserConfig(nextCfg: PersistedUserConfig): void {
  writeUserConfigFile(nextCfg);
}

const ALLOWED_API_KEY_ENV_RE =
  /^(?:[A-Z][A-Z0-9_]*_API_KEY|(?:OPENAI|DEEPSEEK|OPENROUTER|SILICONFLOW|ANTHROPIC|GEMINI|GOOGLE|OLLAMA|VLLM|GROQ|MISTRAL|TOGETHER|FIREWORKS|MOONSHOT|DASHSCOPE|ZHIPU|BAILIAN|OBSIDIARY|LLM|EMBEDDING|TEST)[A-Z0-9_]*_(?:KEY|TOKEN))$/;

const BLOCKED_API_KEY_ENV_RE =
  /(?:^|_)(?:AWS|AZURE_CLIENT|GITHUB|GH|GITLAB|NPM|PYPI|DOCKER|SSH|PG|POSTGRES|MYSQL|MONGO|REDIS|DATABASE|DB|STRIPE|SLACK|DISCORD|TELEGRAM|SECRET|PASSWORD|PASSWD|COOKIE|SESSION|PRIVATE)(?:_|$)/;

function validateApiKeyEnvName(rawName: string): { ok: true } | { ok: false; error: string } {
  if (!ALLOWED_API_KEY_ENV_RE.test(rawName) || BLOCKED_API_KEY_ENV_RE.test(rawName)) {
    return {
      ok: false,
      error: `不支持的环境变量名 "${rawName}"：仅允许标准模型 API Key 环境变量（如 OPENAI_API_KEY、DEEPSEEK_API_KEY、*_API_KEY）。`,
    };
  }
  return { ok: true };
}

function sameHttpOrigin(urlA?: string, urlB?: string): boolean {
  const a = urlA?.trim();
  const b = urlB?.trim();
  if (!a || !b) return false;
  try {
    const parsedA = new URL(a);
    const parsedB = new URL(b);
    if (
      (parsedA.protocol !== 'http:' && parsedA.protocol !== 'https:') ||
      (parsedB.protocol !== 'http:' && parsedB.protocol !== 'https:')
    ) {
      return false;
    }
    return parsedA.origin === parsedB.origin;
  } catch {
    return false;
  }
}

function validateHttpEndpointUrl(rawUrl: string): { ok: true } | { ok: false; error: string } {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        ok: false,
        error: `不支持的 URL 协议 "${parsed.protocol}"，仅允许 http:// 或 https:// 端点地址。`,
      };
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      error: `无效的端点 URL：${rawUrl}`,
    };
  }
}

function saveControlPlaneConfig(service: ObsidiaryService, params: Record<string, unknown>) {
  const existing = loadUserConfig();
  const next: PersistedUserConfig = { ...existing };

  const gitAutoSnapshot = asOptionalBoolean(params.gitAutoSnapshot);
  if (gitAutoSnapshot !== undefined) {
    next.gitAutoSnapshot = gitAutoSnapshot;
  }
  const syncDshAgentsMd = asOptionalBoolean(params.syncDshAgentsMd);
  if (syncDshAgentsMd !== undefined) {
    next.syncDshAgentsMd = syncDshAgentsMd;
  }

  if (params.history !== undefined) {
    const hIn = asRecord(params.history);
    const nextHist: HistoryConfig = { ...(existing.history ?? {}) };
    const backendRaw = asOptionalString(hIn.backend)?.toLowerCase();
    if (backendRaw && (SNAPSHOT_BACKENDS as readonly string[]).includes(backendRaw)) {
      nextHist.backend = backendRaw as SnapshotBackend;
      next.gitAutoSnapshot = backendRaw === 'git' || backendRaw === 'both';
    }
    const maxRev = asOptionalNumber(hIn.maxRevisionsPerNote);
    if (maxRev !== undefined) {
      nextHist.maxRevisionsPerNote = Math.max(1, Math.min(500, Math.floor(maxRev)));
    }
    const retDays = asOptionalNumber(hIn.retentionDays);
    if (retDays !== undefined) {
      nextHist.retentionDays = Math.max(1, Math.min(3650, Math.floor(retDays)));
    }
    const maxBytes = asOptionalNumber(hIn.maxTotalBytes);
    if (maxBytes !== undefined) {
      nextHist.maxTotalBytes = Math.max(256 * 1024, Math.min(2 * 1024 * 1024 * 1024, Math.floor(maxBytes)));
    }
    next.history = nextHist;
  }

  if (params.dream !== undefined) {
    const dIn = asRecord(params.dream);
    const nextDream: DreamConfig = { ...(existing.dream ?? {}) };

    const enabled = asOptionalBoolean(dIn.enabled);
    if (enabled !== undefined) nextDream.enabled = enabled;
    const autoStop = asOptionalBoolean(dIn.autoTriggerOnStop);
    if (autoStop !== undefined) nextDream.autoTriggerOnStop = autoStop;
    const autoSession = asOptionalBoolean(dIn.autoTriggerOnSessionStart);
    if (autoSession !== undefined) nextDream.autoTriggerOnSessionStart = autoSession;
    const tier2 = asOptionalBoolean(dIn.tier2HostDelegation);
    if (tier2 !== undefined) nextDream.tier2HostDelegation = tier2;

    const hostModel = asOptionalString(dIn.preferredHostSubagentModel);
    if (hostModel === 'flash_lite' || hostModel === 'flash' || hostModel === 'inherit') {
      nextDream.preferredHostSubagentModel = hostModel;
    }

    const minHours = asOptionalNumber(dIn.minHours);
    if (minHours !== undefined) nextDream.minHours = Math.max(0, Math.min(720, minHours));
    const scanThrottle = asOptionalNumber(dIn.scanThrottleMinutes);
    if (scanThrottle !== undefined) {
      nextDream.scanThrottleMinutes = Math.max(0, Math.min(1440, Math.floor(scanThrottle)));
    }
    const minChanged = asOptionalNumber(dIn.minChangedNotes);
    if (minChanged !== undefined) {
      nextDream.minChangedNotes = Math.max(1, Math.min(500, Math.floor(minChanged)));
    }
    const minPending = asOptionalNumber(dIn.minPendingDaily);
    if (minPending !== undefined) {
      nextDream.minPendingDaily = Math.max(1, Math.min(100, Math.floor(minPending)));
    }
    const quiescence = asOptionalNumber(dIn.quiescenceSeconds);
    if (quiescence !== undefined) {
      nextDream.quiescenceSeconds = Math.max(0, Math.min(600, Math.floor(quiescence)));
    }
    const maxItems = asOptionalNumber(dIn.maxItemsPerCategory);
    if (maxItems !== undefined) {
      nextDream.maxItemsPerCategory = Math.max(1, Math.min(20, Math.floor(maxItems)));
    }

    if (dIn.clearLlm === true) {
      delete nextDream.llm;
    } else if (dIn.llm !== undefined) {
      const llmIn = asRecord(dIn.llm);
      const baseUrl = asOptionalString(llmIn.baseUrl);
      const model = asOptionalString(llmIn.model);
      if (!baseUrl || !model) {
        throw new Error('启用 Tier 1 LLM 需要同时填写 Base URL 和 Model');
      }
      const urlCheck = validateHttpEndpointUrl(baseUrl);
      if (!urlCheck.ok) {
        throw new Error(urlCheck.error);
      }

      const prevLlm = existing.dream?.llm;
      const mergedLlm: DreamLlmEndpointConfig = {
        baseUrl,
        model,
      };

      const fastModel = asOptionalString(llmIn.fastModel);
      if (fastModel) mergedLlm.fastModel = fastModel;
      const consModel = asOptionalString(llmIn.consolidationModel);
      if (consModel) mergedLlm.consolidationModel = consModel;

      const fastEffort = parseReasoningEffort(llmIn.fastReasoningEffort);
      if (fastEffort) mergedLlm.fastReasoningEffort = fastEffort;
      const consEffort = parseReasoningEffort(llmIn.consolidationReasoningEffort);
      if (consEffort) mergedLlm.consolidationReasoningEffort = consEffort;

      // Preserve unrendered CLI/manual LLM fields unless explicitly supplied
      const timeoutMs = asOptionalNumber(llmIn.timeoutMs);
      if (timeoutMs !== undefined && timeoutMs >= 1000) {
        mergedLlm.timeoutMs = Math.min(180_000, Math.floor(timeoutMs));
      } else if (llmIn.timeoutMs === undefined && prevLlm?.timeoutMs !== undefined) {
        mergedLlm.timeoutMs = prevLlm.timeoutMs;
      }
      const maxTokens = asOptionalNumber(llmIn.maxTokens);
      if (maxTokens !== undefined && maxTokens >= 64) {
        mergedLlm.maxTokens = Math.min(16_384, Math.floor(maxTokens));
      } else if (llmIn.maxTokens === undefined && prevLlm?.maxTokens !== undefined) {
        mergedLlm.maxTokens = prevLlm.maxTokens;
      }
      if (llmIn.reasoningEffort === undefined && prevLlm?.reasoningEffort) {
        mergedLlm.reasoningEffort = prevLlm.reasoningEffort;
      }
      if (llmIn.fastBaseUrl === undefined && prevLlm?.fastBaseUrl) {
        mergedLlm.fastBaseUrl = prevLlm.fastBaseUrl;
        if (prevLlm.fastApiKeyEnv) mergedLlm.fastApiKeyEnv = prevLlm.fastApiKeyEnv;
        if (prevLlm.fastApiKey) mergedLlm.fastApiKey = prevLlm.fastApiKey;
      }

      const apiKeyEnv = asOptionalString(llmIn.apiKeyEnv);
      if (apiKeyEnv) {
        const envCheck = validateApiKeyEnvName(apiKeyEnv);
        if (!envCheck.ok) {
          throw new Error(envCheck.error);
        }
        mergedLlm.apiKeyEnv = apiKeyEnv;
      }

      const keyAction = asOptionalString(llmIn.apiKeyAction) ?? 'keep';
      if (keyAction === 'set') {
        const rawKey = asOptionalString(llmIn.apiKey);
        if (rawKey) {
          mergedLlm.apiKey = rawKey;
        }
      } else if (
        keyAction === 'keep' &&
        prevLlm?.apiKey?.trim() &&
        sameHttpOrigin(baseUrl, prevLlm.baseUrl)
      ) {
        mergedLlm.apiKey = prevLlm.apiKey.trim();
      }
      // keyAction === 'clear' or cross-origin baseUrl change leaves mergedLlm.apiKey undefined

      nextDream.llm = mergedLlm;
    }

    next.dream = nextDream;
  }

  if (params.embedding !== undefined) {
    const eIn = asRecord(params.embedding);
    const prevEmb = existing.embedding;
    const provider = parseProviderKind(eIn.provider) ?? prevEmb?.provider ?? 'none';

    const rawEmbBaseUrl = asOptionalString(eIn.baseUrl);
    if (rawEmbBaseUrl) {
      const urlCheck = validateHttpEndpointUrl(rawEmbBaseUrl);
      if (!urlCheck.ok) {
        throw new Error(urlCheck.error);
      }
    }

    if (provider === 'none' || eIn.enabled === false) {
      const nextEmb: EmbeddingConfig = {
        ...(prevEmb ?? {}),
        enabled: false,
        provider: 'none',
      };
      next.embedding = nextEmb;
    } else {
      const baseUrl =
        rawEmbBaseUrl ??
        (provider === 'ollama' ? 'http://127.0.0.1:11434' : prevEmb?.baseUrl ?? '');
      const model = asOptionalString(eIn.model) ?? prevEmb?.model ?? '';
      if (!baseUrl || !model) {
        throw new Error('启用语义向量检索需要同时填写端点 URL 和模型名');
      }
      const urlCheck = validateHttpEndpointUrl(baseUrl);
      if (!urlCheck.ok) {
        throw new Error(urlCheck.error);
      }

      const nextEmb: EmbeddingConfig = {
        enabled: true,
        provider,
        baseUrl,
        model,
      };

      const apiKeyEnv = asOptionalString(eIn.apiKeyEnv);
      if (apiKeyEnv) {
        const envCheck = validateApiKeyEnvName(apiKeyEnv);
        if (!envCheck.ok) {
          throw new Error(envCheck.error);
        }
        nextEmb.apiKeyEnv = apiKeyEnv;
      }

      const keyAction = asOptionalString(eIn.apiKeyAction) ?? 'keep';
      if (keyAction === 'set') {
        const rawKey = asOptionalString(eIn.apiKey);
        if (rawKey) nextEmb.apiKey = rawKey;
      } else if (
        keyAction === 'keep' &&
        prevEmb?.apiKey?.trim() &&
        sameHttpOrigin(baseUrl, prevEmb.baseUrl)
      ) {
        nextEmb.apiKey = prevEmb.apiKey.trim();
      }

      if (typeof eIn.queryPrefix === 'string') {
        if (eIn.queryPrefix.length > 0) {
          nextEmb.queryPrefix = eIn.queryPrefix;
        }
      } else if (prevEmb?.queryPrefix !== undefined) {
        nextEmb.queryPrefix = prevEmb.queryPrefix;
      }

      const minSim = asOptionalNumber(eIn.minSimilarity);
      if (minSim !== undefined) {
        nextEmb.minSimilarity = Math.max(0.05, Math.min(0.95, Number(minSim.toFixed(2))));
      } else if (prevEmb?.minSimilarity !== undefined) {
        nextEmb.minSimilarity = prevEmb.minSimilarity;
      }

      const timeoutMs = asOptionalNumber(eIn.timeoutMs);
      if (timeoutMs !== undefined) {
        nextEmb.timeoutMs = Math.max(300, Math.min(60_000, Math.floor(timeoutMs)));
      } else if (prevEmb?.timeoutMs !== undefined) {
        nextEmb.timeoutMs = prevEmb.timeoutMs;
      }

      const batchSize = asOptionalNumber(eIn.batchSize);
      if (batchSize !== undefined) {
        nextEmb.batchSize = Math.max(1, Math.min(64, Math.floor(batchSize)));
      } else if (prevEmb?.batchSize !== undefined) {
        nextEmb.batchSize = prevEmb.batchSize;
      }

      next.embedding = nextEmb;
    }
  }

  writeFullUserConfig(next);
  const reloaded = resolveConfig({ vaultPath: service.config.vaultPath });
  service.reloadConfig(reloaded);
  return {
    saved: true,
    config: buildSanitizedConfigView(service),
  };
}

async function testDreamLlmConnection(service: ObsidiaryService, params: Record<string, unknown>) {
  const startedAt = Date.now();
  const persistedLlm = loadUserConfig().dream?.llm;
  const baseUrl = (asOptionalString(params.baseUrl) ?? service.config.dream.llm?.baseUrl ?? '').replace(
    /\/+$/,
    '',
  );
  const model = asOptionalString(params.model) ?? service.config.dream.llm?.model ?? '';
  if (!baseUrl || !model) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: '请先填写 Base URL 和 Model 再测试连接。',
    };
  }
  const urlCheck = validateHttpEndpointUrl(baseUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: urlCheck.error,
    };
  }

  const apiKeyEnv = asOptionalString(params.apiKeyEnv);
  if (apiKeyEnv) {
    const envCheck = validateApiKeyEnvName(apiKeyEnv);
    if (!envCheck.ok) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: envCheck.error,
      };
    }
  }
  const keyAction = asOptionalString(params.apiKeyAction) ?? 'keep';
  let resolvedKey: string | undefined;
  let keyBlockedCrossOrigin = false;
  if (apiKeyEnv && process.env[apiKeyEnv]?.trim()) {
    resolvedKey = process.env[apiKeyEnv]!.trim();
  }
  if (!resolvedKey) {
    if (keyAction === 'set') {
      resolvedKey = asOptionalString(params.apiKey);
    } else if (keyAction === 'keep') {
      if (persistedLlm?.apiKey?.trim() && sameHttpOrigin(baseUrl, persistedLlm.baseUrl)) {
        resolvedKey = persistedLlm.apiKey.trim();
      } else if (
        service.config.dream.llm?.apiKey?.trim() &&
        sameHttpOrigin(baseUrl, service.config.dream.llm.baseUrl)
      ) {
        resolvedKey = service.config.dream.llm.apiKey.trim();
      } else if (persistedLlm?.apiKey?.trim() || service.config.dream.llm?.apiKey?.trim()) {
        keyBlockedCrossOrigin = true;
      }
    }
  }

  if (!isLocalBaseUrl(baseUrl) && !resolvedKey) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: keyBlockedCrossOrigin
        ? '端点域名已变更，出于安全考虑不会向新地址复用旧的已保存 API Key；请重新填写 API Key 或环境变量名。'
        : apiKeyEnv
          ? `未检测到环境变量 ${apiKeyEnv} 的值，且未填写直存 API Key。`
          : '非本机端点必须填写 API Key 或有效的环境变量名。',
    };
  }

  const endpoint = baseUrl.endsWith('/chat/completions')
    ? baseUrl
    : `${baseUrl}/chat/completions`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (resolvedKey) {
    headers.Authorization = `Bearer ${resolvedKey}`;
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        max_tokens: 16,
        temperature: 0,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      return {
        ok: false,
        status: res.status,
        latencyMs,
        endpoint,
        model,
        error: `HTTP ${res.status}: ${errBody.slice(0, 240) || res.statusText}`,
      };
    }
    const data = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
      model?: string;
    };
    const reply = data.choices?.[0]?.message?.content?.trim() ?? '';
    return {
      ok: true,
      status: res.status,
      latencyMs,
      endpoint,
      model: data.model ?? model,
      reply: reply.slice(0, 120) || '(empty response)',
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      endpoint,
      model,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function testEmbeddingConnection(service: ObsidiaryService, params: Record<string, unknown>) {
  const startedAt = Date.now();
  const persistedEmb = loadUserConfig().embedding;
  const provider =
    parseProviderKind(params.provider) ?? service.config.embedding.provider;
  if (provider === 'none') {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: '当前语义向量后端为关闭状态（none）。',
    };
  }

  const baseUrl = (
    asOptionalString(params.baseUrl) ??
    (provider === 'ollama' ? 'http://127.0.0.1:11434' : service.config.embedding.baseUrl)
  ).replace(/\/+$/, '');
  const model = asOptionalString(params.model) ?? service.config.embedding.model;
  if (!baseUrl || !model) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: '请填写端点地址与向量模型名称。',
    };
  }
  const urlCheck = validateHttpEndpointUrl(baseUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: urlCheck.error,
    };
  }

  const apiKeyEnv = asOptionalString(params.apiKeyEnv);
  if (apiKeyEnv) {
    const envCheck = validateApiKeyEnvName(apiKeyEnv);
    if (!envCheck.ok) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: envCheck.error,
      };
    }
  }
  const keyAction = asOptionalString(params.apiKeyAction) ?? 'keep';
  let inlineKey: string | undefined;
  let keyBlockedCrossOrigin = false;
  if (keyAction === 'set') {
    inlineKey = asOptionalString(params.apiKey);
  } else if (keyAction === 'keep') {
    if (persistedEmb?.apiKey?.trim() && sameHttpOrigin(baseUrl, persistedEmb.baseUrl)) {
      inlineKey = persistedEmb.apiKey.trim();
    } else if (
      service.config.embedding.apiKey?.trim() &&
      sameHttpOrigin(baseUrl, service.config.embedding.baseUrl)
    ) {
      inlineKey = service.config.embedding.apiKey.trim();
    } else if (persistedEmb?.apiKey?.trim() || service.config.embedding.apiKey?.trim()) {
      keyBlockedCrossOrigin = true;
    }
  }

  const probeProvider = new HttpEmbeddingProvider({
    enabled: true,
    provider,
    baseUrl,
    model,
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    ...(inlineKey ? { apiKey: inlineKey } : {}),
    minSimilarity: asOptionalNumber(params.minSimilarity) ?? service.config.embedding.minSimilarity,
    timeoutMs: 8000,
    batchSize: 4,
  });

  if (!probeProvider.isAvailable()) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: keyBlockedCrossOrigin
        ? '端点域名已变更，出于安全考虑不会向新地址复用旧的已保存 API Key；请重新填写 API Key 或环境变量名。'
        : apiKeyEnv
          ? `未检测到环境变量 ${apiKeyEnv}，且未配置直存 API Key。`
          : '远程向量端点缺少 API Key。',
    };
  }

  const probe = await probeProvider.probe(2500);
  if (!probe.reachable || probe.modelInstalled === false) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      probe,
      error: probe.detail,
    };
  }

  try {
    const vectors = await probeProvider.embed(['Obsidiary connectivity test query'], {
      isQuery: true,
      timeoutMs: 8000,
    });
    const latencyMs = Date.now() - startedAt;
    const dims = vectors[0]?.length ?? 0;
    return {
      ok: dims > 0,
      latencyMs,
      dims,
      model,
      provider,
      probe,
      ...(dims === 0 ? { error: '模型返回了空向量。' } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      probe,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function listOllamaModels(params: Record<string, unknown>) {
  const baseUrl = (asOptionalString(params.baseUrl) ?? 'http://127.0.0.1:11434')
    .replace(/\/+$/, '')
    .replace(/\/v1$/i, '')
    .replace(/\/api\/embed$/i, '');
  const urlCheck = validateHttpEndpointUrl(baseUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      baseUrl,
      models: [],
      error: urlCheck.error,
    };
  }
  const url = `${baseUrl}/api/tags`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) {
      return { ok: false, baseUrl, models: [], error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as {
      models?: {
        name?: string;
        size?: number;
        details?: { family?: string; parameter_size?: string; quantization_level?: string };
      }[];
    };
    const models = (data.models ?? [])
      .map((m) => ({
        name: m.name ?? '',
        sizeMb: typeof m.size === 'number' ? Math.round(m.size / (1024 * 1024)) : undefined,
        family: m.details?.family,
        parameterSize: m.details?.parameter_size,
        looksLikeEmbedding: /embed|bge|nomic|mxbai|minilm|e5/i.test(m.name ?? ''),
      }))
      .filter((m) => Boolean(m.name));
    return { ok: true, baseUrl, models };
  } catch (err) {
    return {
      ok: false,
      baseUrl,
      models: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function simulateRecallAndPreInvocation(
  service: ObsidiaryService,
  params: Record<string, unknown>,
) {
  const rawQuery = typeof params.query === 'string' ? params.query : '';
  const cleaned = cleanPreRecallInput(rawQuery);
  const rawCwd = asOptionalString(params.cwd);
  const cwd = rawCwd ? expandHomePath(rawCwd) : undefined;
  const rawDomain = asOptionalString(params.domain);
  const domain =
    rawDomain && (MEMORY_DOMAINS as readonly string[]).includes(rawDomain)
      ? (rawDomain as MemoryDomain)
      : undefined;
  const depthRaw = asOptionalNumber(params.depth);
  const depth = depthRaw === 0 || depthRaw === 1 || depthRaw === 2 ? depthRaw : 1;
  const limitRaw = asOptionalNumber(params.limit);
  const limit = limitRaw ? Math.max(1, Math.min(20, Math.floor(limitRaw))) : 8;
  const asOf = asOptionalString(params.asOf);
  const includeArchived = asOptionalBoolean(params.includeArchived) ?? false;
  const includePrivate = asOptionalBoolean(params.includePrivate) ?? false;

  const startedAt = Date.now();
  const recallResult = await service.recall({
    query: rawQuery,
    cwd,
    domain,
    depth,
    limit,
    asOf,
    includeArchived,
    includePrivate,
    recordAccess: false,
  });
  const recallDurationMs = Date.now() - startedAt;

  // Simulate exact PreInvocation hook gate decisions (zero side effects)
  const trivial = isTrivialInput(cleaned);
  let preRecallEval: {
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

  const thresholds = {
    minFinalScore: PRE_RECALL_MIN_FINAL_SCORE,
    minVectorOnlyScore: PRE_RECALL_MIN_VECTOR_ONLY_SCORE,
    minPprOnlyScore: PRE_RECALL_MIN_PPR_ONLY_SCORE,
    maxTotalChars: PRE_RECALL_MAX_TOTAL_CHARS,
    configuredMinSimilarity: service.config.embedding.minSimilarity,
  };

  if (trivial) {
    preRecallEval = {
      wouldInject: false,
      skipReason: '被护栏 2 跳过：输入过短（<4 字符）、斜杠命令或常见确认词。',
      thresholds,
      candidates: [],
      injectedChars: 0,
      previewText: '',
    };
  } else {
    const hookRecalled = await service.recall({
      query: cleaned.slice(0, 240),
      cwd,
      depth: 1,
      limit: 4,
      includePrivate: false,
      includeArchived: false,
      recordAccess: false,
      vectorTimeoutMs: PRE_RECALL_VECTOR_TIMEOUT_MS,
      minVectorSimilarity: PRE_RECALL_MIN_VECTOR_ONLY_SCORE,
    });

    const selection = selectPreRecallHits(hookRecalled.hits, 3);
    const acceptedHits = selection.accepted;
    const candidates: typeof preRecallEval.candidates = selection.evaluations.map(({ hit: h, accepted, reason }) => ({
      id: h.id,
      title: h.title,
      relPath: h.relPath,
      accepted,
      reason,
      finalScore: h.score.finalScore,
      ...(h.score.vectorScore !== undefined ? { vectorScore: h.score.vectorScore } : {}),
      ...(h.score.pprScore !== undefined ? { pprScore: h.score.pprScore } : {}),
      matchedVia: h.matchedVia,
    }));

    const sections: string[] = [];
    let totalChars = 0;
    if (acceptedHits.length > 0) {
      const header = `[Obsidiary Pre-Recall | 已按当前提问自动预召回 ${acceptedHits.length} 篇高相关记忆；若信息已足够请直接作答，无需重复调用 memory_recall / memory_read]`;
      sections.push(header);
      totalChars = header.length;
      for (const hit of acceptedHits) {
        const parsed = readParsedNote(service.config.vaultPath, hit.relPath);
        const excerpt = parsed
          ? compactPreRecallNoteExcerpt(parsed.body, PRE_RECALL_MAX_PER_NOTE_CHARS, {
              query: cleaned.slice(0, 240),
              snippet: hit.snippet,
            })
          : hit.snippet;
        const staleNote = hit.staleDays >= 7 ? ` | stale=${hit.staleDays}d` : '';
        const block = `\n### [[${hit.title}]] (${hit.uri} | ${hit.domain}/${hit.type}${staleNote})\n${excerpt}`;
        if (totalChars + block.length > PRE_RECALL_MAX_TOTAL_CHARS) {
          if (sections.length === 1) {
            const rem = Math.max(120, PRE_RECALL_MAX_TOTAL_CHARS - totalChars - 4);
            sections.push(`${block.slice(0, rem)}...`);
            totalChars = PRE_RECALL_MAX_TOTAL_CHARS;
          }
          break;
        }
        sections.push(block);
        totalChars += block.length;
      }
    }

    const previewText = sections.join('\n');
    preRecallEval = {
      wouldInject: acceptedHits.length > 0,
      ...(acceptedHits.length === 0 ? { skipReason: '无笔记满足自动预召回（Pre-Recall）高相关门槛。' } : {}),
      thresholds,
      candidates,
      injectedChars: previewText.length,
      previewText,
    };
  }

  return {
    durationMs: recallDurationMs,
    recall: recallResult,
    preRecall: preRecallEval,
  };
}

export async function handleControlPlaneAction(
  ctx: ControlPlaneContext,
  action: string,
  rawParams?: unknown,
): Promise<unknown> {
  const params = asRecord(rawParams);
  const globalService = ctx.service;
  // Auto-sync cross-process edits to ~/.obsidiary/config.json before every control plane action
  globalService.reloadConfigIfChanged();
  const projectRoot = ctx.projectRoot ?? getObsidiaryProjectRoot();

  const rawVaultId = asOptionalString(params.vaultId);
  let activeVaultId = 'global';
  let activeWorkspaceVault: WorkspaceVaultBinding | null = null;
  let service = globalService;
  let ownedTempService = false;

  if (rawVaultId && rawVaultId.toLowerCase() !== 'global') {
    const binding = findWorkspaceVaultByRef(rawVaultId);
    if (!binding) {
      throw new Error(`未找到工作区专属库：${rawVaultId}`);
    }
    activeVaultId = binding.slug;
    activeWorkspaceVault = binding;
    if (ctx.router) {
      service = ctx.router.getServiceForBinding(binding);
    } else {
      const wsCfg = resolveWorkspaceVaultConfig(binding, globalService.config);
      service = new ObsidiaryService(wsCfg, undefined, { asyncGit: false, asyncEmbeddings: false });
      ownedTempService = true;
    }
  }

  try {
  switch (action as ControlPlaneAction) {
    case 'get_dashboard_state': {
      const vaultInitialized =
        fs.existsSync(service.config.vaultPath) &&
        fs.existsSync(path.join(service.config.vaultPath, 'MEMORY.md'));
      if (vaultInitialized) {
        service.ensureSynced(false);
      }
      const [doctor, hotIndex] = await Promise.all([
        runDoctorReport({ service, projectRoot }),
        Promise.resolve(
          vaultInitialized
            ? service.getHotIndexOverview()
            : {
                lines: 0,
                maxLines: service.config.memoryMdMaxLines,
                bytes: 0,
                maxBytes: service.config.memoryMdMaxBytes,
                estimatedTokens: 0,
                stableContent: '',
              },
        ),
      ]);
      const gate = evaluateDreamGate(service.config.vaultPath, service.database, {
        minHours: service.config.dream.minHours,
        scanThrottleMinutes: service.config.dream.scanThrottleMinutes,
        minChangedNotes: service.config.dream.minChangedNotes,
        minPendingDaily: service.config.dream.minPendingDaily,
        quiescenceSeconds: service.config.dream.quiescenceSeconds,
        recordScanThrottle: false,
      });
      const pendingDream = readDreamPending(service.config.vaultPath);
      const archivedCount = vaultInitialized
        ? service.listArchivedNotes({ includePrivate: false }).length
        : 0;
      const connectEnv = ctx.connectEnv ?? resolveDefaultConnectEnv(projectRoot);
      const agents = detectInstalledAgents(globalService.config, connectEnv);
      const workspaceVaults = inspectWorkspaceVaultSummaries(globalService.config);
      return {
        surface: ctx.surface,
        activeVaultId,
        activeWorkspaceVault,
        workspaceVaults,
        vaultInitialized,
        defaultVaultPath: getDefaultVaultPath(),
        config: buildSanitizedConfigView(service),
        globalConfig: buildSanitizedConfigView(globalService),
        doctor,
        hotIndex,
        dreamGate: gate,
        pendingDream,
        archivedCount,
        agents,
      };
    }

    case 'list_workspace_vaults': {
      return {
        workspaceVaults: inspectWorkspaceVaultSummaries(globalService.config),
      };
    }

    case 'create_workspace_vault': {
      const rawWorkspacePath = asOptionalString(params.workspacePath);
      if (!rawWorkspacePath) {
        throw new Error('请填写要绑定的工作区目录路径');
      }
      const workspacePath = expandHomePath(rawWorkspacePath);
      const rawCustomVaultPath = asOptionalString(params.vaultPath);
      const customVaultPath = rawCustomVaultPath ? expandHomePath(rawCustomVaultPath) : undefined;
      const rawMode = asOptionalString(params.engineMode)?.toLowerCase();
      if (rawMode && !(WORKSPACE_VAULT_ENGINE_MODES as readonly string[]).includes(rawMode)) {
        throw new Error(`无效的引擎模式：${rawMode}`);
      }
      const rawDreamMode = asOptionalString(params.dreamMode)?.toLowerCase();
      if (rawDreamMode && !(WORKSPACE_VAULT_DREAM_MODES as readonly string[]).includes(rawDreamMode)) {
        throw new Error(`无效的 Auto-Dream 策略：${rawDreamMode}`);
      }
      const rawEmbMode = asOptionalString(params.embeddingMode)?.toLowerCase();
      if (rawEmbMode && !(WORKSPACE_VAULT_EMBEDDING_MODES as readonly string[]).includes(rawEmbMode)) {
        throw new Error(`无效的语义向量策略：${rawEmbMode}`);
      }
      const res = createWorkspaceVault({
        workspacePath,
        slug: asOptionalString(params.slug),
        vaultPath: customVaultPath,
        engineMode: rawMode as WorkspaceVaultEngineMode | undefined,
        dreamMode: rawDreamMode as WorkspaceVaultDreamMode | undefined,
        embeddingMode: rawEmbMode as WorkspaceVaultEmbeddingMode | undefined,
        strictLock: asOptionalBoolean(params.strictLock),
        globalConfig: globalService.config,
      });
      globalService.reloadConfig();
      return {
        ...res,
        workspaceVaults: inspectWorkspaceVaultSummaries(globalService.config),
      };
    }

    case 'update_workspace_vault': {
      const ref = asOptionalString(params.slug) ?? asOptionalString(params.vaultId);
      if (!ref) throw new Error('Missing workspace vault slug');
      const rawMode = asOptionalString(params.engineMode)?.toLowerCase();
      if (rawMode && !(WORKSPACE_VAULT_ENGINE_MODES as readonly string[]).includes(rawMode)) {
        throw new Error(`无效的引擎模式：${rawMode}`);
      }
      const rawDreamMode = asOptionalString(params.dreamMode)?.toLowerCase();
      if (rawDreamMode && !(WORKSPACE_VAULT_DREAM_MODES as readonly string[]).includes(rawDreamMode)) {
        throw new Error(`无效的 Auto-Dream 策略：${rawDreamMode}`);
      }
      const rawEmbMode = asOptionalString(params.embeddingMode)?.toLowerCase();
      if (rawEmbMode && !(WORKSPACE_VAULT_EMBEDDING_MODES as readonly string[]).includes(rawEmbMode)) {
        throw new Error(`无效的语义向量策略：${rawEmbMode}`);
      }
      const updated = updateWorkspaceVault(ref, {
        ...(rawMode ? { engineMode: rawMode as WorkspaceVaultEngineMode } : {}),
        ...(rawDreamMode ? { dreamMode: rawDreamMode as WorkspaceVaultDreamMode } : {}),
        ...(rawEmbMode ? { embeddingMode: rawEmbMode as WorkspaceVaultEmbeddingMode } : {}),
        ...(params.strictLock !== undefined
          ? { strictLock: asOptionalBoolean(params.strictLock) }
          : {}),
      });
      ctx.router?.evictCachedVault(updated.slug);
      globalService.reloadConfig();
      return {
        binding: updated,
        workspaceVaults: inspectWorkspaceVaultSummaries(globalService.config),
      };
    }

    case 'remove_workspace_vault': {
      const ref = asOptionalString(params.slug) ?? asOptionalString(params.vaultId);
      if (!ref) throw new Error('Missing workspace vault slug');
      const res = removeWorkspaceVault(ref, { deleteFiles: false });
      ctx.router?.evictCachedVault(res.removed.slug);
      globalService.reloadConfig();
      const obsidianNote = formatObsidianRegistryNote(res.obsidianRegistry, 'remove').trim();
      return {
        ...res,
        ...(obsidianNote ? { obsidianNote } : {}),
        workspaceVaults: inspectWorkspaceVaultSummaries(globalService.config),
      };
    }

    case 'sync_obsidian_vaults': {
      const res = syncAllVaultsToObsidian(globalService.config);
      return res;
    }

    case 'open_web_ui': {
      const tab = asOptionalString(params.tab);
      const validTab =
        tab === 'overview' || tab === 'graph' || tab === 'models' || tab === 'recall' || tab === 'archive'
          ? tab
          : undefined;
      const lang = asOptionalString(params.lang);
      const validLang = lang === 'zh-CN' || lang === 'en' ? lang : undefined;
      const vaultSlug = activeVaultId && activeVaultId !== 'global' ? activeVaultId : undefined;
      const baseUrl = ctx.ensureWebUiUrl ? await ctx.ensureWebUiUrl() : undefined;
      if (!baseUrl) {
        throw new Error('本地网页面板未启动，可在终端运行 obsidiary ui 打开。');
      }
      const urlObj = new URL(baseUrl);
      if (validTab) urlObj.searchParams.set('tab', validTab);
      if (vaultSlug) urlObj.searchParams.set('vault', vaultSlug);
      if (validLang) urlObj.searchParams.set('lang', validLang);
      const url = urlObj.toString();
      const shouldOpen = asOptionalBoolean(params.openBrowser) === true;
      const opened =
        shouldOpen && process.env.OBSIDIARY_DISABLE_BROWSER_OPEN !== '1'
          ? ctx.openBrowser
            ? ctx.openBrowser(url)
            : openBrowserUrl(url)
          : false;
      return { url, opened };
    }

    case 'run_doctor': {
      return runDoctorReport({ service, projectRoot });
    }

    case 'save_config': {
      return saveControlPlaneConfig(globalService, params);
    }

    case 'test_dream_llm': {
      return testDreamLlmConnection(globalService, params);
    }

    case 'test_embedding': {
      return testEmbeddingConnection(globalService, params);
    }

    case 'list_ollama_models': {
      return listOllamaModels(params);
    }

    case 'run_embed': {
      const force = asOptionalBoolean(params.force) ?? false;
      const summary = await service.syncEmbeddings({ force });
      const coverage =
        service.embeddingProvider instanceof HttpEmbeddingProvider
          ? getEmbeddingCoverageStats(service.database, service.embeddingProvider.id)
          : undefined;
      return { summary, ...(coverage ? { coverage } : {}) };
    }

    case 'run_reindex': {
      const sync = service.ensureSynced(true);
      const embeddings = service.embeddingProvider.isAvailable()
        ? await service.syncEmbeddings({ force: false })
        : undefined;
      const hotMd = service.refreshHotIndex({ forceWrite: true });
      return {
        sync,
        ...(embeddings ? { embeddings } : {}),
        hotIndexBytes: Buffer.byteLength(hotMd, 'utf8'),
      };
    }

    case 'detect_agents': {
      const connectEnv = ctx.connectEnv ?? resolveDefaultConnectEnv(projectRoot);
      return {
        agents: detectInstalledAgents(globalService.config, connectEnv),
      };
    }

    case 'run_connect': {
      const vaultReady =
        fs.existsSync(globalService.config.vaultPath) &&
        fs.existsSync(path.join(globalService.config.vaultPath, 'MEMORY.md'));
      const dryRun = asOptionalBoolean(params.dryRun) ?? false;
      if (!vaultReady && !dryRun) {
        throw new Error('请先完成上方 Vault 初始化，再接入本机 AI 客户端。');
      }
      const rawTargets = Array.isArray(params.targets)
        ? params.targets.map(String)
        : [];
      const targets = rawTargets.includes('all')
        ? [...AGENT_TARGETS]
        : rawTargets.filter((t): t is AgentTarget =>
            (AGENT_TARGETS as readonly string[]).includes(t),
          );
      if (targets.length === 0) {
        throw new Error(`请至少选择一个有效的接入目标（${AGENT_TARGETS.join(' / ')}）。`);
      }
      let hotMd = '';
      if (vaultReady) {
        globalService.ensureSynced(false);
        hotMd = globalService.refreshHotIndex({ forceWrite: false });
      }
      const reports = connectTargets({
        config: globalService.config,
        targets,
        hotMemoryMarkdown: hotMd,
        projectRoot,
        env: ctx.connectEnv,
        dryRun,
      });
      const connectEnv = ctx.connectEnv ?? resolveDefaultConnectEnv(projectRoot);
      return {
        reports,
        agents: detectInstalledAgents(globalService.config, connectEnv),
      };
    }

    case 'disconnect_agents': {
      const rawTargets = Array.isArray(params.targets) ? params.targets.map(String) : [];
      const targets = rawTargets.includes('all')
        ? [...AGENT_TARGETS]
        : rawTargets.filter((t): t is AgentTarget =>
            (AGENT_TARGETS as readonly string[]).includes(t),
          );
      if (targets.length === 0) {
        throw new Error('请至少选择一个要卸载的客户端目标。');
      }
      const reports = disconnectTargets({
        targets,
        projectRoot,
        env: ctx.connectEnv,
        dryRun: asOptionalBoolean(params.dryRun) ?? false,
      });
      const connectEnv = ctx.connectEnv ?? resolveDefaultConnectEnv(projectRoot);
      return {
        reports,
        agents: detectInstalledAgents(globalService.config, connectEnv),
      };
    }

    case 'init_vault': {
      const rawPath = asOptionalString(params.vaultPath) ?? globalService.config.vaultPath ?? getDefaultVaultPath();
      const targetVaultPath = path.resolve(rawPath.replace(/^~(?=$|[\\/])/, os.homedir()));
      const withGit = asOptionalBoolean(params.withGit) ?? false;
      const existingCfg = loadUserConfig();
      writeFullUserConfig({
        ...existingCfg,
        vaultPath: targetVaultPath,
      });
      const nextCfg = resolveConfig({ vaultPath: targetVaultPath });
      globalService.reloadConfig(nextCfg);
      const initResult = globalService.initVault({ initGit: withGit });
      return {
        vaultPath: toForwardSlash(targetVaultPath),
        createdFiles: initResult.scaffold.createdFiles.length,
        totalFiles: initResult.sync.totalFiles,
        hotIndexBytes: initResult.hotIndexBytes,
      };
    }

    case 'run_dream': {
      const mode = asOptionalString(params.mode) ?? 'worker';
      if (mode === 'check_gate') {
        const gate = evaluateDreamGate(service.config.vaultPath, service.database, {
          minHours: service.config.dream.minHours,
          scanThrottleMinutes: service.config.dream.scanThrottleMinutes,
          minChangedNotes: service.config.dream.minChangedNotes,
          minPendingDaily: service.config.dream.minPendingDaily,
          quiescenceSeconds: service.config.dream.quiescenceSeconds,
          recordScanThrottle: false,
        });
        return { mode, gate };
      }
      const force = asOptionalBoolean(params.force) ?? (mode === 'full');
      const skipQuiescence = asOptionalBoolean(params.skipQuiescence) ?? true;
      const result = await runDreamWorker({
        vaultPath: service.config.vaultPath,
        force,
        skipQuiescence,
        trigger: 'manual',
      });
      // Re-sync in-memory view after worker run
      service.ensureSynced(false);
      return { mode, result };
    }

    case 'simulate_recall': {
      return simulateRecallAndPreInvocation(service, params);
    }

    case 'get_graph_snapshot': {
      const includeArchived = asOptionalBoolean(params.includeArchived) ?? false;
      const includeMentions = asOptionalBoolean(params.includeMentions) ?? true;
      const includePrivate = asOptionalBoolean(params.includePrivate) ?? false;
      return service.getGraphSnapshot({
        includeArchived,
        includeMentions,
        includePrivate,
      });
    }

    case 'list_archive': {
      const includePrivate = asOptionalBoolean(params.includePrivate) ?? false;
      return {
        items: service.listArchivedNotes({ includePrivate }),
      };
    }

    case 'preview_note': {
      const target = asOptionalString(params.target);
      if (!target) throw new Error('Missing target note identifier');
      const includePrivate = asOptionalBoolean(params.includePrivate) ?? false;
      const read = service.readNotes([target], { includePrivate });
      if (read.found.length > 0) {
        return { note: read.found[0] };
      }
      if (read.blockedPrivate.length > 0) {
        throw new Error('该笔记为私密笔记，请勾选「包含私密笔记」后预览。');
      }
      throw new Error(`未找到笔记：${target}`);
    }

    case 'restore_archive': {
      const target = asOptionalString(params.target);
      if (!target) throw new Error('Missing target archived note');
      const includePrivate = asOptionalBoolean(params.includePrivate) ?? false;
      const restored = service.restoreArchivedNote(target, { includePrivate });
      return { restored };
    }

    case 'delete_note': {
      const target = asOptionalString(params.target);
      if (!target) throw new Error('Missing target note');
      const includePrivate = asOptionalBoolean(params.includePrivate) ?? false;
      const deleted = service.deleteMemory({
        target,
        mode: 'permanent',
        reason: 'Deleted from Obsidiary Control Plane',
        sourceAgent: 'console',
        includePrivate,
      });
      return { deleted };
    }

    case 'list_history': {
      const limit = asOptionalNumber(params.limit) ?? 40;
      const offset = asOptionalNumber(params.offset) ?? 0;
      const relPath = asOptionalString(params.relPath);
      const query = asOptionalString(params.query);
      const actionFilter = asOptionalString(params.action);
      const includePrivate = asOptionalBoolean(params.includePrivate) ?? false;
      return service.listHistoryRevisions({
        relPath,
        query,
        action: actionFilter,
        limit,
        offset,
        includePrivate,
      });
    }

    case 'history_detail': {
      const id = asOptionalNumber(params.id);
      if (id === undefined) throw new Error('Missing history revision id');
      const includePrivate = asOptionalBoolean(params.includePrivate) ?? false;
      const detail = service.getHistoryRevisionDetail(Math.floor(id), { includePrivate });
      if (!detail) throw new Error(`未找到历史快照 #${id}`);
      return detail;
    }

    case 'restore_history': {
      const id = asOptionalNumber(params.id);
      const side = asOptionalString(params.side);
      if (id === undefined || (side !== 'before' && side !== 'after')) {
        throw new Error('Missing revision id or valid side ("before" | "after")');
      }
      const includePrivate = asOptionalBoolean(params.includePrivate) ?? false;
      return service.restoreHistoryRevision(Math.floor(id), side, { includePrivate });
    }

    case 'prune_history': {
      return service.pruneHistory();
    }

    case 'delete_history': {
      const rawIds = Array.isArray(params.ids) ? params.ids : [];
      const ids = [
        ...new Set(
          rawIds
            .map((v) => asOptionalNumber(v))
            .filter((n): n is number => n !== undefined && Number.isFinite(n) && Math.floor(n) > 0)
            .map((n) => Math.floor(n)),
        ),
      ];
      if (ids.length === 0) {
        throw new Error('请至少选择一条要删除的历史快照');
      }
      const includePrivate = asOptionalBoolean(params.includePrivate) ?? false;
      return service.deleteHistoryRevisions(ids, { includePrivate });
    }

    case 'list_git_history': {
      const limit = asOptionalNumber(params.limit) ?? 30;
      const includePrivate = asOptionalBoolean(params.includePrivate) ?? false;
      return listVaultGitHistory(service.config.vaultPath, limit, { includePrivate });
    }

    case 'git_commit_detail': {
      const hash = asOptionalString(params.hash);
      if (!hash) throw new Error('Missing Git commit hash');
      const includePrivate = asOptionalBoolean(params.includePrivate) ?? false;
      return getVaultGitCommitDetail(service.config.vaultPath, hash, { includePrivate });
    }

    case 'git_restore_file': {
      const hash = asOptionalString(params.hash);
      const relPath = asOptionalString(params.relPath);
      if (!hash || !relPath) {
        throw new Error('Missing hash or relPath for Git restore');
      }
      const includePrivate = asOptionalBoolean(params.includePrivate) ?? false;
      const restored = await restoreVaultFileFromGit(service.config, hash, relPath, {
        includePrivate,
      });
      service.ensureSynced(false);
      service.refreshHotIndex({ forceWrite: true });
      const snapshotRev = tryGitSnapshot(
        service.config,
        `memory(git-restore): ${restored.relPath} <- ${restored.hash.slice(0, 7)}`,
      );
      return { ...restored, ...(snapshotRev ? { gitSnapshot: snapshotRev } : {}) };
    }

    default:
      throw new Error(`Unknown control plane action: ${action}`);
  }
  } finally {
    if (ownedTempService) {
      service.close();
    }
  }
}
