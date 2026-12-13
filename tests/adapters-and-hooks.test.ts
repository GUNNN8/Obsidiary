import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import yaml from 'yaml';
import {
  connectTargets,
  disconnectTarget,
  type ConnectEnvironment,
} from '../src/adapters/connect.js';
import {
  buildCodexTomlBlock,
  buildDshCordisPatchBlock,
  buildPortableNodeHookCommand,
  formatNodeBinForShell,
} from '../src/adapters/templates.js';
import { resolveConfig } from '../src/config.js';
import { ObsidiaryService } from '../src/governance/service.js';
import { createWorkspaceVault } from '../src/governance/workspace-vaults.js';
import {
  buildDualVaultSessionStartData,
  capInjectedHotIndex,
  isVaultInitializedOnDisk,
} from '../src/hooks/session-start-core.js';

function isolateConfigEnv(dir: string): { configPath: string; restore: () => void } {
  const prev = process.env.OBSIDIARY_CONFIG_PATH;
  const configPath = path.join(dir, 'config.json');
  process.env.OBSIDIARY_CONFIG_PATH = configPath;
  return {
    configPath,
    restore: () => {
      if (prev === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
      else process.env.OBSIDIARY_CONFIG_PATH = prev;
    },
  };
}

test('Antigravity SessionStart hook returns valid injectSteps JSON and fails open on bad input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-hook-test-'));
  const { configPath, restore } = isolateConfigEnv(dir);
  const vaultPath = path.join(dir, 'vault');
  try {
    const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const svc = new ObsidiaryService(config);
    svc.initVault({ initGit: false });
    svc.saveMemory({
      title: 'Demo Hook Project',
      type: 'project',
      domain: 'project',
      project: 'demo-hook',
      workspacePaths: [dir],
      content: 'Project workspace fixture for SessionStart cwd auto-routing.',
      sourceAgent: 'human',
    });
    svc.close();

    const hookEntry = path.resolve('dist/hook-session-start.js');
    const out = execFileSync(process.execPath, [hookEntry], {
      input: JSON.stringify({
        conversationId: 'conv-1',
        cwd: dir,
        workspacePaths: [dir],
        hookEventName: 'SessionStart',
      }),
      env: {
        ...process.env,
        OBSIDIARY_CONFIG_PATH: configPath,
        OBSIDIARY_VAULT_PATH: vaultPath,
        OBSIDIARY_DISABLE_BACKGROUND_DREAM: '1',
      },
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out) as { injectSteps: { systemMessage: { systemMessage: string } }[] };
    assert.equal(parsed.injectSteps.length, 1);
    assert.match(parsed.injectSteps[0]!.systemMessage.systemMessage, /Obsidiary Long-Term Memory Active/);
    assert.match(parsed.injectSteps[0]!.systemMessage.systemMessage, /当前工作区自动路由项目：demo-hook/);

    // Fail-open on malformed JSON stdin
    const fallback = execFileSync(process.execPath, [hookEntry], {
      input: '{not valid json',
      env: {
        ...process.env,
        OBSIDIARY_CONFIG_PATH: configPath,
        OBSIDIARY_VAULT_PATH: vaultPath,
        OBSIDIARY_DISABLE_BACKGROUND_DREAM: '1',
      },
      encoding: 'utf8',
    });
    assert.equal(fallback.trim(), '{}');
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('connectTargets safely preserves existing cordis.patch.yml custom YAML tags, creates backups, and is idempotent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-connect-test-'));
  const { restore } = isolateConfigEnv(dir);
  const vaultPath = path.join(dir, 'vault');
  const homeDir = path.join(dir, 'home');
  const dshHome = path.join(homeDir, '.dsh');

  try {
    fs.mkdirSync(dshHome, { recursive: true });

    const originalCordis = `# User custom DSH patches
- insert:
    - id: existing-custom-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: my-existing
        transport: stdio
        command: echo
        cwd: !!js process.cwd()
`;
    const cordisPath = path.join(dshHome, 'cordis.patch.yml');
    fs.writeFileSync(cordisPath, originalCordis, 'utf8');

    const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const svc = new ObsidiaryService(config);
    svc.initVault({ initGit: false });
    const hotMd = svc.refreshHotIndex();
    svc.close();

    const fakeRepoRoot = path.join(dir, 'obsidiary-repo');
    const env: ConnectEnvironment = {
      homeDir,
      dshHome,
      geminiConfigDir: path.join(homeDir, '.gemini', 'config'),
      agentsHomeDir: path.join(homeDir, '.agents'),
      mcpEntryJs: path.join(fakeRepoRoot, 'dist', 'mcp.js'),
      hookEntryJs: path.join(fakeRepoRoot, 'dist', 'hook-session-start.js'),
    };

    const first = connectTargets({
      config,
      targets: ['antigravity', 'dsh', 'claude-code', 'codex'],
      hotMemoryMarkdown: hotMd,
      projectRoot: fakeRepoRoot,
      env,
    });
    assert.equal(first.length, 4);

    // Existing DSH patch with !!js tag is preserved untouched and backed up
    const mergedCordis = fs.readFileSync(cordisPath, 'utf8');
    assert.ok(mergedCordis.includes('cwd: !!js process.cwd()'));
    assert.ok(mergedCordis.includes('id: existing-custom-mcp'));
    assert.ok(mergedCordis.includes('id: obsidiary-mcp'));
    assert.equal(first.find((r) => r.target === 'dsh')?.backups.length, 1);

    // Antigravity plugin structure verified (hooks.json at plugin root with SessionStart & PreInvocation)
    const pluginRoot = path.join(env.geminiConfigDir, 'plugins', 'obsidiary');
    assert.ok(fs.existsSync(path.join(pluginRoot, 'plugin.json')));
    assert.ok(fs.existsSync(path.join(pluginRoot, 'mcp_config.json')));
    assert.ok(fs.existsSync(path.join(pluginRoot, 'hooks.json')));
    const hooksJson = fs.readFileSync(path.join(pluginRoot, 'hooks.json'), 'utf8');
    assert.match(hooksJson, /SessionStart/);
    assert.match(hooksJson, /PreInvocation/);
    assert.match(hooksJson, /"Stop"/);
    assert.match(hooksJson, /hook-pre-invocation\.js/);
    assert.match(hooksJson, /hook-stop\.js/);
    assert.ok(fs.existsSync(path.join(pluginRoot, 'rules', 'AGENTS.md')));
    assert.ok(fs.existsSync(path.join(pluginRoot, 'skills', 'obsidiary', 'SKILL.md')));

    // Running connect a second time is strictly idempotent (no duplicated MCP block)
    connectTargets({
      config,
      targets: ['dsh'],
      hotMemoryMarkdown: hotMd,
      projectRoot: fakeRepoRoot,
      env,
    });
    const afterSecond = fs.readFileSync(cordisPath, 'utf8');
    const occurrences = afterSecond.match(/id: obsidiary-mcp/g)?.length ?? 0;
    assert.equal(occurrences, 1);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Antigravity PreInvocation hook enforces all 4 zero-side-effect guardrails', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-preinvoke-test-'));
  const { configPath, restore } = isolateConfigEnv(dir);
  const vaultPath = path.join(dir, 'vault');
  try {
    const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const svc = new ObsidiaryService(config);
    svc.initVault({ initGit: false });
    const food = svc.saveMemory({
      title: '饮食偏好',
      content: '- [food] 喜欢吃凤爪，尤其喜欢中华酒店的凤爪（评价：“绝了”） #food',
      type: 'preference',
      domain: 'life',
    });
    svc.saveMemory({
      title: '私密财务密码',
      content: '绝密口令 ULTRA-SECRET-PREINVOKE-8899',
      type: 'fact',
      domain: 'life',
      visibility: 'private',
    });
    svc.close();

    const preHookEntry = path.resolve('dist/hook-pre-invocation.js');
    const runHook = (payload: unknown) =>
      execFileSync(process.execPath, [preHookEntry], {
        input: typeof payload === 'string' ? payload : JSON.stringify(payload),
        env: {
          ...process.env,
          OBSIDIARY_CONFIG_PATH: configPath,
          OBSIDIARY_VAULT_PATH: vaultPath,
        },
        encoding: 'utf8',
      });

    // 1. Relevant query pre-injects matching note excerpt (<= 1600 chars)
    const out1 = JSON.parse(
      runHook({
        conversationId: 'conv-pre-1',
        invocationNum: 1,
        lastUserInput: '上次说的中华酒店凤爪怎么样？',
        cwd: dir,
        hookEventName: 'PreInvocation',
      }),
    ) as { injectSteps?: { systemMessage: { systemMessage: string } }[] };
    assert.equal(out1.injectSteps?.length, 1);
    const msg1 = out1.injectSteps![0]!.systemMessage.systemMessage;
    assert.match(msg1, /Obsidiary Pre-Recall/);
    assert.match(msg1, /饮食偏好/);
    assert.match(msg1, /中华酒店/);
    assert.ok(msg1.length <= 1600, `Expected <= 1600 chars, got ${msg1.length}`);

    // 2. Guardrail 1: Same conversationId + same lastUserInput (tool loop step 2) returns {} immediately
    const outLoop = JSON.parse(
      runHook({
        conversationId: 'conv-pre-1',
        invocationNum: 2,
        lastUserInput: '上次说的中华酒店凤爪怎么样？',
        cwd: dir,
        hookEventName: 'PreInvocation',
      }),
    ) as Record<string, unknown>;
    assert.deepEqual(outLoop, {});

    // 3. Guardrail 2: Trivial / ack / slash inputs skipped with {}
    for (const trivial of ['好的', 'ok', '继续', '/plan 做个计划', '嗯']) {
      const outTrivial = JSON.parse(
        runHook({
          conversationId: 'conv-pre-2',
          invocationNum: 1,
          lastUserInput: trivial,
          hookEventName: 'PreInvocation',
        }),
      ) as Record<string, unknown>;
      assert.deepEqual(outTrivial, {}, `Expected {} for trivial input: ${trivial}`);
    }

    // 4. Guardrail 3: Private note NEVER injected
    const outPrivate = JSON.parse(
      runHook({
        conversationId: 'conv-pre-3',
        invocationNum: 1,
        lastUserInput: '帮我查一下 ULTRA-SECRET-PREINVOKE-8899',
        hookEventName: 'PreInvocation',
      }),
    ) as Record<string, unknown>;
    assert.deepEqual(outPrivate, {});

    // 5. Guardrail 4: Read-only (access_stats untouched) + Fail-Open on bad JSON
    const verifySvc = new ObsidiaryService(config);
    const accRow = verifySvc.database.db
      .prepare('SELECT access_count FROM access_stats WHERE note_id = ?')
      .get(food.id) as { access_count: number } | undefined;
    assert.equal(accRow, undefined);
    verifySvc.close();

    assert.equal(runHook('{malformed json').trim(), '{}');
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch 2 H6 & H26: POSIX single-quote shell escaping, Windows metacharacter/space handling, YAML apostrophes, Codex TOML escaping, and cordis.patch.yml list round-trip', () => {
  // 1. H6 POSIX: single-quotes protect against $(...), backticks, $VAR, quotes, and apostrophes
  const posixCmd = buildPortableNodeHookCommand({
    entryJs: '/opt/obsidiary/dist/hook-codex.js',
    event: 'user-prompt-submit',
    vaultPath: "/tmp/$(touch /tmp/pwned)/`id`/$HOME/\"q\"/O'Brien",
    nodeBin: "/opt/O'Brien/bin/node",
    platform: 'linux',
  });
  assert.equal(
    posixCmd,
    `'/opt/O'\\''Brien/bin/node' '/opt/obsidiary/dist/hook-codex.js' --event user-prompt-submit --vault '/tmp/$(touch /tmp/pwned)/\`id\`/$HOME/"q"/O'\\''Brien'`,
  );
  // Default `node` remains unquoted on POSIX while args remain single-quoted
  assert.equal(
    buildPortableNodeHookCommand({
      entryJs: '/opt/hook.js',
      vaultPath: '/tmp/vault',
      platform: 'darwin',
    }),
    "node '/opt/hook.js' --vault '/tmp/vault'",
  );
  // Invalid event name rejected
  assert.throws(
    () =>
      buildPortableNodeHookCommand({
        entryJs: '/opt/hook.js',
        event: 'stop; whoami',
        vaultPath: '/tmp/vault',
        platform: 'linux',
      }),
    /Invalid event/i,
  );

  // 2. H6 Windows: rejects unsafe metacharacters and avoids bare leading quoted nodeBin with spaces
  for (const badPath of [
    'C:/Users/Alice/$(whoami)/vault',
    'C:/Users/Alice/`id`/vault',
    'C:/Users/Alice/%TEMP%/vault',
    'C:/Users/Alice/!PATH!/vault',
    'C:/Users/Alice/"quoted"/vault',
  ]) {
    assert.throws(
      () =>
        buildPortableNodeHookCommand({
          entryJs: 'C:/Apps/Obsidiary/dist/hook.js',
          vaultPath: badPath,
          platform: 'win32',
        }),
      /unsafe Windows shell metacharacters/i,
      `Expected win32 rejection for ${badPath}`,
    );
  }
  const winSpacedNode = formatNodeBinForShell('C:\\Program Files\\nodejs\\node.exe', 'win32');
  assert.equal(winSpacedNode.startsWith('"'), false, 'Windows nodeBin with spaces must not start with a bare quote');
  assert.equal(winSpacedNode, 'cmd.exe /d /c call "C:/Program Files/nodejs/node.exe"');
  const winSpacedCmd = buildPortableNodeHookCommand({
    entryJs: 'C:\\Apps\\Obsidiary\\dist\\hook-codex.js',
    event: 'session-start',
    vaultPath: "C:\\Users\\Alice\\O'Brien's Vault",
    nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
    platform: 'win32',
  });
  assert.equal(
    winSpacedCmd,
    `cmd.exe /d /c call "C:/Program Files/nodejs/node.exe" "C:/Apps/Obsidiary/dist/hook-codex.js" --event session-start --vault "C:/Users/Alice/O'Brien's Vault"`,
  );

  // 3. H26 YAML: apostrophe paths produce valid yaml.parse output and newlines are rejected
  const apostropheVault = "C:/Users/Alice/O'Brien's Vault";
  const apostropheMcp = "C:/Apps/O'Brien/obsidiary/dist/mcp.js";
  const apostropheNode = "C:/Apps/O'Brien/node.exe";
  const dshBlock = buildDshCordisPatchBlock({
    mcpEntryJs: apostropheMcp,
    vaultPath: apostropheVault,
    nodeBin: apostropheNode,
  });
  const parsedYaml = yaml.parse(dshBlock) as Array<{
    insert: Array<{
      id: string;
      config: { command: string; args: string[]; env: { OBSIDIARY_VAULT_PATH: string } };
    }>;
  }>;
  assert.equal(Array.isArray(parsedYaml), true);
  assert.equal(parsedYaml[0]?.insert?.[0]?.id, 'obsidiary-mcp');
  assert.equal(parsedYaml[0]?.insert?.[0]?.config.command, apostropheNode);
  assert.deepEqual(parsedYaml[0]?.insert?.[0]?.config.args, [apostropheMcp]);
  assert.equal(parsedYaml[0]?.insert?.[0]?.config.env.OBSIDIARY_VAULT_PATH, apostropheVault);

  assert.throws(
    () => buildDshCordisPatchBlock({ mcpEntryJs: '/opt/mcp.js\n- evil: 1', vaultPath: '/tmp/v' }),
    /newline/i,
  );
  assert.throws(
    () => buildDshCordisPatchBlock({ mcpEntryJs: '/opt/mcp.js', vaultPath: '/tmp/v\nevil' }),
    /newline/i,
  );

  // 4. H26 Codex TOML: quotes/backslashes escaped cleanly and newlines rejected
  const tomlBlock = buildCodexTomlBlock({
    mcpEntryJs: '/opt/my "quoted" app/dist/mcp.js',
    vaultPath: '/tmp/vault "quoted"',
    nodeBin: '/opt/bin/"node"',
  });
  assert.ok(tomlBlock.includes('command = "/opt/bin/\\"node\\""'));
  assert.ok(tomlBlock.includes('args = ["/opt/my \\"quoted\\" app/dist/mcp.js"]'));
  assert.ok(tomlBlock.includes('OBSIDIARY_VAULT_PATH = "/tmp/vault \\"quoted\\""'));
  assert.throws(
    () => buildCodexTomlBlock({ mcpEntryJs: '/opt/mcp.js\n[evil]', vaultPath: '/tmp/v' }),
    /newline/i,
  );
  assert.throws(
    () => buildCodexTomlBlock({ mcpEntryJs: '/opt/mcp.js', vaultPath: '/tmp/v\n[evil]' }),
    /newline/i,
  );

  // 5. H26 cordis.patch.yml commented empty list `# comment\n[]` connect & disconnect + Codex unmanaged table guard
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-h26-test-'));
  const { restore } = isolateConfigEnv(dir);
  try {
    const homeDir = path.join(dir, 'home');
    const dshHome = path.join(homeDir, '.dsh');
    const codexDir = path.join(homeDir, '.codex');
    const vaultPath = path.join(dir, 'vault');
    fs.mkdirSync(dshHome, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    const cordisPath = path.join(dshHome, 'cordis.patch.yml');
    fs.writeFileSync(cordisPath, '# DSH custom comment\n[]\n', 'utf8');

    const codexTomlPath = path.join(codexDir, 'config.toml');
    const unmanagedCodexToml =
      '[features]\ncustom = true\n\n[mcp_servers.obsidiary]\ncommand = "custom-node"\nargs = ["/custom/mcp.js"]\n';
    fs.writeFileSync(codexTomlPath, unmanagedCodexToml, 'utf8');

    const cfg = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const env: ConnectEnvironment = {
      homeDir,
      dshHome,
      geminiConfigDir: path.join(homeDir, '.gemini', 'config'),
      agentsHomeDir: path.join(homeDir, '.agents'),
      mcpEntryJs: path.join(dir, 'dist', 'mcp.js'),
      hookEntryJs: path.join(dir, 'dist', 'hook-session-start.js'),
      runDshPluginCommand: () => ({ ok: true }),
    };

    const reports = connectTargets({
      config: cfg,
      targets: ['dsh', 'codex'],
      hotMemoryMarkdown: '# MEMORY\n',
      projectRoot: dir,
      env,
    });

    // cordis.patch.yml parses cleanly as valid YAML array (not `[]\n\n- insert:`)
    const connectedCordis = fs.readFileSync(cordisPath, 'utf8');
    assert.ok(connectedCordis.includes('# DSH custom comment'));
    const parsedConnected = yaml.parse(connectedCordis) as unknown[];
    assert.equal(Array.isArray(parsedConnected), true);
    assert.equal(parsedConnected.length, 1);

    // Disconnect restores valid empty YAML array `[]` (not null)
    disconnectTarget('dsh', env, false);
    const disconnectedCordis = fs.readFileSync(cordisPath, 'utf8');
    assert.ok(disconnectedCordis.includes('[]\n'));
    assert.deepEqual(yaml.parse(disconnectedCordis), []);

    // Also verify bare empty file connect -> disconnect writes exact `[]\n`
    fs.writeFileSync(cordisPath, '[]\n', 'utf8');
    connectTargets({
      config: cfg,
      targets: ['dsh'],
      hotMemoryMarkdown: '# MEMORY\n',
      projectRoot: dir,
      env,
    });
    assert.equal((yaml.parse(fs.readFileSync(cordisPath, 'utf8')) as unknown[]).length, 1);
    disconnectTarget('dsh', env, false);
    assert.equal(fs.readFileSync(cordisPath, 'utf8'), '[]\n');
    assert.deepEqual(yaml.parse(fs.readFileSync(cordisPath, 'utf8')), []);

    // Unmanaged Codex [mcp_servers.obsidiary] is left untouched with a warning (no duplicate table!)
    const codexReport = reports.find((r) => r.target === 'codex')!;
    assert.ok(
      codexReport.notes.some((n) => /unmanaged \[mcp_servers\.obsidiary\]/i.test(n)),
      `Expected unmanaged warning note, got: ${JSON.stringify(codexReport.notes)}`,
    );
    const finalToml = fs.readFileSync(codexTomlPath, 'utf8');
    assert.equal(finalToml, unmanagedCodexToml);
    assert.equal(finalToml.match(/\[mcp_servers\.obsidiary\]/g)?.length, 1);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch 2 H27: Claude Code and Codex connect/disconnect preserve user hooks inside shared matcher groups', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-h27-hooks-'));
  const { restore } = isolateConfigEnv(dir);
  try {
    const homeDir = path.join(dir, 'home');
    const claudeSettingsPath = path.join(homeDir, '.claude', 'settings.json');
    const codexHooksPath = path.join(homeDir, '.codex', 'hooks.json');
    const vaultPath = path.join(dir, 'vault');
    fs.mkdirSync(path.dirname(claudeSettingsPath), { recursive: true });
    fs.mkdirSync(path.dirname(codexHooksPath), { recursive: true });

    // Seed mixed matcher groups containing BOTH a user custom hook AND a previous Obsidiary hook
    fs.writeFileSync(
      claudeSettingsPath,
      JSON.stringify(
        {
          hooks: {
            SessionStart: [
              {
                matcher: 'custom-matcher',
                hooks: [
                  { type: 'command', command: 'echo user-claude-session-hook', timeout: 10 },
                  { type: 'command', command: 'node "/old/hook-claude-code.js" --event session-start --vault "/old"', timeout: 5 },
                ],
              },
            ],
            Stop: [
              {
                matcher: '',
                hooks: [
                  { type: 'command', command: 'node "/old/hook-claude-code.js" --event stop --vault "/old"', timeout: 3 },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    fs.writeFileSync(
      codexHooksPath,
      JSON.stringify(
        {
          hooks: {
            SessionStart: [
              {
                matcher: 'startup|resume',
                hooks: [
                  { type: 'command', command: 'echo user-codex-session-hook', timeout: 10 },
                  { type: 'command', command: 'node "/old/hook-codex.js" --event session-start --vault "/old"', timeout: 5 },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const cfg = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const env: ConnectEnvironment = {
      homeDir,
      dshHome: path.join(homeDir, '.dsh'),
      geminiConfigDir: path.join(homeDir, '.gemini', 'config'),
      agentsHomeDir: path.join(homeDir, '.agents'),
      mcpEntryJs: path.join(dir, 'dist', 'mcp.js'),
      hookEntryJs: path.join(dir, 'dist', 'hook-session-start.js'),
      claudeHookEntryJs: path.join(dir, 'dist', 'hook-claude-code.js'),
      codexHookEntryJs: path.join(dir, 'dist', 'hook-codex.js'),
    };

    // 1. Connect must strip ONLY the old Obsidiary hook item while preserving the user's hook in its matcher group
    connectTargets({
      config: cfg,
      targets: ['claude-code', 'codex'],
      hotMemoryMarkdown: '# MEMORY\n',
      projectRoot: dir,
      env,
    });

    const claudeAfterConnect = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8')) as {
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>;
    };
    const claudeUserGroup = claudeAfterConnect.hooks.SessionStart?.find(
      (g) => g.matcher === 'custom-matcher',
    );
    assert.ok(claudeUserGroup, 'User Claude matcher group must survive connect');
    assert.deepEqual(
      claudeUserGroup.hooks.map((h) => h.command),
      ['echo user-claude-session-hook'],
      'Only old Obsidiary command should be removed from user Claude matcher group',
    );
    const claudeObsCommands = (claudeAfterConnect.hooks.SessionStart ?? [])
      .flatMap((g) => g.hooks)
      .filter((h) => h.command.includes('hook-claude-code.js'));
    assert.equal(claudeObsCommands.length, 1, 'Fresh Claude Obsidiary hook must exist exactly once');
    assert.equal(claudeAfterConnect.hooks.Stop?.length, 1, 'Old pure-Obsidiary Stop group replaced cleanly');

    const codexAfterConnect = JSON.parse(fs.readFileSync(codexHooksPath, 'utf8')) as {
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>;
    };
    const codexUserCommands = (codexAfterConnect.hooks.SessionStart ?? [])
      .flatMap((g) => g.hooks)
      .filter((h) => h.command === 'echo user-codex-session-hook');
    assert.equal(codexUserCommands.length, 1, 'User Codex hook in shared matcher group must survive connect');
    const codexObsCommands = (codexAfterConnect.hooks.SessionStart ?? [])
      .flatMap((g) => g.hooks)
      .filter((h) => h.command.includes('hook-codex.js'));
    assert.equal(codexObsCommands.length, 1, 'Fresh Codex Obsidiary hook must exist exactly once');

    // 2. Co-locate another user hook directly into Obsidiary's own matcher group, then disconnect
    claudeAfterConnect.hooks.UserPromptSubmit![0]!.hooks.push({
      command: 'echo co-located-claude-user-hook',
    });
    fs.writeFileSync(claudeSettingsPath, JSON.stringify(claudeAfterConnect, null, 2), 'utf8');

    codexAfterConnect.hooks.UserPromptSubmit![0]!.hooks.push({
      command: 'echo co-located-codex-user-hook',
    });
    fs.writeFileSync(codexHooksPath, JSON.stringify(codexAfterConnect, null, 2), 'utf8');

    const claudeRm = disconnectTarget('claude-code', env, false);
    const codexRm = disconnectTarget('codex', env, false);
    assert.equal(claudeRm.status, 'removed');
    assert.equal(codexRm.status, 'removed');

    const claudeAfterRm = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8')) as {
      hooks?: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>;
    };
    assert.deepEqual(
      claudeAfterRm.hooks?.SessionStart?.flatMap((g) => g.hooks.map((h) => h.command)),
      ['echo user-claude-session-hook'],
    );
    assert.deepEqual(
      claudeAfterRm.hooks?.UserPromptSubmit?.flatMap((g) => g.hooks.map((h) => h.command)),
      ['echo co-located-claude-user-hook'],
      'Co-located user hook inside Obsidiary matcher group must survive Claude disconnect',
    );
    assert.equal(
      claudeAfterRm.hooks?.Stop,
      undefined,
      'Pure-Obsidiary Stop matcher group must be deleted when empty',
    );

    const codexAfterRm = JSON.parse(fs.readFileSync(codexHooksPath, 'utf8')) as {
      hooks?: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>;
    };
    assert.deepEqual(
      codexAfterRm.hooks?.SessionStart?.flatMap((g) => g.hooks.map((h) => h.command)),
      ['echo user-codex-session-hook'],
    );
    assert.deepEqual(
      codexAfterRm.hooks?.UserPromptSubmit?.flatMap((g) => g.hooks.map((h) => h.command)),
      ['echo co-located-codex-user-hook'],
      'Co-located user hook inside Obsidiary matcher group must survive Codex disconnect',
    );
    assert.equal(
      codexAfterRm.hooks?.Stop,
      undefined,
      'Pure-Obsidiary Stop matcher group must be deleted when empty',
    );
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch 3 (#21, #25): isVaultInitializedOnDisk guards empty dirs, workspace SessionStart works without global vault, and hot index is capped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-b3-hooks-'));
  const { restore } = isolateConfigEnv(dir);
  const prevDisableDream = process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM;
  process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM = '1';

  try {
    const emptyDir = path.join(dir, 'empty-dir');
    fs.mkdirSync(emptyDir, { recursive: true });
    assert.equal(isVaultInitializedOnDisk(emptyDir), false);

    // Workspace vault still injects SessionStart even when global vault path does not exist on disk
    const missingGlobalVault = path.join(dir, 'nonexistent-global-vault');
    const wsDir = path.join(dir, 'ws-only-repo');
    fs.mkdirSync(wsDir, { recursive: true });
    const created = createWorkspaceVault({ workspacePath: wsDir, slug: 'ws-solo' });
    assert.equal(isVaultInitializedOnDisk(created.binding.vaultPath), true);

    const cfg = resolveConfig({
      vaultPath: missingGlobalVault,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
    });
    const out = buildDualVaultSessionStartData({
      config: cfg,
      cwd: wsDir,
      hostKind: 'antigravity',
      skipDreamSpawn: true,
    });
    assert.ok(out, 'SessionStart must still inject bound workspace vault when global vault is missing');
    assert.equal(out.workspaceSlug, 'ws-solo');
    assert.ok(out.fullText.includes('Obsidiary Workspace Vault Active'));
    assert.equal(fs.existsSync(missingGlobalVault), false, 'Missing global vault must not be created');

    // capInjectedHotIndex enforces line & byte ceilings
    const giantHot = Array.from({ length: 300 }, (_, i) => `- [[note-${i}]] — line ${i}`).join('\n');
    const capped = capInjectedHotIndex(giantHot);
    assert.ok(capped.split('\n').length <= 222);
    assert.ok(capped.includes('...(hot index truncated)'));
  } finally {
    if (prevDisableDream === undefined) delete process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM;
    else process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM = prevDisableDream;
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
