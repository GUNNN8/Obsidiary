import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  connectTargets,
  detectInstalledAgents,
  disconnectTarget,
  inspectConnectedAgentsHealth,
  type ConnectEnvironment,
} from '../src/adapters/connect.js';
import { buildPortableNodeHookCommand } from '../src/adapters/templates.js';
import { resolveConfig, saveUserConfig, toForwardSlash } from '../src/config.js';
import {
  apply as applyDshPlugin,
  inject as dshPluginInject,
  name as dshPluginName,
  type DshAgentLike,
  type DshPluginContext,
  type DshPreStepDecisionLike,
  type DshPromptSectionDef,
  type DshUserMessageLike,
} from '../src/dsh-plugin.js';
import { readDreamPending, writeDreamPending } from '../src/governance/dream-gate.js';
import type { DreamWorkerTrigger } from '../src/governance/dream-worker.js';
import { ObsidiaryService } from '../src/governance/service.js';
import { createWorkspaceVault, WorkspaceVaultRouter } from '../src/governance/workspace-vaults.js';
import { processCodexHook } from '../src/hooks/codex.js';
import { createMcpIdleDreamScheduler } from '../src/mcp/idle-dream.js';
import { createObsidiaryMcpServer } from '../src/mcp/server.js';
import { MANAGED_FENCE_END, MANAGED_FENCE_START } from '../src/vault/hot-index.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('Stage 25A: McpIdleDreamScheduler debounces writes, throttles rescans, honors env mute & workspace policies, wires MCP writes, and closes cleanly', async () => {
  const tmp = createTempDir('obsidiary-s25-idle-dream-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  const prevDisableEnv = process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM;
  const prevSkipObs = process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY;
  process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');
  process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY = '1';
  delete process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM;

  try {
    const globalVaultPath = path.join(tmp, 'global-vault');
    const wsDir = path.join(tmp, 'ws-alpha');
    const wsVaultPath = path.join(tmp, 'ws-alpha-vault');
    fs.mkdirSync(wsDir, { recursive: true });

    saveUserConfig({
      vaultPath: globalVaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
      dream: {
        enabled: true,
        minHours: 0,
        scanThrottleMinutes: 10,
        minChangedNotes: 1,
        minPendingDaily: 1,
        quiescenceSeconds: 0,
      },
    });

    const cfg = resolveConfig({
      vaultPath: globalVaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
    });
    const svc = new ObsidiaryService(cfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    svc.initVault({ initGit: false });

    createWorkspaceVault({
      workspacePath: wsDir,
      slug: 'alpha',
      vaultPath: wsVaultPath,
      engineMode: 'inherit',
      globalConfig: cfg,
    });

    const router = new WorkspaceVaultRouter(svc);
    const wsSvc = router.resolveAccess({ vault: 'alpha', cwd: wsDir, operation: 'write' }).service;
    wsSvc.saveMemory({
      title: 'Alpha Pipeline Spec',
      type: 'decision',
      domain: 'project',
      content: 'Alpha workspace runs staged verification.',
      sourceAgent: 'test',
    });

    let fakeNow = Date.now();
    const spawnedCalls: { vaultPath: string; trigger: DreamWorkerTrigger }[] = [];
    const scheduler = createMcpIdleDreamScheduler({
      service: svc,
      router,
      idleDebounceMs: 30,
      bootDelayMs: 30,
      scanThrottleMs: 5_000,
      quiescenceSecondsOverride: 0,
      now: () => fakeNow,
      spawnWorker: (p) => {
        spawnedCalls.push({ vaultPath: p.vaultPath, trigger: p.trigger });
        return true;
      },
    });

    try {
      // 1. Env mute guard: OBSIDIARY_DISABLE_BACKGROUND_DREAM=1 silences markDirty, boot check, and direct check
      process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM = '1';
      scheduler.markDirty(globalVaultPath);
      scheduler.scheduleBootCheck();
      assert.equal(scheduler.pendingTimerCount(), 0, 'Muted scheduler must not arm timers');
      assert.equal(scheduler.checkVaultNow(globalVaultPath).reason, 'env_disabled');
      delete process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM;

      // 2. Debounce dirty writes via MCP server memory_save wiring -> single mcp_idle spawn
      const mcpServer = createObsidiaryMcpServer(svc, { router, idleDream: scheduler });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'stage25-test', version: '1.0.0' });
      await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

      try {
        await client.callTool({
          name: 'memory_save',
          arguments: {
            title: 'Stage 25 Idle Trigger Test',
            type: 'fact',
            domain: 'tech',
            vault: 'global',
            content: 'Testing MCP idle Dream write marking.',
          },
        });
        assert.equal(scheduler.pendingTimerCount(), 1, 'MCP write tool must arm dirty debounce timer');

        // Rapid second write resets debounce timer without multiplying handles
        await client.callTool({
          name: 'memory_log',
          arguments: {
            vault: 'global',
            content: 'Rapid follow-up log entry.',
          },
        });
        assert.equal(scheduler.pendingTimerCount(), 1, 'Second write must coalesce onto single per-vault timer');

        await sleep(80);
        assert.equal(spawnedCalls.length, 1, 'Debounced write should trigger exactly one mcp_idle spawn');
        assert.equal(spawnedCalls[0]!.trigger, 'mcp_idle');
        assert.equal(
          toForwardSlash(spawnedCalls[0]!.vaultPath).toLowerCase(),
          toForwardSlash(globalVaultPath).toLowerCase(),
        );

        // 3. In-memory throttle window suppresses duplicate scans
        const throttled = scheduler.checkVaultNow(globalVaultPath);
        assert.equal(throttled.checked, false);
        assert.equal(throttled.reason, 'memory_throttled');
        assert.equal(spawnedCalls.length, 1);

        // 4. Independent workspace vault check triggers separately for @alpha
        scheduler.markDirty(wsVaultPath);
        await sleep(80);
        assert.equal(spawnedCalls.length, 2, 'Workspace vault must evaluate independently of global throttle');
        assert.equal(spawnedCalls[1]!.trigger, 'mcp_idle');
        assert.equal(
          toForwardSlash(spawnedCalls[1]!.vaultPath).toLowerCase(),
          toForwardSlash(wsVaultPath).toLowerCase(),
        );

        // 5. Hot config disable stops future spawns after throttle window expires
        fakeNow += 10_000;
        saveUserConfig({ dream: { enabled: false } });
        const disabledCheck = scheduler.checkVaultNow(globalVaultPath);
        assert.equal(disabledCheck.spawned, false);
        assert.equal(disabledCheck.reason, 'dream_disabled');

        // 6. Boot check + close() clears all pending timers with zero leaks
        saveUserConfig({ dream: { enabled: true } });
        scheduler.scheduleBootCheck();
        scheduler.markDirty(globalVaultPath);
        assert.ok(scheduler.pendingTimerCount() >= 2);
        scheduler.close();
        assert.equal(scheduler.pendingTimerCount(), 0, 'close() must clear every timer immediately');
        assert.equal(scheduler.checkVaultNow(globalVaultPath).reason, 'scheduler_closed');
      } finally {
        await client.close();
        await mcpServer.close();
      }
    } finally {
      scheduler.close();
      router.close(false);
      svc.close();
    }
  } finally {
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    if (prevDisableEnv === undefined) delete process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM;
    else process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM = prevDisableEnv;
    if (prevSkipObs === undefined) delete process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY;
    else process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY = prevSkipObs;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 25B: DSH Cordis Bundle manifest, dynamic 3-section systemPrompt, agent/pre-step notice Pre-Recall + Tier 2, agent/turn-stopping, and dshAdapter upgrade', async () => {
  // 1. Validate standalone bundle manifest & ESM bridge exports
  const bundlePkgPath = path.resolve('packages/dsh-obsidiary/package.json');
  const bundlePatchPath = path.resolve('packages/dsh-obsidiary/cordis.patch.yml');
  const bundlePkg = JSON.parse(fs.readFileSync(bundlePkgPath, 'utf8')) as {
    name: string;
    engines?: { dsh?: string };
    dsh?: { bundle?: { patch?: string } };
  };
  assert.equal(bundlePkg.name, 'dsh-obsidiary');
  assert.equal(bundlePkg.engines?.dsh, '>=0.2.0 <1.0.0');
  assert.equal(bundlePkg.dsh?.bundle?.patch, './cordis.patch.yml');
  const patchText = fs.readFileSync(bundlePatchPath, 'utf8');
  assert.match(patchText, /id:\s*obsidiary-bridge/);
  assert.match(patchText, /name:\s*dsh-obsidiary/);
  assert.equal(dshPluginName, 'obsidiary-bridge');
  assert.deepEqual([...dshPluginInject], ['systemPrompt', 'agents']);

  const tmp = createTempDir('obsidiary-s25-dsh-plugin-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  const prevSkipObs = process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY;
  process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');
  process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY = '1';

  try {
    const globalVaultPath = path.join(tmp, 'global-vault');
    const wsDir = path.join(tmp, 'ws-cobalt');
    const unrelatedDir = path.join(tmp, 'unrelated-workspace');
    const wsVaultPath = path.join(tmp, 'ws-cobalt-vault');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(unrelatedDir, { recursive: true });

    saveUserConfig({
      vaultPath: globalVaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
      dream: {
        enabled: true,
        autoTriggerOnStop: true,
        autoTriggerOnSessionStart: false,
        tier2HostDelegation: true,
        minHours: 0,
        minChangedNotes: 1,
        quiescenceSeconds: 0,
      },
    });

    const cfg = resolveConfig({
      vaultPath: globalVaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
    });
    const svc = new ObsidiaryService(cfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    svc.initVault({ initGit: false });
    svc.saveMemory({
      title: 'GPU 驱动排障规范',
      type: 'fact',
      domain: 'tech',
      summary: 'Windows 混合核显模式下 Vulkan 设备索引 1 才是 GPU-1 独显',
      content: '- [gpu] 在混合核显模式下必须指定 vulkan device=1 才能命中 GPU-1 独显。',
    });
    svc.close();

    createWorkspaceVault({
      workspacePath: wsDir,
      slug: 'cobalt',
      vaultPath: wsVaultPath,
      dreamMode: 'host-tier2',
      embeddingMode: 'local-only',
      globalConfig: cfg,
    });
    const wsCfg = resolveConfig({ vaultPath: wsVaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const wsSvc = new ObsidiaryService(wsCfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    wsSvc.saveMemory({
      title: 'Cobalt 共识端口约定',
      type: 'decision',
      domain: 'project',
      summary: 'Cobalt 内部 gRPC 端口固定为 19443 并开启 mTLS',
      content: '- [port] Cobalt 服务内部 gRPC 端口固定为 19443，严禁开放明文端口。',
    });
    wsSvc.close();

    let fakeNow = Date.now();
    writeDreamPending(wsVaultPath, {
      createdAt: new Date(fakeNow).toISOString(),
      expiresAt: new Date(fakeNow + 3_600_000).toISOString(),
      tier: 'tier2_host_subagent',
      preferredModel: 'flash_lite',
      workItemsCount: 2,
      summaries: ['合并 Cobalt 重复节点', '补齐孤岛关系'],
      trigger: 'dsh_turn_stop',
    });

    // Build mock Cordis context
    const sections: DshPromptSectionDef[] = [];
    const createdHandlers: ((p: { agent: DshAgentLike }) => void | Promise<void>)[] = [];
    const disposedHandlers: ((p: { agent: DshAgentLike }) => void)[] = [];
    const preStepHandlers: ((
      p: { agent: DshAgentLike; messages: DshUserMessageLike[]; turn: number; step: number; signal?: AbortSignal },
      next: () => Promise<DshPreStepDecisionLike>,
    ) => Promise<DshPreStepDecisionLike>)[] = [];
    const turnStopHandlers: ((p: { agent: DshAgentLike; turn: number }) => void | Promise<void>)[] = [];
    const cleanups: (() => void)[] = [];
    let currentCwd = wsDir;
    const spawned: { vaultPath: string; trigger: DreamWorkerTrigger }[] = [];

    const mockCtx: DshPluginContext = {
      systemPrompt: {
        section(def) {
          sections.push(def);
        },
      },
      get(serviceName) {
        if (serviceName === 'workingDirectory') {
          return { get: () => currentCwd };
        }
        return undefined;
      },
      on(event: string, listener: unknown) {
        if (event === 'agent/created') createdHandlers.push(listener as typeof createdHandlers[number]);
        if (event === 'agent/disposed') disposedHandlers.push(listener as typeof disposedHandlers[number]);
        if (event === 'agent/pre-step') preStepHandlers.push(listener as typeof preStepHandlers[number]);
        if (event === 'agent/turn-stopping') turnStopHandlers.push(listener as typeof turnStopHandlers[number]);
      },
      effect(cb) {
        const dispose = cb();
        if (typeof dispose === 'function') cleanups.push(dispose);
      },
    };

    applyDshPlugin(mockCtx, {
      vaultPath: globalVaultPath,
      now: () => fakeNow,
      spawnWorker: (p) => {
        spawned.push({ vaultPath: p.vaultPath, trigger: p.trigger });
        return true;
      },
    });

    // 2. Verify all 3 systemPrompt sections (interpolate: false, dynamic workspace switch)
    assert.equal(sections.length, 3);
    for (const s of sections) {
      assert.equal(s.interpolate, false, `Section ${s.name} must disable template interpolation`);
      assert.ok(s.retirement && s.retirement.length > 0, `Section ${s.name} must declare retirement notice`);
    }
    const secProto = sections.find((s) => s.name === 'obsidiary:protocol')!;
    const secHot = sections.find((s) => s.name === 'obsidiary:hot-index')!;
    const secWs = sections.find((s) => s.name === 'obsidiary:workspace-index')!;
    assert.equal(secProto.order, 9100);
    assert.equal(secHot.order, 9110);
    assert.equal(secWs.order, 9120);

    let steered = false;
    const mainAgent: DshAgentLike & { steer: () => void } = {
      id: 'dsh-main-1',
      session: { header: { cwd: wsDir } },
      steer: () => {
        steered = true;
      },
    };
    for (const h of createdHandlers) await h({ agent: mainAgent });

    const hotText = typeof secHot.text === 'function' ? secHot.text({ agent: mainAgent }) : secHot.text;
    assert.match(hotText, /Obsidiary Long-Term Memory Active/);
    assert.match(hotText, /GPU 驱动排障规范/);

    const wsTextBound = typeof secWs.text === 'function' ? secWs.text({ agent: mainAgent }) : secWs.text;
    assert.match(wsTextBound, /Obsidiary Workspace Vault Active \| vault: "cobalt"/);
    assert.match(wsTextBound, /Cobalt 共识端口约定/);

    // Switch workingDirectory to unrelated folder -> workspace section returns empty string ''
    currentCwd = unrelatedDir;
    const wsTextUnbound = typeof secWs.text === 'function' ? secWs.text({ agent: mainAgent }) : secWs.text;
    assert.equal(wsTextUnbound, '', 'Unbound workspace must emit empty string for obsidiary:workspace-index');
    currentCwd = wsDir;

    // 3. Verify agent/pre-step Pre-Recall + Tier 2 notice messages (deep-frozen, placed before runtimeContext)
    const userMsg: DshUserMessageLike = {
      id: 'u-1',
      role: 'user',
      content: [{ type: 'text', text: '帮我查一下 Cobalt 内部 gRPC 端口 19443 和 mTLS 约定' }],
      source: { kind: 'user' },
    };
    const runtimeContextMsg: DshUserMessageLike = {
      id: 'rt-1',
      role: 'user',
      content: [{ type: 'text', text: '<runtime-context />' }],
      source: { kind: 'working-directory', form: 'snapshot' },
    };

    const preStepResult = await preStepHandlers[0]!(
      { agent: mainAgent, messages: [userMsg], turn: 1, step: 1 },
      async () => ({ kind: 'enter', messages: [userMsg, runtimeContextMsg] }),
    );
    assert.equal(preStepResult.kind, 'enter');
    assert.equal(preStepResult.messages[0], userMsg, 'User prompt must stay first');
    assert.equal(
      preStepResult.messages[preStepResult.messages.length - 1],
      runtimeContextMsg,
      'Runtime context must remain after injected notices',
    );

    const recallNotice = preStepResult.messages.find((m) => m.source.kind === 'obsidiary-pre-recall');
    assert.ok(recallNotice, 'Expected collapsible Pre-Recall notice message');
    assert.equal(recallNotice.source.form, 'notice');
    assert.match(recallNotice.source.summary ?? '', /已预召回 \d+ 篇记忆/);
    assert.match(recallNotice.content[0]?.text ?? '', /\[LOCAL:@cobalt\].*19443/s);
    assert.equal(Object.isFrozen(recallNotice), true, 'Injected message must be deeply frozen');
    assert.equal(Object.isFrozen(recallNotice.content), true);
    assert.equal(Object.isFrozen(recallNotice.source), true);

    const tier2Notice = preStepResult.messages.find((m) => m.source.kind === 'obsidiary-dream-tier2');
    assert.ok(tier2Notice, 'Expected Tier 2 subagent delegation notice on first turn');
    assert.equal(tier2Notice.source.form, 'notice');
    const tier2Text = tier2Notice.content[0]?.text ?? '';
    assert.match(tier2Text, /`subagent`/);
    assert.match(tier2Text, /vault: "cobalt"/);
    assert.match(tier2Text, /mcp__obsidiary__memory_dream/);
    assert.ok(!tier2Text.includes('invoke_subagent'), 'DSH Tier 2 must not leak Antigravity invoke_subagent');
    assert.ok(!tier2Text.includes('model: "haiku"'), 'DSH Tier 2 must not hardcode model names');
    assert.ok(!tier2Text.includes('flash_lite'), 'DSH Tier 2 must not hardcode Antigravity model tiers');

    // Verify 6h notification lock was marked so a second agent within 6h does not re-emit Tier 2
    const pendingAfter = readDreamPending(wsVaultPath, fakeNow);
    assert.ok(pendingAfter?.notifiedAt, 'Tier 2 handoff must record notifiedAt lock');
    const mainAgent2: DshAgentLike = { id: 'dsh-main-2', session: { header: { cwd: wsDir } } };
    const preStepSecondAgent = await preStepHandlers[0]!(
      { agent: mainAgent2, messages: [userMsg], turn: 1, step: 1 },
      async () => ({ kind: 'enter', messages: [userMsg] }),
    );
    assert.equal(preStepSecondAgent.kind, 'enter');
    assert.equal(
      preStepSecondAgent.messages.some((m) => m.source.kind === 'obsidiary-dream-tier2'),
      false,
      '6h notification lock must suppress duplicate Tier 2 delivery',
    );

    // 4. Tool continuation step (no user message) & subagent sessions skip pre-step injection
    const toolContRes = await preStepHandlers[0]!(
      { agent: mainAgent, messages: [], turn: 1, step: 2 },
      async () => ({ kind: 'enter', messages: [] }),
    );
    assert.equal(toolContRes.kind, 'enter');
    assert.equal(toolContRes.messages.length, 0);

    const subAgent: DshAgentLike = {
      id: 'dsh-sub-1',
      session: { header: { cwd: wsDir, origin: 'subagent', delegationDepth: 1 } },
    };
    const subRes = await preStepHandlers[0]!(
      { agent: subAgent, messages: [userMsg], turn: 1, step: 1 },
      async () => ({ kind: 'enter', messages: [userMsg] }),
    );
    assert.equal(subRes.kind, 'enter');
    assert.equal(subRes.messages.length, 1, 'Subagent must bypass Pre-Recall and Tier 2');

    // 5. agent/turn-stopping triggers dsh_turn_stop for main agent without steering; skips subagents
    await turnStopHandlers[0]!({ agent: subAgent, turn: 1 });
    assert.equal(spawned.length, 0, 'Subagent turn-stopping must not spawn Dream');

    await turnStopHandlers[0]!({ agent: mainAgent, turn: 1 });
    assert.equal(steered, false, 'turn-stopping must NEVER call agent.steer()');
    assert.ok(
      spawned.some((s) => s.trigger === 'dsh_turn_stop'),
      `Expected dsh_turn_stop worker spawn, got ${JSON.stringify(spawned)}`,
    );

    for (const d of disposedHandlers) d({ agent: mainAgent });
    for (const c of cleanups) c();

    // 6. Test dshAdapter connect/health/disconnect with mocked profile CLI runner & legacy AGENTS.md stripping
    const homeDir = path.join(tmp, 'home');
    const dshHome = path.join(homeDir, '.dsh');
    fs.mkdirSync(path.join(dshHome, 'profiles', 'web'), { recursive: true });
    fs.mkdirSync(path.join(dshHome, 'profiles', 'headless'), { recursive: true });
    fs.mkdirSync(path.join(dshHome, 'profiles', 'desktop'), { recursive: true });

    const writeProfilePkg = (profile: string, bundles: string[]) => {
      fs.writeFileSync(
        path.join(dshHome, 'profiles', profile, 'package.json'),
        JSON.stringify({ name: `dsh-profile-${profile}`, private: true, dsh: { profile: { bundles } } }, null, 2),
        'utf8',
      );
    };
    writeProfilePkg('web', ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']);
    writeProfilePkg('headless', ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless']);

    // Seed legacy ~/.dsh/AGENTS.md with user content + old Obsidiary fence
    const legacyDshAgents = path.join(dshHome, 'AGENTS.md');
    fs.writeFileSync(
      legacyDshAgents,
      `# My Custom DSH Rules\nKeep answers terse.\n\n${MANAGED_FENCE_START}\nold obsidiary block\n${MANAGED_FENCE_END}\n\n# Footer\nUser note.\n`,
      'utf8',
    );

    const cliInvocations: { profile: string; action: string; target: string }[] = [];
    const env: ConnectEnvironment = {
      homeDir,
      dshHome,
      geminiConfigDir: path.join(homeDir, '.gemini', 'config'),
      agentsHomeDir: path.join(homeDir, '.agents'),
      mcpEntryJs: path.resolve('dist/mcp.js'),
      hookEntryJs: path.resolve('dist/hook-session-start.js'),
      dshBundleDir: path.resolve('packages/dsh-obsidiary'),
      runDshPluginCommand: ({ profile, action, target }) => {
        cliInvocations.push({ profile, action, target });
        const pkgFile = path.join(dshHome, 'profiles', profile, 'package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8')) as {
          dependencies?: Record<string, string>;
          dsh?: { profile?: { bundles?: string[] } };
        };
        if (action === 'add') {
          pkg.dependencies = { ...(pkg.dependencies ?? {}), 'dsh-obsidiary': `link:${target}` };
          const bundles = pkg.dsh?.profile?.bundles ?? [];
          if (!bundles.includes('dsh-obsidiary')) bundles.push('dsh-obsidiary');
          pkg.dsh = { profile: { bundles } };
        } else {
          if (pkg.dependencies) delete pkg.dependencies['dsh-obsidiary'];
          if (pkg.dsh?.profile?.bundles) {
            pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => b !== 'dsh-obsidiary');
          }
        }
        fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2), 'utf8');
        return { ok: true };
      },
    };

    const [dshReport] = connectTargets({
      config: cfg,
      targets: ['dsh'],
      hotMemoryMarkdown: '# MEMORY\n',
      projectRoot: process.cwd(),
      env,
    });
    assert.equal(dshReport!.status, 'applied');
    assert.deepEqual(
      cliInvocations.map((c) => `${c.action}:${c.profile}`),
      ['add:web', 'add:headless'],
      'Should auto-install into initialized web & headless and skip desktop',
    );
    assert.ok(
      dshReport!.notes.some((n) => n.includes('--profile desktop add')),
      'Should emit gentle manual note for desktop profile',
    );

    // Verify legacy fence stripped from ~/.dsh/AGENTS.md with .bak backup and user text intact
    const cleanedAgents = fs.readFileSync(legacyDshAgents, 'utf8');
    assert.ok(!cleanedAgents.includes(MANAGED_FENCE_START), 'Legacy fence must be stripped from ~/.dsh/AGENTS.md');
    assert.ok(cleanedAgents.includes('My Custom DSH Rules'), 'User header prose must be preserved');
    assert.ok(cleanedAgents.includes('User note.'), 'User footer prose must be preserved');
    assert.ok(
      dshReport!.backups.some((b) => b.includes('AGENTS.md.bak-')),
      'Must create .bak backup before stripping ~/.dsh/AGENTS.md',
    );

    const dshHealth = inspectConnectedAgentsHealth(cfg, env).find((h) => h.target === 'dsh')!;
    assert.equal(dshHealth.ok, true, `DSH health must pass: ${dshHealth.detail}`);
    assert.match(dshHealth.detail, /CordisPlugin\(web,headless\)/);

    const rmReport = disconnectTarget('dsh', env, false);
    assert.equal(rmReport.status, 'removed');
    assert.deepEqual(
      cliInvocations
        .slice(2)
        .map((c) => `${c.action}:${c.profile}`)
        .sort(),
      ['remove:headless', 'remove:web'],
    );
  } finally {
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    if (prevSkipObs === undefined) delete process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY;
    else process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY = prevSkipObs;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 25C: Codex hooks.json protocols, cross-shell command, zero AGENTS.md intrusion, Tier 2 lock safety, and Claude Code copy fix', async () => {
  // 1. Cross-shell portable command contains no Windows `set` or POSIX inline env syntax
  const portable = buildPortableNodeHookCommand({
    entryJs: 'C:\\Apps\\Obsidiary\\dist\\hook-codex.js',
    event: 'session-start',
    vaultPath: 'C:\\Users\\Test\\ObsidiaryVault',
  });
  assert.equal(
    portable,
    'node "C:/Apps/Obsidiary/dist/hook-codex.js" --event session-start --vault "C:/Users/Test/ObsidiaryVault"',
  );
  assert.ok(!portable.includes('&&') && !portable.startsWith('set '));

  const tmp = createTempDir('obsidiary-s25-codex-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  const prevSkipObs = process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY;
  process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');
  process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY = '1';

  try {
    const homeDir = path.join(tmp, 'home');
    const globalVaultPath = path.join(tmp, 'global-vault');
    const wsDir = path.join(tmp, 'cross-drive-project');
    const wsVaultPath = path.join(tmp, 'ws-project-vault');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });

    // Seed existing user hooks in Codex + existing config.toml + legacy Codex AGENTS.md
    fs.writeFileSync(
      path.join(homeDir, '.codex', 'hooks.json'),
      JSON.stringify(
        { hooks: { SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo user-codex-hook' }] }] } },
        null,
        2,
      ),
      'utf8',
    );
    fs.writeFileSync(
      path.join(homeDir, '.codex', 'config.toml'),
      '[features]\nexperimental_custom = true\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(homeDir, '.codex', 'AGENTS.md'),
      `# Codex User Instructions\nAlways write tests.\n\n${MANAGED_FENCE_START}\nlegacy codex hot block\n${MANAGED_FENCE_END}\n`,
      'utf8',
    );

    saveUserConfig({
      vaultPath: globalVaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
      dream: {
        enabled: true,
        autoTriggerOnStop: true,
        autoTriggerOnSessionStart: false,
        tier2HostDelegation: true,
        minHours: 0,
        minChangedNotes: 1,
        quiescenceSeconds: 0,
      },
    });

    const cfg = resolveConfig({
      vaultPath: globalVaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
    });
    const svc = new ObsidiaryService(cfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    svc.initVault({ initGit: false });
    svc.saveMemory({
      title: '全局架构偏好',
      type: 'preference',
      domain: 'profile',
      summary: '偏好零外部编译依赖的 TypeScript 7 与 Node 24 原生能力',
      content: '- [stack] 默认优先 TypeScript 7 + Node 24 原生内置模块。',
    });
    svc.close();

    createWorkspaceVault({
      workspacePath: wsDir,
      slug: 'aurora',
      vaultPath: wsVaultPath,
      engineMode: 'inherit',
      globalConfig: cfg,
    });
    const wsCfg = resolveConfig({ vaultPath: wsVaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const wsSvc = new ObsidiaryService(wsCfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    wsSvc.saveMemory({
      title: 'Aurora 缓存分片规则',
      type: 'decision',
      domain: 'project',
      summary: 'Aurora Redis 集群按 tenantId 一致性哈希分为 16 个槽位',
      content: '- [sharding] Aurora Redis 缓存按 tenantId 一致性哈希分为 16 个分片槽位。',
    });
    wsSvc.close();

    // Write pending Tier 2 on global vault to prove Codex NEVER consumes the 6h notify lock!
    writeDreamPending(globalVaultPath, {
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      tier: 'tier2_host_subagent',
      preferredModel: 'flash_lite',
      workItemsCount: 1,
      summaries: ['测试不消费锁'],
      trigger: 'stop',
    });

    const env: ConnectEnvironment = {
      homeDir,
      dshHome: path.join(homeDir, '.dsh'),
      geminiConfigDir: path.join(homeDir, '.gemini', 'config'),
      agentsHomeDir: path.join(homeDir, '.agents'),
      mcpEntryJs: path.resolve('dist/mcp.js'),
      hookEntryJs: path.resolve('dist/hook-session-start.js'),
      claudeHookEntryJs: path.resolve('dist/hook-claude-code.js'),
      codexHookEntryJs: path.resolve('dist/hook-codex.js'),
    };

    // Connect Codex and Claude Code twice to prove idempotency
    const reports = connectTargets({
      config: cfg,
      targets: ['codex', 'claude-code'],
      hotMemoryMarkdown: '# MEMORY\n- [[10-Profile/about-me|个人档案]]\n',
      projectRoot: process.cwd(),
      env,
    });
    connectTargets({
      config: cfg,
      targets: ['codex'],
      hotMemoryMarkdown: '# MEMORY\n',
      projectRoot: process.cwd(),
      env,
    });

    // 2. Codex assertions: MatcherGroup hooks.json, UserPromptSubmit has NO matcher, [features] untouched, AGENTS.md stripped
    const codexHooks = JSON.parse(fs.readFileSync(path.join(homeDir, '.codex', 'hooks.json'), 'utf8'));
    assert.equal(codexHooks.hooks.SessionStart.length, 2, 'User hook + 1 idempotent Obsidiary group');
    const obsCodexSs = codexHooks.hooks.SessionStart.find((g: { matcher?: string }) => g.matcher === 'startup|resume');
    assert.ok(obsCodexSs, 'Codex SessionStart must use startup|resume matcher');
    assert.equal(codexHooks.hooks.UserPromptSubmit.length, 1);
    assert.equal(
      'matcher' in codexHooks.hooks.UserPromptSubmit[0],
      false,
      'Codex UserPromptSubmit must NOT have a matcher field',
    );
    assert.equal(codexHooks.hooks.Stop.length, 1);

    const codexToml = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
    assert.match(codexToml, /experimental_custom = true/, 'User [features] table must remain untouched');
    assert.match(codexToml, /\[mcp_servers\.obsidiary\]/);

    const cleanedCodexAgents = fs.readFileSync(path.join(homeDir, '.codex', 'AGENTS.md'), 'utf8');
    assert.ok(!cleanedCodexAgents.includes(MANAGED_FENCE_START), 'Legacy fence must be stripped from ~/.codex/AGENTS.md');
    assert.ok(cleanedCodexAgents.includes('Always write tests.'), 'User Codex AGENTS.md content must survive');

    const codexReport = reports.find((r) => r.target === 'codex')!;
    assert.ok(codexReport.notes.some((n) => n.includes('/hooks')), 'Codex connect notes must mention /hooks trust');

    // Codex hook execution: SessionStart, dual-vault UserPromptSubmit Pre-Recall, and Stop loop guard
    const codexStart = await processCodexHook(
      'session-start',
      { session_id: 'cdx-1', cwd: wsDir },
      { vaultPathOverride: globalVaultPath, spawnWorker: () => false },
    );
    assert.equal(codexStart.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(codexStart.hookSpecificOutput?.additionalContext ?? '', /vault: "aurora"/);
    assert.equal(
      readDreamPending(globalVaultPath)?.notifiedAt,
      undefined,
      'Codex must NOT consume Tier 2 6h notification lock',
    );

    const codexPrompt1 = await processCodexHook(
      'user-prompt-submit',
      { session_id: 'cdx-1', cwd: wsDir, prompt: '查一下 Aurora Redis 一致性哈希分片槽位数量是多少' },
      { vaultPathOverride: globalVaultPath },
    );
    assert.equal(codexPrompt1.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
    assert.match(codexPrompt1.hookSpecificOutput?.additionalContext ?? '', /\[LOCAL:@aurora\].*16 个分片槽位/s);

    const codexPrompt2 = await processCodexHook(
      'user-prompt-submit',
      { session_id: 'cdx-1', cwd: wsDir, prompt: '关于 Aurora Redis 16 个分片槽位还有补充吗' },
      { vaultPathOverride: globalVaultPath },
    );
    assert.equal(codexPrompt2.hookSpecificOutput, undefined, 'Second identical-note Pre-Recall must deduplicate');

    let codexStopSpawned = 0;
    await processCodexHook(
      'stop',
      { session_id: 'cdx-1', cwd: wsDir, stop_hook_active: true },
      {
        vaultPathOverride: globalVaultPath,
        spawnWorker: () => {
          codexStopSpawned++;
          return true;
        },
      },
    );
    assert.equal(codexStopSpawned, 0, 'stop_hook_active=true must prevent recursive Stop loop');

    await processCodexHook(
      'stop',
      { session_id: 'cdx-1', cwd: wsDir, stop_hook_active: false },
      {
        vaultPathOverride: globalVaultPath,
        spawnWorker: () => {
          codexStopSpawned++;
          return true;
        },
      },
    );
    assert.ok(codexStopSpawned >= 1, 'stop_hook_active=false should evaluate & spawn Dream');

    // Real CLI execution of dist/hook-codex.js
    const codexCliOut = JSON.parse(
      execFileSync(
        process.execPath,
        [path.resolve('dist/hook-codex.js'), '--event', 'session-start', '--vault', globalVaultPath],
        {
          input: JSON.stringify({ session_id: 'cdx-cli', cwd: wsDir }),
          env: { ...process.env, OBSIDIARY_DISABLE_BACKGROUND_DREAM: '1' },
          encoding: 'utf8',
        },
      ),
    ) as { hookSpecificOutput?: { hookEventName: string; additionalContext: string } };
    assert.equal(codexCliOut.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(codexCliOut.hookSpecificOutput?.additionalContext ?? '', /Aurora 缓存分片规则/);

    // 4. Regression checks: Claude Code copy fix, Codex detect detail, and clean disconnect preserving user hooks
    const detected = detectInstalledAgents(cfg, env);
    const claudeInfo = detected.find((a) => a.target === 'claude-code')!;
    assert.match(claudeInfo.detail, /Pre-Recall 与 Auto-Dream 2\.1/);
    assert.ok(!claudeInfo.detail.includes('Stop 自动捕获'), 'Legacy Stage <21 copy must be removed');
    const codexInfo = detected.find((a) => a.target === 'codex')!;
    assert.match(codexInfo.detail, /\/hooks/);

    const health = inspectConnectedAgentsHealth(cfg, env);
    assert.equal(health.find((h) => h.target === 'codex')?.ok, true);
    assert.equal(health.find((h) => h.target === 'claude-code')?.ok, true);

    disconnectTarget('codex', env, false);
    const codexHooksAfterRm = JSON.parse(fs.readFileSync(path.join(homeDir, '.codex', 'hooks.json'), 'utf8'));
    assert.equal(codexHooksAfterRm.hooks.SessionStart.length, 1, 'User Codex hook must survive disconnect');
    assert.equal(codexHooksAfterRm.hooks.UserPromptSubmit, undefined);
    assert.equal(codexHooksAfterRm.hooks.Stop, undefined);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    if (prevSkipObs === undefined) delete process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY;
    else process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY = prevSkipObs;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
