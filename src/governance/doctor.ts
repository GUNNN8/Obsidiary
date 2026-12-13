import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inspectConnectedAgentsHealth,
  resolveDefaultConnectEnv,
} from '../adapters/connect.js';
import {
  getUserConfigPath,
  resolveConfig,
  resolveEffectiveConfigForVaultPath,
  resolveWorkspaceVaultConfig,
  toForwardSlash,
  type ObsidiaryConfig,
} from '../config.js';
import { getEmbeddingCoverageStats, HttpEmbeddingProvider } from '../index/embeddings.js';
import type { DreamPendingPayload, DreamReport } from '../types.js';
import { readDreamPending } from './dream-gate.js';
import { resolveDreamTier, type ResolvedDreamTier } from './dream-llm.js';
import { resolveDreamWorkerScriptPath } from './dream-worker.js';
import { ObsidiaryService } from './service.js';
import { findWorkspaceVaultByRef, inspectWorkspaceVaultSummaries } from './workspace-vaults.js';

export interface DoctorCheckItem {
  id: string;
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  vaultPath: string;
  configPath: string;
  checks: DoctorCheckItem[];
  stats?: DreamReport['stats'];
  embeddingCoverage?: {
    eligibleNotes: number;
    embeddedNotes: number;
    upToDateNotes: number;
    dims?: number;
  };
  dreamTier: ResolvedDreamTier;
  pendingDream: DreamPendingPayload | null;
}

export function isSupportedNodeVersion(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 22 || (major === 22 && minor >= 13);
}

export function getObsidiaryProjectRoot(): string {
  const thisFile = fileURLToPath(import.meta.url);
  let dir = path.dirname(thisFile);
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(path.dirname(thisFile), '..', '..');
}

