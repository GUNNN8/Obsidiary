import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeNoteFilename } from '../src/config.js';
import {
  canonicalizeMarkdownWikilinks,
  deriveSummary,
  extractInlineTags,
  formatWikilink,
  mergeSummaryOnAppend,
  normalizeSummaryHook,
  parseMemoryMarkdown,
  parseWikilink,
  patchMarkdownObservations,
  serializeMemoryMarkdown,
  syncRelationsSection,
  truncateSummaryCleanly,
} from '../src/vault/frontmatter.js';

test('forgiving parser handles plain human Obsidian note without frontmatter', () => {
  const raw = `# 晨跑与力量训练笔记

- [preference] 每周保持三次力量训练与两次慢跑 #fitness #health
- [fact] 晚上十一点前入睡能显著提升第二天深度工作状态
- relates_to [[健康原则]]

顺便参考 [[睡眠优化]]。
`;
  const parsed = parseMemoryMarkdown(raw, '20-Domains/life/fitness.md', 'D:/tmp/20-Domains/life/fitness.md', {
    mtimeMs: Date.now(),
    size: Buffer.byteLength(raw),
  });

  assert.equal(parsed.hasFrontmatter, false);
  assert.equal(parsed.meta.title, '晨跑与力量训练笔记');
  assert.equal(parsed.meta.domain, 'life');
  assert.equal(parsed.meta.visibility, 'shared');
  assert.equal(parsed.meta.status, 'active');
  assert.ok(parsed.meta.tags.includes('fitness'));
  assert.ok(parsed.meta.tags.includes('health'));
  assert.equal(parsed.observations.length, 2);
  assert.equal(parsed.observations[0]?.category, 'preference');
  assert.equal(parsed.inlineRelations.length, 1);
  assert.equal(parsed.inlineRelations[0]?.type, 'related');
  assert.equal(parsed.inlineRelations[0]?.target, '健康原则');
  assert.ok(parsed.wikilinks.includes('睡眠优化'));
});

test('forgiving parser auto-upgrades notes tagged #private to visibility=private', () => {
  const raw = '# 私人日记\n\n一些只给自己看的想法 #private\n';
  const parsed = parseMemoryMarkdown(raw, '20-Domains/life/diary.md', 'D:/tmp/diary.md', {
    mtimeMs: Date.now(),
    size: Buffer.byteLength(raw),
  });
  assert.equal(parsed.meta.visibility, 'private');
});

test('serialize and syncRelationsSection round-trips idempotently without duplicating links', () => {
  const now = '2026-12-07T01:30:00+08:00';
  const meta = {
    id: 'mem_test_1',
    title: '架构选型',
    type: 'decision' as const,
    domain: 'tech' as const,
    visibility: 'shared' as const,
    status: 'active' as const,
    confidence: 'high' as const,
    summary: '使用 node:sqlite',
    tags: ['sqlite', 'local-first'],
    relations: [
      { type: 'depends_on' as const, target: 'Node Built-in SQLite' },
      { type: 'uses' as const, target: 'Obsidian' },
    ],
    valid_from: now,
    source_agent: 'antigravity',
    created: now,
    updated: now,
    verified_at: now,
  };

  const md1 = serializeMemoryMarkdown(meta, '# 架构选型\n\n正文内容。');
  const parsed1 = parseMemoryMarkdown(md1, '20-Domains/tech/arch.md', 'D:/tmp/arch.md', {
    mtimeMs: Date.now(),
    size: Buffer.byteLength(md1),
  });
  const md2 = serializeMemoryMarkdown(parsed1.meta, syncRelationsSection(parsed1.body, meta.relations));

  assert.equal(md1, md2);
  assert.match(md1, /- depends_on \[\[Node Built-in SQLite\]\]/);
  assert.match(md1, /- uses \[\[Obsidian\]\]/);
});

