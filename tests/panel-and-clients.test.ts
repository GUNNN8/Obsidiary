import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  AGENT_TARGETS,
  connectTargets,
  detectInstalledAgents,
  disconnectTarget,
  inspectConnectedAgentsHealth,
  resolveDefaultClaudeDesktopConfigPath,
  type ConnectEnvironment,
} from '../src/adapters/connect.js';
import { buildAntigravityRulesMd, buildControlPlaneCommandMd } from '../src/adapters/templates.js';
import { resolveConfig, saveUserConfig, toForwardSlash } from '../src/config.js';
import {
  apply as applyDshPlugin,
  DSH_PANEL_ROUTE_PREFIX,
  isLoopbackHostHeader,
  type DshCommandResultLike,
  type DshPluginContext,
  type DshWebRouteLike,
} from '../src/dsh-plugin.js';
import { ObsidiaryService } from '../src/governance/service.js';
import { WorkspaceVaultRouter } from '../src/governance/workspace-vaults.js';
import { CONTROL_PLANE_UI_URI, createObsidiaryMcpServer } from '../src/mcp/server.js';
import {
  buildHotMemoryMarkdown,
  buildManagedAgentInstructionsBlock,
  stripVolatileHotHeader,
} from '../src/vault/hot-index.js';
import { scaffoldVault } from '../src/vault/scaffold.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function isolateConfigEnv(dir: string): () => void {
  const prev = process.env.OBSIDIARY_CONFIG_PATH;
  process.env.OBSIDIARY_CONFIG_PATH = path.join(dir, 'config.json');
  return () => {
    if (prev === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prev;
  };
}