export async function runDoctorReport(options?: {
  config?: ObsidiaryConfig;
  vaultOverride?: string;
  projectRoot?: string;
  service?: ObsidiaryService;
}): Promise<DoctorReport> {
  let resolvedConfig = options?.config ?? options?.service?.config;
  if (!resolvedConfig) {
    if (options?.vaultOverride?.trim()) {
      const trimmed = options.vaultOverride.trim();
      const bound = trimmed.startsWith('@') ? findWorkspaceVaultByRef(trimmed) : undefined;
      resolvedConfig = bound
        ? resolveWorkspaceVaultConfig(bound)
        : resolveEffectiveConfigForVaultPath(trimmed);
    } else {
      resolvedConfig = resolveEffectiveConfigForVaultPath(resolveConfig().vaultPath);
    }
  }
  const config = resolvedConfig;
  const projectRoot = options?.projectRoot ?? getObsidiaryProjectRoot();
  const env = resolveDefaultConnectEnv(projectRoot);
  const checks: DoctorCheckItem[] = [];

  const vaultExists = fs.existsSync(config.vaultPath);
  const vaultInitialized = vaultExists && fs.existsSync(path.join(config.vaultPath, 'MEMORY.md'));
  const hasGitDir = vaultExists && fs.existsSync(path.join(config.vaultPath, '.git'));
  checks.push({
    id: 'vault',
    name: 'Obsidian Vault',
    ok: vaultInitialized,
    detail: vaultInitialized
      ? `${toForwardSlash(config.vaultPath)} (graph.json: ${fs.existsSync(path.join(config.vaultPath, '.obsidian/graph.json')) ? 'yes' : 'no'}, git: ${hasGitDir ? 'yes (optional)' : 'no (cloud-safe)'})`
      : `Not initialized at ${toForwardSlash(config.vaultPath)} (run: obsidiary init)`,
  });

  let embCoverage:
    | { eligibleNotes: number; embeddedNotes: number; upToDateNotes: number; dims?: number }
    | undefined;
  let embProvider: HttpEmbeddingProvider | undefined;
  let stats: DreamReport['stats'] | undefined;
  let historySummaryDetail = '';

  if (vaultInitialized) {
    const ownedService = !options?.service;
    let svc: ObsidiaryService | undefined;
    try {
      svc =
        options?.service ??
        new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
      const sync = svc.ensureSynced(false);
      const report = svc.dream({ applySafe: false });
      stats = report.stats;
      checks.push({
        id: 'sqlite',
        name: 'SQLite FTS5 & Graph Index',
        ok: true,
        detail: `${report.stats.totalNotes} notes (${report.stats.activeNotes} active, ${report.stats.privateNotes} private), ${report.stats.totalEdges} edges, sync ${sync.durationMs}ms`,
      });
      if (config.history.backend === 'sqlite' || config.history.backend === 'both') {
        const hStats = svc.getHistoryStats();
        const kb = (hStats.compressedBytes / 1024).toFixed(1);
        historySummaryDetail = `${config.history.backend} @ ${hStats.historyPath} (${hStats.revisionCount} revisions, ${kb} KB compressed | cap ${config.history.maxRevisionsPerNote}/note · ${config.history.retentionDays}d)`;
      } else {
        historySummaryDetail = `${config.history.backend} (${config.history.backend === 'git' ? (hasGitDir ? 'Vault .git active' : 'no .git found in vault') : 'disabled'})`;
      }
      if (svc.embeddingProvider instanceof HttpEmbeddingProvider) {
        embProvider = svc.embeddingProvider;
        embCoverage = getEmbeddingCoverageStats(svc.database, embProvider.id);
      }
    } catch (err) {
      checks.push({
        id: 'sqlite',
        name: 'SQLite FTS5 & Graph Index',
        ok: false,
        detail: `SQLite index/history error: ${err instanceof Error ? err.message : String(err)} (try: obsidiary reindex --force)`,
      });
    } finally {
      if (ownedService && svc) {
        try {
          svc.close();
        } catch {
          // ignore close error
        }
      }
    }
  }

  if (historySummaryDetail) {
    checks.push({
      id: 'history',
      name: 'Snapshot History',
      ok: config.history.backend !== 'git' || hasGitDir,
      detail: historySummaryDetail,
    });
  }

  if (embProvider) {
    const probe = await embProvider.probe(1500);
    const covStr = embCoverage
      ? ` | vectors: ${embCoverage.upToDateNotes}/${embCoverage.eligibleNotes}${embCoverage.dims ? ` (${embCoverage.dims}d)` : ''}`
      : '';
    checks.push({
      id: 'embeddings',
      name: 'V2 Semantic Embeddings',
      ok: probe.reachable && probe.modelInstalled !== false,
      detail: `${probe.detail}${covStr}`,
    });
  } else if (config.embedding.enabled && config.embedding.provider !== 'none') {
    const missingEnv = config.embedding.apiKeyEnv?.trim();
    checks.push({
      id: 'embeddings',
      name: 'V2 Semantic Embeddings',
      ok: false,
      detail: `Configured (${config.embedding.provider}:${config.embedding.model} @ ${config.embedding.baseUrl}) but credentials/endpoint unavailable${missingEnv ? ` (env ${missingEnv} is empty or unset)` : ''}`,
    });
  } else {
    checks.push({
      id: 'embeddings',
      name: 'V2 Semantic Embeddings',
      ok: true,
      detail:
        'Disabled (lexical BM25 + Trigram + PPR active; configure Ollama or OpenAI embeddings to enable)',
    });
  }

  const distMcpOk = fs.existsSync(env.mcpEntryJs);
  const distHookOk = fs.existsSync(env.hookEntryJs);
  const distPreInvokeOk = Boolean(env.preInvokeHookEntryJs && fs.existsSync(env.preInvokeHookEntryJs));
  const distStopOk = Boolean(env.stopHookEntryJs && fs.existsSync(env.stopHookEntryJs));
  const distClaudeHookOk = Boolean(env.claudeHookEntryJs && fs.existsSync(env.claudeHookEntryJs));
  const distCodexHookOk = Boolean(env.codexHookEntryJs && fs.existsSync(env.codexHookEntryJs));
  const distDshPluginOk = fs.existsSync(path.resolve(projectRoot, 'dist', 'dsh-plugin.js'));
  const distWorkerOk =
    fs.existsSync(path.resolve(projectRoot, 'dist', 'dream-worker.js')) ||
    fs.existsSync(resolveDreamWorkerScriptPath());
  const distUiOk = fs.existsSync(path.resolve(projectRoot, 'dist', 'ui', 'dashboard.html'));
  checks.push({
    id: 'binaries',
    name: 'Compiled Binaries',
    ok:
      distMcpOk &&
      distHookOk &&
      distPreInvokeOk &&
      distStopOk &&
      distClaudeHookOk &&
      distCodexHookOk &&
      distDshPluginOk &&
      distWorkerOk &&
      distUiOk,
    detail: `mcp.js: ${distMcpOk ? 'ready' : 'missing'}, session-start: ${distHookOk ? 'ready' : 'missing'}, pre-invocation: ${distPreInvokeOk ? 'ready' : 'missing'}, stop: ${distStopOk ? 'ready' : 'missing'}, claude-hook: ${distClaudeHookOk ? 'ready' : 'missing'}, codex-hook: ${distCodexHookOk ? 'ready' : 'missing'}, dsh-plugin: ${distDshPluginOk ? 'ready' : 'missing'}, dream-worker: ${distWorkerOk ? 'ready' : 'missing'}, dashboard-ui: ${distUiOk ? 'ready' : 'missing'}`,
  });

  const dreamTier = resolveDreamTier(config);
  const pendingDream = vaultInitialized ? readDreamPending(config.vaultPath) : null;
  const dreamLlmConfiguredMissingCreds =
    Boolean(config.dream.llm?.baseUrl && config.dream.llm?.model) &&
    dreamTier.tier !== 'tier1_openai_api';
  checks.push({
    id: 'dream',
    name: 'Auto-Dream 2.1 Router',
    ok: !dreamLlmConfiguredMissingCreds,
    detail: `${dreamTier.summary}${dreamLlmConfiguredMissingCreds ? ` | WARN: configured Tier 1 LLM (${config.dream.llm?.model}) missing API key` : ''} | quiescence=${config.dream.quiescenceSeconds}s${pendingDream ? ` | pending L2: ${pendingDream.workItemsCount} item(s)` : ' | pending L2: 0'}`,
  });

  const agentHealth = inspectConnectedAgentsHealth(config, env);
  const connected = agentHealth.filter((a) => a.installed);
  const available = agentHealth.filter((a) => a.detected && !a.installed);
  const brokenConnected = connected.filter((a) => !a.ok);
  const ecosystemOk =
    brokenConnected.length === 0 && (connected.length > 0 || available.length === 0);

  const connectedSummary = connected
    .map((a) => `${a.label} [${a.ok ? a.detail : `WARN: ${a.detail}`}]`)
    .join('; ');
  checks.push({
    id: 'agents',
    name: 'AI Agent Ecosystem',
    ok: ecosystemOk,
    detail:
      connected.length > 0
        ? `Connected (${connected.length}): ${connectedSummary}${available.length > 0 ? ` | also detected: ${available.map((a) => a.label).join(', ')}` : ''}`
        : available.length > 0
          ? `0 connected (${available.length} detected: ${available.map((a) => a.label).join(', ')} — run: obsidiary connect --auto)`
          : 'No local AI clients detected yet (run: obsidiary connect --scan)',
  });

  const wsVaults = inspectWorkspaceVaultSummaries(config);
  if (wsVaults.length > 0) {
    const brokenWs = wsVaults.filter((v) => !v.initialized);
    const summaryStr = wsVaults
      .map(
        (v) =>
          `@${v.slug}[dream:${v.dreamMode},embed:${v.embeddingMode}${v.strictLock ? ',locked' : ''}:${v.activeNotes}n]`,
      )
      .join(', ');
    checks.push({
      id: 'workspace_vaults',
      name: 'Workspace Vaults',
      ok: brokenWs.length === 0,
      detail: `${wsVaults.length} bound (${summaryStr})`,
    });
  }

  const nodeOk = isSupportedNodeVersion(process.versions.node);
  checks.push({
    id: 'node',
    name: 'Node Runtime',
    ok: nodeOk,
    detail: nodeOk
      ? `Node v${process.versions.node} on ${os.platform()} ${os.arch()}`
      : `Node v${process.versions.node} is below minimum >=22.13.0 on ${os.platform()} ${os.arch()}`,
  });

  return {
    ok: checks.every((c) => c.ok),
    vaultPath: toForwardSlash(config.vaultPath),
    configPath: toForwardSlash(getUserConfigPath()),
    checks,
    ...(stats ? { stats } : {}),
    ...(embCoverage ? { embeddingCoverage: embCoverage } : {}),
    dreamTier,
    pendingDream,
  };
}