test('sanitizeNoteFilename preserves readable spaces and casing while stripping unsafe path/wikilink chars', () => {
  assert.equal(sanitizeNoteFilename('DeepSeek Harness'), 'DeepSeek Harness');
  assert.equal(sanitizeNoteFilename('Python 学习现状与感受'), 'Python 学习现状与感受');
  assert.equal(sanitizeNoteFilename('Foo: Bar/Baz [v2]? #tag... '), 'Foo Bar Baz v2 tag');
  assert.equal(sanitizeNoteFilename('CON'), 'CON note');
  assert.equal(sanitizeNoteFilename('...'), 'untitled');
});

test('parseWikilink, formatWikilink, and alias relations round-trip losslessly for Obsidian', () => {
  assert.deepEqual(parseWikilink('[[40-Entities/deepseek-harness#集成|DeepSeek Harness]]'), {
    target: '40-Entities/deepseek-harness',
    heading: '集成',
    alias: 'DeepSeek Harness',
  });
  assert.equal(
    formatWikilink('40-Entities/deepseek-harness', 'DeepSeek Harness'),
    '[[40-Entities/deepseek-harness|DeepSeek Harness]]',
  );
  assert.equal(formatWikilink('Obsidian', 'Obsidian'), '[[Obsidian]]');

  const now = '2026-12-08T15:20:00+08:00';
  const meta = {
    id: 'mem_test_alias',
    title: '工具栈',
    type: 'fact' as const,
    domain: 'tech' as const,
    visibility: 'shared' as const,
    status: 'superseded' as const,
    confidence: 'high' as const,
    summary: '工具栈演进',
    tags: ['tools'],
    relations: [
      {
        type: 'uses' as const,
        target: '40-Entities/deepseek-harness',
        alias: 'DeepSeek Harness',
      },
      { type: 'uses' as const, target: 'Obsidian' },
    ],
    valid_from: now,
    valid_until: now,
    superseded_by: '30-Projects/obsidiary/index',
    superseded_by_alias: 'Obsidiary 记忆基础设施',
    source_agent: 'antigravity',
    created: now,
    updated: now,
    verified_at: now,
  };

  const md1 = serializeMemoryMarkdown(meta, '# 工具栈\n\n测试正文。');
  assert.match(md1, /target: "\[\[40-Entities\/deepseek-harness\|DeepSeek Harness\]\]"/);
  assert.match(md1, /superseded_by: "\[\[30-Projects\/obsidiary\/index\|Obsidiary 记忆基础设施\]\]"/);
  assert.match(md1, /- uses \[\[40-Entities\/deepseek-harness\|DeepSeek Harness\]\]/);

  const parsed = parseMemoryMarkdown(md1, '20-Domains/tech/工具栈.md', 'D:/tmp/工具栈.md', {
    mtimeMs: Date.now(),
    size: Buffer.byteLength(md1),
  });
  assert.equal(parsed.meta.relations?.[0]?.target, '40-Entities/deepseek-harness');
  assert.equal(parsed.meta.relations?.[0]?.alias, 'DeepSeek Harness');
  assert.equal(parsed.meta.superseded_by, '30-Projects/obsidiary/index');
  assert.equal(parsed.meta.superseded_by_alias, 'Obsidiary 记忆基础设施');

  const md2 = serializeMemoryMarkdown(parsed.meta, parsed.body);
  assert.equal(md1, md2);
});

test('canonicalizeMarkdownWikilinks rewrites prose links while skipping code blocks, inline code, embeds, and unknown targets', () => {
  const resolver = (raw: string) => {
    if (raw.toLowerCase() === 'deepseek harness' || raw.toLowerCase() === '40-entities/deepseek-harness') {
      return { target: '40-Entities/deepseek-harness', alias: 'DeepSeek Harness' };
    }
    return null;
  };
  const input = [
    '# 示例',
    '',
    '日常使用 [[DeepSeek Harness]] 与 [[DeepSeek Harness#配置]]，自定义别名 [[DeepSeek Harness|主力 DSH]]。',
    '行内代码 `[[DeepSeek Harness]]`、嵌入 ![[DeepSeek Harness]] 与未创建链接 [[Future Note]] 保持原样。',
    '',
    '```markdown',
    '代码块里的 [[DeepSeek Harness]] 不应被改写',
    '```',
  ].join('\n');

  const out = canonicalizeMarkdownWikilinks(input, resolver);
  assert.ok(out.includes('[[40-Entities/deepseek-harness|DeepSeek Harness]]'));
  assert.ok(out.includes('[[40-Entities/deepseek-harness#配置|DeepSeek Harness]]'));
  assert.ok(out.includes('[[40-Entities/deepseek-harness|主力 DSH]]'));
  assert.ok(out.includes('`[[DeepSeek Harness]]`'));
  assert.ok(out.includes('![[DeepSeek Harness]]'));
  assert.ok(out.includes('[[Future Note]]'));
  assert.ok(out.includes('代码块里的 [[DeepSeek Harness]] 不应被改写'));
});

