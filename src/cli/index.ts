import fs from 'node:fs';
import path from 'node:path';
import {
  AGENT_TARGETS,
  connectTargets,
  detectInstalledAgents,
  disconnectTargets,
  isEphemeralNpxPath,
  resolveDefaultConnectEnv,
  type AgentTarget,
} from '../adapters/connect.js';
import {
  getUserConfigPath,
  loadUserConfig,
  loadUserConfigStrict,
  resolveConfig,
  resolveEffectiveConfigForVaultPath,
  resolveWorkspaceVaultConfig,
  saveUserConfig,
  toForwardSlash,
  writeUserConfigFile,
} from '../config.js';
import { getObsidiaryProjectRoot, runDoctorReport } from '../governance/doctor.js';
import { resolveDreamTier } from '../governance/dream-llm.js';
import { runDreamWorker } from '../governance/dream-worker.js';
import { ObsidiaryService } from '../governance/service.js';
import {
  createWorkspaceVault,
  findWorkspaceVaultByRef,
  findWorkspaceVaultByVaultPath,
  inspectWorkspaceVaultSummaries,
  removeWorkspaceVault,
  syncAllVaultsToObsidian,
  updateWorkspaceVault,
  WorkspaceVaultRouter,
} from '../governance/workspace-vaults.js';
import { formatObsidianRegistryNote } from '../vault/obsidian-registry.js';
import { computeUiBuildFingerprint } from '../ui/html-loader.js';
import {
  openBrowserUrl,
  probeLocalUiHealth,
  startLocalUiServer,
} from '../ui/http-server.js';
import {
  DREAM_REASONING_EFFORTS,
  EMBEDDING_PROVIDER_KINDS,
  MEMORY_DOMAINS,
  MEMORY_STATUSES,
  MEMORY_TYPES,
  MEMORY_VISIBILITIES,
  RELATION_TYPES,
  WORKSPACE_VAULT_DREAM_MODES,
  WORKSPACE_VAULT_EMBEDDING_MODES,
  WORKSPACE_VAULT_ENGINE_MODES,
  type DreamReasoningEffort,
  type EmbeddingProviderKind,
  type MemoryDomain,
  type MemoryStatus,
  type MemoryType,
  type MemoryVisibility,
  type RelationType,
  type WorkspaceVaultBinding,
  type WorkspaceVaultDreamMode,
  type WorkspaceVaultEmbeddingMode,
  type WorkspaceVaultEngineMode,
} from '../types.js';

const SAVE_MEMORY_MODES = ['upsert', 'create', 'append', 'overwrite'] as const;
type SaveMemoryMode = (typeof SAVE_MEMORY_MODES)[number];

export const BOOLEAN_FLAGS = new Set<string>([
  'json',
  'help',
  'version',
  'archive',
  'permanent',
  'strict-lock',
  'with-git',
  'no-git',
  'no-open',
  'open',
  'standalone',
  'dry-run',
  'force',
  'gate',
  'check-gate',
  'apply-safe',
  'worker',
  'full',
  'no-quiescence',
  'no-auto-forget',
  'no-save-config',
  'include-private',
  'include-archived',
  'pinned',
  'verified',
  'remove',
  'yes',
  'all',
  'scan',
  'auto',
  'fix-links',
  'prune',
  'clear-key',
  'clear-llm',
  'clear-embedding',
  'local-only',
  'cross-workspace',
  'verbose',
  'quiet',
  'check-only',
  'staged',
  'wait',
  'sync',
  'no-sync',
  'disable',
  'enable',
  'keep-obsidian',
  'no-obsidian',
  'register-obsidian',
]);

export interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

export function parseCliArgs(argv: string[]): ParsedArgs {
  let command: string | undefined;
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (afterDoubleDash) {
      if (command === undefined) {
        command = token;
      } else {
        positionals.push(token);
      }
      continue;
    }

    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }

    if (token === '-h') {
      flags.help = true;
      continue;
    }

    if (token.startsWith('--') && token.length > 2) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        const key = token.slice(2, eq);
        const val = token.slice(eq + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          const lower = val.trim().toLowerCase();
          if (lower === 'true' || lower === '1') {
            flags[key] = true;
          } else if (lower === 'false' || lower === '0') {
            flags[key] = false;
          } else {
            appendFlag(flags, key, val);
          }
        } else {
          appendFlag(flags, key, val);
        }
      } else {
        const key = token.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          // Never consume the next non-'--' token as a value for a boolean flag
          flags[key] = true;
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith('--')) {
            appendFlag(flags, key, next);
            i++;
          } else {
            flags[key] = true;
          }
        }
      }
    } else if (command === undefined) {
      command = token;
    } else {
      positionals.push(token);
    }
  }

  return { command: command ?? 'help', positionals, flags };
}

function appendFlag(flags: Record<string, string | boolean | string[]>, key: string, val: string): void {
  const existing = flags[key];
  if (existing === undefined) {
    flags[key] = val;
  } else if (Array.isArray(existing)) {
    existing.push(val);
  } else if (typeof existing === 'string') {
    flags[key] = [existing, val];
  } else {
    flags[key] = val;
  }
}

function getStringFlag(flags: ParsedArgs['flags'], key: string): string | undefined {
  const v = flags[key];
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v[0];
  return undefined;
}

