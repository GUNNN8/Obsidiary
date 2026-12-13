import {
  formatLocalIsoTimestamp,
  normalizeFsPath,
  toMemoryUri,
} from '../config.js';
import {
  NullEmbeddingProvider,
  type EmbeddingProvider,
  type MemoryConfidence,
  type MemoryDomain,
  type MemoryStatus,
  type MemoryType,
  type MemoryVisibility,
  type RecallHit,
  type RecallOptions,
  type RecallResult,
  type RelationType,
} from '../types.js';
import type { ObsidiaryDatabase } from './db.js';
import {
  dotProductNormalized,
  HttpEmbeddingProvider,
  l2Normalize,
  loadCachedEmbeddingsMap,
} from './embeddings.js';
import { runPersonalizedPageRank, type PprEdgeInput } from './ppr.js';
import {
  buildTrigramFtsQuery,
  buildUnicodeFtsQuery,
  extractQueryTerms,
} from './tokenizer.js';

interface NoteDbRow {
  id: string;
  rel_path: string;
  title: string;
  type: MemoryType;
  domain: MemoryDomain;
  project: string | null;
  visibility: MemoryVisibility;
  status: MemoryStatus;
  pinned: number;
  confidence: MemoryConfidence;
  summary: string;
  body: string;
  observations_text: string;
  tags_json: string;
  anchors_json: string;
  valid_from: string;
  valid_until: string | null;
  superseded_by: string | null;
  updated: string;
  verified_at: string | null;
  access_count: number | null;
}

const DOMAIN_HALF_LIFE_DAYS: Record<MemoryDomain, number> = {
  profile: 365,
  life: 240,
  learning: 240,
  work: 180,
  tech: 180,
  entity: 240,
  project: 90,
};

const CONFIDENCE_MULTIPLIER: Record<MemoryConfidence, number> = {
  high: 1.1,
  medium: 1.0,
  low: 0.88,
};

export function resolveProjectForCwd(
  database: ObsidiaryDatabase,
  cwd?: string,
  includePrivate = false,
): { project: string; noteId: string } | undefined {
  if (!cwd) return undefined;
  const normCwd = normalizeFsPath(cwd);
  const visibilityFilter = includePrivate ? '' : "AND n.visibility != 'private'";
  const routes = database.db
    .prepare(`
      SELECT wr.norm_path, wr.project, wr.note_id
      FROM workspace_routes wr
      JOIN notes n ON n.id = wr.note_id
      WHERE n.status = 'active' ${visibilityFilter}
    `)
    .all() as unknown as { norm_path: string; project: string; note_id: string }[];

  let best: { project: string; noteId: string; len: number } | undefined;
  for (const r of routes) {
    if (normCwd === r.norm_path || normCwd.startsWith(`${r.norm_path}/`)) {
      if (!best || r.norm_path.length > best.len) {
        best = { project: r.project, noteId: r.note_id, len: r.norm_path.length };
      }
    }
  }
  return best ? { project: best.project, noteId: best.noteId } : undefined;
}

export function computeStaleDays(verifiedOrUpdatedIso: string | null | undefined, nowMs = Date.now()): number {
  if (!verifiedOrUpdatedIso) return 0;
  const t = Date.parse(verifiedOrUpdatedIso);
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, Math.floor((nowMs - t) / (24 * 60 * 60 * 1000)));
}

function isBiTemporallyEligible(
  row: NoteDbRow,
  asOfIso: string,
  hasExplicitAsOf: boolean,
  includeArchived: boolean,
  includeDrafts: boolean,
): boolean {
  if (!includeDrafts && row.status === 'draft') return false;
  if (!includeArchived && row.status === 'archived') return false;

  const parsedAsOfMs = Date.parse(asOfIso);
  const validExplicitAsOf = hasExplicitAsOf && Number.isFinite(parsedAsOfMs);
  const asOfMs = Number.isFinite(parsedAsOfMs) ? parsedAsOfMs : Date.now();
  const validFromMs = Date.parse(row.valid_from);
  const validUntilMs = row.valid_until ? Date.parse(row.valid_until) : NaN;

  if (validExplicitAsOf) {
    if (Number.isFinite(validFromMs) && validFromMs > asOfMs) return false;
    if (Number.isFinite(validUntilMs) && validUntilMs < asOfMs) return false;
    // Superseded notes lacking valid_until are only eligible at historical dates before they were updated/superseded
    if (row.status === 'superseded' && !Number.isFinite(validUntilMs)) {
      const updatedMs = Date.parse(row.updated);
      if (Number.isFinite(updatedMs) && updatedMs <= asOfMs) return false;
    }
    // Historical point-in-time query includes notes that were valid at `asOf`, even if later superseded!
    return true;
  }

  // Default "now" recall excludes superseded facts, future-dated facts, and expired facts
  if (row.status === 'superseded') return false;
  if (Number.isFinite(validFromMs) && validFromMs > asOfMs) return false;
  if (Number.isFinite(validUntilMs) && validUntilMs < asOfMs) return false;
  return true;
}

