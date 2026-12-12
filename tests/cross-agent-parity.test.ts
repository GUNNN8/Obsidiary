import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AGENT_TARGETS,
  connectTargets,
  disconnectTarget,
  inspectConnectedAgentsHealth,
  type ConnectEnvironment,
} from '../src/adapters/connect.js';
import { buildAntigravityRulesMd } from '../src/adapters/templates.js';
import { resolveConfig, saveUserConfig } from '../src/config.js';
import { runDoctorReport } from '../src/governance/doctor.js';
import { writeDreamPending } from '../src/governance/dream-gate.js';
import { ObsidiaryService } from '../src/governance/service.js';
import { processClaudeCodeHook } from '../src/hooks/claude-code.js';
import { getPreRecallStatePath } from '../src/hooks/pre-recall-core.js';
import { buildManagedAgentInstructionsBlock } from '../src/vault/hot-index.js';
import { scaffoldVault } from '../src/vault/scaffold.js';

function withTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Stage 18A/21: Claude Code hooks share Pre-Recall dedup and native Agent(haiku) Tier 2 without capture overhead', async () => {
  const tmp = withTempDir('obsidiary-s18-claude-hooks-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  try {
    const cfgPath = path.join(tmp, 'config.json');
    process.env.OBSIDIARY_CONFIG_PATH = cfgPath;
    const vaultPath = path.join(tmp, 'vault');
    const cfg = resolveConfig({ vaultPath, syncDshAgentsMd: false });
    const svc = new ObsidiaryService(cfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    svc.initVault();
    svc.saveMemory({
      title: 'Kubernetes 集群部署规范',
      type: 'decision',
      domain: 'tech',
      summary: '所有生产服务通过 ArgoCD GitOps 同步到 Kubernetes 集群',
      content: '核心规则：生产环境严禁手动 kubectl apply，统一走 ArgoCD GitOps。',
      sourceAgent: 'claude-code',
    });
    svc.close();

    // Persist Tier 2 mode (no external LLM) to test SessionStart Tier 2 handoff
    saveUserConfig({
      vaultPath,
      dream: {
        enabled: true,
        tier2HostDelegation: true,
        preferredHostSubagentModel: 'flash_lite',
      },
    });

    writeDreamPending(vaultPath, {
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      tier: 'tier2_host_subagent',
      preferredModel: 'flash_lite',
      workItemsCount: 2,
      summaries: ['整理重复偏好', '规范相对日期'],
      trigger: 'stop',
    });

    const ssOut = await processClaudeCodeHook('session-start', { session_id: 'cc-sess-1', cwd: tmp });
    const ssCtx = ssOut.hookSpecificOutput?.additionalContext ?? '';
    assert.ok(ssCtx.includes('Agent'), 'Claude Code Tier 2 must use native Agent tool');
    assert.ok(ssCtx.includes('model: "haiku"'), 'Claude Code flash_lite tier must map to haiku');
    assert.ok(ssCtx.includes('mcp__obsidiary__memory_dream'), 'Claude Code Tier 2 must use mcp__obsidiary__* tool names');
    assert.ok(!ssCtx.includes('invoke_subagent'), 'Claude Code Tier 2 must NEVER leak Antigravity invoke_subagent');
    assert.ok(!ssCtx.includes('obsidiary_obsidiary'), 'Claude Code Tier 2 must NEVER leak Antigravity plugin prefix');

    // UserPromptSubmit: first call injects matching note and never stores plaintext prompt on disk
    const prompt1 = '帮我确认一下 Kubernetes 集群部署规范 和 ArgoCD GitOps 流程';
    const up1 = await processClaudeCodeHook('user-prompt-submit', {
      session_id: 'cc-sess-1',
      prompt: prompt1,
      cwd: tmp,
    });
    assert.ok(
      up1.hookSpecificOutput?.additionalContext.includes('Kubernetes 集群部署规范'),
      'First UserPromptSubmit should pre-recall matching note',
    );
    const rawStateText = fs.readFileSync(getPreRecallStatePath(vaultPath), 'utf8');
    assert.ok(!rawStateText.includes('Kubernetes'), 'State cache must NEVER store plaintext user prompts');

    // Second UserPromptSubmit on same topic in same session must deduplicate via injectedVersions!
    const up2 = await processClaudeCodeHook('user-prompt-submit', {
      session_id: 'cc-sess-1',
      prompt: '关于 Kubernetes 集群部署规范 和 ArgoCD GitOps 还有什么补充吗？',
      cwd: tmp,
    });
    assert.equal(
      up2.hookSpecificOutput,
      undefined,
      'Second UserPromptSubmit in same session must not re-inject identical note version',
    );

    // When Dream is disabled, Stop hook stays clean no-op
    saveUserConfig({
      dream: { enabled: false, autoTriggerOnStop: false },
    });
    let dreamSpawned = false;
    await processClaudeCodeHook(
      'stop',
      { session_id: 'cc-sess-2', cwd: tmp },
      {
        spawnWorker: () => {
          dreamSpawned = true;
          return true;
        },
      },
    );
    assert.equal(dreamSpawned, false);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 18B/26: Adapter registry supports 5-client focus, ref-counted shared Skill, neutral scaffold, and equal doctor', async () => {
  const tmp = withTempDir('obsidiary-s18-registry-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  try {
    process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');
    const homeDir = path.join(tmp, 'home');
    const vaultPath = path.join(tmp, 'vault');
    fs.mkdirSync(path.join(homeDir, '.dsh'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });

    const cfg = resolveConfig({ vaultPath, syncDshAgentsMd: false });
    const scaf = scaffoldVault(cfg);
    // Neutral scaffold check: no personal hardcoded antigravity.md / deepseek-harness.md
    assert.ok(!scaf.createdFiles.includes('40-Entities/antigravity.md'));
    assert.ok(!scaf.createdFiles.includes('40-Entities/deepseek-harness.md'));
    assert.ok(scaf.createdFiles.includes('40-Entities/model-context-protocol.md'));
    assert.ok(scaf.createdFiles.includes('40-Entities/ai-agents.md'));

    const env: ConnectEnvironment = {
      homeDir,
      dshHome: path.join(homeDir, '.dsh'),
      geminiConfigDir: path.join(homeDir, '.gemini', 'config'),
      agentsHomeDir: path.join(homeDir, '.agents'),
      claudeDesktopConfigPath: path.join(homeDir, 'Claude', 'claude_desktop_config.json'),
      mcpEntryJs: path.join(tmp, 'dist', 'mcp.js'),
      hookEntryJs: path.join(tmp, 'dist', 'hook-session-start.js'),
      preInvokeHookEntryJs: path.join(tmp, 'dist', 'hook-pre-invocation.js'),
      stopHookEntryJs: path.join(tmp, 'dist', 'hook-stop.js'),
      claudeHookEntryJs: path.join(tmp, 'dist', 'hook-claude-code.js'),
      codexHookEntryJs: path.join(tmp, 'dist', 'hook-codex.js'),
    };

    const giantHot = `# MEMORY\n\n${Array.from({ length: 120 }, (_, i) => `- [[20-Domains/tech/note-${i}|技术笔记 ${i}]] — 这是一条用于验证热索引长度截断上限的长摘要内容 #tag${i}`).join('\n')}\n`;

    connectTargets({
      config: cfg,
      targets: [...AGENT_TARGETS],
      hotMemoryMarkdown: giantHot,
      projectRoot: tmp,
      env,
    });

    // Verify Skill distributed to Claude Code, Antigravity, and shared ~/.agents (DSH + Codex)
    for (const skillPath of [
      path.join(homeDir, '.claude', 'skills', 'obsidiary', 'SKILL.md'),
      path.join(homeDir, '.gemini', 'config', 'plugins', 'obsidiary', 'skills', 'obsidiary', 'SKILL.md'),
      path.join(homeDir, '.agents', 'skills', 'obsidiary', 'SKILL.md'),
    ]) {
      assert.ok(fs.existsSync(skillPath), `Expected SKILL.md installed at ${skillPath}`);
    }

    // Verify Claude Code modular rule (~/.claude/rules/obsidiary.md) has NO duplicate MEMORY.md snapshot and empowers direct saves
    const claudeMd = fs.readFileSync(path.join(homeDir, '.claude', 'rules', 'obsidiary.md'), 'utf8');
    assert.ok(!claudeMd.includes('## 当前热记忆索引快照'), 'Claude Code modular rule must not duplicate MEMORY.md');
    assert.ok(claudeMd.includes('主动静默直记'), 'Claude Code rules must enable Claude-native proactive direct writes');
    assert.ok(!claudeMd.includes('严禁前台抢跑'), 'Over-defensive foreground write ban must be removed');
    assert.ok(!claudeMd.includes('as_draft'), 'Draft-inbox bureaucracy must be removed from managed rules');

    // Verify Antigravity rules also empower proactive direct saves (including tool-verified hardware/env facts)
    const agyRules = buildAntigravityRulesMd(vaultPath);
    assert.ok(agyRules.includes('主动静默直记'));
    assert.ok(agyRules.includes('本机硬件/环境配置'));
    assert.ok(!agyRules.includes('禁止在用户未明确要求保存时前台抢跑'));

    // Stage 18.1 regression: mode="upsert" with ONLY structured observations (no content) MUST safely merge
    // instead of destructively overwriting existing evergreen note prose!
    const safeSvc = new ObsidiaryService(cfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    try {
      safeSvc.initVault();
      const beforePref = safeSvc.readNotes(['10-Profile/preferences.md']).found[0]!;
      assert.ok(beforePref.body.includes('本地优先'));
      const upsertRes = safeSvc.saveMemory({
        title: '通用偏好',
        type: 'preference',
        domain: 'profile',
        mode: 'upsert',
        observations: [
          {
            category: 'documentation',
            context: '技术方案编写',
            text: '所有技术方案文档默认先写结论和关键权衡，再展开实现细节',
            tags: ['documentation'],
          },
        ],
        sourceAgent: 'antigravity',
      });
      assert.equal(upsertRes.action, 'appended', 'Structured-only upsert must merge safely as appended');
      const afterPref = safeSvc.readNotes(['10-Profile/preferences.md']).found[0]!;
      assert.ok(afterPref.body.includes('本地优先'), 'Existing evergreen observations MUST survive structured upsert');
      assert.ok(afterPref.body.includes('先写结论和关键权衡'), 'New observation must be merged cleanly');
      assert.ok(afterPref.meta.summary.includes('跨 Agent 通用的沟通风格'), 'Existing summary hook must be preserved');
      assert.equal((afterPref.body.match(/^## Observations$/gm) ?? []).length, 1, 'Must keep single ## Observations heading');
    } finally {
      safeSvc.close();
    }

    // Verify direct buildManagedAgentInstructionsBlock honors maxChars=5500
    const boundedBlock = buildManagedAgentInstructionsBlock(giantHot, vaultPath, 'generic', {
      includeHotSnapshot: true,
      maxChars: 5500,
    });
    assert.ok(boundedBlock.length <= 5600, `Managed block exceeded budget: ${boundedBlock.length}`);

    // Verify equal health inspection across all 5 connected clients
    const health = inspectConnectedAgentsHealth(cfg, env);
    assert.equal(health.length, 5);
    assert.ok(health.every((h) => h.installed && h.ok), `All 5 connected clients must pass health: ${JSON.stringify(health)}`);

    // Verify ref-counted shared Skill: disconnecting DSH while Codex is still installed MUST keep ~/.agents/skills/obsidiary
    disconnectTarget('dsh', env, false);
    assert.equal(
      fs.existsSync(path.join(homeDir, '.agents', 'skills', 'obsidiary', 'SKILL.md')),
      true,
      'Shared ~/.agents/skills/obsidiary must survive DSH disconnect while Codex is still connected',
    );
    // Disconnecting Codex afterward MUST cleanly remove the shared skill directory
    disconnectTarget('codex', env, false);
    assert.equal(
      fs.existsSync(path.join(homeDir, '.agents', 'skills', 'obsidiary')),
      false,
      'Shared ~/.agents/skills/obsidiary must be removed once last dependent client disconnects',
    );

    // Verify doctor report has equal ecosystem check and NO privileged antigravity/dsh or legacy capture rows (8/8)
    const svc = new ObsidiaryService(cfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    try {
      svc.refreshHotIndex({ forceWrite: true });
      const doctor = await runDoctorReport({ config: cfg, service: svc });
      const ids = doctor.checks.map((c) => c.id);
      assert.ok(!ids.includes('antigravity'), 'doctor should not have privileged standalone antigravity row');
      assert.ok(!ids.includes('dsh'), 'doctor should not have privileged standalone dsh row');
      assert.ok(!ids.includes('capture'), 'doctor should not have removed Auto-Capture row');
      assert.ok(ids.includes('agents'), 'doctor must include equal AI Agent Ecosystem row');
      assert.equal(doctor.checks.length, 8);
    } finally {
      svc.close();
    }
  } finally {
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
