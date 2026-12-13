import {
  getUiLocale,
  getUiLocalePreference,
  initUiLocale,
  LOCALE_STORAGE_KEY,
  localizeAgentDetail,
  localizeBackendMessage,
  localizeDreamGateReason,
  localizePreRecallCandidateReason,
  localizePreRecallSkipReason,
  pick,
  readStoredLocalePreference,
  setUiLocalePreference,
  type UiLocale,
  type UiLocalePreference,
} from './i18n.js';
import { createControlPlaneTransport } from './transport.js';
import type {
  ArchiveItemView,
  DashboardState,
  DreamWorkerResult,
  GitCommitDetailView,
  GitHistoryView,
  HistoryRevisionDetailView,
  HistoryRevisionView,
  HistoryStatsView,
  RecallSimulationResponse,
  SanitizedConfigView,
  WorkspaceVaultSummaryView,
} from './types.js';

type NavTab = 'overview' | 'models' | 'recall' | 'archive';

interface PresetOption {
  id: string;
  labelZh: string;
  labelEn: string;
  baseUrl: string;
  model: string;
  fastModel?: string;
  consolidationModel?: string;
  apiKeyEnv?: string;
}

const LLM_PRESETS: PresetOption[] = [
  {
    id: 'deepseek',
    labelZh: 'DeepSeek 官方 API',
    labelEn: 'DeepSeek Official API',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    fastModel: 'deepseek-chat',
    consolidationModel: 'deepseek-reasoner',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  },
  {
    id: 'openai',
    labelZh: 'OpenAI 官方 API',
    labelEn: 'OpenAI Official API',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    fastModel: 'gpt-4o-mini',
    consolidationModel: 'gpt-4.1',
    apiKeyEnv: 'OPENAI_API_KEY',
  },
  {
    id: 'openrouter',
    labelZh: 'OpenRouter',
    labelEn: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-2.5-flash',
    apiKeyEnv: 'OPENROUTER_API_KEY',
  },
  {
    id: 'ollama',
    labelZh: '本地 Ollama（零密钥）',
    labelEn: 'Local Ollama (No Key Required)',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
    apiKeyEnv: '',
  },
];

const rawTransport = createControlPlaneTransport();

let activeTab: NavTab = 'overview';
let activeVaultId = 'global';
let state: DashboardState | null = null;
const transport = {
  get mode() {
    return rawTransport.mode;
  },
  connect: () => rawTransport.connect(),
  onInitialState: (cb: (payload: unknown) => void) => rawTransport.onInitialState(cb),
  call<T = unknown>(action: string, params?: Record<string, unknown>): Promise<T> {
    const merged =
      activeVaultId !== 'global' && !('vaultId' in (params ?? {}))
        ? { ...(params ?? {}), vaultId: activeVaultId }
        : params;
    return rawTransport.call<T>(action, merged);
  },
};
let recallResult: RecallSimulationResponse | null = null;
let archiveItems: ArchiveItemView[] = [];
let archiveLoaded = false;
let archiveIncludePrivate = false;
const HISTORY_PAGE_SIZE = 10;
let historyStats: HistoryStatsView | null = null;
let historyRevisions: HistoryRevisionView[] = [];
let historyTotalMatched = 0;
let historyPage = 1;
let historySearchQuery = '';
let historyActionFilter = 'all';
let historySearchTimer: number | undefined;
let historyRequestSeq = 0;
let dashboardRequestSeq = 0;
let archiveRequestSeq = 0;
let recallRequestSeq = 0;
let commitDetailRequestSeq = 0;
let initialStateReceived = false;
let isComposingHistorySearch = false;
let expandedRevisionIds = new Set<number>();
let checkedRevisionIds = new Set<number>();
let revisionDetailsCache = new Map<string, HistoryRevisionDetailView>();
let loadingRevisionIds = new Set<string>();
let gitHistory: GitHistoryView | null = null;
let selectedCommitHash = '';
let selectedCommitDetail: GitCommitDetailView | null = null;
let ollamaModels: { name: string; sizeMb?: number; looksLikeEmbedding: boolean }[] = [];
let busyKeys = new Map<string, number>();
let vaultModalStatus: { tone: 'ok' | 'info' | 'error'; text: string } | null = null;

function revisionCacheKey(id: number, vaultId = activeVaultId): string {
  return `${vaultId}:${id}`;
}
let selectedAgentTargets = new Set<string>();
let agentSelectionInitialized = false;
let onboardingVaultPath = '';
let lastOpsMessage: { tone: 'ok' | 'warn' | 'error'; text: string } | null = null;
let llmTestMessage: { tone: 'ok' | 'warn' | 'error'; text: string } | null = null;
let embTestMessage: { tone: 'ok' | 'warn' | 'error'; text: string } | null = null;

// Draft state for Models tab so edits survive partial UI refreshes
interface ModelsDraft {
  dreamMode: 'tier1' | 'tier2' | 'tier3';
  dreamEnabled: boolean;
  autoTriggerOnStop: boolean;
  autoTriggerOnSessionStart: boolean;
  hostModel: 'flash_lite' | 'flash' | 'inherit';
  llmBaseUrl: string;
  llmModel: string;
  llmFastModel: string;
  llmConsModel: string;
  llmFastReasoning: string;
  llmConsReasoning: string;
  llmApiKeyEnv: string;
  llmNewApiKey: string;
  llmClearApiKey: boolean;
  llmShowKey: boolean;
  llmPersistedOrigin: string | null;
  minHours: number;
  scanThrottleMinutes: number;
  minChangedNotes: number;
  minPendingDaily: number;
  quiescenceSeconds: number;
  maxItemsPerCategory: number;

  embProvider: 'none' | 'ollama' | 'openai';
  embBaseUrl: string;
  embModel: string;
  embApiKeyEnv: string;
  embNewApiKey: string;
  embClearApiKey: boolean;
  embShowKey: boolean;
  embPersistedOrigin: string | null;
  embMinSimilarity: number;
  embTimeoutMs: number;
  embBatchSize: number;
  embQueryPrefix: string;

  historyBackend: 'sqlite' | 'git' | 'both' | 'off';
  historyMaxRevisions: number;
  historyRetentionDays: number;
  syncDshAgentsMd: boolean;
}

let draft: ModelsDraft | null = null;
let draftDirty = false;

interface RecallFormState {
  query: string;
  cwd: string;
  domain: string;
  depth: number;
  asOf: string;
  includeArchived: boolean;
  includePrivate: boolean;
}

const recallForm: RecallFormState = {
  query: '',
  cwd: '',
  domain: '',
  depth: 1,
  asOf: '',
  includeArchived: false,
  includePrivate: false,
};

function esc(val: unknown): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatShortDate(iso?: string): string {
  if (!iso) return pick('无', 'None');
  return esc(iso.replace('T', ' ').slice(0, 16));
}

function formatError(err: unknown): string {
  return localizeBackendMessage(err instanceof Error ? err.message : String(err));
}

function getGlobalConfig(s: DashboardState): SanitizedConfigView {
  return s.globalConfig ?? s.config;
}

function parseHttpOrigin(rawUrl?: string): string | null {
  const clean = rawUrl?.trim();
  if (!clean) return null;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function isOriginChangedFromPersisted(
  hasSavedInlineKey: boolean,
  persistedOrigin: string | null,
  currentBaseUrl: string,
): boolean {
  if (!hasSavedInlineKey || !persistedOrigin) return false;
  return parseHttpOrigin(currentBaseUrl) !== persistedOrigin;
}

function resolveApiKeyAction(params: {
  clearKey: boolean;
  newKey: string;
  hasSavedInlineKey: boolean;
  persistedOrigin: string | null;
  currentBaseUrl: string;
}): 'clear' | 'set' | 'keep' | 'none' {
  if (
    isOriginChangedFromPersisted(
      params.hasSavedInlineKey,
      params.persistedOrigin,
      params.currentBaseUrl,
    )
  ) {
    return params.newKey.trim() ? 'set' : 'none';
  }
  if (params.clearKey) return 'clear';
  if (params.newKey.trim()) return 'set';
  return params.hasSavedInlineKey ? 'keep' : 'none';
}

function buildLlmKeyHintText(cfg: SanitizedConfigView, originChanged: boolean): string {
  if (originChanged) {
    return pick(
      '端点域名已切换：原主机保存的直存密钥不会跨源复用或外发，请重新输入新密钥或绑定环境变量。',
      'Endpoint origin changed: the saved inline key from the previous host will NOT be reused across origins. Enter a new key or bind an env variable.',
    );
  }
  return cfg.dream.llm.hasInlineApiKey
    ? pick(
        `已本机保存密钥 (${cfg.dream.llm.inlineApiKeyMasked})，留空即保持不变`,
        `Key saved locally (${cfg.dream.llm.inlineApiKeyMasked}); leave blank to keep unchanged`,
      )
    : cfg.dream.llm.apiKeyEnv
      ? pick(
          `已绑定环境变量 ${cfg.dream.llm.apiKeyEnv}（${cfg.dream.llm.envKeyPresent ? '当前进程已检测到值' : '当前未检测到环境变量值'}）`,
          `Bound to env var ${cfg.dream.llm.apiKeyEnv} (${cfg.dream.llm.envKeyPresent ? 'detected in current process' : 'not set in current process'})`,
        )
      : pick('尚未配置密钥（本地 Ollama 无需密钥）', 'No key configured (not required for local Ollama)');
}

function buildEmbKeyHintText(cfg: SanitizedConfigView, originChanged: boolean): string {
  if (originChanged) {
    return pick(
      '端点域名已切换：原主机保存的向量密钥不会跨源复用或外发，请重新输入新密钥或绑定环境变量。',
      'Endpoint origin changed: the saved inline embedding key from the previous host will NOT be reused across origins. Enter a new key or bind an env variable.',
    );
  }
  return cfg.embedding.hasInlineApiKey
    ? pick(
        `已本机保存密钥 (${cfg.embedding.inlineApiKeyMasked})，留空即保持不变`,
        `Key saved locally (${cfg.embedding.inlineApiKeyMasked}); leave blank to keep unchanged`,
      )
    : cfg.embedding.apiKeyEnv
      ? pick(
          `已绑定环境变量 ${cfg.embedding.apiKeyEnv}（${cfg.embedding.envKeyPresent ? '当前进程已检测到值' : '当前未检测到环境变量值'}）`,
          `Bound to env var ${cfg.embedding.apiKeyEnv} (${cfg.embedding.envKeyPresent ? 'detected in current process' : 'not set in current process'})`,
        )
      : pick('尚未配置密钥', 'No key configured');
}

function syncDraftFromState(s: DashboardState): void {
  const c = getGlobalConfig(s);
  const dreamMode: ModelsDraft['dreamMode'] = c.dream.llm.configured
    ? 'tier1'
    : c.dream.tier2HostDelegation
      ? 'tier2'
      : 'tier3';

  draft = {
    dreamMode,
    dreamEnabled: c.dream.enabled,
    autoTriggerOnStop: c.dream.autoTriggerOnStop,
    autoTriggerOnSessionStart: c.dream.autoTriggerOnSessionStart,
    hostModel: c.dream.preferredHostSubagentModel,
    llmBaseUrl: c.dream.llm.baseUrl,
    llmModel: c.dream.llm.model,
    llmFastModel: c.dream.llm.fastModel,
    llmConsModel: c.dream.llm.consolidationModel,
    llmFastReasoning: c.dream.llm.fastReasoningEffort || 'none',
    llmConsReasoning: c.dream.llm.consolidationReasoningEffort || 'low',
    llmApiKeyEnv: c.dream.llm.apiKeyEnv,
    llmNewApiKey: '',
    llmClearApiKey: false,
    llmShowKey: false,
    llmPersistedOrigin: parseHttpOrigin(c.dream.llm.baseUrl),
    minHours: c.dream.minHours,
    scanThrottleMinutes: c.dream.scanThrottleMinutes,
    minChangedNotes: c.dream.minChangedNotes,
    minPendingDaily: c.dream.minPendingDaily,
    quiescenceSeconds: c.dream.quiescenceSeconds,
    maxItemsPerCategory: c.dream.maxItemsPerCategory,

    embProvider: c.embedding.provider,
    embBaseUrl:
      c.embedding.baseUrl || (c.embedding.provider === 'ollama' ? 'http://127.0.0.1:11434' : ''),
    embModel: c.embedding.model,
    embApiKeyEnv: c.embedding.apiKeyEnv,
    embNewApiKey: '',
    embClearApiKey: false,
    embShowKey: false,
    embPersistedOrigin: parseHttpOrigin(c.embedding.baseUrl),
    embMinSimilarity: c.embedding.minSimilarity,
    embTimeoutMs: c.embedding.timeoutMs,
    embBatchSize: c.embedding.batchSize,
    embQueryPrefix: c.embedding.queryPrefix,

    historyBackend: c.history.backend,
    historyMaxRevisions: c.history.maxRevisionsPerNote,
    historyRetentionDays: c.history.retentionDays,
    syncDshAgentsMd: c.syncDshAgentsMd,
  };
  draftDirty = false;
}

function formatHistoryAction(action: string): string {
  const labels: Record<string, [string, string]> = {
    create: ['新建', 'Create'],
    update: ['更新', 'Update'],
    append: ['追加', 'Append'],
    patch: ['Dream 修补', 'Dream Patch'],
    merge_winner: ['合并保留', 'Merge Winner'],
    merge_loser: ['合并移除', 'Merge Removed'],
    supersede: ['双时态替代', 'Supersede'],
    archive: ['归档', 'Archive'],
    delete: ['永久删除', 'Delete'],
    restore: ['归档还原', 'Archive Restore'],
    history_restore: ['历史恢复', 'Snapshot Restore'],
    link: ['图谱连边', 'Graph Link'],
    log: ['每日流水', 'Daily Log'],
  };
  const pair = labels[action];
  return pair ? pick(pair[0], pair[1]) : action;
}

function resolveWsDreamMode(
  v: Pick<WorkspaceVaultSummaryView, 'engineMode' | 'dreamMode'>,
): 'local-only' | 'host-tier2' | 'inherit' {
  return v.dreamMode ?? v.engineMode ?? 'inherit';
}

function resolveWsEmbedMode(
  v: Pick<WorkspaceVaultSummaryView, 'engineMode' | 'embeddingMode'>,
): 'local-only' | 'inherit' | 'off' {
  if (v.embeddingMode) return v.embeddingMode;
  return v.engineMode === 'local-only' || v.engineMode === 'host-tier2' ? 'local-only' : 'inherit';
}

function formatWsDreamLabel(mode: 'local-only' | 'host-tier2' | 'inherit'): string {
  if (mode === 'host-tier2') return pick('宿主 Tier 2', 'Host Tier 2');
  if (mode === 'inherit') return pick('复用全局 Dream', 'Inherit Dream');
  return pick('纯本地 L1', 'Local L1 Only');
}

function formatWsEmbedLabel(mode: 'local-only' | 'inherit' | 'off'): string {
  if (mode === 'inherit') return pick('复用全局向量', 'Inherit Embeddings');
  if (mode === 'off') return pick('向量已关闭', 'Embeddings Off');
  return pick('仅本地词法', 'Local Lexical');
}

function formatWsCompactSummary(
  v: Pick<WorkspaceVaultSummaryView, 'engineMode' | 'dreamMode' | 'embeddingMode'>,
): string {
  const dm = resolveWsDreamMode(v);
  const em = resolveWsEmbedMode(v);
  if (dm === 'local-only' && em === 'local-only') return pick('纯本地', 'Local Only');
  if (dm === 'inherit' && em === 'inherit') return pick('复用全局', 'Inherit Global');
  return `${formatWsDreamLabel(dm)} / ${formatWsEmbedLabel(em)}`;
}

// Accessible announcer + manual popover toast
let toastTimer: number | undefined;
function announce(text: string): void {
  const nav = document as unknown as { ariaNotify?: (msg: string) => void };
  if (typeof nav.ariaNotify === 'function') {
    try {
      nav.ariaNotify(text);
      return;
    } catch {
      // fall back to live region
    }
  }
  const region = document.getElementById('sr-announcer');
  if (region) {
    region.textContent = '';
    window.setTimeout(() => {
      region.textContent = text;
    }, 30);
  }
}

function showToast(text: string, tone: 'ok' | 'error' | 'info' = 'info'): void {
  // Per modern-web-guidance: never show a background toast while a modal dialog is open
  if (document.querySelector('dialog[open]')) {
    announce(text);
    return;
  }
  const box = document.getElementById('toast-box') as (HTMLElement & {
    showPopover?: () => void;
    hidePopover?: () => void;
  }) | null;
  const msgEl = document.getElementById('toast-text');
  if (!box || !msgEl) return;

  msgEl.textContent = text;
  box.dataset.tone = tone;
  announce(text);

  if (typeof box.showPopover === 'function') {
    try {
      box.showPopover();
    } catch {
      box.classList.add(':popover-open');
    }
  } else {
    box.classList.add(':popover-open');
  }

  window.clearTimeout(toastTimer);
  const scheduleDismiss = () => {
    toastTimer = window.setTimeout(() => {
      if (box.matches(':focus-within')) {
        scheduleDismiss();
        return;
      }
      if (typeof box.hidePopover === 'function') {
        try {
          box.hidePopover();
        } catch {
          box.classList.remove(':popover-open');
        }
      } else {
        box.classList.remove(':popover-open');
      }
    }, 4500);
  };
  scheduleDismiss();
}

// Native modal dialog confirmation with closedby fallback
let pendingConfirmResolve: ((accepted: boolean) => void) | null = null;
function openConfirmDialog(options: {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
}): Promise<boolean> {
  const dialog = document.getElementById('confirm-dialog') as HTMLDialogElement | null;
  const titleEl = document.getElementById('confirm-title');
  const bodyEl = document.getElementById('confirm-body');
  const okBtn = document.getElementById('confirm-ok') as HTMLButtonElement | null;
  const cancelBtn = document.getElementById('confirm-cancel') as HTMLButtonElement | null;
  if (!dialog || !titleEl || !bodyEl || !okBtn || !cancelBtn) {
    return Promise.resolve(false);
  }
  titleEl.textContent = options.title;
  bodyEl.textContent = options.body;
  okBtn.textContent = options.confirmLabel;
  okBtn.className = options.danger ? 'btn btn-danger' : 'btn btn-primary';

  return new Promise<boolean>((resolve) => {
    pendingConfirmResolve = resolve;
    dialog.showModal();
    cancelBtn.focus();
  });
}

function openPreviewDialog(title: string, subtitle: string, body: string): void {
  const dialog = document.getElementById('preview-dialog') as HTMLDialogElement | null;
  const titleEl = document.getElementById('preview-title');
  const subEl = document.getElementById('preview-sub');
  const bodyEl = document.getElementById('preview-body');
  if (!dialog || !titleEl || !subEl || !bodyEl) return;
  titleEl.textContent = title;
  subEl.textContent = subtitle;
  bodyEl.textContent = body;
  dialog.showModal();
}

function wireDialogFallbacks(): void {
  const confirmDialog = document.getElementById('confirm-dialog') as HTMLDialogElement | null;
  if (confirmDialog && !confirmDialog.dataset.wired) {
    confirmDialog.dataset.wired = '1';
    confirmDialog.addEventListener('close', () => {
      const val = confirmDialog.returnValue;
      confirmDialog.returnValue = '';
      const resolver = pendingConfirmResolve;
      pendingConfirmResolve = null;
      resolver?.(val === 'confirm');
    });
  }

  // Fallback for browsers without <dialog closedby="any">
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e: PointerEvent, dlg: HTMLDialogElement) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    document.querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]').forEach((dlg) => {
      if (dlg.dataset.closedbyFallback) return;
      dlg.dataset.closedbyFallback = '1';
      let pressedOutside = false;
      dlg.addEventListener('pointerdown', (e) => {
        pressedOutside = outside(e, dlg);
      });
      dlg.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dlg)) {
          dlg.close('');
        }
      });
    });
  }
}

// Validation ARIA synchronization (:user-invalid + aria-describedby)
let validationWired = false;
function wireValidationSync(): void {
  if (validationWired) return;
  validationWired = true;
  const syncField = (el: EventTarget | null) => {
    if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)) {
      return;
    }
    const supportsUserInvalid = CSS.supports('selector(:user-invalid)');
    const invalid = supportsUserInvalid ? el.matches(':user-invalid') : !el.validity.valid;
    if (!supportsUserInvalid) {
      el.classList.toggle('user-invalid-fallback', invalid);
    }
    el.setAttribute('aria-invalid', invalid ? 'true' : 'false');
    const errId = el.dataset.error;
    if (errId) {
      const ids = (el.getAttribute('aria-describedby') || '')
        .split(/\s+/)
        .filter((id) => id && id !== errId);
      if (invalid) ids.push(errId);
      if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
      else el.removeAttribute('aria-describedby');
    }
  };

  document.addEventListener('blur', (e) => syncField(e.target), true);
  document.addEventListener('input', (e) => {
    if (e.target instanceof HTMLElement && e.target.hasAttribute('aria-invalid')) {
      syncField(e.target);
    }
  });
  document.addEventListener('invalid', (e) => syncField(e.target), true);
}

// Standalone web color-scheme selector (hidden in MCP App where Antigravity owns theme)
function getStoredColorScheme(): 'system' | 'light' | 'dark' {
  try {
    const val = localStorage.getItem('obsidiary-color-scheme');
    if (val === 'light' || val === 'dark') return val;
  } catch {
    // ignore in restricted environments
  }
  return 'system';
}

function applyStandaloneColorScheme(choice: 'system' | 'light' | 'dark', persist = true): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (meta) {
    meta.setAttribute('content', choice === 'system' ? 'light dark' : choice);
  }
  if (!persist) return;
  try {
    if (choice === 'system') {
      localStorage.removeItem('obsidiary-color-scheme');
    } else {
      localStorage.setItem('obsidiary-color-scheme', choice);
    }
  } catch {
    // ignore storage errors
  }
}

async function withBusy<T>(
  key: string,
  fn: () => Promise<T>,
  onError?: (err: unknown) => void,
): Promise<T | undefined> {
  busyKeys.set(key, (busyKeys.get(key) ?? 0) + 1);
  render();
  try {
    return await fn();
  } catch (err) {
    if (onError) {
      onError(err);
      return undefined;
    }
    throw err;
  } finally {
    const nextCount = (busyKeys.get(key) ?? 1) - 1;
    if (nextCount <= 0) {
      busyKeys.delete(key);
    } else {
      busyKeys.set(key, nextCount);
    }
    render();
  }
}

async function loadDashboardState(resetDraft = false): Promise<void> {
  const reqSeq = ++dashboardRequestSeq;
  const requestedVault = activeVaultId;
  let data: DashboardState;
  try {
    data = await transport.call<DashboardState>('get_dashboard_state');
  } catch (err) {
    if (reqSeq !== dashboardRequestSeq) return;
    if (requestedVault !== 'global' && activeVaultId === requestedVault) {
      activeVaultId = 'global';
      data = await transport.call<DashboardState>('get_dashboard_state');
    } else {
      throw err;
    }
  }
  if (reqSeq !== dashboardRequestSeq) return;
  state = data;
  if (data.activeVaultId) {
    activeVaultId = data.activeVaultId;
  }
  if (!onboardingVaultPath && !data.activeWorkspaceVault) {
    onboardingVaultPath = data.vaultInitialized ? data.config.vaultPath : data.defaultVaultPath;
  }
  if (!agentSelectionInitialized && Array.isArray(data.agents)) {
    selectedAgentTargets = new Set(
      data.agents.filter((a) => a.detected || a.installed).map((a) => a.target),
    );
    agentSelectionInitialized = true;
  }
  if (resetDraft || !draft) {
    syncDraftFromState(data);
  }
  if (data.activeWorkspaceVault) {
    recallForm.cwd = data.activeWorkspaceVault.workspacePath;
  } else if (!recallForm.cwd && data.config.vaultPath) {
    recallForm.cwd = data.config.vaultPath.replace(/\/vault$/i, '');
  }
}

