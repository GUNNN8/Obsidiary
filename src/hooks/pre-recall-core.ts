import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isLocalEndpointUrl,
  resolveEffectiveWorkspaceVaultPolicies,
  resolveWorkspaceVaultConfig,
  toMemoryUri,
  type ObsidiaryConfig,
} from '../config.js';
import { ObsidiaryService } from '../governance/service.js';
import { findWorkspaceVaultByCwd } from '../governance/workspace-vaults.js';
import { extractQueryTerms } from '../index/tokenizer.js';
import { NullEmbeddingProvider, type RecallHit } from '../types.js';
import { readParsedNote } from '../vault/store.js';

export interface ConvDedupEntry {
  lastInputHash: string;
  injectedVersions: Record<string, string>; // noteId -> updated ISO
  touchedAt: number;
}

type HookStateFile = Record<string, ConvDedupEntry>;

const TRIVIAL_INPUT_REGEX =
  /^(好|好的|可以|行|嗯|嗯嗯|收到|明白|了解|谢谢|感谢|继续|开始|开始吧|没问题|同意|通过|ok|okay|yes|no|yep|nope|sure|thanks|thank you|proceed|continue|go ahead|done|lgtm)[!！。.,，?？\s]*$/i;

const MAX_STATE_CONVERSATIONS = 60;
export const PRE_RECALL_MAX_TOTAL_CHARS = 1600;
export const PRE_RECALL_MAX_PER_NOTE_CHARS = 440;
export const PRE_RECALL_MIN_FINAL_SCORE = 0.015;
export const PRE_RECALL_MIN_PPR_ONLY_SCORE = 0.08;
export const PRE_RECALL_MIN_VECTOR_ONLY_SCORE = 0.47;
export const PRE_RECALL_VECTOR_TIMEOUT_MS = 1200;
export const PRE_RECALL_MIN_BM25_SCORE = 1.2;

export interface PreRecallHitEvaluation {
  eligible: boolean;
  directEligible: boolean;
  reason: string;
  channels: string[];
}

/**
 * Evaluates a single candidate hit against Pre-Recall's strict relevance guardrails.
 * - Blocks non-active notes (draft/archived/superseded) and ephemeral inbox logs/captures.
 * - Prevents OR-query single-common-word lexical/trigram false positives on long sentences.
 * - Requires PPR-only neighbors to originate from a strong direct hit (when directTitles is provided).
 */
