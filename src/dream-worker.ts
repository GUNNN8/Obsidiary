#!/usr/bin/env node
import { runDreamWorker } from './governance/dream-worker.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let vaultPath: string | undefined;
  let trigger = 'worker';
  let force = false;
  let skipQuiescence = false;
  let asJson = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--vault' && argv[i + 1]) {
      vaultPath = argv[++i];
    } else if (token === '--trigger' && argv[i + 1]) {
      trigger = argv[++i]!;
    } else if (token === '--force') {
      force = true;
    } else if (token === '--no-quiescence') {
      skipQuiescence = true;
    } else if (token === '--json') {
      asJson = true;
    }
  }

  const result = await runDreamWorker({
    vaultPath,
    trigger,
    force,
    skipQuiescence,
  });

  if (asJson) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  }
}

main().catch(() => {
  process.exit(0);
});
