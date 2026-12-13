import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import { formatLocalIsoTimestamp, toForwardSlash } from '../config.js';
import type { MemoryVisibility } from '../types.js';
import { parseMemoryMarkdown } from './frontmatter.js';

export type HistoryActionKind =
  | 'create'
  | 'update'
  | 'append'
  | 'patch'
  | 'merge_winner'
  | 'merge_loser'
  | 'supersede'
  | 'archive'
  | 'delete'
  | 'restore'
  | 'history_restore'
  | 'link'
  | 'log';

export interface RecordRevisionInput {
  noteId?: string;
  relPath: string;
  title: string;
  action: HistoryActionKind;
  message: string;
  sourceAgent?: string;
  beforeContent?: string | null;
  afterContent?: string | null;
  visibility?: MemoryVisibility;
  createdAt?: string;
}

export interface HistoryRevisionSummary {
  id: number;
  createdAt: string;
  noteId?: string;
  relPath: string;
  title: string;
  action: HistoryActionKind;
  message: string;
  sourceAgent: string;
  visibility: MemoryVisibility;
  hasBefore: boolean;
  hasAfter: boolean;
  beforeBytes?: number;
  afterBytes?: number;
}

export interface HistoryStats {
  historyPath: string;
  revisionCount: number;
  blobCount: number;
  compressedBytes: number;
  rawBytes: number;
  dbFileBytes: number;
}

export interface HistoryRevisionDetail {
  revision: HistoryRevisionSummary;
  diff: string;
  diffTruncated: boolean;
  canRestoreBefore: boolean;
  canRestoreAfter: boolean;
}

export interface HistoryPruneSummary {
  deletedRevisions: number;
  deletedBlobs: number;
  remainingRevisions: number;
  remainingCompressedBytes: number;
}

export interface HistoryDeleteSummary {
  deletedRevisions: number;
  deletedBlobs: number;
  remainingRevisions: number;
  remainingCompressedBytes: number;
}

const MAX_DIFF_CHARS = 16_000;
const MAX_LCS_LINES = 400;

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function isContentPrivate(content: string | null, relPath: string): boolean {
  if (content === null) return false;
  try {
    const parsed = parseMemoryMarkdown(content, relPath, relPath, {
      mtimeMs: 0,
      size: Buffer.byteLength(content, 'utf8'),
    });
    return parsed.meta.visibility === 'private';
  } catch {
    return false;
  }
}

/**
 * Lightweight zero-dependency line-level unified diff generator.
 * Uses exact LCS for typical Markdown notes (<= 400 lines) and gracefully degrades
 * to prefix/suffix trimming for unusually large files so UI stays instant.
 */
