import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatLocalIsoTimestamp, toForwardSlash, type ObsidiaryConfig } from '../config.js';
import type { MemoryDomain, MemoryStatus, MemoryType, MemoryVisibility } from '../types.js';
import { truncateSummaryCleanly } from './frontmatter.js';
import { atomicWriteFileSync, withVaultWriteLock } from './lock.js';

export const MANAGED_FENCE_START = '<!-- OBSIDIARY:START -->';
export const MANAGED_FENCE_END = '<!-- OBSIDIARY:END -->';

// Backward-compatible aliases (same neutral markers)
export const DSH_FENCE_START = MANAGED_FENCE_START;
export const DSH_FENCE_END = MANAGED_FENCE_END;

export interface HotIndexNoteRow {
  id: string;
  relPath: string;
  title: string;
  type: MemoryType;
  domain: MemoryDomain;
  project?: string;
  workspacePaths: string[];
  visibility: MemoryVisibility;
  status: MemoryStatus;
  pinned: boolean;
  summary: string;
  updated: string;
  degree: number;
  accessCount: number;
}

function oneLineHook(text: string, maxLen = 128): string {
  const clean = text.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  return truncateSummaryCleanly(clean, maxLen);
}

function formatPointerLine(row: HotIndexNoteRow): string {
  const cleanTitle = row.title.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  const hook = oneLineHook(row.summary || cleanTitle);
  const suffix =
    row.workspacePaths.length > 0 ? ` [cwd: ${row.workspacePaths[0]}]` : '';
  const targetNoExt = row.relPath.replace(/\.md$/i, '');
  return `- [[${targetNoExt}|${cleanTitle}]] (\`${row.relPath}\`) — ${hook}${suffix}`;
}

/**
 * Generates Claude Code-inspired <=200-line / <=16KB pure-pointer MEMORY.md.
 * Never includes private notes or superseded/archived notes.
 */
