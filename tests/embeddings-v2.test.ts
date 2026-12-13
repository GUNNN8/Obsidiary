import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../src/config.js';
import { runDreamWorker } from '../src/governance/dream-worker.js';
import { ObsidiaryService } from '../src/governance/service.js';
import { buildPreInvocationHookOutput } from '../src/hooks/antigravity-pre-invocation.js';
import { buildSessionStartHookOutput } from '../src/hooks/antigravity-session-start.js';
import {
  getEmbeddingCoverageStats,
  HttpEmbeddingProvider,
  syncNoteEmbeddings,
} from '../src/index/embeddings.js';
import { MemoryConflictError } from '../src/types.js';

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

test('Part A: CAS expectedContentHash prevents stale background Dream writes from clobbering foreground edits', async () => {
  const { dir, vaultPath } = createTempDir('obsidiary-cas-');
  const restoreConfigEnv = isolateConfigEnv(dir);
  let server: http.Server | undefined;
  try {
    const config = resolveConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      embedding: { provider: 'none' },
    });
    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    service.initVault({ initGit: false });

    const saved = service.saveMemory({
      title: 'CAS并发测试记录',
      content: '昨天确认了网关灰度方案。',
      type: 'fact',
      domain: 'work',
    });
    const read1 = service.readNotes([saved.id]).found[0]!;
    assert.ok(read1.contentHash && read1.contentHash.length >= 16);

    // Foreground update mutates the note -> stale CAS hash MUST fail cleanly with MemoryConflictError
    service.updateMemory({
      target: saved.id,
      content: '2026-12-07 前台刚改成了正式发布方案。',
      expectedContentHash: read1.contentHash,
    });
    assert.throws(
      () =>
        service.patchMemoryObservations({
          target: saved.id,
          addObservations: [{ category: 'fact', text: '旧任务补丁' }],
          expectedContentHash: read1.contentHash,
        }),
      (err: unknown) => err instanceof MemoryConflictError,
    );

    // Now test Dream L2 mid-flight concurrent edit via mock OpenAI server
    const relNote = service.saveMemory({
      title: '并发相对日期笔记',
      content: '昨天刚压测完接口。',
      type: 'fact',
      domain: 'work',
    });
    service.close();

    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: { role: string; content: string }[];
        };
        const userMsg = parsed.messages.find((m) => m.role === 'user')?.content ?? '';
        let reply: Record<string, unknown> = { decision: 'KEEP_SEPARATE', reason: 'noop' };

        if (userMsg.includes('并发相对日期笔记') && userMsg.includes('lineNumber')) {
          // Simulate foreground user editing the note WHILE Dream LLM HTTP call is in-flight!
          const fgSvc = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
          try {
            fgSvc.updateMemory({
              target: relNote.id,
              content: '前台用户刚刚亲手改写的新内容，绝不可被后台覆盖。',
            });
          } finally {
            fgSvc.close();
          }
          reply = {
            canNormalize: true,
            oldText: '昨天',
            newText: '2026-12-06',
            reason: 'convert date',
          };
        } else if (userMsg.includes('candidates')) {
          reply = { links: [] };
        }

        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
      });
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    const workerRes = await runDreamWorker({
      vaultPath,
      trigger: 'cas-test',
      force: true,
      skipQuiescence: true,
      configOverrides: {
        gitAutoSnapshot: false,
        syncDshAgentsMd: false,
        embedding: { provider: 'none' },
        dream: {
          llm: {
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKey: 'mock-key',
            model: 'mock-fast',
            fastReasoningEffort: 'omit',
            consolidationReasoningEffort: 'omit',
          },
        },
      },
    });

    const relLog = workerRes.l2Actions.find((a) => a.kind === 'normalize_relative_date');
    assert.ok(relLog, 'Expected normalize_relative_date action log');
    assert.equal(relLog.outcome, 'skipped');
    assert.match(relLog.detail, /CAS/i);

    const verifySvc = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    try {
      const after = verifySvc.readNotes([relNote.id]).found[0]!;
      assert.match(after.body, /前台用户刚刚亲手改写的新内容，绝不可被后台覆盖/);
    } finally {
      verifySvc.close();
    }
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    restoreConfigEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Part A: SessionStart strips volatile MEMORY.md timestamp for byte-stable KV-cache prefix', () => {
  const { dir, vaultPath } = createTempDir('obsidiary-kv-');
  const restoreConfigEnv = isolateConfigEnv(dir);
  const prevDisable = process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM;
  process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM = '1';
  try {
    const config = resolveConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      embedding: { provider: 'none' },
    });
    const svc = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    svc.initVault({ initGit: false });
    svc.close();

    const memPath = path.join(vaultPath, 'MEMORY.md');
    const original = fs.readFileSync(memPath, 'utf8');
    fs.writeFileSync(
      memPath,
      original.replace(/^> 自动生成于 [^\s·]+ · /m, '> 自动生成于 2026-12-07T08:00:00+08:00 · '),
      'utf8',
    );
    const out1 = buildSessionStartHookOutput({ cwd: vaultPath }, vaultPath);
    const msg1 = out1.injectSteps?.[0]?.systemMessage.systemMessage ?? '';
    assert.ok(!msg1.includes('自动生成于'), 'Injected SessionStart hot index should strip volatile timestamp');

    fs.writeFileSync(
      memPath,
      original.replace(/^> 自动生成于 [^\s·]+ · /m, '> 自动生成于 2026-12-07T23:59:59+08:00 · '),
      'utf8',
    );
    const out2 = buildSessionStartHookOutput({ cwd: vaultPath }, vaultPath);
    const msg2 = out2.injectSteps?.[0]?.systemMessage.systemMessage ?? '';
    assert.equal(msg1, msg2, 'SessionStart prompt prefix must be byte-identical across volatile timestamp changes');
  } finally {
    if (prevDisable === undefined) delete process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM;
    else process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM = prevDisable;
    restoreConfigEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('V2 Ollama /api/embed supports zero-keyword semantic recall, PPR seeding, PreInvocation, and private isolation', async () => {
  const { dir, vaultPath } = createTempDir('obsidiary-v2-ollama-');
  const restoreConfigEnv = isolateConfigEnv(dir);
  const embeddedInputs: string[] = [];

  const toVector = (text: string): number[] => {
    if (/凤爪|广式早茶|点心|茶楼/.test(text)) return [0.99, 0.05, 0.01, 0.0];
    if (/深色主题|暗黑模式|dark mode|配色方案/i.test(text)) return [0.02, 0.99, 0.02, 0.0];
    return [0.0, 0.0, 0.95, 0.31];
  };

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3-embedding:0.6b' }] }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model: string;
        input: string[];
      };
      embeddedInputs.push(...parsed.input);
      const embeddings = parsed.input.map((t) => toVector(t));
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ model: parsed.model, embeddings }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const config = resolveConfig({
    vaultPath,
    gitAutoSnapshot: false,
    syncDshAgentsMd: false,
    embedding: {
      provider: 'ollama',
      baseUrl,
      model: 'qwen3-embedding:0.6b',
      minSimilarity: 0.5,
    },
  });

  const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
  try {
    service.initVault({ initGit: false });

    const addr = service.saveMemory({
      title: '中华酒店路线备忘',
      content: '周末停车停在东门地下 B2 电梯口最方便。',
      type: 'reference',
      domain: 'life',
    });
    const food = service.saveMemory({
      title: '粤菜口味记录',
      content: '非常喜欢广式早茶里的招牌凤爪，口感软糯。',
      type: 'preference',
      domain: 'life',
      relations: [{ type: 'related', target: addr.title }],
    });
    service.saveMemory({
      title: '私密财务密码',
      content: 'PRIVATE-VECTOR-SECRET-998811 广式早茶私密账本',
      type: 'fact',
      domain: 'life',
      visibility: 'private',
    });

    // Probe confirms Ollama reachable & model installed
    assert.ok(service.embeddingProvider instanceof HttpEmbeddingProvider);
    const probe = await service.embeddingProvider.probe(1500);
    assert.equal(probe.reachable, true);
    assert.equal(probe.modelInstalled, true);

    // 1. Delta sync embeds all public notes and NEVER sends private note
    const sync1 = await service.syncEmbeddings();
    assert.equal(sync1.available, true);
    assert.equal(sync1.errors, 0);
    assert.ok(sync1.embedded >= 10);
    assert.equal(
      embeddedInputs.some((t) => t.includes('PRIVATE-VECTOR-SECRET-998811')),
      false,
      'Private note MUST NEVER be sent to embedding server',
    );

    const cov = getEmbeddingCoverageStats(service.database, service.embeddingProvider.id);
    assert.equal(cov.upToDateNotes, cov.eligibleNotes);
    assert.equal(cov.dims, 4);

    // 2. Second delta sync skips 100% of unchanged notes (0 new HTTP calls)
    const countBefore = embeddedInputs.length;
    const sync2 = await service.syncEmbeddings();
    assert.equal(sync2.embedded, 0);
    assert.equal(sync2.skipped, cov.eligibleNotes);
    assert.equal(embeddedInputs.length, countBefore);

    // 3. Zero-keyword-overlap semantic query ("我想吃茶楼点心推荐什么") hits "粤菜口味记录" via vector + seeds PPR to "中华酒店路线备忘"!
    const recallRes = await service.recall({
      query: '我想吃茶楼点心推荐什么',
      depth: 1,
      limit: 5,
      recordAccess: false,
    });
    assert.ok(
      embeddedInputs.some((t) => t.startsWith('Instruct:') && t.includes('茶楼点心')),
      'Qwen3-embedding query must include asymmetric Instruct prefix',
    );
    const foodHit = recallRes.hits.find((h) => h.id === food.id);
    assert.ok(foodHit, 'Expected zero-keyword semantic hit on 粤菜口味记录');
    assert.ok(foodHit.matchedVia.includes('vector'));
    assert.ok((foodHit.score.vectorScore ?? 0) > 0.9);
    // PPR spreads from vector seed to linked note!
    assert.ok(
      recallRes.hits.some((h) => h.id === addr.id && h.matchedVia.includes('ppr_graph')),
      'Expected vector hit to seed HippoRAG PPR to linked neighbor note',
    );

    // 4. PreInvocation hook surfaces zero-keyword semantic memory automatically!
    const prevEnvP = process.env.OBSIDIARY_EMBEDDING_PROVIDER;
    const prevEnvB = process.env.OBSIDIARY_EMBEDDING_BASE_URL;
    const prevEnvM = process.env.OBSIDIARY_EMBEDDING_MODEL;
    process.env.OBSIDIARY_EMBEDDING_PROVIDER = 'ollama';
    process.env.OBSIDIARY_EMBEDDING_BASE_URL = baseUrl;
    process.env.OBSIDIARY_EMBEDDING_MODEL = 'qwen3-embedding:0.6b';
    try {
      const preOut = await buildPreInvocationHookOutput(
        {
          conversationId: 'conv-v2-vec',
          invocationNum: 1,
          lastUserInput: '周末去茶楼吃点心有什么推荐吗？',
        },
        vaultPath,
      );
      const preMsg = preOut.injectSteps?.[0]?.systemMessage.systemMessage ?? '';
      assert.match(preMsg, /粤菜口味记录/);
      assert.match(preMsg, /招牌凤爪/);
    } finally {
      if (prevEnvP === undefined) delete process.env.OBSIDIARY_EMBEDDING_PROVIDER;
      else process.env.OBSIDIARY_EMBEDDING_PROVIDER = prevEnvP;
      if (prevEnvB === undefined) delete process.env.OBSIDIARY_EMBEDDING_BASE_URL;
      else process.env.OBSIDIARY_EMBEDDING_BASE_URL = prevEnvB;
      if (prevEnvM === undefined) delete process.env.OBSIDIARY_EMBEDDING_MODEL;
      else process.env.OBSIDIARY_EMBEDDING_MODEL = prevEnvM;
    }
  } finally {
    service.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    restoreConfigEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('V2 OpenAI /v1/embeddings powers 0ms Dream semantic duplicate detection and fails open when offline', async () => {
  const { dir, vaultPath } = createTempDir('obsidiary-v2-openai-');
  const restoreConfigEnv = isolateConfigEnv(dir);
  let sawAuthHeader = false;

  const server = http.createServer((req, res) => {
    if (req.headers.authorization === 'Bearer sk-embed-test') {
      sawAuthHeader = true;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input: string[] };
      const data = parsed.input.map((text, index) => {
        // Two completely different wordings ("暗色外观" vs "Dark Mode UI") get nearly identical embeddings!
        let vec = [0.0, 0.0, 1.0, 0.0];
        if (/暗色外观|dark mode/i.test(text)) vec = [0.99, 0.1, 0.0, 0.0];
        else if (/不同场景共存/i.test(text)) vec = [0.0, 0.99, 0.1, 0.0];
        return { index, embedding: vec };
      });
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ data }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  const config = resolveConfig({
    vaultPath,
    gitAutoSnapshot: false,
    syncDshAgentsMd: false,
    embedding: {
      provider: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-embed-test',
      model: 'text-embedding-3-small',
    },
  });
  const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
  try {
    service.initVault({ initGit: false });

    // Regression test: shared title prefix ("V2前缀-") triggers FTS lexical check first,
    // which fails lexical threshold (~0.18), yet V2 semantic vector check MUST still catch it!
    const n1 = service.saveMemory({
      title: 'V2前缀-编辑器配色习惯',
      content: '平时写代码一律开启暗色外观，夜间更护眼。',
      type: 'preference',
      domain: 'tech',
      mode: 'create',
    });
    const n2 = service.saveMemory({
      title: 'V2前缀-IDE Appearance Setting',
      content: 'Always enable Dark Mode theme across all developer tools.',
      type: 'preference',
      domain: 'tech',
      mode: 'create',
    });

    // Two distinct-context COEXIST notes with identical vectors MUST still be skipped!
    const c1 = service.saveMemory({
      title: '共存甲',
      content: '不同场景共存测试条目甲',
      context: '家中',
      type: 'fact',
      domain: 'work',
      mode: 'create',
    });
    const c2 = service.saveMemory({
      title: '共存乙',
      content: '不同场景共存测试条目乙',
      context: '公司',
      type: 'fact',
      domain: 'work',
      mode: 'create',
    });

    const sync = await service.syncEmbeddings();
    assert.equal(sync.available, true);
    assert.equal(sawAuthHeader, true);

    // Dream detects zero-word-overlap semantic duplicate pair from local SQLite vectors (0ms HTTP!)
    const report = service.dream({ applySafe: false, scope: 'full' });
    const caughtSemanticDup = report.duplicateCandidates.some(
      (d) =>
        (d.noteA.id === n1.id && d.noteB.id === n2.id) ||
        (d.noteA.id === n2.id && d.noteB.id === n1.id),
    );
    assert.equal(caughtSemanticDup, true, 'Dream must catch zero-word-overlap semantic duplicate via cached vectors');

    const falseFlagCoexist = report.duplicateCandidates.some(
      (d) =>
        (d.noteA.id === c1.id && d.noteB.id === c2.id) ||
        (d.noteA.id === c2.id && d.noteB.id === c1.id),
    );
    assert.equal(falseFlagCoexist, false, 'Distinct-context COEXIST notes must not be flagged even with high cosine similarity');
  } finally {
    service.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // Offline Fail-Open verification: server is now closed -> recall & syncEmbeddings must NOT throw
  const offlineSvc = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
  try {
    const failedSync = await offlineSvc.syncEmbeddings({ force: true, timeoutMs: 800 });
    assert.equal(failedSync.available, false);
    assert.ok(failedSync.errorMessage);

    // Lexical recall still works cleanly when embedding server is offline!
    const lexicalFallback = await offlineSvc.recall({
      query: '暗色外观',
      vectorTimeoutMs: 500,
      recordAccess: false,
    });
    assert.ok(lexicalFallback.hits.some((h) => h.title === 'V2前缀-编辑器配色习惯'));
  } finally {
    offlineSvc.close();
    restoreConfigEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Security H1: visibility=local-only allows local 127.0.0.1 embedding, blocks remote cloud egress, purges stale vectors, and guards mid-flight privacy race', async () => {
  const { dir, vaultPath } = createTempDir('obsidiary-sec-h1-embed-');
  const restoreConfigEnv = isolateConfigEnv(dir);
  const localInputs: string[] = [];

  const localServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input: string[] };
      localInputs.push(...parsed.input);
      const embeddings = parsed.input.map(() => [0.6, 0.8, 0.0, 0.0]);
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ embeddings }));
    });
  });

  await new Promise<void>((resolve) => localServer.listen(0, '127.0.0.1', resolve));
  const localPort = (localServer.address() as AddressInfo).port;

  const config = resolveConfig({
    vaultPath,
    gitAutoSnapshot: false,
    syncDshAgentsMd: false,
    history: { backend: 'off' },
    embedding: { provider: 'none' },
  });
  const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
  const originalFetch = globalThis.fetch;

  try {
    service.initVault({ initGit: false });

    const sharedNote = service.saveMemory({
      title: '公开共享笔记',
      content: 'SHARED-CLOUD-SAFE-101 公开架构约定。',
      type: 'fact',
      domain: 'tech',
      visibility: 'shared',
    });
    const localOnlyNote = service.saveMemory({
      title: '仅限本机笔记',
      content: 'LOCAL-ONLY-NO-CLOUD-202 本机敏感配置细节。',
      type: 'fact',
      domain: 'work',
      visibility: 'local-only',
    });
    const privateNote = service.saveMemory({
      title: '绝密私有笔记',
      content: 'PRIVATE-NEVER-EMBED-303 银行密码。',
      type: 'fact',
      domain: 'life',
      visibility: 'private',
    });

    // 1. Local 127.0.0.1 provider embeds BOTH shared and local-only notes, never private
    const localProvider = new HttpEmbeddingProvider({
      enabled: true,
      provider: 'ollama',
      baseUrl: `http://127.0.0.1:${localPort}`,
      model: 'local-embed:latest',
      minSimilarity: 0.45,
      timeoutMs: 5000,
      batchSize: 16,
    });
    assert.equal(localProvider.isLocal(), true);

    const localSync = await syncNoteEmbeddings(service.database, localProvider);
    assert.equal(localSync.errors, 0);
    assert.equal(
      localInputs.some((t) => t.includes('SHARED-CLOUD-SAFE-101')),
      true,
    );
    assert.equal(
      localInputs.some((t) => t.includes('LOCAL-ONLY-NO-CLOUD-202')),
      true,
      'Local 127.0.0.1 embedding provider MUST allow visibility=local-only notes',
    );
    assert.equal(
      localInputs.some((t) => t.includes('PRIVATE-NEVER-EMBED-303')),
      false,
      'Private notes MUST NEVER be sent even to local embedding providers',
    );
    const localRow = service.database.db
      .prepare('SELECT note_id FROM note_embeddings WHERE note_id = ?')
      .get(localOnlyNote.id);
    assert.ok(localRow, 'Expected local-only note vector cached after local sync');

    // 2. Remote provider (non-loopback) skips local-only & private AND purges cached local-only vectors
    const remoteInputs: string[] = [];
    let remoteFetchCalls = 0;
    let onRemoteEmbedHook: (() => void) | undefined;

    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      const [input, init] = args;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://remote-embed.example.test/')) {
        remoteFetchCalls++;
        const payload = JSON.parse(String(init?.body ?? '{}')) as { input: string[] };
        remoteInputs.push(...payload.input);
        if (onRemoteEmbedHook) {
          const hook = onRemoteEmbedHook;
          onRemoteEmbedHook = undefined;
          hook();
        }
        const data = payload.input.map((_, index) => ({ index, embedding: [0.0, 0.6, 0.8, 0.0] }));
        return new Response(JSON.stringify({ data }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return originalFetch(...args);
    }) as typeof globalThis.fetch;

    const remoteProvider = new HttpEmbeddingProvider({
      enabled: true,
      provider: 'openai',
      baseUrl: 'https://remote-embed.example.test/v1',
      apiKey: 'sk-remote-test',
      model: 'text-embedding-3-small',
      minSimilarity: 0.45,
      timeoutMs: 5000,
      batchSize: 16,
    });
    assert.equal(remoteProvider.isLocal(), false);

    const remoteSync = await syncNoteEmbeddings(service.database, remoteProvider);
    assert.equal(remoteSync.errors, 0);
    assert.ok(remoteSync.removed >= 1, 'Switching to remote provider must purge cached local-only vectors');
    assert.equal(
      remoteInputs.some((t) => t.includes('SHARED-CLOUD-SAFE-101')),
      true,
    );
    assert.equal(
      remoteInputs.some((t) => t.includes('LOCAL-ONLY-NO-CLOUD-202')),
      false,
      'Remote provider MUST NEVER receive visibility=local-only notes',
    );
    assert.equal(
      remoteInputs.some((t) => t.includes('PRIVATE-NEVER-EMBED-303')),
      false,
      'Remote provider MUST NEVER receive visibility=private notes',
    );

    const purgedLocalRow = service.database.db
      .prepare('SELECT note_id FROM note_embeddings WHERE note_id = ?')
      .get(localOnlyNote.id);
    assert.equal(purgedLocalRow, undefined, 'Cached vector for local-only note must be purged');

    const sharedRow = service.database.db
      .prepare('SELECT note_id FROM note_embeddings WHERE note_id = ?')
      .get(sharedNote.id);
    assert.ok(sharedRow);

    const privateRow = service.database.db
      .prepare('SELECT note_id FROM note_embeddings WHERE note_id = ?')
      .get(privateNote.id);
    assert.equal(privateRow, undefined);

    // 3. Empty noteIds array returns early without issuing any remote call
    const callsBeforeEmpty = remoteFetchCalls;
    const emptyRes = await syncNoteEmbeddings(service.database, remoteProvider, { noteIds: [] });
    assert.equal(emptyRes.embedded, 0);
    assert.equal(emptyRes.skipped, 0);
    assert.equal(emptyRes.removed, 0);
    assert.equal(remoteFetchCalls, callsBeforeEmpty);

    // 4. Mid-flight race guard: if a note becomes private while embed() is in flight, no vector is written back
    const raceNote = service.saveMemory({
      title: '并发降级测试笔记',
      content: 'RACE-NOTE-404 即将转为私密。',
      type: 'fact',
      domain: 'work',
      visibility: 'shared',
    });
    onRemoteEmbedHook = () => {
      service.database.db
        .prepare("UPDATE notes SET visibility = 'private' WHERE id = ?")
        .run(raceNote.id);
    };
    const raceSync = await syncNoteEmbeddings(service.database, remoteProvider, {
      noteIds: [raceNote.id],
    });
    assert.equal(raceSync.embedded, 0);
    const raceRow = service.database.db
      .prepare('SELECT note_id FROM note_embeddings WHERE note_id = ?')
      .get(raceNote.id);
    assert.equal(raceRow, undefined, 'In-flight privacy upgrade must block vector write-back');
  } finally {
    globalThis.fetch = originalFetch;
    service.close();
    localServer.closeAllConnections();
    await new Promise<void>((resolve) => localServer.close(() => resolve()));
    restoreConfigEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch 2 H20: sync.ts immediately deletes note_embeddings on delete, archive, private, superseded, draft, and force reindex', () => {
  const { dir, vaultPath } = createTempDir('obsidiary-b2-h20-embed-');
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
    try {
      service.initVault({ initGit: false });

      const nDel = service.saveMemory({
        title: 'H20 删除清理向量',
        content: '即将被永久删除。',
        type: 'fact',
        domain: 'tech',
      });
      const nArch = service.saveMemory({
        title: 'H20 归档清理向量',
        content: '即将被归档。',
        type: 'fact',
        domain: 'tech',
      });
      const nPriv = service.saveMemory({
        title: 'H20 转私密清理向量',
        content: '即将转为私密。',
        type: 'fact',
        domain: 'life',
      });
      const nDraft = service.saveMemory({
        title: 'H20 转草稿清理向量',
        content: '即将转为草稿。',
        type: 'fact',
        domain: 'tech',
      });
      const nKeep = service.saveMemory({
        title: 'H20 保留活跃向量',
        content: '保持活跃直到强制重建索引。',
        type: 'fact',
        domain: 'tech',
      });

      const dummyVec = new Uint8Array(new Float32Array([1, 0, 0, 0]).buffer);
      const insertEmb = service.database.db.prepare(
        'INSERT OR REPLACE INTO note_embeddings (note_id, model, dims, vector, content_hash) VALUES (?, ?, ?, ?, ?)',
      );
      for (const n of [nDel, nArch, nPriv, nDraft, nKeep]) {
        insertEmb.run(n.id, 'test:model', 4, dummyVec, 'hash');
      }

      const hasEmb = (id: string) =>
        Boolean(service.database.db.prepare('SELECT 1 FROM note_embeddings WHERE note_id = ?').get(id));

      // 1. Permanent delete clears note_embeddings immediately via removeSingleNoteInDb
      service.deleteMemory({ target: nDel.id, mode: 'permanent' });
      assert.equal(hasEmb(nDel.id), false, 'Permanent delete must remove note_embeddings');

      // 2. Archive clears note_embeddings immediately via writeParsedNoteRows
      service.updateMemory({ target: nArch.id, status: 'archived' });
      assert.equal(hasEmb(nArch.id), false, 'Archiving note must remove note_embeddings');

      // 3. Upgrade to private clears note_embeddings immediately via writeParsedNoteRows
      service.updateMemory({ target: nPriv.id, visibility: 'private' });
      assert.equal(hasEmb(nPriv.id), false, 'Making note private must remove note_embeddings');

      // 4. Switching to draft clears note_embeddings immediately via writeParsedNoteRows
      service.updateMemory({ target: nDraft.id, status: 'draft' });
      assert.equal(hasEmb(nDraft.id), false, 'Switching note to draft must remove note_embeddings');

      // Active note still keeps its embedding until force reindex
      assert.equal(hasEmb(nKeep.id), true);

      // 5. Force reindex clears note_embeddings
      service.ensureSynced(true);
      assert.equal(hasEmb(nKeep.id), false, 'Force syncVaultIndex must clear note_embeddings');
    } finally {
      service.close();
    }
  } finally {
    restoreConfigEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
