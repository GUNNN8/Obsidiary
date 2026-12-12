import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeNoteFilename } from '../src/config.js';
import {
  canonicalizeMarkdownWikilinks,
  extractInlineTags,
  formatWikilink,
  mergeSummaryOnAppend,
  parseMemoryMarkdown,
  parseWikilink,
  serializeMemoryMarkdown,
  syncRelationsSection,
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
