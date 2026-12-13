const CJK_RUN_REGEX = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const WORD_TOKEN_REGEX =
  /(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{N}])(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{N}_./:-]){0,63}/gu;

const ZH_STOPWORDS = new Set([
  '的', '了', '在', '是', '我', '有', '和', '就', '不', '人', '都', '一', '个', '上', '也', '很', '到', '说', '要', '去', '你', '会', '着', '没有', '看', '好', '自己', '这', '那', '什么', '怎么', '如何', '帮', '请', '吗', '呢', '吧', '啊',
]);

const EN_STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'is', 'are', 'was', 'were', 'be', 'to', 'of', 'in', 'on', 'for', 'with', 'at', 'by', 'from', 'as', 'it', 'this', 'that', 'my', 'your', 'about', 'what', 'how', 'when', 'where',
]);

function stripNulBytes(text: string): string {
  return text.includes('\u0000') ? text.replace(/\u0000/g, '') : text;
}

/**
 * Expands CJK/Hangul runs into overlapping bigrams (+ unigrams for short runs) while preserving
 * Unicode words (accented Latin, Cyrillic, Greek, etc.) and technical identifiers (e.g., `dsh-mcp-client`, `node:sqlite`).
 * Solves SQLite unicode61's lack of CJK word segmentation with zero native dependencies.
 */
export function tokenizeForFts(text: string): string {
  const cleanText = stripNulBytes(text).normalize('NFC');
  const tokens: string[] = [];

  for (const match of cleanText.matchAll(WORD_TOKEN_REGEX)) {
    const raw = match[0].toLowerCase();
    tokens.push(raw);
    // Also split hyphen/colon/slash identifiers so searching "sqlite" matches "node:sqlite"
    if (/[-_./:]/.test(raw)) {
      for (const part of raw.split(/[-_./:]+/)) {
        if (part.length >= 2) tokens.push(part);
      }
    }
  }

  for (const match of cleanText.matchAll(CJK_RUN_REGEX)) {
    const run = match[0];
    if (run.length === 1) {
      tokens.push(run);
      continue;
    }
    // Emit unigrams + bigrams + full short runs (<=6 chars)
    for (let i = 0; i < run.length; i++) {
      tokens.push(run[i]!);
      if (i + 1 < run.length) {
        tokens.push(run.slice(i, i + 2));
      }
    }
    if (run.length >= 3 && run.length <= 6) {
      tokens.push(run);
    }
  }

  return tokens.join(' ');
}

function quoteFtsToken(token: string): string {
  const safe = stripNulBytes(token);
  return `"${safe.replace(/"/g, '""')}"`;
}

interface DetailedQueryTerms {
  ftsTerms: string[];
  ftsClauses: string[];
  trigramPhrases: string[];
  displayKeywords: string[];
}

