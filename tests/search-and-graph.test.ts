import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseMemoryTarget, resolveConfig } from '../src/config.js';
import { ObsidiaryService } from '../src/governance/service.js';
import { runPersonalizedPageRank } from '../src/index/ppr.js';
import { resolveProjectForCwd } from '../src/index/search.js';
import { buildUnicodeFtsQuery, extractQueryTerms } from '../src/index/tokenizer.js';
import { writeNoteAtomic } from '../src/vault/store.js';

function createTempService(): { dir: string; service: ObsidiaryService; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-search-test-'));
  const prevCfgPath = process.env.OBSIDIARY_CONFIG_PATH;
  process.env.OBSIDIARY_CONFIG_PATH = path.join(dir, 'config.json');
  try {
    const vaultPath = path.join(dir, 'vault');
    const config = resolveConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      embedding: { provider: 'none' },
      history: { backend: 'off' },
    });
    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    service.initVault({ initGit: false });
    const cleanup = () => {
      service.close();
      if (prevCfgPath === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
      else process.env.OBSIDIARY_CONFIG_PATH = prevCfgPath;
      fs.rmSync(dir, { recursive: true, force: true });
    };
    return { dir, service, cleanup };
  } catch (err) {
    if (prevCfgPath === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgPath;
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

test('Chinese short-term, trigram, and technical identifier hybrid recall works accurately', async () => {
  const { service, cleanup } = createTempService();
  try {
    service.saveMemory({
      title: '健身与作息习惯',
      content: '- [preference] 每周三次力量训练，晚上十一点前睡觉 #fitness',
      type: 'preference',
      domain: 'life',
      tags: ['fitness', 'health'],
    });
    service.saveMemory({
      title: 'DSH 记忆接入规范',
      content: '使用 `@deepseek-ai/dsh-mcp-client` 与 `node:sqlite` 支撑本地知识图谱检索。',
      type: 'reference',
      domain: 'tech',
      tags: ['dsh', 'mcp'],
    });

    // 2-character Chinese query
    const zhShort = await service.recall({ query: '健身', depth: 0 });
    assert.ok(zhShort.hits.some((h) => h.title === '健身与作息习惯'));

    // Longer Chinese phrase (trigram + bigram)
    const zhPhrase = await service.recall({ query: '知识图谱', depth: 0 });
    assert.ok(zhPhrase.hits.some((h) => h.title === 'DSH 记忆接入规范'));

    // Exact hyphenated technical identifier
    const techId = await service.recall({ query: 'dsh-mcp-client', depth: 0 });
    assert.equal(techId.hits[0]?.title, 'DSH 记忆接入规范');
  } finally {
    cleanup();
  }
});

test('HippoRAG PPR multi-hop spreading activation discovers linked notes without literal query match', async () => {
  const { service, cleanup } = createTempService();
  try {
    service.saveMemory({
      title: '量子咖啡烘焙实验',
      content: '记录一次极浅烘埃塞俄比亚豆的实验参数。',
      type: 'fact',
      domain: 'life',
      relations: [{ type: 'depends_on', target: '手冲水质矿化标准' }],
    });
    service.saveMemory({
      title: '手冲水质矿化标准',
      content: 'TDS 控制在 60ppm，钙镁比例 2:1，完全不包含实验词。',
      type: 'concept',
      domain: 'life',
      relations: [{ type: 'learned_from', target: '净水滤芯更换周期' }],
    });
    service.saveMemory({
      title: '净水滤芯更换周期',
      content: '每六个月更换一次 RO 膜，保障饮水口感。',
      type: 'reference',
      domain: 'life',
    });

    // depth=0 lexical search only finds the seed note
    const lexicalOnly = await service.recall({ query: '量子咖啡烘焙', depth: 0 });
    assert.equal(lexicalOnly.hits[0]?.title, '量子咖啡烘焙实验');
    assert.equal(
      lexicalOnly.hits.some((h) => h.title === '净水滤芯更换周期'),
      false,
    );

    // depth=2 PPR graph spreading discovers 1-hop AND 2-hop linked memories
    const withPpr = await service.recall({ query: '量子咖啡烘焙', depth: 2, limit: 10 });
    assert.ok(withPpr.hits.some((h) => h.title === '手冲水质矿化标准'));
    assert.ok(withPpr.hits.some((h) => h.title === '净水滤芯更换周期'));
    const hop2 = withPpr.hits.find((h) => h.title === '净水滤芯更换周期');
    assert.ok(hop2?.matchedVia.includes('ppr_graph'));
  } finally {
    cleanup();
  }
});

test('bi-temporal supersede hides outdated fact by default but supports historical asOf lookup', async () => {
  const { service, cleanup } = createTempService();
  try {
    const oldSave = service.saveMemory({
      title: '前端构建工具选择（旧）',
      content: '项目采用 Webpack 5 打包构建。',
      type: 'decision',
      domain: 'tech',
      validFrom: '2026-01-10T00:00:00+08:00',
    });
    const newSave = service.saveMemory({
      title: '前端构建工具选择（新）',
      content: '项目已全面切换为 Vite + 原生 ESM 打包构建。',
      type: 'decision',
      domain: 'tech',
      validFrom: '2026-06-01T00:00:00+08:00',
    });
    service.updateMemory({
      target: oldSave.id,
      supersededBy: newSave.id,
      validUntil: '2026-05-31T23:59:59+08:00',
    });

    // Current recall returns ONLY the new decision
    const nowRecall = await service.recall({ query: '前端构建工具 打包构建', depth: 0 });
    assert.ok(nowRecall.hits.some((h) => h.id === newSave.id));
    assert.equal(
      nowRecall.hits.some((h) => h.id === oldSave.id),
      false,
    );

    // Historical point-in-time query (March 2026) retrieves the old decision and excludes the future one
    const marchRecall = await service.recall({
      query: '前端构建工具 打包构建',
      depth: 0,
      asOf: '2026-03-15T12:00:00+08:00',
    });
    assert.ok(marchRecall.hits.some((h) => h.id === oldSave.id));
    assert.equal(
      marchRecall.hits.some((h) => h.id === newSave.id),
      false,
    );

    // Stage 30: graph edge emitted from superseded note uses relationType="superseded_by" (old --superseded_by--> new)
    const graph = service.inspectGraph({ center: newSave.id, depth: 1 });
    const supEdge = graph.edges.find((e) => e.fromId === oldSave.id && e.toId === newSave.id);
    assert.ok(supEdge, 'Expected directed edge from old superseded note to new note');
    assert.equal(supEdge.relationType, 'superseded_by');
  } finally {
    cleanup();
  }
});

test('privacy guard strictly blocks private notes from recall, read, and MEMORY.md', async () => {
  const { dir, service, cleanup } = createTempService();
  try {
    const secret = service.saveMemory({
      title: '银行卡与私密医疗记录',
      content: '绝密关键词：PHOENIX-PRIVATE-9911。',
      type: 'fact',
      domain: 'life',
      visibility: 'private',
      pinned: true,
    });

    const recallDefault = await service.recall({ query: 'PHOENIX-PRIVATE-9911', includePrivate: false });
    assert.equal(recallDefault.hits.length, 0);

    const readDefault = service.readNotes([secret.id], { includePrivate: false });
    assert.equal(readDefault.found.length, 0);
    assert.deepEqual(readDefault.blockedPrivate, [secret.id]);

    const memoryMd = fs.readFileSync(path.join(dir, 'vault', 'MEMORY.md'), 'utf8');
    assert.equal(memoryMd.includes('银行卡与私密医疗记录'), false);
    assert.equal(memoryMd.includes('PHOENIX-PRIVATE-9911'), false);

    // Local human CLI explicit opt-in can still access it
    const recallOptIn = await service.recall({ query: 'PHOENIX-PRIVATE-9911', includePrivate: true });
    assert.equal(recallOptIn.hits.length, 1);
  } finally {
    cleanup();
  }
});

test('workspace cwd auto-routing boosts matching project across Windows path variants and preserves ACT-R access counts', async () => {
  const { service, cleanup } = createTempService();
  try {
    service.saveMemory({
      title: 'Alpha 渲染引擎',
      content: 'Alpha 项目使用 WebGPU 管线。',
      type: 'project',
      domain: 'project',
      project: 'alpha',
      workspacePaths: ['D:/Work/AlphaRepo'],
    });
    const alphaNote = service.saveMemory({
      title: 'Alpha 渲染性能调优',
      content: '关于统一管线优化策略的笔记。',
      type: 'decision',
      domain: 'project',
      project: 'alpha',
    });
    service.saveMemory({
      title: 'Beta 渲染性能调优',
      content: '关于统一管线优化策略的笔记。',
      type: 'decision',
      domain: 'project',
      project: 'beta',
    });

    const routed = await service.recall({
      query: '渲染性能调优 统一管线优化',
      cwd: 'd:\\work\\alpharepo\\src\\shaders',
      depth: 0,
    });
    assert.equal(routed.matchedProject, 'alpha');
    assert.equal(routed.hits[0]?.id, alphaNote.id);

    // Trigger reads and force full reindex; verify ACT-R access_count survives reindex
    service.readNotes([alphaNote.id]);
    service.ensureSynced(true);
    const afterReindex = await service.recall({ query: 'Alpha 渲染性能调优', depth: 0 });
    const hit = afterReindex.hits.find((h) => h.id === alphaNote.id);
    assert.ok((hit?.accessCount ?? 0) >= 2);
  } finally {
    cleanup();
  }
});

test('Security H3: private and archived note workspace_paths never leak matchedProject via workspace_routes', async () => {
  const { service, cleanup } = createTempService();
  try {
    const privateProj = service.saveMemory({
      title: '绝密项目路由',
      content: '内部保密项目说明。',
      type: 'project',
      domain: 'project',
      project: 'secret-falcon',
      visibility: 'private',
      workspacePaths: ['D:/Work/SecretFalconRepo'],
    });

    // 1. Indexer must NOT insert a workspace_routes entry for private notes
    const routeRows = service.database.db
      .prepare('SELECT * FROM workspace_routes WHERE note_id = ?')
      .all(privateProj.id);
    assert.equal(routeRows.length, 0);

    // 2. Recall with matching cwd must NOT expose matchedProject
    const recallRes = await service.recall({
      query: '项目说明',
      cwd: 'd:\\work\\secretfalconrepo\\src',
      depth: 0,
      includePrivate: false,
    });
    assert.equal(recallRes.matchedProject, undefined);

    // 3. Defense-in-depth: even if a stale row exists in workspace_routes, resolveProjectForCwd filters it out
    service.database.db
      .prepare('INSERT OR REPLACE INTO workspace_routes (norm_path, project, note_id) VALUES (?, ?, ?)')
      .run('d:/work/secretfalconrepo', 'secret-falcon', privateProj.id);
    assert.equal(
      resolveProjectForCwd(service.database, 'd:/work/secretfalconrepo/sub', false),
      undefined,
    );

    // 4. Archived shared note must also be excluded from workspace_routes and resolveProjectForCwd
    const archivedProj = service.saveMemory({
      title: '归档项目路由',
      content: '已归档项目。',
      type: 'project',
      domain: 'project',
      project: 'retired-apollo',
      workspacePaths: ['D:/Work/RetiredApollo'],
    });
    service.updateMemory({ target: archivedProj.id, status: 'archived' });
    const archivedRoutes = service.database.db
      .prepare('SELECT * FROM workspace_routes WHERE note_id = ?')
      .all(archivedProj.id);
    assert.equal(archivedRoutes.length, 0);

    service.database.db
      .prepare('INSERT OR REPLACE INTO workspace_routes (norm_path, project, note_id) VALUES (?, ?, ?)')
      .run('d:/work/retiredapollo', 'retired-apollo', archivedProj.id);
    assert.equal(
      resolveProjectForCwd(service.database, 'd:/work/retiredapollo/src', true),
      undefined,
    );
  } finally {
    cleanup();
  }
});

test('Batch 2 H18: explicit domain and project filters are strictly enforced even with PPR depth >= 1', async () => {
  const { service, cleanup } = createTempService();
  try {
    const workSeed = service.saveMemory({
      title: '支付网关限流策略',
      content: '核心限流算法采用令牌桶，关键词 QUOTA-GATEWAY-771。',
      type: 'decision',
      domain: 'work',
      project: 'payments',
      relations: [
        { type: 'related', target: '生活咖啡探店清单' },
        { type: 'depends_on', target: '支付网关降级开关' },
      ],
    });
    const workNeighbor = service.saveMemory({
      title: '支付网关降级开关',
      content: '通过动态配置中心控制上游快速熔断。',
      type: 'reference',
      domain: 'work',
      project: 'payments',
    });
    const lifeNeighbor = service.saveMemory({
      title: '生活咖啡探店清单',
      content: '周末喜欢去安静的精品手冲店。',
      type: 'fact',
      domain: 'life',
      project: 'personal',
    });

    // Without explicit domain/project, PPR depth=1 discovers cross-domain linked neighbor as expected
    const unfiltered = await service.recall({ query: 'QUOTA-GATEWAY-771', depth: 1, limit: 10 });
    assert.ok(unfiltered.hits.some((h) => h.id === workSeed.id));
    assert.ok(unfiltered.hits.some((h) => h.id === lifeNeighbor.id));

    // With explicit domain='work' and depth=1, lifeNeighbor MUST NOT leak via PPR!
    const workOnly = await service.recall({
      query: 'QUOTA-GATEWAY-771',
      domain: 'work',
      depth: 1,
      limit: 10,
    });
    assert.ok(workOnly.hits.some((h) => h.id === workSeed.id));
    assert.ok(workOnly.hits.some((h) => h.id === workNeighbor.id));
    assert.equal(
      workOnly.hits.some((h) => h.id === lifeNeighbor.id),
      false,
      'Explicit domain filter must block cross-domain PPR leaks',
    );
    assert.ok(workOnly.hits.every((h) => h.domain === 'work'));

    // With explicit project='payments' and depth=1, personal project note MUST NOT leak via PPR!
    const projectOnly = await service.recall({
      query: 'QUOTA-GATEWAY-771',
      project: 'payments',
      depth: 1,
      limit: 10,
    });
    assert.ok(projectOnly.hits.some((h) => h.id === workSeed.id));
    assert.ok(projectOnly.hits.some((h) => h.id === workNeighbor.id));
    assert.equal(
      projectOnly.hits.some((h) => h.id === lifeNeighbor.id),
      false,
      'Explicit project filter must block cross-project PPR leaks',
    );
    assert.ok(projectOnly.hits.every((h) => h.project === 'payments'));
  } finally {
    cleanup();
  }
});

test('Batch 2 H19: 70+ archived and private notes do not starve FTS5 LIMIT 60 or Trigram LIMIT 40', async () => {
  const { service, cleanup } = createTempService();
  try {
    const now = '2026-12-13T10:00:00+08:00';
    for (let i = 0; i < 40; i++) {
      writeNoteAtomic(
        service.config,
        `90-Archive/starve-archived-${i}.md`,
        {
          id: `mem_arch_${i}`,
          title: `STARVEKEY-OMEGA 归档噪音 ${i}`,
          type: 'fact',
          domain: 'tech',
          visibility: 'shared',
          status: 'archived',
          confidence: 'high',
          summary: 'STARVEKEY-OMEGA archived noise',
          tags: ['noise'],
          valid_from: now,
          source_agent: 'test',
          created: now,
          updated: now,
        },
        '# STARVEKEY-OMEGA\n\nSTARVEKEY-OMEGA STARVEKEY-OMEGA STARVEKEY-OMEGA 归档条目。\n',
        { skipLastWriteMark: true },
      );
    }
    for (let i = 0; i < 35; i++) {
      writeNoteAtomic(
        service.config,
        `20-Domains/life/starve-private-${i}.md`,
        {
          id: `mem_priv_${i}`,
          title: `STARVEKEY-OMEGA 私密噪音 ${i}`,
          type: 'fact',
          domain: 'life',
          visibility: 'private',
          status: 'active',
          confidence: 'high',
          summary: 'STARVEKEY-OMEGA private noise',
          tags: ['private'],
          valid_from: now,
          source_agent: 'test',
          created: now,
          updated: now,
        },
        '# STARVEKEY-OMEGA\n\nSTARVEKEY-OMEGA STARVEKEY-OMEGA 私密条目。\n',
        { skipLastWriteMark: true },
      );
    }

    const active = service.saveMemory({
      title: '唯一活跃命中笔记',
      content: '正文末尾仅出现一次 STARVEKEY-OMEGA 关键字。',
      type: 'fact',
      domain: 'tech',
    });
    service.ensureSynced(true);

    const res = await service.recall({
      query: 'STARVEKEY-OMEGA',
      depth: 0,
      includeArchived: false,
      includePrivate: false,
    });
    assert.equal(res.hits.length, 1);
    assert.equal(res.hits[0]?.id, active.id);
    assert.ok(res.hits[0]?.matchedVia.includes('bm25'));
  } finally {
    cleanup();
  }
});

test('Batch 2 H23: duplicate frontmatter IDs do not oscillate on sync and active notes win buildNoteLookup over archived/private', () => {
  const { service, cleanup } = createTempService();
  try {
    const now = '2026-12-13T10:00:00+08:00';
    const dupMeta = {
      id: 'mem_duplicate_id_999',
      title: '复制副本测试',
      type: 'fact' as const,
      domain: 'tech' as const,
      visibility: 'shared' as const,
      status: 'active' as const,
      confidence: 'high' as const,
      summary: 'duplicate frontmatter id test',
      tags: ['dup'],
      valid_from: now,
      source_agent: 'test',
      created: now,
      updated: now,
    };
    writeNoteAtomic(service.config, '20-Domains/tech/copy-a.md', dupMeta, '# 复制副本 A\n', {
      skipLastWriteMark: true,
    });
    writeNoteAtomic(service.config, '20-Domains/tech/copy-b.md', dupMeta, '# 复制副本 B\n', {
      skipLastWriteMark: true,
    });

    const sync1 = service.ensureSynced(false);
    assert.ok(sync1.indexed >= 2);
    const sync2 = service.ensureSynced(false);
    assert.equal(sync2.indexed, 0, 'Second sync must not re-index/oscillate duplicate-ID files');
    assert.equal(sync2.removed, 0);

    const indexedCopies = service.database.db
      .prepare("SELECT id, rel_path FROM notes WHERE rel_path IN ('20-Domains/tech/copy-a.md', '20-Domains/tech/copy-b.md') ORDER BY rel_path ASC")
      .all() as unknown as { id: string; rel_path: string }[];
    assert.equal(indexedCopies.length, 2);
    assert.notEqual(indexedCopies[0]?.id, indexedCopies[1]?.id, 'Duplicate files must receive distinct indexed IDs');

    // Active shared note must ALWAYS win edge resolution over archived & private notes sharing the same title
    writeNoteAtomic(
      service.config,
      '90-Archive/shared-title-old.md',
      {
        ...dupMeta,
        id: 'mem_archived_same_title',
        title: '核心架构规范',
        status: 'archived',
        visibility: 'shared',
      },
      '# 核心架构规范\n\n已归档版本。\n',
      { skipLastWriteMark: true },
    );
    writeNoteAtomic(
      service.config,
      '20-Domains/life/shared-title-priv.md',
      {
        ...dupMeta,
        id: 'mem_private_same_title',
        title: '核心架构规范',
        status: 'active',
        visibility: 'private',
      },
      '# 核心架构规范\n\n私密版本。\n',
      { skipLastWriteMark: true },
    );
    writeNoteAtomic(
      service.config,
      '20-Domains/tech/shared-title-active.md',
      {
        ...dupMeta,
        id: 'mem_active_same_title',
        title: '核心架构规范',
        status: 'active',
        visibility: 'shared',
      },
      '# 核心架构规范\n\n当前活跃版本。\n',
      { skipLastWriteMark: true },
    );
    writeNoteAtomic(
      service.config,
      '20-Domains/tech/linker-raw-title.md',
      {
        ...dupMeta,
        id: 'mem_linker_raw_title',
        title: '引用核心架构规范的笔记',
        status: 'active',
        visibility: 'shared',
      },
      '# 引用核心架构规范的笔记\n\n依赖 [[核心架构规范]]。\n',
      { skipLastWriteMark: true },
    );
    service.ensureSynced(true);

    const edge = service.database.db
      .prepare("SELECT dst_id FROM edges WHERE src_id = ? AND dst_raw = '核心架构规范'")
      .get('mem_linker_raw_title') as { dst_id: string | null } | undefined;
    assert.equal(edge?.dst_id, 'mem_active_same_title', 'Active non-private note must win buildNoteLookup');
  } finally {
    cleanup();
  }
});

test('Batch 2 H24 + #9-30: mixed CJK/Latin stopword fallback, Unicode/Korean/accented tokenization, compound splits, and NUL-byte FTS safety', async () => {
  const { service, cleanup } = createTempService();
  try {
    // 1. Per-run CJK stopword fallback ("Linux 上海人", "AWS 在线上")
    const mixedTerms = extractQueryTerms('Linux 上海人');
    assert.ok(mixedTerms.ftsTerms.includes('linux'));
    assert.ok(mixedTerms.ftsTerms.includes('上海'), 'Mixed query must still emit CJK bigrams for 上海人');

    const awsTerms = extractQueryTerms('AWS 在线上');
    assert.ok(awsTerms.ftsTerms.includes('aws'));
    assert.ok(awsTerms.ftsTerms.includes('在线') || awsTerms.ftsTerms.includes('线上'));

    // 2. Compound token sub-parts (AND-grouped in FTS5 so non-adjacent terms match without lone-part false positives)
    const compoundTerms = extractQueryTerms('obsidiary/sqlite');
    assert.ok(compoundTerms.ftsTerms.includes('obsidiary/sqlite'));
    assert.ok(compoundTerms.ftsTerms.includes('obsidiary'));
    assert.ok(compoundTerms.ftsTerms.includes('sqlite'));
    const compoundFts = buildUnicodeFtsQuery('obsidiary/sqlite') ?? '';
    assert.ok(compoundFts.includes('("obsidiary" AND "sqlite")'));
    const lapsangFts = buildUnicodeFtsQuery('LAPSANG-E2E-7788') ?? '';
    assert.ok(lapsangFts.includes('("lapsang" AND "e2e" AND "7788")'));
    assert.equal(lapsangFts.includes(' OR "e2e"'), false, 'Compound sub-parts must not leak as loose OR clauses');

    // 3. Index & recall Korean, accented Latin, Cyrillic, Greek, compound, and mixed CJK/Latin notes
    const shanghaiNote = service.saveMemory({
      title: 'Linux 上海人技术聚会',
      content: '周末在上海讨论 Linux 内核调度。',
      type: 'fact',
      domain: 'tech',
    });
    const intlNote = service.saveMemory({
      title: 'Global Travel Notes',
      content: 'Visited café in München, booked train in 서울, read Cyrillic Москва and Greek Αθήνα guides.',
      type: 'fact',
      domain: 'life',
    });
    const compoundNote = service.saveMemory({
      title: 'Obsidiary Local Engine',
      content: 'Obsidiary stores its derived graph index in SQLite.',
      type: 'fact',
      domain: 'tech',
    });
    const loneE2eNote = service.saveMemory({
      title: 'Demo E2E Runner',
      content: 'Runs automated e2e checks.',
      type: 'fact',
      domain: 'tech',
    });

    const resCompound = await service.recall({ query: 'obsidiary/sqlite', depth: 0 });
    assert.ok(resCompound.hits.some((h) => h.id === compoundNote.id));

    const resNoFalseE2e = await service.recall({ query: 'LAPSANG-E2E-7788', depth: 0 });
    assert.equal(
      resNoFalseE2e.hits.some((h) => h.id === loneE2eNote.id),
      false,
      'Compound query must not falsely match a note containing only a lone sub-part',
    );

    const resMixed = await service.recall({ query: 'Linux 上海人', depth: 0 });
    assert.ok(resMixed.hits.some((h) => h.id === shanghaiNote.id));

    const resKorean = await service.recall({ query: '서울', depth: 0 });
    assert.ok(resKorean.hits.some((h) => h.id === intlNote.id), 'Korean 서울 must be searchable');

    const resCafe = await service.recall({ query: 'café', depth: 0 });
    assert.ok(resCafe.hits.some((h) => h.id === intlNote.id), 'Accented café must be searchable');

    const resMunchen = await service.recall({ query: 'München', depth: 0 });
    assert.ok(resMunchen.hits.some((h) => h.id === intlNote.id), 'Accented München must be searchable');

    const resCyrillic = await service.recall({ query: 'Москва', depth: 0 });
    assert.ok(resCyrillic.hits.some((h) => h.id === intlNote.id), 'Cyrillic Москва must be searchable');

    // 4. NUL byte queries must never crash FTS5
    const nulOnly = await service.recall({ query: '\u0000', depth: 0 });
    assert.ok(Array.isArray(nulOnly.hits));
    const nulMixed = await service.recall({ query: 'Linux\u0000 上海人\u0000', depth: 0 });
    assert.ok(nulMixed.hits.some((h) => h.id === shanghaiNote.id));
  } finally {
    cleanup();
  }
});

test('Batch 3 (#1, #5, #6): bi-temporal future valid_from & invalid asOf, safe parseMemoryTarget %, and PPR non-finite seed guard', async () => {
  // 1. #5 parseMemoryTarget handles malformed %, #heading, and uppercase .MD safely
  assert.deepEqual(parseMemoryTarget('memory://title/100% local'), {
    kind: 'title',
    value: '100% local',
  });
  assert.deepEqual(parseMemoryTarget('[[20-Domains/tech/Cache.MD#Config|Cache]]'), {
    kind: 'relPath',
    value: '20-Domains/tech/Cache.MD',
  });

  // 2. #6 PPR rejects Infinity/NaN seeds instead of propagating NaN across the graph
  const pprRes = runPersonalizedPageRank({
    seeds: new Map([
      ['seed-inf', Number.POSITIVE_INFINITY],
      ['seed-nan', Number.NaN],
      ['seed-ok', 1.0],
    ]),
    edges: [{ srcId: 'seed-ok', dstId: 'neighbor-1', relationType: 'depends_on', isTyped: true }],
    alpha: Number.NaN,
    maxHops: 2,
  });
  assert.ok(pprRes.scores.size >= 2);
  for (const [, score] of pprRes.scores) {
    assert.equal(Number.isFinite(score), true, `Expected finite PPR score, got ${score}`);
  }
  assert.equal(pprRes.scores.has('seed-inf'), false);
  assert.equal(pprRes.scores.has('seed-nan'), false);

  // 3. #1 Bi-temporal future valid_from excluded by default, invalid asOf falls back to now (does not leak expired)
  const { service, cleanup } = createTempService();
  try {
    const futureNote = service.saveMemory({
      title: '未来生效架构路线',
      content: '- [decision] FUTURE-ROUTE-7788 将在 2099 年上线生效',
      type: 'decision',
      domain: 'tech',
      mode: 'create',
    });
    const futureParsed = service.readNotes([futureNote.id]).found[0]!;
    writeNoteAtomic(
      service.config,
      futureParsed.relPath,
      { ...futureParsed.meta, valid_from: '2099-01-01T00:00:00Z' },
      futureParsed.body,
    );

    const expiredNote = service.saveMemory({
      title: '已过期旧版网关协议',
      content: '- [decision] EXPIRED-PROTO-8899 早已下线失效',
      type: 'decision',
      domain: 'tech',
      mode: 'create',
    });
    const expiredParsed = service.readNotes([expiredNote.id]).found[0]!;
    writeNoteAtomic(
      service.config,
      expiredParsed.relPath,
      { ...expiredParsed.meta, valid_until: '2020-01-01T00:00:00Z' },
      expiredParsed.body,
    );

    service.ensureSynced(true);

    const defaultFuture = await service.recall({ query: 'FUTURE-ROUTE-7788', depth: 0 });
    assert.equal(
      defaultFuture.hits.some((h) => h.id === futureNote.id),
      false,
      'Note with future valid_from must be excluded from default recall',
    );

    const futureAsOf = await service.recall({
      query: 'FUTURE-ROUTE-7788',
      asOf: '2099-06-01T00:00:00Z',
      depth: 0,
    });
    assert.ok(
      futureAsOf.hits.some((h) => h.id === futureNote.id),
      'Future asOf lookup should include note once valid_from is reached',
    );

    const invalidAsOf = await service.recall({
      query: 'EXPIRED-PROTO-8899',
      asOf: 'not-a-valid-iso-date',
      depth: 0,
    });
    assert.equal(
      invalidAsOf.hits.some((h) => h.id === expiredNote.id),
      false,
      'Invalid asOf string must fall back to now and NOT bypass valid_until expiry filtering',
    );
  } finally {
    cleanup();
  }
});
