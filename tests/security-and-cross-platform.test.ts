import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildWin32DshPluginCommandLine,
  connectTargets,
  isEphemeralNpxPath,
  isValidDshProfileName,
  resolveDefaultConnectEnv,
  type ConnectEnvironment,
} from '../src/adapters/connect.js';
import {
  buildAntigravityHooksJson,
  buildClaudeCodeHookCommand,
  buildPortableNodeHookCommand,
} from '../src/adapters/templates.js';
import { resolveConfig, toForwardSlash, writeUserConfigFile } from '../src/config.js';
import { isSupportedNodeVersion, runDoctorReport } from '../src/governance/doctor.js';
import { ObsidiaryService } from '../src/governance/service.js';
import { handleControlPlaneAction } from '../src/ui/controller.js';
import { buildOpenBrowserCommand } from '../src/ui/http-server.js';
import { restoreVaultFileFromGit } from '../src/vault/git-history.js';
import { scaffoldVault } from '../src/vault/scaffold.js';
import {
  assertPathInsideVault,
  deleteNoteFile,
  moveNoteAtomic,
  readParsedNote,
  writeNoteAtomic,
} from '../src/vault/store.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Security: assertPathInsideVault blocks sibling-prefix path traversal across read/write/delete/move/git-restore', async () => {
  const tmp = createTempDir('obsidiary-sec-traversal-');
  const vaultPath = path.join(tmp, 'vault');
  const siblingPath = path.join(tmp, 'vault-sibling');
  fs.mkdirSync(vaultPath, { recursive: true });
  fs.mkdirSync(siblingPath, { recursive: true });
  const secretFile = path.join(siblingPath, 'secret.md');
  fs.writeFileSync(secretFile, '# Top Secret Outside Vault\n', 'utf8');

  try {
    const cfg = resolveConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
    });

    // Sibling prefix bypass attempt: "../vault-sibling/secret.md" starts with resolved vaultPath string!
    assert.throws(() => assertPathInsideVault(vaultPath, '../vault-sibling/secret.md'), /outside vault/i);
    assert.throws(() => assertPathInsideVault(vaultPath, '..'), /outside vault/i);
    assert.throws(() => assertPathInsideVault(vaultPath, '.'), /outside vault/i);
    assert.throws(() => assertPathInsideVault(vaultPath, ''), /invalid vault path/i);
    assert.throws(() => assertPathInsideVault(vaultPath, '10-Profile/bad\0.md'), /invalid vault path/i);

    assert.throws(() => readParsedNote(vaultPath, '../vault-sibling/secret.md'), /outside vault/i);
    assert.throws(
      () =>
        writeNoteAtomic(
          cfg,
          '../vault-sibling/pwned.md',
          {
            id: 'mem_test',
            title: 'Pwned',
            type: 'fact',
            domain: 'tech',
            visibility: 'shared',
            status: 'active',
            confidence: 'high',
            summary: 'x',
            tags: [],
            relations: [],
            workspace_paths: [],
            anchors: [],
            valid_from: new Date().toISOString(),
            source_agent: 'human',
            created: new Date().toISOString(),
            updated: new Date().toISOString(),
          },
          '# Pwned',
        ),
      /outside vault/i,
    );
    assert.throws(() => deleteNoteFile(cfg, '../vault-sibling/secret.md'), /outside vault/i);
    assert.throws(
      () =>
        moveNoteAtomic(
          cfg,
          '10-Profile/a.md',
          '../vault-sibling/secret.md',
          {
            id: 'mem_test',
            title: 'Pwned',
            type: 'fact',
            domain: 'tech',
            visibility: 'shared',
            status: 'active',
            confidence: 'high',
            summary: 'x',
            tags: [],
            relations: [],
            workspace_paths: [],
            anchors: [],
            valid_from: new Date().toISOString(),
            source_agent: 'human',
            created: new Date().toISOString(),
            updated: new Date().toISOString(),
          },
          '# Pwned',
        ),
      /outside vault/i,
    );
    await assert.rejects(
      () => restoreVaultFileFromGit(cfg, 'deadbeef', '../vault-sibling/secret.md'),
      /disallowed path|outside vault/i,
    );

    // Sibling secret file remains completely untouched
    assert.equal(fs.readFileSync(secretFile, 'utf8'), '# Top Secret Outside Vault\n');

    // Valid nested path inside vault works and canonicalizes
    const valid = assertPathInsideVault(vaultPath, '/10-Profile/../10-Profile/about-me.md');
    assert.equal(valid.normalizedRel, '10-Profile/about-me.md');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Security: buildOpenBrowserCommand avoids Windows cmd.exe, preserves & query params, and rejects non-loopback URLs', () => {
  const winSpec = buildOpenBrowserCommand('http://127.0.0.1:4319/?tab=models&vault=demo', 'win32');
  assert.ok(winSpec);
  assert.equal(winSpec.command, 'rundll32.exe');
  assert.deepEqual(winSpec.args, [
    'url.dll,FileProtocolHandler',
    'http://127.0.0.1:4319/?tab=models&vault=demo',
  ]);

  const macSpec = buildOpenBrowserCommand('http://localhost:4319/?tab=recall&vault=acme', 'darwin');
  assert.ok(macSpec);
  assert.equal(macSpec.command, 'open');
  assert.deepEqual(macSpec.args, ['http://localhost:4319/?tab=recall&vault=acme']);

  const linuxSpec = buildOpenBrowserCommand('http://[::1]:4319/?tab=archive', 'linux');
  assert.ok(linuxSpec);
  assert.equal(linuxSpec.command, 'xdg-open');

  // Non-loopback and non-HTTP URLs must be rejected
  assert.equal(buildOpenBrowserCommand('https://127.0.0.1:4319/', 'win32'), null);
  assert.equal(buildOpenBrowserCommand('http://example.com:4319/', 'win32'), null);
  assert.equal(buildOpenBrowserCommand('http://127.0.0.1.example.com/', 'win32'), null);
  assert.equal(buildOpenBrowserCommand('file:///etc/passwd', 'linux'), null);
  assert.equal(buildOpenBrowserCommand('javascript:alert(1)', 'darwin'), null);
});

