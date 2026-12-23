import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createObsidiaryMcpServer } from '../src/mcp/server.js';
import { runCli } from '../src/cli/index.js';
import {
  isLocalEndpointUrl,
  loadUserConfig,
  parseMemoryTarget,
  resolveConfig,
  resolveWorkspaceVaultConfig,
  sanitizeNoteFilename,
  saveUserConfig,
  slugify,
  toForwardSlash,
  toMemoryUri,
} from '../src/config.js';
import { runDoctorReport } from '../src/governance/doctor.js';
import { writeDreamPending } from '../src/governance/dream-gate.js';
import { resolveDreamTier } from '../src/governance/dream-llm.js';
import { runDreamWorker } from '../src/governance/dream-worker.js';
import { ObsidiaryService } from '../src/governance/service.js';
import {
  assertTargetUrisMatchVault,
  assertWriteBoundary,
  createWorkspaceVault,
  findWorkspaceVaultByCwd,
  inspectWorkspaceVaultSummaries,
  listWorkspaceVaults,
  removeWorkspaceVault,
  syncAllVaultsToObsidian,
  updateWorkspaceVault,
  WorkspaceVaultRouter,
} from '../src/governance/workspace-vaults.js';
import { registerObsidianVault } from '../src/vault/obsidian-registry.js';
import { buildPreInvocationHookOutput } from '../src/hooks/antigravity-pre-invocation.js';
import { buildSessionStartHookOutput } from '../src/hooks/antigravity-session-start.js';
import { processClaudeCodeHook } from '../src/hooks/claude-code.js';
import { runPreRecallForPrompt } from '../src/hooks/pre-recall-core.js';
import { WorkspaceVaultAccessError } from '../src/types.js';
import { handleControlPlaneAction } from '../src/ui/controller.js';

function withIsolatedConfig<T>(fn: (env: { dir: string; configPath: string; globalVaultPath: string }) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-ws-vaults-'));
  const configPath = path.join(dir, 'config.json');
  const globalVaultPath = path.join(dir, 'global-vault');
  const prevCfg = process.env.OBSIDIARY_CONFIG_PATH;
  const prevVault = process.env.OBSIDIARY_VAULT_PATH;
  const prevDisableDream = process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM;
  process.env.OBSIDIARY_CONFIG_PATH = configPath;
  process.env.OBSIDIARY_VAULT_PATH = globalVaultPath;
  process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM = '1';

  saveUserConfig({ vaultPath: globalVaultPath });
  const initSvc = new ObsidiaryService(
    resolveConfig({ vaultPath: globalVaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false }),
  );
  initSvc.initVault({ initGit: false });
  initSvc.close();

  const cleanup = () => {
    if (prevCfg === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfg;
    if (prevVault === undefined) delete process.env.OBSIDIARY_VAULT_PATH;
    else process.env.OBSIDIARY_VAULT_PATH = prevVault;
    if (prevDisableDream === undefined) delete process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM;
    else process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM = prevDisableDream;
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return Promise.resolve()
    .then(() => fn({ dir, configPath, globalVaultPath }))
    .finally(cleanup);
}

function parseToolJson(result: unknown): Record<string, unknown> {
  const res = result as { content: { type: string; text: string }[]; isError?: boolean };
  return JSON.parse(res.content[0]!.text) as Record<string, unknown>;
}

test('Stage 23A: 1-to-1 workspace vault binding, clean scaffold, scoped URI parsing, and lifecycle', async () => {
  await withIsolatedConfig(({ dir }) => {
    const wsAlpha = path.join(dir, 'workspaces', 'Secret Alpha');
    fs.mkdirSync(wsAlpha, { recursive: true });

    const created = createWorkspaceVault({ workspacePath: wsAlpha });
    assert.equal(created.created, true);
    assert.equal(created.alreadyExists, false);
    assert.equal(created.binding.slug, 'secret-alpha');
    assert.equal(created.binding.engineMode, 'inherit');
    assert.equal(created.binding.dreamMode, 'inherit');
    assert.equal(created.binding.embeddingMode, 'inherit');
    assert.equal(created.binding.strictLock, false);
    assert.ok(
      toForwardSlash(created.binding.vaultPath).startsWith(toForwardSlash(path.join(dir, 'vaults'))),
      'Default workspace vault path should live under config dir vaults/<slug>, outside the workspace repo',
    );

    // Zero footprint inside workspace repo
    assert.deepEqual(fs.readdirSync(wsAlpha), []);

    // Clean scaffold: zero global 10-Profile/ seeds, valid graph.json with MEMORY/Welcome hidden, scoped MEMORY.md heading
    assert.equal(fs.existsSync(path.join(created.binding.vaultPath, '10-Profile')), false);
    assert.equal(fs.existsSync(path.join(created.binding.vaultPath, 'Welcome.md')), true);
    assert.equal(fs.existsSync(path.join(created.binding.vaultPath, 'MEMORY.md')), true);
    const wsMemoryMd = fs.readFileSync(path.join(created.binding.vaultPath, 'MEMORY.md'), 'utf8');
    assert.ok(
      wsMemoryMd.includes('# MEMORY — Obsidiary 工作区专属热记忆索引（@secret-alpha）'),
      'Workspace vault MEMORY.md should use scoped heading instead of global heading',
    );
    assert.equal(wsMemoryMd.includes('全局热记忆指针索引'), false);
    const graphJson = JSON.parse(
      fs.readFileSync(path.join(created.binding.vaultPath, '.obsidian', 'graph.json'), 'utf8'),
    ) as { search?: string };
    assert.equal(graphJson.search, '-file:MEMORY -file:Welcome');

    // 1-to-1 guard: re-creating on same workspace or nested subfolder returns alreadyExists without overwriting
    const nested = path.join(wsAlpha, 'packages', 'core');
    fs.mkdirSync(nested, { recursive: true });
    const dup = createWorkspaceVault({ workspacePath: wsAlpha, engineMode: 'local-only' });
    assert.equal(dup.created, false);
    assert.equal(dup.alreadyExists, true);
    assert.equal(dup.binding.slug, 'secret-alpha');
    assert.equal(dup.binding.engineMode, 'inherit');

    // Nested CWD matches the bound workspace
    const matched = findWorkspaceVaultByCwd(nested);
    assert.equal(matched?.slug, 'secret-alpha');

    // Scoped URI formatting & parsing
    const scopedUri = toMemoryUri('30-Projects/secret-alpha/API Spec.md', 'secret-alpha');
    assert.equal(scopedUri, 'memory://@secret-alpha/30-Projects/secret-alpha/API Spec');
    assert.deepEqual(parseMemoryTarget(scopedUri), {
      kind: 'relPath',
      value: '30-Projects/secret-alpha/API Spec.md',
      vaultSlug: 'secret-alpha',
    });
    assert.deepEqual(parseMemoryTarget('memory://10-Profile/about-me'), {
      kind: 'relPath',
      value: '10-Profile/about-me.md',
    });

    // Update policy & unbind (keeping markdown files intact)
    const updated = updateWorkspaceVault('secret-alpha', { engineMode: 'local-only', strictLock: true });
    assert.equal(updated.engineMode, 'local-only');
    assert.equal(updated.dreamMode, 'local-only');
    assert.equal(updated.embeddingMode, 'local-only');
    assert.equal(updated.strictLock, true);

    const summaries = inspectWorkspaceVaultSummaries();
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]!.slug, 'secret-alpha');
    assert.equal(summaries[0]!.initialized, true);

    const removed = removeWorkspaceVault('secret-alpha', { deleteFiles: false });
    assert.equal(removed.removed.slug, 'secret-alpha');
    assert.equal(removed.filesDeleted, false);
    assert.equal(listWorkspaceVaults().length, 0);
    assert.equal(fs.existsSync(created.binding.vaultPath), true, 'Unbinding must keep Markdown files on disk');
  });
});

