import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const STALE_LOCK_MS = 15_000;
const MAX_WAIT_MS = 10_000;

function sleepSync(ms: number): void {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

export function withVaultWriteLock<T>(lockPath: string, fn: () => T): T {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + MAX_WAIT_MS;
  let acquired = false;

  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      const payload = JSON.stringify({ pid: process.pid, createdAt: Date.now() });
      fs.writeFileSync(fd, payload, 'utf8');
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
      // Check if existing lock is stale
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      sleepSync(25 + Math.floor(Math.random() * 45));
    }
  }

  if (!acquired) {
    throw new Error(`Timed out waiting for Vault write lock at ${lockPath}`);
  }

  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore unlock races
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
  options?: { tmpDir?: string },
): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const stageDir = options?.tmpDir ? path.resolve(options.tmpDir) : dir;
  fs.mkdirSync(stageDir, { recursive: true });
  const tmpName = `.${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = path.join(stageDir, tmpName);
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    // Fallback on cross-volume EXDEV or Windows when destination is briefly scanned by AV/Obsidian/Cloud Sync
    try {
      fs.copyFileSync(tmpPath, targetPath);
    } finally {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
    if (!fs.existsSync(targetPath)) {
      throw err;
    }
  }
}
