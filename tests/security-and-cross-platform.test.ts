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
  formatNodeBinForShell,
} from '../src/adapters/templates.js';
import { resolveConfig, toForwardSlash, writeUserConfigFile } from '../src/config.js';
import { isSupportedNodeVersion, runDoctorReport } from '../src/governance/doctor.js';
import { ObsidiaryService } from '../src/governance/service.js';
import { handleControlPlaneAction } from '../src/ui/controller.js';
import { buildOpenBrowserCommand } from '../src/ui/http-server.js';
import {
  getVaultGitCommitDetail,
  listVaultGitHistory,
  restoreVaultFileFromGit,
} from '../src/vault/git-history.js';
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
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');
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
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Security C7: assertPathInsideVault blocks symlink/junction escape and readParsedNote returns null on directories', async () => {
  const tmp = createTempDir('obsidiary-sec-symlink-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');
  const vaultPath = path.join(tmp, 'vault');
  const outsideDir = path.join(tmp, 'outside');
  const realSubDir = path.join(vaultPath, '10-Profile');
  fs.mkdirSync(realSubDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideSecret = path.join(outsideDir, 'secret.md');
  fs.writeFileSync(outsideSecret, '# Outside Secret\n', 'utf8');

  // Use NTFS junction on Windows so no elevated privilege is required; dir symlink on POSIX
  const escapeLinkPath = path.join(vaultPath, 'escape-link');
  fs.symlinkSync(outsideDir, escapeLinkPath, process.platform === 'win32' ? 'junction' : 'dir');

  try {
    const cfg = resolveConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
    });

    assert.throws(
      () => assertPathInsideVault(vaultPath, 'escape-link/secret.md'),
      /symlink|junction|outside vault/i,
    );
    assert.throws(
      () => assertPathInsideVault(vaultPath, 'escape-link/nested/new-note.md'),
      /symlink|junction|outside vault/i,
    );
    assert.throws(
      () => readParsedNote(vaultPath, 'escape-link/secret.md'),
      /symlink|junction|outside vault/i,
    );
    assert.throws(
      () =>
        writeNoteAtomic(
          cfg,
          'escape-link/pwned.md',
          {
            id: 'mem_symlink_test',
            title: 'Pwned',
            type: 'fact',
            domain: 'tech',
            visibility: 'shared',
            status: 'active',
            confidence: 'high',
            summary: 'x',
            tags: [],
            valid_from: new Date().toISOString(),
            source_agent: 'human',
            created: new Date().toISOString(),
            updated: new Date().toISOString(),
          },
          '# Pwned',
        ),
      /symlink|junction|outside vault/i,
    );
    assert.equal(fs.existsSync(path.join(outsideDir, 'pwned.md')), false);

    assert.throws(
      () => deleteNoteFile(cfg, 'escape-link/secret.md'),
      /symlink|junction|outside vault/i,
    );
    assert.equal(fs.readFileSync(outsideSecret, 'utf8'), '# Outside Secret\n');

    await assert.rejects(
      () => restoreVaultFileFromGit(cfg, 'deadbeef', 'escape-link/secret.md'),
      /symlink|junction|outside vault/i,
    );

    // Reading an existing real directory inside vault returns null cleanly instead of EISDIR
    assert.equal(readParsedNote(vaultPath, '10-Profile'), null);
  } finally {
    try {
      fs.unlinkSync(escapeLinkPath);
    } catch {
      // ignore if already removed
    }
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Security C6: Git history hides private note filenames/diffs and blocks restore unless includePrivate=true', async () => {
  const tmp = createTempDir('obsidiary-sec-git-privacy-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');
  const vaultPath = path.join(tmp, 'vault');
  fs.mkdirSync(path.join(vaultPath, '20-Domains', 'tech'), { recursive: true });
  fs.mkdirSync(path.join(vaultPath, '20-Domains', 'life'), { recursive: true });
  fs.mkdirSync(path.join(vaultPath, '20-Domains', 'private'), { recursive: true });

  const runGit = (args: string[]): string => {
    const res = spawnSync('git', args, { cwd: vaultPath, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  try {
    const cfg = resolveConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
    });

    runGit(['init']);
    fs.writeFileSync(
      path.join(vaultPath, '20-Domains', 'tech', 'public-guide.md'),
      '---\ntitle: Public Guide\nvisibility: shared\n---\n# Public Guide\n\nPUBLIC-VISIBLE-TOKEN-111\n',
      'utf8',
    );
    // Private note with a completely normal (non-"private") filename
    fs.writeFileSync(
      path.join(vaultPath, '20-Domains', 'life', 'health-diary.md'),
      '---\ntitle: Health Diary\nvisibility: private\n---\n# Health Diary\n\nPRIVATE-DIFF-SECRET-222\n',
      'utf8',
    );
    // Deleted-later private note (verifies Git blob inspection even after file is removed from disk)
    fs.writeFileSync(
      path.join(vaultPath, '20-Domains', 'life', 'ephemeral-journal.md'),
      '---\ntitle: Ephemeral Journal\nvisibility: private\n---\n# Ephemeral Journal\n\nEPHEMERAL-BLOB-SECRET-555\n',
      'utf8',
    );
    // Path-based private note
    fs.writeFileSync(
      path.join(vaultPath, '20-Domains', 'private', 'vault-pin.md'),
      '# Vault PIN\n\nPIN-SECRET-333\n',
      'utf8',
    );
    runGit(['add', '-A']);
    runGit(['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', 'mixed commit', '--no-gpg-sign']);
    const mixedHash = runGit(['rev-parse', 'HEAD']);

    // Commit 2 touches ONLY private notes (updates health-diary.md and deletes ephemeral-journal.md)
    fs.writeFileSync(
      path.join(vaultPath, '20-Domains', 'life', 'health-diary.md'),
      '---\ntitle: Health Diary\nvisibility: private\n---\n# Health Diary\n\nPRIVATE-UPDATE-SECRET-444\n',
      'utf8',
    );
    fs.unlinkSync(path.join(vaultPath, '20-Domains', 'life', 'ephemeral-journal.md'));
    runGit(['add', '-A']);
    runGit(['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', 'private diary update', '--no-gpg-sign']);
    const privateOnlyHash = runGit(['rev-parse', 'HEAD']);

    // 1. listVaultGitHistory (default includePrivate=false) hides private filenames & private-only commits
    const histDefault = await listVaultGitHistory(vaultPath, 30);
    assert.equal(histDefault.isGitRepo, true);
    const defaultFiles = histDefault.commits.flatMap((c) => c.files);
    assert.ok(defaultFiles.includes('20-Domains/tech/public-guide.md'));
    assert.equal(defaultFiles.includes('20-Domains/life/health-diary.md'), false);
    assert.equal(defaultFiles.includes('20-Domains/life/ephemeral-journal.md'), false);
    assert.equal(defaultFiles.includes('20-Domains/private/vault-pin.md'), false);
    assert.equal(
      histDefault.commits.some((c) => c.hash === privateOnlyHash),
      false,
      'Private-only commit must be omitted when includePrivate=false',
    );

    // Explicit opt-in includePrivate=true reveals all commits & files
    const histOptIn = await listVaultGitHistory(vaultPath, 30, { includePrivate: true });
    const optInFiles = histOptIn.commits.flatMap((c) => c.files);
    assert.ok(optInFiles.includes('20-Domains/life/health-diary.md'));
    assert.ok(optInFiles.includes('20-Domains/life/ephemeral-journal.md'));
    assert.ok(optInFiles.includes('20-Domains/private/vault-pin.md'));

    // 2. getVaultGitCommitDetail (default includePrivate=false) omits private files and strips their diff hunks
    const detailDefault = await getVaultGitCommitDetail(vaultPath, mixedHash);
    assert.deepEqual(
      detailDefault.files.map((f) => f.path),
      ['20-Domains/tech/public-guide.md'],
    );
    assert.ok(detailDefault.diff.includes('PUBLIC-VISIBLE-TOKEN-111'));
    assert.equal(detailDefault.diff.includes('PRIVATE-DIFF-SECRET-222'), false);
    assert.equal(detailDefault.diff.includes('EPHEMERAL-BLOB-SECRET-555'), false);
    assert.equal(detailDefault.diff.includes('PIN-SECRET-333'), false);
    assert.equal(detailDefault.diff.includes('health-diary.md'), false);
    assert.equal(detailDefault.diff.includes('ephemeral-journal.md'), false);
    assert.equal(detailDefault.diff.includes('vault-pin.md'), false);

    // Deletion commit of private note must also redact deleted plaintext lines via parent blob check
    const deleteCommitDetail = await getVaultGitCommitDetail(vaultPath, privateOnlyHash);
    assert.deepEqual(deleteCommitDetail.files, []);
    assert.equal(deleteCommitDetail.diff.includes('EPHEMERAL-BLOB-SECRET-555'), false);
    assert.equal(deleteCommitDetail.diff.includes('PRIVATE-UPDATE-SECRET-444'), false);

    // Explicit opt-in includePrivate=true returns full files and diff
    const detailOptIn = await getVaultGitCommitDetail(vaultPath, mixedHash, { includePrivate: true });
    assert.ok(detailOptIn.files.some((f) => f.path === '20-Domains/life/health-diary.md'));
    assert.ok(detailOptIn.diff.includes('PRIVATE-DIFF-SECRET-222'));

    // 3. restoreVaultFileFromGit refuses private notes when includePrivate=false without touching disk
    await assert.rejects(
      () => restoreVaultFileFromGit(cfg, mixedHash, '20-Domains/life/health-diary.md'),
      /private/i,
    );
    await assert.rejects(
      () => restoreVaultFileFromGit(cfg, mixedHash, '20-Domains/life/ephemeral-journal.md'),
      /private/i,
    );
    await assert.rejects(
      () => restoreVaultFileFromGit(cfg, mixedHash, '20-Domains/private/vault-pin.md'),
      /private/i,
    );
    assert.equal(fs.existsSync(path.join(vaultPath, '20-Domains', 'life', 'ephemeral-journal.md')), false);
    const diaryAfterBlocked = fs.readFileSync(
      path.join(vaultPath, '20-Domains', 'life', 'health-diary.md'),
      'utf8',
    );
    assert.ok(diaryAfterBlocked.includes('PRIVATE-UPDATE-SECRET-444'));

    // Explicit opt-in includePrivate=true restores cleanly
    const restored = await restoreVaultFileFromGit(cfg, mixedHash, '20-Domains/life/health-diary.md', {
      includePrivate: true,
    });
    assert.equal(restored.relPath, '20-Domains/life/health-diary.md');
    const diaryAfterOptIn = fs.readFileSync(
      path.join(vaultPath, '20-Domains', 'life', 'health-diary.md'),
      'utf8',
    );
    assert.ok(diaryAfterOptIn.includes('PRIVATE-DIFF-SECRET-222'));
    assert.equal(diaryAfterOptIn.includes('PRIVATE-UPDATE-SECRET-444'), false);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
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
    const claudeCmdWin = buildClaudeCodeHookCommand({
      claudeHookEntryJs: 'C:\\Apps\\Obsidiary\\dist\\hook-claude-code.js',
      vaultPath: 'C:\\Users\\Alice\\ObsidiaryVault',
      event: 'session-start',
      platform: 'win32',
    });
    assert.equal(
      claudeCmdWin,
      'node "C:/Apps/Obsidiary/dist/hook-claude-code.js" --event session-start --vault "C:/Users/Alice/ObsidiaryVault"',
    );
    assert.ok(!claudeCmdWin.includes('&&') && !claudeCmdWin.includes('OBSIDIARY_VAULT_PATH='));

    const claudeCmdPosix = buildClaudeCodeHookCommand({
      claudeHookEntryJs: '/opt/obsidiary/dist/hook-claude-code.js',
      vaultPath: '/Users/alice/ObsidiaryVault',
      event: 'session-start',
      platform: 'linux',
    });
    assert.equal(
      claudeCmdPosix,
      "node '/opt/obsidiary/dist/hook-claude-code.js' --event session-start --vault '/Users/alice/ObsidiaryVault'",
    );

    const agyHooksRaw = buildAntigravityHooksJson({
      hookEntryJs: '/opt/obsidiary/dist/hook-session-start.js',
      preInvokeHookEntryJs: '/opt/obsidiary/dist/hook-pre-invocation.js',
      stopHookEntryJs: '/opt/obsidiary/dist/hook-stop.js',
      vaultPath: '/Users/alice/ObsidiaryVault',
      nodeBin: '/opt/homebrew/bin/node',
      platform: 'darwin',
    });
    const agyHooks = JSON.parse(agyHooksRaw) as Record<string, Record<string, { command: string }[]>>;
    assert.equal(
      agyHooks['obsidiary-session-start']?.SessionStart?.[0]?.command,
      "'/opt/homebrew/bin/node' '/opt/obsidiary/dist/hook-session-start.js' --vault '/Users/alice/ObsidiaryVault'",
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
    const expectedNodePrefix = `${formatNodeBinForShell(customNode)} `;
    const claudeSettings = JSON.parse(
      fs.readFileSync(path.join(homeDir, '.claude', 'settings.json'), 'utf8'),
    ) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } };
    assert.ok(
      claudeSettings.hooks.SessionStart[0]?.hooks[0]?.command.startsWith(expectedNodePrefix),
    );
    assert.ok(fs.readFileSync(env.claudeDesktopConfigPath!, 'utf8').includes(customNode));
    assert.ok(fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8').includes(customNode));
    const codexHooks = JSON.parse(
      fs.readFileSync(path.join(homeDir, '.codex', 'hooks.json'), 'utf8'),
    ) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } };
    assert.ok(
      codexHooks.hooks.SessionStart[0]?.hooks[0]?.command.startsWith(expectedNodePrefix),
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

test('Security H8: privacy-check.mjs blocks banned paths (.local-docs, vault, .env, sqlite/db) in both default and --staged modes', () => {
  const tmp = createTempDir('obsidiary-sec-privacy-h8-');
  const scriptPath = path.resolve('scripts/privacy-check.mjs');
  const cleanEnv = { ...process.env };
  delete cleanEnv.OBSIDIARY_PRIVACY_BLOCKLIST;

  const runGit = (args: string[]): string => {
    const res = spawnSync('git', args, { cwd: tmp, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  const runPrivacyCheck = (extraArgs: string[] = []) =>
    spawnSync(process.execPath, [scriptPath, '--root', tmp, ...extraArgs], {
      env: cleanEnv,
      encoding: 'utf8',
    });

  try {
    runGit(['init']);

    // Standard repo ignore rules + safe tracked files (including src/vault/ and .env.* templates)
    fs.writeFileSync(path.join(tmp, '.gitignore'), '/.local-docs/\n/vault/\n.env\n.env.*\n!.env.example\n!.env.sample\n!.env.template\n', 'utf8');
    fs.mkdirSync(path.join(tmp, 'src', 'vault'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'vault', 'store.ts'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(tmp, '.env.example'), 'OBSIDIARY_API_KEY=sk-test-12345678901234567890\n', 'utf8');
    fs.writeFileSync(path.join(tmp, '.env.sample'), 'PORT=4319\n', 'utf8');
    fs.writeFileSync(path.join(tmp, '.env.template'), 'HOST=127.0.0.1\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'README.md'), '# Clean Repo\n', 'utf8');

    // Ignored local workspace files on disk (NOT tracked or staged) must not false-positive
    fs.mkdirSync(path.join(tmp, '.local-docs'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'vault'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.local-docs', 'secret.md'), '# Internal scratch\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'vault', 'note.md'), '# Personal vault note\n', 'utf8');
    fs.writeFileSync(path.join(tmp, '.env'), 'SECRET=1\n', 'utf8');

    runGit(['add', '.gitignore', 'src/vault/store.ts', '.env.example', '.env.sample', '.env.template', 'README.md']);

    const cleanStaged = runPrivacyCheck(['--staged']);
    assert.equal(cleanStaged.status, 0, `Expected clean staged repo to pass, got:\n${cleanStaged.stderr}`);
    const cleanDefault = runPrivacyCheck();
    assert.equal(cleanDefault.status, 0, `Expected clean default repo to pass, got:\n${cleanDefault.stderr}`);

    runGit(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'clean baseline', '--no-gpg-sign']);

    // Force-stage all banned path categories (including real SQLite header with NUL bytes, -wal/-shm, .sqlite3, .db, nested vault/, .env.local)
    fs.mkdirSync(path.join(tmp, 'nested', 'vault'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'nested', 'vault', 'diary.md'), '# Nested vault\n', 'utf8');
    fs.writeFileSync(path.join(tmp, '.env.local'), 'TOKEN=1\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'index.sqlite'), Buffer.from('SQLite format 3\0\x00\x01\x02'));
    fs.writeFileSync(path.join(tmp, 'index.sqlite-wal'), Buffer.from([0, 1, 2, 3]));
    fs.writeFileSync(path.join(tmp, 'index.sqlite-shm'), Buffer.from([0, 1, 2, 3]));
    fs.writeFileSync(path.join(tmp, 'backup.sqlite3'), Buffer.from('SQLite format 3\0'));
    fs.writeFileSync(path.join(tmp, 'cache.db'), Buffer.from('SQLite format 3\0'));

    const bannedPaths = [
      '.local-docs/secret.md',
      'vault/note.md',
      'nested/vault/diary.md',
      '.env',
      '.env.local',
      'index.sqlite',
      'index.sqlite-wal',
      'index.sqlite-shm',
      'backup.sqlite3',
      'cache.db',
    ];
    runGit(['add', '-f', ...bannedPaths]);

    // 1. --staged mode MUST catch every single banned path with [banned-path]
    const stagedBlocked = runPrivacyCheck(['--staged']);
    assert.equal(stagedBlocked.status, 1);
    for (const rel of bannedPaths) {
      assert.ok(
        stagedBlocked.stderr.includes(`${rel}:1 [banned-path]`),
        `Expected --staged mode to report [banned-path] for ${rel}, got:\n${stagedBlocked.stderr}`,
      );
    }

    // 2. Default mode BEFORE commit (cached index) MUST catch every single banned path
    const defaultBeforeCommit = runPrivacyCheck();
    assert.equal(defaultBeforeCommit.status, 1);
    for (const rel of bannedPaths) {
      assert.ok(
        defaultBeforeCommit.stderr.includes(`${rel}:1 [banned-path]`),
        `Expected default mode (indexed) to report [banned-path] for ${rel}, got:\n${defaultBeforeCommit.stderr}`,
      );
    }

    // 3. Default mode AFTER commit (tracked in HEAD) MUST STILL catch every single banned path
    runGit(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'track banned files', '--no-gpg-sign']);
    const defaultAfterCommit = runPrivacyCheck();
    assert.equal(defaultAfterCommit.status, 1);
    for (const rel of bannedPaths) {
      assert.ok(
        defaultAfterCommit.stderr.includes(`${rel}:1 [banned-path]`),
        `Expected default mode (committed) to report [banned-path] for ${rel}, got:\n${defaultAfterCommit.stderr}`,
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Security H9 & #10-20: privacy-check.mjs catches escaped/non-ASCII/multi-word/lowercase/WSL/file-URL/Gemini-key leaks and smart blocklist boundaries', () => {
  const tmp = createTempDir('obsidiary-sec-privacy-h9-');
  const scriptPath = path.resolve('scripts/privacy-check.mjs');
  const cleanEnv = { ...process.env };
  delete cleanEnv.OBSIDIARY_PRIVACY_BLOCKLIST;

  const scanText = (name: string, content: string, blocklistPath?: string) => {
    const filePath = path.join(tmp, name);
    fs.writeFileSync(filePath, content, 'utf8');
    const env = blocklistPath
      ? { ...cleanEnv, OBSIDIARY_PRIVACY_BLOCKLIST: blocklistPath }
      : cleanEnv;
    return spawnSync(process.execPath, [scriptPath, '--root', tmp, '--file', filePath], {
      env,
      encoding: 'utf8',
    });
  };

  try {
    // Dynamically assemble synthetic leak fixtures so this test file itself stays privacy-clean
    const jsonEscapedWinPath = JSON.stringify(['C:', 'Users', 'RealOwner', 'Vault'].join('\\'));
    const nonAsciiWinPath = ['C:', 'Users', '张三', 'ObsidiaryVault'].join('/');
    const multiWordWinPath = ['C:', 'Users', 'John SecretLast', 'ObsidiaryVault'].join('/');
    const multiWordJsonWinPath = JSON.stringify(['C:', 'Users', 'John SecretLast', 'ObsidiaryVault'].join('\\'));
    const lowerDriveSlash = ['d:', 'PrivateRepo', 'secret.ts'].join('/');
    const lowerDriveEscaped = JSON.stringify(['d:', 'PrivateRepo', 'secret.ts'].join('\\'));
    const lowerDriveFileUrl = ['file://', 'd:', 'PrivateRepo', 'secret.ts'].join('/');
    const wslUserPath = ['', 'mnt', 'c', 'Users', 'RealOwner', 'notes'].join('/');
    const wslMountDPath = ['', 'mnt', 'd', 'PrivateRepo', 'secret.ts'].join('/');
    const wslMountCPath = ['', 'mnt', 'c', 'PrivateVault', 'notes'].join('/');
    const fileUrlMacPath = ['file://', 'Users', 'RealOwner', 'notes'].join('/');
    const fileUrlLinuxPath = ['file://', 'home', 'RealOwner', 'notes'].join('/');
    const fileUrlWinPath = ['file://', 'C:', 'Users', 'RealOwner', 'notes'].join('/');
    const geminiKey = 'AI' + 'za' + 'SyA1234567890abcdefGHIJKLMN01234567';
    const geminiKeyTrailingDash = 'AI' + 'za' + 'SyA1234567890abcdefGHIJKLMN0123456-';
    assert.equal(geminiKey.length, 39);
    assert.equal(geminiKeyTrailingDash.length, 39);

    const expectedViolations: Array<{ name: string; text: string; rule: RegExp }> = [
      { name: 'json-win.json', text: `{"vault": ${jsonEscapedWinPath}}\n`, rule: /\[local-home-path\]/ },
      { name: 'non-ascii.md', text: `Vault at ${nonAsciiWinPath}\n`, rule: /\[local-home-path\]/ },
      { name: 'multi-word.md', text: `Vault at ${multiWordWinPath}\n`, rule: /\[local-home-path\]/ },
      { name: 'multi-word-json.json', text: `{"vault": ${multiWordJsonWinPath}}\n`, rule: /\[local-home-path\]/ },
      { name: 'lower-drive.ts', text: `const p = '${lowerDriveSlash}';\n`, rule: /\[personal-drive-path\]/ },
      { name: 'lower-drive-escaped.json', text: `{"cwd": ${lowerDriveEscaped}}\n`, rule: /\[personal-drive-path\]/ },
      { name: 'lower-drive-file-url.md', text: `Link: ${lowerDriveFileUrl}\n`, rule: /\[personal-drive-path\]/ },
      { name: 'wsl-user.md', text: `WSL path: ${wslUserPath}\n`, rule: /\[local-home-path\]/ },
      { name: 'wsl-mount-d.md', text: `WSL drive: ${wslMountDPath}\n`, rule: /\[personal-drive-path\]/ },
      { name: 'wsl-mount-c.md', text: `WSL private: ${wslMountCPath}\n`, rule: /\[personal-drive-path\]/ },
      { name: 'file-url-mac.md', text: `URI: ${fileUrlMacPath}\n`, rule: /\[local-home-path\]/ },
      { name: 'file-url-linux.md', text: `URI: ${fileUrlLinuxPath}\n`, rule: /\[local-home-path\]/ },
      { name: 'file-url-win.md', text: `URI: ${fileUrlWinPath}\n`, rule: /\[local-home-path\]/ },
      { name: 'gemini-key.env.example', text: `GEMINI_API_KEY=${geminiKey}\n`, rule: /\[secret-token\]/ },
      { name: 'gemini-key-dash.env.example', text: `GEMINI_API_KEY="${geminiKeyTrailingDash}"\n`, rule: /\[secret-token\]/ },
    ];

    for (const tc of expectedViolations) {
      const res = scanText(tc.name, tc.text);
      assert.equal(res.status, 1, `Expected ${tc.name} to FAIL privacy-check, stdout=${res.stdout}`);
      assert.match(res.stderr, tc.rule, `Expected ${tc.name} stderr to match ${tc.rule}, got:\n${res.stderr}`);
    }

    // #10-20: Local privacy blocklist smart boundary checks
    const blocklistPath = path.join(tmp, 'smart-blocklist.txt');
    fs.writeFileSync(blocklistPath, '.mysecret\nrealowner\nrealowner_work\n', 'utf8');

    const dotLeading = scanText('bl-dot.md', 'Stored under ~/.config/.mysecret/token and ".mysecret"\n', blocklistPath);
    assert.equal(dotLeading.status, 1, `Expected dot-leading .mysecret to be caught, stdout=${dotLeading.stdout}`);
    assert.match(dotLeading.stderr, /\[local-blocklist\]/);

    const underscoreJoined = scanText('bl-underscore.md', 'Profile realowner_work is active.\n', blocklistPath);
    assert.equal(underscoreJoined.status, 1, `Expected underscore-joined realowner_work to be caught, stdout=${underscoreJoined.stdout}`);
    assert.match(underscoreJoined.stderr, /\[local-blocklist\]/);

    // Verify alphanumeric token alone catches underscore-joined identifier without matching unrelated superstring
    const singleTokenBlocklist = path.join(tmp, 'single-token-blocklist.txt');
    fs.writeFileSync(singleTokenBlocklist, 'realowner\n', 'utf8');
    const underscoreFromBase = scanText('bl-underscore-base.md', 'Workspace: my_realowner_work\n', singleTokenBlocklist);
    assert.equal(underscoreFromBase.status, 1);
    assert.match(underscoreFromBase.stderr, /\[local-blocklist\]/);
    const unrelatedWord = scanText('bl-unrelated.md', 'Word: unrealowner or realowner2\n', singleTokenBlocklist);
    assert.equal(unrelatedWord.status, 0, `Expected unrelated superstring to pass, stderr=${unrelatedWord.stderr}`);

    // Legitimate allowlisted placeholder examples & http/https URLs must still pass with 0 violations
    const allowedDoc = [
      'Windows example: C:/Users/Alice/ObsidiaryVault',
      'JSON Windows example: "C:\\\\Users\\\\Alice\\\\ObsidiaryVault"',
      'Prose Windows example: Use C:/Users/Alice or ~/ObsidiaryVault on Windows',
      'macOS example: /Users/alice/ObsidiaryVault',
      'Linux example: /home/dev/ObsidiaryVault',
      'file URL allowlisted: file:///Users/alice/notes and file:///C:/Users/Alice/notes',
      'WSL allowlisted: /mnt/c/Users/Alice/ObsidiaryVault and /mnt/d/projects/demo',
      'Lowercase allowlisted drive: d:/projects/demo and "d:\\\\work\\\\demo\\\\src"',
      'HTTP URLs skipped: https://example.com/Users/RealOwner/docs and http://127.0.0.1:4319/home/RealOwner',
      'Synthetic key: sk-test-12345678901234567890',
    ].join('\n') + '\n';
    const allowedRes = scanText('allowed-placeholders.md', allowedDoc);
    assert.equal(allowedRes.status, 0, `Expected allowlisted placeholders to pass, got:\n${allowedRes.stderr}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
