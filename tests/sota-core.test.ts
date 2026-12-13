import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runEvalBenchmark } from '../eval/benchmark.js';
import { resolveConfig } from '../src/config.js';
import { runDreamWorker } from '../src/governance/dream-worker.js';
import { ObsidiaryService } from '../src/governance/service.js';
import { buildPreInvocationHookOutput } from '../src/hooks/antigravity-pre-invocation.js';
import { getMentionSuggestionsForNote } from '../src/index/mentions.js';

function createTempDir(prefix: string): { dir: string; vaultPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, vaultPath: path.join(dir, 'vault') };
}

function isolateConfigEnv(dir: string): () => void {
  const prev = process.env.OBSIDIARY_CONFIG_PATH;
  process.env.OBSIDIARY_CONFIG_PATH = path.join(dir, 'config.json');
  return () => {
    if (prev === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prev;
  };
}

test('Stage 0: PreInvocation blocks single-word noise and extracts focused window for long notes', async () => {
  const { dir, vaultPath } = createTempDir('obsidiary-s0-pre-');
  const restoreConfigEnv = isolateConfigEnv(dir);
  try {
    const config = resolveConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
    });
    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    fs.mkdirSync(vaultPath, { recursive: true });

    service.saveMemory({
      title: '网关生产部署与故障排查手册',
      type: 'reference',
      domain: 'work',
      content: [
        '## 1. 发布前检查清单',
        '每次上线前需要核对镜像签名、环境变量完整性、灰度权重配置以及回滚脚本权限。'.repeat(8),
        '',
        '## 2. 常规日志排查',
        '网关统一输出 JSON 日志，通过 trace_id 串联上下游请求。'.repeat(8),
        '',
        '## 3. 灾备与熔断降级阈值',
        '- [threshold] 上游 5xx 错误率超过 8% 且持续 10 秒立即半开熔断，冷却 30 秒后放行 3% 探针',
      ].join('\n'),
    });
    service.saveMemory({
      title: 'SQLite 压缩快照库架构',
      type: 'decision',
      domain: 'tech',
      content: '- [architecture] 使用 gzip 压缩去重快照存储历史版本。',
    });
    service.close();

    // 1. Long-note positive query should extract the deep section containing "8%" rather than only top 440 chars
    const posOut = await buildPreInvocationHookOutput(
      {
        conversationId: 'conv-pos-1',
        lastUserInput: '查一下网关熔断器 5xx 错误率阈值和半开冷却时间',
      },
      vaultPath,
    );
    const posText = posOut.injectSteps?.[0]?.systemMessage.systemMessage ?? '';
    assert.ok(posText.includes('灾备与熔断降级阈值') || posText.includes('8%'), `Expected focused deep excerpt, got: ${posText}`);

    // 2. Unrelated coding question sharing only 1 word ("压缩") must be blocked cleanly (zero false injection)
    const negOut = await buildPreInvocationHookOutput(
      {
        conversationId: 'conv-neg-1',
        lastUserInput: '怎么用 ffmpeg 把一个 mov 视频无损转码压缩成 mp4 格式',
      },
      vaultPath,
    );
    assert.equal(negOut.injectSteps, undefined, 'Expected zero PreInvocation injection on unrelated question');
  } finally {
    restoreConfigEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stage 0: handlePromoteDaily patches evergreen notes without clobbering and prevents 14-day promotion loops', async () => {
  const { dir, vaultPath } = createTempDir('obsidiary-s0-daily-');
  const restoreConfigEnv = isolateConfigEnv(dir);
  let server: http.Server | undefined;
  try {
    const config = resolveConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'sqlite' },
      embedding: { provider: 'none' },
    });

    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    fs.mkdirSync(vaultPath, { recursive: true });

    const evergreen = service.saveMemory({
      title: '代码评审习惯',
      type: 'preference',
      domain: 'work',
      content: '- [preference] 人工手写的原有核心条目，绝不可被每日流水晋升覆盖丢失。',
    });
    service.appendDailyLog({
      content: '今天确定了一项新代码评审习惯：所有 PR 必须附带单测结果截图。',
      domain: 'work',
    });
    service.close();

    let llmCallCount = 0;
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        llmCallCount++;
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: { role: string; content: string }[];
        };
        const userMsg = parsed.messages.find((m) => m.role === 'user')?.content ?? '';
        let reply: Record<string, unknown> = { items: [] };
        if (userMsg.includes('00-Inbox/daily/')) {
          reply = {
            items: [
              {
                title: '代码评审习惯',
                type: 'preference',
                domain: 'work',
                summary: '代码评审新规',
                observations: [{ category: 'preference', text: 'PR 必须附带单测结果截图' }],
                tags: ['pr-review'],
              },
            ],
          };
        }
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
      });
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    const dreamOverrides = {
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      embedding: { provider: 'none' as const },
      dream: {
        llm: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: 'mock-key',
          model: 'mock-fast',
          fastReasoningEffort: 'omit' as const,
          consolidationReasoningEffort: 'omit' as const,
        },
      },
    };

    const run1 = await runDreamWorker({
      vaultPath,
      trigger: 'test-1',
      force: true,
      skipQuiescence: true,
      configOverrides: dreamOverrides,
    });
    const prom1 = run1.l2Actions.find((a) => a.kind === 'promote_daily');
    assert.ok(prom1 && prom1.outcome === 'applied', `Expected promote_daily applied, got ${JSON.stringify(prom1)}`);
    assert.match(prom1.detail, /patched/);

    // Verify original prose is preserved AND new observation appended
    const checkSvc = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    try {
      const note = checkSvc.readNotes([evergreen.id]).found[0]!;
      assert.match(note.body, /人工手写的原有核心条目/);
      assert.match(note.body, /PR 必须附带单测结果截图/);

      // Gate & dream report must now skip the already-promoted unchanged daily log!
      const gate = checkSvc.checkDreamGate({ minHours: 0, scanThrottleMinutes: 0, minChangedNotes: 99, minPendingDaily: 1 });
      assert.equal(gate.pendingDailyCount, 0, 'Already-promoted daily log should not re-trigger signal gate');
      const report2 = checkSvc.dream({ applySafe: false, scope: 'full' });
      assert.equal(report2.inboxDailyPending.length, 0);

      // Appending a new line changes content_hash -> daily becomes pending again
      checkSvc.appendDailyLog({ content: '新增第二条流水：接口限流统一采用令牌桶。', domain: 'work' });
      const gateAfterAppend = checkSvc.checkDreamGate({ minHours: 0, scanThrottleMinutes: 0, minChangedNotes: 99, minPendingDaily: 1 });
      assert.equal(gateAfterAppend.pendingDailyCount, 1);
    } finally {
      checkSvc.close();
    }
    assert.equal(llmCallCount, 1);
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    restoreConfigEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stage 2: isolated entity_mentions stays bi-directionally consistent without polluting edges, orphan forgetting, or brokenLinks', () => {
  const { dir, vaultPath } = createTempDir('obsidiary-s2-mentions-');
  const restoreConfigEnv = isolateConfigEnv(dir);
  try {
    const config = resolveConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
    });
    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    fs.mkdirSync(vaultPath, { recursive: true });

    // 1. Create ordinary note FIRST (mentions GraphitiEngine in prose) and a note that only mentions it in code/path
    const proseNote = service.saveMemory({
      title: '记忆引擎技术选型记录',
      type: 'fact',
      domain: 'tech',
      content: '今天研究了 GraphitiEngine 的双时态思路，准备借鉴它的失效模型。',
    });
    const codeOnlyNote = service.saveMemory({
      title: '临时路径与代码片段',
      type: 'fact',
      domain: 'tech',
      content: '路径 D:/Projects/GraphitiEngine/config.yml 以及代码块 ```ts\nconst x = GraphitiEngine;\n``` 不应算作隐式提及。',
    });

    // 2. Create entity AFTER ordinary notes -> incremental sync MUST reverse-populate entity_mentions!
    const entity = service.saveMemory({
      title: 'GraphitiEngine',
      type: 'entity',
      domain: 'entity',
      content: '双时态知识图谱引擎参考实现。',
    });

    const incMentions = getMentionSuggestionsForNote(service.database.db, proseNote.id);
    assert.equal(incMentions.length, 1);
    assert.equal(incMentions[0]!.id, entity.id);

    const codeMentions = getMentionSuggestionsForNote(service.database.db, codeOnlyNote.id);
    assert.equal(codeMentions.length, 0, 'Code blocks and filesystem paths must NOT create entity_mentions');

    // Verify edges table is completely untouched & Dream still sees proseNote as an orphan while suggesting GraphitiEngine!
    const edgeCount = (
      service.database.db.prepare('SELECT COUNT(*) AS cnt FROM edges').get() as { cnt: number }
    ).cnt;
    assert.equal(edgeCount, 0, 'entity_mentions must never pollute edges table');

    const dreamReport = service.dream({ applySafe: false, scope: 'full' });
    const orphan = dreamReport.orphanNotes.find((o) => o.id === proseNote.id);
    assert.ok(orphan, 'Note with only implicit mentions must still be detected as orphan');
    assert.equal(orphan.suggestedLinks[0]?.id, entity.id, 'Mentioned entity should be top-1 orphan suggestion');

    // Verify incremental state matches full rebuild 100%
    service.ensureSynced(true);
    const fullMentions = getMentionSuggestionsForNote(service.database.db, proseNote.id);
    assert.deepEqual(fullMentions, incMentions);

    // 3. Delete entity -> entity_mentions cleaned cleanly, ZERO phantom brokenLinks!
    service.deleteMemory({ target: entity.id, mode: 'permanent' });
    assert.equal(getMentionSuggestionsForNote(service.database.db, proseNote.id).length, 0);
    const afterDeleteDream = service.dream({ applySafe: false, scope: 'full' });
    assert.equal(afterDeleteDream.brokenLinks.length, 0, 'Deleting entity must produce zero phantom brokenLinks');

    // 4. Parenthetical entity abbreviation alias (e.g., DeepSeek Harness -> （dsh）) matches notes using "DSH"
    // while generic stopwords like (api) / (cli) must NOT trigger false matches!
    const dshNote = service.saveMemory({
      title: 'Windows ACL 沙箱踩坑',
      type: 'reference',
      domain: 'tech',
      content: '在 DSH workspace-write 沙箱下 Python tempfile 0o700 会触发 WinError 5。',
    });
    const genericApiNote = service.saveMemory({
      title: '通用接口说明',
      type: 'fact',
      domain: 'tech',
      content: '服务通过标准 api 与 cli 提供调用能力。',
    });
    const dshEntity = service.saveMemory({
      title: 'DeepSeek Harness',
      type: 'entity',
      domain: 'entity',
      summary: '主力 DeepSeek Agent 运行时（dsh），提供标准 (api) 和 (cli) 接口',
      content: '通过 cordis.patch.yml 挂载全局 MCP。',
    });

    const dshMentionsInc = getMentionSuggestionsForNote(service.database.db, dshNote.id);
    assert.equal(dshMentionsInc.length, 1, 'Reverse sync must catch parenthetical alias DSH');
    assert.equal(dshMentionsInc[0]!.id, dshEntity.id);
    assert.equal(
      getMentionSuggestionsForNote(service.database.db, genericApiNote.id).length,
      0,
      'Generic stopwords like (api)/(cli) must NOT become entity aliases',
    );
    service.ensureSynced(true);
    const dshMentionsFull = getMentionSuggestionsForNote(service.database.db, dshNote.id);
    assert.deepEqual(dshMentionsFull, dshMentionsInc);

    service.close();
  } finally {
    restoreConfigEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stage 1: offline Eval benchmark passes all hard guardrails (0 privacy leaks, 100% bi-temporal, <=10% PreInvocation FPR)', async () => {
  const { dir } = createTempDir('obsidiary-s1-eval-cfg-');
  const restoreConfigEnv = isolateConfigEnv(dir);
  try {
    const report = await runEvalBenchmark({ liveEmbedding: false, scaleNoise: 30 });
    assert.equal(report.privacyLeakCount, 0);
    assert.equal(report.draftIsolationPass, true);
    assert.equal(report.longNoteWindowHit, true);
    assert.equal(report.biTemporalAccuracy, 1);
    assert.ok(report.lexicalRecallAt3 >= 0.9, `Expected lexicalRecallAt3 >= 0.9, got ${report.lexicalRecallAt3}`);
    assert.ok(report.pprMultiHopRecallAt5 >= 0.9, `Expected pprMultiHopRecallAt5 >= 0.9, got ${report.pprMultiHopRecallAt5}`);
    assert.ok(report.preRecallPositiveRate >= 0.9, `Expected preRecallPositiveRate >= 0.9, got ${report.preRecallPositiveRate}`);
    assert.ok(report.preRecallNegativeFpr <= 0.1, `Expected preRecallNegativeFpr <= 0.1, got ${report.preRecallNegativeFpr}`);
  } finally {
    restoreConfigEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