export function evaluatePreRecallHit(
  hit: RecallHit,
  directAcceptedTitles?: ReadonlySet<string>,
): PreRecallHitEvaluation {
  const lowerPath = hit.relPath.toLowerCase();
  if (hit.status !== 'active') {
    return { eligible: false, directEligible: false, reason: `非活跃状态 (${hit.status})`, channels: [] };
  }
  if (lowerPath.startsWith('00-inbox/daily/') || lowerPath.startsWith('00-inbox/captures/')) {
    return { eligible: false, directEligible: false, reason: '临时流水/捕获草稿不直接参与预召回', channels: [] };
  }
  if (hit.score.finalScore < PRE_RECALL_MIN_FINAL_SCORE) {
    return {
      eligible: false,
      directEligible: false,
      reason: `综合分 ${hit.score.finalScore} 低于阈值 ${PRE_RECALL_MIN_FINAL_SCORE}`,
      channels: [],
    };
  }

  const hasTrigram = hit.score.trigramRank !== undefined;
  const bm25Score = hit.score.bm25Score ?? 0;
  const coverage = hit.score.lexicalCoverage ?? 0;
  const matchedTerms = hit.score.matchedTermsCount ?? 0;
  const queryTerms = hit.score.queryTermsCount ?? 0;
  const titleMatched = Boolean(hit.score.titleMatched);

  const hasStrongTrigram =
    hasTrigram && (queryTerms <= 4 || coverage >= 0.28 || (titleMatched && coverage >= 0.22));

  const hasStrongBm25 =
    hit.score.bm25Rank !== undefined &&
    ((queryTerms <= 2 && coverage >= 0.5 && bm25Score >= PRE_RECALL_MIN_BM25_SCORE) ||
      (queryTerms >= 3 &&
        queryTerms <= 4 &&
        matchedTerms >= 2 &&
        coverage >= 0.45 &&
        bm25Score >= 1.5) ||
      (queryTerms >= 5 &&
        matchedTerms >= 3 &&
        coverage >= 0.35 &&
        bm25Score >= 2.0) ||
      (titleMatched && queryTerms <= 4 && coverage >= 0.34 && bm25Score >= 1.0));

  const hasStrongLexical = hasStrongTrigram || hasStrongBm25;
  const hasStrongVector = (hit.score.vectorScore ?? 0) >= PRE_RECALL_MIN_VECTOR_ONLY_SCORE;
  const directEligible = hasStrongLexical || hasStrongVector;

  const connectedFromDirect =
    !directAcceptedTitles ||
    Boolean(hit.connectedVia?.some((c) => directAcceptedTitles.has(c.fromTitle)));
  const hasStrongPpr =
    (hit.score.pprScore ?? 0) >= PRE_RECALL_MIN_PPR_ONLY_SCORE &&
    Boolean(hit.connectedVia && hit.connectedVia.length > 0) &&
    connectedFromDirect;

  if (!directEligible && !hasStrongPpr) {
    const lexNote =
      hit.score.bm25Rank !== undefined || hasTrigram
        ? `弱词法命中(bm25=${bm25Score}, 词覆盖=${matchedTerms}/${queryTerms})`
        : '无强词面命中';
    const pprNote =
      (hit.score.pprScore ?? 0) >= PRE_RECALL_MIN_PPR_ONLY_SCORE && !connectedFromDirect
        ? '上游种子未过门控(已拦截连锁 PPR)'
        : `有效边 PPR(${hit.score.pprScore ?? '无'}) < ${PRE_RECALL_MIN_PPR_ONLY_SCORE}`;
    return {
      eligible: false,
      directEligible: false,
      reason: `${lexNote}，向量(${hit.score.vectorScore ?? '无'}) < ${PRE_RECALL_MIN_VECTOR_ONLY_SCORE}，${pprNote}`,
      channels: [],
    };
  }

  const channels: string[] = [];
  if (hasStrongTrigram) channels.push(`精确短语(${matchedTerms}/${queryTerms})`);
  else if (hasStrongBm25) channels.push(`强词法(${matchedTerms}/${queryTerms}, bm25=${bm25Score})`);
  if (hasStrongVector) channels.push(`强向量(${hit.score.vectorScore})`);
  if (hasStrongPpr) channels.push(`真实边 PPR(${hit.score.pprScore})`);

  return {
    eligible: true,
    directEligible,
    reason: `通过：${channels.join(' + ')}`,
    channels,
  };
}

/**
 * Two-pass list filter so PPR-only neighbors are accepted ONLY when anchored to at least one
 * strong direct lexical/vector hit in the same recall batch.
 */
export function selectPreRecallHits(
  hits: RecallHit[],
  maxCount = 3,
): {
  accepted: RecallHit[];
  evaluations: { hit: RecallHit; eval: PreRecallHitEvaluation; accepted: boolean; reason: string }[];
} {
  const directAcceptedTitles = new Set<string>();
  for (const h of hits) {
    const firstPass = evaluatePreRecallHit(h);
    if (firstPass.directEligible) {
      directAcceptedTitles.add(h.title);
    }
  }

  const accepted: RecallHit[] = [];
  const evaluations: { hit: RecallHit; eval: PreRecallHitEvaluation; accepted: boolean; reason: string }[] = [];
  for (const h of hits) {
    const ev = evaluatePreRecallHit(h, directAcceptedTitles);
    if (ev.eligible && accepted.length < maxCount) {
      accepted.push(h);
      evaluations.push({ hit: h, eval: ev, accepted: true, reason: ev.reason });
    } else if (ev.eligible) {
      evaluations.push({
        hit: h,
        eval: ev,
        accepted: false,
        reason: `超出单次预召回上限（最多 ${maxCount} 篇）`,
      });
    } else {
      evaluations.push({ hit: h, eval: ev, accepted: false, reason: ev.reason });
    }
  }
  return { accepted, evaluations };
}

