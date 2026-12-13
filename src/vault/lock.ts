import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const STALE_LOCK_MS = 15_000;
const MAX_WAIT_MS = 10_000;
const UNPARSEABLE_LOCK_GRACE_MS = 2_000;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const MAX_RENAME_ATTEMPTS = 5;

function sleepSync(ms: number): void {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EPERM') return true;
    if (code === 'ESRCH') return false;
    return true;
  }
}

interface ParsedLockInfo {
  pid?: number;
  token?: string;
  createdAt?: number;
}

function readLockInfo(lockPath: string): { parsed: ParsedLockInfo | null; mtimeMs: number } | null {
  try {
    const stat = fs.statSync(lockPath);
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (!raw) {
      return { parsed: null, mtimeMs: stat.mtimeMs };
    }
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const pid = typeof obj.pid === 'number' && Number.isInteger(obj.pid) ? obj.pid : undefined;
        const token = typeof obj.token === 'string' && obj.token.length > 0 ? obj.token : undefined;
        const createdAt =
          typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt)
            ? obj.createdAt
            : undefined;
        return { parsed: { pid, token, createdAt }, mtimeMs: stat.mtimeMs };
      }
    } catch {
      // Unparseable JSON (possibly mid-write or corrupt)
    }
    return { parsed: null, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

function assertNotSymlink(targetPath: string): void {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink at ${targetPath}`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }
}

export function withVaultWriteLock<T>(lockPath: string, fn: () => T): T {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomBytes(12).toString('hex');
  const deadline = Date.now() + MAX_WAIT_MS;
  let acquired = false;

  while (Date.now() < deadline) {
    let fd: number;
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;

      // Check if existing lock is stale (dead owner PID, expired age, or abandoned corrupt file)
      const info = readLockInfo(lockPath);
      if (!info) {
        continue;
      }

      const now = Date.now();
      let isStale = false;
      if (info.parsed) {
        const ownerDead = info.parsed.pid !== undefined && !isPidAlive(info.parsed.pid);
        const createdExpired =
          info.parsed.createdAt !== undefined && now - info.parsed.createdAt > STALE_LOCK_MS;
        const mtimeExpired = now - info.mtimeMs > STALE_LOCK_MS;
        isStale = ownerDead || createdExpired || mtimeExpired;
      } else {
        // Treat unparseable/empty lock files younger than 2s as still-being-written (busy)
        isStale = now - info.mtimeMs >= UNPARSEABLE_LOCK_GRACE_MS;
      }

      if (isStale) {
        const reclaimPath = `${lockPath}.reclaim-${token}`;
        try {
          fs.renameSync(lockPath, reclaimPath);
          try {
            fs.unlinkSync(reclaimPath);
          } catch {
            // ignore cleanup error
          }
          continue;
        } catch {
          // Another waiter reclaimed or removed the lock first; retry
        }
      }

      sleepSync(25 + Math.floor(Math.random() * 45));
      continue;
    }

    let wroteOk = false;
    try {
      const payload = JSON.stringify({ pid: process.pid, token, createdAt: Date.now() });
      fs.writeFileSync(fd, payload, 'utf8');
      wroteOk = true;
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
      if (!wroteOk) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // ignore cleanup error
        }
      }
    }

    acquired = true;
    break;
  }

  if (!acquired) {
    throw new Error(`Timed out waiting for Vault write lock at ${lockPath}`);
  }

  try {
    return fn();
  } finally {
    try {
      const raw = fs.readFileSync(lockPath, 'utf8');
      const parsed = JSON.parse(raw) as { token?: unknown };
      if (parsed && parsed.token === token) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Lock was already removed, reclaimed by another process, or unreadable — never blindly unlink
    }
  }
}

export function getLastWriteMarkerPath(vaultPath: string): string {
  return path.join(vaultPath, '.obsidiary', '.last-write');
}

export function recordVaultWriteActivity(vaultPath: string, nowMs = Date.now()): void {
  const markerPath = getLastWriteMarkerPath(vaultPath);
  try {
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(markerPath, String(nowMs), 'utf8');
  } catch {
    // Non-fatal: quiescence marker must never break core writes
  }
}

export function readLastWriteActivityMs(vaultPath: string): number | undefined {
  const markerPath = getLastWriteMarkerPath(vaultPath);
  try {
    if (!fs.existsSync(markerPath)) return undefined;
    const raw = fs.readFileSync(markerPath, 'utf8').trim();
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
    return fs.statSync(markerPath).mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * Cloud-sync-safe atomic file write:
 * When `tmpDir` is supplied (e.g. `<vault>/.obsidiary/.tmp`), temporary files are staged
 * inside the hidden dot-directory rather than next to content Markdown files, preventing
 * Google Drive / iCloud / Obsidian Sync from observing transient `.tmp-*` files or creating
 * sync conflict copies. Falls back safely on cross-volume EXDEV or brief AV/Obsidian locks.
 */
export function atomicWriteFileSync(
  targetPath: string,
  content: string,
  options?: { tmpDir?: string; mode?: number },
): void {
  assertNotSymlink(targetPath);

  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const stageDir = options?.tmpDir ? path.resolve(options.tmpDir) : dir;
  fs.mkdirSync(stageDir, { recursive: true });
  const tmpName = `.${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = path.join(stageDir, tmpName);

  try {
    fs.writeFileSync(
      tmpPath,
      content,
      options?.mode !== undefined ? { encoding: 'utf8', mode: options.mode } : 'utf8',
    );
    if (options?.mode !== undefined && process.platform !== 'win32') {
      fs.chmodSync(tmpPath, options.mode);
    }
  } catch (writeErr) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw writeErr;
  }

  let renamed = false;
  let lastRenameErr: unknown;
  for (let attempt = 1; attempt <= MAX_RENAME_ATTEMPTS; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      renamed = true;
      break;
    } catch (err) {
      lastRenameErr = err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code && RETRYABLE_RENAME_CODES.has(code) && attempt < MAX_RENAME_ATTEMPTS) {
        sleepSync(15 + Math.floor(Math.random() * 36));
        continue;
      }
      break;
    }
  }

  if (renamed) {
    return;
  }

  const renameCode = (lastRenameErr as NodeJS.ErrnoException | undefined)?.code;
  const allowCopyFallback =
    renameCode === 'EXDEV' ||
    (process.platform === 'win32' && Boolean(renameCode && RETRYABLE_RENAME_CODES.has(renameCode)));

  if (!allowCopyFallback) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw lastRenameErr;
  }

  // Fallback on cross-volume EXDEV or persistent Windows AV/Obsidian destination lock
  try {
    assertNotSymlink(targetPath);
    fs.copyFileSync(tmpPath, targetPath);
    if (options?.mode !== undefined && process.platform !== 'win32') {
      fs.chmodSync(targetPath, options.mode);
    }
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
  }
  if (!fs.existsSync(targetPath)) {
    throw lastRenameErr;
  }
}