export function computeCompactLineDiff(
  beforeText: string | null,
  afterText: string | null,
  maxChars = MAX_DIFF_CHARS,
): { diff: string; truncated: boolean } {
  const a = beforeText !== null ? beforeText.replace(/\r\n/g, '\n').split('\n') : [];
  const b = afterText !== null ? afterText.replace(/\r\n/g, '\n').split('\n') : [];

  if (beforeText === null && afterText !== null) {
    const out = b.map((l) => `+ ${l}`).join('\n');
    return out.length > maxChars
      ? { diff: `${out.slice(0, maxChars)}\n... [truncated]`, truncated: true }
      : { diff: out, truncated: false };
  }
  if (beforeText !== null && afterText === null) {
    const out = a.map((l) => `- ${l}`).join('\n');
    return out.length > maxChars
      ? { diff: `${out.slice(0, maxChars)}\n... [truncated]`, truncated: true }
      : { diff: out, truncated: false };
  }
  if (beforeText === afterText) {
    return { diff: '(无文本内容变化)', truncated: false };
  }

  // Trim matching common prefix & suffix lines first
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);

  const lines: string[] = [];
  if (start > 0) {
    const ctxStart = Math.max(0, start - 2);
    lines.push(`@@ -${ctxStart + 1} +${ctxStart + 1} @@`);
    for (let i = ctxStart; i < start; i++) {
      lines.push(`  ${a[i]}`);
    }
  } else {
    lines.push('@@ -1 +1 @@');
  }

  if (midA.length <= MAX_LCS_LINES && midB.length <= MAX_LCS_LINES) {
    const m = midA.length;
    const n = midB.length;
    const dp = new Uint16Array((m + 1) * (n + 1));
    const idx = (i: number, j: number) => i * (n + 1) + j;
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) {
          dp[idx(i, j)] = (dp[idx(i + 1, j + 1)] ?? 0) + 1;
        } else {
          const down = dp[idx(i + 1, j)] ?? 0;
          const right = dp[idx(i, j + 1)] ?? 0;
          dp[idx(i, j)] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        lines.push(`  ${midA[i]}`);
        i++;
        j++;
      } else if ((dp[idx(i + 1, j)] ?? 0) >= (dp[idx(i, j + 1)] ?? 0)) {
        lines.push(`- ${midA[i]}`);
        i++;
      } else {
        lines.push(`+ ${midB[j]}`);
        j++;
      }
    }
    while (i < m) {
      lines.push(`- ${midA[i++]}`);
    }
    while (j < n) {
      lines.push(`+ ${midB[j++]}`);
    }
  } else {
    for (const line of midA) lines.push(`- ${line}`);
    for (const line of midB) lines.push(`+ ${line}`);
  }

  const tailStartA = endA + 1;
  const tailCtxEnd = Math.min(a.length, tailStartA + 2);
  for (let k = tailStartA; k < tailCtxEnd; k++) {
    lines.push(`  ${a[k]}`);
  }

  const joined = lines.join('\n');
  if (joined.length > maxChars) {
    return { diff: `${joined.slice(0, maxChars)}\n... [truncated]`, truncated: true };
  }
  return { diff: joined, truncated: false };
}

