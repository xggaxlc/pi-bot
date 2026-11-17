import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// Allowlist, never copy process.env: PI_* / SSH_AUTH_SOCK / credential variables
// can point tests at live services even if PI_BOT_DATA itself is temporary.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
fs.mkdirSync(path.join(root, 'scratch'), { recursive: true });
const dir = fs.mkdtempSync(path.join(root, 'scratch', 'i-'));
try {
  const dirs = Object.fromEntries(['home', 'data', 'agent', 't'].map((name) => {
    const target = path.join(dir, name);
    fs.mkdirSync(target, { mode: 0o700 });
    return [name, target];
  }));
  const [command, ...args] = process.argv.slice(2);
  if (!command) throw new Error('Usage: node scripts/with-test-isolation.mjs <command> [args...]');
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    env: {
      PATH: process.env.PATH,
      HOME: dirs.home,
      TMPDIR: dirs.t,
      PI_BOT_DATA: dirs.data,
      PI_CODING_AGENT_DIR: dirs.agent,
      PI_OFFLINE: '1',
      PI_BOT_TEST: '1',
      PI_BOT_PORT: '3499',
    },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
