import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { normalizeFsPath, toForwardSlash, type ObsidiaryConfig } from '../config.js';
import type { MemoryRelation, ParsedMemoryNote } from '../types.js';
import {
  deriveFallbackId,
  normalizeWikilinkTarget,
  parseMemoryMarkdown,
} from '../vault/frontmatter.js';
import { listVaultMarkdownFiles } from '../vault/store.js';
import type { ObsidiaryDatabase } from './db.js';
import {
  rebuildAllEntityMentions,
  removeEntityMentionsForNote,
  syncEntityMentionsForNote,
} from './mentions.js';
import { tokenizeForFts } from './tokenizer.js';

const IS_CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

function relPathKey(relPath: string): string {
  const norm = toForwardSlash(relPath);
  return IS_CASE_INSENSITIVE_FS ? norm.toLowerCase() : norm;
}

function safeRollback(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK');
  } catch {
    // ignore rollback error if SQLite already aborted the transaction
  }
}

export interface SyncSummary {
  totalFiles: number;
  indexed: number;
  removed: number;
  unchanged: number;
  edgesResolved: number;
  durationMs: number;
}

interface ExistingRow {
  id: string;
  rel_path: string;
  mtime_ms: number;
  size: number;
  content_hash: string;
}

interface IndexStatements {
  findIdsByRelPath: StatementSync;
  deleteNote: StatementSync;
  deleteFts: StatementSync;
  deleteTri: StatementSync;
  deleteEdges: StatementSync;
  deleteRoutes: StatementSync;
  deleteEmbeddings: StatementSync;
  clearIncomingEdges: StatementSync;
  updateRelPath: StatementSync;
  upsertNote: StatementSync;
  insertFts: StatementSync;
  insertTri: StatementSync;
  insertEdge: StatementSync;
  insertRoute: StatementSync;
}

function prepareIndexStatements(db: DatabaseSync): IndexStatements {
  return {
    findIdsByRelPath: IS_CASE_INSENSITIVE_FS
      ? db.prepare('SELECT id FROM notes WHERE LOWER(rel_path) = LOWER(?)')
      : db.prepare('SELECT id FROM notes WHERE rel_path = ?'),
    deleteNote: db.prepare('DELETE FROM notes WHERE id = ?'),
    deleteFts: db.prepare('DELETE FROM notes_fts WHERE note_id = ?'),
    deleteTri: db.prepare('DELETE FROM notes_trigram WHERE note_id = ?'),
    deleteEdges: db.prepare('DELETE FROM edges WHERE src_id = ?'),
    deleteRoutes: db.prepare('DELETE FROM workspace_routes WHERE note_id = ?'),
    deleteEmbeddings: db.prepare('DELETE FROM note_embeddings WHERE note_id = ?'),
    clearIncomingEdges: db.prepare('UPDATE edges SET dst_id = NULL WHERE dst_id = ?'),
    updateRelPath: db.prepare('UPDATE notes SET rel_path = ? WHERE id = ?'),
    upsertNote: db.prepare(`
      INSERT OR REPLACE INTO notes (
        id, rel_path, title, title_lower, stem_lower, type, domain, project,
        visibility, status, pinned, confidence, summary, context, consolidation_count,
        body, observations_text, tags_json, anchors_json, workspace_paths_json,
        valid_from, valid_until, superseded_by, source_agent, created, updated,
        verified_at, mtime_ms, size, content_hash, has_frontmatter
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
    `),
    insertFts: db.prepare(`
      INSERT INTO notes_fts (
        note_id, title_tokens, tags_tokens, observations_tokens, summary_tokens, body_tokens
      ) VALUES (?, ?, ?, ?, ?, ?)
    `),
    insertTri: db.prepare(`
      INSERT INTO notes_trigram (note_id, title_raw, body_raw) VALUES (?, ?, ?)
    `),
    insertEdge: db.prepare(`
      INSERT INTO edges (
        src_id, dst_id, dst_raw, dst_raw_lower, relation_type, is_typed, valid_from, valid_until
      ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?)
    `),
    insertRoute: db.prepare(`
      INSERT OR REPLACE INTO workspace_routes (norm_path, project, note_id) VALUES (?, ?, ?)
    `),
  };
}

