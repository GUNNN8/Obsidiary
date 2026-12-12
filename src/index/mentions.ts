import type { DatabaseSync } from 'node:sqlite';
import type { ParsedMemoryNote } from '../types.js';
import { buildTrigramFtsQuery, buildUnicodeFtsQuery } from './tokenizer.js';

const GENERIC_ASCII_ENTITY_STOPWORDS = new Set([
  'node', 'code', 'data', 'file', 'test', 'plan', 'work', 'life', 'tech', 'home',
  'user', 'time', 'mode', 'type', 'name', 'list', 'text', 'link', 'note', 'chat',
  'tool', 'hook', 'json', 'yaml', 'html', 'http', 'docs', 'sync', 'save', 'read',
  'edit', 'open', 'free', 'fast', 'auto', 'core', 'main', 'base', 'temp', 'init',
  'diff', 'push', 'pull', 'move', 'copy', 'view', 'show', 'help', 'info', 'item',
  'line', 'page', 'path', 'port', 'root', 'rule', 'task', 'tree', 'unit', 'lock',
  'mark', 'meta', 'role', 'size', 'step', 'tags', 'term', 'memory', 'library',
  'agent', 'index', 'config', 'server', 'client', 'script', 'system', 'project',
  'model', 'graph', 'query', 'cache', 'error', 'debug', 'build', 'check', 'local',
]);

const GENERIC_ALIAS_STOPWORDS = new Set([
  'api', 'cli', 'sdk', 'app', 'web', 'url', 'sql', 'llm', 'gpu', 'cpu', 'ram', 'ssd',
  'mcp', 'git', 'dev', 'ops', 'log', 'run', 'env', 'dir', 'src', 'out', 'tmp', 'bin',
  'doc', 'ref', 'new', 'old', 'all', 'any', 'pro', 'max', 'min', 'one', 'two', 'use',
  'via', 'for', 'and', 'the', 'not', 'but', 'ide', 'pkm', 'gui', 'tui', 'rpc', 'ssh',
  'tls', 'ssl', 'dns', 'vpn', 'vps', 'acl', 'jit', 'eof', 'utf', 'cjk', 'fts', 'ppr',
  'cas', 'ttl', 'pid', 'cwd', 'uri', 'pdf', 'svg', 'png', 'jpg', 'zip', 'bat', 'exe', 'dll',
]);

const GENERIC_ZH_ENTITY_STOPWORDS = new Set([
  '笔记', '记忆', '项目', '系统', '工具', '配置', '方案', '原则', '习惯', '偏好',
  '问题', '文档', '代码', '数据', '测试', '文件', '目录', '服务', '接口', '功能',
]);

const HAS_CJK_REGEX = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isEligibleEntityTitle(title: string): boolean {
  const clean = title.trim();
  if (!clean) return false;
  const lower = clean.toLowerCase();

  if (HAS_CJK_REGEX.test(clean)) {
    if (clean.length < 2) return false;
    if (GENERIC_ZH_ENTITY_STOPWORDS.has(clean)) return false;
    return true;
  }

  // Multi-word compound names (e.g., "DeepSeek Harness", "Node Built-in SQLite") are highly distinctive
  if (/[\s:/.-]/.test(clean)) {
    return clean.length >= 4;
  }
  if (clean.length < 4) return false;
  if (GENERIC_ASCII_ENTITY_STOPWORDS.has(lower)) return false;
  return true;
}

export function isEligibleEntityRow(row: {
  title: string;
  type: string;
  domain: string;
  status: string;
  visibility: string;
  rel_path: string;
}): boolean {
  if (row.status !== 'active' || row.visibility === 'private') return false;
  if (row.type !== 'entity' && row.domain !== 'entity') return false;
  const lowerPath = row.rel_path.toLowerCase();
  if (lowerPath.startsWith('00-inbox/') || lowerPath.startsWith('90-archive/')) return false;
  return isEligibleEntityTitle(row.title);
}

export function isEligibleMentionSourceRow(row: {
  status: string;
  visibility: string;
  rel_path: string;
}): boolean {
  if (row.status !== 'active' || row.visibility === 'private') return false;
  const lowerPath = row.rel_path.toLowerCase();
  if (
    lowerPath.startsWith('00-inbox/') ||
    lowerPath.startsWith('90-archive/') ||
    lowerPath === 'welcome.md'
  ) {
    return false;
  }
  return true;
}

/**
 * Strips fenced code blocks, inline code, URLs, filesystem paths, existing wikilinks,
 * and auto-generated Relations sections before scanning for implicit entity mentions.
 */
