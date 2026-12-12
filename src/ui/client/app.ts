import { createControlPlaneTransport } from './transport.js';
import type {
  ArchiveItemView,
  DashboardState,
  GitCommitDetailView,
  GitHistoryView,
  HistoryRevisionDetailView,
  HistoryRevisionView,
  HistoryStatsView,
  RecallSimulationResponse,
  WorkspaceVaultSummaryView,
} from './types.js';

type NavTab = 'overview' | 'models' | 'recall' | 'archive';

interface PresetOption {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  fastModel?: string;
  consolidationModel?: string;
  apiKeyEnv?: string;
}

const LLM_PRESETS: PresetOption[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek 官方 API',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    fastModel: 'deepseek-chat',
    consolidationModel: 'deepseek-reasoner',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  },
  {
    id: 'openai',
    label: 'OpenAI 官方 API',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    fastModel: 'gpt-4o-mini',
    consolidationModel: 'gpt-4.1',
    apiKeyEnv: 'OPENAI_API_KEY',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-2.5-flash',
    apiKeyEnv: 'OPENROUTER_API_KEY',
  },
  {
    id: 'ollama',
    label: '本地 Ollama（零密钥）',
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
let isComposingHistorySearch = false;
let expandedRevisionIds = new Set<number>();
let checkedRevisionIds = new Set<number>();
let revisionDetailsCache = new Map<number, HistoryRevisionDetailView>();
let loadingRevisionIds = new Set<number>();
let gitHistory: GitHistoryView | null = null;
let selectedCommitHash = '';
let selectedCommitDetail: GitCommitDetailView | null = null;
let ollamaModels: { name: string; sizeMb?: number; looksLikeEmbedding: boolean }[] = [];
let busyKeys = new Set<string>();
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
  if (!iso) return '无';
  return iso.replace('T', ' ').slice(0, 16);
}

function syncDraftFromState(s: DashboardState): void {
  const c = s.config;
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
  const labels: Record<string, string> = {
    create: '新建',
    update: '更新',
    append: '追加',
    patch: 'Dream 修补',
    merge_winner: '合并保留',
    merge_loser: '合并移除',
    supersede: '双时态替代',
    archive: '归档',
    delete: '永久删除',
    restore: '归档还原',
    history_restore: '历史恢复',
    link: '图谱连边',
    log: '每日流水',
  };
  return labels[action] ?? action;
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
  if (mode === 'host-tier2') return '宿主 Tier 2';
  if (mode === 'inherit') return '复用全局 Dream';
  return '纯本地 L1';
}

function formatWsEmbedLabel(mode: 'local-only' | 'inherit' | 'off'): string {
  if (mode === 'inherit') return '复用全局向量';
  if (mode === 'off') return '向量已关闭';
  return '仅本地词法';
}

function formatWsCompactSummary(
  v: Pick<WorkspaceVaultSummaryView, 'engineMode' | 'dreamMode' | 'embeddingMode'>,
): string {
  const dm = resolveWsDreamMode(v);
  const em = resolveWsEmbedMode(v);
  if (dm === 'local-only' && em === 'local-only') return '纯本地';
  if (dm === 'inherit' && em === 'inherit') return '复用全局';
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

function applyStandaloneColorScheme(choice: 'system' | 'light' | 'dark'): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (meta) {
    meta.setAttribute('content', choice === 'system' ? 'light dark' : choice);
  }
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

async function withBusy<T>(key: string, fn: () => Promise<T>): Promise<T> {
  busyKeys.add(key);
  render();
  try {
    return await fn();
  } finally {
    busyKeys.delete(key);
    render();
  }
}

async function loadDashboardState(resetDraft = false): Promise<void> {
  let data: DashboardState;
  try {
    data = await transport.call<DashboardState>('get_dashboard_state');
  } catch (err) {
    if (activeVaultId !== 'global') {
      activeVaultId = 'global';
      data = await transport.call<DashboardState>('get_dashboard_state');
    } else {
      throw err;
    }
  }
  state = data;
  if (data.activeVaultId) {
    activeVaultId = data.activeVaultId;
  }
  if (!onboardingVaultPath) {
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
      includePrivate: archiveIncludePrivate,
    });

  let sqliteHist = await fetchPage(historyPage);
  if (reqSeq !== historyRequestSeq) return;

  let totalMatched =
    typeof sqliteHist.totalMatched === 'number'
      ? sqliteHist.totalMatched
      : sqliteHist.revisions.length;
  const maxPage = Math.max(1, Math.ceil(totalMatched / HISTORY_PAGE_SIZE));
  if (historyPage > maxPage) {
    historyPage = maxPage;
    sqliteHist = await fetchPage(historyPage);
    if (reqSeq !== historyRequestSeq) return;
    totalMatched =
      typeof sqliteHist.totalMatched === 'number'
        ? sqliteHist.totalMatched
        : sqliteHist.revisions.length;
  }

  historyStats = sqliteHist.stats;
  historyTotalMatched = totalMatched;
  historyRevisions = sqliteHist.revisions;
  const visibleIds = new Set(historyRevisions.map((r) => r.id));
  checkedRevisionIds = new Set([...checkedRevisionIds].filter((id) => visibleIds.has(id)));
  expandedRevisionIds = new Set([...expandedRevisionIds].filter((id) => visibleIds.has(id)));
  for (const cachedId of [...revisionDetailsCache.keys()]) {
    if (!visibleIds.has(cachedId)) {
      revisionDetailsCache.delete(cachedId);
    }
  }
  const missingExpanded = [...expandedRevisionIds].filter((id) => !revisionDetailsCache.has(id));
  if (missingExpanded.length > 0) {
    await Promise.all(
      missingExpanded.map(async (id) => {
        try {
          const detail = await transport.call<HistoryRevisionDetailView>('history_detail', {
            id,
            includePrivate: archiveIncludePrivate,
          });
          revisionDetailsCache.set(id, detail);
        } catch {
          expandedRevisionIds.delete(id);
        }
      }),
    );
    if (reqSeq !== historyRequestSeq) return;
  }

  if (options?.partialDom) {
    updateHistoryListRegionDom();
  }
}