function deleteNoteRows(stmts: IndexStatements, id: string, clearIncoming: boolean): void {
  stmts.deleteNote.run(id);
  stmts.deleteFts.run(id);
  stmts.deleteTri.run(id);
  stmts.deleteEdges.run(id);
  stmts.deleteRoutes.run(id);
  stmts.deleteEmbeddings.run(id);
  if (clearIncoming) {
    stmts.clearIncomingEdges.run(id);
  }
}

function writeParsedNoteRows(
  db: DatabaseSync,
  stmts: IndexStatements,
  note: ParsedMemoryNote,
  prevId?: string,
): void {
  const staleIds = new Set<string>();
  if (prevId && prevId !== note.meta.id) {
    staleIds.add(prevId);
  }
  const existingByPath = stmts.findIdsByRelPath.all(note.relPath) as unknown as { id: string }[];
  for (const row of existingByPath) {
    if (row.id !== note.meta.id) {
      staleIds.add(row.id);
    }
  }
  for (const oldId of staleIds) {
    deleteNoteRows(stmts, oldId, true);
    removeEntityMentionsForNote(db, oldId);
  }

  stmts.deleteFts.run(note.meta.id);
  stmts.deleteTri.run(note.meta.id);
  stmts.deleteEdges.run(note.meta.id);
  stmts.deleteRoutes.run(note.meta.id);
  if (note.meta.visibility === 'private' || note.meta.status !== 'active') {
    stmts.deleteEmbeddings.run(note.meta.id);
  }

  const stemLower = path.basename(note.relPath, path.extname(note.relPath)).toLowerCase();
  const observationsText = note.observations.map((o) => `[${o.category}] ${o.text}`).join('\n');

  stmts.upsertNote.run(
    note.meta.id,
    note.relPath,
    note.meta.title,
    note.meta.title.toLowerCase(),
    stemLower,
    note.meta.type,
    note.meta.domain,
    note.meta.project ?? null,
    note.meta.visibility,
    note.meta.status,
    note.meta.pinned ? 1 : 0,
    note.meta.confidence,
    note.meta.summary,
    note.meta.context ?? null,
    note.meta.consolidation_count ?? 0,
    note.body,
    observationsText,
    JSON.stringify(note.meta.tags),
    JSON.stringify(note.meta.anchors ?? []),
    JSON.stringify(note.meta.workspace_paths ?? []),
    note.meta.valid_from,
    note.meta.valid_until ?? null,
    note.meta.superseded_by ?? null,
    note.meta.source_agent,
    note.meta.created,
    note.meta.updated,
    note.meta.verified_at ?? null,
    note.mtimeMs,
    note.size,
    note.contentHash,
    note.hasFrontmatter ? 1 : 0,
  );

  const summaryWithContext = note.meta.context
    ? `${note.meta.summary} (${note.meta.context})`
    : note.meta.summary;

  stmts.insertFts.run(
    note.meta.id,
    tokenizeForFts(note.meta.title),
    tokenizeForFts(note.meta.tags.join(' ')),
    tokenizeForFts(observationsText),
    tokenizeForFts(summaryWithContext),
    tokenizeForFts(note.body),
  );

  stmts.insertTri.run(
    note.meta.id,
    note.meta.title,
    `${summaryWithContext}\n${observationsText}\n${note.body}`,
  );

  if (
    note.meta.status === 'active' &&
    note.meta.visibility !== 'private' &&
    note.meta.workspace_paths &&
    note.meta.workspace_paths.length > 0
  ) {
    const proj = note.meta.project || stemLower;
    for (const wp of note.meta.workspace_paths) {
      stmts.insertRoute.run(normalizeFsPath(wp), proj, note.meta.id);
    }
  }

  const emitted = new Set<string>();
  const pushEdge = (rel: MemoryRelation, isTyped: boolean) => {
    const cleanTarget = normalizeWikilinkTarget(rel.target);
    if (!cleanTarget) return;
    const lower = cleanTarget.toLowerCase();
    const key = `${rel.type}::${lower}`;
    if (emitted.has(key)) return;
    emitted.add(key);
    stmts.insertEdge.run(
      note.meta.id,
      cleanTarget,
      lower,
      rel.type,
      isTyped ? 1 : 0,
      note.meta.valid_from,
      note.meta.valid_until ?? null,
    );
  };

  for (const rel of note.meta.relations ?? []) {
    pushEdge(rel, true);
  }
  for (const rel of note.inlineRelations) {
    pushEdge(rel, true);
  }
  if (note.meta.superseded_by) {
    pushEdge({ type: 'superseded_by', target: note.meta.superseded_by }, true);
  }
  for (const wl of note.wikilinks) {
    const lower = wl.toLowerCase();
    const alreadyTyped = [...emitted].some((k) => k.endsWith(`::${lower}`));
    if (!alreadyTyped) {
      pushEdge({ type: 'related', target: wl }, false);
    }
  }
}

