import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  isLocalEndpointUrl,
  parseMemoryTarget,
  resolveConfig,
  resolveEffectiveWorkspaceVaultPolicies,
  toForwardSlash,
  toMemoryUri,
} from '../config.js';
import { ObsidiaryService } from '../governance/service.js';
import {
  assertWriteBoundary,
  createWorkspaceVault,
  findWorkspaceVaultByCwd,
  inspectWorkspaceVaultSummaries,
  scopeRecallHits,
  WorkspaceVaultRouter,
} from '../governance/workspace-vaults.js';
import {
  CONTROL_PLANE_ACTIONS,
  handleControlPlaneAction,
} from '../ui/controller.js';
import { loadDashboardHtml } from '../ui/html-loader.js';
import {
  openBrowserUrl,
  probeLocalUiHealth,
  startLocalUiServer,
  type RunningLocalUiServer,
} from '../ui/http-server.js';
import {
  MEMORY_CONFIDENCES,
  MEMORY_DOMAINS,
  MEMORY_STATUSES,
  MEMORY_TYPES,
  MEMORY_VISIBILITIES,
  RELATION_TYPES,
  WORKSPACE_VAULT_DREAM_MODES,
  WORKSPACE_VAULT_EMBEDDING_MODES,
  WORKSPACE_VAULT_ENGINE_MODES,
} from '../types.js';
import {
  createMcpIdleDreamScheduler,
  type McpIdleDreamScheduler,
} from './idle-dream.js';

export const CONTROL_PLANE_UI_URI = 'ui://obsidiary/control-plane.html';
const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

