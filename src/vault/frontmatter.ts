import crypto from 'node:crypto';
import path from 'node:path';
import YAML from 'yaml';
import { formatLocalIsoTimestamp, toForwardSlash } from '../config.js';
import {
  MEMORY_CONFIDENCES,
  MEMORY_DOMAINS,
  MEMORY_STATUSES,
  MEMORY_TYPES,
  MEMORY_VISIBILITIES,
  RELATION_TYPES,
  type MemoryConfidence,
  type MemoryDomain,
  type MemoryFrontmatter,
  type MemoryObservation,
  type MemoryRelation,
  type MemoryStatus,
  type MemoryType,
  type MemoryVisibility,
  type ParsedMemoryNote,
  type RelationType,
  type StructuredObservationInput,
} from '../types.js';

const FRONTMATTER_REGEX = /^---\r?\n(?:---(?:\r?\n|$)|([\s\S]*?)\r?\n---(?:\r?\n|$))/;
const SAFE_ISO_TIMESTAMP_REGEX =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const RAW_FM_PRIVATE_VISIBILITY_REGEX = /^\s*visibility\s*:\s*['"]?private['"]?/im;
const RAW_FM_PRIVATE_TAG_REGEX = /(?:^|[\s,\[('"]|-\s*['"]?)#?private\b/i;
const WIKILINK_REGEX = /(?<!!)\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
const INLINE_TAG_REGEX = /(?:^|[\s(])#([\p{L}\p{N}_/-]+(?:\.[\p{L}\p{N}_/-]+)*)/gu;
const OBSERVATION_REGEX = /^\s*[-*]\s+\[([a-zA-Z0-9_-]{1,32})\]\s+(.+?)\s*$/;
const INLINE_RELATION_REGEX = /^\s*[-*]\s+([a-z_]{2,24})\s+\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]\s*$/i;

const RELATED_SECTION_HEADING = '## 关联知识';

function isIn<T extends readonly string[]>(arr: T, value: unknown): value is T[number] {
  return typeof value === 'string' && (arr as readonly string[]).includes(value);
}

export function inferDomainFromRelPath(relPath: string): MemoryDomain {
  const p = toForwardSlash(relPath).toLowerCase();
  if (p.startsWith('10-profile/')) return 'profile';
  if (p.startsWith('20-domains/life/')) return 'life';
  if (p.startsWith('20-domains/learning/')) return 'learning';
  if (p.startsWith('20-domains/work/')) return 'work';
  if (p.startsWith('20-domains/tech/')) return 'tech';
  if (p.startsWith('30-projects/')) return 'project';
  if (p.startsWith('40-entities/')) return 'entity';
  if (p.startsWith('00-inbox/')) return 'work';
  return 'tech';
}

export function inferTypeFromRelPath(relPath: string): MemoryType {
  const p = toForwardSlash(relPath).toLowerCase();
  if (p.startsWith('00-inbox/daily/')) return 'episodic';
  if (p === '10-profile/preferences.md') return 'preference';
  if (p === '10-profile/principles.md') return 'feedback';
  if (p.startsWith('10-profile/')) return 'profile';
  if (p.startsWith('30-projects/')) return 'project';
  if (p.startsWith('40-entities/')) return 'entity';
  return 'fact';
}

export function inferProjectFromRelPath(relPath: string): string | undefined {
  const p = toForwardSlash(relPath);
  const match = /^30-Projects\/([^/]+)\//i.exec(p);
  return match?.[1];
}

export function deriveFallbackId(relPath: string): string {
  const hash = crypto.createHash('sha1').update(toForwardSlash(relPath).toLowerCase()).digest('hex').slice(0, 12);
  return `note_${hash}`;
}

export interface ParsedWikilink {
  target: string;
  heading?: string;
  alias?: string;
}

export function parseWikilink(raw: string): ParsedWikilink {
  const stripped = raw.trim().replace(/^\[\[/, '').replace(/\]\]$/, '').trim();
  const pipeIdx = stripped.indexOf('|');
  const linkPart = (pipeIdx >= 0 ? stripped.slice(0, pipeIdx) : stripped).trim();
  const rawAlias = pipeIdx >= 0 ? stripped.slice(pipeIdx + 1).trim() : '';
  const hashIdx = linkPart.indexOf('#');
  const target = (hashIdx >= 0 ? linkPart.slice(0, hashIdx) : linkPart).trim();
  const heading = hashIdx >= 0 ? linkPart.slice(hashIdx + 1).trim() : '';
  const alias =
    rawAlias && rawAlias.toLowerCase() !== target.toLowerCase() ? rawAlias : undefined;
  return {
    target,
    ...(heading ? { heading } : {}),
    ...(alias ? { alias } : {}),
  };
}

export function normalizeWikilinkTarget(raw: string): string {
  return parseWikilink(raw).target;
}

export function formatWikilink(target: string, alias?: string, heading?: string): string {
  const cleanTarget = normalizeWikilinkTarget(target);
  const cleanHeading = heading?.trim();
  const cleanAlias = alias?.trim();
  const base = cleanHeading ? `${cleanTarget}#${cleanHeading}` : cleanTarget;
  if (cleanAlias && cleanAlias.toLowerCase() !== cleanTarget.toLowerCase()) {
    return `[[${base}|${cleanAlias}]]`;
  }
  return `[[${base}]]`;
}

/**
 * Rewrites `[[...]]` wikilinks outside fenced code blocks, inline code spans, and `![[embeds]]`
 * into Obsidian-native resolvable targets (`[[Title]]` or `[[rel/path|Title]]`).
 */
export function canonicalizeMarkdownWikilinks(
  markdown: string,
  resolver: (rawTarget: string) => { target: string; alias?: string } | null,
): string {
  if (!markdown || !markdown.includes('[[')) return markdown;
  const lineEnding = markdown.includes('\r\n') ? '\r\n' : '\n';
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  let fenceChar = '';
  const outLines: string[] = [];

  const rewriteLine = (line: string): string => {
    if (!line.includes('[[')) return line;
    let out = '';
    let i = 0;
    while (i < line.length) {
      if (line[i] === '`') {
        let ticks = 1;
        while (i + ticks < line.length && line[i + ticks] === '`') ticks++;
        const closeIdx = line.indexOf('`'.repeat(ticks), i + ticks);
        if (closeIdx === -1) {
          out += line.slice(i);
          break;
        }
        out += line.slice(i, closeIdx + ticks);
        i = closeIdx + ticks;
        continue;
      }
      if (line[i] === '[' && line[i + 1] === '[' && !(i > 0 && line[i - 1] === '!')) {
        const closeIdx = line.indexOf(']]', i + 2);
        if (closeIdx === -1) {
          out += line.slice(i);
          break;
        }
        const inner = line.slice(i + 2, closeIdx);
        if (inner.includes('[') || inner.includes('\n')) {
          out += line.slice(i, closeIdx + 2);
          i = closeIdx + 2;
          continue;
        }
        const parsed = parseWikilink(inner);
        const resolved = parsed.target ? resolver(parsed.target) : null;
        if (resolved && resolved.target) {
          const keepCustomAlias =
            Boolean(parsed.alias) &&
            parsed.alias!.toLowerCase() !== parsed.target.toLowerCase() &&
            parsed.alias!.toLowerCase() !== resolved.target.toLowerCase();
          const nextAlias = keepCustomAlias ? parsed.alias : resolved.alias;
          out += formatWikilink(resolved.target, nextAlias, parsed.heading);
        } else {
          out += line.slice(i, closeIdx + 2);
        }
        i = closeIdx + 2;
        continue;
      }
      out += line[i]!;
      i++;
    }
    return out;
  };

  for (const line of lines) {
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const ch = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      outLines.push(line);
      continue;
    }
    outLines.push(inFence ? line : rewriteLine(line));
  }

  return outLines.join(lineEnding);
}

export function normalizeRelationType(raw: string): RelationType {
  const lower = raw.trim().toLowerCase().replace(/-/g, '_');
  if (lower === 'relates_to' || lower === 'related_to') return 'related';
  if (lower === 'contrasts_with' || lower === 'conflicts_with') return 'contradicts';
  if (isIn(RELATION_TYPES, lower)) return lower;
  return 'related';
}

export function extractWikilinks(text: string): string[] {
  const found = new Set<string>();
  const stripped = stripCodeBlocks(text);
  for (const match of stripped.matchAll(WIKILINK_REGEX)) {
    const target = normalizeWikilinkTarget(match[1] ?? '');
    if (target) found.add(target);
  }
  return [...found];
}

export function extractInlineTags(text: string): string[] {
  const found = new Set<string>();
  const stripped = stripCodeBlocks(text);
  for (const match of stripped.matchAll(INLINE_TAG_REGEX)) {
    const tag = (match[1] ?? '').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
    // Skip pure numbers, PR/issue refs like #1713/, or purely numeric version/date-like segments
    if (tag && !/^\d+(?:[._/-]\d+)*$/.test(tag)) {
      found.add(tag);
    }
  }
  return [...found];
}

export function stripCodeBlocks(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]+`/g, '');
}

export function extractObservations(body: string): MemoryObservation[] {
  const observations: MemoryObservation[] = [];
  const lines = body.split(/\r?\n/);
  let inCodeBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.trim().startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;
    const match = OBSERVATION_REGEX.exec(line);
    if (match) {
      const category = match[1]!.toLowerCase();
      const text = match[2]!.trim();
      const tags = extractInlineTags(text);
      observations.push({
        category,
        text,
        tags,
        line: i + 1,
      });
    }
  }
  return observations;
}

export function extractInlineRelations(body: string): MemoryRelation[] {
  const relations: MemoryRelation[] = [];
  const seen = new Set<string>();
  const lines = body.split(/\r?\n/);
  let inCodeBlock = false;
  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;
    const match = INLINE_RELATION_REGEX.exec(line);
    if (match) {
      const type = normalizeRelationType(match[1]!);
      const target = normalizeWikilinkTarget(match[2]!);
      const rawAlias = (match[3] ?? '').trim();
      const alias =
        rawAlias && rawAlias.toLowerCase() !== target.toLowerCase() ? rawAlias : undefined;
      const key = `${type}::${target.toLowerCase()}`;
      if (target && !seen.has(key)) {
        seen.add(key);
        relations.push({ type, target, ...(alias ? { alias } : {}) });
      }
    }
  }
  return relations;
}

function extractFirstHeading(body: string): string | undefined {
  for (const line of body.split(/\r?\n/)) {
    const match = /^#\s+(.+?)\s*$/.exec(line);
    if (match?.[1]) return match[1].trim();
  }
  return undefined;
}

export function deriveSummary(body: string, fallbackTitle: string, maxLen = 115): string {
  const lines = stripCodeBlocks(body)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('---'));
  const firstRaw = lines[0];
  if (!firstRaw) return fallbackTitle;
  const cleaned = cleanSummaryHookText(firstRaw);
  if (!cleaned) return fallbackTitle;
  return truncateSummaryCleanly(cleaned, maxLen);
}

function cleanSummaryHookText(raw: string): string {
  return raw
    .replace(/^[-*]\s+(?:\[[^\]]+\]\s+)?/, '')
    .replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?\]\]/g, '$1')
    .replace(/(?:^|\s)#[\p{L}\p{N}_/-]+(?:\.[\p{L}\p{N}_/-]+)*/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractAppendHooks(snippet: string): string[] {
  const lines = stripCodeBlocks(snippet)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('---'));
  const hooks: string[] = [];
  for (const line of lines) {
    const cleaned = cleanSummaryHookText(line);
    if (cleaned) hooks.push(cleaned);
  }
  return hooks;
}

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

function stripTrailingEllipsisAndDangling(text: string): string {
  return text
    .replace(/(?:\.\.\.|…)+$/g, '')
    .replace(/[\s（(\[【《「『、，,；;：:/\-—]+$/g, '')
    .trimEnd();
}

function dropUnclosedTrailingGroup(text: string, minKeepLen: number): string {
  const pairs: readonly [string, string][] = [
    ['（', '）'],
    ['(', ')'],
    ['【', '】'],
    ['[', ']'],
    ['《', '》'],
    ['「', '」'],
    ['『', '』'],
  ];
  let current = text;
  for (const [open, close] of pairs) {
    const lastOpen = current.lastIndexOf(open);
    if (lastOpen !== -1 && lastOpen > current.lastIndexOf(close)) {
      const candidate = stripTrailingEllipsisAndDangling(current.slice(0, lastOpen));
      if (candidate.length >= minKeepLen) {
        current = candidate;
      }
    }
  }
  return current;
}

export function truncateSummaryCleanly(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const budget = Math.max(8, maxLen - 3);
  let slice = clean.slice(0, budget);
  const minBreak = Math.floor(budget * 0.65);

  // Pass 1: Prefer strong punctuation or closing brackets so CJK+ASCII spacing never cuts mid-phrase
  let cutIndex = -1;
  let includeBoundaryChar = false;
  for (let i = slice.length - 1; i >= minBreak; i--) {
    const ch = slice[i]!;
    if ('；;，,。、）)]】》」』'.includes(ch)) {
      cutIndex = i;
      includeBoundaryChar = '）)]】》」』'.includes(ch);
      break;
    }
  }

  // Pass 2: Fall back to ASCII word spaces ONLY when not immediately preceded by a CJK character
  if (cutIndex === -1) {
    for (let i = slice.length - 1; i >= minBreak; i--) {
      if (slice[i] === ' ') {
        const prev = i > 0 ? slice[i - 1]! : '';
        if (prev && !CJK_CHAR_RE.test(prev)) {
          cutIndex = i;
          includeBoundaryChar = false;
          break;
        }
      }
    }
  }

  if (cutIndex !== -1) {
    slice = includeBoundaryChar ? slice.slice(0, cutIndex + 1) : slice.slice(0, cutIndex);
  }

  const tidied = dropUnclosedTrailingGroup(
    stripTrailingEllipsisAndDangling(slice),
    Math.floor(budget * 0.55),
  );
  if (!tidied) {
    return `${clean.slice(0, budget).trimEnd()}...`;
  }
  return `${tidied}...`;
}

export function normalizeSummaryHook(
  raw: string | undefined,
  fallbackTitle: string,
  maxLen = 115,
): string {
  const oneLine = (raw ?? '').replace(/\r?\n/g, ' ').trim();
  if (!oneLine) return truncateSummaryCleanly(fallbackTitle, maxLen);
  const cleaned = cleanSummaryHookText(oneLine);
  if (!cleaned) return truncateSummaryCleanly(fallbackTitle, maxLen);
  return truncateSummaryCleanly(cleaned, maxLen);
}

/**
 * Preserves an existing note's frontmatter summary during `mode: "append"` when the caller
 * did not supply an explicit `summary`, while weaving in a compact hook from the newly
 * appended observation/content so hot-index pointers (`MEMORY.md`) surface newly added facts.
 */
export function mergeSummaryOnAppend(
  existingSummary: string | undefined,
  appendedSnippet: string,
  fallbackTitle: string,
  maxLen = 115,
): string {
  const base = (existingSummary ?? '').replace(/\s+/g, ' ').trim();
  const hooks = extractAppendHooks(appendedSnippet);
  if (!base) {
    const first = hooks[0];
    if (!first) return fallbackTitle;
    return truncateSummaryCleanly(first, maxLen);
  }

  // Reverse containment check BEFORE forward prefix dedup: if an incoming summary already
  // carries the existing summary (or its >=10-char primary clause), adopt it as an evolved
  // summary instead of duplicating the prefix or silently discarding the suffix.
  const cleanBase = stripTrailingEllipsisAndDangling(base);
  const cleanBaseLower = cleanBase.toLowerCase();
  const primaryClauseLower = (cleanBase.split(/[；;。]/)[0] ?? '').trim().toLowerCase();
  const evolvedHook = hooks.find((candidate) => {
    const candidateLower = candidate.toLowerCase();
    return (
      (cleanBaseLower.length >= 6 && candidateLower.includes(cleanBaseLower)) ||
      (primaryClauseLower.length >= 10 && candidateLower.includes(primaryClauseLower))
    );
  });
  if (evolvedHook) {
    return truncateSummaryCleanly(evolvedHook, maxLen);
  }

  const baseLower = base.toLowerCase();
  const hook = hooks.find((candidate) => {
    const candidateLower = candidate.toLowerCase();
    const prefixCheck = candidateLower.slice(0, Math.min(20, candidateLower.length));
    return !(
      baseLower.includes(candidateLower) ||
      (prefixCheck.length >= 6 && baseLower.includes(prefixCheck))
    );
  });
  if (!hook) {
    return truncateSummaryCleanly(base, maxLen);
  }

  const hasCjk = /[\u4e00-\u9fff]/.test(base) || /[\u4e00-\u9fff]/.test(hook);
  const sep = hasCjk ? '；' : '; ';
  const combined = `${base}${sep}${hook}`;
  if (combined.length <= maxLen) {
    return combined;
  }

  const minHookRoom = Math.min(hook.length, 48);
  const maxBaseLen = Math.max(24, maxLen - sep.length - minHookRoom);
  let trimmedBase = base;
  if (trimmedBase.length > maxBaseLen) {
    // Prefer preserving the leading primary clause on repeated appends instead of accumulating nested "..." stubs
    const firstClause = stripTrailingEllipsisAndDangling(trimmedBase.split(/[；;]/)[0] ?? '');
    if (firstClause.length >= 16 && firstClause.length <= maxBaseLen) {
      trimmedBase = firstClause;
    } else {
      trimmedBase = truncateSummaryCleanly(stripTrailingEllipsisAndDangling(trimmedBase), maxBaseLen);
    }
  } else {
    trimmedBase = stripTrailingEllipsisAndDangling(trimmedBase) || trimmedBase;
  }

  const remainingForHook = maxLen - trimmedBase.length - sep.length;
  if (remainingForHook <= 8) {
    return truncateSummaryCleanly(base, maxLen);
  }
  const trimmedHook = truncateSummaryCleanly(hook, remainingForHook);
  return `${trimmedBase}${sep}${trimmedHook}`;
}

function parseYamlStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val
    .map((v) => (typeof v === 'string' ? v.trim() : String(v ?? '').trim()))
    .filter(Boolean);
}

function parseYamlRelations(val: unknown): MemoryRelation[] {
  if (!Array.isArray(val)) return [];
  const results: MemoryRelation[] = [];
  const seen = new Set<string>();
  for (const item of val) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawTarget = typeof rec.target === 'string' ? rec.target : '';
    const parsedLink = parseWikilink(rawTarget);
    const target = parsedLink.target;
    if (!target) continue;
    const type = normalizeRelationType(typeof rec.type === 'string' ? rec.type : 'related');
    const key = `${type}::${target.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push({ type, target, ...(parsedLink.alias ? { alias: parsedLink.alias } : {}) });
    }
  }
  return results;
}

function rawFrontmatterSuggestsPrivate(rawFm: string): boolean {
  return RAW_FM_PRIVATE_VISIBILITY_REGEX.test(rawFm) || RAW_FM_PRIVATE_TAG_REGEX.test(rawFm);
}

function sanitizeFrontmatterTimestamp(value: unknown, fallback: string): string;
function sanitizeFrontmatterTimestamp(value: unknown, fallback: undefined): string | undefined;
function sanitizeFrontmatterTimestamp(value: unknown, fallback?: string): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (SAFE_ISO_TIMESTAMP_REGEX.test(trimmed)) {
      return trimmed;
    }
  }
  return fallback;
}