function buildNoteLookup(db: DatabaseSync): Map<string, string> {
  const allNotes = db
    .prepare(`
      SELECT id, rel_path, title_lower, stem_lower, status, visibility
      FROM notes
      ORDER BY
        CASE
          WHEN status = 'active' AND visibility != 'private' THEN 0
          WHEN status = 'active' THEN 1
          WHEN visibility != 'private' THEN 2
          ELSE 3
        END ASC,
        CASE status
          WHEN 'active' THEN 0
          WHEN 'superseded' THEN 1
          WHEN 'archived' THEN 2
          WHEN 'draft' THEN 3
          ELSE 4
        END ASC,
        updated DESC,
        rel_path ASC,
        id ASC
    `)
    .all() as unknown as {
    id: string;
    rel_path: string;
    title_lower: string;
    stem_lower: string;
    status: string;
    visibility: string;
  }[];

  const lookup = new Map<string, string>();
  const setIfAbsent = (key: string, id: string) => {
    if (key && !lookup.has(key)) {
      lookup.set(key, id);
    }
  };

  // Pass 1: exact unique identifiers (id, rel_path, rel_path without trailing .md)
  for (const n of allNotes) {
    const relLower = toForwardSlash(n.rel_path).toLowerCase();
    const relNoExt = relLower.replace(/\.md$/i, '');
    setIfAbsent(n.id.toLowerCase(), n.id);
    setIfAbsent(relLower, n.id);
    setIfAbsent(relNoExt, n.id);
  }
  // Pass 2: title_lower (active non-private ALWAYS wins over archived/superseded/draft/private)
  for (const n of allNotes) {
    setIfAbsent(n.title_lower, n.id);
  }
  // Pass 3: stem_lower (active non-private ALWAYS wins)
  for (const n of allNotes) {
    setIfAbsent(n.stem_lower, n.id);
  }
  return lookup;
}

function resolveEdgesForNote(db: DatabaseSync, note: ParsedMemoryNote): void {
  const lookup = buildNoteLookup(db);
  const updateEdgeDst = db.prepare('UPDATE edges SET dst_id = ? WHERE rowid = ?');

  const resolveTarget = (dstRawLower: string): string | null => {
    const normalized = dstRawLower.replace(/\.md$/i, '');
    return lookup.get(dstRawLower) ?? lookup.get(normalized) ?? null;
  };

  // 1. Resolve outgoing edges of this note
  const outgoing = db
    .prepare('SELECT rowid, dst_raw_lower, dst_id FROM edges WHERE src_id = ?')
    .all(note.meta.id) as unknown as { rowid: number; dst_raw_lower: string; dst_id: string | null }[];
  for (const e of outgoing) {
    const resolved = resolveTarget(e.dst_raw_lower);
    if (resolved !== e.dst_id) {
      updateEdgeDst.run(resolved, e.rowid);
    }
  }

  // 2. Re-resolve existing incoming edges pointing to this note (handles title/relPath/status/visibility changes)
  const existingIncoming = db
    .prepare('SELECT rowid, dst_raw_lower, dst_id FROM edges WHERE dst_id = ?')
    .all(note.meta.id) as unknown as { rowid: number; dst_raw_lower: string; dst_id: string | null }[];
  for (const e of existingIncoming) {
    const resolved = resolveTarget(e.dst_raw_lower);
    if (resolved !== e.dst_id) {
      updateEdgeDst.run(resolved, e.rowid);
    }
  }

  // 3. Re-resolve incoming edges matching this note's identifiers (stripping ONLY trailing .md)
  const stemLower = path.basename(note.relPath, path.extname(note.relPath)).toLowerCase();
  const relLower = toForwardSlash(note.relPath).toLowerCase();
  const relNoExt = relLower.replace(/\.md$/i, '');
  const baseKeys = [
    note.meta.id.toLowerCase(),
    note.meta.title.toLowerCase(),
    relNoExt,
    relLower,
    stemLower,
  ].filter(Boolean);
  const candidateRawKeys = new Set<string>();
  for (const k of baseKeys) {
    candidateRawKeys.add(k);
    if (!k.endsWith('.md')) {
      candidateRawKeys.add(`${k}.md`);
    }
  }
  const keys = [...candidateRawKeys];
  if (keys.length > 0) {
    const placeholders = keys.map(() => '?').join(', ');
    const matchingIncoming = db
      .prepare(`SELECT rowid, dst_raw_lower, dst_id FROM edges WHERE dst_raw_lower IN (${placeholders})`)
      .all(...keys) as unknown as { rowid: number; dst_raw_lower: string; dst_id: string | null }[];
    for (const e of matchingIncoming) {
      const resolved = resolveTarget(e.dst_raw_lower);
      if (resolved !== e.dst_id) {
        updateEdgeDst.run(resolved, e.rowid);
      }
    }
  }
}