function extractBestSnippet(row: NoteDbRow, keywords: string[], maxLen = 260): string {
  const combined = `${row.observations_text ? row.observations_text + '\n' : ''}${row.body}`;
  const lines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('## 关联知识'));

  const lowerKeywords = keywords.map((k) => k.toLowerCase());
  let bestLine = '';
  let bestHits = -1;

  for (const line of lines) {
    const lower = line.toLowerCase();
    let hits = 0;
    for (const kw of lowerKeywords) {
      if (kw && lower.includes(kw)) hits++;
    }
    if (hits > bestHits) {
      bestHits = hits;
      bestLine = line;
    }
  }

  const chosen = bestHits > 0 ? bestLine : row.summary || lines[0] || row.title;
  return chosen.length > maxLen ? `${chosen.slice(0, maxLen - 3)}...` : chosen;
}

function safeParseArray(json: string): string[] {
  try {
    const arr = JSON.parse(json);
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

export async function recallMemories(
  database: ObsidiaryDatabase,
  options: RecallOptions,
  embeddingProvider: EmbeddingProvider = new NullEmbeddingProvider(),
): Promise<RecallResult> {
  const db = database.db;
  const nowIso = formatLocalIsoTimestamp();
  const hasExplicitAsOf = Boolean(options.asOf);
  const asOfIso = options.asOf ?? nowIso;
  const rawLimit = options.limit ?? 8;
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(30, Math.floor(rawLimit))) : 8;
  const rawDepth = options.depth ?? 1;
  const depth = Number.isFinite(rawDepth) ? Math.max(0, Math.min(2, Math.floor(rawDepth))) : 1;
  const includeArchived = Boolean(options.includeArchived);
  const includeDrafts = Boolean(options.includeDrafts);
  const includePrivate = Boolean(options.includePrivate);

  const matchedCwdRoute = resolveProjectForCwd(database, options.cwd, includePrivate);
  const activeProject = options.project ?? matchedCwdRoute?.project;

  // Load candidate notes metadata + access stats
  const allRows = db
    .prepare(`
      SELECT n.*, a.access_count
      FROM notes n
      LEFT JOIN access_stats a ON a.note_id = n.id
    `)
    .all() as unknown as NoteDbRow[];

  const eligibleMap = new Map<string, NoteDbRow>();
  for (const row of allRows) {
    if (!includePrivate && row.visibility === 'private') continue;
    if (!isBiTemporallyEligible(row, asOfIso, hasExplicitAsOf, includeArchived, includeDrafts)) continue;
    if (options.types && options.types.length > 0 && !options.types.includes(row.type)) continue;
    if (options.domain && row.domain !== options.domain) continue;
    if (options.project && row.project !== options.project) continue;
    eligibleMap.set(row.id, row);
  }

  // Push eligibility filters into FTS5 & Trigram JOINs BEFORE LIMIT so archived/private/other-scope notes cannot starve results
  const noteWhereParts: string[] = [];
  const noteWhereParams: string[] = [];
  if (!includePrivate) {
    noteWhereParts.push("n.visibility != 'private'");
  }
  if (!includeDrafts) {
    noteWhereParts.push("n.status != 'draft'");
  }
  if (!includeArchived) {
    noteWhereParts.push("n.status != 'archived'");
  }
  if (!hasExplicitAsOf) {
    noteWhereParts.push("n.status != 'superseded'");
  }
  if (options.types && options.types.length > 0) {
    noteWhereParts.push(`n.type IN (${options.types.map(() => '?').join(', ')})`);
    noteWhereParams.push(...options.types);
  }
  if (options.domain) {
    noteWhereParts.push('n.domain = ?');
    noteWhereParams.push(options.domain);
  }
  if (options.project) {
    noteWhereParts.push('n.project = ?');
    noteWhereParams.push(options.project);
  }
  const extraNoteWhereSql = noteWhereParts.length > 0 ? ` AND ${noteWhereParts.join(' AND ')}` : '';

  const trimmedQuery = options.query.trim();
  const { ftsTerms, displayKeywords } = extractQueryTerms(trimmedQuery);
  const queryTermsLower = ftsTerms.map((t) => t.toLowerCase()).filter((t) => t.length > 0);

  // Channel A: CJK 1+2-gram BM25 (unicode61)
  const bm25Ranks = new Map<string, number>();
  const bm25Weights = new Map<string, number>();
  const unicodeFtsQuery = buildUnicodeFtsQuery(trimmedQuery);
  if (unicodeFtsQuery) {
    try {
      const ftsRows = db
        .prepare(`
          SELECT notes_fts.note_id, bm25(notes_fts, 5.0, 3.0, 2.5, 2.0, 1.0) AS rank_score
          FROM notes_fts
          JOIN notes n ON n.id = notes_fts.note_id
          WHERE notes_fts MATCH ?${extraNoteWhereSql}
          ORDER BY rank_score ASC
          LIMIT 60
        `)
        .all(unicodeFtsQuery, ...noteWhereParams) as unknown as { note_id: string; rank_score: number }[];
      let r = 1;
      for (const row of ftsRows) {
        if (!eligibleMap.has(row.note_id)) continue;
        bm25Ranks.set(row.note_id, r++);
        // bm25 returns negative values (more negative = stronger match)
        bm25Weights.set(row.note_id, Math.max(0.1, -row.rank_score));
      }
    } catch {
      // Malformed FTS fallback handled cleanly
    }
  }

  // Channel B: Trigram exact substring FTS5
  const trigramRanks = new Map<string, number>();
  const trigramQuery = buildTrigramFtsQuery(trimmedQuery);
  if (trigramQuery) {
    try {
      const triRows = db
        .prepare(`
          SELECT notes_trigram.note_id, bm25(notes_trigram, 3.0, 1.0) AS rank_score
          FROM notes_trigram
          JOIN notes n ON n.id = notes_trigram.note_id
          WHERE notes_trigram MATCH ?${extraNoteWhereSql}
          ORDER BY rank_score ASC
          LIMIT 40
        `)
        .all(trigramQuery, ...noteWhereParams) as unknown as { note_id: string; rank_score: number }[];
      let r = 1;
      for (const row of triRows) {
        if (!eligibleMap.has(row.note_id)) continue;
        trigramRanks.set(row.note_id, r++);
      }
    } catch {
      // ignore trigram parse fallback
    }
  }

  // Channel C (V2): Dense semantic vector similarity via EmbeddingProvider (Ollama / OpenAI-compatible)
  const vectorRanks = new Map<string, number>();
  const vectorScores = new Map<string, number>();
  const effectiveMinSim =
    options.minVectorSimilarity ??
    (embeddingProvider instanceof HttpEmbeddingProvider ? embeddingProvider.minSimilarity : 0.45);
  if (!options.skipVector && trimmedQuery && embeddingProvider.isAvailable()) {
    try {
      const cachedVectors = loadCachedEmbeddingsMap(database, embeddingProvider.id, eligibleMap);
      if (cachedVectors.size > 0) {
        const [rawQVec] = await embeddingProvider.embed([trimmedQuery], {
          isQuery: true,
          timeoutMs: options.vectorTimeoutMs,
        });
        if (rawQVec && rawQVec.length > 0) {
          const qVec = l2Normalize(rawQVec);
          const scored: { id: string; sim: number }[] = [];
          for (const [noteId, vec] of cachedVectors.entries()) {
            const sim = dotProductNormalized(qVec, vec);
            if (sim >= effectiveMinSim) scored.push({ id: noteId, sim });
          }
          scored.sort((a, b) => b.sim - a.sim);
          scored.slice(0, 40).forEach((s, idx) => {
            vectorRanks.set(s.id, idx + 1);
            vectorScores.set(s.id, s.sim);
          });
        }
      }
    } catch {
      // Fail-open if embedding provider is offline or times out
    }
  }

  // Channel D: HippoRAG 2-inspired Personalized PageRank (PPR) over knowledge graph
  const pprRanks = new Map<string, number>();
  const pprScores = new Map<string, number>();
  let pprProvenance = new Map<string, { fromId: string; relationType: RelationType; weight: number }[]>();

  if (depth > 0) {
    const seeds = new Map<string, number>();
    for (const [id, r] of bm25Ranks.entries()) {
      if (r <= 12) seeds.set(id, (seeds.get(id) ?? 0) + 1 / (5 + r));
    }
    for (const [id, r] of trigramRanks.entries()) {
      if (r <= 10) seeds.set(id, (seeds.get(id) ?? 0) + 0.8 / (5 + r));
    }
    for (const [id, r] of vectorRanks.entries()) {
      if (r <= 10 && (vectorScores.get(id) ?? 0) >= Math.max(effectiveMinSim, 0.46)) {
        seeds.set(id, (seeds.get(id) ?? 0) + 0.9 / (5 + r));
      }
    }

    if (seeds.size > 0) {
      const rawEdges = db
        .prepare('SELECT src_id, dst_id, relation_type, is_typed FROM edges WHERE dst_id IS NOT NULL')
        .all() as unknown as {
        src_id: string;
        dst_id: string;
        relation_type: RelationType;
        is_typed: number;
      }[];

      const validEdges: PprEdgeInput[] = [];
      for (const e of rawEdges) {
        if (!eligibleMap.has(e.src_id) || !eligibleMap.has(e.dst_id)) continue;
        validEdges.push({
          srcId: e.src_id,
          dstId: e.dst_id,
          relationType: e.relation_type,
          isTyped: e.is_typed === 1,
        });
      }

      const ppr = runPersonalizedPageRank({
        seeds,
        edges: validEdges,
        maxHops: depth,
      });
      pprProvenance = ppr.provenance;

      const sortedPpr = [...ppr.scores.entries()].sort((a, b) => b[1] - a[1]);
      sortedPpr.slice(0, 40).forEach(([id, score], idx) => {
        pprRanks.set(id, idx + 1);
        pprScores.set(id, score);
      });
    }
  }

  // Union of all candidate IDs (or domain/recent fallback when query is empty)
  const candidateIds = new Set<string>([
    ...bm25Ranks.keys(),
    ...trigramRanks.keys(),
    ...vectorRanks.keys(),
    ...pprRanks.keys(),
  ]);

  if (!trimmedQuery) {
    for (const row of eligibleMap.values()) {
      if (options.domain && row.domain !== options.domain) continue;
      if (activeProject && options.project && row.project !== activeProject) continue;
      candidateIds.add(row.id);
    }
  }

  // Reciprocal Rank Fusion (RRF, k=60) + ACT-R activation multiplier
  const RRF_K = 60;
  const nowMs = Date.now();
  const scoredHits: RecallHit[] = [];

  for (const id of candidateIds) {
    const row = eligibleMap.get(id);
    if (!row) continue;

    // Strict domain/project filter when caller explicitly passed domain/project
    if (options.domain && row.domain !== options.domain) continue;
    if (options.project && row.project !== options.project) continue;

    const bm25R = bm25Ranks.get(id);
    const bm25ScoreVal = bm25Weights.get(id);
    const triR = trigramRanks.get(id);
    const pprR = pprRanks.get(id);
    const vecR = vectorRanks.get(id);

    // Compute lexical term coverage & title hit so downstream gates (PreInvocation) can block single-common-word noise
    let matchedTermsCount = 0;
    let titleMatched = false;
    const queryTermsCount = queryTermsLower.length;
    if (queryTermsCount > 0 && (bm25R !== undefined || triR !== undefined)) {
      const titleLower = row.title.toLowerCase();
      const searchableLower = `${titleLower}\n${row.tags_json.toLowerCase()}\n${row.summary.toLowerCase()}\n${row.observations_text.toLowerCase()}\n${row.body.toLowerCase()}`;
      const trimmedLower = trimmedQuery.toLowerCase();
      if (trimmedLower.length >= 2 && titleLower.includes(trimmedLower)) {
        titleMatched = true;
      }
      for (const term of queryTermsLower) {
        if (searchableLower.includes(term)) {
          matchedTermsCount++;
          if (!titleMatched && term.length >= 2 && titleLower.includes(term)) {
            titleMatched = true;
          }
        }
      }
    }
    const lexicalCoverage =
      queryTermsCount > 0 && (bm25R !== undefined || triR !== undefined)
        ? Number((matchedTermsCount / queryTermsCount).toFixed(3))
        : undefined;

    let rrfScore = 0;
    const matchedVia: RecallHit['matchedVia'] = [];
    if (bm25R !== undefined) {
      rrfScore += 1.0 / (RRF_K + bm25R);
      matchedVia.push('bm25');
    }
    if (triR !== undefined) {
      rrfScore += 0.9 / (RRF_K + triR);
      matchedVia.push('trigram');
    }
    if (vecR !== undefined) {
      const vecWeight = (vectorScores.get(id) ?? 0) >= 0.6 ? 1.15 : 1.0;
      rrfScore += vecWeight / (RRF_K + vecR);
      matchedVia.push('vector');
    }
    if (pprR !== undefined) {
      // PPR strongly boosts multi-hop neighbors AND reinforces lexical/vector hubs
      const noDirect = bm25R === undefined && triR === undefined && vecR === undefined;
      const pprWeight = noDirect ? 0.72 : 0.55;
      rrfScore += pprWeight / (RRF_K + pprR);
      if (noDirect) {
        matchedVia.push('ppr_graph');
      } else if ((pprScores.get(id) ?? 0) > 0.02) {
        matchedVia.push('ppr_graph');
      }
    }

    if (!trimmedQuery) {
      rrfScore = 0.02;
    }

    // Exact title match boost
    if (trimmedQuery && row.title.toLowerCase().includes(trimmedQuery.toLowerCase())) {
      rrfScore *= 1.35;
    }

    // ACT-R / Generative Agents Memory Activation Multiplier
    const staleDays = computeStaleDays(row.verified_at ?? row.updated, nowMs);
    const halfLife = DOMAIN_HALF_LIFE_DAYS[row.domain] ?? 180;
    const recencyFactor = 0.72 + 0.28 * Math.exp((-Math.LN2 * staleDays) / halfLife);
    const accessCount = row.access_count ?? 0;
    const accessFactor = 1 + 0.08 * Math.log(1 + accessCount);
    const confidenceFactor = CONFIDENCE_MULTIPLIER[row.confidence] ?? 1.0;
    const pinnedFactor = row.pinned === 1 ? 1.15 : 1.0;

    let scopeFactor = 1.0;
    if (options.domain && row.domain === options.domain) scopeFactor *= 1.25;
    if (activeProject && row.project === activeProject) scopeFactor *= 1.35;
    if (matchedCwdRoute && row.id === matchedCwdRoute.noteId) scopeFactor *= 1.15;

    const activationMultiplier =
      recencyFactor * accessFactor * confidenceFactor * pinnedFactor * scopeFactor;
    const finalScore = rrfScore * activationMultiplier;

    const provList = pprProvenance.get(id);
    const connectedVia = provList
      ?.map((p) => {
        const srcRow = eligibleMap.get(p.fromId);
        return srcRow ? { fromTitle: srcRow.title, relationType: p.relationType } : null;
      })
      .filter((x): x is { fromTitle: string; relationType: RelationType } => x !== null);

    scoredHits.push({
      id: row.id,
      uri: toMemoryUri(row.rel_path),
      title: row.title,
      relPath: row.rel_path,
      type: row.type,
      domain: row.domain,
      ...(row.project ? { project: row.project } : {}),
      status: row.status,
      visibility: row.visibility,
      confidence: row.confidence,
      pinned: row.pinned === 1,
      summary: row.summary,
      snippet: extractBestSnippet(row, displayKeywords),
      tags: safeParseArray(row.tags_json),
      anchors: safeParseArray(row.anchors_json),
      validFrom: row.valid_from,
      ...(row.valid_until ? { validUntil: row.valid_until } : {}),
      ...(row.superseded_by ? { supersededBy: row.superseded_by } : {}),
      updated: row.updated,
      ...(row.verified_at ? { verifiedAt: row.verified_at } : {}),
      staleDays,
      accessCount,
      matchedVia,
      ...(connectedVia && connectedVia.length > 0 ? { connectedVia } : {}),
      score: {
        ...(bm25R !== undefined ? { bm25Rank: bm25R } : {}),
        ...(bm25ScoreVal !== undefined ? { bm25Score: Number(bm25ScoreVal.toFixed(3)) } : {}),
        ...(triR !== undefined ? { trigramRank: triR } : {}),
        ...(lexicalCoverage !== undefined
          ? {
              lexicalCoverage,
              matchedTermsCount,
              queryTermsCount,
              titleMatched,
            }
          : {}),
        ...(pprScores.has(id) ? { pprScore: Number(pprScores.get(id)!.toFixed(4)) } : {}),
        ...(vectorScores.has(id) ? { vectorScore: Number(vectorScores.get(id)!.toFixed(4)) } : {}),
        rrfScore: Number(rrfScore.toFixed(5)),
        activationMultiplier: Number(activationMultiplier.toFixed(3)),
        finalScore: Number(finalScore.toFixed(5)),
      },
    });
  }

  scoredHits.sort((a, b) => b.score.finalScore - a.score.finalScore);
  const topHits = scoredHits.slice(0, limit);

  const visibleIndexedCount = includePrivate
    ? allRows.length
    : allRows.filter((row) => row.visibility !== 'private').length;

  return {
    query: options.query,
    asOf: asOfIso,
    ...(activeProject ? { matchedProject: activeProject } : {}),
    totalIndexed: visibleIndexedCount,
    hits: topHits,
  };
}