async function loadArchiveAndGit(): Promise<void> {
  const [arch, , gitHist] = await Promise.all([
    transport.call<{ items: ArchiveItemView[] }>('list_archive', {
      includePrivate: archiveIncludePrivate,
    }),
    loadHistoryPage({ partialDom: false }),
    transport.call<GitHistoryView>('list_git_history', { limit: 20 }),
  ]);
  archiveItems = arch.items;
  archiveLoaded = true;

  gitHistory = gitHist;
  if (
    gitHist.isGitRepo &&
    gitHist.commits.length > 0 &&
    (!selectedCommitHash || !gitHist.commits.some((c) => c.hash === selectedCommitHash))
  ) {
    selectedCommitHash = gitHist.commits[0]!.hash;
    selectedCommitDetail = await transport.call<GitCommitDetailView>('git_commit_detail', {
      hash: selectedCommitHash,
    });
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
      ? 'Tier 1 独立 API'
      : s.config.dream.activeTier === 'tier2_host_subagent'
        ? `Tier 2 (${s.config.dream.preferredHostSubagentModel})`
        : 'Tier 3 手动';

  const onboardingSection = !s.vaultInitialized
    ? `
    <section class="section-block">
      <div class="section-head">
        <div>
          <h2>欢迎使用 Obsidiary — 首次初始化 Obsidian 记忆库</h2>
          <p class="section-desc">尚未检测到已初始化的 Vault。请确认本地记忆库存放目录（跨平台默认推荐 <span class="mono">${esc(s.defaultVaultPath)}</span>），初始化后即可在 Obsidian 中打开并在下方一键接入本机 AI 客户端。</p>
        </div>
      </div>
      <div class="form-grid" style="margin-bottom: 0.85rem;">
        <div class="field field-full">
          <label for="onboard-vault-path">本地 Vault 目录路径</label>
          <input type="text" id="onboard-vault-path" value="${esc(onboardingVaultPath || s.defaultVaultPath)}" placeholder="${esc(s.defaultVaultPath)}">
        </div>
      </div>
      <div class="action-row">
        <button type="button" class="btn btn-primary" data-action="op-init-vault" ${busyKeys.has('op-init') ? 'disabled' : ''}>
          ${busyKeys.has('op-init') ? '正在初始化...' : '初始化 Vault 并保存为默认目录'}
        </button>
      </div>
    </section>
  `
    : '';

  const installedCount = s.agents.filter((a) => a.installed).length;
  const detectedCount = s.agents.filter((a) => a.detected).length;

  const activeWs = s.activeWorkspaceVault;
  const overviewHeading = activeWs
    ? `运行概览 · 专属库 @${activeWs.slug}`
    : '运行概览与运维';
  const overviewSub = activeWs
    ? `绑定工作区 <span class="mono">${esc(activeWs.workspacePath)}</span> · 专属库目录 <span class="mono">${esc(d.vaultPath)}</span> · Dream: ${formatWsDreamLabel(resolveWsDreamMode(activeWs))} · 向量: ${formatWsEmbedLabel(resolveWsEmbedMode(activeWs))}${activeWs.strictLock ? ' · 严格锁定' : ''}`
    : `Vault 目录 <span class="mono">${esc(d.vaultPath)}</span> · 配置文件 <span class="mono">${esc(d.configPath)}</span>`;

  return `
    ${onboardingSection}
    <section class="section-block">
      <div class="section-head">
        <div>
          <h1>${esc(overviewHeading)}</h1>
          <p class="section-desc">${overviewSub}</p>
        </div>
        <button type="button" class="btn" data-action="refresh-all" ${busyKeys.has('refresh') ? 'disabled' : ''}>
          ${busyKeys.has('refresh') ? '刷新中...' : '重新自检'}
        </button>
      </div>

      <div class="metrics-grid">
        <div class="metric-cell">
          <div class="metric-label">记忆与图谱</div>
          <div class="metric-value">${stats ? `${stats.activeNotes} 篇活跃` : '未初始化'}</div>
          <div class="metric-sub">${stats ? `${stats.totalEdges} 条边 · ${s.archivedCount} 篇归档` : ''}</div>
        </div>
        <div class="metric-cell">
          <div class="metric-label">V2 语义向量</div>
          <div class="metric-value">${
            s.config.embedding.enabled
              ? emb
                ? `${emb.upToDateNotes}/${emb.eligibleNotes}`
                : '已启用'
              : '未启用'
          }</div>
          <div class="metric-sub">${
            s.config.embedding.enabled
              ? `${esc(s.config.embedding.model)}${emb?.dims ? ` (${emb.dims}d)` : ''}`
              : '仅词法 + PPR'
          }</div>
        </div>
        <div class="metric-cell">
          <div class="metric-label">Auto-Dream 路由</div>
          <div class="metric-value">${esc(tierLabel)}</div>
          <div class="metric-sub">${gate.eligible ? '满足门控待整理' : `待办 L2: ${s.pendingDream ? s.pendingDream.workItemsCount : 0} 项`}</div>
        </div>
        <div class="metric-cell">
          <div class="metric-label">健康自检</div>
          <div class="metric-value ${d.ok ? 'status-ok' : 'status-warn'}">${passCount}/${d.checks.length} 通过</div>
          <div class="metric-sub">已接入 ${installedCount} 个客户端 · 热记忆 ${hot.lines}/${hot.maxLines} 行</div>
        </div>
      </div>

      <div class="action-row" style="margin-top: 0.9rem;">
        <button type="button" class="btn btn-primary" data-action="op-embed" ${busyKeys.has('op-embed') || !s.vaultInitialized ? 'disabled' : ''}>
          ${busyKeys.has('op-embed') ? '正在补齐向量...' : '差量补齐向量'}
        </button>
        <button type="button" class="btn" data-action="op-reindex" ${busyKeys.has('op-reindex') || !s.vaultInitialized ? 'disabled' : ''}>
          ${busyKeys.has('op-reindex') ? '重建中...' : '全量重建索引'}
        </button>
        <button type="button" class="btn" data-action="op-dream" ${busyKeys.has('op-dream') || !s.vaultInitialized ? 'disabled' : ''}>
          ${busyKeys.has('op-dream') ? 'Dream 整理中...' : '立即执行 Dream 整理'}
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
          <h2>本机 AI 客户端生态接入（自动探测 ${detectedCount}/${s.agents.length}）</h2>
          <p class="section-desc">通过统一内核与薄能力适配层平等接入 Antigravity、DeepSeek Harness、Claude Code、Claude Desktop 与 OpenAI Codex CLI。勾选所需客户端一键安装或同步，修改前自动创建 .bak 备份。</p>
        </div>
        <div class="action-row">
          <button type="button" class="btn btn-sm" data-action="op-scan-agents" ${busyKeys.has('op-scan') ? 'disabled' : ''}>
            ${busyKeys.has('op-scan') ? '扫描中...' : '重新扫描'}
          </button>
          <button type="button" class="btn btn-sm btn-primary" data-action="op-connect" ${busyKeys.has('op-connect') || !s.vaultInitialized || selectedAgentTargets.size === 0 ? 'disabled' : ''}>
            ${busyKeys.has('op-connect') ? '接入中...' : !s.vaultInitialized ? '请先初始化 Vault' : `接入 / 同步所选 (${selectedAgentTargets.size})`}
          </button>
        </div>
      </div>

      <div class="table-wrapper" tabindex="0" role="region" aria-label="本机 AI 客户端接入列表">
        <table class="responsive-table">
          <thead>
            <tr>
              <th>客户端</th>
              <th>状态</th>
              <th>支持能力</th>
              <th>操作</th>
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
                  <div class="row-meta">${esc(a.detail)}</div>
                </th>
                <td data-label="状态" class="status-cell ${a.installed ? 'status-ok' : a.detected ? 'status-warn' : ''}">
                  ${a.installed ? '已接入' : a.detected ? '已探测' : '未安装'}
                </td>
                <td data-label="支持能力" class="mono">${esc(a.capabilities.join(' · '))}</td>
                <td data-label="操作">
                  ${
                    a.installed
                      ? `<button type="button" class="btn btn-sm btn-danger" data-action="op-disconnect-agent" data-target="${esc(a.target)}" data-label="${esc(a.label)}" ${busyKeys.has('op-connect') ? 'disabled' : ''}>卸载</button>`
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
          <h2>热记忆水位与稳定前缀</h2>
          <p class="section-desc">SessionStart 注入前会自动剥离时间戳以维持 KV-Cache 前缀稳定，估算约 ${hot.estimatedTokens} tokens。</p>
        </div>
      </div>

      <div class="meter-row">
        <div class="meter-item">
          <div class="meter-label-row">
            <span>行数配额</span>
            <span class="mono">${hot.lines} / ${hot.maxLines} 行</span>
          </div>
          <progress max="${hot.maxLines}" value="${Math.min(hot.lines, hot.maxLines)}"></progress>
        </div>
        <div class="meter-item">
          <div class="meter-label-row">
            <span>字节体积</span>
            <span class="mono">${formatBytes(hot.bytes)} / ${formatBytes(hot.maxBytes)}</span>
          </div>
          <progress max="${hot.maxBytes}" value="${Math.min(hot.bytes, hot.maxBytes)}"></progress>
        </div>
      </div>

      <details>
        <summary>预览实际注入给 Agent 的 MEMORY.md 稳定正文</summary>
        <div class="details-body">
          <pre class="code-view">${esc(hot.stableContent)}</pre>
        </div>
      </details>
    </section>

    <section class="section-block">
      <div class="section-head">
        <div>
          <h2>Auto-Dream 2.1 四道门控状态</h2>
          <p class="section-desc">${esc(gate.reason)}</p>
        </div>
      </div>
      <div class="table-wrapper" tabindex="0" role="region" aria-label="Auto-Dream 门控详情">
        <table class="responsive-table">
          <thead>
            <tr>
              <th>门控维度</th>
              <th>当前状态</th>
              <th>配置阈值</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th>时间门控</th>
              <td data-label="当前状态" class="mono">${gate.hoursSinceLastDream !== undefined ? `已过 ${gate.hoursSinceLastDream} 小时（上次 ${formatShortDate(gate.lastDreamAt)}）` : '尚未运行过 Dream'}</td>
              <td data-label="配置阈值" class="mono">${gate.minHours} 小时</td>
            </tr>
            <tr>
              <th>增量信号门控</th>
              <td data-label="当前状态" class="mono">变更 ${gate.changedNotesSinceLastDream} 篇 · 待整理流水 ${gate.pendingDailyCount} 篇</td>
              <td data-label="配置阈值" class="mono">≥ ${gate.minChangedNotes} 篇 或 ≥ ${gate.minPendingDaily} 篇流水</td>
            </tr>
            <tr>
              <th>写静默与锁状态</th>
              <td data-label="当前状态" class="mono">${gate.lockHolderPid ? `运行中 (PID ${gate.lockHolderPid})` : '空闲'}${gate.secondsSinceLastWrite !== undefined ? ` · 距上次写入 ${gate.secondsSinceLastWrite}s` : ''}</td>
              <td data-label="配置阈值" class="mono">冷却 ${s.config.dream.quiescenceSeconds}s · 节流 ${gate.scanThrottleMinutes}m</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="section-block">
      <div class="section-head">
        <div>
          <h2>系统自检清单（Doctor）</h2>
        </div>
      </div>
      <div class="table-wrapper" tabindex="0" role="region" aria-label="系统自检清单">
        <table class="responsive-table">
          <thead>
            <tr>
              <th>组件</th>
              <th>状态</th>
              <th>诊断详情</th>
            </tr>
          </thead>
          <tbody>
            ${d.checks
              .map(
                (c) => `
              <tr>
                <th>${esc(c.name)}</th>
                <td data-label="状态" class="status-cell ${c.ok ? 'status-ok' : 'status-bad'}">${c.ok ? '正常' : '需关注'}</td>
                <td data-label="诊断详情" class="mono">${esc(c.detail)}</td>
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
  const cfg = s.config;
  const storedTheme = getStoredColorScheme();

  const llmKeyStatus = cfg.dream.llm.hasInlineApiKey
    ? `已本机保存密钥 (${cfg.dream.llm.inlineApiKeyMasked})，留空即保持不变`
    : cfg.dream.llm.apiKeyEnv
      ? `已绑定环境变量 ${cfg.dream.llm.apiKeyEnv}（${cfg.dream.llm.envKeyPresent ? '当前进程已检测到值' : '当前未检测到环境变量值'}）`
      : '尚未配置密钥（本地 Ollama 无需密钥）';

  const embKeyStatus = cfg.embedding.hasInlineApiKey
    ? `已本机保存密钥 (${cfg.embedding.inlineApiKeyMasked})，留空即保持不变`
    : cfg.embedding.apiKeyEnv
      ? `已绑定环境变量 ${cfg.embedding.apiKeyEnv}（${cfg.embedding.envKeyPresent ? '当前进程已检测到值' : '当前未检测到环境变量值'}）`
      : '尚未配置密钥';

  const wsVault = s.activeWorkspaceVault;
  const wsDreamMode = wsVault ? resolveWsDreamMode(wsVault) : 'inherit';
  const wsEmbedMode = wsVault ? resolveWsEmbedMode(wsVault) : 'inherit';
  const wsStrategySection = wsVault
    ? `
    <section class="section-block">
      <div class="section-head">
        <div>
          <h1>专属库策略：@${esc(wsVault.slug)}</h1>
          <p class="section-desc">绑定工作区 <span class="mono">${esc(wsVault.workspacePath)}</span> · 复用下方全局凭据与端点，默认跟随全局，可按需独立切换本库的 Auto-Dream 与 V2 语义向量档位。</p>
        </div>
      </div>

      <form id="ws-vault-policy-form">
        <fieldset class="dialog-fieldset" style="margin-bottom: 0.8rem;">
          <legend>Auto-Dream 2.1 整理策略</legend>
          <div class="radio-stack">
            <label class="radio-option">
              <input type="radio" name="wsDreamMode" value="inherit" ${wsDreamMode === 'inherit' ? 'checked' : ''}>
              <span><strong>跟随全局 Auto-Dream（inherit，默认）</strong>：直接复用下方全局 Auto-Dream 路由（若全局已配 Tier 1 独立模型即跑 Tier 1，否则按全局 Tier 2 / Tier 3 走）。</span>
            </label>
            <label class="radio-option">
              <input type="radio" name="wsDreamMode" value="host-tier2" ${wsDreamMode === 'host-tier2' ? 'checked' : ''}>
              <span><strong>宿主子代理（host-tier2）</strong>：屏蔽第三方云端 Tier 1 API，启用当前工作区宿主客户端子代理（Antigravity <code>flash_lite</code> / Claude Code <code>haiku</code>）静默执行 L2 去重连边。</span>
            </label>
            <label class="radio-option">
              <input type="radio" name="wsDreamMode" value="local-only" ${wsDreamMode === 'local-only' ? 'checked' : ''}>
              <span><strong>纯本地仅 L1（local-only）</strong>：高隐私零外发，仅做本机机械索引与归档维护（若全局 Tier 1 为本机 localhost 离线模型则自动复用），不调云端 API 也不派生宿主子代理。</span>
            </label>
          </div>
        </fieldset>

        <fieldset class="dialog-fieldset" style="margin-bottom: 0.85rem;">
          <legend>V2 语义向量策略</legend>
          <div class="radio-stack">
            <label class="radio-option">
              <input type="radio" name="wsEmbeddingMode" value="inherit" ${wsEmbedMode === 'inherit' ? 'checked' : ''}>
              <span><strong>跟随全局语义向量（inherit，默认）</strong>：直接复用下方全局向量端点（Cloudflare / OpenAI / Ollama），自动差量补齐并参与混合语义检索与 Dream 查重。</span>
            </label>
            <label class="radio-option">
              <input type="radio" name="wsEmbeddingMode" value="local-only" ${wsEmbedMode === 'local-only' ? 'checked' : ''}>
              <span><strong>仅本地词法 + PPR（local-only）</strong>：高隐私零外发，屏蔽云端向量端点（仅本机 localhost Ollama 自动复用），工作区内预召回亦不向云端发送提问文本。</span>
            </label>
            <label class="radio-option">
              <input type="radio" name="wsEmbeddingMode" value="off" ${wsEmbedMode === 'off' ? 'checked' : ''}>
              <span><strong>关闭语义向量（off）</strong>：强制关闭本库向量索引（即使本机运行 Ollama 也不建向量），纯词法 + Trigram + PPR。</span>
            </label>
          </div>
        </fieldset>

        <div class="check-row" style="margin-bottom: 0.9rem;">
          <label class="check-label">
            <input type="checkbox" id="ws-policy-strict-lock" ${wsVault.strictLock ? 'checked' : ''}>
            <span><strong>严格锁死本工作区（strictLock）</strong>：开启后即使在外部会话主动点名（cross_workspace）也被硬拒绝，物理上仅允许在本工作区内访问。</span>
          </label>
        </div>

        <div class="action-row">
          <button type="submit" class="btn btn-primary" ${busyKeys.has('ws-policy') ? 'disabled' : ''}>
            ${busyKeys.has('ws-policy') ? '保存中...' : '保存本专属库策略'}
          </button>
          <button type="button" class="btn" data-action="switch-global-vault">切回全局公共库</button>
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
          <h1>${wsVault ? '全局共享模型与密钥（供全局库与 inherit 专属库复用）' : 'Auto-Dream 2.1 模型与密钥'}</h1>
          <p class="section-desc">所有密钥仅写入本机 <span class="mono">${esc(cfg.configPath)}</span>，绝不进入 Obsidian Vault 或大模型对话上下文。</p>
        </div>
      </div>

      <form id="dream-form" novalidate>
        <div class="field" style="margin-bottom: 1rem;">
          <label>L2 语义整理执行层级</label>
          <div class="segmented" role="radiogroup" aria-label="Auto-Dream 路由模式">
            <input type="radio" id="mode-tier1" name="dreamMode" value="tier1" ${m.dreamMode === 'tier1' ? 'checked' : ''}>
            <label for="mode-tier1">Tier 1 独立 API</label>
            <input type="radio" id="mode-tier2" name="dreamMode" value="tier2" ${m.dreamMode === 'tier2' ? 'checked' : ''}>
            <label for="mode-tier2">Tier 2 宿主子代理</label>
            <input type="radio" id="mode-tier3" name="dreamMode" value="tier3" ${m.dreamMode === 'tier3' ? 'checked' : ''}>
            <label for="mode-tier3">Tier 3 仅 L1</label>
          </div>
        </div>

        ${
          m.dreamMode === 'tier1'
            ? `
          <div class="form-grid">
            <div class="field field-full">
              <label for="llm-preset">快速填充常用厂商预设</label>
              <select id="llm-preset">
                <option value="">选择厂商预设以自动填充 Base URL 与建议模型...</option>
                ${LLM_PRESETS.map((p) => `<option value="${esc(p.id)}">${esc(p.label)} (${esc(p.baseUrl)})</option>`).join('')}
              </select>
            </div>

            <div class="field">
              <label for="llm-base-url">OpenAI 兼容 Base URL</label>
              <input type="url" id="llm-base-url" required placeholder="https://api.deepseek.com/v1" value="${esc(m.llmBaseUrl)}" data-error="llm-base-url-err">
              <div id="llm-base-url-err" class="error-msg">请输入合法的 http:// 或 https:// 接口地址。</div>
            </div>

            <div class="field">
              <label for="llm-model">默认模型名</label>
              <input type="text" id="llm-model" required placeholder="deepseek-chat" value="${esc(m.llmModel)}" data-error="llm-model-err">
              <div id="llm-model-err" class="error-msg">模型名称不能为空。</div>
            </div>

            <div class="field">
              <label for="llm-api-key">直存 API Key（可选，留空保持现有密钥）</label>
              <span class="field-hint">${esc(llmKeyStatus)}</span>
              <div class="input-inline">
                <input type="${m.llmShowKey ? 'text' : 'password'}" id="llm-api-key" autocomplete="off" placeholder="${cfg.dream.llm.hasInlineApiKey ? '输入新密钥以替换，留空则保留原密钥' : 'sk-...'}" value="${esc(m.llmNewApiKey)}">
                <button type="button" class="btn btn-sm" data-action="toggle-llm-key">${m.llmShowKey ? '隐藏' : '显示'}</button>
              </div>
              ${
                cfg.dream.llm.hasInlineApiKey
                  ? `<label class="check-label" style="margin-top:0.25rem;"><input type="checkbox" id="llm-clear-key" ${m.llmClearApiKey ? 'checked' : ''}><span>保存时清空已直存的 API Key</span></label>`
                  : ''
              }
            </div>

            <div class="field">
              <label for="llm-api-key-env">或绑定环境变量名（优先于直存 Key）</label>
              <span class="field-hint">例如 DEEPSEEK_API_KEY / OPENAI_API_KEY</span>
              <input type="text" id="llm-api-key-env" autocomplete="off" placeholder="DEEPSEEK_API_KEY" value="${esc(m.llmApiKeyEnv)}">
            </div>
          </div>
        `
            : m.dreamMode === 'tier2'
              ? `
          <div class="form-grid">
            <div class="field">
              <label for="host-subagent-model">宿主后台子代理模型档位（Tier 2 兜底）</label>
              <span class="field-hint">不配置外部 API 时，在支持原生后台子代理的宿主（Antigravity / Claude Code）中由 SessionStart 异步派发轻量模型消化待整理项。</span>
              <select id="host-subagent-model">
                <option value="flash_lite" ${m.hostModel === 'flash_lite' ? 'selected' : ''}>轻量级（Antigravity: flash_lite / Claude Code: haiku，推荐）</option>
                <option value="flash" ${m.hostModel === 'flash' ? 'selected' : ''}>均衡级（Antigravity: flash / Claude Code: sonnet）</option>
                <option value="inherit" ${m.hostModel === 'inherit' ? 'selected' : ''}>跟随主会话模型（inherit）</option>
              </select>
            </div>
          </div>
        `
              : `
          <p class="section-desc">当前选择仅在空闲期自动执行零成本 L1 维护（索引同步、自然遗忘归档与热索引重建），L2 语义去重仅在手动触发时运行。</p>
        `
        }

        <details>
          <summary>高级选项：快慢双模型拆分、思考等级与 4 道门控阈值</summary>
          <div class="details-body">
            <div class="form-grid">
              ${
                m.dreamMode === 'tier1'
                  ? `
                <div class="field">
                  <label for="llm-fast-model">快模型 fastModel（可选，用于日志与日期）</label>
                  <input type="text" id="llm-fast-model" placeholder="留空则继承默认模型" value="${esc(m.llmFastModel)}">
                </div>
                <div class="field">
                  <label for="llm-cons-model">强模型 consolidationModel（可选，用于冲突裁决）</label>
                  <input type="text" id="llm-cons-model" placeholder="留空则继承默认模型" value="${esc(m.llmConsModel)}">
                </div>
                <div class="field">
                  <label for="llm-fast-reasoning">快任务思考等级 (fastReasoningEffort)</label>
                  <select id="llm-fast-reasoning">
                    ${['none', 'minimal', 'low', 'medium', 'high', 'omit']
                      .map((v) => `<option value="${v}" ${m.llmFastReasoning === v ? 'selected' : ''}>${v}</option>`)
                      .join('')}
                  </select>
                </div>
                <div class="field">
                  <label for="llm-cons-reasoning">强裁决思考等级 (consolidationReasoningEffort)</label>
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
                <label for="dream-min-hours">时间门控 minHours（小时）</label>
                <input type="number" id="dream-min-hours" min="0" max="720" step="1" value="${m.minHours}">
              </div>
              <div class="field">
                <label for="dream-min-changed">脏笔记信号阈值 minChangedNotes</label>
                <input type="number" id="dream-min-changed" min="1" max="500" step="1" value="${m.minChangedNotes}">
              </div>
              <div class="field">
                <label for="dream-min-daily">待整理流水阈值 minPendingDaily</label>
                <input type="number" id="dream-min-daily" min="1" max="100" step="1" value="${m.minPendingDaily}">
              </div>
              <div class="field">
                <label for="dream-quiescence">云同步写静默冷却 quiescenceSeconds（秒）</label>
                <input type="number" id="dream-quiescence" min="0" max="600" step="5" value="${m.quiescenceSeconds}">
              </div>
              <div class="field">
                <label for="dream-throttle">门控检查节流 scanThrottleMinutes（分钟）</label>
                <input type="number" id="dream-throttle" min="0" max="1440" step="1" value="${m.scanThrottleMinutes}">
              </div>
              <div class="field">
                <label for="dream-max-items">单次 L2 配额上限 maxItemsPerCategory</label>
                <input type="number" id="dream-max-items" min="1" max="20" step="1" value="${m.maxItemsPerCategory}">
              </div>
              <div class="field field-full">
                <div class="check-row">
                  <label class="check-label"><input type="checkbox" id="dream-enabled" ${m.dreamEnabled ? 'checked' : ''}><span>启用 Auto-Dream 自动整理</span></label>
                  <label class="check-label"><input type="checkbox" id="dream-stop" ${m.autoTriggerOnStop ? 'checked' : ''}><span>回合空闲 Stop Hook 自动触发（Antigravity / Claude Code）</span></label>
                  <label class="check-label"><input type="checkbox" id="dream-session" ${m.autoTriggerOnSessionStart ? 'checked' : ''}><span>SessionStart 静默触发 / 委派</span></label>
                </div>
              </div>
            </div>
          </div>
        </details>

        <div class="action-row" style="margin-top: 0.9rem;">
          <button type="submit" class="btn btn-primary" ${busyKeys.has('save-dream') ? 'disabled' : ''}>
            ${busyKeys.has('save-dream') ? '保存中...' : '保存 Dream 配置'}
          </button>
          ${
            m.dreamMode === 'tier1'
              ? `<button type="button" class="btn" data-action="test-dream-llm" ${busyKeys.has('test-llm') ? 'disabled' : ''}>
                  ${busyKeys.has('test-llm') ? '测试连接中...' : '测试模型连通性'}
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
          <h2>V2 语义向量引擎（Embeddings）</h2>
          <p class="section-desc">支持本地 Ollama 与任意 OpenAI 兼容端点；私密笔记（visibility=private）永远不会向量化或外发。</p>
        </div>
      </div>

      <form id="embed-form" novalidate>
        <div class="field" style="margin-bottom: 1rem;">
          <label>向量后端模式</label>
          <div class="segmented" role="radiogroup" aria-label="向量后端模式">
            <input type="radio" id="emb-ollama" name="embProvider" value="ollama" ${m.embProvider === 'ollama' ? 'checked' : ''}>
            <label for="emb-ollama">本地 Ollama</label>
            <input type="radio" id="emb-openai" name="embProvider" value="openai" ${m.embProvider === 'openai' ? 'checked' : ''}>
            <label for="emb-openai">OpenAI 兼容 API</label>
            <input type="radio" id="emb-none" name="embProvider" value="none" ${m.embProvider === 'none' ? 'checked' : ''}>
            <label for="emb-none">关闭（仅词法 + PPR）</label>
          </div>
        </div>

        ${
          m.embProvider !== 'none'
            ? `
          <div class="form-grid">
            <div class="field">
              <label for="emb-base-url">向量端点 URL</label>
              <input type="url" id="emb-base-url" required placeholder="${m.embProvider === 'ollama' ? 'http://127.0.0.1:11434' : 'https://api.openai.com/v1'}" value="${esc(m.embBaseUrl)}" data-error="emb-url-err">
              <div id="emb-url-err" class="error-msg">请输入合法的端点 URL。</div>
            </div>

            <div class="field">
              <label for="emb-model">向量模型名称</label>
              <div class="input-inline">
                <input type="text" id="emb-model" list="ollama-model-list" required placeholder="${m.embProvider === 'ollama' ? 'qwen3-embedding:0.6b' : 'text-embedding-3-small'}" value="${esc(m.embModel)}" data-error="emb-model-err">
                ${
                  m.embProvider === 'ollama'
                    ? `<button type="button" class="btn btn-sm" data-action="fetch-ollama" ${busyKeys.has('ollama') ? 'disabled' : ''}>${busyKeys.has('ollama') ? '拉取中...' : '读取本机模型'}</button>`
                    : ''
                }
              </div>
              <datalist id="ollama-model-list">
                ${ollamaModels.map((om) => `<option value="${esc(om.name)}">${esc(om.name)}${om.sizeMb ? ` (${om.sizeMb} MB)` : ''}</option>`).join('')}
              </datalist>
              <div id="emb-model-err" class="error-msg">请输入模型名。</div>
            </div>

            ${
              m.embProvider === 'openai'
                ? `
              <div class="field">
                <label for="emb-api-key">直存 API Key（留空保持现有密钥）</label>
                <span class="field-hint">${esc(embKeyStatus)}</span>
                <div class="input-inline">
                  <input type="${m.embShowKey ? 'text' : 'password'}" id="emb-api-key" autocomplete="off" placeholder="${cfg.embedding.hasInlineApiKey ? '输入新密钥以替换' : 'sk-...'}" value="${esc(m.embNewApiKey)}">
                  <button type="button" class="btn btn-sm" data-action="toggle-emb-key">${m.embShowKey ? '隐藏' : '显示'}</button>
                </div>
                ${
                  cfg.embedding.hasInlineApiKey
                    ? `<label class="check-label" style="margin-top:0.25rem;"><input type="checkbox" id="emb-clear-key" ${m.embClearApiKey ? 'checked' : ''}><span>保存时清空已直存的向量 API Key</span></label>`
                    : ''
                }
              </div>
              <div class="field">
                <label for="emb-api-key-env">或绑定环境变量名</label>
                <input type="text" id="emb-api-key-env" autocomplete="off" placeholder="OPENAI_API_KEY" value="${esc(m.embApiKeyEnv)}">
              </div>
            `
                : ''
            }

            <div class="field field-full">
              <label for="emb-min-sim">最低余弦相似度阈值 minSimilarity（过滤语义误召回）</label>
              <div class="range-row">
                <input type="range" id="emb-min-sim" min="0.10" max="0.85" step="0.01" value="${m.embMinSimilarity.toFixed(2)}">
                <span id="emb-min-sim-val" class="range-value">${m.embMinSimilarity.toFixed(2)}</span>
              </div>
              <span class="field-hint">默认校准值 0.45；调高可减少闲聊误命中，调低可放宽跨语种语义召回。</span>
            </div>

            <div class="field">
              <label for="emb-timeout">请求超时 timeoutMs（毫秒）</label>
              <input type="number" id="emb-timeout" min="300" max="60000" step="100" value="${m.embTimeoutMs}">
            </div>

            <div class="field">
              <label for="emb-batch">批量大小 batchSize</label>
              <input type="number" id="emb-batch" min="1" max="64" step="1" value="${m.embBatchSize}">
            </div>
          </div>
        `
            : ''
        }

        <div class="action-row" style="margin-top: 0.9rem;">
          <button type="submit" class="btn btn-primary" ${busyKeys.has('save-emb') ? 'disabled' : ''}>
            ${busyKeys.has('save-emb') ? '保存中...' : '保存向量配置'}
          </button>
          ${
            m.embProvider !== 'none'
              ? `
            <button type="button" class="btn" data-action="test-embedding" ${busyKeys.has('test-emb') ? 'disabled' : ''}>
              ${busyKeys.has('test-emb') ? '测试推理中...' : '测试向量推理'}
            </button>
            <button type="button" class="btn" data-action="op-embed-force" ${busyKeys.has('op-embed') ? 'disabled' : ''}>
              强制重建全部向量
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
          <h2>版本快照、同步与外观设置</h2>
          <p class="section-desc">默认使用本机 <span class="mono">${esc(cfg.history.historyPath)}</span> 压缩快照，完全位于云盘同步目录之外且无需 Vault 内建 .git。</p>
        </div>
      </div>

      <div class="form-grid" style="margin-bottom: 0.9rem;">
        <div class="field field-full">
          <label>版本快照引擎</label>
          <div class="segmented" role="radiogroup" aria-label="版本快照引擎">
            <input type="radio" id="hist-sqlite" name="historyBackend" value="sqlite" ${m.historyBackend === 'sqlite' ? 'checked' : ''}>
            <label for="hist-sqlite">内置 SQLite（推荐）</label>
            <input type="radio" id="hist-both" name="historyBackend" value="both" ${m.historyBackend === 'both' ? 'checked' : ''}>
            <label for="hist-both">SQLite + Git</label>
            <input type="radio" id="hist-git" name="historyBackend" value="git" ${m.historyBackend === 'git' ? 'checked' : ''}>
            <label for="hist-git">仅 Git</label>
            <input type="radio" id="hist-off" name="historyBackend" value="off" ${m.historyBackend === 'off' ? 'checked' : ''}>
            <label for="hist-off">关闭</label>
          </div>
        </div>

        ${
          m.historyBackend === 'sqlite' || m.historyBackend === 'both'
            ? `
          <div class="field">
            <label for="cfg-hist-max-rev">每篇笔记最多保留版本数</label>
            <input type="number" id="cfg-hist-max-rev" min="1" max="500" step="1" value="${m.historyMaxRevisions}">
          </div>
          <div class="field">
            <label for="cfg-hist-days">历史保留天数（Auto-Dream 自动裁剪）</label>
            <input type="number" id="cfg-hist-days" min="1" max="3650" step="1" value="${m.historyRetentionDays}">
          </div>
        `
            : ''
        }
      </div>

      <div class="check-row" style="margin-bottom: 0.9rem;">
        <label class="check-label"><input type="checkbox" id="cfg-sync-dsh" ${m.syncDshAgentsMd ? 'checked' : ''}><span>热索引变更时自动同步已接入客户端的静态托管规则文件（如 Claude Code rules/obsidiary.md）</span></label>
      </div>
      <div class="action-row">
        <button type="button" class="btn btn-primary" data-action="save-general" ${busyKeys.has('save-general') ? 'disabled' : ''}>
          ${busyKeys.has('save-general') ? '保存中...' : '保存快照与同步设置'}
        </button>
      </div>

      ${
        transport.mode === 'web-http'
          ? `
        <div class="field" style="margin-top: 1.15rem;">
          <label>本地浏览器外观主题</label>
          <div class="segmented" role="radiogroup" aria-label="外观主题">
            <input type="radio" id="theme-system" name="uiTheme" value="system" ${storedTheme === 'system' ? 'checked' : ''}>
            <label for="theme-system">跟随系统</label>
            <input type="radio" id="theme-light" name="uiTheme" value="light" ${storedTheme === 'light' ? 'checked' : ''}>
            <label for="theme-light">浅色</label>
            <input type="radio" id="theme-dark" name="uiTheme" value="dark" ${storedTheme === 'dark' ? 'checked' : ''}>
            <label for="theme-dark">深色</label>
          </div>
        </div>
      `
          : ''
      }
    </section>
  `;
}

function renderRecallPanel(): string {
  const res = recallResult;
  return `
    <section class="section-block">
      <div class="section-head">
        <div>
          <h1>检索与自动预召回调试台</h1>
          <p class="section-desc">无副作用实测混合检索（BM25 + Trigram + V2 向量 + PPR 图谱扩散）与跨端自动预召回门槛（Antigravity / Claude Code 通用）。</p>
        </div>
      </div>

      <form id="recall-form">
        <div class="form-grid">
          <div class="field field-full">
            <label for="recall-query">测试查询语句（支持中英文或零字面重合语义提问）</label>
            <div class="input-inline">
              <input type="search" id="recall-query" placeholder="例如：visual galaxy mindmap software 或 我的记忆架构原则" value="${esc(recallForm.query)}">
              <button type="submit" class="btn btn-primary" ${busyKeys.has('recall') ? 'disabled' : ''}>
                ${busyKeys.has('recall') ? '检索中...' : '运行模拟'}
              </button>
            </div>
          </div>

          <div class="field">
            <label for="recall-cwd">模拟工作目录 cwd（项目路由加权）</label>
            <input type="text" id="recall-cwd" placeholder="例如 ~/projects/my-app" value="${esc(recallForm.cwd)}">
          </div>

          <div class="field">
            <label for="recall-domain">限定域 domain（可选）</label>
            <select id="recall-domain">
              <option value="">全部领域</option>
              ${['profile', 'life', 'learning', 'work', 'tech', 'project', 'entity']
                .map((dom) => `<option value="${dom}" ${recallForm.domain === dom ? 'selected' : ''}>${dom}</option>`)
                .join('')}
            </select>
          </div>

          <div class="field">
            <label for="recall-depth">PPR 图谱扩散跳数 depth</label>
            <select id="recall-depth">
              <option value="0" ${recallForm.depth === 0 ? 'selected' : ''}>0（仅词法 + 向量，不扩散）</option>
              <option value="1" ${recallForm.depth === 1 ? 'selected' : ''}>1（默认 1 跳联想）</option>
              <option value="2" ${recallForm.depth === 2 ? 'selected' : ''}>2（深度多跳扩散）</option>
            </select>
          </div>

          <div class="field">
            <label for="recall-as-of">双时态历史时间点 as_of（可选 ISO）</label>
            <input type="text" id="recall-as-of" placeholder="例如 2026-10-01T00:00:00+08:00" value="${esc(recallForm.asOf)}">
          </div>

          <div class="field field-full">
            <div class="check-row">
              <label class="check-label"><input type="checkbox" id="recall-archived" ${recallForm.includeArchived ? 'checked' : ''}><span>包含已归档/替代笔记</span></label>
              <label class="check-label"><input type="checkbox" id="recall-private" ${recallForm.includePrivate ? 'checked' : ''}><span>包含本机私密笔记（仅模拟面板，自动预召回与 MCP 始终拦截）</span></label>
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
            <h2>自动预召回（Pre-Recall）判定</h2>
            <p class="section-desc">
              当前配置 minSimilarity=${res.preRecall.thresholds.configuredMinSimilarity} · 预召回硬门槛：final≥${res.preRecall.thresholds.minFinalScore}，纯向量≥${res.preRecall.thresholds.minVectorOnlyScore}，有效边 PPR≥${res.preRecall.thresholds.minPprOnlyScore}
            </p>
          </div>
        </div>

        <div class="status-banner" data-tone="${res.preRecall.wouldInject ? 'ok' : 'warn'}">
          ${
            res.preRecall.wouldInject
              ? `本次提问会触发自动预召回，预计注入 ${res.preRecall.injectedChars} / ${res.preRecall.thresholds.maxTotalChars} 字符。`
              : esc(res.preRecall.skipReason || '未触发自动预召回。')
          }
        </div>

        ${
          res.preRecall.candidates.length > 0
            ? `
          <div class="table-wrapper" tabindex="0" role="region" aria-label="自动预召回候选判定" style="margin-top:0.75rem;">
            <table class="responsive-table">
              <thead>
                <tr>
                  <th>候选笔记</th>
                  <th>判定</th>
                  <th>通道与分数</th>
                  <th>判定原因</th>
                </tr>
              </thead>
              <tbody>
                ${res.preRecall.candidates
                  .map(
                    (c) => `
                  <tr>
                    <th>${esc(c.title)}</th>
                    <td data-label="判定" class="status-cell ${c.accepted ? 'status-ok' : 'status-warn'}">${c.accepted ? '注入' : '拦截'}</td>
                    <td data-label="通道与分数" class="mono">final=${c.finalScore}${c.vectorScore !== undefined ? ` · vec=${c.vectorScore}` : ''}${c.pprScore !== undefined ? ` · ppr=${c.pprScore}` : ''}</td>
                    <td data-label="判定原因">${esc(c.reason)}</td>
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
            <summary>查看自动预召回实际注入正文（${res.preRecall.injectedChars} 字符）</summary>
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
            <h2>混合检索结果拆解（${res.recall.hits.length} 条命中 · ${res.durationMs}ms）</h2>
            <p class="section-desc">共索引 ${res.recall.totalIndexed} 篇${res.recall.matchedProject ? ` · 命中工作区项目加权：${esc(res.recall.matchedProject)}` : ''}</p>
          </div>
        </div>

        ${
          res.recall.hits.length === 0
            ? '<p class="muted">无匹配结果，可尝试更换关键词或调低 minSimilarity。</p>'
            : `
          <div class="table-wrapper" tabindex="0" role="region" aria-label="混合检索结果">
            <table class="responsive-table">
              <thead>
                <tr>
                  <th>笔记</th>
                  <th>综合分</th>
                  <th>召回通道明细</th>
                  <th>鲜度与操作</th>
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
                        ? `<div class="row-meta">图谱边：${h.connectedVia.map((e) => `${esc(e.fromTitle)} --${esc(e.relationType)}-->`).join(', ')}</div>`
                        : '';
                    return `
                      <tr>
                        <th>
                          <div>${esc(h.title)}</div>
                          <div class="row-meta mono">${esc(h.relPath)} · ${esc(h.domain)}/${esc(h.type)}</div>
                        </th>
                        <td data-label="综合分" class="mono">${h.score.finalScore}</td>
                        <td data-label="召回通道明细">
                          <div class="mono">${esc(parts.join(' · ') || h.matchedVia.join('+'))}</div>
                          ${viaEdges}
                          <div class="row-meta">${esc(h.snippet)}</div>
                        </td>
                        <td data-label="鲜度与操作">
                          <div class="row-meta mono">访问 ${h.accessCount} 次 · ${h.staleDays}d</div>
                          <button type="button" class="btn btn-sm" style="margin-top:0.35rem;" data-action="preview-note" data-target="${esc(h.relPath)}">预览全文</button>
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
      <div class="row-meta mono">#${rev.id} · ${esc(rev.relPath)} · ${formatShortDate(rev.createdAt)} · 来源 ${esc(rev.sourceAgent)}</div>
    </div>
    <div class="action-row">
      ${
        detail.canRestoreBefore
          ? `<button type="button" class="btn btn-sm btn-primary" data-action="restore-history" data-id="${rev.id}" data-side="before" data-path="${esc(rev.relPath)}">${
              detail.canRestoreAfter ? '回滚到变更前版本' : '复活已删笔记'
            }</button>`
          : ''
      }
      ${
        detail.canRestoreAfter
          ? `<button type="button" class="btn btn-sm" data-action="restore-history" data-id="${rev.id}" data-side="after" data-path="${esc(rev.relPath)}">恢复到变更后版本</button>`
          : ''
      }
    </div>
    <pre class="code-view" role="region" aria-label="快照 #${rev.id} 变更差异" tabindex="0"><code>${esc(detail.diff)}</code></pre>
  `;
}

function renderHistoryStatsDescHtml(): string {
  if (!historyStats) {
    return '无需在 Vault 中创建 .git，彻底避免云盘同步冲突与嵌套仓库问题。';
  }
  const hasFilter = Boolean(historySearchQuery.trim() || historyActionFilter !== 'all');
  const filterNote = hasFilter ? ` · 当前筛选命中 ${historyTotalMatched} 条` : '';
  return `存储位置 <span class="mono">${esc(historyStats.historyPath)}</span> · 共 ${historyStats.revisionCount} 条快照${filterNote}，压缩占用 ${formatBytes(historyStats.compressedBytes)}（原文 ${formatBytes(historyStats.rawBytes)}）。点击任意快照可直接展开查看差异与恢复。`;
}

function renderHistoryListRegionHtml(): string {
  const hasFilter = Boolean(historySearchQuery.trim() || historyActionFilter !== 'all');
  if (historyRevisions.length === 0) {
    if (hasFilter) {
      return '<p class="muted">未找到匹配当前搜索或筛选条件的快照，调整关键词或点击「重置」查看全部。</p>';
    }
    return '<p class="muted">尚未产生本地 SQLite 快照（下次保存、编辑、合并或删除记忆时会自动记录，耗时 &lt;1ms）。</p>';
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
          <span>全选当前页 (${historyRevisions.length})</span>
        </label>
        <button
          type="button"
          id="history-delete-selected"
          class="btn btn-sm btn-danger"
          data-action="delete-selected-history"
          ${selectedCount === 0 || busyKeys.has('delete-history') ? 'disabled' : ''}
        >${busyKeys.has('delete-history') ? '删除中...' : selectedCount > 0 ? `删除所选 (${selectedCount})` : '删除所选'}</button>
      </div>
      ${historyRevisions
        .map((r) => {
          const isChecked = checkedRevisionIds.has(r.id);
          const isOpen = expandedRevisionIds.has(r.id);
          const cached = revisionDetailsCache.get(r.id);
          const detailHtml = cached
            ? renderRevisionDetailBody(cached)
            : '<div class="history-detail-loading">正在加载快照差异...</div>';
          return `
        <div class="history-item${isChecked ? ' is-selected' : ''}" data-history-item="${r.id}">
          <label class="history-check" for="rev-chk-${r.id}">
            <span class="visually-hidden">选择快照 #${r.id} ${esc(r.title)}</span>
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
      <nav class="history-pagination" aria-label="本地版本快照分页">
        <span class="history-page-info">显示第 ${startIdx}-${endIdx} 条 · 第 ${historyPage} / ${totalPages} 页（共 ${historyTotalMatched} 条）</span>
        <div class="action-row" style="gap: 0.4rem;">
          <button
            type="button"
            class="btn btn-sm"
            data-history-page="prev"
            ${historyPage <= 1 ? 'disabled' : ''}
          >上一页</button>
          <button
            type="button"
            class="btn btn-sm"
            data-history-page="next"
            ${historyPage >= totalPages ? 'disabled' : ''}
          >下一页</button>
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
          title: side === 'before' ? '回滚 / 复活笔记版本' : '恢复到历史快照版本',
          body: `将 ${relPath} 恢复为快照 #${id}（${side === 'before' ? '变更前' : '变更后'}）的内容？恢复前会自动留存当前版本快照，随时可反悔。`,
          confirmLabel: '确认恢复',
        });
        if (!ok) return;
        await withBusy('archive', async () => {
          await transport.call('restore_history', { id, side });
          await Promise.all([loadDashboardState(false), loadArchiveAndGit()]);
          showToast(`已恢复 ${relPath}`, 'ok');
        });
      })().catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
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
        ? '删除中...'
        : selectedCount > 0
          ? `删除所选 (${selectedCount})`
          : '删除所选';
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
        title: '删除所选历史快照',
        body: `确定永久删除已勾选的 ${ids.length} 条本地历史快照吗？此操作仅清理历史记录并回收无引用的压缩块，不会影响 Obsidian Vault 中的现有笔记，且删除后不可撤销。`,
        confirmLabel: `确认删除 (${ids.length})`,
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
          revisionDetailsCache.delete(id);
        });
        await Promise.all([loadDashboardState(false), loadArchiveAndGit()]);
        showToast(
          `已删除 ${res.deletedRevisions} 条快照并回收 ${res.deletedBlobs} 个孤儿块，当前剩余 ${res.remainingRevisions} 条 (${formatBytes(res.remainingCompressedBytes)})`,
          'ok',
        );
      });
    })().catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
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
        showToast(err instanceof Error ? err.message : String(err), 'error'),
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

      const cached = revisionDetailsCache.get(id);
      if (cached) {
        if (!bodyEl.querySelector('[data-action="restore-history"]') && !bodyEl.querySelector('pre.code-view')) {
          bodyEl.innerHTML = renderRevisionDetailBody(cached);
        }
        bindRestoreHistoryButtons(bodyEl);
        return;
      }

      bodyEl.innerHTML = '<div class="history-detail-loading">正在加载快照差异...</div>';
      if (loadingRevisionIds.has(id)) return;
      loadingRevisionIds.add(id);
      void transport
        .call<HistoryRevisionDetailView>('history_detail', {
          id,
          includePrivate: archiveIncludePrivate,
        })
        .then((detail) => {
          revisionDetailsCache.set(id, detail);
          if (details.isConnected && details.open) {
            bodyEl.innerHTML = renderRevisionDetailBody(detail);
            bindRestoreHistoryButtons(bodyEl);
          }
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (details.isConnected && details.open) {
            bodyEl.innerHTML = `<div class="status-banner" data-tone="error">加载快照详情失败：${esc(msg)}</div>`;
          }
          showToast(msg, 'error');
        })
        .finally(() => {
          loadingRevisionIds.delete(id);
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
  return `
    <section class="section-block">
      <div class="section-head">
        <div>
          <h1>归档与已替代笔记（90-Archive/）</h1>
          <p class="section-desc">自动遗忘与双时态替代（SUPERSEDE）的笔记均保留在此，可随时一键还原为活跃记忆。</p>
        </div>
        <div class="action-row">
          <label class="check-label">
            <input type="checkbox" id="archive-private" ${archiveIncludePrivate ? 'checked' : ''}>
            <span>包含私密</span>
          </label>
          <button type="button" class="btn" data-action="refresh-archive" ${busyKeys.has('archive') ? 'disabled' : ''}>
            ${busyKeys.has('archive') ? '加载中...' : '刷新归档与快照'}
          </button>
        </div>
      </div>

      ${
        !archiveLoaded
          ? '<p class="muted">正在读取归档列表...</p>'
          : archiveItems.length === 0
            ? '<p class="muted">当前没有归档或已替代的记忆，Vault 非常洁净。</p>'
            : `
        <div class="table-wrapper" tabindex="0" role="region" aria-label="归档笔记列表">
          <table class="responsive-table">
            <thead>
              <tr>
                <th>标题与路径</th>
                <th>状态</th>
                <th>更新时间</th>
                <th>操作</th>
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
                  <td data-label="状态">
                    <span class="mono">${esc(item.status)}</span>
                    ${item.supersededBy ? `<div class="row-meta">替代者：${esc(item.supersededBy)}</div>` : ''}
                  </td>
                  <td data-label="更新时间" class="mono">${formatShortDate(item.updated)}</td>
                  <td data-label="操作">
                    <div class="action-row">
                      <button type="button" class="btn btn-sm" data-action="preview-note" data-target="${esc(item.relPath)}">预览</button>
                      <button type="button" class="btn btn-sm btn-primary" data-action="restore-archive" data-target="${esc(item.relPath)}" data-title="${esc(item.title)}">还原</button>
                      <button type="button" class="btn btn-sm btn-danger" data-action="delete-archive" data-target="${esc(item.relPath)}" data-title="${esc(item.title)}">删除</button>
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
          <h2 id="sqlite-history-heading">本地版本快照历史（SQLite 零 Git 依赖）</h2>
          <p class="section-desc" id="history-stats-desc">${renderHistoryStatsDescHtml()}</p>
        </div>
        <button type="button" class="btn" data-action="prune-history" ${busyKeys.has('prune') ? 'disabled' : ''}>
          ${busyKeys.has('prune') ? '清理中...' : '按配额清理旧快照'}
        </button>
      </div>

      <form id="history-filter-form" class="history-filter-bar" role="search">
        <label for="history-search-input" class="visually-hidden">搜索本地版本快照</label>
        <input
          type="search"
          id="history-search-input"
          class="history-search-input"
          value="${esc(historySearchQuery)}"
          placeholder="按笔记标题、路径、改动说明或来源搜索（如 project、dsh、dream）"
          autocomplete="off"
          spellcheck="false"
        >
        <label for="history-action-filter" class="visually-hidden">按操作类型筛选</label>
        <select id="history-action-filter" class="history-action-select">
          <option value="all" ${historyActionFilter === 'all' ? 'selected' : ''}>全部操作</option>
          <option value="write" ${historyActionFilter === 'write' ? 'selected' : ''}>新建与更新</option>
          <option value="delete" ${historyActionFilter === 'delete' ? 'selected' : ''}>删除与归档</option>
          <option value="merge" ${historyActionFilter === 'merge' ? 'selected' : ''}>去重合并</option>
          <option value="supersede" ${historyActionFilter === 'supersede' ? 'selected' : ''}>演进替代</option>
          <option value="restore" ${historyActionFilter === 'restore' ? 'selected' : ''}>还原与回滚</option>
          <option value="link" ${historyActionFilter === 'link' ? 'selected' : ''}>图谱连边</option>
        </select>
        <button type="submit" class="btn btn-sm">搜索</button>
        <button
          type="button"
          id="history-clear-filter"
          class="btn btn-sm"
          ${historySearchQuery.trim() || historyActionFilter !== 'all' ? '' : 'hidden'}
        >重置</button>
      </form>

      <div id="history-list-region">
        ${renderHistoryListRegionHtml()}
      </div>

      ${
        gitHistory?.isGitRepo && gitHistory.commits.length > 0
          ? `
        <details style="margin-top: 1.25rem;">
          <summary>传统 Vault Git 历史（检测到已有仓库 · ${esc(gitHistory.branch ?? 'HEAD')} · 最近 ${gitHistory.commits.length} 次提交）</summary>
          <div class="details-body">
            <div class="split-grid">
              <div class="list-panel" aria-label="Git 提交列表">
                ${gitHistory.commits
                  .map(
                    (c) => `
                  <button type="button" class="list-row-btn" data-action="select-commit" data-hash="${esc(c.hash)}" ${c.hash === selectedCommitHash ? 'aria-current="true"' : ''}>
                    <div class="row-title">${esc(c.message)}</div>
                    <div class="row-meta mono">${esc(c.shortHash)} · ${formatShortDate(c.date)} · ${c.files.length} 个文件</div>
                  </button>`,
                  )
                  .join('')}
              </div>

              <div class="list-panel" aria-label="Git 提交详情">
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
                          ? `<button type="button" class="btn btn-sm" data-action="git-restore-file" data-hash="${esc(selectedCommitDetail!.hash)}" data-path="${esc(f.path)}">恢复此版本</button>`
                          : `<span class="row-meta">${f.status === 'D' ? '此提交删除（可从前一次提交恢复）' : '自动派生索引'}</span>`
                      }
                    </div>`,
                    )
                    .join('')}
                  ${
                    selectedCommitDetail.diff
                      ? `
                    <div style="padding: 0.75rem 0.9rem;">
                      <details>
                        <summary>查看变更 Diff${selectedCommitDetail.diffTruncated ? '（已截断）' : ''}</summary>
                        <div class="details-body">
                          <pre class="code-view">${esc(selectedCommitDetail.diff)}</pre>
                        </div>
                      </details>
                    </div>
                  `
                      : ''
                  }
                `
                    : '<div class="list-row"><span class="muted">点击左侧任意提交查看文件与 Diff。</span></div>'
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
    root.innerHTML = '<div class="boot-state">正在读取 Obsidiary 状态...</div>';
    return;
  }

  const navItems: { id: NavTab; label: string }[] = [
    { id: 'overview', label: '概览与运维' },
    { id: 'models', label: '模型与密钥' },
    { id: 'recall', label: '检索实验室' },
    { id: 'archive', label: '归档与回滚' },
  ];

  const wsVaults = state.workspaceVaults ?? [];
  const activeWs = state.activeWorkspaceVault ?? null;

  root.innerHTML = `
    <div class="topbar-sticky">
      <header class="topbar">
        <div class="topbar-inner">
          <div class="brand">
            <span class="brand-wordmark">Obsidiary</span>
            <span class="brand-surface">${transport.mode === 'mcp-app' ? 'MCP App' : 'Local Web'}</span>
          </div>
          <nav class="nav-bar" aria-label="主导航">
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
            <button type="button" class="btn btn-sm" data-action="refresh-all" ${busyKeys.has('refresh') ? 'disabled' : ''}>
              刷新
            </button>
          </div>
        </div>
      </header>
    </div>

    <div class="vault-bar" role="region" aria-label="记忆库作用域切换">
      <div class="vault-bar-inner">
        <div class="vault-bar-left">
          <label for="vault-switcher" class="vault-bar-label">当前库</label>
          <select id="vault-switcher" name="vaultId" class="vault-select">
            <option value="global" ${activeVaultId === 'global' ? 'selected' : ''}>全局公共库（ObsidiaryVault）</option>
            ${wsVaults
              .map(
                (v) => `
              <option value="${esc(v.slug)}" ${activeVaultId === v.slug ? 'selected' : ''}>
                @${esc(v.slug)} · ${formatWsCompactSummary(v)}${v.strictLock ? ' · 已锁死' : ''} (${v.activeNotes} 篇)
              </option>`,
              )
              .join('')}
          </select>
          ${
            activeWs
              ? `<span class="vault-scope-meta" data-scope="local" title="${esc(activeWs.workspacePath)}">绑定 <span class="mono">${esc(activeWs.workspacePath)}</span></span>`
              : `<span class="vault-scope-meta" data-scope="global">专属库 ${wsVaults.length} 个</span>`
          }
        </div>
        <div class="action-row" style="gap: 0.4rem;">
          ${
            activeWs
              ? `<button type="button" class="btn btn-sm" data-action="switch-global-vault">回全局库</button>`
              : ''
          }
          <button type="button" class="btn btn-sm" data-action="open-vault-manager">管理专属库</button>
          ${
            transport.mode === 'mcp-app'
              ? `<button type="button" class="btn btn-sm" data-action="open-web-ui" ${busyKeys.has('open-web') ? 'disabled' : ''}>${busyKeys.has('open-web') ? '打开中...' : '网页版 ↗'}</button>`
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

function renderVaultManagerModalBody(): void {
  const container = document.getElementById('vault-mgr-body');
  if (!container || !state) return;
  const vaults: WorkspaceVaultSummaryView[] = state.workspaceVaults ?? [];

  container.innerHTML = `
    <div class="ws-vault-list">
      ${
        vaults.length === 0
          ? '<p class="muted" style="margin:0;">尚未创建任何工作区专属库。每个工作区可绑定 1 个物理隔离库，默认存于工作区外部目录、跟随全局模型策略并自动注册到 Obsidian 仓库列表。</p>'
          : vaults
              .map(
                (v) => `
        <div class="ws-vault-row">
          <div class="ws-vault-row-head">
            <div>
              <strong>@${esc(v.slug)}</strong>
              <span class="ws-vault-summary-meta">Dream: ${formatWsDreamLabel(resolveWsDreamMode(v))} · 向量: ${formatWsEmbedLabel(resolveWsEmbedMode(v))}${v.strictLock ? ' · strictLock 已锁死' : ''}</span>
            </div>
            <div class="action-row" style="gap: 0.35rem;">
              <button type="button" class="btn btn-sm" data-ws-switch="${esc(v.slug)}">
                ${activeVaultId === v.slug ? '查看中' : '切换查看'}
              </button>
              <button type="button" class="btn btn-sm" data-ws-config="${esc(v.slug)}">配置策略</button>
              <button type="button" class="btn btn-sm" data-ws-toggle-lock="${esc(v.slug)}" data-next-lock="${v.strictLock ? 'false' : 'true'}">
                ${v.strictLock ? '解除锁死' : '开启锁死'}
              </button>
              <button type="button" class="btn btn-sm btn-danger" data-ws-remove="${esc(v.slug)}">解绑</button>
            </div>
          </div>
          <div class="ws-vault-meta">工作区：<span class="mono">${esc(v.workspacePath)}</span></div>
          <div class="ws-vault-meta">物理库：<span class="mono">${esc(v.vaultPath)}</span> · ${v.activeNotes} 篇活跃 / ${v.totalEdges} 边</div>
        </div>`,
              )
              .join('')
      }
    </div>

    <form id="create-ws-vault-form" aria-labelledby="ws-create-heading">
      <h2 id="ws-create-heading" style="margin: 0 0 0.65rem; font-size: 0.95rem;">新建工作区专属库</h2>
      <div class="form-grid" style="margin-bottom: 0.75rem;">
        <div class="field field-full">
          <label for="ws-create-dir">绑定工作区目录路径 <span aria-hidden="true">*</span></label>
          <input type="text" id="ws-create-dir" name="workspacePath" required autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="例如 ~/projects/my-app">
        </div>
        <div class="field">
          <label for="ws-create-slug">库短名称 slug（可选，默认取目录名）</label>
          <input type="text" id="ws-create-slug" name="slug" autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="例如 my-private-project">
        </div>
        <div class="field">
          <label for="ws-create-path">自定义存放目录（可选，默认 ~/.obsidiary/vaults/&lt;slug&gt;）</label>
          <input type="text" id="ws-create-path" name="vaultPath" autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="留空使用默认工作区外安全目录">
        </div>
      </div>

      <fieldset class="dialog-fieldset" style="margin-bottom: 0.7rem;">
        <legend>Auto-Dream 整理策略</legend>
        <div class="radio-stack">
          <label class="radio-option">
            <input type="radio" name="createWsDreamMode" value="inherit" checked>
            <span><strong>跟随全局 Auto-Dream（inherit，默认）</strong>：直接复用全局模型配置（含 Tier 1 独立 API）。</span>
          </label>
          <label class="radio-option">
            <input type="radio" name="createWsDreamMode" value="host-tier2">
            <span><strong>宿主子代理（host-tier2）</strong>：零额外第三方接口，使用当前宿主客户端轻模型静默执行 L2 整理。</span>
          </label>
          <label class="radio-option">
            <input type="radio" name="createWsDreamMode" value="local-only">
            <span><strong>纯本地仅 L1（local-only）</strong>：高隐私零外发，不走云端做梦 API 或宿主子代理（支持 localhost 离线模型）。</span>
          </label>
        </div>
      </fieldset>

      <fieldset class="dialog-fieldset" style="margin-bottom: 0.75rem;">
        <legend>V2 语义向量策略</legend>
        <div class="radio-stack">
          <label class="radio-option">
            <input type="radio" name="createWsEmbeddingMode" value="inherit" checked>
            <span><strong>跟随全局语义向量（inherit，默认）</strong>：复用全局向量端点（Cloudflare / OpenAI / Ollama）。</span>
          </label>
          <label class="radio-option">
            <input type="radio" name="createWsEmbeddingMode" value="local-only">
            <span><strong>仅本地词法 + PPR（local-only）</strong>：高隐私零外发，屏蔽云端向量（支持 localhost 离线 Ollama）。</span>
          </label>
          <label class="radio-option">
            <input type="radio" name="createWsEmbeddingMode" value="off">
            <span><strong>关闭向量（off）</strong>：强制不建向量，纯词法与图谱检索。</span>
          </label>
        </div>
      </fieldset>

      <div class="check-row" style="margin-bottom: 0.85rem;">
        <label class="check-label">
          <input type="checkbox" id="ws-create-strict-lock" name="strictLock">
          <span>开启严格锁死（strictLock：连非工作区主动点名也拒绝，物理上仅允许在该工作区内读写）</span>
        </label>
      </div>

      <div class="action-row">
        <button type="submit" class="btn btn-primary" ${busyKeys.has('ws-create') ? 'disabled' : ''}>
          ${busyKeys.has('ws-create') ? '创建中...' : '创建并绑定专属库'}
        </button>
        <button type="button" class="btn" data-action="sync-obsidian-vaults" ${busyKeys.has('ws-sync-obs') ? 'disabled' : ''}>
          ${busyKeys.has('ws-sync-obs') ? '同步中...' : '同步到 Obsidian 列表'}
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
        renderVaultManagerModalBody();
        showToast(`@${slug} strictLock 已${nextLock ? '开启' : '关闭'}`, 'ok');
      }).catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-ws-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const slug = btn.dataset.wsRemove;
      if (!slug) return;
      void (async () => {
        const ok = await openConfirmDialog({
          title: `解绑专属库 @${slug}`,
          body: `将解除工作区与 @${slug} 的绑定关系并自动从 Obsidian 仓库列表移除；磁盘上的 Markdown 笔记文件会完整保留不会被删除。确认解绑？`,
          confirmLabel: '确认解绑',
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
          renderVaultManagerModalBody();
          showToast(`已解绑 @${slug}（磁盘文件已保留）${res.obsidianNote ? ` · ${res.obsidianNote}` : ''}`, 'ok');
        });
      })().catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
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
      showToast('请先填写工作区目录路径', 'error');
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
      renderVaultManagerModalBody();
      if (res.created) {
        const dlg = document.getElementById('vault-manager-dialog') as HTMLDialogElement | null;
        dlg?.close();
        await switchActiveVault(res.binding.slug);
        showToast(res.message, 'ok');
      } else {
        showToast(res.message, 'info');
      }
    }).catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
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
      renderVaultManagerModalBody();
      if (res.status === 'not-installed') {
        showToast('未检测到本机 Obsidian 配置文件（obsidian.json），请先打开一次 Obsidian。', 'info');
      } else if (res.status === 'error') {
        showToast(`同步失败：${res.error ?? 'unknown error'}`, 'error');
      } else if (res.status === 'skipped') {
        showToast('当前环境已跳过 Obsidian 注册表同步。', 'info');
      } else {
        const runningHint =
          res.obsidianRunning && res.registered.length > 0
            ? '（检测到 Obsidian 正在运行，若重启后未看到请关闭 Obsidian 再点一次）'
            : '';
        showToast(
          `Obsidian 仓库列表已同步：新增 ${res.registered.length} 个，已存在 ${res.alreadyPresent.length} 个${runningHint}`,
          'ok',
        );
      }
    }).catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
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
  }).catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
}

function bindEvents(): void {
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
      showToast(`已更新专属库 @${slug} 策略`, 'ok');
    }).catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
  });

  // Navigation
  document.querySelectorAll<HTMLButtonElement>('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (activeTab === 'models') captureModelsFormInputs();
      const target = btn.dataset.nav as NavTab;
      if (target === activeTab) return;
      activeTab = target;
      render();
      if (target === 'models' && !draftDirty) {
        void withBusy('refresh', () => loadDashboardState(true)).catch(() => undefined);
      } else if (target === 'archive' && !archiveLoaded) {
        void withBusy('archive', () => loadArchiveAndGit()).catch((err) => {
          showToast(err instanceof Error ? err.message : String(err), 'error');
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
        showToast('已从本机配置与 Vault 刷新最新状态', 'ok');
      }).catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
    });
  });

  document.querySelector('[data-action="op-embed"]')?.addEventListener('click', () => {
    void withBusy('op-embed', async () => {
      const res = await transport.call<{
        summary: { embedded: number; skipped: number; errors: number; durationMs: number; errorMessage?: string };
      }>('run_embed', { force: false });
      lastOpsMessage = res.summary.errors > 0
        ? { tone: 'error', text: `向量补齐失败：${res.summary.errorMessage ?? '端点不可达'}` }
        : {
            tone: 'ok',
            text: `向量差量补齐完成：新增 ${res.summary.embedded} 篇，跳过 ${res.summary.skipped} 篇（耗时 ${res.summary.durationMs}ms）。`,
          };
      await loadDashboardState(false);
    }).catch((err) => {
      lastOpsMessage = { tone: 'error', text: err instanceof Error ? err.message : String(err) };
    });
  });

  document.querySelector('[data-action="op-embed-force"]')?.addEventListener('click', () => {
    void withBusy('op-embed', async () => {
      const res = await transport.call<{
        summary: { embedded: number; errors: number; durationMs: number; errorMessage?: string };
      }>('run_embed', { force: true });
      embTestMessage = res.summary.errors > 0
        ? { tone: 'error', text: `重建向量失败：${res.summary.errorMessage ?? '端点不可达'}` }
        : { tone: 'ok', text: `已强制重建 ${res.summary.embedded} 篇笔记向量（耗时 ${res.summary.durationMs}ms）。` };
      await loadDashboardState(false);
    }).catch((err) => {
      embTestMessage = { tone: 'error', text: err instanceof Error ? err.message : String(err) };
    });
  });

  document.querySelector('[data-action="op-reindex"]')?.addEventListener('click', () => {
    void withBusy('op-reindex', async () => {
      const res = await transport.call<{ sync: { totalFiles: number; durationMs: number }; hotIndexBytes: number }>('run_reindex');
      lastOpsMessage = {
        tone: 'ok',
        text: `已全量重建索引：${res.sync.totalFiles} 篇笔记（${res.sync.durationMs}ms），MEMORY.md ${formatBytes(res.hotIndexBytes)}。`,
      };
      await loadDashboardState(false);
    }).catch((err) => {
      lastOpsMessage = { tone: 'error', text: err instanceof Error ? err.message : String(err) };
    });
  });

  document.getElementById('onboard-vault-path')?.addEventListener('input', (e) => {
    onboardingVaultPath = (e.target as HTMLInputElement).value;
  });

  document.querySelector('[data-action="op-init-vault"]')?.addEventListener('click', () => {
    const inp = document.getElementById('onboard-vault-path') as HTMLInputElement | null;
    const chosen = (inp?.value ?? onboardingVaultPath).trim();
    if (!chosen) {
      showToast('请输入有效的 Vault 目录路径', 'error');
      return;
    }
    void withBusy('op-init', async () => {
      const res = await transport.call<{ vaultPath: string; totalFiles: number }>('init_vault', {
        vaultPath: chosen,
      });
      lastOpsMessage = {
        tone: 'ok',
        text: `已初始化 Obsidian Vault：${res.vaultPath}（共 ${res.totalFiles} 篇初始笔记）并写入本机默认配置。`,
      };
      await loadDashboardState(true);
      showToast('Vault 初始化完成', 'ok');
    }).catch((err) => {
      lastOpsMessage = { tone: 'error', text: err instanceof Error ? err.message : String(err) };
    });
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
    void withBusy('op-scan', async () => {
      agentSelectionInitialized = false;
      await loadDashboardState(false);
      showToast('已完成本机 AI 客户端重新扫描', 'ok');
    }).catch((err) => {
      lastOpsMessage = { tone: 'error', text: err instanceof Error ? err.message : String(err) };
    });
  });

  document.querySelector('[data-action="op-connect"]')?.addEventListener('click', () => {
    const targets = [...selectedAgentTargets];
    if (targets.length === 0) {
      showToast('请先勾选至少一个客户端', 'error');
      return;
    }
    void withBusy('op-connect', async () => {
      const res = await transport.call<{ reports: { target: string; status: string }[] }>('run_connect', {
        targets,
      });
      lastOpsMessage = {
        tone: 'ok',
        text: `已完成接入 / 同步：${res.reports.map((r) => `${r.target}(${r.status})`).join('、')}。`,
      };
      await loadDashboardState(false);
      showToast('客户端生态接入已同步', 'ok');
    }).catch((err) => {
      lastOpsMessage = { tone: 'error', text: err instanceof Error ? err.message : String(err) };
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-action="op-disconnect-agent"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.target;
      const label = btn.dataset.label || target;
      if (!target) return;
      void (async () => {
        const ok = await openConfirmDialog({
          title: `卸载 ${label} 接入`,
          body: `将安全移除 ${label} 中的 Obsidiary MCP、钩子与托管热记忆块（修改前自动创建 .bak 备份，不会删除你的 Vault 笔记）。确认卸载？`,
          confirmLabel: '确认卸载',
          danger: true,
        });
        if (!ok) return;
        await withBusy('op-connect', async () => {
          await transport.call('disconnect_agents', { targets: [target] });
          selectedAgentTargets.delete(target);
          lastOpsMessage = { tone: 'ok', text: `已安全卸载 ${label} 的 Obsidiary 接入。` };
          await loadDashboardState(false);
          showToast(`已卸载 ${label}`, 'ok');
        });
      })().catch((err) => {
        lastOpsMessage = { tone: 'error', text: err instanceof Error ? err.message : String(err) };
      });
    });
  });

  document.querySelector('[data-action="op-dream"]')?.addEventListener('click', () => {
    void withBusy('op-dream', async () => {
      const res = await transport.call<{
        result: {
          status: string;
          tier: string;
          durationMs: number;
          l1Report?: { forgettingApplied?: unknown[]; deltaBrief?: { workItems?: unknown[] } };
          l2Result?: { actions?: unknown[] };
          error?: string;
        };
      }>('run_dream', { mode: 'full', force: true, skipQuiescence: true });
      const r = res.result;
      lastOpsMessage = r.error
        ? { tone: 'error', text: `Dream 执行失败：${r.error}` }
        : {
            tone: 'ok',
            text: `Dream 整理完成 (${r.status} / ${r.tier})：归档 ${r.l1Report?.forgettingApplied?.length ?? 0} 篇，L2 动作 ${r.l2Result?.actions?.length ?? 0} 条（${r.durationMs}ms）。`,
          };
      archiveLoaded = false;
      await loadDashboardState(false);
    }).catch((err) => {
      lastOpsMessage = { tone: 'error', text: err instanceof Error ? err.message : String(err) };
    });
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
    llmTestMessage = null;
    render();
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
    if (!draft) return;
    if (draft.dreamMode === 'tier1' && !form.reportValidity()) {
      return;
    }
    const d = draft;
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
      dreamPayload.llm = {
        baseUrl: d.llmBaseUrl.trim(),
        model: d.llmModel.trim(),
        fastModel: d.llmFastModel.trim(),
        consolidationModel: d.llmConsModel.trim(),
        fastReasoningEffort: d.llmFastReasoning,
        consolidationReasoningEffort: d.llmConsReasoning,
        apiKeyEnv: d.llmApiKeyEnv.trim(),
        apiKeyAction: d.llmClearApiKey ? 'clear' : d.llmNewApiKey.trim() ? 'set' : 'keep',
        ...(d.llmNewApiKey.trim() ? { apiKey: d.llmNewApiKey.trim() } : {}),
      };
    } else {
      dreamPayload.clearLlm = true;
    }

    void withBusy('save-dream', async () => {
      await transport.call('save_config', { dream: dreamPayload });
      await loadDashboardState(true);
      llmTestMessage = { tone: 'ok', text: 'Auto-Dream 2.1 配置已保存并实时生效。' };
      showToast('Dream 配置已保存', 'ok');
    }).catch((err) => {
      llmTestMessage = { tone: 'error', text: err instanceof Error ? err.message : String(err) };
    });
  });

  document.querySelector('[data-action="test-dream-llm"]')?.addEventListener('click', () => {
    captureModelsFormInputs();
    if (!draft) return;
    const d = draft;
    void withBusy('test-llm', async () => {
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
        apiKeyAction: d.llmClearApiKey ? 'clear' : d.llmNewApiKey.trim() ? 'set' : 'keep',
        ...(d.llmNewApiKey.trim() ? { apiKey: d.llmNewApiKey.trim() } : {}),
      });
      llmTestMessage = res.ok
        ? {
            tone: 'ok',
            text: `连接成功 (${res.latencyMs}ms) · 模型 ${res.model ?? d.llmModel} 回复：${res.reply ?? 'OK'}`,
          }
        : { tone: 'error', text: `连接失败 (${res.latencyMs}ms)：${res.error ?? '未知错误'}` };
    }).catch((err) => {
      llmTestMessage = { tone: 'error', text: err instanceof Error ? err.message : String(err) };
    });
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
    void withBusy('ollama', async () => {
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
          text: `已读取 ${res.models.length} 个本机 Ollama 模型（其中 ${embCount} 个向量模型，可在输入框下拉选择）。`,
        };
      } else {
        embTestMessage = { tone: 'error', text: `读取 Ollama 失败：${res.error ?? '请确认 ollama serve 已启动'}` };
      }
    });
  });

  document.getElementById('embed-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    captureModelsFormInputs();
    if (!draft) return;
    if (draft.embProvider !== 'none' && !form.reportValidity()) {
      return;
    }
    const d = draft;
    const embPayload: Record<string, unknown> =
      d.embProvider === 'none'
        ? { enabled: false, provider: 'none' }
        : {
            enabled: true,
            provider: d.embProvider,
            baseUrl: d.embBaseUrl.trim(),
            model: d.embModel.trim(),
            apiKeyEnv: d.embApiKeyEnv.trim(),
            apiKeyAction: d.embClearApiKey ? 'clear' : d.embNewApiKey.trim() ? 'set' : 'keep',
            ...(d.embNewApiKey.trim() ? { apiKey: d.embNewApiKey.trim() } : {}),
            minSimilarity: d.embMinSimilarity,
            timeoutMs: d.embTimeoutMs,
            batchSize: d.embBatchSize,
          };

    void withBusy('save-emb', async () => {
      await transport.call('save_config', { embedding: embPayload });
      await loadDashboardState(true);
      embTestMessage = { tone: 'ok', text: 'V2 语义向量配置已保存并热重载生效。' };
      showToast('向量配置已保存', 'ok');
    }).catch((err) => {
      embTestMessage = { tone: 'error', text: err instanceof Error ? err.message : String(err) };
    });
  });

  document.querySelector('[data-action="test-embedding"]')?.addEventListener('click', () => {
    captureModelsFormInputs();
    if (!draft) return;
    const d = draft;
    void withBusy('test-emb', async () => {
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
        apiKeyAction: d.embClearApiKey ? 'clear' : d.embNewApiKey.trim() ? 'set' : 'keep',
        ...(d.embNewApiKey.trim() ? { apiKey: d.embNewApiKey.trim() } : {}),
        minSimilarity: d.embMinSimilarity,
      });
      embTestMessage = res.ok
        ? { tone: 'ok', text: `向量推理成功 (${res.latencyMs}ms) · ${res.model ?? d.embModel} 输出 ${res.dims} 维向量。` }
        : { tone: 'error', text: `向量测试失败 (${res.latencyMs}ms)：${res.error ?? '未知错误'}` };
    }).catch((err) => {
      embTestMessage = { tone: 'error', text: err instanceof Error ? err.message : String(err) };
    });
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
      showToast('版本快照与同步配置已保存', 'ok');
    }).catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
  });

  document.querySelectorAll<HTMLInputElement>('input[name="uiTheme"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      applyStandaloneColorScheme(radio.value as 'system' | 'light' | 'dark');
    });
  });

  // Recall lab
  document.getElementById('recall-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    recallForm.query = (document.getElementById('recall-query') as HTMLInputElement | null)?.value ?? '';
    recallForm.cwd = (document.getElementById('recall-cwd') as HTMLInputElement | null)?.value ?? '';
    recallForm.domain = (document.getElementById('recall-domain') as HTMLSelectElement | null)?.value ?? '';
    recallForm.depth = Number((document.getElementById('recall-depth') as HTMLSelectElement | null)?.value ?? '1');
    recallForm.asOf = (document.getElementById('recall-as-of') as HTMLInputElement | null)?.value ?? '';
    recallForm.includeArchived = Boolean((document.getElementById('recall-archived') as HTMLInputElement | null)?.checked);
    recallForm.includePrivate = Boolean((document.getElementById('recall-private') as HTMLInputElement | null)?.checked);

    if (!recallForm.query.trim()) {
      showToast('请输入测试查询语句', 'error');
      return;
    }

    void withBusy('recall', async () => {
      recallResult = await transport.call<RecallSimulationResponse>('simulate_recall', {
        query: recallForm.query,
        cwd: recallForm.cwd || undefined,
        domain: recallForm.domain || undefined,
        depth: recallForm.depth,
        asOf: recallForm.asOf || undefined,
        includeArchived: recallForm.includeArchived,
        includePrivate: recallForm.includePrivate,
      });
    }).catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
  });

  // Note preview buttons (in Recall Lab & Archive)
  document.querySelectorAll<HTMLButtonElement>('[data-action="preview-note"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.target;
      if (!target) return;
      void transport
        .call<{ note: { title: string; relPath: string; body: string; meta: { status: string; domain: string } } }>(
          'preview_note',
          { target, includePrivate: true },
        )
        .then((res) => {
          openPreviewDialog(
            res.note.title,
            `${res.note.relPath} · ${res.note.meta.domain} · ${res.note.meta.status}`,
            res.note.body,
          );
        })
        .catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
    });
  });

  // Archive controls
  document.getElementById('archive-private')?.addEventListener('change', (e) => {
    archiveIncludePrivate = (e.target as HTMLInputElement).checked;
    historyPage = 1;
    revisionDetailsCache.clear();
    void withBusy('archive', () => loadArchiveAndGit()).catch((err) =>
      showToast(err instanceof Error ? err.message : String(err), 'error'),
    );
  });

  document.querySelector('[data-action="refresh-archive"]')?.addEventListener('click', () => {
    void withBusy('archive', () => loadArchiveAndGit()).catch((err) =>
      showToast(err instanceof Error ? err.message : String(err), 'error'),
    );
  });

  document.querySelectorAll<HTMLButtonElement>('[data-action="restore-archive"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.target;
      const title = btn.dataset.title || target;
      if (!target) return;
      void (async () => {
        const ok = await openConfirmDialog({
          title: '还原归档记忆',
          body: `将「${title}」移回活跃目录并恢复为 active 状态，同时清除失效时间与替代标记？`,
          confirmLabel: '确认还原',
        });
        if (!ok) return;
        await withBusy('archive', async () => {
          await transport.call('restore_archive', { target });
          await Promise.all([loadDashboardState(false), loadArchiveAndGit()]);
          showToast(`已还原「${title}」`, 'ok');
        });
      })().catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-action="delete-archive"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.target;
      const title = btn.dataset.title || target;
      if (!target) return;
      void (async () => {
        const ok = await openConfirmDialog({
          title: '永久删除笔记',
          body: `确定要永久删除「${title}」(${target}) 吗？删除后仍可在下方本地快照历史中找回。`,
          confirmLabel: '永久删除',
          danger: true,
        });
        if (!ok) return;
        await withBusy('archive', async () => {
          await transport.call('delete_note', { target });
          await Promise.all([loadDashboardState(false), loadArchiveAndGit()]);
          showToast(`已删除「${title}」`, 'ok');
        });
      })().catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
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
        `已清理 ${res.deletedRevisions} 条旧快照与 ${res.deletedBlobs} 个孤儿块，当前剩余 ${res.remainingRevisions} 条 (${formatBytes(res.remainingCompressedBytes)})`,
        'ok',
      );
    }).catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
  });

  document.querySelector('[data-action="open-web-ui"]')?.addEventListener('click', () => {
    void withBusy('open-web', async () => {
      const canHostOpen = rawTransport.canOpenLink();
      const res = await transport.call<{ url: string; opened: boolean }>('open_web_ui', {
        tab: activeTab,
        openBrowser: !canHostOpen,
      });
      if (canHostOpen) {
        const hostOpened = await rawTransport.openLink(res.url).catch(() => false);
        if (!hostOpened) {
          await transport.call('open_web_ui', { tab: activeTab, openBrowser: true });
        }
      }
      showToast(`已在浏览器打开网页面板：${res.url}`, 'ok');
    }).catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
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
        showToast(err instanceof Error ? err.message : String(err), 'error'),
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
      void withBusy('git-detail', async () => {
        selectedCommitDetail = await transport.call<GitCommitDetailView>('git_commit_detail', { hash });
      }).catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-action="git-restore-file"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const hash = btn.dataset.hash;
      const relPath = btn.dataset.path;
      if (!hash || !relPath) return;
      void (async () => {
        const ok = await openConfirmDialog({
          title: '从历史快照恢复文件',
          body: `将 ${relPath} 恢复为提交 ${hash.slice(0, 7)} 时的内容？恢复后会自动重建索引并提交一条新的恢复快照。`,
          confirmLabel: '确认恢复',
        });
        if (!ok) return;
        await withBusy('archive', async () => {
          await transport.call('git_restore_file', { hash, relPath });
          await Promise.all([loadDashboardState(false), loadArchiveAndGit()]);
          showToast(`已恢复 ${relPath}`, 'ok');
        });
      })().catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
    });
  });
}

async function boot(): Promise<void> {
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

  // Listen for cross-tab color-scheme updates in standalone browser mode
  if (transport.mode === 'web-http') {
    window.addEventListener('storage', (e) => {
      if (e.key === 'obsidiary-color-scheme') {
        const next = e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : 'system';
        applyStandaloneColorScheme(next);
      }
    });
  }

  transport.onInitialState((payload) => {
    if (payload && typeof payload === 'object' && 'config' in payload && 'doctor' in payload) {
      state = payload as DashboardState;
      syncDraftFromState(state);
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
    if (activeTab === 'archive' && !archiveLoaded) {
      await loadArchiveAndGit();
    }
    render();
  } catch (err) {
    const root = document.getElementById('app');
    if (root) {
      root.innerHTML = `<div class="boot-state">连接 Obsidiary 控制面失败：${esc(err instanceof Error ? err.message : String(err))}</div>`;
    }
  }
}

void boot();
