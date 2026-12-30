import { toForwardSlash } from '../config.js';

export function buildAntigravityPluginJson(): string {
  return JSON.stringify(
    {
      name: 'obsidiary',
      displayName: 'Obsidiary',
      version: '0.2.2',
      logo: 'assets/logo.svg',
      description:
        'Obsidiary — Local-first Obsidian-backed long-term memory infrastructure with CJK+English hybrid search, HippoRAG PPR knowledge graph, bi-temporal evolution, SessionStart/PreInvocation/Stop hooks, and an interactive Control Plane MCP App.',
    },
    null,
    2,
  ) + '\n';
}

export function buildAntigravityLogoSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" fill="none">
  <defs>
    <radialGradient id="obs-bg" cx="38%" cy="28%" r="76%">
      <stop offset="0%" stop-color="#171226"/>
      <stop offset="100%" stop-color="#08070D"/>
    </radialGradient>
    <linearGradient id="obs-left" x1="28" y1="64" x2="52" y2="22" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#110D1D"/>
      <stop offset="100%" stop-color="#27144D"/>
    </linearGradient>
    <linearGradient id="obs-right" x1="52" y1="22" x2="76" y2="106" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#4C1D95"/>
      <stop offset="100%" stop-color="#160F29"/>
    </linearGradient>
    <linearGradient id="obs-disp" x1="34" y1="53.5" x2="75" y2="57" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.88"/>
      <stop offset="100%" stop-color="#A78BFA" stop-opacity="0.16"/>
    </linearGradient>
  </defs>

  <rect x="2" y="2" width="124" height="124" rx="28" fill="url(#obs-bg)" stroke="#A78BFA" stroke-opacity="0.24" stroke-width="2"/>

  <line x1="12" y1="63" x2="34" y2="53.5" stroke="#F5F3FF" stroke-width="2.5" stroke-linecap="round"/>

  <polygon points="52,22 28,64 52,106" fill="url(#obs-left)"/>
  <polygon points="52,22 76,64 52,106" fill="url(#obs-right)"/>
  <polygon points="34,53.5 67.4,48.9 75.3,62.7" fill="url(#obs-disp)" opacity="0.46"/>
  <line x1="52" y1="23" x2="52" y2="105" stroke="#EDE9FE" stroke-width="1.3" opacity="0.35"/>
  <polygon points="52,22 76,64 52,106 28,64" stroke="#EDE9FE" stroke-width="2.3" stroke-linejoin="miter"/>

  <line x1="67.4" y1="48.9" x2="105" y2="46" stroke="#F5F3FF" stroke-width="2.3"/>
  <line x1="70.0" y1="53.5" x2="114" y2="61" stroke="#DDD6FE" stroke-width="2.3"/>
  <line x1="72.6" y1="58.1" x2="103" y2="75" stroke="#A78BFA" stroke-width="2.3"/>
  <line x1="75.3" y1="62.7" x2="112" y2="90" stroke="#7C3AED" stroke-width="2.3"/>

  <g stroke="#DDD6FE" stroke-width="1.3" opacity="0.45">
    <line x1="105" y1="46" x2="114" y2="61"/>
    <line x1="114" y1="61" x2="103" y2="75"/>
    <line x1="103" y1="75" x2="112" y2="90"/>
  </g>

  <polygon points="105,41.4 109.6,46 105,50.6 100.4,46" fill="#F5F3FF"/>
  <polygon points="114,55.5 119.5,61 114,66.5 108.5,61" fill="#DDD6FE"/>
  <polygon points="103,70.4 107.6,75 103,79.6 98.4,75" fill="#A78BFA"/>
  <polygon points="112,85.7 116.3,90 112,94.3 107.7,90" fill="#7C3AED"/>
</svg>
`;
}

function assertNoNewline(label: string, value: string): void {
  if (/[\r\n]/.test(value)) {
    throw new Error(`Invalid ${label}: newline characters are not allowed`);
  }
  if (value.includes('\0')) {
    throw new Error(`Invalid ${label}: NUL characters are not allowed`);
  }
}

const WIN32_UNSAFE_SHELL_CHARS_RE = /["$`%!\r\n\0]/;

