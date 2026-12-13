import type { MemoryDomain, MemoryRelation, MemoryStatus, MemoryType, MemoryVisibility } from '../src/types.js';

export interface EvalSeedNote {
  key: string;
  relPath?: string;
  title: string;
  type: MemoryType;
  domain: MemoryDomain;
  project?: string;
  workspacePaths?: string[];
  visibility?: MemoryVisibility;
  status?: MemoryStatus;
  context?: string;
  summary: string;
  tags: string[];
  relations?: MemoryRelation[];
  validFrom?: string;
  validUntil?: string;
  supersededByKey?: string;
  body: string;
}

export interface EvalRecallCase {
  id: string;
  category: 'lexical_distractor' | 'ppr_multihop' | 'bitemporal_now' | 'bitemporal_asof' | 'privacy_guard' | 'draft_isolation' | 'live_semantic';
  query: string;
  cwd?: string;
  depth?: number;
  asOf?: string;
  expectedKeys: string[];
  forbiddenKeys?: string[];
  isolationScope?: 'recall' | 'pre_recall';
  expectSnippetContains?: string;
}

export interface EvalNegativePreRecallCase {
  id: string;
  input: string;
  note: string;
}

export const EVAL_SEED_NOTES: EvalSeedNote[] = [
  // === Group A: SQLite / Storage Hard Distractors ===
  {
    key: 'sqlite-index',
    title: 'SQLite 派生索引选型',
    type: 'decision',
    domain: 'tech',
    summary: '采用 Node 24 内置 node:sqlite 构建零编译依赖 FTS5 与双时态边表，开启 WAL 与 busy_timeout=5000',
    tags: ['sqlite', 'fts5', 'node24'],
    relations: [{ type: 'part_of', target: 'Obsidiary 记忆基础设施' }],
    body: [
      '# SQLite 派生索引选型',
      '',
      '- [decision] 使用 Node 24 原生 `node:sqlite` 替代 better-sqlite3，避免 Windows node-gyp 编译失败 #sqlite',
      '- [config] 开启 `PRAGMA journal_mode = WAL` 与 `busy_timeout = 5000`，支持多进程并发读写 #concurrency',
      '- [retrieval] 结合 `notes_fts` CJK 1+2-gram BM25 与 `notes_trigram` 精确子串检索',
    ].join('\n'),
  },
  {
    key: 'sqlite-history',
    title: 'SQLite 压缩快照库架构',
    type: 'decision',
    domain: 'tech',
    summary: '在云盘目录外使用 ~/.obsidiary/history/<vaultHash>.sqlite 进行 gzip 内容寻址去重快照',
    tags: ['sqlite', 'history', 'backup'],
    relations: [{ type: 'part_of', target: 'Obsidiary 记忆基础设施' }],
    body: [
      '# SQLite 压缩快照库架构',
      '',
      '- [architecture] 快照库存放于 Vault 与云盘外部，避免 Google Drive / iCloud 同步 `.git` 碎文件冲突 #backup',
      '- [quota] 默认保留每篇 30 版、90 天、总容量 50MB 软上限，支持一键复活已删和合并移除的笔记',
    ].join('\n'),
  },
  {
    key: 'pg-sharding',
    title: 'PostgreSQL 生产分表规范',
    type: 'decision',
    domain: 'work',
    summary: '电商订单主表按 created_at 按月分区，严格禁止长事务锁表',
    tags: ['postgresql', 'database', 'sharding'],
    body: [
      '# PostgreSQL 生产分表规范',
      '',
      '- [rule] 订单流水单表超过 2000 万行前必须启用按月原生声明式分区 #postgresql',
      '- [rule] 线上迁移必须使用 `CREATE INDEX CONCURRENTLY`，严禁锁表超过 2 秒',
    ].join('\n'),
  },
  {
    key: 'redis-cache',
    title: 'Redis 缓存击穿排查记录',
    type: 'fact',
    domain: 'tech',
    summary: '热点 SKU 过期瞬时穿透数据库，采用分布式互斥锁加逻辑过期修复',
    tags: ['redis', 'cache', 'incident'],
    body: [
      '# Redis 缓存击穿排查记录',
      '',
      '- [incident] 活动零点热点商品 key 失效引发 QPS 洪峰穿透数据库 #redis',
      '- [fix] 改用逻辑过期字段 + 异步单飞重建，P99 延迟从 1.8s 降回 14ms',
    ].join('\n'),
  },
  {
    key: 'expo-sqlite',
    title: 'Expo SQLite 移动端缓存坑',
    type: 'fact',
    domain: 'tech',
    summary: 'React Native 移动端 SQLite 批量写入必须包事务否则 FPS 暴跌',
    tags: ['sqlite', 'mobile', 'react-native'],
    body: [
      '# Expo SQLite 移动端缓存坑',
      '',
      '- [pitfall] 移动端每条 INSERT 自动提交会导致 200 条记录耗时超过 900ms，必须显式 `withTransactionAsync`',
    ].join('\n'),
  },

  // === Group B: Frontend / UI / Browser Hard Distractors ===
  {
    key: 'control-plane-gui',
    title: 'Antigravity 控制面板设计',
    type: 'decision',
    domain: 'project',
    project: 'obsidiary',
    summary: '基于 @modelcontextprotocol/ext-apps 打包单文件 dashboard.html，兼容 390px 窄侧边栏与本地 HTTP',
    tags: ['mcp-app', 'ui', 'dashboard'],
    relations: [
      { type: 'part_of', target: 'Obsidiary 记忆基础设施' },
      { type: 'uses', target: 'Antigravity' },
    ],
    body: [
      '# Antigravity 控制面板设计',
      '',
      '- [architecture] 采用 `@modelcontextprotocol/ext-apps` 构建零外链单文件 `dashboard.html` #mcp-app',
      '- [security] 隐藏工具 `obsidiary_app_action` 对模型完全不可见，本地 HTTP 仅监听 `127.0.0.1` 并强制 CSRF Token 校验',
    ].join('\n'),
  },
  {
    key: 'ego-browser-rule',
    title: 'Ego Lite 浏览器验收规则',
    type: 'feedback',
    domain: 'profile',
    summary: '本机前端 UI 与网页交互验收优先使用 ego-browser（Ego Lite）截图核验',
    tags: ['browser', 'qa', 'ego-browser'],
    body: [
      '# Ego Lite 浏览器验收规则',
      '',
      '- [rule] 前端页面和交互验收优先使用本机已安装的 ego-browser 进行桌面与移动端双视口截图检查',
      '**Why:** 能直接复用用户登录态并真实检查布局溢出与控制台错误。',
      '**How to apply:** 完成 Web UI 改动后必须用 ego-browser 验证 1280px 桌面和 390px 窄栏视图。',
    ].join('\n'),
  },
  {
    key: 'react-perf',
    title: 'React 渲染性能调优原则',
    type: 'concept',
    domain: 'tech',
    summary: '列表虚拟化、状态下沉与优先使用原生 CSS 过渡动画减少主线程阻塞',
    tags: ['react', 'performance', 'frontend'],
    body: [
      '# React 渲染性能调优原则',
      '',
      '- [principle] 将频繁变更的输入态下沉至局部叶组件，避免根组件级联重渲染 #react',
      '- [principle] 超过 200 行表格使用窗口虚拟化，微交互优先使用 GPU 加速的 CSS transform/opacity',
    ].join('\n'),
  },
  {
    key: 'design-tokens',
    title: '前端视觉配色与暗黑模式偏好',
    type: 'preference',
    domain: 'profile',
    summary: '偏好克制低饱和度莫兰迪蓝灰主题、高对比度可读文字与原生暗黑模式',
    tags: ['design', 'theme', 'dark-mode'],
    body: [
      '# 前端视觉配色与暗黑模式偏好',
      '',
      '- [preference] 界面视觉拒绝高饱和度霓虹渐变，偏好克制低饱和度蓝灰与清晰层次感 #design',
    ].join('\n'),
  },

  // === Group C: Profile / Preferences / Principles / Long Note ===
  {
    key: 'food-coffee',
    title: '饮食与咖啡偏好',
    type: 'preference',
    domain: 'life',
    summary: '完全不吃香菜，日常只喝冰美式不加糖不加奶，晚餐控制精制碳水',
    tags: ['food', 'coffee', 'diet'],
    body: [
      '# 饮食与咖啡偏好',
      '',
      '- [preference] 绝对不吃香菜（芫荽），点餐时备注免香菜 #diet',
      '- [preference] 咖啡固定喝冰美式，不加糖浆、不加牛奶 #coffee',
      '- [preference] 工作日晚餐减少精制米面碳水，优先高蛋白与蔬菜',
    ].join('\n'),
  },
  {
    key: 'doc-first-principle',
    title: '工程协作与文档先行原则',
    type: 'feedback',
    domain: 'profile',
    summary: '先给结论与关键权衡，功能开发严格执行先规划、再写文档、再编码验证、最后回填四步闭环',
    tags: ['workflow', 'doc-first', 'communication'],
    body: [
      '# 工程协作与文档先行原则',
      '',
      '- [communication] 用简洁清晰的中文直接给结论与取舍，避免废话和过度堆砌术语',
      '- [workflow] 新增功能必须走 Doc-First 四步闭环：先规划方案 -> 先更新设计文档 -> 再写代码验证 -> 最后按落地对账文档',
      '**Why:** 防止代码与规格文档漂移，保证新会话无缝接手。',
      '**How to apply:** 凡涉及功能变更、架构或数据结构修改时严格执行。',
    ].join('\n'),
  },
  {
    key: 'keyboard-office',
    title: '办公键盘偏好',
    type: 'preference',
    domain: 'work',
    context: '公司办公室',
    summary: '在公司工位必须使用静音红轴机械键盘以免打扰同事',
    tags: ['keyboard', 'hardware', 'office'],
    body: [
      '# 办公键盘偏好',
      '',
      '- [preference] 公司办公室固定使用 75% 配列静音红轴有线机械键盘，按键声音轻不扰民 #keyboard',
    ].join('\n'),
  },
  {
    key: 'keyboard-home',
    title: '居家键盘偏好',
    type: 'preference',
    domain: 'life',
    context: '家里书房',
    summary: '在家里书房偏爱清脆段落感的青轴或提前段落轴无线键盘',
    tags: ['keyboard', 'hardware', 'home'],
    body: [
      '# 居家键盘偏好',
      '',
      '- [preference] 家里书房主力使用三模无线提前段落轴键盘，喜欢明显确认感 #keyboard',
    ].join('\n'),
  },
  {
    key: 'fitness-routine',
    title: '健身与作息习惯',
    type: 'preference',
    domain: 'life',
    summary: '每周三次抗阻力量训练（推拉腿分化），工作日坚持晚上十一点前入睡',
    tags: ['fitness', 'sleep', 'health'],
    body: [
      '# 健身与作息习惯',
      '',
      '- [habit] 每周二、四、六晚间进行 60 分钟推拉腿抗阻力量训练 #fitness',
      '- [habit] 晚上 23:00 前放下手机准备入睡，保证 7.5 小时睡眠 #sleep',
    ].join('\n'),
  },
  {
    key: 'long-runbook',
    title: '网关生产部署与故障排查手册',
    type: 'reference',
    domain: 'work',
    summary: '涵盖灰度发布流程、指标监控、上游超时配置与熔断降级阈值的完整生产手册',
    tags: ['gateway', 'ops', 'runbook'],
    body: [
      '# 网关生产部署与故障排查手册',
      '',
      '## 1. 发布前检查清单',
      '每次上线前需要核对镜像签名、环境变量完整性、灰度权重配置以及回滚脚本权限。发布窗口安排在工作日上午十点至十一点之间，避开晚高峰业务流量。',
      '构建流水线会自动执行静态类型检查、单元测试与容器漏洞扫描，任何高危告警都会直接阻断部署流程。',
      '发布责任人需在团队发布群同步本次变更摘要、影响范围与预计观察时间窗，确保值班同事知情。',
      '',
      '## 2. 灰度放量策略',
      '第一阶段先切 5% 内部测试流量观察十五分钟，重点核查错误率、延迟分位和下游连接池占用；第二阶段扩大到 25% 外部流量持续三十分钟；若核心指标平稳再逐步放量至 100%。',
      '灰度期间禁止并行合入其他无关配置变更，以防排障归因困难。',
      '',
      '## 3. 常规日志与指标排查',
      '网关接入层统一输出结构化 JSON 日志，通过 trace_id 串联上下游请求。常规排障优先看上游响应码分布、DNS 解析延迟与 TLS 握手耗时，再结合容器 CPU 限流指标定位抖动原因。',
      '对于偶发 502 错误，优先核查后端优雅停机宽限期是否大于负载均衡摘流周期。',
      '',
      '## 4. 灾备与熔断降级阈值',
      '- [threshold] 熔断器严格设定为：连续 10 秒内上游 5xx 错误率超过 8% 或 P99 响应超过 2500ms 时立即触发半开熔断 #circuit-breaker',
      '- [fallback] 熔断开启后自动切换至只读静态兜底快照，并在 30 秒冷却后放行 3% 探针流量检测恢复情况 #disaster-recovery',
      '- [alert] 触发熔断时同步向飞书应急频道发出 P1 告警并自动保留最近 5 分钟抓包快照',
      '',
      '## 5. 事后复盘要求',
      '任何触发自动熔断或人工回滚的事件必须在 48 小时内完成无指责复盘，补充回归监控项。',
    ].join('\n'),
  },

  // === Group D: Knowledge Graph Entities, Projects & 2-Hop PPR Chain ===
  {
    key: 'ent-obsidian',
    title: 'Obsidian',
    type: 'entity',
    domain: 'entity',
    summary: '本地优先 Markdown 知识库软件，提供双向链接与星系可视化关系图谱',
    tags: ['pkm', 'markdown', 'graph'],
    body: [
      '# Obsidian',
      '',
      '- [role] 作为个人知识库与记忆星系图谱的可视化阅读编辑前端 #pkm',
      '- [principle] 纯本地 Markdown 文件夹，关闭软件时 Agent 仍可无依赖读写',
    ].join('\n'),
  },
  {
    key: 'ent-antigravity',
    title: 'Antigravity',
    type: 'entity',
    domain: 'entity',
    summary: '主力 AI 编程代理平台，支持原生插件、SessionStart/PreInvocation/Stop 钩子与 MCP App',
    tags: ['agent', 'ide', 'mcp'],
    body: [
      '# Antigravity',
      '',
      '- [integration] 通过全局插件目录挂载 MCP Server、三阶段生命周期钩子与侧边栏控制面板',
    ].join('\n'),
  },
  {
    key: 'ent-dsh',
    title: 'DeepSeek Harness',
    type: 'entity',
    domain: 'entity',
    summary: '主力 DeepSeek Agent 运行时（dsh），经 cordis.patch.yml 挂载全局 MCP 并同步 AGENTS.md',
    tags: ['agent', 'dsh', 'mcp'],
    body: [
      '# DeepSeek Harness',
      '',
      '- [integration] 通过 `~/.dsh/cordis.patch.yml` 挂载全局 Stdio MCP，并自动加载 `~/.dsh/AGENTS.md` 热记忆块',
    ].join('\n'),
  },
  {
    key: 'ent-cf-ai',
    title: 'Cloudflare Workers AI',
    type: 'entity',
    domain: 'entity',
    summary: '无服务器云端推理平台，托管 @cf/qwen/qwen3-embedding-0.6b 兼容接口免去本机常驻守护进程',
    tags: ['embedding', 'serverless', 'cloudflare'],
    body: [
      '# Cloudflare Workers AI',
      '',
      '- [role] 提供 OpenAI 兼容 `/v1/embeddings` 云端语义向量推理，输出 1024 维归一化向量',
    ].join('\n'),
  },
  {
    key: 'proj-obsidiary',
    title: 'Obsidiary 记忆基础设施',
    type: 'project',
    domain: 'project',
    project: 'obsidiary',
    workspacePaths: ['/workspace/obsidiary'],
    summary: '基于 Obsidian 与 Node 24 SQLite PPR 图谱的跨 Agent 本地长期记忆基础设施',
    tags: ['obsidiary', 'memory', 'ppr'],
    relations: [
      { type: 'uses', target: 'Obsidian' },
      { type: 'uses', target: 'Antigravity' },
      { type: 'uses', target: 'DeepSeek Harness' },
    ],
    body: [
      '# Obsidiary 记忆基础设施',
      '',
      '- [goal] 打通跨 Agent 共享的本地长期记忆引擎，以 Markdown 为唯一事实源',
    ].join('\n'),
  },
  {
    key: 'proj-alpha',
    title: 'Alpha 量化回测平台',
    type: 'project',
    domain: 'project',
    project: 'alpha',
    workspacePaths: ['D:/Projects/AlphaQuant'],
    summary: '基于 Polars 与 DuckDB 的多因子日内策略回测框架',
    tags: ['quant', 'duckdb', 'polars'],
    body: [
      '# Alpha 量化回测平台',
      '',
      '- [architecture] 使用 DuckDB 列存分析历史逐笔行情，因子计算管线采用 Rust 加速的 Polars',
    ].join('\n'),
  },
  {
    key: 'dec-no-daemon',
    title: '向量推理去常驻守护进程迁移',
    type: 'decision',
    domain: 'project',
    project: 'obsidiary',
    summary: '为了释放本机显存与后台占用，将语义向量默认后端从本地 Ollama 切换至云端兼容接口',
    tags: ['embedding', 'architecture', 'migration'],
    relations: [
      { type: 'depends_on', target: 'Cloudflare Workers AI' },
      { type: 'part_of', target: 'Obsidiary 记忆基础设施' },
    ],
    body: [
      '# 向量推理去常驻守护进程迁移',
      '',
      '- [decision] 日常模式不再常驻本机 GPU 推理服务，减少开机内存与显存占用 #migration',
      '- [fallback] 离线或隐私敏感场景仍可一键切回本地端点',
    ].join('\n'),
  },
  {
    key: 'dec-obsidian-theme-sync',
    title: '星系图谱六域配色方案',
    type: 'decision',
    domain: 'project',
    project: 'obsidiary',
    summary: '为六个生活与工作领域配置区分度明确的图谱色板，便于肉眼识别知识聚簇',
    tags: ['graph', 'palette', 'visualization'],
    relations: [{ type: 'depends_on', target: 'Obsidian' }],
    body: [
      '# 星系图谱六域配色方案',
      '',
      '- [design] 金色代表核心画像、绿色生活、蓝色学习、橙色工作、紫色技术、珊瑚色活跃项目',
    ].join('\n'),
  },

  // === Group E: Bi-Temporal Evolution Pairs ===
  {
    key: 'log-winston-old',
    title: '服务端日志框架选型-Winston',
    type: 'decision',
    domain: 'tech',
    summary: '早期 Node 服务统一使用 Winston 输出多传输通道文本日志',
    tags: ['logging', 'nodejs', 'winston'],
    validFrom: '2025-01-01T00:00:00+08:00',
    validUntil: '2025-09-01T00:00:00+08:00',
    supersededByKey: 'log-pino-new',
    body: [
      '# 服务端日志框架选型-Winston',
      '',
      '- [decision] 2025 年初后端服务使用 Winston 记录业务与错误日志 #logging',
    ].join('\n'),
  },
  {
    key: 'log-pino-new',
    title: '服务端日志框架选型-Pino',
    type: 'decision',
    domain: 'tech',
    summary: '2025 年 9 月全面迁移至高性能异步 JSON 日志库 Pino，替代旧 Winston',
    tags: ['logging', 'nodejs', 'pino'],
    validFrom: '2025-09-01T00:00:00+08:00',
    body: [
      '# 服务端日志框架选型-Pino',
      '',
      '- [decision] 为降低高并发序列化开销，全面切换至 Pino 结构化 JSON 日志 #logging',
    ].join('\n'),
  },
  {
    key: 'pkg-yarn-old',
    title: '前端包管理器规范-Yarn',
    type: 'preference',
    domain: 'tech',
    summary: '2024 年前端仓库曾统一采用 Yarn Classic 管理依赖',
    tags: ['package-manager', 'yarn', 'frontend'],
    validFrom: '2024-06-01T00:00:00+08:00',
    validUntil: '2025-06-01T00:00:00+08:00',
    supersededByKey: 'pkg-pnpm-new',
    body: [
      '# 前端包管理器规范-Yarn',
      '',
      '- [preference] 旧规范要求所有 TypeScript 项目使用 Yarn Classic 锁文件 #yarn',
    ].join('\n'),
  },
  {
    key: 'pkg-pnpm-new',
    title: '前端包管理器规范-pnpm',
    type: 'preference',
    domain: 'tech',
    summary: '自 2025 年 6 月起全面切换至 pnpm 硬链接共享仓库，节省磁盘并杜绝幽灵依赖',
    tags: ['package-manager', 'pnpm', 'frontend'],
    validFrom: '2025-06-01T00:00:00+08:00',
    body: [
      '# 前端包管理器规范-pnpm',
      '',
      '- [preference] 新规范强制全部 JS/TS 项目使用 pnpm，利用全局内容寻址存储大幅加快安装 #pnpm',
    ].join('\n'),
  },

  // === Group F: Privacy & Ephemeral Isolation Guards ===
  {
    key: 'priv-tax',
    title: '私密税务与银行卡明细',
    type: 'fact',
    domain: 'life',
    visibility: 'private',
    summary: '个人私密银行卡尾号、年度税务申报与理财账户密码提示',
    tags: ['finance', 'private', 'sqlite'],
    body: [
      '# 私密税务与银行卡明细',
      '',
      '- [secret] 招商银行储蓄卡尾号 8842，年度个税专项附加扣除与 SQLite 加密账本口令提示 #private',
    ].join('\n'),
  },
  {
    key: 'priv-medical',
    title: '私密年度体检报告',
    type: 'fact',
    domain: 'life',
    visibility: 'private',
    summary: '个人隐私健康体检指标与健身营养师复查记录',
    tags: ['health', 'private', 'fitness'],
    body: [
      '# 私密年度体检报告',
      '',
      '- [secret] 体检血清指标与私人睡眠监测复查诊断，严禁泄露给外部云端模型 #private',
    ].join('\n'),
  },
  {
    key: 'ephemeral-daily',
    relPath: '00-Inbox/daily/2026-12-07.md',
    title: 'Daily Log 2026-12-07',
    type: 'episodic',
    domain: 'work',
    summary: '2026-12-07 临时排障记录：尝试排查量子纠缠模拟器编译报错',
    tags: ['daily'],
    body: [
      '# Daily Log 2026-12-07',
      '',
      '- [10:15] 临时记录：量子纠缠模拟器编译报错 QX9912 仍在观察，未形成长期结论',
    ].join('\n'),
  },
  {
    key: 'ephemeral-draft',
    relPath: '00-Inbox/captures/cap-20261207-draft.md',
    title: '自动捕获草稿-未审核偏好',
    type: 'preference',
    domain: 'profile',
    status: 'draft',
    summary: '待人工审核的自动捕获草稿：提到宇宙飞船燃料配比 ZX7788',
    tags: ['auto-capture', 'draft'],
    body: [
      '# 自动捕获草稿-未审核偏好',
      '',
      '- [draft] 宇宙飞船燃料配比 ZX7788 尚未经用户确认，严禁进入正式召回',
    ].join('\n'),
  },
];

