import fs from 'node:fs';
import { resolveConfig } from '../config.js';
import { runPreRecallForPrompt } from './pre-recall-core.js';
import { buildDualVaultSessionStartData } from './session-start-core.js';
import { evaluateAndSpawnStopDream } from './stop-dream-core.js';

export type CodexHookEvent = 'session-start' | 'user-prompt-submit' | 'stop';

export interface CodexHookPayload {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
  source?: string;
  prompt?: string;
  user_prompt?: string;
  stop_hook_active?: boolean;
}

export interface CodexHookOutput {
  hookSpecificOutput?: {
    hookEventName: 'SessionStart' | 'UserPromptSubmit';
    additionalContext: string;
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

function codexConvKey(sessionId?: string): string | undefined {
  const clean = sessionId?.trim();
  return clean ? `codex:${clean}` : undefined;
}

/**
 * Native OpenAI Codex CLI Hook Bridge (`SessionStart` / `UserPromptSubmit` / `Stop`).
 * - `SessionStart`: injects dynamic global + bound Workspace Vault dual hot index and compact
 *   protocol summary via `hookSpecificOutput.additionalContext` (zero `~/.codex/AGENTS.md` intrusion).
 *   Never consumes Tier 2 6h notify lock.
 * - `UserPromptSubmit`: runs calibrated dual-vault Pre-Recall with per-session dedup.
 * - `Stop`: guards against `stop_hook_active === true` loops and spawns detached background Dream workers.
 * - Strictly Fail-Open.
 */
export async function processCodexHook(
  event: CodexHookEvent,
  payload: CodexHookPayload,
  options?: {
    vaultPathOverride?: string;
    spawnWorker?: (params: {
      vaultPath: string;
      trigger: 'stop' | 'session_start';
      workerScriptPath?: string;
    }) => boolean;
    nowMs?: number;
  },
): Promise<CodexHookOutput> {
  const config = resolveConfig(
    options?.vaultPathOverride
      ? { vaultPath: options.vaultPathOverride, gitAutoSnapshot: false, syncDshAgentsMd: false }
      : { gitAutoSnapshot: false, syncDshAgentsMd: false },
  );
  if (!fs.existsSync(config.vaultPath)) {
    return {};
  }

  const nowMs = options?.nowMs ?? Date.now();

  if (event === 'session-start') {
    const data = buildDualVaultSessionStartData({
      config,
      cwd: payload.cwd,
      hostKind: 'codex',
      includeProtocolSummary: true,
      skipTier2: true,
      nowMs,
      spawnWorker: options?.spawnWorker,
    });
    if (!data) {
      return {};
    }
    return {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: data.fullText,
      },
    };
  }

  if (event === 'user-prompt-submit') {
    const rawPrompt = payload.prompt ?? payload.user_prompt ?? '';
    const convKey = codexConvKey(payload.session_id);

    const res = await runPreRecallForPrompt({
      config,
      rawInput: rawPrompt,
      conversationId: convKey,
      cwd: payload.cwd,
      dedupByLastInputHash: false,
      nowMs,
    });

    if (!res.injectedText) {
      return {};
    }

    return {
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: res.injectedText,
      },
    };
  }

  // event === 'stop': prevent recursive stop loops and trigger silent background Auto-Dream
  if (payload.stop_hook_active === true) {
    return {};
  }

  evaluateAndSpawnStopDream({
    config,
    cwd: payload.cwd,
    trigger: 'stop',
    spawnWorker: options?.spawnWorker,
    nowMs,
  });
  return {};
}

export async function runCodexHookCli(argv: string[]): Promise<void> {
  try {
    const rawEvent = parseCliFlag(argv, '--event');
    const vaultOverride = parseCliFlag(argv, '--vault');
    const event: CodexHookEvent =
      rawEvent === 'session-start' || rawEvent === 'user-prompt-submit' || rawEvent === 'stop'
        ? rawEvent
        : 'session-start';

    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    const payload: CodexHookPayload = raw ? JSON.parse(raw) : {};
    const out = await processCodexHook(
      event,
      payload,
      vaultOverride ? { vaultPathOverride: vaultOverride } : undefined,
    );
    process.stdout.write(JSON.stringify(out));
  } catch {
    // Fail-open invariant
    process.stdout.write('{}');
  }
}