export function parseMemoryMarkdown(
  raw: string,
  relPath: string,
  absPath = relPath,
  stat: { mtimeMs: number; size: number; birthtimeMs?: number } = {
    mtimeMs: Date.now(),
    size: Buffer.byteLength(raw, 'utf8'),
  },
): ParsedMemoryNote {
  const normalizedRel = toForwardSlash(relPath);
  const contentHash = crypto.createHash('sha1').update(raw).digest('hex');
  const cleanedRaw = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;

  let hasFrontmatter = false;
  let fmObj: Record<string, unknown> = {};
  let body = cleanedRaw;
  let malformedFrontmatterPrivate = false;

  const fmMatch = FRONTMATTER_REGEX.exec(cleanedRaw);
  if (fmMatch) {
    const rawFmText = fmMatch[1] ?? '';
    if (!rawFmText.trim()) {
      // Empty YAML frontmatter block (`---\n---`)
      fmObj = {};
      hasFrontmatter = true;
      body = cleanedRaw.slice(fmMatch[0].length);
    } else {
      try {
        const parsed = YAML.parse(rawFmText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          fmObj = parsed as Record<string, unknown>;
          hasFrontmatter = true;
          body = cleanedRaw.slice(fmMatch[0].length);
        } else if (rawFrontmatterSuggestsPrivate(rawFmText)) {
          malformedFrontmatterPrivate = true;
        }
      } catch {
        // Forgiving parser: malformed YAML falls back gracefully instead of crashing indexing,
        // while failing closed on privacy indicators present in the raw frontmatter text.
        hasFrontmatter = false;
        if (rawFrontmatterSuggestsPrivate(rawFmText)) {
          malformedFrontmatterPrivate = true;
        }
      }
    }
  } else if (/^---\r?\n/.test(cleanedRaw)) {
    // Unclosed frontmatter fence: fail closed if leading header declares visibility: private
    const headerEnd = cleanedRaw.search(/\r?\n\r?\n/);
    const leadingBlock = headerEnd >= 0 ? cleanedRaw.slice(0, headerEnd) : cleanedRaw.slice(0, 2000);
    if (RAW_FM_PRIVATE_VISIBILITY_REGEX.test(leadingBlock)) {
      malformedFrontmatterPrivate = true;
    }
  }

  const filenameBase = path.basename(normalizedRel, path.extname(normalizedRel));
  const rawTitle =
    typeof fmObj.title === 'string'
      ? fmObj.title.trim()
      : typeof fmObj.title === 'number' && Number.isFinite(fmObj.title)
        ? String(fmObj.title)
        : '';
  const rawName =
    typeof fmObj.name === 'string'
      ? fmObj.name.trim()
      : typeof fmObj.name === 'number' && Number.isFinite(fmObj.name)
        ? String(fmObj.name)
        : '';
  const title = rawTitle || rawName || extractFirstHeading(body) || filenameBase;

  const domain: MemoryDomain = isIn(MEMORY_DOMAINS, fmObj.domain)
    ? fmObj.domain
    : inferDomainFromRelPath(normalizedRel);

  const type: MemoryType = isIn(MEMORY_TYPES, fmObj.type)
    ? fmObj.type
    : inferTypeFromRelPath(normalizedRel);

  const inlineTags = extractInlineTags(body);
  const rawFmTags = Array.isArray(fmObj.tags)
    ? parseYamlStringArray(fmObj.tags)
    : typeof fmObj.tags === 'string'
      ? fmObj.tags.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)
      : [];
  const fmTags = rawFmTags.map((t) => t.toLowerCase().replace(/^#/, ''));
  const tags = [...new Set([...fmTags, ...inlineTags])];

  // Safety-by-default (SECURITY.md #1): normalize visibility/status case and ALWAYS upgrade
  // to private when path, tags, or malformed frontmatter indicates privacy.
  const normalizedVisibility =
    typeof fmObj.visibility === 'string' ? fmObj.visibility.trim().toLowerCase() : undefined;
  let visibility: MemoryVisibility = isIn(MEMORY_VISIBILITIES, normalizedVisibility)
    ? normalizedVisibility
    : 'shared';
  const hasPrivateTag = tags.some((t) => t === 'private' || t.startsWith('private/'));
  if (
    malformedFrontmatterPrivate ||
    normalizedRel.toLowerCase().includes('private') ||
    hasPrivateTag
  ) {
    visibility = 'private';
  }

  const normalizedStatus =
    typeof fmObj.status === 'string' ? fmObj.status.trim().toLowerCase() : undefined;
  const status: MemoryStatus = isIn(MEMORY_STATUSES, normalizedStatus)
    ? normalizedStatus
    : normalizedRel.toLowerCase().startsWith('90-archive/')
      ? 'archived'
      : 'active';

  const confidence: MemoryConfidence = isIn(MEMORY_CONFIDENCES, fmObj.confidence)
    ? fmObj.confidence
    : 'high';

  const mtimeIso = formatLocalIsoTimestamp(
    Number.isFinite(stat.mtimeMs) ? new Date(stat.mtimeMs) : new Date(),
  );
  const birthIso = formatLocalIsoTimestamp(
    Number.isFinite(stat.birthtimeMs ?? stat.mtimeMs)
      ? new Date(stat.birthtimeMs ?? stat.mtimeMs)
      : new Date(),
  );

  const created = sanitizeFrontmatterTimestamp(fmObj.created, birthIso);
  const updated =
    sanitizeFrontmatterTimestamp(fmObj.updated, undefined) ??
    sanitizeFrontmatterTimestamp(fmObj.modified, undefined) ??
    mtimeIso;
  const valid_from = sanitizeFrontmatterTimestamp(fmObj.valid_from, created);
  const valid_until = sanitizeFrontmatterTimestamp(fmObj.valid_until, undefined);
  const verified_at = sanitizeFrontmatterTimestamp(fmObj.verified_at, updated);

  const summary =
    (typeof fmObj.summary === 'string' && fmObj.summary.trim()) ||
    (typeof fmObj.description === 'string' && fmObj.description.trim()) ||
    deriveSummary(body, title);

  const context =
    typeof fmObj.context === 'string' && fmObj.context.trim() ? fmObj.context.trim() : undefined;
  const rawConsolidation =
    typeof fmObj.consolidation_count === 'number'
      ? fmObj.consolidation_count
      : typeof fmObj.consolidation_count === 'string'
        ? Number(fmObj.consolidation_count)
        : 0;
  const consolidation_count =
    Number.isFinite(rawConsolidation) && rawConsolidation > 0 ? Math.floor(rawConsolidation) : undefined;

  const project =
    (typeof fmObj.project === 'string' && fmObj.project.trim()) ||
    inferProjectFromRelPath(normalizedRel);

  const workspace_paths = parseYamlStringArray(fmObj.workspace_paths);
  const anchors = parseYamlStringArray(fmObj.anchors);
  const fmRelations = parseYamlRelations(fmObj.relations);
  const inlineRelations = extractInlineRelations(body);
  const wikilinks = extractWikilinks(body);
  const observations = extractObservations(body);

  const parsedSuperseded =
    typeof fmObj.superseded_by === 'string' && fmObj.superseded_by.trim()
      ? parseWikilink(fmObj.superseded_by)
      : undefined;
  const superseded_by = parsedSuperseded?.target || undefined;
  const superseded_by_alias = parsedSuperseded?.alias;

  const id =
    typeof fmObj.id === 'string' && fmObj.id.trim() ? fmObj.id.trim() : deriveFallbackId(normalizedRel);

  const meta: MemoryFrontmatter = {
    id,
    title,
    type,
    domain,
    ...(project ? { project } : {}),
    ...(workspace_paths.length > 0 ? { workspace_paths } : {}),
    visibility,
    status,
    pinned:
      fmObj.pinned === true ||
      (typeof fmObj.pinned === 'string' && fmObj.pinned.trim().toLowerCase() === 'true'),
    confidence,
    summary,
    ...(context ? { context } : {}),
    ...(consolidation_count ? { consolidation_count } : {}),
    tags,
    ...(anchors.length > 0 ? { anchors } : {}),
    ...(fmRelations.length > 0 ? { relations: fmRelations } : {}),
    valid_from,
    ...(valid_until ? { valid_until } : {}),
    ...(superseded_by ? { superseded_by } : {}),
    ...(superseded_by_alias ? { superseded_by_alias } : {}),
    source_agent:
      typeof fmObj.source_agent === 'string' && fmObj.source_agent.trim()
        ? fmObj.source_agent.trim()
        : 'human',
    created,
    updated,
    verified_at,
  };

  return {
    meta,
    body,
    raw,
    relPath: normalizedRel,
    absPath,
    hasFrontmatter,
    observations,
    inlineRelations,
    wikilinks,
    inlineTags,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    contentHash,
  };
}

export function syncRelationsSection(body: string, relations: MemoryRelation[]): string {
  const sectionPattern = /\r?\n?## 关联知识\r?\n[\s\S]*?(?=\r?\n## |\r?\n# |$)/;
  const cleanedBody = body.replace(sectionPattern, '').trimEnd();
  if (relations.length === 0) {
    return `${cleanedBody}\n`;
  }
  const uniqueLines: string[] = [];
  const seen = new Set<string>();
  for (const rel of relations) {
    const target = normalizeWikilinkTarget(rel.target);
    if (!target) continue;
    const key = `${rel.type}::${target.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueLines.push(`- ${rel.type} ${formatWikilink(target, rel.alias)}`);
  }
  if (uniqueLines.length === 0) {
    return `${cleanedBody}\n`;
  }
  return `${cleanedBody}\n\n${RELATED_SECTION_HEADING}\n${uniqueLines.join('\n')}\n`;
}

export function serializeMemoryMarkdown(meta: MemoryFrontmatter, body: string): string {
  const ordered: Record<string, unknown> = {
    id: meta.id,
    title: meta.title,
    type: meta.type,
    domain: meta.domain,
  };
  if (meta.project) ordered.project = meta.project;
  if (meta.workspace_paths && meta.workspace_paths.length > 0) {
    ordered.workspace_paths = meta.workspace_paths;
  }
  ordered.visibility = meta.visibility;
  ordered.status = meta.status;
  if (meta.pinned) ordered.pinned = true;
  ordered.confidence = meta.confidence;
  ordered.summary = meta.summary;
  if (meta.context) ordered.context = meta.context;
  if (meta.consolidation_count && meta.consolidation_count > 0) {
    ordered.consolidation_count = Math.floor(meta.consolidation_count);
  }
  if (meta.tags.length > 0) ordered.tags = [...new Set(meta.tags)];
  if (meta.anchors && meta.anchors.length > 0) ordered.anchors = [...new Set(meta.anchors)];
  if (meta.relations && meta.relations.length > 0) {
    ordered.relations = meta.relations.map((r) => ({
      type: r.type,
      target: formatWikilink(r.target, r.alias),
    }));
  }
  ordered.valid_from = meta.valid_from;
  if (meta.valid_until) ordered.valid_until = meta.valid_until;
  if (meta.superseded_by) {
    ordered.superseded_by = formatWikilink(meta.superseded_by, meta.superseded_by_alias);
  }
  ordered.source_agent = meta.source_agent;
  ordered.created = meta.created;
  ordered.updated = meta.updated;
  if (meta.verified_at) ordered.verified_at = meta.verified_at;

  const yamlText = YAML.stringify(ordered, {
    lineWidth: 0,
    defaultStringType: 'PLAIN',
  }).trimEnd();

  const finalBody =
    meta.relations !== undefined
      ? syncRelationsSection(body, meta.relations)
      : `${body.trimEnd()}\n`;

  const normalizedBody = finalBody.startsWith('\n') ? finalBody : `\n${finalBody}`;
  return `---\n${yamlText}\n---${normalizedBody}`;
}

export function formatObservationLine(obs: StructuredObservationInput): string {
  const cleanCat =
    obs.category
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '')
      .slice(0, 32) || 'fact';
  const cleanText = obs.text.trim().replace(/\r?\n/g, ' ');
  const ctxPrefix =
    obs.context && obs.context.trim() && !cleanText.includes(`(${obs.context.trim()})`)
      ? `(${obs.context.trim()}) `
      : '';
  const existingTags = new Set(extractInlineTags(cleanText));
  const extraTags = (obs.tags ?? [])
    .map((t) => t.trim().toLowerCase().replace(/^#/, ''))
    .filter((t) => t && !existingTags.has(t))
    .map((t) => `#${t}`);
  const tagSuffix = extraTags.length > 0 ? ` ${extraTags.join(' ')}` : '';
  return `- [${cleanCat}] ${ctxPrefix}${cleanText}${tagSuffix}`;
}

export function composeStructuredMemoryBody(params: {
  title: string;
  content?: string;
  observations?: StructuredObservationInput[];
  why?: string;
  howToApply?: string;
  includeHeading?: boolean;
}): string {
  const sections: string[] = [];
  const rawContent = params.content?.trim() ?? '';
  const hasExplicitHeading = rawContent.startsWith('#');

  if (params.includeHeading !== false && !hasExplicitHeading) {
    sections.push(`# ${params.title.trim()}`);
  }
  if (rawContent) {
    sections.push(rawContent);
  }

  const obsLines = (params.observations ?? [])
    .filter((o) => o && o.text && o.text.trim().length > 0)
    .map((o) => formatObservationLine(o));
  if (obsLines.length > 0) {
    const existingLower = rawContent.toLowerCase();
    const freshObs = obsLines.filter((line) => !existingLower.includes(line.toLowerCase()));
    if (freshObs.length > 0) {
      if (rawContent.includes('## Observations')) {
        sections.push(freshObs.join('\n'));
      } else {
        sections.push(`## Observations\n${freshObs.join('\n')}`);
      }
    }
  }

  const rationaleLines: string[] = [];
  if (params.why?.trim() && !/\*\*Why:\*\*/i.test(rawContent)) {
    rationaleLines.push(`**Why:** ${params.why.trim()}`);
  }
  if (params.howToApply?.trim() && !/\*\*How to apply:\*\*/i.test(rawContent)) {
    rationaleLines.push(`**How to apply:** ${params.howToApply.trim()}`);
  }
  if (rationaleLines.length > 0) {
    sections.push(rationaleLines.join('\n'));
  }

  return `${sections.join('\n\n').trimEnd()}\n`;
}

/**
 * Cleanly appends content/observations/rationale to an existing note body in `mode: "append"`.
 * Merges incoming observation bullets into the existing `## Observations` section (with dedup)
 * instead of emitting duplicate `## Observations` headings.
 */
export function appendStructuredMemoryBody(
  existingBody: string,
  params: {
    content?: string;
    observations?: StructuredObservationInput[];
    why?: string;
    howToApply?: string;
  },
): string {
  const relSectionPattern = /\r?\n?## 关联知识\r?\n[\s\S]*?(?=\r?\n## |\r?\n# |$)/;
  const existingRelMatch = relSectionPattern.exec(existingBody);
  const preservedRelSection = existingRelMatch ? existingRelMatch[0].trim() : '';
  const baseWithoutRel = existingBody.replace(relSectionPattern, '').trimEnd();

  const rawContent = params.content?.trim() ?? '';
  const extractedRawObsLines: string[] = [];
  const proseChunks: string[] = [];

  if (rawContent) {
    const contentLines = rawContent.split(/\r?\n/);
    const nonEmptyLines = contentLines.filter((l) => l.trim().length > 0);
    const allPureObs =
      nonEmptyLines.length > 0 && nonEmptyLines.every((l) => OBSERVATION_REGEX.test(l));

    if (allPureObs) {
      extractedRawObsLines.push(...nonEmptyLines.map((l) => l.trim()));
    } else {
      let inObsSection = false;
      const outsideLines: string[] = [];
      for (const line of contentLines) {
        const trimmed = line.trim();
        if (/^##\s+Observations\s*$/i.test(trimmed)) {
          inObsSection = true;
          continue;
        }
        if (inObsSection && /^#{1,2}\s+/.test(trimmed)) {
          inObsSection = false;
        }
        if (inObsSection) {
          if (OBSERVATION_REGEX.test(line)) {
            extractedRawObsLines.push(trimmed);
          } else if (trimmed.length > 0) {
            outsideLines.push(line);
          }
        } else {
          outsideLines.push(line);
        }
      }
      const remainingProse = outsideLines.join('\n').trim();
      if (remainingProse) {
        proseChunks.push(remainingProse);
      }
    }
  }

  const formattedObsLines: string[] = [...extractedRawObsLines];
  for (const obs of params.observations ?? []) {
    if (!obs?.text?.trim()) continue;
    formattedObsLines.push(formatObservationLine(obs));
  }

  let workingBody = baseWithoutRel;
  const hasExistingObsHeading = /^##\s+Observations\s*$/im.test(workingBody);

  const insertObservations = () => {
    if (formattedObsLines.length === 0) return;
    const bodyLines = workingBody.split(/\r?\n/);
    const existingObsLower = new Set(
      bodyLines
        .filter((l) => OBSERVATION_REGEX.test(l))
        .map((l) => l.trim().toLowerCase()),
    );
    const linesToInsert: string[] = [];
    for (const line of formattedObsLines) {
      const normalized = line.trim();
      const key = normalized.toLowerCase();
      const match = OBSERVATION_REGEX.exec(normalized);
      const coreText = match?.[2]?.trim().toLowerCase() ?? key;
      const isDup =
        existingObsLower.has(key) ||
        (coreText.length >= 6 && [...existingObsLower].some((ex) => ex.includes(coreText)));
      if (!isDup) {
        existingObsLower.add(key);
        linesToInsert.push(normalized);
      }
    }
    if (linesToInsert.length === 0) return;

    const obsHeadingIdx = bodyLines.findIndex((l) => /^##\s+Observations\s*$/i.test(l.trim()));
    if (obsHeadingIdx !== -1) {
      let insertIdx = bodyLines.length;
      for (let i = obsHeadingIdx + 1; i < bodyLines.length; i++) {
        if (/^#{1,2}\s+/.test(bodyLines[i]!.trim())) {
          insertIdx = i;
          break;
        }
      }
      while (insertIdx > obsHeadingIdx + 1 && bodyLines[insertIdx - 1]!.trim() === '') {
        insertIdx--;
      }
      bodyLines.splice(insertIdx, 0, ...linesToInsert);
      workingBody = bodyLines.join('\n').trimEnd();
    } else {
      workingBody = workingBody
        ? `${workingBody}\n\n## Observations\n${linesToInsert.join('\n')}`
        : `## Observations\n${linesToInsert.join('\n')}`;
    }
  };

  if (hasExistingObsHeading) {
    insertObservations();
    if (proseChunks.length > 0) {
      const proseBlock = proseChunks.join('\n\n');
      workingBody = workingBody ? `${workingBody}\n\n${proseBlock}` : proseBlock;
    }
  } else {
    if (proseChunks.length > 0) {
      const proseBlock = proseChunks.join('\n\n');
      workingBody = workingBody ? `${workingBody}\n\n${proseBlock}` : proseBlock;
    }
    insertObservations();
  }

  const rationaleLines: string[] = [];
  if (params.why?.trim() && !/\*\*Why:\*\*/i.test(workingBody)) {
    rationaleLines.push(`**Why:** ${params.why.trim()}`);
  }
  if (params.howToApply?.trim() && !/\*\*How to apply:\*\*/i.test(workingBody)) {
    rationaleLines.push(`**How to apply:** ${params.howToApply.trim()}`);
  }
  if (rationaleLines.length > 0) {
    workingBody = workingBody
      ? `${workingBody}\n\n${rationaleLines.join('\n')}`
      : rationaleLines.join('\n');
  }

  if (preservedRelSection) {
    workingBody = workingBody
      ? `${workingBody.trimEnd()}\n\n${preservedRelSection}`
      : preservedRelSection;
  }

  return `${workingBody.trimEnd()}\n`;
}

function computeFencedLineMask(lines: string[]): boolean[] {
  const mask: boolean[] = new Array<boolean>(lines.length).fill(false);
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trimStart();
    if (!inFence) {
      const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
      if (openMatch) {
        const seq = openMatch[1]!;
        const rest = openMatch[2] ?? '';
        // Per CommonMark, backtick fence info strings cannot contain backticks
        if (seq[0] === '~' || !rest.includes('`')) {
          inFence = true;
          fenceChar = seq[0]!;
          fenceLen = seq.length;
          mask[i] = true;
          continue;
        }
      }
    } else {
      mask[i] = true;
      const closeMatch = /^(`{3,}|~{3,})\s*$/.exec(trimmed);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
    }
  }
  return mask;
}

export function patchMarkdownObservations(
  body: string,
  patch: {
    addObservations?: StructuredObservationInput[];
    removeObservationSubstrings?: string[];
    replaceLines?: { line: number; oldText: string; newText: string }[];
  },
): { body: string; changed: boolean; changes: string[] } {
  const changes: string[] = [];
  const lines = body.split(/\r?\n/);
  const initialFenceMask = computeFencedLineMask(lines);

  // 1. Exact single-line replacements (e.g., relative date -> absolute date) without rewriting surrounding prose
  for (const rep of patch.replaceLines ?? []) {
    const idx = rep.line - 1;
    if (idx < 0 || idx >= lines.length) continue;
    if (initialFenceMask[idx]) continue;
    const current = lines[idx]!;
    if (rep.oldText && current.includes(rep.oldText) && rep.oldText !== rep.newText) {
      lines[idx] = current.replace(rep.oldText, () => rep.newText);
      changes.push(`L${rep.line}: replaced "${rep.oldText}" -> "${rep.newText}"`);
    }
  }

  // 2. Remove superseded observation bullets only (never touch headings, fenced code blocks, or narrative paragraphs)
  const removeNeedles = (patch.removeObservationSubstrings ?? [])
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  let filteredLines = lines;
  if (removeNeedles.length > 0) {
    filteredLines = lines.filter((line, idx) => {
      if (initialFenceMask[idx]) return true;
      if (!OBSERVATION_REGEX.test(line)) return true;
      const lower = line.toLowerCase();
      const matched = removeNeedles.find((needle) => lower.includes(needle));
      if (matched) {
        changes.push(`removed observation matching "${matched}"`);
        return false;
      }
      return true;
    });
  }

  // 3. Append deduplicated atomic observations under ## Observations (before ## 关联知识)
  const filteredFenceMask = computeFencedLineMask(filteredLines);
  const existingObsEntries = filteredLines
    .filter((l, idx) => !filteredFenceMask[idx] && OBSERVATION_REGEX.test(l))
    .map((l) => {
      const m = OBSERVATION_REGEX.exec(l);
      const cat = (m?.[1] ?? 'fact').toLowerCase();
      const rawText = (m?.[2] ?? '').trim().toLowerCase();
      const ctxMatch = /^\(([^)]+)\)\s+/.exec(rawText);
      const ctx = ctxMatch ? ctxMatch[1]!.trim() : '';
      const strippedText = ctxMatch ? rawText.slice(ctxMatch[0].length).trim() : rawText;
      return { line: l.trim().toLowerCase(), cat, ctx, text: strippedText };
    });
  const existingObsLines = new Set(existingObsEntries.map((e) => e.line));
  const linesToAdd: string[] = [];
  for (const obs of patch.addObservations ?? []) {
    if (!obs?.text?.trim()) continue;
    const formatted = formatObservationLine(obs);
    const key = formatted.trim().toLowerCase();
    const normCat = (obs.category || 'fact').trim().toLowerCase();
    const normCtx = (obs.context ?? '').trim().toLowerCase();
    const coreText = obs.text.trim().toLowerCase();
    const dup =
      existingObsLines.has(key) ||
      existingObsEntries.some(
        (ex) =>
          ex.cat === normCat &&
          ex.ctx === normCtx &&
          (ex.text === coreText || (coreText.length >= 16 && ex.text.includes(coreText))),
      );
    if (!dup) {
      existingObsLines.add(key);
      existingObsEntries.push({ line: key, cat: normCat, ctx: normCtx, text: coreText });
      linesToAdd.push(formatted);
      changes.push(`added observation [${obs.category}]`);
    }
  }

  if (linesToAdd.length > 0) {
    const relHeadingIdx = filteredLines.findIndex(
      (l, idx) => !filteredFenceMask[idx] && l.trim() === RELATED_SECTION_HEADING,
    );
    const obsHeadingIdx = filteredLines.findIndex(
      (l, idx) => !filteredFenceMask[idx] && /^##\s+Observations\s*$/i.test(l.trim()),
    );

    if (obsHeadingIdx !== -1) {
      // Find end of Observations section (next heading outside fenced code blocks or end of file)
      let insertIdx = filteredLines.length;
      for (let i = obsHeadingIdx + 1; i < filteredLines.length; i++) {
        if (!filteredFenceMask[i] && /^#{1,2}\s+/.test(filteredLines[i]!.trim())) {
          insertIdx = i;
          break;
        }
      }
      // Trim blank lines immediately before next heading so spacing stays neat
      while (insertIdx > obsHeadingIdx + 1 && filteredLines[insertIdx - 1]!.trim() === '') {
        insertIdx--;
      }
      filteredLines.splice(insertIdx, 0, ...linesToAdd);
    } else if (relHeadingIdx !== -1) {
      const insertBlock = ['', '## Observations', ...linesToAdd, ''];
      filteredLines.splice(relHeadingIdx, 0, ...insertBlock);
    } else {
      while (filteredLines.length > 0 && filteredLines[filteredLines.length - 1]!.trim() === '') {
        filteredLines.pop();
      }
      filteredLines.push('', '## Observations', ...linesToAdd);
    }
  }

  const nextBody = `${filteredLines.join('\n').trimEnd()}\n`;
  return {
    body: nextBody,
    changed: changes.length > 0 && nextBody !== body,
    changes,
  };
}