test('Stage 22: extractInlineTags ignores PR numbers like #1713/ and mergeSummaryOnAppend avoids nested ellipsis artifacts', () => {
  const tags = extractInlineTags(
    '跟踪 v0.7.3+ 与 #1713/#1850/#2165 PR，日期 #2026/12，真实标签 #Orion #python-314 #tech/ai/',
  );
  assert.deepEqual(tags, ['orion', 'python-314', 'tech/ai']);

  const first = mergeSummaryOnAppend(
    '本地推理工作站（D:\\Projects\\Orion）已完成阶段 1 零损优化：核显接管桌面释放显存、模型权重迁至独立 NVMe 盘',
    '- [config] (2026-12-10) 新增 prefill=8448 与 prefill-cpu-share=0.5 最优参数',
    'Orion',
  );
  const second = mergeSummaryOnAppend(
    first,
    '- [config] (2026-12-11 512K 弹性长上下文版落地) 新增 START-Orion-512K.bat 与 451K 弹性上限配置',
    'Orion',
  );
  assert.ok(second.length <= 140, `Expected merged summary <= 140 chars, got ${second.length}`);
  assert.ok(!second.includes('（...'), `Must not leave dangling open parenthesis: ${second}`);
  const ellipsisMatches = second.match(/\.\.\./g) ?? [];
  assert.ok(
    ellipsisMatches.length <= 1,
    `Repeated appends must not accumulate multiple "..." stubs: ${second}`,
  );
});

