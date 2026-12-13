import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  formatLocalIsoTimestamp,
  toForwardSlash,
  type ObsidiaryConfig,
} from '../config.js';
import type { WorkspaceVaultBinding } from '../types.js';
import { atomicWriteFileSync } from './lock.js';

const VAULT_DIRS = [
  '.obsidian',
  '.obsidiary',
  '.obsidiary/.tmp',
  '00-Inbox/daily',
  '10-Profile',
  '20-Domains/life',
  '20-Domains/learning',
  '20-Domains/work',
  '20-Domains/tech',
  '30-Projects/obsidiary',
  '40-Entities',
  '90-Archive',
];

const OBSIDIAN_GRAPH_CONFIG = {
  'collapse-filter': false,
  search: '-file:MEMORY -file:Welcome',
  showTags: true,
  showAttachments: false,
  hideUnresolved: false,
  showOrphans: true,
  'collapse-color-groups': false,
  colorGroups: [
    { query: 'path:"10-Profile"', color: { a: 1, rgb: 15906338 } },       // Gold
    { query: 'path:"20-Domains/life"', color: { a: 1, rgb: 3912839 } },   // Emerald
    { query: 'path:"20-Domains/learning"', color: { a: 1, rgb: 3843046 } }, // Sky Blue
    { query: 'path:"20-Domains/work"', color: { a: 1, rgb: 16092186 } },  // Amber
    { query: 'path:"20-Domains/tech"', color: { a: 1, rgb: 10912247 } },  // Violet
    { query: 'path:"30-Projects"', color: { a: 1, rgb: 15628654 } },      // Coral
    { query: 'path:"40-Entities"', color: { a: 1, rgb: 1618899 } },       // Cyan
    { query: 'path:"90-Archive"', color: { a: 1, rgb: 7895160 } },        // Slate Gray
  ],
  'collapse-display': false,
  showArrow: true,
  textFadeMultiplier: -0.5,
  nodeSizeMultiplier: 1.15,
  lineSizeMultiplier: 1,
  'collapse-forces': false,
  centerStrength: 0.48,
  repelStrength: 10,
  linkStrength: 0.9,
  linkDistance: 210,
  scale: 1,
  close: false,
};

const OBSIDIAN_APP_CONFIG = {
  alwaysUpdateLinks: true,
  newLinkFormat: 'shortest',
  useMarkdownLinks: false,
  showFrontmatter: true,
  strictLineBreaks: false,
};

export interface ScaffoldResult {
  vaultPath: string;
  createdDirs: string[];
  createdFiles: string[];
  gitInitialized: boolean;
}

function writeIfMissing(
  filePath: string,
  content: string,
  createdFiles: string[],
  vaultPath: string,
  tmpDir: string,
): void {
  if (fs.existsSync(filePath)) return;
  atomicWriteFileSync(filePath, content, { tmpDir });
  createdFiles.push(toForwardSlash(path.relative(vaultPath, filePath)));
}