test('Stage 23B: local-only zero-cloud-egress clamp blocks remote embedding & Dream LLM calls across workspace & global Pre-Recall', async () => {
  await withIsolatedConfig(async ({ dir, globalVaultPath }) => {
    // Configure remote cloud endpoints in global config
    saveUserConfig({
      vaultPath: globalVaultPath,
      embedding: {
        enabled: true,
        provider: 'openai',
        baseUrl: 'https://remote-embed.invalid/v1',
        model: 'text-embedding-3-small',
        apiKey: 'sk-test-remote',
      },
      dream: {
        enabled: true,
        tier2HostDelegation: true,
        llm: {
          baseUrl: 'https://remote-llm.invalid/v1',
          model: 'deepseek-chat',
          apiKey: 'sk-test-remote',
        },
      },
    });

    const wsPrivate = path.join(dir, 'ws-private');
    fs.mkdirSync(wsPrivate, { recursive: true });
    const created = createWorkspaceVault({
      workspacePath: wsPrivate,
      slug: 'quant-fin',
      engineMode: 'local-only',
    });

    // 1. Config-level clamp assertions
    assert.equal(isLocalEndpointUrl('http://127.0.0.1:11434/v1'), true);
    assert.equal(isLocalEndpointUrl('http://localhost:1234/v1'), true);
    assert.equal(isLocalEndpointUrl('https://remote-embed.invalid/v1'), false);

    const resolvedLocalOnly = resolveWorkspaceVaultConfig(created.binding);
    assert.equal(resolvedLocalOnly.embedding.enabled, false, 'local-only must disable remote embedding');
    assert.equal(resolvedLocalOnly.dream.llm, undefined, 'local-only must strip remote Dream LLM');
    assert.equal(resolvedLocalOnly.dream.tier2HostDelegation, false, 'local-only must disable Tier 2 host delegation');
    assert.equal(resolvedLocalOnly.syncDshAgentsMd, false, 'workspace vault must never sync global AGENTS.md');

    // Localhost Ollama endpoint IS allowed under local-only
    const baseLocalOllama = resolveConfig({
      vaultPath: globalVaultPath,
      embedding: {
        enabled: true,
        provider: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        model: 'bge-m3',
        batchSize: 16,
        timeoutMs: 2000,
      },
    });
    const resolvedWithLocalOllama = resolveWorkspaceVaultConfig(created.binding, baseLocalOllama);
    assert.equal(resolvedWithLocalOllama.embedding.enabled, true, 'local-only should allow localhost Ollama');

    // 2. Runtime zero-egress proof via fetch spy
    const globalSvc = new ObsidiaryService(resolveConfig({ vaultPath: globalVaultPath }), undefined, {
      asyncEmbeddings: false,
      asyncGit: false,
    });
    globalSvc.saveMemory({
      title: 'TypeScript Strict Mode Preference',
      content: 'Always enable strict null checks and noUncheckedIndexedAccess across repos.',
      type: 'preference',
      domain: 'tech',
      tags: ['typescript'],
    });

    const remoteRequests: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!isLocalEndpointUrl(url)) {
        remoteRequests.push(url);
        throw new Error(`Unexpected remote egress to ${url}`);
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const router = new WorkspaceVaultRouter(globalSvc);
    try {
      const wsSvc = router.getServiceForBinding(created.binding);
      wsSvc.saveMemory({
        title: 'Quantitative Strategy Risk Threshold',
        content: 'Internal alpha drawdown stop-loss limit is 2.5% per trading day.',
        type: 'decision',
        domain: 'project',
        project: 'quant-fin',
        tags: ['quant', 'risk'],
      });

      // Hot-reloading workspace vault config must preserve local-only zero-egress clamp
      const reloadedWsCfg = wsSvc.reloadConfig();
      assert.equal(reloadedWsCfg.embedding.enabled, false, 'reloadConfig must keep local-only embedding clamped');
      assert.equal(reloadedWsCfg.dream.llm, undefined, 'reloadConfig must keep local-only remote Dream LLM clamped');

      // Local recall works via FTS5+Trigram+PPR with 0 remote HTTP calls
      const localRecall = await wsSvc.recall({ query: 'drawdown stop-loss threshold' });
      assert.ok(localRecall.hits.some((h) => h.title.includes('Risk Threshold')));

      // Pre-Recall inside local-only workspace must clamp global remote embedding too!
      const pre = await runPreRecallForPrompt({
        config: globalSvc.config,
        rawInput: 'What is our drawdown stop-loss risk threshold and TypeScript strict mode preference?',
        cwd: wsPrivate,
        workspacePaths: [wsPrivate],
        conversationId: 'session-local-only',
      });
      assert.ok(pre.injectedText, 'Pre-Recall should inject matching local & global notes');
      assert.ok(pre.injectedText.includes('[LOCAL:@quant-fin]'), 'Should recall from local workspace vault');
      assert.ok(pre.injectedText.includes('[GLOBAL]'), 'Should recall from global vault');
      assert.equal(remoteRequests.length, 0, 'Zero remote HTTP calls permitted in local-only workspace');

      // Background Dream Worker against local-only workspace vault must also make 0 remote LLM calls
      const workerRes = await runDreamWorker({
        vaultPath: created.binding.vaultPath,
        force: true,
        skipQuiescence: true,
        trigger: 'manual',
      });
      assert.notEqual(workerRes.tier, 'tier1_openai_api');
      assert.equal(remoteRequests.length, 0, 'Dream worker must make zero remote LLM calls for local-only vault');
    } finally {
      globalThis.fetch = origFetch;
      router.close(true);
    }

    // 3. Switching to inherit mode DOES use configured HTTP embedding server
    let mockEmbedCalls = 0;
    const mockServer = http.createServer((req, res) => {
      if (req.url?.includes('/embeddings')) {
        mockEmbedCalls++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [{ index: 0, embedding: [0.6, 0.8, 0, 0] }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const port = (mockServer.address() as { port: number }).port;
    try {
      saveUserConfig({
        vaultPath: globalVaultPath,
        embedding: {
          enabled: true,
          provider: 'openai',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          model: 'mock-embed',
          apiKey: 'sk-local-mock',
        },
      });
      const updated = updateWorkspaceVault('quant-fin', { engineMode: 'inherit' });
      const inheritedCfg = resolveWorkspaceVaultConfig(updated);
      assert.equal(inheritedCfg.embedding.enabled, true);
      const inheritSvc = new ObsidiaryService(inheritedCfg);
      try {
        await inheritSvc.syncEmbeddings({ force: true });
        assert.ok(mockEmbedCalls >= 1, 'inherit mode should call configured embedding endpoint');
      } finally {
        inheritSvc.close();
      }
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });
});

test('Stage 23C: Dual-vault routing, bidirectional anti-contamination, URI mismatch, cross-workspace unlock, and strictLock', async () => {
  await withIsolatedConfig(({ dir, globalVaultPath }) => {
    const wsAlpha = path.join(dir, 'ws-alpha');
    const wsBeta = path.join(dir, 'ws-beta');
    const wsUnbound = path.join(dir, 'ws-unbound');
    fs.mkdirSync(wsAlpha, { recursive: true });
    fs.mkdirSync(wsBeta, { recursive: true });
    fs.mkdirSync(wsUnbound, { recursive: true });

    const alpha = createWorkspaceVault({ workspacePath: wsAlpha, slug: 'alpha' }).binding;
    const beta = createWorkspaceVault({ workspacePath: wsBeta, slug: 'beta', strictLock: true }).binding;

    const globalSvc = new ObsidiaryService(resolveConfig({ vaultPath: globalVaultPath }));
    const router = new WorkspaceVaultRouter(globalSvc);
    try {
      // 1. Unbound workspace defaults to global for both read & write
      const unboundWrite = router.resolveAccess({ cwd: wsUnbound, operation: 'write' });
      assert.equal(unboundWrite.vaultSlug, 'global');

      // 2. Inside bound workspace, omitting `vault` on write throws VAULT_REQUIRED_IN_WORKSPACE
      assert.throws(
        () => router.resolveAccess({ cwd: wsAlpha, operation: 'write' }),
        (err: unknown) => err instanceof WorkspaceVaultAccessError && err.code === 'VAULT_REQUIRED_IN_WORKSPACE',
      );

      // Explicit vault='alpha' and vault='global' both succeed inside wsAlpha
      assert.equal(router.resolveAccess({ vault: 'alpha', cwd: wsAlpha, operation: 'write' }).vaultSlug, 'alpha');
      assert.equal(router.resolveAccess({ vault: 'global', cwd: wsAlpha, operation: 'write' }).vaultSlug, 'global');

      // 3. Cross-workspace isolation & unlock
      // Outside wsAlpha (or inside wsBeta), targeting alpha without crossWorkspace=true is blocked
      assert.throws(
        () => router.resolveAccess({ vault: 'alpha', cwd: wsUnbound, operation: 'read' }),
        (err: unknown) => err instanceof WorkspaceVaultAccessError && err.code === 'CROSS_WORKSPACE_FORBIDDEN',
      );
      assert.throws(
        () => router.resolveAccess({ vault: 'alpha', cwd: wsBeta, operation: 'write' }),
        (err: unknown) => err instanceof WorkspaceVaultAccessError && err.code === 'CROSS_WORKSPACE_FORBIDDEN',
      );

      // With crossWorkspace=true, non-strict alpha unlocks for both read & write
      assert.equal(
        router.resolveAccess({ vault: 'alpha', cwd: wsUnbound, crossWorkspace: true, operation: 'write' }).vaultSlug,
        'alpha',
      );

      // Strict-locked beta refuses crossWorkspace=true from outside, but works from inside wsBeta
      assert.throws(
        () => router.resolveAccess({ vault: 'beta', cwd: wsUnbound, crossWorkspace: true, operation: 'read' }),
        (err: unknown) => err instanceof WorkspaceVaultAccessError && err.code === 'STRICT_LOCK_FORBIDDEN',
      );
      assert.equal(
        router.resolveAccess({ vault: 'beta', cwd: wsBeta, operation: 'write' }).vaultSlug,
        'beta',
      );

      // 4. Bidirectional anti-contamination guardrails
      // Local -> Global blocked via project === bound slug
      assert.throws(
        () =>
          assertWriteBoundary({
            targetVaultSlug: 'global',
            title: 'Deployment Secret',
            project: 'alpha',
            content: 'Regular note',
          }),
        (err: unknown) => err instanceof WorkspaceVaultAccessError && err.code === 'CROSS_BOUNDARY_WRITE_BLOCKED',
      );
      // Local -> Global blocked via workspacePaths inside bound workspace
      assert.throws(
        () =>
          assertWriteBoundary({
            targetVaultSlug: 'global',
            title: 'Repo Note',
            workspacePaths: [path.join(wsAlpha, 'src')],
          }),
        (err: unknown) => err instanceof WorkspaceVaultAccessError && err.code === 'CROSS_BOUNDARY_WRITE_BLOCKED',
      );
      // Local -> Global blocked via body referencing bound workspace path (both backslash & forward slash)
      assert.throws(
        () =>
          assertWriteBoundary({
            targetVaultSlug: 'global',
            title: 'Leaked Path',
            content: `Config lives in ${wsAlpha.replace(/\//g, '\\')}\\secrets.env`,
          }),
        (err: unknown) => err instanceof WorkspaceVaultAccessError && err.code === 'CROSS_BOUNDARY_WRITE_BLOCKED',
      );
      // Global -> Local blocked for profile domain or preference type
      assert.throws(
        () =>
          assertWriteBoundary({
            targetVaultSlug: 'alpha',
            title: 'My Profile',
            domain: 'profile',
            type: 'profile',
          }),
        (err: unknown) => err instanceof WorkspaceVaultAccessError && err.code === 'CROSS_BOUNDARY_WRITE_BLOCKED',
      );
      assert.throws(
        () =>
          assertWriteBoundary({
            targetVaultSlug: 'alpha',
            title: 'Coding Style Preference',
            domain: 'tech',
            type: 'preference',
          }),
        (err: unknown) => err instanceof WorkspaceVaultAccessError && err.code === 'CROSS_BOUNDARY_WRITE_BLOCKED',
      );

      // Clean global write and clean local project write both pass
      assert.doesNotThrow(() =>
        assertWriteBoundary({
          targetVaultSlug: 'global',
          title: 'General Node Pattern',
          domain: 'tech',
          type: 'concept',
          content: 'Use AbortSignal.timeout for fetch calls.',
        }),
      );
      assert.doesNotThrow(() =>
        assertWriteBoundary({
          targetVaultSlug: 'alpha',
          title: 'Alpha Settlement Engine',
          domain: 'project',
          type: 'decision',
          project: 'alpha',
          content: 'Batch clearing runs at 00:00 UTC.',
        }),
      );

      // 5. URI Vault Mismatch block
      assert.throws(
        () => assertTargetUrisMatchVault([`memory://@${alpha.slug}/30-Projects/alpha/Spec`], 'global'),
        (err: unknown) => err instanceof WorkspaceVaultAccessError && err.code === 'URI_VAULT_MISMATCH',
      );
      assert.throws(
        () => assertTargetUrisMatchVault([`memory://@${beta.slug}/30-Projects/beta/Spec`], 'alpha'),
        (err: unknown) => err instanceof WorkspaceVaultAccessError && err.code === 'URI_VAULT_MISMATCH',
      );
      assert.doesNotThrow(() =>
        assertTargetUrisMatchVault([`memory://@${alpha.slug}/30-Projects/alpha/Spec`], 'alpha'),
      );
    } finally {
      router.close(true);
    }
  });
});

test('Stage 23D: Hooks (Antigravity & Claude Code) inject dual vaults inside workspace and stay completely invisible outside', async () => {
  await withIsolatedConfig(async ({ dir, globalVaultPath }) => {
    const wsSecret = path.join(dir, 'ws-stealth');
    const wsOther = path.join(dir, 'ws-public');
    fs.mkdirSync(wsSecret, { recursive: true });
    fs.mkdirSync(wsOther, { recursive: true });

    const binding = createWorkspaceVault({ workspacePath: wsSecret, slug: 'stealth-proj' }).binding;
    const globalSvc = new ObsidiaryService(resolveConfig({ vaultPath: globalVaultPath }));
    const router = new WorkspaceVaultRouter(globalSvc);
    try {
      globalSvc.saveMemory({
        title: 'Global Editor Theme',
        content: 'User prefers dark neutral editorial themes for dashboards.',
        type: 'preference',
        domain: 'profile',
      });
      const wsSvc = router.getServiceForBinding(binding);
      wsSvc.saveMemory({
        title: 'Stealth Encryption Key Derivation',
        content: 'Project stealth-proj uses Argon2id with 64MiB memory cost for local envelopes.',
        type: 'decision',
        domain: 'project',
        project: 'stealth-proj',
        tags: ['argon2id', 'stealth'],
      });
    } finally {
      router.close(true);
    }

    // Antigravity SessionStart inside wsSecret -> dual sections
    const insideAgStart = buildSessionStartHookOutput({ workspacePaths: [wsSecret] }, globalVaultPath);
    const insideAgPrompt = insideAgStart.injectSteps?.[0]?.systemMessage.systemMessage ?? '';
    assert.ok(insideAgPrompt.includes('Obsidiary Long-Term Memory Active'), 'Should include Global Vault section');
    assert.ok(insideAgPrompt.includes('Obsidiary Workspace Vault Active'), 'Should include Workspace Vault section');
    assert.ok(insideAgPrompt.includes('vault: "stealth-proj"'), 'Should expose workspace vault slug');
    assert.ok(insideAgPrompt.includes('Stealth Encryption Key Derivation'), 'Should include local MEMORY.md entries');

    // Antigravity SessionStart outside wsSecret -> zero trace of stealth-proj
    const outsideAgStart = buildSessionStartHookOutput({ workspacePaths: [wsOther] }, globalVaultPath);
    const outsideAgPrompt = outsideAgStart.injectSteps?.[0]?.systemMessage.systemMessage ?? '';
    assert.equal(outsideAgPrompt.includes('stealth-proj'), false, 'Non-workspace SessionStart must hide workspace vaults');
    assert.equal(outsideAgPrompt.includes('Stealth Encryption'), false);

    // Antigravity PreInvocation inside wsSecret recalls local note; outside wsSecret stays silent
    const insideAgPre = await buildPreInvocationHookOutput(
      {
        conversationId: 'conv-in',
        lastUserInput: 'Which Argon2id memory cost does our Stealth Encryption Key Derivation use?',
        workspacePaths: [wsSecret],
      },
      globalVaultPath,
    );
    const insideAgPreText = insideAgPre.injectSteps?.[0]?.systemMessage.systemMessage ?? '';
    assert.ok(
      insideAgPreText.includes('[LOCAL:@stealth-proj]'),
      'PreInvocation inside bound workspace should tag local hits with [LOCAL:@slug]',
    );
    assert.ok(insideAgPreText.includes('Argon2id'));

    const outsideAgPre = await buildPreInvocationHookOutput(
      {
        conversationId: 'conv-out',
        lastUserInput: 'Which Argon2id memory cost does our Stealth Encryption Key Derivation use?',
        workspacePaths: [wsOther],
      },
      globalVaultPath,
    );
    assert.equal(outsideAgPre.injectSteps, undefined, 'Non-workspace PreInvocation must never leak workspace vault notes');

    // Claude Code SessionStart + UserPromptSubmit
    const ccInsideStart = await processClaudeCodeHook(
      'session-start',
      { cwd: wsSecret, session_id: 'cc-in' },
      { vaultPathOverride: globalVaultPath },
    );
    assert.ok(ccInsideStart.hookSpecificOutput?.additionalContext?.includes('stealth-proj'));

    const ccOutsidePrompt = await processClaudeCodeHook(
      'user-prompt-submit',
      {
        cwd: wsOther,
        session_id: 'cc-out',
        prompt: 'Which Argon2id memory cost does our Stealth Encryption Key Derivation use?',
      },
      { vaultPathOverride: globalVaultPath },
    );
    assert.equal(ccOutsidePrompt.hookSpecificOutput, undefined, 'Claude Code outside workspace must never leak local vault');
  });
});

test('Stage 23E: MCP stdio E2E covers memory_vault_create/list, dual bootstrap/recall, guardrails, and Control Plane + Doctor', async () => {
  await withIsolatedConfig(async ({ dir, configPath, globalVaultPath }) => {
    const wsDir = path.join(dir, 'ws-mcp-demo');
    const wsOther = path.join(dir, 'ws-other');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(wsOther, { recursive: true });

    const mcpEntry = path.resolve('dist/mcp.js');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpEntry],
      env: {
        ...process.env,
        OBSIDIARY_CONFIG_PATH: configPath,
        OBSIDIARY_VAULT_PATH: globalVaultPath,
        OBSIDIARY_DISABLE_AUTO_UI: '1',
      },
    });
    const client = new Client({ name: 'obsidiary-ws-e2e', version: '1.0.0' });

    try {
      await client.connect(transport);

      // 1. Oral creation via MCP tool
      const createdRes = parseToolJson(
        await client.callTool({
          name: 'memory_vault_create',
          arguments: { workspace_path: wsDir, slug: 'mcp-secret', engine_mode: 'local-only' },
        }),
      );
      assert.equal(createdRes.created, true);
      assert.equal(createdRes.alreadyExists, false);

      // Second creation on same workspace returns alreadyExists: true
      const dupRes = parseToolJson(
        await client.callTool({
          name: 'memory_vault_create',
          arguments: { workspace_path: wsDir },
        }),
      );
      assert.equal(dupRes.created, false);
      assert.equal(dupRes.alreadyExists, true);

      // List workspace vaults
      const listRes = parseToolJson(await client.callTool({ name: 'memory_vault_list', arguments: {} }));
      assert.equal(listRes.count, 1);

      // 2. Write without `vault` inside bound workspace fails with VAULT_REQUIRED_IN_WORKSPACE
      const omittedVaultCall = (await client.callTool({
        name: 'memory_save',
        arguments: {
          title: 'Missing Vault Target',
          content: 'Should fail because cwd is bound.',
          type: 'decision',
          domain: 'project',
          cwd: wsDir,
        },
      })) as { isError?: boolean; content: { text: string }[] };
      assert.equal(omittedVaultCall.isError, true);
      assert.ok(omittedVaultCall.content[0]!.text.includes('VAULT_REQUIRED_IN_WORKSPACE'));

      // 3. Save cleanly to local workspace vault (omitting `project` should auto-default to vault slug!) and global vault
      const localSave = parseToolJson(
        await client.callTool({
          name: 'memory_save',
          arguments: {
            title: 'MCP Secret Webhook Token Policy',
            content: 'Rotate internal HMAC signing secret every 30 days via KMS.',
            type: 'decision',
            domain: 'project',
            vault: 'mcp-secret',
            cwd: wsDir,
          },
        }),
      );
      assert.equal(localSave.vault, 'mcp-secret');
      assert.equal(
        localSave.relPath,
        '30-Projects/mcp-secret/MCP Secret Webhook Token Policy.md',
        'Omitting `project` inside workspace vault must default folder to vault slug instead of duplicating title',
      );
      assert.ok(String(localSave.uri).startsWith('memory://@mcp-secret/30-Projects/mcp-secret/'));

      const globalSave = parseToolJson(
        await client.callTool({
          name: 'memory_save',
          arguments: {
            title: 'Global KMS Best Practice',
            content: 'Never commit plaintext signing secrets into Git.',
            type: 'concept',
            domain: 'tech',
            vault: 'global',
            cwd: wsDir,
          },
        }),
      );
      assert.equal(globalSave.vault, 'global');

      // 4. Dual bootstrap, dual recall, and mixed dual-vault URI memory_read (both orders + bare fallback)
      const bootInside = parseToolJson(
        await client.callTool({ name: 'memory_bootstrap', arguments: { cwd: wsDir } }),
      );
      assert.ok(bootInside.workspaceVault, 'Bootstrap inside wsDir should include workspaceVault');

      const mixedReadLocalFirst = parseToolJson(
        await client.callTool({
          name: 'memory_read',
          arguments: {
            targets: [String(localSave.uri), String(globalSave.uri)],
            cwd: wsDir,
          },
        }),
      );
      assert.equal(mixedReadLocalFirst.vault, 'dual');
      assert.deepEqual(mixedReadLocalFirst.missing, []);
      const foundLocalFirst = mixedReadLocalFirst.found as { vault: string; title: string; meta: { project?: string } }[];
      assert.equal(foundLocalFirst.length, 2);
      assert.equal(foundLocalFirst[0]!.vault, 'mcp-secret');
      assert.equal(foundLocalFirst[0]!.meta.project, 'mcp-secret');
      assert.equal(foundLocalFirst[1]!.vault, 'global');

      const mixedReadGlobalFirst = parseToolJson(
        await client.callTool({
          name: 'memory_read',
          arguments: {
            targets: [String(globalSave.uri), String(localSave.uri)],
            cwd: wsDir,
          },
        }),
      );
      assert.equal(mixedReadGlobalFirst.vault, 'dual');
      assert.deepEqual(mixedReadGlobalFirst.missing, []);
      const foundGlobalFirst = mixedReadGlobalFirst.found as { vault: string }[];
      assert.equal(foundGlobalFirst.length, 2);
      assert.equal(foundGlobalFirst[0]!.vault, 'global');
      assert.equal(foundGlobalFirst[1]!.vault, 'mcp-secret');

      // Bare title/path fallback inside bound workspace resolves both local and global notes in one call
      const bareDualRead = parseToolJson(
        await client.callTool({
          name: 'memory_read',
          arguments: {
            targets: ['MCP Secret Webhook Token Policy', 'Global KMS Best Practice'],
            cwd: wsDir,
          },
        }),
      );
      assert.equal(bareDualRead.vault, 'dual');
      assert.deepEqual(bareDualRead.missing, []);
      assert.equal((bareDualRead.found as unknown[]).length, 2);

      // Mixed batch from outside wsDir without cross_workspace=true must still be rejected
      const blockedMixedOutside = (await client.callTool({
        name: 'memory_read',
        arguments: {
          targets: [String(globalSave.uri), String(localSave.uri)],
          cwd: wsOther,
        },
      })) as { isError?: boolean; content: { text: string }[] };
      assert.equal(blockedMixedOutside.isError, true);
      assert.ok(blockedMixedOutside.content[0]!.text.includes('CROSS_WORKSPACE_FORBIDDEN'));

      const recallInside = parseToolJson(
        await client.callTool({
          name: 'memory_recall',
          arguments: { query: 'HMAC signing secret KMS', cwd: wsDir },
        }),
      );
      assert.equal(recallInside.vault, 'dual');
      const insideHits = recallInside.hits as { vault: string; title: string }[];
      assert.ok(insideHits.some((h) => h.vault === 'mcp-secret'));
      assert.ok(insideHits.some((h) => h.vault === 'global'));

      const recallOutside = parseToolJson(
        await client.callTool({
          name: 'memory_recall',
          arguments: { query: 'HMAC signing secret KMS', cwd: wsOther },
        }),
      );
      assert.equal(recallOutside.vault, 'global');
      const outsideHits = recallOutside.hits as { vault: string; title: string }[];
      assert.equal(outsideHits.some((h) => h.vault === 'mcp-secret'), false);

      // 5. Cross-workspace explicit unlock read & delete
      const readUnlocked = parseToolJson(
        await client.callTool({
          name: 'memory_read',
          arguments: {
            targets: [String(localSave.uri)],
            vault: 'mcp-secret',
            cwd: wsOther,
            cross_workspace: true,
          },
        }),
      );
      assert.equal(readUnlocked.vault, 'mcp-secret');
      assert.equal((readUnlocked.found as unknown[]).length, 1);

      // 6. Anti-contamination: writing profile into local vault is rejected
      const badProfileToLocal = (await client.callTool({
        name: 'memory_save',
        arguments: {
          title: 'Personal Bio',
          content: 'Should never land in local vault.',
          type: 'profile',
          domain: 'profile',
          vault: 'mcp-secret',
          cwd: wsDir,
        },
      })) as { isError?: boolean; content: { text: string }[] };
      assert.equal(badProfileToLocal.isError, true);
      assert.ok(badProfileToLocal.content[0]!.text.includes('CROSS_BOUNDARY_WRITE_BLOCKED'));
    } finally {
      await client.close();
    }

    // 7. Control Plane actions + Doctor + CLI vault subcommands verification
    const globalSvc = new ObsidiaryService(resolveConfig({ vaultPath: globalVaultPath }));
    const router = new WorkspaceVaultRouter(globalSvc);
    try {
      const wsDash = (await handleControlPlaneAction(
        { service: globalSvc, router, surface: 'web-http' },
        'get_dashboard_state',
        { vaultId: 'mcp-secret' },
      )) as {
        activeVaultId: string;
        activeWorkspaceVault?: { slug: string; engineMode: string };
        workspaceVaults: { slug: string }[];
      };
      assert.equal(wsDash.activeVaultId, 'mcp-secret');
      assert.equal(wsDash.activeWorkspaceVault?.slug, 'mcp-secret');
      assert.equal(wsDash.workspaceVaults.length, 1);

      const wsRecallSim = (await handleControlPlaneAction(
        { service: globalSvc, router, surface: 'web-http' },
        'simulate_recall',
        { vaultId: 'mcp-secret', query: 'HMAC signing secret', limit: 5 },
      )) as { recall: { hits: { title: string }[] } };
      assert.ok(wsRecallSim.recall.hits.some((h) => h.title.includes('Webhook Token Policy')));

      const upd = (await handleControlPlaneAction(
        { service: globalSvc, router, surface: 'web-http' },
        'update_workspace_vault',
        { slug: 'mcp-secret', engineMode: 'inherit', strictLock: true },
      )) as { binding: { engineMode: string; strictLock: boolean } };
      assert.equal(upd.binding.engineMode, 'inherit');
      assert.equal(upd.binding.strictLock, true);

      // Doctor reports Workspace Vaults check
      const doctor = await runDoctorReport({ vaultOverride: globalVaultPath });
      const wsCheck = doctor.checks.find((c) => c.name === 'Workspace Vaults');
      assert.ok(wsCheck && wsCheck.ok, 'Doctor should report healthy Workspace Vaults check');

      // Remove via Control Plane
      const rem = (await handleControlPlaneAction(
        { service: globalSvc, router, surface: 'web-http' },
        'remove_workspace_vault',
        { slug: 'mcp-secret' },
      )) as { filesDeleted: boolean };
      assert.equal(rem.filesDeleted, false);
      assert.equal(listWorkspaceVaults().length, 0);

      // CLI vault lifecycle (create -> update -> remove)
      const cliWs = path.join(dir, 'ws-cli-check');
      fs.mkdirSync(cliWs, { recursive: true });
      const origLog = console.log;
      console.log = () => undefined;
      try {
        await runCli(['vault', 'create', cliWs, '--name', 'cli-demo', '--mode', 'local-only', '--json']);
        assert.equal(listWorkspaceVaults().length, 1);
        await runCli([
          'vault',
          'update',
          'cli-demo',
          '--dream-mode',
          'host-tier2',
          '--embedding-mode',
          'inherit',
          '--strict-lock',
          'true',
          '--json',
        ]);
        const afterUpd = listWorkspaceVaults()[0]!;
        assert.equal(afterUpd.dreamMode, 'host-tier2');
        assert.equal(afterUpd.embeddingMode, 'inherit');
        assert.equal(afterUpd.strictLock, true);
        await runCli(['vault', 'remove', 'cli-demo', '--json']);
        assert.equal(listWorkspaceVaults().length, 0);
      } finally {
        console.log = origLog;
      }
    } finally {
      router.close(true);
    }
  });
});

test('Stage 23F: Independent dreamMode (local-only|host-tier2|inherit) x embeddingMode (local-only|inherit|off) & scoped Tier 2 delegation', async () => {
  await withIsolatedConfig(async ({ dir, globalVaultPath }) => {
    saveUserConfig({
      vaultPath: globalVaultPath,
      embedding: {
        enabled: true,
        provider: 'openai',
        baseUrl: 'https://remote-embed.invalid/v1',
        model: 'text-embedding-3-small',
        apiKey: 'sk-global',
      },
      dream: {
        enabled: true,
        tier2HostDelegation: true,
        preferredHostSubagentModel: 'flash_lite',
        llm: {
          baseUrl: 'https://remote-llm.invalid/v1',
          model: 'deepseek-chat',
          apiKey: 'sk-global',
        },
      },
    });

    const wsMix = path.join(dir, 'ws-mix');
    const wsOther = path.join(dir, 'ws-other-clean');
    fs.mkdirSync(wsMix, { recursive: true });
    fs.mkdirSync(wsOther, { recursive: true });

    // 1. Default creation inherits global Dream & Embedding policies
    const created = createWorkspaceVault({ workspacePath: wsMix, slug: 'ws-t2' });
    assert.equal(created.binding.dreamMode, 'inherit');
    assert.equal(created.binding.embeddingMode, 'inherit');

    // 2. Mix: host-tier2 Dream + inherit remote Embedding
    const mix1 = updateWorkspaceVault('ws-t2', { dreamMode: 'host-tier2', embeddingMode: 'inherit' });
    const cfg1 = resolveWorkspaceVaultConfig(mix1);
    assert.equal(cfg1.dream.llm, undefined, 'host-tier2 must strip remote Tier 1 LLM');
    assert.equal(cfg1.dream.tier2HostDelegation, true, 'host-tier2 must enable Tier 2 host delegation');
    assert.equal(resolveDreamTier(cfg1).tier, 'tier2_host_subagent');
    assert.equal(cfg1.embedding.enabled, true, 'embeddingMode=inherit must reuse global remote embeddings');

    // 3. Mix: inherit Tier 1 Dream + off Embedding (disables even localhost Ollama!)
    const mix2 = updateWorkspaceVault('ws-t2', { dreamMode: 'inherit', embeddingMode: 'off' });
    const baseWithLocalOllama = resolveConfig({
      vaultPath: globalVaultPath,
      embedding: {
        enabled: true,
        provider: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        model: 'bge-m3',
        batchSize: 16,
        timeoutMs: 2000,
      },
    });
    const cfg2 = resolveWorkspaceVaultConfig(mix2, baseWithLocalOllama);
    assert.equal(resolveDreamTier(cfg2).tier, 'tier1_openai_api', 'dreamMode=inherit should inherit global Tier 1');
    assert.equal(cfg2.embedding.enabled, false, 'embeddingMode=off must disable even localhost Ollama');

    // 4. Scoped Tier 2 delegation on SessionStart (Antigravity & Claude Code) when dreamMode=host-tier2
    const t2Binding = updateWorkspaceVault('ws-t2', { dreamMode: 'host-tier2', embeddingMode: 'local-only' });
    writeDreamPending(t2Binding.vaultPath, {
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      tier: 'tier2_host_subagent',
      preferredModel: 'flash_lite',
      trigger: 'stop',
      workItemsCount: 2,
      summaries: ['重复笔记：缓存策略', '孤岛连边：发布流程'],
    });

    // Antigravity SessionStart inside wsMix emits scoped vault:'ws-t2' Tier 2 prompt
    const agIn = buildSessionStartHookOutput({ workspacePaths: [wsMix] }, globalVaultPath);
    const agInText = agIn.injectSteps?.[0]?.systemMessage.systemMessage ?? '';
    assert.ok(agInText.includes('工作区专属库 @ws-t2'), 'Antigravity SessionStart should announce workspace Tier 2');
    assert.ok(agInText.includes("vault: 'ws-t2'"), 'Antigravity Tier 2 subagent prompt must scope all MCP calls to ws-t2');
    assert.ok(agInText.includes("严禁写入 vault: 'global'"), 'Tier 2 subagent prompt must forbid global writes');

    // Outside wsMix -> zero leak of ws-t2 pending Tier 2
    const agOut = buildSessionStartHookOutput({ workspacePaths: [wsOther] }, globalVaultPath);
    const agOutText = agOut.injectSteps?.[0]?.systemMessage.systemMessage ?? '';
    assert.equal(agOutText.includes('ws-t2'), false, 'Non-workspace SessionStart must never emit ws-t2 Tier 2 prompt');

    // Claude Code SessionStart inside wsMix (with fresh unnotified pending) emits scoped Claude Agent prompt
    writeDreamPending(t2Binding.vaultPath, {
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      tier: 'tier2_host_subagent',
      preferredModel: 'flash_lite',
      trigger: 'stop',
      workItemsCount: 1,
      summaries: ['合并重复部署笔记'],
    });
    const ccIn = await processClaudeCodeHook(
      'session-start',
      { cwd: wsMix, session_id: 'cc-t2-test' },
      { vaultPathOverride: globalVaultPath },
    );
    const ccText = ccIn.hookSpecificOutput?.additionalContext ?? '';
    assert.ok(ccText.includes('工作区专属库 @ws-t2'), 'Claude Code SessionStart should announce workspace Tier 2');
    assert.ok(ccText.includes('vault: "ws-t2"'), 'Claude Code Tier 2 Agent prompt must scope all MCP calls to ws-t2');
    assert.ok(ccText.includes('model: "haiku"'), 'Claude Code Tier 2 should map flash_lite -> haiku');
  });
});

test('Stage 23G: Obsidian obsidian.json auto-registration on create, auto-unregistration on remove, sync-obsidian, and isolated-test guard', async () => {
  await withIsolatedConfig(async ({ dir, globalVaultPath }) => {
    const wsA = path.join(dir, 'ws-obs-a');
    const wsB = path.join(dir, 'ws-obs-b');
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    // 1. Safety guard: when OBSIDIARY_CONFIG_PATH is set without OBSIDIARY_OBSIDIAN_CONFIG_PATH, never touch host obsidian.json
    const skippedRes = registerObsidianVault(globalVaultPath);
    assert.equal(skippedRes.status, 'skipped');
    assert.equal(skippedRes.reason, 'isolated-test-env');

    // 2. Mock obsidian.json with an existing user vault
    const mockObsJsonPath = path.join(dir, 'obsidian', 'obsidian.json');
    fs.mkdirSync(path.dirname(mockObsJsonPath), { recursive: true });
    const existingUserVaultPath = path.join(dir, 'existing-user-vault');
    fs.mkdirSync(existingUserVaultPath, { recursive: true });
    fs.writeFileSync(
      mockObsJsonPath,
      JSON.stringify({
        vaults: {
          deadbeef12345678: { path: path.resolve(existingUserVaultPath), ts: 1700000000000, open: true },
        },
      }),
      'utf8',
    );

    const prevObsCfg = process.env.OBSIDIARY_OBSIDIAN_CONFIG_PATH;
    const prevObsRunning = process.env.OBSIDIARY_OBSIDIAN_RUNNING;
    process.env.OBSIDIARY_OBSIDIAN_CONFIG_PATH = mockObsJsonPath;
    process.env.OBSIDIARY_OBSIDIAN_RUNNING = '0';

    try {
      const readVaultPaths = () => {
        const raw = JSON.parse(fs.readFileSync(mockObsJsonPath, 'utf8')) as {
          vaults: Record<string, { path: string; ts: number; open?: boolean }>;
        };
        return raw.vaults;
      };

      // Create workspace vault A -> auto-registered in obsidian.json without setting `open: true`
      const createdA = createWorkspaceVault({ workspacePath: wsA, slug: 'obs-a' });
      assert.equal(createdA.obsidianRegistry?.status, 'registered');
      assert.equal(createdA.obsidianRegistry?.obsidianRunning, false);
      assert.ok(createdA.message.includes('已自动注册到 Obsidian 仓库列表'));

      const afterCreateA = readVaultPaths();
      assert.ok(afterCreateA.deadbeef12345678, 'Pre-existing Obsidian vault must be preserved');
      const entryA = Object.values(afterCreateA).find(
        (v) => toForwardSlash(v.path).toLowerCase() === toForwardSlash(createdA.binding.vaultPath).toLowerCase(),
      );
      assert.ok(entryA, 'Workspace vault A should be registered in obsidian.json');
      assert.equal(entryA.open, undefined, 'Newly registered vault should not force open=true');

      // Create workspace vault B while Obsidian is running -> still registers and warns about running Obsidian
      process.env.OBSIDIARY_OBSIDIAN_RUNNING = '1';
      const createdB = createWorkspaceVault({ workspacePath: wsB, slug: 'obs-b' });
      assert.equal(createdB.obsidianRegistry?.status, 'registered');
      assert.equal(createdB.obsidianRegistry?.obsidianRunning, true);
      assert.ok(createdB.message.includes('检测到 Obsidian 正在运行'));

      // Remove workspace vault A -> automatically removed from obsidian.json while keeping disk files and other vaults
      process.env.OBSIDIARY_OBSIDIAN_RUNNING = '0';
      const removedA = removeWorkspaceVault('obs-a', { deleteFiles: false });
      assert.equal(removedA.obsidianRegistry?.status, 'unregistered');
      assert.equal(removedA.obsidianRegistry?.removedCount, 1);
      assert.equal(fs.existsSync(createdA.binding.vaultPath), true, 'Disk Markdown files must stay intact');

      const afterRemoveA = readVaultPaths();
      assert.ok(afterRemoveA.deadbeef12345678, 'Pre-existing user vault must remain');
      assert.equal(
        Object.values(afterRemoveA).some(
          (v) => toForwardSlash(v.path).toLowerCase() === toForwardSlash(createdA.binding.vaultPath).toLowerCase(),
        ),
        false,
        'Removed workspace vault A must be removed from obsidian.json',
      );

      // syncAllVaultsToObsidian registers globalVaultPath + remaining workspace vault B idempotently
      const sync1 = syncAllVaultsToObsidian(resolveConfig({ vaultPath: globalVaultPath, syncDshAgentsMd: false }));
      assert.equal(sync1.status, 'synced');
      assert.equal(sync1.registered.length, 1, 'Global vault should be newly registered');
      assert.equal(sync1.alreadyPresent.length, 1, 'Workspace vault B should already be present');

      const sync2 = syncAllVaultsToObsidian(resolveConfig({ vaultPath: globalVaultPath, syncDshAgentsMd: false }));
      assert.equal(sync2.status, 'up-to-date');
      assert.equal(sync2.registered.length, 0);
      assert.equal(sync2.alreadyPresent.length, 2);

      // Control Plane sync_obsidian_vaults action works end-to-end
      const globalSvc = new ObsidiaryService(resolveConfig({ vaultPath: globalVaultPath }));
      try {
        const uiSync = (await handleControlPlaneAction(
          { service: globalSvc, surface: 'web-http' },
          'sync_obsidian_vaults',
          {},
        )) as { status: string; alreadyPresent: string[] };
        assert.equal(uiSync.status, 'up-to-date');
        assert.equal(uiSync.alreadyPresent.length, 2);
      } finally {
        globalSvc.close();
      }
    } finally {
      if (prevObsCfg === undefined) delete process.env.OBSIDIARY_OBSIDIAN_CONFIG_PATH;
      else process.env.OBSIDIARY_OBSIDIAN_CONFIG_PATH = prevObsCfg;
      if (prevObsRunning === undefined) delete process.env.OBSIDIARY_OBSIDIAN_RUNNING;
      else process.env.OBSIDIARY_OBSIDIAN_RUNNING = prevObsRunning;
    }
  });
});

test('Batch 1 Security (C5 & H2): fastBaseUrl clamping, doctor workspace clamping, nested path rejection, strictLock hiding/anti-spoofing, and Chinese boundary guard', async () => {
  await withIsolatedConfig(async ({ dir, globalVaultPath }) => {
    // 1. C5: local-only strips remote fastBaseUrl/fastApiKey/fastApiKeyEnv while preserving local baseUrl,
    //    and runDoctorReport enforces workspace vault clamping for both @slug and bound vaultPath.
    saveUserConfig({
      vaultPath: globalVaultPath,
      embedding: {
        enabled: true,
        provider: 'openai',
        baseUrl: 'https://remote-embed.invalid/v1',
        model: 'text-embedding-3-small',
        apiKey: 'sk-remote-emb',
      },
      dream: {
        enabled: true,
        tier2HostDelegation: true,
        llm: {
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'qwen2.5:7b',
          fastBaseUrl: 'https://remote-fast-llm.invalid/v1',
          fastModel: 'gpt-4o-mini',
          fastApiKey: 'sk-remote-fast',
          fastApiKeyEnv: 'OBSIDIARY_TEST_REMOTE_FAST_KEY',
        },
      },
    });

    const wsC5 = path.join(dir, 'ws-c5-local');
    fs.mkdirSync(wsC5, { recursive: true });
    const c5Binding = createWorkspaceVault({
      workspacePath: wsC5,
      slug: 'c5-local',
      engineMode: 'local-only',
    }).binding;

    const c5Cfg = resolveWorkspaceVaultConfig(c5Binding);
    assert.equal(c5Cfg.dream.llm?.baseUrl, 'http://127.0.0.1:11434/v1');
    assert.equal(c5Cfg.dream.llm?.fastBaseUrl, undefined, 'local-only must strip remote fastBaseUrl');
    assert.equal(c5Cfg.dream.llm?.fastApiKey, undefined, 'local-only must strip remote fastApiKey');
    assert.equal(c5Cfg.dream.llm?.fastApiKeyEnv, undefined, 'local-only must strip remote fastApiKeyEnv');
    const c5Tier = resolveDreamTier(c5Cfg);
    assert.equal(c5Tier.tier, 'tier1_openai_api');
    if (c5Tier.tier === 'tier1_openai_api') {
      assert.equal(c5Tier.fastTarget.baseUrl, 'http://127.0.0.1:11434/v1');
      assert.equal(c5Tier.consolidationTarget.baseUrl, 'http://127.0.0.1:11434/v1');
    }

    const doctorBySlug = await runDoctorReport({ vaultOverride: '@c5-local' });
    const doctorByPath = await runDoctorReport({ vaultOverride: c5Binding.vaultPath });
    for (const doc of [doctorBySlug, doctorByPath]) {
      assert.equal(doc.dreamTier.tier, 'tier1_openai_api');
      if (doc.dreamTier.tier === 'tier1_openai_api') {
        assert.equal(doc.dreamTier.fastTarget.baseUrl, 'http://127.0.0.1:11434/v1');
      }
      const embCheck = doc.checks.find((c) => c.id === 'embeddings');
      assert.ok(embCheck?.detail.startsWith('Disabled'), 'Doctor on local-only vault must clamp remote embeddings');
    }

    // 2. H2: Bidirectional nested workspacePath and vaultPath rejection (including symlink/junction canonicalization)
    const wsParent = path.join(dir, 'nest-parent');
    const wsChild = path.join(wsParent, 'child-ws');
    const wsGrandchild = path.join(wsChild, 'sub');
    fs.mkdirSync(wsGrandchild, { recursive: true });
    const vaultParent = path.join(dir, 'custom-vaults');
    const vaultChild = path.join(vaultParent, 'child-vault');
    fs.mkdirSync(vaultParent, { recursive: true });

    const childCreated = createWorkspaceVault({
      workspacePath: wsChild,
      slug: 'nest-child',
      vaultPath: vaultChild,
    });
    assert.equal(childCreated.created, true);

    // Child workspace inside bound workspace -> rejected
    assert.throws(
      () => createWorkspaceVault({ workspacePath: wsGrandchild, slug: 'nest-grandchild' }),
      /嵌套重叠/,
    );
    // Parent workspace enclosing bound workspace -> rejected
    assert.throws(
      () => createWorkspaceVault({ workspacePath: wsParent, slug: 'nest-parent' }),
      /嵌套重叠/,
    );

    const wsOther = path.join(dir, 'ws-other-valid');
    fs.mkdirSync(wsOther, { recursive: true });
    // vaultPath inside globalVaultPath or enclosing globalVaultPath -> rejected
    assert.throws(
      () =>
        createWorkspaceVault({
          workspacePath: wsOther,
          slug: 'bad-vault-in-global',
          vaultPath: path.join(globalVaultPath, 'nested'),
        }),
      /全局公共 Vault/,
    );
    assert.throws(
      () =>
        createWorkspaceVault({
          workspacePath: wsOther,
          slug: 'bad-vault-enclosing-global',
          vaultPath: dir,
        }),
      /全局公共 Vault/,
    );
    // vaultPath inside or enclosing existing workspace vault -> rejected
    assert.throws(
      () =>
        createWorkspaceVault({
          workspacePath: wsOther,
          slug: 'bad-vault-in-ws',
          vaultPath: path.join(vaultChild, 'sub-vault'),
        }),
      /冲突或嵌套重叠|相同或存在嵌套重叠/,
    );
    assert.throws(
      () =>
        createWorkspaceVault({
          workspacePath: wsOther,
          slug: 'bad-vault-enclosing-ws',
          vaultPath: vaultParent,
        }),
      /冲突或嵌套重叠|相同或存在嵌套重叠/,
    );

    // Symlink / Windows junction canonicalization prevents escaping nesting guard
    const wsAliasLink = path.join(dir, 'ws-child-link');
    fs.symlinkSync(wsChild, wsAliasLink, process.platform === 'win32' ? 'junction' : 'dir');
    const dupViaLink = createWorkspaceVault({ workspacePath: wsAliasLink });
    assert.equal(dupViaLink.alreadyExists, true);
    assert.equal(dupViaLink.binding.slug, 'nest-child');
    assert.throws(
      () => createWorkspaceVault({ workspacePath: path.join(wsAliasLink, 'sub'), slug: 'via-link-sub' }),
      /嵌套重叠/,
    );

    // 3. H2: strictLock anti-spoofing, workspacePaths non-unlock, error message redaction, and process.cwd() write consistency
    const wsLocked = path.join(dir, 'ws-strict-locked');
    fs.mkdirSync(wsLocked, { recursive: true });
    const lockedBinding = createWorkspaceVault({
      workspacePath: wsLocked,
      slug: 'strict-vault',
      strictLock: true,
    }).binding;

    const globalSvc = new ObsidiaryService(
      resolveConfig({ vaultPath: globalVaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false }),
      undefined,
      { asyncGit: false, asyncEmbeddings: false },
    );
    const router = new WorkspaceVaultRouter(globalSvc);

    try {
      // Note metadata `workspacePaths` MUST NOT unlock a strictLock vault
      assert.throws(
        () =>
          router.resolveAccess({
            vault: 'strict-vault',
            cwd: wsOther,
            workspacePaths: [wsLocked],
            crossWorkspace: true,
            operation: 'read',
          }),
        (err: unknown) => {
          assert.ok(err instanceof WorkspaceVaultAccessError);
          assert.equal(err.code, 'STRICT_LOCK_FORBIDDEN');
          assert.equal(
            err.message.includes(lockedBinding.workspacePath),
            false,
            'STRICT_LOCK_FORBIDDEN must not leak target workspacePath',
          );
          return true;
        },
      );
      assert.throws(
        () =>
          router.resolveAccess({
            vault: 'strict-vault',
            workspacePaths: [wsLocked],
            operation: 'read',
          }),
        (err: unknown) =>
          err instanceof WorkspaceVaultAccessError && err.code === 'STRICT_LOCK_FORBIDDEN',
      );

      // Server running inside another bound workspace (`wsC5`):
      // (a) Omitting cwd + vault on write triggers VAULT_REQUIRED_IN_WORKSPACE consistently with reads
      // (b) Forged caller `cwd: wsLocked` cannot spoof into strictLock `strict-vault`
      const prevCwd = process.cwd();
      process.chdir(wsC5);
      try {
        assert.throws(
          () => router.resolveAccess({ operation: 'write' }),
          (err: unknown) =>
            err instanceof WorkspaceVaultAccessError && err.code === 'VAULT_REQUIRED_IN_WORKSPACE',
        );
        assert.throws(
          () => router.resolveAccess({ vault: 'strict-vault', cwd: wsLocked, operation: 'read' }),
          (err: unknown) =>
            err instanceof WorkspaceVaultAccessError && err.code === 'STRICT_LOCK_FORBIDDEN',
        );
      } finally {
        process.chdir(prevCwd);
      }

      // 4. H2: Chinese punctuation & why/howToApply in assertWriteBoundary
      for (const sample of [
        `项目代码位于${wsChild}，禁止写入全局库。`,
        `说明（${wsChild}）补充`,
        `归属【${wsChild}】配置`,
        `目录：${wsChild}；请核对！`,
      ]) {
        assert.throws(
          () =>
            assertWriteBoundary({
              targetVaultSlug: 'global',
              title: 'Boundary Check',
              content: sample,
            }),
          (err: unknown) =>
            err instanceof WorkspaceVaultAccessError && err.code === 'CROSS_BOUNDARY_WRITE_BLOCKED',
          `Expected Chinese boundary punctuation to catch: ${sample}`,
        );
      }
      assert.throws(
        () =>
          assertWriteBoundary({
            targetVaultSlug: 'global',
            title: 'Feedback Rule',
            why: `只针对${wsChild}。`,
          }),
        (err: unknown) =>
          err instanceof WorkspaceVaultAccessError && err.code === 'CROSS_BOUNDARY_WRITE_BLOCKED',
      );
      assert.throws(
        () =>
          assertWriteBoundary({
            targetVaultSlug: 'global',
            title: 'Feedback Rule',
            howToApply: `在${wsChild}、子模块生效`,
          }),
        (err: unknown) =>
          err instanceof WorkspaceVaultAccessError && err.code === 'CROSS_BOUNDARY_WRITE_BLOCKED',
      );
      // Sibling folder prefix must NOT false-positive
      assert.doesNotThrow(() =>
        assertWriteBoundary({
          targetVaultSlug: 'global',
          title: 'Sibling Path',
          content: `参考目录 ${wsChild}-other 公开样例`,
        }),
      );

      // 5. H2: MCP memory_vault_list hides strictLock vaults from other workspaces and shows them inside their workspace;
      //    memory_save (why/how_to_apply) and memory_merge enforce assertWriteBoundary.
      const mcpServer = createObsidiaryMcpServer(globalSvc, { router });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: 'obsidiary-h2-test', version: '1.0.0' });
      await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
      try {
        const listDefault = parseToolJson(
          await mcpClient.callTool({ name: 'memory_vault_list', arguments: {} }),
        ) as { workspaceVaults: { slug: string }[] };
        assert.equal(
          listDefault.workspaceVaults.some((v) => v.slug === 'strict-vault'),
          false,
          'strictLock vault must be hidden from memory_vault_list outside its workspace',
        );
        assert.ok(listDefault.workspaceVaults.some((v) => v.slug === 'c5-local'));

        const listFromOther = parseToolJson(
          await mcpClient.callTool({ name: 'memory_vault_list', arguments: { cwd: wsC5 } }),
        ) as { workspaceVaults: { slug: string }[] };
        assert.equal(
          listFromOther.workspaceVaults.some((v) => v.slug === 'strict-vault'),
          false,
        );

        const listFromLocked = parseToolJson(
          await mcpClient.callTool({ name: 'memory_vault_list', arguments: { cwd: wsLocked } }),
        ) as { workspaceVaults: { slug: string }[] };
        assert.equal(
          listFromLocked.workspaceVaults.some((v) => v.slug === 'strict-vault'),
          true,
          'strictLock vault should be visible when memory_vault_list is called from inside its bound workspace',
        );

        // memory_save checks why & how_to_apply against workspace boundary
        const badWhySave = (await mcpClient.callTool({
          name: 'memory_save',
          arguments: {
            title: 'Leaked Why Rule',
            content: 'General tip',
            why: `规则来自${wsChild}，仅供内部使用`,
            type: 'feedback',
            domain: 'tech',
            vault: 'global',
          },
        })) as { isError?: boolean; content: { text: string }[] };
        assert.equal(badWhySave.isError, true);
        assert.ok(badWhySave.content[0]!.text.includes('CROSS_BOUNDARY_WRITE_BLOCKED'));

        // memory_merge enforces assertWriteBoundary on summary & add_observations
        const wNote = parseToolJson(
          await mcpClient.callTool({
            name: 'memory_save',
            arguments: {
              title: 'Merge Winner Public',
              content: 'Public winner content',
              type: 'fact',
              domain: 'tech',
              vault: 'global',
            },
          }),
        );
        const lNote = parseToolJson(
          await mcpClient.callTool({
            name: 'memory_save',
            arguments: {
              title: 'Merge Loser Public',
              content: 'Public loser content',
              type: 'fact',
              domain: 'tech',
              vault: 'global',
            },
          }),
        );
        const badMerge = (await mcpClient.callTool({
          name: 'memory_merge',
          arguments: {
            winner: wNote.id as string,
            loser: lNote.id as string,
            vault: 'global',
            summary: `合并自（${wsChild}）的私密说明`,
          },
        })) as { isError?: boolean; content: { text: string }[] };
        assert.equal(badMerge.isError, true);
        assert.ok(badMerge.content[0]!.text.includes('CROSS_BOUNDARY_WRITE_BLOCKED'));
      } finally {
        await mcpClient.close();
        await mcpServer.close();
      }
    } finally {
      router.close(true);
    }
  });
});