function assertSafeWin32ShellArg(label: string, value: string): void {
  assertNoNewline(label, value);
  if (WIN32_UNSAFE_SHELL_CHARS_RE.test(value)) {
    throw new Error(
      `Invalid ${label}: unsafe Windows shell metacharacters (" $ \` % !) are not allowed`,
    );
  }
}

function quotePosixShellArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function escapeYamlSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

export function normalizeNodeBin(nodeBin?: string): string {
  const clean = nodeBin?.trim() || 'node';
  assertNoNewline('nodeBin', clean);
  return clean === 'node' ? 'node' : toForwardSlash(clean);
}

export function formatNodeBinForShell(
  nodeBin?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const norm = normalizeNodeBin(nodeBin);
  if (norm === 'node') return 'node';
  if (platform !== 'win32') {
    return quotePosixShellArg(norm);
  }
  assertSafeWin32ShellArg('nodeBin', norm);
  // Avoid bare leading double-quoted executable paths with spaces on Windows,
  // which break under both `powershell.exe -Command` and raw `cmd.exe /c`.
  if (/\s/.test(norm)) {
    return `cmd.exe /d /c call "${norm}"`;
  }
  return `"${norm}"`;
}

export function buildAntigravityMcpConfig(params: {
  mcpEntryJs: string;
  vaultPath: string;
  nodeBin?: string;
}): string {
  const command = normalizeNodeBin(params.nodeBin);
  return JSON.stringify(
    {
      mcpServers: {
        obsidiary: {
          command,
          args: [toForwardSlash(params.mcpEntryJs)],
          env: {
            OBSIDIARY_VAULT_PATH: toForwardSlash(params.vaultPath),
          },
        },
      },
    },
    null,
    2,
  ) + '\n';
}

export function buildAntigravityHooksJson(params: {
  hookEntryJs: string;
  preInvokeHookEntryJs: string;
  stopHookEntryJs: string;
  vaultPath: string;
  nodeBin?: string;
  platform?: NodeJS.Platform;
}): string {
  const sessionCmd = buildPortableNodeHookCommand({
    entryJs: params.hookEntryJs,
    vaultPath: params.vaultPath,
    nodeBin: params.nodeBin,
    platform: params.platform,
  });
  const preInvokeCmd = buildPortableNodeHookCommand({
    entryJs: params.preInvokeHookEntryJs,
    vaultPath: params.vaultPath,
    nodeBin: params.nodeBin,
    platform: params.platform,
  });
  const stopCmd = buildPortableNodeHookCommand({
    entryJs: params.stopHookEntryJs,
    vaultPath: params.vaultPath,
    nodeBin: params.nodeBin,
    platform: params.platform,
  });

  return JSON.stringify(
    {
      'obsidiary-session-start': {
        SessionStart: [
          {
            type: 'command',
            command: sessionCmd,
            timeout: 5,
          },
        ],
      },
      'obsidiary-pre-recall': {
        PreInvocation: [
          {
            type: 'command',
            command: preInvokeCmd,
            timeout: 3,
          },
        ],
      },
      'obsidiary-stop-dream': {
        Stop: [
          {
            type: 'command',
            command: stopCmd,
            timeout: 3,
          },
        ],
      },
    },
    null,
    2,
  ) + '\n';
}