export function scaffoldVault(config: ObsidiaryConfig, options?: { initGit?: boolean }): ScaffoldResult {
  const now = formatLocalIsoTimestamp();
  const createdDirs: string[] = [];
  const createdFiles: string[] = [];

  for (const relDir of VAULT_DIRS) {
    const absDir = path.join(config.vaultPath, relDir);
    if (!fs.existsSync(absDir)) {
      fs.mkdirSync(absDir, { recursive: true });
      createdDirs.push(relDir);
    }
  }

  writeIfMissing(
    path.join(config.vaultPath, '.gitignore'),
    ['.obsidiary/', '.obsidian/workspace.json', '.obsidian/workspace-mobile.json', '.trash/', '*.tmp-*', '.DS_Store', 'Thumbs.db'].join('\n') + '\n',
    createdFiles,
    config.vaultPath,
    config.tmpDir,
  );

  writeIfMissing(
    path.join(config.vaultPath, '.obsidian/graph.json'),
    JSON.stringify(OBSIDIAN_GRAPH_CONFIG, null, 2) + '\n',
    createdFiles,
    config.vaultPath,
    config.tmpDir,
  );

  writeIfMissing(
    path.join(config.vaultPath, '.obsidian/app.json'),
    JSON.stringify(OBSIDIAN_APP_CONFIG, null, 2) + '\n',
    createdFiles,
    config.vaultPath,
    config.tmpDir,
  );

  writeIfMissing(
    path.join(config.vaultPath, 'Welcome.md'),
    `# 欢迎使用 Obsidiary 全域长期记忆库

这里是你与所有已接入 AI Agent（Antigravity、DeepSeek Harness、Claude Code、Claude Desktop、Codex）共享的**纯本地 Obsidian 知识库**。

## 1 分钟上手指南

- **零负担记录**：你既可以像普通笔记一样在这里随便写 Markdown（不需要懂 YAML 格式），也可以在日常对话中由已接入 Agent 主动顺手沉淀长期偏好、设备环境与关键决策，由系统自动归档、建 \`[[双链]]\` 并刷新热索引。
- **可视化控制面板**：点击 [打开 Obsidiary 控制面板](http://127.0.0.1:4319)（需任意已接入客户端运行中，或在终端执行 \`obsidiary ui\` / 在客户端输入 \`/obsidiary\`）一站式查看健康体检、配置模型与 API Key、调试检索、管理多端接入和恢复历史快照。
- **看知识图谱**：在 Obsidian 中按 \`Ctrl + G\` 打开关系图谱，已按 8 大领域预设配色（金=个人档案、绿=生活、蓝=学习、橙=工作、紫=技术、珊瑚=项目、青=核心实体、灰=临时收件箱）。
- **核心入口**：
  - [[10-Profile/about-me|个人档案]] — 你的个人背景与长期目标
  - [[10-Profile/preferences|通用偏好]] — 跨工具通用的沟通与工作偏好
  - [[10-Profile/principles|核心原则与反馈]] — 长期原则与历史纠偏教训
  - [[30-Projects/obsidiary/index|Obsidiary 记忆基础设施]] — 本记忆引擎档案
  - \`MEMORY.md\` — 自动维护的热记忆总索引（每次新对话自动加载给已接入 Agent）
- **隐私保护**：凡在 Frontmatter 中标注 \`visibility: private\`，或文件名/标签带 \`#private\` 的私密笔记，**绝不会**被任何 MCP 工具自动发送给云端模型。
`,
    createdFiles,
    config.vaultPath,
    config.tmpDir,
  );

  writeIfMissing(
    path.join(config.vaultPath, '10-Profile/about-me.md'),
    `---
id: mem_profile_about_me
title: 个人档案
type: profile
domain: profile
visibility: shared
status: active
pinned: true
confidence: high
summary: 用户个人背景、AI 工具栈与全域记忆目标
tags:
  - profile
  - core
relations:
  - type: uses
    target: "[[Obsidian]]"
  - type: uses
    target: "[[40-Entities/ai-agents|AI Agent Ecosystem]]"
valid_from: ${now}
source_agent: human
created: ${now}
updated: ${now}
verified_at: ${now}
---

# 个人档案

## Observations
- [goal] 使用本地 [[Obsidian]] 知识库统一沉淀生活、学习、工作、项目与技术长期记忆，摆脱单一 AI 厂商锁定 #memory
- [toolstack] 通过 [[40-Entities/model-context-protocol|Model Context Protocol]] 在多个 [[40-Entities/ai-agents|AI Agent Ecosystem]] 客户端之间共享同一份记忆与图谱 #workflow
- [sync] 纯本地 Markdown 优先，索引与压缩版本快照与笔记正文解耦，方便自由备份或按需同步 #local-first

## 关联知识
- uses [[Obsidian]]
- uses [[40-Entities/ai-agents|AI Agent Ecosystem]]
`,
    createdFiles,
    config.vaultPath,
    config.tmpDir,
  );

  writeIfMissing(
    path.join(config.vaultPath, '10-Profile/preferences.md'),
    `---
id: mem_profile_preferences
title: 通用偏好
type: preference
domain: profile
visibility: shared
status: active
pinned: true
confidence: high
summary: 跨 Agent 通用的沟通风格、技术选型偏好与记忆维护习惯
tags:
  - preferences
  - workflow
valid_from: ${now}
source_agent: human
created: ${now}
updated: ${now}
verified_at: ${now}
---

# 通用偏好

## Observations
- [communication] 默认清晰简洁地沟通，先给结论与关键权衡，避免空泛客套 #style
- [architecture] 偏爱轻量、本地优先、零重型外部依赖（如避免不必要的 Docker/重型数据库）的实用技术方案 #engineering
- [ux] 工具和知识库应尽量简单直观，做到零基础也能轻松上手与维护 #simplicity
`,
    createdFiles,
    config.vaultPath,
    config.tmpDir,
  );

  writeIfMissing(
    path.join(config.vaultPath, '10-Profile/principles.md'),
    `---
id: mem_profile_principles
title: 核心原则与反馈
type: feedback
domain: profile
visibility: shared
status: active
pinned: true
confidence: high
summary: 跨项目复用的工程与协作原则（Why + How to apply）
tags:
  - feedback
  - principles
valid_from: ${now}
source_agent: human
created: ${now}
updated: ${now}
verified_at: ${now}
---

# 核心原则与反馈

> 本笔记为可自由编辑或删除的示例原则；日常对话中你的明确纠偏或长期工程约定也会按 \`Why\` + \`How to apply\` 结构沉淀于此。

## 1. 重大变更前先对齐方案与边界
在动手做跨模块重构、接口变更或破坏性调整前，先梳理清楚方案、影响范围与验证标准，再编写实现并做端到端回归。

**Why:** 避免隐性返工与行为漂移，让方案与实现保持一致。
**How to apply:** 涉及核心数据结构、对外接口或不可逆迁移时，先确认方案与回滚路径再执行。

## 2. 记忆重质不重量，拒绝临时噪音
仅将长期可复用的偏好、纠偏教训、架构决策与项目关键背景写入长期记忆；不记录一次性调试流水或可直接从代码库推导的事实。

**Why:** 防止 \`MEMORY.md\` 与检索结果被陈旧噪音污染（Memory Rot）。
**How to apply:** 每次准备调用 \`memory_save\` 前自检是否跨会话仍有价值；事实变更时用 \`superseded_by\` 替代而非重复新建。
`,
    createdFiles,
    config.vaultPath,
    config.tmpDir,
  );

  const vaultParent = path.dirname(config.vaultPath);
  let seedWorkspacePathsBlock = '';
  try {
    const parentPkgPath = path.join(vaultParent, 'package.json');
    if (fs.existsSync(parentPkgPath)) {
      const parentPkg = JSON.parse(fs.readFileSync(parentPkgPath, 'utf8')) as { name?: unknown };
      if (parentPkg?.name === 'obsidiary' || parentPkg?.name === '@gunnn8/obsidiary') {
        seedWorkspacePathsBlock = `workspace_paths:\n  - ${JSON.stringify(toForwardSlash(vaultParent))}\n`;
      }
    }
  } catch {
    // Ignore unreadable or non-JSON package.json in parent directory
  }

  writeIfMissing(
    path.join(config.vaultPath, '30-Projects/obsidiary/index.md'),
    `---
id: mem_project_obsidiary
title: Obsidiary 记忆基础设施
type: project
domain: project
project: obsidiary
${seedWorkspacePathsBlock}visibility: shared
status: active
pinned: true
confidence: high
summary: 基于 Obsidian + Node 24 内置 SQLite FTS5 + PPR 图谱的跨 Agent 长期记忆基础设施
tags:
  - obsidiary
  - obsidian
  - mcp
  - knowledge-graph
  - agent-memory
relations:
  - type: uses
    target: "[[Obsidian]]"
  - type: uses
    target: "[[40-Entities/model-context-protocol|Model Context Protocol]]"
  - type: uses
    target: "[[40-Entities/ai-agents|AI Agent Ecosystem]]"
  - type: depends_on
    target: "[[40-Entities/node-built-in-sqlite|Node Built-in SQLite]]"
valid_from: ${now}
source_agent: system
created: ${now}
updated: ${now}
verified_at: ${now}
---

# Obsidiary 记忆基础设施

## 项目定位
以 \`${toForwardSlash(config.vaultPath)}\` 为唯一真相源，构建本地优先、跨 Agent 共享的 Obsidian 长期记忆引擎与可视化控制面。

## Observations
- [architecture] 纯本地零编译依赖：基于 [[40-Entities/node-built-in-sqlite|Node Built-in SQLite]] 实现 CJK 1+2-gram BM25 + FTS5 Trigram + Personalized PageRank (PPR) 多跳图谱扩散 + 双时态事实演化 #sqlite
- [integration] 通过统一内核与薄能力适配层，基于 [[40-Entities/model-context-protocol|Model Context Protocol]] 平等覆盖 [[40-Entities/ai-agents|AI Agent Ecosystem]] 5 大主流客户端 #mcp
- [extensibility] 内置 \`EmbeddingProvider\` 接口与 \`note_embeddings\` 表，可按需接入本地 Ollama 或任意 OpenAI 兼容语义向量端点 #vector

## 关联知识
- uses [[Obsidian]]
- uses [[40-Entities/model-context-protocol|Model Context Protocol]]
- uses [[40-Entities/ai-agents|AI Agent Ecosystem]]
- depends_on [[40-Entities/node-built-in-sqlite|Node Built-in SQLite]]
`,
    createdFiles,
    config.vaultPath,
    config.tmpDir,
  );

  const entitySeeds: { file: string; id: string; title: string; summary: string; body: string }[] = [
    {
      file: '40-Entities/obsidian.md',
      id: 'mem_entity_obsidian',
      title: 'Obsidian',
      summary: '本地优先 Markdown 知识库与可视化关系图谱界面',
      body: '# Obsidian\n\n- [role] 作为 Obsidiary 的人类可读编辑器、双向链接浏览器与关系图谱星系可视化层 #pkm\n- [principle] 记忆引擎与 Obsidian 进程解耦，关闭 Obsidian 时 Agent 仍可毫秒级读写 Vault\n',
    },
    {
      file: '40-Entities/model-context-protocol.md',
      id: 'mem_entity_mcp',
      title: 'Model Context Protocol',
      summary: '跨 AI Agent 共享工具与交互界面的开放标准协议（MCP + SEP-1865 MCP Apps）',
      body: '# Model Context Protocol\n\n- [role] Obsidiary 通过标准 Stdio MCP 暴露 14 个核心记忆工具与 SEP-1865 控制面板界面，零厂商锁定 #mcp\n',
    },
    {
      file: '40-Entities/ai-agents.md',
      id: 'mem_entity_ai_agents',
      title: 'AI Agent Ecosystem',
      summary: '统一接入的多 AI 客户端生态（Antigravity、DeepSeek Harness、Claude Code、Claude Desktop、Codex）',
      body: '# AI Agent Ecosystem\n\n- [architecture] 采用统一内核 + 薄能力适配层，按宿主能力分层提供 MCP、自动热索引规则、原生生命周期 Hooks 与共享 Skill #agents\n',
    },
    {
      file: '40-Entities/node-built-in-sqlite.md',
      id: 'mem_entity_node_sqlite',
      title: 'Node Built-in SQLite',
      summary: 'Node 24 内置 node:sqlite 引擎，支撑零编译依赖 FTS5 与知识图谱边表',
      body: '# Node Built-in SQLite\n\n- [decision] 选用 Node 24 原生 `node:sqlite` + FTS5 (`unicode61` + `trigram`) 替代重型外部图数据库或需 C++ 编译的原生包 #sqlite\n',
    },
  ];

  for (const seed of entitySeeds) {
    writeIfMissing(
      path.join(config.vaultPath, seed.file),
      `---
id: ${seed.id}
title: ${seed.title}
type: entity
domain: entity
visibility: shared
status: active
confidence: high
summary: ${seed.summary}
tags:
  - entity
valid_from: ${now}
source_agent: system
created: ${now}
updated: ${now}
verified_at: ${now}
---

${seed.body}`,
      createdFiles,
      config.vaultPath,
      config.tmpDir,
    );
  }

  let gitInitialized = false;
  if (options?.initGit === true && !fs.existsSync(path.join(config.vaultPath, '.git'))) {
    try {
      execFileSync('git', ['init'], {
        cwd: config.vaultPath,
        stdio: 'ignore',
        timeout: 4000,
      });
      execFileSync('git', ['add', '-A'], {
        cwd: config.vaultPath,
        stdio: 'ignore',
        timeout: 4000,
      });
      execFileSync(
        'git',
        ['-c', 'user.name=Obsidiary', '-c', 'user.email=obsidiary@local', 'commit', '-m', 'chore: initialize Obsidiary Obsidian vault', '--no-gpg-sign'],
        {
          cwd: config.vaultPath,
          stdio: 'ignore',
          timeout: 4000,
        },
      );
      gitInitialized = true;
    } catch {
      gitInitialized = false;
    }
  }

  return {
    vaultPath: config.vaultPath,
    createdDirs,
    createdFiles,
    gitInitialized,
  };
}

