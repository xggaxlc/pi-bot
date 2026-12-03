import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

/**
 * `import('./cli/daemon.js')` must not have side effects that can throw (win-compat review §2-3).
 *
 * `daemon.ts` used to import `DEFAULTS` from `config.ts`, which resolves the data directory **at module load** and
 * throws under `PI_BOT_TEST=1` when `PI_BOT_DATA` is unset. Any caller that only wants `restartDaemon` /
 * `startDaemon` (tests, tooling, `pi-bot start` before the data directory is configured) got
 * `[FATAL] 测试运行严禁指向生产目录` from an `import`. The fix is a literal default port, so the check has to run in a
 * child process: the env under test is "no `PI_BOT_DATA`, `PI_BOT_TEST=1`", which cannot be arranged inside a test
 * file that already imported the platform.
 *
 * It asserts both halves: the import survives, and the default port still follows `PI_BOT_PORT` (the one value that
 * import used to get from `config.ts`).
 */
const repoRoot = path.resolve(import.meta.dirname, '..');

function importInChild(script: string, env: NodeJS.ProcessEnv): string {
  return execFileSync(process.execPath, ['--import', 'tsx', '-e', script], {
    cwd: repoRoot,
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  }).trim();
}

/** The gate's own env, minus everything that makes `config.ts` resolve a real data directory. */
function bareEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PI_BOT_TEST: '1', ...overrides };
  for (const key of ['PI_BOT_DATA', 'PI_MODELS_PATH', 'PI_BOT_PORT', 'PI_BOT_ALLOWED_HOSTS', 'PI_BOT_ALLOWED_ORIGINS']) {
    if (!(key in overrides)) delete env[key];
  }
  return env;
}

test('daemon.ts can be imported with PI_BOT_TEST=1 and no PI_BOT_DATA (review §2-3)', () => {
  const out = importInChild(
    "import('./src/cli/daemon.ts').then((m) => console.log('imported', typeof m.restartDaemon, typeof m.stopDaemon))",
    bareEnv(),
  );
  assert.match(out, /imported function function/, out);
});

test('the default port still comes from PI_BOT_PORT, and 3210 without it (no config.js import left behind)', () => {
  const script = "import('./src/cli/daemon.ts').then((m) => console.log('port', m.resolvePort({ dataDir: '.' })))";
  assert.match(importInChild(script, bareEnv()), /port 3210/, 'the literal default must be 3210, like DEFAULTS.port');
  assert.match(importInChild(script, bareEnv({ PI_BOT_PORT: '3456' })), /port 3456/, 'PI_BOT_PORT must still win');
});
