import type { ObsidiaryConfig, ResolvedEmbeddingConfig } from '../config.js';
import { isLocalBaseUrl } from '../governance/dream-llm.js';
import {
  NullEmbeddingProvider,
  type EmbeddingProvider,
  type EmbeddingSyncSummary,
} from '../types.js';
import type { ObsidiaryDatabase } from './db.js';

const MAX_EMBED_TEXT_CHARS = 2800;
const QWEN3_DEFAULT_QUERY_PREFIX =
  'Instruct: Given a personal memory search query, retrieve relevant memory notes\nQuery: ';

export function l2Normalize(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    if (!Number.isFinite(v)) {
      return new Float32Array(0);
    }
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 0) return new Float32Array(0);
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i]! / norm;
  }
  return out;
}

function validateEmbeddingBatch(vectors: unknown, expectedCount: number, label: string): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error(`${label} returned unexpected embeddings payload`);
  }
  let expectedDims: number | undefined;
  const validated: number[][] = [];
  for (const item of vectors) {
    if (!Array.isArray(item) || item.length === 0) {
      throw new Error(`${label} returned an empty or non-array embedding vector`);
    }
    if (expectedDims === undefined) {
      expectedDims = item.length;
    } else if (item.length !== expectedDims) {
      throw new Error(`${label} returned mismatched embedding dimensions (${item.length} vs ${expectedDims})`);
    }
    const nums: number[] = new Array<number>(item.length);
    for (let i = 0; i < item.length; i++) {
      const val = item[i];
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new Error(`${label} returned non-finite vector element at index ${i}`);
      }
      nums[i] = val;
    }
    validated.push(nums);
  }
  return validated;
}

function isValidHttpEndpointUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function dotProductNormalized(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
  }
  return dot;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

/**
 * Builds the unified SQL eligibility filter for vector embeddings:
 * - Always excludes `visibility = 'private'`, non-active notes (archived/superseded/draft),
 *   and ephemeral inbox logs/captures.
 * - When `allowLocalOnly` is false (remote/cloud embedding provider), also excludes
 *   `visibility = 'local-only'` notes to guarantee zero cloud egress.
 */
export function buildEmbedEligibleSql(allowLocalOnly: boolean, tableAlias?: string): string {
  const prefix = tableAlias ? `${tableAlias}.` : '';
  const visibilityClause = allowLocalOnly
    ? `${prefix}visibility != 'private'`
    : `${prefix}visibility NOT IN ('private', 'local-only')`;
  return `${visibilityClause} AND ${prefix}status = 'active' AND LOWER(${prefix}rel_path) NOT LIKE '00-inbox/daily/%' AND LOWER(${prefix}rel_path) NOT LIKE '00-inbox/captures/%'`;
}

/**
 * Default local-provider eligibility filter (backward-compatible constant).
 */
export const EMBED_ELIGIBLE_SQL = buildEmbedEligibleSql(true);

export function isLocalEmbeddingProvider(provider: EmbeddingProvider): boolean {
  if (provider instanceof HttpEmbeddingProvider) {
    return provider.isLocal();
  }
  const maybeLocal = (provider as { isLocal?: () => boolean }).isLocal;
  if (typeof maybeLocal === 'function') {
    return Boolean(maybeLocal.call(provider));
  }
  // Fail-closed: unknown providers without an explicit isLocal() check are treated as non-local
  return false;
}

export function deleteEmbeddingsForNote(database: ObsidiaryDatabase, noteId: string): void {
  try {
    database.db.prepare('DELETE FROM note_embeddings WHERE note_id = ?').run(noteId);
  } catch {
    // Fail-open on cleanup
  }
}

function resolveEmbeddingApiKey(cfg: ResolvedEmbeddingConfig): string | undefined {
  if (cfg.apiKeyEnv?.trim()) {
    const envVal = process.env[cfg.apiKeyEnv.trim()]?.trim();
    if (envVal) return envVal;
  }
  if (cfg.apiKey?.trim()) {
    return cfg.apiKey.trim();
  }
  return undefined;
}

export interface EmbeddingProbeResult {
  configured: boolean;
  reachable: boolean;
  modelInstalled?: boolean;
  detail: string;
}