/**
 * Scaffolds a clean, self-contained Workspace Vault without global profile/Obsidiary seeds,
 * ensuring zero global-vs-local clutter while remaining a full native Obsidian vault.
 */
export function scaffoldWorkspaceVault(
  config: ObsidiaryConfig,
  binding: WorkspaceVaultBinding,
  options?: { initGit?: boolean },
): ScaffoldResult {
  const createdDirs: string[] = [];
  const createdFiles: string[] = [];

  const safeSlug = binding.slug.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^-+|-+$/g, '') || 'workspace';
  const workspaceDirs = [
    '.obsidian',
    '.obsidiary',
    '.obsidiary/.tmp',
    '00-Inbox/daily',
    '20-Domains/tech',
    '20-Domains/work',
    `30-Projects/${safeSlug}`,
    '40-Entities',
    '90-Archive',
  ];

  for (const relDir of workspaceDirs) {
    const absDir = path.join(config.vaultPath, relDir);
    if (!fs.existsSync(absDir)) {
      fs.mkdirSync(absDir, { recursive: true });
      createdDirs.push(relDir);
    }
  }

  writeIfMissing(
    path.join(config.vaultPath, '.gitignore'),
    ['.obsidiary/', '.obsidian/workspace.json', '.obsidian/workspace-mobile.json', '.trash/', '*.tmp-*', '.DS_Store', 'Thumbs.db'].join('\n') + '\n',
    createdFiles,
    config.vaultPath,
    config.tmpDir,
  );

  writeIfMissing(
    path.join(config.vaultPath, '.obsidian/graph.json'),
    JSON.stringify(OBSIDIAN_GRAPH_CONFIG, null, 2) + '\n',
    createdFiles,
    config.vaultPath,
    config.tmpDir,
  );

  writeIfMissing(
    path.join(config.vaultPath, '.obsidian/app.json'),
    JSON.stringify(OBSIDIAN_APP_CONFIG, null, 2) + '\n',
    createdFiles,
    config.vaultPath,
    config.tmpDir,
  );

  writeIfMissing(
    path.join(config.vaultPath, 'Welcome.md'),
    `# 工作区专属记忆库：${binding.slug}

本仓库是绑定至工作区 \`${toForwardSlash(binding.workspacePath)}\` 的**独立 Obsidiary 专属记忆库**（与全局公共库及其他工作区库物理隔离）。

- **库标识**：\`${binding.slug}\`（URI 前缀 \`memory://@${binding.slug}/...\`）
- **引擎策略**：Dream=\`${binding.dreamMode ?? binding.engineMode}\` / 向量=\`${binding.embeddingMode ?? (binding.engineMode === 'inherit' ? 'inherit' : 'local-only')}\`（默认跟随全局 \`inherit\`，可随时在控制面板或 CLI 切换为 \`local-only\` / \`host-tier2\` / \`off\`）
- **跨工作区锁**：\`${binding.strictLock ? '已锁死（仅限本工作区访问）' : '默认隐身（仅用户主动点名跨区查阅时解锁）'}\`
- **使用提示**：你可以随时在 Obsidian 中直接打开本文件夹查看专属知识图谱（\`Ctrl + G\`），所有笔记均为纯本地 Markdown。
`,
    createdFiles,
    config.vaultPath,
    config.tmpDir,
  );

  let gitInitialized = false;
  if (options?.initGit === true && !fs.existsSync(path.join(config.vaultPath, '.git'))) {
    try {
      execFileSync('git', ['init'], { cwd: config.vaultPath, stdio: 'ignore', timeout: 4000 });
      execFileSync('git', ['add', '-A'], { cwd: config.vaultPath, stdio: 'ignore', timeout: 4000 });
      execFileSync(
        'git',
        ['-c', 'user.name=Obsidiary', '-c', 'user.email=obsidiary@local', 'commit', '-m', `chore: initialize workspace vault ${binding.slug}`, '--no-gpg-sign'],
        { cwd: config.vaultPath, stdio: 'ignore', timeout: 4000 },
      );
      gitInitialized = true;
    } catch {
      gitInitialized = false;
    }
  }

  return {
    vaultPath: config.vaultPath,
    createdDirs,
    createdFiles,
    gitInitialized,
  };
}