async function loadHistoryPage(options?: {
  resetPage?: boolean;
  partialDom?: boolean;
}): Promise<void> {
  if (options?.resetPage) {
    historyPage = 1;
  }
  const reqSeq = ++historyRequestSeq;
  const targetVault = activeVaultId;
  const includePriv = archiveIncludePrivate;
  const fetchPage = async (page: number) =>
    transport.call<{
      stats: HistoryStatsView;
      totalMatched?: number;
      revisions: HistoryRevisionView[];
    }>('list_history', {
      limit: HISTORY_PAGE_SIZE,
      offset: (page - 1) * HISTORY_PAGE_SIZE,
      query: historySearchQuery.trim() || undefined,
      action: historyActionFilter !== 'all' ? historyActionFilter : undefined,
      includePrivate: includePriv,
      ...(targetVault !== 'global' ? { vaultId: targetVault } : {}),
    });

  let sqliteHist = await fetchPage(historyPage);
  if (reqSeq !== historyRequestSeq || targetVault !== activeVaultId || includePriv !== archiveIncludePrivate) return;

  let totalMatched =
    typeof sqliteHist.totalMatched === 'number'
      ? sqliteHist.totalMatched
      : sqliteHist.revisions.length;
  const maxPage = Math.max(1, Math.ceil(totalMatched / HISTORY_PAGE_SIZE));
  if (historyPage > maxPage) {
    historyPage = maxPage;
    sqliteHist = await fetchPage(historyPage);
    if (reqSeq !== historyRequestSeq || targetVault !== activeVaultId || includePriv !== archiveIncludePrivate) return;
    totalMatched =
      typeof sqliteHist.totalMatched === 'number'
        ? sqliteHist.totalMatched
        : sqliteHist.revisions.length;
  }

  historyStats = sqliteHist.stats;
  historyTotalMatched = totalMatched;
  historyRevisions = sqliteHist.revisions;
  const visibleIds = new Set(historyRevisions.map((r) => r.id));
  const visibleKeys = new Set(historyRevisions.map((r) => revisionCacheKey(r.id, targetVault)));
  checkedRevisionIds = new Set([...checkedRevisionIds].filter((id) => visibleIds.has(id)));
  expandedRevisionIds = new Set([...expandedRevisionIds].filter((id) => visibleIds.has(id)));
  for (const cachedKey of [...revisionDetailsCache.keys()]) {
    if (!visibleKeys.has(cachedKey)) {
      revisionDetailsCache.delete(cachedKey);
    }
  }
  const missingExpanded = [...expandedRevisionIds].filter(
    (id) => !revisionDetailsCache.has(revisionCacheKey(id, targetVault)),
  );
  if (missingExpanded.length > 0) {
    await Promise.all(
      missingExpanded.map(async (id) => {
        try {
          const detail = await transport.call<HistoryRevisionDetailView>('history_detail', {
            id,
            includePrivate: includePriv,
            ...(targetVault !== 'global' ? { vaultId: targetVault } : {}),
          });
          if (reqSeq === historyRequestSeq && targetVault === activeVaultId && includePriv === archiveIncludePrivate) {
            revisionDetailsCache.set(revisionCacheKey(id, targetVault), detail);
          }
        } catch {
          if (targetVault === activeVaultId) {
            expandedRevisionIds.delete(id);
          }
        }
      }),
    );
    if (reqSeq !== historyRequestSeq || targetVault !== activeVaultId || includePriv !== archiveIncludePrivate) return;
  }

  if (options?.partialDom) {
    updateHistoryListRegionDom();
  }
}

async function loadArchiveAndGit(): Promise<void> {
  const reqSeq = ++archiveRequestSeq;
  const targetVault = activeVaultId;
  const includePriv = archiveIncludePrivate;
  const vaultScope = targetVault !== 'global' ? { vaultId: targetVault } : {};
  const [arch, , gitHist] = await Promise.all([
    transport.call<{ items: ArchiveItemView[] }>('list_archive', {
      includePrivate: includePriv,
      ...vaultScope,
    }),
    loadHistoryPage({ partialDom: false }),
    transport.call<GitHistoryView>('list_git_history', {
      limit: 20,
      includePrivate: includePriv,
      ...vaultScope,
    }),
  ]);
  if (reqSeq !== archiveRequestSeq || targetVault !== activeVaultId || includePriv !== archiveIncludePrivate) {
    return;
  }
  archiveItems = arch.items;
  archiveLoaded = true;

  gitHistory = gitHist;
  if (gitHist.isGitRepo && gitHist.commits.length > 0) {
    if (!selectedCommitHash || !gitHist.commits.some((c) => c.hash === selectedCommitHash)) {
      selectedCommitHash = gitHist.commits[0]!.hash;
    }
    const detail = await transport.call<GitCommitDetailView>('git_commit_detail', {
      hash: selectedCommitHash,
      includePrivate: includePriv,
      ...vaultScope,
    });
    if (reqSeq !== archiveRequestSeq || targetVault !== activeVaultId || includePriv !== archiveIncludePrivate) {
      return;
    }
    selectedCommitDetail = detail;
  } else {
    selectedCommitHash = '';
    selectedCommitDetail = null;
  }
}