function getListFlag(flags: ParsedArgs['flags'], key: string): string[] {
  const v = flags[key];
  if (!v || v === true) return [];
  const raw = Array.isArray(v) ? v : [v];
  return raw
    .flatMap((s) => s.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
}

function getBoolFlag(flags: ParsedArgs['flags'], key: string): boolean {
  const v = flags[key];
  return v === true || v === 'true' || v === '1';
}

function parseNumericFlag(
  flags: ParsedArgs['flags'],
  key: string,
  options?: { min?: number; max?: number; integer?: boolean },
): number | undefined {
  const raw = getStringFlag(flags, key);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid numeric value for --${key}: "${raw}"`);
  }
  const value = options?.integer ? Math.floor(num) : num;
  if (options?.min !== undefined && value < options.min) {
    throw new Error(`--${key} must be >= ${options.min} (got ${raw})`);
  }
  if (options?.max !== undefined && value > options.max) {
    throw new Error(`--${key} must be <= ${options.max} (got ${raw})`);
  }
  return value;
}

function parseEnumFlag<T extends string>(
  flags: ParsedArgs['flags'],
  key: string,
  allowed: readonly T[],
): T | undefined {
  const raw = getStringFlag(flags, key);
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!(allowed as readonly string[]).includes(normalized)) {
    throw new Error(`Invalid --${key} "${raw}". Allowed: ${allowed.join('|')}`);
  }
  return normalized as T;
}

function printHelp(): void {
  console.log(`Obsidiary — 基于 Obsidian 的跨 Agent 长期记忆基础设施

用法:
  obsidiary <command> [options]

核心命令:
  init [vaultPath] [--with-git]      初始化纯净 Obsidian Vault 与 8 域图谱配色（默认零 Git 云盘安全，加 --with-git 可选建仓）
  vault <create|list|update|remove|sync-obsidian>  管理工作区专属隔离记忆库（1 工作区至多 1 库，默认跟随全局 inherit 并自动同步 Obsidian 列表）
    vault create [dir] [--name <slug>] [--path <vaultDir>] [--mode inherit|host-tier2|local-only] [--dream-mode ...] [--embedding-mode inherit|local-only|off] [--strict-lock]
    vault list                       列出本机所有工作区专属库及健康状态
    vault update <slug|dir> [--mode inherit|host-tier2|local-only] [--dream-mode ...] [--embedding-mode inherit|local-only|off] [--strict-lock=true|false]
    vault remove <slug|dir>          解绑工作区专属库并从 Obsidian 列表移除（保留磁盘 Markdown 文件）
    vault sync-obsidian              将全局库与所有工作区专属库幂等同步到本机 Obsidian 仓库列表
  bootstrap [--cwd <dir>]            输出会话热记忆索引（MEMORY.md + 自动路由项目上下文）
  recall <query> [options]           混合检索（CJK BM25 + Trigram + PPR 图谱扩散 + 双时态）
    --domain <domain>                限定域 (${MEMORY_DOMAINS.join('|')})
    --project <slug>                 限定项目
    --cwd <dir>                      按工作目录加权匹配项目
    --depth <0|1|2>                  图谱 PPR 扩散跳数（默认 1）
    --as-of <ISO日期>                双时态历史时间点查询
    --limit <n>                      返回条数（默认 8）
    --include-private                [仅本机人类 CLI] 包含 private 笔记
  read <target...>                   读取完整笔记、语义观测与正反向链接（支持 ID/路径/标题/memory://）
  save --title <t> --content <c>     新建或 upsert 长期记忆
    --type <type>                    类型 (${MEMORY_TYPES.join('|')})，默认 fact
    --domain <domain>                域 (${MEMORY_DOMAINS.join('|')})，默认 tech
    --summary <s> --tags a,b --project <slug> --visibility shared|local-only|private --pinned
  update <target> [options]          更新记忆，或通过 --superseded-by <新记忆> 执行双时态替代并立即归档
  merge <winner> <loser> [options]   真去重合并：将 loser 独有元数据/观察点并入 winner 后移除冗余副本（不污染归档）
  delete <target> [--archive]        按需彻底删除或归档记忆（默认永久删除，--archive 移入 90-Archive/）
  link <from> <to> [--type <rel>]    在两篇记忆间添加/移除关系边 (${RELATION_TYPES.join('|')})
  graph [center] [--depth 2]         查看知识图谱子图或全局高连接度 Hub 节点
  log <content> [--domain work]      快速追加一条每日会话流水到 00-Inbox/daily/YYYY-MM-DD.md
  dream [options]                    运行 Auto-Dream 2.1 增量体检、门控、自然遗忘与三层后台整理
    --check-gate                     仅检测 4 道门控是否满足条件（<5ms，不修改任何文件）
    --gate                           启用 4 道门控 + 防死锁回滚（不满条件秒退）
    --worker [--force]               同步运行完整的 Auto-Dream 2.1 Worker（L1 + 三层 L2 路由，可加 --no-quiescence）
    --apply-safe                     执行安全自动维护（自动遗忘归档/索引/热索引/Git快照）
    --scope incremental|full         增量脏集（门控默认）或全量扫描
    --min-hours <24> --min-changed <5> --max-items <5>
  dream-config [options]             查看或配置本机 Auto-Dream 2.1 三层模型路由（存 ~/.obsidiary/config.json，绝不入 Vault）
    --base-url <url> --model <name>  配置 Tier 1 OpenAI 兼容端点（支持本地 Ollama 如 http://localhost:11434/v1）
    --api-key-env <ENV>              首选：通过环境变量名读取密钥（如 DEEPSEEK_API_KEY / OPENAI_API_KEY）
    --fast-model <m> --consolidation-model <m>  可选：快模型（日志/日期）与强模型（冲突裁决）分级
    --fast-reasoning <none|low|omit> --consolidation-reasoning <low|medium|omit>  可选：思考等级（400 自动降级）
    --tier2 <true|false> --host-model <flash_lite|flash|inherit>  配置 Tier 2 宿主廉价子代理兜底（默认 flash_lite）
    --quiescence <45> --clear-llm    调整写静默冷却秒数或清除外部 API 配置回退至 Tier 2/3
  embed-config [options]             查看或配置 V2 本地/兼容语义向量模型（存 ~/.obsidiary/config.json）
    --provider <ollama|openai|none>  向量后端类型（如本地 Ollama 或任意 OpenAI 兼容 /v1/embeddings）
    --model <name>                   向量模型名（如 qwen3-embedding:0.6b / bge-m3 / text-embedding-3-small）
    --base-url <url>                 端点地址（Ollama 默认 http://127.0.0.1:11434）
    --api-key-env <ENV>              远程端点密钥环境变量名
    --min-similarity <0.45>          向量召回最低余弦相似度阈值
    --disable                        关闭 V2 语义向量检索（回退纯词法+PPR）
  embed [--force]                    差量补齐或全量重建 SQLite note_embeddings 向量索引（跳过 private）
  reindex [--fix-links]              强制全量重建本地 SQLite 派生索引、向量差量补齐与 MEMORY.md（加 --fix-links 同步规范化存量 Obsidian 双链）
  connect [--scan | --auto | --target <list|all>] [--node-bin <path|auto>]  探测或接入 5 大主流 Agent（无参数刷新已接入端，--node-bin 可固化 Node 绝对路径适配 macOS GUI 客户端；支持 --dry-run）
  disconnect --target <list|all>     安全卸载指定客户端的 Obsidiary 接入（自动 .bak 备份）
  history [relPath] [--limit 20]     查看本机 SQLite 压缩版本快照历史（可加 --prune 手动清理过期快照）
  ui [--port 4319] [--no-open]       启动本地可视化控制面板 Web UI（仅监听 127.0.0.1，支持首次引导/改 Key/模型/生态接入/检索调试/归档与回滚）
  doctor                             一键自检 Vault、SQLite FTS5、向量、快照与多端连通性

通用参数:
  --vault <slug|@slug|path>          临时覆盖 Vault 路径，或按 slug / @slug 直接操作指定工作区专属库（PowerShell 推荐直接写 --vault <slug>）
  --json                             以结构化 JSON 格式输出（方便脚本或无 MCP Agent 调用）`);
}

function getProjectRoot(): string {
  return getObsidiaryProjectRoot();
}

function printControlPlaneHint(): void {
  console.log('');
  console.log(
    '控制面板: http://127.0.0.1:4319（随时运行 `obsidiary ui`，或在客户端通过侧边栏面板 / `/obsidiary` / 让助手打开）',
  );
}

async function runDoctor(
  vaultOverride?: string,
  asJson = false,
  boundWorkspaceVault?: WorkspaceVaultBinding,
): Promise<void> {
  const report = await runDoctorReport({
    ...(boundWorkspaceVault
      ? { config: resolveWorkspaceVaultConfig(boundWorkspaceVault) }
      : { vaultOverride }),
    projectRoot: getProjectRoot(),
  });

  if (!report.ok) {
    process.exitCode = 1;
  }

  if (asJson) {
    console.log(JSON.stringify({ ok: report.ok, checks: report.checks }, null, 2));
    return;
  }

  console.log('Obsidiary Doctor 自检结果:\n');
  for (const c of report.checks) {
    const icon = c.ok ? '[OK]  ' : '[WARN]';
    console.log(`${icon} ${c.name}: ${c.detail}`);
  }
  printControlPlaneHint();
}

export async function runCli(argv: string[]): Promise<void> {
  const { command, positionals, flags } = parseCliArgs(argv);
  const asJson = getBoolFlag(flags, 'json');
  const rawVaultOverride = getStringFlag(flags, 'vault');
  let vaultOverride = rawVaultOverride;
  let boundWorkspaceVault: WorkspaceVaultBinding | undefined;
  if (rawVaultOverride?.startsWith('@')) {
    const bound = findWorkspaceVaultByRef(rawVaultOverride);
    if (!bound) {
      throw new Error(`未找到工作区专属库：${rawVaultOverride}`);
    }
    boundWorkspaceVault = bound;
    vaultOverride = bound.vaultPath;
  } else if (rawVaultOverride) {
    const looksLikePath =
      rawVaultOverride.includes('/') ||
      rawVaultOverride.includes('\\') ||
      /^[A-Za-z]:/.test(rawVaultOverride) ||
      rawVaultOverride === '.' ||
      rawVaultOverride.startsWith('.');
    const boundBySlug = !looksLikePath ? findWorkspaceVaultByRef(rawVaultOverride) : undefined;
    if (boundBySlug) {
      boundWorkspaceVault = boundBySlug;
      vaultOverride = boundBySlug.vaultPath;
    } else {
      boundWorkspaceVault = findWorkspaceVaultByVaultPath(rawVaultOverride);
    }
  }

  if (command === 'help' || command === '--help' || command === '-h' || getBoolFlag(flags, 'help')) {
    printHelp();
    return;
  }

  if (command === 'vault') {
    const sub = (positionals[0] ?? 'list').toLowerCase();
    if (sub === 'list') {
      const items = inspectWorkspaceVaultSummaries();
      if (asJson) {
        console.log(JSON.stringify({ count: items.length, workspaceVaults: items }, null, 2));
      } else if (items.length === 0) {
        console.log('当前尚未创建任何工作区专属记忆库。运行 `obsidiary vault create <工作区路径>` 即可创建。');
      } else {
        console.log(`已注册工作区专属库（共 ${items.length} 个）：\n`);
        for (const v of items) {
          console.log(
            `• @${v.slug}  [dream:${v.dreamMode} | embed:${v.embeddingMode}${v.strictLock ? ' | strictLock' : ''}]  ${v.activeNotes} 篇活跃 / ${v.totalEdges} 边\n  工作区: ${v.workspacePath}\n  库路径: ${v.vaultPath}`,
          );
        }
      }
      return;
    }

    if (sub === 'create') {
      const wsDir = positionals[1] ?? getStringFlag(flags, 'cwd') ?? process.cwd();
      const rawMode = getStringFlag(flags, 'mode')?.toLowerCase();
      if (rawMode && !(WORKSPACE_VAULT_ENGINE_MODES as readonly string[]).includes(rawMode)) {
        throw new Error(`Invalid --mode "${rawMode}". Supported: ${WORKSPACE_VAULT_ENGINE_MODES.join('|')}`);
      }
      const rawDreamMode = getStringFlag(flags, 'dream-mode')?.toLowerCase();
      if (rawDreamMode && !(WORKSPACE_VAULT_DREAM_MODES as readonly string[]).includes(rawDreamMode)) {
        throw new Error(`Invalid --dream-mode "${rawDreamMode}". Supported: ${WORKSPACE_VAULT_DREAM_MODES.join('|')}`);
      }
      const rawEmbMode = getStringFlag(flags, 'embedding-mode')?.toLowerCase();
      if (rawEmbMode && !(WORKSPACE_VAULT_EMBEDDING_MODES as readonly string[]).includes(rawEmbMode)) {
        throw new Error(`Invalid --embedding-mode "${rawEmbMode}". Supported: ${WORKSPACE_VAULT_EMBEDDING_MODES.join('|')}`);
      }
      const res = createWorkspaceVault({
        workspacePath: wsDir,
        slug: getStringFlag(flags, 'name') ?? getStringFlag(flags, 'slug'),
        vaultPath: getStringFlag(flags, 'path'),
        engineMode: rawMode as WorkspaceVaultEngineMode | undefined,
        dreamMode: rawDreamMode as WorkspaceVaultDreamMode | undefined,
        embeddingMode: rawEmbMode as WorkspaceVaultEmbeddingMode | undefined,
        strictLock: flags['strict-lock'] !== undefined ? getBoolFlag(flags, 'strict-lock') : undefined,
        initGit: getBoolFlag(flags, 'with-git'),
      });
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(res.message);
      }
      return;
    }

    if (sub === 'update') {
      const ref = positionals[1];
      if (!ref) throw new Error('请指定要修改的工作区库 slug 或工作区路径，例如：obsidiary vault update my-app --dream-mode host-tier2 --embedding-mode inherit');
      const rawMode = getStringFlag(flags, 'mode')?.toLowerCase();
      if (rawMode && !(WORKSPACE_VAULT_ENGINE_MODES as readonly string[]).includes(rawMode)) {
        throw new Error(`Invalid --mode "${rawMode}". Supported: ${WORKSPACE_VAULT_ENGINE_MODES.join('|')}`);
      }
      const rawDreamMode = getStringFlag(flags, 'dream-mode')?.toLowerCase();
      if (rawDreamMode && !(WORKSPACE_VAULT_DREAM_MODES as readonly string[]).includes(rawDreamMode)) {
        throw new Error(`Invalid --dream-mode "${rawDreamMode}". Supported: ${WORKSPACE_VAULT_DREAM_MODES.join('|')}`);
      }
      const rawEmbMode = getStringFlag(flags, 'embedding-mode')?.toLowerCase();
      if (rawEmbMode && !(WORKSPACE_VAULT_EMBEDDING_MODES as readonly string[]).includes(rawEmbMode)) {
        throw new Error(`Invalid --embedding-mode "${rawEmbMode}". Supported: ${WORKSPACE_VAULT_EMBEDDING_MODES.join('|')}`);
      }
      const strictFlag = flags['strict-lock'];
      const updated = updateWorkspaceVault(ref, {
        ...(rawMode ? { engineMode: rawMode as WorkspaceVaultEngineMode } : {}),
        ...(rawDreamMode ? { dreamMode: rawDreamMode as WorkspaceVaultDreamMode } : {}),
        ...(rawEmbMode ? { embeddingMode: rawEmbMode as WorkspaceVaultEmbeddingMode } : {}),
        ...(strictFlag !== undefined ? { strictLock: getBoolFlag(flags, 'strict-lock') } : {}),
      });
      if (asJson) {
        console.log(JSON.stringify(updated, null, 2));
      } else {
        console.log(
          `已更新工作区专属库 @${updated.slug}: dreamMode=${updated.dreamMode ?? updated.engineMode}, embeddingMode=${updated.embeddingMode ?? (updated.engineMode === 'inherit' ? 'inherit' : 'local-only')}, strictLock=${updated.strictLock}`,
        );
      }
      return;
    }

    if (sub === 'remove' || sub === 'unbind') {
      const ref = positionals[1];
      if (!ref) throw new Error('请指定要解绑的工作区库 slug 或工作区路径');
      const res = removeWorkspaceVault(ref, {
        deleteFiles: false,
        keepObsidianRegistration: getBoolFlag(flags, 'keep-obsidian'),
      });
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        const obsNote = formatObsidianRegistryNote(res.obsidianRegistry, 'remove');
        console.log(
          `已解绑工作区专属库 @${res.removed.slug}（工作区：${res.removed.workspacePath}）。磁盘上的 Obsidian 笔记已完好保留于：${res.removed.vaultPath}${obsNote}`,
        );
      }
      return;
    }

    if (sub === 'sync-obsidian' || sub === 'sync') {
      const res = syncAllVaultsToObsidian();
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.status === 'not-installed') {
        console.log(`未检测到本机 Obsidian 配置文件（${res.configPath ?? 'obsidian.json'}），请先至少打开一次 Obsidian 桌面端。`);
      } else if (res.status === 'skipped') {
        console.log(`已跳过 Obsidian 仓库注册表同步（${res.reason ?? 'skipped'}）。`);
      } else if (res.status === 'error') {
        console.log(`同步 Obsidian 仓库列表失败：${res.error ?? 'unknown error'}`);
      } else {
        console.log(
          `Obsidian 仓库列表同步完成：新注册 ${res.registered.length} 个，已存在 ${res.alreadyPresent.length} 个${res.skippedMissingDir.length > 0 ? `，目录缺失跳过 ${res.skippedMissingDir.length} 个` : ''}。`,
        );
        if (res.obsidianRunning && res.registered.length > 0) {
          console.log('提示：检测到 Obsidian 正在运行，退出 Obsidian 时可能会覆盖外部写入；若下次打开未看到新库，请关闭 Obsidian 后再次运行本命令。');
        }
      }
      return;
    }

    throw new Error(`Unknown vault subcommand "${sub}". Supported: create|list|update|remove|sync-obsidian`);
  }

  if (command === 'doctor') {
    await runDoctor(vaultOverride, asJson, boundWorkspaceVault);
    return;
  }

  if (command === 'ui') {
    const portStr = getStringFlag(flags, 'port');
    const envPortRaw = process.env.OBSIDIARY_UI_PORT?.trim();
    const envPortNum = envPortRaw ? Number(envPortRaw) : NaN;
    const defaultUiPort =
      Number.isFinite(envPortNum) && envPortNum >= 0 && envPortNum <= 65535
        ? Math.floor(envPortNum)
        : 4319;
    const parsedPort = parseNumericFlag(flags, 'port', { min: 0, max: 65535, integer: true });
    const requestedPort = parsedPort ?? defaultUiPort;
    const noOpen = getBoolFlag(flags, 'no-open');
    const standalone = getBoolFlag(flags, 'standalone');
    const config = boundWorkspaceVault
      ? resolveWorkspaceVaultConfig(boundWorkspaceVault)
      : vaultOverride
        ? resolveEffectiveConfigForVaultPath(vaultOverride)
        : resolveEffectiveConfigForVaultPath(resolveConfig().vaultPath);

    const projectRoot = getProjectRoot();
    const localFingerprint = computeUiBuildFingerprint(projectRoot);
    let stalePortDetected = false;

    // If an MCP-hosted or existing Control Plane is already healthy on this port for the same vault AND build, reuse it directly
    if (!standalone && requestedPort > 0) {
      const existingUrl = `http://127.0.0.1:${requestedPort}`;
      const info = await probeLocalUiHealth(existingUrl, 500);
      if (
        info?.ok &&
        info.surface === 'web-http' &&
        (!info.vaultPath ||
          toForwardSlash(info.vaultPath).toLowerCase() ===
            toForwardSlash(config.vaultPath).toLowerCase())
      ) {
        if (info.buildFingerprint && info.buildFingerprint === localFingerprint) {
          console.log(`检测到本机已有最新版 Obsidiary Control Plane 运行中: ${existingUrl}`);
          console.log(`Vault: ${toForwardSlash(config.vaultPath)}（直接复用，无需重复启动进程）`);
          if (!noOpen) {
            openBrowserUrl(existingUrl);
          }
          return;
        }
        stalePortDetected = true;
        console.log(
          `[提示] 端口 ${requestedPort} 上运行的是升级前旧版进程 (PID ${info.pid ?? 'unknown'})；重启对应 AI 客户端后 ${requestedPort} 将自动切到最新版。`,
        );
        console.log('本次自动顺延端口启动最新版控制面板，避免显示旧版数据...');
      }
    }

    const service = new ObsidiaryService(config, undefined, {
      deferDatabaseIfUninitialized: true,
    });
    const router = new WorkspaceVaultRouter(service);

    const preferredBindPort =
      stalePortDetected && portStr === undefined && requestedPort > 0 && requestedPort < 65535
        ? requestedPort + 1
        : requestedPort;

    let running;
    try {
      running = await startLocalUiServer({
        service,
        router,
        port: preferredBindPort,
        projectRoot,
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE' && portStr === undefined) {
        running = await startLocalUiServer({
          service,
          router,
          port: 0,
          projectRoot,
        });
      } else {
        router.close(true);
        throw err;
      }
    }

    console.log(`Obsidiary Control Plane 已启动: ${running.url}`);
    console.log(`Vault: ${toForwardSlash(config.vaultPath)} | 按 Ctrl+C 退出`);
    if (!noOpen) {
      openBrowserUrl(running.url);
    }

    await new Promise<void>((resolve) => {
      let closing = false;
      const shutdown = () => {
        if (closing) return;
        closing = true;
        void running
          .close()
          .catch(() => undefined)
          .then(() => router.closeAsync(true))
          .finally(() => resolve());
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });
    return;
  }

  if (command === 'embed-config') {
    const existingCfg = loadUserConfig();
    const currentEmb = { ...(existingCfg.embedding ?? {}) };
    let mutated = false;

    if (getBoolFlag(flags, 'disable')) {
      currentEmb.enabled = false;
      currentEmb.provider = 'none';
      mutated = true;
    } else {
      const providerFlag = getStringFlag(flags, 'provider')?.trim().toLowerCase();
      if (providerFlag) {
        if (!(EMBEDDING_PROVIDER_KINDS as readonly string[]).includes(providerFlag)) {
          throw new Error(
            `Invalid --provider: ${providerFlag}. Allowed: ${EMBEDDING_PROVIDER_KINDS.join('|')}`,
          );
        }
        currentEmb.provider = providerFlag as EmbeddingProviderKind;
        currentEmb.enabled = providerFlag !== 'none';
        if (providerFlag === 'ollama' && !getStringFlag(flags, 'base-url') && !currentEmb.baseUrl) {
          currentEmb.baseUrl = 'http://127.0.0.1:11434';
        }
        mutated = true;
      }
      const baseUrl = getStringFlag(flags, 'base-url');
      if (baseUrl) {
        currentEmb.baseUrl = baseUrl;
        mutated = true;
      }
      const model = getStringFlag(flags, 'model');
      if (model) {
        currentEmb.model = model;
        if (!currentEmb.provider || currentEmb.provider === 'none') {
          currentEmb.provider = 'ollama';
          currentEmb.enabled = true;
        }
        mutated = true;
      }
      const apiKeyEnv = getStringFlag(flags, 'api-key-env');
      if (apiKeyEnv) {
        currentEmb.apiKeyEnv = apiKeyEnv;
        mutated = true;
      }
      const apiKey = getStringFlag(flags, 'api-key');
      if (apiKey) {
        currentEmb.apiKey = apiKey;
        mutated = true;
      }
      const queryPrefix = getStringFlag(flags, 'query-prefix');
      if (queryPrefix !== undefined) {
        currentEmb.queryPrefix = queryPrefix;
        mutated = true;
      }
      const minSimStr = getStringFlag(flags, 'min-similarity');
      if (minSimStr !== undefined && Number.isFinite(Number(minSimStr))) {
        currentEmb.minSimilarity = Math.max(0, Math.min(1, Number(minSimStr)));
        mutated = true;
      }
      const timeoutStr = getStringFlag(flags, 'timeout-ms');
      if (timeoutStr !== undefined && Number.isFinite(Number(timeoutStr))) {
        currentEmb.timeoutMs = Math.max(200, Math.floor(Number(timeoutStr)));
        mutated = true;
      }
    }

    if (mutated) {
      const strictExisting = loadUserConfigStrict();
      const nextFull = { ...strictExisting, embedding: currentEmb };
      writeUserConfigFile(nextFull);
    }

    const effective = boundWorkspaceVault
      ? resolveWorkspaceVaultConfig(boundWorkspaceVault)
      : vaultOverride
        ? resolveEffectiveConfigForVaultPath(vaultOverride)
        : resolveConfig();
    const sanitized = {
      ...effective.embedding,
      ...(effective.embedding.apiKey ? { apiKey: `***${effective.embedding.apiKey.slice(-4)}` } : {}),
    };
    if (asJson) {
      console.log(
        JSON.stringify(
          { configPath: toForwardSlash(getUserConfigPath()), embedding: sanitized },
          null,
          2,
        ),
      );
    } else {
      console.log(`V2 语义向量配置 (${toForwardSlash(getUserConfigPath())}):`);
      console.log(`- 状态: ${sanitized.enabled ? '已启用' : '未启用'}`);
      console.log(`- 后端与模型: ${sanitized.provider}${sanitized.model ? ` / ${sanitized.model}` : ''}`);
      if (sanitized.baseUrl) console.log(`- 端点: ${sanitized.baseUrl}`);
      console.log(`- 阈值与超时: minSimilarity=${sanitized.minSimilarity}, timeoutMs=${sanitized.timeoutMs}, batchSize=${sanitized.batchSize}`);
    }
    return;
  }

  if (command === 'dream-config') {
    const existingCfg = loadUserConfig();
    const currentDream = { ...(existingCfg.dream ?? {}) };
    let mutated = false;

    if (getBoolFlag(flags, 'clear-llm')) {
      delete currentDream.llm;
      mutated = true;
    }

    const baseUrl = getStringFlag(flags, 'base-url');
    const model = getStringFlag(flags, 'model');
    const apiKeyEnv = getStringFlag(flags, 'api-key-env');
    const apiKey = getStringFlag(flags, 'api-key');
    const fastModel = getStringFlag(flags, 'fast-model');
    const consolidationModel = getStringFlag(flags, 'consolidation-model');
    const fastBaseUrl = getStringFlag(flags, 'fast-base-url');
    const parseEffortFlag = (name: string): DreamReasoningEffort | undefined => {
      const raw = getStringFlag(flags, name)?.trim().toLowerCase();
      if (!raw) return undefined;
      if (!(DREAM_REASONING_EFFORTS as readonly string[]).includes(raw)) {
        throw new Error(`Invalid --${name}: ${raw}. Allowed: ${DREAM_REASONING_EFFORTS.join('|')}`);
      }
      return raw as DreamReasoningEffort;
    };
    const reasoningEffort = parseEffortFlag('reasoning');
    const fastReasoningEffort = parseEffortFlag('fast-reasoning');
    const consolidationReasoningEffort = parseEffortFlag('consolidation-reasoning');
    if (
      baseUrl ||
      model ||
      apiKeyEnv ||
      apiKey ||
      fastModel ||
      consolidationModel ||
      fastBaseUrl ||
      reasoningEffort ||
      fastReasoningEffort ||
      consolidationReasoningEffort
    ) {
      const mergedLlm = {
        ...(currentDream.llm ?? { baseUrl: '', model: '' }),
        ...(baseUrl ? { baseUrl } : {}),
        ...(model ? { model } : {}),
        ...(apiKeyEnv ? { apiKeyEnv } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(fastModel ? { fastModel } : {}),
        ...(consolidationModel ? { consolidationModel } : {}),
        ...(fastBaseUrl ? { fastBaseUrl } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(fastReasoningEffort ? { fastReasoningEffort } : {}),
        ...(consolidationReasoningEffort ? { consolidationReasoningEffort } : {}),
      };
      if (!mergedLlm.baseUrl || !mergedLlm.model) {
        throw new Error('Configuring Tier 1 LLM requires both --base-url and --model');
      }
      currentDream.llm = mergedLlm;
      mutated = true;
    }

    const tier2Flag = getStringFlag(flags, 'tier2');
    if (tier2Flag !== undefined) {
      currentDream.tier2HostDelegation = tier2Flag === 'true' || tier2Flag === '1';
      mutated = true;
    }
    const enabledFlag = getStringFlag(flags, 'enabled');
    if (enabledFlag !== undefined) {
      currentDream.enabled = enabledFlag === 'true' || enabledFlag === '1';
      mutated = true;
    }
    const hostModel = getStringFlag(flags, 'host-model');
    if (hostModel === 'flash' || hostModel === 'flash_lite' || hostModel === 'inherit') {
      currentDream.preferredHostSubagentModel = hostModel;
      mutated = true;
    }
    const quiescenceStr = getStringFlag(flags, 'quiescence');
    if (quiescenceStr !== undefined && Number.isFinite(Number(quiescenceStr))) {
      currentDream.quiescenceSeconds = Math.max(0, Math.floor(Number(quiescenceStr)));
      mutated = true;
    }

    if (mutated) {
      // Rewrite full user config cleanly when clearing llm (refusing to overwrite corrupt config.json)
      const strictExisting = loadUserConfigStrict();
      const nextFull = { ...strictExisting, dream: currentDream };
      writeUserConfigFile(nextFull);
    }

    const effective = boundWorkspaceVault
      ? resolveWorkspaceVaultConfig(boundWorkspaceVault)
      : vaultOverride
        ? resolveEffectiveConfigForVaultPath(vaultOverride)
        : resolveConfig();
    const tier = resolveDreamTier(effective);
    const sanitizedLlm = effective.dream.llm
      ? {
          ...effective.dream.llm,
          ...(effective.dream.llm.apiKey
            ? { apiKey: `***${effective.dream.llm.apiKey.slice(-4)}` }
            : {}),
          ...(effective.dream.llm.fastApiKey
            ? { fastApiKey: `***${effective.dream.llm.fastApiKey.slice(-4)}` }
            : {}),
        }
      : undefined;

    const payload = {
      configPath: toForwardSlash(getUserConfigPath()),
      activeTier: tier.tier,
      activeSummary: tier.summary,
      dream: {
        ...effective.dream,
        ...(sanitizedLlm ? { llm: sanitizedLlm } : {}),
      },
    };
    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`Auto-Dream 2.1 本机配置 (${payload.configPath}):`);
      console.log(`- 当前路由层级: ${payload.activeSummary}`);
      console.log(`- 自动触发: enabled=${effective.dream.enabled}, stop=${effective.dream.autoTriggerOnStop}, sessionStart=${effective.dream.autoTriggerOnSessionStart}`);
      console.log(`- 门控与冷却: minHours=${effective.dream.minHours}h, minChanged=${effective.dream.minChangedNotes}, quiescence=${effective.dream.quiescenceSeconds}s`);
      if (sanitizedLlm) {
        console.log(`- Tier 1 端点: ${sanitizedLlm.baseUrl} | model=${sanitizedLlm.model}${sanitizedLlm.fastModel ? `, fast=${sanitizedLlm.fastModel}` : ''}${sanitizedLlm.consolidationModel ? `, consolidation=${sanitizedLlm.consolidationModel}` : ''}`);
      } else {
        console.log('- Tier 1 端点: 未配置（自动降级至 Tier 2/3）');
      }
    }
    return;
  }

  if (command === 'init') {
    const targetVault = positionals[0] ? path.resolve(positionals[0]) : vaultOverride;
    const config = resolveConfig(targetVault ? { vaultPath: targetVault } : undefined);
    const service = new ObsidiaryService(config);
    try {
      const res = service.initVault({ initGit: getBoolFlag(flags, 'with-git') });
      if (!getBoolFlag(flags, 'no-save-config')) {
        saveUserConfig({ vaultPath: config.vaultPath });
      }
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`已初始化 Obsidiary Obsidian Vault: ${toForwardSlash(res.scaffold.vaultPath)}`);
        console.log(`- 新建目录: ${res.scaffold.createdDirs.length} 个`);
        console.log(`- 新建文件: ${res.scaffold.createdFiles.length} 个`);
        console.log(`- 版本快照: 默认启用本机 SQLite 压缩历史 (${toForwardSlash(config.history.historyPath)})，云盘安全零嵌套 Git`);
        if (res.scaffold.gitInitialized) {
          console.log('- Git 仓库: 已按 --with-git 初始化并提交初始快照');
        }
        console.log(`- SQLite 索引: 已索引 ${res.sync.totalFiles} 篇笔记（耗时 ${res.sync.durationMs}ms），MEMORY.md ${res.hotIndexBytes} bytes`);
        const obsNote = formatObsidianRegistryNote(res.obsidianRegistry, 'create').trim();
        if (obsNote) {
          console.log(`- Obsidian 注册表: ${obsNote}`);
        }
        printControlPlaneHint();
      }
    } finally {
      service.close();
    }
    return;
  }

  if (command === 'disconnect') {
    const rawTargets = getListFlag(flags, 'target');
    if (rawTargets.length === 0) {
      throw new Error(`Usage: obsidiary disconnect --target <${AGENT_TARGETS.join('|')}|all> [--dry-run]`);
    }
    const expanded: AgentTarget[] = rawTargets.includes('all')
      ? [...AGENT_TARGETS]
      : rawTargets.filter((t): t is AgentTarget =>
          (AGENT_TARGETS as readonly string[]).includes(t),
        );
    if (expanded.length === 0) {
      throw new Error(`Invalid --target. Supported: ${AGENT_TARGETS.join('|')}|all`);
    }
    const reports = disconnectTargets({
      targets: expanded,
      projectRoot: getProjectRoot(),
      dryRun: getBoolFlag(flags, 'dry-run'),
    });
    if (asJson) {
      console.log(JSON.stringify(reports, null, 2));
    } else {
      for (const r of reports) {
        console.log(`[${r.status.toUpperCase()}] ${r.target}`);
        for (const f of r.files) console.log(`  file:   ${f}`);
        for (const b of r.backups) console.log(`  backup: ${b}`);
        for (const n of r.notes) console.log(`  note:   ${n}`);
      }
    }
    return;
  }

  if (command === 'connect' && getBoolFlag(flags, 'scan')) {
    const config = resolveConfig(vaultOverride ? { vaultPath: vaultOverride } : undefined);
    const projectRoot = getProjectRoot();
    const env = resolveDefaultConnectEnv(projectRoot);
    const detected = detectInstalledAgents(config, env);
    if (asJson) {
      console.log(JSON.stringify(detected, null, 2));
    } else {
      console.log('本机 AI 客户端自动扫描结果：\n');
      for (const a of detected) {
        const badge = a.installed ? '[已接入]' : a.detected ? '[已探测]' : '[未安装]';
        console.log(`${badge} ${a.label} (${a.target}) — ${a.detail}`);
        console.log(`        能力: ${a.capabilities.join(' · ')}`);
      }
    }
    return;
  }

  if (command === 'connect') {
    const config = resolveConfig(vaultOverride ? { vaultPath: vaultOverride } : undefined);
    const dryRun = getBoolFlag(flags, 'dry-run');
    const vaultReady =
      fs.existsSync(config.vaultPath) && fs.existsSync(path.join(config.vaultPath, 'MEMORY.md'));
    if (!vaultReady && !dryRun) {
      throw new Error(
        `Vault 尚未初始化 (${toForwardSlash(config.vaultPath)})，请先运行 "obsidiary init" 或在控制面板点击「初始化 Vault 并保存为默认目录」。`,
      );
    }
  }

  const SERVICE_COMMANDS = new Set([
    'bootstrap',
    'recall',
    'read',
    'save',
    'update',
    'merge',
    'delete',
    'link',
    'graph',
    'log',
    'dream',
    'embed',
    'reindex',
    'history',
    'connect',
  ]);
  if (!SERVICE_COMMANDS.has(command)) {
    throw new Error(`Unknown command: ${command}. Run "obsidiary help" for usage.`);
  }

  const config = boundWorkspaceVault
    ? resolveWorkspaceVaultConfig(boundWorkspaceVault)
    : vaultOverride
      ? resolveEffectiveConfigForVaultPath(vaultOverride)
      : resolveEffectiveConfigForVaultPath(resolveConfig().vaultPath);
  const deferDb =
    command === 'bootstrap' ||
    command === 'recall' ||
    command === 'read' ||
    command === 'graph' ||
    command === 'history' ||
    (command === 'connect' && getBoolFlag(flags, 'dry-run'));
  const service = new ObsidiaryService(config, undefined, {
    deferDatabaseIfUninitialized: deferDb,
  });

  try {
    switch (command) {
      case 'bootstrap': {
        const domain = parseEnumFlag(flags, 'domain', MEMORY_DOMAINS);
        const cwd = getStringFlag(flags, 'cwd') ?? process.cwd();
        const res = service.bootstrapContext({
          cwd,
          domain,
          includePrivate: getBoolFlag(flags, 'include-private'),
        });
        if (asJson) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(res.hotIndex);
          if (res.projectContext) {
            console.log(`--- 当前工作区匹配项目: ${res.projectContext.project} ---`);
            for (const n of res.projectContext.notes) {
              console.log(`- [[${n.title}]] (${n.uri}) — ${n.summary}`);
            }
          }
        }
        break;
      }

      case 'recall': {
        const query = positionals.join(' ');
        const domain = parseEnumFlag(flags, 'domain', MEMORY_DOMAINS);
        const project = getStringFlag(flags, 'project');
        const cwd = getStringFlag(flags, 'cwd');
        const depth = parseNumericFlag(flags, 'depth', { min: 0, max: 2, integer: true }) ?? 1;
        const limit = parseNumericFlag(flags, 'limit', { min: 1, max: 30, integer: true }) ?? 8;
        const asOf = getStringFlag(flags, 'as-of');
        const res = await service.recall({
          query,
          domain,
          project,
          cwd,
          depth,
          limit,
          asOf,
          includeArchived: getBoolFlag(flags, 'include-archived'),
          includePrivate: getBoolFlag(flags, 'include-private'),
        });
        if (asJson) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(
            `检索 "${res.query}" (共 ${res.totalIndexed} 篇，命中 ${res.hits.length} 篇${res.matchedProject ? `，项目加权: ${res.matchedProject}` : ''}):\n`,
          );
          for (const h of res.hits) {
            const via = h.matchedVia.join('+');
            console.log(`• [${h.domain}/${h.type}] ${h.title} (${h.uri})  score=${h.score.finalScore} [${via}]`);
            console.log(`  ${h.snippet}`);
            if (h.connectedVia && h.connectedVia.length > 0) {
              console.log(
                `  图谱来源: ${h.connectedVia.map((c) => `${c.fromTitle} --${c.relationType}-->`).join(', ')}`,
              );
            }
          }
        }
        break;
      }

      case 'read': {
        if (positionals.length === 0) throw new Error('Usage: obsidiary read <target...>');
        const res = service.readNotes(positionals, {
          includePrivate: getBoolFlag(flags, 'include-private'),
        });
        if (asJson) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          for (const n of res.found) {
            console.log(`=== ${n.title} (${n.uri} | ${n.meta.domain}/${n.meta.type} | status=${n.meta.status}) ===`);
            console.log(n.body);
            if (n.backlinks.length > 0) {
              console.log(`\n反向链接: ${n.backlinks.map((b) => `[[${b.sourceTitle}]] (${b.relationType})`).join(', ')}`);
            }
            console.log('');
          }
          if (res.blockedPrivate.length > 0) {
            console.log(`已拦截私密笔记（需 --include-private）: ${res.blockedPrivate.join(', ')}`);
          }
          if (res.missing.length > 0) {
            console.log(`未找到: ${res.missing.join(', ')}`);
          }
        }
        break;
      }

      case 'save': {
        const title = getStringFlag(flags, 'title') ?? positionals[0];
        const content = getStringFlag(flags, 'content') ?? positionals.slice(1).join(' ');
        if (!title || !content) {
          throw new Error('Usage: obsidiary save --title "..." --content "..." [--domain tech] [--type fact]');
        }
        const type: MemoryType = parseEnumFlag(flags, 'type', MEMORY_TYPES) ?? 'fact';
        const domain: MemoryDomain = parseEnumFlag(flags, 'domain', MEMORY_DOMAINS) ?? 'tech';
        const rawVisibility: MemoryVisibility | undefined = parseEnumFlag(
          flags,
          'visibility',
          MEMORY_VISIBILITIES,
        );
        // Validate --status if supplied so typos never slip through silently
        parseEnumFlag(flags, 'status', MEMORY_STATUSES);
        const mode: SaveMemoryMode = parseEnumFlag(flags, 'mode', SAVE_MEMORY_MODES) ?? 'upsert';
        const pinned = flags.pinned !== undefined ? getBoolFlag(flags, 'pinned') : undefined;
        const res = service.saveMemory(
          {
            title,
            content,
            type,
            domain,
            summary: getStringFlag(flags, 'summary'),
            project: getStringFlag(flags, 'project'),
            workspacePaths: getListFlag(flags, 'workspace-path'),
            tags: getListFlag(flags, 'tags'),
            anchors: getListFlag(flags, 'anchors'),
            visibility: rawVisibility,
            pinned,
            mode,
            sourceAgent: getStringFlag(flags, 'source-agent') ?? 'cli',
          },
          { includePrivate: getBoolFlag(flags, 'include-private') },
        );
        console.log(asJson ? JSON.stringify(res, null, 2) : `[${res.action}] ${res.title} -> ${res.relPath} (${res.uri})`);
        break;
      }

      case 'update': {
        const target = positionals[0] ?? getStringFlag(flags, 'target');
        if (!target) throw new Error('Usage: obsidiary update <target> [--superseded-by <new>] [--status ...]');
        const status: MemoryStatus | undefined = parseEnumFlag(flags, 'status', MEMORY_STATUSES);
        const visibility: MemoryVisibility | undefined = parseEnumFlag(
          flags,
          'visibility',
          MEMORY_VISIBILITIES,
        );
        const pinned = flags.pinned !== undefined ? getBoolFlag(flags, 'pinned') : undefined;
        const res = service.updateMemory(
          {
            target,
            title: getStringFlag(flags, 'title'),
            content: getStringFlag(flags, 'content'),
            summary: getStringFlag(flags, 'summary'),
            status,
            visibility,
            ...(pinned !== undefined ? { pinned } : {}),
            supersededBy: getStringFlag(flags, 'superseded-by'),
            validUntil: getStringFlag(flags, 'valid-until'),
            verified: getBoolFlag(flags, 'verified'),
            sourceAgent: getStringFlag(flags, 'source-agent') ?? 'cli',
          },
          { includePrivate: getBoolFlag(flags, 'include-private') },
        );
        console.log(asJson ? JSON.stringify(res, null, 2) : `Updated ${res.title} -> status=${res.status} (${res.uri})`);
        break;
      }

      case 'merge': {
        const winner = positionals[0] ?? getStringFlag(flags, 'winner');
        const loser = positionals[1] ?? getStringFlag(flags, 'loser');
        if (!winner || !loser) {
          throw new Error('Usage: obsidiary merge <winner> <loser> [--summary "..."] [--include-private]');
        }
        const res = service.mergeMemories({
          winner,
          loser,
          summary: getStringFlag(flags, 'summary'),
          sourceAgent: getStringFlag(flags, 'source-agent') ?? 'cli',
          includePrivate: getBoolFlag(flags, 'include-private'),
        });
        console.log(
          asJson
            ? JSON.stringify(res, null, 2)
            : `Merged "${res.removedLoserTitle}" into "${res.winnerTitle}" (${res.winnerUri}); removed ${res.removedLoserRelPath}`,
        );
        break;
      }

      case 'delete': {
        const target = positionals[0] ?? getStringFlag(flags, 'target');
        if (!target) throw new Error('Usage: obsidiary delete <target> [--archive] [--reason "..."] [--include-private]');
        const res = service.deleteMemory({
          target,
          mode: getBoolFlag(flags, 'archive') ? 'archive' : 'permanent',
          reason: getStringFlag(flags, 'reason'),
          sourceAgent: getStringFlag(flags, 'source-agent') ?? 'cli',
          includePrivate: getBoolFlag(flags, 'include-private'),
        });
        console.log(
          asJson
            ? JSON.stringify(res, null, 2)
            : `${res.action === 'archived' ? 'Archived' : 'Deleted'} ${res.title} (${res.archivedRelPath ?? res.relPath})`,
        );
        break;
      }

      case 'link': {
        const from = positionals[0];
        const to = positionals[1];
        if (!from || !to) throw new Error('Usage: obsidiary link <from> <to> [--type related] [--remove]');
        const relationType: RelationType = parseEnumFlag(flags, 'type', RELATION_TYPES) ?? 'related';
        const res = service.linkMemories(
          {
            from,
            to,
            relationType,
            action: getBoolFlag(flags, 'remove') ? 'remove' : 'add',
          },
          { includePrivate: getBoolFlag(flags, 'include-private') },
        );
        console.log(
          asJson
            ? JSON.stringify(res, null, 2)
            : `${res.action === 'add' ? 'Linked' : 'Unlinked'}: [[${res.fromTitle}]] --${res.relationType}--> [[${res.toTarget}]]`,
        );
        break;
      }

      case 'graph': {
        const center = positionals[0];
        const depth = parseNumericFlag(flags, 'depth', { min: 1, max: 3, integer: true }) ?? 2;
        const domain = parseEnumFlag(flags, 'domain', MEMORY_DOMAINS);
        const res = service.inspectGraph({
          center,
          depth,
          domain,
          includePrivate: getBoolFlag(flags, 'include-private'),
        });
        if (asJson) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(res.center ? `知识图谱子图（中心: ${res.center.title}）:` : '知识图谱核心 Hub 节点:');
          for (const n of res.nodes) {
            console.log(`- [${n.domain}] ${n.title} (degree=${n.degree}, hop=${n.hop})`);
          }
          if (res.edges.length > 0) {
            console.log('\n关系边:');
            for (const e of res.edges.slice(0, 25)) {
              console.log(`  ${e.fromTitle} --${e.relationType}--> ${e.toTitle}`);
            }
          }
        }
        break;
      }

      case 'log': {
        const content = positionals.join(' ') || getStringFlag(flags, 'content');
        if (!content) throw new Error('Usage: obsidiary log "<content>" [--domain work]');
        const res = service.appendDailyLog({
          content,
          domain: parseEnumFlag(flags, 'domain', MEMORY_DOMAINS),
          tags: getListFlag(flags, 'tags'),
          sourceAgent: getStringFlag(flags, 'source-agent') ?? 'cli',
        });
        console.log(asJson ? JSON.stringify(res, null, 2) : `已追加每日流水 -> ${res.relPath}`);
        break;
      }

      case 'dream': {
        if (getBoolFlag(flags, 'worker')) {
          const workerRes = await runDreamWorker({
            vaultPath: config.vaultPath,
            trigger: getStringFlag(flags, 'trigger') ?? 'cli-worker',
            force: getBoolFlag(flags, 'force'),
            skipQuiescence: getBoolFlag(flags, 'no-quiescence'),
          });
          if (asJson) {
            console.log(JSON.stringify(workerRes, null, 2));
          } else if (workerRes.skipped) {
            console.log(`[SKIP] Dream Worker (${workerRes.tier}): ${workerRes.skipReason} (${workerRes.durationMs}ms)`);
          } else {
            console.log(`Dream Worker 2.1 完成 (${workerRes.tier} | ${workerRes.durationMs}ms):`);
            console.log(`- L1 脏笔记: ${workerRes.l1Report?.deltaBrief?.dirtyNotesScanned ?? 0} 篇，自然遗忘归档: ${workerRes.l1Report?.forgettingApplied.length ?? 0} 篇`);
            console.log(`- L2 执行: ${workerRes.l2Actions.length} 项（成功 ${workerRes.l2Actions.filter((a) => a.outcome === 'applied').length}，跳过 ${workerRes.l2Actions.filter((a) => a.outcome === 'skipped').length}，错误 ${workerRes.l2Actions.filter((a) => a.outcome === 'error').length}）`);
            if (workerRes.pendingWritten) {
              console.log('- 已写入 .obsidiary/dream-pending.json，下次 SessionStart 将自动委派宿主廉价子代理消化 L2。');
            }
          }
          break;
        }

        const minHours = parseNumericFlag(flags, 'min-hours', { min: 0 });
        const minChanged = parseNumericFlag(flags, 'min-changed', { min: 0, integer: true });
        const minDaily = parseNumericFlag(flags, 'min-daily', { min: 0, integer: true });
        const throttle = parseNumericFlag(flags, 'scan-throttle', { min: 0 });
        const maxItems = parseNumericFlag(flags, 'max-items', { min: 1, integer: true });

        if (getBoolFlag(flags, 'check-gate')) {
          const gate = service.checkDreamGate({
            ...(minHours !== undefined ? { minHours } : {}),
            ...(minChanged !== undefined ? { minChangedNotes: minChanged } : {}),
            ...(minDaily !== undefined ? { minPendingDaily: minDaily } : {}),
            ...(throttle !== undefined ? { scanThrottleMinutes: throttle } : {}),
          });
          if (asJson) {
            console.log(JSON.stringify(gate, null, 2));
          } else {
            console.log(`[${gate.eligible ? 'ELIGIBLE' : 'SKIP'}] ${gate.reason}`);
            if (gate.blockedBy) console.log(`  blockedBy: ${gate.blockedBy}`);
          }
          break;
        }

        const applySafe = getBoolFlag(flags, 'apply-safe');
        const respectGate = getBoolFlag(flags, 'gate');
        const scopeFlag = getStringFlag(flags, 'scope') as 'incremental' | 'full' | undefined;
        const autoForget = getBoolFlag(flags, 'no-auto-forget') ? false : undefined;
        const staleDays = parseNumericFlag(flags, 'stale-days', { min: 0, integer: true }) ?? 30;
        const dailyExpire = parseNumericFlag(flags, 'daily-expire-days', { min: 0, integer: true });
        const dormantExpire = parseNumericFlag(flags, 'dormant-expire-days', { min: 0, integer: true });
        const report = service.dream({
          applySafe,
          autoForget,
          respectGate,
          ...(scopeFlag ? { scope: scopeFlag } : getBoolFlag(flags, 'full') ? { scope: 'full' } : {}),
          ...(minHours !== undefined ? { minHours } : {}),
          ...(minChanged !== undefined ? { minChangedNotes: minChanged } : {}),
          ...(minDaily !== undefined ? { minPendingDaily: minDaily } : {}),
          ...(throttle !== undefined ? { scanThrottleMinutes: throttle } : {}),
          ...(maxItems !== undefined ? { maxItemsPerCategory: maxItems } : {}),
          staleDaysThreshold: staleDays,
          ...(dailyExpire !== undefined ? { dailyExpireDays: dailyExpire } : {}),
          ...(dormantExpire !== undefined ? { dormantExpireDays: dormantExpire } : {}),
        });
        if (asJson) {
          console.log(JSON.stringify(report, null, 2));
        } else if (report.skipped) {
          console.log(`[SKIP] Dream 门控未触发（${report.gate?.blockedBy ?? 'gated'}）：${report.gate?.reason ?? ''}（${report.durationMs ?? 0}ms）`);
        } else {
          console.log(
            `Dream 2.0 记忆体检报告 (${report.generatedAt} | scope=${report.scope} | ${report.durationMs ?? 0}ms)`,
          );
          console.log(
            `- 总计: ${report.stats.totalNotes} 篇（活跃 ${report.stats.activeNotes} / 已替代 ${report.stats.supersededNotes} / 归档 ${report.stats.archivedNotes} / 私密 ${report.stats.privateNotes}），关系边 ${report.stats.totalEdges} 条`,
          );
          console.log(`- 增量扫描脏笔记: ${report.deltaBrief?.dirtyNotesScanned ?? 0} 篇`);
          console.log(`- 待整理收件箱: ${report.inboxDailyPending.length} 篇`);
          console.log(`- 孤岛笔记: ${report.orphanNotes.length} 篇`);
          console.log(`- 断链: ${report.brokenLinks.length} 处`);
          console.log(`- 疑似重复对: ${report.duplicateCandidates.length} 对`);
          console.log(`- 陈旧未核验: ${report.staleNotes.length} 篇`);
          if (report.brokenWorkspacePaths && report.brokenWorkspacePaths.length > 0) {
            console.log(`- 失效工作区路径: ${report.brokenWorkspacePaths.length} 篇`);
            for (const bw of report.brokenWorkspacePaths) {
              console.log(`  • ${bw.title}: ${bw.missingPaths.join(', ')}`);
            }
          }
          if (report.bloatedNotes && report.bloatedNotes.length > 0) {
            console.log(`- 篇幅偏长提醒（只读）: ${report.bloatedNotes.length} 篇`);
            for (const bl of report.bloatedNotes) {
              console.log(`  • ${bl.title} (${bl.charCount} chars)`);
            }
          }
          console.log(`- 自然遗忘候选: ${report.forgetCandidates.length} 篇`);
          console.log(`- 相对日期漂移提示: ${report.relativeDateWarnings.length} 条`);
          if (report.deltaBrief) {
            console.log(
              `- L2 语义整理需求: ${report.deltaBrief.needsSemanticLlm ? `是（配额内 ${report.deltaBrief.workItems.length} 项）` : '否（0 脏活，无需调用大模型）'}`,
            );
          }
          if (report.forgettingApplied.length > 0) {
            console.log('\n已自动遗忘归档至 90-Archive/:');
            for (const f of report.forgettingApplied) {
              console.log(`  • ${f.title} (${f.reason}) -> ${f.newRelPath}`);
            }
          }
          if (report.safeActionsApplied.length > 0) {
            console.log('\n已执行安全维护:');
            for (const a of report.safeActionsApplied) console.log(`  ✓ ${a}`);
          }
        }
        break;
      }

      case 'embed': {
        const force = getBoolFlag(flags, 'force');
        const res = await service.syncEmbeddings({ force });
        if (asJson) {
          console.log(JSON.stringify(res, null, 2));
        } else if (!res.available) {
          console.log(
            `V2 向量同步未执行 (${res.providerId}): ${res.errorMessage ?? '未配置或服务端不可达（先运行 obsidiary embed-config）'}`,
          );
        } else {
          console.log(
            `V2 向量同步完成 (${res.providerId}): 新增/更新 ${res.embedded} 篇，跳过未变更 ${res.skipped} 篇，清理 ${res.removed} 篇，耗时 ${res.durationMs}ms`,
          );
        }
        break;
      }

      case 'reindex': {
        const fixLinks = getBoolFlag(flags, 'fix-links');
        const repairedLinks = fixLinks
          ? service.repairObsidianLinks({
              includePrivate: getBoolFlag(flags, 'include-private'),
            })
          : undefined;
        const sync = service.ensureSynced(true);
        const embeddings = service.embeddingProvider.isAvailable()
          ? await service.syncEmbeddings({ force: false })
          : undefined;
        const hotMd = service.refreshHotIndex();
        const out = {
          ...(repairedLinks ? { repairedLinks } : {}),
          sync,
          ...(embeddings ? { embeddings } : {}),
          hotIndexBytes: Buffer.byteLength(hotMd, 'utf8'),
        };
        console.log(
          asJson
            ? JSON.stringify(out, null, 2)
            : `${repairedLinks ? `已规范化 Obsidian 双链: 更新 ${repairedLinks.updated}/${repairedLinks.scanned} 篇 | ` : ''}已重建索引: ${sync.totalFiles} 篇笔记，解析 ${sync.edgesResolved} 条图谱边，耗时 ${sync.durationMs}ms，MEMORY.md ${out.hotIndexBytes} bytes${embeddings ? ` | 向量: +${embeddings.embedded} / skip ${embeddings.skipped}` : ''}`,
        );
        break;
      }

      case 'history': {
        if (getBoolFlag(flags, 'prune')) {
          const pruned = service.pruneHistory();
          if (asJson) {
            console.log(JSON.stringify(pruned, null, 2));
          } else {
            console.log(
              `已清理快照历史：删除 ${pruned.deletedRevisions} 条过期修订与 ${pruned.deletedBlobs} 个孤儿块，剩余 ${pruned.remainingRevisions} 条（${(pruned.remainingCompressedBytes / 1024).toFixed(1)} KB）。`,
            );
          }
          break;
        }
        const relPath = positionals[0];
        const limit = parseNumericFlag(flags, 'limit', { min: 1, max: 200, integer: true }) ?? 20;
        const list = service.listHistoryRevisions({
          relPath,
          limit,
          includePrivate: getBoolFlag(flags, 'include-private'),
        });
        if (asJson) {
          console.log(JSON.stringify(list, null, 2));
        } else {
          console.log(
            `本地快照历史 (${list.stats.historyPath} | 共 ${list.stats.revisionCount} 条，压缩占用 ${(list.stats.compressedBytes / 1024).toFixed(1)} KB):\n`,
          );
          for (const r of list.revisions) {
            console.log(`#${r.id} [${r.action}] ${r.createdAt.slice(0, 16).replace('T', ' ')}  ${r.relPath}  — ${r.message}`);
          }
        }
        break;
      }

      case 'connect': {
        const projectRoot = getProjectRoot();
        const rawNodeBin = getStringFlag(flags, 'node-bin');
        const resolvedNodeBin =
          rawNodeBin?.toLowerCase() === 'auto' ? process.execPath : rawNodeBin;
        const env = resolveDefaultConnectEnv(
          projectRoot,
          resolvedNodeBin ? { nodeBin: resolvedNodeBin } : undefined,
        );
        const rawTargets = getListFlag(flags, 'target');
        const autoMode = getBoolFlag(flags, 'auto');
        let expanded: AgentTarget[];
        let otherDetectedLabels: string[] = [];
        if (autoMode) {
          const detected = detectInstalledAgents(config, env);
          expanded = detected.filter((a) => a.detected || a.installed).map((a) => a.target);
          if (expanded.length === 0) {
            console.log('未在本机自动探测到已安装的 AI 客户端，可通过 --target 手动指定。');
            break;
          }
        } else if (rawTargets.length === 0) {
          const detected = detectInstalledAgents(config, env);
          const alreadyInstalled = detected.filter((a) => a.installed);
          if (alreadyInstalled.length > 0) {
            expanded = alreadyInstalled.map((a) => a.target);
            otherDetectedLabels = detected
              .filter((a) => a.detected && !a.installed)
              .map((a) => a.label);
          } else {
            expanded = detected.filter((a) => a.detected).map((a) => a.target);
            if (expanded.length === 0) {
              console.log(
                `未在本机探测到已安装的 AI 客户端，可通过 --target 手动指定（支持 ${AGENT_TARGETS.join('|')}|all）。`,
              );
              break;
            }
          }
        } else if (rawTargets.includes('all')) {
          expanded = [...AGENT_TARGETS];
        } else {
          expanded = rawTargets.filter((t): t is AgentTarget =>
            (AGENT_TARGETS as readonly string[]).includes(t),
          );
          if (expanded.length === 0) {
            throw new Error(`Invalid --target. Supported: ${AGENT_TARGETS.join('|')}|all`);
          }
        }

        const dryRun = getBoolFlag(flags, 'dry-run');
        let hotMd = '';
        if (!dryRun || (fs.existsSync(config.vaultPath) && fs.existsSync(path.join(config.vaultPath, 'MEMORY.md')))) {
          service.ensureSynced(false);
          hotMd = service.refreshHotIndex();
        }
        const reports = connectTargets({
          config,
          targets: expanded,
          hotMemoryMarkdown: hotMd,
          projectRoot,
          env,
          dryRun,
        });
        if (asJson) {
          console.log(JSON.stringify(reports, null, 2));
        } else {
          if (isEphemeralNpxPath(projectRoot)) {
            console.warn(
              `[WARN] 检测到当前正从 npx/dlx 临时缓存运行 (${toForwardSlash(projectRoot)})。临时目录被清理后客户端 MCP/Hook 路径会失效，强烈建议先全局安装 \`npm install -g @gunnn8/obsidiary\` 或从源码克隆后再执行 \`obsidiary connect\`。\n`,
            );
          }
          for (const r of reports) {
            console.log(`[${r.status.toUpperCase()}] ${r.target}`);
            for (const f of r.files) console.log(`  file:   ${f}`);
            for (const b of r.backups) console.log(`  backup: ${b}`);
            for (const n of r.notes) console.log(`  note:   ${n}`);
          }
          if (otherDetectedLabels.length > 0) {
            console.log(
              `\n提示：本机还探测到未接入的客户端（${otherDetectedLabels.join('、')}），如需一并接入请运行 obsidiary connect --auto 或 --target 指定。`,
            );
          }
          printControlPlaneHint();
        }
        break;
      }

      default:
        throw new Error(`Unknown command: ${command}. Run "obsidiary help" for usage.`);
    }
  } finally {
    await service.closeAsync();
  }
}