export function buildHotMemoryMarkdown(
  notes: HotIndexNoteRow[],
  options?: { maxLines?: number; maxBytes?: number; workspaceVaultSlug?: string },
): string {
  const maxLines = options?.maxLines ?? 200;
  const maxBytes = options?.maxBytes ?? 16 * 1024;
  const wsSlug = options?.workspaceVaultSlug?.trim() || undefined;

  const eligible = notes.filter(
    (n) =>
      n.status === 'active' &&
      n.visibility !== 'private' &&
      n.relPath.toLowerCase() !== 'welcome.md' &&
      !n.relPath.toLowerCase().startsWith('00-inbox/daily/'),
  );

  const used = new Set<string>();
  const take = (items: HotIndexNoteRow[], limit: number): HotIndexNoteRow[] => {
    const out: HotIndexNoteRow[] = [];
    for (const item of items) {
      if (used.has(item.id)) continue;
      used.add(item.id);
      out.push(item);
      if (out.length >= limit) break;
    }
    return out;
  };

  const sortPriority = (a: HotIndexNoteRow, b: HotIndexNoteRow): number => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const scoreA = a.degree * 2 + a.accessCount * 1.5;
    const scoreB = b.degree * 2 + b.accessCount * 1.5;
    if (scoreA !== scoreB) return scoreB - scoreA;
    return b.updated.localeCompare(a.updated);
  };

  const coreProfile = take(
    eligible
      .filter((n) => n.domain === 'profile' || n.type === 'profile' || n.type === 'preference')
      .filter((n) => n.type !== 'feedback')
      .sort(sortPriority),
    18,
  );

  const feedbackPrinciples = take(
    eligible.filter((n) => n.type === 'feedback').sort(sortPriority),
    20,
  );

  const activeProjects = take(
    eligible
      .filter((n) => n.domain === 'project' || n.type === 'project')
      .sort((a, b) => {
        const aIsIndex = a.relPath.toLowerCase().endsWith('/index.md') ? 1 : 0;
        const bIsIndex = b.relPath.toLowerCase().endsWith('/index.md') ? 1 : 0;
        if (aIsIndex !== bIsIndex) return bIsIndex - aIsIndex;
        return sortPriority(a, b);
      }),
    20,
  );

  const domainAnchors = take(
    eligible
      .filter((n) => ['life', 'learning', 'work', 'tech'].includes(n.domain))
      .sort(sortPriority),
    30,
  );

  const keyEntities = take(
    eligible.filter((n) => n.domain === 'entity' || n.type === 'entity').sort(sortPriority),
    15,
  );

  const lines: string[] = wsSlug
    ? [
        `# MEMORY — Obsidiary 工作区专属热记忆索引（@${wsSlug}）`,
        '',
        `> 自动生成于 ${formatLocalIsoTimestamp()} · 工作区专属库 @${wsSlug} · 活跃可共享记忆 ${eligible.length} 篇 · [控制面板](http://127.0.0.1:4319) · 本索引严格 ≤${maxLines} 行，仅存指针与简短摘要钩子（非完整正文）；需要本项目细节时请调用 \`memory_recall\` / \`memory_read\`。`,
        '',
      ]
    : [
        '# MEMORY — Obsidiary 全局热记忆指针索引',
        '',
        `> 自动生成于 ${formatLocalIsoTimestamp()} · 活跃可共享记忆 ${eligible.length} 篇 · [控制面板](http://127.0.0.1:4319) · 本索引严格 ≤${maxLines} 行，仅存指针与简短摘要钩子（非完整正文）；涉及个人背景/细节且此处未写明时，请先调用 \`memory_recall\` / \`memory_read\` 再回答或反问。`,
        '',
      ];

  const appendSection = (heading: string, rows: HotIndexNoteRow[]) => {
    if (rows.length === 0) return;
    lines.push(heading);
    for (const r of rows) {
      lines.push(formatPointerLine(r));
    }
    lines.push('');
  };

  appendSection('## 核心画像与通用偏好（Core Profile）', coreProfile);
  appendSection('## 原则与历史反馈（Feedback & Principles）', feedbackPrinciples);
  appendSection('## 活跃项目（Projects）', activeProjects);
  appendSection('## 全域知识锚点（Life / Learning / Work / Tech）', domainAnchors);
  appendSection('## 核心图谱实体（Entities）', keyEntities);

  lines.push('## 使用纪律');
  if (wsSlug) {
    lines.push(
      `- 本索引仅覆盖当前工作区专属库 \`@${wsSlug}\`；写/改/删本项目记忆时必须显式传 \`vault: "${wsSlug}"\`，通用个人画像/偏好写回 \`vault: "global"\`。`,
    );
    lines.push('- 仅沉淀本项目跨会话复用的架构决策、约定、踩坑与关键上下文；旧事实变更用 `memory_update(find_text, replace_text)` 就地替换，勿追加版本号流水或单次测试数。');
    lines.push('- 事实变化时使用 `memory_update` 标记 `superseded` 而非重复堆积；若新写入与既有记忆或外部规则文件冲突且用户未明确取舍，主动通过提问卡或正文方案（首项标 Recommended/推荐）询问后再落盘；`private` 记忆已被硬隔离。');
  } else {
    lines.push('- 反问前先查记忆：本索引仅存简短摘要而非全文。当用户问题隐含个人身份/背景/偏好（如学校、城市、公司、设备、既有项目）且此处未写明细节时，切勿假定库里没有或直接反问用户，应先调用 `memory_recall`（支持中英文 + 知识图谱多跳联想）或 `memory_read`（如 `10-Profile/about-me`）。');
    lines.push('- 仅沉淀长期复用的偏好、原则（含 Why / How to apply）、关键决策与项目上下文；旧事实变更用 `memory_update(find_text, replace_text)` 就地替换，勿追加版本号流水或单次测试数。');
    lines.push('- 事实变化时使用 `memory_update` 标记 `superseded` 而非重复堆积；若新写入与既有记忆或宿主外部规则文件冲突且用户未明确取舍，切勿静默打架，主动通过提问卡或正文方案（首项标 Recommended/推荐）向用户确认；`private` 记忆已被硬隔离。');
  }

  const bounded: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line + '\n', 'utf8');
    if (bounded.length + 1 >= maxLines || bytes + lineBytes > maxBytes - 80) {
      bounded.push('<!-- truncated to stay within hot-memory token budget -->');
      break;
    }
    bounded.push(line);
    bytes += lineBytes;
  }

  return `${bounded.join('\n').trimEnd()}\n`;
}