function renderOverviewPanel(s: DashboardState): string {
  const d = s.doctor;
  const stats = d.stats;
  const emb = d.embeddingCoverage;
  const hot = s.hotIndex;
  const gate = s.dreamGate;
  const passCount = d.checks.filter((c) => c.ok).length;

  const tierLabel =
    s.config.dream.activeTier === 'tier1_openai_api'
      ? pick('Tier 1 独立 API', 'Tier 1 Dedicated API')
      : s.config.dream.activeTier === 'tier2_host_subagent'
        ? `Tier 2 (${s.config.dream.preferredHostSubagentModel})`
        : pick('Tier 3 手动', 'Tier 3 Manual');

  const onboardingSection = !s.vaultInitialized && !s.activeWorkspaceVault
    ? `
    <section class="section-block">
      <div class="section-head">
        <div>
          <h2>${pick('欢迎使用 Obsidiary — 首次初始化 Obsidian 记忆库', 'Welcome to Obsidiary — Initialize Your Obsidian Vault')}</h2>
          <p class="section-desc">${pick(
            `尚未检测到已初始化的 Vault。请确认本地记忆库存放目录（跨平台默认推荐 <span class="mono">${esc(s.defaultVaultPath)}</span>），初始化后即可在 Obsidian 中打开并在下方一键接入本机 AI 客户端。`,
            `No initialized Vault detected yet. Confirm your local vault directory (recommended cross-platform default: <span class="mono">${esc(s.defaultVaultPath)}</span>), then open it in Obsidian and connect your local AI clients below.`,
          )}</p>
        </div>
      </div>
      <div class="form-grid" style="margin-bottom: 0.85rem;">
        <div class="field field-full">
          <label for="onboard-vault-path">${pick('本地 Vault 目录路径', 'Local Vault Directory Path')}</label>
          <input type="text" id="onboard-vault-path" value="${esc(onboardingVaultPath || s.defaultVaultPath)}" placeholder="${esc(s.defaultVaultPath)}">
        </div>
      </div>
      <div class="action-row">
        <button type="button" class="btn btn-primary" data-action="op-init-vault" ${busyKeys.has('op-init') ? 'disabled' : ''}>
          ${busyKeys.has('op-init') ? pick('正在初始化...', 'Initializing...') : pick('初始化 Vault 并保存为默认目录', 'Initialize Vault & Save Default')}
        </button>
      </div>
    </section>
  `
    : '';

  const installedCount = s.agents.filter((a) => a.installed).length;
  const detectedCount = s.agents.filter((a) => a.detected).length;

  const activeWs = s.activeWorkspaceVault;
  const overviewHeading = activeWs
    ? pick(`运行概览 · 专属库 @${activeWs.slug}`, `Overview · Workspace Vault @${activeWs.slug}`)
    : pick('运行概览与运维', 'Overview & Operations');
  const overviewSub = activeWs
    ? pick(
        `绑定工作区 <span class="mono">${esc(activeWs.workspacePath)}</span> · 专属库目录 <span class="mono">${esc(d.vaultPath)}</span> · Dream: ${formatWsDreamLabel(resolveWsDreamMode(activeWs))} · 向量: ${formatWsEmbedLabel(resolveWsEmbedMode(activeWs))}${activeWs.strictLock ? ' · 严格锁定' : ''}`,
        `Workspace <span class="mono">${esc(activeWs.workspacePath)}</span> · Vault <span class="mono">${esc(d.vaultPath)}</span> · Dream: ${formatWsDreamLabel(resolveWsDreamMode(activeWs))} · Embeddings: ${formatWsEmbedLabel(resolveWsEmbedMode(activeWs))}${activeWs.strictLock ? ' · Strict Lock' : ''}`,
      )
    : pick(
        `Vault 目录 <span class="mono">${esc(d.vaultPath)}</span> · 配置文件 <span class="mono">${esc(d.configPath)}</span>`,
        `Vault <span class="mono">${esc(d.vaultPath)}</span> · Config <span class="mono">${esc(d.configPath)}</span>`,
      );

  const lblStatus = pick('状态', 'Status');
  const lblCapabilities = pick('支持能力', 'Capabilities');
  const lblActions = pick('操作', 'Actions');
  const lblGateState = pick('当前状态', 'Current State');
  const lblGateThreshold = pick('配置阈值', 'Threshold');
  const lblDoctorDetail = pick('诊断详情', 'Details');

  return `
    ${onboardingSection}
    <section class="section-block">
      <div class="section-head">
        <div>
          <h1>${esc(overviewHeading)}</h1>
          <p class="section-desc">${overviewSub}</p>
        </div>
        <button type="button" class="btn" data-action="refresh-all" ${busyKeys.has('refresh') ? 'disabled' : ''}>
          ${busyKeys.has('refresh') ? pick('刷新中...', 'Refreshing...') : pick('重新自检', 'Re-check')}
        </button>
      </div>

      <div class="metrics-grid">
        <div class="metric-cell">
          <div class="metric-label">${pick('记忆与图谱', 'Memory & Graph')}</div>
          <div class="metric-value">${stats ? pick(`${stats.activeNotes} 篇活跃`, `${stats.activeNotes} Active`) : pick('未初始化', 'Not Initialized')}</div>
          <div class="metric-sub">${stats ? pick(`${stats.totalEdges} 条边 · ${s.archivedCount} 篇归档`, `${stats.totalEdges} edges · ${s.archivedCount} archived`) : ''}</div>
        </div>
        <div class="metric-cell">
          <div class="metric-label">${pick('V2 语义向量', 'V2 Embeddings')}</div>
          <div class="metric-value">${
            s.config.embedding.enabled
              ? emb
                ? `${emb.upToDateNotes}/${emb.eligibleNotes}`
                : pick('已启用', 'Enabled')
              : pick('未启用', 'Disabled')
          }</div>
          <div class="metric-sub">${
            s.config.embedding.enabled
              ? `${esc(s.config.embedding.model)}${emb?.dims ? ` (${emb.dims}d)` : ''}`
              : pick('仅词法 + PPR', 'Lexical + PPR only')
          }</div>
        </div>
        <div class="metric-cell">
          <div class="metric-label">${pick('Auto-Dream 路由', 'Auto-Dream Route')}</div>
          <div class="metric-value">${esc(tierLabel)}</div>
          <div class="metric-sub">${
            gate.eligible
              ? pick('满足门控待整理', 'Ready to consolidate')
              : pick(
                  `待办 L2: ${s.pendingDream ? s.pendingDream.workItemsCount : 0} 项`,
                  `Pending L2: ${s.pendingDream ? s.pendingDream.workItemsCount : 0}`,
                )
          }</div>
        </div>
        <div class="metric-cell">
          <div class="metric-label">${pick('健康自检', 'Health Check')}</div>
          <div class="metric-value ${d.ok ? 'status-ok' : 'status-warn'}">${pick(`${passCount}/${d.checks.length} 通过`, `${passCount}/${d.checks.length} Passed`)}</div>
          <div class="metric-sub">${pick(
            `已接入 ${installedCount} 个客户端 · 热记忆 ${hot.lines}/${hot.maxLines} 行`,
            `${installedCount} clients connected · Hot index ${hot.lines}/${hot.maxLines} lines`,
          )}</div>
        </div>
      </div>

      <div class="action-row" style="margin-top: 0.9rem;">
        <button type="button" class="btn btn-primary" data-action="op-embed" ${busyKeys.has('op-embed') || !s.vaultInitialized ? 'disabled' : ''}>
          ${busyKeys.has('op-embed') ? pick('正在补齐向量...', 'Embedding...') : pick('差量补齐向量', 'Embed Missing')}
        </button>
        <button type="button" class="btn" data-action="op-reindex" ${busyKeys.has('op-reindex') || !s.vaultInitialized ? 'disabled' : ''}>
          ${busyKeys.has('op-reindex') ? pick('重建中...', 'Rebuilding...') : pick('全量重建索引', 'Rebuild Index')}
        </button>
        <button type="button" class="btn" data-action="op-dream" ${busyKeys.has('op-dream') || !s.vaultInitialized ? 'disabled' : ''}>
          ${busyKeys.has('op-dream') ? pick('Dream 整理中...', 'Running Dream...') : pick('立即执行 Dream 整理', 'Run Dream Now')}
        </button>
      </div>

      ${
        lastOpsMessage
          ? `<div class="status-banner" data-tone="${lastOpsMessage.tone}">${esc(lastOpsMessage.text)}</div>`
          : ''
      }
    </section>

    <section class="section-block">
      <div class="section-head">
        <div>
          <h2>${pick(
            `本机 AI 客户端生态接入（自动探测 ${detectedCount}/${s.agents.length}）`,
            `Local AI Client Integrations (${detectedCount}/${s.agents.length} Detected)`,
          )}</h2>
          <p class="section-desc">${pick(
            '通过统一内核与薄能力适配层平等接入 Antigravity、DeepSeek Harness、Claude Code、Claude Desktop 与 OpenAI Codex CLI。勾选所需客户端一键安装或同步，修改前自动创建 .bak 备份。',
            'Connect Antigravity, DeepSeek Harness, Claude Code, Claude Desktop, and OpenAI Codex CLI via one unified local core. Select clients to install or sync; automatic .bak backups are created before edits.',
          )}</p>
        </div>
        <div class="action-row">
          <button type="button" class="btn btn-sm" data-action="op-scan-agents" ${busyKeys.has('op-scan') ? 'disabled' : ''}>
            ${busyKeys.has('op-scan') ? pick('扫描中...', 'Scanning...') : pick('重新扫描', 'Rescan')}
          </button>
          <button type="button" class="btn btn-sm btn-primary" data-action="op-connect" ${busyKeys.has('op-connect') || !s.vaultInitialized || selectedAgentTargets.size === 0 ? 'disabled' : ''}>
            ${
              busyKeys.has('op-connect')
                ? pick('接入中...', 'Connecting...')
                : !s.vaultInitialized
                  ? pick('请先初始化 Vault', 'Initialize Vault First')
                  : pick(`接入 / 同步所选 (${selectedAgentTargets.size})`, `Connect / Sync Selected (${selectedAgentTargets.size})`)
            }
          </button>
        </div>
      </div>

      <div class="table-wrapper" tabindex="0" role="region" aria-label="${esc(pick('本机 AI 客户端接入列表', 'Local AI Client Integrations'))}">
        <table class="responsive-table">
          <thead>
            <tr>
              <th>${pick('客户端', 'Client')}</th>
              <th>${lblStatus}</th>
              <th>${lblCapabilities}</th>
              <th>${lblActions}</th>
            </tr>
          </thead>
          <tbody>
            ${s.agents
              .map(
                (a) => `
              <tr>
                <th>
                  <label class="check-label">
                    <input type="checkbox" data-agent-select="${esc(a.target)}" ${selectedAgentTargets.has(a.target) ? 'checked' : ''}>
                    <span>${esc(a.label)}</span>
                  </label>
                  <div class="row-meta">${esc(localizeAgentDetail(a.detail))}</div>
                </th>
                <td data-label="${esc(lblStatus)}" class="status-cell ${a.installed ? 'status-ok' : a.detected ? 'status-warn' : ''}">
                  ${a.installed ? pick('已接入', 'Connected') : a.detected ? pick('已探测', 'Detected') : pick('未安装', 'Not Installed')}
                </td>
                <td data-label="${esc(lblCapabilities)}" class="mono">${esc(a.capabilities.join(' · '))}</td>
                <td data-label="${esc(lblActions)}">
                  ${
                    a.installed
                      ? `<button type="button" class="btn btn-sm btn-danger" data-action="op-disconnect-agent" data-target="${esc(a.target)}" data-label="${esc(a.label)}" ${busyKeys.has('op-connect') ? 'disabled' : ''}>${pick('卸载', 'Disconnect')}</button>`
                      : `<span class="muted">—</span>`
                  }
                </td>
              </tr>`,
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </section>

    <section class="section-block">
      <div class="section-head">
        <div>
          <h2>${pick('热记忆水位与稳定前缀', 'Hot Index & Stable Prefix')}</h2>
          <p class="section-desc">${pick(
            `SessionStart 注入前会自动剥离时间戳以维持 KV-Cache 前缀稳定，估算约 ${hot.estimatedTokens} tokens。`,
            `Timestamps are stripped before SessionStart injection to preserve KV-cache prefix stability (~${hot.estimatedTokens} tokens estimated).`,
          )}</p>
        </div>
      </div>

      <div class="meter-row">
        <div class="meter-item">
          <div class="meter-label-row">
            <span>${pick('行数配额', 'Line Budget')}</span>
            <span class="mono">${pick(`${hot.lines} / ${hot.maxLines} 行`, `${hot.lines} / ${hot.maxLines} lines`)}</span>
          </div>
          <progress max="${hot.maxLines}" value="${Math.min(hot.lines, hot.maxLines)}"></progress>
        </div>
        <div class="meter-item">
          <div class="meter-label-row">
            <span>${pick('字节体积', 'Byte Size')}</span>
            <span class="mono">${formatBytes(hot.bytes)} / ${formatBytes(hot.maxBytes)}</span>
          </div>
          <progress max="${hot.maxBytes}" value="${Math.min(hot.bytes, hot.maxBytes)}"></progress>
        </div>
      </div>

      <details>
        <summary>${pick('预览实际注入给 Agent 的 MEMORY.md 稳定正文', 'Preview Stable MEMORY.md Payload Injected to Agents')}</summary>
        <div class="details-body">
          <pre class="code-view">${esc(hot.stableContent)}</pre>
        </div>
      </details>
    </section>

    <section class="section-block">
      <div class="section-head">
        <div>
          <h2>${pick('Auto-Dream 2.1 四道门控状态', 'Auto-Dream 2.1 Four-Stage Gates')}</h2>
          <p class="section-desc">${esc(localizeDreamGateReason(gate))}</p>
        </div>
      </div>
      <div class="table-wrapper" tabindex="0" role="region" aria-label="${esc(pick('Auto-Dream 门控详情', 'Auto-Dream Gate Details'))}">
        <table class="responsive-table">
          <thead>
            <tr>
              <th>${pick('门控维度', 'Gate')}</th>
              <th>${lblGateState}</th>
              <th>${lblGateThreshold}</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th>${pick('时间门控', 'Time Gate')}</th>
              <td data-label="${esc(lblGateState)}" class="mono">${
                gate.hoursSinceLastDream !== undefined
                  ? pick(
                      `已过 ${gate.hoursSinceLastDream} 小时（上次 ${formatShortDate(gate.lastDreamAt)}）`,
                      `${gate.hoursSinceLastDream}h elapsed (last: ${formatShortDate(gate.lastDreamAt)})`,
                    )
                  : pick('尚未运行过 Dream', 'Never run yet')
              }</td>
              <td data-label="${esc(lblGateThreshold)}" class="mono">${pick(`${gate.minHours} 小时`, `${gate.minHours}h`)}</td>
            </tr>
            <tr>
              <th>${pick('增量信号门控', 'Incremental Signal')}</th>
              <td data-label="${esc(lblGateState)}" class="mono">${pick(
                `变更 ${gate.changedNotesSinceLastDream} 篇 · 待整理流水 ${gate.pendingDailyCount} 篇`,
                `${gate.changedNotesSinceLastDream} changed notes · ${gate.pendingDailyCount} pending daily logs`,
              )}</td>
              <td data-label="${esc(lblGateThreshold)}" class="mono">${pick(
                `≥ ${gate.minChangedNotes} 篇 或 ≥ ${gate.minPendingDaily} 篇流水`,
                `≥ ${gate.minChangedNotes} notes or ≥ ${gate.minPendingDaily} daily logs`,
              )}</td>
            </tr>
            <tr>
              <th>${pick('写静默与锁状态', 'Quiescence & Lock')}</th>
              <td data-label="${esc(lblGateState)}" class="mono">${
                gate.lockHolderPid
                  ? pick(`运行中 (PID ${gate.lockHolderPid})`, `Running (PID ${gate.lockHolderPid})`)
                  : pick('空闲', 'Idle')
              }${
                gate.secondsSinceLastWrite !== undefined
                  ? pick(` · 距上次写入 ${gate.secondsSinceLastWrite}s`, ` · ${gate.secondsSinceLastWrite}s since last write`)
                  : ''
              }</td>
              <td data-label="${esc(lblGateThreshold)}" class="mono">${pick(
                `冷却 ${s.config.dream.quiescenceSeconds}s · 节流 ${gate.scanThrottleMinutes}m`,
                `Cooldown ${s.config.dream.quiescenceSeconds}s · Throttle ${gate.scanThrottleMinutes}m`,
              )}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="section-block">
      <div class="section-head">
        <div>
          <h2>${pick('系统自检清单（Doctor）', 'System Diagnostics (Doctor)')}</h2>
        </div>
      </div>
      <div class="table-wrapper" tabindex="0" role="region" aria-label="${esc(pick('系统自检清单', 'System Diagnostics'))}">
        <table class="responsive-table">
          <thead>
            <tr>
              <th>${pick('组件', 'Component')}</th>
              <th>${lblStatus}</th>
              <th>${lblDoctorDetail}</th>
            </tr>
          </thead>
          <tbody>
            ${d.checks
              .map(
                (c) => `
              <tr>
                <th>${esc(c.name)}</th>
                <td data-label="${esc(lblStatus)}" class="status-cell ${c.ok ? 'status-ok' : 'status-bad'}">${c.ok ? pick('正常', 'OK') : pick('需关注', 'Attention')}</td>
                <td data-label="${esc(lblDoctorDetail)}" class="mono">${esc(c.detail)}</td>
              </tr>`,
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

function renderModelsPanel(s: DashboardState): string {
  const m = draft!;
  const cfg = getGlobalConfig(s);
  const storedTheme = getStoredColorScheme();
  const localePref = getUiLocalePreference();

  const llmOriginChanged = isOriginChangedFromPersisted(
    cfg.dream.llm.hasInlineApiKey,
    m.llmPersistedOrigin,
    m.llmBaseUrl,
  );
  const embOriginChanged = isOriginChangedFromPersisted(
    cfg.embedding.hasInlineApiKey,
    m.embPersistedOrigin,
    m.embBaseUrl,
  );

  const llmKeyStatus = buildLlmKeyHintText(cfg, llmOriginChanged);
  const embKeyStatus = buildEmbKeyHintText(cfg, embOriginChanged);

  const wsVault = s.activeWorkspaceVault;
  const wsDreamMode = wsVault ? resolveWsDreamMode(wsVault) : 'inherit';
  const wsEmbedMode = wsVault ? resolveWsEmbedMode(wsVault) : 'inherit';
  const wsStrategySection = wsVault
    ? `
    <section class="section-block">
      <div class="section-head">
        <div>
          <h1>${pick(`专属库策略：@${esc(wsVault.slug)}`, `Workspace Vault Policy: @${esc(wsVault.slug)}`)}</h1>
          <p class="section-desc">${pick(
            `绑定工作区 <span class="mono">${esc(wsVault.workspacePath)}</span> · 复用下方全局凭据与端点，默认跟随全局，可按需独立切换本库的 Auto-Dream 与 V2 语义向量档位。`,
            `Bound to <span class="mono">${esc(wsVault.workspacePath)}</span> · Reuses global endpoints/credentials below by default; override Auto-Dream and V2 Embeddings independently for this vault.`,
          )}</p>
        </div>
      </div>

      <form id="ws-vault-policy-form">
        <fieldset class="dialog-fieldset" style="margin-bottom: 0.8rem;">
          <legend>${pick('Auto-Dream 2.1 整理策略', 'Auto-Dream 2.1 Policy')}</legend>
          <div class="radio-stack">
            <label class="radio-option">
              <input type="radio" name="wsDreamMode" value="inherit" ${wsDreamMode === 'inherit' ? 'checked' : ''}>
              <span>${pick(
                '<strong>跟随全局 Auto-Dream（inherit，默认）</strong>：直接复用下方全局 Auto-Dream 路由（若全局已配 Tier 1 独立模型即跑 Tier 1，否则按全局 Tier 2 / Tier 3 走）。',
                '<strong>Inherit Global Auto-Dream (inherit, default)</strong>: Reuses the global Auto-Dream routing below (Tier 1 API if configured, otherwise Tier 2 / Tier 3).',
              )}</span>
            </label>
            <label class="radio-option">
              <input type="radio" name="wsDreamMode" value="host-tier2" ${wsDreamMode === 'host-tier2' ? 'checked' : ''}>
              <span>${pick(
                '<strong>宿主子代理（host-tier2）</strong>：屏蔽第三方云端 Tier 1 API，启用当前工作区宿主客户端子代理（Antigravity <code>flash_lite</code> / Claude Code <code>haiku</code>）静默执行 L2 去重连边。',
                '<strong>Host Subagent (host-tier2)</strong>: Blocks third-party cloud Tier 1 APIs and delegates silent L2 consolidation to the host client subagent (Antigravity <code>flash_lite</code> / Claude Code <code>haiku</code>).',
              )}</span>
            </label>
            <label class="radio-option">
              <input type="radio" name="wsDreamMode" value="local-only" ${wsDreamMode === 'local-only' ? 'checked' : ''}>
              <span>${pick(
                '<strong>纯本地仅 L1（local-only）</strong>：高隐私零外发，仅做本机机械索引与归档维护（若全局 Tier 1 为本机 localhost 离线模型则自动复用），不调云端 API 也不派生宿主子代理。',
                '<strong>Local L1 Only (local-only)</strong>: Strict zero-cloud privacy. Runs deterministic local maintenance only (reuses localhost offline Tier 1 models if configured); never calls cloud APIs or host subagents.',
              )}</span>
            </label>
          </div>
        </fieldset>

        <fieldset class="dialog-fieldset" style="margin-bottom: 0.85rem;">
          <legend>${pick('V2 语义向量策略', 'V2 Semantic Embeddings Policy')}</legend>
          <div class="radio-stack">
            <label class="radio-option">
              <input type="radio" name="wsEmbeddingMode" value="inherit" ${wsEmbedMode === 'inherit' ? 'checked' : ''}>
              <span>${pick(
                '<strong>跟随全局语义向量（inherit，默认）</strong>：直接复用下方全局向量端点（Cloudflare / OpenAI / Ollama），自动差量补齐并参与混合语义检索与 Dream 查重。',
                '<strong>Inherit Global Embeddings (inherit, default)</strong>: Reuses the global embedding endpoint below (Ollama / OpenAI-compatible) for incremental indexing, hybrid search, and Dream dedupe.',
              )}</span>
            </label>
            <label class="radio-option">
              <input type="radio" name="wsEmbeddingMode" value="local-only" ${wsEmbedMode === 'local-only' ? 'checked' : ''}>
              <span>${pick(
                '<strong>仅本地词法 + PPR（local-only）</strong>：高隐私零外发，屏蔽云端向量端点（仅本机 localhost Ollama 自动复用），工作区内预召回亦不向云端发送提问文本。',
                '<strong>Local Lexical + PPR (local-only)</strong>: Zero-cloud privacy. Blocks cloud embedding endpoints (reuses localhost Ollama only); Pre-Recall never sends queries to cloud endpoints.',
              )}</span>
            </label>
            <label class="radio-option">
              <input type="radio" name="wsEmbeddingMode" value="off" ${wsEmbedMode === 'off' ? 'checked' : ''}>
              <span>${pick(
                '<strong>关闭语义向量（off）</strong>：强制关闭本库向量索引（即使本机运行 Ollama 也不建向量），纯词法 + Trigram + PPR。',
                '<strong>Disable Embeddings (off)</strong>: Disables vector indexing for this vault completely (even with local Ollama), using pure BM25 + Trigram + PPR.',
              )}</span>
            </label>
          </div>
        </fieldset>

        <div class="check-row" style="margin-bottom: 0.9rem;">
          <label class="check-label">
            <input type="checkbox" id="ws-policy-strict-lock" ${wsVault.strictLock ? 'checked' : ''}>
            <span>${pick(
              '<strong>严格锁死本工作区（strictLock）</strong>：开启后即使在外部会话主动点名（cross_workspace）也被硬拒绝，物理上仅允许在本工作区内访问。',
              '<strong>Strict Workspace Lock (strictLock)</strong>: Hard-blocks access from outside this workspace even when explicitly requested via cross_workspace.',
            )}</span>
          </label>
        </div>

        <div class="action-row">
          <button type="submit" class="btn btn-primary" ${busyKeys.has('ws-policy') ? 'disabled' : ''}>
            ${busyKeys.has('ws-policy') ? pick('保存中...', 'Saving...') : pick('保存本专属库策略', 'Save Vault Policy')}
          </button>
          <button type="button" class="btn" data-action="switch-global-vault">${pick('切回全局公共库', 'Back to Global Vault')}</button>
        </div>
      </form>
    </section>
  `
    : '';

  return `
    ${wsStrategySection}
    <section class="section-block">
      <div class="section-head">
        <div>
          <h1>${
            wsVault
              ? pick('全局共享模型与密钥（供全局库与 inherit 专属库复用）', 'Global Models & Keys (Shared by Global & Inherit Vaults)')
              : pick('Auto-Dream 2.1 模型与密钥', 'Auto-Dream 2.1 Models & Keys')
          }</h1>
          <p class="section-desc">${pick(
            `所有密钥仅写入本机 <span class="mono">${esc(cfg.configPath)}</span>，绝不进入 Obsidian Vault 或大模型对话上下文。`,
            `All secrets are stored locally in <span class="mono">${esc(cfg.configPath)}</span> and never enter your Obsidian Vault or LLM prompts.`,
          )}</p>
        </div>
      </div>

      <form id="dream-form" novalidate>
        <div class="field" style="margin-bottom: 1rem;">
          <label>${pick('L2 语义整理执行层级', 'L2 Semantic Consolidation Tier')}</label>
          <div class="segmented" role="radiogroup" aria-label="${esc(pick('Auto-Dream 路由模式', 'Auto-Dream Routing Mode'))}">
            <input type="radio" id="mode-tier1" name="dreamMode" value="tier1" ${m.dreamMode === 'tier1' ? 'checked' : ''}>
            <label for="mode-tier1">${pick('Tier 1 独立 API', 'Tier 1 Dedicated API')}</label>
            <input type="radio" id="mode-tier2" name="dreamMode" value="tier2" ${m.dreamMode === 'tier2' ? 'checked' : ''}>
            <label for="mode-tier2">${pick('Tier 2 宿主子代理', 'Tier 2 Host Subagent')}</label>
            <input type="radio" id="mode-tier3" name="dreamMode" value="tier3" ${m.dreamMode === 'tier3' ? 'checked' : ''}>
            <label for="mode-tier3">${pick('Tier 3 仅 L1', 'Tier 3 L1 Only')}</label>
          </div>
        </div>

        ${
          m.dreamMode === 'tier1'
            ? `
          <div class="form-grid">
            <div class="field field-full">
              <label for="llm-preset">${pick('快速填充常用厂商预设', 'Provider Preset')}</label>
              <select id="llm-preset">
                <option value="">${pick('选择厂商预设以自动填充 Base URL 与建议模型...', 'Choose a provider preset to fill Base URL & recommended models...')}</option>
                ${LLM_PRESETS.map((p) => `<option value="${esc(p.id)}">${esc(pick(p.labelZh, p.labelEn))} (${esc(p.baseUrl)})</option>`).join('')}
              </select>
            </div>

            <div class="field">
              <label for="llm-base-url">${pick('OpenAI 兼容 Base URL', 'OpenAI-Compatible Base URL')}</label>
              <input type="url" id="llm-base-url" required placeholder="https://api.deepseek.com/v1" value="${esc(m.llmBaseUrl)}" data-error="llm-base-url-err">
              <div id="llm-base-url-err" class="error-msg">${pick('请输入合法的 http:// 或 https:// 接口地址。', 'Enter a valid http:// or https:// endpoint URL.')}</div>
            </div>

            <div class="field">
              <label for="llm-model">${pick('默认模型名', 'Default Model')}</label>
              <input type="text" id="llm-model" required placeholder="deepseek-chat" value="${esc(m.llmModel)}" data-error="llm-model-err">
              <div id="llm-model-err" class="error-msg">${pick('模型名称不能为空。', 'Model name is required.')}</div>
            </div>

            <div class="field">
              <label for="llm-api-key">${pick('直存 API Key（可选，留空保持现有密钥）', 'Inline API Key (optional; leave blank to keep)')}</label>
              <span id="llm-key-hint" class="field-hint${llmOriginChanged ? ' status-warn' : ''}">${esc(llmKeyStatus)}</span>
              <div class="input-inline">
                <input type="${m.llmShowKey ? 'text' : 'password'}" id="llm-api-key" autocomplete="off" placeholder="${cfg.dream.llm.hasInlineApiKey && !llmOriginChanged ? pick('输入新密钥以替换，留空则保留原密钥', 'Enter new key to replace, or leave blank to keep') : 'sk-...'}" value="${esc(m.llmNewApiKey)}">
                <button type="button" class="btn btn-sm" data-action="toggle-llm-key">${m.llmShowKey ? pick('隐藏', 'Hide') : pick('显示', 'Show')}</button>
              </div>
              ${
                cfg.dream.llm.hasInlineApiKey
                  ? `<label id="llm-clear-key-wrap" class="check-label" style="margin-top:0.25rem;"${llmOriginChanged ? ' hidden' : ''}><input type="checkbox" id="llm-clear-key" ${m.llmClearApiKey ? 'checked' : ''}><span>${pick('保存时清空已直存的 API Key', 'Clear stored inline API key on save')}</span></label>`
                  : ''
              }
            </div>

            <div class="field">
              <label for="llm-api-key-env">${pick('或绑定环境变量名（优先于直存 Key）', 'Or Bind Env Variable (takes precedence)')}</label>
              <span class="field-hint">${pick('例如 DEEPSEEK_API_KEY / OPENAI_API_KEY', 'e.g. DEEPSEEK_API_KEY / OPENAI_API_KEY')}</span>
              <input type="text" id="llm-api-key-env" autocomplete="off" placeholder="DEEPSEEK_API_KEY" value="${esc(m.llmApiKeyEnv)}">
            </div>
          </div>
        `
            : m.dreamMode === 'tier2'
              ? `
          <div class="form-grid">
            <div class="field">
              <label for="host-subagent-model">${pick('宿主后台子代理模型档位（Tier 2 兜底）', 'Host Background Subagent Tier (Tier 2 Fallback)')}</label>
              <span class="field-hint">${pick(
                '不配置外部 API 时，在支持原生后台子代理的宿主（Antigravity / Claude Code）中由 SessionStart 异步派发轻量模型消化待整理项。',
                'Without an external API, hosts supporting background subagents (Antigravity / Claude Code) asynchronously delegate pending items on SessionStart.',
              )}</span>
              <select id="host-subagent-model">
                <option value="flash_lite" ${m.hostModel === 'flash_lite' ? 'selected' : ''}>${pick('轻量级（Antigravity: flash_lite / Claude Code: haiku，推荐）', 'Lightweight (Antigravity: flash_lite / Claude Code: haiku, recommended)')}</option>
                <option value="flash" ${m.hostModel === 'flash' ? 'selected' : ''}>${pick('均衡级（Antigravity: flash / Claude Code: sonnet）', 'Balanced (Antigravity: flash / Claude Code: sonnet)')}</option>
                <option value="inherit" ${m.hostModel === 'inherit' ? 'selected' : ''}>${pick('跟随主会话模型（inherit）', 'Inherit Primary Model (inherit)')}</option>
              </select>
            </div>
          </div>
        `
              : `
          <p class="section-desc">${pick(
            '当前选择仅在空闲期自动执行零成本 L1 维护（索引同步、自然遗忘归档与热索引重建），L2 语义去重仅在手动触发时运行。',
            'Runs zero-cost deterministic L1 maintenance during idle periods (index sync, natural forgetting, MEMORY.md rebuild). L2 semantic deduplication runs only when triggered manually.',
          )}</p>
        `
        }

        <details>
          <summary>${pick('高级选项：快慢双模型拆分、思考等级与 4 道门控阈值', 'Advanced: Fast/Consolidation Split, Reasoning Effort & Gate Thresholds')}</summary>
          <div class="details-body">
            <div class="form-grid">
              ${
                m.dreamMode === 'tier1'
                  ? `
                <div class="field">
                  <label for="llm-fast-model">${pick('快模型 fastModel（可选，用于日志与日期）', 'Fast Model (fastModel, optional for logs & dates)')}</label>
                  <input type="text" id="llm-fast-model" placeholder="${esc(pick('留空则继承默认模型', 'Leave blank to use default model'))}" value="${esc(m.llmFastModel)}">
                </div>
                <div class="field">
                  <label for="llm-cons-model">${pick('强模型 consolidationModel（可选，用于冲突裁决）', 'Strong Model (consolidationModel, optional for conflicts)')}</label>
                  <input type="text" id="llm-cons-model" placeholder="${esc(pick('留空则继承默认模型', 'Leave blank to use default model'))}" value="${esc(m.llmConsModel)}">
                </div>
                <div class="field">
                  <label for="llm-fast-reasoning">${pick('快任务思考等级 (fastReasoningEffort)', 'Fast Reasoning Effort (fastReasoningEffort)')}</label>
                  <select id="llm-fast-reasoning">
                    ${['none', 'minimal', 'low', 'medium', 'high', 'omit']
                      .map((v) => `<option value="${v}" ${m.llmFastReasoning === v ? 'selected' : ''}>${v}</option>`)
                      .join('')}
                  </select>
                </div>
                <div class="field">
                  <label for="llm-cons-reasoning">${pick('强裁决思考等级 (consolidationReasoningEffort)', 'Consolidation Reasoning Effort')}</label>
                  <select id="llm-cons-reasoning">
                    ${['low', 'medium', 'high', 'none', 'minimal', 'omit']
                      .map((v) => `<option value="${v}" ${m.llmConsReasoning === v ? 'selected' : ''}>${v}</option>`)
                      .join('')}
                  </select>
                </div>
              `
                  : ''
              }
              <div class="field">
                <label for="dream-min-hours">${pick('时间门控 minHours（小时）', 'Time Gate minHours (hours)')}</label>
                <input type="number" id="dream-min-hours" min="0" max="720" step="1" value="${m.minHours}">
              </div>
              <div class="field">
                <label for="dream-min-changed">${pick('脏笔记信号阈值 minChangedNotes', 'Changed Notes Threshold (minChangedNotes)')}</label>
                <input type="number" id="dream-min-changed" min="1" max="500" step="1" value="${m.minChangedNotes}">
              </div>
              <div class="field">
                <label for="dream-min-daily">${pick('待整理流水阈值 minPendingDaily', 'Pending Daily Logs Threshold (minPendingDaily)')}</label>
                <input type="number" id="dream-min-daily" min="1" max="100" step="1" value="${m.minPendingDaily}">
              </div>
              <div class="field">
                <label for="dream-quiescence">${pick('云同步写静默冷却 quiescenceSeconds（秒）', 'Write Quiescence Cooldown (seconds)')}</label>
                <input type="number" id="dream-quiescence" min="0" max="600" step="5" value="${m.quiescenceSeconds}">
              </div>
              <div class="field">
                <label for="dream-throttle">${pick('门控检查节流 scanThrottleMinutes（分钟）', 'Gate Check Throttle (minutes)')}</label>
                <input type="number" id="dream-throttle" min="0" max="1440" step="1" value="${m.scanThrottleMinutes}">
              </div>
              <div class="field">
                <label for="dream-max-items">${pick('单次 L2 配额上限 maxItemsPerCategory', 'Per-Run L2 Cap (maxItemsPerCategory)')}</label>
                <input type="number" id="dream-max-items" min="1" max="20" step="1" value="${m.maxItemsPerCategory}">
              </div>
              <div class="field field-full">
                <div class="check-row">
                  <label class="check-label"><input type="checkbox" id="dream-enabled" ${m.dreamEnabled ? 'checked' : ''}><span>${pick('启用 Auto-Dream 自动整理', 'Enable Auto-Dream Background Consolidation')}</span></label>
                  <label class="check-label"><input type="checkbox" id="dream-stop" ${m.autoTriggerOnStop ? 'checked' : ''}><span>${pick('回合空闲 Stop Hook 自动触发（Antigravity / Claude Code）', 'Trigger on idle Stop Hook (Antigravity / Claude Code)')}</span></label>
                  <label class="check-label"><input type="checkbox" id="dream-session" ${m.autoTriggerOnSessionStart ? 'checked' : ''}><span>${pick('SessionStart 静默触发 / 委派', 'Silent trigger / delegation on SessionStart')}</span></label>
                </div>
              </div>
            </div>
          </div>
        </details>

        <div class="action-row" style="margin-top: 0.9rem;">
          <button type="submit" class="btn btn-primary" ${busyKeys.has('save-dream') ? 'disabled' : ''}>
            ${busyKeys.has('save-dream') ? pick('保存中...', 'Saving...') : pick('保存 Dream 配置', 'Save Dream Config')}
          </button>
          ${
            m.dreamMode === 'tier1'
              ? `<button type="button" class="btn" data-action="test-dream-llm" ${busyKeys.has('test-llm') ? 'disabled' : ''}>
                  ${busyKeys.has('test-llm') ? pick('测试连接中...', 'Testing...') : pick('测试模型连通性', 'Test Connection')}
                </button>`
              : ''
          }
        </div>
        ${
          llmTestMessage
            ? `<div class="status-banner" data-tone="${llmTestMessage.tone}">${esc(llmTestMessage.text)}</div>`
            : ''
        }
      </form>
    </section>

    <section class="section-block">
      <div class="section-head">
        <div>
          <h2>${pick('V2 语义向量引擎（Embeddings）', 'V2 Semantic Embeddings Engine')}</h2>
          <p class="section-desc">${pick(
            '支持本地 Ollama 与任意 OpenAI 兼容端点；私密笔记（visibility=private）永远不会向量化或外发。',
            'Supports local Ollama and any OpenAI-compatible endpoint. Private notes (visibility=private) are never embedded or sent externally.',
          )}</p>
        </div>
      </div>

      <form id="embed-form" novalidate>
        <div class="field" style="margin-bottom: 1rem;">
          <label>${pick('向量后端模式', 'Embedding Backend')}</label>
          <div class="segmented" role="radiogroup" aria-label="${esc(pick('向量后端模式', 'Embedding Backend'))}">
            <input type="radio" id="emb-ollama" name="embProvider" value="ollama" ${m.embProvider === 'ollama' ? 'checked' : ''}>
            <label for="emb-ollama">${pick('本地 Ollama', 'Local Ollama')}</label>
            <input type="radio" id="emb-openai" name="embProvider" value="openai" ${m.embProvider === 'openai' ? 'checked' : ''}>
            <label for="emb-openai">${pick('OpenAI 兼容 API', 'OpenAI-Compatible API')}</label>
            <input type="radio" id="emb-none" name="embProvider" value="none" ${m.embProvider === 'none' ? 'checked' : ''}>
            <label for="emb-none">${pick('关闭（仅词法 + PPR）', 'Disabled (Lexical + PPR)')}</label>
          </div>
        </div>

        ${
          m.embProvider !== 'none'
            ? `
          <div class="form-grid">
            <div class="field">
              <label for="emb-base-url">${pick('向量端点 URL', 'Embedding Endpoint URL')}</label>
              <input type="url" id="emb-base-url" required placeholder="${m.embProvider === 'ollama' ? 'http://127.0.0.1:11434' : 'https://api.openai.com/v1'}" value="${esc(m.embBaseUrl)}" data-error="emb-url-err">
              <div id="emb-url-err" class="error-msg">${pick('请输入合法的端点 URL。', 'Enter a valid endpoint URL.')}</div>
            </div>

            <div class="field">
              <label for="emb-model">${pick('向量模型名称', 'Embedding Model')}</label>
              <div class="input-inline">
                <input type="text" id="emb-model" list="ollama-model-list" required placeholder="${m.embProvider === 'ollama' ? 'qwen3-embedding:0.6b' : 'text-embedding-3-small'}" value="${esc(m.embModel)}" data-error="emb-model-err">
                ${
                  m.embProvider === 'ollama'
                    ? `<button type="button" class="btn btn-sm" data-action="fetch-ollama" ${busyKeys.has('ollama') ? 'disabled' : ''}>${busyKeys.has('ollama') ? pick('拉取中...', 'Fetching...') : pick('读取本机模型', 'Fetch Local Models')}</button>`
                    : ''
                }
              </div>
              <datalist id="ollama-model-list">
                ${ollamaModels.map((om) => `<option value="${esc(om.name)}">${esc(om.name)}${om.sizeMb ? ` (${om.sizeMb} MB)` : ''}</option>`).join('')}
              </datalist>
              <div id="emb-model-err" class="error-msg">${pick('请输入模型名。', 'Model name is required.')}</div>
            </div>

            ${
              m.embProvider === 'openai'
                ? `
              <div class="field">
                <label for="emb-api-key">${pick('直存 API Key（留空保持现有密钥）', 'Inline API Key (leave blank to keep)')}</label>
                <span id="emb-key-hint" class="field-hint${embOriginChanged ? ' status-warn' : ''}">${esc(embKeyStatus)}</span>
                <div class="input-inline">
                  <input type="${m.embShowKey ? 'text' : 'password'}" id="emb-api-key" autocomplete="off" placeholder="${cfg.embedding.hasInlineApiKey && !embOriginChanged ? pick('输入新密钥以替换', 'Enter new key to replace') : 'sk-...'}" value="${esc(m.embNewApiKey)}">
                  <button type="button" class="btn btn-sm" data-action="toggle-emb-key">${m.embShowKey ? pick('隐藏', 'Hide') : pick('显示', 'Show')}</button>
                </div>
                ${
                  cfg.embedding.hasInlineApiKey
                    ? `<label id="emb-clear-key-wrap" class="check-label" style="margin-top:0.25rem;"${embOriginChanged ? ' hidden' : ''}><input type="checkbox" id="emb-clear-key" ${m.embClearApiKey ? 'checked' : ''}><span>${pick('保存时清空已直存的向量 API Key', 'Clear stored inline embedding API key on save')}</span></label>`
                    : ''
                }
              </div>
              <div class="field">
                <label for="emb-api-key-env">${pick('或绑定环境变量名', 'Or Bind Env Variable')}</label>
                <input type="text" id="emb-api-key-env" autocomplete="off" placeholder="OPENAI_API_KEY" value="${esc(m.embApiKeyEnv)}">
              </div>
            `
                : ''
            }

            <div class="field field-full">
              <label for="emb-min-sim">${pick('最低余弦相似度阈值 minSimilarity（过滤语义误召回）', 'Minimum Cosine Similarity (minSimilarity)')}</label>
              <div class="range-row">
                <input type="range" id="emb-min-sim" min="0.10" max="0.85" step="0.01" value="${m.embMinSimilarity.toFixed(2)}">
                <span id="emb-min-sim-val" class="range-value">${m.embMinSimilarity.toFixed(2)}</span>
              </div>
              <span class="field-hint">${pick(
                '默认校准值 0.45；调高可减少闲聊误命中，调低可放宽跨语种语义召回。',
                'Calibrated default: 0.45. Raise to reduce false positives on casual chat; lower to broaden cross-lingual recall.',
              )}</span>
            </div>

            <div class="field">
              <label for="emb-timeout">${pick('请求超时 timeoutMs（毫秒）', 'Request Timeout (ms)')}</label>
              <input type="number" id="emb-timeout" min="300" max="60000" step="100" value="${m.embTimeoutMs}">
            </div>

            <div class="field">
              <label for="emb-batch">${pick('批量大小 batchSize', 'Batch Size (batchSize)')}</label>
              <input type="number" id="emb-batch" min="1" max="64" step="1" value="${m.embBatchSize}">
            </div>
          </div>
        `
            : ''
        }

        <div class="action-row" style="margin-top: 0.9rem;">
          <button type="submit" class="btn btn-primary" ${busyKeys.has('save-emb') ? 'disabled' : ''}>
            ${busyKeys.has('save-emb') ? pick('保存中...', 'Saving...') : pick('保存向量配置', 'Save Embeddings Config')}
          </button>
          ${
            m.embProvider !== 'none'
              ? `
            <button type="button" class="btn" data-action="test-embedding" ${busyKeys.has('test-emb') ? 'disabled' : ''}>
              ${busyKeys.has('test-emb') ? pick('测试推理中...', 'Testing...') : pick('测试向量推理', 'Test Embeddings')}
            </button>
            <button type="button" class="btn" data-action="op-embed-force" ${busyKeys.has('op-embed') ? 'disabled' : ''}>
              ${pick('强制重建全部向量', 'Rebuild All Vectors')}
            </button>
          `
              : ''
          }
        </div>
        ${
          embTestMessage
            ? `<div class="status-banner" data-tone="${embTestMessage.tone}">${esc(embTestMessage.text)}</div>`
            : ''
        }
      </form>
    </section>

    <section class="section-block">
      <div class="section-head">
        <div>
          <h2>${pick('版本快照、同步与外观设置', 'Snapshots, Sync & Appearance')}</h2>
          <p class="section-desc">${pick(
            `默认使用本机 <span class="mono">${esc(cfg.history.historyPath)}</span> 压缩快照，完全位于云盘同步目录之外且无需 Vault 内建 .git。`,
            `Defaults to local compressed snapshots at <span class="mono">${esc(cfg.history.historyPath)}</span> — kept outside cloud-synced vaults with no nested .git required.`,
          )}</p>
        </div>
      </div>

      <div class="form-grid" style="margin-bottom: 0.9rem;">
        <div class="field field-full">
          <label>${pick('版本快照引擎', 'Snapshot Backend')}</label>
          <div class="segmented" role="radiogroup" aria-label="${esc(pick('版本快照引擎', 'Snapshot Backend'))}">
            <input type="radio" id="hist-sqlite" name="historyBackend" value="sqlite" ${m.historyBackend === 'sqlite' ? 'checked' : ''}>
            <label for="hist-sqlite">${pick('内置 SQLite（推荐）', 'Built-in SQLite (Recommended)')}</label>
            <input type="radio" id="hist-both" name="historyBackend" value="both" ${m.historyBackend === 'both' ? 'checked' : ''}>
            <label for="hist-both">SQLite + Git</label>
            <input type="radio" id="hist-git" name="historyBackend" value="git" ${m.historyBackend === 'git' ? 'checked' : ''}>
            <label for="hist-git">${pick('仅 Git', 'Git Only')}</label>
            <input type="radio" id="hist-off" name="historyBackend" value="off" ${m.historyBackend === 'off' ? 'checked' : ''}>
            <label for="hist-off">${pick('关闭', 'Off')}</label>
          </div>
        </div>

        ${
          m.historyBackend === 'sqlite' || m.historyBackend === 'both'
            ? `
          <div class="field">
            <label for="cfg-hist-max-rev">${pick('每篇笔记最多保留版本数', 'Max Revisions per Note')}</label>
            <input type="number" id="cfg-hist-max-rev" min="1" max="500" step="1" value="${m.historyMaxRevisions}">
          </div>
          <div class="field">
            <label for="cfg-hist-days">${pick('历史保留天数（Auto-Dream 自动裁剪）', 'Retention Days (Auto-Dream Pruning)')}</label>
            <input type="number" id="cfg-hist-days" min="1" max="3650" step="1" value="${m.historyRetentionDays}">
          </div>
        `
            : ''
        }
      </div>

      <div class="check-row" style="margin-bottom: 0.9rem;">
        <label class="check-label"><input type="checkbox" id="cfg-sync-dsh" ${m.syncDshAgentsMd ? 'checked' : ''}><span>${pick(
          '热索引变更时自动同步已接入客户端的静态托管规则文件（如 Claude Code rules/obsidiary.md）',
          'Auto-sync managed static rule files for connected clients when hot index changes (e.g. Claude Code rules/obsidiary.md)',
        )}</span></label>
      </div>
      <div class="action-row">
        <button type="button" class="btn btn-primary" data-action="save-general" ${busyKeys.has('save-general') ? 'disabled' : ''}>
          ${busyKeys.has('save-general') ? pick('保存中...', 'Saving...') : pick('保存快照与同步设置', 'Save Snapshot & Sync Settings')}
        </button>
      </div>

      <div class="form-grid" style="margin-top: 1.15rem;">
        <div class="field">
          <label>${pick('控制面板界面语言', 'Interface Language')}</label>
          <div class="segmented" role="radiogroup" aria-label="${esc(pick('界面语言', 'Interface Language'))}">
            <input type="radio" id="locale-auto" name="uiLocale" value="auto" ${localePref === 'auto' ? 'checked' : ''}>
            <label for="locale-auto">${pick('跟随浏览器', 'Auto')}</label>
            <input type="radio" id="locale-zh" name="uiLocale" value="zh-CN" ${localePref === 'zh-CN' ? 'checked' : ''}>
            <label for="locale-zh" lang="zh-CN">简体中文</label>
            <input type="radio" id="locale-en" name="uiLocale" value="en" ${localePref === 'en' ? 'checked' : ''}>
            <label for="locale-en" lang="en">English</label>
          </div>
        </div>

        ${
          transport.mode === 'web-http'
            ? `
          <div class="field">
            <label>${pick('本地浏览器外观主题', 'Browser Color Theme')}</label>
            <div class="segmented" role="radiogroup" aria-label="${esc(pick('外观主题', 'Color Theme'))}">
              <input type="radio" id="theme-system" name="uiTheme" value="system" ${storedTheme === 'system' ? 'checked' : ''}>
              <label for="theme-system">${pick('跟随系统', 'System')}</label>
              <input type="radio" id="theme-light" name="uiTheme" value="light" ${storedTheme === 'light' ? 'checked' : ''}>
              <label for="theme-light">${pick('浅色', 'Light')}</label>
              <input type="radio" id="theme-dark" name="uiTheme" value="dark" ${storedTheme === 'dark' ? 'checked' : ''}>
              <label for="theme-dark">${pick('深色', 'Dark')}</label>
            </div>
          </div>
        `
            : ''
        }
      </div>
    </section>
  `;
}

function renderRecallPanel(): string {
  const res = recallResult;
  const lblDecision = pick('判定', 'Decision');
  const lblChannelsScore = pick('通道与分数', 'Channels & Score');
  const lblReason = pick('判定原因', 'Reason');
  const lblFinalScore = pick('综合分', 'Score');
  const lblChannelBreakdown = pick('召回通道明细', 'Channel Breakdown');
  const lblFreshness = pick('鲜度与操作', 'Freshness & Action');

  return `
    <section class="section-block">
      <div class="section-head">
        <div>
          <h1>${pick('检索与自动预召回调试台', 'Recall & Auto Pre-Recall Lab')}</h1>
          <p class="section-desc">${pick(
            '无副作用实测混合检索（BM25 + Trigram + V2 向量 + PPR 图谱扩散）与跨端自动预召回门槛（Antigravity / Claude Code 通用）。',
            'Dry-run hybrid retrieval (BM25 + Trigram + V2 Vectors + PPR graph diffusion) and cross-client Auto Pre-Recall gates with zero side effects.',
          )}</p>
        </div>
      </div>

      <form id="recall-form">
        <div class="form-grid">
          <div class="field field-full">
            <label for="recall-query">${pick('测试查询语句（支持中英文或零字面重合语义提问）', 'Test Query (supports Chinese, English, or zero-overlap semantic queries)')}</label>
            <div class="input-inline">
              <input type="search" id="recall-query" placeholder="${esc(pick('例如：visual galaxy mindmap software 或 我的记忆架构原则', 'e.g. visual galaxy mindmap software or architecture principles'))}" value="${esc(recallForm.query)}">
              <button type="submit" class="btn btn-primary" ${busyKeys.has('recall') ? 'disabled' : ''}>
                ${busyKeys.has('recall') ? pick('检索中...', 'Searching...') : pick('运行模拟', 'Run Simulation')}
              </button>
            </div>
          </div>

          <div class="field">
            <label for="recall-cwd">${pick('模拟工作目录 cwd（项目路由加权）', 'Simulated Working Directory cwd (project boost)')}</label>
            <input type="text" id="recall-cwd" placeholder="${esc(pick('例如 ~/projects/my-app', 'e.g. ~/projects/my-app'))}" value="${esc(recallForm.cwd)}">
          </div>

          <div class="field">
            <label for="recall-domain">${pick('限定域 domain（可选）', 'Domain Filter (optional)')}</label>
            <select id="recall-domain">
              <option value="">${pick('全部领域', 'All Domains')}</option>
              ${['profile', 'life', 'learning', 'work', 'tech', 'project', 'entity']
                .map((dom) => `<option value="${dom}" ${recallForm.domain === dom ? 'selected' : ''}>${dom}</option>`)
                .join('')}
            </select>
          </div>

          <div class="field">
            <label for="recall-depth">${pick('PPR 图谱扩散跳数 depth', 'PPR Graph Diffusion Depth')}</label>
            <select id="recall-depth">
              <option value="0" ${recallForm.depth === 0 ? 'selected' : ''}>${pick('0（仅词法 + 向量，不扩散）', '0 (Lexical + Vector only, no graph hops)')}</option>
              <option value="1" ${recallForm.depth === 1 ? 'selected' : ''}>${pick('1（默认 1 跳联想）', '1 (Default 1-hop graph diffusion)')}</option>
              <option value="2" ${recallForm.depth === 2 ? 'selected' : ''}>${pick('2（深度多跳扩散）', '2 (Deep multi-hop diffusion)')}</option>
            </select>
          </div>

          <div class="field">
            <label for="recall-as-of">${pick('双时态历史时间点 as_of（可选 ISO）', 'Bi-Temporal Point-in-Time as_of (optional ISO)')}</label>
            <input type="text" id="recall-as-of" placeholder="${esc(pick('例如 2026-10-01T00:00:00+08:00', 'e.g. 2026-10-01T00:00:00Z'))}" value="${esc(recallForm.asOf)}">
          </div>

          <div class="field field-full">
            <div class="check-row">
              <label class="check-label"><input type="checkbox" id="recall-archived" ${recallForm.includeArchived ? 'checked' : ''}><span>${pick('包含已归档/替代笔记', 'Include archived / superseded notes')}</span></label>
              <label class="check-label"><input type="checkbox" id="recall-private" ${recallForm.includePrivate ? 'checked' : ''}><span>${pick('包含本机私密笔记（仅模拟面板，自动预召回与 MCP 始终拦截）', 'Include local private notes (lab only; Auto Pre-Recall & MCP always block private)')}</span></label>
            </div>
          </div>
        </div>
      </form>
    </section>

    ${
      res
        ? `
      <section class="section-block">
        <div class="section-head">
          <div>
            <h2>${pick('自动预召回（Pre-Recall）判定', 'Auto Pre-Recall Decision')}</h2>
            <p class="section-desc">
              ${pick(
                `当前配置 minSimilarity=${res.preRecall.thresholds.configuredMinSimilarity} · 预召回硬门槛：final≥${res.preRecall.thresholds.minFinalScore}，纯向量≥${res.preRecall.thresholds.minVectorOnlyScore}，有效边 PPR≥${res.preRecall.thresholds.minPprOnlyScore}`,
                `Configured minSimilarity=${res.preRecall.thresholds.configuredMinSimilarity} · Hard gates: final≥${res.preRecall.thresholds.minFinalScore}, vector-only≥${res.preRecall.thresholds.minVectorOnlyScore}, graph PPR≥${res.preRecall.thresholds.minPprOnlyScore}`,
              )}
            </p>
          </div>
        </div>

        <div class="status-banner" data-tone="${res.preRecall.wouldInject ? 'ok' : 'warn'}">
          ${
            res.preRecall.wouldInject
              ? pick(
                  `本次提问会触发自动预召回，预计注入 ${res.preRecall.injectedChars} / ${res.preRecall.thresholds.maxTotalChars} 字符。`,
                  `This query triggers Auto Pre-Recall, injecting ~${res.preRecall.injectedChars} / ${res.preRecall.thresholds.maxTotalChars} chars.`,
                )
              : esc(localizePreRecallSkipReason(res.preRecall.skipReason))
          }
        </div>

        ${
          res.preRecall.candidates.length > 0
            ? `
          <div class="table-wrapper" tabindex="0" role="region" aria-label="${esc(pick('自动预召回候选判定', 'Auto Pre-Recall Candidates'))}" style="margin-top:0.75rem;">
            <table class="responsive-table">
              <thead>
                <tr>
                  <th>${pick('候选笔记', 'Candidate Note')}</th>
                  <th>${lblDecision}</th>
                  <th>${lblChannelsScore}</th>
                  <th>${lblReason}</th>
                </tr>
              </thead>
              <tbody>
                ${res.preRecall.candidates
                  .map(
                    (c) => `
                  <tr>
                    <th>${esc(c.title)}</th>
                    <td data-label="${esc(lblDecision)}" class="status-cell ${c.accepted ? 'status-ok' : 'status-warn'}">${c.accepted ? pick('注入', 'Inject') : pick('拦截', 'Skip')}</td>
                    <td data-label="${esc(lblChannelsScore)}" class="mono">final=${c.finalScore}${c.vectorScore !== undefined ? ` · vec=${c.vectorScore}` : ''}${c.pprScore !== undefined ? ` · ppr=${c.pprScore}` : ''}</td>
                    <td data-label="${esc(lblReason)}">${esc(localizePreRecallCandidateReason(c.reason))}</td>
                  </tr>`,
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        `
            : ''
        }

        ${
          res.preRecall.previewText
            ? `
          <details>
            <summary>${pick(
              `查看自动预召回实际注入正文（${res.preRecall.injectedChars} 字符）`,
              `Inspect Actual Pre-Recall Payload (${res.preRecall.injectedChars} chars)`,
            )}</summary>
            <div class="details-body">
              <pre class="code-view">${esc(res.preRecall.previewText)}</pre>
            </div>
          </details>
        `
            : ''
        }
      </section>

      <section class="section-block">
        <div class="section-head">
          <div>
            <h2>${pick(
              `混合检索结果拆解（${res.recall.hits.length} 条命中 · ${res.durationMs}ms）`,
              `Hybrid Retrieval Breakdown (${res.recall.hits.length} hits · ${res.durationMs}ms)`,
            )}</h2>
            <p class="section-desc">${pick(
              `共索引 ${res.recall.totalIndexed} 篇${res.recall.matchedProject ? ` · 命中工作区项目加权：${esc(res.recall.matchedProject)}` : ''}`,
              `${res.recall.totalIndexed} indexed notes${res.recall.matchedProject ? ` · Matched project boost: ${esc(res.recall.matchedProject)}` : ''}`,
            )}</p>
          </div>
        </div>

        ${
          res.recall.hits.length === 0
            ? `<p class="muted">${pick('无匹配结果，可尝试更换关键词或调低 minSimilarity。', 'No matching notes. Try different keywords or lower minSimilarity.')}</p>`
            : `
          <div class="table-wrapper" tabindex="0" role="region" aria-label="${esc(pick('混合检索结果', 'Hybrid Retrieval Results'))}">
            <table class="responsive-table">
              <thead>
                <tr>
                  <th>${pick('笔记', 'Note')}</th>
                  <th>${lblFinalScore}</th>
                  <th>${lblChannelBreakdown}</th>
                  <th>${lblFreshness}</th>
                </tr>
              </thead>
              <tbody>
                ${res.recall.hits
                  .map((h) => {
                    const parts: string[] = [];
                    if (h.score.bm25Rank !== undefined) parts.push(`BM25 #${h.score.bm25Rank}`);
                    if (h.score.trigramRank !== undefined) parts.push(`Trigram #${h.score.trigramRank}`);
                    if (h.score.vectorScore !== undefined) parts.push(`Vector ${h.score.vectorScore}`);
                    if (h.score.pprScore !== undefined) parts.push(`PPR ${h.score.pprScore}`);
                    if (h.score.projectBoost > 1) parts.push(`CWD ×${h.score.projectBoost}`);
                    const viaEdges =
                      h.connectedVia && h.connectedVia.length > 0
                        ? `<div class="row-meta">${pick('图谱边：', 'Edges: ')}${h.connectedVia.map((e) => `${esc(e.fromTitle)} --${esc(e.relationType)}-->`).join(', ')}</div>`
                        : '';
                    return `
                      <tr>
                        <th>
                          <div>${esc(h.title)}</div>
                          <div class="row-meta mono">${esc(h.relPath)} · ${esc(h.domain)}/${esc(h.type)}</div>
                        </th>
                        <td data-label="${esc(lblFinalScore)}" class="mono">${h.score.finalScore}</td>
                        <td data-label="${esc(lblChannelBreakdown)}">
                          <div class="mono">${esc(parts.join(' · ') || h.matchedVia.join('+'))}</div>
                          ${viaEdges}
                          <div class="row-meta">${esc(h.snippet)}</div>
                        </td>
                        <td data-label="${esc(lblFreshness)}">
                          <div class="row-meta mono">${pick(`访问 ${h.accessCount} 次 · ${h.staleDays}d`, `${h.accessCount} hits · ${h.staleDays}d`)}</div>
                          <button type="button" class="btn btn-sm" style="margin-top:0.35rem;" data-action="preview-note" data-preview-source="recall" data-target="${esc(h.relPath)}">${pick('预览全文', 'Preview')}</button>
                        </td>
                      </tr>
                    `;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
        `
        }
      </section>
    `
        : ''
    }
  `;
}

function renderRevisionDetailBody(detail: HistoryRevisionDetailView): string {
  const rev = detail.revision;
  return `
    <div class="history-detail-meta">
      <div class="row-title">${esc(rev.message)}</div>
      <div class="row-meta mono">#${rev.id} · ${esc(rev.relPath)} · ${formatShortDate(rev.createdAt)} · ${pick('来源', 'Source')} ${esc(rev.sourceAgent)}</div>
    </div>
    <div class="action-row">
      ${
        detail.canRestoreBefore
          ? `<button type="button" class="btn btn-sm btn-primary" data-action="restore-history" data-id="${rev.id}" data-side="before" data-path="${esc(rev.relPath)}">${
              detail.canRestoreAfter
                ? pick('回滚到变更前版本', 'Rollback to Before')
                : pick('复活已删笔记', 'Resurrect Deleted Note')
            }</button>`
          : ''
      }
      ${
        detail.canRestoreAfter
          ? `<button type="button" class="btn btn-sm" data-action="restore-history" data-id="${rev.id}" data-side="after" data-path="${esc(rev.relPath)}">${pick('恢复到变更后版本', 'Restore After Version')}</button>`
          : ''
      }
    </div>
    <pre class="code-view" role="region" aria-label="${esc(pick(`快照 #${rev.id} 变更差异`, `Snapshot #${rev.id} diff`))}" tabindex="0"><code>${esc(detail.diff)}</code></pre>
  `;
}

function renderHistoryStatsDescHtml(): string {
  if (!historyStats) {
    return pick(
      '无需在 Vault 中创建 .git，彻底避免云盘同步冲突与嵌套仓库问题。',
      'No nested .git inside your Vault — eliminates cloud-sync conflicts completely.',
    );
  }
  const hasFilter = Boolean(historySearchQuery.trim() || historyActionFilter !== 'all');
  const filterNote = hasFilter
    ? pick(` · 当前筛选命中 ${historyTotalMatched} 条`, ` · ${historyTotalMatched} matching filter`)
    : '';
  return pick(
    `存储位置 <span class="mono">${esc(historyStats.historyPath)}</span> · 共 ${historyStats.revisionCount} 条快照${filterNote}，压缩占用 ${formatBytes(historyStats.compressedBytes)}（原文 ${formatBytes(historyStats.rawBytes)}）。点击任意快照可直接展开查看差异与恢复。`,
    `Stored at <span class="mono">${esc(historyStats.historyPath)}</span> · ${historyStats.revisionCount} snapshots${filterNote}, ${formatBytes(historyStats.compressedBytes)} compressed (${formatBytes(historyStats.rawBytes)} raw). Click any entry to inspect diffs and restore.`,
  );
}

function renderHistoryListRegionHtml(): string {
  const hasFilter = Boolean(historySearchQuery.trim() || historyActionFilter !== 'all');
  if (historyRevisions.length === 0) {
    if (hasFilter) {
      return `<p class="muted">${pick(
        '未找到匹配当前搜索或筛选条件的快照，调整关键词或点击「重置」查看全部。',
        'No snapshots match the current search or filter. Adjust your query or click Reset.',
      )}</p>`;
    }
    return `<p class="muted">${pick(
      '尚未产生本地 SQLite 快照（下次保存、编辑、合并或删除记忆时会自动记录，耗时 &lt;1ms）。',
      'No local SQLite snapshots yet. Future save, update, merge, or delete operations are captured automatically (&lt;1ms).',
    )}</p>`;
  }

  const selectedCount = historyRevisions.filter((r) => checkedRevisionIds.has(r.id)).length;
  const allSelected = selectedCount === historyRevisions.length;
  const totalPages = Math.max(1, Math.ceil(historyTotalMatched / HISTORY_PAGE_SIZE));
  const startIdx = (historyPage - 1) * HISTORY_PAGE_SIZE + 1;
  const endIdx = startIdx + historyRevisions.length - 1;

  return `
    <div class="list-panel">
      <div class="history-toolbar">
        <label class="history-select-all" for="history-select-all">
          <input
            type="checkbox"
            id="history-select-all"
            class="checkbox-native"
            ${allSelected ? 'checked' : ''}
          >
          <span>${pick(`全选当前页 (${historyRevisions.length})`, `Select page (${historyRevisions.length})`)}</span>
        </label>
        <button
          type="button"
          id="history-delete-selected"
          class="btn btn-sm btn-danger"
          data-action="delete-selected-history"
          ${selectedCount === 0 || busyKeys.has('delete-history') ? 'disabled' : ''}
        >${
          busyKeys.has('delete-history')
            ? pick('删除中...', 'Deleting...')
            : selectedCount > 0
              ? pick(`删除所选 (${selectedCount})`, `Delete Selected (${selectedCount})`)
              : pick('删除所选', 'Delete Selected')
        }</button>
      </div>
      ${historyRevisions
        .map((r) => {
          const isChecked = checkedRevisionIds.has(r.id);
          const isOpen = expandedRevisionIds.has(r.id);
          const cached = revisionDetailsCache.get(revisionCacheKey(r.id));
          const detailHtml = cached
            ? renderRevisionDetailBody(cached)
            : `<div class="history-detail-loading">${pick('正在加载快照差异...', 'Loading snapshot diff...')}</div>`;
          return `
        <div class="history-item${isChecked ? ' is-selected' : ''}" data-history-item="${r.id}">
          <label class="history-check" for="rev-chk-${r.id}">
            <span class="visually-hidden">${pick(`选择快照 #${r.id} ${esc(r.title)}`, `Select snapshot #${r.id} ${esc(r.title)}`)}</span>
            <input
              type="checkbox"
              id="rev-chk-${r.id}"
              class="checkbox-native"
              data-history-check="${r.id}"
              ${isChecked ? 'checked' : ''}
            >
          </label>
          <details class="history-details" data-revision-id="${r.id}" ${isOpen ? 'open' : ''}>
            <summary class="history-summary">
              <span class="history-summary-body">
                <span class="row-title">[${esc(formatHistoryAction(r.action))}] ${esc(r.title)}</span>
                <span class="row-meta mono">#${r.id} · ${formatShortDate(r.createdAt)} · ${esc(r.sourceAgent)} · ${esc(r.relPath)}</span>
              </span>
            </summary>
            <div class="history-detail-body" data-revision-body="${r.id}">
              ${isOpen || cached ? detailHtml : ''}
            </div>
          </details>
        </div>`;
        })
        .join('')}
      <nav class="history-pagination" aria-label="${esc(pick('本地版本快照分页', 'Snapshot history pagination'))}">
        <span class="history-page-info">${pick(
          `显示第 ${startIdx}-${endIdx} 条 · 第 ${historyPage} / ${totalPages} 页（共 ${historyTotalMatched} 条）`,
          `Showing ${startIdx}–${endIdx} · Page ${historyPage} of ${totalPages} (${historyTotalMatched} total)`,
        )}</span>
        <div class="action-row" style="gap: 0.4rem;">
          <button
            type="button"
            class="btn btn-sm"
            data-history-page="prev"
            ${historyPage <= 1 ? 'disabled' : ''}
          >${pick('上一页', 'Previous')}</button>
          <button
            type="button"
            class="btn btn-sm"
            data-history-page="next"
            ${historyPage >= totalPages ? 'disabled' : ''}
          >${pick('下一页', 'Next')}</button>
        </div>
      </nav>
    </div>`;
}

function bindRestoreHistoryButtons(scope: ParentNode): void {
  scope.querySelectorAll<HTMLButtonElement>('[data-action="restore-history"]').forEach((btn) => {
    if (btn.dataset.boundRestore) return;
    btn.dataset.boundRestore = '1';
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.id);
      const side = btn.dataset.side as 'before' | 'after' | undefined;
      const relPath = btn.dataset.path;
      if (!Number.isFinite(id) || (side !== 'before' && side !== 'after') || !relPath) return;
      void (async () => {
        const ok = await openConfirmDialog({
          title:
            side === 'before'
              ? pick('回滚 / 复活笔记版本', 'Rollback / Resurrect Note')
              : pick('恢复到历史快照版本', 'Restore Snapshot Version'),
          body: pick(
            `将 ${relPath} 恢复为快照 #${id}（${side === 'before' ? '变更前' : '变更后'}）的内容？恢复前会自动留存当前版本快照，随时可反悔。`,
            `Restore ${relPath} to snapshot #${id} (${side === 'before' ? 'before change' : 'after change'})? A safety snapshot of the current file is saved automatically before restoring.`,
          ),
          confirmLabel: pick('确认恢复', 'Restore'),
        });
        if (!ok) return;
        await withBusy('archive', async () => {
          await transport.call('restore_history', {
            id,
            side,
            includePrivate: archiveIncludePrivate,
          });
          await Promise.all([loadDashboardState(false), loadArchiveAndGit()]);
          showToast(pick(`已恢复 ${relPath}`, `Restored ${relPath}`), 'ok');
        });
      })().catch((err) => showToast(formatError(err), 'error'));
    });
  });
}

function bindHistoryListRegionEvents(scope: ParentNode): void {
  const syncHistorySelectionUi = (): void => {
    const visibleIds = historyRevisions.map((r) => r.id);
    const selectedCount = visibleIds.filter((id) => checkedRevisionIds.has(id)).length;
    const selectAllEl = scope.querySelector<HTMLInputElement>('#history-select-all');
    if (selectAllEl) {
      selectAllEl.checked = visibleIds.length > 0 && selectedCount === visibleIds.length;
      selectAllEl.indeterminate = selectedCount > 0 && selectedCount < visibleIds.length;
    }
    const delBtn = scope.querySelector<HTMLButtonElement>('#history-delete-selected');
    if (delBtn) {
      const deleting = busyKeys.has('delete-history');
      delBtn.disabled = selectedCount === 0 || deleting;
      delBtn.textContent = deleting
        ? pick('删除中...', 'Deleting...')
        : selectedCount > 0
          ? pick(`删除所选 (${selectedCount})`, `Delete Selected (${selectedCount})`)
          : pick('删除所选', 'Delete Selected');
    }
    scope.querySelectorAll<HTMLInputElement>('input[data-history-check]').forEach((cb) => {
      const id = Number(cb.dataset.historyCheck);
      const checked = checkedRevisionIds.has(id);
      cb.checked = checked;
      cb.closest('.history-item')?.classList.toggle('is-selected', checked);
    });
  };

  syncHistorySelectionUi();

  scope.querySelector<HTMLInputElement>('#history-select-all')?.addEventListener('change', () => {
    const visibleIds = historyRevisions.map((r) => r.id);
    const allSelected = visibleIds.length > 0 && visibleIds.every((id) => checkedRevisionIds.has(id));
    if (allSelected) {
      visibleIds.forEach((id) => checkedRevisionIds.delete(id));
    } else {
      visibleIds.forEach((id) => checkedRevisionIds.add(id));
    }
    syncHistorySelectionUi();
  });

  scope.querySelectorAll<HTMLInputElement>('input[data-history-check]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const id = Number(cb.dataset.historyCheck);
      if (!Number.isFinite(id)) return;
      if (cb.checked) checkedRevisionIds.add(id);
      else checkedRevisionIds.delete(id);
      syncHistorySelectionUi();
    });
  });

  scope.querySelector('[data-action="delete-selected-history"]')?.addEventListener('click', () => {
    const ids = historyRevisions.map((r) => r.id).filter((id) => checkedRevisionIds.has(id));
    if (ids.length === 0) return;
    void (async () => {
      const ok = await openConfirmDialog({
        title: pick('删除所选历史快照', 'Delete Selected Snapshots'),
        body: pick(
          `确定永久删除已勾选的 ${ids.length} 条本地历史快照吗？此操作仅清理历史记录并回收无引用的压缩块，不会影响 Obsidian Vault 中的现有笔记，且删除后不可撤销。`,
          `Permanently delete ${ids.length} selected local snapshot(s)? This only removes history entries and reclaims unreferenced compressed blobs without affecting current Vault notes. This action cannot be undone.`,
        ),
        confirmLabel: pick(`确认删除 (${ids.length})`, `Delete (${ids.length})`),
        danger: true,
      });
      if (!ok) return;
      await withBusy('delete-history', async () => {
        const res = await transport.call<{
          deletedRevisions: number;
          deletedBlobs: number;
          remainingRevisions: number;
          remainingCompressedBytes: number;
        }>('delete_history', {
          ids,
          includePrivate: archiveIncludePrivate,
        });
        ids.forEach((id) => {
          checkedRevisionIds.delete(id);
          expandedRevisionIds.delete(id);
          revisionDetailsCache.delete(revisionCacheKey(id));
        });
        await Promise.all([loadDashboardState(false), loadArchiveAndGit()]);
        showToast(
          pick(
            `已删除 ${res.deletedRevisions} 条快照并回收 ${res.deletedBlobs} 个孤儿块，当前剩余 ${res.remainingRevisions} 条 (${formatBytes(res.remainingCompressedBytes)})`,
            `Deleted ${res.deletedRevisions} snapshot(s) and reclaimed ${res.deletedBlobs} orphan blob(s); ${res.remainingRevisions} remaining (${formatBytes(res.remainingCompressedBytes)})`,
          ),
          'ok',
        );
      });
    })().catch((err) => showToast(formatError(err), 'error'));
  });

  scope.querySelectorAll<HTMLButtonElement>('[data-history-page]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const dir = btn.dataset.historyPage;
      const totalPages = Math.max(1, Math.ceil(historyTotalMatched / HISTORY_PAGE_SIZE));
      const nextPage = dir === 'prev' ? Math.max(1, historyPage - 1) : Math.min(totalPages, historyPage + 1);
      if (nextPage === historyPage) return;
      historyPage = nextPage;
      checkedRevisionIds.clear();
      expandedRevisionIds.clear();
      void loadHistoryPage({ partialDom: true }).catch((err) =>
        showToast(formatError(err), 'error'),
      );
    });
  });

  scope.querySelectorAll<HTMLDetailsElement>('details.history-details').forEach((details) => {
    details.addEventListener('toggle', () => {
      const id = Number(details.dataset.revisionId);
      if (!Number.isFinite(id)) return;
      if (!details.open) {
        expandedRevisionIds.delete(id);
        return;
      }
      expandedRevisionIds.add(id);
      const bodyEl = details.querySelector<HTMLElement>(`[data-revision-body="${id}"]`);
      if (!bodyEl) return;

      const targetVault = activeVaultId;
      const includePriv = archiveIncludePrivate;
      const cacheKey = revisionCacheKey(id, targetVault);
      const cached = revisionDetailsCache.get(cacheKey);
      if (cached) {
        if (!bodyEl.querySelector('[data-action="restore-history"]') && !bodyEl.querySelector('pre.code-view')) {
          bodyEl.innerHTML = renderRevisionDetailBody(cached);
        }
        bindRestoreHistoryButtons(bodyEl);
        return;
      }

      bodyEl.innerHTML = `<div class="history-detail-loading">${pick('正在加载快照差异...', 'Loading snapshot diff...')}</div>`;
      if (loadingRevisionIds.has(cacheKey)) return;
      loadingRevisionIds.add(cacheKey);
      void transport
        .call<HistoryRevisionDetailView>('history_detail', {
          id,
          includePrivate: includePriv,
          ...(targetVault !== 'global' ? { vaultId: targetVault } : {}),
        })
        .then((detail) => {
          if (targetVault !== activeVaultId || includePriv !== archiveIncludePrivate) return;
          revisionDetailsCache.set(cacheKey, detail);
          if (details.isConnected && details.open) {
            bodyEl.innerHTML = renderRevisionDetailBody(detail);
            bindRestoreHistoryButtons(bodyEl);
          }
        })
        .catch((err) => {
          const msg = formatError(err);
          if (details.isConnected && details.open) {
            bodyEl.innerHTML = `<div class="status-banner" data-tone="error">${pick('加载快照详情失败：', 'Failed to load snapshot detail: ')}${esc(msg)}</div>`;
          }
          showToast(msg, 'error');
        })
        .finally(() => {
          loadingRevisionIds.delete(cacheKey);
        });
    });
  });

  bindRestoreHistoryButtons(scope);
}

