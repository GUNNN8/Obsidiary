import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { formatLocalIsoTimestamp, resolveConfig } from '../src/config.js';
import {
  acquireDreamLock,
  getDreamLockPath,
  setMetaValue,
} from '../src/governance/dream-gate.js';
import { ObsidiaryService } from '../src/governance/service.js';
import type { EmbeddingProvider } from '../src/types.js';

let prevConfigPath: string | undefined;
before(() => {
  prevConfigPath = process.env.OBSIDIARY_CONFIG_PATH;
  process.env.OBSIDIARY_CONFIG_PATH = path.join(
    os.tmpdir(),
    'obsidiary-dream-v2-isolated-nonexistent.json',
  );
});
after(() => {
  if (prevConfigPath === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
  else process.env.OBSIDIARY_CONFIG_PATH = prevConfigPath;
});

function createTempService(): { dir: string; vaultPath: string; service: ObsidiaryService } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-dream-v2-'));
  const vaultPath = path.join(dir, 'vault');
  const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
  const service = new ObsidiaryService(config, undefined, { asyncGit: false });
  service.initVault({ initGit: false });
  return { dir, vaultPath, service };
}

test('Auto-Dream 4 gates enforce time_gate, signal_gate, scan_throttle, and lock_busy in order', () => {
  const { dir, vaultPath, service } = createTempService();
  try {
    const t0 = Date.now() + 60_000;

    // First-ever gated Dream with 8 seed notes passes all 4 gates
    const first = service.dream({
      respectGate: true,
      applySafe: true,
      minHours: 24,
      minChangedNotes: 5,
      nowMs: t0,
    });
    assert.equal(first.skipped, false);
    assert.equal(first.gate?.eligible, true);

    // 1. Time gate blocks 2 hours later
    const tPlus2h = t0 + 2 * 60 * 60 * 1000;
    const blockedTime = service.dream({
      respectGate: true,
      minHours: 24,
      nowMs: tPlus2h,
    });
    assert.equal(blockedTime.skipped, true);
    assert.equal(blockedTime.gate?.blockedBy, 'time_gate');

    // 2. Signal gate blocks 25 hours later when < 5 notes changed and < 3 daily logs
    const tPlus25h = t0 + 25 * 60 * 60 * 1000;
    const blockedSignal = service.dream({
      respectGate: true,
      minHours: 24,
      minChangedNotes: 5,
      minPendingDaily: 3,
      scanThrottleMinutes: 10,
      nowMs: tPlus25h,
    });
    assert.equal(blockedSignal.skipped, true);
    assert.equal(blockedSignal.gate?.blockedBy, 'signal_gate');

    // 3. Scan throttle blocks 2 minutes after an unsuccessful signal scan
    const blockedThrottle = service.dream({
      respectGate: true,
      minHours: 24,
      minChangedNotes: 5,
      scanThrottleMinutes: 10,
      nowMs: tPlus25h + 2 * 60 * 1000,
    });
    assert.equal(blockedThrottle.skipped, true);
    assert.equal(blockedThrottle.gate?.blockedBy, 'scan_throttle');

    // 4. After throttle window passes + 5 updated notes, live lock blocks with lock_busy
    const tPlus26h = t0 + 26 * 60 * 60 * 1000;
    const newerIso = formatLocalIsoTimestamp(new Date(tPlus25h + 30 * 60 * 1000));
    service.database.db
      .prepare('UPDATE notes SET updated = ? WHERE status = \'active\'')
      .run(newerIso);

    const lockPath = getDreamLockPath(vaultPath);
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, startedAt: tPlus26h - 5000 }),
      'utf8',
    );
    const blockedLock = service.dream({
      respectGate: true,
      minHours: 24,
      minChangedNotes: 5,
      nowMs: tPlus26h,
    });
    assert.equal(blockedLock.skipped, true);
    assert.equal(blockedLock.gate?.blockedBy, 'lock_busy');

    // 5. Dead-PID lock (fixing Claude Code stale-lock bug) is reclaimed automatically!
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 99999999, startedAt: tPlus26h - 5000 }),
      'utf8',
    );
    const reclaimed = service.dream({
      respectGate: true,
      applySafe: true,
      minHours: 24,
      minChangedNotes: 5,
      nowMs: tPlus26h,
    });
    assert.equal(reclaimed.skipped, false);
    assert.ok(reclaimed.safeActionsApplied.some((a) => a.includes('Reclaimed stale/dead-PID')));
    assert.equal(fs.existsSync(lockPath), false, 'Lock must be cleaned up after Dream finishes');
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Dream lock rollback restores previous last_dream_at watermark on failure', () => {
  const { dir, vaultPath, service } = createTempService();
  try {
    const oldWatermark = '2026-12-01T10:00:00+08:00';
    setMetaValue(service.database, 'last_dream_at', oldWatermark);

    const handle = acquireDreamLock(vaultPath, service.database);
    assert.ok(handle);
    setMetaValue(service.database, 'last_dream_at', '2026-12-07T15:00:00+08:00');
    handle.release({ rollbackWatermark: true, database: service.database });

    const row = service.database.db
      .prepare('SELECT value FROM meta_info WHERE key = ?')
      .get('last_dream_at') as { value: string } | undefined;
    assert.equal(row?.value, oldWatermark);
    assert.equal(fs.existsSync(getDreamLockPath(vaultPath)), false);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Auto-Dream O(Delta) incremental FTS5 scales fast on 400-note vault and enforces deltaBrief quota caps', () => {
  const { dir, vaultPath, service } = createTempService();
  try {
    const oldTs = '2026-11-01T10:00:00+08:00';
    // Bulk-create 380 clean historical Markdown notes on disk directly
    const techDir = path.join(vaultPath, '20-Domains', 'tech');
    for (let i = 0; i < 380; i++) {
      const filePath = path.join(techDir, `historical-topic-${i}.md`);
      fs.writeFileSync(
        filePath,
        `---
id: mem_hist_${i}
title: 历史技术专题 ${i}
type: concept
domain: tech
visibility: shared
status: active
confidence: high
summary: 第 ${i} 篇长期归档的独特模块 ${i * 17} 架构笔记
tags:
  - topic-${i % 20}
relations:
  - type: uses
    target: "[[Obsidian]]"
valid_from: ${oldTs}
source_agent: test
created: ${oldTs}
updated: ${oldTs}
verified_at: ${oldTs}
---

# 历史技术专题 ${i}

关于独立模块 alpha_${i}_service 的实现说明，无相对日期。
`,
        'utf8',
      );
    }
    service.ensureSynced(true);

    // Mark watermark at Nov 15 so the 380 historical notes are already clean
    setMetaValue(service.database, 'last_dream_at', '2026-11-15T00:00:00+08:00');

    // Add 6 new delta notes (including 2 near-duplicates + 3 relative-date notes)
    const newNow = Date.parse('2026-12-07T16:00:00+08:00');
    for (let k = 0; k < 3; k++) {
      service.saveMemory({
        title: `增量漂移笔记 ${k}`,
        content: `昨天测试了新的分布式缓存模块 cache_delta_${k}，下周再复查。`,
        type: 'fact',
        domain: 'work',
        mode: 'create',
      });
    }
    service.saveMemory({
      title: '缓存架构对比甲',
      content: '深度对比 Redis Cluster 与 Dragonfly 在高并发长连接下的内存碎片率与持久化延迟。',
      type: 'decision',
      domain: 'tech',
      mode: 'create',
    });
    service.saveMemory({
      title: '缓存架构对比乙',
      content: '深度对比 Redis Cluster 与 Dragonfly 在高并发长连接下的内存碎片率与持久化延迟评测。',
      type: 'decision',
      domain: 'tech',
      mode: 'create',
    });

    const report = service.dream({
      respectGate: true,
      applySafe: false,
      scope: 'incremental',
      maxItemsPerCategory: 2,
      nowMs: newNow,
    });

    assert.equal(report.skipped, false);
    assert.equal(report.scope, 'incremental');
    assert.ok(report.stats.totalNotes >= 390);
    // Only the recent delta notes are scanned, NOT all 380 historical notes!
    assert.ok(
      (report.deltaBrief?.dirtyNotesScanned ?? 999) <= 20,
      `Expected small dirty set, got ${report.deltaBrief?.dirtyNotesScanned}`,
    );
    // FTS5 duplicate detector still catches the near-duplicate pair cleanly
    assert.ok(report.duplicateCandidates.length >= 1, 'Expected duplicate pair caught via FTS5');
    // Hard quota cap enforces max 2 relative-date work items with overflow tracked
    const relItems = report.deltaBrief?.workItems.filter((w) => w.kind === 'normalize_relative_date') ?? [];
    assert.equal(relItems.length, 2);
    assert.ok((report.deltaBrief?.overflowCounts.relativeDates ?? 0) >= 1);
    assert.equal(report.deltaBrief?.needsSemanticLlm, true);
    // Must stay fast even on ~395 notes (generous CI wall-clock cap; incremental efficiency is enforced by dirtyNotesScanned <= 20)
    assert.ok(
      (report.durationMs ?? 9999) < 4000,
      `Expected incremental dream < 4000ms on ~395 notes, took ${report.durationMs}ms`,
    );
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch 2 (H28 & H20): dream lock nonce ownership, young unparseable lock grace window, and eligibleIds vector scoping', () => {
  const { dir, vaultPath, service } = createTempService();
  try {
    const lockPath = getDreamLockPath(vaultPath);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });

    // 1. Young (<5s) unparseable .dream.lock is treated as busy (eliminates 2-syscall open+write unlink race)
    fs.writeFileSync(lockPath, '{partial', 'utf8');
    const now = Date.now();
    const busyWhileFresh = acquireDreamLock(vaultPath, service.database, { nowMs: now });
    assert.equal(busyWhileFresh, null, 'Fresh unparseable lock (<5s) must be treated as busy');
    assert.equal(fs.existsSync(lockPath), true, 'Fresh unparseable lock must not be unlinked prematurely');

    // Aged (>5s) unparseable lock IS reclaimed cleanly
    const reclaimedAfterGrace = acquireDreamLock(vaultPath, service.database, { nowMs: now + 10_000 });
    assert.ok(reclaimedAfterGrace, 'Aged unparseable lock (>5s) must be reclaimed');
    assert.equal(reclaimedAfterGrace.staleReclaimed, true);
    assert.ok(reclaimedAfterGrace.nonce.length >= 8);

    // 2. Nonce-verified release() never unlinks a newer holder's lock file
    const lockA = reclaimedAfterGrace;
    // Simulate another holder replacing the lock after a stale takeover (different nonce)
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, nonce: 'different-holder-nonce', startedAt: now + 20_000 }),
      'utf8',
    );
    lockA.release();
    assert.equal(
      fs.existsSync(lockPath),
      true,
      'Stale lock handle release() must NOT delete a lock file whose nonce changed',
    );
    fs.unlinkSync(lockPath);

    // Normal release() with matching pid + nonce DOES delete the lock file
    const lockB = acquireDreamLock(vaultPath, service.database, { nowMs: now + 30_000 });
    assert.ok(lockB);
    lockB.release();
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3. H20: Dream L1 duplicate clustering excludes cached embeddings of private/archived notes
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-dream-h20-'));
  const vaultPath2 = path.join(dir2, 'vault');
  const fakeProvider: EmbeddingProvider = {
    id: 'fake-local:v1',
    dimensions: 4,
    isAvailable: () => true,
    async embed(texts: string[]) {
      return texts.map(() => new Float32Array([1, 0, 0, 0]));
    },
  };
  const cfg2 = resolveConfig({ vaultPath: vaultPath2, gitAutoSnapshot: false, syncDshAgentsMd: false });
  const svc2 = new ObsidiaryService(cfg2, fakeProvider, { asyncGit: false, asyncEmbeddings: false });
  try {
    svc2.initVault({ initGit: false });
    const pub = svc2.saveMemory({
      title: '公开向量对比样本',
      content: '用于验证 Dream 聚类只加载合法公开笔记的向量缓存。',
      type: 'fact',
      domain: 'tech',
      mode: 'create',
    });
    const priv = svc2.saveMemory({
      title: '私密向量隔离样本',
      content: '私密内容绝不可参与 Dream 重复聚类。',
      type: 'fact',
      domain: 'tech',
      visibility: 'private',
      mode: 'create',
    });
    // Manually plant identical cached vectors for both public and private notes to simulate stale cache rows
    const vecBytes = new Uint8Array(new Float32Array([1, 0, 0, 0]).buffer);
    const insertVec = svc2.database.db.prepare(
      'INSERT OR REPLACE INTO note_embeddings (note_id, model, dims, vector, content_hash) VALUES (?, ?, ?, ?, ?)',
    );
    insertVec.run(pub.id, fakeProvider.id, 4, vecBytes, 'h1');
    insertVec.run(priv.id, fakeProvider.id, 4, vecBytes, 'h2');

    const report = svc2.dream({ applySafe: false, scope: 'full' });
    const leakedPrivDup = report.duplicateCandidates.some(
      (d) => d.noteA.id === priv.id || d.noteB.id === priv.id,
    );
    assert.equal(leakedPrivDup, false, 'Private note cached vector must never enter Dream duplicateCandidates');
  } finally {
    svc2.close();
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});
