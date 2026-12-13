import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AGENT_TARGETS,
  connectTargets,
  detectInstalledAgents,
  disconnectTargets,
  type ConnectEnvironment,
} from '../src/adapters/connect.js';
import { getDefaultVaultPath, resolveConfig, toForwardSlash } from '../src/config.js';
import { ObsidiaryService } from '../src/governance/service.js';
import { processClaudeCodeHook } from '../src/hooks/claude-code.js';
import { handleControlPlaneAction } from '../src/ui/controller.js';
import { syncAllManagedClientHotFiles } from '../src/vault/hot-index.js';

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

test('Stage 16: cross-platform default vault path avoids hardcoded drive letters and scaffolds dynamically', () => {
  const defaultPath = getDefaultVaultPath();
  assert.ok(defaultPath.endsWith('/ObsidiaryVault'), `Expected ~/ObsidiaryVault default, got ${defaultPath}`);
  assert.equal(
    defaultPath,
    toForwardSlash(path.join(os.homedir(), 'ObsidiaryVault')),
    'Default vault path must resolve dynamically under os.homedir()',
  );

  const tmp = createTempDir('obsidiary-s16-default-');
  const restoreConfigEnv = isolateConfigEnv(tmp);
  const vaultPath = path.join(tmp, 'my-vault');
  try {
    const cfg = resolveConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
    });
    const svc = new ObsidiaryService(cfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    svc.initVault({ initGit: false });
    const projRaw = fs.readFileSync(path.join(vaultPath, '30-Projects', 'obsidiary', 'index.md'), 'utf8');
    assert.ok(projRaw.includes(toForwardSlash(vaultPath)), 'Scaffolded project note should embed dynamic vaultPath');
    assert.ok(!projRaw.includes('/Library/vault'), 'Scaffolded note must not contain legacy hardcoded vault path');
    svc.close();
  } finally {
    restoreConfigEnv();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 16/26: 5-agent auto-detection, connect, modular rule sync, and safe disconnect preserve user configs', () => {
  const tmp = createTempDir('obsidiary-s16-agents-');
  const restoreConfigEnv = isolateConfigEnv(tmp);
  const homeDir = path.join(tmp, 'home');
  const vaultPath = path.join(tmp, 'vault');
  const claudeDesktopConfigPath = path.join(homeDir, 'ClaudeDesktop', 'claude_desktop_config.json');
  const env: ConnectEnvironment = {
    homeDir,
    dshHome: path.join(homeDir, '.dsh'),
    geminiConfigDir: path.join(homeDir, '.gemini', 'config'),
    agentsHomeDir: path.join(homeDir, '.agents'),
    claudeDesktopConfigPath,
    mcpEntryJs: path.join(tmp, 'dist', 'mcp.js'),
    hookEntryJs: path.join(tmp, 'dist', 'hook-session-start.js'),
    preInvokeHookEntryJs: path.join(tmp, 'dist', 'hook-pre-invocation.js'),
    stopHookEntryJs: path.join(tmp, 'dist', 'hook-stop.js'),
    claudeHookEntryJs: path.join(tmp, 'dist', 'hook-claude-code.js'),
    codexHookEntryJs: path.join(tmp, 'dist', 'hook-codex.js'),
  };

  try {
    // Seed existing client directories & user-owned configs to prove non-destructive merge & uninstall
    fs.mkdirSync(env.geminiConfigDir, { recursive: true });
    fs.mkdirSync(env.dshHome, { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.mkdirSync(path.dirname(claudeDesktopConfigPath), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });

    fs.writeFileSync(
      path.join(homeDir, '.claude.json'),
      JSON.stringify({ mcpServers: { existingTool: { command: 'echo' } } }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(homeDir, '.claude', 'settings.json'),
      JSON.stringify(
        {
          hooks: {
            SessionStart: [{ matcher: '', hooks: [{ type: 'command', command: 'echo user-hook' }] }],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const cfg = resolveConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
    });

    const before = detectInstalledAgents(cfg, env);
    assert.equal(before.length, 5);
    assert.ok(before.every((a) => a.detected && !a.installed), 'All 5 clients should be detected but not yet installed');

    const hotV1 = '# MEMORY\n\n- [[10-Profile/about-me|个人档案]] — v1\n';
    const reports = connectTargets({
      config: cfg,
      targets: [...AGENT_TARGETS],
      hotMemoryMarkdown: hotV1,
      projectRoot: tmp,
      env,
    });
    assert.equal(reports.length, 5);
    assert.ok(reports.every((r) => r.status === 'applied'));

    const afterInstall = detectInstalledAgents(cfg, env);
    assert.ok(afterInstall.every((a) => a.installed), 'All 5 clients should report installed after connect');

    // Verify Claude Code preserves existing MCP server AND existing user hook
    const claudeJsonAfter = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
    assert.ok(claudeJsonAfter.mcpServers.existingTool, 'Existing Claude MCP server must be preserved');
    assert.ok(claudeJsonAfter.mcpServers.obsidiary, 'Obsidiary MCP server must be added to Claude');

    const claudeSettingsAfter = JSON.parse(
      fs.readFileSync(path.join(homeDir, '.claude', 'settings.json'), 'utf8'),
    );
    assert.equal(claudeSettingsAfter.hooks.SessionStart.length, 2, 'User hook + Obsidiary hook must coexist');
    assert.equal(claudeSettingsAfter.hooks.UserPromptSubmit.length, 1);
    assert.equal(claudeSettingsAfter.hooks.Stop.length, 1);

    // Verify zero-intrusion on ~/.dsh/AGENTS.md and ~/.codex/AGENTS.md (dynamic channels replace static AGENTS.md blocks)
    assert.equal(fs.existsSync(path.join(env.dshHome, 'AGENTS.md')), false, 'DSH connect must NOT create ~/.dsh/AGENTS.md');
    assert.equal(fs.existsSync(path.join(homeDir, '.codex', 'AGENTS.md')), false, 'Codex connect must NOT create ~/.codex/AGENTS.md');

    // Verify managed hot-sync keeps Claude Code rule protocol-only and never touches AGENTS.md
    const hotV2 = '# MEMORY\n\n- [[10-Profile/about-me|个人档案]] — v2-updated-marker\n';
    const cfgWithTempDsh = { ...cfg, dshAgentsMdPath: path.join(env.dshHome, 'AGENTS.md') };
    syncAllManagedClientHotFiles(cfgWithTempDsh, hotV2, homeDir);
    assert.equal(fs.existsSync(path.join(env.dshHome, 'AGENTS.md')), false, 'Hot sync must never recreate ~/.dsh/AGENTS.md');
    assert.equal(fs.existsSync(path.join(homeDir, '.codex', 'AGENTS.md')), false, 'Hot sync must never recreate ~/.codex/AGENTS.md');
    const claudeRuleContent = fs.readFileSync(path.join(homeDir, '.claude', 'rules', 'obsidiary.md'), 'utf8');
    assert.ok(claudeRuleContent.includes('<!-- OBSIDIARY:START -->'), 'Claude Code ~/.claude/rules/obsidiary.md must hold managed protocol fence');
    assert.ok(!claudeRuleContent.includes('v2-updated-marker'), 'Claude Code modular rule must NOT duplicate MEMORY.md (already injected by SessionStart hook)');
    assert.equal(fs.existsSync(path.join(homeDir, '.claude', 'CLAUDE.md')), false, 'Claude Code connect must NOT touch or create user ~/.claude/CLAUDE.md');

    // Verify safe disconnect removes Obsidiary cleanly (including shared DSH skill) while preserving user configs
    const rmReports = disconnectTargets({
      targets: [...AGENT_TARGETS],
      projectRoot: tmp,
      env,
    });
    assert.ok(rmReports.every((r) => r.status === 'removed'));
    assert.equal(fs.existsSync(path.join(env.agentsHomeDir, 'skills', 'obsidiary')), false);

    const afterDisconnect = detectInstalledAgents(cfg, env);
    assert.ok(afterDisconnect.every((a) => !a.installed), 'All 5 clients should be cleanly disconnected');

    const claudeJsonFinal = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
    assert.ok(claudeJsonFinal.mcpServers.existingTool, 'User MCP server must survive disconnect');
    assert.equal(claudeJsonFinal.mcpServers.obsidiary, undefined);

    const claudeSettingsFinal = JSON.parse(
      fs.readFileSync(path.join(homeDir, '.claude', 'settings.json'), 'utf8'),
    );
    assert.equal(claudeSettingsFinal.hooks.SessionStart.length, 1, 'User SessionStart hook must survive disconnect');
    assert.equal(claudeSettingsFinal.hooks.UserPromptSubmit, undefined);
    assert.equal(claudeSettingsFinal.hooks.Stop, undefined);
  } finally {
    restoreConfigEnv();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 16: Claude Code native hook bridge handles SessionStart, calibrated UserPromptSubmit, and Stop', async () => {
  const tmp = createTempDir('obsidiary-s16-cc-hook-');
  const restoreConfigEnv = isolateConfigEnv(tmp);
  const vaultPath = path.join(tmp, 'vault');
  try {
    const cfg = resolveConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
    });
    const svc = new ObsidiaryService(cfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    svc.initVault({ initGit: false });
    svc.saveMemory({
      title: '网关熔断阈值规范',
      type: 'decision',
      domain: 'work',
      content: '- [rule] 上游 5xx 错误率超过 8% 时触发半开熔断，30 秒后放行探针。',
    });
    svc.close();

    // 1. SessionStart
    const startOut = await processClaudeCodeHook(
      'session-start',
      { cwd: path.dirname(vaultPath) },
      { vaultPathOverride: vaultPath, spawnWorker: () => false },
    );
    assert.equal(startOut.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(startOut.hookSpecificOutput?.additionalContext ?? '', /MEMORY/);

    // 2. UserPromptSubmit positive hit
    const promptPos = await processClaudeCodeHook(
      'user-prompt-submit',
      { prompt: '查一下网关熔断阈值 5xx 错误率是多少' },
      { vaultPathOverride: vaultPath },
    );
    assert.equal(promptPos.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
    assert.match(promptPos.hookSpecificOutput?.additionalContext ?? '', /8%/);

    // 3. UserPromptSubmit unrelated negative blocked
    const promptNeg = await processClaudeCodeHook(
      'user-prompt-submit',
      { prompt: '怎么用 ffmpeg 把 mov 视频无损转码压缩成 mp4' },
      { vaultPathOverride: vaultPath },
    );
    assert.equal(promptNeg.hookSpecificOutput, undefined);

    // 4. Stop respects stop_hook_active guard
    let spawned = false;
    await processClaudeCodeHook(
      'stop',
      { stop_hook_active: true },
      {
        vaultPathOverride: vaultPath,
        spawnWorker: () => {
          spawned = true;
          return true;
        },
      },
    );
    assert.equal(spawned, false);
  } finally {
    restoreConfigEnv();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 16: Control Plane onboarding init_vault & detect_agents work cleanly in isolated config', async () => {
  const tmp = createTempDir('obsidiary-s16-onboard-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  const isolatedCfgPath = path.join(tmp, 'config.json');
  const targetVaultPath = path.join(tmp, 'fresh-vault');
  process.env.OBSIDIARY_CONFIG_PATH = isolatedCfgPath;

  try {
    const initialCfg = resolveConfig({
      vaultPath: targetVaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
    });
    const svc = new ObsidiaryService(initialCfg, undefined, {
      asyncGit: false,
      asyncEmbeddings: false,
      deferDatabaseIfUninitialized: true,
    });
    try {
      // Deferred initialization must NOT pre-create an orphan .obsidiary directory before user confirms onboarding
      assert.equal(fs.existsSync(targetVaultPath), false);

      const before = (await handleControlPlaneAction(
        { service: svc, surface: 'web-http' },
        'get_dashboard_state',
        {},
      )) as { vaultInitialized: boolean; agents: unknown[] };
      assert.equal(before.vaultInitialized, false);
      assert.equal(before.agents.length, 5);
      assert.equal(fs.existsSync(targetVaultPath), false);

      // Connecting clients before initializing the Vault must fail cleanly without creating orphan files
      await assert.rejects(
        () =>
          handleControlPlaneAction(
            { service: svc, surface: 'web-http' },
            'run_connect',
            { targets: ['antigravity'] },
          ),
        /请先完成上方 Vault 初始化/,
      );
      assert.equal(fs.existsSync(targetVaultPath), false);

      const initRes = (await handleControlPlaneAction(
        { service: svc, surface: 'web-http' },
        'init_vault',
        { vaultPath: targetVaultPath },
      )) as { vaultPath: string; totalFiles: number };
      assert.equal(initRes.vaultPath, toForwardSlash(targetVaultPath));
      assert.ok(initRes.totalFiles >= 8);
      assert.equal(fs.existsSync(path.join(targetVaultPath, '.obsidiary', 'index.sqlite')), true);

      const after = (await handleControlPlaneAction(
        { service: svc, surface: 'web-http' },
        'get_dashboard_state',
        {},
      )) as { vaultInitialized: boolean };
      assert.equal(after.vaultInitialized, true);
    } finally {
      svc.close();
    }
  } finally {
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
