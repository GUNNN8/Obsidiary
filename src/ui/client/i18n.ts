import type { DreamGateView } from './types.js';

export type UiLocale = 'zh-CN' | 'en';
export type UiLocalePreference = 'auto' | UiLocale;

export const LOCALE_STORAGE_KEY = 'obsidiary-locale';

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface ElementLike {
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  open?: boolean;
}

interface DocumentLike {
  documentElement: { lang: string };
  title: string;
  getElementById(id: string): ElementLike | null;
}

interface WindowLike {
  location?: {
    search?: string;
    pathname?: string;
    hash?: string;
  };
  history?: {
    replaceState(data: unknown, unused: string, url?: string | URL | null): void;
  };
}

interface NavigatorLike {
  languages?: readonly string[];
  language?: string;
}

interface BrowserGlobals {
  window?: WindowLike;
  document?: DocumentLike;
  localStorage?: StorageLike;
  navigator?: NavigatorLike;
}

function getBrowserGlobals(): BrowserGlobals {
  return globalThis as unknown as BrowserGlobals;
}

let currentPreference: UiLocalePreference = 'auto';
let currentLocale: UiLocale = 'zh-CN';

export function normalizeLocaleTag(raw: string | null | undefined): UiLocale | null {
  const clean = raw?.trim().toLowerCase().replace(/_/g, '-');
  if (!clean) return null;
  if (clean === 'zh' || clean === 'cn' || clean.startsWith('zh-')) return 'zh-CN';
  if (clean === 'en' || clean.startsWith('en-')) return 'en';
  return null;
}

export function detectBrowserLocale(): UiLocale {
  try {
    const nav = getBrowserGlobals().navigator;
    const candidates: string[] = [];
    if (Array.isArray(nav?.languages)) {
      candidates.push(...nav.languages);
    }
    if (typeof nav?.language === 'string' && nav.language) {
      candidates.push(nav.language);
    }
    for (const tag of candidates) {
      const normalized = normalizeLocaleTag(tag);
      if (normalized) return normalized;
    }
  } catch {
    // ignore in restricted environments
  }
  return 'en';
}

export function readStoredLocalePreference(): UiLocalePreference {
  try {
    const raw = getBrowserGlobals().localStorage?.getItem(LOCALE_STORAGE_KEY);
    const normalized = normalizeLocaleTag(raw);
    if (normalized) return normalized;
  } catch {
    // ignore in sandboxed iframes without storage access
  }
  return 'auto';
}

export function resolveUiLocale(pref: UiLocalePreference = currentPreference): UiLocale {
  if (pref === 'zh-CN' || pref === 'en') return pref;
  return detectBrowserLocale();
}

function clearLangQueryParam(): void {
  try {
    const win = getBrowserGlobals().window;
    const loc = win?.location;
    const hist = win?.history;
    if (!loc || !hist || typeof hist.replaceState !== 'function') return;
    const search = loc.search ?? '';
    if (!search) return;
    const sp = new URLSearchParams(search);
    if (!sp.has('lang')) return;
    sp.delete('lang');
    const nextSearch = sp.toString();
    const pathname = loc.pathname ?? '/';
    const hash = loc.hash ?? '';
    const nextUrl = `${pathname}${nextSearch ? `?${nextSearch}` : ''}${hash}`;
    hist.replaceState(null, '', nextUrl);
  } catch {
    // ignore in sandboxed iframes without history access
  }
}

export function initUiLocale(search: string = getBrowserGlobals().window?.location?.search ?? ''): UiLocale {
  let queryLocale: UiLocale | null = null;
  try {
    const sp = new URLSearchParams(search);
    queryLocale = normalizeLocaleTag(sp.get('lang'));
  } catch {
    // ignore malformed query string
  }

  const stored = readStoredLocalePreference();
  if (queryLocale) {
    currentPreference = queryLocale;
    currentLocale = queryLocale;
  } else {
    currentPreference = stored;
    currentLocale = resolveUiLocale(stored);
  }
  applyDocumentLocale(currentLocale);
  return currentLocale;
}

