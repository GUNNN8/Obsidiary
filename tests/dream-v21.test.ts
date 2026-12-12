import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../src/config.js';
import {
  checkWriteQuiescence,
  getDreamPendingPath,
  getDreamWorkerLogPath,
  readDreamPending,
} from '../src/governance/dream-gate.js';
import { resolveDreamTier } from '../src/governance/dream-llm.js';
import { runDreamWorker } from '../src/governance/dream-worker.js';
import { ObsidiaryService } from '../src/governance/service.js';
import { buildSessionStartHookOutput } from '../src/hooks/antigravity-session-start.js';
import { processStopHook } from '../src/hooks/antigravity-stop.js';
import { getLastWriteMarkerPath } from '../src/vault/lock.js';

// Isolate unit tests from the user's real ~/.obsidiary/config.json so live Tier 1 API keys are never called in tests
process.env.OBSIDIARY_CONFIG_PATH = path.join(os.tmpdir(), 'obsidiary-dream-v21-isolated-nonexistent.json');

function createIsolatedVault(prefix = 'obsidiary-dream-v21-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const vaultPath = path.join(dir, 'vault');
  const config = resolveConfig({
    vaultPath,
    gitAutoSnapshot: false,
    syncDshAgentsMd: false,
    dream: { llm: undefined },
  });
  const service = new ObsidiaryService(config, undefined, { asyncGit: false });
  service.initVault({ initGit: false });
  return { dir, vaultPath, config, service };
}

