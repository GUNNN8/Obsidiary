#!/usr/bin/env node
import { runSessionStartHookCli } from './hooks/antigravity-session-start.js';

runSessionStartHookCli(process.argv.slice(2)).catch(() => {
  process.stdout.write('{}');
  process.exit(0);
});