test('Security C1: frontmatter privacy enforcement across #private tags, private paths, UTF-8 BOM, mixed case, and malformed YAML', () => {
  const stat = { mtimeMs: Date.parse('2026-12-10T12:00:00Z'), size: 128 };

  // 1. Valid YAML frontmatter claiming shared + body #private tag MUST become private
  const fmPlusBodyTag = [
    '---',
    'title: Health Notes',
    'visibility: shared',
    '---',
    '# Health Notes',
    '',
    'Sensitive bloodwork details #private',
  ].join('\n');
  const parsedBodyTag = parseMemoryMarkdown(fmPlusBodyTag, '20-Domains/life/health.md', 'D:/tmp/health.md', stat);
  assert.equal(parsedBodyTag.hasFrontmatter, true);
  assert.equal(parsedBodyTag.meta.visibility, 'private');

  // 2. Valid YAML frontmatter claiming shared + tags: [private] MUST become private
  const fmPlusYamlTag = [
    '---',
    'title: Tax IDs',
    'visibility: shared',
    'tags: [finance, private]',
    '---',
    '# Tax IDs',
    '',
    'Private numbers.',
  ].join('\n');
  const parsedYamlTag = parseMemoryMarkdown(fmPlusYamlTag, '20-Domains/life/tax.md', 'D:/tmp/tax.md', stat);
  assert.equal(parsedYamlTag.hasFrontmatter, true);
  assert.equal(parsedYamlTag.meta.visibility, 'private');

  // 3. Valid YAML frontmatter claiming shared inside a private/ path MUST become private
  const fmInPrivatePath = [
    '---',
    'title: Vault Backup',
    'visibility: shared',
    '---',
    '# Vault Backup',
  ].join('\n');
  const parsedPrivatePath = parseMemoryMarkdown(
    fmInPrivatePath,
    '20-Domains/private/backup.md',
    'D:/tmp/20-Domains/private/backup.md',
    stat,
  );
  assert.equal(parsedPrivatePath.hasFrontmatter, true);
  assert.equal(parsedPrivatePath.meta.visibility, 'private');

  // 4. UTF-8 BOM before YAML frontmatter is stripped cleanly
  const bomNote = '\uFEFF---\ntitle: BOM Private Note\nvisibility: private\n---\n# BOM Private Note\n\nSecret.';
  const parsedBom = parseMemoryMarkdown(bomNote, '20-Domains/life/bom.md', 'D:/tmp/bom.md', stat);
  assert.equal(parsedBom.hasFrontmatter, true);
  assert.equal(parsedBom.meta.title, 'BOM Private Note');
  assert.equal(parsedBom.meta.visibility, 'private');
  assert.ok(!parsedBom.body.startsWith('---'));

  // 5. Mixed-case visibility & status are normalized rather than silently downgraded
  const mixedCase = [
    '---',
    'title: Mixed Case Meta',
    'visibility: "  Private "',
    'status: " Archived "',
    '---',
    'Body text.',
  ].join('\n');
  const parsedMixed = parseMemoryMarkdown(mixedCase, '20-Domains/life/mixed.md', 'D:/tmp/mixed.md', stat);
  assert.equal(parsedMixed.meta.visibility, 'private');
  assert.equal(parsedMixed.meta.status, 'archived');

  // 6. Malformed YAML frontmatter with visibility: private fails closed
  const malformedVis = [
    '---',
    'title: Broken YAML',
    'visibility: private',
    'tags: [unclosed',
    '---',
    'Top secret content.',
  ].join('\n');
  const parsedMalformedVis = parseMemoryMarkdown(
    malformedVis,
    '20-Domains/life/broken-vis.md',
    'D:/tmp/broken-vis.md',
    stat,
  );
  assert.equal(parsedMalformedVis.hasFrontmatter, false);
  assert.equal(parsedMalformedVis.meta.visibility, 'private');

  // 7. Malformed YAML frontmatter with private tag fails closed
  const malformedTag = [
    '---',
    'title: Broken Tag YAML',
    'tags: [work, private]',
    'broken: : [unclosed',
    '---',
    'Top secret tag content.',
  ].join('\n');
  const parsedMalformedTag = parseMemoryMarkdown(
    malformedTag,
    '20-Domains/life/broken-tag.md',
    'D:/tmp/broken-tag.md',
    stat,
  );
  assert.equal(parsedMalformedTag.hasFrontmatter, false);
  assert.equal(parsedMalformedTag.meta.visibility, 'private');
});

