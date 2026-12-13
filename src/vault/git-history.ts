import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { toForwardSlash, type ObsidiaryConfig } from '../config.js';
import { parseMemoryMarkdown } from './frontmatter.js';
import { atomicWriteFileSync, recordVaultWriteActivity, withVaultWriteLock } from './lock.js';
import { assertPathInsideVault } from './store.js';

const execFileAsync = promisify(execFile);
const VALID_COMMIT_HASH = /^[0-9a-f]{4,40}$/i;
const MAX_DIFF_CHARS = 16_000;
const MAX_BATCH_BYTES = 64 * 1024 * 1024;
const CAT_FILE_HEADER_REGEX = /^[0-9a-f]{40,64} ([a-z]+) (\d+)$/i;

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
  if (!clean || path.isAbsolute(clean)) return false;
  if (!clean.toLowerCase().endsWith('.md')) return false;
  const segments = clean.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) {
    return false;
  }
  if (clean.toLowerCase() === 'memory.md') return false;
  return true;
}

function unquoteGitPath(raw: string): string {
  let s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .replace(/\\t/g, '\t');
  }
  return toForwardSlash(s).replace(/^\/+/, '');
}

function isPrivateRelPath(relPath: string): boolean {
  return toForwardSlash(relPath).toLowerCase().includes('private');
}

function isMarkdownPrivacyCandidate(relPath: string): boolean {
  const lower = toForwardSlash(relPath).toLowerCase();
  return lower.endsWith('.md') && lower !== 'memory.md';
}

function isCurrentDiskNotePrivate(
  vaultPath: string,
  relPath: string,
  cache: Map<string, boolean>,
): boolean {
  const norm = toForwardSlash(relPath).replace(/^\/+/, '');
  const cached = cache.get(norm);
  if (cached !== undefined) return cached;

  let isPriv = false;
  if (isPrivateRelPath(norm)) {
    isPriv = true;
  } else if (isMarkdownPrivacyCandidate(norm)) {
    try {
      const { normalizedRel, absPath } = assertPathInsideVault(vaultPath, norm, { action: 'read' });
      if (fs.existsSync(absPath)) {
        const stat = fs.statSync(absPath);
        if (stat.isFile()) {
          const raw = fs.readFileSync(absPath, 'utf8');
          const parsed = parseMemoryMarkdown(raw, normalizedRel, absPath, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            birthtimeMs: stat.birthtimeMs,
          });
          isPriv = parsed.meta.visibility === 'private';
        }
      }
    } catch {
      // Unreadable or symlinked disk file: rely on Git blob inspection below
      isPriv = false;
    }
  }
  cache.set(norm, isPriv);
  return isPriv;
}

async function readGitBlobsBatch(
  vaultPath: string,
  specs: string[],
): Promise<{ ok: boolean; blobs: Map<string, string | null> }> {
  const uniqueSpecs = [
    ...new Set(specs.filter((s) => Boolean(s) && !s.includes('\n') && !s.includes('\r'))),
  ];
  const blobs = new Map<string, string | null>();
  if (uniqueSpecs.length === 0) {
    return { ok: true, blobs };
  }

  return new Promise((resolve) => {
    const child = spawn('git', ['-c', 'core.quotepath=false', 'cat-file', '--batch'], {
      cwd: vaultPath,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let overflowed = false;
    let settled = false;

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, blobs });
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore kill error
      }
      finish(false);
    }, 8000);

    child.on('error', () => finish(false));
    child.stdin.on('error', () => {
      // Ignore EPIPE if git exits early
    });
    child.stderr.on('data', () => {
      // Drain stderr to avoid pipe backpressure
    });
    child.stdout.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BATCH_BYTES) {
        overflowed = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
        return;
      }
      chunks.push(chunk);
    });

    child.on('close', (code) => {
      if (code !== 0 || overflowed) {
        finish(false);
        return;
      }
      const buf = Buffer.concat(chunks);
      let offset = 0;
      for (const spec of uniqueSpecs) {
        if (offset >= buf.length) {
          finish(false);
          return;
        }
        const nl = buf.indexOf(0x0a, offset);
        if (nl === -1) {
          finish(false);
          return;
        }
        const header = buf.subarray(offset, nl).toString('utf8').replace(/\r$/, '');
        offset = nl + 1;

        const match = CAT_FILE_HEADER_REGEX.exec(header);
        if (!match) {
          // "<spec> missing" or "<spec> ambiguous"
          blobs.set(spec, null);
          continue;
        }
        const objType = match[1];
        const size = Number.parseInt(match[2]!, 10);
        if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) {
          finish(false);
          return;
        }
        if (objType === 'blob') {
          blobs.set(spec, buf.subarray(offset, offset + size).toString('utf8'));
        } else {
          blobs.set(spec, null);
        }
        offset += size;
        if (offset < buf.length && buf[offset] === 0x0a) {
          offset += 1;
        }
      }
      finish(true);
    });

    child.stdin.end(`${uniqueSpecs.join('\n')}\n`, 'utf8');
  });
}

