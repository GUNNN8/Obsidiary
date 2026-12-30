import fs from 'node:fs';
import path from 'node:path';
import {
  resolveEffectiveWorkspaceVaultPolicies,
  resolveWorkspaceVaultConfig,
  type ObsidiaryConfig,
} from '../config.js';
import {
  claimDreamPendingNotification,
  readDreamPending,
} from '../governance/dream-gate.js';
import { resolveDreamTier } from '../governance/dream-llm.js';
import { spawnDetachedDreamWorkerDetailed } from '../governance/dream-worker.js';
import { ObsidiaryService } from '../governance/service.js';
import { findWorkspaceVaultByCwd } from '../governance/workspace-vaults.js';
import { stripVolatileHotHeader } from '../vault/hot-index.js';
import type { DreamSpawnOutcome } from './stop-dream-core.js';
import { buildTier2DelegationLines, type Tier2HostKind } from './tier2-delegation.js';

export type SessionStartHostKind = 'antigravity' | 'claude-code' | 'dsh' | 'codex';

export interface BuildDualVaultSessionStartParams {
  config: ObsidiaryConfig;
  cwd?: string;
  workspacePaths?: string[];
  hostKind: SessionStartHostKind;
  includeProtocolSummary?: boolean;
  skipTier2?: boolean;
  skipDreamSpawn?: boolean;
  nowMs?: number;
  spawnWorker?: (params: {
    vaultPath: string;
    trigger: 'session_start';
    workerScriptPath?: string;
  }) => DreamSpawnOutcome;
  workerScriptPath?: string;
}

export interface DualVaultSessionStartData {
  vaultPath: string;
  globalBlock: string;
  workspaceBlock?: string;
  tier2Block?: string;
  fullText: string;
  workspaceSlug?: string;
  matchedProject?: string;
}

function isTier2CapableHost(hostKind: SessionStartHostKind): hostKind is Tier2HostKind {
  return hostKind === 'antigravity' || hostKind === 'claude-code' || hostKind === 'dsh';
}

function buildCompactProtocolSummary(vaultPathForwardSlash: string, hostKind: SessionStartHostKind): string[] {
  const prefix = hostKind === 'claude-code' || hostKind === 'dsh' ? 'mcp__obsidiary__' : '';
  return [
    '',
    '## Obsidiary 跨 Agent 协作纪律（精简）',
    `- **直调 MCP 严禁扫盘**：读写删查均直接调 Obsidiary MCP 工具（\`${prefix}memory_*\`），严禁终端命令扫 \`${vaultPathForwardSlash}\`。`,
    `- **0 轮直答 & 反问前先查**：已注入内容能直接答则 0 工具回复；问题隐含个人身份/背景/偏好/设备且摘要未写明细节时，先调 \`${prefix}memory_recall\` 或 \`${prefix}memory_read(["10-Profile/about-me", "10-Profile/preferences"])\` 核实再答复或反问。`,
    `- **主动静默直记 & 冲突主动询问**：遇到无冲突的跨会话长期有价值事实（身份背景、实测硬件/环境、稳定偏好、纠偏 \`feedback\` 含 \`why\`+\`how_to_apply\`、架构决策、项目/生活近况），直接 1 步静默 \`${prefix}memory_save\`（默认 \`upsert\` 无损增量合并，旧方案下线用 \`superseded_by\` 归档）；**若与既有活跃记忆或外部规则文件冲突且用户未明确取舍，严禁静默打架，必须主动通过提问卡或正文方案（首项置顶标注 Recommended/推荐）询问用户采用全局替代（含同步外部规则）、分场景共存还是仅本次临时生效**；不存临时调试流水、任务进度或密钥；删除 1 步调 \`${prefix}memory_delete\`。`,
    `- **双库防污染与隐私**：命中工作区专属库 \`@<slug>\` 时，写/改/删必须显式传 \`vault: "<slug>"\` 或 \`vault: "global"\`；非本工作区默认忽略其他专属库，仅用户明确点名时传 \`cross_workspace: true\`；私密内容标 \`visibility: "private"\`；用户明确要求为工作区建独立库时先说明默认配置再调 \`${prefix}memory_vault_create\`。`,
    `- **可视化控制面板**：当用户想查看记忆面板/统计、配置 Auto-Dream/向量模型或 API Key、回滚快照、排查检索或管理多端接入时，主动调用 \`${prefix}memory_console({ open_browser: true })\` 打开本地控制面板（\`http://127.0.0.1:4319\`）并附上链接。`,
  ];
}

/**
 * Host-agnostic SessionStart core shared by Antigravity, Claude Code, DeepSeek Harness,
 * and OpenAI Codex CLI.
 *
 * - Loads global hot memory index (KV-Cache stable, volatile timestamp stripped) + cwd project routing.
 * - Loads isolated local Workspace Vault hot index when cwd / workspacePaths matches a bound workspace.
 * - Evaluates Tier 2 delegation ONLY for Tier-2-capable hosts (antigravity / claude-code / dsh) so
 *   non-Tier-2 hosts (codex) never prematurely consume the 6-hour Tier 2 notification lock.
 * - Triggers non-blocking SessionStart backup Auto-Dream workers when eligible.
 * - Strictly Fail-Open: returns null if the global vault does not exist on disk.
 */
