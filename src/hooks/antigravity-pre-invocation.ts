import { resolveConfig } from '../config.js';
import {
  cleanPreRecallInput,
  compactPreRecallNoteExcerpt,
  evaluatePreRecallHit,
  isTrivialInput,
  PRE_RECALL_MAX_PER_NOTE_CHARS,
  PRE_RECALL_MAX_TOTAL_CHARS,
  PRE_RECALL_MIN_BM25_SCORE,
  PRE_RECALL_MIN_FINAL_SCORE,
  PRE_RECALL_MIN_PPR_ONLY_SCORE,
  PRE_RECALL_MIN_VECTOR_ONLY_SCORE,
  PRE_RECALL_VECTOR_TIMEOUT_MS,
  runPreRecallForPrompt,
  selectPreRecallHits,
  type PreRecallHitEvaluation,
} from './pre-recall-core.js';

export {
  cleanPreRecallInput,
  compactPreRecallNoteExcerpt,
  evaluatePreRecallHit,
  isTrivialInput,
  PRE_RECALL_MAX_PER_NOTE_CHARS,
  PRE_RECALL_MAX_TOTAL_CHARS,
  PRE_RECALL_MIN_BM25_SCORE,
  PRE_RECALL_MIN_FINAL_SCORE,
  PRE_RECALL_MIN_PPR_ONLY_SCORE,
  PRE_RECALL_MIN_VECTOR_ONLY_SCORE,
  PRE_RECALL_VECTOR_TIMEOUT_MS,
  selectPreRecallHits,
  type PreRecallHitEvaluation,
};

export interface AntigravityPreInvocationPayload {
  conversationId?: string;
  invocationNum?: number;
  initialNumSteps?: number;
  lastUserInput?: string;
  workspacePaths?: string[];
  cwd?: string;
  modelName?: string;
  hookEventName?: string;
}

export interface AntigravityPreInvocationOutput {
  injectSteps?: {
    systemMessage: {
      systemMessage: string;
    };
  }[];
}

export async function buildPreInvocationHookOutput(
  payload: AntigravityPreInvocationPayload,
  vaultPathOverride?: string,
): Promise<AntigravityPreInvocationOutput> {
  const config = resolveConfig(
    vaultPathOverride
      ? { vaultPath: vaultPathOverride, gitAutoSnapshot: false, syncDshAgentsMd: false }
      : { gitAutoSnapshot: false, syncDshAgentsMd: false },
  );

  const res = await runPreRecallForPrompt({
    config,
    rawInput: payload.lastUserInput ?? '',
    conversationId: payload.conversationId,
    cwd: payload.cwd || payload.workspacePaths?.[0],
    workspacePaths: payload.workspacePaths,
    dedupByLastInputHash: true,
  });

  if (!res.injectedText) {
    return {};
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: res.injectedText,
        },
      },
    ],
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

export async function runPreInvocationHookCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  try {
    const vaultOverride = parseCliFlag(argv, '--vault');
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    const payload: AntigravityPreInvocationPayload = raw ? JSON.parse(raw) : {};
    const out = await buildPreInvocationHookOutput(payload, vaultOverride);
    process.stdout.write(JSON.stringify(out));
  } catch {
    // Guardrail 4: Fail-open invariant — never break or block an Antigravity turn
    process.stdout.write('{}');
  }
}
