import fs from 'node:fs';
import path from 'node:path';
import { resolveWorkspaceVaultConfig, type ObsidiaryConfig } from '../config.js';
import {
  spawnDetachedDreamWorkerDetailed,
  type DreamWorkerTrigger,
} from '../governance/dream-worker.js';
import { ObsidiaryService } from '../governance/service.js';
import { findWorkspaceVaultByCwd } from '../governance/workspace-vaults.js';

export type DreamSpawnOutcome = boolean | { spawned: boolean; reason?: string };

function normalizeDreamSpawnOutcome(outcome: DreamSpawnOutcome): {
  spawned: boolean;
  reason?: string;
} {
  if (typeof outcome === 'boolean') {
    return { spawned: outcome };
  }
  return {
    spawned: Boolean(outcome?.spawned),
    ...(outcome?.reason ? { reason: outcome.reason } : {}),
  };
}

export interface EvaluateStopDreamParams<
  TTrigger extends Extract<DreamWorkerTrigger, 'stop' | 'dsh_turn_stop'> = 'stop',
> {
  config: ObsidiaryConfig;
  cwd?: string;
  workspacePaths?: string[];
  trigger?: TTrigger;
  spawnWorker?: (params: {
    vaultPath: string;
    trigger: TTrigger;
    workerScriptPath?: string;
  }) => DreamSpawnOutcome;
  workerScriptPath?: string;
  nowMs?: number;
}

export interface EvaluateStopDreamResult {
  globalSpawned: boolean;
  globalReason: string;
  workspaceSpawned: boolean;
  workspaceReason?: string;
  workspaceSlug?: string;
  spawned: boolean;
}

/**
 * Shared Stop / turn-stopping Auto-Dream gate evaluator used across Antigravity,
 * Claude Code, DeepSeek Harness, and OpenAI Codex CLI.
 *
 * - Evaluates fast 4-stage Dream gates with quiescenceSeconds=0 (the detached worker
 *   waits out write quiescence asynchronously so hooks never block foreground turns).
 * - Checks global vault and any active bound Workspace Vault independently, respecting
 *   each vault's effective dream policy.
 * - Strictly Fail-Open.
 */
function isVaultInitializedForStop(vaultPath: string): boolean {
  if (!vaultPath || !fs.existsSync(vaultPath)) return false;
  return (
    fs.existsSync(path.join(vaultPath, 'MEMORY.md')) ||
    fs.existsSync(path.join(vaultPath, '.obsidiary', 'index.sqlite'))
  );
}

export function evaluateAndSpawnStopDream<
  TTrigger extends Extract<DreamWorkerTrigger, 'stop' | 'dsh_turn_stop'> = 'stop',
>(params: EvaluateStopDreamParams<TTrigger>): EvaluateStopDreamResult {
  const { config } = params;
  const globalReady = isVaultInitializedForStop(config.vaultPath);
  const wsBinding = findWorkspaceVaultByCwd([params.cwd, ...(params.workspacePaths ?? [])]);
  const wsReady = Boolean(wsBinding && isVaultInitializedForStop(wsBinding.vaultPath));

  if (!globalReady && !wsReady) {
    return {
      globalSpawned: false,
      globalReason: 'vault_missing',
      workspaceSpawned: false,
      spawned: false,
    };
  }

  const trigger = (params.trigger ?? 'stop') as TTrigger;
  const spawner = params.spawnWorker ?? spawnDetachedDreamWorkerDetailed;

  let globalSpawned = false;
  let globalReason = globalReady ? 'stop_trigger_disabled' : 'vault_missing';

  if (globalReady && config.dream.enabled && config.dream.autoTriggerOnStop) {
    const service = new ObsidiaryService(config, undefined, {
      asyncGit: false,
      asyncEmbeddings: false,
    });
    try {
      const gate = service.checkDreamGate({
        minHours: config.dream.minHours,
        scanThrottleMinutes: config.dream.scanThrottleMinutes,
        minChangedNotes: config.dream.minChangedNotes,
        minPendingDaily: config.dream.minPendingDaily,
        quiescenceSeconds: 0,
        nowMs: params.nowMs,
      });
      if (gate.eligible) {
        const spawnRes = normalizeDreamSpawnOutcome(
          spawner({
            vaultPath: config.vaultPath,
            trigger,
            workerScriptPath: params.workerScriptPath,
          }),
        );
        globalSpawned = spawnRes.spawned;
        globalReason = globalSpawned
          ? 'spawned_detached_worker'
          : (spawnRes.reason ?? 'spawn_skipped_or_failed');
      } else {
        globalReason = gate.blockedBy ?? 'gate_blocked';
      }
    } catch {
      globalReason = 'gate_error';
    } finally {
      service.close();
    }
  }

  let workspaceSpawned = false;
  let workspaceReason: string | undefined;
  let workspaceSlug: string | undefined;
  if (wsBinding && wsReady) {
    workspaceSlug = wsBinding.slug;
    const wsCfg = resolveWorkspaceVaultConfig(wsBinding, config);
    if (wsCfg.dream.enabled && wsCfg.dream.autoTriggerOnStop) {
      const wsService = new ObsidiaryService(wsCfg, undefined, {
        asyncGit: false,
        asyncEmbeddings: false,
      });
      try {
        const wsGate = wsService.checkDreamGate({
          minHours: wsCfg.dream.minHours,
          scanThrottleMinutes: wsCfg.dream.scanThrottleMinutes,
          minChangedNotes: wsCfg.dream.minChangedNotes,
          minPendingDaily: wsCfg.dream.minPendingDaily,
          quiescenceSeconds: 0,
          nowMs: params.nowMs,
        });
        if (wsGate.eligible) {
          const wsSpawnRes = normalizeDreamSpawnOutcome(
            spawner({
              vaultPath: wsCfg.vaultPath,
              trigger,
              workerScriptPath: params.workerScriptPath,
            }),
          );
          workspaceSpawned = wsSpawnRes.spawned;
          workspaceReason = workspaceSpawned
            ? 'spawned_detached_worker'
            : (wsSpawnRes.reason ?? 'spawn_skipped_or_failed');
        } else {
          workspaceReason = wsGate.blockedBy ?? 'gate_blocked';
        }
      } catch {
        // Fail-open
      } finally {
        wsService.close();
      }
    }
  }

  return {
    globalSpawned,
    globalReason,
    workspaceSpawned,
    ...(workspaceReason ? { workspaceReason } : {}),
    ...(workspaceSlug ? { workspaceSlug } : {}),
    spawned: globalSpawned || workspaceSpawned,
  };
}
