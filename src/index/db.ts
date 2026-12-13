import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_VERSION = 1;

export class ObsidiaryDatabase {
  readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true });
      if (process.platform !== 'win32' && path.basename(dir) === '.obsidiary') {
        try {
          fs.chmodSync(dir, 0o700);
        } catch {
          // Ignore chmod errors on restricted or virtual filesystems
        }
      }
    }
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec('PRAGMA foreign_keys = OFF;');
      this.ensureSchema();
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // Ignore close errors during constructor cleanup
      }
      throw err;
    }
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta_info (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        rel_path TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        title_lower TEXT NOT NULL,
        stem_lower TEXT NOT NULL,
        type TEXT NOT NULL,
        domain TEXT NOT NULL,
        project TEXT,
        visibility TEXT NOT NULL,
        status TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        confidence TEXT NOT NULL,
        summary TEXT NOT NULL,
        context TEXT,
        consolidation_count INTEGER NOT NULL DEFAULT 0,
        body TEXT NOT NULL,
        observations_text TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        anchors_json TEXT NOT NULL DEFAULT '[]',
        workspace_paths_json TEXT NOT NULL DEFAULT '[]',
        valid_from TEXT NOT NULL,
        valid_until TEXT,
        superseded_by TEXT,
        source_agent TEXT NOT NULL,
        created TEXT NOT NULL,
        updated TEXT NOT NULL,
        verified_at TEXT,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        has_frontmatter INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_notes_domain ON notes(domain);
      CREATE INDEX IF NOT EXISTS idx_notes_project ON notes(project);
      CREATE INDEX IF NOT EXISTS idx_notes_status ON notes(status);
      CREATE INDEX IF NOT EXISTS idx_notes_visibility ON notes(visibility);
      CREATE INDEX IF NOT EXISTS idx_notes_title_lower ON notes(title_lower);
      CREATE INDEX IF NOT EXISTS idx_notes_stem_lower ON notes(stem_lower);

      CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
        note_id UNINDEXED,
        title_tokens,
        tags_tokens,
        observations_tokens,
        summary_tokens,
        body_tokens,
        tokenize='unicode61'
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS notes_trigram USING fts5(
        note_id UNINDEXED,
        title_raw,
        body_raw,
        tokenize='trigram'
      );

      CREATE TABLE IF NOT EXISTS edges (
        src_id TEXT NOT NULL,
        dst_id TEXT,
        dst_raw TEXT NOT NULL,
        dst_raw_lower TEXT NOT NULL,
        relation_type TEXT NOT NULL,
        is_typed INTEGER NOT NULL DEFAULT 0,
        valid_from TEXT NOT NULL,
        valid_until TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_edges_src ON edges(src_id);
      CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst_id);
      CREATE INDEX IF NOT EXISTS idx_edges_dst_raw_lower ON edges(dst_raw_lower);

      CREATE TABLE IF NOT EXISTS workspace_routes (
        norm_path TEXT NOT NULL,
        project TEXT NOT NULL,
        note_id TEXT NOT NULL,
        PRIMARY KEY (norm_path, note_id)
      );

      -- Separate access reinforcement table so mtime reindexing preserves ACT-R learning
      CREATE TABLE IF NOT EXISTS access_stats (
        note_id TEXT PRIMARY KEY,
        access_count INTEGER NOT NULL DEFAULT 0,
        last_accessed_at TEXT
      );

      -- Reserved V2 vector storage table for EmbeddingProvider
      CREATE TABLE IF NOT EXISTS note_embeddings (
        note_id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        dims INTEGER NOT NULL,
        vector BLOB NOT NULL,
        content_hash TEXT NOT NULL
      );

      -- Isolated derived entity mention index (never pollutes edges, orphan forgetting, or MEMORY.md degree)
      CREATE TABLE IF NOT EXISTS entity_mentions (
        src_id TEXT NOT NULL,
        dst_id TEXT NOT NULL,
        match_count INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (src_id, dst_id)
      );

      CREATE INDEX IF NOT EXISTS idx_entity_mentions_src ON entity_mentions(src_id);
      CREATE INDEX IF NOT EXISTS idx_entity_mentions_dst ON entity_mentions(dst_id);
    `);

    // Idempotent online schema migration for existing vaults (Auto-Dream 2.1 columns)
    const cols = this.db.prepare('PRAGMA table_info(notes)').all() as unknown as { name: string }[];
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has('context')) {
      this.db.exec('ALTER TABLE notes ADD COLUMN context TEXT');
    }
    if (!colNames.has('consolidation_count')) {
      this.db.exec('ALTER TABLE notes ADD COLUMN consolidation_count INTEGER NOT NULL DEFAULT 0');
    }

    const row = this.db
      .prepare('SELECT value FROM meta_info WHERE key = ?')
      .get('schema_version') as { value: string } | undefined;
    if (!row) {
      this.db
        .prepare('INSERT INTO meta_info (key, value) VALUES (?, ?)')
        .run('schema_version', String(SCHEMA_VERSION));
    }
  }

  recordAccess(noteIds: string[], isoTimestamp: string): void {
    if (noteIds.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO access_stats (note_id, access_count, last_accessed_at)
      VALUES (?, 1, ?)
      ON CONFLICT(note_id) DO UPDATE SET
        access_count = access_count + 1,
        last_accessed_at = excluded.last_accessed_at
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of noteIds) {
        stmt.run(id, isoTimestamp);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error if SQLite already aborted the transaction
      }
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}
