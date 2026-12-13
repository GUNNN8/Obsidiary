import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { resolveConfig } from '../src/config.js';
import { ObsidiaryService } from '../src/governance/service.js';
import { handleControlPlaneAction } from '../src/ui/controller.js';
import { ObsidiaryHistoryDatabase } from '../src/vault/history-db.js';

function withIsolatedConfigPath<T>(cfgPath: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.OBSIDIARY_CONFIG_PATH;
  process.env.OBSIDIARY_CONFIG_PATH = cfgPath;
  return fn().finally(() => {
    if (prev === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prev;
  });
}

test('Zero-Git default initVault records SQLite snapshots and resurrects deleted & merged notes in 1 click', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-hist-e2e-'));
  const vaultPath = path.join(dir, 'vault');
  const cfgPath = path.join(dir, 'config.json');

  await withIsolatedConfigPath(cfgPath, async () => {
    const config = resolveConfig({ vaultPath, syncDshAgentsMd: false });
    assert.equal(config.history.backend, 'sqlite');
    assert.equal(config.gitAutoSnapshot, false);

    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    const initRes = service.initVault();
    // Critical open-source safety: initVault MUST NOT create .git by default!
    assert.equal(initRes.scaffold.gitInitialized, false);
    assert.equal(fs.existsSync(path.join(vaultPath, '.git')), false);

    try {
      // 1. Create v1, update to v2, then permanently delete
      const created = service.saveMemory({
        title: '零Git云盘安全笔记',
        content: '- [fact] 初始第一版内容 REV-ALPHA-1',
        type: 'fact',
        domain: 'tech',
        mode: 'create',
      });
      service.updateMemory({
        target: created.id,
        content: '- [fact] 更新第二版内容 REV-BETA-2',
      });
      service.deleteMemory({
        target: created.id,
        mode: 'permanent',
        reason: 'accidental delete',
      });
      assert.equal(fs.existsSync(path.join(vaultPath, created.relPath)), false);

      // 2. Inspect SQLite history via Control Plane API
      const listed = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'list_history',
        { limit: 20 },
      )) as {
        stats: { revisionCount: number; compressedBytes: number };
        revisions: { id: number; action: string; relPath: string; hasBefore: boolean; hasAfter: boolean }[];
      };
      assert.ok(listed.stats.revisionCount >= 3);
      assert.ok(listed.stats.compressedBytes > 0);
      const deleteRev = listed.revisions.find((r) => r.action === 'delete' && r.relPath === created.relPath);
      assert.ok(deleteRev, 'Expected delete revision in history.sqlite');
      assert.equal(deleteRev.hasBefore, true);
      assert.equal(deleteRev.hasAfter, false);

      const updateRev = listed.revisions.find((r) => r.action === 'update' && r.relPath === created.relPath);
      assert.ok(updateRev);
      const updateDetail = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'history_detail',
        { id: updateRev.id },
      )) as { diff: string; canRestoreBefore: boolean; canRestoreAfter: boolean };
      assert.ok(updateDetail.diff.includes('REV-ALPHA-1'));
      assert.ok(updateDetail.diff.includes('REV-BETA-2'));
      assert.equal(updateDetail.canRestoreBefore, true);
      assert.equal(updateDetail.canRestoreAfter, true);

      // 3. Resurrect permanently deleted note (from delete revision's `before` snapshot)
      await handleControlPlaneAction({ service, surface: 'web-http' }, 'restore_history', {
        id: deleteRev.id,
        side: 'before',
      });
      assert.equal(fs.existsSync(path.join(vaultPath, created.relPath)), true);
      const resurrected = service.readNotes([created.relPath]);
      assert.ok(resurrected.found[0]?.body.includes('REV-BETA-2'));

      // 4. Roll back further to v1 (`before` of updateRev)
      await handleControlPlaneAction({ service, surface: 'web-http' }, 'restore_history', {
        id: updateRev.id,
        side: 'before',
      });
      const rolledBack = service.readNotes([created.relPath]);
      assert.ok(rolledBack.found[0]?.body.includes('REV-ALPHA-1'));

      // 5. Merge loser is also preserved in history.sqlite for 1-click resurrection
      const winner = service.saveMemory({
        title: '主偏好笔记',
        content: '- [preference] 喜欢深色主题',
        type: 'preference',
        domain: 'profile',
        mode: 'create',
      });
      const loser = service.saveMemory({
        title: '重复偏好笔记',
        content: '- [preference] 独有补充：夜间用暖色调',
        type: 'preference',
        domain: 'profile',
        mode: 'create',
      });
      service.mergeMemories({ winner: winner.id, loser: loser.id });
      assert.equal(fs.existsSync(path.join(vaultPath, loser.relPath)), false);

      const afterMerge = service.listHistoryRevisions({ relPath: loser.relPath });
      const loserRev = afterMerge.revisions.find((r) => r.action === 'merge_loser');
      assert.ok(loserRev && loserRev.hasBefore && !loserRev.hasAfter);
      service.restoreHistoryRevision(loserRev.id, 'before');
      assert.equal(fs.existsSync(path.join(vaultPath, loser.relPath)), true);
    } finally {
      service.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('SQLite history deduplicates identical blobs, enforces private isolation, and prunes by count/age/size', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-hist-prune-'));
  const dbPath = path.join(dir, 'history.sqlite');
  const hist = new ObsidiaryHistoryDatabase(dbPath);

  try {
    const now = Date.now();
    const oldIso = new Date(now - 120 * 24 * 60 * 60 * 1000).toISOString();
    const freshIso = new Date(now - 1000).toISOString();

    // Insert 1 expired old revision + 5 fresh revisions for same note, repeating content to verify sha256 dedup
    hist.recordRevision({
      relPath: '20-Domains/tech/sample.md',
      title: 'Sample',
      action: 'create',
      message: 'old create',
      beforeContent: null,
      afterContent: '# Sample\nversion A\n'.repeat(20),
      createdAt: oldIso,
    });
    for (let i = 1; i <= 5; i++) {
      hist.recordRevision({
        relPath: '20-Domains/tech/sample.md',
        title: 'Sample',
        action: 'update',
        message: `rev ${i}`,
        beforeContent: '# Sample\nversion A\n'.repeat(20),
        afterContent: `# Sample\nversion ${i % 2 === 0 ? 'EVEN' : 'ODD-' + i}\n`.repeat(20),
        createdAt: freshIso,
      });
    }
    // Private note revision
    const privId = hist.recordRevision({
      relPath: '20-Domains/life/secret.md',
      title: 'Secret',
      action: 'create',
      message: 'private note',
      beforeContent: null,
      afterContent: 'TOP-SECRET-CONTENT',
      visibility: 'private',
      createdAt: freshIso,
    });
    assert.ok(privId);

    // Default listing hides private revisions
    const publicList = hist.listRevisions({ includePrivate: false });
    assert.ok(!publicList.revisions.some((r) => r.id === privId));
    assert.throws(() => hist.getRevisionDetail(privId!, { includePrivate: false }));

    const withPriv = hist.listRevisions({ includePrivate: true });
    assert.ok(withPriv.revisions.some((r) => r.id === privId));

    // Verify blob deduplication: fewer blobs than total before+after slots
    const beforePrune = hist.getStats();
    assert.ok(beforePrune.blobCount < beforePrune.revisionCount * 2);
    assert.ok(beforePrune.compressedBytes < beforePrune.rawBytes);

    // Prune with maxRevisionsPerNote=3, retentionDays=90 -> drops old + trims 5 fresh down to 3 (plus keeps 1 private = 4 total)
    const pruned = hist.prune({
      maxRevisionsPerNote: 3,
      retentionDays: 90,
      maxTotalBytes: 10 * 1024 * 1024,
      nowMs: now,
    });
    assert.equal(pruned.deletedRevisions, 3);
    assert.equal(pruned.remainingRevisions, 4);
    assert.ok(pruned.deletedBlobs >= 1);
  } finally {
    hist.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite history deleteRevisions removes selected snapshots, purges orphan blobs, enforces privacy, and never touches Vault notes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-hist-del-'));
  const vaultPath = path.join(dir, 'vault');
  const cfgPath = path.join(dir, 'config.json');

  await withIsolatedConfigPath(cfgPath, async () => {
    const config = resolveConfig({ vaultPath, syncDshAgentsMd: false });
    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    service.initVault();

    try {
      const note = service.saveMemory({
        title: '快照勾选删除测试笔记',
        content: '- [fact] 初版内容 SNAP-V1',
        type: 'fact',
        domain: 'tech',
        mode: 'create',
      });
      service.updateMemory({
        target: note.id,
        content: '- [fact] 第二版内容 SNAP-V2-UNIQUE',
      });
      service.updateMemory({
        target: note.id,
        content: '- [fact] 第三版内容 SNAP-V3-CURRENT',
      });
      const priv = service.saveMemory({
        title: '私密快照保护测试',
        content: '- [fact] TOP-SECRET-DO-NOT-DELETE',
        type: 'fact',
        domain: 'life',
        visibility: 'private',
        mode: 'create',
      });

      const allBefore = service.listHistoryRevisions({ includePrivate: true, limit: 20 });
      const v1Rev = allBefore.revisions.find((r) => r.relPath === note.relPath && r.action === 'create');
      const v2Revs = allBefore.revisions.filter((r) => r.relPath === note.relPath && r.action === 'update');
      const privRev = allBefore.revisions.find((r) => r.relPath === priv.relPath);
      assert.ok(v1Rev && v2Revs.length === 2 && privRev);

      // Control Plane rejects empty or non-positive IDs
      await assert.rejects(
        () => handleControlPlaneAction({ service, surface: 'web-http' }, 'delete_history', { ids: [] }),
        /请至少选择一条/,
      );

      // Batch delete v1Rev + privRev with includePrivate: false -> deletes v1Rev, skips privRev!
      const delPublic = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'delete_history',
        { ids: [v1Rev.id, v1Rev.id, privRev.id, 999999], includePrivate: false },
      )) as {
        deletedRevisions: number;
        deletedBlobs: number;
        remainingRevisions: number;
        remainingCompressedBytes: number;
      };
      assert.equal(delPublic.deletedRevisions, 1);
      assert.equal(delPublic.remainingRevisions, allBefore.stats.revisionCount - 1);

      // Private revision must still exist, and note on disk must remain untouched
      const afterFirstDel = service.listHistoryRevisions({ includePrivate: true, limit: 20 });
      assert.ok(!afterFirstDel.revisions.some((r) => r.id === v1Rev.id));
      assert.ok(afterFirstDel.revisions.some((r) => r.id === privRev.id));
      const diskNote = service.readNotes([note.relPath]);
      assert.ok(diskNote.found[0]?.body.includes('SNAP-V3-CURRENT'));

      // Deleting the two update revisions purges their unique orphan blobs while keeping Vault note intact
      const delUpdates = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'delete_history',
        { ids: v2Revs.map((r) => r.id), includePrivate: false },
      )) as { deletedRevisions: number; deletedBlobs: number; remainingRevisions: number };
      assert.equal(delUpdates.deletedRevisions, 2);
      assert.ok(delUpdates.deletedBlobs >= 2, 'Expected orphan blobs to be purged');

      // Explicit includePrivate: true allows deleting private snapshot and purges its blob
      const delPriv = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'delete_history',
        { ids: [privRev.id], includePrivate: true },
      )) as { deletedRevisions: number; deletedBlobs: number; remainingRevisions: number };
      assert.equal(delPriv.deletedRevisions, 1);
      assert.ok(delPriv.deletedBlobs >= 1);
      assert.equal(fs.existsSync(path.join(vaultPath, note.relPath)), true);
      assert.equal(fs.existsSync(path.join(vaultPath, priv.relPath)), true);
    } finally {
      service.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('Stage 24A: SQLite history listRevisions supports offset pagination, multi-field search (with SQL wildcard escaping), and grouped action filter', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-hist-page-'));
  const vaultPath = path.join(dir, 'vault');
  const cfgPath = path.join(dir, 'config.json');

  await withIsolatedConfigPath(cfgPath, async () => {
    const config = resolveConfig({ vaultPath, syncDshAgentsMd: false });
    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    service.initVault();

    try {
      // Generate 14 distinct shared revisions + 1 private revision across actions & agents
      for (let i = 1; i <= 12; i++) {
        service.saveMemory({
          title: i === 7 ? '100% 特殊_通配符笔记' : `分页测试笔记-${String(i).padStart(2, '0')}`,
          content: `- [fact] 迭代记录 #${i}`,
          type: 'fact',
          domain: 'tech',
          mode: 'create',
          sourceAgent: i % 2 === 0 ? 'dsh' : 'antigravity',
        });
      }
      const delTarget = service.saveMemory({
        title: '待删除检索项',
        content: '- [fact] 将被永久删除',
        type: 'fact',
        domain: 'tech',
        mode: 'create',
        sourceAgent: 'claude-code',
      });
      service.deleteMemory({
        target: delTarget.id,
        mode: 'permanent',
        reason: 'cleanup-pagination-test',
        sourceAgent: 'claude-code',
      });
      service.saveMemory({
        title: '私密分页测试条目',
        content: '- [fact] PRIVATE_HIDDEN_KEYWORD',
        type: 'fact',
        domain: 'life',
        visibility: 'private',
        mode: 'create',
        sourceAgent: 'antigravity',
      });

      // 1. Page 1 & Page 2 (limit=10) cover all 14 public revisions without overlap
      const page1 = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'list_history',
        { limit: 10, offset: 0, includePrivate: false },
      )) as { totalMatched: number; revisions: { id: number; title: string }[] };
      const page2 = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'list_history',
        { limit: 10, offset: 10, includePrivate: false },
      )) as { totalMatched: number; revisions: { id: number; title: string }[] };

      assert.equal(page1.totalMatched, 14);
      assert.equal(page2.totalMatched, 14);
      assert.equal(page1.revisions.length, 10);
      assert.equal(page2.revisions.length, 4);
      const ids1 = new Set(page1.revisions.map((r) => r.id));
      for (const r of page2.revisions) {
        assert.equal(ids1.has(r.id), false, 'Page 2 must not duplicate Page 1 items');
      }

      // 2. Search by source_agent, title, and SQL LIKE special chars (% and _)
      const dshSearch = service.listHistoryRevisions({ query: 'dsh', limit: 20, includePrivate: false });
      assert.equal(dshSearch.totalMatched, 6);
      assert.ok(dshSearch.revisions.every((r) => r.sourceAgent === 'dsh'));

      const wildcardSearch = service.listHistoryRevisions({
        query: '100% 特殊_',
        limit: 20,
        includePrivate: false,
      });
      assert.equal(wildcardSearch.totalMatched, 1);
      assert.equal(wildcardSearch.revisions[0]?.title, '100% 特殊_通配符笔记');

      // Private revision must never match when includePrivate=false
      const hiddenPriv = service.listHistoryRevisions({
        query: '私密分页',
        limit: 20,
        includePrivate: false,
      });
      assert.equal(hiddenPriv.totalMatched, 0);

      // 3. Action group filtering (`delete` vs `write`)
      const delOnly = service.listHistoryRevisions({ action: 'delete', limit: 20, includePrivate: false });
      assert.equal(delOnly.totalMatched, 1);
      assert.equal(delOnly.revisions[0]?.action, 'delete');

      const writeOnly = service.listHistoryRevisions({ action: 'write', limit: 20, includePrivate: false });
      assert.equal(writeOnly.totalMatched, 13);
    } finally {
      service.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('Batch 2 H15 + H17 + #9-27: INCREMENTAL auto_vacuum on fresh & legacy DBs, zero orphan blobs on no-op, visibility upgrade privacy, and NaN limit safety', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-b2-hist-'));
  try {
    // 1. H15: Fresh ObsidiaryHistoryDatabase has PRAGMA auto_vacuum === 2 (INCREMENTAL)
    const freshPath = path.join(dir, '.obsidiary', 'history.sqlite');
    const hist = new ObsidiaryHistoryDatabase(freshPath);
    try {
      const avFresh = hist.db.prepare('PRAGMA auto_vacuum;').get() as { auto_vacuum: number };
      assert.equal(avFresh.auto_vacuum, 2, 'Fresh history DB must have auto_vacuum=2 (INCREMENTAL)');

      // 2. H17: beforeContent === afterContent skips revision AND inserts ZERO orphan blobs
      const identical = '---\ntitle: Same\nvisibility: shared\n---\n# Same\n\nUnchanged body.\n';
      const noopId = hist.recordRevision({
        noteId: 'note_noop',
        relPath: '20-Domains/tech/same.md',
        title: 'Same',
        action: 'update',
        message: 'noop edit',
        beforeContent: identical,
        afterContent: identical,
        visibility: 'shared',
      });
      assert.equal(noopId, undefined);
      const statsAfterNoop = hist.getStats();
      assert.equal(statsAfterNoop.revisionCount, 0);
      assert.equal(statsAfterNoop.blobCount, 0, 'No-op revision must not leak orphan blobs');

      // 3. H17: Visibility upgrade to private retroactively hides ALL prior revisions of that note
      const sharedV1 = '---\nid: note_priv_upgrade\ntitle: Sensitive Draft\nvisibility: shared\n---\n# Sensitive Draft\n\nv1 content\n';
      const sharedV2 = '---\nid: note_priv_upgrade\ntitle: Sensitive Draft\nvisibility: shared\n---\n# Sensitive Draft\n\nv2 content\n';
      const privateV3 = '---\nid: note_priv_upgrade\ntitle: Sensitive Draft\nvisibility: private\n---\n# Sensitive Draft\n\nv3 secret content\n';

      const rev1 = hist.recordRevision({
        noteId: 'note_priv_upgrade',
        relPath: '20-Domains/life/sensitive.md',
        title: 'Sensitive Draft',
        action: 'create',
        message: 'create shared',
        beforeContent: null,
        afterContent: sharedV1,
        visibility: 'shared',
      });
      const rev2 = hist.recordRevision({
        noteId: 'note_priv_upgrade',
        relPath: '20-Domains/life/sensitive.md',
        title: 'Sensitive Draft',
        action: 'update',
        message: 'update shared',
        beforeContent: sharedV1,
        afterContent: sharedV2,
        visibility: 'shared',
      });
      assert.ok(rev1 && rev2);
      assert.equal(hist.listRevisions({ includePrivate: false }).totalMatched, 2);

      // Even if caller forgets to pass visibility:'private', afterContent frontmatter parses as private
      const rev3 = hist.recordRevision({
        noteId: 'note_priv_upgrade',
        relPath: '20-Domains/life/sensitive.md',
        title: 'Sensitive Draft',
        action: 'update',
        message: 'upgrade to private',
        beforeContent: sharedV2,
        afterContent: privateV3,
        visibility: 'shared',
      });
      assert.ok(rev3);

      // Public listing MUST hide rev1, rev2, AND rev3; detail access without includePrivate MUST throw
      assert.equal(hist.listRevisions({ includePrivate: false }).totalMatched, 0);
      assert.equal(hist.listRevisions({ includePrivate: true }).totalMatched, 3);
      assert.throws(() => hist.getRevisionDetail(rev1, { includePrivate: false }));
      assert.throws(() => hist.getRevisionDetail(rev2, { includePrivate: false }));
      assert.throws(() => hist.getRevisionDetail(rev3, { includePrivate: false }));

      // 4. #9-27: NaN / Infinity limit & offset fall back safely instead of binding NULL
      const safePage = hist.listRevisions({
        limit: Number.NaN,
        offset: Number.POSITIVE_INFINITY,
        includePrivate: true,
      });
      assert.equal(safePage.limit, 40);
      assert.equal(safePage.offset, 0);
      assert.equal(safePage.revisions.length, 3);
    } finally {
      hist.close();
    }

    // 5. H15: Legacy existing DB with auto_vacuum=0 is migrated via one-time VACUUM to 2 (INCREMENTAL)
    const legacyPath = path.join(dir, 'legacy-history.sqlite');
    const rawDb = new DatabaseSync(legacyPath);
    try {
      rawDb.exec('PRAGMA journal_mode = WAL; CREATE TABLE dummy (id INTEGER PRIMARY KEY); INSERT INTO dummy VALUES (1);');
      const avLegacyBefore = rawDb.prepare('PRAGMA auto_vacuum;').get() as { auto_vacuum: number };
      assert.equal(avLegacyBefore.auto_vacuum, 0);
    } finally {
      rawDb.close();
    }

    const migrated = new ObsidiaryHistoryDatabase(legacyPath);
    try {
      const avLegacyAfter = migrated.db.prepare('PRAGMA auto_vacuum;').get() as { auto_vacuum: number };
      assert.equal(avLegacyAfter.auto_vacuum, 2, 'Legacy auto_vacuum=0 DB must migrate to INCREMENTAL (2)');
    } finally {
      migrated.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