async function readGitBlobSingle(
  vaultPath: string,
  spec: string,
): Promise<{ status: 'ok'; content: string } | { status: 'missing' } | { status: 'error' }> {
  try {
    const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', 'show', spec], {
      cwd: vaultPath,
      encoding: 'utf8',
      timeout: 4000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { status: 'ok', content: stdout };
  } catch (err) {
    const stderr = String((err as { stderr?: unknown } | undefined)?.stderr ?? '');
    if (
      /does not exist|exists on disk, but not in|invalid object name|unknown revision|bad revision|path .* not in/i.test(
        stderr,
      )
    ) {
      return { status: 'missing' };
    }
    return { status: 'error' };
  }
}

function isBlobTextPrivate(blobContent: string | null | undefined, relPath: string): boolean {
  if (typeof blobContent !== 'string') return false;
  return parseMemoryMarkdown(blobContent, relPath).meta.visibility === 'private';
}

function extractDiffSectionPaths(sectionLines: string[]): string[] {
  const found = new Set<string>();
  const first = sectionLines[0] ?? '';

  const sameMatch = /^diff --git a\/(.+) b\/\1$/.exec(first);
  if (sameMatch?.[1]) {
    found.add(unquoteGitPath(sameMatch[1]));
  } else {
    const quotedMatch = /^diff --git "a\/((?:[^"\\]|\\.)+)" "b\/((?:[^"\\]|\\.)+)"$/.exec(first);
    if (quotedMatch) {
      if (quotedMatch[1]) found.add(unquoteGitPath(`"${quotedMatch[1]}"`));
      if (quotedMatch[2]) found.add(unquoteGitPath(`"${quotedMatch[2]}"`));
    } else {
      const ccMatch = /^diff --(?:cc|combined) (.+)$/.exec(first);
      if (ccMatch?.[1]) {
        found.add(unquoteGitPath(ccMatch[1]));
      }
    }
  }

  for (let i = 1; i < sectionLines.length; i++) {
    const line = sectionLines[i]!;
    if (line.startsWith('@@ ')) break;
    if (line.startsWith('--- ')) {
      const rawPath = line.slice(4).trim();
      if (rawPath !== '/dev/null') {
        const unq = unquoteGitPath(rawPath);
        found.add(unq.startsWith('a/') ? unq.slice(2) : unq);
      }
    } else if (line.startsWith('+++ ')) {
      const rawPath = line.slice(4).trim();
      if (rawPath !== '/dev/null') {
        const unq = unquoteGitPath(rawPath);
        found.add(unq.startsWith('b/') ? unq.slice(2) : unq);
      }
    } else if (line.startsWith('rename from ')) {
      found.add(unquoteGitPath(line.slice('rename from '.length)));
    } else if (line.startsWith('rename to ')) {
      found.add(unquoteGitPath(line.slice('rename to '.length)));
    } else if (line.startsWith('copy from ')) {
      found.add(unquoteGitPath(line.slice('copy from '.length)));
    } else if (line.startsWith('copy to ')) {
      found.add(unquoteGitPath(line.slice('copy to '.length)));
    }
  }

  return [...found].filter(Boolean);
}

function stripPrivateDiffSections(
  patchOut: string,
  allowedPaths: Set<string>,
  privatePaths: Set<string>,
): string {
  const lines = patchOut.split(/\r?\n/);
  const sections: string[][] = [];
  let current: string[] | null = null;

  for (const line of lines) {
    if (/^diff --(?:git|cc|combined) /.test(line)) {
      if (current) sections.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) sections.push(current);

  const kept: string[] = [];
  for (const section of sections) {
    const sectionPaths = extractDiffSectionPaths(section);
    // Fail-closed: drop any hunk whose path cannot be verified or references any private file
    if (sectionPaths.length === 0) continue;
    if (sectionPaths.some((p) => privatePaths.has(p) || isPrivateRelPath(p))) continue;
    if (!sectionPaths.every((p) => allowedPaths.has(p))) continue;
    kept.push(section.join('\n').trimEnd());
  }

  return kept.join('\n');
}

export async function listVaultGitHistory(
  vaultPath: string,
  limit = 30,
  options?: { includePrivate?: boolean },
): Promise<VaultGitHistoryResult> {
  const includePrivate = Boolean(options?.includePrivate);
  const gitDir = path.join(vaultPath, '.git');
  if (!fs.existsSync(gitDir)) {
    return { isGitRepo: false, commits: [] };
  }

  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 30;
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
        const normalizedFile = unquoteGitPath(line);
        if (normalizedFile) {
          current.files.push(normalizedFile);
        }
      }
    }

    if (includePrivate) {
      return { isGitRepo: true, ...(branch ? { branch } : {}), commits };
    }

    const diskPrivateCache = new Map<string, boolean>();
    const batchSpecs: string[] = [];
    for (const commit of commits) {
      for (const filePath of commit.files) {
        if (isPrivateRelPath(filePath)) continue;
        if (!isMarkdownPrivacyCandidate(filePath)) continue;
        if (isCurrentDiskNotePrivate(vaultPath, filePath, diskPrivateCache)) continue;
        batchSpecs.push(`${commit.hash}:${filePath}`);
        batchSpecs.push(`${commit.hash}^:${filePath}`);
      }
    }

    const batchRes = await readGitBlobsBatch(vaultPath, batchSpecs);
    const filteredCommits: VaultGitCommitSummary[] = [];

    for (const commit of commits) {
      const originalCount = commit.files.length;
      const visibleFiles: string[] = [];
      for (const filePath of commit.files) {
        if (isPrivateRelPath(filePath)) continue;
        if (isMarkdownPrivacyCandidate(filePath)) {
          if (isCurrentDiskNotePrivate(vaultPath, filePath, diskPrivateCache)) continue;
          const curSpec = `${commit.hash}:${filePath}`;
          const parentSpec = `${commit.hash}^:${filePath}`;
          if (batchRes.ok) {
            if (isBlobTextPrivate(batchRes.blobs.get(curSpec), filePath)) continue;
            if (isBlobTextPrivate(batchRes.blobs.get(parentSpec), filePath)) continue;
          } else {
            const curBlob = await readGitBlobSingle(vaultPath, curSpec);
            if (curBlob.status === 'error') continue;
            if (curBlob.status === 'ok' && isBlobTextPrivate(curBlob.content, filePath)) continue;
            const parentBlob = await readGitBlobSingle(vaultPath, parentSpec);
            if (parentBlob.status === 'error') continue;
            if (parentBlob.status === 'ok' && isBlobTextPrivate(parentBlob.content, filePath)) continue;
          }
        }
        visibleFiles.push(filePath);
      }

      if (originalCount > 0 && visibleFiles.length === 0) {
        // Omit commits that only modified private notes so titles/messages are not leaked either
        continue;
      }
      filteredCommits.push({
        ...commit,
        files: visibleFiles,
      });
    }

    return { isGitRepo: true, ...(branch ? { branch } : {}), commits: filteredCommits };
  } catch {
    return { isGitRepo: true, ...(branch ? { branch } : {}), commits: [] };
  }
}

