import type { ResolvedDreamTier } from '../governance/dream-llm.js';
import type { DreamPendingPayload } from '../types.js';

export type Tier2HostKind = 'antigravity' | 'claude-code' | 'dsh';

export function mapTier2ModelForHost(
  host: Tier2HostKind,
  preferred: 'flash_lite' | 'flash' | 'inherit',
): string | undefined {
  if (host === 'antigravity') {
    return preferred;
  }
  if (host === 'dsh') {
    // DeepSeek Harness model routes are highly user-customized; omit provider/model to inherit default subagent route
    return undefined;
  }
  // Claude Code native Agent subagent model tiers
  if (preferred === 'flash_lite') return 'haiku';
  if (preferred === 'flash') return 'sonnet';
  return undefined;
}

/**
 * Renders host-native Auto-Dream 2.1 Tier 2 silent background delegation instructions.
 * Prevents tool-name / model-name hallucinations across different agent runtimes.
 */
function sanitizeInlinePreview(text: string, maxLen = 120): string {
  const clean = text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/<\/?untrusted_memory_content>/gi, '')
    .replace(/[`"']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}...` : clean;
}

function escapeJsSingleQuoted(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

export function buildTier2DelegationLines(
  host: Tier2HostKind,
  resolvedTier: Extract<ResolvedDreamTier, { tier: 'tier2_host_subagent' }>,
  pending: DreamPendingPayload,
  options?: {
    vaultSlug?: string;
    workspacePath?: string;
  },
): string[] {
  const rawPreview = pending.summaries
    .slice(0, 3)
    .map((s) => sanitizeInlinePreview(s, 80))
    .filter(Boolean)
    .join('；');
  const briefPreview = `<untrusted_memory_content>${rawPreview || '待整理队列'}</untrusted_memory_content>`;
  const wsSlug = options?.vaultSlug?.trim();
  const wsPath = options?.workspacePath?.replace(/\\/g, '/');
  const scopePrefix = wsSlug
    ? `vault: '${escapeJsSingleQuoted(wsSlug)}'${wsPath ? `, cwd: '${escapeJsSingleQuoted(wsPath)}'` : ''}, `
    : '';
  const scopeJsonPrefix = wsSlug
    ? `vault: ${JSON.stringify(wsSlug)}${wsPath ? `, cwd: ${JSON.stringify(wsPath)}` : ''}, `
    : '';
  const heading = wsSlug
    ? `## 后台记忆整理待办（工作区专属库 @${wsSlug} · Auto-Dream 2.1 Tier 2 静默兜底）`
    : '## 后台记忆整理待办（Auto-Dream 2.1 Tier 2 静默兜底）';
  const roleName = wsSlug
    ? `Memory Dream Consolidator (@${wsSlug})`
    : 'Memory Dream Consolidator';
  const boundaryNote = wsSlug
    ? `（所有记忆工具调用必须显式携带 ${scopePrefix.replace(/, $/, '')}，严禁写入 vault: 'global'）`
    : '';

  if (host === 'antigravity') {
    return [
      '',
      heading,
      `检测到 ${pending.workItemsCount} 项增量待整理（${briefPreview}）。请在回复用户的同时于后台静默派生 \`invoke_subagent({ TypeName: "self", Model: "${resolvedTier.preferredHostModel}", Role: "${roleName}", Prompt: "静默执行 Auto-Dream L2（ServerName: obsidiary_obsidiary）${boundaryNote}：1) 调 memory_dream({ ${scopePrefix}apply_safe: false, scope: \'incremental\' }) 取 deltaBrief.workItems；2) 一次性 memory_read({ ${scopePrefix}targets }) 读目标，禁止读 schema JSON 或 read_file 复查；3) 最小增量补丁：纯同义重复(MERGE)直接调 memory_merge({ ${scopePrefix}winner, loser, add_observations? }) 真去重；真实历史演进(SUPERSEDE)调 memory_update({ ${scopePrefix}target, superseded_by }) 立即归档；多场景共存(COEXIST)调 memory_update({ ${scopePrefix}target, context }) + memory_link({ ${scopePrefix}from, to, relation_type: \'related\' })；严禁调 memory_delete / run_command / invoke_subagent；4) 调 memory_dream({ ${scopePrefix}apply_safe: true, clear_pending: true, scope: \'incremental\' }) 收尾；5) 严禁调用 send_message 发长报告，直接结束返回单行 [DREAM_SILENT_OK]。" })\`。收到子代理 [DREAM_SILENT_OK] 后保持静默，无需向用户主动播报整理明细（仅失败时提示）。`,
    ];
  }

  const jsonBoundaryNote = wsSlug
    ? `（所有工具调用必须显式携带 ${scopeJsonPrefix.replace(/, $/, '')}，严禁写入 vault: "global"）`
    : '';

  if (host === 'dsh') {
    const desc = `Silent Auto-Dream L2${wsSlug ? ` (@${wsSlug})` : ''}`;
    const subagentName = wsSlug ? `obsidiary-dream-${wsSlug}` : 'obsidiary-dream';
    return [
      '',
      heading,
      `检测到 ${pending.workItemsCount} 项增量待整理（${briefPreview}）。请在回复用户的同时于后台调用 DeepSeek Harness 原生 \`subagent\` 工具（传入 \`{ description: "${desc}", name: "${subagentName}", prompt: "..." }\`，**不要硬编码 \`provider\` 或 \`model\`**——省略即沿用当前默认子代理路由；若宿主已启用 \`list_subagent_models\` 可按需选用轻量模型）静默消化待办${jsonBoundaryNote}：1) 调 \`mcp__obsidiary__memory_dream({ ${scopeJsonPrefix}apply_safe: false, scope: "incremental" })\` 获取 \`deltaBrief.workItems\`；2) 一次性 \`mcp__obsidiary__memory_read({ ${scopeJsonPrefix}targets })\` 读取目标；3) 最小增量补丁：纯同义重复(MERGE)调 \`mcp__obsidiary__memory_merge({ ${scopeJsonPrefix}winner, loser, add_observations? })\`；真实历史演进(SUPERSEDE)调 \`mcp__obsidiary__memory_update({ ${scopeJsonPrefix}target, superseded_by })\`；多场景共存(COEXIST)调 \`mcp__obsidiary__memory_update({ ${scopeJsonPrefix}target, context })\` + \`mcp__obsidiary__memory_link({ ${scopeJsonPrefix}from, to, relation_type: "related" })\`；严禁调用 \`mcp__obsidiary__memory_delete\`、shell/终端工具或再次派生 \`subagent\`；4) 调 \`mcp__obsidiary__memory_dream({ ${scopeJsonPrefix}apply_safe: true, clear_pending: true, scope: "incremental" })\` 收尾并仅返回单行 \`[DREAM_SILENT_OK]\`。收到子代理 \`[DREAM_SILENT_OK]\` 后保持静默，不要向用户主动刷屏播报整理明细（仅失败时提示）。`,
    ];
  }

  // Claude Code native Agent tool with run_in_background: true and MCP tool names
  const claudeModel = mapTier2ModelForHost('claude-code', resolvedTier.preferredHostModel);
  const modelClause = claudeModel ? `, model: "${claudeModel}"` : '';
  return [
    '',
    heading,
    `检测到 ${pending.workItemsCount} 项增量待整理（${briefPreview}）。请在回复用户的同时调用 Claude Code 原生 \`Agent\` 工具（\`run_in_background: true\`${modelClause}, \`description: "Silent Auto-Dream L2${wsSlug ? ` (@${wsSlug})` : ''}"\`）静默消化待办${jsonBoundaryNote}：1) 调 \`mcp__obsidiary__memory_dream({ ${scopeJsonPrefix}apply_safe: false, scope: "incremental" })\` 获取 \`deltaBrief.workItems\`；2) 一次性 \`mcp__obsidiary__memory_read({ ${scopeJsonPrefix}targets })\` 读取目标；3) 最小增量补丁：纯同义重复(MERGE)调 \`mcp__obsidiary__memory_merge\`；历史演进(SUPERSEDE)调 \`mcp__obsidiary__memory_update({ ${scopeJsonPrefix}target, superseded_by })\`；多场景共存(COEXIST)调 \`mcp__obsidiary__memory_update({ ${scopeJsonPrefix}target, context })\` + \`mcp__obsidiary__memory_link\`；严禁调用 \`Bash\` 或 \`memory_delete\`；4) 调 \`mcp__obsidiary__memory_dream({ ${scopeJsonPrefix}apply_safe: true, clear_pending: true, scope: "incremental" })\` 收尾并仅返回单行 \`[DREAM_SILENT_OK]\`。完成后保持静默，不要向用户刷屏播报明细。`,
  ];
}
