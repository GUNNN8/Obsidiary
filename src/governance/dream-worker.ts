import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  formatLocalIsoTimestamp,
  resolveConfig,
  resolveWorkspaceVaultConfig,
  type ObsidiaryConfig,
} from '../config.js';
import type { DreamConfig, DreamLlmEndpointConfig, DreamL2ActionLog, DreamWorkerResult, EmbeddingConfig } from '../types.js';
import { tryGitSnapshot } from '../vault/store.js';
import {
  acquireDreamLock,
  acquireDreamSpawnLock,
  checkWriteQuiescence,
  clearDreamPending,
  clearDreamSpawnLock,
  getDreamWorkerLogPath,
  setMetaValue,
  writeDreamPending,
} from './dream-gate.js';
import { resolveDreamTier, runDreamL2WithOpenAiApi } from './dream-llm.js';
import { ObsidiaryService } from './service.js';
import { findWorkspaceVaultByVaultPath } from './workspace-vaults.js';

const MAX_LOG_LINES = 200;
const PENDING_TTL_MS = 48 * 60 * 60 * 1000;

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function appendDreamWorkerLog(vaultPath: string, result: DreamWorkerResult): void {
  const logPath = getDreamWorkerLogPath(vaultPath);
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const compact = {
      ranAt: result.ranAt,
      trigger: result.trigger,
      tier: result.tier,
      skipped: result.skipped,
      ...(result.skipReason ? { skipReason: result.skipReason } : {}),
      waitedQuiescenceMs: result.waitedQuiescenceMs,
      l1Dirty: result.l1Report?.deltaBrief?.dirtyNotesScanned ?? 0,
      l1Forgot: result.l1Report?.forgettingApplied.length ?? 0,
      l2Applied: result.l2Actions.filter((a) => a.outcome === 'applied').length,
      l2Errors: result.l2Actions.filter((a) => a.outcome === 'error').length,
      ...(result.pendingWritten ? { pendingWritten: true } : {}),
      durationMs: result.durationMs,
    };
    const existingLines = fs.existsSync(logPath)
      ? fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean)
      : [];
    existingLines.push(JSON.stringify(compact));
    const bounded = existingLines.slice(-MAX_LOG_LINES);
    fs.writeFileSync(logPath, `${bounded.join('\n')}\n`, 'utf8');
  } catch {
    // Audit logging must never fail worker execution
  }
}

export function resolveDreamWorkerScriptPath(): string {
  const thisFile = fileURLToPath(import.meta.url);
  // dist/governance/dream-worker.js -> dist/dream-worker.js
  return path.resolve(path.dirname(thisFile), '..', 'dream-worker.js');
}

export type DreamWorkerTrigger = 'stop' | 'session_start' | 'mcp_idle' | 'dsh_turn_stop';

export function spawnDetachedDreamWorkerDetailed(params: {
  vaultPath: string;
  trigger: DreamWorkerTrigger;
  workerScriptPath?: string;
}): { spawned: boolean; reason: string } {
  if (process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM === '1') {
    return { spawned: false, reason: 'disabled_by_env' };
  }
  const scriptPath = params.workerScriptPath ?? resolveDreamWorkerScriptPath();
  if (!fs.existsSync(scriptPath)) {
    return { spawned: false, reason: 'worker_script_missing' };
  }
  const spawnLock = acquireDreamSpawnLock(params.vaultPath);
  if (!spawnLock) {
    return { spawned: false, reason: 'lock_busy' };
  }
  try {
    const child = spawn(
      process.execPath,
      [scriptPath, '--vault', params.vaultPath, '--trigger', params.trigger],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          OBSIDIARY_VAULT_PATH: params.vaultPath,
        },
      },
    );
    child.on('error', () => {
      spawnLock.release();
    });
    if (typeof child.pid === 'number' && child.pid > 0) {
      spawnLock.updateChildPid(child.pid);
    }
    child.unref();
    return { spawned: true, reason: 'spawned' };
  } catch {
    spawnLock.release();
    return { spawned: false, reason: 'spawn_error' };
  }
}

export function spawnDetachedDreamWorker(params: {
  vaultPath: string;
  trigger: DreamWorkerTrigger;
  workerScriptPath?: string;
}): boolean {
  return spawnDetachedDreamWorkerDetailed(params).spawned;
}

