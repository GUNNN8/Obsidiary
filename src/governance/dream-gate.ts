import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { formatLocalIsoTimestamp } from '../config.js';
import type { ObsidiaryDatabase } from '../index/db.js';
import type { DreamGateCheckResult, DreamPendingPayload } from '../types.js';
import { atomicWriteFileSync, readLastWriteActivityMs, withVaultWriteLock } from '../vault/lock.js';

export interface DreamGateOptions {
  minHours?: number;
  scanThrottleMinutes?: number;
  minChangedNotes?: number;
  minPendingDaily?: number;
  quiescenceSeconds?: number;
  staleLockMs?: number;
  excludeLocalOnly?: boolean;
  skipLockCheck?: boolean;
  nowMs?: number;
  recordScanThrottle?: boolean;
}

interface DreamLockPayload {
  pid: number;
  nonce?: string;
  startedAt: number;
  prevLastDreamAt?: string;
}

interface DreamSpawnLockPayload {
  pid: number;
  nonce: string;
  createdAt: number;
}

const DEFAULT_MIN_HOURS = 24;
const DEFAULT_SCAN_THROTTLE_MINUTES = 10;
const DEFAULT_MIN_CHANGED_NOTES = 5;
const DEFAULT_MIN_PENDING_DAILY = 3;
const DEFAULT_STALE_LOCK_MS = 60 * 60 * 1000; // 1 hour
const DEFAULT_SPAWN_LOCK_TTL_MS = 90 * 1000; // 90 seconds
const UNPARSEABLE_LOCK_GRACE_MS = 5 * 1000; // 5 seconds grace for 2-syscall open+write window

export function getDreamLockPath(vaultPath: string): string {
  return path.join(vaultPath, '.obsidiary', '.dream.lock');
}

export function getDreamSpawnLockPath(vaultPath: string): string {
  return path.join(vaultPath, '.obsidiary', '.dream-spawn.lock');
}

export function getDreamPendingPath(vaultPath: string): string {
  return path.join(vaultPath, '.obsidiary', 'dream-pending.json');
}

export function getDreamWorkerLogPath(vaultPath: string): string {
  return path.join(vaultPath, '.obsidiary', 'dream-worker.log');
}

export function getDailyPromotedMetaKey(relPath: string): string {
  return `daily_promoted:${relPath.replace(/\\/g, '/').toLowerCase()}`;
}

export function isDailyAlreadyPromoted(
  database: ObsidiaryDatabase,
  relPath: string,
  contentHash: string,
): boolean {
  if (!contentHash) return false;
  const saved = getMetaValue(database, getDailyPromotedMetaKey(relPath));
  return saved === contentHash;
}

export function markDailyPromotedInMeta(
  database: ObsidiaryDatabase,
  relPath: string,
  contentHash: string,
): void {
  if (!contentHash) return;
  setMetaValue(database, getDailyPromotedMetaKey(relPath), contentHash);
}

export function checkWriteQuiescence(
  vaultPath: string,
  quiescenceSeconds: number,
  nowMs = Date.now(),
): { quiet: boolean; secondsSinceLastWrite?: number; remainingMs: number } {
  if (quiescenceSeconds <= 0) {
    return { quiet: true, remainingMs: 0 };
  }
  const lastWriteMs = readLastWriteActivityMs(vaultPath);
  if (lastWriteMs === undefined || nowMs < lastWriteMs) {
    return { quiet: true, remainingMs: 0 };
  }
  const elapsedMs = nowMs - lastWriteMs;
  const requiredMs = quiescenceSeconds * 1000;
  if (elapsedMs < requiredMs) {
    return {
      quiet: false,
      secondsSinceLastWrite: Number((elapsedMs / 1000).toFixed(1)),
      remainingMs: requiredMs - elapsedMs,
    };
  }
  return {
    quiet: true,
    secondsSinceLastWrite: Number((elapsedMs / 1000).toFixed(1)),
    remainingMs: 0,
  };
}