test('Batch 2 Security (H7, H14, H21): workspace DB isolation from global env overrides, corrupt config.json protection, and dotfile/reserved filename safety', async () => {
  await withIsolatedConfig(({ dir, configPath, globalVaultPath }) => {
    // 1. H7: Global OBSIDIARY_INDEX_PATH and OBSIDIARY_HISTORY_PATH MUST NEVER leak into Workspace Vault configs
    const wsH7 = path.join(dir, 'ws-h7-isolation');
    fs.mkdirSync(wsH7, { recursive: true });
    const h7Binding = createWorkspaceVault({
      workspacePath: wsH7,
      slug: 'h7-iso',
    }).binding;

    const prevIndexEnv = process.env.OBSIDIARY_INDEX_PATH;
    const prevHistoryEnv = process.env.OBSIDIARY_HISTORY_PATH;
    const globalOverrideIndex = path.join(dir, 'global-override-index.sqlite');
    const globalOverrideHistory = path.join(dir, 'global-override-history.sqlite');
    process.env.OBSIDIARY_INDEX_PATH = globalOverrideIndex;
    process.env.OBSIDIARY_HISTORY_PATH = globalOverrideHistory;
    try {
      const globalCfg = resolveConfig({ vaultPath: globalVaultPath });
      assert.equal(path.resolve(globalCfg.indexPath), path.resolve(globalOverrideIndex));
      assert.equal(path.resolve(globalCfg.history.historyPath), path.resolve(globalOverrideHistory));

      const wsCfg = resolveWorkspaceVaultConfig(h7Binding, globalCfg);
      const expectedWsIndex = path.resolve(h7Binding.vaultPath, '.obsidiary', 'index.sqlite');
      const expectedWsHistory = path.resolve(h7Binding.vaultPath, '.obsidiary', 'history.sqlite');
      assert.equal(
        path.resolve(wsCfg.indexPath),
        expectedWsIndex,
        'Workspace vault indexPath must stay inside binding.vaultPath/.obsidiary/ even when OBSIDIARY_INDEX_PATH is set',
      );
      assert.equal(
        path.resolve(wsCfg.history.historyPath),
        expectedWsHistory,
        'Workspace vault historyPath must stay inside binding.vaultPath/.obsidiary/ even when OBSIDIARY_HISTORY_PATH is set',
      );
      assert.notEqual(path.resolve(wsCfg.indexPath), path.resolve(globalCfg.indexPath));
      assert.notEqual(path.resolve(wsCfg.history.historyPath), path.resolve(globalCfg.history.historyPath));

      // Saving into workspace vault writes to workspace DB, never polluting global override DB
      const wsSvc = new ObsidiaryService(wsCfg, undefined, { asyncGit: false, asyncEmbeddings: false });
      try {
        wsSvc.saveMemory({
          title: 'Workspace H7 Note',
          content: 'Must stay isolated inside h7-iso SQLite DB.',
          type: 'decision',
          domain: 'project',
          project: 'h7-iso',
        });
        assert.equal(fs.existsSync(expectedWsIndex), true);
        assert.equal(fs.existsSync(expectedWsHistory), true);
      } finally {
        wsSvc.close();
      }
    } finally {
      if (prevIndexEnv === undefined) delete process.env.OBSIDIARY_INDEX_PATH;
      else process.env.OBSIDIARY_INDEX_PATH = prevIndexEnv;
      if (prevHistoryEnv === undefined) delete process.env.OBSIDIARY_HISTORY_PATH;
      else process.env.OBSIDIARY_HISTORY_PATH = prevHistoryEnv;
    }

    // 2. H14: Corrupt non-empty config.json refuses silent overwrite in saveUserConfig while loadUserConfig stays non-throwing
    const corruptRaw = '{ "vaultPath": "valid-before-truncation", broken json ';
    fs.writeFileSync(configPath, corruptRaw, 'utf8');
    assert.deepEqual(loadUserConfig(), {}, 'Read-only loadUserConfig must remain fail-safe on corrupt JSON');
    assert.throws(
      () => saveUserConfig({ gitAutoSnapshot: true }),
      /corrupt config file/i,
      'saveUserConfig must refuse to overwrite corrupt non-empty config.json',
    );
    assert.equal(
      fs.readFileSync(configPath, 'utf8'),
      corruptRaw,
      'Corrupt config.json bytes must remain untouched so user can recover keys/bindings',
    );

    // Non-object JSON (e.g. array) is also rejected by saveUserConfig
    fs.writeFileSync(configPath, '["unexpected-array"]', 'utf8');
    assert.throws(() => saveUserConfig({ gitAutoSnapshot: false }), /corrupt config file/i);
    assert.equal(fs.readFileSync(configPath, 'utf8'), '["unexpected-array"]');

    // Whitespace-only empty config.json IS allowed to be initialized cleanly
    fs.writeFileSync(configPath, '   \n  ', 'utf8');
    saveUserConfig({ vaultPath: globalVaultPath, gitAutoSnapshot: false });
    assert.equal(loadUserConfig().vaultPath, globalVaultPath);

    // 3. H21: Leading-dot titles, Windows reserved stems with extensions, and reserved slugs
    assert.equal(sanitizeNoteFilename('.env configuration'), 'env configuration');
    assert.equal(sanitizeNoteFilename('...hidden.notes'), 'hidden.notes');
    assert.equal(sanitizeNoteFilename('CON.txt'), 'note-CON.txt');
    assert.equal(sanitizeNoteFilename('NUL.config'), 'note-NUL.config');
    assert.equal(sanitizeNoteFilename('aux .env'), 'note-aux .env');
    assert.equal(sanitizeNoteFilename('CON'), 'CON note');
    assert.equal(slugify('con'), 'ws-con');
    assert.equal(slugify('NUL'), 'ws-nul');
    assert.equal(slugify('LPT1'), 'ws-lpt1');
    assert.equal(slugify('COM9'), 'ws-com9');

    // Saving a dotfile-titled note creates a visible non-dotfile Markdown note that stays indexed
    const dotSvc = new ObsidiaryService(
      resolveConfig({ vaultPath: globalVaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false }),
      undefined,
      { asyncGit: false, asyncEmbeddings: false },
    );
    try {
      const savedDot = dotSvc.saveMemory({
        title: '.env configuration',
        content: 'Store runtime secrets in local environment variables rather than committing .env.',
        type: 'reference',
        domain: 'tech',
      });
      assert.equal(
        path.posix.basename(savedDot.relPath).startsWith('.'),
        false,
        `Saved filename must not start with a dot, got ${savedDot.relPath}`,
      );
      dotSvc.ensureSynced(true);
      const readBack = dotSvc.readNotes([savedDot.id]);
      assert.equal(readBack.found.length, 1, 'Dot-stripped note must remain visible after full reindex');
    } finally {
      dotSvc.close();
    }
  });
});

