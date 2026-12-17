import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadUserConfig, resolveConfig, saveUserConfig } from '../src/config.js';
import { ObsidiaryService } from '../src/governance/service.js';
import {
  CONTROL_PLANE_UI_URI,
  createEmbeddedUiRelay,
  createObsidiaryMcpServer,
  tryStartEmbeddedUiServer,
} from '../src/mcp/server.js';
import { handleControlPlaneAction } from '../src/ui/controller.js';
import { computeUiBuildFingerprint, loadDashboardHtml } from '../src/ui/html-loader.js';
import {
  openBrowserUrl,
  probeLocalUiHealth,
  startLocalUiServer,
} from '../src/ui/http-server.js';

function withIsolatedConfigPath<T>(cfgPath: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.OBSIDIARY_CONFIG_PATH;
  process.env.OBSIDIARY_CONFIG_PATH = cfgPath;
  return fn().finally(() => {
    if (prev === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prev;
  });
}

function withClearedEnvVars<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of keys) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  return fn().finally(() => {
    for (const [key, val] of saved.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });
}

const MODEL_ENV_KEYS = [
  'OBSIDIARY_DREAM_BASE_URL',
  'OBSIDIARY_DREAM_MODEL',
  'OBSIDIARY_DREAM_API_KEY',
  'OBSIDIARY_EMBEDDING_PROVIDER',
  'OBSIDIARY_EMBEDDING_BASE_URL',
  'OBSIDIARY_EMBEDDING_MODEL',
  'OBSIDIARY_EMBEDDING_API_KEY',
] as const;