export function buildAntigravityRulesMd(vaultPath: string): string {
  const vp = toForwardSlash(vaultPath);
  return `# Obsidiary 长期记忆协作协议

你已接入用户本地共享的 Obsidian 长期记忆库（\`${vp}\`），跨多 AI Agent 共享，当前会话由 MCP 服务器 \`obsidiary_obsidiary\` 驱动。

## 1. 极速直达与主动记忆纪律（对齐 Claude Auto-Memory）
- **0 轮直答**：每轮对话前已有 \`SessionStart\`（热索引 \`MEMORY.md\`）与 \`[Obsidiary Pre-Recall]\`（自动预召回高相关正文）。如果已注入内容**已明确给出答案**，**直接回答，不要重复调用 \`memory_recall\` 或 \`memory_read\`**。
- **反问前先查记忆**：\`MEMORY.md\` 仅含简短摘要钩子而非全文，且用户打错字或间接提问时可能未触发自动预召回。当问题隐含个人身份/背景/偏好（如学校、城市、公司、设备、既有项目约定）且已注入内容未写明细节时，**绝不能因摘要没写就假定库里没有或直接反问用户**，应先 1 次 \`memory_recall\` 或 \`memory_read(["10-Profile/about-me", "10-Profile/preferences"])\` 核实后再答复。
- **主动静默直记（无需用户口头说“记住”）**：对话中（无论是用户自然提及、明确要求记住，还是**经工具刚实测查证的客观本机硬件/环境配置**）只要出现跨会话长期有价值的信息——包括：
  1. 个人身份背景、主力电脑硬件与本地环境（CPU/GPU/内存/磁盘/主力工具路径）；
  2. 稳定的沟通/工作/技术偏好与明确纠偏反馈（\`type: "feedback"\` 写清 \`why\` 与 \`how_to_apply\`）；
  3. 跨会话复用的架构决策、长期项目约定（项目记忆请附带 \`project\` 短英文标识与 \`workspace_paths\` 启用目录路由）、学习/生活重要近况；
  若热索引尚未覆盖，**直接顺手 1 步调用 \`memory_save\`** 静默写入活跃记忆（默认 \`upsert\` 自动安全增量合并、绝不覆写老内容，且有 \`history.sqlite\` 随时回滚；新建笔记顺手填 1–2 条 \`relations\` 关联既有主题/实体防孤岛，\`summary\` 控制在 115 字内，引用本地文件/脚本写进 \`anchors\`）；**同篇内旧事实变更**（状态切换/路径迁移/版本覆盖）改用 \`memory_update({ target, find_text, replace_text })\` 就地替换，勿往后追加造成新旧打架；若本次属于架构迁移或旧方案正式下线，同步对旧篇调用 \`memory_update({ target, superseded_by })\` 归档：
  - **不要**为此去读 \`SKILL.md\`、读 \`principles.md\` 或逛 \`memory_graph\`；
  - **不要**在 \`memory_save\` 返回成功后再次 \`read_file\` 复查文件，也不要大段刷屏播报“已保存记忆”；
  - **坚决不存**：一次性临时报错/补测/下载流水、临时脚本路径、当前任务进度、版本号滚动记录、单次测试通过数、无关顺手修插件、读代码/跑 \`git log\` 直接可得的仓库事实、密钥/凭据与纯知识问答。
- **写入冲突主动询问（严禁静默打架）**：无冲突的新增事实维持上述静默直记；但当准备写入的偏好、纠偏或架构决策与**既有活跃记忆**（热索引/预召回/检索结果）或**当前生效的宿主外部规则文件**（如 \`<user_rules>\` / \`~/.gemini/config/rules/*.md\`、项目规范或笔记 \`anchors\` 指向的规则文件）出现矛盾、方向反转或适用边界重叠，且用户尚未明确交代取舍方式时，**绝不可静默覆写或新建互相打架的并存笔记**——必须主动询问用户如何处理：
  1. **优先调用 \`ask_question\` 弹出交互式提问卡**（将最合理的推荐方案排在第一项，并以 \`(Recommended)\` 开头）；若不便弹卡或需补充背景，则在正文中简明对比新旧冲突点并给出编号方案（首项显式标注 \`（推荐）\` 及简短理由）；
  2. 提供清晰的裁决选项，例如：① **全局替代旧记忆**（用 \`memory_update\` 就地替换或 \`superseded_by\` 归档旧篇；若与外部规则文件冲突，**推荐同步修改对应规则文件**以防指令打架）；② **按条件分场景共存（\`COEXIST\`）**（补齐双方 \`context\` 适用边界并建 \`related\` 关联）；③ **仅本次会话临时生效**（不修改长期记忆与全局规则）；
  3. 若 \`memory_save\` 返回了 \`potentialConflictHint\` 且经核对确属语义冲突而用户尚未拍板，同样立即按上述方式向用户发起确认并按裁决收口。
- **1 步直删**：用户明确要求“忘掉/删除”某条记忆且热索引/预召回已有标题或路径时，**直接 1 步调用 \`memory_delete\`**，严禁用终端命令手动删文件。
- **深度路径（仅复杂任务）**：涉及跨项目架构决策、深度历史排查时，再按 \`memory_recall\` → 精选 1~3 篇 \`memory_read\`；仅当用户明确要求“整理记忆库 / dream / 检查图谱”时才读取 \`obsidiary\` 技能。

## 2. 高频工具参数速查（ServerName: \`obsidiary_obsidiary\`）
常用参数已列于下方，常规保存/召回/删除无需额外读多个 JSON schema：
- \`memory_save\`: \`{ title, content?, observations?: [{category, text, context?, tags?}], why?, how_to_apply?, context?, type("profile"|"preference"|"feedback"|"project"|"decision"|"reference"|"concept"|"fact"|"entity"|"episodic"), domain("profile"|"life"|"learning"|"work"|"tech"|"project"|"entity"), vault?("global"|"<slug>"), cwd?, cross_workspace?, project?, workspace_paths?, anchors?, summary?, tags?, relations?: [{type, target}], visibility?("shared"|"local-only"|"private"), mode?("upsert"|"create"|"append"|"overwrite"), source_agent: "antigravity" }\`
- \`memory_recall\`: \`{ query, cwd?, vault?, cross_workspace?, domain?, depth?(0-2), limit?(1-20), as_of? }\`
- \`memory_read\`: \`{ targets: string[], vault?, cwd?, cross_workspace? }\`（支持 ID / 路径 / 标题 / \`memory://\` 与 \`memory://@<slug>/...\` URI）
- \`memory_delete\`: \`{ target, vault?, cwd?, cross_workspace?, mode?("permanent"|"archive"), reason?, source_agent: "antigravity" }\`
- \`memory_update\`: \`{ target, vault?, cwd?, cross_workspace?, content?, append_content?, find_text?, replace_text?, summary?, context?, workspace_paths?, anchors?, domain?, project?, expected_content_hash?, status?, superseded_by?, valid_until?, verified?, source_agent: "antigravity" }\`（\`workspace_paths\` / \`anchors\` 传 \`[]\` 可清空失效项）
- \`memory_merge\`: \`{ winner, loser, vault?, cwd?, cross_workspace?, add_observations?, summary?, expected_winner_hash?, expected_loser_hash?, source_agent: "antigravity" }\`（纯同义重复真去重，不污染 \`90-Archive/\`）
- \`memory_vault_create\`: \`{ workspace_path, slug?, vault_path?, engine_mode?("inherit"|"host-tier2"|"local-only"), dream_mode?("inherit"|"host-tier2"|"local-only"), embedding_mode?("inherit"|"local-only"|"off"), strict_lock? }\`（仅用户明确表达为当前/某工作区建独立库意图时调用）
- \`memory_vault_list\`: \`{}\`（仅用户主动询问或点名查阅其他工作区库时调用，严禁无关会话探测）
- \`memory_console\`: \`{ tab?("overview"|"models"|"recall"|"archive"), open_browser?(bool) }\`（当用户询问打开控制面板、查看记忆统计/自检、配置模型或 API Key、恢复归档/历史快照或管理工作区专属库时，主动调用并附上本地面板链接）

## 3. 演化、后台做梦与隐私红线
- **多场景与演化**：多场景并行偏好标注 \`context\`（如“在家/公司”）；涉及代码/配置现状的历史记忆若 \`staleDays > 7\` 或带 \`anchors\`，行动前先核验实时状态；事实变化时用 \`memory_update\` 填 \`superseded_by\` 优雅替代并立即归档旧篇。
- **Auto-Dream 2.1 后台自动整理**：前台写入保持低摩擦，去重、归档与孤岛织网交由后台空闲 Auto-Dream 定期收敛。若 \`SessionStart\` 注入了 \`Auto-Dream 2.1 Tier 2\` 待办提示，直接按提示在后台并行派生最轻模型（默认 \`Model: "flash_lite"\`）的 \`invoke_subagent\` 消化 \`deltaBrief\`，**切勿阻塞主回复**；当后台子代理静默完成（返回 \`[DREAM_SILENT_OK]\`）时，**不要向用户主动刷屏播报整理明细**，仅在出错或用户主动追问时说明。
- **隐私隔离与工作区专属库（Workspace Vaults）**：
  - 用户要求私密保存的敏感生活/财务/情绪内容必须标注 \`visibility: "private"\`；绝不绕过隐私护栏。
  - **双轨显式防污染**：当 \`SessionStart\` 注入了 \`[Obsidiary Workspace Vault Active | vault: "<slug>"]\` 时，在该工作区内进行任何写/改/删必须显式传 \`vault: "<slug>"\`（本项目私有/专属知识）或 \`vault: "global"\`（跨项目通用个人画像/偏好/硬件），严禁把项目私密知识写进 \`global\`，也严禁把全局个人画像/偏好写进局部库。
  - **非工作区默认隐身**：在非本工作区默认跳过并忽略所有其他工作区库；仅当用户主动开口要求翻阅/操作某工作区库时，才可查 \`memory_vault_list\` 并传 \`vault + cross_workspace: true\`（若该库已开启 \`strictLock\` 则尊重服务端拒绝）。
  - **受控口头建库**：只要用户表达了想为当前或指定工作区创建独立/隐私记忆库的明确意图（不拘泥具体措辞），先检查该工作区是否已有库（有则直接提醒不重复建），并在建库前向用户交代清楚未指定的默认配置（默认路径 \`~/.obsidiary/vaults/<slug>/\`、默认自动注册到本机 Obsidian 仓库列表、默认策略跟随全局 \`inherit\` 复用全局 Auto-Dream 与向量配置——高隐私零外发需求可独立选 \`local-only\` / \`host-tier2\` / \`off\`、默认允许主动点名跨区查阅 vs \`strictLock\` 仅限本工作区锁死），再调 \`memory_vault_create\`。
`;
}

