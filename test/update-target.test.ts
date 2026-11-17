import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkUpdate, resolveUpdateTarget, runUpgrade } from '../src/cli/update.js';
import { main } from '../src/cli/index.js';

test('upgrade CLI preserves explicit target for foreground and detached execution', async () => {
  const seen: unknown[] = [];
  for (const mode of [[], ['--detach']]) {
    await main(['upgrade', ...mode, '--remote', 'custom-origin', '--branch', 'custom'], {
      runUpgrade: async (options) => {
        seen.push({ remote: options?.remote, branch: options?.branch, detach: options?.detach });
        return { ok: true, message: 'mock only', steps: [], startedAt: 0, finished: true };
      },
    });
  }
  assert.deepEqual(seen, [
    { remote: 'custom-origin', branch: 'custom', detach: false },
    { remote: 'custom-origin', branch: 'custom', detach: true },
  ]);
});

test('update target: upstream, explicit override, detached, divergence and dirty tree', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'update-target-'));
  const seed = path.join(root, 'seed');
  const clone = path.join(root, 'clone');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    fs.mkdirSync(seed);
    git(seed, 'init', '-b', 'master');
    git(seed, 'config', 'user.name', 'Test');
    git(seed, 'config', 'user.email', 'test@example.com');
    fs.writeFileSync(path.join(seed, 'package.json'), '{"version":"1.0.0"}');
    git(seed, 'add', '.'); git(seed, 'commit', '-m', 'base');
    git(seed, 'checkout', '-b', 'custom');
    git(root, 'clone', seed, clone);
    assert.deepEqual(resolveUpdateTarget(clone), { remote: 'origin', branch: 'custom' });
    assert.deepEqual(resolveUpdateTarget(clone, { branch: 'master' }), { remote: 'origin', branch: 'master' });
    fs.writeFileSync(path.join(seed, 'feature'), 'custom');
    git(seed, 'add', '.'); git(seed, 'commit', '-m', 'custom feature');
    const update = await checkUpdate({ targetDir: clone });
    assert.equal(update.hasUpdate, true);
    assert.equal(update.commitsBehind, 1);
    git(clone, 'checkout', '--detach');
    assert.deepEqual(resolveUpdateTarget(clone), { remote: 'origin', branch: 'master' });
    // Explicit target also works from a detached release.
    assert.equal((await checkUpdate({ targetDir: clone, branch: 'custom' })).hasUpdate, true);
    git(clone, 'checkout', 'custom');
    git(clone, 'config', 'user.name', 'Test');
    git(clone, 'config', 'user.email', 'test@example.com');
    fs.writeFileSync(path.join(clone, 'local'), 'local customization');
    git(clone, 'add', '.'); git(clone, 'commit', '-m', 'local custom');
    const before = git(clone, 'rev-parse', 'HEAD');
    const diverged = await checkUpdate({ targetDir: clone });
    assert.equal(diverged.hasUpdate, false);
    assert.match(diverged.error!, /无法安全快进.*origin\/custom/);
    const options = { targetDir: clone, dataDir: path.join(root, 'data'), skipPreflight: true, skipBackup: true,
      skipTypecheck: true, skipBuild: true, skipRestart: true, skipHealthProbe: true, writeStatus: false };
    const rejected = await runUpgrade(options);
    assert.equal(rejected.ok, false);
    assert.match(rejected.message, /不要在生产直接 merge/);
    assert.equal(git(clone, 'rev-parse', 'HEAD'), before);
    fs.writeFileSync(path.join(clone, 'dirty'), 'untracked');
    assert.match((await runUpgrade(options)).message, /工作树干净/);
    assert.equal(git(clone, 'rev-parse', 'HEAD'), before);
    git(clone, 'branch', '--unset-upstream');
    assert.deepEqual(resolveUpdateTarget(clone), { remote: 'origin', branch: 'master' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