export function getUiLocale(): UiLocale {
  return currentLocale;
}

export function getUiLocalePreference(): UiLocalePreference {
  return currentPreference;
}

export function isEn(): boolean {
  return currentLocale === 'en';
}

export function pick<T = string>(zh: T, en: T): T {
  return currentLocale === 'en' ? en : zh;
}

export function setUiLocalePreference(
  pref: UiLocalePreference,
  options?: { persist?: boolean },
): UiLocale {
  currentPreference = pref;
  currentLocale = resolveUiLocale(pref);

  if (options?.persist !== false) {
    try {
      const storage = getBrowserGlobals().localStorage;
      if (pref === 'auto') {
        storage?.removeItem(LOCALE_STORAGE_KEY);
      } else {
        storage?.setItem(LOCALE_STORAGE_KEY, pref);
      }
    } catch {
      // ignore storage errors in sandboxed iframes
    }
    clearLangQueryParam();
  }

  applyDocumentLocale(currentLocale);
  return currentLocale;
}

export function syncStaticShellLocale(): void {
  const doc = getBrowserGlobals().document;
  if (!doc) return;
  doc.documentElement.lang = currentLocale;
  doc.title = pick('Obsidiary 控制面板', 'Obsidiary Control Plane');

  const setText = (id: string, zh: string, en: string) => {
    const el = doc.getElementById(id);
    if (el) el.textContent = pick(zh, en);
  };

  const toastRegion = doc.getElementById('toast-region');
  if (toastRegion) {
    toastRegion.setAttribute('aria-label', pick('通知', 'Notifications'));
  }

  setText('toast-close-btn', '关闭', 'Close');
  setText('confirm-cancel', '取消', 'Cancel');
  setText('preview-close-btn', '关闭', 'Close');
  setText('vault-mgr-title', '工作区专属记忆库', 'Workspace Vaults');
  setText(
    'vault-mgr-sub',
    '每个工作区至多绑定 1 个物理隔离库，默认存于工作区外部目录、跟随全局策略并自动注册 Obsidian 列表。',
    'Bind up to 1 physically isolated vault per workspace. Stored outside the repo by default, inherits global model policies, and auto-registers in Obsidian.',
  );
  setText('vault-mgr-close-btn', '关闭', 'Close');

  // Update default titles only when dialogs are closed so open dialog content stays intact
  const confirmDlg = doc.getElementById('confirm-dialog');
  if (confirmDlg && !confirmDlg.open) {
    setText('confirm-title', '确认操作', 'Confirm Action');
    setText('confirm-ok', '确认', 'Confirm');
  }
  const previewDlg = doc.getElementById('preview-dialog');
  if (previewDlg && !previewDlg.open) {
    setText('preview-title', '笔记预览', 'Note Preview');
  }
}

function applyDocumentLocale(locale: UiLocale): void {
  currentLocale = locale;
  syncStaticShellLocale();
}

