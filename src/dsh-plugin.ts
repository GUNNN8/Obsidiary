import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import {
  getUserConfigPath,
  normalizeFsPath,
  resolveConfig,
  resolveEffectiveWorkspaceVaultPolicies,
  resolveWorkspaceVaultConfig,
  toForwardSlash,
  type ObsidiaryConfig,
} from './config.js';
import {
  isDreamPendingNotifyDue,
  markDreamPendingNotified,
  readDreamPending,
} from './governance/dream-gate.js';
import { resolveDreamTier } from './governance/dream-llm.js';
import type { DreamWorkerTrigger } from './governance/dream-worker.js';
import { ObsidiaryService } from './governance/service.js';
import {
  findWorkspaceVaultByCwd,
  listWorkspaceVaults,
  WorkspaceVaultRouter,
} from './governance/workspace-vaults.js';
import { runPreRecallForPrompt } from './hooks/pre-recall-core.js';
import { buildDualVaultSessionStartData } from './hooks/session-start-core.js';
import { evaluateAndSpawnStopDream } from './hooks/stop-dream-core.js';
import { buildTier2DelegationLines } from './hooks/tier2-delegation.js';
import { handleControlPlaneAction } from './ui/controller.js';
import { computeUiBuildFingerprint, loadDashboardHtml } from './ui/html-loader.js';
import { openBrowserUrl } from './ui/http-server.js';
import { stripVolatileHotHeader } from './vault/hot-index.js';
import type { WorkspaceVaultBinding } from './types.js';

export const name = 'obsidiary-bridge';
export const inject = ['systemPrompt', 'agents'] as const;

export interface DshSessionHeaderLike {
  readonly cwd?: string;
  readonly origin?: string;
  readonly delegationDepth?: number;
}

export interface DshSessionLike {
  readonly header?: DshSessionHeaderLike;
}

export interface DshAgentLike {
  readonly id: string;
  readonly session?: DshSessionLike;
}

export interface DshTextBlock {
  readonly type: 'text';
  readonly text: string;
}

export interface DshContentBlockLike {
  readonly type: string;
  readonly text?: string;
}

export interface DshMessageSourceLike {
  readonly kind: string;
  readonly form?: 'notice' | 'instructions' | 'catalog' | 'snapshot' | 'relay' | 'recall';
  readonly summary?: string;
}

export interface DshUserMessageLike {
  readonly id: string;
  readonly role: 'user';
  readonly content: readonly DshContentBlockLike[];
  readonly source: DshMessageSourceLike;
}

export type DshPreStepDecisionLike =
  | { readonly kind: 'reject' }
  | {
      readonly kind: 'enter';
      readonly messages: DshUserMessageLike[];
      readonly startsRequestSeries?: true;
    };

export interface DshAssembleContextLike {
  readonly agent?: DshAgentLike;
  readonly session?: DshSessionLike;
}

export interface DshPromptSectionDef {
  readonly name: string;
  readonly order: number;
  readonly text: string | ((context: DshAssembleContextLike) => string);
  readonly interpolate?: boolean;
  readonly retirement?: string;
}

export interface DshWorkingDirectoryServiceLike {
  get?(session: DshSessionLike): string | undefined;
}

export interface DshWebRouteLike {
  readonly kind: 'exact' | 'prefix';
  readonly path: string;
  readonly handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => void | Promise<void>;
  readonly auth?: 'anonymous' | 'required' | 'deny';
}

export interface DshWebServerServiceLike {
  register(route: DshWebRouteLike): () => void;
}

export interface DshCommandInvocationLike {
  readonly rawInput: string;
  readonly agent?: DshAgentLike;
  readonly signal?: AbortSignal;
}

export interface DshCommandResultLike {
  readonly kind: 'success' | 'error';
  readonly text: string;
}

export interface DshCommandsServiceLike {
  register(def: {
    readonly definitionId?: string;
    readonly name: string;
    readonly description: string;
    readonly handler: (
      invocation: DshCommandInvocationLike,
    ) => DshCommandResultLike | Promise<DshCommandResultLike>;
  }): () => void;
}