test('P0 workspace vault small-library Dream gate (3 & 4 notes) and memory_update metadata repair + bidirectional boundary guards', async () => {
  await withIsolatedConfig(async ({ dir, globalVaultPath }) => {
    const wsDir = path.join(dir, 'ws-small-dream');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'HANDOFF.md'), '# Handoff\n', 'utf8');
    const created = createWorkspaceVault({ workspacePath: wsDir, slug: 'small-ws' });
    const wsCfg = resolveWorkspaceVaultConfig(created.binding);
    assert.equal(wsCfg.workspacePath, created.binding.workspacePath);

    const wsSvc = new ObsidiaryService(wsCfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    try {
      // 1. Add 3 notes in workspace vault -> first Dream passes with effectiveMinChanged=1
      const w1 = wsSvc.saveMemory({
        title: 'Small Note One',
        content: 'Core note 1',
        type: 'project',
        domain: 'project',
        anchors: ['HANDOFF.md'],
      });
      wsSvc.saveMemory({ title: 'Small Note Two', content: 'Core note 2', type: 'reference', domain: 'tech' });
      wsSvc.saveMemory({ title: 'Small Note Three', content: 'Core note 3', type: 'reference', domain: 'tech' });

      const g1 = wsSvc.checkDreamGate({ minHours: 0, minChangedNotes: 5, scanThrottleMinutes: 0, recordScanThrottle: false });
      assert.equal(g1.eligible, true);
      assert.equal(g1.minChangedNotes, 1);

      const pastMs = Date.now() - 10_000;
      const d1 = wsSvc.dream({ applySafe: true, scope: 'full', nowMs: pastMs });
      assert.equal(d1.staleNotes.length, 0, 'Relative anchor HANDOFF.md resolved via vault binding workspacePath');

      // 2. After first Dream on 3-note vault: editing 1 note passes (effectiveMinChanged=1)
      wsSvc.updateMemory({ target: w1.id, summary: 'Updated core note 1' });
      const g2 = wsSvc.checkDreamGate({ minHours: 0, minChangedNotes: 5, scanThrottleMinutes: 0, recordScanThrottle: false });
      assert.equal(g2.eligible, true);
      assert.equal(g2.minChangedNotes, 1);

      // 3. With 4 evergreen notes after Dream: 1 changed note is gated (effectiveMinChanged=2), 2 passes
      const w4 = wsSvc.saveMemory({ title: 'Small Note Four', content: 'Core note 4', type: 'reference', domain: 'tech' });
      // Backdate note timestamps deterministically to avoid same-second ISO wall-clock collisions
      wsSvc.database.db.prepare("UPDATE notes SET updated = '2026-01-01T00:00:00+08:00'").run();
      wsSvc.database.db
        .prepare("INSERT INTO meta_info (key, value) VALUES ('last_dream_at', '2026-06-01T00:00:00+08:00') ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run();
      wsSvc.database.db.prepare("UPDATE notes SET updated = '2026-06-02T00:00:00+08:00' WHERE id = ?").run(w4.id);
      const g3 = wsSvc.checkDreamGate({ minHours: 0, minChangedNotes: 5, scanThrottleMinutes: 0, recordScanThrottle: false });
      assert.equal(g3.eligible, false);
      assert.equal(g3.blockedBy, 'signal_gate');
      assert.equal(g3.minChangedNotes, 2);

      wsSvc.database.db.prepare("UPDATE notes SET updated = '2026-06-02T00:00:00+08:00' WHERE id = ?").run(w1.id);
      const g4 = wsSvc.checkDreamGate({ minHours: 0, minChangedNotes: 5, scanThrottleMinutes: 0, recordScanThrottle: false });
      assert.equal(g4.eligible, true);
      assert.equal(g4.minChangedNotes, 2);

      // 4. Clearing workspace_paths and anchors via memory_update removes workspace_routes cleanly
      wsSvc.updateMemory({
        target: w1.id,
        workspacePaths: [wsDir],
        anchors: ['HANDOFF.md'],
        domain: 'project',
        project: 'small-ws',
      });
      const routesBefore = wsSvc.database.db
        .prepare('SELECT norm_path FROM workspace_routes WHERE note_id = ?')
        .all(w1.id);
      assert.equal(routesBefore.length, 1);

      wsSvc.updateMemory({
        target: w1.id,
        workspacePaths: [],
        anchors: [],
        domain: 'tech',
      });
      const routesAfter = wsSvc.database.db
        .prepare('SELECT norm_path FROM workspace_routes WHERE note_id = ?')
        .all(w1.id);
      assert.equal(routesAfter.length, 0);
      const updatedNote = wsSvc.readNotes([w1.id]).found[0]!;
      assert.equal(updatedNote.meta.domain, 'tech');
      assert.equal(updatedNote.meta.workspace_paths, undefined);
      assert.equal(updatedNote.meta.anchors, undefined);
    } finally {
      wsSvc.close();
    }

    // 5. Bidirectional assertWriteBoundary guards for memory_update payloads
    assert.throws(
      () =>
        assertWriteBoundary({
          targetVaultSlug: 'global',
          workspacePaths: [wsDir],
          project: 'small-ws',
        }),
      (err: unknown) => err instanceof WorkspaceVaultAccessError && err.code === 'CROSS_BOUNDARY_WRITE_BLOCKED',
    );
    assert.throws(
      () =>
        assertWriteBoundary({
          targetVaultSlug: 'small-ws',
          domain: 'profile',
        }),
      (err: unknown) => err instanceof WorkspaceVaultAccessError && err.code === 'CROSS_BOUNDARY_WRITE_BLOCKED',
    );
    void globalVaultPath;
  });
});