export function localizeDreamGateReason(gate: DreamGateView): string {
  if (currentLocale !== 'en') return gate.reason;
  if (gate.eligible) {
    return `All 4 gates satisfied (${gate.changedNotesSinceLastDream} changed notes, ${gate.pendingDailyCount} pending daily logs).`;
  }
  if (gate.blockedBy === 'write_quiescence' || gate.reason.includes('写入静默冷却中')) {
    return `Write quiescence cooldown (${gate.secondsSinceLastWrite ?? 0}s since last write; requires ${gate.quiescenceSeconds ?? 45}s quiet).`;
  }
  if (gate.blockedBy === 'time_gate' || gate.reason.includes('距上次 Dream 仅')) {
    return `Only ${gate.hoursSinceLastDream ?? 0}h since last Dream (minimum ${gate.minHours}h).`;
  }
  if (gate.blockedBy === 'scan_throttle' || gate.reason.includes('距上次门控检查仅')) {
    const minsMatch = /仅\s*([\d.]+)\s*分钟/.exec(gate.reason);
    const mins = minsMatch ? minsMatch[1] : '?';
    return `Last gate check was ${mins} min ago (throttle window: ${gate.scanThrottleMinutes} min).`;
  }
  if (gate.blockedBy === 'signal_gate' || gate.reason.includes('增量信号不足')) {
    return `Insufficient incremental signal (${gate.changedNotesSinceLastDream}/${gate.minChangedNotes} changed notes, ${gate.pendingDailyCount}/${gate.minPendingDaily} pending daily logs).`;
  }
  if (gate.blockedBy === 'lock_busy' || gate.reason.includes('已有 Dream 进程正在运行')) {
    return `Another Dream worker is currently running (PID ${gate.lockHolderPid ?? '?'}).`;
  }
  return gate.reason;
}

export function localizeAgentDetail(detail: string): string {
  if (currentLocale !== 'en') return detail;

  if (detail === '已安装插件配置（MCP + MCP App + 3 钩子 + Rules + Skill）') {
    return 'Plugin installed (MCP + MCP App + 3 hooks + Rules + Skill)';
  }
  if (detail === '检测到 ~/.gemini/config 目录') {
    return 'Detected ~/.gemini/config directory';
  }
  if (detail === '未检测到本机目录（勾选后仍可预创建）') {
    return 'Local directory not detected (can still pre-create if selected)';
  }
  if (detail === '未检测到本机目录') {
    return 'Local directory not detected';
  }
  if (detail === '检测到 ~/.dsh 目录') {
    return 'Detected ~/.dsh directory';
  }
  if (detail.startsWith('已接入 cordis.patch.yml、dsh-obsidiary 原生插件（')) {
    const profMatch = /原生插件（([^）]+)）/.exec(detail);
    const profiles = profMatch?.[1]?.split('，')[0] ?? '';
    return `Connected cordis.patch.yml, native dsh-obsidiary plugin (${profiles}: sidebar panel + /obsidiary + dual-vault hot index + Pre-Recall + Auto-Dream + Tier 2), and shared Skill (zero AGENTS.md intrusion)`;
  }
  if (detail.startsWith('已接入 cordis.patch.yml 与共享 Skill')) {
    return 'Connected cordis.patch.yml and shared Skill (zero AGENTS.md intrusion; run connect to install dsh-obsidiary into initialized profiles)';
  }
  if (detail === '检测到 ~/.claude 配置目录（覆盖 CLI / VS Code / Desktop Code 模式）') {
    return 'Detected ~/.claude config directory (covers CLI / VS Code / Desktop Code)';
  }
  if (detail.startsWith('已接入 MCP') && detail.includes('rules/obsidiary.md')) {
    const parts = ['MCP'];
    if (detail.includes('原生 3 钩子')) parts.push('3 native hooks (Pre-Recall + Auto-Dream 2.1)');
    else if (detail.includes('部分钩子')) parts.push('partial hooks');
    parts.push('standalone rules/obsidiary.md (zero CLAUDE.md intrusion)');
    if (detail.includes('/obsidiary 面板命令')) parts.push('/obsidiary command');
    if (detail.includes('Skill')) parts.push('Skill');
    return `Connected: ${parts.join(' + ')}`;
  }
  if (detail.startsWith('已写入 claude_desktop_config.json（')) {
    const flavorMatch = /claude_desktop_config\.json（([^；）]+)/.exec(detail);
    const flavor = flavorMatch?.[1] ?? 'desktop';
    return `Configured claude_desktop_config.json (${flavor}; Chat MCP + native SEP-1865 Control Plane)`;
  }
  if (detail.startsWith('检测到 Claude Desktop 配置目录（')) {
    const inner = /配置目录（(.+)）$/.exec(detail)?.[1] ?? '';
    return `Detected Claude Desktop config directory (${inner})`;
  }
  if (detail.startsWith('检测到 ~/.codex 目录')) {
    return 'Detected ~/.codex directory (run /hooks in Codex CLI once to trust & activate hooks)';
  }
  if (detail.startsWith('已接入 config.toml')) {
    const parts = ['config.toml'];
    if (detail.includes('原生 3 钩子')) {
      parts.push('3 native hooks (SessionStart / UserPromptSubmit / Stop, zero AGENTS.md intrusion)');
    } else if (detail.includes('部分钩子')) {
      parts.push('partial hooks');
    }
    if (detail.includes('/prompts:obsidiary')) parts.push('/prompts:obsidiary prompt');
    parts.push('shared Skill');
    return `Connected: ${parts.join(' + ')}. Run /hooks once in Codex CLI to enable automatic hooks.`;
  }
  return detail;
}