function normalizeHotMarkdownForCompare(markdown: string): string {
  return markdown.replace(/^> 自动生成于 [^\s·]+ · /m, '> 自动生成于 <TS> · ');
}

/**
 * Removes the volatile generation timestamp before injecting MEMORY.md into LLM
 * SessionStart context so the system prompt prefix stays byte-stable for KV caching.
 */
export function stripVolatileHotHeader(markdown: string): string {
  return markdown.replace(/^> 自动生成于 [^\s·]+ · /m, '> ');
}

export function writeHotMemoryIndex(
  config: ObsidiaryConfig,
  notes: HotIndexNoteRow[],
  options?: { forceWrite?: boolean },
): { markdown: string; changed: boolean } {
  const markdown = buildHotMemoryMarkdown(notes, {
    maxLines: config.memoryMdMaxLines,
    maxBytes: config.memoryMdMaxBytes,
    workspaceVaultSlug: config.workspaceVaultSlug,
  });
  const memoryMdPath = path.join(config.vaultPath, 'MEMORY.md');

  if (!options?.forceWrite && fs.existsSync(memoryMdPath)) {
    try {
      const current = fs.readFileSync(memoryMdPath, 'utf8');
      if (normalizeHotMarkdownForCompare(current) === normalizeHotMarkdownForCompare(markdown)) {
        return { markdown: current, changed: false };
      }
    } catch {
      // fall through and rewrite
    }
  }

  withVaultWriteLock(config.lockPath, () => {
    atomicWriteFileSync(memoryMdPath, markdown, { tmpDir: config.tmpDir });
  });
  return { markdown, changed: true };
}

export type ManagedInstructionsStyle = 'dsh' | 'claude' | 'generic';

export interface ManagedInstructionsOptions {
  includeHotSnapshot?: boolean;
  maxChars?: number;
}

