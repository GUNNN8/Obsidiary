import fs from 'node:fs';
import { resolveConfig } from '../config.js';
import { runPreRecallForPrompt } from './pre-recall-core.js';
import { buildDualVaultSessionStartData } from './session-start-core.js';
import { evaluateAndSpawnStopDream } from './stop-dream-core.js';

export type ClaudeCodeHookEvent = 'session-start' | 'user-prompt-submit' | 'stop';

export interface ClaudeCodeHookPayload {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
  prompt?: string;
  user_prompt?: string;
  stop_hook_active?: boolean;
}

export interface ClaudeCodeHookOutput {
  hookSpecificOutput?: {
    hookEventName: 'SessionStart' | 'UserPromptSubmit';
    additionalContext: string;
  };
}

function claudeConvKey(sessionId?: string): string | undefined {
  const clean = sessionId?.trim();
  return clean ? `claude:${clean}` : undefined;
}

/**
 * Native Claude Code Hook Bridge (SessionStart / UserPromptSubmit / Stop).
 * Shares session-start-core, pre-recall-core, and stop-dream-core, plus native
 * Claude Code Agent Tier 2 delegation.
 * Strictly Fail-Open: returns `{}` on any non-match or error.
 */
export async function processClaudeCodeHook(
  event: ClaudeCodeHookEvent,
  payload: ClaudeCodeHookPayload,
  options?: {
    vaultPathOverride?: string;
    spawnWorker?: (params: {
      vaultPath: string;
      trigger: 'stop' | 'session_start';
      workerScriptPath?: string;
    }) => boolean;
    nowMs?: number;
  },
): Promise<ClaudeCodeHookOutput> {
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
      hostKind: 'claude-code',
      includeProtocolSummary: false,
      skipTier2: false,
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
    const convKey = claudeConvKey(payload.session_id);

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

  // event === 'stop': Auto-Dream 2.1 gate evaluation & detached background worker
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

export async function runClaudeCodeHookCli(argv: string[]): Promise<void> {
  try {
    const rawEvent = parseCliFlag(argv, '--event');
    const vaultOverride = parseCliFlag(argv, '--vault');
    const event: ClaudeCodeHookEvent =
      rawEvent === 'session-start' || rawEvent === 'user-prompt-submit' || rawEvent === 'stop'
        ? rawEvent
        : 'session-start';

    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    const payload: ClaudeCodeHookPayload = raw ? JSON.parse(raw) : {};
    const out = await processClaudeCodeHook(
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