export function buildSharedSkillMd(vaultPath: string): string {
  const vp = toForwardSlash(vaultPath);
  return `---
name: obsidiary
description: >-
  Manage, consolidate (Auto-Dream), audit, and graph-curate the user's shared local Obsidian
  long-term memory vault (${vp}) powered by Obsidiary. Activate when the user asks to organize/dream/consolidate memory,
  inspect the knowledge graph, import existing notes into memory, review duplicates/stale memories,
  or initialize project memory for a new workspace.
---

# Obsidiary — 记忆整理（Dream）与图谱策展工作流

当用户要求“整理记忆库 / dream / 记忆体检 / 检查知识图谱 / 归档旧记忆 / 为新项目建记忆”时，严格按以下四阶段协议执行（借鉴 Claude Code Auto-Dream + Zep 双时态 + HippoRAG 图谱策展）：

## 阶段 1：Orient & Gate（门控与增量盘点）
1. **定时/后台自动做梦**：调用 \`memory_dream({ respect_gate: true, apply_safe: true, scope: "incremental" })\`：
   - 若返回 \`skipped: true\` 或 \`deltaBrief.needsSemanticLlm === false\`，说明满足门控前已无语义脏活，**直接结束、0 额外工具调用**！
2. **用户手动发起整理**：调用 \`memory_dream({ apply_safe: false, scope: "full" })\` 获取全量体检报告与有配额上限的 \`deltaBrief.workItems\`；如需宏观了解图谱结构再调 \`memory_graph({ limit: 30 })\`。

## 阶段 2 & 3：按配额执行 L2 语义整理（绝不漫游全库、严防递归失真）
严格只围绕 \`deltaBrief.workItems\` 中列出的配额任务按需 \`memory_read\` 并处理（超出配额的留到下一次做梦接力）：
1. **\`promote_daily\`**：阅读指定每日流水，将真正跨会话有价值的偏好、原则（使用 \`observations\` / \`why\` / \`how_to_apply\` 结构化参数）、决策用 \`memory_save(mode: "upsert")\` 晋升为常青笔记。
2. **\`resolve_duplicate\`（严格四分类，禁止“总结的总结”）**：
   - **\`MERGE\`**（纯同义重复，如中英文重复写同一偏好）：调用 \`memory_merge({ winner, loser, add_observations? })\` 先将差异观察行、标签与关系合并至 \`winner\` 后物理移除冗余 \`loser\`（不污染 \`90-Archive/\`，Git 自动保底回滚）；
   - **\`SUPERSEDE\`**（真实历史演进，如新架构替代旧架构）：对旧篇执行 \`memory_update({ target, superseded_by })\` 非破坏替代并**立即迁入 \`90-Archive/\`** 供 \`as_of\` 回溯；
   - **\`COEXIST\`**（多场景并行共存，如“在家 vs 公司”）：两篇均保持 \`active\`，用 \`memory_update({ target, context })\` 补齐适用场景并用 \`memory_link\` 建立 \`related\` 边；
   - **\`KEEP_SEPARATE\`**（关键词误报）：保持不动。
3. **\`normalize_relative_date\`**：结合笔记 \`created\` 时间仅把目标行中的“昨天/上周/下周/recently”精准替换为绝对日期（如 \`2026-12-07\`），不重写其余内容。
4. **\`verify_stale\` & \`link_orphan\`**：核验带 \`anchors\` 的陈旧项目笔记（确认后标记 \`verified: true\` 或 \`supersede\`），为语义明确的孤岛调用 \`memory_link\` 建边。
5. **尊重人类边界**：绝不擅自删除或修改 \`visibility: "private"\` 笔记；仅在用户明确要求彻底忘记时使用 \`memory_delete\`。

## 阶段 4：Rebuild Index & Snapshot（重建热索引、清除待办与安全快照）
1. 最后调用一次 \`memory_dream({ apply_safe: true, clear_pending: true, scope: "incremental" })\` 完成自然遗忘归档、清除 Tier 2 待办信号、刷新 \`MEMORY.md\` 与 Git 安全快照。
2. 向用户输出简明整理总结：处理了哪几项 \`workItems\`（标注 SUPERSEDE/COEXIST/MERGE）、自然归档了哪几篇、剩余溢出项数量及当前健康度。
`;
}