export class ObsidiaryHistoryDatabase {
  readonly dbPath: string;
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true });
      if (process.platform !== 'win32') {
        try {
          const base = path.basename(dir);
          if (base === '.obsidiary') {
            fs.chmodSync(dir, 0o700);
          } else if (base === 'history' && path.basename(path.dirname(dir)) === '.obsidiary') {
            fs.chmodSync(dir, 0o700);
            fs.chmodSync(path.dirname(dir), 0o700);
          }
        } catch {
          // Ignore chmod errors on restricted or virtual filesystems
        }
      }
    }

    const isExistingNonEmpty =
      dbPath !== ':memory:' && fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0;
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000;');
      let needsAutoVacuumMigration = false;
      if (isExistingNonEmpty) {
        const avRow = this.db.prepare('PRAGMA auto_vacuum;').get() as
          | { auto_vacuum?: number }
          | undefined;
        needsAutoVacuumMigration = Number(avRow?.auto_vacuum ?? 0) === 0;
      }
      this.db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
      if (needsAutoVacuumMigration) {
        try {
          this.db.exec('VACUUM;');
        } catch {
          // Ignore VACUUM contention if another process holds a lock
        }
      }
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.initSchema();
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // Ignore close errors during constructor failure cleanup
      }
      throw err;
    }
  }

  private runInImmediateTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors if SQLite already aborted the transaction
      }
      throw err;
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS blobs (
        sha256 TEXT PRIMARY KEY,
        raw_bytes INTEGER NOT NULL,
        compressed BLOB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        note_id TEXT,
        rel_path TEXT NOT NULL,
        title TEXT NOT NULL,
        action TEXT NOT NULL,
        message TEXT NOT NULL,
        source_agent TEXT NOT NULL,
        before_sha256 TEXT,
        after_sha256 TEXT,
        visibility TEXT NOT NULL DEFAULT 'shared'
      );

      CREATE INDEX IF NOT EXISTS idx_revisions_created ON revisions(created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_revisions_rel_path ON revisions(rel_path, id DESC);
      CREATE INDEX IF NOT EXISTS idx_revisions_note_id ON revisions(note_id, id DESC);
    `);
  }

  close(): void {
    this.db.close();
  }

  private putBlob(content: string, precomputedHash?: string): string {
    const hash = precomputedHash ?? sha256Hex(content);
    const existing = this.db
      .prepare('SELECT 1 FROM blobs WHERE sha256 = ?')
      .get(hash) as { 1: number } | undefined;
    if (existing) {
      return hash;
    }
    const rawBuf = Buffer.from(content, 'utf8');
    const compressed = zlib.gzipSync(rawBuf, { level: 6 });
    this.db
      .prepare('INSERT OR IGNORE INTO blobs (sha256, raw_bytes, compressed) VALUES (?, ?, ?)')
      .run(hash, rawBuf.byteLength, new Uint8Array(compressed));
    return hash;
  }

  private getBlob(hash: string | null): string | null {
    if (!hash) return null;
    const row = this.db
      .prepare('SELECT compressed FROM blobs WHERE sha256 = ?')
      .get(hash) as { compressed: Uint8Array } | undefined;
    if (!row?.compressed) return null;
    return zlib.gunzipSync(Buffer.from(row.compressed)).toString('utf8');
  }

  recordRevision(input: RecordRevisionInput): number | undefined {
    const beforeStr = input.beforeContent ?? null;
    const afterStr = input.afterContent ?? null;
    if (beforeStr === null && afterStr === null) {
      return undefined;
    }

    // Skip no-op revisions BEFORE inserting blobs so identical before/after never leaks orphan blobs
    if (beforeStr !== null && afterStr !== null && beforeStr === afterStr) {
      return undefined;
    }
    const beforeSha = beforeStr !== null ? sha256Hex(beforeStr) : null;
    const afterSha = afterStr !== null ? sha256Hex(afterStr) : null;
    if (beforeSha !== null && beforeSha === afterSha) {
      return undefined;
    }

    const cleanRelPath = toForwardSlash(input.relPath).replace(/^\/+/, '');
    const afterIsPrivate =
      input.visibility === 'private' || isContentPrivate(afterStr, cleanRelPath);
    const beforeIsPrivate = isContentPrivate(beforeStr, cleanRelPath);
    const effectiveVisibility: MemoryVisibility =
      afterIsPrivate || beforeIsPrivate ? 'private' : (input.visibility ?? 'shared');

    return this.runInImmediateTransaction(() => {
      if (beforeStr !== null && beforeSha !== null) {
        this.putBlob(beforeStr, beforeSha);
      }
      if (afterStr !== null && afterSha !== null) {
        this.putBlob(afterStr, afterSha);
      }

      const res = this.db
        .prepare(`
          INSERT INTO revisions (
            created_at, note_id, rel_path, title, action, message,
            source_agent, before_sha256, after_sha256, visibility
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.createdAt ?? formatLocalIsoTimestamp(),
          input.noteId ?? null,
          cleanRelPath,
          input.title,
          input.action,
          input.message,
          input.sourceAgent ?? 'obsidiary',
          beforeSha,
          afterSha,
          effectiveVisibility,
        );

      // When a note becomes private, retroactively upgrade all prior revisions so private content never leaks
      if (afterIsPrivate) {
        if (input.noteId) {
          this.db
            .prepare(
              "UPDATE revisions SET visibility = 'private' WHERE visibility != 'private' AND (note_id = ? OR LOWER(rel_path) = LOWER(?))",
            )
            .run(input.noteId, cleanRelPath);
        } else {
          this.db
            .prepare(
              "UPDATE revisions SET visibility = 'private' WHERE visibility != 'private' AND LOWER(rel_path) = LOWER(?)",
            )
            .run(cleanRelPath);
        }
      }

      return Number(res.lastInsertRowid);
    });
  }

  getStats(options?: { includePrivate?: boolean }): HistoryStats {
    const includePrivate = options?.includePrivate ?? true;
    const revRow = (
      includePrivate
        ? this.db.prepare('SELECT COUNT(*) AS cnt FROM revisions').get()
        : this.db.prepare("SELECT COUNT(*) AS cnt FROM revisions WHERE visibility != 'private'").get()
    ) as { cnt: number } | undefined;
    const blobRow = (
      includePrivate
        ? this.db
            .prepare(
              'SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(compressed)), 0) AS comp, COALESCE(SUM(raw_bytes), 0) AS raw FROM blobs',
            )
            .get()
        : this.db
            .prepare(`
              SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(compressed)), 0) AS comp, COALESCE(SUM(raw_bytes), 0) AS raw
              FROM blobs
              WHERE sha256 IN (
                SELECT before_sha256 FROM revisions WHERE visibility != 'private' AND before_sha256 IS NOT NULL
                UNION
                SELECT after_sha256 FROM revisions WHERE visibility != 'private' AND after_sha256 IS NOT NULL
              )
            `)
            .get()
    ) as { cnt: number; comp: number; raw: number } | undefined;
    let dbFileBytes = 0;
    try {
      dbFileBytes = fs.statSync(this.dbPath).size;
    } catch {
      dbFileBytes = 0;
    }
    return {
      historyPath: toForwardSlash(this.dbPath),
      revisionCount: revRow?.cnt ?? 0,
      blobCount: blobRow?.cnt ?? 0,
      compressedBytes: blobRow?.comp ?? 0,
      rawBytes: blobRow?.raw ?? 0,
      dbFileBytes,
    };
  }

  listRevisions(options?: {
    relPath?: string;
    query?: string;
    action?: string;
    actions?: string[];
    limit?: number;
    offset?: number;
    includePrivate?: boolean;
  }): {
    stats: HistoryStats;
    totalMatched: number;
    limit: number;
    offset: number;
    revisions: HistoryRevisionSummary[];
  } {
    const rawLimit = options?.limit;
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
        : 40;
    const rawOffset = options?.offset;
    const offset =
      typeof rawOffset === 'number' && Number.isFinite(rawOffset)
        ? Math.max(0, Math.floor(rawOffset))
        : 0;
    const includePrivate = Boolean(options?.includePrivate);
    const cleanRel = options?.relPath?.trim()
      ? toForwardSlash(options.relPath.trim()).replace(/^\/+/, '').toLowerCase()
      : undefined;
    const cleanQuery = options?.query?.trim().toLowerCase() || undefined;

    const actionGroups: Record<string, string[]> = {
      write: ['create', 'update', 'append', 'patch', 'log'],
      delete: ['delete', 'archive'],
      merge: ['merge_winner', 'merge_loser'],
      restore: ['restore', 'history_restore'],
    };
    const rawActions = [
      ...(Array.isArray(options?.actions) ? options.actions : []),
      ...(options?.action?.trim() ? [options.action.trim()] : []),
    ]
      .map((a) => a.trim().toLowerCase())
      .filter((a) => Boolean(a) && a !== 'all');
    const expandedActions = [
      ...new Set(rawActions.flatMap((a) => actionGroups[a] ?? [a])),
    ];

    const whereParts: string[] = [];
    const filterParams: (string | number)[] = [];
    if (!includePrivate) {
      whereParts.push("r.visibility != 'private'");
    }
    if (cleanRel) {
      whereParts.push('LOWER(r.rel_path) = ?');
      filterParams.push(cleanRel);
    }
    if (expandedActions.length > 0) {
      whereParts.push(`LOWER(r.action) IN (${expandedActions.map(() => '?').join(', ')})`);
      filterParams.push(...expandedActions);
    }
    if (cleanQuery) {
      const escaped = cleanQuery.replace(/[\\%_]/g, '\\$&');
      const likePattern = `%${escaped}%`;
      whereParts.push(
        "(LOWER(r.title) LIKE ? ESCAPE '\\' OR LOWER(r.rel_path) LIKE ? ESCAPE '\\' OR LOWER(r.message) LIKE ? ESCAPE '\\' OR LOWER(r.source_agent) LIKE ? ESCAPE '\\' OR LOWER(r.action) LIKE ? ESCAPE '\\')",
      );
      filterParams.push(likePattern, likePattern, likePattern, likePattern, likePattern);
    }
    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';

    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM revisions r ${whereSql}`)
      .get(...filterParams) as { cnt: number } | undefined;
    const totalMatched = countRow?.cnt ?? 0;

    const rows = this.db
      .prepare(`
        SELECT
          r.id, r.created_at, r.note_id, r.rel_path, r.title, r.action,
          r.message, r.source_agent, r.visibility,
          r.before_sha256, r.after_sha256,
          b1.raw_bytes AS before_bytes,
          b2.raw_bytes AS after_bytes
        FROM revisions r
        LEFT JOIN blobs b1 ON b1.sha256 = r.before_sha256
        LEFT JOIN blobs b2 ON b2.sha256 = r.after_sha256
        ${whereSql}
        ORDER BY r.id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...filterParams, limit, offset) as unknown as {
      id: number;
      created_at: string;
      note_id: string | null;
      rel_path: string;
      title: string;
      action: HistoryActionKind;
      message: string;
      source_agent: string;
      visibility: MemoryVisibility;
      before_sha256: string | null;
      after_sha256: string | null;
      before_bytes: number | null;
      after_bytes: number | null;
    }[];

    return {
      stats: this.getStats({ includePrivate: Boolean(options?.includePrivate) }),
      totalMatched,
      limit,
      offset,
      revisions: rows.map((r) => ({
        id: r.id,
        createdAt: r.created_at,
        ...(r.note_id ? { noteId: r.note_id } : {}),
        relPath: r.rel_path,
        title: r.title,
        action: r.action,
        message: r.message,
        sourceAgent: r.source_agent,
        visibility: r.visibility,
        hasBefore: Boolean(r.before_sha256),
        hasAfter: Boolean(r.after_sha256),
        ...(r.before_bytes !== null ? { beforeBytes: r.before_bytes } : {}),
        ...(r.after_bytes !== null ? { afterBytes: r.after_bytes } : {}),
      })),
    };
  }

  getRevisionDetail(
    id: number,
    options?: { includePrivate?: boolean },
  ): HistoryRevisionDetail | null {
    const row = this.db
      .prepare(`
        SELECT
          r.id, r.created_at, r.note_id, r.rel_path, r.title, r.action,
          r.message, r.source_agent, r.visibility,
          r.before_sha256, r.after_sha256,
          b1.raw_bytes AS before_bytes,
          b2.raw_bytes AS after_bytes
        FROM revisions r
        LEFT JOIN blobs b1 ON b1.sha256 = r.before_sha256
        LEFT JOIN blobs b2 ON b2.sha256 = r.after_sha256
        WHERE r.id = ?
      `)
      .get(id) as
      | {
          id: number;
          created_at: string;
          note_id: string | null;
          rel_path: string;
          title: string;
          action: HistoryActionKind;
          message: string;
          source_agent: string;
          visibility: MemoryVisibility;
          before_sha256: string | null;
          after_sha256: string | null;
          before_bytes: number | null;
          after_bytes: number | null;
        }
      | undefined;

    if (!row) return null;
    if (!options?.includePrivate && row.visibility === 'private') {
      throw new Error('该快照属于私密笔记，请勾选「包含私密」后查看。');
    }

    const beforeText = this.getBlob(row.before_sha256);
    const afterText = this.getBlob(row.after_sha256);
    const { diff, truncated } = computeCompactLineDiff(beforeText, afterText);

    return {
      revision: {
        id: row.id,
        createdAt: row.created_at,
        ...(row.note_id ? { noteId: row.note_id } : {}),
        relPath: row.rel_path,
        title: row.title,
        action: row.action,
        message: row.message,
        sourceAgent: row.source_agent,
        visibility: row.visibility,
        hasBefore: Boolean(row.before_sha256),
        hasAfter: Boolean(row.after_sha256),
        ...(row.before_bytes !== null ? { beforeBytes: row.before_bytes } : {}),
        ...(row.after_bytes !== null ? { afterBytes: row.after_bytes } : {}),
      },
      diff,
      diffTruncated: truncated,
      canRestoreBefore: beforeText !== null,
      canRestoreAfter: afterText !== null,
    };
  }

  getRevisionContent(
    id: number,
    side: 'before' | 'after',
    options?: { includePrivate?: boolean },
  ): { revision: HistoryRevisionSummary; content: string } {
    const row = this.db
      .prepare(`
        SELECT id, created_at, note_id, rel_path, title, action, message,
               source_agent, visibility, before_sha256, after_sha256
        FROM revisions
        WHERE id = ?
      `)
      .get(id) as
      | {
          id: number;
          created_at: string;
          note_id: string | null;
          rel_path: string;
          title: string;
          action: HistoryActionKind;
          message: string;
          source_agent: string;
          visibility: MemoryVisibility;
          before_sha256: string | null;
          after_sha256: string | null;
        }
      | undefined;

    if (!row) {
      throw new Error(`History revision not found: #${id}`);
    }
    if (!options?.includePrivate && row.visibility === 'private') {
      throw new Error('Refusing to restore private history revision without explicit local permission');
    }
    const targetSha = side === 'before' ? row.before_sha256 : row.after_sha256;
    const content = this.getBlob(targetSha);
    if (content === null) {
      throw new Error(`Revision #${id} has no ${side} snapshot content`);
    }

    return {
      revision: {
        id: row.id,
        createdAt: row.created_at,
        ...(row.note_id ? { noteId: row.note_id } : {}),
        relPath: row.rel_path,
        title: row.title,
        action: row.action,
        message: row.message,
        sourceAgent: row.source_agent,
        visibility: row.visibility,
        hasBefore: Boolean(row.before_sha256),
        hasAfter: Boolean(row.after_sha256),
      },
      content,
    };
  }

  private purgeOrphanBlobs(): number {
    const res = this.db
      .prepare(`
        DELETE FROM blobs
        WHERE sha256 NOT IN (
          SELECT before_sha256 FROM revisions WHERE before_sha256 IS NOT NULL
          UNION
          SELECT after_sha256 FROM revisions WHERE after_sha256 IS NOT NULL
        )
      `)
      .run();
    return Number(res.changes ?? 0);
  }

  /**
   * Selectively deletes specific revisions by ID in a single transaction,
   * purges newly orphaned compressed blobs, and respects the private visibility boundary.
   * Never touches any Markdown notes inside the Obsidian Vault.
   */
  deleteRevisions(
    ids: number[],
    options?: { includePrivate?: boolean },
  ): HistoryDeleteSummary {
    const cleanIds = [
      ...new Set(
        ids
          .map((n) => (typeof n === 'number' && Number.isFinite(n) ? Math.floor(n) : NaN))
          .filter((n) => Number.isInteger(n) && n > 0),
      ),
    ];

    if (cleanIds.length === 0) {
      const stats = this.getStats();
      return {
        deletedRevisions: 0,
        deletedBlobs: 0,
        remainingRevisions: stats.revisionCount,
        remainingCompressedBytes: stats.compressedBytes,
      };
    }

    const includePrivate = Boolean(options?.includePrivate);
    const delStmt = includePrivate
      ? this.db.prepare('DELETE FROM revisions WHERE id = ?')
      : this.db.prepare("DELETE FROM revisions WHERE id = ? AND visibility != 'private'");

    const { deletedRevisions, deletedBlobs } = this.runInImmediateTransaction(() => {
      let delRevs = 0;
      for (const id of cleanIds) {
        const res = delStmt.run(id);
        delRevs += Number(res.changes ?? 0);
      }
      const delBlobs = delRevs > 0 ? this.purgeOrphanBlobs() : 0;
      return { deletedRevisions: delRevs, deletedBlobs: delBlobs };
    });

    if (deletedRevisions > 0 || deletedBlobs > 0) {
      try {
        this.db.exec('PRAGMA incremental_vacuum;');
      } catch {
        // ignore vacuum contention
      }
    }

    const stats = this.getStats();
    return {
      deletedRevisions,
      deletedBlobs,
      remainingRevisions: stats.revisionCount,
      remainingCompressedBytes: stats.compressedBytes,
    };
  }

  /**
   * Enforces 3-dimensional retention caps so history.sqlite never grows unbounded:
   * 1. Per-note revision count cap (`maxRevisionsPerNote`)
   * 2. Age cutoff (`retentionDays`)
   * 3. Total compressed blob size soft cap (`maxTotalBytes`)
   */
  prune(policy: {
    maxRevisionsPerNote: number;
    retentionDays: number;
    maxTotalBytes: number;
    nowMs?: number;
  }): HistoryPruneSummary {
    const maxPerNote = Number.isFinite(policy.maxRevisionsPerNote)
      ? Math.max(1, Math.floor(policy.maxRevisionsPerNote))
      : 30;
    const retentionDays = Number.isFinite(policy.retentionDays)
      ? Math.max(1, Math.floor(policy.retentionDays))
      : 90;
    const maxTotalBytes = Number.isFinite(policy.maxTotalBytes)
      ? Math.max(64 * 1024, Math.floor(policy.maxTotalBytes))
      : 50 * 1024 * 1024;
    const nowMs =
      typeof policy.nowMs === 'number' && Number.isFinite(policy.nowMs)
        ? policy.nowMs
        : Date.now();

    const { deletedRevisions, deletedBlobs } = this.runInImmediateTransaction(() => {
      let delRevs = 0;

      // 1. Cap revisions per rel_path (keep newest `maxPerNote`)
      const groups = this.db
        .prepare('SELECT rel_path, COUNT(*) AS cnt FROM revisions GROUP BY rel_path HAVING cnt > ?')
        .all(maxPerNote) as unknown as { rel_path: string; cnt: number }[];

      for (const g of groups) {
        const del = this.db
          .prepare(`
            DELETE FROM revisions
            WHERE rel_path = ?
              AND id NOT IN (
                SELECT id FROM revisions WHERE rel_path = ? ORDER BY id DESC LIMIT ?
              )
          `)
          .run(g.rel_path, g.rel_path, maxPerNote);
        delRevs += Number(del.changes ?? 0);
      }

      // 2. Delete revisions older than retentionDays (comparing parsed timestamps accurately across offsets)
      const cutoffMs = nowMs - retentionDays * 24 * 60 * 60 * 1000;
      const allDates = this.db
        .prepare('SELECT id, created_at FROM revisions ORDER BY id ASC')
        .all() as unknown as { id: number; created_at: string }[];
      const expiredIds: number[] = [];
      for (const row of allDates) {
        const ts = Date.parse(row.created_at);
        if (Number.isFinite(ts) && ts < cutoffMs) {
          expiredIds.push(row.id);
        }
      }
      if (expiredIds.length > 0) {
        const delStmt = this.db.prepare('DELETE FROM revisions WHERE id = ?');
        for (const id of expiredIds) {
          const res = delStmt.run(id);
          delRevs += Number(res.changes ?? 0);
        }
      }

      let delBlobs = this.purgeOrphanBlobs();

      // 3. Enforce total compressed byte budget by trimming oldest revisions in batches
      let guard = 0;
      while (guard < 250) {
        guard++;
        const compRow = this.db
          .prepare('SELECT COALESCE(SUM(LENGTH(compressed)), 0) AS comp FROM blobs')
          .get() as { comp: number } | undefined;
        if ((compRow?.comp ?? 0) <= maxTotalBytes) break;

        const countRow = this.db
          .prepare('SELECT COUNT(*) AS cnt FROM revisions')
          .get() as { cnt: number } | undefined;
        const remaining = countRow?.cnt ?? 0;
        if (remaining === 0) break;

        const batchSize = remaining > 200 ? 100 : 10;
        const oldest = this.db
          .prepare('SELECT id FROM revisions ORDER BY id ASC LIMIT ?')
          .all(batchSize) as unknown as { id: number }[];
        if (oldest.length === 0) break;

        const placeholders = oldest.map(() => '?').join(', ');
        const del = this.db
          .prepare(`DELETE FROM revisions WHERE id IN (${placeholders})`)
          .run(...oldest.map((o) => o.id));
        delRevs += Number(del.changes ?? 0);
        delBlobs += this.purgeOrphanBlobs();
      }

      return { deletedRevisions: delRevs, deletedBlobs: delBlobs };
    });

    if (deletedRevisions > 0 || deletedBlobs > 0) {
      try {
        this.db.exec('PRAGMA incremental_vacuum;');
      } catch {
        // ignore vacuum contention
      }
    }

    const stats = this.getStats();
    return {
      deletedRevisions,
      deletedBlobs,
      remainingRevisions: stats.revisionCount,
      remainingCompressedBytes: stats.compressedBytes,
    };
  }
}
