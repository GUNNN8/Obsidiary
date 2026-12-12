import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { resolveConfig } from '../src/config.js';
import { ObsidiaryService } from '../src/governance/service.js';

function parseToolJson(result: unknown): Record<string, unknown> {
  const res = result as { content: { type: string; text: string }[] };
  return JSON.parse(res.content[0]!.text) as Record<string, unknown>;
}

test('MCP stdio server end-to-end protocol round-trip and privacy enforcement', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-mcp-e2e-'));
  const vaultPath = path.join(dir, 'vault');
  const configPath = path.join(dir, 'config.json');
  const config = resolveConfig({ vaultPath, gitAutoSnapshot: false, syncDshAgentsMd: false });
  const initSvc = new ObsidiaryService(config);
  initSvc.initVault({ initGit: false });
  initSvc.close();

  const mcpEntry = path.resolve('dist/mcp.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpEntry],
    env: {
      ...process.env,
      OBSIDIARY_CONFIG_PATH: configPath,
      OBSIDIARY_VAULT_PATH: vaultPath,
      OBSIDIARY_DISABLE_AUTO_UI: '1',
    },
  });
  const client = new Client({ name: 'obsidiary-e2e-test', version: '1.0.0' });

  try {
    await client.connect(transport);
    const instructions = client.getInstructions();
    assert.ok(instructions && instructions.includes('Fast Path'), 'Expected native MCP Fast Path instructions');
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'memory_bootstrap',
      'memory_console',
      'memory_delete',
      'memory_dream',
      'memory_graph',
      'memory_link',
      'memory_log',
      'memory_merge',
      'memory_read',
      'memory_recall',
      'memory_reindex',
      'memory_save',
      'memory_update',
      'memory_vault_create',
      'memory_vault_list',
      'obsidiary_app_action',
    ]);

    const consoleTool = listed.tools.find((t) => t.name === 'memory_console');
    assert.ok(consoleTool?._meta, 'memory_console should include MCP App _meta');
    const appActionTool = listed.tools.find((t) => t.name === 'obsidiary_app_action');
    assert.deepEqual(
      (appActionTool?._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility,
      ['app'],
    );

    const resources = await client.listResources();
    const uiRes = resources.resources.find((r) => r.uri === 'ui://obsidiary/control-plane.html');
    assert.ok(uiRes, 'MCP server should expose ui://obsidiary/control-plane.html resource');
    assert.equal(uiRes.mimeType, 'text/html;profile=mcp-app');

    const readUi = await client.readResource({ uri: 'ui://obsidiary/control-plane.html' });
    const htmlContent = (readUi.contents[0] as { text?: string } | undefined)?.text ?? '';
    assert.ok(htmlContent.includes('<!doctype html>') && htmlContent.includes('Obsidiary Control Plane'));

    // Save a shared memory + a private memory
    const saved = parseToolJson(
      await client.callTool({
        name: 'memory_save',
        arguments: {
          title: '跨 Agent 互通验证偏好',
          content: '- [preference] 会议饮品偏好：LAPSANG-E2E-7788 烟熏正山小种 #drink',
          type: 'preference',
          domain: 'life',
          relations: [{ type: 'uses', target: 'Obsidian' }],
          source_agent: 'antigravity',
        },
      }),
    );
    assert.equal(saved.action, 'created');

    await client.callTool({
      name: 'memory_save',
      arguments: {
        title: '私密体检报告',
        content: 'SECRET-HEALTH-TOKEN-5544',
        type: 'fact',
        domain: 'life',
        visibility: 'private',
      },
    });

    // Recall shared memory works
    const recalled = parseToolJson(
      await client.callTool({
        name: 'memory_recall',
        arguments: { query: 'LAPSANG-E2E-7788 会议饮品' },
      }),
    ) as { hits: { id: string; title: string }[] };
    assert.ok(recalled.hits.some((h) => h.title === '跨 Agent 互通验证偏好'));

    // Private memory is strictly blocked via MCP
    const privateRecall = parseToolJson(
      await client.callTool({
        name: 'memory_recall',
        arguments: { query: 'SECRET-HEALTH-TOKEN-5544' },
      }),
    ) as { hits: unknown[] };
    assert.equal(privateRecall.hits.length, 0);

    // Read full note with backlinks/relations
    const readRes = parseToolJson(
      await client.callTool({
        name: 'memory_read',
        arguments: { targets: [saved.uri as string] },
      }),
    ) as { found: { title: string; outgoing: { targetTitle: string }[] }[] };
    assert.equal(readRes.found.length, 1);
    assert.ok(readRes.found[0]!.outgoing.some((o) => o.targetTitle === 'Obsidian'));

    // Graph inspect around Obsidian includes the newly saved note
    const graphRes = parseToolJson(
      await client.callTool({
        name: 'memory_graph',
        arguments: { center: 'Obsidian', depth: 1 },
      }),
    ) as { nodes: { title: string }[] };
    assert.ok(graphRes.nodes.some((n) => n.title === '跨 Agent 互通验证偏好'));

    // Register a workspace-bound project note and verify memory_bootstrap cwd auto-routing
    await client.callTool({
      name: 'memory_save',
      arguments: {
        title: 'Demo E2E Project',
        type: 'project',
        domain: 'project',
        project: 'demo-e2e',
        workspace_paths: [path.dirname(vaultPath)],
        content: 'Workspace project fixture for MCP bootstrap routing.',
        source_agent: 'antigravity',
      },
    });

    // Bootstrap & Dream audit
    const bootRes = parseToolJson(
      await client.callTool({
        name: 'memory_bootstrap',
        arguments: { cwd: path.dirname(vaultPath) },
      }),
    );
    assert.equal(bootRes.matchedProject, 'demo-e2e');

    const dreamRes = parseToolJson(
      await client.callTool({
        name: 'memory_dream',
        arguments: { apply_safe: false },
      }),
    ) as { stats: { totalNotes: number; privateNotes: number } };
    assert.ok(dreamRes.stats.totalNotes >= 8);
    assert.equal(dreamRes.stats.privateNotes, 1);

    // Private note cannot be deleted via MCP
    const privDeleteAttempt = await client.callTool({
      name: 'memory_delete',
      arguments: { target: '私密体检报告' },
    });
    assert.equal((privDeleteAttempt as { isError?: boolean }).isError, true);

    // Shared note can be deleted cleanly via MCP memory_delete
    const delRes = parseToolJson(
      await client.callTool({
        name: 'memory_delete',
        arguments: { target: saved.id as string, mode: 'permanent', reason: 'e2e-cleanup' },
      }),
    );
    assert.equal(delRes.action, 'deleted');

    const afterDeleteRecall = parseToolJson(
      await client.callTool({
        name: 'memory_recall',
        arguments: { query: 'LAPSANG-E2E-7788 会议饮品' },
      }),
    ) as { hits: unknown[] };
    assert.equal(afterDeleteRecall.hits.length, 0);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