test('Security H4: frontmatter rejects HTML/XSS payloads in created/updated timestamps and falls back to ISO mtime', () => {
  const mtimeMs = Date.parse('2026-12-10T08:30:00Z');
  const raw = [
    '---',
    'title: Timestamp Sanitization',
    'created: "<img src=x onerror=alert(1)>"',
    'updated: "2026-12-10<script>alert(1)</script>"',
    'verified_at: "javascript:alert(1)"',
    '---',
    '# Timestamp Sanitization',
  ].join('\n');
  const parsed = parseMemoryMarkdown(raw, '20-Domains/tech/ts.md', 'D:/tmp/ts.md', {
    mtimeMs,
    birthtimeMs: mtimeMs,
    size: Buffer.byteLength(raw),
  });
  assert.ok(!parsed.meta.created.includes('<'), `Unexpected created timestamp: ${parsed.meta.created}`);
  assert.ok(!parsed.meta.updated.includes('<'), `Unexpected updated timestamp: ${parsed.meta.updated}`);
  assert.ok(
    !parsed.meta.verified_at?.includes('javascript:'),
    `Unexpected verified_at timestamp: ${parsed.meta.verified_at}`,
  );
  assert.match(parsed.meta.created, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  assert.match(parsed.meta.updated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

  // Valid ISO date-only and timestamp-with-offset strings remain preserved
  const validRaw = [
    '---',
    'title: Valid Timestamps',
    'created: "2026-12-01"',
    'updated: "2026-12-10T15:45:30+08:00"',
    '---',
    'Body.',
  ].join('\n');
  const parsedValid = parseMemoryMarkdown(validRaw, '20-Domains/tech/valid-ts.md', 'D:/tmp/valid-ts.md', {
    mtimeMs,
    size: Buffer.byteLength(validRaw),
  });
  assert.equal(parsedValid.meta.created, '2026-12-01');
  assert.equal(parsedValid.meta.updated, '2026-12-10T15:45:30+08:00');
});

test('Batch 2 H25 helper: patchMarkdownObservations preserves literal $&/$$/$\' tokens and skips fenced code blocks', () => {
  const body = [
    '# Budget Notes',
    '',
    '## Observations',
    '- [fact] Yesterday spent OLD_AMOUNT on coffee',
    '- [fact] Old obsolete rule to drop',
    '',
    '```markdown',
    '## Observations',
    '- [fact] Old obsolete rule inside backtick code block must survive',
    '- [fact] Yesterday inside backtick code block must survive',
    '```',
    '',
    '~~~txt',
    '- [fact] Old obsolete rule inside tilde code block must survive',
    '~~~',
    '',
  ].join('\n');

  const res = patchMarkdownObservations(body, {
    replaceLines: [
      { line: 4, oldText: 'OLD_AMOUNT', newText: '$& $$ $\' $100' },
      { line: 10, oldText: 'Yesterday', newText: 'SHOULD_NOT_TOUCH_CODE_BLOCK' },
    ],
    removeObservationSubstrings: ['old obsolete rule'],
    addObservations: [{ category: 'decision', text: 'Track actual receipt totals' }],
  });

  assert.equal(res.changed, true);
  assert.ok(
    res.body.includes("- [fact] Yesterday spent $& $$ $' $100 on coffee"),
    `Replacement tokens must be literal, got:\n${res.body}`,
  );
  assert.equal(res.body.includes('- [fact] Old obsolete rule to drop'), false);
  assert.ok(res.body.includes('- [fact] Old obsolete rule inside backtick code block must survive'));
  assert.ok(res.body.includes('- [fact] Yesterday inside backtick code block must survive'));
  assert.ok(res.body.includes('- [fact] Old obsolete rule inside tilde code block must survive'));
  assert.equal(res.body.includes('SHOULD_NOT_TOUCH_CODE_BLOCK'), false);
  assert.ok(res.body.includes('- [decision] Track actual receipt totals'));
});

test('Batch 3 (#2, #3, P3): empty frontmatter, string false pinned, numeric title, embed wikilink exclusion, and clearing relations', () => {
  const stat = { mtimeMs: Date.parse('2026-12-10T12:00:00Z'), size: 256 };

  // 1. Empty frontmatter `---\n---` must not swallow body until next horizontal rule
  const emptyFm = [
    '---',
    '---',
    '# Real Heading',
    '',
    'Keep this body paragraph.',
    '',
    '---',
    'After divider.',
  ].join('\n');
  const parsedEmpty = parseMemoryMarkdown(emptyFm, '20-Domains/tech/empty-fm.md', 'D:/tmp/empty-fm.md', stat);
  assert.equal(parsedEmpty.hasFrontmatter, true);
  assert.ok(parsedEmpty.body.includes('Keep this body paragraph.'));
  assert.ok(parsedEmpty.body.includes('After divider.'));

  // 2. pinned: "false" parses false, numeric title parses string, and ![[embed.png]] is excluded from wikilinks
  const tricky = [
    '---',
    'title: 42',
    'pinned: "false"',
    '---',
    '# 42',
    '',
    'Diagram ![[architecture-diagram.png]] and real link [[Core Engine]].',
  ].join('\n');
  const parsedTricky = parseMemoryMarkdown(tricky, '20-Domains/tech/42.md', 'D:/tmp/42.md', stat);
  assert.equal(parsedTricky.meta.title, '42');
  assert.equal(parsedTricky.meta.pinned, false);
  assert.equal(parsedTricky.wikilinks.includes('architecture-diagram.png'), false);
  assert.ok(parsedTricky.wikilinks.includes('Core Engine'));

  // 3. Clearing meta.relations to [] strips stale ## 关联知识 section on serialize
  const withRelBody = '# Note\n\nBody text.\n\n## 关联知识\n- related [[Old Link]]\n';
  const serializedCleared = serializeMemoryMarkdown(
    { ...parsedTricky.meta, relations: [] },
    withRelBody,
  );
  assert.equal(serializedCleared.includes('## 关联知识'), false);
  assert.equal(serializedCleared.includes('Old Link'), false);
});

test('P0 summary hygiene: 115-char budget, wikilink/tag cleaning in deriveSummary, and reverse containment in mergeSummaryOnAppend', () => {
  // 1. deriveSummary cleans wikilinks & inline tags and enforces default 115-char clean boundary
  const noisyBody = `# Title\n\n- [architecture] 基于 [[30-Projects/obsidiary/index|Obsidiary]] 架构实现本地索引与双时态图谱，支持跨 Agent 共享记忆、零编译依赖运行、自动热索引刷新以及多库隔离策略，并确保摘要始终保持简短清晰 #obsidiary #sqlite\n`;
  const derived = deriveSummary(noisyBody, 'Fallback');
  assert.ok(derived.length <= 115, `Expected derived summary <= 115 chars, got ${derived.length}: ${derived}`);
  assert.equal(derived.includes('[['), false);
  assert.equal(derived.includes('#obsidiary'), false);
  assert.ok(derived.includes('Obsidiary'));

  // 2. mergeSummaryOnAppend defaults to 115 chars
  const merged = mergeSummaryOnAppend(
    '通用全渠道自动寻客技能包核心架构与四大采集模式',
    '新增十大内置渠道攻略、四类场景分流、七类质检提示以及自定义渠道插槽支持并完整通过隐私脱敏门禁校验',
    'Fallback',
  );
  assert.ok(merged.length <= 115, `Expected merged summary <= 115 chars, got ${merged.length}: ${merged}`);

  // 3. Reverse containment: evolved summary containing the existing primary clause adopts new summary cleanly without duplicating prefix
  const baseLong = 'AcmeDesk 战略重构与阶段打通路线（2026-12-15）';
  const evolved = 'AcmeDesk 战略重构与阶段打通路线（2026-12-15）；新增 Playwright 真机门禁修复';
  const adopted = mergeSummaryOnAppend(baseLong, evolved, 'Fallback');
  assert.equal(adopted, evolved);
  assert.equal(adopted.split('AcmeDesk 战略重构').length - 1, 1, 'Must not duplicate existing primary prefix');

  // 4. Local snippet that does NOT contain existing summary is merged after existing summary
  const base = 'AcmeDesk 极简三页式 AI 协作工作台终版蓝图';
  const localHook = 'Windows 下 Playwright 登录门禁修复锚点';
  const protectedMerge = mergeSummaryOnAppend(base, localHook, 'Fallback');
  assert.ok(protectedMerge.startsWith(base), `Expected existing primary summary preserved, got: ${protectedMerge}`);
  assert.ok(protectedMerge.includes(localHook));
});

test('Summary truncation prefers punctuation over CJK+ASCII transition spaces and strips unclosed trailing brackets', () => {
  // 1. Mixed CJK+ASCII spacing ("开源项目配 .local-docs/") must cut at the preceding semicolon, not after "配"
  const cjkSpaceSample =
    '跨项目复用的工程与协作原则（Why + How to apply）：文档先行四步闭环；内部开发文档（PRD/规格/TODO/交接等）仅留本地不推 GitHub，仓库只推送 README 与面向用户的关键文档（使用手册/维修手册/教程）；开源项目配 .local-docs/ 物理隔离与隐私门禁';
  const cut128 = truncateSummaryCleanly(cjkSpaceSample, 128);
  assert.ok(cut128.length <= 128, `Expected <= 128 chars, got ${cut128.length}: ${cut128}`);
  assert.equal(cut128.includes('开源项目配'), false, `Must not cut mid-phrase on CJK+ASCII space: ${cut128}`);
  assert.ok(cut128.endsWith('（使用手册/维修手册/教程）...'), `Expected clean clause boundary, got: ${cut128}`);

  // 2. At 115 chars, cuts cleanly at prior comma without trailing half-clause
  const cut115 = truncateSummaryCleanly(cjkSpaceSample, 115);
  assert.ok(cut115.length <= 115, `Expected <= 115 chars, got ${cut115.length}: ${cut115}`);
  assert.ok(cut115.endsWith('仅留本地不推 GitHub...'), `Expected clean comma boundary, got: ${cut115}`);

  // 2b. When an unclosed parenthetical group lands at the truncation edge with no closer punctuation, drop the unclosed group cleanly
  const unclosedGroupSample =
    '跨项目工程与协作规范：坚持本地优先存储并配套自动隐私门禁（涵盖配置文件/临时脚本/构建产物/密钥检测）';
  const cutUnclosed = truncateSummaryCleanly(unclosedGroupSample, 44);
  assert.ok(cutUnclosed.length <= 44, `Expected <= 44 chars, got ${cutUnclosed.length}: ${cutUnclosed}`);
  assert.equal(
    (cutUnclosed.match(/（/g)?.length ?? 0),
    (cutUnclosed.match(/）/g)?.length ?? 0),
    `Expected balanced parentheses, got: ${cutUnclosed}`,
  );
  assert.ok(cutUnclosed.endsWith('自动隐私门禁...'), `Expected clean unclosed group drop, got: ${cutUnclosed}`);

  // 3. Another CJK+ASCII space case ("返回 webm") cuts at prior comma instead of leaving dangling verb "返回..."
  const mixedPipeline =
    '媒体下载的完整技术管线：搜索需校验 token（无头模式失败、桌面浏览器调试端口可行），下载接口返回 webm 媒体流，本地工具再转码为高码率音频并写入内嵌封面。';
  const cutPipeline = truncateSummaryCleanly(mixedPipeline, 64);
  assert.ok(cutPipeline.length <= 64, `Expected <= 64 chars, got ${cutPipeline.length}: ${cutPipeline}`);
  assert.equal(cutPipeline.includes('返回...'), false, `Must not leave dangling CJK verb before ASCII token: ${cutPipeline}`);

  // 4. Pure English prose without punctuation still cuts cleanly on ASCII word boundaries
  const englishLong =
    'Local-first Obsidian backed long-term memory infrastructure for multiple AI agents supporting hybrid retrieval and graph spreading across workspaces';
  const cutEn = truncateSummaryCleanly(englishLong, 115);
  assert.ok(cutEn.length <= 115);
  assert.equal(cutEn.endsWith('retriev...'), false, `Must not cut mid-word in English: ${cutEn}`);
  assert.ok(cutEn.endsWith('retrieval...'), `Expected ASCII word boundary, got: ${cutEn}`);

  // 5. normalizeSummaryHook cleans wikilinks, inline tags, newlines, and enforces 115-char ceiling
  const normalized = normalizeSummaryHook(
    '基于 [[30-Projects/demo/index|DemoEngine]] 的多端同步方案\n支持离线索引与图谱扩展 #demo #sync',
    'Fallback',
  );
  assert.equal(normalized, '基于 DemoEngine 的多端同步方案 支持离线索引与图谱扩展');
});

test('Stage 30: extractInlineTags preserves dotted version tags (#v0.3, #python-3.14) without swallowing trailing periods or leaking remainders into summaries', () => {
  const tags = extractInlineTags(
    '升级至 #v0.3 与 #v0.4.1，运行环境 #python-3.14. 纯数字 #1.2.3 与 #2026.12 忽略，句末标签 #release-v1.0.',
  );
  assert.deepEqual(tags, ['v0.3', 'v0.4.1', 'python-3.14', 'release-v1.0']);

  const hook = normalizeSummaryHook(
    '- [architecture] 核心引擎支持四大采集模式与离线质检 #v0.4 #python-3.14',
    'Fallback',
  );
  assert.equal(hook, '核心引擎支持四大采集模式与离线质检');
});
