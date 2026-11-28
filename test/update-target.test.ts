import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkUpdate,
  execGit,
  findRepoRoot,
  resolveUpdateTarget,
  runUpgrade,
  validateUpdateRef,
} from '../src/cli/update.js';
import type { RunUpgradeOptions } from '../src/cli/update.js';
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
    // Default check follows the latest stable tag, not the current branch tip.
    const defaultCheck = await checkUpdate({ targetDir: clone });
    assert.equal(defaultCheck.hasUpdate, false);
    assert.match(defaultCheck.error ?? '', /未找到稳定发版 tag/);
    const update = await checkUpdate({ targetDir: clone, branch: 'custom' });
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
    const diverged = await checkUpdate({ targetDir: clone, branch: 'custom' });
    assert.equal(diverged.hasUpdate, false);
    assert.match(diverged.error!, /无法安全快进.*origin\/custom/);
    const options = { targetDir: clone, dataDir: path.join(root, 'data'), skipPreflight: true, skipBackup: true,
      skipTypecheck: true, skipBuild: true, skipRestart: true, skipHealthProbe: true, writeStatus: false };
    const rejected = await runUpgrade({ ...options, branch: 'custom' });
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

// ----------------------------------------------------------------
// #405 遗留：更新失败的病因要分开说、脏文件要列出来、ff-only 要单独锁住
// ----------------------------------------------------------------

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** 建一套隔离仓库（bare remote + seed + clone），全部在 mkdtemp 目录里，绝不碰真实 remote。 */
function makeRepoPair(root: string): { remoteDir: string; seed: string; clone: string } {
  const remoteDir = path.join(root, 'remote.git');
  const seed = path.join(root, 'seed');
  const clone = path.join(root, 'clone');
  gitIn(root, 'init', '--bare', '--initial-branch=master', remoteDir);
  fs.mkdirSync(seed);
  gitIn(seed, 'init', '--initial-branch=master');
  gitIn(seed, 'config', 'user.name', 'Test');
  gitIn(seed, 'config', 'user.email', 'test@example.com');
  fs.writeFileSync(path.join(seed, 'package.json'), '{"version":"1.0.0"}');
  fs.writeFileSync(path.join(seed, 'package-lock.json'), '{"lockfileVersion":3}');
  gitIn(seed, 'add', '.');
  gitIn(seed, 'commit', '-m', 'base');
  gitIn(seed, 'remote', 'add', 'origin', remoteDir);
  gitIn(seed, 'push', 'origin', 'master');
  gitIn(root, 'clone', remoteDir, clone);
  gitIn(clone, 'config', 'user.name', 'Test');
  gitIn(clone, 'config', 'user.email', 'test@example.com');
  return { remoteDir, seed, clone };
}

/** runUpgrade 的安全选项：跳过服务、探活、构建、备份，只留 git 流水线本身。 */
function upgradeOptions(targetDir: string, extra: Partial<RunUpgradeOptions> = {}): RunUpgradeOptions {
  return {
    targetDir,
    dataDir: path.join(targetDir, '..', 'data'),
    skipPreflight: true,
    skipBackup: true,
    skipTypecheck: true,
    skipBuild: true,
    skipRestart: true,
    skipHealthProbe: true,
    writeStatus: false,
    ...extra,
  };
}

