import fs from 'node:fs';
import {
  normalizeFsPath,
  resolveWorkspaceVaultConfig,
  type ObsidiaryConfig,
} from '../config.js';
import {
  spawnDetachedDreamWorker,
  type DreamWorkerTrigger,
} from '../governance/dream-worker.js';
import { ObsidiaryService } from '../governance/service.js';
import {
  findWorkspaceVaultByVaultPath,
  type WorkspaceVaultRouter,
} from '../governance/workspace-vaults.js';

export interface McpIdleDreamCheckResult {
  checked: boolean;
  spawned: boolean;
  reason: string;
}

export interface McpIdleDreamScheduler {
  /** Marks a vault path dirty after a write tool succeeds and resets its unref'd debounce timer. */
  markDirty(vaultPath: string): void;
  /** Arms a single unref'd post-handshake boot check for the global vault. */
  scheduleBootCheck(): void;
  /** Evaluates a single vault against in-memory throttle + 4-stage Dream gates immediately. */
  checkVaultNow(vaultPath: string): McpIdleDreamCheckResult;
  /** Clears all pending timers on shutdown (zero leaked handles). */
  close(): void;
  /** Returns active timer count (dirty debounce timers + boot timer). */
  pendingTimerCount(): number;
}

export interface McpIdleDreamOptions {
  service: ObsidiaryService;
  router?: WorkspaceVaultRouter;
  /** Override per-vault dirty debounce delay in ms (default: max(quiescenceSeconds*1000+500, 30_000)). */
  idleDebounceMs?: number;
  /** Override post-handshake global boot check delay in ms (default: 15_000). */
  bootDelayMs?: number;
  /** Override per-vault in-memory scan throttle window in ms (default: max(scanThrottleMinutes, 1)*60_000). */
  scanThrottleMs?: number;
  /** Override quiescenceSeconds passed to checkDreamGate (default: effectiveCfg.dream.quiescenceSeconds). */
  quiescenceSecondsOverride?: number;
  /** Optional clock override for deterministic unit testing. */
  now?: () => number;
  /** Optional worker spawner override for deterministic unit testing. */
  spawnWorker?: (params: {
    vaultPath: string;
    trigger: DreamWorkerTrigger;
    workerScriptPath?: string;
  }) => boolean;
  workerScriptPath?: string;
}

/**
 * MCP Server built-in idle-throttled Auto-Dream scheduler (universal 7/7 client baseline).
 *
 * - Every write tool marks its target vault dirty and resets a non-blocking `unref()` debounce timer.
 * - A gentle post-handshake `unref()` boot check covers 24h-elapsed or offline-edited global vaults.
 * - Enforces per-vault in-memory throttling, hot config reload, per-workspace vault Dream policies,
 *   full 4-stage Dream gates (including write_quiescence and live-PID `.dream.lock`), and clean shutdown.
 */
