import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { toForwardSlash, type ObsidiaryConfig } from '../config.js';
import { atomicWriteFileSync, recordVaultWriteActivity, withVaultWriteLock } from './lock.js';
import { assertPathInsideVault } from './store.js';

const execFileAsync = promisify(execFile);
const VALID_COMMIT_HASH = /^[0-9a-f]{4,40}$/i;
const MAX_DIFF_CHARS = 16_000;

export interface VaultGitCommitSummary {
  hash: string;
  shortHash: string;
  date: string;
  message: string;
  files: string[];
}

export interface VaultGitHistoryResult {
  isGitRepo: boolean;
  branch?: string;
  commits: VaultGitCommitSummary[];
}

export interface VaultGitCommitDetail {
  hash: string;
  shortHash: string;
  date: string;
  message: string;
  files: { status: string; path: string; restorable: boolean }[];
  diff: string;
  diffTruncated: boolean;
}

export function isRestorableVaultRelPath(relPath: string): boolean {
  const clean = toForwardSlash(relPath).replace(/^\/+/, '');
  if (!clean || clean.includes('..') || path.isAbsolute(clean)) return false;
  if (!clean.toLowerCase().endsWith('.md')) return false;
  const firstSegment = clean.split('/')[0]?.toLowerCase() ?? '';
  if (firstSegment.startsWith('.')) return false;
  if (clean.toLowerCase() === 'memory.md') return false;
  return true;
}

export async function listVaultGitHistory(
  vaultPath: string,
  limit = 30,
): Promise<VaultGitHistoryResult> {
  const gitDir = path.join(vaultPath, '.git');
  if (!fs.existsSync(gitDir)) {
    return { isGitRepo: false, commits: [] };
  }

  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  let branch: string | undefined;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: vaultPath,
      encoding: 'utf8',
      timeout: 3000,
    });
    branch = stdout.trim() || undefined;
  } catch {
    branch = undefined;
  }

  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        '-c',
        'core.quotepath=false',
        'log',
        '-n',
        String(safeLimit),
        '--date=iso-strict',
        '--pretty=format:__COMMIT__%x1f%H%x1f%h%x1f%aI%x1f%s',
        '--name-only',
      ],
      {
        cwd: vaultPath,
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 2 * 1024 * 1024,
      },
    );

    const commits: VaultGitCommitSummary[] = [];
    let current: VaultGitCommitSummary | null = null;
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('__COMMIT__\x1f')) {
        const parts = line.split('\x1f');
        current = {
          hash: parts[1] ?? '',
          shortHash: parts[2] ?? '',
          date: parts[3] ?? '',
          message: parts[4] ?? '',
          files: [],
        };
        if (current.hash) {
          commits.push(current);
        }
      } else if (current) {
        current.files.push(toForwardSlash(line));
      }
    }

    return { isGitRepo: true, ...(branch ? { branch } : {}), commits };
  } catch {
    return { isGitRepo: true, ...(branch ? { branch } : {}), commits: [] };
  }
}

export async function getVaultGitCommitDetail(
  vaultPath: string,
  hash: string,
): Promise<VaultGitCommitDetail> {
  if (!VALID_COMMIT_HASH.test(hash.trim())) {
    throw new Error(`Invalid Git commit hash: ${hash}`);
  }
  const cleanHash = hash.trim();
  const gitDir = path.join(vaultPath, '.git');
  if (!fs.existsSync(gitDir)) {
    throw new Error('Vault is not a Git repository');
  }

  const [{ stdout: metaOut }, { stdout: filesOut }, { stdout: patchOut }] = await Promise.all([
    execFileAsync(
      'git',
      ['-c', 'core.quotepath=false', 'show', '-s', '--pretty=format:%H%x1f%h%x1f%aI%x1f%s', cleanHash],
      { cwd: vaultPath, encoding: 'utf8', timeout: 4000 },
    ),
    execFileAsync(
      'git',
      ['-c', 'core.quotepath=false', 'diff-tree', '--no-commit-id', '--name-status', '-r', '--root', cleanHash],
      { cwd: vaultPath, encoding: 'utf8', timeout: 4000 },
    ),
    execFileAsync(
      'git',
      ['-c', 'core.quotepath=false', 'show', '--pretty=format:', '--patch', cleanHash],
      { cwd: vaultPath, encoding: 'utf8', timeout: 5000, maxBuffer: 2 * 1024 * 1024 },
    ),
  ]);

  const metaParts = metaOut.trim().split('\x1f');
  const files = filesOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [status = 'M', ...rest] = line.split('\t');
      const filePath = toForwardSlash(rest[rest.length - 1] ?? '');
      return {
        status,
        path: filePath,
        restorable: status !== 'D' && isRestorableVaultRelPath(filePath),
      };
    })
    .filter((f) => Boolean(f.path));

  const trimmedPatch = patchOut.trim();
  const diffTruncated = trimmedPatch.length > MAX_DIFF_CHARS;
  const diff = diffTruncated ? `${trimmedPatch.slice(0, MAX_DIFF_CHARS)}\n... [truncated]` : trimmedPatch;

  return {
    hash: metaParts[0] ?? cleanHash,
    shortHash: metaParts[1] ?? cleanHash.slice(0, 7),
    date: metaParts[2] ?? '',
    message: metaParts[3] ?? '',
    files,
    diff,
    diffTruncated,
  };
}

export async function restoreVaultFileFromGit(
  config: ObsidiaryConfig,
  hash: string,
  relPath: string,
): Promise<{ hash: string; relPath: string; bytesWritten: number }> {
  const cleanHash = hash.trim();
  if (!VALID_COMMIT_HASH.test(cleanHash)) {
    throw new Error(`Invalid Git commit hash: ${hash}`);
  }
  const normalizedRel = toForwardSlash(relPath).replace(/^\/+/, '');
  if (!isRestorableVaultRelPath(normalizedRel)) {
    throw new Error(`Refusing to restore disallowed path: ${relPath}`);
  }

  const { absPath } = assertPathInsideVault(config.vaultPath, normalizedRel, { action: 'write' });

  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'core.quotepath=false', 'show', `${cleanHash}:${normalizedRel}`],
    {
      cwd: config.vaultPath,
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
    },
  );

  withVaultWriteLock(config.lockPath, () => {
    atomicWriteFileSync(absPath, stdout, { tmpDir: config.tmpDir });
    recordVaultWriteActivity(config.vaultPath);
  });

  return {
    hash: cleanHash,
    relPath: normalizedRel,
    bytesWritten: Buffer.byteLength(stdout, 'utf8'),
  };
}