const MAX_INJECTED_HOT_INDEX_LINES = 220;
const MAX_INJECTED_HOT_INDEX_BYTES = 20 * 1024;

export function isVaultInitializedOnDisk(vaultPath: string): boolean {
  if (!vaultPath || !fs.existsSync(vaultPath)) return false;
  return (
    fs.existsSync(path.join(vaultPath, 'MEMORY.md')) ||
    fs.existsSync(path.join(vaultPath, '.obsidiary', 'index.sqlite'))
  );
}

export function capInjectedHotIndex(raw: string): string {
  const cleaned = stripVolatileHotHeader(raw).trim();
  if (!cleaned) return '';
  const lines = cleaned.split(/\r?\n/);
  const clippedLines =
    lines.length > MAX_INJECTED_HOT_INDEX_LINES
      ? [...lines.slice(0, MAX_INJECTED_HOT_INDEX_LINES), '...(hot index truncated)']
      : lines;
  let out = clippedLines.join('\n');
  if (Buffer.byteLength(out, 'utf8') > MAX_INJECTED_HOT_INDEX_BYTES) {
    while (Buffer.byteLength(out, 'utf8') > MAX_INJECTED_HOT_INDEX_BYTES - 32 && out.length > 64) {
      out = out.slice(0, Math.floor(out.length * 0.85));
    }
    out = `${out.trimEnd()}\n...(hot index truncated)`;
  }
  return out;
}