export function readDreamPending(vaultPath: string, nowMs = Date.now()): DreamPendingPayload | null {
  const pendingPath = getDreamPendingPath(vaultPath);
  if (!fs.existsSync(pendingPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(pendingPath, 'utf8')) as DreamPendingPayload;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.workItemsCount !== 'number') {
      return null;
    }
    const expMs = Date.parse(parsed.expiresAt);
    if (Number.isFinite(expMs) && nowMs > expMs) {
      clearDreamPending(vaultPath);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function writeDreamPending(vaultPath: string, payload: DreamPendingPayload): void {
  const pendingPath = getDreamPendingPath(vaultPath);
  const tmpDir = path.join(vaultPath, '.obsidiary', '.tmp');
  atomicWriteFileSync(pendingPath, JSON.stringify(payload, null, 2) + '\n', { tmpDir });
}

export function clearDreamPending(vaultPath: string): void {
  const pendingPath = getDreamPendingPath(vaultPath);
  try {
    if (fs.existsSync(pendingPath)) {
      fs.unlinkSync(pendingPath);
    }
  } catch {
    // ignore cleanup race
  }
}

export function isDreamPendingNotifyDue(
  pending: DreamPendingPayload,
  throttleHours = 6,
  nowMs = Date.now(),
): boolean {
  if (!pending.notifiedAt) return true;
  const notifiedMs = Date.parse(pending.notifiedAt);
  if (!Number.isFinite(notifiedMs)) return true;
  return nowMs - notifiedMs >= throttleHours * 60 * 60 * 1000;
}

export function markDreamPendingNotified(vaultPath: string, nowMs = Date.now()): void {
  const current = readDreamPending(vaultPath, nowMs);
  if (!current) return;
  writeDreamPending(vaultPath, {
    ...current,
    notifiedAt: formatLocalIsoTimestamp(new Date(nowMs)),
  });
}

/**
 * Atomically checks and claims a Tier-2 Dream pending notification under lock
 * so concurrent SessionStart / DSH turns do not spawn duplicate Tier-2 subagents.
 */
export function claimDreamPendingNotification(
  vaultPath: string,
  throttleHours = 6,
  nowMs = Date.now(),
): DreamPendingPayload | null {
  const pendingPath = getDreamPendingPath(vaultPath);
  if (!fs.existsSync(pendingPath)) return null;
  try {
    return withVaultWriteLock(`${pendingPath}.lock`, () => {
      const current = readDreamPending(vaultPath, nowMs);
      if (!current) return null;
      if (!isDreamPendingNotifyDue(current, throttleHours, nowMs)) {
        return null;
      }
      writeDreamPending(vaultPath, {
        ...current,
        notifiedAt: formatLocalIsoTimestamp(new Date(nowMs)),
      });
      return current;
    });
  } catch {
    return null;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function readLockPayload(lockPath: string): DreamLockPayload | null {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as DreamLockPayload;
    if (parsed && typeof parsed.pid === 'number' && typeof parsed.startedAt === 'number') {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function readSpawnLockPayload(lockPath: string): DreamSpawnLockPayload | null {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as DreamSpawnLockPayload;
    if (
      parsed &&
      typeof parsed.pid === 'number' &&
      typeof parsed.createdAt === 'number' &&
      typeof parsed.nonce === 'string'
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function writeExclusiveLockFile(lockPath: string, payloadJson: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, payloadJson, 'utf8');
    return true;
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
      fd = undefined;
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore cleanup error
      }
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    throw err;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function reclaimLockFileAtomically(lockPath: string): 'reclaimed' | 'already_gone' | 'failed' {
  const reclaimPath = `${lockPath}.reclaim-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lockPath, reclaimPath);
    try {
      fs.unlinkSync(reclaimPath);
    } catch {
      // ignore unlink error on renamed aside file
    }
    return 'reclaimed';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return 'already_gone';
    }
    try {
      fs.unlinkSync(lockPath);
      return 'reclaimed';
    } catch (unlinkErr) {
      return (unlinkErr as NodeJS.ErrnoException).code === 'ENOENT' ? 'already_gone' : 'failed';
    }
  }
}

function inspectLockState(
  lockPath: string,
  staleLockMs: number,
  nowMs: number,
  reclaimStale: boolean,
): { busy: boolean; holderPid?: number; staleReclaimed: boolean } {
  let statMtime = 0;
  try {
    statMtime = fs.statSync(lockPath).mtimeMs;
  } catch {
    return { busy: false, staleReclaimed: false };
  }

  const payload = readLockPayload(lockPath);
  if (!payload) {
    // Eliminate 2-syscall open('wx') + writeFileSync race: treat young unparseable lock as busy
    if (nowMs - statMtime < UNPARSEABLE_LOCK_GRACE_MS) {
      return { busy: true, staleReclaimed: false };
    }
    if (reclaimStale) {
      const outcome = reclaimLockFileAtomically(lockPath);
      return {
        busy: outcome === 'failed',
        staleReclaimed: outcome === 'reclaimed',
      };
    }
    return { busy: false, staleReclaimed: true };
  }

  const ageMs = nowMs - payload.startedAt;
  const alive = isProcessAlive(payload.pid);

  // Fix Claude Code's stale-PID bug: reclaim immediately if holder PID is dead OR lock is older than staleLockMs
  if (!alive || ageMs >= staleLockMs) {
    if (reclaimStale) {
      const outcome = reclaimLockFileAtomically(lockPath);
      return {
        busy: outcome === 'failed',
        ...(outcome === 'failed' ? { holderPid: payload.pid } : {}),
        staleReclaimed: outcome === 'reclaimed',
      };
    }
    return { busy: false, staleReclaimed: true };
  }

  return { busy: true, holderPid: payload.pid, staleReclaimed: false };
}

function inspectSpawnLockState(
  spawnLockPath: string,
  ttlMs: number,
  nowMs: number,
  reclaimStale: boolean,
): { busy: boolean; holderPid?: number; staleReclaimed: boolean } {
  let statMtime = 0;
  try {
    statMtime = fs.statSync(spawnLockPath).mtimeMs;
  } catch {
    return { busy: false, staleReclaimed: false };
  }

  const payload = readSpawnLockPayload(spawnLockPath);
  if (!payload) {
    if (nowMs - statMtime < UNPARSEABLE_LOCK_GRACE_MS) {
      return { busy: true, staleReclaimed: false };
    }
    if (reclaimStale) {
      const outcome = reclaimLockFileAtomically(spawnLockPath);
      return {
        busy: outcome === 'failed',
        staleReclaimed: outcome === 'reclaimed',
      };
    }
    return { busy: false, staleReclaimed: true };
  }

  const ageMs = nowMs - payload.createdAt;
  const alive = isProcessAlive(payload.pid);
  if (!alive || ageMs >= ttlMs) {
    if (reclaimStale) {
      const outcome = reclaimLockFileAtomically(spawnLockPath);
      return {
        busy: outcome === 'failed',
        ...(outcome === 'failed' ? { holderPid: payload.pid } : {}),
        staleReclaimed: outcome === 'reclaimed',
      };
    }
    return { busy: false, staleReclaimed: true };
  }

  return { busy: true, holderPid: payload.pid, staleReclaimed: false };
}

function getMetaValue(database: ObsidiaryDatabase, key: string): string | undefined {
  const row = database.db
    .prepare('SELECT value FROM meta_info WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row?.value;
}

export function setMetaValue(database: ObsidiaryDatabase, key: string, value: string | undefined): void {
  if (value === undefined) {
    database.db.prepare('DELETE FROM meta_info WHERE key = ?').run(key);
    return;
  }
  database.db
    .prepare(
      'INSERT INTO meta_info (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(key, value);
}

/**
 * Evaluates Claude Code-inspired 4-stage Auto-Dream gates from cheapest to most expensive:
 * 1. Time gate (minHours since last_dream_at)
 * 2. Scan throttle (min minutes between unsuccessful signal scans)
 * 3. Signal gate (changedNotes >= minChangedNotes || pendingDaily >= minPendingDaily)
 * 4. Process lock gate (.obsidiary/.dream.lock with live-PID + 1h stale recovery)
 */
export function evaluateDreamGate(
  vaultPath: string,
  database: ObsidiaryDatabase,
  options?: DreamGateOptions,
): DreamGateCheckResult {
  const nowMs = options?.nowMs ?? Date.now();
  const minHours = options?.minHours ?? DEFAULT_MIN_HOURS;
  const scanThrottleMinutes = options?.scanThrottleMinutes ?? DEFAULT_SCAN_THROTTLE_MINUTES;
  const minChangedNotes = options?.minChangedNotes ?? DEFAULT_MIN_CHANGED_NOTES;
  const minPendingDaily = options?.minPendingDaily ?? DEFAULT_MIN_PENDING_DAILY;
  const quiescenceSeconds = options?.quiescenceSeconds ?? 0;
  const staleLockMs = options?.staleLockMs ?? DEFAULT_STALE_LOCK_MS;

  const lastDreamAt = getMetaValue(database, 'last_dream_at');
  const lastDreamMs = lastDreamAt ? Date.parse(lastDreamAt) : NaN;
  const hoursSinceLastDream = Number.isFinite(lastDreamMs)
    ? Math.max(0, Number(((nowMs - lastDreamMs) / (60 * 60 * 1000)).toFixed(2)))
    : undefined;

  // Gate 0 (optional for background workers): Write quiescence cooldown to avoid cloud-sync / burst-write races
  if (quiescenceSeconds > 0) {
    const quiescence = checkWriteQuiescence(vaultPath, quiescenceSeconds, nowMs);
    if (!quiescence.quiet) {
      return {
        eligible: false,
        blockedBy: 'write_quiescence',
        reason: `写入静默冷却中（距上次写入 ${quiescence.secondsSinceLastWrite ?? 0}s，需静默 ${quiescenceSeconds}s）`,
        ...(lastDreamAt ? { lastDreamAt, hoursSinceLastDream } : {}),
        minHours,
        scanThrottleMinutes,
        changedNotesSinceLastDream: 0,
        minChangedNotes,
        pendingDailyCount: 0,
        minPendingDaily,
        quiescenceSeconds,
        secondsSinceLastWrite: quiescence.secondsSinceLastWrite,
      };
    }
  }

  // Gate 1: Cheapest check — time elapsed since last_dream_at
  if (hoursSinceLastDream !== undefined && hoursSinceLastDream < minHours) {
    return {
      eligible: false,
      blockedBy: 'time_gate',
      reason: `距上次 Dream 仅 ${hoursSinceLastDream} 小时（需满 ${minHours} 小时）`,
      lastDreamAt,
      hoursSinceLastDream,
      minHours,
      scanThrottleMinutes,
      changedNotesSinceLastDream: 0,
      minChangedNotes,
      pendingDailyCount: 0,
      minPendingDaily,
    };
  }

  // Gate 2: Scan throttle (avoid repeated DB/signal scans when time gate passed but signal was too small)
  const lastScanAt = getMetaValue(database, 'last_dream_scan_at');
  const lastScanMs = lastScanAt ? Date.parse(lastScanAt) : NaN;
  if (Number.isFinite(lastScanMs) && scanThrottleMinutes > 0) {
    const minsSinceScan = (nowMs - lastScanMs) / (60 * 1000);
    if (minsSinceScan >= 0 && minsSinceScan < scanThrottleMinutes) {
      return {
        eligible: false,
        blockedBy: 'scan_throttle',
        reason: `距上次门控检查仅 ${minsSinceScan.toFixed(1)} 分钟（节流窗口 ${scanThrottleMinutes} 分钟）`,
        ...(lastDreamAt ? { lastDreamAt, hoursSinceLastDream } : {}),
        minHours,
        scanThrottleMinutes,
        changedNotesSinceLastDream: 0,
        minChangedNotes,
        pendingDailyCount: 0,
        minPendingDaily,
      };
    }
  }

  // Gate 3: Delta signal gate (cheap SQL count against last_dream_at watermark; skips already-promoted daily logs)
  const visibilityClause = options?.excludeLocalOnly
    ? "visibility NOT IN ('private', 'local-only')"
    : "visibility != 'private'";
  const dailyRows = database.db
    .prepare(
      `SELECT rel_path, content_hash FROM notes WHERE LOWER(rel_path) LIKE '00-inbox/daily/%' AND status = 'active' AND ${visibilityClause}`,
    )
    .all() as unknown as { rel_path: string; content_hash: string }[];
  let pendingDailyCount = 0;
  for (const row of dailyRows) {
    if (!isDailyAlreadyPromoted(database, row.rel_path, row.content_hash)) {
      pendingDailyCount++;
    }
  }

  const totalEvergreenRow = database.db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM notes WHERE status = 'active' AND ${visibilityClause} AND LOWER(rel_path) NOT LIKE '90-archive/%' AND LOWER(rel_path) NOT LIKE '00-inbox/%' AND LOWER(rel_path) != 'welcome.md'`,
    )
    .get() as { cnt: number } | undefined;
  const totalActiveEvergreenNotes = totalEvergreenRow?.cnt ?? 0;

  let effectiveMinChanged = minChangedNotes;
  if (
    minChangedNotes <= DEFAULT_MIN_CHANGED_NOTES &&
    totalActiveEvergreenNotes >= 1 &&
    totalActiveEvergreenNotes < minChangedNotes
  ) {
    effectiveMinChanged = !lastDreamAt
      ? 1
      : totalActiveEvergreenNotes <= 3
        ? 1
        : 2;
  }

  let changedNotesSinceLastDream = 0;
  if (lastDreamAt) {
    const changedRow = database.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM notes WHERE status = 'active' AND ${visibilityClause} AND LOWER(rel_path) NOT LIKE '90-archive/%' AND updated > ?`,
      )
      .get(lastDreamAt) as { cnt: number } | undefined;
    changedNotesSinceLastDream = changedRow?.cnt ?? 0;
  } else {
    const activeRow = database.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM notes WHERE status = 'active' AND ${visibilityClause} AND LOWER(rel_path) NOT LIKE '90-archive/%'`,
      )
      .get() as { cnt: number } | undefined;
    changedNotesSinceLastDream = activeRow?.cnt ?? 0;
  }

  if (changedNotesSinceLastDream < effectiveMinChanged && pendingDailyCount < minPendingDaily) {
    if (options?.recordScanThrottle !== false) {
      try {
        setMetaValue(database, 'last_dream_scan_at', formatLocalIsoTimestamp(new Date(nowMs)));
      } catch {
        // ignore read-only contention
      }
    }
    return {
      eligible: false,
      blockedBy: 'signal_gate',
      reason: `增量信号不足（变更笔记 ${changedNotesSinceLastDream}/${effectiveMinChanged}，待整理流水 ${pendingDailyCount}/${minPendingDaily}）`,
      ...(lastDreamAt ? { lastDreamAt, hoursSinceLastDream } : {}),
      minHours,
      scanThrottleMinutes,
      changedNotesSinceLastDream,
      minChangedNotes: effectiveMinChanged,
      pendingDailyCount,
      minPendingDaily,
    };
  }

  // Gate 4: Exclusive lock inspection (with dead-PID & stale detection across .dream.lock and .dream-spawn.lock)
  let staleLockReclaimed = false;
  if (!options?.skipLockCheck) {
    const lockPath = getDreamLockPath(vaultPath);
    const lockState = inspectLockState(lockPath, staleLockMs, nowMs, false);
    if (lockState.busy) {
      return {
        eligible: false,
        blockedBy: 'lock_busy',
        reason: `已有 Dream 进程正在运行（PID ${lockState.holderPid ?? 'unknown'}）`,
        ...(lastDreamAt ? { lastDreamAt, hoursSinceLastDream } : {}),
        minHours,
        scanThrottleMinutes,
        changedNotesSinceLastDream,
        minChangedNotes: effectiveMinChanged,
        pendingDailyCount,
        minPendingDaily,
        ...(lockState.holderPid !== undefined ? { lockHolderPid: lockState.holderPid } : {}),
      };
    }

    const spawnLockPath = getDreamSpawnLockPath(vaultPath);
    const spawnLockState = inspectSpawnLockState(spawnLockPath, DEFAULT_SPAWN_LOCK_TTL_MS, nowMs, false);
    if (spawnLockState.busy) {
      return {
        eligible: false,
        blockedBy: 'lock_busy',
        reason: `已有 Dream Worker 正在启动或静默等待中（PID ${spawnLockState.holderPid ?? 'unknown'}）`,
        ...(lastDreamAt ? { lastDreamAt, hoursSinceLastDream } : {}),
        minHours,
        scanThrottleMinutes,
        changedNotesSinceLastDream,
        minChangedNotes: effectiveMinChanged,
        pendingDailyCount,
        minPendingDaily,
        ...(spawnLockState.holderPid !== undefined ? { lockHolderPid: spawnLockState.holderPid } : {}),
      };
    }
    staleLockReclaimed = lockState.staleReclaimed || spawnLockState.staleReclaimed;
  }

  return {
    eligible: true,
    reason: `满足全部 4 道门控（变更 ${changedNotesSinceLastDream} 篇，待整理流水 ${pendingDailyCount} 篇）`,
    ...(lastDreamAt ? { lastDreamAt, hoursSinceLastDream } : {}),
    minHours,
    scanThrottleMinutes,
    changedNotesSinceLastDream,
    minChangedNotes: effectiveMinChanged,
    pendingDailyCount,
    minPendingDaily,
    ...(staleLockReclaimed ? { staleLockReclaimed: true } : {}),
  };
}

export interface DreamSpawnLockHandle {
  lockPath: string;
  nonce: string;
  updateChildPid(childPid: number): void;
  release(): void;
}

export function acquireDreamSpawnLock(
  vaultPath: string,
  options?: { staleLockMs?: number; spawnLockTtlMs?: number; nowMs?: number },
): DreamSpawnLockHandle | null {
  const nowMs = options?.nowMs ?? Date.now();
  const staleLockMs = options?.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const spawnLockTtlMs = options?.spawnLockTtlMs ?? DEFAULT_SPAWN_LOCK_TTL_MS;
  const dreamLockPath = getDreamLockPath(vaultPath);
  const spawnLockPath = getDreamSpawnLockPath(vaultPath);
  fs.mkdirSync(path.dirname(spawnLockPath), { recursive: true });

  // Never spawn if an active .dream.lock is already held
  const dreamLockState = inspectLockState(dreamLockPath, staleLockMs, nowMs, false);
  if (dreamLockState.busy) {
    return null;
  }

  const spawnLockState = inspectSpawnLockState(spawnLockPath, spawnLockTtlMs, nowMs, true);
  if (spawnLockState.busy) {
    return null;
  }

  const nonce = crypto.randomBytes(8).toString('hex');
  const payload: DreamSpawnLockPayload = {
    pid: process.pid,
    nonce,
    createdAt: nowMs,
  };

  if (!writeExclusiveLockFile(spawnLockPath, JSON.stringify(payload))) {
    return null;
  }

  let released = false;
  return {
    lockPath: spawnLockPath,
    nonce,
    updateChildPid(childPid: number) {
      if (released || !Number.isInteger(childPid) || childPid <= 0) return;
      let fd: number | undefined;
      try {
        // 'r+' opens only if file still exists; never resurrects a lock already cleared by the worker
        fd = fs.openSync(spawnLockPath, 'r+');
        const currentRaw = fs.readFileSync(fd, 'utf8');
        const current = JSON.parse(currentRaw) as DreamSpawnLockPayload;
        if (!current || current.nonce !== nonce) return;
        const updated = Buffer.from(
          JSON.stringify({ pid: childPid, nonce, createdAt: nowMs }),
          'utf8',
        );
        fs.writeSync(fd, updated, 0, updated.length, 0);
        fs.ftruncateSync(fd, updated.length);
      } catch {
        // Ignore if worker already took over and cleaned up .dream-spawn.lock
      } finally {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {
            // ignore close error
          }
        }
      }
    },
    release() {
      if (released) return;
      released = true;
      try {
        const onDisk = readSpawnLockPayload(spawnLockPath);
        if (onDisk && onDisk.nonce === nonce) {
          fs.unlinkSync(spawnLockPath);
        }
      } catch {
        // ignore unlock race
      }
    },
  };
}

export function clearDreamSpawnLock(
  vaultPath: string,
  options?: { onlyIfPid?: number },
): void {
  const spawnLockPath = getDreamSpawnLockPath(vaultPath);
  try {
    if (!fs.existsSync(spawnLockPath)) return;
    if (options?.onlyIfPid !== undefined) {
      const onDisk = readSpawnLockPayload(spawnLockPath);
      if (!onDisk || onDisk.pid !== options.onlyIfPid) return;
    }
    fs.unlinkSync(spawnLockPath);
  } catch {
    // ignore cleanup race
  }
}

export interface DreamLockHandle {
  lockPath: string;
  nonce: string;
  prevLastDreamAt?: string;
  staleReclaimed: boolean;
  release(options?: { rollbackWatermark?: boolean; database?: ObsidiaryDatabase }): void;
}

export function acquireDreamLock(
  vaultPath: string,
  database: ObsidiaryDatabase,
  options?: { staleLockMs?: number; nowMs?: number },
): DreamLockHandle | null {
  const nowMs = options?.nowMs ?? Date.now();
  const staleLockMs = options?.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const lockPath = getDreamLockPath(vaultPath);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const prevLastDreamAt = getMetaValue(database, 'last_dream_at');
  const state = inspectLockState(lockPath, staleLockMs, nowMs, true);
  if (state.busy) {
    return null;
  }

  const nonce = crypto.randomBytes(8).toString('hex');
  const payload: DreamLockPayload = {
    pid: process.pid,
    nonce,
    startedAt: nowMs,
    ...(prevLastDreamAt ? { prevLastDreamAt } : {}),
  };

  if (!writeExclusiveLockFile(lockPath, JSON.stringify(payload))) {
    return null;
  }

  let released = false;
  return {
    lockPath,
    nonce,
    prevLastDreamAt,
    staleReclaimed: state.staleReclaimed,
    release(releaseOpts) {
      if (released) return;
      released = true;
      if (releaseOpts?.rollbackWatermark && releaseOpts.database) {
        try {
          setMetaValue(releaseOpts.database, 'last_dream_at', prevLastDreamAt);
        } catch {
          // ignore rollback error
        }
      }
      try {
        const onDisk = readLockPayload(lockPath);
        if (onDisk && onDisk.pid === payload.pid && onDisk.nonce === nonce) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // ignore unlock race
      }
    },
  };
}