export const DSH_CORDIS_FENCE_START = '# >>> OBSIDIARY-MCP:START';
export const DSH_CORDIS_FENCE_END = '# <<< OBSIDIARY-MCP:END';

export function buildDshCordisPatchBlock(params: {
  mcpEntryJs: string;
  vaultPath: string;
  nodeBin?: string;
}): string {
  assertNoNewline('mcpEntryJs', params.mcpEntryJs);
  assertNoNewline('vaultPath', params.vaultPath);
  const mcpPath = toForwardSlash(params.mcpEntryJs);
  const vaultPath = toForwardSlash(params.vaultPath);
  const nodeBin = normalizeNodeBin(params.nodeBin);
  const commandLine =
    nodeBin === 'node'
      ? '        command: node'
      : `        command: '${escapeYamlSingleQuoted(nodeBin)}'`;
  return [
    DSH_CORDIS_FENCE_START,
    '- insert:',
    '    - id: obsidiary-mcp',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: obsidiary',
    '        transport: stdio',
    commandLine,
    '        args:',
    `          - '${escapeYamlSingleQuoted(mcpPath)}'`,
    '        env:',
    `          OBSIDIARY_VAULT_PATH: '${escapeYamlSingleQuoted(vaultPath)}'`,
    DSH_CORDIS_FENCE_END,
  ].join('\n');
}

