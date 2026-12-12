import { resolveConfig } from '../config.js';
import { buildDualVaultSessionStartData } from './session-start-core.js';

export interface AntigravitySessionStartPayload {
  conversationId?: string;
  workspacePaths?: string[];
  cwd?: string;
  modelName?: string;
  hookEventName?: string;
}

export interface AntigravitySessionStartOutput {
  injectSteps?: {
    systemMessage: {
      systemMessage: string;
    };
  }[];
}

export function buildSessionStartHookOutput(
  payload: AntigravitySessionStartPayload,
  vaultPathOverride?: string,
): AntigravitySessionStartOutput {
  const config = resolveConfig(
    vaultPathOverride ? { vaultPath: vaultPathOverride, syncDshAgentsMd: false } : { syncDshAgentsMd: false },
  );
  const data = buildDualVaultSessionStartData({
    config,
    cwd: payload.cwd,
    workspacePaths: payload.workspacePaths,
    hostKind: 'antigravity',
    includeProtocolSummary: false,
    skipTier2: false,
  });
  if (!data) {
    return {};
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: data.fullText,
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

export async function runSessionStartHookCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  try {
    const vaultOverride = parseCliFlag(argv, '--vault');
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    const payload: AntigravitySessionStartPayload = raw ? JSON.parse(raw) : {};
    const out = buildSessionStartHookOutput(payload, vaultOverride);
    process.stdout.write(JSON.stringify(out));
  } catch {
    // Fail-open invariant: NEVER break or block an Antigravity conversation
    process.stdout.write('{}');
  }
}