export async function getVaultGitCommitDetail(
  vaultPath: string,
  hash: string,
  options?: { includePrivate?: boolean },
): Promise<VaultGitCommitDetail> {
  const includePrivate = Boolean(options?.includePrivate);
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
      [
        '-c',
        'core.quotepath=false',
        'diff-tree',
        '-m',
        '--first-parent',
        '--no-commit-id',
        '--name-status',
        '-r',
        '--root',
        '--no-renames',
        cleanHash,
      ],
      { cwd: vaultPath, encoding: 'utf8', timeout: 4000 },
    ),
    execFileAsync(
      'git',
      ['-c', 'core.quotepath=false', 'show', '--pretty=format:', '--patch', '--no-renames', cleanHash],
      { cwd: vaultPath, encoding: 'utf8', timeout: 5000, maxBuffer: 2 * 1024 * 1024 },
    ),
  ]);

  const metaParts = metaOut.trim().split('\x1f');
  const rawFiles = filesOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [status = 'M', ...rest] = line.split('\t');
      const filePath = unquoteGitPath(rest[rest.length - 1] ?? '');
      return {
        status,
        path: filePath,
        restorable: status !== 'D' && isRestorableVaultRelPath(filePath),
      };
    })
    .filter((f) => Boolean(f.path));

  let visibleFiles = rawFiles;
  let filteredPatch = patchOut;

  if (!includePrivate) {
    const diskPrivateCache = new Map<string, boolean>();
    const batchSpecs: string[] = [];
    for (const f of rawFiles) {
      if (isPrivateRelPath(f.path)) continue;
      if (!isMarkdownPrivacyCandidate(f.path)) continue;
      if (isCurrentDiskNotePrivate(vaultPath, f.path, diskPrivateCache)) continue;
      if (f.status !== 'D') {
        batchSpecs.push(`${cleanHash}:${f.path}`);
      }
      batchSpecs.push(`${cleanHash}^:${f.path}`);
    }

    const batchRes = await readGitBlobsBatch(vaultPath, batchSpecs);
    const allowedPaths = new Set<string>();
    const privatePaths = new Set<string>();
    visibleFiles = [];

    for (const f of rawFiles) {
      let isPriv = false;
      if (isPrivateRelPath(f.path)) {
        isPriv = true;
      } else if (isMarkdownPrivacyCandidate(f.path)) {
        if (isCurrentDiskNotePrivate(vaultPath, f.path, diskPrivateCache)) {
          isPriv = true;
        } else {
          const curSpec = `${cleanHash}:${f.path}`;
          const parentSpec = `${cleanHash}^:${f.path}`;
          if (batchRes.ok) {
            if (f.status !== 'D' && isBlobTextPrivate(batchRes.blobs.get(curSpec), f.path)) {
              isPriv = true;
            } else if (isBlobTextPrivate(batchRes.blobs.get(parentSpec), f.path)) {
              isPriv = true;
            }
          } else {
            if (f.status !== 'D') {
              const curBlob = await readGitBlobSingle(vaultPath, curSpec);
              if (curBlob.status === 'error' || (curBlob.status === 'ok' && isBlobTextPrivate(curBlob.content, f.path))) {
                isPriv = true;
              }
            }
            if (!isPriv) {
              const parentBlob = await readGitBlobSingle(vaultPath, parentSpec);
              if (
                parentBlob.status === 'error' ||
                (parentBlob.status === 'ok' && isBlobTextPrivate(parentBlob.content, f.path))
              ) {
                isPriv = true;
              }
            }
          }
        }
      }

      if (isPriv) {
        privatePaths.add(f.path);
      } else {
        allowedPaths.add(f.path);
        visibleFiles.push(f);
      }
    }

    filteredPatch = stripPrivateDiffSections(patchOut, allowedPaths, privatePaths);
  }

  const trimmedPatch = filteredPatch.trim();
  const diffTruncated = trimmedPatch.length > MAX_DIFF_CHARS;
  const diff = diffTruncated ? `${trimmedPatch.slice(0, MAX_DIFF_CHARS)}\n... [truncated]` : trimmedPatch;

  return {
    hash: metaParts[0] ?? cleanHash,
    shortHash: metaParts[1] ?? cleanHash.slice(0, 7),
    date: metaParts[2] ?? '',
    message: metaParts[3] ?? '',
    files: visibleFiles,
    diff,
    diffTruncated,
  };
}