export interface DshOptionalChildContextLike {
  readonly webServer?: DshWebServerServiceLike;
  readonly commands?: DshCommandsServiceLike;
  effect?(callback: () => void | (() => void)): unknown;
}

export interface DshPluginContext {
  readonly systemPrompt: {
    section(def: DshPromptSectionDef): unknown;
  };
  get?(name: 'workingDirectory'): DshWorkingDirectoryServiceLike | undefined;
  inject?(
    deps: readonly string[],
    callback: (childCtx: DshOptionalChildContextLike) => void,
  ): unknown;
  on(
    event: 'agent/created',
    listener: (payload: { agent: DshAgentLike; source?: string; signal?: AbortSignal }) => void | Promise<void>,
  ): unknown;
  on(
    event: 'agent/disposed',
    listener: (payload: { agent: DshAgentLike }) => void,
  ): unknown;
  on(
    event: 'agent/pre-step',
    listener: (
      payload: {
        agent: DshAgentLike;
        messages: DshUserMessageLike[];
        turn: number;
        step: number;
        signal?: AbortSignal;
      },
      next: () => Promise<DshPreStepDecisionLike>,
    ) => Promise<DshPreStepDecisionLike>,
  ): unknown;
  on(
    event: 'agent/turn-stopping',
    listener: (payload: {
      agent: DshAgentLike;
      turn: number;
      signal?: AbortSignal;
    }) => void | Promise<void>,
  ): unknown;
  effect?(callback: () => void | (() => void)): unknown;
}

export interface DshPluginConfig {
  vaultPath?: string;
  projectRoot?: string;
  /** Optional overrides primarily used by automated tests. */
  spawnWorker?: (params: {
    vaultPath: string;
    trigger: DreamWorkerTrigger;
    workerScriptPath?: string;
  }) => boolean;
  now?: () => number;
}

export const DSH_PANEL_ROUTE_PREFIX = '/obsidiary-panel';
const MAX_PANEL_BODY_BYTES = 1024 * 1024; // 1 MiB
const MAX_CACHE_ENTRIES = 64;
const CONTEXT_SUMMARY_MAX_CHARS = 120;

function writePanelJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function isSameOriginPanelRequest(req: http.IncomingMessage): boolean {
  const secFetchSiteRaw = req.headers['sec-fetch-site'];
  const secFetchSite =
    typeof secFetchSiteRaw === 'string' ? secFetchSiteRaw.trim().toLowerCase() : '';
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false;
  }
  const originRaw = req.headers.origin;
  const origin = typeof originRaw === 'string' ? originRaw.trim() : '';
  if (!origin) return true;
  const hostRaw = req.headers.host;
  const host = typeof hostRaw === 'string' ? hostRaw.trim().toLowerCase() : '';
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    return parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

async function readPanelJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_PANEL_BODY_BYTES) {
      throw new Error('Request payload exceeds 1 MiB limit');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function resolveDefaultUiUrl(tab?: string): string {
  const envPort = process.env.OBSIDIARY_UI_PORT?.trim();
  const port =
    envPort && Number.isFinite(Number(envPort))
      ? Math.max(1, Math.min(65535, Math.floor(Number(envPort))))
      : 4319;
  const base = `http://127.0.0.1:${port}`;
  return tab ? `${base}/?tab=${tab}` : base;
}

function boundSummary(summary: string): string {
  return summary.length <= CONTEXT_SUMMARY_MAX_CHARS
    ? summary
    : `${summary.slice(0, CONTEXT_SUMMARY_MAX_CHARS - 1)}…`;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) {
      deepFreeze(v);
    }
  }
  return value;
}

function safeStatMtimeMs(filePath: string): number {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return -1;
  }
}

function putBoundedCache(cache: Map<string, string>, key: string, value: string): void {
  if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(key)) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

export function isSubagentSession(agent?: DshAgentLike): boolean {
  const header = agent?.session?.header;
  if (!header) return false;
  return header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0;
}