function updateHistoryListRegionDom(): void {
  const descEl = document.getElementById('history-stats-desc');
  if (descEl) {
    descEl.innerHTML = renderHistoryStatsDescHtml();
  }
  const regionEl = document.getElementById('history-list-region');
  if (regionEl) {
    regionEl.innerHTML = renderHistoryListRegionHtml();
    bindHistoryListRegionEvents(regionEl);
  }
}

function renderArchivePanel(): string {
  const lblStatus = pick('状态', 'Status');
  const lblUpdated = pick('更新时间', 'Updated');
  const lblActions = pick('操作', 'Actions');

  return `
    <section class="section-block">
      <div class="section-head">
        <div>
          <h1>${pick('归档与已替代笔记（90-Archive/）', 'Archived & Superseded Notes (90-Archive/)')}</h1>
          <p class="section-desc">${pick(
            '自动遗忘与双时态替代（SUPERSEDE）的笔记均保留在此，可随时一键还原为活跃记忆。',
            'Notes archived by natural forgetting or bi-temporal SUPERSEDE live here and can be restored to active memory anytime.',
          )}</p>
        </div>
        <div class="action-row">
          <label class="check-label">
            <input type="checkbox" id="archive-private" ${archiveIncludePrivate ? 'checked' : ''}>
            <span>${pick('包含私密', 'Include private')}</span>
          </label>
          <button type="button" class="btn" data-action="refresh-archive" ${busyKeys.has('archive') ? 'disabled' : ''}>
            ${busyKeys.has('archive') ? pick('加载中...', 'Loading...') : pick('刷新归档与快照', 'Refresh Archive & Snapshots')}
          </button>
        </div>
      </div>

      ${
        !archiveLoaded
          ? `<p class="muted">${pick('正在读取归档列表...', 'Loading archived notes...')}</p>`
          : archiveItems.length === 0
            ? `<p class="muted">${pick('当前没有归档或已替代的记忆，Vault 非常洁净。', 'No archived or superseded notes right now. Your vault is clean.')}</p>`
            : `
        <div class="table-wrapper" tabindex="0" role="region" aria-label="${esc(pick('归档笔记列表', 'Archived Notes'))}">
          <table class="responsive-table">
            <thead>
              <tr>
                <th>${pick('标题与路径', 'Title & Path')}</th>
                <th>${lblStatus}</th>
                <th>${lblUpdated}</th>
                <th>${lblActions}</th>
              </tr>
            </thead>
            <tbody>
              ${archiveItems
                .map(
                  (item) => `
                <tr>
                  <th>
                    <div>${esc(item.title)}</div>
                    <div class="row-meta mono">${esc(item.relPath)}</div>
                  </th>
                  <td data-label="${esc(lblStatus)}">
                    <span class="mono">${esc(item.status)}</span>
                    ${item.supersededBy ? `<div class="row-meta">${pick('替代者：', 'Superseded by: ')}${esc(item.supersededBy)}</div>` : ''}
                  </td>
                  <td data-label="${esc(lblUpdated)}" class="mono">${formatShortDate(item.updated)}</td>
                  <td data-label="${esc(lblActions)}">
                    <div class="action-row">
                      <button type="button" class="btn btn-sm" data-action="preview-note" data-preview-source="archive" data-target="${esc(item.relPath)}">${pick('预览', 'Preview')}</button>
                      <button type="button" class="btn btn-sm btn-primary" data-action="restore-archive" data-target="${esc(item.relPath)}" data-title="${esc(item.title)}">${pick('还原', 'Restore')}</button>
                      <button type="button" class="btn btn-sm btn-danger" data-action="delete-archive" data-target="${esc(item.relPath)}" data-title="${esc(item.title)}">${pick('删除', 'Delete')}</button>
                    </div>
                  </td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>
        </div>
      `
      }
    </section>

    <section class="section-block" aria-labelledby="sqlite-history-heading">
      <div class="section-head">
        <div>
          <h2 id="sqlite-history-heading">${pick('本地版本快照历史（SQLite 零 Git 依赖）', 'Local Snapshot History (SQLite, Zero Git Required)')}</h2>
          <p class="section-desc" id="history-stats-desc">${renderHistoryStatsDescHtml()}</p>
        </div>
        <button type="button" class="btn" data-action="prune-history" ${busyKeys.has('prune') ? 'disabled' : ''}>
          ${busyKeys.has('prune') ? pick('清理中...', 'Pruning...') : pick('按配额清理旧快照', 'Prune Old Snapshots')}
        </button>
      </div>

      <form id="history-filter-form" class="history-filter-bar" role="search">
        <label for="history-search-input" class="visually-hidden">${pick('搜索本地版本快照', 'Search local snapshots')}</label>
        <input
          type="search"
          id="history-search-input"
          class="history-search-input"
          value="${esc(historySearchQuery)}"
          placeholder="${esc(pick('按笔记标题、路径、改动说明或来源搜索（如 project、dsh、dream）', 'Search by title, path, message, or source (e.g. project, dsh, dream)'))}"
          autocomplete="off"
          spellcheck="false"
        >
        <label for="history-action-filter" class="visually-hidden">${pick('按操作类型筛选', 'Filter by action type')}</label>
        <select id="history-action-filter" class="history-action-select">
          <option value="all" ${historyActionFilter === 'all' ? 'selected' : ''}>${pick('全部操作', 'All Actions')}</option>
          <option value="write" ${historyActionFilter === 'write' ? 'selected' : ''}>${pick('新建与更新', 'Create & Update')}</option>
          <option value="delete" ${historyActionFilter === 'delete' ? 'selected' : ''}>${pick('删除与归档', 'Delete & Archive')}</option>
          <option value="merge" ${historyActionFilter === 'merge' ? 'selected' : ''}>${pick('去重合并', 'Merge')}</option>
          <option value="supersede" ${historyActionFilter === 'supersede' ? 'selected' : ''}>${pick('演进替代', 'Supersede')}</option>
          <option value="restore" ${historyActionFilter === 'restore' ? 'selected' : ''}>${pick('还原与回滚', 'Restore & Rollback')}</option>
          <option value="link" ${historyActionFilter === 'link' ? 'selected' : ''}>${pick('图谱连边', 'Graph Link')}</option>
        </select>
        <button type="submit" class="btn btn-sm">${pick('搜索', 'Search')}</button>
        <button
          type="button"
          id="history-clear-filter"
          class="btn btn-sm"
          ${historySearchQuery.trim() || historyActionFilter !== 'all' ? '' : 'hidden'}
        >${pick('重置', 'Reset')}</button>
      </form>

      <div id="history-list-region">
        ${renderHistoryListRegionHtml()}
      </div>

      ${
        gitHistory?.isGitRepo && gitHistory.commits.length > 0
          ? `
        <details style="margin-top: 1.25rem;">
          <summary>${pick(
            `传统 Vault Git 历史（检测到已有仓库 · ${esc(gitHistory.branch ?? 'HEAD')} · 最近 ${gitHistory.commits.length} 次提交）`,
            `Legacy Vault Git History (repo detected · ${esc(gitHistory.branch ?? 'HEAD')} · last ${gitHistory.commits.length} commits)`,
          )}</summary>
          <div class="details-body">
            <div class="split-grid">
              <div class="list-panel" aria-label="${esc(pick('Git 提交列表', 'Git commit list'))}">
                ${gitHistory.commits
                  .map(
                    (c) => `
                  <button type="button" class="list-row-btn" data-action="select-commit" data-hash="${esc(c.hash)}" ${c.hash === selectedCommitHash ? 'aria-current="true"' : ''}>
                    <div class="row-title">${esc(c.message)}</div>
                    <div class="row-meta mono">${esc(c.shortHash)} · ${formatShortDate(c.date)} · ${pick(`${c.files.length} 个文件`, `${c.files.length} files`)}</div>
                  </button>`,
                  )
                  .join('')}
              </div>

              <div class="list-panel" aria-label="${esc(pick('Git 提交详情', 'Git commit detail'))}">
                ${
                  selectedCommitDetail
                    ? `
                  <div class="list-row">
                    <div>
                      <div class="row-title">${esc(selectedCommitDetail.message)}</div>
                      <div class="row-meta mono">${esc(selectedCommitDetail.hash.slice(0, 12))} · ${formatShortDate(selectedCommitDetail.date)}</div>
                    </div>
                  </div>
                  ${selectedCommitDetail.files
                    .map(
                      (f) => `
                    <div class="list-row">
                      <div>
                        <div class="row-title mono">${esc(f.status)} ${esc(f.path)}</div>
                      </div>
                      ${
                        f.restorable
                          ? `<button type="button" class="btn btn-sm" data-action="git-restore-file" data-hash="${esc(selectedCommitDetail!.hash)}" data-path="${esc(f.path)}">${pick('恢复此版本', 'Restore Version')}</button>`
                          : `<span class="row-meta">${f.status === 'D' ? pick('此提交删除（可从前一次提交恢复）', 'Deleted in commit (restore from parent)') : pick('自动派生索引', 'Derived index')}</span>`
                      }
                    </div>`,
                    )
                    .join('')}
                  ${
                    selectedCommitDetail.diff
                      ? `
                    <div style="padding: 0.75rem 0.9rem;">
                      <details>
                        <summary>${pick('查看变更 Diff', 'View Diff')}${selectedCommitDetail.diffTruncated ? pick('（已截断）', ' (truncated)') : ''}</summary>
                        <div class="details-body">
                          <pre class="code-view">${esc(selectedCommitDetail.diff)}</pre>
                        </div>
                      </details>
                    </div>
                  `
                      : ''
                  }
                `
                    : `<div class="list-row"><span class="muted">${pick('点击左侧任意提交查看文件与 Diff。', 'Select a commit on the left to inspect files and diff.')}</span></div>`
                }
              </div>
            </div>
          </div>
        </details>
      `
          : ''
      }
    </section>
  `;
}

function render(): void {
  const root = document.getElementById('app');
  if (!root) return;

  if (!state || !draft) {
    root.innerHTML = `<div class="boot-state">${pick('正在读取 Obsidiary 状态...', 'Loading Obsidiary status...')}</div>`;
    return;
  }

  const locale = getUiLocale();
  const navItems: { id: NavTab; label: string }[] = [
    { id: 'overview', label: pick('概览与运维', 'Overview') },
    { id: 'models', label: pick('模型与密钥', 'Models') },
    { id: 'recall', label: pick('检索实验室', 'Recall') },
    { id: 'archive', label: pick('归档与回滚', 'Archive') },
  ];

  const wsVaults = state.workspaceVaults ?? [];
  const activeWs = state.activeWorkspaceVault ?? null;

  root.innerHTML = `
    <div class="topbar-sticky">
      <header class="topbar">
        <div class="topbar-inner">
          <div class="brand">
            <svg class="brand-logo" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="24" height="24" fill="none" aria-hidden="true">
              <defs>
                <radialGradient id="brand-obs-bg" cx="38%" cy="28%" r="76%"><stop offset="0%" stop-color="#171226"/><stop offset="100%" stop-color="#08070D"/></radialGradient>
                <linearGradient id="brand-obs-l" x1="28" y1="64" x2="52" y2="22" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#110D1D"/><stop offset="100%" stop-color="#27144D"/></linearGradient>
                <linearGradient id="brand-obs-r" x1="52" y1="22" x2="76" y2="106" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#4C1D95"/><stop offset="100%" stop-color="#160F29"/></linearGradient>
                <linearGradient id="brand-obs-d" x1="34" y1="53.5" x2="75" y2="57" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.88"/><stop offset="100%" stop-color="#A78BFA" stop-opacity="0.16"/></linearGradient>
              </defs>
              <rect x="2" y="2" width="124" height="124" rx="28" fill="url(#brand-obs-bg)" stroke="#A78BFA" stroke-opacity="0.24" stroke-width="2"/>
              <line x1="12" y1="63" x2="34" y2="53.5" stroke="#F5F3FF" stroke-width="2.6" stroke-linecap="round"/>
              <polygon points="52,22 28,64 52,106" fill="url(#brand-obs-l)"/>
              <polygon points="52,22 76,64 52,106" fill="url(#brand-obs-r)"/>
              <polygon points="34,53.5 67.4,48.9 75.3,62.7" fill="url(#brand-obs-d)" opacity="0.46"/>
              <line x1="52" y1="23" x2="52" y2="105" stroke="#EDE9FE" stroke-width="1.4" opacity="0.35"/>
              <polygon points="52,22 76,64 52,106 28,64" stroke="#EDE9FE" stroke-width="2.4" stroke-linejoin="miter"/>
              <line x1="67.4" y1="48.9" x2="105" y2="46" stroke="#F5F3FF" stroke-width="2.4"/>
              <line x1="70.0" y1="53.5" x2="114" y2="61" stroke="#DDD6FE" stroke-width="2.4"/>
              <line x1="72.6" y1="58.1" x2="103" y2="75" stroke="#A78BFA" stroke-width="2.4"/>
              <line x1="75.3" y1="62.7" x2="112" y2="90" stroke="#7C3AED" stroke-width="2.4"/>
              <g stroke="#DDD6FE" stroke-width="1.3" opacity="0.45"><line x1="105" y1="46" x2="114" y2="61"/><line x1="114" y1="61" x2="103" y2="75"/><line x1="103" y1="75" x2="112" y2="90"/></g>
              <polygon points="105,41.4 109.6,46 105,50.6 100.4,46" fill="#F5F3FF"/>
              <polygon points="114,55.5 119.5,61 114,66.5 108.5,61" fill="#DDD6FE"/>
              <polygon points="103,70.4 107.6,75 103,79.6 98.4,75" fill="#A78BFA"/>
              <polygon points="112,85.7 116.3,90 112,94.3 107.7,90" fill="#7C3AED"/>
            </svg>
            <span class="brand-wordmark">Obsidiary</span>
            <span class="brand-surface">${transport.mode === 'mcp-app' ? 'MCP App' : 'Local Web'}</span>
          </div>
          <nav class="nav-bar" aria-label="${esc(pick('主导航', 'Primary'))}">
            ${navItems
              .map(
                (item) => `
              <button
                type="button"
                class="nav-item"
                data-nav="${item.id}"
                ${activeTab === item.id ? 'aria-current="page"' : ''}
              >${item.label}</button>`,
              )
              .join('')}
          </nav>
          <div class="topbar-actions">
            <div class="lang-switch" role="group" aria-label="${esc(pick('切换界面语言', 'Switch interface language'))}">
              <button type="button" class="lang-btn" data-set-locale="zh-CN" lang="zh-CN" aria-pressed="${locale === 'zh-CN' ? 'true' : 'false'}">中</button>
              <button type="button" class="lang-btn" data-set-locale="en" lang="en" aria-pressed="${locale === 'en' ? 'true' : 'false'}">EN</button>
            </div>
            <button type="button" class="btn btn-sm topbar-refresh-btn" data-action="refresh-all" ${busyKeys.has('refresh') ? 'disabled' : ''}>
              ${pick('刷新', 'Refresh')}
            </button>
          </div>
        </div>
      </header>
    </div>

    <div class="vault-bar" role="region" aria-label="${esc(pick('记忆库作用域切换', 'Vault scope switcher'))}">
      <div class="vault-bar-inner">
        <div class="vault-bar-left">
          <label for="vault-switcher" class="vault-bar-label">${pick('当前库', 'Vault')}</label>
          <select id="vault-switcher" name="vaultId" class="vault-select">
            <option value="global" ${activeVaultId === 'global' ? 'selected' : ''}>${pick('全局公共库（ObsidiaryVault）', 'Global Vault (ObsidiaryVault)')}</option>
            ${wsVaults
              .map(
                (v) => `
              <option value="${esc(v.slug)}" ${activeVaultId === v.slug ? 'selected' : ''}>
                @${esc(v.slug)} · ${formatWsCompactSummary(v)}${v.strictLock ? pick(' · 已锁死', ' · Locked') : ''} (${pick(`${v.activeNotes} 篇`, `${v.activeNotes} notes`)})
              </option>`,
              )
              .join('')}
          </select>
          ${
            activeWs
              ? `<span class="vault-scope-meta" data-scope="local" title="${esc(activeWs.workspacePath)}">${pick('绑定', 'Bound')} <span class="mono">${esc(activeWs.workspacePath)}</span></span>`
              : `<span class="vault-scope-meta" data-scope="global">${pick(`专属库 ${wsVaults.length} 个`, `${wsVaults.length} workspace vault${wsVaults.length === 1 ? '' : 's'}`)}</span>`
          }
        </div>
        <div class="action-row" style="gap: 0.4rem;">
          ${
            activeWs
              ? `<button type="button" class="btn btn-sm" data-action="switch-global-vault">${pick('回全局库', 'Global Vault')}</button>`
              : ''
          }
          <button type="button" class="btn btn-sm" data-action="open-vault-manager">${pick('管理专属库', 'Manage Vaults')}</button>
          ${
            transport.mode === 'mcp-app'
              ? `<button type="button" class="btn btn-sm" data-action="open-web-ui" ${busyKeys.has('open-web') ? 'disabled' : ''}>${busyKeys.has('open-web') ? pick('打开中...', 'Opening...') : pick('网页版 ↗', 'Web UI ↗')}</button>`
              : ''
          }
        </div>
      </div>
    </div>

    <main class="workspace">
      <div class="view-panel" ${activeTab !== 'overview' ? 'hidden' : ''}>
        ${activeTab === 'overview' ? renderOverviewPanel(state) : ''}
      </div>
      <div class="view-panel" ${activeTab !== 'models' ? 'hidden' : ''}>
        ${activeTab === 'models' ? renderModelsPanel(state) : ''}
      </div>
      <div class="view-panel" ${activeTab !== 'recall' ? 'hidden' : ''}>
        ${activeTab === 'recall' ? renderRecallPanel() : ''}
      </div>
      <div class="view-panel" ${activeTab !== 'archive' ? 'hidden' : ''}>
        ${activeTab === 'archive' ? renderArchivePanel() : ''}
      </div>
    </main>
  `;

  bindEvents();
}

function captureModelsFormInputs(): void {
  if (!draft) return;
  const val = (id: string) => (document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null)?.value;
  const chk = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.checked;

  const baseUrl = val('llm-base-url');
  if (baseUrl !== undefined) draft.llmBaseUrl = baseUrl;
  const model = val('llm-model');
  if (model !== undefined) draft.llmModel = model;
  const fastModel = val('llm-fast-model');
  if (fastModel !== undefined) draft.llmFastModel = fastModel;
  const consModel = val('llm-cons-model');
  if (consModel !== undefined) draft.llmConsModel = consModel;
  const fastReasoning = val('llm-fast-reasoning');
  if (fastReasoning !== undefined) draft.llmFastReasoning = fastReasoning;
  const consReasoning = val('llm-cons-reasoning');
  if (consReasoning !== undefined) draft.llmConsReasoning = consReasoning;
  const llmKeyEnv = val('llm-api-key-env');
  if (llmKeyEnv !== undefined) draft.llmApiKeyEnv = llmKeyEnv;
  const llmKey = val('llm-api-key');
  if (llmKey !== undefined) draft.llmNewApiKey = llmKey;
  const llmClear = chk('llm-clear-key');
  if (llmClear !== undefined) draft.llmClearApiKey = llmClear;
  const hostModel = val('host-subagent-model');
  if (hostModel === 'flash_lite' || hostModel === 'flash' || hostModel === 'inherit') {
    draft.hostModel = hostModel;
  }

  const num = (id: string, fallback: number) => {
    const raw = val(id);
    return raw !== undefined && raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : fallback;
  };
  draft.minHours = num('dream-min-hours', draft.minHours);
  draft.minChangedNotes = num('dream-min-changed', draft.minChangedNotes);
  draft.minPendingDaily = num('dream-min-daily', draft.minPendingDaily);
  draft.quiescenceSeconds = num('dream-quiescence', draft.quiescenceSeconds);
  draft.scanThrottleMinutes = num('dream-throttle', draft.scanThrottleMinutes);
  draft.maxItemsPerCategory = num('dream-max-items', draft.maxItemsPerCategory);

  const dEnabled = chk('dream-enabled');
  if (dEnabled !== undefined) draft.dreamEnabled = dEnabled;
  const dStop = chk('dream-stop');
  if (dStop !== undefined) draft.autoTriggerOnStop = dStop;
  const dSession = chk('dream-session');
  if (dSession !== undefined) draft.autoTriggerOnSessionStart = dSession;

  const embUrl = val('emb-base-url');
  if (embUrl !== undefined) draft.embBaseUrl = embUrl;
  const embModel = val('emb-model');
  if (embModel !== undefined) draft.embModel = embModel;
  const embKeyEnv = val('emb-api-key-env');
  if (embKeyEnv !== undefined) draft.embApiKeyEnv = embKeyEnv;
  const embKey = val('emb-api-key');
  if (embKey !== undefined) draft.embNewApiKey = embKey;
  const embClear = chk('emb-clear-key');
  if (embClear !== undefined) draft.embClearApiKey = embClear;
  draft.embMinSimilarity = num('emb-min-sim', draft.embMinSimilarity);
  draft.embTimeoutMs = num('emb-timeout', draft.embTimeoutMs);
  draft.embBatchSize = num('emb-batch', draft.embBatchSize);

  draft.historyMaxRevisions = num('cfg-hist-max-rev', draft.historyMaxRevisions);
  draft.historyRetentionDays = num('cfg-hist-days', draft.historyRetentionDays);
  const syncDsh = chk('cfg-sync-dsh');
  if (syncDsh !== undefined) draft.syncDshAgentsMd = syncDsh;
}

function captureRecallFormInputs(): void {
  const q = (document.getElementById('recall-query') as HTMLInputElement | null)?.value;
  if (q !== undefined) recallForm.query = q;
  const cwd = (document.getElementById('recall-cwd') as HTMLInputElement | null)?.value;
  if (cwd !== undefined) recallForm.cwd = cwd;
  const dom = (document.getElementById('recall-domain') as HTMLSelectElement | null)?.value;
  if (dom !== undefined) recallForm.domain = dom;
  const depth = (document.getElementById('recall-depth') as HTMLSelectElement | null)?.value;
  if (depth !== undefined && Number.isFinite(Number(depth))) recallForm.depth = Number(depth);
  const asOf = (document.getElementById('recall-as-of') as HTMLInputElement | null)?.value;
  if (asOf !== undefined) recallForm.asOf = asOf;
  const arch = (document.getElementById('recall-archived') as HTMLInputElement | null)?.checked;
  if (arch !== undefined) recallForm.includeArchived = arch;
  const priv = (document.getElementById('recall-private') as HTMLInputElement | null)?.checked;
  if (priv !== undefined) recallForm.includePrivate = priv;
}

function switchUiLocale(nextPref: UiLocalePreference, options?: { persist?: boolean; quiet?: boolean }): void {
  const prevLocale = getUiLocale();
  const prevPref = getUiLocalePreference();
  if (activeTab === 'models') captureModelsFormInputs();
  else if (activeTab === 'recall') captureRecallFormInputs();

  const nextLocale = setUiLocalePreference(nextPref, { persist: options?.persist });
  if (nextLocale === prevLocale && nextPref === prevPref) return;

  render();
  const vaultMgrDlg = document.getElementById('vault-manager-dialog') as HTMLDialogElement | null;
  if (vaultMgrDlg?.open) {
    renderVaultManagerModalBody();
  }
  if (!options?.quiet) {
    announce(
      nextLocale === 'en'
        ? 'Switched interface language to English'
        : '已切换控制面板界面语言为简体中文',
    );
  }
}

function setVaultModalFeedback(text: string, tone: 'ok' | 'info' | 'error' = 'info'): void {
  vaultModalStatus = { tone, text };
  announce(text);
  const banner = document.getElementById('vault-mgr-status');
  if (banner) {
    banner.dataset.tone = tone;
    banner.textContent = text;
    banner.hidden = false;
  } else {
    renderVaultManagerModalBody();
  }
}

function renderVaultManagerModalBody(): void {
  const container = document.getElementById('vault-mgr-body');
  if (!container || !state) return;
  const vaults: WorkspaceVaultSummaryView[] = state.workspaceVaults ?? [];

  container.innerHTML = `
    <div id="vault-mgr-status" class="status-banner" data-tone="${esc(vaultModalStatus?.tone ?? 'info')}" style="margin-bottom: 0.75rem;"${vaultModalStatus ? '' : ' hidden'}>${vaultModalStatus ? esc(vaultModalStatus.text) : ''}</div>
    <div class="ws-vault-list">
      ${
        vaults.length === 0
          ? `<p class="muted" style="margin:0;">${pick(
              '尚未创建任何工作区专属库。每个工作区可绑定 1 个物理隔离库，默认存于工作区外部目录、跟随全局模型策略并自动注册到 Obsidian 仓库列表。',
              'No workspace vaults created yet. Bind 1 isolated vault per workspace — stored outside your repo, inheriting global model policies, and auto-registered in Obsidian.',
            )}</p>`
          : vaults
              .map(
                (v) => `
        <div class="ws-vault-row">
          <div class="ws-vault-row-head">
            <div>
              <strong>@${esc(v.slug)}</strong>
              <span class="ws-vault-summary-meta">Dream: ${formatWsDreamLabel(resolveWsDreamMode(v))} · ${pick('向量', 'Embeddings')}: ${formatWsEmbedLabel(resolveWsEmbedMode(v))}${v.strictLock ? pick(' · strictLock 已锁死', ' · strictLock ON') : ''}</span>
            </div>
            <div class="action-row" style="gap: 0.35rem;">
              <button type="button" class="btn btn-sm" data-ws-switch="${esc(v.slug)}">
                ${activeVaultId === v.slug ? pick('查看中', 'Active') : pick('切换查看', 'Switch')}
              </button>
              <button type="button" class="btn btn-sm" data-ws-config="${esc(v.slug)}">${pick('配置策略', 'Policy')}</button>
              <button type="button" class="btn btn-sm" data-ws-toggle-lock="${esc(v.slug)}" data-next-lock="${v.strictLock ? 'false' : 'true'}">
                ${v.strictLock ? pick('解除锁死', 'Unlock') : pick('开启锁死', 'Lock')}
              </button>
              <button type="button" class="btn btn-sm btn-danger" data-ws-remove="${esc(v.slug)}">${pick('解绑', 'Unbind')}</button>
            </div>
          </div>
          <div class="ws-vault-meta">${pick('工作区：', 'Workspace: ')}<span class="mono">${esc(v.workspacePath)}</span></div>
          <div class="ws-vault-meta">${pick('物理库：', 'Vault: ')}<span class="mono">${esc(v.vaultPath)}</span> · ${pick(`${v.activeNotes} 篇活跃 / ${v.totalEdges} 边`, `${v.activeNotes} active / ${v.totalEdges} edges`)}</div>
        </div>`,
              )
              .join('')
      }
    </div>

    <form id="create-ws-vault-form" aria-labelledby="ws-create-heading">
      <h2 id="ws-create-heading" style="margin: 0 0 0.65rem; font-size: 0.95rem;">${pick('新建工作区专属库', 'Create Workspace Vault')}</h2>
      <div class="form-grid" style="margin-bottom: 0.75rem;">
        <div class="field field-full">
          <label for="ws-create-dir">${pick('绑定工作区目录路径', 'Workspace Directory Path')} <span aria-hidden="true">*</span></label>
          <input type="text" id="ws-create-dir" name="workspacePath" required autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="${esc(pick('例如 ~/projects/my-app', 'e.g. ~/projects/my-app'))}">
        </div>
        <div class="field">
          <label for="ws-create-slug">${pick('库短名称 slug（可选，默认取目录名）', 'Vault Slug (optional; defaults to folder name)')}</label>
          <input type="text" id="ws-create-slug" name="slug" autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="${esc(pick('例如 my-private-project', 'e.g. my-private-project'))}">
        </div>
        <div class="field">
          <label for="ws-create-path">${pick('自定义存放目录（可选，默认 ~/.obsidiary/vaults/&lt;slug&gt;）', 'Custom Vault Path (optional; default ~/.obsidiary/vaults/&lt;slug&gt;)')}</label>
          <input type="text" id="ws-create-path" name="vaultPath" autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="${esc(pick('留空使用默认工作区外安全目录', 'Leave blank for default external vault directory'))}">
        </div>
      </div>

      <fieldset class="dialog-fieldset" style="margin-bottom: 0.7rem;">
        <legend>${pick('Auto-Dream 整理策略', 'Auto-Dream Consolidation Policy')}</legend>
        <div class="radio-stack">
          <label class="radio-option">
            <input type="radio" name="createWsDreamMode" value="inherit" checked>
            <span>${pick(
              '<strong>跟随全局 Auto-Dream（inherit，默认）</strong>：直接复用全局模型配置（含 Tier 1 独立 API）。',
              '<strong>Inherit Global Auto-Dream (inherit, default)</strong>: Reuses global model config (including Tier 1 API).',
            )}</span>
          </label>
          <label class="radio-option">
            <input type="radio" name="createWsDreamMode" value="host-tier2">
            <span>${pick(
              '<strong>宿主子代理（host-tier2）</strong>：零额外第三方接口，使用当前宿主客户端轻模型静默执行 L2 整理。',
              '<strong>Host Subagent (host-tier2)</strong>: Zero third-party APIs; delegates silent L2 consolidation to the host subagent.',
            )}</span>
          </label>
          <label class="radio-option">
            <input type="radio" name="createWsDreamMode" value="local-only">
            <span>${pick(
              '<strong>纯本地仅 L1（local-only）</strong>：高隐私零外发，不走云端做梦 API 或宿主子代理（支持 localhost 离线模型）。',
              '<strong>Local L1 Only (local-only)</strong>: Zero-cloud privacy; skips cloud APIs and host subagents (localhost offline models allowed).',
            )}</span>
          </label>
        </div>
      </fieldset>

      <fieldset class="dialog-fieldset" style="margin-bottom: 0.75rem;">
        <legend>${pick('V2 语义向量策略', 'V2 Semantic Embeddings Policy')}</legend>
        <div class="radio-stack">
          <label class="radio-option">
            <input type="radio" name="createWsEmbeddingMode" value="inherit" checked>
            <span>${pick(
              '<strong>跟随全局语义向量（inherit，默认）</strong>：复用全局向量端点（Cloudflare / OpenAI / Ollama）。',
              '<strong>Inherit Global Embeddings (inherit, default)</strong>: Reuses global embedding endpoint (Ollama / OpenAI-compatible).',
            )}</span>
          </label>
          <label class="radio-option">
            <input type="radio" name="createWsEmbeddingMode" value="local-only">
            <span>${pick(
              '<strong>仅本地词法 + PPR（local-only）</strong>：高隐私零外发，屏蔽云端向量（支持 localhost 离线 Ollama）。',
              '<strong>Local Lexical + PPR (local-only)</strong>: Zero-cloud privacy; blocks cloud embeddings (localhost Ollama allowed).',
            )}</span>
          </label>
          <label class="radio-option">
            <input type="radio" name="createWsEmbeddingMode" value="off">
            <span>${pick(
              '<strong>关闭向量（off）</strong>：强制不建向量，纯词法与图谱检索。',
              '<strong>Disable Embeddings (off)</strong>: Pure lexical + graph retrieval only.',
            )}</span>
          </label>
        </div>
      </fieldset>

      <div class="check-row" style="margin-bottom: 0.85rem;">
        <label class="check-label">
          <input type="checkbox" id="ws-create-strict-lock" name="strictLock">
          <span>${pick(
            '开启严格锁死（strictLock：连非工作区主动点名也拒绝，物理上仅允许在该工作区内读写）',
            'Enable Strict Lock (strictLock: blocks access from outside this workspace even on explicit cross_workspace requests)',
          )}</span>
        </label>
      </div>

      <div class="action-row">
        <button type="submit" class="btn btn-primary" ${busyKeys.has('ws-create') ? 'disabled' : ''}>
          ${busyKeys.has('ws-create') ? pick('创建中...', 'Creating...') : pick('创建并绑定专属库', 'Create & Bind Vault')}
        </button>
        <button type="button" class="btn" data-action="sync-obsidian-vaults" ${busyKeys.has('ws-sync-obs') ? 'disabled' : ''}>
          ${busyKeys.has('ws-sync-obs') ? pick('同步中...', 'Syncing...') : pick('同步到 Obsidian 列表', 'Sync to Obsidian')}
        </button>
      </div>
    </form>
  `;

  container.querySelectorAll<HTMLButtonElement>('[data-ws-switch]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const slug = btn.dataset.wsSwitch;
      if (!slug) return;
      const dlg = document.getElementById('vault-manager-dialog') as HTMLDialogElement | null;
      dlg?.close();
      void switchActiveVault(slug);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-ws-config]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const slug = btn.dataset.wsConfig;
      if (!slug) return;
      const dlg = document.getElementById('vault-manager-dialog') as HTMLDialogElement | null;
      dlg?.close();
      activeTab = 'models';
      if (activeVaultId === slug) {
        render();
      } else {
        void switchActiveVault(slug);
      }
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-ws-toggle-lock]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const slug = btn.dataset.wsToggleLock;
      const nextLock = btn.dataset.nextLock === 'true';
      if (!slug) return;
      void withBusy('ws-update', async () => {
        await rawTransport.call('update_workspace_vault', { slug, strictLock: nextLock });
        await loadDashboardState(false);
        setVaultModalFeedback(
          pick(
            `@${slug} strictLock 已${nextLock ? '开启' : '关闭'}`,
            `@${slug} strictLock ${nextLock ? 'enabled' : 'disabled'}`,
          ),
          'ok',
        );
        renderVaultManagerModalBody();
      }).catch((err) => setVaultModalFeedback(formatError(err), 'error'));
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-ws-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const slug = btn.dataset.wsRemove;
      if (!slug) return;
      void (async () => {
        const ok = await openConfirmDialog({
          title: pick(`解绑专属库 @${slug}`, `Unbind Workspace Vault @${slug}`),
          body: pick(
            `将解除工作区与 @${slug} 的绑定关系并自动从 Obsidian 仓库列表移除；磁盘上的 Markdown 笔记文件会完整保留不会被删除。确认解绑？`,
            `Unbind @${slug} from its workspace and remove it from Obsidian's vault registry? All Markdown files on disk remain completely untouched. Proceed?`,
          ),
          confirmLabel: pick('确认解绑', 'Unbind'),
          danger: true,
        });
        if (!ok) return;
        await withBusy('ws-remove', async () => {
          const res = await rawTransport.call<{ obsidianNote?: string }>('remove_workspace_vault', { slug });
          if (activeVaultId === slug) {
            activeVaultId = 'global';
            archiveLoaded = false;
            recallResult = null;
          }
          await loadDashboardState(false);
          const obsNote = res.obsidianNote?.trim();
          const localizedObsNote = obsNote ? localizeBackendMessage(obsNote) : '';
          setVaultModalFeedback(
            pick(
              `已解绑 @${slug}（磁盘文件已保留）${obsNote ? ` · ${obsNote}` : ''}`,
              `Unbound @${slug} (Markdown files kept on disk)${localizedObsNote ? ` · ${localizedObsNote}` : ''}`,
            ),
            'ok',
          );
          renderVaultManagerModalBody();
        });
      })().catch((err) => setVaultModalFeedback(formatError(err), 'error'));
    });
  });

  container.querySelector('#create-ws-vault-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const wsInput = container.querySelector<HTMLInputElement>('#ws-create-dir');
    const slugInput = container.querySelector<HTMLInputElement>('#ws-create-slug');
    const pathInput = container.querySelector<HTMLInputElement>('#ws-create-path');
    const lockInput = container.querySelector<HTMLInputElement>('#ws-create-strict-lock');
    const dreamRadio = container.querySelector<HTMLInputElement>('input[name="createWsDreamMode"]:checked');
    const embRadio = container.querySelector<HTMLInputElement>('input[name="createWsEmbeddingMode"]:checked');

    const workspacePath = wsInput?.value.trim() ?? '';
    if (!workspacePath) {
      wsInput?.focus();
      setVaultModalFeedback(pick('请先填写工作区目录路径', 'Please enter a workspace directory path'), 'error');
      return;
    }

    void withBusy('ws-create', async () => {
      const res = await rawTransport.call<{
        created: boolean;
        alreadyExists: boolean;
        binding: { slug: string };
        message: string;
      }>('create_workspace_vault', {
        workspacePath,
        slug: slugInput?.value.trim() || undefined,
        vaultPath: pathInput?.value.trim() || undefined,
        dreamMode: dreamRadio?.value || 'inherit',
        embeddingMode: embRadio?.value || 'inherit',
        strictLock: Boolean(lockInput?.checked),
      });
      await loadDashboardState(false);
      if (res.created) {
        vaultModalStatus = null;
        renderVaultManagerModalBody();
        const dlg = document.getElementById('vault-manager-dialog') as HTMLDialogElement | null;
        dlg?.close();
        await switchActiveVault(res.binding.slug);
        showToast(
          pick(res.message, `Created and bound workspace vault @${res.binding.slug}`),
          'ok',
        );
      } else {
        setVaultModalFeedback(
          pick(
            res.message,
            res.alreadyExists
              ? `Workspace is already bound to @${res.binding.slug}`
              : localizeBackendMessage(res.message),
          ),
          'info',
        );
        renderVaultManagerModalBody();
      }
    }).catch((err) => setVaultModalFeedback(formatError(err), 'error'));
  });

  container.querySelector<HTMLButtonElement>('[data-action="sync-obsidian-vaults"]')?.addEventListener('click', () => {
    void withBusy('ws-sync-obs', async () => {
      const res = await rawTransport.call<{
        status: string;
        registered: string[];
        alreadyPresent: string[];
        obsidianRunning: boolean;
        error?: string;
      }>('sync_obsidian_vaults', {});
      if (res.status === 'not-installed') {
        setVaultModalFeedback(
          pick(
            '未检测到本机 Obsidian 配置文件（obsidian.json），请先打开一次 Obsidian。',
            'Local Obsidian config (obsidian.json) not found. Open Obsidian once first.',
          ),
          'info',
        );
      } else if (res.status === 'error') {
        setVaultModalFeedback(
          pick(`同步失败：${res.error ?? 'unknown error'}`, `Sync failed: ${res.error ?? 'unknown error'}`),
          'error',
        );
      } else if (res.status === 'skipped') {
        setVaultModalFeedback(
          pick('当前环境已跳过 Obsidian 注册表同步。', 'Obsidian registry sync is skipped in this environment.'),
          'info',
        );
      } else {
        const runningHint =
          res.obsidianRunning && res.registered.length > 0
            ? pick(
                '（检测到 Obsidian 正在运行，若重启后未看到请关闭 Obsidian 再点一次）',
                ' (Obsidian is running — if new vaults do not appear after restart, quit Obsidian and click sync again)',
              )
            : '';
        setVaultModalFeedback(
          pick(
            `Obsidian 仓库列表已同步：新增 ${res.registered.length} 个，已存在 ${res.alreadyPresent.length} 个${runningHint}`,
            `Synced Obsidian vault list: ${res.registered.length} added, ${res.alreadyPresent.length} already present${runningHint}`,
          ),
          'ok',
        );
      }
      renderVaultManagerModalBody();
    }).catch((err) => setVaultModalFeedback(formatError(err), 'error'));
  });
}