export function localizePreRecallSkipReason(reason?: string): string {
  if (currentLocale !== 'en') return reason || '未触发自动预召回。';
  if (!reason) return 'Auto Pre-Recall was not triggered.';
  if (reason.includes('输入过短') || reason.includes('护栏 2')) {
    return 'Skipped by Guard 2: input too short (<4 chars), slash command, or trivial acknowledgement.';
  }
  if (reason.includes('无笔记满足自动预召回')) {
    return 'No notes passed the Auto Pre-Recall high-relevance thresholds.';
  }
  return reason;
}

export function localizePreRecallCandidateReason(reason: string): string {
  if (currentLocale !== 'en') return reason;
  if (reason.startsWith('非活跃状态')) {
    const st = /\(([^)]+)\)/.exec(reason)?.[1] ?? '';
    return `Inactive status (${st})`;
  }
  if (reason === '临时流水/捕获草稿不直接参与预召回') {
    return 'Daily log / inbox draft excluded from Pre-Recall';
  }
  const scoreLow = /^综合分\s*([\d.]+)\s*低于阈值\s*([\d.]+)/.exec(reason);
  if (scoreLow) {
    return `Final score ${scoreLow[1]} below threshold ${scoreLow[2]}`;
  }
  const capHit = /最多\s*(\d+)\s*篇/.exec(reason);
  if (reason.startsWith('超出单次预召回上限') && capHit) {
    return `Exceeded per-turn Pre-Recall cap (max ${capHit[1]} notes)`;
  }
  if (reason.startsWith('通过：')) {
    const body = reason
      .slice(3)
      .replace(/精确短语\(/g, 'Exact phrase (')
      .replace(/强词法\(/g, 'Strong lexical (')
      .replace(/强向量\(/g, 'Strong vector (')
      .replace(/真实边 PPR\(/g, 'Graph PPR (');
    return `Passed: ${body}`;
  }
  if (reason.includes('向量(')) {
    return reason
      .replace(/弱词法命中\(/g, 'Weak lexical (')
      .replace(/词覆盖=/g, 'terms=')
      .replace(/无强词面命中/g, 'No strong lexical hit')
      .replace(/上游种子未过门控\(已拦截连锁 PPR\)/g, 'Seed below gate (chained PPR blocked)')
      .replace(/有效边 PPR\(/g, 'Graph PPR (')
      .replace(/向量\(/g, 'Vector (')
      .replace(/\(无\)/g, '(none)')
      .replace(/，/g, ', ');
  }
  return reason;
}

export function localizeBackendMessage(msg: string): string {
  if (currentLocale !== 'en') return msg;
  const trimmed = msg.trim();
  const stripped = trimmed.replace(/^\[[A-Z_]+\]\s+/, '');
  const exactMap: Record<string, string> = {
    '启用 Tier 1 LLM 需要同时填写 Base URL 和 Model':
      'Tier 1 LLM requires both Base URL and Model.',
    '启用语义向量检索需要同时填写端点 URL 和模型名':
      'Semantic embeddings require both Endpoint URL and Model.',
    '请先填写 Base URL 和 Model 再测试连接。':
      'Enter both Base URL and Model before testing the connection.',
    '非本机端点必须填写 API Key 或有效的环境变量名。':
      'Remote endpoints require an inline API key or a valid environment variable name.',
    '当前语义向量后端为关闭状态（none）。':
      'Semantic embedding backend is currently disabled (none).',
    '请填写端点地址与向量模型名称。':
      'Enter both Endpoint URL and Embedding Model name.',
    '远程向量端点缺少 API Key。':
      'Remote embedding endpoint is missing an API key.',
    '模型返回了空向量。':
      'The model returned an empty embedding vector.',
    '请填写要绑定的工作区目录路径':
      'Please enter the workspace directory path to bind.',
    '不能把全局公共 Vault 目录本身注册为工作区专属库':
      'Cannot register the global public Vault directory itself as a workspace vault.',
    '不能把全局公共 Vault 目录或其上下级目录注册为工作区专属库':
      'Cannot register or nest the global public Vault directory as a workspace vault.',
    '工作区专属库路径不能与全局公共 Vault 路径相同':
      'Workspace vault path cannot be the same as the global public Vault path.',
    '工作区专属库路径不能与全局公共 Vault 路径相同或嵌套重叠':
      'Workspace vault path cannot equal or nest with the global public Vault path.',
    '端点域名已变更，出于安全考虑不会向新地址复用旧的已保存 API Key；请重新填写 API Key 或环境变量名。':
      'Endpoint origin changed. For security, the previously saved API key will not be reused for a different host — enter a new API key or bind an env variable.',
    '本地网页面板未启动，可在终端运行 obsidiary ui 打开。':
      'Local Web UI server is not running. Start it with `obsidiary ui`.',
    '请先完成上方 Vault 初始化，再接入本机 AI 客户端。':
      'Initialize the Vault above before connecting local AI clients.',
    '请至少选择一个要卸载的客户端目标。':
      'Select at least one client target to disconnect.',
    '该笔记为私密笔记，请勾选「包含私密笔记」后预览。':
      'This note is private. Check "Include private" to preview it.',
    '请至少选择一条要删除的历史快照':
      'Select at least one snapshot revision to delete.',
    '已同步从 Obsidian 仓库列表移除（检测到 Obsidian 正在运行，若重启后仍残留，关闭 Obsidian 后再次移除或手动移除即可）。':
      'Removed from Obsidian vault list (Obsidian is running; if it still appears after restart, quit Obsidian and remove it again or remove it manually).',
    '已同步从 Obsidian 仓库列表移除。':
      'Removed from Obsidian vault list.',
    '已自动写入 Obsidian 仓库列表（检测到 Obsidian 正在运行：退出时可能覆盖外部修改，若下次打开未看到，请关闭 Obsidian 后执行 `obsidiary vault sync-obsidian`）。':
      'Added to Obsidian vault list (Obsidian is running and may overwrite external edits on exit; if missing on next launch, quit Obsidian and run `obsidiary vault sync-obsidian`).',
    '已自动注册到 Obsidian 仓库列表，打开 Obsidian 左下角即可直接切换。':
      "Registered in Obsidian vault list — switch directly from Obsidian's vault switcher.",
    'Obsidian 仓库列表中已存在该目录。':
      "Vault directory is already in Obsidian's vault list.",
  };
  if (exactMap[stripped]) return exactMap[stripped]!;

  let m: RegExpExecArray | null;
  if ((m = /^不支持的 URL 协议 "([^"]+)"/.exec(stripped))) {
    return `Unsupported URL protocol "${m[1]}". Only http:// and https:// endpoints are allowed.`;
  }
  if ((m = /^无效的端点 URL：(.+)$/.exec(stripped))) {
    return `Invalid endpoint URL: ${m[1]}`;
  }
  if ((m = /^不支持的环境变量名 "([^"]+)"/.exec(stripped))) {
    return `Unsupported environment variable name "${m[1]}". Only standard model API key variables (e.g. OPENAI_API_KEY, DEEPSEEK_API_KEY, *_API_KEY) are allowed.`;
  }
  if ((m = /^未检测到环境变量\s+(\S+)\s+的值/.exec(stripped))) {
    return `Environment variable ${m[1]} is not set and no inline API key was provided.`;
  }
  if ((m = /^未检测到环境变量\s+(\S+)，且未配置直存/.exec(stripped))) {
    return `Environment variable ${m[1]} is not set and no inline API key is configured.`;
  }
  if ((m = /^未找到工作区专属库：(.+)$/.exec(stripped))) {
    return `Workspace vault not found: ${m[1]}`;
  }
  if ((m = /^目标记忆库目录 "([^"]+)" 已被专属库 "@([^"]+)" 占用/.exec(stripped))) {
    return `Target vault directory "${m[1]}" is already used by workspace vault "@${m[2]}".`;
  }
  if ((m = /^目标记忆库目录 "([^"]+)" 与专属库 "@([^"]+)"/.exec(stripped))) {
    return `Target vault directory "${m[1]}" overlaps or nests with workspace vault "@${m[2]}".`;
  }
  if ((m = /^(?:目标)?记忆库(?:目录|路径) "([^"]+)" 与(?:已有)?专属库 "@([^"]+)"/.exec(stripped))) {
    return `Target vault path "${m[1]}" overlaps or nests with workspace vault "@${m[2]}".`;
  }
  if ((m = /^工作区(?:目录|路径) "([^"]+)" 与(?:已绑定工作区|已有专属库|专属库) "@([^"]+)"/.exec(stripped))) {
    return `Workspace path "${m[1]}" overlaps or nests with workspace vault "@${m[2]}".`;
  }
  if ((m = /^工作区(?:目录|路径) "([^"]+)" 不能与全局公共 Vault/.exec(stripped))) {
    return `Workspace directory "${m[1]}" cannot equal or nest with the global public Vault.`;
  }
  if ((m = /^工作区专属库路径 "([^"]+)" 不能与全局公共 Vault/.exec(stripped))) {
    return `Workspace vault path "${m[1]}" cannot equal or nest with the global public Vault.`;
  }
  if (/^工作区专属库路径不能与全局公共 Vault/.test(stripped)) {
    return 'Workspace vault path cannot equal or nest with the global public Vault path.';
  }
  if (/^不能把全局公共 Vault.*注册为工作区专属库/.test(stripped)) {
    return 'Cannot register or nest the global public Vault directory as a workspace vault.';
  }
  if (/^工作区(?:目录|路径)不能与全局公共 Vault/.test(stripped)) {
    return 'Workspace directory cannot equal or nest with the global public Vault path.';
  }
  if ((m = /^未找到笔记：(.+)$/.exec(stripped))) {
    return `Note not found: ${m[1]}`;
  }
  if ((m = /^未找到历史快照 #(\d+)$/.exec(stripped))) {
    return `Snapshot revision #${m[1]} not found.`;
  }
  if (stripped.startsWith('请至少选择一个有效的接入目标')) {
    return 'Select at least one valid client target to connect.';
  }
  if (stripped.startsWith('无效的引擎模式：')) {
    return `Invalid engine mode: ${stripped.slice('无效的引擎模式：'.length)}`;
  }
  if (stripped.startsWith('无效的 Auto-Dream 策略：')) {
    return `Invalid Auto-Dream policy: ${stripped.slice('无效的 Auto-Dream 策略：'.length)}`;
  }
  if (stripped.startsWith('无效的语义向量策略：')) {
    return `Invalid embedding policy: ${stripped.slice('无效的语义向量策略：'.length)}`;
  }
  return msg;
}