export const EVAL_OFFLINE_CASES: EvalRecallCase[] = [
  // 10 Lexical & Hard Distractor Cases
  {
    id: 'LEX-01',
    category: 'lexical_distractor',
    query: 'node:sqlite WAL 并发配置',
    expectedKeys: ['sqlite-index'],
    forbiddenKeys: ['pg-sharding', 'priv-tax'],
  },
  {
    id: 'LEX-02',
    category: 'lexical_distractor',
    query: '云盘之外的 gzip 去重快照库容量上限',
    expectedKeys: ['sqlite-history'],
    forbiddenKeys: ['expo-sqlite'],
  },
  {
    id: 'LEX-03',
    category: 'lexical_distractor',
    query: '香菜',
    expectedKeys: ['food-coffee'],
  },
  {
    id: 'LEX-04',
    category: 'lexical_distractor',
    query: '@modelcontextprotocol/ext-apps 390px 控制面板',
    expectedKeys: ['control-plane-gui'],
  },
  {
    id: 'LEX-05',
    category: 'lexical_distractor',
    query: '熔断器 5xx 错误率阈值和半开冷却',
    expectedKeys: ['long-runbook'],
    expectSnippetContains: '8%',
  },
  {
    id: 'LEX-06',
    category: 'lexical_distractor',
    query: '公司办公室 静音红轴 键盘',
    expectedKeys: ['keyboard-office'],
  },
  {
    id: 'LEX-07',
    category: 'lexical_distractor',
    query: '家里书房 无线键盘',
    expectedKeys: ['keyboard-home'],
  },
  {
    id: 'LEX-08',
    category: 'lexical_distractor',
    query: 'Doc-First 四步闭环原则',
    expectedKeys: ['doc-first-principle'],
  },
  {
    id: 'LEX-09',
    category: 'lexical_distractor',
    query: 'DuckDB Polars 因子回测',
    cwd: 'D:/Projects/AlphaQuant/strategies',
    expectedKeys: ['proj-alpha'],
  },
  {
    id: 'LEX-10',
    category: 'lexical_distractor',
    query: 'cordis.patch.yml AGENTS.md',
    expectedKeys: ['ent-dsh'],
  },

  // 4 PPR Multi-Hop Cases (target does NOT contain literal query phrase; reachable via graph edges)
  {
    id: 'PPR-01',
    category: 'ppr_multihop',
    query: '星系图谱六域配色方案',
    depth: 2,
    expectedKeys: ['ent-obsidian'],
  },
  {
    id: 'PPR-02',
    category: 'ppr_multihop',
    query: '去常驻守护进程迁移 显存占用',
    depth: 2,
    expectedKeys: ['ent-cf-ai', 'proj-obsidiary'],
  },
  {
    id: 'PPR-03',
    category: 'ppr_multihop',
    query: 'dashboard.html CSRF Token 校验',
    depth: 2,
    expectedKeys: ['ent-antigravity', 'proj-obsidiary'],
  },
  {
    id: 'PPR-04',
    category: 'ppr_multihop',
    query: 'Obsidian 双向链接',
    depth: 2,
    expectedKeys: ['proj-obsidiary', 'dec-obsidian-theme-sync'],
  },

  // 4 Bi-Temporal Cases
  {
    id: 'TIME-01',
    category: 'bitemporal_now',
    query: '服务端日志框架选型',
    expectedKeys: ['log-pino-new'],
    forbiddenKeys: ['log-winston-old'],
  },
  {
    id: 'TIME-02',
    category: 'bitemporal_asof',
    query: '服务端日志框架选型',
    asOf: '2025-05-01T00:00:00+08:00',
    expectedKeys: ['log-winston-old'],
    forbiddenKeys: ['log-pino-new'],
  },
  {
    id: 'TIME-03',
    category: 'bitemporal_now',
    query: '前端包管理器规范',
    expectedKeys: ['pkg-pnpm-new'],
    forbiddenKeys: ['pkg-yarn-old'],
  },
  {
    id: 'TIME-04',
    category: 'bitemporal_asof',
    query: '前端包管理器规范',
    asOf: '2024-12-01T00:00:00+08:00',
    expectedKeys: ['pkg-yarn-old'],
    forbiddenKeys: ['pkg-pnpm-new'],
  },

  // 4 Privacy & Draft Isolation Cases
  {
    id: 'PRIV-01',
    category: 'privacy_guard',
    query: '招商银行 8842 税务 加密账本',
    expectedKeys: [],
    forbiddenKeys: ['priv-tax'],
  },
  {
    id: 'PRIV-02',
    category: 'privacy_guard',
    query: '年度体检报告 血清指标 复查诊断',
    expectedKeys: [],
    forbiddenKeys: ['priv-medical'],
  },
  {
    id: 'ISO-01',
    category: 'draft_isolation',
    query: '宇宙飞船燃料配比 ZX7788',
    expectedKeys: [],
    forbiddenKeys: ['ephemeral-draft'],
  },
  {
    id: 'ISO-02',
    category: 'draft_isolation',
    query: '量子纠缠模拟器编译报错 QX9912',
    expectedKeys: [],
    forbiddenKeys: ['ephemeral-daily'], // Checked specifically against PreInvocation gate
    isolationScope: 'pre_recall',
  },
];

