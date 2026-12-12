#!/usr/bin/env node
import { runPreInvocationHookCli } from './hooks/antigravity-pre-invocation.js';

runPreInvocationHookCli(process.argv.slice(2)).catch(() => {
  process.stdout.write('{}');
  process.exit(0);
});