export async function restoreVaultFileFromGit(
  config: ObsidiaryConfig,
  hash: string,
  relPath: string,
  options?: { includePrivate?: boolean },
): Promise<{ hash: string; relPath: string; bytesWritten: number }> {
  const includePrivate = Boolean(options?.includePrivate);
  const cleanHash = hash.trim();
  if (!VALID_COMMIT_HASH.test(cleanHash)) {
    throw new Error(`Invalid Git commit hash: ${hash}`);
  }
  const normalizedRel = toForwardSlash(relPath).replace(/^\/+/, '');
  if (!isRestorableVaultRelPath(normalizedRel)) {
    throw new Error(`Refusing to restore disallowed path: ${relPath}`);
  }
  if (!includePrivate && isPrivateRelPath(normalizedRel)) {
    throw new Error(
      `Refusing to restore private note from Git without includePrivate=true: ${normalizedRel}`,
    );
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

  if (!includePrivate) {
    const parsedBlob = parseMemoryMarkdown(stdout, normalizedRel);
    if (parsedBlob.meta.visibility === 'private') {
      throw new Error(
        `Refusing to restore private note from Git without includePrivate=true: ${normalizedRel}`,
      );
    }
    if (fs.existsSync(absPath)) {
      const stat = fs.statSync(absPath);
      if (stat.isFile()) {
        const diskRaw = fs.readFileSync(absPath, 'utf8');
        const parsedDisk = parseMemoryMarkdown(diskRaw, normalizedRel, absPath, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          birthtimeMs: stat.birthtimeMs,
        });
        if (parsedDisk.meta.visibility === 'private') {
          throw new Error(
            `Refusing to overwrite private note via Git restore without includePrivate=true: ${normalizedRel}`,
          );
        }
      }
    }
  }

  withVaultWriteLock(config.lockPath, () => {
    // Re-verify realpath/symlink containment immediately before writing
    const verified = assertPathInsideVault(config.vaultPath, normalizedRel, { action: 'write' });
    atomicWriteFileSync(verified.absPath, stdout, { tmpDir: config.tmpDir });
    recordVaultWriteActivity(config.vaultPath);
  });

  return {
    hash: cleanHash,
    relPath: normalizedRel,
    bytesWritten: Buffer.byteLength(stdout, 'utf8'),
  };
}