test('Control plane config save redacts API keys, supports keep/set/clear, and hot-reloads service', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-cp-cfg-'));
  const vaultPath = path.join(dir, 'vault');
  const cfgPath = path.join(dir, 'config.json');

  await withIsolatedConfigPath(cfgPath, async () => {
    const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    service.initVault({ initGit: false });

    try {
      // 1. Save Tier 1 LLM with inline API key + Ollama embeddings
      const saveRes = (await handleControlPlaneAction(
        { service, surface: 'mcp-app' },
        'save_config',
        {
          dream: {
            enabled: true,
            minHours: 12,
            quiescenceSeconds: 30,
            llm: {
              baseUrl: 'https://api.example.test/v1',
              model: 'deepseek-chat',
              fastReasoningEffort: 'none',
              consolidationReasoningEffort: 'low',
              apiKeyAction: 'set',
              apiKey: 'sk-super-secret-value-9876',
            },
          },
          embedding: {
            enabled: true,
            provider: 'ollama',
            baseUrl: 'http://127.0.0.1:11434',
            model: 'qwen3-embedding:0.6b',
            minSimilarity: 0.48,
          },
        },
      )) as {
        saved: boolean;
        config: {
          dream: {
            activeTier: string;
            minHours: number;
            llm: { hasInlineApiKey: boolean; inlineApiKeyMasked?: string };
          };
          embedding: { enabled: boolean; minSimilarity: number };
        };
      };

      assert.equal(saveRes.saved, true);
      assert.equal(saveRes.config.dream.activeTier, 'tier1_openai_api');
      assert.equal(saveRes.config.dream.minHours, 12);
      assert.equal(saveRes.config.dream.llm.hasInlineApiKey, true);
      assert.equal(saveRes.config.dream.llm.inlineApiKeyMasked, 'sk-••••9876');
      assert.ok(
        !JSON.stringify(saveRes).includes('sk-super-secret-value-9876'),
        'Plaintext API key must NEVER appear in control plane responses',
      );
      // Verify hot-reload updated live service immediately
      assert.equal(service.config.dream.minHours, 12);
      assert.equal(service.config.embedding.minSimilarity, 0.48);
      assert.equal(service.embeddingProvider.id, 'ollama:qwen3-embedding:0.6b');

      // 2. Saving again with apiKeyAction="keep" preserves secret on disk
      await handleControlPlaneAction({ service, surface: 'mcp-app' }, 'save_config', {
        dream: {
          llm: {
            baseUrl: 'https://api.example.test/v1',
            model: 'deepseek-reasoner',
            apiKeyAction: 'keep',
          },
        },
      });
      const persistedAfterKeep = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
        dream?: { llm?: { apiKey?: string; model?: string } };
      };
      assert.equal(persistedAfterKeep.dream?.llm?.model, 'deepseek-reasoner');
      assert.equal(persistedAfterKeep.dream?.llm?.apiKey, 'sk-super-secret-value-9876');

      // 3. Clearing key removes inline secret cleanly
      const cleared = (await handleControlPlaneAction(
        { service, surface: 'mcp-app' },
        'save_config',
        {
          dream: {
            llm: {
              baseUrl: 'https://api.example.test/v1',
              model: 'deepseek-reasoner',
              apiKeyAction: 'clear',
            },
          },
        },
      )) as { config: { dream: { llm: { hasInlineApiKey: boolean } } } };
      assert.equal(cleared.config.dream.llm.hasInlineApiKey, false);
    } finally {
      service.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('Control plane connectivity probes test Mock OpenAI LLM and Mock Ollama embeddings end-to-end', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-cp-probe-'));
  const vaultPath = path.join(dir, 'vault');
  const cfgPath = path.join(dir, 'config.json');

  // Local mock server implementing both OpenAI /v1/chat/completions and Ollama /api/tags + /api/embed
  let receivedAuthHeader = '';
  const mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/chat/completions') {
        receivedAuthHeader = String(req.headers.authorization ?? '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'mock-chat-v1',
            choices: [{ message: { content: 'OK' } }],
          }),
        );
        return;
      }
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [{ name: 'mock-embed:0.6b', size: 640 * 1024 * 1024 }],
          }),
        );
        return;
      }
      if (req.url === '/api/embed') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ embeddings: [[0.5, 0.5, 0.5, 0.5]] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  const mockPort = (mockServer.address() as AddressInfo).port;
  const mockBase = `http://127.0.0.1:${mockPort}`;

  await withIsolatedConfigPath(cfgPath, async () => {
    const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    service.initVault({ initGit: false });

    try {
      const llmProbe = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'test_dream_llm',
        {
          baseUrl: `${mockBase}/v1`,
          model: 'mock-chat-v1',
          apiKeyAction: 'set',
          apiKey: 'sk-probe-1234',
        },
      )) as { ok: boolean; reply: string };
      assert.equal(llmProbe.ok, true);
      assert.equal(llmProbe.reply, 'OK');
      assert.equal(receivedAuthHeader, 'Bearer sk-probe-1234');

      const ollamaList = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'list_ollama_models',
        { baseUrl: mockBase },
      )) as { ok: boolean; models: { name: string; looksLikeEmbedding: boolean }[] };
      assert.equal(ollamaList.ok, true);
      assert.equal(ollamaList.models[0]?.name, 'mock-embed:0.6b');
      assert.equal(ollamaList.models[0]?.looksLikeEmbedding, true);

      const embProbe = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'test_embedding',
        {
          provider: 'ollama',
          baseUrl: mockBase,
          model: 'mock-embed:0.6b',
        },
      )) as { ok: boolean; dims: number };
      assert.equal(embProbe.ok, true);
      assert.equal(embProbe.dims, 4);
    } finally {
      service.close();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('Control plane archive restore, Git file recovery, and recall PreInvocation simulation work safely', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-cp-arch-'));
  const vaultPath = path.join(dir, 'vault');
  const cfgPath = path.join(dir, 'config.json');

  await withIsolatedConfigPath(cfgPath, async () => {
    const config = resolveConfig({ vaultPath, gitAutoSnapshot: true, syncDshAgentsMd: false });
    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    service.initVault({ initGit: true });

    try {
      // Save v1, then edit to v2 so Git history has two distinct revisions
      const created = service.saveMemory({
        title: '归档恢复测试笔记',
        content: '- [fact] 第一版内容 ALPHA-VERSION-101',
        type: 'fact',
        domain: 'tech',
        mode: 'create',
      });
      service.updateMemory({
        target: created.id,
        content: '- [fact] 第二版内容 BETA-VERSION-202',
      });

      // Supersede/archive it via updateMemory
      const archived = service.updateMemory({
        target: created.id,
        supersededBy: '新架构决策',
      });
      assert.ok(archived.relPath.startsWith('90-Archive/'));

      const archList = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'list_archive',
      )) as { items: { id: string; relPath: string; status: string }[] };
      assert.ok(archList.items.some((i) => i.id === created.id && i.status === 'superseded'));

      // Restore archived note back to active folder
      const restored = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'restore_archive',
        { target: archived.relPath },
      )) as { restored: { relPath: string; status: string } };
      assert.equal(restored.restored.status, 'active');
      assert.ok(!restored.restored.relPath.startsWith('90-Archive/'));

      // Recall Lab simulation: trivial input skipped vs real query hits
      const trivialSim = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'simulate_recall',
        { query: '好的' },
      )) as { preRecall: { wouldInject: boolean; skipReason?: string } };
      assert.equal(trivialSim.preRecall.wouldInject, false);
      assert.ok(trivialSim.preRecall.skipReason);

      const realSim = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'simulate_recall',
        { query: 'BETA-VERSION-202 归档恢复测试笔记' },
      )) as {
        recall: { hits: { title: string }[] };
        preRecall: { wouldInject: boolean; previewText: string };
      };
      assert.ok(realSim.recall.hits.some((h) => h.title === '归档恢复测试笔记'));
      assert.equal(realSim.preRecall.wouldInject, true);
      assert.ok(realSim.preRecall.previewText.includes('BETA-VERSION-202'));

      // Vault Git history & single-file restore back to ALPHA-VERSION-101
      const hist = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'list_git_history',
        { limit: 10 },
      )) as { isGitRepo: boolean; commits: { hash: string; message: string; files: string[] }[] };
      assert.equal(hist.isGitRepo, true);
      const createCommit = hist.commits.find((c) => c.message.includes('memory(created): 归档恢复测试笔记'));
      assert.ok(createCommit, 'Expected Git snapshot commit for v1 creation');

      const detail = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'git_commit_detail',
        { hash: createCommit.hash },
      )) as { files: { path: string; restorable: boolean }[]; diff: string };
      const targetFile = detail.files.find((f) => f.path.endsWith('.md') && f.restorable);
      assert.ok(targetFile);

      await handleControlPlaneAction({ service, surface: 'web-http' }, 'git_restore_file', {
        hash: createCommit.hash,
        relPath: targetFile.path,
      });
      const readAfterGitRestore = service.readNotes([targetFile.path]);
      assert.ok(readAfterGitRestore.found[0]?.body.includes('ALPHA-VERSION-101'));
    } finally {
      service.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('Local HTTP Control Plane enforces loopback CSRF token & Origin protection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-cp-http-'));
  const vaultPath = path.join(dir, 'vault');
  const cfgPath = path.join(dir, 'config.json');

  await withIsolatedConfigPath(cfgPath, async () => {
    const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    service.initVault({ initGit: false });

    const running = await startLocalUiServer({ service, port: 0 });
    try {
      // 1. GET / serves bundled HTML with injected CSRF token
      const htmlRes = await fetch(running.url);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes(`<meta name="obsidiary-csrf" content="${running.csrfToken}">`));

      // 2. Missing CSRF token is rejected with 403
      const noToken = await fetch(`${running.url}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'get_dashboard_state' }),
      });
      assert.equal(noToken.status, 403);

      // 3. Cross-origin request is rejected with 403 even with valid token
      const badOrigin = await fetch(`${running.url}/api/action`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Obsidiary-Token': running.csrfToken,
          Origin: 'https://evil.example.com',
        },
        body: JSON.stringify({ action: 'get_dashboard_state' }),
      });
      assert.equal(badOrigin.status, 403);

      // 4. Valid same-origin request with CSRF token returns full dashboard state
      const okRes = await fetch(`${running.url}/api/action`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Obsidiary-Token': running.csrfToken,
          Origin: running.url,
        },
        body: JSON.stringify({ action: 'get_dashboard_state' }),
      });
      assert.equal(okRes.status, 200);
      const payload = (await okRes.json()) as {
        ok: boolean;
        data: { surface: string; doctor: { checks: unknown[] }; hotIndex: { lines: number } };
      };
      assert.equal(payload.ok, true);
      assert.equal(payload.data.surface, 'web-http');
      assert.ok(payload.data.doctor.checks.length >= 8);
      assert.ok(payload.data.hotIndex.lines > 0);
    } finally {
      await running.close();
      service.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('Cross-process config edits hot-reload automatically across separate ObsidiaryService instances and MCP embedded UI skips EADDRINUSE silently', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-cp-hotreload-'));
  const vaultPath = path.join(dir, 'vault');
  const cfgPath = path.join(dir, 'config.json');

  await withIsolatedConfigPath(cfgPath, async () => {
    const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const agyService = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    agyService.initVault({ initGit: false });

    // Simulate a separate running Web UI process holding its own ObsidiaryService instance
    const webService = new ObsidiaryService(
      resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false }),
      undefined,
      { asyncGit: false, asyncEmbeddings: false },
    );

    const prevDisable = process.env.OBSIDIARY_DISABLE_AUTO_UI;
    delete process.env.OBSIDIARY_DISABLE_AUTO_UI;
    let firstEmbedded;
    try {
      // 1. Save new config from AGY MCP App service
      await handleControlPlaneAction({ service: agyService, surface: 'mcp-app' }, 'save_config', {
        dream: {
          minHours: 6,
          llm: {
            baseUrl: 'https://api.deepseek.com/v1',
            model: 'deepseek-chat',
            apiKeyAction: 'set',
            apiKey: 'sk-cross-process-9999',
          },
        },
        embedding: {
          enabled: true,
          provider: 'ollama',
          baseUrl: 'http://127.0.0.1:11434',
          model: 'qwen3-embedding:0.6b',
          minSimilarity: 0.52,
        },
      });

      // 2. Separate Web UI service refreshes dashboard WITHOUT restart -> sees updated config immediately
      const webState = (await handleControlPlaneAction(
        { service: webService, surface: 'web-http' },
        'get_dashboard_state',
      )) as {
        config: {
          dream: { minHours: number; llm: { model: string; inlineApiKeyMasked?: string } };
          embedding: { minSimilarity: number };
        };
      };
      assert.equal(webState.config.dream.minHours, 6);
      assert.equal(webState.config.dream.llm.model, 'deepseek-chat');
      assert.equal(webState.config.dream.llm.inlineApiKeyMasked, 'sk-••••9999');
      assert.equal(webState.config.embedding.minSimilarity, 0.52);
      assert.equal(webService.config.embedding.minSimilarity, 0.52);

      // 3. Embedded MCP UI starts cleanly on an ephemeral port, and a second bind on the same port silently returns undefined
      firstEmbedded = await tryStartEmbeddedUiServer(agyService, { port: 0 });
      assert.ok(firstEmbedded, 'First MCP embedded UI should start');
      const healthRes = await fetch(`${firstEmbedded.url}/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { ok: boolean; surface: string; vaultPath: string };
      assert.equal(health.ok, true);
      assert.equal(health.surface, 'web-http');

      const secondEmbedded = await tryStartEmbeddedUiServer(webService, {
        port: firstEmbedded.port,
      });
      assert.equal(secondEmbedded, undefined, 'Second MCP process on busy port must skip silently');
    } finally {
      if (prevDisable === undefined) delete process.env.OBSIDIARY_DISABLE_AUTO_UI;
      else process.env.OBSIDIARY_DISABLE_AUTO_UI = prevDisable;
      await firstEmbedded?.close();
      webService.close();
      agyService.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('Stage 20C/20.1: EmbeddedUiRelay hands off port automatically when leader exits, memory_console returns ?tab= webUrl, and /health exposes buildFingerprint', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-ui-relay-'));
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  const prevDisableAutoUi = process.env.OBSIDIARY_DISABLE_AUTO_UI;
  const prevDisableBrowser = process.env.OBSIDIARY_DISABLE_BROWSER_OPEN;
  delete process.env.OBSIDIARY_DISABLE_AUTO_UI;
  delete process.env.OBSIDIARY_DISABLE_BROWSER_OPEN;

  try {
    process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');
    const vaultPath = path.join(tmp, 'vault');
    const cfg = resolveConfig({ vaultPath, syncDshAgentsMd: false });
    const svcA = new ObsidiaryService(cfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    svcA.initVault();
    const svcB = new ObsidiaryService(cfg, undefined, { asyncGit: false, asyncEmbeddings: false });

    const relayA = createEmbeddedUiRelay(svcA, { port: 0, probeIntervalMs: 50 });
    let relayB: ReturnType<typeof createEmbeddedUiRelay> | undefined;
    let relayC: ReturnType<typeof createEmbeddedUiRelay> | undefined;
    let foreignServer: http.Server | undefined;

    try {
      assert.equal(openBrowserUrl('https://evil.example.com'), false);
      assert.equal(openBrowserUrl('file:///C:/Windows/System32/calc.exe'), false);

      const resA = await relayA.ensureRunning({ forceProbe: true });
      assert.equal(resA.owned, true);
      assert.ok(resA.url);
      const sharedPort = relayA.getOwned()!.port;
      const healthA = await probeLocalUiHealth(resA.url);
      assert.equal(healthA?.ok, true);
      assert.equal(healthA?.buildFingerprint, computeUiBuildFingerprint());
      assert.ok(healthA?.startedAt);

      relayB = createEmbeddedUiRelay(svcB, { port: sharedPort, probeIntervalMs: 50, standbyPollMs: 0 });
      const resB1 = await relayB.ensureRunning({ forceProbe: true });
      assert.equal(resB1.owned, false);
      assert.equal(resB1.url, `http://127.0.0.1:${sharedPort}`);

      await relayA.close();
      const openedUrls: string[] = [];
      const mcpServer = createObsidiaryMcpServer(svcB, {
        uiRelay: relayB,
        openBrowser: (u) => {
          openedUrls.push(u);
          return true;
        },
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: 'dsh-test-client', version: '1.0.0' });
      await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
      try {
        const callRes = await mcpClient.callTool({
          name: 'memory_console',
          arguments: { tab: 'archive', open_browser: true },
        });
        const textBlock = (callRes.content as { type: string; text?: string }[])[0]?.text ?? '';
        const expectedUrl = `http://127.0.0.1:${sharedPort}/?tab=archive`;
        assert.ok(textBlock.includes(`Web UI: ${expectedUrl}`), `Expected Web UI URL in text, got: ${textBlock}`);
        assert.ok(textBlock.includes('已自动在默认浏览器打开'));
        assert.deepEqual(openedUrls, [expectedUrl]);
        assert.equal(relayB.getOwned()?.port, sharedPort);
        const sc = callRes.structuredContent as { webUrl?: string; initialTab?: string; browserOpened?: boolean };
        assert.equal(sc.webUrl, expectedUrl);
        assert.equal(sc.initialTab, 'archive');
        assert.equal(sc.browserOpened, true);
      } finally {
        await mcpClient.close();
        await mcpServer.close();
      }

      foreignServer = http.createServer((_req, res) => {
        res.writeHead(404);
        res.end('not obsidiary');
      });
      await new Promise<void>((resolve) => foreignServer!.listen(0, '127.0.0.1', () => resolve()));
      const foreignPort = (foreignServer.address() as AddressInfo).port;
      relayC = createEmbeddedUiRelay(svcB, { port: foreignPort, probeIntervalMs: 50, standbyPollMs: 0 });
      const resC = await relayC.ensureRunning({ forceProbe: true, allowEphemeralFallback: true });
      assert.equal(resC.owned, true);
      assert.ok(resC.url && !resC.url.endsWith(`:${foreignPort}`));

      const childScript = [
        "const http = require('node:http');",
        "const s = http.createServer((req, res) => {",
        "  if (req.url === '/health') {",
        "    res.writeHead(200, { 'Content-Type': 'application/json' });",
        "    res.end(JSON.stringify({ ok: true, surface: 'web-http', pid: process.pid }));",
        "    return;",
        "  }",
        "  res.writeHead(404); res.end();",
        "});",
        "s.listen(0, '127.0.0.1', () => { console.log('READY:' + s.address().port + ':' + process.pid); });",
      ].join(' ');
      const childHolder = spawn(process.execPath, ['-e', childScript], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let standbyRelay: ReturnType<typeof createEmbeddedUiRelay> | undefined;
      try {
        const { port: childPort, pid: childPid } = await new Promise<{ port: number; pid: number }>(
          (resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Child leader did not start in time')), 5000);
            let buf = '';
            childHolder.stdout?.on('data', (chunk: Buffer) => {
              buf += chunk.toString('utf8');
              const m = /READY:(\d+):(\d+)/.exec(buf);
              if (m) {
                clearTimeout(timeout);
                resolve({ port: Number(m[1]), pid: Number(m[2]) });
              }
            });
            childHolder.once('error', (err) => {
              clearTimeout(timeout);
              reject(err);
            });
          },
        );
        assert.notEqual(childPid, process.pid);

        standbyRelay = createEmbeddedUiRelay(svcB, {
          port: childPort,
          standbyPollMs: 60,
          probeIntervalMs: 60_000,
        });
        const initialStandby = await standbyRelay.ensureRunning({ forceProbe: true });
        assert.equal(initialStandby.owned, false);
        assert.equal(standbyRelay.getOwned(), undefined);

        childHolder.kill();
        await new Promise<void>((resolve) => childHolder.once('exit', () => resolve()));

        const deadline = Date.now() + 3000;
        while (!standbyRelay.getOwned() && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 40));
        }
        assert.equal(standbyRelay.getOwned()?.port, childPort);
        const takeoverHealth = await probeLocalUiHealth(`http://127.0.0.1:${childPort}`);
        assert.equal(takeoverHealth?.ok, true);
        assert.equal(takeoverHealth?.pid, process.pid);
      } finally {
        await standbyRelay?.close();
        if (childHolder.exitCode === null) {
          childHolder.kill();
        }
      }
    } finally {
      await relayC?.close();
      await relayB?.close();
      await relayA.close();
      if (foreignServer) {
        await new Promise<void>((resolve) => foreignServer!.close(() => resolve()));
      }
      svcB.close();
      svcA.close();
    }
  } finally {
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    if (prevDisableAutoUi === undefined) delete process.env.OBSIDIARY_DISABLE_AUTO_UI;
    else process.env.OBSIDIARY_DISABLE_AUTO_UI = prevDisableAutoUi;
    if (prevDisableBrowser === undefined) delete process.env.OBSIDIARY_DISABLE_BROWSER_OPEN;
    else process.env.OBSIDIARY_DISABLE_BROWSER_OPEN = prevDisableBrowser;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 24B: open_web_ui returns deep-linked tab & vault URL and falls back to openBrowser when requested', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-cp-openweb-'));
  const vaultPath = path.join(dir, 'vault');
  const cfgPath = path.join(dir, 'config.json');
  const prevDisableBrowser = process.env.OBSIDIARY_DISABLE_BROWSER_OPEN;
  delete process.env.OBSIDIARY_DISABLE_BROWSER_OPEN;

  try {
    await withIsolatedConfigPath(cfgPath, async () => {
      const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
      const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
      service.initVault({ initGit: false });

      try {
        const openedUrls: string[] = [];
        const resNoOpen = (await handleControlPlaneAction(
          {
            service,
            surface: 'mcp-app',
            ensureWebUiUrl: async () => 'http://127.0.0.1:4319',
            openBrowser: (u) => {
              openedUrls.push(u);
              return true;
            },
          },
          'open_web_ui',
          { tab: 'archive', openBrowser: false },
        )) as { url: string; opened: boolean };
        assert.equal(resNoOpen.url, 'http://127.0.0.1:4319/?tab=archive');
        assert.equal(resNoOpen.opened, false);
        assert.equal(openedUrls.length, 0);

        const resWithOpen = (await handleControlPlaneAction(
          {
            service,
            surface: 'mcp-app',
            ensureWebUiUrl: async () => 'http://127.0.0.1:4319',
            openBrowser: (u) => {
              openedUrls.push(u);
              return true;
            },
          },
          'open_web_ui',
          { tab: 'models', openBrowser: true },
        )) as { url: string; opened: boolean };
        assert.equal(resWithOpen.url, 'http://127.0.0.1:4319/?tab=models');
        assert.equal(resWithOpen.opened, true);
        assert.deepEqual(openedUrls, ['http://127.0.0.1:4319/?tab=models']);

        await assert.rejects(
          () =>
            handleControlPlaneAction(
              { service, surface: 'mcp-app', ensureWebUiUrl: async () => undefined },
              'open_web_ui',
              { tab: 'overview' },
            ),
          /本地网页面板未启动/,
        );

        const resWithLang = (await handleControlPlaneAction(
          {
            service,
            surface: 'mcp-app',
            ensureWebUiUrl: async () => 'http://127.0.0.1:4319',
          },
          'open_web_ui',
          { tab: 'recall', lang: 'en', openBrowser: false },
        )) as { url: string; opened: boolean };
        assert.equal(resWithLang.url, 'http://127.0.0.1:4319/?tab=recall&lang=en');

        const resWithInvalidLang = (await handleControlPlaneAction(
          {
            service,
            surface: 'mcp-app',
            ensureWebUiUrl: async () => 'http://127.0.0.1:4319',
          },
          'open_web_ui',
          { tab: 'overview', lang: 'fr-FR', openBrowser: false },
        )) as { url: string; opened: boolean };
        assert.equal(resWithInvalidLang.url, 'http://127.0.0.1:4319/?tab=overview');
      } finally {
        service.close();
      }
    });
  } finally {
    if (prevDisableBrowser === undefined) delete process.env.OBSIDIARY_DISABLE_BROWSER_OPEN;
    else process.env.OBSIDIARY_DISABLE_BROWSER_OPEN = prevDisableBrowser;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Control plane single-file dashboard embeds CN/EN bilingual switcher and accessible lang attributes', () => {
  const htmlPath = path.resolve(process.cwd(), 'dist', 'ui', 'dashboard.html');
  assert.ok(fs.existsSync(htmlPath), 'dist/ui/dashboard.html must exist after npm run build');
  const html = fs.readFileSync(htmlPath, 'utf8');
  assert.match(html, /obsidiary-locale/);
  assert.match(html, /data-set-locale="zh-CN"/);
  assert.match(html, /data-set-locale="en"/);
  assert.match(html, /Interface Language/);
  assert.match(html, /Overview & Operations/);
  assert.match(html, /Recall & Auto Pre-Recall Lab/);
  assert.match(html, /Archived & Superseded Notes/);
  assert.match(html, /\.topbar-refresh-btn\s*\{\s*display:\s*none;/);
  // #36 & #37 boot script regressions: CSRF-gated iframe theme persistence & locale fallback alignment
  assert.match(html, /meta\[name="obsidiary-csrf"\]/);
  assert.match(html, /replace\(\/_\/g,\s*'-'\)/);
  assert.match(html, /navigator\.languages/);
  // H4 CSP regression: enable Zod v4 jitless mode before client bundle to avoid new Function("") CSP violation
  assert.match(html, /__zod_globalConfig[\s\S]*jitless:\s*true/);
  // Stage 27 Obsidian Prism redesign regressions: persistent topbar light/dark toggle, dual logo, card-based overview
  assert.match(html, /data-action="toggle-theme"/);
  assert.match(html, /brand-logo-dark/);
  assert.match(html, /brand-logo-light/);
  assert.match(html, /client-matrix/);
  assert.match(html, /dream-pipeline/);
  assert.match(html, /doctor-accordion/);
  // Stage 28 Obsidian Galaxy Knowledge Graph regressions
  assert.match(html, /galaxy-canvas/);
  assert.match(html, /graph-inspector/);
  assert.match(html, /Obsidian Galaxy Knowledge Graph/);
  // Stage 28.2 explicit #Tags node toggle
  assert.match(html, /data-graph-toggle="tags"/);
  assert.match(html, /#Tags/);
  assert.match(html, /Tag Node/);
});

test('Stage 28: get_graph_snapshot returns nodes, typed edges, mentions, and enforces private isolation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-graph-snap-'));
  const vaultPath = path.join(dir, 'vault');
  const cfgPath = path.join(dir, 'config.json');

  await withIsolatedConfigPath(cfgPath, async () => {
    const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    try {
      service.initVault({ initGit: false });
      const hub = service.saveMemory({
        title: 'Graph Core Engine',
        domain: 'tech',
        type: 'concept',
        summary: 'Local SQLite + PPR graph hub',
        content: 'Core engine powered by Node SQLite.',
        tags: ['sqlite', 'knowledge-graph'],
      });
      const spoke = service.saveMemory({
        title: 'Galaxy Renderer',
        domain: 'project',
        type: 'project',
        project: 'galaxy',
        summary: 'Zero-dependency Retina canvas renderer',
        content: 'Renders Graph Core Engine interactively.',
        tags: ['knowledge-graph', 'canvas'],
        relations: [{ type: 'depends_on', target: hub.title }],
      });
      service.saveMemory({
        title: 'Secret Personal Diary',
        domain: 'life',
        type: 'fact',
        visibility: 'private',
        summary: 'Top secret private note',
        content: 'Must never leak into default graph snapshot.',
        tags: ['top-secret-private-tag'],
        relations: [{ type: 'related', target: hub.title }],
      });
      const archived = service.saveMemory({
        title: 'Deprecated v0 Layout',
        domain: 'tech',
        type: 'decision',
        summary: 'Old layout replaced by Galaxy',
        content: 'Legacy static graph.',
      });
      service.deleteMemory({ target: archived.relPath, mode: 'archive', reason: 'replaced' });

      const snap = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'get_graph_snapshot',
        {},
      )) as {
        nodes: { id: string; title: string; visibility: string; status: string; tags: string[] }[];
        edges: { srcId: string; dstId: string; relationType: string; kind: string }[];
        stats: { totalNodes: number; explicitEdges: number };
      };

      assert.ok(snap.nodes.some((n) => n.id === hub.id), 'active hub note present');
      assert.ok(snap.nodes.some((n) => n.id === spoke.id), 'active spoke note present');
      assert.ok(!snap.nodes.some((n) => n.title === 'Secret Personal Diary'), 'private note strictly excluded by default');
      assert.ok(
        !snap.nodes.some((n) => n.tags.includes('top-secret-private-tag')),
        'private note tags never leak into graph snapshot',
      );
      assert.ok(
        snap.nodes.find((n) => n.id === hub.id)?.tags.includes('knowledge-graph'),
        'visible note tags preserved for #Tags toggle',
      );
      assert.ok(!snap.nodes.some((n) => n.title === 'Deprecated v0 Layout'), 'archived note excluded by default');
      assert.ok(
        snap.edges.some((e) => e.srcId === spoke.id && e.dstId === hub.id && e.relationType === 'depends_on' && e.kind === 'explicit'),
        'typed explicit edge preserved',
      );
      assert.equal(snap.stats.totalNodes, snap.nodes.length);

      const withArchived = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'get_graph_snapshot',
        { includeArchived: true },
      )) as { nodes: { title: string }[] };
      assert.ok(withArchived.nodes.some((n) => n.title === 'Deprecated v0 Layout'), 'archived note shown when includeArchived=true');
      assert.ok(!withArchived.nodes.some((n) => n.title === 'Secret Personal Diary'), 'private note still excluded when includeArchived=true');
    } finally {
      service.close();
    }
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Batch 1 (H4/C3): HTTP Control Plane emits per-request CSP nonce, frame-ancestors none, and injects meta tokens before scripts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-cp-csp-'));
  const vaultPath = path.join(dir, 'vault');
  const cfgPath = path.join(dir, 'config.json');

  await withIsolatedConfigPath(cfgPath, async () => {
    const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    service.initVault({ initGit: false });

    const running = await startLocalUiServer({ service, port: 0 });
    try {
      // 1. Fresh per-request CSP nonce without unsafe-inline in script-src, plus frame-ancestors 'none'
      const res1 = await fetch(running.url);
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get('x-frame-options'), 'DENY');
      const csp1 = res1.headers.get('content-security-policy') ?? '';
      assert.ok(!csp1.includes("script-src 'unsafe-inline'"), `Unexpected unsafe-inline in CSP: ${csp1}`);
      assert.ok(csp1.includes("frame-ancestors 'none'"), `Missing frame-ancestors none in CSP: ${csp1}`);
      const nonce1 = /script-src 'nonce-([A-Za-z0-9+/=_-]+)'/.exec(csp1)?.[1];
      assert.ok(nonce1, `Missing script-src nonce in CSP: ${csp1}`);

      const html1 = await res1.text();
      const csrfTag = `<meta name="obsidiary-csrf" content="${running.csrfToken}">`;
      const csrfIdx = html1.indexOf(csrfTag);
      const firstScriptIdx = html1.indexOf('<script');
      assert.ok(csrfIdx !== -1 && firstScriptIdx !== -1 && csrfIdx < firstScriptIdx, 'CSRF meta tag must precede boot <script>');

      const scriptBlocks = [...html1.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
      assert.ok(scriptBlocks.length >= 2, 'Expected boot and bundle <script> blocks');
      for (const block of scriptBlocks) {
        assert.ok(
          (block[1] ?? '').includes(`nonce="${nonce1}"`),
          `Every <script> tag must carry the per-request CSP nonce ${nonce1}`,
        );
      }

      // 2. Second request must receive a fresh, distinct CSP nonce
      const res2 = await fetch(running.url);
      const csp2 = res2.headers.get('content-security-policy') ?? '';
      const nonce2 = /script-src 'nonce-([A-Za-z0-9+/=_-]+)'/.exec(csp2)?.[1];
      assert.ok(nonce2);
      assert.notEqual(nonce2, nonce1, 'CSP nonce must be freshly generated per request');

      // 3. Timing-safe CSRF verification rejects both wrong-length and same-length forged tokens
      const flippedFirst = (running.csrfToken[0] === 'a' ? 'b' : 'a') + running.csrfToken.slice(1);
      const badSameLen = await fetch(`${running.url}/api/action`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Obsidiary-Token': flippedFirst,
          Origin: running.url,
        },
        body: JSON.stringify({ action: 'get_dashboard_state' }),
      });
      assert.equal(badSameLen.status, 403);

      const badShort = await fetch(`${running.url}/api/action`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Obsidiary-Token': 'short',
          Origin: running.url,
        },
        body: JSON.stringify({ action: 'get_dashboard_state' }),
      });
      assert.equal(badShort.status, 403);

      // 4. loadDashboardHtml appToken mode injects obsidiary-app-token without obsidiary-csrf
      const appHtml = loadDashboardHtml({ appToken: 'tok_abc-123!@#' });
      assert.ok(appHtml.includes('<meta name="obsidiary-app-token" content="tok_abc-123">'));
      assert.equal(/<meta\s+name="obsidiary-csrf"\b/i.test(appHtml), false);
    } finally {
      await running.close();
      service.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('Batch 1 (C3): MCP obsidiary_app_action requires per-session appToken from ui://obsidiary/control-plane.html', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-cp-apptoken-'));
  const vaultPath = path.join(dir, 'vault');
  const cfgPath = path.join(dir, 'config.json');

  await withIsolatedConfigPath(cfgPath, async () => {
    const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    service.initVault({ initGit: false });

    const mcpServer = createObsidiaryMcpServer(service);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'cp-c3-test-client', version: '1.0.0' });
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

    try {
      // 1. Missing appToken is rejected with [FORBIDDEN]
      const missingRes = await mcpClient.callTool({
        name: 'obsidiary_app_action',
        arguments: { action: 'get_dashboard_state', params: {} },
      });
      assert.equal(missingRes.isError, true);
      const missingText = (missingRes.content as { type: string; text?: string }[])[0]?.text ?? '';
      assert.ok(missingText.includes('[FORBIDDEN]'), `Expected [FORBIDDEN], got: ${missingText}`);

      // 2. Wrong appToken is rejected with [FORBIDDEN]
      const wrongRes = await mcpClient.callTool({
        name: 'obsidiary_app_action',
        arguments: { action: 'get_dashboard_state', params: {}, appToken: 'forged-app-token' },
      });
      assert.equal(wrongRes.isError, true);
      const wrongText = (wrongRes.content as { type: string; text?: string }[])[0]?.text ?? '';
      assert.ok(wrongText.includes('[FORBIDDEN]'), `Expected [FORBIDDEN], got: ${wrongText}`);

      // 3. Reading control-plane resource provides appToken without leaking obsidiary-csrf
      const resResource = await mcpClient.readResource({ uri: CONTROL_PLANE_UI_URI });
      const html = (resResource.contents[0] as { text?: string } | undefined)?.text ?? '';
      assert.equal(
        /<meta\s+name="obsidiary-csrf"\b/i.test(html),
        false,
        'MCP App resource must not inject obsidiary-csrf meta tag',
      );
      const appToken = /<meta name="obsidiary-app-token" content="([A-Za-z0-9_-]+)">/.exec(html)?.[1];
      assert.ok(appToken, 'MCP App resource must inject obsidiary-app-token');

      // 4. Valid appToken succeeds
      const okRes = await mcpClient.callTool({
        name: 'obsidiary_app_action',
        arguments: { action: 'get_dashboard_state', params: {}, appToken },
      });
      assert.ok(!okRes.isError, 'Valid appToken must be accepted');
      const sc = okRes.structuredContent as { surface?: string } | undefined;
      assert.equal(sc?.surface, 'mcp-app');
    } finally {
      await mcpClient.close();
      await mcpServer.close();
      service.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('Batch 1 (C4): Control plane blocks cross-origin apiKeyAction=keep reuse, arbitrary apiKeyEnv exfiltration, and non-HTTP(S) URLs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-cp-c4-'));
  const vaultPath = path.join(dir, 'vault');
  const cfgPath = path.join(dir, 'config.json');

  const receivedLlmAuthHeaders: string[] = [];
  const receivedEmbAuthHeaders: string[] = [];
  const mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/chat/completions') {
        receivedLlmAuthHeaders.push(String(req.headers.authorization ?? ''));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'mock-local-chat',
            choices: [{ message: { content: 'OK' } }],
          }),
        );
        return;
      }
      if (req.url === '/v1/embeddings') {
        receivedEmbAuthHeaders.push(String(req.headers.authorization ?? ''));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ index: 0, embedding: [0.5, 0.5, 0.5, 0.5] }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  const mockPort = (mockServer.address() as AddressInfo).port;
  const mockV1 = `http://127.0.0.1:${mockPort}/v1`;

  const prevTestEnvKey = process.env.TEST_OBSIDIARY_PROBE_API_KEY;
  process.env.TEST_OBSIDIARY_PROBE_API_KEY = 'sk-test-env-allowed-9999';

  await withClearedEnvVars(MODEL_ENV_KEYS, async () =>
    withIsolatedConfigPath(cfgPath, async () => {
      const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
      const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
      service.initVault({ initGit: false });

      try {
        // Persist inline API keys bound to specific origins
        await handleControlPlaneAction({ service, surface: 'web-http' }, 'save_config', {
          dream: {
            llm: {
              baseUrl: 'https://api.deepseek.com/v1',
              model: 'deepseek-chat',
              apiKeyAction: 'set',
              apiKey: 'sk-test-deepseek-origin-1111',
            },
          },
          embedding: {
            enabled: true,
            provider: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            model: 'text-embedding-3-small',
            apiKeyAction: 'set',
            apiKey: 'sk-test-openai-origin-2222',
          },
        });

        // 1. Cross-origin test_dream_llm with apiKeyAction="keep" must NOT send persisted key to another host
        const localLlmProbe = (await handleControlPlaneAction(
          { service, surface: 'web-http' },
          'test_dream_llm',
          {
            baseUrl: mockV1,
            model: 'mock-local-chat',
            apiKeyAction: 'keep',
          },
        )) as { ok: boolean };
        assert.equal(localLlmProbe.ok, true);
        assert.deepEqual(receivedLlmAuthHeaders, ['']);

        const remoteLlmProbe = (await handleControlPlaneAction(
          { service, surface: 'web-http' },
          'test_dream_llm',
          {
            baseUrl: 'https://attacker.example.test/v1',
            model: 'deepseek-chat',
            apiKeyAction: 'keep',
          },
        )) as { ok: boolean; error?: string };
        assert.equal(remoteLlmProbe.ok, false);
        assert.ok(remoteLlmProbe.error?.includes('端点域名已变更'));

        // 2. Cross-origin test_embedding with apiKeyAction="keep" must NOT send persisted key to another host
        const localEmbProbe = (await handleControlPlaneAction(
          { service, surface: 'web-http' },
          'test_embedding',
          {
            provider: 'openai',
            baseUrl: mockV1,
            model: 'local-embed',
            apiKeyAction: 'keep',
          },
        )) as { ok: boolean };
        assert.equal(localEmbProbe.ok, true);
        assert.deepEqual(receivedEmbAuthHeaders, ['']);

        const remoteEmbProbe = (await handleControlPlaneAction(
          { service, surface: 'web-http' },
          'test_embedding',
          {
            provider: 'openai',
            baseUrl: 'https://attacker.example.test/v1',
            model: 'text-embedding-3-small',
            apiKeyAction: 'keep',
          },
        )) as { ok: boolean; error?: string };
        assert.equal(remoteEmbProbe.ok, false);
        assert.ok(remoteEmbProbe.error?.includes('端点域名已变更'));

        // 3. Non-allowlisted apiKeyEnv names are rejected before any outbound fetch
        for (const forbiddenEnv of ['PATH', 'DATABASE_URL', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN']) {
          const badLlmEnv = (await handleControlPlaneAction(
            { service, surface: 'web-http' },
            'test_dream_llm',
            {
              baseUrl: mockV1,
              model: 'mock-local-chat',
              apiKeyEnv: forbiddenEnv,
              apiKeyAction: 'clear',
            },
          )) as { ok: boolean; error?: string };
          assert.equal(badLlmEnv.ok, false, `Expected ${forbiddenEnv} to be rejected in test_dream_llm`);
          assert.ok(badLlmEnv.error?.includes('不支持的环境变量名'));

          const badEmbEnv = (await handleControlPlaneAction(
            { service, surface: 'web-http' },
            'test_embedding',
            {
              provider: 'openai',
              baseUrl: mockV1,
              model: 'local-embed',
              apiKeyEnv: forbiddenEnv,
              apiKeyAction: 'clear',
            },
          )) as { ok: boolean; error?: string };
          assert.equal(badEmbEnv.ok, false, `Expected ${forbiddenEnv} to be rejected in test_embedding`);
          assert.ok(badEmbEnv.error?.includes('不支持的环境变量名'));
        }
        assert.equal(receivedLlmAuthHeaders.length, 1, 'Rejected env probes must not send HTTP requests');

        // Allowlisted *_API_KEY env var works cleanly
        const allowedEnvProbe = (await handleControlPlaneAction(
          { service, surface: 'web-http' },
          'test_dream_llm',
          {
            baseUrl: mockV1,
            model: 'mock-local-chat',
            apiKeyEnv: 'TEST_OBSIDIARY_PROBE_API_KEY',
            apiKeyAction: 'clear',
          },
        )) as { ok: boolean };
        assert.equal(allowedEnvProbe.ok, true);
        assert.equal(receivedLlmAuthHeaders[1], 'Bearer sk-test-env-allowed-9999');

        // 4. Non-HTTP(S) URLs and non-allowlisted apiKeyEnv are rejected by save_config
        await assert.rejects(
          () =>
            handleControlPlaneAction({ service, surface: 'web-http' }, 'save_config', {
              dream: {
                llm: {
                  baseUrl: 'file:///etc/passwd',
                  model: 'deepseek-chat',
                },
              },
            }),
          /不支持的 URL 协议/,
        );
        await assert.rejects(
          () =>
            handleControlPlaneAction({ service, surface: 'web-http' }, 'save_config', {
              dream: {
                llm: {
                  baseUrl: 'javascript:alert(1)',
                  model: 'deepseek-chat',
                },
              },
            }),
          /不支持的 URL 协议/,
        );
        await assert.rejects(
          () =>
            handleControlPlaneAction({ service, surface: 'web-http' }, 'save_config', {
              embedding: {
                enabled: true,
                provider: 'openai',
                baseUrl: 'ftp://example.com/v1',
                model: 'text-embedding-3-small',
              },
            }),
          /不支持的 URL 协议/,
        );
        await assert.rejects(
          () =>
            handleControlPlaneAction({ service, surface: 'web-http' }, 'save_config', {
              dream: {
                llm: {
                  baseUrl: 'https://api.deepseek.com/v1',
                  model: 'deepseek-chat',
                  apiKeyEnv: 'PATH',
                },
              },
            }),
          /不支持的环境变量名/,
        );

        // 5. Cross-origin save_config with apiKeyAction="keep" does NOT carry over old inline API keys
        const crossSave = (await handleControlPlaneAction(
          { service, surface: 'web-http' },
          'save_config',
          {
            dream: {
              llm: {
                baseUrl: 'https://other-provider.example.test/v1',
                model: 'other-chat',
                apiKeyAction: 'keep',
              },
            },
            embedding: {
              enabled: true,
              provider: 'openai',
              baseUrl: 'https://other-embed.example.test/v1',
              model: 'other-embed',
              apiKeyAction: 'keep',
            },
          },
        )) as {
          config: {
            dream: { llm: { hasInlineApiKey: boolean } };
            embedding: { hasInlineApiKey: boolean };
          };
        };
        assert.equal(crossSave.config.dream.llm.hasInlineApiKey, false);
        assert.equal(crossSave.config.embedding.hasInlineApiKey, false);
        const persisted = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
          dream?: { llm?: { apiKey?: string } };
          embedding?: { apiKey?: string };
        };
        assert.equal(persisted.dream?.llm?.apiKey, undefined);
        assert.equal(persisted.embedding?.apiKey, undefined);
      } finally {
        if (prevTestEnvKey === undefined) delete process.env.TEST_OBSIDIARY_PROBE_API_KEY;
        else process.env.TEST_OBSIDIARY_PROBE_API_KEY = prevTestEnvKey;
        service.close();
        await new Promise<void>((resolve) => mockServer.close(() => resolve()));
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }),
  );
});