export async function runDreamWorker(options?: {
  vaultPath?: string;
  trigger?: string;
  force?: boolean;
  skipQuiescence?: boolean;
  nowMs?: number;
  configOverrides?: Partial<Pick<ObsidiaryConfig, 'vaultPath' | 'gitAutoSnapshot' | 'syncDshAgentsMd'>> & {
    dream?: DreamConfig;
    embedding?: EmbeddingConfig;
  };
}): Promise<DreamWorkerResult> {
  const startedAt = Date.now();
  const trigger = options?.trigger ?? 'manual';
  const baseConfig = resolveConfig({
    ...(options?.vaultPath ? { vaultPath: options.vaultPath } : {}),
    ...(options?.configOverrides ?? {}),
  });
  const matchedWsVault = findWorkspaceVaultByVaultPath(baseConfig.vaultPath);
  const config = matchedWsVault
    ? resolveWorkspaceVaultConfig(matchedWsVault, baseConfig)
    : baseConfig;
  const resolvedTier = resolveDreamTier(config);
  const ranAt = formatLocalIsoTimestamp(new Date(options?.nowMs ?? Date.now()));

  if (!fs.existsSync(config.vaultPath)) {
    clearDreamSpawnLock(config.vaultPath, { onlyIfPid: process.pid });
    return {
      ranAt,
      trigger,
      tier: resolvedTier.tier,
      skipped: true,
      skipReason: 'vault_not_found',
      waitedQuiescenceMs: 0,
      l2Actions: [],
      durationMs: Date.now() - startedAt,
    };
  }

  if (!options?.force && !config.dream.enabled) {
    clearDreamSpawnLock(config.vaultPath, { onlyIfPid: process.pid });
    return {
      ranAt,
      trigger,
      tier: resolvedTier.tier,
      skipped: true,
      skipReason: 'dream_disabled',
      waitedQuiescenceMs: 0,
      l2Actions: [],
      durationMs: Date.now() - startedAt,
    };
  }

  const service = new ObsidiaryService(config, undefined, { asyncGit: false });
  const l2Actions: DreamL2ActionLog[] = [];
  let pendingWritten = false;
  let shouldRollbackWatermark = false;
  let waitedQuiescenceMs = 0;

  // Acquire a SINGLE .dream.lock BEFORE quiescence sleep and hold it across both L1 and L2
  // so concurrent hooks cannot spawn a storm of workers during the 45s quiescence window.
  const workerLock = acquireDreamLock(config.vaultPath, service.database, { nowMs: options?.nowMs });
  if (!workerLock) {
    service.close();
    const res: DreamWorkerResult = {
      ranAt,
      trigger,
      tier: resolvedTier.tier,
      skipped: true,
      skipReason: 'lock_busy: another Dream worker is already running',
      waitedQuiescenceMs: 0,
      l2Actions: [],
      durationMs: Date.now() - startedAt,
    };
    appendDreamWorkerLog(config.vaultPath, res);
    return res;
  }

  // .dream.lock is now exclusively held; hand off from .dream-spawn.lock cleanly
  clearDreamSpawnLock(config.vaultPath);

  try {
    // Wait out write quiescence cooldown asynchronously in background so cloud sync & burst writes finish cleanly
    const quiescenceSeconds = options?.skipQuiescence ? 0 : config.dream.quiescenceSeconds;
    if (quiescenceSeconds > 0 && options?.nowMs === undefined) {
      const q1 = checkWriteQuiescence(config.vaultPath, quiescenceSeconds);
      if (!q1.quiet && q1.remainingMs > 0) {
        const waitMs = Math.min(q1.remainingMs + 250, quiescenceSeconds * 1000 + 500);
        await sleepAsync(waitMs);
        waitedQuiescenceMs = waitMs;
        const q2 = checkWriteQuiescence(config.vaultPath, quiescenceSeconds);
        if (!q2.quiet) {
          const res: DreamWorkerResult = {
            ranAt,
            trigger,
            tier: resolvedTier.tier,
            skipped: true,
            skipReason: `write_quiescence: vault still active (${q2.secondsSinceLastWrite ?? 0}s ago)`,
            waitedQuiescenceMs,
            l2Actions: [],
            durationMs: Date.now() - startedAt,
          };
          appendDreamWorkerLog(config.vaultPath, res);
          return res;
        }
      }
    }

    // Phase L1: deterministic mechanical cleanup, natural forgetting archival, FTS5 O(Delta) scan & bounded deltaBrief
    const l1Report = service.dream({
      respectGate: !options?.force,
      externalLockHeld: true,
      applySafe: true,
      autoForget: true,
      scope: 'incremental',
      minHours: config.dream.minHours,
      scanThrottleMinutes: config.dream.scanThrottleMinutes,
      minChangedNotes: config.dream.minChangedNotes,
      minPendingDaily: config.dream.minPendingDaily,
      quiescenceSeconds: options?.skipQuiescence ? 0 : (options?.nowMs !== undefined ? quiescenceSeconds : 0),
      maxItemsPerCategory: config.dream.maxItemsPerCategory,
      nowMs: options?.nowMs,
    });

    if (l1Report.skipped) {
      const res: DreamWorkerResult = {
        ranAt,
        trigger,
        tier: resolvedTier.tier,
        skipped: true,
        skipReason: `${l1Report.gate?.blockedBy ?? 'gated'}: ${l1Report.gate?.reason ?? ''}`,
        waitedQuiescenceMs,
        l1Report,
        l2Actions,
        durationMs: Date.now() - startedAt,
      };
      appendDreamWorkerLog(config.vaultPath, res);
      return res;
    }

    const brief = l1Report.deltaBrief;
    const llmActionableItems = (brief?.workItems ?? []).filter((w) => w.kind !== 'verify_stale');
    if (brief?.needsSemanticLlm && llmActionableItems.length > 0) {
      if (resolvedTier.tier === 'tier1_openai_api') {
        const actionableBrief = { ...brief, workItems: llmActionableItems };
        const actions = await runDreamL2WithOpenAiApi(service, actionableBrief, resolvedTier, l1Report);
        l2Actions.push(...actions);
        const appliedCount = actions.filter((a) => a.outcome === 'applied').length;
        const errorCount = actions.filter((a) => a.outcome === 'error').length;
        const allAttemptedFailed = appliedCount === 0 && errorCount > 0 && !pendingWritten;

        if (allAttemptedFailed) {
          // Transient API outage (e.g. 429/503): preserve dream-pending.json and roll back last_dream_at
          shouldRollbackWatermark = true;
        } else {
          // Advance watermark AFTER L2 writes so Dream's own edits never self-trigger the next cycle
          const postL2Iso = formatLocalIsoTimestamp(new Date((options?.nowMs ?? Date.now()) + 1000));
          setMetaValue(service.database, 'last_dream_at', postL2Iso);
          service.refreshHotIndex({ forceWrite: true });
          if (appliedCount > 0) {
            tryGitSnapshot(
              config,
              `dream(l2): consolidated ${appliedCount} item(s)`,
            );
          }
          clearDreamPending(config.vaultPath);
        }
      } else if (resolvedTier.tier === 'tier2_host_subagent') {
        const baseNow = options?.nowMs ?? Date.now();
        writeDreamPending(config.vaultPath, {
          createdAt: formatLocalIsoTimestamp(new Date(baseNow)),
          expiresAt: formatLocalIsoTimestamp(new Date(baseNow + PENDING_TTL_MS)),
          tier: 'tier2_host_subagent',
          preferredModel: resolvedTier.preferredHostModel,
          workItemsCount: llmActionableItems.length,
          summaries: llmActionableItems.slice(0, 5).map((w) => w.summary),
          workItems: llmActionableItems,
          trigger,
        });
        pendingWritten = true;
      } else {
        // Tier 3 manual: L1 already completed cleanly; ensure stale Tier 2 prompt is not stuck
        clearDreamPending(config.vaultPath);
      }
    } else {
      clearDreamPending(config.vaultPath);
    }

    // Best-effort V2 vector delta backfill during idle Dream (Fail-Open, 0 impact if offline/disabled)
    if (service.embeddingProvider.isAvailable()) {
      try {
        await service.syncEmbeddings({ force: false });
      } catch {
        // ignore offline embedding provider
      }
    }

    const result: DreamWorkerResult = {
      ranAt,
      trigger,
      tier: resolvedTier.tier,
      skipped: false,
      waitedQuiescenceMs,
      l1Report,
      l2Actions,
      ...(pendingWritten ? { pendingWritten: true } : {}),
      durationMs: Date.now() - startedAt,
    };
    appendDreamWorkerLog(config.vaultPath, result);
    return result;
  } catch (err) {
    shouldRollbackWatermark = true;
    throw err;
  } finally {
    workerLock.release(
      shouldRollbackWatermark ? { rollbackWatermark: true, database: service.database } : undefined,
    );
    clearDreamSpawnLock(config.vaultPath, { onlyIfPid: process.pid });
    service.close();
  }
}