export function buildDualVaultSessionStartData(
  params: BuildDualVaultSessionStartParams,
): DualVaultSessionStartData | null {
  const { config } = params;
  const globalReady = isVaultInitializedOnDisk(config.vaultPath);
  const wsBinding = findWorkspaceVaultByCwd([params.cwd, ...(params.workspacePaths ?? [])]);
  const wsReady = Boolean(wsBinding && isVaultInitializedOnDisk(wsBinding.vaultPath));

  if (!globalReady && !wsReady) {
    return null;
  }

  const nowMs = params.nowMs ?? Date.now();
  const spawner = params.spawnWorker ?? spawnDetachedDreamWorkerDetailed;
  const effectiveCwd = params.cwd || params.workspacePaths?.[0];
  const canDelegateTier2 = !params.skipTier2 && isTier2CapableHost(params.hostKind);
  const toolHint =
    params.hostKind === 'claude-code' || params.hostKind === 'dsh'
      ? '`mcp__obsidiary__memory_recall` / `mcp__obsidiary__memory_read`'
      : '`memory_recall` / `memory_read`';

  let globalBlock = '';
  let vaultForward = config.vaultPath.replace(/\\/g, '/');
  let matchedProject: string | undefined;
  let workspaceBlock: string | undefined;
  let workspaceSlug: string | undefined;
  const tier2Lines: string[] = [];

  if (globalReady) {
    const service = new ObsidiaryService(config, undefined, {
      asyncGit: false,
      asyncEmbeddings: false,
    });
    try {
      const boot = service.bootstrapContext({ cwd: effectiveCwd, includePrivate: false });
      vaultForward = boot.vaultPath.replace(/\\/g, '/');
      matchedProject = boot.matchedProject;

      const globalParts: string[] = [
        `[Obsidiary Long-Term Memory Active | Vault: ${vaultForward}]`,
        `以下为跨 Agent 共享的热记忆指针索引（按需调用 MCP 工具 ${toolHint} 获取深层记忆与图谱关联）：`,
      ];

      if (params.includeProtocolSummary) {
        globalParts.push(...buildCompactProtocolSummary(vaultForward, params.hostKind));
      }

      globalParts.push('', capInjectedHotIndex(boot.hotIndex));

      if (boot.projectContext && boot.projectContext.notes.length > 0) {
        globalParts.push('', `## 当前工作区自动路由项目：${boot.projectContext.project}`);
        for (const n of boot.projectContext.notes.slice(0, 5)) {
          globalParts.push(`- [[${n.title}]] (\`${n.uri}\`) — ${n.summary}`);
        }
      }

      globalBlock = globalParts.join('\n');

      // Global vault Tier 2 handoff OR SessionStart backup detached Dream trigger
      try {
        const resolvedTier = resolveDreamTier(config);
        const pending = readDreamPending(config.vaultPath, nowMs);
        const tier2Active = resolvedTier.tier === 'tier2_host_subagent';
        if (canDelegateTier2 && pending && tier2Active) {
          const claimed = claimDreamPendingNotification(config.vaultPath, 6, nowMs);
          if (claimed) {
            tier2Lines.push(...buildTier2DelegationLines(params.hostKind as Tier2HostKind, resolvedTier, claimed));
          }
        } else if (
          !params.skipDreamSpawn &&
          (!pending || !tier2Active) &&
          config.dream.enabled &&
          config.dream.autoTriggerOnSessionStart
        ) {
          const gate = service.checkDreamGate({
            minHours: config.dream.minHours,
            scanThrottleMinutes: config.dream.scanThrottleMinutes,
            minChangedNotes: config.dream.minChangedNotes,
            minPendingDaily: config.dream.minPendingDaily,
            quiescenceSeconds: 0,
            nowMs,
          });
          if (gate.eligible) {
            const globalSpawnRes = spawner({
              vaultPath: config.vaultPath,
              trigger: 'session_start',
              workerScriptPath: params.workerScriptPath,
            });
            void globalSpawnRes;
          }
        }
      } catch {
        // Never allow background Dream checks to impair SessionStart
      }
    } finally {
      service.close();
    }
  }

  // Stage 23: Bound local Workspace Vault hot index + independent Dream/Tier 2 check
  if (wsBinding && wsReady) {
    workspaceSlug = wsBinding.slug;
    const wsCfg = resolveWorkspaceVaultConfig(wsBinding, config);
    const wsService = new ObsidiaryService(wsCfg, undefined, {
      asyncGit: false,
      asyncEmbeddings: false,
    });
    try {
      const wsBoot = wsService.bootstrapContext({ includePrivate: false });
      const wsPolicies = resolveEffectiveWorkspaceVaultPolicies(wsBinding);
      workspaceBlock = [
        `[Obsidiary Workspace Vault Active | vault: "${wsBinding.slug}" | workspace: ${wsBinding.workspacePath} | dreamMode: ${wsPolicies.dreamMode} | embeddingMode: ${wsPolicies.embeddingMode} | strictLock: ${wsBinding.strictLock}]`,
        `以下为当前工作区专属记忆库热索引（物理独立于全局库）。在当前工作区进行任何写/改/删操作时，**必须显式指定 \`vault: "${wsBinding.slug}"\`（本项目私有/专属知识）或 \`vault: "global"\`（跨项目通用个人画像/偏好/硬件）**，严禁双向污染混淆：`,
        '',
        capInjectedHotIndex(wsBoot.hotIndex),
      ].join('\n');

      try {
        const wsTier = resolveDreamTier(wsCfg);
        const wsPending = readDreamPending(wsCfg.vaultPath, nowMs);
        const wsTier2Active = wsTier.tier === 'tier2_host_subagent';
        if (canDelegateTier2 && wsPending && wsTier2Active) {
          const claimedWs = claimDreamPendingNotification(wsCfg.vaultPath, 6, nowMs);
          if (claimedWs) {
            tier2Lines.push(
              ...buildTier2DelegationLines(params.hostKind as Tier2HostKind, wsTier, claimedWs, {
                vaultSlug: wsBinding.slug,
                workspacePath: wsBinding.workspacePath,
              }),
            );
          }
        } else if (
          !params.skipDreamSpawn &&
          (!wsPending || !wsTier2Active) &&
          wsCfg.dream.enabled &&
          wsCfg.dream.autoTriggerOnSessionStart
        ) {
          const wsGate = wsService.checkDreamGate({
            minHours: wsCfg.dream.minHours,
            scanThrottleMinutes: wsCfg.dream.scanThrottleMinutes,
            minChangedNotes: wsCfg.dream.minChangedNotes,
            minPendingDaily: wsCfg.dream.minPendingDaily,
            quiescenceSeconds: 0,
            nowMs,
          });
          if (wsGate.eligible) {
            const wsSpawnRes = spawner({
              vaultPath: wsCfg.vaultPath,
              trigger: 'session_start',
              workerScriptPath: params.workerScriptPath,
            });
            void wsSpawnRes;
          }
        }
      } catch {
        // Never allow workspace Dream checks to impair SessionStart
      }
    } catch {
      // Fail-open for workspace vault
    } finally {
      wsService.close();
    }
  }

  const tier2Block = tier2Lines.length > 0 ? tier2Lines.join('\n').trim() : undefined;
  const assembledParts: string[] = [];
  if (globalBlock) {
    assembledParts.push(globalBlock);
  }
  if (workspaceBlock) {
    if (assembledParts.length > 0) assembledParts.push('', '---');
    assembledParts.push(workspaceBlock);
  }
  if (tier2Block) {
    if (assembledParts.length > 0) assembledParts.push('');
    assembledParts.push(tier2Block);
  }

  return {
    vaultPath: vaultForward,
    globalBlock,
    ...(workspaceBlock ? { workspaceBlock } : {}),
    ...(tier2Block ? { tier2Block } : {}),
    fullText: assembledParts.join('\n'),
    ...(workspaceSlug ? { workspaceSlug } : {}),
    ...(matchedProject ? { matchedProject } : {}),
  };
}
