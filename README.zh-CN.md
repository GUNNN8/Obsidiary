<div align="center">

<img src="assets/icon-dark.svg" alt="Obsidiary" width="96" height="96" />

# Obsidiary

**基于 Obsidian 的本地优先、零厂商锁定、跨 AI Agent 长期记忆基础设施。**

[English](README.md) | [简体中文](README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/%40gunnn8%2Fobsidiary.svg)](https://www.npmjs.com/package/@gunnn8/obsidiary)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node >= 22.13](https://img.shields.io/badge/Node-%3E%3D22.13.0-339933.svg)](https://nodejs.org/)
[![MCP Compatible](https://img.shields.io/badge/Protocol-MCP%20%2B%20MCP%20Apps-6366f1.svg)](https://modelcontextprotocol.io/)
[![GUNNN8/Obsidiary MCP server](https://glama.ai/mcp/servers/GUNNN8/Obsidiary/badges/score.svg)](https://glama.ai/mcp/servers/GUNNN8/Obsidiary)

</div>

---

**Obsidiary** 以纯净的本地 **Obsidian Vault**（默认 `~/ObsidiaryVault`，另支持项目级 1 对 1 隔离的**工作区专属库**）作为唯一事实源，让 **Antigravity**、**DeepSeek Harness (`dsh`)**、**Claude Code**、**Claude Desktop**、**OpenAI Codex CLI** 以及未来任意支持 MCP / CLI 的 Agent 共享同一份可读、可控、可视化的个人长期知识图谱。

零 Docker、零重型外部图数据库、零 C++ 原生编译依赖 —— 直接基于 Node 原生内置 `node:sqlite`。

<p align="center">
  <img src="docs/media/demo-walkthrough-zh.gif" alt="Obsidiary 控制面板实机演示：黑曜石棱镜明暗切换、交互式星系知识图谱与 HippoRAG PPR 扩散脉冲、检索实验室及零 Git SQLite 快照行级回滚" width="100%" />
</p>

## 核心亮点

- **纯净 Obsidian 原生体验**：纯 Markdown + 轻量 YAML Frontmatter + `[[双链]]` + `- [category]` 语义观测。手工直接新建的无 Frontmatter 普通笔记也能宽容入库且绝不强改原文；预置 8 域彩色星系关系图谱（`graph.json`）。
- **本地混合检索 + PPR 图谱扩散 + V2 语义向量**：
  - **CJK 1+2-gram BM25**（`notes_fts`）+ **FTS5 Trigram 精确子串**（`notes_trigram`），精准捕获中文短语、驼峰命名与技术标识符；
  - **HippoRAG 风格 Personalized PageRank (PPR)** 多跳图谱扩散 + RRF 融合 + ACT-R 域感知时效衰减与访问强化；
  - **可选 V2 语义向量检索**：基于原生 `fetch`，原生兼容免费本地 **Ollama**（`/api/embed`，如 `qwen3-embedding:0.6b`、`bge-m3`）及任意 OpenAI 兼容 `/v1/embeddings` 端点；
  - **零噪音自动预召回（Pre-Recall）**：严格词覆盖率与相似度双门槛（离线 20 题真实负样本 `0.0%` 误注入）+ 长文精准命中窗口截取（`≤ 1,600` 字符）。
- **双时态事实演化 & 云盘安全快照**：
  - `valid_from` / `valid_until` + `superseded_by` 非破坏性事实演进，支持 `as_of` 历史时间点回溯；
  - **零嵌套 `.git` 依赖**：默认在 Vault 与云盘外部维护 **本机 SQLite 压缩版本快照**（`~/.obsidiary/history/<vaultHash>.sqlite`，gzip 内容寻址去重、三维自动配额裁剪），彻底杜绝 Google Drive / iCloud / OneDrive / Obsidian Sync 同步冲突，并支持一键复活已删或合并的笔记。
- **Claude-Native 主动静默记忆 + Auto-Dream 2.1**：
  - 全 5 端对齐 Claude Auto-Memory 极简理念——Agent 识别到长期有价值的偏好、原则、环境信息与架构决策时，无需反复口头强调“记住”，直接 1 步顺手静默直写，由 **Safe-by-Default 无损合并**、**CAS 乐观锁** 与 **常青防萎缩断路器** 保底；
  - **Auto-Dream 2.1** 后台自动整理：4 道由便宜到贵的门控 + 写静默冷却 + 三层模型路由（Tier 1 独立 OpenAI 兼容 API / 本地 Ollama → Tier 2 宿主轻量级子代理 → Tier 3 手动），严格四分类（`MERGE` / `SUPERSEDE` / `COEXIST` / `KEEP_SEPARATE`）。
- **工作区专属记忆库（Workspace Vaults）**：为任意私密或独立项目 1 对 1 绑定存放于工作区外部的物理隔离 Obsidian 仓库（`~/.obsidiary/vaults/<slug>/`），对项目 Git 零污染、非本工作区默认完全隐身、服务端双向防串台硬护栏，且支持单库独立配置 `dreamMode`（`inherit` / `host-tier2` / `local-only`）、`embeddingMode`（`inherit` / `local-only` / `off`）与 `strictLock`。
- **多端统一黑曜石棱镜控制面板 & 内置星系知识图谱**：单文件前端 `dist/ui/dashboard.html`，内置 **黑曜石深夜 / 玉石冷白** 一键明暗切换、**中 / EN 双语即时切换** 以及 **零依赖交互式黑曜石星系知识图谱**（8 域宝石节点、带流光脉冲的方向边、`entity_mentions` 潜在提及虚线、毛玻璃检视抽屉与 **HippoRAG PPR 多跳激活波纹**），同时服务 **Antigravity / Claude Desktop 原生 SEP-1865 MCP App**、**DeepSeek Harness 左侧栏原生面板** 与 **本地 Web UI**（`http://127.0.0.1:4319`）。

## 实机预览

> 所有实机截图均通过 `<picture>` 自动适配你的 GitHub **深色 / 浅色** 阅读主题。

### 交互式黑曜石星系知识图谱（支持实时 PPR 多跳扩散激活波纹）

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/graph-zh-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/media/graph-zh-light.png" />
  <img src="docs/media/graph-zh-dark.png" alt="Obsidiary 交互式黑曜石星系知识图谱与 PPR 实时激活脉冲及右侧毛玻璃节点检视器" width="100%" />
</picture>

### 控制面板概览 — 5 大客户端矩阵、热记忆水位仪与 Auto-Dream 四道门控

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/overview-zh-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/media/overview-zh-light.png" />
  <img src="docs/media/overview-zh-dark.png" alt="Obsidiary 控制面板概览主视图" width="100%" />
</picture>

<details>
<summary><strong>展开更多实机图：混合检索实验室 &amp; 零 Git SQLite 快照行级 Diff 回滚</strong></summary>

#### 混合检索与自动预召回调试台
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/recall-zh-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/media/recall-zh-light.png" />
  <img src="docs/media/recall-zh-dark.png" alt="Obsidiary 检索与自动预召回调试台" width="100%" />
</picture>

#### 双时态归档与零 Git 本地 SQLite 版本快照回滚
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/archive-zh-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/media/archive-zh-light.png" />
  <img src="docs/media/archive-zh-dark.png" alt="Obsidiary 双时态归档与 SQLite 快照行级 Diff 回滚" width="100%" />
</picture>

</details>

## 系统架构

```mermaid
flowchart TD
    Obs["Obsidian 桌面端（编辑器 & 星系图谱）"]
    GV["全局公共库 (~/ObsidiaryVault)"]
    WV["工作区专属库 (~/.obsidiary/vaults/&lt;slug&gt;)"]

    subgraph Core["Obsidiary 本地记忆引擎 (Node >= 22.13 · node:sqlite)"]
        IO["Vault I/O（隐藏区原子写 · 跨进程锁 · SQLite 压缩快照）"]
        Idx["派生索引（FTS5 BM25 · Trigram · 双时态边表 · V2 向量表）"]
        Rank["混合检索（RRF · HippoRAG PPR · ACT-R 衰减 · Pre-Recall 门控）"]
        Gov["记忆治理与 Auto-Dream 2.1（无损合并 · CAS 乐观锁 · 三层整理）"]
    end

    subgraph Surfaces["多协议统一接入层与控制面"]
        MCP["Stdio MCP Server（14 个记忆/库工具 + memory_console + obsidiary Prompt）"]
        Hooks["跨 Shell 钩子与原生插件（--vault · 零侵入 AGENTS.md / CLAUDE.md）"]
        UI["控制面板（MCP App · DSH 左侧栏 · http://127.0.0.1:4319）"]
        CLI["CLI（obsidiary init / connect / vault / ui / doctor）"]
    end

    C1["Antigravity"]
    C2["DeepSeek Harness (dsh)"]
    C3["Claude Code"]
    C4["Claude Desktop"]
    C5["OpenAI Codex CLI"]

    Obs <--> GV
    Obs <--> WV
    GV <--> IO
    WV <--> IO
    IO --> Idx --> Rank --> Gov
    Gov <--> MCP
    Gov <--> Hooks
    Gov <--> UI
    Gov <--> CLI
    MCP <--> C1 & C2 & C3 & C4 & C5
    Hooks <--> C1 & C2 & C3 & C5
    UI <--> C1 & C2 & C4
```

## 5 大客户端支持能力矩阵

| 客户端 | MCP 接入 | 自动热索引与预召回（Pre-Recall） | 后台 Auto-Dream 2.1 | 控制面板入口 | 使用与前置说明 |
|---|---|---|---|---|---|
| **Antigravity** | 原生插件（`mcp_config.json`） | `SessionStart` + `PreInvocation` 钩子 | `Stop` 钩子 + MCP 空闲 + `invoke_subagent` Tier 2 | 内嵌/侧栏 **MCP App**（`memory_console`）+ `http://127.0.0.1:4319` | 零侵入插件包位于 `~/.gemini/config/plugins/obsidiary/` |
| **DeepSeek Harness (`dsh`)** | `~/.dsh/cordis.patch.yml`（围栏合并） | 原生 `dsh-obsidiary` Cordis 插件（`systemPrompt` + `agent/pre-step`） | `agent/turn-stopping` + MCP 空闲 + 原生 `subagent` Tier 2 | **原生左侧栏面板**（`/obsidiary-panel/`）+ `/obsidiary` 命令 | 零侵入 `AGENTS.md`；`desktop` profile 需先退出 Desktop 再执行提示的 `dsh plugin --profile desktop add` |
| **Claude Code** | `~/.claude.json`（`mcpServers.obsidiary`） | 原生 `SessionStart` + `UserPromptSubmit` 钩子（`~/.claude/settings.json`） | `Stop` 钩子 + MCP 空闲 + `Agent(haiku)` Tier 2 | `/obsidiary` 斜杠命令 + `http://127.0.0.1:4319` | 独立规则 `~/.claude/rules/obsidiary.md`（零侵入 `CLAUDE.md`，自动迁移旧围栏） |
| **Claude Desktop** | `claude_desktop_config.json`（自动识别 Windows 三代 MSIX / macOS / Linux 路径） | 按需通过 MCP `memory_bootstrap` / `memory_recall` | MCP 空闲 Dream 调度器 | 对话/右侧栏 **SEP-1865 MCP App** + 输入框 `+` 菜单 `obsidiary` Prompt | `connect` 后重启 Claude Desktop；保留原有 `preferences` 并自动 `.bak` 备份 |
| **OpenAI Codex CLI** | `~/.codex/config.toml`（围栏合并） | 原生 `SessionStart` + `UserPromptSubmit` 钩子（`~/.codex/hooks.json`） | `Stop` 钩子 + MCP 空闲 | `/prompts:obsidiary` 指令 + `http://127.0.0.1:4319` | 零侵入 `AGENTS.md`；**首次在 Codex CLI 中需执行一次 `/hooks`** 确认信任以激活钩子 |

## 3 分钟快速开始（Windows / macOS / Linux）

### 环境要求

- **Node.js >= 22.13.0**（推荐 Node 24 LTS，内置 `node:sqlite`）
- **pnpm**（推荐）或 **npm**
- **Obsidian**（可选，用于浏览与图谱可视化；关闭 Obsidian 时引擎同样毫秒级读写）

### 方式一：通过 npm 全局安装（推荐）

```bash
npm install -g @gunnn8/obsidiary
```

> **为什么不要用 `npx @gunnn8/obsidiary connect`？**
> `connect` 会把 `dist/mcp.js` 与各 Hook 脚本的绝对路径写入客户端配置文件。若通过 `npx` / `pnpm dlx` 临时缓存目录（`_npx`）执行 `connect`，缓存清理后客户端将无法启动 MCP 与钩子。请务必先 `npm install -g @gunnn8/obsidiary` 或克隆源码构建后再运行 `connect`。

### 方式二：从源码克隆构建

支持 `pnpm` 与纯 `npm` 双通：

```bash
git clone https://github.com/GUNNN8/Obsidiary.git
cd Obsidiary

# 使用 pnpm（推荐）
pnpm install
pnpm run build

# 或使用 npm
# npm install
# npm run build

# 可选：注册全局命令行工具 `obsidiary` / `obsidiary-mcp`
npm link
```

### 初始化并接入客户端

#### 图形界面引导（最省心）

```bash
obsidiary ui
# 若未执行 npm link：node dist/cli.js ui
```

浏览器打开 `http://127.0.0.1:4319`：
1. 在顶部引导卡确认 Vault 目录（默认 `~/ObsidiaryVault`），点击 **「初始化 Vault 并保存为默认目录」**；
2. 在 **「本机 AI 客户端生态接入」** 勾选已探测到的客户端，点击 **「接入 / 同步所选」**；
3. 按需在 **「模型与密钥」** 配置本地 Ollama 或云端 OpenAI 兼容向量/整理模型；
4. 打开 Obsidian → **打开本地文件夹作为仓库** → 选择 `~/ObsidiaryVault`，按 `Ctrl + G`（macOS 为 `Cmd + G`）浏览彩色知识图谱。

#### 或纯终端命令行初始化

```bash
# 1. 初始化默认本地 Vault（~/ObsidiaryVault，或传入自定义目录）
obsidiary init

# 2. 扫描并自动接入本机所有已探测客户端
obsidiary connect --scan
obsidiary connect --auto

# macOS GUI 客户端（Claude Desktop / Antigravity）使用 Homebrew/nvm 的 Node 时建议：
# obsidiary connect --auto --node-bin auto

# 3. 运行全组件一键健康自检
obsidiary doctor
```

## 日常使用指南

### 自然语言日常交互

接入后无需记命令，正常对话即可：
- **主动沉淀**：聊到长期偏好、电脑/环境配置、架构选型或纠偏教训时，已接入 Agent 会自动顺手静默 `memory_save`（无损增量合并 + 快照随时可回滚）。
- **检索与时间回溯**：直接问 *“之前关于分表是怎么定的？”* 或 *“12 月之前我们用的是哪套方案？”*（自动走双时态 `as_of` 查询）。
- **一键遗忘**：说 *“忘掉之前那个旧代理地址”* → Agent 一步调用 `memory_delete`。
- **唤起面板**：直接说 *“打开 Obsidiary 控制面板”*，或输入 `/obsidiary` / `/prompts:obsidiary` / 点击 DSH 左侧栏图标。
- **手动做梦整理**：说 *“帮我整理一下记忆库，合并重复并清理孤岛”*。

### 工作区专属记忆库（Workspace Vaults）

为隐私项目或大型独立仓库创建 1 对 1 物理隔离记忆库（默认存于项目外部 `~/.obsidiary/vaults/<slug>/`，绝不污染项目 Git）：

```bash
# 创建专属库（默认跟随全局 inherit 策略，自动注册至本机 Obsidian 仓库列表）
obsidiary vault create /path/to/my-app

# 高隐私零外发专属库（local-only + 锁死仅限本工作区访问）
obsidiary vault create /path/to/secret-app --mode local-only --strict-lock

# 查看、调整策略、同步 Obsidian 列表或安全解绑（解绑保留磁盘 Markdown 文件）
obsidiary vault list
obsidiary vault update my-app --dream-mode host-tier2 --embedding-mode inherit
obsidiary vault sync-obsidian
obsidiary vault remove my-app
```

也可以直接用自然语言告诉 Agent：*“给当前工作区建一个独立记忆库。”*

### 免费本地 Ollama vs 云端 OpenAI 兼容模型/向量配置

所有 API Key 与端点仅存本机 `~/.obsidiary/config.json`（POSIX 强制 `0600` 权限），**永不写入 Obsidian Vault**：

```bash
# 方案 A：纯免费本地 Ollama（零云端外发）
obsidiary embed-config --provider ollama --model qwen3-embedding:0.6b
obsidiary embed
obsidiary dream-config --base-url http://127.0.0.1:11434/v1 --model qwen2.5:7b

# 方案 B：云端 OpenAI 兼容端点（优先用环境变量名而非明文密钥）
obsidiary dream-config --base-url https://api.openai.com/v1 --model gpt-4o-mini --api-key-env OPENAI_API_KEY
obsidiary embed-config --provider openai --base-url https://api.openai.com/v1 --model text-embedding-3-small --api-key-env OPENAI_API_KEY
```

### 隐私红线

- **私密笔记硬隔离**：无论是否带有 YAML Frontmatter，任何含 `visibility: private`、`tags: [private]`、`#private` 标签或路径/文件名含 `private` 的笔记，**绝不会**被 MCP 读写工具、`MEMORY.md`、语义向量、自动预召回、Auto-Dream LLM 以及默认 Git 历史/控制面板视图读取、修改或外发。
- **单笔记与工作区零云端外发**：单条笔记标记 `visibility: local-only` 或工作区库开启 `--mode local-only`（或 `--embedding-mode local-only`）后，均严格禁止远端云端向量与 Dream LLM（含 `fastBaseUrl`）外发；在 `local-only` 工作区内触发自动预召回时也会同步跳过全局库的远端向量查询，防止提问文本顺带外发。

## 常用 CLI 速查

```bash
obsidiary init [vaultPath] [--with-git]                     # 初始化纯净 Obsidian Vault
obsidiary connect [--scan | --auto | --target <list|all>] [--node-bin <path|auto>] [--dry-run]
obsidiary disconnect --target <list|all> [--dry-run]        # 安全卸载接入（自动 .bak 备份）
obsidiary ui [--port 4319] [--no-open] [--standalone]       # 启动或打开本地控制面板
obsidiary doctor [--json]                                   # 全组件一键健康自检
obsidiary vault <create|list|update|remove|sync-obsidian>   # 管理工作区专属库
obsidiary recall "<查询词>" [--depth 2] [--as-of YYYY-MM-DD] # 混合检索 + PPR 多跳 + 双时态回溯
obsidiary bootstrap [--cwd <dir>]                           # 输出热索引与当前目录自动路由项目
obsidiary dream [--check-gate | --worker --force]           # 门控检查或执行 Auto-Dream 2.1
obsidiary reindex [--fix-links]                             # 重建 SQLite 索引并规范化 Obsidian 双链
obsidiary history [relPath] [--limit 20] [--prune]          # 查看或裁剪本机 SQLite 压缩快照
obsidiary embed [--force]                                   # 差量补齐或全量重建 V2 语义向量
```

## 常见排障与完全卸载

- **macOS GUI 客户端（Claude Desktop / Antigravity）找不到 `node`**：macOS 图形应用默认不继承 Homebrew/nvm 的 Shell `PATH`，执行 `obsidiary connect --auto --node-bin auto` 固化当前 Node 绝对路径即可。
- **端口 `4319` 已被占用**：已连接的 MCP 进程会自动在 `127.0.0.1:4319` 托管控制面板并支持热接管；`obsidiary ui` 会优先复用健康同版本实例，版本不一致时自动顺延端口。
- **完全卸载**：
  ```bash
  obsidiary disconnect --target all   # 清理所有客户端 MCP/Hook/规则/技能（自动保留 .bak 备份）
  npm uninstall -g @gunnn8/obsidiary  # 若源码 npm link 则运行 npm unlink -g @gunnn8/obsidiary
  # 可选：手动删除 ~/.obsidiary/（本机配置与 SQLite 快照）。你的 Markdown 笔记 Vault 始终完好无损！
  ```

更多排障细节（Windows MSIX Claude Desktop、Codex `/hooks`、Node 22/24 告警、Obsidian 列表同步与快照回滚）见 [docs/troubleshooting.md](docs/troubleshooting.md)。

## 开发与验证

```bash
pnpm run check          # 类型检查 + 编译 + 单文件 UI + 全量单测 + 隐私防呆门禁
pnpm run eval           # 离线检索 / 双时态 / 隐私 / 预召回负样本评测基准
npm run check           # 兼容纯 npm 环境（无需 pnpm）
```

## 文档导航

- [系统架构设计](docs/architecture.md) — 四层内核、混合检索 + PPR + V2 向量、双时态、SQLite 快照与 Auto-Dream 2.1
- [Vault 目录与 Schema 规范](docs/vault-schema.md) — 目录约定、YAML Frontmatter、观测与关系语法、双链规范化与宽容解析
- [MCP 工具与多端适配规范](docs/mcp-and-adapters.md) — 14 个核心工具、SEP-1865 控制面板、跨 Shell 钩子与 5 大客户端适配器
- [工作区专属记忆库](docs/workspace-vaults.md) — 1 对 1 隔离存储、双向防污染硬护栏与独立策略配置
- [安装与运维排障手册](docs/troubleshooting.md) — macOS PATH、Windows MSIX、Node 22/24、Obsidian 注册表与回滚卸载
- [安全策略](SECURITY.md) · [更新日志](CHANGELOG.md) · [贡献指南](CONTRIBUTING.md)

## 开源协议

[MIT](LICENSE)