async function switchActiveVault(nextVaultId: string): Promise<void> {
  if (nextVaultId === activeVaultId) return;
  activeVaultId = nextVaultId;
  archiveLoaded = false;
  recallResult = null;
  lastOpsMessage = null;
  expandedRevisionIds.clear();
  checkedRevisionIds.clear();
  revisionDetailsCache.clear();
  historyPage = 1;
  historyTotalMatched = 0;
  historySearchQuery = '';
  historyActionFilter = 'all';
  selectedCommitHash = '';
  selectedCommitDetail = null;
  await withBusy('refresh', async () => {
    await loadDashboardState(true);
    if (activeTab === 'archive') {
      await loadArchiveAndGit();
    }
  }).catch((err) => showToast(formatError(err), 'error'));
}

function bindEvents(): void {
  // Language toggle buttons in topbar
  document.querySelectorAll<HTMLButtonElement>('[data-set-locale]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.setLocale;
      if (target === 'zh-CN' || target === 'en') {
        switchUiLocale(target as UiLocale);
      }
    });
  });

  // Vault scope switcher & manager modal
  document.getElementById('vault-switcher')?.addEventListener('change', (e) => {
    const val = (e.target as HTMLSelectElement).value || 'global';
    void switchActiveVault(val);
  });

  document.querySelectorAll<HTMLButtonElement>('[data-action="switch-global-vault"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void switchActiveVault('global');
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-action="open-vault-manager"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      renderVaultManagerModalBody();
      const dlg = document.getElementById('vault-manager-dialog') as HTMLDialogElement | null;
      if (dlg && !dlg.open) {
        dlg.showModal();
      }
    });
  });

  document.getElementById('ws-vault-policy-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const slug = state?.activeWorkspaceVault?.slug;
    if (!slug) return;
    const dreamRadio = document.querySelector<HTMLInputElement>('input[name="wsDreamMode"]:checked');
    const embRadio = document.querySelector<HTMLInputElement>('input[name="wsEmbeddingMode"]:checked');
    const strictCb = document.getElementById('ws-policy-strict-lock') as HTMLInputElement | null;
    void withBusy('ws-policy', async () => {
      await rawTransport.call('update_workspace_vault', {
        slug,
        dreamMode: dreamRadio?.value || 'inherit',
        embeddingMode: embRadio?.value || 'inherit',
        strictLock: Boolean(strictCb?.checked),
      });
      await loadDashboardState(false);
      showToast(pick(`已更新专属库 @${slug} 策略`, `Updated policy for @${slug}`), 'ok');
    }).catch((err) => showToast(formatError(err), 'error'));
  });

  // Navigation
  document.querySelectorAll<HTMLButtonElement>('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (activeTab === 'models') captureModelsFormInputs();
      else if (activeTab === 'recall') captureRecallFormInputs();
      const target = btn.dataset.nav as NavTab;
      if (target === activeTab) return;
      activeTab = target;
      render();
      if (target === 'models' && !draftDirty) {
        void withBusy('refresh', () => loadDashboardState(true)).catch(() => undefined);
      } else if (target === 'archive' && !archiveLoaded) {
        void withBusy('archive', () => loadArchiveAndGit()).catch((err) => {
          showToast(formatError(err), 'error');
        });
      }
    });
  });

  // Track edits on models tab so switching tabs preserves unsaved input while clean tabs auto-sync cross-process config
  if (activeTab === 'models') {
    document
      .querySelectorAll(
        '#dream-form, #embed-form, #cfg-hist-max-rev, #cfg-hist-days, #cfg-sync-dsh',
      )
      .forEach((el) => {
        el.addEventListener('input', () => {
          draftDirty = true;
        });
        el.addEventListener('change', () => {
          draftDirty = true;
        });
      });
  }

  // Top & overview actions
  document.querySelectorAll<HTMLButtonElement>('[data-action="refresh-all"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void withBusy('refresh', async () => {
        await loadDashboardState(true);
        if (activeTab === 'archive') await loadArchiveAndGit();
        showToast(pick('已从本机配置与 Vault 刷新最新状态', 'Refreshed latest status from local config and Vault'), 'ok');
      }).catch((err) => showToast(formatError(err), 'error'));
    });
  });

  document.querySelector('[data-action="op-embed"]')?.addEventListener('click', () => {
    void withBusy(
      'op-embed',
      async () => {
        const res = await transport.call<{
          summary: { embedded: number; skipped: number; errors: number; durationMs: number; errorMessage?: string };
        }>('run_embed', { force: false });
        lastOpsMessage = res.summary.errors > 0
          ? {
              tone: 'error',
              text: pick(
                `向量补齐失败：${res.summary.errorMessage ?? '端点不可达'}`,
                `Embedding failed: ${res.summary.errorMessage ? localizeBackendMessage(res.summary.errorMessage) : 'endpoint unreachable'}`,
              ),
            }
          : {
              tone: 'ok',
              text: pick(
                `向量差量补齐完成：新增 ${res.summary.embedded} 篇，跳过 ${res.summary.skipped} 篇（耗时 ${res.summary.durationMs}ms）。`,
                `Incremental embedding finished: ${res.summary.embedded} embedded, ${res.summary.skipped} skipped (${res.summary.durationMs}ms).`,
              ),
            };
        await loadDashboardState(false);
      },
      (err) => {
        lastOpsMessage = { tone: 'error', text: formatError(err) };
      },
    );
  });

  document.querySelector('[data-action="op-embed-force"]')?.addEventListener('click', () => {
    void withBusy(
      'op-embed',
      async () => {
        const res = await transport.call<{
          summary: { embedded: number; errors: number; durationMs: number; errorMessage?: string };
        }>('run_embed', { force: true });
        embTestMessage = res.summary.errors > 0
          ? {
              tone: 'error',
              text: pick(
                `重建向量失败：${res.summary.errorMessage ?? '端点不可达'}`,
                `Vector rebuild failed: ${res.summary.errorMessage ? localizeBackendMessage(res.summary.errorMessage) : 'endpoint unreachable'}`,
              ),
            }
          : {
              tone: 'ok',
              text: pick(
                `已强制重建 ${res.summary.embedded} 篇笔记向量（耗时 ${res.summary.durationMs}ms）。`,
                `Rebuilt vectors for ${res.summary.embedded} notes (${res.summary.durationMs}ms).`,
              ),
            };
        await loadDashboardState(false);
      },
      (err) => {
        embTestMessage = { tone: 'error', text: formatError(err) };
      },
    );
  });

  document.querySelector('[data-action="op-reindex"]')?.addEventListener('click', () => {
    void withBusy(
      'op-reindex',
      async () => {
        const res = await transport.call<{ sync: { totalFiles: number; durationMs: number }; hotIndexBytes: number }>('run_reindex');
        lastOpsMessage = {
          tone: 'ok',
          text: pick(
            `已全量重建索引：${res.sync.totalFiles} 篇笔记（${res.sync.durationMs}ms），MEMORY.md ${formatBytes(res.hotIndexBytes)}。`,
            `Rebuilt index: ${res.sync.totalFiles} notes (${res.sync.durationMs}ms), MEMORY.md ${formatBytes(res.hotIndexBytes)}.`,
          ),
        };
        await loadDashboardState(false);
      },
      (err) => {
        lastOpsMessage = { tone: 'error', text: formatError(err) };
      },
    );
  });

  document.getElementById('onboard-vault-path')?.addEventListener('input', (e) => {
    onboardingVaultPath = (e.target as HTMLInputElement).value;
  });

  document.querySelector('[data-action="op-init-vault"]')?.addEventListener('click', () => {
    const inp = document.getElementById('onboard-vault-path') as HTMLInputElement | null;
    const chosen = (inp?.value ?? onboardingVaultPath).trim();
    if (!chosen) {
      showToast(pick('请输入有效的 Vault 目录路径', 'Enter a valid Vault directory path'), 'error');
      return;
    }
    void withBusy(
      'op-init',
      async () => {
        const res = await transport.call<{ vaultPath: string; totalFiles: number }>('init_vault', {
          vaultPath: chosen,
        });
        lastOpsMessage = {
          tone: 'ok',
          text: pick(
            `已初始化 Obsidian Vault：${res.vaultPath}（共 ${res.totalFiles} 篇初始笔记）并写入本机默认配置。`,
            `Initialized Obsidian Vault at ${res.vaultPath} (${res.totalFiles} starter notes) and saved default config.`,
          ),
        };
        await loadDashboardState(true);
        showToast(pick('Vault 初始化完成', 'Vault initialized'), 'ok');
      },
      (err) => {
        lastOpsMessage = { tone: 'error', text: formatError(err) };
      },
    );
  });

  document.querySelectorAll<HTMLInputElement>('[data-agent-select]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const target = cb.dataset.agentSelect;
      if (!target) return;
      if (cb.checked) selectedAgentTargets.add(target);
      else selectedAgentTargets.delete(target);
      render();
    });
  });

  document.querySelector('[data-action="op-scan-agents"]')?.addEventListener('click', () => {
    void withBusy(
      'op-scan',
      async () => {
        agentSelectionInitialized = false;
        await loadDashboardState(false);
        showToast(pick('已完成本机 AI 客户端重新扫描', 'Rescanned local AI clients'), 'ok');
      },
      (err) => {
        lastOpsMessage = { tone: 'error', text: formatError(err) };
      },
    );
  });

  document.querySelector('[data-action="op-connect"]')?.addEventListener('click', () => {
    const targets = [...selectedAgentTargets];
    if (targets.length === 0) {
      showToast(pick('请先勾选至少一个客户端', 'Select at least one client first'), 'error');
      return;
    }
    void withBusy(
      'op-connect',
      async () => {
        const res = await transport.call<{ reports: { target: string; status: string }[] }>('run_connect', {
          targets,
        });
        lastOpsMessage = {
          tone: 'ok',
          text: pick(
            `已完成接入 / 同步：${res.reports.map((r) => `${r.target}(${r.status})`).join('、')}。`,
            `Connected / synced: ${res.reports.map((r) => `${r.target} (${r.status})`).join(', ')}.`,
          ),
        };
        await loadDashboardState(false);
        showToast(pick('客户端生态接入已同步', 'Client integrations synced'), 'ok');
      },
      (err) => {
        lastOpsMessage = { tone: 'error', text: formatError(err) };
      },
    );
  });

  document.querySelectorAll<HTMLButtonElement>('[data-action="op-disconnect-agent"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.target;
      const label = btn.dataset.label || target;
      if (!target) return;
      void (async () => {
        const ok = await openConfirmDialog({
          title: pick(`卸载 ${label} 接入`, `Disconnect ${label}`),
          body: pick(
            `将安全移除 ${label} 中的 Obsidiary MCP、钩子与托管热记忆块（修改前自动创建 .bak 备份，不会删除你的 Vault 笔记）。确认卸载？`,
            `Safely remove Obsidiary MCP, hooks, and managed blocks from ${label}? A .bak backup is created before edits and your Vault notes remain untouched.`,
          ),
          confirmLabel: pick('确认卸载', 'Disconnect'),
          danger: true,
        });
        if (!ok) return;
        await withBusy(
          'op-connect',
          async () => {
            await transport.call('disconnect_agents', { targets: [target] });
            selectedAgentTargets.delete(target);
            lastOpsMessage = {
              tone: 'ok',
              text: pick(`已安全卸载 ${label} 的 Obsidiary 接入。`, `Safely disconnected Obsidiary from ${label}.`),
            };
            await loadDashboardState(false);
            showToast(pick(`已卸载 ${label}`, `Disconnected ${label}`), 'ok');
          },
          (err) => {
            lastOpsMessage = { tone: 'error', text: formatError(err) };
          },
        );
      })().catch((err) => {
        lastOpsMessage = { tone: 'error', text: formatError(err) };
        render();
      });
    });
  });

  document.querySelector('[data-action="op-dream"]')?.addEventListener('click', () => {
    void withBusy(
      'op-dream',
      async () => {
        const res = await transport.call<{
          result: DreamWorkerResult;
        }>('run_dream', { mode: 'full', force: true, skipQuiescence: true });
        const r = res.result;
        const tierText = r.tier ?? 'unknown';
        const durationMs = typeof r.durationMs === 'number' ? r.durationMs : 0;
        const forgotCount = r.l1Report?.forgettingApplied?.length ?? 0;
        const l2Actions = Array.isArray(r.l2Actions) ? r.l2Actions : [];
        const appliedCount = l2Actions.filter((a) => a.outcome === 'applied').length;
        const errorActions = l2Actions.filter((a) => a.outcome === 'error');
        const errorCount = errorActions.length;
        const pendingCount = r.l1Report?.deltaBrief?.workItems?.length ?? 0;

        if (r.skipped) {
          const skipReasonZh =
            r.skipReason === 'vault_not_found'
              ? '未找到 Vault 目录'
              : r.skipReason === 'dream_disabled'
                ? '配置中已禁用 Auto-Dream'
                : r.skipReason || '门控未满足';
          const skipReasonEn =
            r.skipReason === 'vault_not_found'
              ? 'Vault directory not found'
              : r.skipReason === 'dream_disabled'
                ? 'Auto-Dream is disabled'
                : r.l1Report?.gate
                  ? localizeDreamGateReason(r.l1Report.gate)
                  : r.skipReason
                    ? localizeBackendMessage(r.skipReason)
                    : 'skipped by gate';
          lastOpsMessage = {
            tone: 'warn',
            text: pick(
              `Dream 已跳过 (${tierText})：${skipReasonZh}（${durationMs}ms）。`,
              `Dream skipped (${tierText}): ${skipReasonEn} (${durationMs}ms).`,
            ),
          };
        } else if (errorCount > 0) {
          const firstDetail = errorActions[0]?.detail;
          lastOpsMessage = {
            tone: 'error',
            text: pick(
              `Dream 执行出现 ${errorCount} 项 L2 错误 (${tierText})：归档 ${forgotCount} 篇，L2 成功 ${appliedCount} 项${firstDetail ? ` · ${firstDetail}` : ''}（${durationMs}ms）。`,
              `Dream finished with ${errorCount} L2 error(s) (${tierText}): ${forgotCount} archived, ${appliedCount} L2 applied${firstDetail ? ` · ${localizeBackendMessage(firstDetail)}` : ''} (${durationMs}ms).`,
            ),
          };
        } else if (r.pendingWritten) {
          lastOpsMessage = {
            tone: 'ok',
            text: pick(
              `Dream L1 完成 (${tierText})：归档 ${forgotCount} 篇，已生成 ${pendingCount} 项待宿主子代理消化的 L2 任务（${durationMs}ms）。`,
              `Dream L1 completed (${tierText}): ${forgotCount} archived, queued ${pendingCount} pending L2 item(s) for host subagent (${durationMs}ms).`,
            ),
          };
        } else {
          lastOpsMessage = {
            tone: 'ok',
            text: pick(
              `Dream 整理完成 (${tierText})：归档 ${forgotCount} 篇，L2 应用 ${appliedCount} 项（${durationMs}ms）。`,
              `Dream completed (${tierText}): ${forgotCount} archived, ${appliedCount} L2 applied (${durationMs}ms).`,
            ),
          };
        }
        archiveLoaded = false;
        await loadDashboardState(false);
      },
      (err) => {
        lastOpsMessage = { tone: 'error', text: formatError(err) };
      },
    );
  });

  // Models tab controls
  document.querySelectorAll<HTMLInputElement>('input[name="dreamMode"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      captureModelsFormInputs();
      if (draft) {
        draft.dreamMode = radio.value as ModelsDraft['dreamMode'];
        llmTestMessage = null;
        render();
      }
    });
  });

  document.getElementById('llm-preset')?.addEventListener('change', (e) => {
    const sel = e.target as HTMLSelectElement;
    const preset = LLM_PRESETS.find((p) => p.id === sel.value);
    if (!preset || !draft) return;
    captureModelsFormInputs();
    draft.llmBaseUrl = preset.baseUrl;
    draft.llmModel = preset.model;
    draft.llmFastModel = preset.fastModel ?? '';
    draft.llmConsModel = preset.consolidationModel ?? '';
    if (preset.apiKeyEnv !== undefined) {
      draft.llmApiKeyEnv = preset.apiKeyEnv;
    }
    const cfg = state ? getGlobalConfig(state) : null;
    if (
      cfg &&
      isOriginChangedFromPersisted(
        cfg.dream.llm.hasInlineApiKey,
        draft.llmPersistedOrigin,
        draft.llmBaseUrl,
      )
    ) {
      draft.llmClearApiKey = false;
    }
    draftDirty = true;
    llmTestMessage = null;
    render();
  });

  document.getElementById('llm-base-url')?.addEventListener('input', (e) => {
    if (!draft || !state) return;
    draft.llmBaseUrl = (e.target as HTMLInputElement).value;
    const cfg = getGlobalConfig(state);
    const originChanged = isOriginChangedFromPersisted(
      cfg.dream.llm.hasInlineApiKey,
      draft.llmPersistedOrigin,
      draft.llmBaseUrl,
    );
    if (originChanged) {
      draft.llmClearApiKey = false;
      const clearCb = document.getElementById('llm-clear-key') as HTMLInputElement | null;
      if (clearCb) clearCb.checked = false;
    }
    const hintEl = document.getElementById('llm-key-hint');
    if (hintEl) {
      hintEl.textContent = buildLlmKeyHintText(cfg, originChanged);
      hintEl.classList.toggle('status-warn', originChanged);
    }
    const keyInput = document.getElementById('llm-api-key') as HTMLInputElement | null;
    if (keyInput) {
      keyInput.placeholder =
        cfg.dream.llm.hasInlineApiKey && !originChanged
          ? pick('输入新密钥以替换，留空则保留原密钥', 'Enter new key to replace, or leave blank to keep')
          : 'sk-...';
    }
    const clearWrap = document.getElementById('llm-clear-key-wrap');
    if (clearWrap) {
      clearWrap.hidden = originChanged;
    }
  });

  document.getElementById('emb-base-url')?.addEventListener('input', (e) => {
    if (!draft || !state) return;
    draft.embBaseUrl = (e.target as HTMLInputElement).value;
    const cfg = getGlobalConfig(state);
    const originChanged = isOriginChangedFromPersisted(
      cfg.embedding.hasInlineApiKey,
      draft.embPersistedOrigin,
      draft.embBaseUrl,
    );
    if (originChanged) {
      draft.embClearApiKey = false;
      const clearCb = document.getElementById('emb-clear-key') as HTMLInputElement | null;
      if (clearCb) clearCb.checked = false;
    }
    const hintEl = document.getElementById('emb-key-hint');
    if (hintEl) {
      hintEl.textContent = buildEmbKeyHintText(cfg, originChanged);
      hintEl.classList.toggle('status-warn', originChanged);
    }
    const keyInput = document.getElementById('emb-api-key') as HTMLInputElement | null;
    if (keyInput) {
      keyInput.placeholder =
        cfg.embedding.hasInlineApiKey && !originChanged
          ? pick('输入新密钥以替换', 'Enter new key to replace')
          : 'sk-...';
    }
    const clearWrap = document.getElementById('emb-clear-key-wrap');
    if (clearWrap) {
      clearWrap.hidden = originChanged;
    }
  });

  document.querySelector('[data-action="toggle-llm-key"]')?.addEventListener('click', () => {
    captureModelsFormInputs();
    if (draft) {
      draft.llmShowKey = !draft.llmShowKey;
      render();
    }
  });

  document.querySelector('[data-action="toggle-emb-key"]')?.addEventListener('click', () => {
    captureModelsFormInputs();
    if (draft) {
      draft.embShowKey = !draft.embShowKey;
      render();
    }
  });

  document.getElementById('dream-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    captureModelsFormInputs();
    if (!draft || !state) return;
    if (draft.dreamMode === 'tier1' && !form.reportValidity()) {
      return;
    }
    const d = draft;
    const globalCfg = getGlobalConfig(state);
    const dreamPayload: Record<string, unknown> = {
      enabled: d.dreamEnabled,
      autoTriggerOnStop: d.autoTriggerOnStop,
      autoTriggerOnSessionStart: d.autoTriggerOnSessionStart,
      minHours: d.minHours,
      scanThrottleMinutes: d.scanThrottleMinutes,
      minChangedNotes: d.minChangedNotes,
      minPendingDaily: d.minPendingDaily,
      quiescenceSeconds: d.quiescenceSeconds,
      maxItemsPerCategory: d.maxItemsPerCategory,
      tier2HostDelegation: d.dreamMode !== 'tier3',
      preferredHostSubagentModel: d.hostModel,
    };
    if (d.dreamMode === 'tier1') {
      const apiKeyAction = resolveApiKeyAction({
        clearKey: d.llmClearApiKey,
        newKey: d.llmNewApiKey,
        hasSavedInlineKey: globalCfg.dream.llm.hasInlineApiKey,
        persistedOrigin: d.llmPersistedOrigin,
        currentBaseUrl: d.llmBaseUrl,
      });
      dreamPayload.llm = {
        baseUrl: d.llmBaseUrl.trim(),
        model: d.llmModel.trim(),
        fastModel: d.llmFastModel.trim(),
        consolidationModel: d.llmConsModel.trim(),
        fastReasoningEffort: d.llmFastReasoning,
        consolidationReasoningEffort: d.llmConsReasoning,
        apiKeyEnv: d.llmApiKeyEnv.trim(),
        apiKeyAction,
        ...(apiKeyAction === 'set' ? { apiKey: d.llmNewApiKey.trim() } : {}),
      };
    } else {
      dreamPayload.clearLlm = true;
    }

    void withBusy(
      'save-dream',
      async () => {
        await transport.call('save_config', { dream: dreamPayload });
        await loadDashboardState(true);
        llmTestMessage = {
          tone: 'ok',
          text: pick('Auto-Dream 2.1 配置已保存并实时生效。', 'Auto-Dream 2.1 configuration saved and active.'),
        };
        showToast(pick('Dream 配置已保存', 'Dream config saved'), 'ok');
      },
      (err) => {
        llmTestMessage = { tone: 'error', text: formatError(err) };
      },
    );
  });

  document.querySelector('[data-action="test-dream-llm"]')?.addEventListener('click', () => {
    captureModelsFormInputs();
    if (!draft || !state) return;
    const d = draft;
    const globalCfg = getGlobalConfig(state);
    const apiKeyAction = resolveApiKeyAction({
      clearKey: d.llmClearApiKey,
      newKey: d.llmNewApiKey,
      hasSavedInlineKey: globalCfg.dream.llm.hasInlineApiKey,
      persistedOrigin: d.llmPersistedOrigin,
      currentBaseUrl: d.llmBaseUrl,
    });
    void withBusy(
      'test-llm',
      async () => {
        const res = await transport.call<{
          ok: boolean;
          latencyMs: number;
          model?: string;
          reply?: string;
          error?: string;
        }>('test_dream_llm', {
          baseUrl: d.llmBaseUrl.trim(),
          model: d.llmModel.trim(),
          apiKeyEnv: d.llmApiKeyEnv.trim(),
          apiKeyAction,
          ...(apiKeyAction === 'set' ? { apiKey: d.llmNewApiKey.trim() } : {}),
        });
        llmTestMessage = res.ok
          ? {
              tone: 'ok',
              text: pick(
                `连接成功 (${res.latencyMs}ms) · 模型 ${res.model ?? d.llmModel} 回复：${res.reply ?? 'OK'}`,
                `Connected (${res.latencyMs}ms) · Model ${res.model ?? d.llmModel} replied: ${res.reply ?? 'OK'}`,
              ),
            }
          : {
              tone: 'error',
              text: pick(
                `连接失败 (${res.latencyMs}ms)：${res.error ?? '未知错误'}`,
                `Connection failed (${res.latencyMs}ms): ${localizeBackendMessage(res.error ?? 'Unknown error')}`,
              ),
            };
      },
      (err) => {
        llmTestMessage = { tone: 'error', text: formatError(err) };
      },
    );
  });

  // Embedding controls
  document.querySelectorAll<HTMLInputElement>('input[name="embProvider"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      captureModelsFormInputs();
      if (draft) {
        draft.embProvider = radio.value as ModelsDraft['embProvider'];
        if (draft.embProvider === 'ollama' && !draft.embBaseUrl) {
          draft.embBaseUrl = 'http://127.0.0.1:11434';
        }
        embTestMessage = null;
        render();
      }
    });
  });

  document.getElementById('emb-min-sim')?.addEventListener('input', (e) => {
    const inp = e.target as HTMLInputElement;
    const out = document.getElementById('emb-min-sim-val');
    if (out) out.textContent = Number(inp.value).toFixed(2);
    if (draft) draft.embMinSimilarity = Number(inp.value);
  });

  document.querySelector('[data-action="fetch-ollama"]')?.addEventListener('click', () => {
    captureModelsFormInputs();
    const baseUrl = draft?.embBaseUrl.trim() || 'http://127.0.0.1:11434';
    void withBusy(
      'ollama',
      async () => {
        const res = await transport.call<{
          ok: boolean;
          models: { name: string; sizeMb?: number; looksLikeEmbedding: boolean }[];
          error?: string;
        }>('list_ollama_models', { baseUrl });
        if (res.ok) {
          ollamaModels = res.models;
          const embCount = res.models.filter((x) => x.looksLikeEmbedding).length;
          embTestMessage = {
            tone: 'ok',
            text: pick(
              `已读取 ${res.models.length} 个本机 Ollama 模型（其中 ${embCount} 个向量模型，可在输入框下拉选择）。`,
              `Loaded ${res.models.length} local Ollama model(s) (${embCount} embedding models available in the dropdown).`,
            ),
          };
        } else {
          embTestMessage = {
            tone: 'error',
            text: pick(
              `读取 Ollama 失败：${res.error ?? '请确认 ollama serve 已启动'}`,
              `Failed to query Ollama: ${res.error ? localizeBackendMessage(res.error) : 'ensure ollama serve is running'}`,
            ),
          };
        }
      },
      (err) => {
        embTestMessage = { tone: 'error', text: formatError(err) };
      },
    );
  });

  document.getElementById('embed-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    captureModelsFormInputs();
    if (!draft || !state) return;
    if (draft.embProvider !== 'none' && !form.reportValidity()) {
      return;
    }
    const d = draft;
    const globalCfg = getGlobalConfig(state);
    const apiKeyAction = resolveApiKeyAction({
      clearKey: d.embClearApiKey,
      newKey: d.embNewApiKey,
      hasSavedInlineKey: globalCfg.embedding.hasInlineApiKey,
      persistedOrigin: d.embPersistedOrigin,
      currentBaseUrl: d.embBaseUrl,
    });
    const embPayload: Record<string, unknown> =
      d.embProvider === 'none'
        ? { enabled: false, provider: 'none' }
        : {
            enabled: true,
            provider: d.embProvider,
            baseUrl: d.embBaseUrl.trim(),
            model: d.embModel.trim(),
            apiKeyEnv: d.embApiKeyEnv.trim(),
            apiKeyAction,
            ...(apiKeyAction === 'set' ? { apiKey: d.embNewApiKey.trim() } : {}),
            minSimilarity: d.embMinSimilarity,
            timeoutMs: d.embTimeoutMs,
            batchSize: d.embBatchSize,
          };

    void withBusy(
      'save-emb',
      async () => {
        await transport.call('save_config', { embedding: embPayload });
        await loadDashboardState(true);
        embTestMessage = {
          tone: 'ok',
          text: pick('V2 语义向量配置已保存并热重载生效。', 'V2 Embeddings configuration saved and hot-reloaded.'),
        };
        showToast(pick('向量配置已保存', 'Embeddings config saved'), 'ok');
      },
      (err) => {
        embTestMessage = { tone: 'error', text: formatError(err) };
      },
    );
  });

  document.querySelector('[data-action="test-embedding"]')?.addEventListener('click', () => {
    captureModelsFormInputs();
    if (!draft || !state) return;
    const d = draft;
    const globalCfg = getGlobalConfig(state);
    const apiKeyAction = resolveApiKeyAction({
      clearKey: d.embClearApiKey,
      newKey: d.embNewApiKey,
      hasSavedInlineKey: globalCfg.embedding.hasInlineApiKey,
      persistedOrigin: d.embPersistedOrigin,
      currentBaseUrl: d.embBaseUrl,
    });
    void withBusy(
      'test-emb',
      async () => {
        const res = await transport.call<{
          ok: boolean;
          latencyMs: number;
          dims?: number;
          model?: string;
          error?: string;
        }>('test_embedding', {
          provider: d.embProvider,
          baseUrl: d.embBaseUrl.trim(),
          model: d.embModel.trim(),
          apiKeyEnv: d.embApiKeyEnv.trim(),
          apiKeyAction,
          ...(apiKeyAction === 'set' ? { apiKey: d.embNewApiKey.trim() } : {}),
          minSimilarity: d.embMinSimilarity,
        });
        embTestMessage = res.ok
          ? {
              tone: 'ok',
              text: pick(
                `向量推理成功 (${res.latencyMs}ms) · ${res.model ?? d.embModel} 输出 ${res.dims} 维向量。`,
                `Embedding succeeded (${res.latencyMs}ms) · ${res.model ?? d.embModel} returned ${res.dims}-dim vector.`,
              ),
            }
          : {
              tone: 'error',
              text: pick(
                `向量测试失败 (${res.latencyMs}ms)：${res.error ?? '未知错误'}`,
                `Embedding test failed (${res.latencyMs}ms): ${localizeBackendMessage(res.error ?? 'Unknown error')}`,
              ),
            };
      },
      (err) => {
        embTestMessage = { tone: 'error', text: formatError(err) };
      },
    );
  });

  document.querySelectorAll<HTMLInputElement>('input[name="historyBackend"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      captureModelsFormInputs();
      if (draft) {
        draft.historyBackend = radio.value as ModelsDraft['historyBackend'];
        draftDirty = true;
        render();
      }
    });
  });

  document.querySelector('[data-action="save-general"]')?.addEventListener('click', () => {
    captureModelsFormInputs();
    if (!draft) return;
    const d = draft;
    void withBusy('save-general', async () => {
      await transport.call('save_config', {
        history: {
          backend: d.historyBackend,
          maxRevisionsPerNote: d.historyMaxRevisions,
          retentionDays: d.historyRetentionDays,
        },
        syncDshAgentsMd: d.syncDshAgentsMd,
      });
      await loadDashboardState(true);
      showToast(pick('版本快照与同步配置已保存', 'Snapshot & sync settings saved'), 'ok');
    }).catch((err) => showToast(formatError(err), 'error'));
  });

  document.querySelectorAll<HTMLInputElement>('input[name="uiLocale"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      const val = radio.value;
      if (val === 'auto' || val === 'zh-CN' || val === 'en') {
        switchUiLocale(val);
      }
    });
  });

  document.querySelectorAll<HTMLInputElement>('input[name="uiTheme"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      applyStandaloneColorScheme(radio.value as 'system' | 'light' | 'dark');
    });
  });

  // Recall lab
  document.getElementById('recall-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    captureRecallFormInputs();

    if (!recallForm.query.trim()) {
      showToast(pick('请输入测试查询语句', 'Enter a test query first'), 'error');
      return;
    }

    const reqSeq = ++recallRequestSeq;
    const targetVault = activeVaultId;
    void withBusy('recall', async () => {
      const res = await transport.call<RecallSimulationResponse>('simulate_recall', {
        query: recallForm.query,
        cwd: recallForm.cwd || undefined,
        domain: recallForm.domain || undefined,
        depth: recallForm.depth,
        asOf: recallForm.asOf || undefined,
        includeArchived: recallForm.includeArchived,
        includePrivate: recallForm.includePrivate,
        ...(targetVault !== 'global' ? { vaultId: targetVault } : {}),
      });
      if (reqSeq !== recallRequestSeq || targetVault !== activeVaultId) return;
      recallResult = res;
    }).catch((err) => showToast(formatError(err), 'error'));
  });

  // Note preview buttons (in Recall Lab & Archive)
  document.querySelectorAll<HTMLButtonElement>('[data-action="preview-note"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.target;
      if (!target) return;
      const previewSource = btn.dataset.previewSource;
      const recallPrivEl = document.getElementById('recall-private') as HTMLInputElement | null;
      const recallIncludePrivate = recallPrivEl ? recallPrivEl.checked : recallForm.includePrivate;
      const includePrivate =
        previewSource === 'recall'
          ? recallIncludePrivate
          : previewSource === 'archive'
            ? archiveIncludePrivate
            : activeTab === 'recall'
              ? recallIncludePrivate
              : archiveIncludePrivate;
      void transport
        .call<{ note: { title: string; relPath: string; body: string; meta: { status: string; domain: string } } }>(
          'preview_note',
          { target, includePrivate },
        )
        .then((res) => {
          openPreviewDialog(
            res.note.title,
            `${res.note.relPath} · ${res.note.meta.domain} · ${res.note.meta.status}`,
            res.note.body,
          );
        })
        .catch((err) => showToast(formatError(err), 'error'));
    });
  });

  // Archive controls
  document.getElementById('archive-private')?.addEventListener('change', (e) => {
    archiveIncludePrivate = (e.target as HTMLInputElement).checked;
    historyPage = 1;
    revisionDetailsCache.clear();
    selectedCommitDetail = null;
    void withBusy('archive', () => loadArchiveAndGit()).catch((err) =>
      showToast(formatError(err), 'error'),
    );
  });

  document.querySelector('[data-action="refresh-archive"]')?.addEventListener('click', () => {
    void withBusy('archive', () => loadArchiveAndGit()).catch((err) =>
      showToast(formatError(err), 'error'),
    );
  });

  document.querySelectorAll<HTMLButtonElement>('[data-action="restore-archive"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.target;
      const title = btn.dataset.title || target;
      if (!target) return;
      void (async () => {
        const ok = await openConfirmDialog({
          title: pick('还原归档记忆', 'Restore Archived Note'),
          body: pick(
            `将「${title}」移回活跃目录并恢复为 active 状态，同时清除失效时间与替代标记？`,
            `Move "${title}" back to active memory, set status to active, and clear valid_until / superseded_by markers?`,
          ),
          confirmLabel: pick('确认还原', 'Restore'),
        });
        if (!ok) return;
        await withBusy('archive', async () => {
          await transport.call('restore_archive', {
            target,
            includePrivate: archiveIncludePrivate,
          });
          await Promise.all([loadDashboardState(false), loadArchiveAndGit()]);
          showToast(pick(`已还原「${title}」`, `Restored "${title}"`), 'ok');
        });
      })().catch((err) => showToast(formatError(err), 'error'));
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-action="delete-archive"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.target;
      const title = btn.dataset.title || target;
      if (!target) return;
      void (async () => {
        const ok = await openConfirmDialog({
          title: pick('永久删除笔记', 'Permanently Delete Note'),
          body: pick(
            `确定要永久删除「${title}」(${target}) 吗？删除后仍可在下方本地快照历史中找回。`,
            `Permanently delete "${title}" (${target})? You can still recover it from the local snapshot history below.`,
          ),
          confirmLabel: pick('永久删除', 'Delete Permanently'),
          danger: true,
        });
        if (!ok) return;
        await withBusy('archive', async () => {
          await transport.call('delete_note', {
            target,
            includePrivate: archiveIncludePrivate,
          });
          await Promise.all([loadDashboardState(false), loadArchiveAndGit()]);
          showToast(pick(`已删除「${title}」`, `Deleted "${title}"`), 'ok');
        });
      })().catch((err) => showToast(formatError(err), 'error'));
    });
  });

  document.querySelector('[data-action="prune-history"]')?.addEventListener('click', () => {
    void withBusy('prune', async () => {
      const res = await transport.call<{
        deletedRevisions: number;
        deletedBlobs: number;
        remainingRevisions: number;
        remainingCompressedBytes: number;
      }>('prune_history');
      revisionDetailsCache.clear();
      await Promise.all([loadDashboardState(false), loadArchiveAndGit()]);
      showToast(
        pick(
          `已清理 ${res.deletedRevisions} 条旧快照与 ${res.deletedBlobs} 个孤儿块，当前剩余 ${res.remainingRevisions} 条 (${formatBytes(res.remainingCompressedBytes)})`,
          `Pruned ${res.deletedRevisions} old snapshot(s) and ${res.deletedBlobs} orphan blob(s); ${res.remainingRevisions} remaining (${formatBytes(res.remainingCompressedBytes)})`,
        ),
        'ok',
      );
    }).catch((err) => showToast(formatError(err), 'error'));
  });

  document.querySelector('[data-action="open-web-ui"]')?.addEventListener('click', () => {
    void withBusy('open-web', async () => {
      const canHostOpen = rawTransport.canOpenLink();
      const lang = getUiLocale();
      const res = await transport.call<{ url: string; opened: boolean }>('open_web_ui', {
        tab: activeTab,
        lang,
        openBrowser: !canHostOpen,
      });
      let actuallyOpened = Boolean(res.opened);
      if (canHostOpen) {
        const hostOpened = await rawTransport.openLink(res.url).catch(() => false);
        if (hostOpened) {
          actuallyOpened = true;
        } else {
          const fallback = await transport.call<{ url: string; opened: boolean }>('open_web_ui', {
            tab: activeTab,
            lang,
            openBrowser: true,
          });
          actuallyOpened = Boolean(fallback.opened);
        }
      }
      showToast(
        actuallyOpened
          ? pick(`已在浏览器打开网页面板：${res.url}`, `Opened Web UI in browser: ${res.url}`)
          : pick(
              `未能自动拉起浏览器，请手动打开：${res.url}`,
              `Could not launch browser automatically — open manually: ${res.url}`,
            ),
        actuallyOpened ? 'ok' : 'info',
      );
    }).catch((err) => showToast(formatError(err), 'error'));
  });

  // Snapshot history search & action filter (IME-safe Enter + partial DOM refresh to keep input focus)
  const historyFilterForm = document.getElementById('history-filter-form') as HTMLFormElement | null;
  const historySearchInput = document.getElementById('history-search-input') as HTMLInputElement | null;
  const historyActionSelect = document.getElementById('history-action-filter') as HTMLSelectElement | null;
  const historyClearBtn = document.getElementById('history-clear-filter') as HTMLButtonElement | null;

  const syncClearFilterBtn = () => {
    if (historyClearBtn) {
      historyClearBtn.hidden = !historySearchQuery.trim() && historyActionFilter === 'all';
    }
  };

  const triggerHistoryFilterFetch = (immediate = false) => {
    syncClearFilterBtn();
    if (historySearchTimer !== undefined) {
      window.clearTimeout(historySearchTimer);
      historySearchTimer = undefined;
    }
    const run = () => {
      void loadHistoryPage({ resetPage: true, partialDom: true }).catch((err) =>
        showToast(formatError(err), 'error'),
      );
    };
    if (immediate) {
      run();
    } else {
      historySearchTimer = window.setTimeout(run, 220);
    }
  };

  historyFilterForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    historySearchQuery = historySearchInput?.value ?? '';
    triggerHistoryFilterFetch(true);
  });

  historySearchInput?.addEventListener('compositionstart', () => {
    isComposingHistorySearch = true;
  });

  historySearchInput?.addEventListener('compositionend', () => {
    isComposingHistorySearch = false;
    historySearchQuery = historySearchInput.value;
    triggerHistoryFilterFetch(false);
  });

  historySearchInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.isComposing || e.keyCode === 229) {
        return;
      }
      historySearchQuery = historySearchInput.value;
      triggerHistoryFilterFetch(true);
    }
  });

  historySearchInput?.addEventListener('input', () => {
    historySearchQuery = historySearchInput.value;
    if (!isComposingHistorySearch) {
      triggerHistoryFilterFetch(false);
    }
  });

  historyActionSelect?.addEventListener('change', () => {
    historyActionFilter = historyActionSelect.value || 'all';
    triggerHistoryFilterFetch(true);
  });

  historyClearBtn?.addEventListener('click', () => {
    historySearchQuery = '';
    historyActionFilter = 'all';
    if (historySearchInput) historySearchInput.value = '';
    if (historyActionSelect) historyActionSelect.value = 'all';
    triggerHistoryFilterFetch(true);
    historySearchInput?.focus();
  });

  bindHistoryListRegionEvents(document.getElementById('history-list-region') ?? document);

  document.querySelectorAll<HTMLButtonElement>('[data-action="select-commit"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const hash = btn.dataset.hash;
      if (!hash) return;
      selectedCommitHash = hash;
      const reqSeq = ++commitDetailRequestSeq;
      const targetVault = activeVaultId;
      const includePriv = archiveIncludePrivate;
      void withBusy('git-detail', async () => {
        const detail = await transport.call<GitCommitDetailView>('git_commit_detail', {
          hash,
          includePrivate: includePriv,
          ...(targetVault !== 'global' ? { vaultId: targetVault } : {}),
        });
        if (reqSeq !== commitDetailRequestSeq || targetVault !== activeVaultId || includePriv !== archiveIncludePrivate) {
          return;
        }
        selectedCommitDetail = detail;
      }).catch((err) => showToast(formatError(err), 'error'));
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-action="git-restore-file"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const hash = btn.dataset.hash;
      const relPath = btn.dataset.path;
      if (!hash || !relPath) return;
      void (async () => {
        const ok = await openConfirmDialog({
          title: pick('从历史快照恢复文件', 'Restore File from Git Snapshot'),
          body: pick(
            `将 ${relPath} 恢复为提交 ${hash.slice(0, 7)} 时的内容？恢复后会自动重建索引并提交一条新的恢复快照。`,
            `Restore ${relPath} to commit ${hash.slice(0, 7)}? The index will rebuild automatically and a new recovery snapshot will be recorded.`,
          ),
          confirmLabel: pick('确认恢复', 'Restore'),
        });
        if (!ok) return;
        await withBusy('archive', async () => {
          await transport.call('git_restore_file', {
            hash,
            relPath,
            includePrivate: archiveIncludePrivate,
          });
          await Promise.all([loadDashboardState(false), loadArchiveAndGit()]);
          showToast(pick(`已恢复 ${relPath}`, `Restored ${relPath}`), 'ok');
        });
      })().catch((err) => showToast(formatError(err), 'error'));
    });
  });
}

