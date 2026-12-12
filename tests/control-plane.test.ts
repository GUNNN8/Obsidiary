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
import { resolveConfig } from '../src/config.js';
import { ObsidiaryService } from '../src/governance/service.js';
import {
  createEmbeddedUiRelay,
  createObsidiaryMcpServer,
  tryStartEmbeddedUiServer,
} from '../src/mcp/server.js';
import { handleControlPlaneAction } from '../src/ui/controller.js';
import { computeUiBuildFingerprint } from '../src/ui/html-loader.js';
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