export const CODEX_TOML_FENCE_START = '# >>> OBSIDIARY-MCP:START';
export const CODEX_TOML_FENCE_END = '# <<< OBSIDIARY-MCP:END';

export function buildCodexTomlBlock(params: {
  mcpEntryJs: string;
  vaultPath: string;
  nodeBin?: string;
}): string {
  assertNoNewline('mcpEntryJs', params.mcpEntryJs);
  assertNoNewline('vaultPath', params.vaultPath);
  const mcpPath = toForwardSlash(params.mcpEntryJs);
  const vaultPath = toForwardSlash(params.vaultPath);
  const nodeBin = normalizeNodeBin(params.nodeBin);
  return [
    CODEX_TOML_FENCE_START,
    '[mcp_servers.obsidiary]',
    `command = ${JSON.stringify(nodeBin)}`,
    `args = [${JSON.stringify(mcpPath)}]`,
    '',
    '[mcp_servers.obsidiary.env]',
    `OBSIDIARY_VAULT_PATH = ${JSON.stringify(vaultPath)}`,
    CODEX_TOML_FENCE_END,
  ].join('\n');
}

export function buildPortableNodeHookCommand(params: {
  entryJs: string;
  event?: string;
  vaultPath: string;
  nodeBin?: string;
  platform?: NodeJS.Platform;
}): string {
  const platform = params.platform ?? process.platform;
  assertNoNewline('entryJs', params.entryJs);
  assertNoNewline('vaultPath', params.vaultPath);
  if (params.event !== undefined) {
    assertNoNewline('event', params.event);
    if (!/^[a-zA-Z0-9._-]+$/.test(params.event)) {
      throw new Error(`Invalid event: ${params.event}`);
    }
  }
  const nodeCmd = formatNodeBinForShell(params.nodeBin, platform);
  const hookPath = toForwardSlash(params.entryJs);
  const vaultPath = toForwardSlash(params.vaultPath);

  let quotedHookPath: string;
  let quotedVaultPath: string;
  if (platform !== 'win32') {
    quotedHookPath = quotePosixShellArg(hookPath);
    quotedVaultPath = quotePosixShellArg(vaultPath);
  } else {
    assertSafeWin32ShellArg('entryJs', hookPath);
    assertSafeWin32ShellArg('vaultPath', vaultPath);
    quotedHookPath = `"${hookPath}"`;
    quotedVaultPath = `"${vaultPath}"`;
  }

  return params.event
    ? `${nodeCmd} ${quotedHookPath} --event ${params.event} --vault ${quotedVaultPath}`
    : `${nodeCmd} ${quotedHookPath} --vault ${quotedVaultPath}`;
}

