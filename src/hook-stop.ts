#!/usr/bin/env node
import { runStopHookCli } from './hooks/antigravity-stop.js';

runStopHookCli(process.argv.slice(2)).catch(() => {
  process.stdout.write('{}');
  process.exit(0);
});