export function createMcpIdleDreamScheduler(options: McpIdleDreamOptions): McpIdleDreamScheduler {
  const { service, router } = options;
  const spawner = options.spawnWorker ?? spawnDetachedDreamWorker;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const lastCheckAtMs = new Map<string, number>();
  let bootTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const now = (): number => (options.now ? options.now() : Date.now());

  const resolveEffectiveConfig = (
    vaultPath: string,
  ): {
    config: ObsidiaryConfig;
    isGlobal: boolean;
    binding?: ReturnType<typeof findWorkspaceVaultByVaultPath>;
  } | null => {
    service.reloadConfigIfChanged();
    const targetNorm = normalizeFsPath(vaultPath);
    if (normalizeFsPath(service.config.vaultPath) === targetNorm) {
      return { config: service.config, isGlobal: true };
    }
    const wsBinding = findWorkspaceVaultByVaultPath(vaultPath);
    if (!wsBinding) {
      return null;
    }
    return {
      config: resolveWorkspaceVaultConfig(wsBinding, service.config),
      isGlobal: false,
      binding: wsBinding,
    };
  };

  const checkVaultNow = (vaultPath: string): McpIdleDreamCheckResult => {
    if (closed) {
      return { checked: false, spawned: false, reason: 'scheduler_closed' };
    }
    if (process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM === '1') {
      return { checked: false, spawned: false, reason: 'env_disabled' };
    }

    const resolved = resolveEffectiveConfig(vaultPath);
    if (!resolved) {
      return { checked: false, spawned: false, reason: 'vault_not_registered' };
    }

    const effectiveCfg = resolved.config;
    if (!fs.existsSync(effectiveCfg.vaultPath)) {
      return { checked: false, spawned: false, reason: 'vault_missing' };
    }
    if (!effectiveCfg.dream.enabled) {
      return { checked: false, spawned: false, reason: 'dream_disabled' };
    }

    const key = normalizeFsPath(effectiveCfg.vaultPath);
    const currentMs = now();
    const throttleMs =
      options.scanThrottleMs ?? Math.max(effectiveCfg.dream.scanThrottleMinutes, 1) * 60_000;
    const prevCheck = lastCheckAtMs.get(key);
    if (prevCheck !== undefined && throttleMs > 0 && currentMs - prevCheck < throttleMs) {
      return { checked: false, spawned: false, reason: 'memory_throttled' };
    }

    let tempService: ObsidiaryService | undefined;
    let targetSvc: ObsidiaryService;
    if (resolved.isGlobal) {
      targetSvc = service;
    } else if (router && resolved.binding) {
      targetSvc = router.getServiceForBinding(resolved.binding);
      targetSvc.reloadConfigIfChanged();
    } else {
      tempService = new ObsidiaryService(effectiveCfg, undefined, {
        asyncGit: false,
        asyncEmbeddings: false,
      });
      targetSvc = tempService;
    }

    try {
      const quiescenceSeconds =
        options.quiescenceSecondsOverride ?? effectiveCfg.dream.quiescenceSeconds;
      const gate = targetSvc.checkDreamGate({
        minHours: effectiveCfg.dream.minHours,
        scanThrottleMinutes: effectiveCfg.dream.scanThrottleMinutes,
        minChangedNotes: effectiveCfg.dream.minChangedNotes,
        minPendingDaily: effectiveCfg.dream.minPendingDaily,
        quiescenceSeconds,
        nowMs: currentMs,
      });
      if (!gate.eligible) {
        if (gate.blockedBy === 'time_gate' || gate.blockedBy === 'signal_gate') {
          lastCheckAtMs.set(key, currentMs);
        }
        return {
          checked: true,
          spawned: false,
          reason: gate.blockedBy ?? 'gate_blocked',
        };
      }
      const spawned = spawner({
        vaultPath: effectiveCfg.vaultPath,
        trigger: 'mcp_idle',
        workerScriptPath: options.workerScriptPath,
      });
      if (spawned) {
        lastCheckAtMs.set(key, currentMs);
      }
      return {
        checked: true,
        spawned,
        reason: spawned ? 'spawned_mcp_idle' : 'spawn_skipped_or_failed',
      };
    } catch {
      return { checked: true, spawned: false, reason: 'check_error' };
    } finally {
      tempService?.close();
    }
  };

  const markDirty = (vaultPath: string): void => {
    if (closed || process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM === '1') {
      return;
    }
    const resolved = resolveEffectiveConfig(vaultPath);
    if (!resolved || !resolved.config.dream.enabled) {
      return;
    }
    const effectiveCfg = resolved.config;
    const key = normalizeFsPath(effectiveCfg.vaultPath);
    const scheduleDirtyAttempt = (vaultTarget: string, delay: number): void => {
      const prevTimer = timers.get(key);
      if (prevTimer) {
        clearTimeout(prevTimer);
        timers.delete(key);
      }
      const timer = setTimeout(() => {
        timers.delete(key);
        if (closed) return;
        try {
          const result = checkVaultNow(vaultTarget);
          if (
            !closed &&
            !result.spawned &&
            (result.reason === 'memory_throttled' ||
              result.reason === 'write_quiescence' ||
              result.reason === 'lock_busy')
          ) {
            const throttleMs =
              options.scanThrottleMs ?? Math.max(effectiveCfg.dream.scanThrottleMinutes, 1) * 60_000;
            const prevCheck = lastCheckAtMs.get(key);
            const remainingThrottle =
              result.reason === 'memory_throttled' && prevCheck !== undefined
                ? Math.max(500, throttleMs - (now() - prevCheck) + 250)
                : Math.max(delay, 500);
            scheduleDirtyAttempt(vaultTarget, remainingThrottle);
          }
        } catch {
          // Fail-open
        }
      }, Math.max(0, delay));
      timer.unref?.();
      timers.set(key, timer);
    };

    const delayMs =
      options.idleDebounceMs ??
      Math.max(effectiveCfg.dream.quiescenceSeconds * 1000 + 500, 30_000);
    scheduleDirtyAttempt(effectiveCfg.vaultPath, delayMs);
  };

  const scheduleBootCheck = (): void => {
    if (closed || bootTimer || process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM === '1') {
      return;
    }
    const bootDelayMs = options.bootDelayMs ?? 15_000;
    bootTimer = setTimeout(() => {
      bootTimer = undefined;
      if (closed) return;
      try {
        checkVaultNow(service.config.vaultPath);
      } catch {
        // Fail-open
      }
    }, Math.max(0, bootDelayMs));
    bootTimer.unref?.();
  };

  const close = (): void => {
    closed = true;
    if (bootTimer) {
      clearTimeout(bootTimer);
      bootTimer = undefined;
    }
    for (const timer of timers.values()) {
      clearTimeout(timer);
    }
    timers.clear();
  };

  const pendingTimerCount = (): number => timers.size + (bootTimer ? 1 : 0);

  return {
    markDirty,
    scheduleBootCheck,
    checkVaultNow,
    close,
    pendingTimerCount,
  };
}