export class HttpEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly providerKind: 'ollama' | 'openai';
  readonly baseUrl: string;
  readonly model: string;
  readonly minSimilarity: number;
  readonly batchSize: number;
  private readonly apiKey?: string;
  private readonly queryPrefix: string;
  private readonly defaultTimeoutMs: number;
  private _dimensions = 0;

  constructor(cfg: ResolvedEmbeddingConfig) {
    if (cfg.provider !== 'ollama' && cfg.provider !== 'openai') {
      throw new Error(`Unsupported HttpEmbeddingProvider kind: ${cfg.provider}`);
    }
    this.providerKind = cfg.provider;
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, '');
    this.model = cfg.model;
    this.id = `${cfg.provider}:${cfg.model}`;
    this.apiKey = resolveEmbeddingApiKey(cfg);
    this.minSimilarity = cfg.minSimilarity;
    this.batchSize = cfg.batchSize;
    this.defaultTimeoutMs = cfg.timeoutMs;
    this.queryPrefix =
      cfg.queryPrefix !== undefined
        ? cfg.queryPrefix
        : cfg.model.toLowerCase().includes('qwen3-embedding')
          ? QWEN3_DEFAULT_QUERY_PREFIX
          : '';
  }

  get dimensions(): number {
    return this._dimensions;
  }

  isLocal(): boolean {
    return isLocalBaseUrl(this.baseUrl);
  }

  isAvailable(): boolean {
    if (!this.baseUrl || !this.model || !isValidHttpEndpointUrl(this.baseUrl)) return false;
    return this.isLocal() || Boolean(this.apiKey);
  }

  async embed(
    texts: string[],
    options?: { isQuery?: boolean; timeoutMs?: number },
  ): Promise<Float32Array[]> {
    if (texts.length === 0 || !this.isAvailable()) return [];
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    const prefix = options?.isQuery ? this.queryPrefix : '';
    const prepared = texts.map((t) => {
      const clean = t.trim().slice(0, MAX_EMBED_TEXT_CHARS);
      return prefix ? `${prefix}${clean}` : clean;
    });

    const rawVectors =
      this.providerKind === 'ollama'
        ? await this.callOllamaEmbed(prepared, timeoutMs)
        : await this.callOpenAiEmbeddings(prepared, timeoutMs);

    const normalized = rawVectors.map((arr) => l2Normalize(Float32Array.from(arr)));
    if (normalized[0] && normalized[0].length > 0) {
      this._dimensions = normalized[0].length;
    }
    return normalized;
  }

  private async callOllamaEmbed(inputs: string[], timeoutMs: number): Promise<number[][]> {
    const endpoint = this.baseUrl.endsWith('/api/embed')
      ? this.baseUrl
      : `${this.baseUrl}/api/embed`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.model,
        input: inputs,
        truncate: true,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Ollama embed HTTP ${response.status}: ${errText.slice(0, 200)}`);
    }
    const data = (await response.json()) as { embeddings?: unknown };
    return validateEmbeddingBatch(data.embeddings, inputs.length, 'Ollama /api/embed');
  }

  private async callOpenAiEmbeddings(inputs: string[], timeoutMs: number): Promise<number[][]> {
    const endpoint = this.baseUrl.endsWith('/embeddings')
      ? this.baseUrl
      : `${this.baseUrl}/embeddings`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: this.model,
        input: inputs,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`OpenAI embeddings HTTP ${response.status}: ${errText.slice(0, 200)}`);
    }
    const data = (await response.json()) as {
      data?: Array<{ index?: unknown; embedding?: unknown }>;
    };
    if (!Array.isArray(data.data) || data.data.length !== inputs.length) {
      throw new Error('OpenAI /embeddings returned unexpected payload');
    }
    const items: Array<{ index?: unknown; embedding?: unknown }> = data.data;
    const ordered: unknown[] = new Array(inputs.length);
    const seenIndices = new Set<number>();
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const idx = item?.index;
      if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= inputs.length || seenIndices.has(idx)) {
        throw new Error(`OpenAI /embeddings returned invalid or duplicate item.index: ${String(idx)}`);
      }
      seenIndices.add(idx);
      ordered[idx] = item?.embedding;
    }
    return validateEmbeddingBatch(ordered, inputs.length, 'OpenAI /embeddings');
  }

  async probe(timeoutMs = 1500): Promise<EmbeddingProbeResult> {
    if (!this.isAvailable()) {
      return {
        configured: true,
        reachable: false,
        detail: `${this.id} missing API key or baseUrl`,
      };
    }
    if (this.providerKind === 'ollama') {
      try {
        const tagsUrl = `${this.baseUrl.replace(/\/api\/embed$/, '')}/api/tags`;
        const res = await fetch(tagsUrl, { signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) {
          return {
            configured: true,
            reachable: false,
            detail: `Ollama unreachable at ${this.baseUrl} (HTTP ${res.status})`,
          };
        }
        const parsed = (await res.json()) as { models?: { name?: string }[] };
        const names = (parsed.models ?? []).map((m) => (m.name ?? '').toLowerCase());
        const targetLower = this.model.toLowerCase();
        const installed = names.some(
          (n) => n === targetLower || n === `${targetLower}:latest` || n.startsWith(`${targetLower}:`),
        );
        return {
          configured: true,
          reachable: true,
          modelInstalled: installed,
          detail: installed
            ? `Ollama ready at ${this.baseUrl} (${this.model})`
            : `Ollama reachable at ${this.baseUrl}, but model "${this.model}" not pulled (run: ollama pull ${this.model})`,
        };
      } catch (err) {
        return {
          configured: true,
          reachable: false,
          detail: `Ollama unreachable at ${this.baseUrl} (${err instanceof Error ? err.message : String(err)})`,
        };
      }
    }

    return {
      configured: true,
      reachable: true,
      detail: `OpenAI-compatible embeddings configured (${this.baseUrl} | ${this.model})`,
    };
  }
}

export function createEmbeddingProviderFromConfig(config: ObsidiaryConfig): EmbeddingProvider {
  const emb = config.embedding;
  if (!emb.enabled || emb.provider === 'none') {
    return new NullEmbeddingProvider();
  }
  const provider = new HttpEmbeddingProvider(emb);
  return provider.isAvailable() ? provider : new NullEmbeddingProvider();
}

export function buildNoteEmbeddingText(row: {
  title: string;
  domain: string;
  type: string;
  context?: string | null;
  summary: string;
  observations_text?: string;
  tags_json?: string;
  body: string;
}): string {
  let tagsText = '';
  if (row.tags_json) {
    try {
      const parsed = JSON.parse(row.tags_json);
      if (Array.isArray(parsed) && parsed.length > 0) {
        tagsText = parsed.map(String).join(', ');
      }
    } catch {
      tagsText = '';
    }
  }
  const parts: string[] = [
    `${row.title} [${row.domain}/${row.type}]${row.context ? ` (${row.context})` : ''}`,
    row.summary,
  ];
  if (tagsText) parts.push(`Tags: ${tagsText}`);
  if (row.observations_text?.trim()) parts.push(row.observations_text.trim());
  const cleanBody = row.body
    .replace(/\r?\n?## 关联知识\r?\n[\s\S]*?(?=\r?\n## |\r?\n# |$)/, '')
    .trim()
    .slice(0, 1800);
  if (cleanBody) parts.push(cleanBody);
  return parts.filter(Boolean).join('\n').slice(0, MAX_EMBED_TEXT_CHARS);
}

interface EmbedCandidateRow {
  id: string;
  title: string;
  domain: string;
  type: string;
  context: string | null;
  summary: string;
  observations_text: string;
  tags_json: string;
  body: string;
  content_hash: string;
}

/**
 * Delta-synchronizes `note_embeddings` in SQLite against active eligible notes.
 * - Strictly excludes `visibility = 'private'` notes from ever leaving SQLite/Markdown or hitting any embedding endpoint.
 * - Strictly excludes `visibility = 'local-only'` notes whenever the provider is non-local (zero cloud egress).
 * - Skips unchanged notes whose `(model, content_hash)` already matches.
 * - Removes embeddings for deleted, archived, private, or newly ineligible (`local-only` on remote) notes.
 * - Re-verifies eligibility and `content_hash` inside the write transaction to prevent stale/private write-back races.
 * - Strictly Fail-Open: never crashes core memory operations if Ollama / remote server is offline.
 */
export async function syncNoteEmbeddings(
  database: ObsidiaryDatabase,
  provider: EmbeddingProvider,
  options?: {
    noteIds?: string[];
    force?: boolean;
    batchSize?: number;
    timeoutMs?: number;
  },
): Promise<EmbeddingSyncSummary> {
  const startedAt = Date.now();
  if (!provider.isAvailable()) {
    return {
      providerId: provider.id,
      available: false,
      embedded: 0,
      skipped: 0,
      removed: 0,
      errors: 0,
      durationMs: Date.now() - startedAt,
    };
  }

  if (options?.noteIds && options.noteIds.length === 0) {
    return {
      providerId: provider.id,
      available: true,
      embedded: 0,
      skipped: 0,
      removed: 0,
      errors: 0,
      durationMs: Date.now() - startedAt,
    };
  }

  const db = database.db;
  const force = Boolean(options?.force);
  const allowLocalOnly = isLocalEmbeddingProvider(provider);
  const eligibleSql = buildEmbedEligibleSql(allowLocalOnly);
  const batchSize = Math.max(
    1,
    Math.min(
      64,
      options?.batchSize ?? (provider instanceof HttpEmbeddingProvider ? provider.batchSize : 16),
    ),
  );

  let removed = 0;
  // Clean up embeddings for deleted, private, local-only (on remote), non-active, or ephemeral inbox notes
  if (!options?.noteIds) {
    const res = db
      .prepare(`
        DELETE FROM note_embeddings
        WHERE note_id NOT IN (
          SELECT id FROM notes WHERE ${eligibleSql}
        )
      `)
      .run();
    removed = Number(res.changes ?? 0);
  }

  let candidates: EmbedCandidateRow[];
  if (options?.noteIds && options.noteIds.length > 0) {
    const placeholders = options.noteIds.map(() => '?').join(', ');
    // Delete any targeted notes that became ineligible (private/local-only-on-remote/archived/draft/daily/deleted)
    const cleanup = db
      .prepare(`
        DELETE FROM note_embeddings
        WHERE note_id IN (${placeholders})
          AND note_id NOT IN (
            SELECT id FROM notes WHERE ${eligibleSql}
          )
      `)
      .run(...options.noteIds);
    removed = Number(cleanup.changes ?? 0);

    candidates = db
      .prepare(`
        SELECT id, title, domain, type, context, summary, observations_text, tags_json, body, content_hash
        FROM notes
        WHERE id IN (${placeholders}) AND ${eligibleSql}
      `)
      .all(...options.noteIds) as unknown as EmbedCandidateRow[];
  } else {
    candidates = db
      .prepare(`
        SELECT id, title, domain, type, context, summary, observations_text, tags_json, body, content_hash
        FROM notes
        WHERE ${eligibleSql}
      `)
      .all() as unknown as EmbedCandidateRow[];
  }

  const existingRows = db
    .prepare('SELECT note_id, model, content_hash FROM note_embeddings')
    .all() as unknown as { note_id: string; model: string; content_hash: string }[];
  const existingMap = new Map(existingRows.map((r) => [r.note_id, r]));

  const dirty: EmbedCandidateRow[] = [];
  let skipped = 0;
  for (const row of candidates) {
    const existing = existingMap.get(row.id);
    if (!force && existing && existing.model === provider.id && existing.content_hash === row.content_hash) {
      skipped++;
    } else {
      dirty.push(row);
    }
  }

  if (dirty.length === 0) {
    return {
      providerId: provider.id,
      available: true,
      embedded: 0,
      skipped,
      removed,
      errors: 0,
      durationMs: Date.now() - startedAt,
    };
  }

  const verifyEligibleStmt = db.prepare(`
    SELECT content_hash
    FROM notes
    WHERE id = ? AND ${eligibleSql}
  `);
  const deleteStaleStmt = db.prepare('DELETE FROM note_embeddings WHERE note_id = ?');
  const upsertStmt = db.prepare(`
    INSERT OR REPLACE INTO note_embeddings (note_id, model, dims, vector, content_hash)
    VALUES (?, ?, ?, ?, ?)
  `);

  let embedded = 0;
  let errors = 0;
  let errorMessage: string | undefined;

  for (let i = 0; i < dirty.length; i += batchSize) {
    const chunk = dirty.slice(i, i + batchSize);
    const texts = chunk.map((r) => buildNoteEmbeddingText(r));
    try {
      const vectors = await provider.embed(texts, {
        isQuery: false,
        timeoutMs: options?.timeoutMs,
      });
      if (vectors.length !== chunk.length) {
        throw new Error(`Embedding count mismatch: expected ${chunk.length}, got ${vectors.length}`);
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        for (let j = 0; j < chunk.length; j++) {
          const row = chunk[j]!;
          const rawVec = vectors[j]!;
          if (rawVec.length === 0) continue;
          const current = verifyEligibleStmt.get(row.id) as { content_hash: string } | undefined;
          if (!current) {
            // Note was deleted or became ineligible while embedding HTTP request was in flight
            deleteStaleStmt.run(row.id);
            continue;
          }
          if (current.content_hash !== row.content_hash) {
            // Note was updated concurrently while embedding HTTP request was in flight; skip stale vector
            continue;
          }
          const vec = l2Normalize(rawVec);
          if (vec.length === 0) continue;
          const bytes = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
          upsertStmt.run(row.id, provider.id, vec.length, bytes, row.content_hash);
          embedded++;
        }
        db.exec('COMMIT');
      } catch (txErr) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore rollback error if SQLite already aborted the transaction
        }
        throw txErr;
      }
    } catch (err) {
      errors += chunk.length;
      errorMessage = err instanceof Error ? err.message : String(err);
      // Fail-fast on unreachable server instead of timing out on every chunk
      break;
    }
  }

  return {
    providerId: provider.id,
    available: errors === 0 || embedded > 0,
    embedded,
    skipped,
    removed,
    errors,
    durationMs: Date.now() - startedAt,
    ...(errorMessage ? { errorMessage } : {}),
  };
}

export function loadCachedEmbeddingsMap(
  database: ObsidiaryDatabase,
  modelId: string,
  eligibleIds?: { has(id: string): boolean },
): Map<string, Float32Array> {
  const rows = database.db
    .prepare('SELECT note_id, vector FROM note_embeddings WHERE model = ?')
    .all(modelId) as unknown as { note_id: string; vector: Uint8Array }[];

  const map = new Map<string, Float32Array>();
  for (const r of rows) {
    if (eligibleIds && !eligibleIds.has(r.note_id)) continue;
    if (!r.vector || r.vector.byteLength < 4 || r.vector.byteLength % 4 !== 0) continue;
    // Copy to an aligned Float32Array safely (SQLite Uint8Array byteOffset may not be 4-byte aligned)
    const aligned = new Uint8Array(r.vector.byteLength);
    aligned.set(r.vector);
    map.set(r.note_id, new Float32Array(aligned.buffer));
  }
  return map;
}

export function getEmbeddingCoverageStats(
  database: ObsidiaryDatabase,
  providerId: string,
  options?: { allowLocalOnly?: boolean },
): { eligibleNotes: number; embeddedNotes: number; upToDateNotes: number; dims?: number } {
  const db = database.db;
  const allowLocalOnly = options?.allowLocalOnly ?? true;
  const eligibleSql = buildEmbedEligibleSql(allowLocalOnly);
  const joinedEligibleSql = buildEmbedEligibleSql(allowLocalOnly, 'n');
  const eligibleRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM notes WHERE ${eligibleSql}`)
    .get() as { cnt: number } | undefined;
  const embRow = db
    .prepare(`
      SELECT
        COUNT(*) AS cnt,
        SUM(CASE WHEN e.content_hash = n.content_hash THEN 1 ELSE 0 END) AS fresh_cnt,
        MAX(e.dims) AS max_dims
      FROM note_embeddings e
      JOIN notes n ON n.id = e.note_id
      WHERE e.model = ?
        AND ${joinedEligibleSql}
    `)
    .get(providerId) as { cnt: number; fresh_cnt: number | null; max_dims: number | null } | undefined;

  return {
    eligibleNotes: eligibleRow?.cnt ?? 0,
    embeddedNotes: embRow?.cnt ?? 0,
    upToDateNotes: embRow?.fresh_cnt ?? 0,
    ...(embRow?.max_dims ? { dims: embRow.max_dims } : {}),
  };
}

