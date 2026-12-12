import fs from 'node:fs';
import { resolveWorkspaceVaultConfig, type ObsidiaryConfig } from '../config.js';
import { spawnDetachedDreamWorker, type DreamWorkerTrigger } from '../governance/dream-worker.js';
import { ObsidiaryService } from '../governance/service.js';
import { findWorkspaceVaultByCwd } from '../governance/workspace-vaults.js';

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
  }) => boolean;
  workerScriptPath?: string;
  nowMs?: number;
}

export interface EvaluateStopDreamResult {
  globalSpawned: boolean;
  globalReason: string;
  workspaceSpawned: boolean;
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
export function evaluateAndSpawnStopDream<
  TTrigger extends Extract<DreamWorkerTrigger, 'stop' | 'dsh_turn_stop'> = 'stop',
>(params: EvaluateStopDreamParams<TTrigger>): EvaluateStopDreamResult {
  const { config } = params;
  if (!fs.existsSync(config.vaultPath)) {
    return {
      globalSpawned: false,
      globalReason: 'vault_missing',
      workspaceSpawned: false,
      spawned: false,
    };
  }

  const trigger = (params.trigger ?? 'stop') as TTrigger;
  const spawner = params.spawnWorker ?? spawnDetachedDreamWorker;

  let globalSpawned = false;
  let globalReason = 'stop_trigger_disabled';

  if (config.dream.enabled && config.dream.autoTriggerOnStop) {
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
        globalSpawned = spawner({
          vaultPath: config.vaultPath,
          trigger,
          workerScriptPath: params.workerScriptPath,
        });
        globalReason = globalSpawned ? 'spawned_detached_worker' : 'spawn_skipped_or_failed';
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
  let workspaceSlug: string | undefined;
  const wsBinding = findWorkspaceVaultByCwd([params.cwd, ...(params.workspacePaths ?? [])]);
  if (wsBinding && fs.existsSync(wsBinding.vaultPath)) {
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
          workspaceSpawned = spawner({
            vaultPath: wsCfg.vaultPath,
            trigger,
            workerScriptPath: params.workerScriptPath,
          });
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
    ...(workspaceSlug ? { workspaceSlug } : {}),
    spawned: globalSpawned || workspaceSpawned,
  };
}
