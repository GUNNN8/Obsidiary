#!/usr/bin/env node
import { runStdioMcpServer } from './mcp/server.js';

runStdioMcpServer().catch((err) => {
  process.stderr.write(`[obsidiary-mcp] fatal: ${String(err)}\n`);
  process.exit(1);
});
