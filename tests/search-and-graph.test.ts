import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../src/config.js';
import { ObsidiaryService } from '../src/governance/service.js';

function createTempService(): { dir: string; service: ObsidiaryService } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-search-test-'));
  const vaultPath = path.join(dir, 'vault');
  const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
  const service = new ObsidiaryService(config);
  service.initVault({ initGit: false });
  return { dir, service };
}

test('Chinese short-term, trigram, and technical identifier hybrid recall works accurately', async () => {
  const { dir, service } = createTempService();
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
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HippoRAG PPR multi-hop spreading activation discovers linked notes without literal query match', async () => {
  const { dir, service } = createTempService();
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
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bi-temporal supersede hides outdated fact by default but supports historical asOf lookup', async () => {
  const { dir, service } = createTempService();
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
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('privacy guard strictly blocks private notes from recall, read, and MEMORY.md', async () => {
  const { dir, service } = createTempService();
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
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('workspace cwd auto-routing boosts matching project across Windows path variants and preserves ACT-R access counts', async () => {
  const { dir, service } = createTempService();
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
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