export function resolveAgentCwd(
  ctx: Pick<DshPluginContext, 'get'>,
  agent?: DshAgentLike,
  sessionFallback?: DshSessionLike,
): string | undefined {
  const session = agent?.session ?? sessionFallback;
  if (session) {
    try {
      const wd = ctx.get?.('workingDirectory');
      const live = wd?.get?.(session);
      if (typeof live === 'string' && live.trim()) {
        return live.trim();
      }
    } catch {
      // Fall back to immutable session header cwd
    }
  }
  const headerCwd = session?.header?.cwd;
  return typeof headerCwd === 'string' && headerCwd.trim() ? headerCwd.trim() : undefined;
}

function extractUserInputText(messages: readonly DshUserMessageLike[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    if (msg?.source?.kind !== 'user') continue;
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        parts.push(block.text.trim());
      }
    }
  }
  return parts.join('\n').trim();
}

function createNoticeUserMessage(params: {
  kind: string;
  summary: string;
  text: string;
}): DshUserMessageLike {
  return deepFreeze({
    id: crypto.randomUUID(),
    role: 'user' as const,
    content: [{ type: 'text' as const, text: params.text }],
    source: {
      kind: params.kind,
      form: 'notice' as const,
      summary: boundSummary(params.summary),
    },
  });
}

function buildDshProtocolText(vaultPath: string): string {
  const vp = toForwardSlash(vaultPath);
  return [
    '# Obsidiary 长期记忆协作协议（DeepSeek Harness 原生插件）',
    '',
    `你已接入用户本地共享的 Obsidian 长期记忆库（\`${vp}\`），跨多 AI Agent 共享，当前会话由 \`mcp__obsidiary__*\` 工具与 \`dsh-obsidiary\` 原生上下文通道协同驱动。`,
    '',
    '## 1. 极速直达与主动静默直记（对齐 Claude Auto-Memory）',
    `- **直调 MCP，严禁绕路 Shell**：所有记忆读写删查必须直接调用 \`mcp__obsidiary__*\` 工具（免权限弹窗、毫秒级返回）。**严禁**使用终端命令去扫 \`${vp}\`。`,
    '- **0 轮直答**：系统提示已动态注入热索引（`MEMORY.md` + 命中工作区时的专属库 `@<slug>`），每轮提问前已由 `agent/pre-step` 自动预召回高相关正文（`[Obsidiary Pre-Recall]`）。如果已注入内容**已明确给出答案**，直接作答，不要重复调用 `mcp__obsidiary__memory_recall` 或 `mcp__obsidiary__memory_read`。',
    '- **反问前先查记忆**：热索引仅含简短摘要钩子而非全文。当用户提问隐含个人身份/背景/偏好/设备/既有项目约定且已注入内容未写明细节时，绝不能假定库里没有或直接反问，应先调用 `mcp__obsidiary__memory_recall`（传入 `cwd`）或 `mcp__obsidiary__memory_read(["10-Profile/about-me", "10-Profile/preferences"])` 核实后再答复。',
    '- **主动静默直记（无需用户口头说“记住”）**：对话中只要出现跨会话长期有价值的事实——包括个人身份背景、**经工具刚实测查证的本机硬件/环境配置**、稳定偏好与明确纠偏反馈（`type: "feedback"` 写清 `why` 与 `how_to_apply`）、跨会话复用的架构决策与项目约定（附带 `project` 与 `workspace_paths`）、学习/生活重要近况——若热索引尚未覆盖，直接顺手 1 步调用 `mcp__obsidiary__memory_save`（默认 `mode: "upsert"` 自动无损增量合并，旧方案下线同步调 `mcp__obsidiary__memory_update({ target, superseded_by })` 归档）；不要先读 `SKILL.md`、不要逛 `memory_graph`、不要复查写入文件或大段刷屏播报保存动作。',
    '- **不存什么与 1 步直删**：坚决不存一次性临时报错/调试流水、当前任务进度、读代码/Git 直接可得的仓库事实、密钥凭据或纯知识问答；用户明确要求忘掉/删除时直接 1 步调用 `mcp__obsidiary__memory_delete`。',
    '',
    '## 2. 双库隔离、隐私红线与 Auto-Dream 2.1',
    '- **双轨显式防污染**：当系统提示出现 `[Obsidiary Workspace Vault Active | vault: "<slug>"]` 时，当前工作区内任何写/改/删必须显式传 `vault: "<slug>"`（本项目私有/专属知识）或 `vault: "global"`（跨项目通用个人画像/偏好/硬件），严禁双向污染。',
    '- **非工作区默认隐身**：非本工作区默认忽略所有其他工作区专属库；仅当用户主动点名查阅时，才查 `mcp__obsidiary__memory_vault_list` 并传 `vault + cross_workspace: true`（尊重 `strictLock`）。',
    '- **受控口头建库**：用户明确表达为当前或指定工作区创建独立/隐私记忆库意图时，先确认是否已有库（有则提醒不重复建），向用户讲清未指定的默认配置（默认路径 `~/.obsidiary/vaults/<slug>/`、自动注册 Obsidian、默认策略跟随全局 `inherit`——高隐私零外发可选 `local-only` / `host-tier2` / `off`、默认 `strict_lock: false`）再调 `mcp__obsidiary__memory_vault_create`。',
    '- **隐私与后台做梦**：私密内容必须标 `visibility: "private"`；若轮前注入了 `Auto-Dream 2.1 Tier 2` 待办提示，按提示在后台并行调用 DSH 原生 `subagent` 工具静默消化（不硬编码模型名、收到 `[DREAM_SILENT_OK]` 后不向用户刷屏播报）。',
    '- **可视化控制面板**：DSH Web 左侧栏已内置原生「Obsidiary」全局面板，也支持直接输入 `/obsidiary` 命令；当用户想打开控制面板、查看记忆统计/健康体检、配置 Auto-Dream/向量模型或 API Key、调试检索、恢复快照或管理多端/专属库时，主动调用 `mcp__obsidiary__memory_console({ open_browser: true })` 并附上本地链接 `http://127.0.0.1:4319`。',
  ].join('\n');
}