function timingSafeTokenEquals(provided: string | undefined, expected: string): boolean {
  if (typeof provided !== 'string' || !provided) return false;
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.byteLength !== expectedBuf.byteLength) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function jsonText(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function buildMcpServerInstructions(vaultPath: string): string {
  return [
    `Obsidiary local Obsidian long-term memory server (${toForwardSlash(vaultPath)}).`,
    'Claude-Native Proactive Auto-Memory: Whenever durable, cross-session personal facts emerge—including user background, tool-verified local hardware/OS/environment specs, stable preferences, behavioral corrections (type="feedback" with why + how_to_apply), architectural decisions, or lasting project/life context—save non-conflicting facts silently in ONE direct memory_save call without waiting for the user to say "remember". Default mode="upsert" safely merges incrementally without clobbering existing notes, and local snapshots support 1-click undo. Do NOT browse memory_graph, read SKILL.md, re-read the written .md file, or announce routine saves noisily.',
    'Conflict Resolution Gate (Ask User with Recommended Choice): Whenever a candidate preference, feedback rule, or decision contradicts an existing active memory OR conflicts with an active host/workspace rule file (e.g. rules/*.md, CLAUDE.md, AGENTS.md, or referenced anchors) and the user has not explicitly decided how to reconcile them, do NOT silently overwrite or create competing notes. Proactively ask the user using the host interactive question-card tool (e.g. ask_question / AskUserQuestion, placing the "(Recommended)" option first) or structured numbered options in prose with a "(Recommended)" top choice (e.g. global supersede + sync external rule file, scoped COEXIST with context, or one-off session exception). Also follow up if memory_save returns a potentialConflictHint revealing an unresolved semantic conflict.',
    'What NOT to save: transient debugging logs, one-off task status, facts directly derivable from current code/git, secrets/credentials, or generic Q&A.',
    'Fast Path & Recall Before Asking: If SessionStart MEMORY.md or Pre-Recall already explicitly answers the user question, answer directly with zero extra memory calls. Otherwise, whenever a question implicitly depends on personal identity/background/preferences/devices and the summary hook does not spell out the detail, call memory_recall (or memory_read on 10-Profile/about-me) BEFORE asking the user or assuming the fact is absent. For explicit delete requests, call memory_delete in ONE direct step.',
    'Deep Path: For complex cross-project or multi-hop context, call memory_recall first and memory_read on only the 1-3 most relevant notes.',
    'Workspace Vault Isolation (Stage 23): Some workspaces have a dedicated isolated Workspace Vault (1 per workspace). Inside a bound workspace, ALWAYS pass explicit `vault: "<slug>"` (project/private knowledge) or `vault: "global"` (universal cross-project profile/preferences/hardware) on write/update/delete/merge/link/log calls; NEVER mix project secrets into global or universal personal profile/preferences into a local workspace vault. Outside a workspace, ignore all other workspace vaults by default (do NOT call memory_vault_list or pass cross_workspace=true unless the user explicitly asks to inspect/use another workspace vault). When the user clearly expresses intent to create a dedicated/private vault for a workspace (any natural phrasing), check/remind if one already exists, explain any unspecified defaults (default path ~/.obsidiary/vaults/<slug>, engine_mode="inherit" following global Auto-Dream & embeddings — or opt-in "local-only"/"host-tier2"/"off" for strict zero-cloud privacy — and strict_lock=false), and call memory_vault_create.',
    'Control Plane UI Discoverability: Whenever the user asks to open the memory dashboard/panel, inspect health/stats, configure Auto-Dream/Embedding models or API keys, debug recall, restore archived/snapshot notes, or manage connected clients/workspace vaults, proactively call `memory_console({ open_browser: true })` (passing `tab` when obvious: overview/models/recall/archive) and share the returned local `http://127.0.0.1:4319` link.',
    'Never expose or delete visibility="private" notes.',
  ].join('\n');
}

export interface EmbeddedUiRelay {
  /** Ensures the local Control Plane HTTP server is reachable (takes over port if previous holder exited). */
  ensureRunning(options?: {
    forceProbe?: boolean;
    allowEphemeralFallback?: boolean;
  }): Promise<{ url?: string; owned: boolean; tookOver?: boolean }>;
  /** Non-blocking lazy relay called during normal MCP traffic; zero background timers. */
  touch(): void;
  /** Returns currently owned server if this MCP process holds the port. */
  getOwned(): RunningLocalUiServer | undefined;
  /** Closes any owned HTTP server cleanly on shutdown. */
  close(): Promise<void>;
}

export function resolveConfiguredUiPort(overridePort?: number): number {
  if (overridePort !== undefined) {
    return Math.max(0, Math.min(65535, Math.floor(overridePort)));
  }
  const envPort = process.env.OBSIDIARY_UI_PORT?.trim();
  if (envPort && Number.isFinite(Number(envPort))) {
    return Math.max(0, Math.min(65535, Math.floor(Number(envPort))));
  }
  return 4319;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Automatic cross-client Control Plane port failover:
 * - Any connected MCP client (Antigravity, DSH, Claude Code, Claude Desktop, Codex) tries to bind 127.0.0.1:4319 on boot.
 * - If another client already holds the port (`EADDRINUSE`), later clients record the holder's PID via `/health` and arm an
 *   `unref()`'d standby watcher (every 2s: single in-kernel `process.kill(holderPid, 0)` check — zero sockets, zero disk I/O, never blocks exit).
 * - The moment the holder client exits, the standby client automatically takes over 127.0.0.1:4319 within <=2s with zero user interaction
 *   and immediately clears its standby watcher once promoted to leader.
 */
export function createEmbeddedUiRelay(
  service: ObsidiaryService,
  options?: {
    router?: WorkspaceVaultRouter;
    port?: number;
    probeIntervalMs?: number;
    standbyPollMs?: number;
    projectRoot?: string;
  },
): EmbeddedUiRelay {
  const probeIntervalMs = options?.probeIntervalMs ?? 15_000;
  const standbyPollMs = options?.standbyPollMs ?? 2_000;
  let owned: RunningLocalUiServer | undefined;
  let shuttingDown = false;
  let lastAttemptMs = 0;
  let holderPid: number | undefined;
  let foreignPortMisses = 0;
  let standbyTimer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<{ url?: string; owned: boolean; tookOver?: boolean }> | undefined;

  const stopStandbyWatch = () => {
    if (standbyTimer) {
      clearInterval(standbyTimer);
      standbyTimer = undefined;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const startStandbyWatch = () => {
    if (
      standbyTimer ||
      shuttingDown ||
      owned ||
      standbyPollMs <= 0 ||
      process.env.OBSIDIARY_DISABLE_AUTO_UI === '1'
    ) {
      return;
    }
    standbyTimer = setInterval(() => {
      if (shuttingDown || owned) {
        stopStandbyWatch();
        return;
      }
      if (holderPid !== undefined) {
        // Fast in-kernel liveness check (<0.05ms, zero sockets/disk I/O) while current leader is alive
        if (isProcessAlive(holderPid)) {
          return;
        }
        // Previous leader just exited! Take over immediately (with one fast 150ms socket-release retry if needed)
        holderPid = undefined;
        void ensureRunning({ forceProbe: true }).then((res) => {
          if (!res.owned && !shuttingDown && !owned) {
            if (retryTimer) clearTimeout(retryTimer);
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              if (!shuttingDown && !owned) {
                void ensureRunning({ forceProbe: true }).catch(() => undefined);
              }
            }, 150);
            retryTimer.unref?.();
          }
        }).catch(() => undefined);
        return;
      }
      // No known remote holder PID (e.g. non-Obsidiary process holding port or transiently releasing):
      // back off and stop polling after 5 consecutive foreign-port probes.
      foreignPortMisses++;
      if (foreignPortMisses > 5) {
        stopStandbyWatch();
        return;
      }
      void ensureRunning({ forceProbe: true }).catch(() => undefined);
    }, standbyPollMs);
    standbyTimer.unref?.();
  };

  const ensureRunning = async (reqOpts?: {
    forceProbe?: boolean;
    allowEphemeralFallback?: boolean;
  }): Promise<{ url?: string; owned: boolean; tookOver?: boolean }> => {
    if (shuttingDown || process.env.OBSIDIARY_DISABLE_AUTO_UI === '1') {
      return { owned: false };
    }
    if (owned) {
      return { url: owned.url, owned: true, tookOver: false };
    }

    const targetPort = resolveConfiguredUiPort(options?.port);
    const defaultUrl = targetPort > 0 ? `http://127.0.0.1:${targetPort}` : undefined;
    const forceProbe = Boolean(reqOpts?.forceProbe);
    const now = Date.now();

    if (!forceProbe && lastAttemptMs > 0 && now - lastAttemptMs < probeIntervalMs) {
      return { ...(defaultUrl ? { url: defaultUrl } : {}), owned: false, tookOver: false };
    }

    if (inFlight) {
      return inFlight;
    }

    inFlight = (async () => {
      const hadPriorAttempt = lastAttemptMs > 0;
      lastAttemptMs = Date.now();
      const started = await tryStartEmbeddedUiServer(service, {
        router: options?.router,
        port: targetPort,
        projectRoot: options?.projectRoot,
      });
      if (started) {
        if (shuttingDown) {
          await started.close().catch(() => undefined);
          return { owned: false };
        }
        owned = started;
        holderPid = undefined;
        foreignPortMisses = 0;
        stopStandbyWatch();
        return { url: started.url, owned: true, tookOver: hadPriorAttempt };
      }

      // Port is currently held by another process: inspect /health to record remote leader PID
      // so the standby watcher can detect leader exit via zero-socket process.kill(pid, 0) and auto-promote!
      if (defaultUrl) {
        const health = await probeLocalUiHealth(defaultUrl, 500);
        if (health?.ok && health.surface === 'web-http') {
          foreignPortMisses = 0;
          holderPid =
            typeof health.pid === 'number' && health.pid > 0 && health.pid !== process.pid
              ? health.pid
              : undefined;
          startStandbyWatch();
          return { url: defaultUrl, owned: false, tookOver: false };
        }
        holderPid = undefined;
        foreignPortMisses++;
        if (forceProbe && reqOpts?.allowEphemeralFallback) {
          const fallback = await tryStartEmbeddedUiServer(service, {
            router: options?.router,
            port: 0,
            projectRoot: options?.projectRoot,
          });
          if (fallback) {
            if (shuttingDown) {
              await fallback.close().catch(() => undefined);
              return { owned: false };
            }
            owned = fallback;
            foreignPortMisses = 0;
            stopStandbyWatch();
            return { url: fallback.url, owned: true, tookOver: true };
          }
        }
        if (foreignPortMisses <= 5) {
          startStandbyWatch();
        } else {
          stopStandbyWatch();
        }
      }

      return { ...(defaultUrl ? { url: defaultUrl } : {}), owned: false, tookOver: false };
    })().finally(() => {
      inFlight = undefined;
    });

    return inFlight;
  };

  return {
    ensureRunning,
    touch() {
      if (shuttingDown || owned || process.env.OBSIDIARY_DISABLE_AUTO_UI === '1') return;
      if (lastAttemptMs > 0 && Date.now() - lastAttemptMs < probeIntervalMs) return;
      void ensureRunning({ forceProbe: false }).catch(() => undefined);
    },
    getOwned() {
      return owned;
    },
    async close() {
      shuttingDown = true;
      stopStandbyWatch();
      if (inFlight) {
        await inFlight.catch(() => undefined);
      }
      const toClose = owned;
      owned = undefined;
      if (toClose) {
        await toClose.close().catch(() => undefined);
      }
    },
  };
}

export function createObsidiaryMcpServer(
  service: ObsidiaryService,
  options?: {
    uiRelay?: EmbeddedUiRelay;
    idleDream?: McpIdleDreamScheduler;
    openBrowser?: (url: string) => boolean;
    router?: WorkspaceVaultRouter;
    projectRoot?: string;
  },
): McpServer {
  const uiRelay = options?.uiRelay;
  const idleDream = options?.idleDream;
  const openBrowser = options?.openBrowser ?? openBrowserUrl;
  const router = options?.router ?? new WorkspaceVaultRouter(service);
  const projectRoot = options?.projectRoot;
  const mcpAppToken = crypto.randomBytes(24).toString('base64url');
  const server = new McpServer(
    {
      name: 'obsidiary',
      version: '0.2.2',
    },
    {
      instructions: buildMcpServerInstructions(service.config.vaultPath),
    },
  );

  const inferClientSourceAgent = (): string => {
    try {
      const name = server.server.getClientVersion()?.name?.trim().toLowerCase() ?? '';
      if (!name) return 'mcp';
      if (name.includes('dsh') || name.includes('deepseek')) return 'dsh';
      if (name.includes('antigravity')) return 'antigravity';
      if (name.includes('claude')) return 'claude-code';
      if (name.includes('codex')) return 'codex';
      if (name.includes('cursor')) return 'cursor';
      return 'mcp';
    } catch {
      return 'mcp';
    }
  };

  const vaultScopeSchema = {
    vault: z
      .string()
      .optional()
      .describe(
        'Target vault scope: "global" or a workspace vault slug (e.g. "secret-app"). Required on write/update/delete/merge/link/log when inside a bound workspace.',
      ),
    cwd: z
      .string()
      .optional()
      .describe('Current workspace working directory path (used for workspace vault routing and project boosting)'),
    cross_workspace: z
      .boolean()
      .optional()
      .describe(
        'Set true ONLY when the user explicitly asked to access another workspace vault from outside that workspace (blocked if strictLock=true).',
      ),
  };

  server.registerTool(
    'memory_bootstrap',
    {
      title: 'Bootstrap Session Hot Memory',
      description:
        'Load the compact hot memory pointer index (MEMORY.md) plus workspace-matched project context and any bound Workspace Vault hot index at session start or when switching projects/domains.',
      inputSchema: {
        cwd: vaultScopeSchema.cwd,
        domain: z.enum(MEMORY_DOMAINS).optional().describe('Optional domain focus (life/learning/work/tech/project/profile)'),
        vault: vaultScopeSchema.vault,
        cross_workspace: vaultScopeSchema.cross_workspace,
      },
    },
    async ({ cwd, domain, vault, cross_workspace }) => {
      uiRelay?.touch();
      if (vault && vault.trim().toLowerCase() !== 'global') {
        const access = router.resolveAccess({
          vault,
          cwd,
          crossWorkspace: cross_workspace,
          operation: 'read',
        });
        const ctx = access.service.bootstrapContext({ cwd, domain, includePrivate: false });
        return jsonText({
          vault: access.vaultSlug,
          ...(access.binding
            ? {
                engineMode: access.binding.engineMode,
                strictLock: access.binding.strictLock,
                workspacePath: access.binding.workspacePath,
              }
            : {}),
          ...ctx,
        });
      }

      const globalCtx = service.bootstrapContext({ cwd, domain, includePrivate: false });
      const wsBinding = !vault ? findWorkspaceVaultByCwd(cwd) : undefined;
      if (wsBinding) {
        const wsSvc = router.getServiceForBinding(wsBinding);
        const wsCtx = wsSvc.bootstrapContext({ includePrivate: false });
        const wsPolicies = resolveEffectiveWorkspaceVaultPolicies(wsBinding);
        return jsonText({
          vault: 'dual',
          ...globalCtx,
          workspaceVault: {
            slug: wsBinding.slug,
            workspacePath: wsBinding.workspacePath,
            vaultPath: wsBinding.vaultPath,
            engineMode: wsPolicies.engineMode,
            dreamMode: wsPolicies.dreamMode,
            embeddingMode: wsPolicies.embeddingMode,
            strictLock: wsBinding.strictLock,
            hotIndex: wsCtx.hotIndex,
            guidance: `当前工作区已绑定专属记忆库 "@${wsBinding.slug}"：写/改/删必须显式传 vault="${wsBinding.slug}" 或 vault="global"，严禁双向污染混淆。`,
          },
        });
      }
      return jsonText({ vault: 'global', ...globalCtx });
    },
  );

  server.registerTool(
    'memory_recall',
    {
      title: 'Hybrid & Knowledge-Graph Memory Recall',
      description:
        'Search personal long-term memory across all domains (profile, life, learning, work, tech, projects, entities) using CJK+English BM25, trigram matching, HippoRAG Personalized PageRank multi-hop graph spreading, bi-temporal validity filtering, and ACT-R recency/access ranking. Inside a workspace with a bound Workspace Vault (when `vault` is omitted), searches BOTH global and that workspace vault and tags every hit with `vault` and scoped `memory://` URI; never touches other workspaces unless user explicitly requests with `vault` + `cross_workspace=true`.',
      inputSchema: {
        query: z.string().describe('Search query in Chinese, English, or mixed keywords'),
        cwd: vaultScopeSchema.cwd,
        vault: vaultScopeSchema.vault,
        cross_workspace: vaultScopeSchema.cross_workspace,
        domain: z.enum(MEMORY_DOMAINS).optional().describe('Filter/focus on a specific domain'),
        project: z.string().optional().describe('Filter/focus on a specific project slug'),
        types: z.array(z.enum(MEMORY_TYPES)).optional().describe('Filter by memory types'),
        depth: z.number().int().min(0).max(2).optional().describe('Graph PPR spreading hops (0=lexical only, 1=default, 2=deep multi-hop)'),
        limit: z.number().int().min(1).max(20).optional().describe('Max number of hits (default 8)'),
        as_of: z.string().optional().describe('Optional ISO timestamp for bi-temporal point-in-time historical lookup'),
        include_archived: z.boolean().optional().describe('Include archived notes (default false)'),
      },
    },
    async (args) => {
      uiRelay?.touch();
      const baseRecallOpts = {
        query: args.query,
        cwd: args.cwd,
        domain: args.domain,
        project: args.project,
        types: args.types,
        depth: args.depth,
        limit: args.limit,
        asOf: args.as_of,
        includeArchived: args.include_archived,
        includePrivate: false,
      };

      if (args.vault?.trim()) {
        const access = router.resolveAccess({
          vault: args.vault,
          cwd: args.cwd,
          crossWorkspace: args.cross_workspace,
          operation: 'read',
        });
        const result = await access.service.recall(baseRecallOpts);
        return jsonText({
          vault: access.vaultSlug,
          ...result,
          hits: scopeRecallHits(result.hits, access.vaultSlug),
        });
      }

      const cwdBinding = findWorkspaceVaultByCwd(args.cwd);
      if (cwdBinding) {
        const wsSvc = router.getServiceForBinding(cwdBinding);
        const wsPolicies = resolveEffectiveWorkspaceVaultPolicies(cwdBinding);
        const clampGlobalRemoteVector =
          wsPolicies.embeddingMode !== 'inherit' &&
          service.config.embedding.enabled &&
          !isLocalEndpointUrl(service.config.embedding.baseUrl);
        const [localRes, globalRes] = await Promise.all([
          wsSvc.recall(baseRecallOpts),
          service.recall({ ...baseRecallOpts, skipVector: clampGlobalRemoteVector }),
        ]);
        const limit = args.limit ?? 8;
        const mergedHits = [
          ...scopeRecallHits(localRes.hits, cwdBinding.slug),
          ...scopeRecallHits(globalRes.hits, 'global'),
        ]
          .sort((a, b) => b.score.finalScore - a.score.finalScore)
          .slice(0, limit);
        return jsonText({
          vault: 'dual',
          activeWorkspaceVault: {
            slug: cwdBinding.slug,
            engineMode: wsPolicies.engineMode,
            dreamMode: wsPolicies.dreamMode,
            embeddingMode: wsPolicies.embeddingMode,
            strictLock: cwdBinding.strictLock,
          },
          query: args.query,
          asOf: globalRes.asOf,
          matchedProject: globalRes.matchedProject ?? localRes.matchedProject,
          totalIndexed: globalRes.totalIndexed + localRes.totalIndexed,
          hits: mergedHits,
        });
      }

      const result = await service.recall(baseRecallOpts);
      return jsonText({
        vault: 'global',
        ...result,
        hits: scopeRecallHits(result.hits, 'global'),
      });
    },
  );

  server.registerTool(
    'memory_read',
    {
      title: 'Read Full Memory Notes',
      description:
        'Read full Markdown content, parsed semantic observations, outgoing relations, and incoming backlinks for one or more memories by ID, relative path, title, or memory:// URI (supports mixed batches combining memory://@<slug>/... Workspace Vault URIs and memory://... global URIs when `vault` is omitted).',
      inputSchema: {
        targets: z
          .array(z.string().min(1))
          .min(1)
          .max(6)
          .describe('Memory identifiers (id, relPath, title, [[Title]], or memory:// URI)'),
        vault: vaultScopeSchema.vault,
        cwd: vaultScopeSchema.cwd,
        cross_workspace: vaultScopeSchema.cross_workspace,
      },
    },
    async ({ targets, vault, cwd, cross_workspace }) => {
      uiRelay?.touch();

      // Explicit `vault` locks the entire read call to that single vault (enforcing URI mismatch guards)
      if (vault?.trim()) {
        const access = router.resolveAccess({
          vault,
          cwd,
          crossWorkspace: cross_workspace,
          operation: 'read',
          targetUris: targets,
        });
        const result = access.service.readNotes(targets, { includePrivate: false });
        const scopedFound = result.found.map((n) => ({
          ...n,
          vault: access.vaultSlug,
          uri: toMemoryUri(n.relPath, access.vaultSlug === 'global' ? undefined : access.vaultSlug),
        }));
        return jsonText({ vault: access.vaultSlug, ...result, found: scopedFound });
      }

      // When `vault` is omitted, dispatch each target by its URI namespace (`memory://@<slug>/...` vs `memory://...` vs bare)
      // so mixed dual-vault recall hits can be read in one batch while still strictly enforcing cross-workspace & strictLock guards.
      service.reloadConfigIfChanged();
      const cwdBinding = findWorkspaceVaultByCwd(cwd);

      type TargetPlan =
        | { kind: 'workspace'; raw: string; slug: string }
        | { kind: 'global'; raw: string }
        | { kind: 'bare-dual'; raw: string; slug: string };

      const plans: TargetPlan[] = [];
      const explicitWorkspaceTargets = new Map<string, string[]>();
      const explicitScopes = new Set<string>();

      for (const raw of targets) {
        const parsed = parseMemoryTarget(raw);
        if (parsed.vaultSlug) {
          const slug = parsed.vaultSlug.toLowerCase();
          plans.push({ kind: 'workspace', raw, slug });
          explicitScopes.add(slug);
          const list = explicitWorkspaceTargets.get(slug) ?? [];
          list.push(raw);
          explicitWorkspaceTargets.set(slug, list);
          continue;
        }
        const stripped = raw.trim().replace(/^\[\[/, '').replace(/\]\]$/, '').split('|')[0]?.trim() ?? '';
        if (stripped.startsWith('memory://')) {
          plans.push({ kind: 'global', raw });
          explicitScopes.add('global');
          continue;
        }
        if (cwdBinding) {
          plans.push({ kind: 'bare-dual', raw, slug: cwdBinding.slug });
        } else {
          plans.push({ kind: 'global', raw });
          explicitScopes.add('global');
        }
      }

      // Validate access upfront for every workspace vault referenced explicitly
      const resolvedWorkspaceServices = new Map<string, { vaultSlug: string; service: ObsidiaryService }>();
      for (const [slug, uriList] of explicitWorkspaceTargets.entries()) {
        const access = router.resolveAccess({
          vault: slug,
          cwd,
          crossWorkspace: cross_workspace,
          operation: 'read',
          targetUris: uriList,
        });
        resolvedWorkspaceServices.set(slug, {
          vaultSlug: access.vaultSlug,
          service: access.service,
        });
      }

      const cwdLocalSvc = cwdBinding ? router.getServiceForBinding(cwdBinding) : undefined;
      const found: Array<ReturnType<ObsidiaryService['readNotes']>['found'][number]> = [];
      const seenKeys = new Set<string>();
      const missing: string[] = [];
      const blockedPrivate: string[] = [];
      const hitVaults = new Set<string>();

      const pushFound = (
        note: ReturnType<ObsidiaryService['readNotes']>['found'][number],
        vaultSlug: string,
      ) => {
        const dedupKey = `${vaultSlug}:${note.id}`;
        if (seenKeys.has(dedupKey)) return;
        seenKeys.add(dedupKey);
        hitVaults.add(vaultSlug);
        found.push({
          ...note,
          vault: vaultSlug,
          uri: toMemoryUri(note.relPath, vaultSlug === 'global' ? undefined : vaultSlug),
        });
      };

      for (const plan of plans) {
        if (plan.kind === 'workspace') {
          const entry = resolvedWorkspaceServices.get(plan.slug)!;
          const res = entry.service.readNotes([plan.raw], { includePrivate: false });
          for (const n of res.found) pushFound(n, entry.vaultSlug);
          missing.push(...res.missing);
          blockedPrivate.push(...res.blockedPrivate);
        } else if (plan.kind === 'global') {
          const res = service.readNotes([plan.raw], { includePrivate: false });
          for (const n of res.found) pushFound(n, 'global');
          missing.push(...res.missing);
          blockedPrivate.push(...res.blockedPrivate);
        } else {
          // bare-dual inside bound workspace: try active local workspace vault first, fall back to global if missing
          const localRes = cwdLocalSvc!.readNotes([plan.raw], { includePrivate: false });
          if (localRes.found.length > 0) {
            for (const n of localRes.found) pushFound(n, plan.slug);
          } else if (localRes.blockedPrivate.length > 0) {
            blockedPrivate.push(...localRes.blockedPrivate);
          } else {
            const globalRes = service.readNotes([plan.raw], { includePrivate: false });
            for (const n of globalRes.found) pushFound(n, 'global');
            missing.push(...globalRes.missing);
            blockedPrivate.push(...globalRes.blockedPrivate);
          }
        }
      }

      const responseVault =
        hitVaults.size > 1 || explicitScopes.size > 1
          ? 'dual'
          : hitVaults.size === 1
            ? [...hitVaults][0]!
            : explicitScopes.size === 1
              ? [...explicitScopes][0]!
              : 'global';

      return jsonText({
        vault: responseVault,
        found,
        missing,
        blockedPrivate,
      });
    },
  );

  server.registerTool(
    'memory_save',
    {
      title: 'Save or Upsert Long-Term Memory',
      description:
        'Persist durable user preferences, feedback/principles (include Why + How to apply), project context, architectural decisions, references, or life/learning/work knowledge into the global Obsidian vault or a bound Workspace Vault. Save non-conflicting facts silently; if a new preference/feedback/decision conflicts with an existing active memory or host rule file and the user has not explicitly resolved it, ask the user first via question card or structured options with a "(Recommended)" top choice instead of creating competing notes. Inside a workspace with a bound Workspace Vault, MUST explicitly pass `vault: "<slug>"` or `vault: "global"`; cross-boundary writes (project secrets into global, or universal personal profile/preferences into a local workspace vault) are blocked by server guardrails.',
      inputSchema: {
        title: z.string().min(1).describe('Clear, human-readable note title'),
        content: z
          .string()
          .optional()
          .describe(
            'Evergreen Markdown body (optional when observations/why/how_to_apply are supplied); keep durable and omit transient download/test/debug logs or throwaway temp script paths',
          ),
        type: z.enum(MEMORY_TYPES).describe('Memory archetype'),
        domain: z.enum(MEMORY_DOMAINS).describe('Target domain (profile/life/learning/work/tech/project/entity)'),
        vault: vaultScopeSchema.vault,
        cwd: vaultScopeSchema.cwd,
        cross_workspace: vaultScopeSchema.cross_workspace,
        summary: z
          .string()
          .optional()
          .describe(
            'Concise one-line hook (<=115 chars; longer inputs are cleanly truncated at punctuation boundaries) for MEMORY.md index and compact recall',
          ),
        context: z.string().optional().describe('Optional scenario/scope label (e.g. "公司环境" or "前端项目") to support multi-scenario coexistence'),
        observations: z
          .array(
            z.object({
              category: z.string().min(1).describe('Short category like preference, fact, decision, constraint'),
              text: z.string().min(1).describe('Atomic durable observation'),
              context: z.string().optional().describe('Optional per-observation scenario label'),
              tags: z.array(z.string()).optional(),
            }),
          )
          .optional()
          .describe('Optional structured atomic observations formatted uniformly across agents'),
        why: z.string().optional().describe('Optional rationale (**Why:**), recommended for feedback & decision notes'),
        how_to_apply: z.string().optional().describe('Optional applicability rule (**How to apply:**), recommended for feedback & decision notes'),
        project: z.string().optional().describe('Project slug (for project-scoped memories)'),
        workspace_paths: z.array(z.string()).optional().describe('Local directory paths that route to this project'),
        tags: z.array(z.string()).optional().describe('Short lowercase tags without #'),
        relations: z
          .array(
            z.object({
              type: z.enum(RELATION_TYPES),
              target: z.string().min(1),
            }),
          )
          .optional()
          .describe(
            'Typed semantic relations synced to YAML and [[wikilinks]]; include 1-2 links to existing related notes (e.g. "10-Profile/about-me" or a related topic/entity) to avoid orphan notes',
          ),
        anchors: z.array(z.string()).optional().describe('Related local file paths or URLs for freshness verification'),
        visibility: z.enum(MEMORY_VISIBILITIES).optional().describe('shared (default), local-only, or private (blocked from cloud agents)'),
        pinned: z.boolean().optional().describe('Pin into the core section of MEMORY.md'),
        confidence: z.enum(MEMORY_CONFIDENCES).optional().describe('high (default), medium, or low'),
        mode: z
          .enum(['upsert', 'create', 'append', 'overwrite'])
          .optional()
          .describe(
            'upsert (default, safe-by-default): merges incrementally without clobbering evergreen notes when only structured fields or shorter content are supplied; use memory_update(find_text, replace_text) when replacing changed facts inside the same note; use overwrite only when intentionally replacing full body; use append to always merge.',
          ),
        source_agent: z.string().optional().describe('Writing agent label, e.g. antigravity, dsh, claude-code, claude-desktop, codex'),
      },
    },
    async (args) => {
      uiRelay?.touch();
      const access = router.resolveAccess({
        vault: args.vault,
        cwd: args.cwd,
        crossWorkspace: args.cross_workspace,
        operation: 'write',
      });
      assertWriteBoundary({
        targetVaultSlug: access.vaultSlug,
        title: args.title,
        content: args.content,
        summary: args.summary,
        why: args.why,
        howToApply: args.how_to_apply,
        observations: args.observations,
        type: args.type,
        domain: args.domain,
        project: args.project,
        workspacePaths: args.workspace_paths,
        anchors: args.anchors,
      });
      const result = access.service.saveMemory(
        {
          title: args.title,
          content: args.content,
          type: args.type,
          domain: args.domain,
          summary: args.summary,
          context: args.context,
          observations: args.observations,
          why: args.why,
          howToApply: args.how_to_apply,
          project: args.project,
          workspacePaths: args.workspace_paths,
          tags: args.tags,
          relations: args.relations,
          anchors: args.anchors,
          visibility: args.visibility,
          pinned: args.pinned,
          confidence: args.confidence,
          mode: args.mode,
          sourceAgent: args.source_agent ?? inferClientSourceAgent(),
        },
        { includePrivate: false },
      );
      idleDream?.markDirty(access.service.config.vaultPath);
      return jsonText({
        vault: access.vaultSlug,
        ...result,
        uri: toMemoryUri(
          result.relPath,
          access.vaultSlug === 'global' ? undefined : access.vaultSlug,
        ),
      });
    },
  );

  server.registerTool(
    'memory_update',
    {
      title: 'Update or Supersede Memory',
      description:
        'Update an existing memory note safely via surgical local edits (append_content, find_text+replace_text, section_heading+section_content) or full content replacement (protected by Evergreen Shrink Guard + optional expected_content_hash CAS), or perform bi-temporal non-destructive invalidation via superseded_by.',
      inputSchema: {
        target: z.string().min(1).describe('Target memory id, relPath, title, or memory:// URI'),
        vault: vaultScopeSchema.vault,
        cwd: vaultScopeSchema.cwd,
        cross_workspace: vaultScopeSchema.cross_workspace,
        title: z.string().optional(),
        content: z.string().optional().describe('Full body replacement (blocked if shrinking an evergreen note >50% unless expected_content_hash + allow_shrink=true)'),
        append_content: z.string().optional().describe('Surgical edit: safely append text or observations without rewriting existing prose'),
        find_text: z.string().optional().describe('Surgical edit: exact literal substring to replace (pair with replace_text)'),
        replace_text: z.string().optional().describe('Surgical edit: replacement string for find_text'),
        expected_replacements: z.number().int().min(1).max(20).optional().describe('Expected exact match count for find_text (default 1)'),
        section_heading: z.string().optional().describe('Surgical edit: Markdown heading text to replace only that section (pair with section_content)'),
        section_content: z.string().optional().describe('Surgical edit: new content for section_heading'),
        allow_shrink: z.boolean().optional().describe('Explicitly allow >50% body shrink during full content replacement (must be paired with expected_content_hash)'),
        summary: z
          .string()
          .optional()
          .describe(
            'Concise one-line hook (<=115 chars; longer inputs are cleanly truncated at punctuation boundaries)',
          ),
        context: z.string().optional().describe('Optional scenario/scope label for multi-context coexistence'),
        expected_content_hash: z
          .string()
          .optional()
          .describe('Optional CAS optimistic lock hash from memory_read; refuses update if note changed concurrently'),
        tags: z.array(z.string()).optional(),
        workspace_paths: z
          .array(z.string())
          .optional()
          .describe('Replace workspace_paths routing roots; pass [] to clear stale paths'),
        anchors: z
          .array(z.string())
          .optional()
          .describe('Replace anchors list; pass [] to clear stale anchors'),
        domain: z.enum(MEMORY_DOMAINS).optional().describe('Update memory domain'),
        project: z.string().trim().min(1).optional().describe('Update non-empty project slug'),
        status: z.enum(MEMORY_STATUSES).optional(),
        visibility: z.enum(MEMORY_VISIBILITIES).optional(),
        pinned: z.boolean().optional(),
        confidence: z.enum(MEMORY_CONFIDENCES).optional(),
        verified: z.boolean().optional().describe('Refresh verified_at timestamp to now'),
        superseded_by: z.string().optional().describe('New memory title/id replacing this outdated fact'),
        valid_until: z.string().optional().describe('Optional ISO end timestamp for bi-temporal validity'),
        source_agent: z.string().optional(),
      },
    },
    async (args) => {
      uiRelay?.touch();
      const access = router.resolveAccess({
        vault: args.vault,
        cwd: args.cwd,
        workspacePaths: args.workspace_paths,
        crossWorkspace: args.cross_workspace,
        operation: 'write',
        targetUris: [args.target],
      });
      assertWriteBoundary({
        targetVaultSlug: access.vaultSlug,
        title: args.title,
        summary: args.summary,
        content: [args.content, args.append_content, args.replace_text, args.section_content]
          .filter(Boolean)
          .join('\n'),
        domain: args.domain,
        project: args.project,
        workspacePaths: args.workspace_paths,
        anchors: args.anchors,
      });
      const result = access.service.updateMemory(
        {
          target: args.target,
          title: args.title,
          content: args.content,
          appendContent: args.append_content,
          findText: args.find_text,
          replaceText: args.replace_text,
          expectedReplacements: args.expected_replacements,
          sectionHeading: args.section_heading,
          sectionContent: args.section_content,
          allowShrink: args.allow_shrink,
          summary: args.summary,
          context: args.context,
          expectedContentHash: args.expected_content_hash,
          tags: args.tags,
          workspacePaths: args.workspace_paths,
          anchors: args.anchors,
          domain: args.domain,
          project: args.project,
          status: args.status,
          visibility: args.visibility,
          pinned: args.pinned,
          confidence: args.confidence,
          verified: args.verified,
          supersededBy: args.superseded_by,
          validUntil: args.valid_until,
          sourceAgent: args.source_agent ?? inferClientSourceAgent(),
        },
        { includePrivate: false },
      );
      idleDream?.markDirty(access.service.config.vaultPath);
      return jsonText({
        vault: access.vaultSlug,
        ...result,
        uri: toMemoryUri(
          result.relPath,
          access.vaultSlug === 'global' ? undefined : access.vaultSlug,
        ),
      });
    },
  );

  server.registerTool(
    'memory_merge',
    {
      title: 'Merge Synonymous Duplicate Memories',
      description:
        'Safely deduplicate two synonymous memories (MERGE) within the SAME vault: atomically merges loser tags/anchors/relations and optional add_observations into winner (with CAS hash checks and private guard), writes winner first, then removes the redundant loser file without cluttering 90-Archive/.',
      inputSchema: {
        winner: z.string().min(1).describe('Memory id, relPath, title, or memory:// URI to keep'),
        loser: z.string().min(1).describe('Redundant duplicate memory id, relPath, title, or memory:// URI to merge and remove'),
        vault: vaultScopeSchema.vault,
        cwd: vaultScopeSchema.cwd,
        cross_workspace: vaultScopeSchema.cross_workspace,
        add_observations: z
          .array(
            z.object({
              category: z.string().min(1),
              text: z.string().min(1),
              context: z.string().optional(),
              tags: z.array(z.string()).optional(),
            }),
          )
          .optional()
          .describe('Optional unique atomic observations from loser to merge into winner'),
        summary: z.string().optional().describe('Optional updated summary for winner'),
        expected_winner_hash: z.string().optional().describe('Optional CAS contentHash for winner'),
        expected_loser_hash: z.string().optional().describe('Optional CAS contentHash for loser'),
        source_agent: z.string().optional(),
      },
    },
    async (args) => {
      uiRelay?.touch();
      const access = router.resolveAccess({
        vault: args.vault,
        cwd: args.cwd,
        crossWorkspace: args.cross_workspace,
        operation: 'write',
        targetUris: [args.winner, args.loser],
      });
      assertWriteBoundary({
        targetVaultSlug: access.vaultSlug,
        summary: args.summary,
        observations: args.add_observations,
      });
      const result = access.service.mergeMemories({
        winner: args.winner,
        loser: args.loser,
        addObservations: args.add_observations,
        summary: args.summary,
        expectedWinnerHash: args.expected_winner_hash,
        expectedLoserHash: args.expected_loser_hash,
        sourceAgent: args.source_agent ?? 'mcp',
        includePrivate: false,
      });
      idleDream?.markDirty(access.service.config.vaultPath);
      return jsonText({
        vault: access.vaultSlug,
        ...result,
        winnerUri: toMemoryUri(
          result.winnerRelPath,
          access.vaultSlug === 'global' ? undefined : access.vaultSlug,
        ),
      });
    },
  );

  server.registerTool(
    'memory_delete',
    {
      title: 'Delete or Archive Memory',
      description:
        'Forget a specific memory upon explicit user request. mode="permanent" (default) removes the Markdown note and index entry; mode="archive" moves it into 90-Archive/ and marks it archived. Private notes are protected from MCP deletion.',
      inputSchema: {
        target: z.string().min(1).describe('Target memory id, relPath, title, or memory:// URI'),
        vault: vaultScopeSchema.vault,
        cwd: vaultScopeSchema.cwd,
        cross_workspace: vaultScopeSchema.cross_workspace,
        mode: z.enum(['permanent', 'archive']).optional().describe('permanent (default) or archive'),
        reason: z.string().optional().describe('Optional short reason recorded in snapshot'),
        source_agent: z.string().optional(),
      },
    },
    async (args) => {
      uiRelay?.touch();
      const access = router.resolveAccess({
        vault: args.vault,
        cwd: args.cwd,
        crossWorkspace: args.cross_workspace,
        operation: 'write',
        targetUris: [args.target],
      });
      const result = access.service.deleteMemory({
        target: args.target,
        mode: args.mode,
        reason: args.reason,
        sourceAgent: args.source_agent,
        includePrivate: false,
      });
      idleDream?.markDirty(access.service.config.vaultPath);
      return jsonText({
        vault: access.vaultSlug,
        ...result,
        uri: toMemoryUri(
          result.archivedRelPath ?? result.relPath,
          access.vaultSlug === 'global' ? undefined : access.vaultSlug,
        ),
      });
    },
  );

  server.registerTool(
    'memory_link',
    {
      title: 'Link or Unlink Knowledge Graph Nodes',
      description:
        'Add or remove a typed semantic relationship edge between two memories within the same vault and sync [[wikilinks]] for Obsidian Graph View.',
      inputSchema: {
        from: z.string().min(1).describe('Source memory id, path, title, or memory:// URI'),
        to: z.string().min(1).describe('Target memory title, id, or entity name'),
        relation_type: z.enum(RELATION_TYPES).describe('Typed semantic edge label'),
        action: z.enum(['add', 'remove']).optional().describe('add (default) or remove'),
        source_agent: z.string().optional().describe('Optional calling agent label for snapshot history'),
        vault: vaultScopeSchema.vault,
        cwd: vaultScopeSchema.cwd,
        cross_workspace: vaultScopeSchema.cross_workspace,
      },
    },
    async ({ from, to, relation_type, action, source_agent, vault, cwd, cross_workspace }) => {
      uiRelay?.touch();
      const access = router.resolveAccess({
        vault,
        cwd,
        crossWorkspace: cross_workspace,
        operation: 'write',
        targetUris: [from, to],
      });
      const result = access.service.linkMemories(
        {
          from,
          to,
          relationType: relation_type,
          action,
          sourceAgent: source_agent,
          includePrivate: false,
        },
        { includePrivate: false },
      );
      idleDream?.markDirty(access.service.config.vaultPath);
      return jsonText({ vault: access.vaultSlug, ...result });
    },
  );

  server.registerTool(
    'memory_graph',
    {
      title: 'Inspect Knowledge Graph Subgraph',
      description:
        'Explore the N-hop neighborhood around a specific entity/memory node, or inspect the highest-centrality hub nodes and domain distribution across the Obsidian knowledge graph.',
      inputSchema: {
        center: z.string().optional().describe('Optional center note id/title/URI; omit for global hub overview'),
        depth: z.number().int().min(1).max(3).optional().describe('Subgraph traversal hops (default 2)'),
        domain: z.enum(MEMORY_DOMAINS).optional().describe('Optional domain filter for hub overview'),
        limit: z.number().int().min(1).max(60).optional().describe('Max nodes returned (default 25)'),
        vault: vaultScopeSchema.vault,
        cwd: vaultScopeSchema.cwd,
        cross_workspace: vaultScopeSchema.cross_workspace,
      },
    },
    async ({ center, depth, domain, limit, vault, cwd, cross_workspace }) => {
      uiRelay?.touch();
      const access = router.resolveAccess({
        vault,
        cwd,
        crossWorkspace: cross_workspace,
        operation: 'read',
        targetUris: center ? [center] : [],
      });
      const result = access.service.inspectGraph({
        center,
        depth,
        domain,
        limit,
        includePrivate: false,
      });
      return jsonText({ vault: access.vaultSlug, ...result });
    },
  );

  server.registerTool(
    'memory_log',
    {
      title: 'Append Daily Episodic Log',
      description:
        'Quickly append a timestamped episodic observation or session takeaway to today\'s 00-Inbox/daily/YYYY-MM-DD.md for later Dream consolidation.',
      inputSchema: {
        content: z.string().min(1).describe('Concise episodic entry'),
        domain: z.enum(MEMORY_DOMAINS).optional(),
        tags: z.array(z.string()).optional(),
        source_agent: z.string().optional(),
        vault: vaultScopeSchema.vault,
        cwd: vaultScopeSchema.cwd,
        cross_workspace: vaultScopeSchema.cross_workspace,
      },
    },
    async ({ content, domain, tags, source_agent, vault, cwd, cross_workspace }) => {
      uiRelay?.touch();
      const access = router.resolveAccess({
        vault,
        cwd,
        crossWorkspace: cross_workspace,
        operation: 'write',
      });
      assertWriteBoundary({
        targetVaultSlug: access.vaultSlug,
        content,
        domain,
      });
      const result = access.service.appendDailyLog({
        content,
        domain,
        tags,
        sourceAgent: source_agent ?? 'mcp',
      });
      idleDream?.markDirty(access.service.config.vaultPath);
      return jsonText({
        vault: access.vaultSlug,
        ...result,
        uri: toMemoryUri(
          result.relPath,
          access.vaultSlug === 'global' ? undefined : access.vaultSlug,
        ),
      });
    },
  );

  server.registerTool(
    'memory_dream',
    {
      title: 'Auto-Dream 2.1 Consolidation, 4-Gate Check & Natural Forgetting',
      description:
        'Run Auto-Dream 2.1: optional 4-gate eligibility (minHours=24, scanThrottle=10m, minChanged=5/pendingDaily=3, dead-PID-safe lock with rollback), O(Delta) FTS5 incremental duplicate/orphan detection, natural forgetting archival to 90-Archive/, and a hard-quota L2 deltaBrief (needsSemanticLlm + bounded workItems). Supports targeting a specific workspace vault via `vault`.',
      inputSchema: {
        apply_safe: z.boolean().optional().describe('Perform non-destructive auto-forgetting archival, index/MEMORY.md rebuild & Git snapshot'),
        auto_forget: z.boolean().optional().describe('When apply_safe=true, auto-archive expired daily logs and dormant isolated notes (default true)'),
        respect_gate: z.boolean().optional().describe('Enforce 4-gate eligibility & .dream.lock (use true for background Auto-Dream)'),
        clear_pending: z.boolean().optional().describe('Clear Tier 2 .obsidiary/dream-pending.json after delegated L2 consolidation finishes'),
        scope: z.enum(['incremental', 'full']).optional().describe('incremental (dirty notes since last_dream_at) or full'),
        min_hours: z.number().min(0).max(720).optional().describe('Time gate hours since last Dream (default 24)'),
        min_changed: z.number().int().min(0).max(500).optional().describe('Signal gate changed notes threshold (default 5)'),
        max_items_per_category: z.number().int().min(1).max(20).optional().describe('Hard quota per L2 work category in deltaBrief (default 5)'),
        stale_days: z.number().int().min(1).max(365).optional().describe('Days threshold for staleness audit (default 30)'),
        daily_expire_days: z.number().int().min(1).max(365).optional().describe('Days before daily inbox logs auto-archive during Dream (default 14)'),
        dormant_expire_days: z.number().int().min(7).max(730).optional().describe('Days before isolated low-access non-core notes auto-archive during Dream (default 90)'),
        vault: vaultScopeSchema.vault,
        cwd: vaultScopeSchema.cwd,
        cross_workspace: vaultScopeSchema.cross_workspace,
      },
    },
    async ({
      apply_safe,
      auto_forget,
      respect_gate,
      clear_pending,
      scope,
      min_hours,
      min_changed,
      max_items_per_category,
      stale_days,
      daily_expire_days,
      dormant_expire_days,
      vault,
      cwd,
      cross_workspace,
    }) => {
      uiRelay?.touch();
      const access = router.resolveAccess({
        vault,
        cwd,
        crossWorkspace: cross_workspace,
        operation: apply_safe ? 'write' : 'read',
      });
      const result = access.service.dream({
        applySafe: apply_safe,
        autoForget: auto_forget,
        respectGate: respect_gate,
        clearPending: clear_pending,
        scope,
        minHours: min_hours,
        minChangedNotes: min_changed,
        maxItemsPerCategory: max_items_per_category,
        staleDaysThreshold: stale_days,
        dailyExpireDays: daily_expire_days,
        dormantExpireDays: dormant_expire_days,
      });
      return jsonText({ vault: access.vaultSlug, ...result });
    },
  );

  server.registerTool(
    'memory_reindex',
    {
      title: 'Rebuild Local SQLite Index & Hot Memory',
      description:
        'Force-rebuild the derived SQLite FTS5 + knowledge graph index and MEMORY.md from the Markdown files on disk (global or a specific workspace vault).',
      inputSchema: {
        force: z.boolean().optional().describe('Full rebuild (default true)'),
        vault: vaultScopeSchema.vault,
        cwd: vaultScopeSchema.cwd,
        cross_workspace: vaultScopeSchema.cross_workspace,
      },
    },
    async ({ force, vault, cwd, cross_workspace }) => {
      uiRelay?.touch();
      const access = router.resolveAccess({
        vault,
        cwd,
        crossWorkspace: cross_workspace,
        operation: 'write',
      });
      const sync = access.service.ensureSynced(force ?? true);
      const embeddings = access.service.embeddingProvider.isAvailable()
        ? await access.service.syncEmbeddings({ force: false })
        : undefined;
      const hotMd = access.service.refreshHotIndex();
      return jsonText({
        vault: access.vaultSlug,
        sync,
        ...(embeddings ? { embeddings } : {}),
        hotIndexBytes: Buffer.byteLength(hotMd, 'utf8'),
      });
    },
  );

  server.registerTool(
    'memory_vault_list',
    {
      title: 'List Registered Workspace Vaults (Explicit User Request Only)',
      description:
        'List visible workspace-bound local Obsidiary vaults (slug, workspacePath, engineMode, strictLock, note counts). Vaults with strictLock=true are hidden when called from outside their bound workspace. STRICT PRIVACY RULE: ONLY call this when the user explicitly asks to inspect workspace vaults or explicitly requests consulting another workspace vault from outside that workspace. NEVER call proactively in unrelated conversations.',
      inputSchema: {
        cwd: vaultScopeSchema.cwd,
      },
    },
    async ({ cwd }) => {
      uiRelay?.touch();
      service.reloadConfigIfChanged();
      const allVaults = inspectWorkspaceVaultSummaries(service.config);
      const serverCwdBinding = findWorkspaceVaultByCwd(process.cwd(), allVaults);
      const explicitCwd = cwd?.trim() ? cwd.trim() : undefined;
      const explicitCwdBinding = explicitCwd
        ? findWorkspaceVaultByCwd(explicitCwd, allVaults)
        : undefined;
      const effectiveCwdBinding = explicitCwd ? explicitCwdBinding : serverCwdBinding;
      const visibleVaults = allVaults.filter((v) => {
        if (!v.strictLock) return true;
        if (serverCwdBinding && serverCwdBinding.slug !== v.slug) {
          return false;
        }
        return Boolean(effectiveCwdBinding && effectiveCwdBinding.slug === v.slug);
      });
      return jsonText({
        globalVaultPath: toForwardSlash(service.config.vaultPath),
        count: visibleVaults.length,
        workspaceVaults: visibleVaults,
      });
    },
  );

  server.registerTool(
    'memory_vault_create',
    {
      title: 'Create Dedicated Workspace Memory Vault (User-Initiated Only)',
      description:
        'Create and bind a dedicated isolated Obsidian memory vault for a specific workspace (strictly 1 vault per workspace) and automatically register it in Obsidian vault switcher. Call ONLY when the user clearly expresses intent to create a local/private memory vault for a workspace (any natural phrasing). If the workspace already has a bound vault, returns alreadyExists=true so you MUST remind the user without creating a duplicate. Whenever the user did not explicitly specify vault_path, engine_mode (default "inherit" reusing global Auto-Dream & embeddings vs "local-only" zero-cloud-egress or "host-tier2"), or strict_lock (default false vs true), clearly explain the defaults to the user before or when confirming creation.',
      inputSchema: {
        workspace_path: z
          .string()
          .min(1)
          .describe('Absolute path of the workspace directory to bind (1 vault per workspace max)'),
        slug: z
          .string()
          .optional()
          .describe('Optional short vault slug (defaults to sanitized workspace folder name)'),
        vault_path: z
          .string()
          .optional()
          .describe('Optional custom physical directory path (defaults to ~/.obsidiary/vaults/<slug>)'),
        engine_mode: z
          .enum(WORKSPACE_VAULT_ENGINE_MODES)
          .optional()
          .describe('Quick preset: inherit (default, reuse global embeddings & Dream), host-tier2 (local retrieval + host Tier 2 subagent Dream), or local-only (strict zero-cloud-egress)'),
        dream_mode: z
          .enum(WORKSPACE_VAULT_DREAM_MODES)
          .optional()
          .describe('Optional independent Auto-Dream policy: inherit (default, reuse global Tier 1/2/3) | host-tier2 (host subagent Tier 2) | local-only (L1/localhost only)'),
        embedding_mode: z
          .enum(WORKSPACE_VAULT_EMBEDDING_MODES)
          .optional()
          .describe('Optional independent V2 embedding policy: inherit (default, reuse global embeddings) | local-only (localhost only) | off (disable vectors)'),
        strict_lock: z
          .boolean()
          .optional()
          .describe('false (default: hidden by default, unlockable only when user explicitly asks cross-workspace) or true (strictly locked to inside this workspace)'),
      },
    },
    async (args) => {
      uiRelay?.touch();
      service.reloadConfigIfChanged();
      const res = createWorkspaceVault({
        workspacePath: args.workspace_path,
        slug: args.slug,
        vaultPath: args.vault_path,
        engineMode: args.engine_mode,
        dreamMode: args.dream_mode,
        embeddingMode: args.embedding_mode,
        strictLock: args.strict_lock,
        globalConfig: service.config,
      });
      return jsonText(res);
    },
  );

  server.registerResource(
    'obsidiary_control_plane_ui',
    CONTROL_PLANE_UI_URI,
    {
      title: 'Obsidiary Control Plane',
      description:
        'Interactive control plane for managing API keys, Auto-Dream 2.1 routing, V2 Embeddings, Recall Lab, and Vault archive/snapshot recovery.',
      mimeType: MCP_APP_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
          preferredDisplayMode: 'fullscreen',
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: CONTROL_PLANE_UI_URI,
          mimeType: MCP_APP_MIME_TYPE,
          text: loadDashboardHtml({ projectRoot, appToken: mcpAppToken }),
          _meta: {
            ui: {
              prefersBorder: false,
              preferredDisplayMode: 'fullscreen',
            },
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'obsidiary',
    {
      title: 'Obsidiary 控制面板',
      description:
        '一键打开 Obsidiary 记忆控制面板（查看健康状态、配置模型/API Key、检索实验室、管理多端与专属库或回滚快照）。',
    },
    async () => ({
      description: '打开 Obsidiary 记忆控制面板',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: '请立即调用 Obsidiary 的 `memory_console` 工具打开控制面板，并在回复中附上返回的本地 Web UI 链接（例如 `http://127.0.0.1:4319`）；如果当前客户端不支持内联或侧边栏交互面板，请传入 `open_browser: true` 直接在默认浏览器打开。',
          },
        },
      ],
    }),
  );

  server.registerTool(
    'memory_console',
    {
      title: 'Obsidiary',
      description:
        'Open the Obsidiary Control Plane UI (embedded MCP App in Antigravity and Claude Desktop, native left-sidebar panel in DSH Web, or local http://127.0.0.1:4319 Web UI in Claude Code and Codex) to inspect doctor health checks, manage Auto-Dream 2.1 and V2 Embedding models/API keys, simulate hybrid recall, manage connected clients/workspace vaults, and restore archived or snapshot notes.',
      inputSchema: {
        tab: z
          .enum(['overview', 'graph', 'models', 'recall', 'archive'])
          .optional()
          .describe('Optional initial console tab (overview, graph, models, recall, or archive)'),
        open_browser: z
          .boolean()
          .optional()
          .describe('Optional: set true to open the local loopback Control Plane Web UI directly in the default browser'),
      },
      _meta: {
        ui: {
          resourceUri: CONTROL_PLANE_UI_URI,
        },
        'ui/resourceUri': CONTROL_PLANE_UI_URI,
        'openai/ui': {
          entrypoints: [{ type: 'global' }],
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'global', title: 'Obsidiary' },
            { type: 'aux_pane', title: 'Obsidiary' },
          ],
        },
      },
    },
    async ({ tab, open_browser }) => {
      const [state, relayState] = await Promise.all([
        handleControlPlaneAction(
          { service, router, surface: 'mcp-app' },
          'get_dashboard_state',
        ) as Promise<Record<string, unknown>>,
        uiRelay
          ? uiRelay.ensureRunning({ forceProbe: true, allowEphemeralFallback: true })
          : Promise.resolve({ url: undefined, owned: false, tookOver: false }),
      ]);
      const doctor = state.doctor as { ok?: boolean; checks?: { ok: boolean }[] } | undefined;
      const okCount = doctor?.checks?.filter((c) => c.ok).length ?? 0;
      const totalCount = doctor?.checks?.length ?? 0;

      const baseUrl = relayState.url;
      const webUrl = baseUrl ? (tab ? `${baseUrl}/?tab=${tab}` : baseUrl) : undefined;
      let browserOpened = false;
      if (open_browser && webUrl && process.env.OBSIDIARY_DISABLE_BROWSER_OPEN !== '1') {
        browserOpened = openBrowser(webUrl);
      }

      const lines = [
        `Obsidiary Control Plane ready (Doctor ${okCount}/${totalCount} OK).`,
      ];
      if (webUrl) {
        lines.push(
          `Web UI: ${webUrl}${browserOpened ? ' (已自动在默认浏览器打开)' : ''}`,
        );
      } else {
        lines.push('Tip: run `obsidiary ui` to launch the standalone local Web Control Plane.');
      }

      return {
        content: [
          {
            type: 'text' as const,
            text: lines.join('\n'),
          },
        ],
        structuredContent: {
          ...state,
          ...(webUrl ? { webUrl } : {}),
          ...(tab ? { initialTab: tab } : {}),
          browserOpened,
        },
      };
    },
  );

  server.registerTool(
    'obsidiary_app_action',
    {
      title: 'Obsidiary Control Plane Internal Action',
      description: 'App-only dispatcher invoked exclusively by the Obsidiary Control Plane MCP App UI.',
      inputSchema: {
        action: z.enum(CONTROL_PLANE_ACTIONS),
        params: z.looseObject({}).optional(),
        appToken: z.string().optional(),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async ({ action, params, appToken }) => {
      if (!timingSafeTokenEquals(appToken, mcpAppToken)) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: '[FORBIDDEN] obsidiary_app_action requires a valid per-session appToken from ui://obsidiary/control-plane.html.',
            },
          ],
        };
      }
      const data = await handleControlPlaneAction(
        {
          service,
          router,
          surface: 'mcp-app',
          ensureWebUiUrl: uiRelay
            ? async () =>
                (await uiRelay.ensureRunning({ forceProbe: true, allowEphemeralFallback: true }))
                  .url
            : undefined,
          openBrowser,
        },
        action,
        params,
      );
      const structured =
        data && typeof data === 'object' && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : { value: data };
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(structured) }],
        structuredContent: structured,
      };
    },
  );

  return server;
}