export function buildManagedAgentInstructionsBlock(
  hotMemoryMarkdown: string,
  vaultPath: string,
  style: ManagedInstructionsStyle = 'dsh',
  options?: ManagedInstructionsOptions,
): string {
  const vp = toForwardSlash(vaultPath);
  const includeHotSnapshot = options?.includeHotSnapshot ?? style !== 'claude';
  const maxChars = options?.maxChars ?? 9500;

  const toolPrefix = style === 'dsh' || style === 'claude' ? 'mcp__obsidiary__' : '';
  const mcpLabel =
    style === 'dsh' || style === 'claude' ? '`mcp__obsidiary__*`' : 'Obsidiary MCP (`memory_*`)';

  const rulesLines: string[] = [
    MANAGED_FENCE_START,
    '# Obsidiary 跨 Agent 长期记忆协议（自动托管块）',
    '',
    `本地 Obsidian 记忆库：\`${vp}\`（跨多 AI Agent 共享）。`,
    '',
    `## 极速调用与主动记忆纪律（MCP: ${mcpLabel}）`,
    `1. **直调 MCP，严禁绕路 Shell**：所有记忆读写删查必须直接调用 ${mcpLabel} 工具（免权限弹窗、毫秒级返回）。**严禁**使用终端命令去扫 \`${vp}\`；若当前会话未挂载 Obsidiary MCP，直接提醒用户重启宿主客户端即可。`,
    `2. **主动静默直记与冲突主动询问（对齐 Claude Auto-Memory）**：对话中只要出现跨会话长期有价值的信息——包括个人身份背景、**工具刚实测查证的本机硬件/环境配置**、稳定偏好、明确纠偏（\`feedback\` 写清 **Why** 与 **How to apply**）、架构决策或长期项目/生活近况，且热索引尚未覆盖、**无冲突**时，直接顺手 1 步调用 \`${toolPrefix}memory_save\`（默认 \`upsert\` 自动安全增量合并；新建笔记顺手填 1–2 条 \`relations\` 防孤岛，\`summary\` 控制在 115 字内；项目记忆附带 \`project\`/\`workspace_paths\`/\`anchors\`；**同篇旧事实变更**改用 \`${toolPrefix}memory_update({ target, find_text, replace_text })\` 就地替换，旧方案下线填 \`superseded_by\` 归档），写完勿复查文件或刷屏播报。**冲突门禁**：若准备写入的偏好/原则/决策与既有活跃记忆或宿主外部规则文件（如 \`rules/*.md\`、\`CLAUDE.md\`、\`AGENTS.md\`）存在矛盾或边界冲突且用户未明确取舍，**严禁静默覆写或新建互相打架的笔记**，必须主动通过宿主提问卡工具（如 \`AskUserQuestion\`，首项置顶标 \`(Recommended)\`）或正文编号方案（首项标 \`（推荐）\`）询问用户选择「全局替代（并同步外部规则文件）」「分场景共存（\`COEXIST\` 补齐 \`context\`）」或「仅本次会话临时生效」。明确要求忘记/删除时 1 步调用 \`${toolPrefix}memory_delete\`。`,
    `3. **反问前先查记忆（Recall Before Asking）**：热索引仅含简短摘要而非全文——仅当热索引或自动预召回**已直接写明答案**时才零工具调用答复；只要用户提问隐含个人背景/身份/偏好（如学校、城市、公司、习惯、设备、已有项目约定）且摘要未列出细节，**绝不能因摘要没写就假定库里没有或先反问用户**，必须先调用 \`${toolPrefix}memory_recall\`（传入 \`cwd\`）或 \`${toolPrefix}memory_read(["10-Profile/about-me", "10-Profile/preferences"])\` 核实，再按需回答或追问。`,
    '4. **不存什么、演化与双库隐私隔离**：不存一次性临时报错/补测/下载流水、临时脚本路径、任务进度、版本号滚动记录、单次测试通过数、读代码/Git 直接可得的事实或密钥凭据；多场景偏好标注 `context`；结论变化用 `memory_update` 填 `superseded_by` 归档旧记忆；私密内容标 `visibility: "private"`。若当前工作区绑定了专属记忆库（可用 `memory_bootstrap({ cwd })` 确认），写/改/删必须显式指定 `vault: "<slug>"`（项目私有）或 `vault: "global"`（通用偏好），严禁跨库污染；非本工作区默认忽略其他专属库，仅用户主动点名时传 `cross_workspace: true`；用户表达为工作区建独立库意图时，先提醒已有库或讲清默认配置（默认跟随全局 `inherit`，高隐私可选 `local-only` / 路径 / `strictLock`）再调 `memory_vault_create`。',
    `5. **可视化控制面板**：当用户想打开记忆面板、查看健康状态、配置 Auto-Dream/向量模型或 API Key、调试检索、恢复快照或管理多端/工作区库时，主动调用 \`${toolPrefix}memory_console({ open_browser: true })\` 打开本地控制面板（\`http://127.0.0.1:4319\`）并向用户返回链接。`,
  ];

  if (!includeHotSnapshot) {
    rulesLines.push(MANAGED_FENCE_END);
    return rulesLines.join('\n');
  }

  const snapshotHeader = ['', '## 当前热记忆索引快照', ''].join('\n');
  const stableHot = stripVolatileHotHeader(hotMemoryMarkdown).trimEnd();
  const baseLength =
    rulesLines.join('\n').length + snapshotHeader.length + 1 + MANAGED_FENCE_END.length + 64;
  const hotBudget = Math.max(400, maxChars - baseLength);
  const compactHot =
    stableHot.length > hotBudget
      ? `${stableHot.slice(0, hotBudget).trimEnd()}\n...(truncated; call memory_recall for more)`
      : stableHot;

  return [...rulesLines, snapshotHeader, compactHot, MANAGED_FENCE_END].join('\n');
}