export function apply(ctx: DshPluginContext, pluginConfig?: DshPluginConfig): void {
  const globalCache = new Map<string, string>();
  const workspaceCache = new Map<string, string>();
  const tier2CheckedAgents = new Set<string>();
  const spawnWorker = pluginConfig?.spawnWorker;
  const nowFn = pluginConfig?.now ?? (() => Date.now());

  let cachedConfigMtime = -2;
  let cachedConfig: ObsidiaryConfig | undefined;
  let cachedBindings: WorkspaceVaultBinding[] = [];

  const getEffectiveState = (): {
    config: ObsidiaryConfig;
    configMtime: number;
    bindings: WorkspaceVaultBinding[];
  } => {
    const cfgPath = getUserConfigPath();
    const cfgMtime = safeStatMtimeMs(cfgPath);
    if (!cachedConfig || cfgMtime !== cachedConfigMtime) {
      cachedConfigMtime = cfgMtime;
      cachedConfig = resolveConfig(
        pluginConfig?.vaultPath
          ? { vaultPath: pluginConfig.vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false }
          : { gitAutoSnapshot: false, syncDshAgentsMd: false },
      );
      cachedBindings = listWorkspaceVaults();
    }
    return {
      config: cachedConfig,
      configMtime: cfgMtime,
      bindings: cachedBindings,
    };
  };

  const getGlobalHotIndexSection = (cwd?: string): string => {
    try {
      const { config, configMtime } = getEffectiveState();
      if (!fs.existsSync(config.vaultPath)) return '';
      const normVault = normalizeFsPath(config.vaultPath);
      const normCwd = cwd ? normalizeFsPath(cwd) : '';
      const memMtime = safeStatMtimeMs(path.join(config.vaultPath, 'MEMORY.md'));
      const idxMtime = safeStatMtimeMs(config.indexPath);
      const cacheKey = `${normVault}|${normCwd}|${memMtime}|${idxMtime}|${configMtime}`;
      const hit = globalCache.get(cacheKey);
      if (hit !== undefined) return hit;

      const data = buildDualVaultSessionStartData({
        config,
        cwd,
        hostKind: 'dsh',
        includeProtocolSummary: false,
        skipTier2: true,
        skipDreamSpawn: true,
        nowMs: nowFn(),
      });
      const text = data?.globalBlock ?? '';
      putBoundedCache(globalCache, cacheKey, text);
      return text;
    } catch {
      return '';
    }
  };

  const getWorkspaceHotIndexSection = (cwd?: string): string => {
    try {
      if (!cwd) return '';
      const { config, configMtime, bindings } = getEffectiveState();
      const wsBinding = findWorkspaceVaultByCwd(cwd, bindings);
      if (!wsBinding || !fs.existsSync(wsBinding.vaultPath)) {
        return '';
      }
      const wsPolicies = resolveEffectiveWorkspaceVaultPolicies(wsBinding);
      const memPath = path.join(wsBinding.vaultPath, 'MEMORY.md');
      const memMtime = safeStatMtimeMs(memPath);
      const cacheKey = `${normalizeFsPath(wsBinding.vaultPath)}|${wsBinding.slug}|${wsPolicies.dreamMode}|${wsPolicies.embeddingMode}|${wsBinding.strictLock}|${memMtime}|${configMtime}`;
      const hit = workspaceCache.get(cacheKey);
      if (hit !== undefined) return hit;

      let hotIndexRaw = '';
      if (memMtime >= 0) {
        hotIndexRaw = fs.readFileSync(memPath, 'utf8');
      } else {
        const wsCfg = resolveWorkspaceVaultConfig(wsBinding, config);
        const wsSvc = new ObsidiaryService(wsCfg, undefined, {
          asyncGit: false,
          asyncEmbeddings: false,
        });
        try {
          hotIndexRaw = wsSvc.bootstrapContext({ includePrivate: false }).hotIndex;
        } finally {
          wsSvc.close();
        }
      }

      const text = [
        `[Obsidiary Workspace Vault Active | vault: "${wsBinding.slug}" | workspace: ${wsBinding.workspacePath} | dreamMode: ${wsPolicies.dreamMode} | embeddingMode: ${wsPolicies.embeddingMode} | strictLock: ${wsBinding.strictLock}]`,
        `以下为当前工作区专属记忆库热索引（物理独立于全局库）。在当前工作区进行任何写/改/删操作时，**必须显式指定 \`vault: "${wsBinding.slug}"\`（本项目私有/专属知识）或 \`vault: "global"\`（跨项目通用个人画像/偏好/硬件）**，严禁双向污染混淆：`,
        '',
        stripVolatileHotHeader(hotIndexRaw).trim(),
      ].join('\n');
      putBoundedCache(workspaceCache, cacheKey, text);
      return text;
    } catch {
      return '';
    }
  };

  // Section 1: Static KV-Cache-friendly protocol (zero jitter)
  const initialVaultPath = getEffectiveState().config.vaultPath;
  const staticProtocolText = buildDshProtocolText(initialVaultPath);
  ctx.systemPrompt.section({
    name: 'obsidiary:protocol',
    order: 9100,
    interpolate: false,
    text: staticProtocolText,
    retirement:
      'The Obsidiary long-term memory plugin has been unloaded; stop applying Obsidiary plugin-specific instructions.',
  });

  // Section 2: Global hot index + cwd project routing (synchronous mtime cache)
  ctx.systemPrompt.section({
    name: 'obsidiary:hot-index',
    order: 9110,
    interpolate: false,
    text: (context) => getGlobalHotIndexSection(resolveAgentCwd(ctx, context.agent, context.session)),
    retirement: 'The Obsidiary global hot-memory index section has been unloaded.',
  });

  // Section 3: Dynamic bound Workspace Vault hot index (empty string when unbound)
  ctx.systemPrompt.section({
    name: 'obsidiary:workspace-index',
    order: 9120,
    interpolate: false,
    text: (context) =>
      getWorkspaceHotIndexSection(resolveAgentCwd(ctx, context.agent, context.session)),
    retirement: 'The Obsidiary workspace-vault hot-memory index section has been unloaded.',
  });

  // Prewarm caches on agent/created and run non-blocking SessionStart Dream backup check
  ctx.on('agent/created', async ({ agent }) => {
    try {
      const cwd = resolveAgentCwd(ctx, agent);
      getGlobalHotIndexSection(cwd);
      getWorkspaceHotIndexSection(cwd);
      if (!isSubagentSession(agent)) {
        const { config } = getEffectiveState();
        // Trigger SessionStart Dream backup check (without consuming Tier 2 lock here; Tier 2 delivers on first pre-step)
        buildDualVaultSessionStartData({
          config,
          cwd,
          hostKind: 'dsh',
          includeProtocolSummary: false,
          skipTier2: true,
          skipDreamSpawn: false,
          nowMs: nowFn(),
          spawnWorker,
        });
      }
    } catch {
      // Fail-open: never block agent creation
    }
  });

  ctx.on('agent/disposed', ({ agent }) => {
    if (agent?.id) {
      tier2CheckedAgents.delete(agent.id);
    }
  });

  // Zero-turn Pre-Recall + once-per-session Tier 2 subagent handoff
  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
    const decision = await next();
    if (
      decision.kind === 'reject' ||
      (step === 1 && decision.messages.length === 0) ||
      isSubagentSession(agent) ||
      signal?.aborted
    ) {
      return decision;
    }

    const userText = extractUserInputText(messages);
    if (!userText) {
      return decision;
    }

    try {
      const nowMs = nowFn();
      const cwd = resolveAgentCwd(ctx, agent);
      const { config, bindings } = getEffectiveState();
      const toInject: DshUserMessageLike[] = [];

      // 1. Calibrated dual-vault Pre-Recall
      const recallRes = await runPreRecallForPrompt({
        config,
        rawInput: userText,
        conversationId: `dsh:${agent.id}`,
        cwd,
        dedupByLastInputHash: false,
        nowMs,
      });
      if (signal?.aborted) {
        return decision;
      }
      if (recallRes.injectedText && recallRes.injectedCount > 0) {
        toInject.push(
          createNoticeUserMessage({
            kind: 'obsidiary-pre-recall',
            summary: `已预召回 ${recallRes.injectedCount} 篇记忆`,
            text: recallRes.injectedText,
          }),
        );
      }

      // 2. Once-per-session Tier 2 subagent handoff (respects 6h notification lock per vault)
      if (!tier2CheckedAgents.has(agent.id)) {
        tier2CheckedAgents.add(agent.id);
        const tier2Sections: string[] = [];
        let totalPendingItems = 0;

        // Check bound workspace vault first
        const wsBinding = findWorkspaceVaultByCwd(cwd, bindings);
        if (wsBinding && fs.existsSync(wsBinding.vaultPath)) {
          const wsCfg = resolveWorkspaceVaultConfig(wsBinding, config);
          const wsTier = resolveDreamTier(wsCfg);
          const wsPending = readDreamPending(wsCfg.vaultPath, nowMs);
          if (
            wsPending &&
            wsTier.tier === 'tier2_host_subagent' &&
            isDreamPendingNotifyDue(wsPending, 6, nowMs)
          ) {
            markDreamPendingNotified(wsCfg.vaultPath, nowMs);
            totalPendingItems += wsPending.workItemsCount;
            tier2Sections.push(
              ...buildTier2DelegationLines('dsh', wsTier, wsPending, {
                vaultSlug: wsBinding.slug,
                workspacePath: wsBinding.workspacePath,
              }),
            );
          }
        }

        // Check global vault
        if (fs.existsSync(config.vaultPath)) {
          const globalTier = resolveDreamTier(config);
          const globalPending = readDreamPending(config.vaultPath, nowMs);
          if (
            globalPending &&
            globalTier.tier === 'tier2_host_subagent' &&
            isDreamPendingNotifyDue(globalPending, 6, nowMs)
          ) {
            markDreamPendingNotified(config.vaultPath, nowMs);
            totalPendingItems += globalPending.workItemsCount;
            tier2Sections.push(...buildTier2DelegationLines('dsh', globalTier, globalPending));
          }
        }

        const tier2Text = tier2Sections.join('\n').trim();
        if (tier2Text) {
          toInject.push(
            createNoticeUserMessage({
              kind: 'obsidiary-dream-tier2',
              summary: `Auto-Dream 2.1 后台整理待办（${totalPendingItems} 项）`,
              text: tier2Text,
            }),
          );
        }
      }

      if (toInject.length === 0) {
        return decision;
      }

      // Splice right after the claimed batch (after user prompt, before runtime context)
      let lastClaimedIndex = -1;
      for (let i = decision.messages.length - 1; i >= 0; i--) {
        if (messages.includes(decision.messages[i]!)) {
          lastClaimedIndex = i;
          break;
        }
      }
      const entered = [
        ...decision.messages.slice(0, lastClaimedIndex + 1),
        ...toInject,
        ...decision.messages.slice(lastClaimedIndex + 1),
      ];
      return { ...decision, messages: entered };
    } catch {
      // Fail-open invariant: never disrupt a DSH turn
      return decision;
    }
  });

  // Turn-end silent background Auto-Dream trigger (never calls agent.steer)
  ctx.on('agent/turn-stopping', ({ agent }) => {
    try {
      if (isSubagentSession(agent)) return;
      const cwd = resolveAgentCwd(ctx, agent);
      const { config } = getEffectiveState();
      evaluateAndSpawnStopDream({
        config,
        cwd,
        trigger: 'dsh_turn_stop',
        spawnWorker,
        nowMs: nowFn(),
      });
    } catch {
      // Fail-open
    }
  });

  // Optional same-origin Control Plane HTTP routes when DSH WebServer is active
  // (skipped silently in headless / agy-bridge profiles where webServer is absent)
  ctx.inject?.(['webServer'], (webCtx) => {
    const webServer = webCtx.webServer;
    if (!webServer) return;

    const csrfToken = crypto.randomBytes(24).toString('hex');
    const startedAt = new Date().toISOString();
    const buildFingerprint = computeUiBuildFingerprint(pluginConfig?.projectRoot);

    let panelVaultPath: string | undefined;
    let panelService: ObsidiaryService | undefined;
    let panelRouter: WorkspaceVaultRouter | undefined;

    const closePanelBackend = (): void => {
      if (panelRouter) {
        try {
          panelRouter.close(true);
        } catch {
          // ignore close errors during teardown
        }
      } else if (panelService) {
        try {
          panelService.close();
        } catch {
          // ignore
        }
      }
      panelRouter = undefined;
      panelService = undefined;
      panelVaultPath = undefined;
    };

    const getPanelBackend = (): {
      config: ObsidiaryConfig;
      service: ObsidiaryService;
      router: WorkspaceVaultRouter;
    } => {
      const { config } = getEffectiveState();
      const normVault = normalizeFsPath(config.vaultPath);
      if (!panelService || !panelRouter || panelVaultPath !== normVault) {
        closePanelBackend();
        panelService = new ObsidiaryService(config, undefined, {
          deferDatabaseIfUninitialized: true,
          asyncGit: false,
          asyncEmbeddings: false,
        });
        panelRouter = new WorkspaceVaultRouter(panelService);
        panelVaultPath = normVault;
      }
      return { config, service: panelService, router: panelRouter };
    };

    const disposeRoute = webServer.register({
      kind: 'prefix',
      path: DSH_PANEL_ROUTE_PREFIX,
      handler: async (req, res) => {
        try {
          const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
          const pathname = reqUrl.pathname;
          const method = (req.method ?? 'GET').toUpperCase();

          if (method === 'GET' && pathname === DSH_PANEL_ROUTE_PREFIX) {
            res.writeHead(302, {
              Location: `${DSH_PANEL_ROUTE_PREFIX}/${reqUrl.search}`,
              'Cache-Control': 'no-store',
            });
            res.end();
            return;
          }

          if (method === 'GET' && pathname === `${DSH_PANEL_ROUTE_PREFIX}/health`) {
            const { config } = getEffectiveState();
            writePanelJson(res, 200, {
              ok: true,
              surface: 'dsh-web-host',
              pid: process.pid,
              vaultPath: config.vaultPath,
              startedAt,
              buildFingerprint,
            });
            return;
          }

          if (
            method === 'GET' &&
            (pathname === `${DSH_PANEL_ROUTE_PREFIX}/` ||
              pathname === `${DSH_PANEL_ROUTE_PREFIX}/index.html`)
          ) {
            const html = loadDashboardHtml({
              projectRoot: pluginConfig?.projectRoot,
              csrfToken,
            });
            res.writeHead(200, {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              'X-Frame-Options': 'SAMEORIGIN',
              'Content-Security-Policy':
                "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self';",
            });
            res.end(html);
            return;
          }

          if (method === 'POST' && pathname === `${DSH_PANEL_ROUTE_PREFIX}/api/action`) {
            if (!isSameOriginPanelRequest(req)) {
              writePanelJson(res, 403, { ok: false, error: 'Cross-origin request rejected' });
              return;
            }
            const suppliedToken = req.headers['x-obsidiary-token'];
            if (typeof suppliedToken !== 'string' || suppliedToken !== csrfToken) {
              writePanelJson(res, 403, {
                ok: false,
                error: 'Invalid or missing X-Obsidiary-Token',
              });
              return;
            }

            const body = (await readPanelJsonBody(req)) as {
              action?: unknown;
              params?: unknown;
            };
            if (!body || typeof body !== 'object' || typeof body.action !== 'string') {
              writePanelJson(res, 400, { ok: false, error: 'Missing action name' });
              return;
            }

            const { service, router } = getPanelBackend();
            const data = await handleControlPlaneAction(
              {
                service,
                router,
                projectRoot: pluginConfig?.projectRoot,
                surface: 'web-http',
              },
              body.action,
              body.params,
            );
            writePanelJson(res, 200, { ok: true, data });
            return;
          }

          writePanelJson(res, 404, { ok: false, error: 'Not found' });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          writePanelJson(res, 400, { ok: false, error: message });
        }
      },
    });

    (webCtx.effect ?? ctx.effect)?.(() => () => {
      disposeRoute();
      closePanelBackend();
    });
  });

  // Optional native `/obsidiary` command when DSH command registry is active
  ctx.inject?.(['commands'], (cmdCtx) => {
    const commands = cmdCtx.commands;
    if (!commands) return;

    const disposeCmd = commands.register({
      definitionId: 'dsh-obsidiary/obsidiary',
      name: 'obsidiary',
      description: '打开 Obsidiary 记忆控制面板（左侧栏面板或 http://127.0.0.1:4319）',
      handler: ({ rawInput }) => {
        const arg = rawInput.trim().toLowerCase();
        const validTabs = new Set(['overview', 'models', 'recall', 'archive']);
        const tab = validTabs.has(arg) ? arg : undefined;
        const localUrl = resolveDefaultUiUrl(tab);

        if (arg === 'open' || arg === 'web') {
          const opened =
            process.env.OBSIDIARY_DISABLE_BROWSER_OPEN === '1'
              ? false
              : openBrowserUrl(localUrl);
          return {
            kind: 'success',
            text: opened
              ? `已在默认浏览器打开 Obsidiary 控制面板：${localUrl}\n提示：DSH Web 左侧栏也可直接点击「Obsidiary」按钮打开内置面板。`
              : `Obsidiary 控制面板本地地址：${localUrl}\n提示：DSH Web 左侧栏也可直接点击「Obsidiary」按钮打开内置面板（如未自动打开，可点击链接或运行 \`obsidiary ui\`）。`,
          };
        }

        return {
          kind: 'success',
          text: [
            'Obsidiary 记忆控制面板入口：',
            '• DSH Web 左侧栏：直接点击「Obsidiary」图标即可打开内置全功能控制面板',
            `• 本地独立网页版：${localUrl}（输入 \`/obsidiary open\` 或终端执行 \`obsidiary ui\` 可用默认浏览器直接打开）`,
          ].join('\n'),
        };
      },
    });

    (cmdCtx.effect ?? ctx.effect)?.(() => disposeCmd);
  });

  // Clean in-memory caches when plugin unloads
  ctx.effect?.(() => () => {
    globalCache.clear();
    workspaceCache.clear();
    tier2CheckedAgents.clear();
    cachedConfig = undefined;
    cachedBindings = [];
  });
}