test('checkUpdate/runUpgrade: upstream 指向远端已删除的分支时，报「分支不存在」而不是网络不通', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'update-missing-ref-'));
  try {
    const { seed, clone } = makeRepoPair(root);
    gitIn(seed, 'checkout', '-b', 'release/gone');
    fs.writeFileSync(path.join(seed, 'feature'), 'release work');
    gitIn(seed, 'add', '.');
    gitIn(seed, 'commit', '-m', 'release branch work');
    gitIn(seed, 'push', 'origin', 'release/gone');
    gitIn(clone, 'fetch', 'origin');
    gitIn(clone, 'checkout', '-b', 'deploy', 'origin/release/gone');
    // 维护者把部署分支删掉（改名 / 清理）：部署目录的 upstream 还指着它
    gitIn(seed, 'push', 'origin', '--delete', 'release/gone');
    assert.deepEqual(resolveUpdateTarget(clone), { remote: 'origin', branch: 'release/gone' });

    const check = await checkUpdate({ targetDir: clone, branch: 'release/gone' });
    assert.equal(check.hasUpdate, false, '拿不到远端分支时必须 hasUpdate=false');
    assert.match(check.error ?? '', /远端不存在/);
    assert.match(check.error ?? '', /origin\/release\/gone/);
    assert.match(check.error ?? '', /--branch/);
    assert.doesNotMatch(check.error ?? '', /无法连接远程更新源/, '分支没了不能被说成网络问题');

    const before = gitIn(clone, 'rev-parse', 'HEAD');
    const res = await runUpgrade(upgradeOptions(clone, { branch: 'release/gone' }));
    assert.equal(res.ok, false);
    assert.match(res.message, /远端不存在/);
    assert.doesNotMatch(res.message, /无法连接远程更新源/);
    assert.equal(gitIn(clone, 'rev-parse', 'HEAD'), before, '拒绝升级时 HEAD 不能动');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkUpdate/runUpgrade: fetch 连不通时保留「无法连接远程更新源」并附上 git 原始错误行', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'update-fetch-fail-'));
  try {
    const { clone } = makeRepoPair(root);
    const missingRemote = path.join(root, 'no-such-remote.git');
    gitIn(clone, 'remote', 'add', 'broken', missingRemote);

    const check = await checkUpdate({ targetDir: clone, remote: 'broken', branch: 'master' });
    assert.equal(check.hasUpdate, false);
    assert.match(check.error ?? '', /无法连接远程更新源/);
    assert.match(check.error ?? '', /does not appear to be a git repository/, '要带上 git 的原始错误行');

    const before = gitIn(clone, 'rev-parse', 'HEAD');
    const res = await runUpgrade(upgradeOptions(clone, { remote: 'broken', branch: 'master' }));
    assert.equal(res.ok, false);
    assert.match(res.message, /无法连接远程更新源/);
    assert.match(res.message, /no-such-remote\.git/, '要带上 git 的原始错误行，别只说网络超时');
    assert.equal(gitIn(clone, 'rev-parse', 'HEAD'), before, 'fetch 失败时不能动 HEAD');
    assert.doesNotMatch(res.message, /远端不存在/, '连不上和「分支不存在」不能混为一谈');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runUpgrade: 脏工作树只列前 5 个文件 + 「等 N 个文件」，不打印整份 status', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'update-dirty-tree-'));
  try {
    const { clone } = makeRepoPair(root);
    for (let i = 1; i <= 7; i += 1) {
      fs.writeFileSync(path.join(clone, `dirty-${i}.txt`), 'uncommitted');
    }
    const before = gitIn(clone, 'rev-parse', 'HEAD');
    const res = await runUpgrade(upgradeOptions(clone));
    assert.equal(res.ok, false);
    assert.match(res.message, /工作树干净/);
    for (const i of [1, 2, 3, 4, 5]) {
      assert.match(res.message, new RegExp(`dirty-${i}\\.txt`), '前 5 个脏文件都要点名');
    }
    assert.doesNotMatch(res.message, /dirty-6\.txt/);
    assert.doesNotMatch(res.message, /dirty-7\.txt/);
    assert.match(res.message, /等 7 个文件/);
    assert.equal(gitIn(clone, 'rev-parse', 'HEAD'), before, '拒绝升级时 HEAD 不能动');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runUpgrade: 默认快进到稳定 tag，且必须用 git merge --ff-only（合并策略被单独锁住）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'update-ff-only-'));
  try {
    const { seed, clone } = makeRepoPair(root);
    gitIn(seed, 'tag', 'v1.0.0');
    gitIn(seed, 'push', 'origin', 'v1.0.0');
    fs.writeFileSync(path.join(seed, 'feature.txt'), 'upstream content');
    gitIn(seed, 'add', '.');
    gitIn(seed, 'commit', '-m', 'upstream feature');
    fs.writeFileSync(path.join(seed, 'package.json'), '{"version":"1.0.1"}');
    gitIn(seed, 'add', '.');
    gitIn(seed, 'commit', '-m', 'release 1.0.1');
    gitIn(seed, 'tag', 'v1.0.1');
    fs.writeFileSync(path.join(seed, 'unpublished.txt'), 'not in a release');
    gitIn(seed, 'add', '.');
    gitIn(seed, 'commit', '-m', 'unreleased master tip');
    gitIn(seed, 'push', 'origin', 'master');
    gitIn(seed, 'push', 'origin', 'v1.0.0', 'v1.0.1');

    const calls: string[][] = [];
    const res = await runUpgrade(
      upgradeOptions(clone, {
        execGit: (args, options) => {
          calls.push(args);
          return execGit(args, options);
        },
      }),
    );
    assert.equal(res.ok, true, res.message);
    assert.equal(fs.readFileSync(path.join(clone, 'feature.txt'), 'utf8'), 'upstream content');
    assert.equal(fs.existsSync(path.join(clone, 'unpublished.txt')), false, '默认通道不能快进到未发版的 master 尖');
    // 只断言「真的走过一次合并」，并把参数钉在 --ff-only 与 tag 上：改成分支尖或 --no-ff 这条必红。
    assert.deepEqual(
      calls.filter((args) => args[0] === 'merge'),
      [['merge', '--ff-only', 'v1.0.1']],
    );

    const branchCalls: string[][] = [];
    const branchRes = await runUpgrade(
      upgradeOptions(clone, {
        branch: 'master',
        execGit: (args, options) => {
          branchCalls.push(args);
          return execGit(args, options);
        },
      }),
    );
    assert.equal(branchRes.ok, true, branchRes.message);
    assert.equal(fs.readFileSync(path.join(clone, 'unpublished.txt'), 'utf8'), 'not in a release');
    assert.deepEqual(
      branchCalls.filter((args) => args[0] === 'merge'),
      [['merge', '--ff-only', 'FETCH_HEAD']],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: --remote / --branch 做 ref 名合法性校验，非法值在升级前就带中文错误拒掉', async () => {
  for (const good of ['master', 'release/0.28', 'fix-upd_1.x']) {
    assert.equal(validateUpdateRef('branch', good), undefined, `合法分支名被误拒: ${good}`);
  }
  for (const bad of ['../evil', 'a//b', 'x.lock']) {
    assert.match(validateUpdateRef('branch', bad) ?? '', /不是合法的分支名/, `非法分支名漏放: ${bad}`);
  }
  for (const good of ['origin', 'my-remote', 'upstream_2']) {
    assert.equal(validateUpdateRef('remote', good), undefined, `合法远端名被误拒: ${good}`);
  }
  for (const bad of ['foo..bar', 'bad ref', 'origin/', '@{1}']) {
    assert.match(validateUpdateRef('remote', bad) ?? '', /不是合法的远端名/, `非法远端名漏放: ${bad}`);
  }

  let ran = 0;
  const recordingUpgrade: typeof runUpgrade = async () => {
    ran += 1;
    return { ok: true, message: 'mock only', steps: [], startedAt: 0, finished: true };
  };
  for (const argv of [
    ['upgrade', '--branch', '../evil'],
    ['update', '--remote', 'bad ref'],
    ['upgrade', '--remote', 'origin/'],
    ['upgrade', '--branch', 'topic.lock'],
  ]) {
    await assert.rejects(main(argv, { runUpgrade: recordingUpgrade }), /不是合法的/);
  }
  assert.equal(ran, 0, '非法 ref 名必须在调用升级之前就被拒掉');
  await main(['upgrade', '--branch', 'release/0.28', '--remote', 'upstream_2'], { runUpgrade: recordingUpgrade });
  assert.equal(ran, 1, '合法的 ref 名要照旧透传给升级');
});

test('CLI: 非法 ref 名以非零退出码结束（bin 入口，真实进程）', () => {
  const cli = spawnSync(
    process.execPath,
    [path.join(findRepoRoot(), 'bin/pi-bot.mjs'), 'upgrade', '--branch', '../evil'],
    { encoding: 'utf8', timeout: 120000 },
  );
  assert.equal(cli.status, 1, `退出码应为 1，实际 ${String(cli.status)}: ${cli.stderr}`);
  assert.match(cli.stderr, /不是合法的分支名/);
  assert.match(cli.stderr, /\[FATAL\]/, 'bin 入口要把中文错误原样打出来');
});