test('Stage 26A: 5-client registry focus and Windows Claude Desktop MSIX 3-generation path resolution', () => {
  assert.deepEqual([...AGENT_TARGETS], [
    'antigravity',
    'dsh',
    'claude-code',
    'claude-desktop',
    'codex',
  ]);
  assert.equal((AGENT_TARGETS as readonly string[]).includes('cursor'), false);
  assert.equal((AGENT_TARGETS as readonly string[]).includes('windsurf'), false);

  const tmp = createTempDir('obsidiary-s26-claude-msix-');
  const restoreConfigEnv = isolateConfigEnv(tmp);
  try {
    const homeDir = path.join(tmp, 'home');
    const localAppData = path.join(homeDir, 'AppData', 'Local');
    const appData = path.join(homeDir, 'AppData', 'Roaming');

    // Case 1: Clean fallback to %APPDATA%\Claude\claude_desktop_config.json when no MSIX exists
    const fallbackPath = resolveDefaultClaudeDesktopConfigPath(homeDir, {
      platform: 'win32',
      localAppData,
      appData,
    });
    assert.equal(
      toForwardSlash(fallbackPath),
      toForwardSlash(path.join(appData, 'Claude', 'claude_desktop_config.json')),
    );

    // Case 2: Migrated MSIX Packages stub with .user-data-left.* MUST be skipped!
    const pkgRoamingClaude = path.join(
      localAppData,
      'Packages',
      'Claude_testpkg12345',
      'LocalCache',
      'Roaming',
      'Claude',
    );
    fs.mkdirSync(pkgRoamingClaude, { recursive: true });
    fs.writeFileSync(
      path.join(pkgRoamingClaude, '.user-data-left.claude_testpkg12345'),
      '',
      'utf8',
    );
    const skippedStubPath = resolveDefaultClaudeDesktopConfigPath(homeDir, {
      platform: 'win32',
      localAppData,
      appData,
    });
    assert.equal(
      toForwardSlash(skippedStubPath),
      toForwardSlash(path.join(appData, 'Claude', 'claude_desktop_config.json')),
      'Migrated Packages stub with .user-data-left.* must not be selected',
    );

    // Case 3: Active un-migrated MSIX Packages config (when Claude-Data is absent) IS selected
    const pkgConfigFile = path.join(pkgRoamingClaude, 'claude_desktop_config.json');
    fs.writeFileSync(pkgConfigFile, JSON.stringify({ preferences: { theme: 'dark' } }), 'utf8');
    const pkgSelectedPath = resolveDefaultClaudeDesktopConfigPath(homeDir, {
      platform: 'win32',
      localAppData,
      appData,
    });
    assert.equal(toForwardSlash(pkgSelectedPath), toForwardSlash(pkgConfigFile));

    // Case 4: Newer MSIX Claude-Data\claude_* takes top priority over Packages and Roaming!
    const claudeDataDir = path.join(localAppData, 'Claude-Data', 'claude_testpkg12345');
    fs.mkdirSync(claudeDataDir, { recursive: true });
    const claudeDataConfig = path.join(claudeDataDir, 'claude_desktop_config.json');
    fs.writeFileSync(
      claudeDataConfig,
      JSON.stringify(
        {
          coworkUserFilesPath: 'C:\\Users\\Test\\Documents\\Claude',
          preferences: { coworkScheduledTasksEnabled: false, sidebarMode: 'chat' },
        },
        null,
        2,
      ),
      'utf8',
    );
    const topPriorityPath = resolveDefaultClaudeDesktopConfigPath(homeDir, {
      platform: 'win32',
      localAppData,
      appData,
    });
    assert.equal(toForwardSlash(topPriorityPath), toForwardSlash(claudeDataConfig));

    // Connect & disconnect on MSIX Claude-Data config must preserve user keys and create .bak-*
    const vaultPath = path.join(tmp, 'vault');
    const cfg = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const env: ConnectEnvironment = {
      homeDir,
      dshHome: path.join(homeDir, '.dsh'),
      geminiConfigDir: path.join(homeDir, '.gemini', 'config'),
      agentsHomeDir: path.join(homeDir, '.agents'),
      claudeDesktopConfigPath: topPriorityPath,
      mcpEntryJs: path.resolve('dist/mcp.js'),
      hookEntryJs: path.resolve('dist/hook-session-start.js'),
      claudeHookEntryJs: path.resolve('dist/hook-claude-code.js'),
      codexHookEntryJs: path.resolve('dist/hook-codex.js'),
    };

    const detectedBefore = detectInstalledAgents(cfg, env).find(
      (a) => a.target === 'claude-desktop',
    )!;
    assert.equal(detectedBefore.detected, true);
    assert.equal(detectedBefore.installed, false);
    assert.match(detectedBefore.detail, /MSIX Claude-Data/);

    const [report] = connectTargets({
      config: cfg,
      targets: ['claude-desktop'],
      hotMemoryMarkdown: '# MEMORY\n',
      projectRoot: process.cwd(),
      env,
    });
    assert.equal(report?.status, 'applied');
    assert.ok((report?.backups.length ?? 0) >= 1, 'Connecting Claude Desktop must create .bak backup');

    const afterConnectJson = JSON.parse(fs.readFileSync(claudeDataConfig, 'utf8'));
    assert.equal(afterConnectJson.coworkUserFilesPath, 'C:\\Users\\Test\\Documents\\Claude');
    assert.equal(afterConnectJson.preferences.sidebarMode, 'chat');
    assert.ok(afterConnectJson.mcpServers.obsidiary, 'mcpServers.obsidiary must be added');

    const health = inspectConnectedAgentsHealth(cfg, env).find(
      (h) => h.target === 'claude-desktop',
    )!;
    assert.equal(health.installed, true);
    assert.equal(health.ok, true);

    disconnectTarget('claude-desktop', env, false);
    const afterDisconnectJson = JSON.parse(fs.readFileSync(claudeDataConfig, 'utf8'));
    assert.equal(afterDisconnectJson.coworkUserFilesPath, 'C:\\Users\\Test\\Documents\\Claude');
    assert.equal(afterDisconnectJson.preferences.sidebarMode, 'chat');
    assert.equal(afterDisconnectJson.mcpServers?.obsidiary, undefined);
  } finally {
    restoreConfigEnv();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 26B: DSH webServer /obsidiary-panel/ routes, CSRF/same-origin guard, /obsidiary command, and headless safety', async () => {
  const tmp = createTempDir('obsidiary-s26-dsh-panel-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  const prevNoOpen = process.env.OBSIDIARY_DISABLE_BROWSER_OPEN;
  process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');
  process.env.OBSIDIARY_DISABLE_BROWSER_OPEN = '1';

  let server: http.Server | undefined;
  const disposers: Array<() => void> = [];

  try {
    const vaultPath = path.join(tmp, 'vault');
    saveUserConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
    });
    const cfg = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const svc = new ObsidiaryService(cfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    svc.initVault({ initGit: false });
    svc.close();

    // 1. Headless profile (no webServer, no commands) MUST apply cleanly with zero errors
    const headlessCtx: DshPluginContext = {
      systemPrompt: { section: () => undefined },
      inject: () => undefined,
      on: () => undefined,
      effect: () => undefined,
    };
    assert.doesNotThrow(() => applyDshPlugin(headlessCtx, { vaultPath }));

    // 2. Web profile: capture registered webServer route & /obsidiary command
    let registeredRoute: DshWebRouteLike | undefined;
    let registeredCmd:
      | {
          name: string;
          description: string;
          handler: (inv: { rawInput: string }) => DshCommandResultLike | Promise<DshCommandResultLike>;
        }
      | undefined;

    const webHostCtx: DshPluginContext = {
      systemPrompt: { section: () => undefined },
      inject(deps, cb) {
        if (deps.includes('webServer')) {
          cb({
            webServer: {
              register(route) {
                registeredRoute = route;
                return () => {
                  registeredRoute = undefined;
                };
              },
            },
            effect(fn) {
              const d = fn();
              if (typeof d === 'function') disposers.push(d);
            },
          });
        }
        if (deps.includes('commands')) {
          cb({
            commands: {
              register(def) {
                registeredCmd = def;
                return () => {
                  registeredCmd = undefined;
                };
              },
            },
            effect(fn) {
              const d = fn();
              if (typeof d === 'function') disposers.push(d);
            },
          });
        }
      },
      on: () => undefined,
      effect(fn) {
        const d = fn();
        if (typeof d === 'function') disposers.push(d);
      },
    };

    applyDshPlugin(webHostCtx, { vaultPath, projectRoot: process.cwd() });

    assert.ok(registeredRoute, 'webServer route must be registered');
    assert.equal(registeredRoute.kind, 'prefix');
    assert.equal(registeredRoute.path, DSH_PANEL_ROUTE_PREFIX);
    assert.equal(registeredRoute.auth, 'required', 'Route must explicitly require DSH auth');

    assert.ok(registeredCmd, '/obsidiary command must be registered');
    assert.equal(registeredCmd.name, 'obsidiary');
    const cmdHelp = await registeredCmd.handler({ rawInput: '' });
    assert.equal(cmdHelp.kind, 'success');
    assert.match(cmdHelp.text, /左侧栏.*Obsidiary/);
    assert.match(cmdHelp.text, /127\.0\.0\.1:4319/);

    const cmdOpen = await registeredCmd.handler({ rawInput: 'open' });
    assert.equal(cmdOpen.kind, 'success');
    assert.match(cmdOpen.text, /127\.0\.0\.1:4319/);

    // Mount registered route on a real loopback HTTP server
    server = http.createServer((req, res) => {
      if (!registeredRoute) {
        res.writeHead(404);
        res.end();
        return;
      }
      void Promise.resolve(registeredRoute.handler(req, res));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    // Redirect /obsidiary-panel -> /obsidiary-panel/
    const redirRes = await fetch(`${base}/obsidiary-panel`, { redirect: 'manual' });
    assert.equal(redirRes.status, 302);
    assert.equal(redirRes.headers.get('location'), '/obsidiary-panel/');

    // Health endpoint
    const healthRes = await fetch(`${base}/obsidiary-panel/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { ok: boolean; surface: string };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.surface, 'dsh-web-host');

    // Main HTML with SAMEORIGIN and injected CSRF meta
    const htmlRes = await fetch(`${base}/obsidiary-panel/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.match(htmlRes.headers.get('cache-control') ?? '', /no-store/);
    const htmlText = await htmlRes.text();
    const csrfMatch = htmlText.match(/<meta name="obsidiary-csrf" content="([a-f0-9]+)">/i);
    assert.ok(csrfMatch?.[1], 'HTML must include injected obsidiary-csrf token');
    const csrfToken = csrfMatch[1];

    // POST without CSRF token -> 403
    const noTokenRes = await fetch(`${base}/obsidiary-panel/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'get_dashboard_state', params: {} }),
    });
    assert.equal(noTokenRes.status, 403);

    // POST with cross-origin Origin header -> 403
    const evilOriginRes = await fetch(`${base}/obsidiary-panel/api/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Obsidiary-Token': csrfToken,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ action: 'get_dashboard_state', params: {} }),
    });
    assert.equal(evilOriginRes.status, 403);

    // POST with valid CSRF token and same-origin -> 200 with 5-client dashboard state!
    const okRes = await fetch(`${base}/obsidiary-panel/api/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Obsidiary-Token': csrfToken,
        Origin: base,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ action: 'get_dashboard_state', params: {} }),
    });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as {
      ok: boolean;
      data: { vaultInitialized: boolean; agents: Array<{ target: string }> };
    };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.data.vaultInitialized, true);
    assert.equal(okJson.data.agents.length, 5);
  } finally {
    for (const d of disposers) d();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    if (prevNoOpen === undefined) delete process.env.OBSIDIARY_DISABLE_BROWSER_OPEN;
    else process.env.OBSIDIARY_DISABLE_BROWSER_OPEN = prevNoOpen;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 26B: packages/dsh-obsidiary/client.js registers DSH left-sidebar panel and main iframe cleanly', () => {
  const pkgPath = path.resolve('packages/dsh-obsidiary/package.json');
  const clientJsPath = path.resolve('packages/dsh-obsidiary/client.js');

  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
    name: string;
    exports: Record<string, string>;
    dsh: { client?: { platform: string; inject: string[] } };
  };
  assert.equal(pkg.name, 'dsh-obsidiary');
  assert.equal(pkg.exports['./client'], './client.js');
  assert.equal(pkg.dsh.client?.platform, 'web');
  assert.ok(pkg.dsh.client?.inject.includes('@deepseek-ai/dsh-client-ui-sidebar'));
  assert.ok(pkg.dsh.client?.inject.includes('@deepseek-ai/dsh-client-ui-layout'));

  const clientSource = fs.readFileSync(clientJsPath, 'utf8');

  let loadedEntry:
    | { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }
    | undefined;
  const mockReact = {
    createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {
      return { type, props: props ?? {}, children };
    },
  };

  vm.runInNewContext(clientSource, {
    window: {
      __ModuleLoader__: {
        load(entry: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
          loadedEntry = entry;
        },
      },
    },
  });

  assert.ok(loadedEntry, 'client.js must call window.__ModuleLoader__.load');
  assert.equal(loadedEntry.id, 'dsh-obsidiary');

  const exportsObj = loadedEntry.factory((spec) => {
    if (spec === 'react') return mockReact;
    throw new Error(`Unexpected require: ${spec}`);
  }) as {
    name: string;
    inject: string[];
    apply: (ctx: unknown) => void;
  };
  assert.deepEqual([...exportsObj.inject], ['slots', 'locale']);
  assert.equal(typeof exportsObj.apply, 'function');

  const registeredLocales: Record<string, unknown> = {};
  const registeredSlots: Array<{ opts: Record<string, unknown>; component: (props?: unknown) => unknown }> = [];
  const mockCtx = {
    effect(fn: () => unknown) {
      return fn();
    },
    locale: {
      register(ns: string, dicts: unknown) {
        registeredLocales[ns] = dicts;
        return () => undefined;
      },
      bind(ns: string) {
        return (key: string) => `${ns}:${key}`;
      },
    },
    slots: {
      inject(_name: string, cb: () => unknown) {
        return cb();
      },
      register(opts: Record<string, unknown>, component: (props?: unknown) => unknown) {
        registeredSlots.push({ opts, component });
        return () => undefined;
      },
    },
  };

  exportsObj.apply(mockCtx);

  assert.ok(registeredLocales.obsidiary, 'Must register obsidiary locale namespace');
  const sidebarEntry = registeredSlots.find((s) => s.opts.name === 'sidebar.panellist');
  const mainEntry = registeredSlots.find((s) => s.opts.name === 'main');
  assert.ok(sidebarEntry, 'Must register sidebar.panellist slot');
  assert.equal(sidebarEntry.opts.id, 'obsidiary');
  assert.ok(mainEntry, 'Must register main slot');
  assert.equal(mainEntry.opts.key, 'obsidiary');

  const iconEl = sidebarEntry.component({ size: 20 }) as {
    type: string;
    props: { width: number; height: number };
  };
  assert.equal(iconEl.type, 'svg');
  assert.equal(iconEl.props.width, 20);
  assert.equal(iconEl.props.height, 20);

  const mainEl = mainEntry.component() as {
    type: string;
    children: Array<{ type: string; props: { src: string; title: string } }>;
  };
  assert.equal(mainEl.type, 'div');
  assert.equal(mainEl.children[0]?.type, 'iframe');
  assert.equal(mainEl.children[0]?.props.src, '/obsidiary-panel/');
});

test('Stage 26B: Claude/Codex /obsidiary command lifecycle, Obsidian Vault panel links, and proactive rules', () => {
  const tmp = createTempDir('obsidiary-s26-commands-links-');
  const restoreConfigEnv = isolateConfigEnv(tmp);
  try {
    const homeDir = path.join(tmp, 'home');
    const vaultPath = path.join(tmp, 'vault');
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });

    const cfg = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    scaffoldVault(cfg);

    // 1. Welcome.md has 5-client copy & Control Plane link
    const welcome = fs.readFileSync(path.join(vaultPath, 'Welcome.md'), 'utf8');
    assert.match(welcome, /\[打开 Obsidiary 控制面板\]\(http:\/\/127\.0\.0\.1:4319\)/);
    assert.ok(!welcome.includes('Cursor') && !welcome.includes('Windsurf'));

    // 2. MEMORY.md (global & workspace) includes Control Plane link and stays compatible with stripVolatileHotHeader
    const globalHot = buildHotMemoryMarkdown([], {});
    assert.match(globalHot, /\[控制面板\]\(http:\/\/127\.0\.0\.1:4319\)/);
    const strippedGlobal = stripVolatileHotHeader(globalHot);
    assert.ok(!strippedGlobal.includes('自动生成于'));
    assert.match(strippedGlobal, /\[控制面板\]\(http:\/\/127\.0\.0\.1:4319\)/);

    const wsHot = buildHotMemoryMarkdown([], { workspaceVaultSlug: 'demo-ws' });
    assert.match(wsHot, /\[控制面板\]\(http:\/\/127\.0\.0\.1:4319\)/);

    // 3. Proactive control plane rules in templates & managed instructions
    assert.match(buildAntigravityRulesMd(vaultPath), /memory_console/);
    assert.match(buildManagedAgentInstructionsBlock(globalHot, vaultPath, 'claude'), /memory_console/);
    assert.match(buildControlPlaneCommandMd('claude'), /mcp__obsidiary__memory_console/);
    assert.match(buildControlPlaneCommandMd('codex'), /memory_console/);

    // 4. Connect installs ~/.claude/commands/obsidiary.md & ~/.codex/prompts/obsidiary.md, disconnect removes both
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

    connectTargets({
      config: cfg,
      targets: ['claude-code', 'codex'],
      hotMemoryMarkdown: globalHot,
      projectRoot: process.cwd(),
      env,
    });

    const claudeCmdPath = path.join(homeDir, '.claude', 'commands', 'obsidiary.md');
    const codexPromptPath = path.join(homeDir, '.codex', 'prompts', 'obsidiary.md');
    assert.equal(fs.existsSync(claudeCmdPath), true, 'Claude Code /obsidiary command must be installed');
    assert.equal(fs.existsSync(codexPromptPath), true, 'Codex /prompts:obsidiary must be installed');

    const health = inspectConnectedAgentsHealth(cfg, env);
    assert.equal(health.find((h) => h.target === 'claude-code')?.ok, true);
    assert.equal(health.find((h) => h.target === 'codex')?.ok, true);

    disconnectTarget('claude-code', env, false);
    disconnectTarget('codex', env, false);
    assert.equal(fs.existsSync(claudeCmdPath), false, 'Claude Code /obsidiary command must be removed on disconnect');
    assert.equal(fs.existsSync(codexPromptPath), false, 'Codex /prompts:obsidiary must be removed on disconnect');
  } finally {
    restoreConfigEnv();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 26.1: MCP server exposes standard obsidiary prompt and cross-host MCP Apps metadata', async () => {
  const tmp = createTempDir('obsidiary-s261-mcp-prompt-');
  const restoreConfigEnv = isolateConfigEnv(tmp);
  const vaultPath = path.join(tmp, 'vault');
  let router: WorkspaceVaultRouter | undefined;
  let server: ReturnType<typeof createObsidiaryMcpServer> | undefined;
  let client: Client | undefined;

  try {
    const cfg = resolveConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
    });
    const service = new ObsidiaryService(cfg, undefined, {
      asyncGit: false,
      asyncEmbeddings: false,
    });
    service.initVault({ initGit: false });
    router = new WorkspaceVaultRouter(service);
    server = createObsidiaryMcpServer(service, { router });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'stage261-test-client', version: '0.1.0' });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    // 1. Standard MCP Prompt `obsidiary` is advertised and returns clean 1-click instruction
    const promptsList = await client.listPrompts();
    const obsPrompt = promptsList.prompts.find((p) => p.name === 'obsidiary');
    assert.ok(obsPrompt, 'MCP server must advertise standard obsidiary prompt');

    const promptRes = await client.getPrompt({ name: 'obsidiary' });
    assert.equal(promptRes.messages.length, 1);
    assert.equal(promptRes.messages[0]?.role, 'user');
    const promptText =
      promptRes.messages[0]?.content.type === 'text' ? promptRes.messages[0].content.text : '';
    assert.match(promptText, /memory_console/);
    assert.match(promptText, /127\.0\.0\.1:4319/);

    // 2. memory_console exposes both nested ui.resourceUri and flat ui/resourceUri + openai/ui + antigravity entrypoints
    const toolsList = await client.listTools();
    const consoleTool = toolsList.tools.find((t) => t.name === 'memory_console');
    assert.ok(consoleTool, 'memory_console tool must be listed');
    const meta = (consoleTool._meta ?? {}) as Record<string, unknown>;
    assert.equal((meta.ui as { resourceUri?: string } | undefined)?.resourceUri, CONTROL_PLANE_UI_URI);
    assert.equal(meta['ui/resourceUri'], CONTROL_PLANE_UI_URI);
    assert.deepEqual(meta['openai/ui'], { entrypoints: [{ type: 'global' }] });
    assert.ok(meta['com.google.antigravity/ui'], 'Antigravity entrypoints must remain intact');

    // 3. resources/read returns contents[0]._meta.ui with preferredDisplayMode="fullscreen" & prefersBorder=false
    const resRead = await client.readResource({ uri: CONTROL_PLANE_UI_URI });
    const first = resRead.contents[0] as {
      uri: string;
      mimeType?: string;
      text?: string;
      _meta?: { ui?: { prefersBorder?: boolean; preferredDisplayMode?: string } };
    };
    assert.equal(first.uri, CONTROL_PLANE_UI_URI);
    assert.equal(first.mimeType, 'text/html;profile=mcp-app');
    assert.equal(first._meta?.ui?.prefersBorder, false);
    assert.equal(first._meta?.ui?.preferredDisplayMode, 'fullscreen');
    assert.match(first.text ?? '', /Obsidiary Control Plane/);
  } finally {
    await client?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    router?.close(true);
    restoreConfigEnv();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Batch 2 H5 & H11: DSH panel enforces auth:required, loopback Host validation, timing-safe CSRF, safe live dsh refusal, and un-overridden syncDshAgentsMd', async () => {
  // 1. Unit check loopback Host header validator
  assert.equal(isLoopbackHostHeader('localhost'), true);
  assert.equal(isLoopbackHostHeader('localhost:3000'), true);
  assert.equal(isLoopbackHostHeader('127.0.0.1:4319'), true);
  assert.equal(isLoopbackHostHeader('[::1]:3000'), true);
  assert.equal(isLoopbackHostHeader('evil.com:3000'), false);
  assert.equal(isLoopbackHostHeader('127.0.0.1.evil.com:3000'), false);
  assert.equal(isLoopbackHostHeader('localhost.evil.com'), false);
  assert.equal(isLoopbackHostHeader('localhost:notaport'), false);
  assert.equal(isLoopbackHostHeader('localhost:99999'), false);
  assert.equal(isLoopbackHostHeader(undefined), false);

  const tmp = createTempDir('obsidiary-h5-h11-dsh-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  const prevNoOpen = process.env.OBSIDIARY_DISABLE_BROWSER_OPEN;
  process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');
  process.env.OBSIDIARY_DISABLE_BROWSER_OPEN = '1';

  let server: http.Server | undefined;
  const disposers: Array<() => void> = [];

  try {
    const vaultPath = path.join(tmp, 'vault');
    const homeDir = path.join(tmp, 'home');
    const dshHome = path.join(homeDir, '.dsh');
    const claudeDesktopConfigPath = path.join(homeDir, 'Claude', 'claude_desktop_config.json');
    fs.mkdirSync(path.join(dshHome, 'profiles', 'web'), { recursive: true });
    fs.mkdirSync(path.dirname(claudeDesktopConfigPath), { recursive: true });
    fs.writeFileSync(
      path.join(dshHome, 'profiles', 'web', 'package.json'),
      JSON.stringify({
        name: 'dsh-profile-web',
        private: true,
        dependencies: { 'dsh-obsidiary': 'link:/opt/dsh-obsidiary' },
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-obsidiary'] } },
      }),
      'utf8',
    );
    const cordisPath = path.join(dshHome, 'cordis.patch.yml');
    fs.writeFileSync(cordisPath, '# existing\n[]\n', 'utf8');

    // H11: Persist syncDshAgentsMd: true and gitAutoSnapshot: true (via history.backend = 'git')
    saveUserConfig({
      vaultPath,
      gitAutoSnapshot: true,
      syncDshAgentsMd: true,
      history: { backend: 'git' },
      embedding: { provider: 'none' },
    });
    const initCfg = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const initSvc = new ObsidiaryService(initCfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    initSvc.initVault({ initGit: false });
    initSvc.close();

    let dshRunnerCalls = 0;
    const isolatedConnectEnv: ConnectEnvironment = {
      homeDir,
      dshHome,
      geminiConfigDir: path.join(homeDir, '.gemini', 'config'),
      agentsHomeDir: path.join(homeDir, '.agents'),
      claudeDesktopConfigPath,
      mcpEntryJs: path.resolve('dist/mcp.js'),
      hookEntryJs: path.resolve('dist/hook-session-start.js'),
      claudeHookEntryJs: path.resolve('dist/hook-claude-code.js'),
      codexHookEntryJs: path.resolve('dist/hook-codex.js'),
      dshBundleDir: path.resolve('packages/dsh-obsidiary'),
      runDshPluginCommand: () => {
        dshRunnerCalls++;
        throw new Error('dsh plugin runner must NEVER be invoked from live DSH Web');
      },
    };

    let registeredRoute: DshWebRouteLike | undefined;
    const webHostCtx: DshPluginContext = {
      systemPrompt: { section: () => undefined },
      inject(deps, cb) {
        if (deps.includes('webServer')) {
          cb({
            webServer: {
              register(route) {
                registeredRoute = route;
                return () => {
                  registeredRoute = undefined;
                };
              },
            },
            effect(fn) {
              const d = fn();
              if (typeof d === 'function') disposers.push(d);
            },
          });
        }
      },
      on: () => undefined,
      effect(fn) {
        const d = fn();
        if (typeof d === 'function') disposers.push(d);
      },
    };

    applyDshPlugin(webHostCtx, {
      vaultPath,
      projectRoot: process.cwd(),
      connectEnv: isolatedConnectEnv,
    });

    assert.ok(registeredRoute, 'webServer route must be registered');
    assert.equal(registeredRoute.auth, 'required', 'H5: DSH panel route must explicitly set auth: required');

    server = http.createServer((req, res) => {
      if (!registeredRoute) {
        res.writeHead(404);
        res.end();
        return;
      }
      void Promise.resolve(registeredRoute.handler(req, res));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    // Helper using http.request so we can send arbitrary Host headers (DNS rebinding simulation)
    const rawHttpRequest = (opts: {
      method: string;
      reqPath: string;
      headers?: Record<string, string>;
      body?: string;
    }): Promise<{ statusCode: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            method: opts.method,
            path: opts.reqPath,
            headers: opts.headers,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on('end', () =>
              resolve({
                statusCode: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              }),
            );
          },
        );
        req.on('error', reject);
        if (opts.body) req.write(opts.body);
        req.end();
      });

    // 2. H5: Non-loopback Host header (DNS rebinding) rejected with 403 across GET and POST
    for (const reqPath of ['/obsidiary-panel/health', '/obsidiary-panel/']) {
      const evilHostRes = await rawHttpRequest({
        method: 'GET',
        reqPath,
        headers: { Host: 'evil.com:3000' },
      });
      assert.equal(evilHostRes.statusCode, 403, `Expected 403 for evil Host on ${reqPath}`);
      assert.match(evilHostRes.body, /Forbidden host header/i);
    }

    // Fetch valid CSRF token via loopback Host
    const htmlRes = await fetch(`${base}/obsidiary-panel/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    const csrfToken = htmlText.match(/<meta name="obsidiary-csrf" content="([a-f0-9]+)">/i)?.[1];
    assert.ok(csrfToken, 'Expected injected CSRF token');

    const evilPostHostRes = await rawHttpRequest({
      method: 'POST',
      reqPath: '/obsidiary-panel/api/action',
      headers: {
        Host: 'evil.com:3000',
        'Content-Type': 'application/json',
        'X-Obsidiary-Token': csrfToken,
      },
      body: JSON.stringify({ action: 'get_dashboard_state', params: {} }),
    });
    assert.equal(evilPostHostRes.statusCode, 403);
    assert.match(evilPostHostRes.body, /Forbidden host header/i);

    // 3. H5: Timing-safe CSRF rejects both mismatched-length and same-length wrong tokens
    const wrongLenRes = await fetch(`${base}/obsidiary-panel/api/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Obsidiary-Token': 'short',
        Origin: base,
      },
      body: JSON.stringify({ action: 'get_dashboard_state', params: {} }),
    });
    assert.equal(wrongLenRes.status, 403);

    const sameLenWrongToken = (csrfToken[0] === 'a' ? 'b' : 'a') + csrfToken.slice(1);
    const sameLenWrongRes = await fetch(`${base}/obsidiary-panel/api/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Obsidiary-Token': sameLenWrongToken,
        Origin: base,
      },
      body: JSON.stringify({ action: 'get_dashboard_state', params: {} }),
    });
    assert.equal(sameLenWrongRes.status, 403);

    // 4. H11: panelService preserves persisted syncDshAgentsMd: true and gitAutoSnapshot: true
    const dashRes = await fetch(`${base}/obsidiary-panel/api/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Obsidiary-Token': csrfToken,
        Origin: base,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ action: 'get_dashboard_state', params: {} }),
    });
    assert.equal(dashRes.status, 200);
    const dashJson = (await dashRes.json()) as {
      ok: boolean;
      data: { config: { syncDshAgentsMd: boolean; gitAutoSnapshot: boolean } };
    };
    assert.equal(dashJson.ok, true);
    assert.equal(
      dashJson.data.config.syncDshAgentsMd,
      true,
      'H11: DSH panelService must preserve persisted syncDshAgentsMd: true instead of forcing false',
    );
    assert.equal(
      dashJson.data.config.gitAutoSnapshot,
      true,
      'H11: DSH panelService must preserve persisted gitAutoSnapshot: true instead of forcing false',
    );

    // 5. H5: run_connect targeting ['dsh', 'claude-desktop'] refuses live dsh self-mutation without blocking while non-dsh succeeds
    const tConnect = Date.now();
    const connectRes = await fetch(`${base}/obsidiary-panel/api/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Obsidiary-Token': csrfToken,
        Origin: base,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({
        action: 'run_connect',
        params: { targets: ['dsh', 'claude-desktop'] },
      }),
    });
    const connectMs = Date.now() - tConnect;
    assert.equal(connectRes.status, 200);
    assert.ok(connectMs < 1500, `Live DSH Web connect guard must return immediately, took ${connectMs}ms`);
    assert.equal(dshRunnerCalls, 0, 'dsh plugin runner must NOT be called inside DSH Web');
    const connectJson = (await connectRes.json()) as {
      ok: boolean;
      data: { reports: Array<{ target: string; status: string; notes: string[] }> };
    };
    const dshConnectReport = connectJson.data.reports.find((r) => r.target === 'dsh')!;
    const cdConnectReport = connectJson.data.reports.find((r) => r.target === 'claude-desktop')!;
    assert.equal(dshConnectReport.status, 'skipped');
    assert.ok(
      dshConnectReport.notes.some((n) => n.includes('obsidiary connect --target dsh')),
      `Expected manual CLI note, got: ${JSON.stringify(dshConnectReport.notes)}`,
    );
    assert.equal(fs.readFileSync(cordisPath, 'utf8'), '# existing\n[]\n', 'cordis.patch.yml must stay untouched');
    assert.equal(cdConnectReport.status, 'applied', 'Non-dsh targets must still succeed normally');
    assert.equal(fs.existsSync(claudeDesktopConfigPath), true);

    // 6. H5: disconnect_agents targeting ['dsh'] also refuses live self-mutation without blocking
    const disconnectRes = await fetch(`${base}/obsidiary-panel/api/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Obsidiary-Token': csrfToken,
        Origin: base,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({
        action: 'disconnect_agents',
        params: { targets: ['dsh'] },
      }),
    });
    assert.equal(disconnectRes.status, 200);
    assert.equal(dshRunnerCalls, 0);
    const disconnectJson = (await disconnectRes.json()) as {
      ok: boolean;
      data: { reports: Array<{ target: string; status: string; notes: string[] }> };
    };
    const dshDisconnectReport = disconnectJson.data.reports.find((r) => r.target === 'dsh')!;
    assert.equal(dshDisconnectReport.status, 'skipped');
    assert.ok(
      dshDisconnectReport.notes.some((n) => n.includes('obsidiary disconnect --target dsh')),
      `Expected manual disconnect CLI note, got: ${JSON.stringify(dshDisconnectReport.notes)}`,
    );
  } finally {
    for (const d of disposers) d();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    if (prevNoOpen === undefined) delete process.env.OBSIDIARY_DISABLE_BROWSER_OPEN;
    else process.env.OBSIDIARY_DISABLE_BROWSER_OPEN = prevNoOpen;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
