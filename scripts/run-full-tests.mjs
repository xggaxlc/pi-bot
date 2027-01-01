#!/usr/bin/env node
/**
 * Run all tests from `listTestFiles` (single discovery source) in bounded argv batches.
 *
 * Entry points:
 * - `precommit-check.sh` full mode (`PI_CHECK_FULL=1`): `node scripts/run-full-tests.mjs`
 * - `npm run test:empty-home:all`: `node scripts/run-full-tests.mjs --empty-home`
 *
 * Never passes a glob to the shell or `node --test`: top-level `fixtures/` / `helpers/` /
 * `__snapshots__/` and any-level `node_modules` excluded by `listTestFiles` stay unexecuted.
 * Reuses `check-fast.mjs` batching and `process.execPath` + tsx JS entry with `shell: false`
 * so argv length limits and Windows spawn semantics are handled identically.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests } from './check-fast.mjs';
import { listTestFiles, REPO_ROOT } from './select-affected-tests.mjs';

/**
 * @param {{
 *   rootDir?: string,
 *   emptyHome?: boolean,
 *   env?: Record<string, string | undefined>,
 *   maxBatchChars?: number,
 *   spawn?: Function,
 * }} [options]
 */
export function runFullTests(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? REPO_ROOT);
  const env = { ...(options.env ?? process.env) };
  // Running from inside a `node --test` child would otherwise inherit runner IPC mode and suppress TAP output.
  delete env.NODE_TEST_CONTEXT;
  env.PI_BOT_TEST = '1';

  const files = listTestFiles(rootDir);
  process.stderr.write(`run-full-tests: 执行 ${files.length} 个测试文件（同源 listTestFiles）\n`);

  const ownedTempDirs = [];
  try {
    if (files.length > 0) {
      const makeOwnedTempDir = (prefix) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        ownedTempDirs.push(dir);
        return dir;
      };
      if (options.emptyHome) {
        const emptyHome = makeOwnedTempDir('pi-bot-empty-home-');
        env.HOME = emptyHome;
        // On Windows, Node's os.homedir() prefers USERPROFILE over HOME.
        if (process.platform === 'win32') env.USERPROFILE = emptyHome;
      }
      if (!env.PI_BOT_DATA) {
        env.PI_BOT_DATA = makeOwnedTempDir('pi-bot-test-data-');
      }
    }
    // Pass the discovered snapshot explicitly so the printed count and executed set are identical;
    // empty `files` makes runTests skip spawning entirely (never bare `tsx --test` with cwd discovery).
    const result = runTests({ mode: 'subset', reason: '', tests: files }, rootDir, {
      env,
      tempDataDir: env.PI_BOT_DATA,
      maxBatchChars: options.maxBatchChars,
      spawn: options.spawn,
    });
    if (result.launchError) process.stderr.write(`${result.launchError}\n`);
    return { ...result, files };
  } finally {
    for (const dir of ownedTempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== '--empty-home');
  if (unknown.length > 0) {
    console.error(`run-full-tests: unknown arguments: ${unknown.join(', ')}`);
    process.exitCode = 2;
  } else {
    process.exitCode = runFullTests({ emptyHome: args.includes('--empty-home') }).status;
  }
}
