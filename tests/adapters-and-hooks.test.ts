import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { connectTargets, type ConnectEnvironment } from '../src/adapters/connect.js';
import { resolveConfig } from '../src/config.js';
import { ObsidiaryService } from '../src/governance/service.js';

test('Antigravity SessionStart hook returns valid injectSteps JSON and fails open on bad input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-hook-test-'));
  const vaultPath = path.join(dir, 'vault');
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
  try {
    const out = execFileSync(process.execPath, [hookEntry], {
      input: JSON.stringify({
        conversationId: 'conv-1',
        cwd: dir,
        workspacePaths: [dir],
        hookEventName: 'SessionStart',
      }),
      env: { ...process.env, OBSIDIARY_VAULT_PATH: vaultPath, OBSIDIARY_DISABLE_BACKGROUND_DREAM: '1' },
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out) as { injectSteps: { systemMessage: { systemMessage: string } }[] };
    assert.equal(parsed.injectSteps.length, 1);
    assert.match(parsed.injectSteps[0]!.systemMessage.systemMessage, /Obsidiary Long-Term Memory Active/);
    assert.match(parsed.injectSteps[0]!.systemMessage.systemMessage, /当前工作区自动路由项目：demo-hook/);

    // Fail-open on malformed JSON stdin
    const fallback = execFileSync(process.execPath, [hookEntry], {
      input: '{not valid json',
      env: { ...process.env, OBSIDIARY_VAULT_PATH: vaultPath, OBSIDIARY_DISABLE_BACKGROUND_DREAM: '1' },
      encoding: 'utf8',
    });
    assert.equal(fallback.trim(), '{}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('connectTargets safely preserves existing cordis.patch.yml custom YAML tags, creates backups, and is idempotent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-connect-test-'));
  const vaultPath = path.join(dir, 'vault');
  const homeDir = path.join(dir, 'home');
  const dshHome = path.join(homeDir, '.dsh');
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

  try {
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
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Antigravity PreInvocation hook enforces all 4 zero-side-effect guardrails', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-preinvoke-test-'));
  const vaultPath = path.join(dir, 'vault');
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
      env: { ...process.env, OBSIDIARY_VAULT_PATH: vaultPath },
      encoding: 'utf8',
    });

  try {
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
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
