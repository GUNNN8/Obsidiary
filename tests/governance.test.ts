import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../src/config.js';
import { buildAntigravityRulesMd } from '../src/adapters/templates.js';
import { ObsidiaryService } from '../src/governance/service.js';
import { buildManagedAgentInstructionsBlock } from '../src/vault/hot-index.js';

function createTempService(): { dir: string; service: ObsidiaryService } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-gov-test-'));
  const vaultPath = path.join(dir, 'vault');
  const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
  const service = new ObsidiaryService(config);
  service.initVault({ initGit: false });
  return { dir, service };
}

test('upsert avoids duplicate notes, daily log appends cleanly, and dream detects hygiene issues', () => {
  const { dir, service } = createTempService();
  try {
    const first = service.saveMemory({
      title: '代码评审原则',
      content: '每次提交前先跑类型检查。\n\n**Why:** 防止回归。\n**How to apply:** 所有 TS 仓库。',
      type: 'feedback',
      domain: 'work',
      tags: ['review'],
    });
    assert.equal(first.action, 'created');

    const second = service.saveMemory({
      title: '代码评审原则',
      content: '每次提交前先跑类型检查与单元测试。\n\n**Why:** 防止回归。\n**How to apply:** 所有 TS 仓库。',
      type: 'feedback',
      domain: 'work',
      tags: ['testing'],
      mode: 'upsert',
    });
    assert.equal(second.action, 'updated');
    assert.equal(second.id, first.id);

    // Note with broken link + relative date drift
    service.saveMemory({
      title: '临时会议纪要',
      content: '昨天讨论了接入 [[不存在的神秘系统]] 的计划。',
      type: 'fact',
      domain: 'work',
    });

    // Near-duplicate pair in same domain
    service.saveMemory({
      title: 'React 状态管理对比一',
      content: '对比 Zustand 与 Jotai 在中大型 React 前端应用中的状态管理性能与心智负担。',
      type: 'concept',
      domain: 'tech',
      mode: 'create',
    });
    service.saveMemory({
      title: 'React 状态管理对比二',
      content: '对比 Zustand 与 Jotai 在中大型 React 前端应用中的状态管理性能与心智负担分析。',
      type: 'concept',
      domain: 'tech',
      mode: 'create',
    });

    const log1 = service.appendDailyLog({ content: '验证每日流水写入 #test', domain: 'work' });
    const log2 = service.appendDailyLog({ content: '验证二次追加流水', domain: 'tech' });
    assert.equal(log1.relPath, log2.relPath);

    const report = service.dream({ applySafe: true });
    assert.ok(report.inboxDailyPending.length >= 1);
    assert.ok(report.brokenLinks.some((b) => b.missingTarget === '不存在的神秘系统'));
    assert.ok(report.relativeDateWarnings.some((w) => w.matchedPhrase === '昨天'));
    assert.ok(report.duplicateCandidates.length >= 1);
    assert.ok(report.safeActionsApplied.length >= 2);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MEMORY.md strictly respects <=200 lines and <=16KB hot-memory ceiling even with many notes', () => {
  const { dir, service } = createTempService();
  try {
    for (let i = 0; i < 65; i++) {
      service.saveMemory({
        title: `批量知识条目-${i}`,
        content: `这是第 ${i} 条用于验证热索引行数与字节数硬上限约束的知识内容。`,
        type: 'concept',
        domain: i % 2 === 0 ? 'tech' : 'learning',
        summary: `这是第 ${i} 条知识的一句话摘要用于检验 MEMORY.md 严格不超过 200 行和 16KB 上限`,
        mode: 'create',
      });
    }

    const memoryMd = fs.readFileSync(path.join(dir, 'vault', 'MEMORY.md'), 'utf8');
    const lines = memoryMd.split(/\r?\n/);
    assert.ok(lines.length <= 200, `Expected <= 200 lines, got ${lines.length}`);
    assert.ok(Buffer.byteLength(memoryMd, 'utf8') <= 16 * 1024, 'Expected <= 16KB');
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deleteMemory supports archive & permanent modes, and dream auto-forgets expired daily & dormant isolated notes safely', () => {
  const { dir, service } = createTempService();
  try {
    // 1. Delete permanent & archive
    const tempNote = service.saveMemory({
      title: '临时误记测试',
      content: '一条不应该保存的测试信息',
      type: 'fact',
      domain: 'work',
    });
    const archivedNote = service.saveMemory({
      title: '可归档旧记录',
      content: '这条信息改为移入归档目录',
      type: 'fact',
      domain: 'work',
    });

    const archRes = service.deleteMemory({ target: archivedNote.id, mode: 'archive', reason: 'test-archive' });
    assert.equal(archRes.action, 'archived');
    assert.ok(archRes.archivedRelPath?.startsWith('90-Archive/'));
    assert.ok(fs.existsSync(path.join(dir, 'vault', archRes.archivedRelPath!)));
    assert.ok(!fs.existsSync(path.join(dir, 'vault', archivedNote.relPath)));

    const delRes = service.deleteMemory({ target: tempNote.id, mode: 'permanent', reason: 'test-delete' });
    assert.equal(delRes.action, 'deleted');
    assert.ok(!fs.existsSync(path.join(dir, 'vault', tempNote.relPath)));

    // 2. Natural forgetting via Dream: create an old dormant isolated fact, an old pinned fact, and an old daily log
    const oldIso = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000).toISOString();
    const dormant = service.saveMemory({
      title: '百日前孤岛临时笔记',
      content: '没有任何连线且长期未访问的孤岛旧笔记',
      type: 'fact',
      domain: 'tech',
    });
    const pinnedOld = service.saveMemory({
      title: '百日前置顶核心原则',
      content: '置顶核心内容永不自动遗忘',
      type: 'fact',
      domain: 'tech',
      pinned: true,
    });
    const daily = service.appendDailyLog({ content: '陈旧流水条目', domain: 'work' });

    // Backdate updated/verified_at on disk for those 3 notes to simulate 100 days passing
    for (const rel of [dormant.relPath, pinnedOld.relPath, daily.relPath]) {
      const abs = path.join(dir, 'vault', rel);
      const raw = fs.readFileSync(abs, 'utf8');
      const aged = raw
        .replace(/^updated: .+$/m, `updated: ${oldIso}`)
        .replace(/^verified_at: .+$/m, `verified_at: ${oldIso}`);
      fs.writeFileSync(abs, aged, 'utf8');
    }
    service.ensureSynced(true);

    // Preview dream audit detects dormant + expired daily, but NOT pinnedOld
    const preview = service.dream({ applySafe: false });
    assert.ok(preview.forgetCandidates.some((c) => c.id === dormant.id && c.reason === 'dormant_low_value'));
    assert.ok(preview.forgetCandidates.some((c) => c.relPath === daily.relPath && c.reason === 'expired_daily_inbox'));
    assert.ok(!preview.forgetCandidates.some((c) => c.id === pinnedOld.id));

    // Execute dream({ applySafe: true }) -> moves forgetCandidates into 90-Archive/ non-destructively
    const applied = service.dream({ applySafe: true });
    assert.ok(applied.forgettingApplied.some((f) => f.id === dormant.id && f.newRelPath.startsWith('90-Archive/')));
    assert.ok(applied.forgettingApplied.some((f) => f.oldRelPath === daily.relPath && f.newRelPath.startsWith('90-Archive/')));
    assert.ok(fs.existsSync(path.join(dir, 'vault', pinnedOld.relPath)));
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saveMemory(mode: append) preserves & enriches summary, merges into single ## Observations, and exposes Recall-Before-Asking rules', () => {
  const { dir, service } = createTempService();
  try {
    // Append structured observation to seeded 10-Profile/about-me.md (title: 个人档案) without passing summary
    const res1 = service.saveMemory({
      title: '个人档案',
      type: 'profile',
      domain: 'profile',
      mode: 'append',
      observations: [
        {
          category: 'fact',
          text: '星海大学新加坡校区（Starlight University）研究生，专业为数据工程（MDE）',
          tags: ['education', 'starlight', 'mde'],
        },
      ],
      tags: ['education', 'starlight'],
      sourceAgent: 'antigravity',
    });
    assert.equal(res1.action, 'appended');
    assert.equal(res1.relPath, '10-Profile/about-me.md');

    // Re-appending the same observation + appending raw content with a duplicate ## Observations heading
    service.saveMemory({
      title: '个人档案',
      type: 'profile',
      domain: 'profile',
      mode: 'append',
      content: '## Observations\n- [fact] 星海大学新加坡校区（Starlight University）研究生，专业为数据工程（MDE） #education #starlight #mde\n- [location] 当前常驻滨海新区 #life',
      sourceAgent: 'antigravity',
    });

    const raw = fs.readFileSync(path.join(dir, 'vault', '10-Profile', 'about-me.md'), 'utf8');
    const obsHeadings = raw.match(/^## Observations$/gm) ?? [];
    assert.equal(obsHeadings.length, 1, `Expected exactly 1 ## Observations heading, got ${obsHeadings.length}:\n${raw}`);

    const schoolLines = raw
      .split(/\r?\n/)
      .filter((l) => l.includes('星海大学新加坡校区'));
    // Appears once in summary frontmatter and once as deduplicated observation bullet
    assert.equal(
      schoolLines.filter((l) => l.startsWith('- [fact]')).length,
      1,
      'Duplicate appended observation should be deduplicated',
    );
    assert.ok(raw.includes('- [location] 当前常驻滨海新区 #life'));

    // Summary must keep original profile summary head + enriched hooks, never clobbered by first observation line
    const readBack = service.readNotes(['10-Profile/about-me.md']).found[0]!;
    const summary = readBack.meta.summary;
    assert.ok(summary.includes('用户个人背景'), `Original summary should be preserved, got: ${summary}`);
    assert.ok(summary.includes('星海大学新加坡校区'), `Appended fact hook should appear in summary, got: ${summary}`);
    assert.ok(summary.includes('滨海新区'), `Second appended fact hook should appear in summary, got: ${summary}`);
    assert.ok(!summary.includes('#workflow'), `Summary should not be clobbered by body line 1 tags: ${summary}`);

    // MEMORY.md hot index surfaces enriched summary and Recall-Before-Asking discipline
    const memoryMd = fs.readFileSync(path.join(dir, 'vault', 'MEMORY.md'), 'utf8');
    assert.ok(memoryMd.includes('星海大学新加坡校区'));
    assert.ok(memoryMd.includes('反问前先查记忆'));

    // Managed DSH/generic instructions and Antigravity rules both include Recall-Before-Asking
    const dshBlock = buildManagedAgentInstructionsBlock(memoryMd, path.join(dir, 'vault'), 'dsh');
    assert.ok(dshBlock.includes('反问前先查记忆'));
    assert.ok(dshBlock.includes('mcp__obsidiary__memory_recall'));

    const agyRules = buildAntigravityRulesMd(path.join(dir, 'vault'));
    assert.ok(agyRules.includes('反问前先查记忆'));
    assert.ok(agyRules.includes('10-Profile/about-me'));
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Obsidian wikilink canonicalization prevents ghost nodes across scaffold, save, link, supersede, repair, and preserves privacy', () => {
  const { dir, service } = createTempService();
  const vaultPath = path.join(dir, 'vault');
  try {
    service.initVault();

    // 1. Fresh scaffolded Vault must have ZERO Obsidian ghost links (every [[...]] resolves by exact filename or path)
    const allSeedFiles: string[] = [];
    const walk = (d: string, prefix = '') => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const abs = path.join(d, entry.name);
        if (entry.isDirectory()) walk(abs, rel);
        else if (entry.name.endsWith('.md')) allSeedFiles.push(rel);
      }
    };
    walk(vaultPath);
    const seedPathsNoExt = new Set(allSeedFiles.map((p) => p.replace(/\.md$/i, '').toLowerCase()));
    const seedStemCounts = new Map<string, number>();
    for (const p of allSeedFiles) {
      const stem = path.posix.basename(p, '.md').toLowerCase();
      seedStemCounts.set(stem, (seedStemCounts.get(stem) ?? 0) + 1);
    }
    const wikilinkRegex = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
    for (const rel of allSeedFiles) {
      const raw = fs.readFileSync(path.join(vaultPath, rel), 'utf8');
      const stripped = raw.replace(/```[\s\S]*?```/g, '').replace(/`[^`\r\n]+`/g, '');
      for (const m of stripped.matchAll(wikilinkRegex)) {
        const target = (m[1] ?? '').trim().toLowerCase();
        const resolvesByPath = seedPathsNoExt.has(target);
        const resolvesByUniqueStem = seedStemCounts.get(target) === 1;
        assert.ok(
          resolvesByPath || resolvesByUniqueStem,
          `Ghost Obsidian link [[${m[1]}]] found in scaffolded file ${rel}`,
        );
      }
    }

    // 2. New multi-word English/mixed notes keep readable Obsidian-native filenames (spaces + original casing)
    const newEntity = service.saveMemory({
      title: 'DeepSeek Harness',
      content: '主力 DeepSeek Agent 运行时。',
      type: 'entity',
      domain: 'entity',
    });
    assert.equal(newEntity.relPath, '40-Entities/DeepSeek Harness.md');

    // 3. saveMemory & linkMemories canonicalize links targeting mismatched-filename notes (e.g. node-built-in-sqlite.md & index.md)
    const saved = service.saveMemory({
      title: '引擎图谱笔记',
      observations: [
        {
          category: 'arch',
          text: '基于 [[Node Built-in SQLite]] 构建 [[Obsidiary 记忆基础设施]]，并接入 [[DeepSeek Harness]]。',
        },
      ],
      relations: [
        { type: 'depends_on', target: 'Node Built-in SQLite' },
        { type: 'part_of', target: 'Obsidiary 记忆基础设施' },
        { type: 'uses', target: 'DeepSeek Harness' },
      ],
      type: 'fact',
      domain: 'tech',
    });
    const savedRaw = fs.readFileSync(path.join(vaultPath, saved.relPath), 'utf8');
    assert.ok(savedRaw.includes('[[40-Entities/node-built-in-sqlite|Node Built-in SQLite]]'));
    assert.ok(savedRaw.includes('[[30-Projects/obsidiary/index|Obsidiary 记忆基础设施]]'));
    // DeepSeek Harness.md stem matches title, so clean shortest [[DeepSeek Harness]] is emitted
    assert.ok(savedRaw.includes('[[DeepSeek Harness]]'));
    assert.ok(!savedRaw.includes('[[40-Entities/DeepSeek Harness|DeepSeek Harness]]'));

    // linkMemories add & remove work seamlessly with canonical path|alias links
    service.linkMemories({
      from: 'Node Built-in SQLite',
      to: 'Obsidiary 记忆基础设施',
      relationType: 'part_of',
      action: 'add',
    });
    const sqliteRaw = fs.readFileSync(
      path.join(vaultPath, '40-Entities', 'node-built-in-sqlite.md'),
      'utf8',
    );
    assert.ok(sqliteRaw.includes('target: "[[30-Projects/obsidiary/index|Obsidiary 记忆基础设施]]"'));
    assert.ok(sqliteRaw.includes('- part_of [[30-Projects/obsidiary/index|Obsidiary 记忆基础设施]]'));

    service.linkMemories({
      from: 'Node Built-in SQLite',
      to: 'Obsidiary 记忆基础设施',
      relationType: 'part_of',
      action: 'remove',
    });
    const sqliteAfterRemove = fs.readFileSync(
      path.join(vaultPath, '40-Entities', 'node-built-in-sqlite.md'),
      'utf8',
    );
    assert.ok(!sqliteAfterRemove.includes('Obsidiary 记忆基础设施'));

    // 4. Privacy boundary: a shared note referencing a private note's title must NOT leak the private file path
    const privPath = path.join(vaultPath, '20-Domains', 'life', 'secret-diary-file.md');
    fs.writeFileSync(
      privPath,
      '---\nid: mem_priv_secret\ntitle: 私人秘密日记\ntype: fact\ndomain: life\nvisibility: private\nstatus: active\nconfidence: high\nsummary: 私密\ntags:\n  - private\nvalid_from: 2026-12-08T00:00:00+08:00\nsource_agent: human\ncreated: 2026-12-08T00:00:00+08:00\nupdated: 2026-12-08T00:00:00+08:00\n---\n# 私人秘密日记\n\n秘密内容。\n',
      'utf8',
    );
    service.ensureSynced(false);
    const sharedMention = service.saveMemory({
      title: '公开笔记',
      content: '这里提到 [[私人秘密日记]] 但绝不能暴露路径。',
      type: 'fact',
      domain: 'tech',
    });
    const sharedRaw = fs.readFileSync(path.join(vaultPath, sharedMention.relPath), 'utf8');
    assert.ok(sharedRaw.includes('[[私人秘密日记]]'));
    assert.ok(!sharedRaw.includes('secret-diary-file'));

    // 5. repairObsidianLinks fixes legacy bare links, keeps plain human notes frontmatter-free, and is idempotent
    const legacyPlainPath = path.join(vaultPath, '20-Domains', 'tech', '手写随笔.md');
    fs.writeFileSync(
      legacyPlainPath,
      '# 手写随笔\n\n手动提到了 [[Node Built-in SQLite]] 和 [[个人档案]]。\n',
      'utf8',
    );
    const repair1 = service.repairObsidianLinks();
    assert.equal(repair1.updated, 1, `Expected only the legacy plain note to be rewritten, got: ${repair1.updatedFiles.join(', ')}`);
    assert.deepEqual(repair1.updatedFiles, ['20-Domains/tech/手写随笔.md']);
    const fixedPlain = fs.readFileSync(legacyPlainPath, 'utf8');
    assert.ok(!fixedPlain.startsWith('---'), 'Plain human note must stay frontmatter-free');
    assert.ok(fixedPlain.includes('[[40-Entities/node-built-in-sqlite|Node Built-in SQLite]]'));
    assert.ok(fixedPlain.includes('[[10-Profile/about-me|个人档案]]'));

    // Second run must be a 0-file no-op (strictly idempotent)
    const repair2 = service.repairObsidianLinks();
    assert.equal(repair2.updated, 0);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stage 22: project routing, graph filter default, linkMemories sourceAgent attribution, and force reindex access_stats cleanup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-stage22-'));
  const vaultPath = path.join(dir, 'vault');
  const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
  const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
  try {
    service.initVault({ initGit: false });

    // 1. Default graph.json excludes MEMORY.md and Welcome.md star-hub pollution
    const graphCfg = JSON.parse(
      fs.readFileSync(path.join(vaultPath, '.obsidian', 'graph.json'), 'utf8'),
    ) as { search: string; colorGroups: unknown[] };
    assert.equal(graphCfg.search, '-file:MEMORY -file:Welcome');
    assert.ok(graphCfg.colorGroups.length >= 6);

    // 2. type='project' with domain='tech' still routes under 30-Projects/ (matching MEMORY.md section)
    const proj = service.saveMemory({
      title: 'Acme Workbench',
      content: 'Local NVFP4 inference workspace.',
      type: 'project',
      domain: 'tech',
      project: 'acme-workbench',
      workspacePaths: ['D:/Projects/AcmeWorkbench'],
      sourceAgent: 'antigravity',
    });
    assert.ok(
      proj.relPath.startsWith('30-Projects/acme-workbench/'),
      `Expected project note under 30-Projects/acme-workbench/, got ${proj.relPath}`,
    );
    const projNoSlug = service.saveMemory({
      title: 'Local Engine Alpha',
      content: 'Project without explicit slug param.',
      type: 'project',
      domain: 'tech',
      sourceAgent: 'antigravity',
    });
    assert.ok(
      projNoSlug.relPath.startsWith('30-Projects/'),
      `Expected type=project + domain=tech without project slug to route under 30-Projects/, got ${projNoSlug.relPath}`,
    );

    // 3. linkMemories preserves explicit sourceAgent (e.g. dream-worker) in history.sqlite
    const techNote = service.saveMemory({
      title: 'Vulkan Device Index Pitfall',
      content: 'Discrete GPU becomes Vulkan1 in hybrid graphics mode.',
      type: 'reference',
      domain: 'tech',
      sourceAgent: 'antigravity',
    });
    service.linkMemories({
      from: techNote.id,
      to: proj.id,
      relationType: 'related',
      sourceAgent: 'dream-worker',
    });
    const revs = service.listHistoryRevisions({ relPath: techNote.relPath, limit: 5 });
    const linkRev = revs.revisions.find((r) => r.action === 'link');
    assert.ok(linkRev, 'Expected link revision in history.sqlite');
    assert.equal(linkRev.sourceAgent, 'dream-worker');

    // 4. Force reindex prunes orphaned access_stats rows for deleted notes while preserving active stats
    service.database.recordAccess([techNote.id, 'mem_deleted_orphan_xyz'], '2026-12-11T04:00:00+08:00');
    service.ensureSynced(true);
    const statsIds = (
      service.database.db.prepare('SELECT note_id FROM access_stats').all() as unknown as {
        note_id: string;
      }[]
    ).map((r) => r.note_id);
    assert.ok(statsIds.includes(techNote.id), 'Active note access stats must be preserved');
    assert.ok(!statsIds.includes('mem_deleted_orphan_xyz'), 'Orphan access_stats row must be pruned on force reindex');
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
