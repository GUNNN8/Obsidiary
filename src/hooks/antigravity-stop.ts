import { resolveConfig } from '../config.js';
import { evaluateAndSpawnStopDream } from './stop-dream-core.js';

export interface AntigravityStopPayload {
  conversationId?: string;
  transcriptPath?: string;
  lastUserInput?: string;
  terminationReason?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
  cwd?: string;
  workspacePaths?: string[];
  hookEventName?: string;
}

export interface StopHookInspection {
  spawned: boolean;
  reason: string;
}

/**
 * Antigravity Stop Hook (Silent Idle-Window Trigger for Auto-Dream 2.1):
 * - Runs ONLY when turn is genuinely idle (NO_TOOL_CALL & not continuing).
 * - Evaluates fast 4-stage Dream gates (<15ms) via shared stop-dream-core.
 * - Spawns a detached background Dream worker without blocking or forcing foreground continuation.
 * - Always returns `{}` so foreground conversation is NEVER blocked.
 */
export function processStopHook(
  payload: AntigravityStopPayload,
  options?: {
    vaultPathOverride?: string;
    workerScriptPath?: string;
    spawnWorker?: (params: {
      vaultPath: string;
      trigger: 'stop' | 'session_start';
      workerScriptPath?: string;
    }) => boolean;
    nowMs?: number;
  },
): StopHookInspection {
  if (payload.continuationActive === true) {
    return { spawned: false, reason: 'continuation_active' };
  }

  const isIdleTurn =
    payload.terminationReason === 'NO_TOOL_CALL' ||
    (payload.terminationReason === undefined && payload.fullyIdle === true);
  if (!isIdleTurn) {
    return {
      spawned: false,
      reason: `not_idle:${payload.terminationReason ?? 'unknown'}`,
    };
  }

  const config = resolveConfig(
    options?.vaultPathOverride
      ? { vaultPath: options.vaultPathOverride, syncDshAgentsMd: false }
      : { syncDshAgentsMd: false },
  );

  const res = evaluateAndSpawnStopDream({
    config,
    cwd: payload.cwd,
    workspacePaths: payload.workspacePaths,
    trigger: 'stop',
    spawnWorker: options?.spawnWorker,
    workerScriptPath: options?.workerScriptPath,
    nowMs: options?.nowMs,
  });

  return {
    spawned: res.spawned,
    reason: res.globalSpawned
      ? res.globalReason
      : res.workspaceSpawned
        ? `spawned_workspace_vault_worker:${res.workspaceSlug}`
        : res.globalReason,
  };
}

function parseCliFlag(argv: string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === flag && i + 1 < argv.length) {
      const val = argv[i + 1]?.trim();
      return val || undefined;
    }
    if (arg && arg.startsWith(`${flag}=`)) {
      const val = arg.slice(flag.length + 1).trim();
      return val || undefined;
    }
  }
  return undefined;
}

export async function runStopHookCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  try {
    const vaultOverride = parseCliFlag(argv, '--vault');
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    const payload: AntigravityStopPayload = raw ? JSON.parse(raw) : {};
    processStopHook(payload, vaultOverride ? { vaultPathOverride: vaultOverride } : undefined);
  } catch {
    // Fail-open invariant
  } finally {
    process.stdout.write('{}');
  }
}