test('Batch 1 (H10): get_dashboard_state on a local-only Workspace Vault returns unclamped globalConfig', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-cp-h10-'));
  const globalVaultPath = path.join(dir, 'global-vault');
  const workspaceDir = path.join(dir, 'ws-secret');
  const wsVaultPath = path.join(dir, 'ws-vault');
  const cfgPath = path.join(dir, 'config.json');
  fs.mkdirSync(workspaceDir, { recursive: true });

  await withClearedEnvVars(MODEL_ENV_KEYS, async () =>
    withIsolatedConfigPath(cfgPath, async () => {
      const config = resolveConfig({ vaultPath: globalVaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
      const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
      service.initVault({ initGit: false });

      try {
        await handleControlPlaneAction({ service, surface: 'web-http' }, 'save_config', {
          dream: {
            llm: {
              baseUrl: 'https://api.deepseek.com/v1',
              model: 'deepseek-chat',
              apiKeyAction: 'set',
              apiKey: 'sk-test-global-h10-7777',
            },
          },
          embedding: {
            enabled: true,
            provider: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            model: 'text-embedding-3-small',
            apiKeyAction: 'set',
            apiKey: 'sk-test-global-emb-8888',
          },
        });

        const createdWs = (await handleControlPlaneAction(
          { service, surface: 'web-http' },
          'create_workspace_vault',
          {
            workspacePath: workspaceDir,
            vaultPath: wsVaultPath,
            engineMode: 'local-only',
          },
        )) as { binding: { slug: string } };

        const wsState = (await handleControlPlaneAction(
          { service, surface: 'web-http' },
          'get_dashboard_state',
          { vaultId: createdWs.binding.slug },
        )) as {
          activeVaultId: string;
          config: {
            dream: { llm: { configured: boolean; baseUrl: string } };
            embedding: { enabled: boolean; provider: string };
          };
          globalConfig?: {
            dream: { llm: { configured: boolean; baseUrl: string; model: string; hasInlineApiKey: boolean } };
            embedding: { enabled: boolean; provider: string; baseUrl: string; model: string; hasInlineApiKey: boolean };
          };
        };

        assert.equal(wsState.activeVaultId, createdWs.binding.slug);
        // Active local-only workspace vault config is clamped (remote LLM & embeddings disabled)
        assert.equal(wsState.config.dream.llm.configured, false);
        assert.equal(wsState.config.embedding.enabled, false);
        // globalConfig stays unclamped so Models & Keys editor never overwrites global settings
        const gc = wsState.globalConfig;
        assert.ok(gc, 'get_dashboard_state must expose globalConfig');
        assert.equal(gc.dream.llm.configured, true);
        assert.equal(gc.dream.llm.baseUrl, 'https://api.deepseek.com/v1');
        assert.equal(gc.dream.llm.model, 'deepseek-chat');
        assert.equal(gc.dream.llm.hasInlineApiKey, true);
        assert.equal(gc.embedding.enabled, true);
        assert.equal(gc.embedding.provider, 'openai');
        assert.equal(gc.embedding.baseUrl, 'https://api.openai.com/v1');
        assert.equal(gc.embedding.model, 'text-embedding-3-small');
        assert.equal(gc.embedding.hasInlineApiKey, true);
      } finally {
        service.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }),
  );
});

test('Batch 1 (C6/H29): Control plane Git history, archive badge, and restore/delete mutations enforce explicit includePrivate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-cp-priv-'));
  const vaultPath = path.join(dir, 'vault');
  const cfgPath = path.join(dir, 'config.json');

  await withIsolatedConfigPath(cfgPath, async () => {
    const config = resolveConfig({ vaultPath, gitAutoSnapshot: true, syncDshAgentsMd: false });
    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    service.initVault({ initGit: true });

    try {
      const publicNote = service.saveMemory({
        title: '公开测试笔记',
        content: '- [fact] PUBLIC-CONTENT-111',
        type: 'fact',
        domain: 'tech',
        mode: 'create',
      });
      const privateNote = service.saveMemory({
        title: '私密薪资账本',
        content: '- [fact] PRIVATE-SECRET-TOKEN-7788',
        type: 'fact',
        domain: 'life',
        visibility: 'private',
        mode: 'create',
      });

      // 1. C6: list_git_history hides private note by default, shows it when includePrivate=true
      const gitDefault = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'list_git_history',
        { limit: 20 },
      )) as { commits: { hash: string; files: string[] }[] };
      assert.ok(
        gitDefault.commits.every((c) => !c.files.includes(privateNote.relPath)),
        'Default list_git_history must not expose private note paths',
      );

      const gitWithPriv = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'list_git_history',
        { limit: 20, includePrivate: true },
      )) as { commits: { hash: string; files: string[] }[] };
      const privCommit = gitWithPriv.commits.find((c) => c.files.includes(privateNote.relPath));
      assert.ok(privCommit, 'Expected Git commit for private note when includePrivate=true');

      // 2. C6: git_commit_detail hides private files and redacts private diff when includePrivate=false
      const detailDefault = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'git_commit_detail',
        { hash: privCommit.hash },
      )) as { files: { path: string }[]; diff: string };
      assert.ok(!detailDefault.files.some((f) => f.path === privateNote.relPath));
      assert.ok(!detailDefault.diff.includes('PRIVATE-SECRET-TOKEN-7788'));

      const detailWithPriv = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'git_commit_detail',
        { hash: privCommit.hash, includePrivate: true },
      )) as { files: { path: string }[]; diff: string };
      assert.ok(detailWithPriv.files.some((f) => f.path === privateNote.relPath));
      assert.ok(detailWithPriv.diff.includes('PRIVATE-SECRET-TOKEN-7788'));

      // 3. C6: git_restore_file blocks private note unless includePrivate=true
      await assert.rejects(() =>
        handleControlPlaneAction({ service, surface: 'web-http' }, 'git_restore_file', {
          hash: privCommit.hash,
          relPath: privateNote.relPath,
        }),
      );
      const restoredGit = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'git_restore_file',
        {
          hash: privCommit.hash,
          relPath: privateNote.relPath,
          includePrivate: true,
        },
      )) as { relPath: string };
      assert.equal(restoredGit.relPath, privateNote.relPath);

      // 4. H29: archivedCount excludes private archived notes; restore_archive, restore_history, delete_note require explicit includePrivate
      service.deleteMemory({ target: publicNote.id, mode: 'archive' });
      const archivedPrivate = service.deleteMemory({
        target: privateNote.id,
        mode: 'archive',
        includePrivate: true,
      });
      assert.ok(archivedPrivate.archivedRelPath);

      const dashState = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'get_dashboard_state',
      )) as { archivedCount: number };
      assert.equal(dashState.archivedCount, 1, 'archivedCount badge must exclude private archived notes');

      await assert.rejects(() =>
        handleControlPlaneAction({ service, surface: 'web-http' }, 'restore_archive', {
          target: archivedPrivate.archivedRelPath,
        }),
      );
      const restoredArch = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'restore_archive',
        {
          target: archivedPrivate.archivedRelPath,
          includePrivate: true,
        },
      )) as { restored: { relPath: string } };

      const histList = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'list_history',
        { includePrivate: true, limit: 30 },
      )) as { revisions: { id: number; relPath: string; visibility: string; hasAfter: boolean }[] };
      const privRev = histList.revisions.find(
        (r) => r.visibility === 'private' && r.relPath === privateNote.relPath && r.hasAfter,
      );
      assert.ok(privRev, 'Expected private history revision');

      await assert.rejects(() =>
        handleControlPlaneAction({ service, surface: 'web-http' }, 'restore_history', {
          id: privRev.id,
          side: 'after',
        }),
      );
      await handleControlPlaneAction({ service, surface: 'web-http' }, 'restore_history', {
        id: privRev.id,
        side: 'after',
        includePrivate: true,
      });

      await assert.rejects(() =>
        handleControlPlaneAction({ service, surface: 'web-http' }, 'delete_note', {
          target: restoredArch.restored.relPath,
        }),
      );
      const deletedPriv = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'delete_note',
        {
          target: restoredArch.restored.relPath,
          includePrivate: true,
        },
      )) as { deleted: { action: string } };
      assert.equal(deletedPriv.deleted.action, 'deleted');
    } finally {
      service.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('Batch 3 Control Plane (#29, #30, #32): HTTP 413/Host-port/Sec-Fetch-Site guards, unrendered LLM preservation, and ~ expansion', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-cp-b3-'));
  const vaultPath = path.join(dir, 'vault');
  const cfgPath = path.join(dir, 'config.json');

  await withIsolatedConfigPath(cfgPath, async () => {
    saveUserConfig({
      vaultPath,
      dream: {
        enabled: true,
        llm: {
          baseUrl: 'https://llm-b3.invalid/v1',
          model: 'primary-model',
          timeoutMs: 45_000,
          maxTokens: 2048,
          reasoningEffort: 'medium',
          fastBaseUrl: 'https://fast-b3.invalid/v1',
          fastApiKeyEnv: 'OBSIDIARY_FAST_TEST_KEY',
          fastApiKey: 'sk-test-fast-secret-1234',
        },
      },
    });
    const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const service = new ObsidiaryService(config, undefined, { asyncGit: false, asyncEmbeddings: false });
    service.initVault({ initGit: false });

    const fakeHomeProject = path.join(os.homedir(), 'obsidiary-tilde-virtual-repo');
    service.saveMemory({
      title: 'Tilde Virtual Project Spec',
      content: '- [fact] Virtual repo uses tilde-expansion marker TILDE-MATCH-909',
      type: 'project',
      domain: 'project',
      project: 'tilde-proj',
      workspacePaths: [fakeHomeProject],
      mode: 'create',
    });

    const server = await startLocalUiServer({
      service,
      projectRoot: process.cwd(),
      host: '127.0.0.1',
      port: 0,
    });

    const sendRawHttp = (
      method: string,
      reqPath: string,
      headers: Record<string, string>,
      body?: string,
    ): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: server.port,
            method,
            path: reqPath,
            headers,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
            );
          },
        );
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
      });

    try {
      // 1. Non-loopback Host header rejected with 403
      const evilHost = await sendRawHttp('GET', '/health', { Host: 'evil.example:4319' });
      assert.equal(evilHost.status, 403);

      // 2. Wrong-port loopback Host header rejected with 403
      const wrongPort = server.port === 4319 ? 4320 : 4319;
      const badPortHost = await sendRawHttp('GET', '/health', { Host: `127.0.0.1:${wrongPort}` });
      assert.equal(badPortHost.status, 403);

      // 3. Cross-site Sec-Fetch-Site rejected with 403 on POST /api/action
      const crossSite = await sendRawHttp(
        'POST',
        '/api/action',
        {
          Host: `127.0.0.1:${server.port}`,
          Origin: `http://127.0.0.1:${server.port}`,
          'Sec-Fetch-Site': 'cross-site',
          'X-Obsidiary-Token': server.csrfToken,
          'Content-Type': 'application/json',
        },
        JSON.stringify({ action: 'get_dashboard_state' }),
      );
      assert.equal(crossSite.status, 403);

      // 4. Oversized body (> 1 MiB) returns 413 Payload Too Large
      const oversizedPayload = JSON.stringify({
        action: 'simulate_recall',
        params: { query: 'x'.repeat(1_150_000) },
      });
      const tooLarge = await sendRawHttp(
        'POST',
        '/api/action',
        {
          Host: `127.0.0.1:${server.port}`,
          Origin: `http://127.0.0.1:${server.port}`,
          'X-Obsidiary-Token': server.csrfToken,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(oversizedPayload)),
        },
        oversizedPayload,
      );
      assert.equal(tooLarge.status, 413);

      // 5. save_config preserves unrendered LLM fields when omitted from UI payload (#30)
      await handleControlPlaneAction({ service, surface: 'web-http' }, 'save_config', {
        dream: {
          enabled: true,
          llm: {
            baseUrl: 'https://llm-b3.invalid/v1',
            model: 'primary-model-v2',
            apiKeyAction: 'keep',
          },
        },
      });
      const persistedAfter = loadUserConfig();
      assert.equal(persistedAfter.dream?.llm?.model, 'primary-model-v2');
      assert.equal(persistedAfter.dream?.llm?.timeoutMs, 45_000);
      assert.equal(persistedAfter.dream?.llm?.maxTokens, 2048);
      assert.equal(persistedAfter.dream?.llm?.reasoningEffort, 'medium');
      assert.equal(persistedAfter.dream?.llm?.fastBaseUrl, 'https://fast-b3.invalid/v1');
      assert.equal(persistedAfter.dream?.llm?.fastApiKeyEnv, 'OBSIDIARY_FAST_TEST_KEY');
      assert.equal(persistedAfter.dream?.llm?.fastApiKey, 'sk-test-fast-secret-1234');

      // 6. simulate_recall expands leading ~ in cwd (#32)
      const tildeSim = (await handleControlPlaneAction(
        { service, surface: 'web-http' },
        'simulate_recall',
        { query: 'TILDE-MATCH-909', cwd: '~/obsidiary-tilde-virtual-repo' },
      )) as { recall: { matchedProject?: string; hits: { title: string }[] } };
      assert.equal(tildeSim.recall.matchedProject, 'tilde-proj');
      assert.ok(tildeSim.recall.hits.some((h) => h.title === 'Tilde Virtual Project Spec'));
    } finally {
      await server.close();
      service.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