/**
 * Non-blocking debounced async background embedding queue for MCP write operations.
 * Keeps `saveMemory` / `updateMemory` latency at ~8ms while keeping vectors fresh in background.
 */
export class EmbeddingSyncQueue {
  private readonly database: ObsidiaryDatabase;
  private readonly provider: EmbeddingProvider;
  private timer: NodeJS.Timeout | undefined;
  private pendingIds = new Set<string>();
  private inFlight: Promise<EmbeddingSyncSummary | undefined> = Promise.resolve(undefined);
  private closed = false;

  constructor(database: ObsidiaryDatabase, provider: EmbeddingProvider) {
    this.database = database;
    this.provider = provider;
  }

  enqueue(noteId: string, debounceMs = 300): boolean {
    if (this.closed || !this.provider.isAvailable()) return false;
    this.pendingIds.add(noteId);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drainAsync();
    }, debounceMs);
    this.timer.unref();
    return true;
  }

  private drainAsync(): Promise<EmbeddingSyncSummary | undefined> {
    if (this.closed || this.pendingIds.size === 0 || !this.provider.isAvailable()) {
      return this.inFlight;
    }
    const ids = [...this.pendingIds];
    this.pendingIds.clear();
    this.inFlight = this.inFlight
      .catch(() => undefined)
      .then(() =>
        this.closed
          ? undefined
          : syncNoteEmbeddings(this.database, this.provider, { noteIds: ids }).catch(() => undefined),
      );
    return this.inFlight;
  }

  cancel(): void {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pendingIds.clear();
  }

  async flushAsync(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    // Loop until all items enqueued while draining have also flushed
    while (!this.closed) {
      if (this.pendingIds.size > 0) {
        await this.drainAsync();
      } else {
        await this.inFlight.catch(() => undefined);
        if (this.pendingIds.size === 0) break;
      }
    }
    this.closed = true;
  }
}
