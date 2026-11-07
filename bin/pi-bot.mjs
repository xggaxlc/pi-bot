#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

async function run() {
  try {
    const { main } = await import('../src/cli/index.js');
    await main(process.argv.slice(2));
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ERR_MODULE_NOT_FOUND') {
      // Running under plain node without pre-transpiled files: re-exec with tsx loader
      const currentFile = fileURLToPath(import.meta.url);
      const child = spawn(process.execPath, ['--import', 'tsx', currentFile, ...process.argv.slice(2)], {
        stdio: 'inherit',
      });
      child.on('exit', (code) => {
        process.exit(code ?? 0);
      });
      return;
    }
    throw err;
  }
}

run().catch((err) => {
  console.error(`[FATAL] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