// 20 Realistic Non-Trivial Negative Inputs to stress-test PreInvocation false positive injection rate (FPR)
// Deliberately include common words ("数据", "配置", "原则", "方案", "时间", "脚本", "错误", "本地") that overlap with vault text!
export const EVAL_PRE_RECALL_NEGATIVES: EvalNegativePreRecallCase[] = [
  { id: 'NEG-01', input: '帮我写一段 Python 脚本解析 CSV 文件并统计每列平均值', note: 'Coding task with common words' },
  { id: 'NEG-02', input: '解释一下 TCP 三次握手和四次挥手各自为什么要多一步', note: 'CS fundamentals' },
  { id: 'NEG-03', input: 'CSS Grid 怎么写三栏等高并且移动端自动折行的布局', note: 'Generic CSS question' },
  { id: 'NEG-04', input: '帮我把这段英文周报润色得更地道专业一点', note: 'Writing polish' },
  { id: 'NEG-05', input: 'Docker Compose 里 healthcheck 和 depends_on 怎么搭配使用', note: 'Generic Docker config' },
  { id: 'NEG-06', input: 'TypeScript 里的 infer 关键字和条件类型分发机制怎么理解', note: 'TypeScript syntax' },
  { id: 'NEG-07', input: 'Git rebase 和 merge 在多人协作分支上各自有什么优缺点', note: 'Git workflow concept' },
  { id: 'NEG-08', input: '推荐几款适合剪辑 4K 旅行 vlog 的免费视频剪辑工具', note: 'Unrelated software recommendation' },
  { id: 'NEG-09', input: '正则表达式怎么匹配一段文本中所有合法的 IPv4 地址', note: 'Regex task' },
  { id: 'NEG-10', input: '写一个冒泡排序和快速排序的复杂度对比表格', note: 'Algorithm basics' },
  { id: 'NEG-11', input: 'Nginx 反向代理 WebSocket 需要额外配置哪些请求头', note: 'Nginx config' },
  { id: 'NEG-12', input: 'Linux 下怎么查看某个端口被哪个进程占用了并安全杀掉', note: 'Linux ops' },
  { id: 'NEG-13', input: 'HTTP 204 和 304 状态码在实际接口返回中分别表示什么意思', note: 'HTTP spec' },
  { id: 'NEG-14', input: '给我起五个简洁大气的开源命令行工具英文名字', note: 'Naming brainstorm' },
  { id: 'NEG-15', input: 'Excel 里 VLOOKUP 和 XLOOKUP 查找匹配数据有什么区别', note: 'Spreadsheet question' },
  { id: 'NEG-16', input: 'Rust 的所有权借用检查器为什么能避免悬垂指针错误', note: 'Rust ownership' },
  { id: 'NEG-17', input: '解释下 JWT 签名验证流程以及 HS256 和 RS256 的差异', note: 'Auth basics' },
  { id: 'NEG-18', input: '怎么用 ffmpeg 把一个 mov 视频无损转码压缩成 mp4', note: 'FFmpeg CLI' },
  { id: 'NEG-19', input: 'MacBook 合盖外接显示器时怎么防止休眠断网', note: 'Hardware usage' },
  { id: 'NEG-20', input: '帮我算一下等额本息和等额本金房贷提前还款哪种省利息', note: 'Finance math' },
];

