#!/usr/bin/env node
import { runCodexHookCli } from './hooks/codex.js';

runCodexHookCli(process.argv.slice(2)).catch(() => {
  process.stdout.write('{}');
  process.exit(0);
});