export function buildClaudeCodeHookCommand(params: {
  claudeHookEntryJs: string;
  vaultPath: string;
  event: 'session-start' | 'user-prompt-submit' | 'stop';
  nodeBin?: string;
  platform?: NodeJS.Platform;
}): string {
  return buildPortableNodeHookCommand({
    entryJs: params.claudeHookEntryJs,
    event: params.event,
    vaultPath: params.vaultPath,
    nodeBin: params.nodeBin,
    platform: params.platform,
  });
}

export function buildControlPlaneCommandMd(style: 'claude' | 'codex'): string {
  const toolName = style === 'claude' ? 'mcp__obsidiary__memory_console' : 'memory_console';
  return [
    '---',
    'description: 打开 Obsidiary 长期记忆控制面板（查看健康状态、配置模型/密钥、模拟检索、恢复历史快照、管理工作区专属库）',
    '---',
    '',
    `请立即调用 \`${toolName}({ open_browser: true })\` 启动并打开本地 Obsidiary 控制面板（如果用户附带了页签参数如 \`models\` / \`recall\` / \`archive\` / \`overview\`，请一并传入 \`tab\` 参数）。`,
    '',
    '调用完成后，简明汇报 Doctor 健康摘要，并把返回的本地网页地址（如 `http://127.0.0.1:4319`）以可点击链接发给用户，方便随时再次打开。',
    '',
  ].join('\n');
}
