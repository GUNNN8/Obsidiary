import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  connectTargets,
  disconnectTarget,
  type ConnectEnvironment,
} from '../src/adapters/connect.js';
import { buildAntigravityRulesMd } from '../src/adapters/templates.js';
import { resolveConfig } from '../src/config.js';
import { ObsidiaryService } from '../src/governance/service.js';
import { MemoryShrinkGuardError } from '../src/types.js';
import { atomicWriteFileSync, withVaultWriteLock } from '../src/vault/lock.js';
import { moveNoteAtomic, writeNoteAtomic } from '../src/vault/store.js';

function withTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Stage 19A: memory_save Safe-by-Default blocks shrinking content upsert on evergreen notes; memory_update supports surgical edits and Shrink Guard', () => {
  const tmp = withTempDir('obsidiary-s19-safe-writes-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  try {
    process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');
    const vaultPath = path.join(tmp, 'vault');
    const cfg = resolveConfig({ vaultPath, syncDshAgentsMd: false });
    const svc = new ObsidiaryService(cfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    try {
      svc.initVault();

      // 1. Default mode="upsert" with a short `content` sentence on evergreen `10-Profile/preferences.md`
      //    MUST auto-merge incrementally instead of wiping out existing observations!
      const beforePref = svc.readNotes(['10-Profile/preferences.md']).found[0]!;
      const safeRes = svc.saveMemory({
        title: '通用偏好',
        type: 'preference',
        domain: 'profile',
        mode: 'upsert',
        content: '- [editor] 编辑器默认开启等宽连字字体 #editor',
        sourceAgent: 'claude-code',
      });
      assert.equal(safeRes.action, 'appended', 'Shrinking content upsert on evergreen note must auto-merge');
      const afterSafe = svc.readNotes(['10-Profile/preferences.md']).found[0]!;
      assert.ok(afterSafe.body.includes('本地优先'), 'Original evergreen content must survive shrinking content upsert');
      assert.ok(afterSafe.body.includes('等宽连字字体'), 'New content line must be appended');
      assert.equal(afterSafe.contentHash !== beforePref.contentHash, true);

      // 2. Explicit mode="overwrite" replaces full body when caller genuinely intends full rewrite
      const ovRes = svc.saveMemory({
        title: '通用偏好',
        type: 'preference',
        domain: 'profile',
        mode: 'overwrite',
        content: '# 通用偏好\n\n## Observations\n- [communication] 精简重写版测试条目 #style\n\n## 补充说明\n原有补充说明段落。\n',
        sourceAgent: 'human',
      });
      assert.equal(ovRes.action, 'updated');
      const afterOv = svc.readNotes(['10-Profile/preferences.md']).found[0]!;
      assert.ok(afterOv.body.includes('精简重写版测试条目'));
      assert.ok(!afterOv.body.includes('本地优先'));

      // 3. Surgical edits via memory_update: find_text + replace_text, section_heading + section_content, append_content
      svc.updateMemory({
        target: '10-Profile/preferences.md',
        findText: '精简重写版测试条目',
        replaceText: '精准局部替换后的条目',
      });
      let cur = svc.readNotes(['10-Profile/preferences.md']).found[0]!;
      assert.ok(cur.body.includes('精准局部替换后的条目'));

      // Ambiguous or missing find_text must fail safely
      assert.throws(() => {
        svc.updateMemory({
          target: '10-Profile/preferences.md',
          findText: '不存在的原文片段',
          replaceText: 'x',
        });
      }, /find_text matched 0 time/);

      // section_heading replaces ONLY that section while preserving other sections
      svc.updateMemory({
        target: '10-Profile/preferences.md',
        sectionHeading: '补充说明',
        sectionContent: '已用手术刀精准替换的补充说明段落，附带较长背景文字用于测试常青防萎缩断路器护栏是否准确拦截误删。'.repeat(4),
      });
      cur = svc.readNotes(['10-Profile/preferences.md']).found[0]!;
      assert.ok(cur.body.includes('精准局部替换后的条目'), 'Observations section must remain intact');
      assert.ok(cur.body.includes('已用手术刀精准替换的补充说明段落'), 'Target section must be updated');

      // append_content cleanly appends without rewriting
      svc.updateMemory({
        target: '10-Profile/preferences.md',
        appendContent: '- [tooling] 终端脚本一律使用 UTF-8 编码',
      });
      cur = svc.readNotes(['10-Profile/preferences.md']).found[0]!;
      assert.ok(cur.body.includes('UTF-8 编码'));

      // 4. Evergreen Shrink Guard blocks >50% length drop via full content replacement unless CAS + allowShrink
      assert.throws(
        () => {
          svc.updateMemory({
            target: '10-Profile/preferences.md',
            content: '# 通用偏好\n\n只有一句话。',
          });
        },
        (err: unknown) => err instanceof MemoryShrinkGuardError,
      );

      // Even allowShrink=true WITHOUT expectedContentHash must STILL be blocked!
      assert.throws(
        () => {
          svc.updateMemory({
            target: '10-Profile/preferences.md',
            content: '# 通用偏好\n\n只有一句话。',
            allowShrink: true,
          });
        },
        (err: unknown) => err instanceof MemoryShrinkGuardError,
      );

      // Passing BOTH expectedContentHash + allowShrink=true succeeds explicitly
      svc.updateMemory({
        target: '10-Profile/preferences.md',
        content: '# 通用偏好\n\n已显式确认精简后的正文。',
        expectedContentHash: cur.contentHash,
        allowShrink: true,
      });
      const finalNote = svc.readNotes(['10-Profile/preferences.md']).found[0]!;
      assert.ok(finalNote.body.includes('已显式确认精简后的正文'));
    } finally {
      svc.close();
    }
  } finally {
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 19B: Claude Code migrates cleanly to zero-intrusion ~/.claude/rules/obsidiary.md and strips legacy CLAUDE.md fence', () => {
  const tmp = withTempDir('obsidiary-s19-claude-zero-intrusion-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  try {
    process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');
    const homeDir = path.join(tmp, 'home');
    const vaultPath = path.join(tmp, 'vault');
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });

    // Simulate a user who has their own hand-written CLAUDE.md PLUS a legacy Obsidiary fence from Stage 16-18
    const legacyClaudeMdPath = path.join(homeDir, '.claude', 'CLAUDE.md');
    fs.writeFileSync(
      legacyClaudeMdPath,
      '# My Personal Claude Rules\nAlways use strict TypeScript.\n\n<!-- OBSIDIARY:START -->\nlegacy block\n<!-- OBSIDIARY:END -->\n',
      'utf8',
    );

    const cfg = resolveConfig({ vaultPath, syncDshAgentsMd: false });
    const env: ConnectEnvironment = {
      homeDir,
      dshHome: path.join(homeDir, '.dsh'),
      geminiConfigDir: path.join(homeDir, '.gemini', 'config'),
      agentsHomeDir: path.join(homeDir, '.agents'),
      mcpEntryJs: path.join(tmp, 'dist', 'mcp.js'),
      hookEntryJs: path.join(tmp, 'dist', 'hook-session-start.js'),
      claudeHookEntryJs: path.join(tmp, 'dist', 'hook-claude-code.js'),
    };

    const [rep] = connectTargets({
      config: cfg,
      targets: ['claude-code'],
      hotMemoryMarkdown: '# MEMORY\n',
      projectRoot: tmp,
      env,
    });
    assert.equal(rep?.status, 'applied');

    // New modular rule file must exist
    const rulePath = path.join(homeDir, '.claude', 'rules', 'obsidiary.md');
    assert.ok(fs.existsSync(rulePath), 'Modular ~/.claude/rules/obsidiary.md must be created');

    // User's CLAUDE.md must retain user rules AND have legacy Obsidiary fence cleanly stripped
    const migratedClaudeMd = fs.readFileSync(legacyClaudeMdPath, 'utf8');
    assert.ok(migratedClaudeMd.includes('Always use strict TypeScript.'), 'User rules in CLAUDE.md must be preserved');
    assert.ok(!migratedClaudeMd.includes('OBSIDIARY:START'), 'Legacy fence in CLAUDE.md must be migrated out');

    // Disconnect deletes modular rule file without disturbing CLAUDE.md
    disconnectTarget('claude-code', env, false);
    assert.equal(fs.existsSync(rulePath), false, 'Disconnect must remove ~/.claude/rules/obsidiary.md');
    assert.ok(fs.readFileSync(legacyClaudeMdPath, 'utf8').includes('Always use strict TypeScript.'));
  } finally {
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Batch 2 H16 + #9-25 + H22: stale dead-PID lock reclaim, token-verified unlock, symlink rejection, and case-only moveNoteAtomic', () => {
  const tmp = withTempDir('obsidiary-b2-lock-store-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  try {
    process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');

    // 1. Stale dead-PID lock is reclaimed atomically via rename-aside without waiting 15s
    const lockPath = path.join(tmp, '.obsidiary', '.write.lock');
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    let deadPid = spawnSync(process.execPath, ['-e', '']).pid ?? 99999999;
    try {
      process.kill(deadPid, 0);
      deadPid = 99999999;
    } catch {
      // confirmed dead PID
    }
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: deadPid, token: 'dead-holder-token', createdAt: Date.now() }),
      'utf8',
    );
    const t0 = Date.now();
    let ran = false;
    withVaultWriteLock(lockPath, () => {
      ran = true;
      const activeLock = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
        pid: number;
        token: string;
        createdAt: number;
      };
      assert.equal(activeLock.pid, process.pid);
      assert.equal(typeof activeLock.token, 'string');
      assert.notEqual(activeLock.token, 'dead-holder-token');
    });
    assert.equal(ran, true);
    assert.ok(Date.now() - t0 < 5_000, 'Dead-PID lock must be reclaimed immediately, not after 15s');
    assert.equal(fs.existsSync(lockPath), false, 'Own lock must be cleaned up on exit');
    const leftover = fs.readdirSync(path.dirname(lockPath)).filter((f) => f.includes('.reclaim-'));
    assert.equal(leftover.length, 0, 'Renamed reclaim temp file must be unlinked');

    // 2. Token-verified unlock: never deletes another holder's lock if replaced during a slow critical section
    const foreignPayload = JSON.stringify({
      pid: process.pid,
      token: 'foreign-active-token-999',
      createdAt: Date.now(),
    });
    withVaultWriteLock(lockPath, () => {
      // Simulate another process reclaiming lockPath after a >15s stall and writing its own token
      fs.writeFileSync(lockPath, foreignPayload, 'utf8');
    });
    assert.equal(fs.existsSync(lockPath), true, 'Must NOT delete another holder lock with a different token');
    assert.equal(fs.readFileSync(lockPath, 'utf8'), foreignPayload);
    fs.unlinkSync(lockPath);

    // 3. atomicWriteFileSync rejects an existing symlink/junction at targetPath
    const realTarget = path.join(tmp, 'real-target.txt');
    fs.writeFileSync(realTarget, 'ORIGINAL-SAFE-CONTENT', 'utf8');
    const symPath = path.join(tmp, 'symlink-target');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(realTarget, symPath, 'file');
      symlinkCreated = true;
    } catch {
      const realDir = path.join(tmp, 'real-dir');
      fs.mkdirSync(realDir, { recursive: true });
      fs.symlinkSync(realDir, symPath, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    }
    assert.equal(symlinkCreated, true);
    assert.throws(
      () => atomicWriteFileSync(symPath, 'OVERWRITE-ATTEMPT', { tmpDir: path.join(tmp, '.tmp') }),
      /symlink/i,
    );
    assert.equal(fs.readFileSync(realTarget, 'utf8'), 'ORIGINAL-SAFE-CONTENT');

    // 4. H22: moveNoteAtomic updates actual on-disk casing for case-only renames
    const vaultPath = path.join(tmp, 'vault');
    const cfg = resolveConfig({ vaultPath, syncDshAgentsMd: false });
    const now = '2026-12-13T10:00:00+08:00';
    const meta = {
      id: 'mem_case_rename_1',
      title: 'Case Rename Note',
      type: 'fact' as const,
      domain: 'tech' as const,
      visibility: 'shared' as const,
      status: 'active' as const,
      confidence: 'high' as const,
      summary: 'case rename test',
      tags: ['test'],
      valid_from: now,
      source_agent: 'test',
      created: now,
      updated: now,
    };
    writeNoteAtomic(cfg, '20-Domains/tech/case-note.md', meta, '# Case Rename Note\n\nBody.\n');
    const moved = moveNoteAtomic(
      cfg,
      '20-Domains/tech/case-note.md',
      '20-Domains/tech/Case-Note.md',
      meta,
      '# Case Rename Note\n\nBody updated.\n',
    );
    assert.equal(moved.relPath, '20-Domains/tech/Case-Note.md');
    const dirEntries = fs.readdirSync(path.join(vaultPath, '20-Domains', 'tech'));
    assert.deepEqual(dirEntries, ['Case-Note.md']);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0 incremental upsert protects existing primary summary against local summary clobber while allowing evolved summaries and explicit updates', () => {
  const tmp = withTempDir('obsidiary-p0-summary-guard-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  try {
    process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');
    const vaultPath = path.join(tmp, 'vault');
    const cfg = resolveConfig({ vaultPath, syncDshAgentsMd: false });
    const svc = new ObsidiaryService(cfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    try {
      svc.initVault();

      svc.saveMemory({
        title: '核心工作台路线图',
        type: 'project',
        domain: 'project',
        project: 'demo-proj',
        summary: '极简三页式 AI 获客工作台核心蓝图与分阶段路线',
        content:
          '这是一个长期演进的项目路线图，记录完整的三页式工作台设计、核心模块拆解、阶段验收标准与隐私隔离约定。'.repeat(
            4,
          ),
        sourceAgent: 'antigravity',
      });

      // 1. Incremental upsert passing a short local summary must NOT clobber the primary summary
      const incRes = svc.saveMemory({
        title: '核心工作台路线图',
        type: 'project',
        domain: 'project',
        project: 'demo-proj',
        mode: 'upsert',
        summary: 'Windows 下 Playwright 登录门禁修复锚点',
        observations: [{ category: 'pitfall', text: 'shell: false 防止 cmd.exe 拆分脚本参数' }],
        sourceAgent: 'antigravity',
      });
      assert.equal(incRes.action, 'appended');
      const afterLocal = svc.readNotes([incRes.id]).found[0]!;
      assert.ok(afterLocal.meta.summary.includes('极简三页式 AI 获客工作台核心蓝图'));
      assert.ok(afterLocal.meta.summary.includes('Playwright'));

      // 2. Incremental upsert passing an evolved summary containing the primary clause adopts it cleanly without prefix duplication
      const evolvedSummary = '极简三页式 AI 获客工作台核心蓝图与分阶段路线；已完成 P1 落地与真机验证';
      svc.saveMemory({
        title: '核心工作台路线图',
        type: 'project',
        domain: 'project',
        project: 'demo-proj',
        mode: 'upsert',
        summary: evolvedSummary,
        observations: [{ category: 'decision', text: '已完成阶段 1A+1B 核心功能验收' }],
        sourceAgent: 'antigravity',
      });
      const afterEvolved = svc.readNotes([incRes.id]).found[0]!;
      assert.equal(afterEvolved.meta.summary, evolvedSummary);

      // 3. Explicit memory_update({ summary }) replaces the summary directly
      svc.updateMemory({
        target: incRes.id,
        summary: '人工精修后的极简总摘要',
        sourceAgent: 'antigravity',
      });
      const afterExplicit = svc.readNotes([incRes.id]).found[0]!;
      assert.equal(afterExplicit.meta.summary, '人工精修后的极简总摘要');

      // 4. Oversized explicit summary on saveMemory(create/overwrite) and updateMemory is auto-converged to <=115 chars cleanly
      const oversizedSummary =
        '示例媒体管线的完整工作流：第一步完成接口认证与令牌获取（无头浏览器失败、桌面调试端口稳定通过），第二步调用下载接口返回 webm 媒体流，第三步本地转码为高码率音频并内嵌封面元数据，第四步清理临时缓存目录。';
      const createdLongSum = svc.saveMemory({
        title: '超长摘要自动收敛测试',
        type: 'reference',
        domain: 'tech',
        summary: oversizedSummary,
        content: '测试显式超长摘要在新建写入时自动收敛。',
        sourceAgent: 'dsh',
      });
      const savedLong = svc.readNotes([createdLongSum.id]).found[0]!;
      assert.ok(
        savedLong.meta.summary.length <= 115,
        `Expected saved explicit summary <= 115 chars, got ${savedLong.meta.summary.length}: ${savedLong.meta.summary}`,
      );
      assert.equal(savedLong.meta.summary.includes('返回...'), false);

      svc.updateMemory({
        target: createdLongSum.id,
        summary: oversizedSummary,
        sourceAgent: 'dsh',
      });
      const updatedLong = svc.readNotes([createdLongSum.id]).found[0]!;
      assert.ok(
        updatedLong.meta.summary.length <= 115,
        `Expected updated explicit summary <= 115 chars, got ${updatedLong.meta.summary.length}: ${updatedLong.meta.summary}`,
      );
      assert.equal(updatedLong.meta.summary.includes('返回...'), false);
    } finally {
      svc.close();
    }
  } finally {
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0 write lifecycle closure: append vs in-place replace vs archive-supersede, Shrink Guard + snapshot restore, bloatedNotes read-only Dream, and protocol rules', async () => {
  const tmp = withTempDir('obsidiary-p0-lifecycle-');
  const prevCfgEnv = process.env.OBSIDIARY_CONFIG_PATH;
  const prevHistEnv = process.env.OBSIDIARY_HISTORY_PATH;
  const prevDisableDream = process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM;
  try {
    process.env.OBSIDIARY_CONFIG_PATH = path.join(tmp, 'config.json');
    process.env.OBSIDIARY_HISTORY_PATH = path.join(tmp, 'history.sqlite');
    process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM = '1';
    const vaultPath = path.join(tmp, 'vault');
    const cfg = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
    const svc = new ObsidiaryService(cfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    try {
      svc.initVault();

      // Scenario 1: Adding a new dimension appends cleanly without clobbering existing lines or main summary
      const baseSummary = '主力电脑硬件配置与当前项目状态总览';
      const initialBody = [
        '# 主力电脑与仓库环境',
        '',
        '## Observations',
        '- [hardware] CPU: SampleCPU-X1（16 核 24 线程，8P+8E），内存 32 GB DDR5-5600（2×16 GB），显卡 SampleGPU-8G 8 GB VRAM',
        '- [storage] 硬盘为 SampleNVMe-1TB PCIe 4.0 + SampleSSD-500GB PCIe 3.0，系统盘与模型盘分离存放以保证稳定运行空间',
        '- [repo] 当前仓库状态：私有仓库',
        '- [network] 本地代理采用分流规则，单文件小于 2 GB 可直走代理，超大模型权重优先国内镜像直连或迅雷下载以节约流量',
        '- [env] 长期项目统一使用 Node 24 与内置 sqlite 引擎，尽量保持轻量、本地优先、零重型外部依赖的工程方案',
      ].join('\n');
      const created = svc.saveMemory({
        title: '主力电脑与仓库环境',
        type: 'project',
        domain: 'project',
        project: 'env-demo',
        summary: baseSummary,
        content: initialBody,
        sourceAgent: 'antigravity',
      });

      const appendRes = svc.saveMemory({
        title: '主力电脑与仓库环境',
        type: 'project',
        domain: 'project',
        project: 'env-demo',
        mode: 'upsert',
        summary: '顺手记录的一条局部小细节',
        observations: [{ category: 'hardware', text: '新增 4K 高刷外接显示器' }],
        sourceAgent: 'antigravity',
      });
      assert.equal(appendRes.action, 'appended');
      const afterAppend = svc.readNotes([created.id]).found[0]!;
      assert.ok(afterAppend.body.includes('SampleCPU-X1'));
      assert.ok(afterAppend.body.includes('新增 4K 高刷外接显示器'));
      assert.ok(afterAppend.body.includes('当前仓库状态：私有仓库'));
      assert.ok(afterAppend.meta.summary.includes(baseSummary), `Main summary must survive append, got: ${afterAppend.meta.summary}`);

      // Scenario 2: Changed fact replaces ONLY that line in-place without stacking contradictions
      svc.updateMemory({
        target: created.id,
        findText: '当前仓库状态：私有仓库',
        replaceText: '当前仓库状态：已公开开源 MIT v0.2.0',
        sourceAgent: 'antigravity',
      });
      const afterReplace = svc.readNotes([created.id]).found[0]!;
      assert.equal(afterReplace.body.includes('当前仓库状态：私有仓库'), false);
      assert.ok(afterReplace.body.includes('当前仓库状态：已公开开源 MIT v0.2.0'));
      assert.ok(afterReplace.body.includes('SampleCPU-X1'));
      assert.ok(afterReplace.body.includes('新增 4K 高刷外接显示器'));

      // Scenario 3: Shrink Guard blocks >50% accidental wipe, and SQLite snapshot restores the pre-replace line
      assert.throws(
        () =>
          svc.updateMemory({
            target: created.id,
            content: '# 主力电脑与仓库环境\n\n误覆盖成一句话。',
          }),
        (err: unknown) => err instanceof MemoryShrinkGuardError,
      );
      const afterBlocked = svc.readNotes([created.id]).found[0]!;
      assert.ok(afterBlocked.body.includes('当前仓库状态：已公开开源 MIT v0.2.0'));

      const revs = svc.listHistoryRevisions({ relPath: afterReplace.relPath });
      const updateRev = revs.revisions.find((r) => r.action === 'update');
      assert.ok(updateRev, 'Expected history revision for in-place update');
      assert.equal(updateRev.hasBefore, true);

      svc.restoreHistoryRevision(updateRev.id, 'before');
      svc.ensureSynced(true);
      const afterRestore = svc.readNotes([created.id]).found[0]!;
      assert.ok(afterRestore.body.includes('当前仓库状态：私有仓库'), 'Restored snapshot must bring back prior line');
      assert.equal(afterRestore.body.includes('已公开开源 MIT v0.2.0'), false);

      // Scenario 4: Obsolete plan is archived via superseded_by (hidden from default recall, visible via historical asOf)
      const oldPlan = svc.saveMemory({
        title: '旧方案：OldLocalSvc 本地服务',
        type: 'project',
        domain: 'project',
        project: 'local-ai',
        validFrom: '2026-01-01T00:00:00+08:00',
        content: '早期本地部署方案，唯一标记 OLD-LOCAL-SVC-991。',
        sourceAgent: 'antigravity',
      });
      const newPlan = svc.saveMemory({
        title: '新方案：NewLocalSvc 本地工作站',
        type: 'project',
        domain: 'project',
        project: 'local-ai',
        content: '当前主力本地部署方案，已全面替代旧服务。',
        sourceAgent: 'antigravity',
      });
      svc.updateMemory({
        target: oldPlan.id,
        supersededBy: newPlan.id,
        validUntil: '2026-06-01T00:00:00+08:00',
        sourceAgent: 'antigravity',
      });
      const archivedOld = svc.readNotes([oldPlan.id]).found[0]!;
      assert.equal(archivedOld.meta.status, 'superseded');
      assert.ok(archivedOld.relPath.toLowerCase().startsWith('90-archive/'));

      const defaultRecall = await svc.recall({ query: 'OLD-LOCAL-SVC-991' });
      assert.equal(defaultRecall.hits.length, 0, 'Superseded plan must stay hidden from default recall');
      const historicalRecall = await svc.recall({
        query: 'OLD-LOCAL-SVC-991',
        asOf: '2026-03-01T00:00:00+08:00',
      });
      assert.ok(
        historicalRecall.hits.some((h) => h.id === oldPlan.id),
        'Superseded plan must remain discoverable via historical asOf query',
      );

      // Protocol regression checks on generated rules & MEMORY.md
      const rulesMd = buildAntigravityRulesMd(vaultPath);
      assert.ok(rulesMd.includes('find_text') && rulesMd.includes('replace_text'));
      assert.ok(rulesMd.includes('版本号滚动'));
      const memoryMd = fs.readFileSync(path.join(vaultPath, 'MEMORY.md'), 'utf8');
      assert.ok(memoryMd.includes('find_text, replace_text'));
      assert.ok(memoryMd.includes('版本号流水'));
    } finally {
      svc.close();
    }

    // Scenario 5: Clean vault verifies Dream only reports bloatedNotes (>3500 chars) read-only without rewriting prose
    const cleanVaultPath = path.join(tmp, 'clean-vault');
    const cleanHistPath = path.join(tmp, 'clean-history.sqlite');
    const cleanCfg = resolveConfig({
      vaultPath: cleanVaultPath,
      historyPath: cleanHistPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
    });
    const cleanSvc = new ObsidiaryService(cleanCfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    try {
      const longNote = cleanSvc.saveMemory({
        title: 'Long Evergreen Manual',
        type: 'reference',
        domain: 'tech',
        content: 'Detailed durable architecture paragraph kept verbatim for safety verification. '.repeat(60),
        sourceAgent: 'antigravity',
      });
      const partner = cleanSvc.saveMemory({
        title: 'Reference Hub',
        type: 'entity',
        domain: 'entity',
        content: 'Hub entity note.',
        sourceAgent: 'antigravity',
      });
      cleanSvc.linkMemories({ from: longNote.id, to: partner.id, relationType: 'related' });
      const diskPath = path.join(cleanVaultPath, longNote.relPath);
      const rawBefore = fs.readFileSync(diskPath, 'utf8');

      const report = cleanSvc.dream({ applySafe: true, scope: 'full' });
      assert.ok(report.bloatedNotes?.some((b) => b.id === longNote.id && b.charCount > 3500));
      assert.equal(report.deltaBrief?.needsSemanticLlm, false);
      const rawAfter = fs.readFileSync(diskPath, 'utf8');
      assert.equal(rawAfter, rawBefore, 'Dream must never rewrite bloated evergreen note prose on disk');
    } finally {
      cleanSvc.close();
    }

    // Scenario 6 (Stage 30): Cross-domain normative conflict candidates + multi-client Conflict Resolution Gate instructions
    const conflictVaultPath = path.join(tmp, 'conflict-vault');
    const conflictHistPath = path.join(tmp, 'conflict-history.sqlite');
    const conflictCfg = resolveConfig({
      vaultPath: conflictVaultPath,
      historyPath: conflictHistPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
    });
    const conflictSvc = new ObsidiaryService(conflictCfg, undefined, {
      asyncGit: false,
      asyncEmbeddings: false,
    });
    try {
      const priorRule = conflictSvc.saveMemory({
        title: '本地浏览器前端 E2E 测试工具偏好',
        type: 'preference',
        domain: 'profile',
        summary: '本地前端 UI 与 E2E 测试验收默认优先使用外置浏览器沙箱工具',
        content: '在本机进行前端 UI 验证与 E2E 测试验收时，优先使用外置浏览器沙箱工具执行自动化脚本。',
        anchors: ['~/.config/agent-rules/browser-testing.md'],
        sourceAgent: 'antigravity',
      });
      assert.equal(priorRule.potentialConflictHint, undefined);

      // Saving a potentially conflicting feedback note in a DIFFERENT normative domain ('work')
      // must surface priorRule in similarNotes with summary + anchors and emit potentialConflictHint.
      const nextFeedback = conflictSvc.saveMemory({
        title: '本地前端 E2E 测试验收改用内置浏览器',
        type: 'feedback',
        domain: 'work',
        why: '外置浏览器沙箱容易提前关闭窗口打断验收流程，与历史规则存在冲突',
        howToApply: '本地前端 UI 与 E2E 测试验收默认优先调用宿主内置浏览器，仅无内置浏览器时回退外置工具',
        sourceAgent: 'antigravity',
      });
      const hit = nextFeedback.similarNotes.find((n) => n.id === priorRule.id);
      assert.ok(hit, 'Expected cross-domain (profile <-> work) normative similarity candidate');
      assert.equal(hit.type, 'preference');
      assert.equal(hit.domain, 'profile');
      assert.ok(hit.summary?.includes('外置浏览器'));
      assert.deepEqual(hit.anchors, ['~/.config/agent-rules/browser-testing.md']);
      assert.ok(
        nextFeedback.potentialConflictHint?.includes('(Recommended)') &&
          nextFeedback.potentialConflictHint?.includes('browser-testing.md'),
        `Expected potentialConflictHint with Recommended guidance & anchor hint, got: ${nextFeedback.potentialConflictHint}`,
      );

      // Multi-client protocol check
      const agyProtocol = buildAntigravityRulesMd(conflictVaultPath);
      assert.ok(agyProtocol.includes('写入冲突主动询问'));
      assert.ok(agyProtocol.includes('ask_question'));
      assert.ok(agyProtocol.includes('(Recommended)'));
      const hotMd = fs.readFileSync(path.join(conflictVaultPath, 'MEMORY.md'), 'utf8');
      assert.ok(hotMd.includes('Recommended/推荐'));
    } finally {
      conflictSvc.close();
    }
  } finally {
    if (prevCfgEnv === undefined) delete process.env.OBSIDIARY_CONFIG_PATH;
    else process.env.OBSIDIARY_CONFIG_PATH = prevCfgEnv;
    if (prevHistEnv === undefined) delete process.env.OBSIDIARY_HISTORY_PATH;
    else process.env.OBSIDIARY_HISTORY_PATH = prevHistEnv;
    if (prevDisableDream === undefined) delete process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM;
    else process.env.OBSIDIARY_DISABLE_BACKGROUND_DREAM = prevDisableDream;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