async function boot(): Promise<void> {
  initUiLocale();
  const bootEl = document.getElementById('boot-state');
  if (bootEl) {
    bootEl.textContent = pick(
      '正在连接 Obsidiary 本地记忆引擎...',
      'Connecting to local Obsidiary memory engine...',
    );
  }
  wireDialogFallbacks();
  wireValidationSync();

  // Honor ?tab=overview|models|recall|archive and ?vault=<slug> deep links (e.g. from MCP App Web UI launcher)
  try {
    const sp = new URLSearchParams(window.location.search);
    const tabParam = sp.get('tab');
    if (tabParam === 'overview' || tabParam === 'models' || tabParam === 'recall' || tabParam === 'archive') {
      activeTab = tabParam;
    }
    const vaultParam = sp.get('vault')?.trim();
    if (vaultParam && vaultParam.toLowerCase() !== 'global') {
      activeVaultId = vaultParam;
    }
  } catch {
    // ignore malformed query string
  }

  // Listen for cross-tab color-scheme and locale updates in standalone browser mode
  if (transport.mode === 'web-http') {
    window.addEventListener('storage', (e) => {
      if (e.key === 'obsidiary-color-scheme') {
        const next = e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : 'system';
        applyStandaloneColorScheme(next, false);
        if (activeTab === 'models') {
          render();
        }
      } else if (e.key === LOCALE_STORAGE_KEY) {
        switchUiLocale(readStoredLocalePreference(), { persist: false, quiet: true });
      }
    });
  }

  transport.onInitialState((payload) => {
    if (payload && typeof payload === 'object' && 'config' in payload && 'doctor' in payload) {
      const incoming = payload as DashboardState;
      const incomingVaultId = incoming.activeVaultId ?? 'global';
      // Guard subsequent tool results if user already switched vaults or has unsaved draft edits
      if (initialStateReceived && (draftDirty || activeVaultId !== incomingVaultId)) {
        return;
      }
      initialStateReceived = true;
      state = incoming;
      activeVaultId = incomingVaultId;
      if (!onboardingVaultPath && !incoming.activeWorkspaceVault) {
        onboardingVaultPath = incoming.vaultInitialized
          ? incoming.config.vaultPath
          : incoming.defaultVaultPath;
      }
      if (!agentSelectionInitialized && Array.isArray(incoming.agents)) {
        selectedAgentTargets = new Set(
          incoming.agents.filter((a) => a.detected || a.installed).map((a) => a.target),
        );
        agentSelectionInitialized = true;
      }
      if (incoming.activeWorkspaceVault) {
        recallForm.cwd = incoming.activeWorkspaceVault.workspacePath;
      } else if (!recallForm.cwd && incoming.config.vaultPath) {
        recallForm.cwd = incoming.config.vaultPath.replace(/\/vault$/i, '');
      }
      if (!draft || !draftDirty) {
        syncDraftFromState(incoming);
      }
      const initialTab = (payload as { initialTab?: unknown }).initialTab;
      if (
        initialTab === 'overview' ||
        initialTab === 'models' ||
        initialTab === 'recall' ||
        initialTab === 'archive'
      ) {
        activeTab = initialTab;
      }
      render();
      if (activeTab === 'archive' && !archiveLoaded) {
        void withBusy('archive', () => loadArchiveAndGit()).catch(() => undefined);
      }
    }
  });

  try {
    await transport.connect();
    if (!initialStateReceived || activeVaultId !== (state?.activeVaultId ?? 'global')) {
      try {
        await loadDashboardState(true);
      } catch (vaultErr) {
        if (activeVaultId !== 'global') {
          activeVaultId = 'global';
          await loadDashboardState(true);
        } else {
          throw vaultErr;
        }
      }
    }
    if (activeTab === 'archive' && !archiveLoaded) {
      await loadArchiveAndGit();
    }
    render();
  } catch (err) {
    const root = document.getElementById('app');
    if (root) {
      root.innerHTML = `<div class="boot-state">${pick('连接 Obsidiary 控制面失败：', 'Failed to connect to Obsidiary Control Plane: ')}${esc(formatError(err))}</div>`;
    }
  }
}

void boot();
