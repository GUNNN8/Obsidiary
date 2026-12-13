#!/usr/bin/env node
import { runClaudeCodeHookCli } from './hooks/claude-code.js';

runClaudeCodeHookCli(process.argv.slice(2)).catch(() => {
  process.stdout.write('{}');
  process.exit(0);
});