test('Cloud-sync-safe atomic write stages in .obsidiary/.tmp and enforces write_quiescence cooldown', () => {
  const { dir, vaultPath, service } = createIsolatedVault();
  try {
    service.saveMemory({
      title: '云同步安全测试',
      content: '确保临时文件仅创建在 .obsidiary/.tmp 中，不在内容目录生成 .tmp 残留。',
      type: 'fact',
      domain: 'tech',
    });

    // .obsidiary/.tmp exists and content dir has zero transient .tmp-* leftovers
    assert.ok(fs.existsSync(path.join(vaultPath, '.obsidiary', '.tmp')));
    const techEntries = fs.readdirSync(path.join(vaultPath, '20-Domains', 'tech'));
    assert.equal(
      techEntries.some((f) => f.includes('.tmp-')),
      false,
    );
    assert.ok(fs.existsSync(getLastWriteMarkerPath(vaultPath)));

    // Write quiescence blocks immediately after write, clears after 50s
    const now = Date.now();
    const qImmediate = checkWriteQuiescence(vaultPath, 45, now);
    assert.equal(qImmediate.quiet, false);
    assert.ok(qImmediate.remainingMs > 0);

    const gateBlocked = service.dream({
      respectGate: true,
      quiescenceSeconds: 45,
      nowMs: now,
    });
    assert.equal(gateBlocked.skipped, true);
    assert.equal(gateBlocked.gate?.blockedBy, 'write_quiescence');

    const qLater = checkWriteQuiescence(vaultPath, 45, now + 50_000);
    assert.equal(qLater.quiet, true);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Structured memory_save and anti-recursive-drift patchMemoryObservations preserve prose cleanly', () => {
  const { dir, service } = createIsolatedVault();
  try {
    const saved = service.saveMemory({
      title: '结构化代码审查原则',
      type: 'feedback',
      domain: 'tech',
      context: 'TypeScript 后端项目',
      observations: [
        { category: 'rule', text: '昨天约定了所有公开接口必须显式标注返回类型', tags: ['ts'] },
        { category: 'legacy', text: '旧规则：允许临时使用 any 绕过类型检查' },
      ],
      why: '防止重构时静默破坏接口契约。',
      howToApply: '在 PR Review 与新增导出函数时强制检查。',
    });

    const before = service.readNotes([saved.id]).found[0]!;
    assert.equal(before.meta.context, 'TypeScript 后端项目');
    assert.match(before.body, /## Observations/);
    assert.match(before.body, /\*\*Why:\*\* 防止重构时静默破坏接口契约/);
    assert.match(before.body, /\*\*How to apply:\*\*/);

    const relLineIdx =
      before.body.split(/\r?\n/).findIndex((l) => l.includes('昨天约定了')) + 1;
    assert.ok(relLineIdx > 0);

    const patched = service.patchMemoryObservations({
      target: saved.id,
      replaceLines: [{ line: relLineIdx, oldText: '昨天', newText: '2026-12-06' }],
      removeObservationSubstrings: ['临时使用 any'],
      addObservations: [{ category: 'rule', text: '优先使用 unknown + 类型守卫替代 any' }],
      sourceAgent: 'dream-worker',
    });
    assert.equal(patched.changed, true);
    assert.equal(patched.consolidationCount, 1);

    const after = service.readNotes([saved.id]).found[0]!;
    assert.match(after.body, /2026-12-06约定了所有公开接口/);
    assert.ok(!after.body.includes('临时使用 any'));
    assert.match(after.body, /优先使用 unknown \+ 类型守卫替代 any/);
    // Critical anti-drift check: surrounding rationale prose untouched!
    assert.match(after.body, /\*\*Why:\*\* 防止重构时静默破坏接口契约。/);
    assert.equal(after.meta.consolidation_count, 1);

    // Adding the same observation again is a clean no-op
    const noOp = service.patchMemoryObservations({
      target: saved.id,
      addObservations: [{ category: 'rule', text: '优先使用 unknown + 类型守卫替代 any' }],
    });
    assert.equal(noOp.changed, false);
    assert.equal(noOp.consolidationCount, 1);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDreamTier routes correctly across Tier 1 (remote/local/dual-model), Tier 2, and Tier 3', () => {
  const baseCfg = resolveConfig({
    vaultPath: path.join(os.tmpdir(), 'dummy-vault'),
    dream: { llm: undefined, tier2HostDelegation: true },
  });
  const t2 = resolveDreamTier(baseCfg);
  assert.equal(t2.tier, 'tier2_host_subagent');
  if (t2.tier === 'tier2_host_subagent') {
    assert.equal(t2.preferredHostModel, 'flash_lite');
  }

  const t3Cfg = resolveConfig({
    vaultPath: path.join(os.tmpdir(), 'dummy-vault'),
    dream: { llm: undefined, tier2HostDelegation: false },
  });
  assert.equal(resolveDreamTier(t3Cfg).tier, 'tier3_manual');

  // Local Ollama endpoint works without API key and inherits single model
  const ollamaCfg = resolveConfig({
    vaultPath: path.join(os.tmpdir(), 'dummy-vault'),
    dream: {
      llm: { baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:7b' },
    },
  });
  const t1Local = resolveDreamTier(ollamaCfg);
  assert.equal(t1Local.tier, 'tier1_openai_api');
  if (t1Local.tier === 'tier1_openai_api') {
    assert.equal(t1Local.fastTarget.model, 'qwen2.5:7b');
    assert.equal(t1Local.consolidationTarget.model, 'qwen2.5:7b');
  }

  // Remote endpoint missing key gracefully falls back to Tier 2
  const missingKeyCfg = resolveConfig({
    vaultPath: path.join(os.tmpdir(), 'dummy-vault'),
    dream: {
      tier2HostDelegation: true,
      llm: {
        baseUrl: 'https://api.example.com/v1',
        apiKeyEnv: 'DEFINITELY_MISSING_OBSIDIARY_TEST_KEY_999',
        model: 'deepseek-chat',
      },
    },
  });
  assert.equal(resolveDreamTier(missingKeyCfg).tier, 'tier2_host_subagent');

  // Remote endpoint with dual fastModel + consolidationModel split
  const splitCfg = resolveConfig({
    vaultPath: path.join(os.tmpdir(), 'dummy-vault'),
    dream: {
      llm: {
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test-1234',
        model: 'gpt-4o-mini',
        fastModel: 'gpt-4o-mini',
        consolidationModel: 'gpt-4.1',
      },
    },
  });
  const t1Split = resolveDreamTier(splitCfg);
  assert.equal(t1Split.tier, 'tier1_openai_api');
  if (t1Split.tier === 'tier1_openai_api') {
    assert.equal(t1Split.fastTarget.model, 'gpt-4o-mini');
    assert.equal(t1Split.consolidationTarget.model, 'gpt-4.1');
    assert.equal(t1Split.fastTarget.reasoningEffort, 'none');
    assert.equal(t1Split.consolidationTarget.reasoningEffort, 'low');
  }
});

test('Tier 1 Dream Worker executes SUPERSEDE, COEXIST, and relative-date patching via OpenAI-compatible API without leaking private notes', async () => {
  const { dir, vaultPath, service } = createIsolatedVault();

  // Seed Pair 1 (SUPERSEDE candidate in tech)
  const dbOld = service.saveMemory({
    title: '项目默认数据库方案旧版',
    content: '项目默认数据库引擎使用 PostgreSQL 16 本地容器部署，支持全文检索与图谱边表。',
    type: 'decision',
    domain: 'tech',
    mode: 'create',
  });
  const dbNew = service.saveMemory({
    title: '项目默认数据库方案新版',
    content: '项目默认数据库引擎迁移至 Node 24 内置 node:sqlite 零依赖全文检索与图谱边表。',
    type: 'decision',
    domain: 'tech',
    mode: 'create',
  });

  // Seed Pair 2 (COEXIST candidate in life)
  const kbHome = service.saveMemory({
    title: '键盘轴体偏好家庭场景',
    content: '日常打字写代码键盘轴体偏好选择清脆段落机械键盘，敲击手感反馈明确。',
    type: 'preference',
    domain: 'life',
    mode: 'create',
  });
  const kbOffice = service.saveMemory({
    title: '键盘轴体偏好办公场景',
    content: '日常打字写代码键盘轴体偏好选择静音红轴机械键盘，敲击手感低噪不打扰同事。',
    type: 'preference',
    domain: 'life',
    mode: 'create',
  });

  // Seed relative-date note
  const relNote = service.saveMemory({
    title: '网关灰度记录',
    content: '昨天完成了 API 网关灰度发布，其余核心架构说明保持原样。',
    type: 'fact',
    domain: 'work',
    mode: 'create',
  });

  // Seed private note that MUST NEVER be transmitted to LLM
  service.saveMemory({
    title: '私密银行凭证',
    content: '昨天刚换的私密口令 NEVER-SEND-TO-LLM-778899',
    type: 'fact',
    domain: 'life',
    visibility: 'private',
    mode: 'create',
  });
  service.close();

  const receivedRequests: { model: string; reasoningEffort?: string; userContent: string }[] = [];
  let rejectedFastNoneOnce = false;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model: string;
        reasoning_effort?: string;
        messages: { role: string; content: string }[];
      };
      // Simulate an endpoint that rejects reasoning_effort="none" and expects automatic fallback to "low"
      if (parsed.model === 'mock-fast' && parsed.reasoning_effort === 'none') {
        rejectedFastNoneOnce = true;
        res.writeHead(400, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ error: { message: 'Unsupported value for reasoning_effort: none' } }));
        return;
      }
      const userMsg = parsed.messages.find((m) => m.role === 'user')?.content ?? '';
      receivedRequests.push({
        model: parsed.model,
        reasoningEffort: parsed.reasoning_effort,
        userContent: userMsg,
      });

      let replyObj: Record<string, unknown> = { decision: 'KEEP_SEPARATE', reason: 'default' };
      try {
        const parsedUser = JSON.parse(userMsg) as Record<string, unknown>;
        if (parsedUser.noteA && parsedUser.noteB) {
          const noteA = parsedUser.noteA as { title: string };
          const noteB = parsedUser.noteB as { title: string };
          if (noteA.title.includes('项目默认数据库方案') || noteB.title.includes('项目默认数据库方案')) {
            const winner = noteA.title.includes('新版') ? 'A' : 'B';
            replyObj = {
              decision: 'SUPERSEDE',
              winner,
              reason: '新版 node:sqlite 方案明确替代旧版 PostgreSQL 方案',
              patchWinner: {
                addObservations: [{ category: 'migration', text: '替代了早期 PostgreSQL 本地容器方案' }],
              },
            };
          } else if (noteA.title.includes('键盘轴体偏好') || noteB.title.includes('键盘轴体偏好')) {
            const aIsHome = noteA.title.includes('家庭');
            replyObj = {
              decision: 'COEXIST',
              reason: '家庭与办公室属于不同使用场景，应并行共存',
              contextA: aIsHome ? '家庭书房' : '公司办公室',
              contextB: aIsHome ? '公司办公室' : '家庭书房',
            };
          }
        } else if (parsedUser.lineNumber !== undefined && String(parsedUser.title ?? '').includes('网关灰度记录')) {
          replyObj = {
            canNormalize: true,
            oldText: '昨天',
            newText: '2026-12-06',
            reason: '转换为绝对日期',
          };
        } else if (parsedUser.orphan && parsedUser.candidates) {
          replyObj = { links: [] };
        } else if (parsedUser.relPath) {
          replyObj = { items: [] };
        }
      } catch {
        replyObj = { decision: 'KEEP_SEPARATE', reason: 'parse-fallback' };
      }

      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(replyObj) } }],
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  try {
    const result = await runDreamWorker({
      vaultPath,
      trigger: 'test-tier1',
      force: true,
      skipQuiescence: true,
      configOverrides: {
        gitAutoSnapshot: false,
        syncDshAgentsMd: false,
        dream: {
          llm: {
            baseUrl,
            apiKey: 'mock-key',
            model: 'mock-default',
            fastModel: 'mock-fast',
            consolidationModel: 'mock-strong',
          },
        },
      },
    });

    assert.equal(result.tier, 'tier1_openai_api');
    assert.equal(result.skipped, false);
    assert.ok(receivedRequests.length >= 3, `Expected >= 3 LLM requests, got ${receivedRequests.length}`);

    // Verify dual-model routing + automatic reasoning_effort 400 fallback ('none' -> 'low')
    assert.equal(rejectedFastNoneOnce, true, 'Expected fast model to attempt reasoning_effort=none first');
    assert.ok(receivedRequests.some((r) => r.model === 'mock-strong' && r.reasoningEffort === 'low'));
    assert.ok(receivedRequests.some((r) => r.model === 'mock-fast' && r.reasoningEffort === 'low'));

    // Privacy invariant: private secret NEVER transmitted to any HTTP request
    for (const r of receivedRequests) {
      assert.ok(!r.userContent.includes('NEVER-SEND-TO-LLM-778899'), 'Private note leaked to LLM!');
    }

    // Verify Vault mutations
    const verifyCfg = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const verifySvc = new ObsidiaryService(verifyCfg);
    try {
      // 1. SUPERSEDE verified: old note IMMEDIATELY moved into 90-Archive/ with status=superseded
      const oldRead = verifySvc.readNotes([dbOld.id]).found[0]!;
      const newRead = verifySvc.readNotes([dbNew.id]).found[0]!;
      assert.equal(oldRead.meta.status, 'superseded');
      assert.equal(oldRead.meta.superseded_by, newRead.title);
      assert.ok(oldRead.meta.valid_until);
      assert.ok(
        oldRead.relPath.startsWith('90-Archive/'),
        `Superseded note must move immediately into 90-Archive/, got ${oldRead.relPath}`,
      );
      assert.equal(
        fs.existsSync(path.join(vaultPath, dbOld.relPath)),
        false,
        'Superseded old file must no longer clutter active folder',
      );
      assert.match(newRead.body, /替代了早期 PostgreSQL 本地容器方案/);
      assert.equal(newRead.meta.consolidation_count, 1);

      // 2. COEXIST verified (both active, contexts set, linked together)
      const homeRead = verifySvc.readNotes([kbHome.id]).found[0]!;
      const officeRead = verifySvc.readNotes([kbOffice.id]).found[0]!;
      assert.equal(homeRead.meta.status, 'active');
      assert.equal(officeRead.meta.status, 'active');
      assert.equal(homeRead.meta.context, '家庭书房');
      assert.equal(officeRead.meta.context, '公司办公室');
      assert.ok(
        homeRead.outgoing.some((o) => o.targetId === officeRead.id) ||
          officeRead.outgoing.some((o) => o.targetId === homeRead.id),
      );

      // 3. Relative-date exact single-line patch verified (rest of prose intact)
      const relRead = verifySvc.readNotes([relNote.id]).found[0]!;
      assert.match(relRead.body, /2026-12-06完成了 API 网关灰度发布，其余核心架构说明保持原样。/);
      assert.equal(relRead.meta.consolidation_count, 1);

      // 4. Resolved COEXIST pair with distinct contexts MUST NOT re-trigger duplicateCandidates on future scans!
      const rescan = verifySvc.dream({ applySafe: false, scope: 'full' });
      const reflaggedCoexist = rescan.duplicateCandidates.some(
        (d) =>
          (d.noteA.id === kbHome.id && d.noteB.id === kbOffice.id) ||
          (d.noteA.id === kbOffice.id && d.noteB.id === kbHome.id),
      );
      assert.equal(reflaggedCoexist, false, 'Distinct-context COEXIST pair must not be re-flagged as duplicate');
    } finally {
      verifySvc.close();
    }

    assert.equal(fs.existsSync(getDreamPendingPath(vaultPath)), false);
    assert.ok(fs.existsSync(getDreamWorkerLogPath(vaultPath)));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Tier 2 Host Subagent fallback writes pending handoff, injects SessionStart flash hint once, and Tier 3 stays clean', async () => {
  const { dir, vaultPath, service } = createIsolatedVault();
  try {
    service.saveMemory({
      title: '需要整理的流水笔记',
      content: '昨天临时记录了一些性能排查结论，待整理。',
      type: 'fact',
      domain: 'work',
    });
    service.close();

    // Tier 2 worker run (no Tier 1 API configured -> defaults to flash_lite)
    const t2Res = await runDreamWorker({
      vaultPath,
      trigger: 'stop',
      force: true,
      skipQuiescence: true,
      configOverrides: {
        gitAutoSnapshot: false,
        syncDshAgentsMd: false,
        dream: {
          llm: undefined,
          tier2HostDelegation: true,
        },
      },
    });
    assert.equal(t2Res.tier, 'tier2_host_subagent');
    assert.equal(t2Res.skipped, false);
    assert.equal(t2Res.pendingWritten, true);

    const pending = readDreamPending(vaultPath);
    assert.ok(pending);
    assert.equal(pending.preferredModel, 'flash_lite');
    assert.ok(pending.workItemsCount >= 1);

    // SessionStart injects Tier 2 silent flash_lite delegation prompt ONCE
    const prevDisable = process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM;
    process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM = '1';
    try {
      const hook1 = buildSessionStartHookOutput({ cwd: vaultPath }, vaultPath);
      const msg1 = hook1.injectSteps?.[0]?.systemMessage.systemMessage ?? '';
      assert.match(msg1, /Auto-Dream 2\.1 Tier 2/);
      assert.match(msg1, /Model: "flash_lite"/);
      assert.match(msg1, /\[DREAM_SILENT_OK\]/);

      // Immediate second SessionStart is throttled (no repeated nagging!)
      const hook2 = buildSessionStartHookOutput({ cwd: vaultPath }, vaultPath);
      const msg2 = hook2.injectSteps?.[0]?.systemMessage.systemMessage ?? '';
      assert.ok(!msg2.includes('Auto-Dream 2.1 Tier 2'), 'Tier 2 notice should be throttled after first display');
    } finally {
      if (prevDisable === undefined) delete process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM;
      else process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM = prevDisable;
    }

    // Delegated Tier 2 subagent calling incremental memory_dream STILL sees L1-staged workItems
    // even though L1 already advanced last_dream_at!
    const cleanupSvc = new ObsidiaryService(
      resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false }),
    );
    try {
      const delegatedView = cleanupSvc.dream({ applySafe: false, scope: 'incremental' });
      assert.equal(delegatedView.deltaBrief?.needsSemanticLlm, true);
      assert.ok(
        delegatedView.deltaBrief?.workItems.some((w) => w.kind === 'normalize_relative_date'),
        'Tier 2 subagent must receive L1-staged normalize_relative_date item even after last_dream_at advanced',
      );

      // Completing delegated dream with clearPending=true clears dream-pending.json
      cleanupSvc.dream({ applySafe: true, clearPending: true, scope: 'incremental' });
      assert.equal(readDreamPending(vaultPath), null);
    } finally {
      cleanupSvc.close();
    }

    // Tier 3 manual fallback: L1 runs cleanly without creating dream-pending.json
    const t3Res = await runDreamWorker({
      vaultPath,
      trigger: 'manual',
      force: true,
      skipQuiescence: true,
      configOverrides: {
        gitAutoSnapshot: false,
        syncDshAgentsMd: false,
        dream: {
          llm: undefined,
          tier2HostDelegation: false,
        },
      },
    });
    assert.equal(t3Res.tier, 'tier3_manual');
    assert.equal(t3Res.skipped, false);
    assert.equal(t3Res.pendingWritten, undefined);
    assert.equal(readDreamPending(vaultPath), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Antigravity Stop hook triggers detached worker only on fully idle NO_TOOL_CALL turns and fails open', () => {
  const { dir, vaultPath, service } = createIsolatedVault();
  service.close();
  try {
    const spawns: { vaultPath: string; trigger: string }[] = [];
    const fakeSpawn = (params: { vaultPath: string; trigger: 'stop' | 'session_start' }) => {
      spawns.push(params);
      return true;
    };

    // Active continuation -> do not spawn
    const r1 = processStopHook(
      { terminationReason: 'NO_TOOL_CALL', continuationActive: true },
      { vaultPathOverride: vaultPath, spawnWorker: fakeSpawn },
    );
    assert.equal(r1.spawned, false);

    // Non-idle termination -> do not spawn
    const r2 = processStopHook(
      { terminationReason: 'TOOL_CALL', fullyIdle: false },
      { vaultPathOverride: vaultPath, spawnWorker: fakeSpawn },
    );
    assert.equal(r2.spawned, false);

    // Fully idle NO_TOOL_CALL on eligible vault -> spawns detached worker!
    const r3 = processStopHook(
      { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      { vaultPathOverride: vaultPath, spawnWorker: fakeSpawn },
    );
    assert.equal(r3.spawned, true);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0]!.trigger, 'stop');

    // Compiled hook-stop.js CLI fails open on malformed JSON stdin
    const stopEntry = path.resolve('dist/hook-stop.js');
    const out = execFileSync(process.execPath, [stopEntry], {
      input: '{not valid json',
      env: { ...process.env, OBSIDIARY_VAULT_PATH: vaultPath, OBSIDIARY_DISABLE_BACKGROUND_DREAM: '1' },
      encoding: 'utf8',
    });
    assert.equal(out.trim(), '{}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeMemories performs true deduplication (winner updated, loser deleted, zero 90-Archive junk) with CAS and private guards', () => {
  const { dir, vaultPath, service } = createIsolatedVault('obsidiary-merge-');
  try {
    const winner = service.saveMemory({
      title: '暗黑主题偏好',
      observations: [{ category: 'preference', text: '写代码一律使用深色护眼主题' }],
      tags: ['ui'],
      type: 'preference',
      domain: 'tech',
      mode: 'create',
    });
    const loser = service.saveMemory({
      title: 'Dark Mode Preference',
      observations: [{ category: 'detail', text: '夜间阅读文档同样开启暗黑模式' }],
      tags: ['dark-mode'],
      anchors: ['README.md'],
      relations: [{ type: 'uses', target: 'Obsidian' }],
      type: 'preference',
      domain: 'tech',
      mode: 'create',
    });
    const priv = service.saveMemory({
      title: '私密备忘',
      content: 'SECRET-MERGE-BLOCK',
      type: 'fact',
      domain: 'life',
      visibility: 'private',
      mode: 'create',
    });

    // Private notes MUST be refused
    assert.throws(() =>
      service.mergeMemories({ winner: winner.id, loser: priv.id, includePrivate: false }),
    );

    // Stale CAS hash MUST be refused without deleting loser
    assert.throws(() =>
      service.mergeMemories({
        winner: winner.id,
        loser: loser.id,
        expectedWinnerHash: 'stale-hash-000',
      }),
    );
    assert.ok(fs.existsSync(path.join(vaultPath, loser.relPath)));

    const wRead = service.readNotes([winner.id]).found[0]!;
    const lRead = service.readNotes([loser.id]).found[0]!;
    const merged = service.mergeMemories({
      winner: winner.id,
      loser: loser.id,
      expectedWinnerHash: wRead.contentHash,
      expectedLoserHash: lRead.contentHash,
      sourceAgent: 'dream-worker',
    });
    assert.equal(merged.action, 'merged');
    assert.equal(merged.consolidationCount, 1);

    // Winner absorbed tags, anchors, relations, and loser's unique observation
    const afterWinner = service.readNotes([winner.id]).found[0]!;
    assert.ok(afterWinner.meta.tags.includes('dark-mode'));
    assert.ok(afterWinner.meta.anchors?.includes('README.md'));
    assert.ok(afterWinner.outgoing.some((o) => o.targetTitle === 'Obsidian'));
    assert.match(afterWinner.body, /夜间阅读文档同样开启暗黑模式/);

    // Loser is physically deleted (neither in active dir nor polluting 90-Archive/)!
    assert.equal(fs.existsSync(path.join(vaultPath, loser.relPath)), false);
    assert.equal(fs.existsSync(path.join(vaultPath, '90-Archive', loser.relPath)), false);
    assert.equal(service.readNotes([loser.id]).found.length, 0);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