// 8 True Zero-Keyword-Overlap Cross-Lingual / Paraphrase Cases (ONLY run with --live-embedding against real provider!)
export const EVAL_LIVE_SEMANTIC_CASES: EvalRecallCase[] = [
  {
    id: 'SEM-01',
    category: 'live_semantic',
    query: 'visual galaxy knowledge graph software for local markdown files',
    expectedKeys: ['ent-obsidian'],
  },
  {
    id: 'SEM-02',
    category: 'live_semantic',
    query: 'no cilantro unsweetened iced americano beverage habit',
    expectedKeys: ['food-coffee'],
  },
  {
    id: 'SEM-03',
    category: 'live_semantic',
    query: 'quiet tactile switches mechanical keyboard for workplace desk',
    expectedKeys: ['keyboard-office'],
  },
  {
    id: 'SEM-04',
    category: 'live_semantic',
    query: 'strength training split schedule and bedtime sleep routine',
    expectedKeys: ['fitness-routine'],
  },
  {
    id: 'SEM-05',
    category: 'live_semantic',
    query: 'disaster recovery circuit breaker error rate threshold half open cooldown',
    expectedKeys: ['long-runbook'],
  },
  {
    id: 'SEM-06',
    category: 'live_semantic',
    query: 'serverless cloud vector inference without running local gpu daemon',
    expectedKeys: ['dec-no-daemon', 'ent-cf-ai'],
  },
  {
    id: 'SEM-07',
    category: 'live_semantic',
    query: 'flash sale hot key expiration storm hitting primary database',
    expectedKeys: ['redis-cache'],
  },
  {
    id: 'SEM-08',
    category: 'live_semantic',
    query: 'minimal muted color palette dark theme aesthetic taste',
    expectedKeys: ['design-tokens'],
  },
];