export function cleanPreRecallInput(raw: string): string {
  return raw
    .replace(/<\/?USER_REQUEST>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isTrivialInput(cleaned: string): boolean {
  if (cleaned.length < 4) return true;
  if (cleaned.startsWith('/')) return true;
  if (TRIVIAL_INPUT_REGEX.test(cleaned)) return true;
  return false;
}

function sha1(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

export function getPreRecallStatePath(vaultPath: string): string {
  return path.join(vaultPath, '.obsidiary', '.pre-invoke-state.json');
}

function readHookState(statePath: string): HookStateFile {
  if (!fs.existsSync(statePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as HookStateFile)
      : {};
  } catch {
    return {};
  }
}

function writeHookState(statePath: string, state: HookStateFile): void {
  try {
    const entries = Object.entries(state);
    if (entries.length > MAX_STATE_CONVERSATIONS) {
      entries.sort((a, b) => b[1].touchedAt - a[1].touchedAt);
      const trimmed: HookStateFile = {};
      for (const [k, v] of entries.slice(0, MAX_STATE_CONVERSATIONS)) {
        trimmed[k] = v;
      }
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, JSON.stringify(trimmed), 'utf8');
      return;
    }
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state), 'utf8');
  } catch {
    // Non-fatal: dedup state is purely opportunistic
  }
}