/**
 * Safely updates the managed block inside an existing agent instructions file.
 * By default only updates if the file already contains the managed markers (unless createIfMissing=true).
 */
export function syncManagedAgentsFile(
  targetPath: string,
  hotMemoryMarkdown: string,
  vaultPath: string,
  createIfMissing = false,
  style: ManagedInstructionsStyle = 'dsh',
  createPrefix = '',
  options?: ManagedInstructionsOptions,
): boolean {
  const block = buildManagedAgentInstructionsBlock(hotMemoryMarkdown, vaultPath, style, options);
  const exists = fs.existsSync(targetPath);
  if (!exists && !createIfMissing) {
    return false;
  }

  const existing = exists ? fs.readFileSync(targetPath, 'utf8') : '';
  const startIdx = existing.indexOf(MANAGED_FENCE_START);
  const endIdx = existing.indexOf(MANAGED_FENCE_END);

  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    if (!createIfMissing) {
      return false;
    }
    const base = existing.trim().length > 0 ? existing.trimEnd() : createPrefix.trimEnd();
    const separator = base.length > 0 ? '\n\n' : '';
    const updated = `${base}${separator}${block}\n`;
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    atomicWriteFileSync(targetPath, updated);
    return true;
  }

  const before = existing.slice(0, startIdx).trimEnd();
  const after = existing.slice(endIdx + MANAGED_FENCE_END.length).trimStart();
  const parts = [before, block, after].filter((p) => p.length > 0);
  const updated = `${parts.join('\n\n')}\n`;
  if (updated === existing) return true;
  atomicWriteFileSync(targetPath, updated);
  return true;
}

/**
 * Removes the managed `<!-- OBSIDIARY:START/END -->` block cleanly from an instructions file.
 * Returns true if the block was present and removed.
 */
export function removeManagedAgentsBlock(targetPath: string): boolean {
  if (!fs.existsSync(targetPath)) return false;
  const existing = fs.readFileSync(targetPath, 'utf8');
  const startIdx = existing.indexOf(MANAGED_FENCE_START);
  const endIdx = existing.indexOf(MANAGED_FENCE_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return false;
  }
  const before = existing.slice(0, startIdx).trimEnd();
  const after = existing.slice(endIdx + MANAGED_FENCE_END.length).trimStart();
  const remaining = [before, after].filter((p) => p.length > 0).join('\n\n');
  atomicWriteFileSync(targetPath, remaining ? `${remaining}\n` : '');
  return true;
}

export interface ManagedClientHotSyncTarget {
  filePath: string;
  style: ManagedInstructionsStyle;
  options?: ManagedInstructionsOptions;
}

/**
 * Default per-client managed instructions sync targets across the 5 supported clients:
 * - Antigravity, DSH, and Codex use dynamic native channels with zero AGENTS.md intrusion;
 * - Claude Code uses a standalone modular rule (~/.claude/rules/obsidiary.md) without
 *   duplicating MEMORY.md (already injected dynamically by its SessionStart hook).
 */
export function getManagedClientHotSyncTargets(
  _config: ObsidiaryConfig,
  homeDir = os.homedir(),
): ManagedClientHotSyncTarget[] {
  return [
    {
      filePath: path.join(homeDir, '.claude', 'rules', 'obsidiary.md'),
      style: 'claude',
      options: { includeHotSnapshot: false },
    },
  ];
}

/**
 * Syncs updated hot memory markdown into all connected agent instruction files that already carry
 * a managed `OBSIDIARY` fence (never creates files for uninstalled clients).
 */
export function syncAllManagedClientHotFiles(
  config: ObsidiaryConfig,
  hotMemoryMarkdown: string,
  homeDir = os.homedir(),
): void {
  const targets = getManagedClientHotSyncTargets(config, homeDir);
  for (const t of targets) {
    try {
      syncManagedAgentsFile(t.filePath, hotMemoryMarkdown, config.vaultPath, false, t.style, '', t.options);
    } catch {
      // Fail-open per external agent file
    }
  }
}