function extractQueryTermsDetailed(query: string): DetailedQueryTerms {
  const cleanQuery = stripNulBytes(query).normalize('NFC');
  const ftsTerms = new Set<string>();
  const ftsClauses = new Set<string>();
  const trigramPhrases = new Set<string>();
  const displayKeywords = new Set<string>();

  for (const match of cleanQuery.matchAll(WORD_TOKEN_REGEX)) {
    const raw = match[0].toLowerCase();
    if (raw.length < 2 || EN_STOPWORDS.has(raw)) continue;
    ftsTerms.add(raw);
    ftsClauses.add(quoteFtsToken(raw));
    displayKeywords.add(raw);
    if (raw.length >= 3) {
      trigramPhrases.add(raw);
    }
    if (/[-_./:]/.test(raw)) {
      const rawParts = raw.split(/[-_./:]+/).filter(Boolean);
      const validParts = rawParts.filter((part) => part.length >= 2 && !EN_STOPWORDS.has(part));
      for (const part of validParts) {
        ftsTerms.add(part);
        displayKeywords.add(part);
      }
      if (rawParts.length >= 2) {
        // Require ALL valid sub-parts together via AND so e.g. "obsidiary/sqlite" matches
        // non-adjacent "Obsidiary ... SQLite" without "LAPSANG-E2E-7788" matching every lone "e2e" note
        if (validParts.length >= 2) {
          ftsClauses.add(`(${validParts.map(quoteFtsToken).join(' AND ')})`);
        }
      } else if (validParts.length === 1 && validParts[0] !== raw) {
        // Leading/trailing punctuation attached to a single word (e.g. "sqlite.")
        ftsClauses.add(quoteFtsToken(validParts[0]!));
      }
    }
  }

  for (const match of cleanQuery.matchAll(CJK_RUN_REGEX)) {
    const run = match[0];
    if (run.length >= 3) {
      trigramPhrases.add(run);
      displayKeywords.add(run);
    }
    if (run.length === 1) {
      if (!ZH_STOPWORDS.has(run)) {
        ftsTerms.add(run);
        ftsClauses.add(quoteFtsToken(run));
        displayKeywords.add(run);
      }
      continue;
    }
    if (run.length === 2) {
      if (!ZH_STOPWORDS.has(run)) {
        ftsTerms.add(run);
        ftsClauses.add(quoteFtsToken(run));
        displayKeywords.add(run);
      }
      continue;
    }
    // For >=3 char CJK runs, emit bigrams (high precision) so filler chars don't dilute BM25
    let runAdded = 0;
    for (let i = 0; i + 1 < run.length; i++) {
      const bg = run.slice(i, i + 2);
      if (!ZH_STOPWORDS.has(bg) && !ZH_STOPWORDS.has(bg[0]!) && !ZH_STOPWORDS.has(bg[1]!)) {
        ftsTerms.add(bg);
        ftsClauses.add(quoteFtsToken(bg));
        displayKeywords.add(bg);
        runAdded++;
      }
    }
    // Fallback per CJK run if all bigrams contained a stopword (e.g. "Linux 上海人", "AWS 在线上")
    if (runAdded === 0) {
      for (let i = 0; i + 1 < run.length; i++) {
        const bg = run.slice(i, i + 2);
        ftsTerms.add(bg);
        ftsClauses.add(quoteFtsToken(bg));
        displayKeywords.add(bg);
      }
    }
  }

  // Fallback for single-character or punctuation-only queries
  if (ftsTerms.size === 0) {
    const cleaned = cleanQuery.trim();
    if (cleaned.length > 0) {
      const lower = cleaned.toLowerCase();
      ftsTerms.add(lower);
      ftsClauses.add(quoteFtsToken(lower));
      displayKeywords.add(lower);
    }
  }

  return {
    ftsTerms: [...ftsTerms].slice(0, 24),
    ftsClauses: [...ftsClauses].slice(0, 24),
    trigramPhrases: [...trigramPhrases].slice(0, 8),
    displayKeywords: [...displayKeywords].slice(0, 12),
  };
}

export function extractQueryTerms(query: string): {
  ftsTerms: string[];
  trigramPhrases: string[];
  displayKeywords: string[];
} {
  const { ftsTerms, trigramPhrases, displayKeywords } = extractQueryTermsDetailed(query);
  return { ftsTerms, trigramPhrases, displayKeywords };
}

export function buildUnicodeFtsQuery(query: string): string | null {
  const { ftsClauses } = extractQueryTermsDetailed(query);
  const usable = ftsClauses.map(stripNulBytes).filter((c) => c.length > 0);
  if (usable.length === 0) return null;
  return usable.join(' OR ');
}

export function buildTrigramFtsQuery(query: string): string | null {
  const { trigramPhrases } = extractQueryTerms(query);
  const usable = trigramPhrases.map(stripNulBytes).filter((p) => p.length >= 3);
  if (usable.length === 0) return null;
  return usable.map(quoteFtsToken).join(' OR ');
}

/**
 * Computes lexical Jaccard similarity on normalized bigrams/words for fast duplicate detection.
 */
export function computeTokenSet(text: string): Set<string> {
  const tokens = tokenizeForFts(text).split(/\s+/).filter((t) => t.length >= 2);
  return new Set(tokens);
}

export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersect = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of small) {
    if (large.has(item)) intersect++;
  }
  const union = a.size + b.size - intersect;
  return union === 0 ? 0 : intersect / union;
}