export function compactPreRecallNoteExcerpt(
  body: string,
  maxChars: number,
  focusHint?: { query?: string; snippet?: string },
): string {
  const cleaned = body
    .replace(/\r?\n?## 关联知识\r?\n[\s\S]*?(?=\r?\n## |\r?\n# |$)/, '')
    .replace(/^#\s+.*\r?\n+/, '')
    .replace(/\r?\n{3,}/g, '\n\n')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;

  if (focusHint && (focusHint.query?.trim() || focusHint.snippet?.trim())) {
    const lines = cleaned.split(/\r?\n/);
    const keywords = focusHint.query
      ? extractQueryTerms(focusHint.query).displayKeywords.map((k) => k.toLowerCase())
      : [];
    const snippetNeedle = (focusHint.snippet ?? '').replace(/\.\.\.$/, '').trim().toLowerCase().slice(0, 48);

    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < lines.length; i++) {
      const lineLower = lines[i]!.trim().toLowerCase();
      if (!lineLower) continue;
      let score = 0;
      if (snippetNeedle.length >= 12 && lineLower.includes(snippetNeedle)) {
        score += 10;
      }
      for (const kw of keywords) {
        if (kw.length >= 2 && lineLower.includes(kw)) {
          score += kw.length >= 3 ? 2 : 1;
        }
      }
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    if (bestIdx > 0 && bestScore >= 2) {
      let sectionHeading = '';
      for (let h = bestIdx; h >= 0; h--) {
        const trimmed = lines[h]!.trim();
        if (/^#{2,4}\s+/.test(trimmed)) {
          sectionHeading = trimmed;
          break;
        }
      }
      const startLine = Math.max(0, bestIdx - 1);
      const selected: string[] = [];
      let used = 0;
      if (sectionHeading && lines[startLine]?.trim() !== sectionHeading) {
        selected.push(sectionHeading);
        used += sectionHeading.length + 1;
      }
      for (let i = startLine; i < lines.length; i++) {
        const line = lines[i]!;
        if (used + line.length + 1 > maxChars - 4) {
          if (selected.length === (sectionHeading ? 1 : 0)) {
            const avail = Math.max(80, maxChars - used - 4);
            selected.push(`${line.slice(0, avail).trimEnd()}...`);
          }
          break;
        }
        selected.push(line);
        used += line.length + 1;
      }
      const focused = selected.join('\n').trim();
      if (focused.length >= 24) {
        return focused.length > maxChars ? `${focused.slice(0, maxChars - 3).trimEnd()}...` : focused;
      }
    }
  }

  return `${cleaned.slice(0, maxChars - 3).trimEnd()}...`;
}

async function querySingleVaultPreRecall(params: {
  config: ObsidiaryConfig;
  vaultSlug: 'global' | string;
  query: string;
  cwd?: string;
  convId?: string;
  inputHash: string;
  dedupByLastInputHash: boolean;
  nowMs: number;
  forceNoRemoteEmbedding?: boolean;
  maxHits: number;
}): Promise<{
  hits: {
    vaultSlug: 'global' | string;
    vaultPath: string;
    hit: RecallHit;
    uri: string;
  }[];
  statePath: string;
  convEntry: ConvDedupEntry;
}> {
  const statePath = getPreRecallStatePath(params.config.vaultPath);
  const state = params.convId ? readHookState(statePath) : {};
  const convEntry: ConvDedupEntry = (params.convId && state[params.convId]) || {
    lastInputHash: '',
    injectedVersions: {},
    touchedAt: params.nowMs,
  };

  if (params.dedupByLastInputHash && params.convId && convEntry.lastInputHash === params.inputHash) {
    return { hits: [], statePath, convEntry };
  }

  if (params.convId && params.dedupByLastInputHash) {
    convEntry.lastInputHash = params.inputHash;
    convEntry.touchedAt = params.nowMs;
    state[params.convId] = convEntry;
    writeHookState(statePath, state);
  }

  const embedOverride =
    params.forceNoRemoteEmbedding &&
    params.config.embedding.enabled &&
    !isLocalEndpointUrl(params.config.embedding.baseUrl)
      ? new NullEmbeddingProvider()
      : undefined;

  const service = new ObsidiaryService(params.config, embedOverride, {
    asyncGit: false,
    asyncEmbeddings: false,
  });
  try {
    const recalled = await service.recall({
      query: params.query,
      cwd: params.cwd,
      depth: 1,
      limit: 4,
      includePrivate: false,
      includeArchived: false,
      recordAccess: false,
      vectorTimeoutMs: PRE_RECALL_VECTOR_TIMEOUT_MS,
      minVectorSimilarity: PRE_RECALL_MIN_VECTOR_ONLY_SCORE,
    });

    const uninjectedHits = recalled.hits.filter(
      (h) => !(params.convId && convEntry.injectedVersions[h.id] === h.updated),
    );
    const strongHits = selectPreRecallHits(uninjectedHits, params.maxHits).accepted;
    return {
      hits: strongHits.map((hit) => ({
        vaultSlug: params.vaultSlug,
        vaultPath: params.config.vaultPath,
        hit,
        uri: toMemoryUri(hit.relPath, params.vaultSlug === 'global' ? undefined : params.vaultSlug),
      })),
      statePath,
      convEntry,
    };
  } finally {
    service.close();
  }
}

export async function runPreRecallForPrompt(params: {
  config: ObsidiaryConfig;
  rawInput: string;
  conversationId?: string;
  cwd?: string;
  workspacePaths?: string[];
  dedupByLastInputHash?: boolean;
  nowMs?: number;
  skipWorkspaceVaultLookup?: boolean;
}): Promise<{ injectedText: string | null; injectedCount: number }> {
  const cleanedInput = cleanPreRecallInput(params.rawInput);
  if (isTrivialInput(cleanedInput)) {
    return { injectedText: null, injectedCount: 0 };
  }
  const globalExists = fs.existsSync(params.config.vaultPath);
  const wsBinding = params.skipWorkspaceVaultLookup
    ? undefined
    : findWorkspaceVaultByCwd([params.cwd, ...(params.workspacePaths ?? [])]);
  const localExists = Boolean(wsBinding && fs.existsSync(wsBinding.vaultPath));

  if (!globalExists && !localExists) {
    return { injectedText: null, injectedCount: 0 };
  }

  const nowMs = params.nowMs ?? Date.now();
  const convId = params.conversationId?.trim();
  const inputHash = sha1(cleanedInput);
  const dedup = params.dedupByLastInputHash !== false;
  const query = cleanedInput.slice(0, 240);

  // PRIVACY GUARD: Inside a workspace vault whose embeddingMode is NOT `inherit` (`local-only` or `off`),
  // NEVER leak the user's prompt to remote cloud embedding APIs (even when pre-recalling against global).
  const wsPolicies = wsBinding ? resolveEffectiveWorkspaceVaultPolicies(wsBinding) : undefined;
  const clampGlobalRemoteEmbedding = Boolean(wsPolicies && wsPolicies.embeddingMode !== 'inherit');

  const localResult =
    wsBinding && localExists
      ? await querySingleVaultPreRecall({
          config: resolveWorkspaceVaultConfig(wsBinding, params.config),
          vaultSlug: wsBinding.slug,
          query,
          cwd: params.cwd,
          convId,
          inputHash,
          dedupByLastInputHash: dedup,
          nowMs,
          forceNoRemoteEmbedding: clampGlobalRemoteEmbedding,
          maxHits: 3,
        })
      : undefined;

  const globalResult = globalExists
    ? await querySingleVaultPreRecall({
        config: params.config,
        vaultSlug: 'global',
        query,
        cwd: params.cwd,
        convId,
        inputHash,
        dedupByLastInputHash: dedup,
        nowMs,
        forceNoRemoteEmbedding: clampGlobalRemoteEmbedding,
        maxHits: 3,
      })
    : undefined;

  // Combine up to 3 hits total: prioritize local workspace hits (up to 2 when global hits also exist)
  const localHits = localResult?.hits ?? [];
  const globalHits = globalResult?.hits ?? [];
  const combined: typeof localHits = [];
  if (localHits.length > 0 && globalHits.length > 0) {
    combined.push(...localHits.slice(0, 2));
    for (const g of globalHits) {
      if (combined.length >= 3) break;
      combined.push(g);
    }
  } else {
    combined.push(...localHits.slice(0, 3), ...globalHits.slice(0, 3));
  }

  if (combined.length === 0) {
    return { injectedText: null, injectedCount: 0 };
  }

  const hasDualVaultContext = Boolean(wsBinding && localExists);
  const sections: string[] = [
    hasDualVaultContext
      ? `[Obsidiary Pre-Recall | 已按当前提问自动预召回 ${combined.length} 篇高相关记忆（标注 [GLOBAL] 与 [LOCAL:@${wsBinding!.slug}]，严禁跨库混淆）；若信息已足够请直接作答，无需重复调用 memory_recall / memory_read]`
      : `[Obsidiary Pre-Recall | 已按当前提问自动预召回 ${combined.length} 篇高相关记忆；若信息已足够请直接作答，无需重复调用 memory_recall / memory_read]`,
  ];
  let totalChars = sections[0]!.length;

  const injectedNow: { vaultSlug: 'global' | string; id: string; updated: string }[] = [];
  for (const item of combined) {
    const parsed = readParsedNote(item.vaultPath, item.hit.relPath);
    const excerpt = parsed
      ? compactPreRecallNoteExcerpt(parsed.body, PRE_RECALL_MAX_PER_NOTE_CHARS, {
          query,
          snippet: item.hit.snippet,
        })
      : item.hit.snippet;
    const staleNote = item.hit.staleDays >= 7 ? ` | stale=${item.hit.staleDays}d` : '';
    const scopePrefix = hasDualVaultContext
      ? item.vaultSlug === 'global'
        ? '[GLOBAL] '
        : `[LOCAL:@${item.vaultSlug}] `
      : '';
    const block = `\n### ${scopePrefix}[[${item.hit.title}]] (${item.uri} | ${item.hit.domain}/${item.hit.type}${staleNote})\n${excerpt}`;

    if (totalChars + block.length > PRE_RECALL_MAX_TOTAL_CHARS) {
      if (injectedNow.length === 0) {
        const remaining = Math.max(120, PRE_RECALL_MAX_TOTAL_CHARS - totalChars - 4);
        sections.push(`${block.slice(0, remaining)}...`);
        injectedNow.push({ vaultSlug: item.vaultSlug, id: item.hit.id, updated: item.hit.updated });
      }
      break;
    }

    sections.push(block);
    totalChars += block.length;
    injectedNow.push({ vaultSlug: item.vaultSlug, id: item.hit.id, updated: item.hit.updated });
  }

  if (injectedNow.length === 0) {
    return { injectedText: null, injectedCount: 0 };
  }

  if (convId) {
    const recordState = (
      targetResult: typeof globalResult,
      slug: 'global' | string,
    ) => {
      if (!targetResult) return;
      const items = injectedNow.filter((x) => x.vaultSlug === slug);
      if (items.length === 0) return;
      const latestState = readHookState(targetResult.statePath);
      const latestEntry: ConvDedupEntry = latestState[convId] ?? targetResult.convEntry;
      for (const item of items) {
        latestEntry.injectedVersions[item.id] = item.updated;
      }
      if (dedup) {
        latestEntry.lastInputHash = inputHash;
      }
      latestEntry.touchedAt = nowMs;
      latestState[convId] = latestEntry;
      writeHookState(targetResult.statePath, latestState);
    };
    recordState(globalResult, 'global');
    if (wsBinding) {
      recordState(localResult, wsBinding.slug);
    }
  }

  return {
    injectedText: sections.join('\n'),
    injectedCount: injectedNow.length,
  };
}