/**
 * Fast O(1)-scan single-note incremental index update after MCP/CLI writes.
 * Avoids re-walking the vault and avoids re-scanning the entire edges table.
 */
export function upsertSingleNoteInDb(
  database: ObsidiaryDatabase,
  note: ParsedMemoryNote,
  prevId?: string,
): void {
  const db = database.db;
  const stmts = prepareIndexStatements(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    writeParsedNoteRows(db, stmts, note, prevId);
    resolveEdgesForNote(db, note);
    if (prevId && prevId !== note.meta.id) {
      removeEntityMentionsForNote(db, prevId);
    }
    syncEntityMentionsForNote(db, note);
    db.exec('COMMIT');
  } catch (err) {
    safeRollback(db);
    throw err;
  }
}

/**
 * Fast single-note removal from SQLite index and incoming edge dereference.
 */
export function removeSingleNoteInDb(database: ObsidiaryDatabase, noteId: string): void {
  const db = database.db;
  const stmts = prepareIndexStatements(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    deleteNoteRows(stmts, noteId, true);
    removeEntityMentionsForNote(db, noteId);
    db.exec('COMMIT');
  } catch (err) {
    safeRollback(db);
    throw err;
  }
}

export function syncVaultIndex(
  config: ObsidiaryConfig,
  database: ObsidiaryDatabase,
  options?: { force?: boolean },
): SyncSummary {
  const started = Date.now();
  const force = Boolean(options?.force);
  const db = database.db;

  const diskFiles = listVaultMarkdownFiles(config.vaultPath);
  const diskByKey = new Map(diskFiles.map((f) => [relPathKey(f.relPath), f]));

  const existingRows = db
    .prepare('SELECT id, rel_path, mtime_ms, size, content_hash FROM notes')
    .all() as unknown as ExistingRow[];
  const existingByKey = new Map<string, ExistingRow>();

  const toDeleteIds: string[] = [];
  if (force) {
    for (const row of existingRows) {
      toDeleteIds.push(row.id);
    }
  } else {
    for (const row of existingRows) {
      const key = relPathKey(row.rel_path);
      const disk = diskByKey.get(key);
      if (!disk) {
        toDeleteIds.push(row.id);
      } else {
        const prev = existingByKey.get(key);
        if (!prev) {
          existingByKey.set(key, row);
        } else if (row.rel_path === disk.relPath && prev.rel_path !== disk.relPath) {
          toDeleteIds.push(prev.id);
          existingByKey.set(key, row);
        } else {
          toDeleteIds.push(row.id);
        }
      }
    }
  }

  const toParse: typeof diskFiles = [];
  const caseOnlyRenames: { id: string; newRelPath: string }[] = [];
  const nowMs = Date.now();
  let unchanged = 0;
  for (const file of diskFiles) {
    const existing = existingByKey.get(relPathKey(file.relPath));
    let isSame =
      !force &&
      Boolean(existing) &&
      Math.abs(existing!.mtime_ms - file.mtimeMs) < 1 &&
      existing!.size === file.size;

    // Guard against rapid same-tick, same-size edits within coarse filesystem mtime granularity
    if (isSame && existing && nowMs - file.mtimeMs < 2000) {
      try {
        const raw = fs.readFileSync(file.absPath, 'utf8');
        const hash = crypto.createHash('sha1').update(raw).digest('hex');
        if (hash !== existing.content_hash) {
          isSame = false;
        }
      } catch {
        isSame = false;
      }
    }

    if (isSame && existing) {
      if (existing.rel_path !== file.relPath) {
        caseOnlyRenames.push({ id: existing.id, newRelPath: file.relPath });
      }
      unchanged++;
    } else {
      toParse.push(file);
    }
  }

  if (toDeleteIds.length === 0 && toParse.length === 0 && caseOnlyRenames.length === 0 && !force) {
    return {
      totalFiles: diskFiles.length,
      indexed: 0,
      removed: 0,
      unchanged,
      edgesResolved: 0,
      durationMs: Date.now() - started,
    };
  }

  const toDeleteSet = new Set(toDeleteIds);
  const toParseKeys = new Set(toParse.map((f) => relPathKey(f.relPath)));
  const seenIdToRelKey = new Map<string, string>();
  if (!force) {
    for (const row of existingRows) {
      if (toDeleteSet.has(row.id)) continue;
      const key = relPathKey(row.rel_path);
      if (toParseKeys.has(key)) continue;
      seenIdToRelKey.set(row.id, key);
    }
  }

  const parsedNotes: ParsedMemoryNote[] = [];
  for (const file of toParse) {
    try {
      const raw = fs.readFileSync(file.absPath, 'utf8');
      const parsed = parseMemoryMarkdown(raw, file.relPath, file.absPath, {
        mtimeMs: file.mtimeMs,
        size: file.size,
        birthtimeMs: file.birthtimeMs,
      });

      // Duplicate-ID protection: prevent two distinct .md files sharing the same frontmatter id from oscillating
      const myRelKey = relPathKey(parsed.relPath);
      const existingOwner = seenIdToRelKey.get(parsed.meta.id);
      if (existingOwner !== undefined && existingOwner !== myRelKey) {
        let fallbackId = deriveFallbackId(parsed.relPath);
        let suffix = 2;
        while (seenIdToRelKey.has(fallbackId) && seenIdToRelKey.get(fallbackId) !== myRelKey) {
          fallbackId = `${deriveFallbackId(parsed.relPath)}_${suffix++}`;
        }
        parsed.meta.id = fallbackId;
      }
      seenIdToRelKey.set(parsed.meta.id, myRelKey);
      parsedNotes.push(parsed);
    } catch {
      // ignore unreadable transient files
    }
  }

  const stmts = prepareIndexStatements(db);

  db.exec('BEGIN IMMEDIATE');
  try {
    if (force) {
      db.exec(
        'DELETE FROM notes; DELETE FROM notes_fts; DELETE FROM notes_trigram; DELETE FROM edges; DELETE FROM workspace_routes; DELETE FROM entity_mentions; DELETE FROM note_embeddings;',
      );
    } else {
      for (const id of toDeleteIds) {
        deleteNoteRows(stmts, id, true);
        removeEntityMentionsForNote(db, id);
      }
      for (const ren of caseOnlyRenames) {
        stmts.updateRelPath.run(ren.newRelPath, ren.id);
      }
    }

    for (const note of parsedNotes) {
      const prev = existingByKey.get(relPathKey(note.relPath));
      writeParsedNoteRows(db, stmts, note, prev?.id);
    }

    const lookup = buildNoteLookup(db);
    const allEdges = db
      .prepare('SELECT rowid, dst_raw_lower, dst_id FROM edges')
      .all() as unknown as { rowid: number; dst_raw_lower: string; dst_id: string | null }[];

    const updateEdgeDst = db.prepare('UPDATE edges SET dst_id = ? WHERE rowid = ?');
    let edgesResolved = 0;
    for (const e of allEdges) {
      const normalized = e.dst_raw_lower.replace(/\.md$/i, '');
      const resolved = lookup.get(e.dst_raw_lower) ?? lookup.get(normalized) ?? null;
      if (resolved !== e.dst_id) {
        updateEdgeDst.run(resolved, e.rowid);
      }
      if (resolved) edgesResolved++;
    }

    if (force) {
      rebuildAllEntityMentions(db);
      db.exec('DELETE FROM access_stats WHERE note_id NOT IN (SELECT id FROM notes);');
    } else {
      for (const note of parsedNotes) {
        syncEntityMentionsForNote(db, note);
      }
    }

    db.exec('COMMIT');

    if (force && database.dbPath !== ':memory:') {
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // Ignore checkpoint contention if another process holds a read transaction
      }
    }

    return {
      totalFiles: diskFiles.length,
      indexed: parsedNotes.length,
      removed: toDeleteIds.length,
      unchanged,
      edgesResolved,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    safeRollback(db);
    throw err;
  }
}