export function stripNonMentionRegions(body: string): string {
  return body
    .replace(/\r?\n?## 关联知识\r?\n[\s\S]*?(?=\r?\n## |\r?\n# |$)/g, '\n')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\r\n]+`/g, ' ')
    .replace(/\[\[[^\]]+\]\]/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/(?:[A-Za-z]:|~|\.\.?)(?:[\\/][^\s,.;:)"'`<>]+)+/g, ' ')
    .replace(/\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]*/g, ' ');
}

export function countEntityOccurrences(cleanedText: string, entityTitle: string): number {
  const cleanTitle = entityTitle.trim();
  if (!cleanTitle || !cleanedText) return 0;

  const escaped = escapeRegExp(cleanTitle);
  const startsWord = /^[A-Za-z0-9_]/.test(cleanTitle);
  const endsWord = /[A-Za-z0-9_]$/.test(cleanTitle);
  const pattern = `${startsWord ? '(?<![A-Za-z0-9_])' : ''}${escaped}${endsWord ? '(?![A-Za-z0-9_])' : ''}`;
  const regex = new RegExp(pattern, 'gi');
  let count = 0;
  while (regex.exec(cleanedText) !== null) {
    count++;
    if (count >= 20) break;
  }
  return count;
}

export function extractEntityAliases(title: string, summary?: string): string[] {
  const titleLower = title.trim().toLowerCase();
  const found: string[] = [];
  const seen = new Set<string>([titleLower]);
  const combined = `${title}\n${summary ?? ''}`;
  const parenRegex = /[（(]([A-Za-z][A-Za-z0-9._-]{2,19})[）)]/g;
  for (const match of combined.matchAll(parenRegex)) {
    const candidate = (match[1] ?? '').trim();
    const lower = candidate.toLowerCase();
    if (!candidate || seen.has(lower)) continue;
    if (GENERIC_ASCII_ENTITY_STOPWORDS.has(lower) || GENERIC_ALIAS_STOPWORDS.has(lower)) continue;
    seen.add(lower);
    found.push(candidate);
  }
  return found;
}

export function countEntityTermsOccurrences(cleanedText: string, terms: string[]): number {
  let total = 0;
  for (const term of terms) {
    total += countEntityOccurrences(cleanedText, term);
    if (total >= 20) return 20;
  }
  return total;
}

interface EntityDictEntry {
  id: string;
  title: string;
  terms: string[];
}

function loadActiveEntities(db: DatabaseSync): EntityDictEntry[] {
  const rows = db
    .prepare(
      "SELECT id, title, summary, type, domain, status, visibility, rel_path FROM notes WHERE status = 'active' AND visibility != 'private' AND (type = 'entity' OR domain = 'entity')",
    )
    .all() as unknown as {
    id: string;
    title: string;
    summary: string;
    type: string;
    domain: string;
    status: string;
    visibility: string;
    rel_path: string;
  }[];

  return rows
    .filter((r) => isEligibleEntityRow(r))
    .map((r) => ({
      id: r.id,
      title: r.title,
      terms: [r.title, ...extractEntityAliases(r.title, r.summary)],
    }));
}

function loadExplicitLinkedDstIds(db: DatabaseSync, srcId: string): Set<string> {
  const rows = db
    .prepare('SELECT dst_id FROM edges WHERE src_id = ? AND dst_id IS NOT NULL')
    .all(srcId) as unknown as { dst_id: string }[];
  return new Set(rows.map((r) => r.dst_id));
}

export function removeEntityMentionsForNote(db: DatabaseSync, noteId: string): void {
  db.prepare('DELETE FROM entity_mentions WHERE src_id = ? OR dst_id = ?').run(noteId, noteId);
}

/**
 * Incrementally synchronizes `entity_mentions` for a single upserted note in BOTH directions:
 * 1) Outgoing mentions from this note to all active entities;
 * 2) If this note is (or was) an entity, reverse-queries candidate notes via FTS5/Trigram to keep
 *    incoming mentions 100% consistent with full rebuild without full-table text scans.
 */
export function syncEntityMentionsForNote(db: DatabaseSync, note: ParsedMemoryNote): void {
  const noteId = note.meta.id;
  const insertStmt = db.prepare(
    'INSERT OR REPLACE INTO entity_mentions (src_id, dst_id, match_count) VALUES (?, ?, ?)',
  );

  // 1. Outgoing mentions (src_id = noteId)
  db.prepare('DELETE FROM entity_mentions WHERE src_id = ?').run(noteId);
  if (
    isEligibleMentionSourceRow({
      status: note.meta.status,
      visibility: note.meta.visibility,
      rel_path: note.relPath,
    })
  ) {
    const entities = loadActiveEntities(db);
    if (entities.length > 0) {
      const explicitDst = loadExplicitLinkedDstIds(db, noteId);
      const cleaned = stripNonMentionRegions(`${note.meta.summary}\n${note.body}`);
      for (const ent of entities) {
        if (ent.id === noteId || explicitDst.has(ent.id)) continue;
        const hits = countEntityTermsOccurrences(cleaned, ent.terms);
        if (hits > 0) {
          insertStmt.run(noteId, ent.id, hits);
        }
      }
    }
  }

  // 2. Incoming mentions if this note is (or previously was) an entity target
  const existingIncoming = db
    .prepare('SELECT 1 AS ok FROM entity_mentions WHERE dst_id = ? LIMIT 1')
    .get(noteId) as { ok: number } | undefined;
  const isNowEntity = isEligibleEntityRow({
    title: note.meta.title,
    type: note.meta.type,
    domain: note.meta.domain,
    status: note.meta.status,
    visibility: note.meta.visibility,
    rel_path: note.relPath,
  });

  if (existingIncoming || isNowEntity) {
    db.prepare('DELETE FROM entity_mentions WHERE dst_id = ?').run(noteId);
  }

  if (!isNowEntity) return;

  // Reverse-lookup candidate active notes that might mention this entity (or its short alias) via Trigram/FTS5
  const entityTerms = [note.meta.title, ...extractEntityAliases(note.meta.title, note.meta.summary)];
  const candidateIds = new Set<string>();
  for (const term of entityTerms) {
    const triQuery = buildTrigramFtsQuery(term);
    if (triQuery) {
      try {
        const rows = db
          .prepare('SELECT note_id FROM notes_trigram WHERE notes_trigram MATCH ? LIMIT 400')
          .all(triQuery) as unknown as { note_id: string }[];
        for (const r of rows) candidateIds.add(r.note_id);
      } catch {
        // fallback to unicode FTS
      }
    }
    const ftsQuery = buildUnicodeFtsQuery(term);
    if (ftsQuery) {
      try {
        const rows = db
          .prepare('SELECT note_id FROM notes_fts WHERE notes_fts MATCH ? LIMIT 400')
          .all(ftsQuery) as unknown as { note_id: string }[];
        for (const r of rows) candidateIds.add(r.note_id);
      } catch {
        // ignore malformed FTS
      }
    }
  }

  if (candidateIds.size === 0) return;

  const ids = [...candidateIds].filter((id) => id !== noteId);
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(', ');
  const sources = db
    .prepare(
      `SELECT id, rel_path, status, visibility, summary, body FROM notes WHERE id IN (${placeholders})`,
    )
    .all(...ids) as unknown as {
    id: string;
    rel_path: string;
    status: string;
    visibility: string;
    summary: string;
    body: string;
  }[];

  for (const src of sources) {
    if (!isEligibleMentionSourceRow(src)) continue;
    const explicitDst = loadExplicitLinkedDstIds(db, src.id);
    if (explicitDst.has(noteId)) continue;
    const cleaned = stripNonMentionRegions(`${src.summary}\n${src.body}`);
    const hits = countEntityTermsOccurrences(cleaned, entityTerms);
    if (hits > 0) {
      insertStmt.run(src.id, noteId, hits);
    }
  }
}

export function rebuildAllEntityMentions(db: DatabaseSync): number {
  db.exec('DELETE FROM entity_mentions;');
  const entities = loadActiveEntities(db);
  if (entities.length === 0) return 0;

  const sources = db
    .prepare(
      "SELECT id, rel_path, status, visibility, summary, body FROM notes WHERE status = 'active' AND visibility != 'private'",
    )
    .all() as unknown as {
    id: string;
    rel_path: string;
    status: string;
    visibility: string;
    summary: string;
    body: string;
  }[];

  const allExplicit = db
    .prepare('SELECT src_id, dst_id FROM edges WHERE dst_id IS NOT NULL')
    .all() as unknown as { src_id: string; dst_id: string }[];
  const explicitBySrc = new Map<string, Set<string>>();
  for (const e of allExplicit) {
    let set = explicitBySrc.get(e.src_id);
    if (!set) {
      set = new Set<string>();
      explicitBySrc.set(e.src_id, set);
    }
    set.add(e.dst_id);
  }

  const insertStmt = db.prepare(
    'INSERT OR REPLACE INTO entity_mentions (src_id, dst_id, match_count) VALUES (?, ?, ?)',
  );

  let inserted = 0;
  for (const src of sources) {
    if (!isEligibleMentionSourceRow(src)) continue;
    const explicitDst = explicitBySrc.get(src.id);
    const cleaned = stripNonMentionRegions(`${src.summary}\n${src.body}`);
    for (const ent of entities) {
      if (ent.id === src.id || explicitDst?.has(ent.id)) continue;
      const hits = countEntityTermsOccurrences(cleaned, ent.terms);
      if (hits > 0) {
        insertStmt.run(src.id, ent.id, hits);
        inserted++;
      }
    }
  }
  return inserted;
}

export function getMentionSuggestionsForNote(
  db: DatabaseSync,
  srcId: string,
  limit = 3,
): { id: string; title: string; matchCount: number }[] {
  const rows = db
    .prepare(`
      SELECT em.dst_id AS id, n.title AS title, em.match_count AS matchCount
      FROM entity_mentions em
      JOIN notes n ON n.id = em.dst_id
      WHERE em.src_id = ? AND n.status = 'active' AND n.visibility != 'private'
      ORDER BY em.match_count DESC, n.title ASC
      LIMIT ?
    `)
    .all(srcId, limit) as unknown as { id: string; title: string; matchCount: number }[];
  return rows;
}