export async function tryStartEmbeddedUiServer(
  service: ObsidiaryService,
  options?: { router?: WorkspaceVaultRouter; port?: number; projectRoot?: string },
): Promise<RunningLocalUiServer | undefined> {
  if (process.env.OBSIDIARY_DISABLE_AUTO_UI === '1') {
    return undefined;
  }
  const port = resolveConfiguredUiPort(options?.port);
  try {
    return await startLocalUiServer({
      service,
      router: options?.router,
      port,
      projectRoot: options?.projectRoot,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EADDRINUSE') {
      process.stderr.write(`[obsidiary-mcp] embedded web ui skipped: ${String(err)}\n`);
    }
    return undefined;
  }
}

export async function runStdioMcpServer(): Promise<void> {
  const config = resolveConfig();
  const service = new ObsidiaryService(config);
  // Best-effort initial sync without touching stdout
  try {
    service.ensureSynced(false);
  } catch (err) {
    process.stderr.write(`[obsidiary-mcp] initial sync warning: ${String(err)}\n`);
  }

  const router = new WorkspaceVaultRouter(service);
  const uiRelay = createEmbeddedUiRelay(service, { router });
  const idleDream = createMcpIdleDreamScheduler({ service, router });
  const server = createObsidiaryMcpServer(service, { uiRelay, idleDream, router });
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = (exitProcess: boolean) => {
    if (shuttingDown) return;
    shuttingDown = true;
    idleDream.close();
    void uiRelay
      .close()
      .catch(() => undefined)
      .then(() => router.closeAsync(true))
      .finally(() => {
        if (exitProcess) {
          process.exit(0);
        }
      });
  };

  await server.connect(transport);

  // Best-effort host local Web UI on 127.0.0.1:4319 after MCP handshake (zero startup delay, EADDRINUSE silently skipped,
  // and later clients automatically relay/take over the port when the original holder exits).
  void uiRelay.ensureRunning({ forceProbe: true }).catch(() => undefined);

  // Universal 7/7 client idle Auto-Dream baseline: gentle 15s post-handshake check on global vault
  idleDream.scheduleBootCheck();

  const prevOnClose = transport.onclose;
  transport.onclose = () => {
    prevOnClose?.();
    shutdown(false);
  };
  process.stdin.once('end', () => shutdown(false));
  process.on('SIGINT', () => shutdown(true));
  process.on('SIGTERM', () => shutdown(true));
}
