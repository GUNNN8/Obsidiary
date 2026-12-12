import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  connectTargets,
  disconnectTarget,
  type ConnectEnvironment,
} from '../src/adapters/connect.js';
import { resolveConfig } from '../src/config.js';
import { ObsidiaryService } from '../src/governance/service.js';
import { MemoryShrinkGuardError } from '../src/types.js';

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