test('Cross-platform: portable --vault hooks, --node-bin propagation, newline guard, and clean stdout JSON', () => {
  const tmp = createTempDir('obsidiary-sec-hooks-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  const prevSkipObs = process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY;
  process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');
  process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY = '1';

  try {
    // 1. Portable hook commands never use Windows `set ... &&` or POSIX inline env prefix
    const claudeCmd = buildClaudeCodeHookCommand({
      claudeHookEntryJs: 'C:\\Apps\\Obsidiary\\dist\\hook-claude-code.js',
      vaultPath: 'C:\\Users\\Alice\\ObsidiaryVault',
      event: 'session-start',
    });
    assert.equal(
      claudeCmd,
      'node "C:/Apps/Obsidiary/dist/hook-claude-code.js" --event session-start --vault "C:/Users/Alice/ObsidiaryVault"',
    );
    assert.ok(!claudeCmd.includes('&&') && !claudeCmd.includes('OBSIDIARY_VAULT_PATH='));

    const agyHooksRaw = buildAntigravityHooksJson({
      hookEntryJs: '/opt/obsidiary/dist/hook-session-start.js',
      preInvokeHookEntryJs: '/opt/obsidiary/dist/hook-pre-invocation.js',
      stopHookEntryJs: '/opt/obsidiary/dist/hook-stop.js',
      vaultPath: '/Users/alice/ObsidiaryVault',
      nodeBin: '/opt/homebrew/bin/node',
    });
    const agyHooks = JSON.parse(agyHooksRaw) as Record<string, Record<string, { command: string }[]>>;
    assert.equal(
      agyHooks['obsidiary-session-start']?.SessionStart?.[0]?.command,
      '"/opt/homebrew/bin/node" "/opt/obsidiary/dist/hook-session-start.js" --vault "/Users/alice/ObsidiaryVault"',
    );
    assert.ok(!agyHooksRaw.includes('&&') && !agyHooksRaw.includes('OBSIDIARY_VAULT_PATH='));

    // Newline injection rejected
    assert.throws(
      () =>
        buildPortableNodeHookCommand({
          entryJs: '/opt/hook.js',
          vaultPath: '/tmp/vault\necho pwned',
        }),
      /newline/i,
    );
    assert.throws(
      () =>
        buildPortableNodeHookCommand({
          entryJs: '/opt/hook.js',
          vaultPath: '/tmp/vault',
          nodeBin: '/usr/bin/node\r\necho bad',
        }),
      /newline/i,
    );

    // 2. End-to-end --vault CLI flag overrides OBSIDIARY_VAULT_PATH env & stdout is pure JSON
    const vaultPath = path.join(tmp, 'real-vault');
    const cfg = resolveConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
    });
    const svc = new ObsidiaryService(cfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    svc.initVault({ initGit: false });
    svc.close();

    const claudeEntry = path.resolve('dist/hook-claude-code.js');
    const agyEntry = path.resolve('dist/hook-session-start.js');
    const badEnvVault = path.join(tmp, 'non-existent-env-vault');

    const claudeRun = spawnSync(
      process.execPath,
      [claudeEntry, '--event', 'session-start', '--vault', vaultPath],
      {
        input: JSON.stringify({ session_id: 's1', cwd: tmp }),
        env: {
          ...process.env,
          OBSIDIARY_VAULT_PATH: badEnvVault,
          OBSIDIARY_DISABLE_BACKGROUND_DREAM: '1',
          NODE_OPTIONS: '--trace-warnings',
        },
        encoding: 'utf8',
      },
    );
    assert.equal(claudeRun.status, 0);
    const claudeParsed = JSON.parse(claudeRun.stdout) as {
      hookSpecificOutput?: { hookEventName: string; additionalContext: string };
    };
    assert.equal(claudeParsed.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.ok(claudeParsed.hookSpecificOutput?.additionalContext.includes(toForwardSlash(vaultPath)));

    const agyRun = spawnSync(process.execPath, [agyEntry, '--vault', vaultPath], {
      input: JSON.stringify({ conversationId: 'c1', cwd: tmp }),
      env: {
        ...process.env,
        OBSIDIARY_VAULT_PATH: badEnvVault,
        OBSIDIARY_DISABLE_BACKGROUND_DREAM: '1',
        NODE_OPTIONS: '--trace-warnings',
      },
      encoding: 'utf8',
    });
    assert.equal(agyRun.status, 0);
    const agyParsed = JSON.parse(agyRun.stdout) as {
      injectSteps?: { systemMessage: { systemMessage: string } }[];
    };
    assert.equal(agyParsed.injectSteps?.length, 1);
    assert.ok(agyParsed.injectSteps?.[0]?.systemMessage.systemMessage.includes(toForwardSlash(vaultPath)));

    // 3. --node-bin propagates to all 5 client configs
    const homeDir = path.join(tmp, 'home');
    const customNode = '/opt/homebrew/bin/node';
    const env: ConnectEnvironment = {
      ...resolveDefaultConnectEnv(path.resolve('.'), { nodeBin: customNode }),
      homeDir,
      dshHome: path.join(homeDir, '.dsh'),
      geminiConfigDir: path.join(homeDir, '.gemini', 'config'),
      agentsHomeDir: path.join(homeDir, '.agents'),
      claudeDesktopConfigPath: path.join(homeDir, 'claude_desktop_config.json'),
      runDshPluginCommand: () => ({ ok: true }),
    };
    const reports = connectTargets({
      config: cfg,
      targets: ['antigravity', 'dsh', 'claude-code', 'claude-desktop', 'codex'],
      hotMemoryMarkdown: '# MEMORY\n',
      projectRoot: path.resolve('.'),
      env,
    });
    assert.equal(reports.length, 5);
    assert.ok(
      fs
        .readFileSync(path.join(env.geminiConfigDir, 'plugins', 'obsidiary', 'mcp_config.json'), 'utf8')
        .includes(customNode),
    );
    assert.ok(fs.readFileSync(path.join(env.dshHome, 'cordis.patch.yml'), 'utf8').includes(customNode));
    assert.ok(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8').includes(customNode));
    const claudeSettings = JSON.parse(
      fs.readFileSync(path.join(homeDir, '.claude', 'settings.json'), 'utf8'),
    ) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } };
    assert.ok(
      claudeSettings.hooks.SessionStart[0]?.hooks[0]?.command.startsWith(`"${customNode}" `),
    );
    assert.ok(fs.readFileSync(env.claudeDesktopConfigPath!, 'utf8').includes(customNode));
    assert.ok(fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8').includes(customNode));
    const codexHooks = JSON.parse(
      fs.readFileSync(path.join(homeDir, '.codex', 'hooks.json'), 'utf8'),
    ) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } };
    assert.ok(
      codexHooks.hooks.SessionStart[0]?.hooks[0]?.command.startsWith(`"${customNode}" `),
    );
  } finally {
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    if (prevSkipObs === undefined) delete process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY;
    else process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY = prevSkipObs;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Security & distribution: _npx detection, DSH profile validation, config 0o600 permissions, and URL protocol checks', async () => {
  const tmp = createTempDir('obsidiary-sec-dist-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'obs-cfg', 'config.json');

  try {
    // 1. Ephemeral npx/dlx path detection
    assert.equal(isEphemeralNpxPath('/Users/alice/.npm/_npx/abcdef/node_modules/obsidiary'), true);
    assert.equal(isEphemeralNpxPath('C:\\Users\\Alice\\AppData\\Local\\npm-cache\\_npx\\123\\obsidiary'), true);
    assert.equal(isEphemeralNpxPath('/tmp/npx-cache/obsidiary'), true);
    assert.equal(isEphemeralNpxPath('/home/dev/.cache/pnpm/dlx/xyz/pkg'), true);
    assert.equal(isEphemeralNpxPath('/usr/local/lib/node_modules/obsidiary'), false);

    const fakeNpxRoot = path.join(tmp, '_npx', 'ephemeral', 'obsidiary');
    fs.mkdirSync(fakeNpxRoot, { recursive: true });
    const homeDir = path.join(tmp, 'home');
    const vaultPath = path.join(tmp, 'vault');
    const cfg = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const [npxReport] = connectTargets({
      config: cfg,
      targets: ['claude-desktop'],
      hotMemoryMarkdown: '# MEMORY\n',
      projectRoot: fakeNpxRoot,
      env: {
        ...resolveDefaultConnectEnv(fakeNpxRoot),
        homeDir,
        claudeDesktopConfigPath: path.join(homeDir, 'claude_desktop_config.json'),
      },
      dryRun: true,
    });
    assert.ok(
      npxReport?.notes.some((n) => n.includes('ephemeral npx/dlx cache')),
      'connectTargets must warn when invoked from an ephemeral _npx path',
    );

    // 2. DSH profile validation & Windows command quoting
    assert.equal(isValidDshProfileName('web'), true);
    assert.equal(isValidDshProfileName('agy-bridge'), true);
    assert.equal(isValidDshProfileName('prod_1.0'), true);
    assert.equal(isValidDshProfileName('web & calc'), false);
    assert.equal(isValidDshProfileName('../escape'), false);
    assert.equal(isValidDshProfileName('web;rm -rf'), false);
    assert.throws(
      () => buildWin32DshPluginCommandLine({ profile: 'web & whoami', action: 'add', target: 'C:/pkg' }),
      /Invalid DSH profile/i,
    );
    assert.throws(
      () => buildWin32DshPluginCommandLine({ profile: 'web', action: 'add', target: 'C:/pkg"bad' }),
      /Unsafe characters/i,
    );
    const winCmd = buildWin32DshPluginCommandLine({
      profile: 'web',
      action: 'add',
      target: 'C:/Apps/My & App/packages/dsh-obsidiary',
    });
    assert.equal(winCmd, '"dsh plugin --profile web add "C:/Apps/My & App/packages/dsh-obsidiary""');

    // 3. Config file permissions (0o600 on POSIX)
    writeUserConfigFile({ vaultPath });
    const cfgPath = process.env.OBSIDIARY_CONFIG_PATH!;
    assert.ok(fs.existsSync(cfgPath));
    if (process.platform !== 'win32') {
      const fileMode = fs.statSync(cfgPath).mode & 0o777;
      const dirMode = fs.statSync(path.dirname(cfgPath)).mode & 0o777;
      assert.equal(fileMode, 0o600);
      assert.equal(dirMode, 0o700);
    }

    // 4. Control Plane endpoint URL protocol validation
    const svc = new ObsidiaryService(cfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    try {
      svc.initVault({ initGit: false });
      const llmRes = (await handleControlPlaneAction(
        { service: svc, surface: 'web-http' },
        'test_dream_llm',
        { baseUrl: 'file:///etc/passwd', model: 'test-model' },
      )) as { ok: boolean; error?: string };
      assert.equal(llmRes.ok, false);
      assert.match(llmRes.error ?? '', /协议|URL/);

      const embRes = (await handleControlPlaneAction(
        { service: svc, surface: 'web-http' },
        'test_embedding',
        { provider: 'openai', baseUrl: 'ftp://example.com/v1', model: 'embed-x', apiKey: 'sk-test-12345678901234567890' },
      )) as { ok: boolean; error?: string };
      assert.equal(embRes.ok, false);
      assert.match(embRes.error ?? '', /协议|URL/);

      const ollamaRes = (await handleControlPlaneAction(
        { service: svc, surface: 'web-http' },
        'list_ollama_models',
        { baseUrl: 'gopher://127.0.0.1:70' },
      )) as { ok: boolean; error?: string };
      assert.equal(ollamaRes.ok, false);
      assert.match(ollamaRes.error ?? '', /协议|URL/);
    } finally {
      svc.close();
    }
  } finally {
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Doctor & Scaffold: exact Node >=22.13.0 check, distUiOk check, and neutral seed notes', async () => {
  // 1. Semver check
  assert.equal(isSupportedNodeVersion('22.13.0'), true);
  assert.equal(isSupportedNodeVersion('v22.14.2'), true);
  assert.equal(isSupportedNodeVersion('24.0.0'), true);
  assert.equal(isSupportedNodeVersion('22.12.9'), false);
  assert.equal(isSupportedNodeVersion('20.19.0'), false);
  assert.equal(isSupportedNodeVersion('invalid'), false);

  const tmp = createTempDir('obsidiary-sec-doctor-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  const prevSkipObs = process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY;
  process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');
  process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY = '1';

  try {
    // 2. Doctor fails Compiled Binaries when dist/ui/dashboard.html is missing
    const fakeRoot = path.join(tmp, 'fake-root');
    fs.mkdirSync(path.join(fakeRoot, 'dist'), { recursive: true });
    for (const f of [
      'mcp.js',
      'hook-session-start.js',
      'hook-pre-invocation.js',
      'hook-stop.js',
      'hook-claude-code.js',
      'hook-codex.js',
      'dsh-plugin.js',
      'dream-worker.js',
    ]) {
      fs.writeFileSync(path.join(fakeRoot, 'dist', f), '// stub\n', 'utf8');
    }
    const vaultPath = path.join(tmp, 'standalone-vault');
    const cfg = resolveConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
    });
    scaffoldVault(cfg, { initGit: false });

    const docMissingUi = await runDoctorReport({ config: cfg, projectRoot: fakeRoot });
    const binCheck = docMissingUi.checks.find((c) => c.id === 'binaries');
    assert.ok(binCheck);
    assert.equal(binCheck.ok, false, 'Compiled Binaries must fail when dist/ui/dashboard.html is missing');
    assert.match(binCheck.detail, /dashboard-ui: missing/);

    // 3. Seed notes polish: 14 tools, neutral principles, no false parent workspace_paths binding
    const mcpEntity = fs.readFileSync(path.join(vaultPath, '40-Entities', 'model-context-protocol.md'), 'utf8');
    assert.ok(mcpEntity.includes('14 个核心记忆工具'));
    assert.ok(!mcpEntity.includes('13 个核心记忆工具'));

    const principles = fs.readFileSync(path.join(vaultPath, '10-Profile', 'principles.md'), 'utf8');
    assert.ok(!principles.includes('文档先行四步闭环'));
    assert.ok(principles.includes('可自由编辑或删除'));

    const projSeed = fs.readFileSync(path.join(vaultPath, '30-Projects', 'obsidiary', 'index.md'), 'utf8');
    assert.ok(
      !projSeed.includes('workspace_paths:'),
      'Standalone vault must not falsely bind its parent directory as obsidiary workspace_paths',
    );

    // 4. Inside an actual Obsidiary source repo (parent has package.json name="@gunnn8/obsidiary"), workspace_paths IS written
    const repoDir = path.join(tmp, 'obsidiary-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ name: '@gunnn8/obsidiary' }), 'utf8');
    const inRepoVault = path.join(repoDir, 'vault');
    const inRepoCfg = resolveConfig({
      vaultPath: inRepoVault,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
    });
    scaffoldVault(inRepoCfg, { initGit: false });
    const inRepoProj = fs.readFileSync(path.join(inRepoVault, '30-Projects', 'obsidiary', 'index.md'), 'utf8');
    assert.ok(inRepoProj.includes('workspace_paths:'));
    assert.ok(inRepoProj.includes(toForwardSlash(repoDir)));

    // 5. Compiled dist/cli.js and dist/mcp.js have clean LF shebang (no \r)
    const cliHead = fs.readFileSync(path.resolve('dist/cli.js'), 'utf8').slice(0, 32);
    const mcpHead = fs.readFileSync(path.resolve('dist/mcp.js'), 'utf8').slice(0, 32);
    assert.ok(cliHead.startsWith('#!/usr/bin/env node\n'), `Expected LF shebang in dist/cli.js, got ${JSON.stringify(cliHead)}`);
    assert.ok(mcpHead.startsWith('#!/usr/bin/env node\n'), `Expected LF shebang in dist/mcp.js, got ${JSON.stringify(mcpHead)}`);

    // 6. privacy-check.mjs supports optional local blocklist via OBSIDIARY_PRIVACY_BLOCKLIST
    const blocklistPath = path.join(tmp, 'blocklist.txt');
    fs.writeFileSync(blocklistPath, '# comment\nSecretCodenameXYZ\n内部代号九号\n', 'utf8');
    const badFixture = path.join(tmp, 'bad.md');
    fs.writeFileSync(badFixture, 'Leaked SecretCodenameXYZ and 内部代号九号 here.\n', 'utf8');
    const cleanFixture = path.join(tmp, 'clean.md');
    fs.writeFileSync(cleanFixture, 'Totally clean open-source documentation.\n', 'utf8');

    const blockedRun = spawnSync(
      process.execPath,
      [path.resolve('scripts/privacy-check.mjs'), '--file', badFixture],
      {
        env: { ...process.env, OBSIDIARY_PRIVACY_BLOCKLIST: blocklistPath },
        encoding: 'utf8',
      },
    );
    assert.equal(blockedRun.status, 1);
    assert.match(blockedRun.stderr, /local-blocklist/);

    const cleanRun = spawnSync(
      process.execPath,
      [path.resolve('scripts/privacy-check.mjs'), '--file', cleanFixture],
      {
        env: { ...process.env, OBSIDIARY_PRIVACY_BLOCKLIST: blocklistPath },
        encoding: 'utf8',
      },
    );
    assert.equal(cleanRun.status, 0);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    if (prevSkipObs === undefined) delete process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY;
    else process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY = prevSkipObs;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
