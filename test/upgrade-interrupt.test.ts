import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

/**
 * 升级流水线断电自愈（Y-1：git 侧）的测试。
 *
 * 现场不是编的：`git merge --ff-only` 跑到一半被 `kill -9`，HEAD 仍停在旧 commit，工作树里已经写进了新版本
 * 的一部分文件，`.git/index.lock` 留在盘上。之后每一条路都断：脏树闸门拒绝、`git merge` 报
 * `Unable to create index.lock`、连回滚的 `git reset --hard` 也报同一个错。
 *
 * 这里的半合并现场是**确定性构造**的（把目标提交里该变的文件逐个写盘、新建的写出来、删掉的删掉，但不动
 * index，再放一把 index.lock），而不是靠 kill 定时：kill 打在哪一步不确定，测试会 flaky，而现场的形状只有
 * 这一次写入停工这一个特征。真实 kill 的复现在交付说明里贴了命令与输出。
 *
 * 全部用真 git（本机 bare remote + seed + clone），只有服务 / 探活 / npm 命令是注入的假实现。
 */

const envDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-upgrade-interrupt-env-'));
process.env.PI_BOT_DATA = envDataDir;
process.env.PI_BOT_TEST = '1';

const { runUpgrade } = await import('../src/cli/update.js');
const { writeUpgradeReport } = await import('../src/ops/upgrade-guard.js');
const { interruptionEvidence, isStaleLock, porcelainEntries } = await import('../src/ops/upgrade/interrupt-locks.js');
const { verifyHalfMerge } = await import('../src/ops/upgrade/interrupt-merge.js');
const {
  clearUpgradeCheckpoint,
  interruptedDependencyDirs,
  readUpgradeCheckpoint,
  writeUpgradeCheckpoint,
} = await import('../src/ops/upgrade/checkpoint.js');
const { recoverInterruptedUpgrade } = await import('../src/ops/upgrade/recovery-guard.js');
const { execGit: realExecGit } = await import('../src/ops/update-git/index.js');

const tempDirs: string[] = [envDataDir];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return child_process
    .execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    .trim();
}

interface Repo {
  root: string;
  seed: string;
  target: string;
  /** 升级前（base）的 HEAD。 */
  base: string;
  /** 目标提交（要合并进来的那一版）的 HEAD。 */
  target_: string;
}

/**
 * 一个「新版本可用」的仓库：base 有 40 个文件 + 一个目录，目标提交改了 30 个、新增 5 个（含新目录）、删了 1 个。
 *
 * 三个动作都覆盖到是有意的：`git status --porcelain` 里分别是 ` M`、`??`、` D`，半合并核对对它们的要求不同。
 */
function makeRepoWithUpdate(): Repo {
  const root = tempDir('pi-bot-interrupt-git-');
  const remote = path.join(root, 'remote.git');
  const seed = path.join(root, 'seed');
  const target = path.join(root, 'target');
  child_process.execSync(`git init --bare "${remote}"`, { stdio: 'ignore' });
  fs.mkdirSync(seed);
  git(seed, ['init', '-b', 'master']);
  git(seed, ['config', 'user.name', 'Test']);
  git(seed, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ name: 'pi-bot', version: '0.2.0' }), 'utf8');
  fs.writeFileSync(path.join(seed, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }), 'utf8');
  // `.gitignore`：node_modules 与 `.tmp-*`（真仓库就是这样，挪东西的目录必须被忽略）
  fs.writeFileSync(path.join(seed, '.gitignore'), 'node_modules\n.tmp-*/\n', 'utf8');
  for (let i = 1; i <= 40; i += 1) fs.writeFileSync(path.join(seed, `f${i}.txt`), `v1 ${i}\n`, 'utf8');
  fs.mkdirSync(path.join(seed, 'olddir'));
  for (let i = 1; i <= 3; i += 1) fs.writeFileSync(path.join(seed, `olddir/o${i}.txt`), `o${i}\n`, 'utf8');
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-m', 'base']);
  git(seed, ['remote', 'add', 'origin', remote]);
  git(seed, ['push', 'origin', 'master']);
  const base = git(seed, ['rev-parse', 'HEAD']);

  // 先克隆，**再**推新版本：克隆必须从 base 出发，否则「半合并」这个现场根本构造不出来
  // （clone 若拿到的是新版本，把文件写成新内容就等于工作树干净）。
  child_process.execSync(`git clone "${remote}" "${target}"`, { stdio: 'ignore' });
  git(target, ['config', 'user.name', 'Test']);
  git(target, ['config', 'user.email', 'test@example.com']);

  for (let i = 1; i <= 30; i += 1) fs.writeFileSync(path.join(seed, `f${i}.txt`), `v2 ${i}\n`, 'utf8');
  fs.mkdirSync(path.join(seed, 'newdir'));
  for (let i = 1; i <= 4; i += 1) fs.writeFileSync(path.join(seed, `newdir/n${i}.txt`), `n${i}\n`, 'utf8');
  fs.writeFileSync(path.join(seed, 'brand-new.txt'), 'brand new\n', 'utf8');
  fs.rmSync(path.join(seed, 'olddir'), { recursive: true, force: true });
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-m', 'feat: 新版本']);
  git(seed, ['push', 'origin', 'master']);
  const targetSha = git(seed, ['rev-parse', 'HEAD']);
  // clone 需要能看见新提交（真实环境里这一步由 `git fetch` 完成；这里为了让夹具自洽先拉一次）。
  git(target, ['fetch', '--tags', '--prune', 'origin']);
  return { root, seed, target, base, target_: targetSha };
}

/**
 * 把工作树弄成「fast-forward 合并被 kill 在半路」的样子：
 *
 *   - 目标提交里该变的文件**已经写成新内容**（但 index 还是旧的，所以 `git status` 会显示 ` M`）；
 *   - 目标提交里新增的文件**已经落盘**（未跟踪）；
 *   - 目标提交里删掉的文件**已经不见了**；
 *   - 只写一部分（`count` 控制），剩下的保持旧内容 —— 实测被 kill 时就是这样（131/799 写进去了）；
 *   - `.git/index.lock` 留在盘上。
 *
 * HEAD 一个字节都不动（fast-forward 只在最后一步动 HEAD）。
 */
function makeHalfMerge(repo: Repo, options: { count?: number; lock?: boolean } = {}): void {
  const count = options.count ?? 12;
  for (let i = 1; i <= count; i += 1) fs.writeFileSync(path.join(repo.target, `f${i}.txt`), `v2 ${i}\n`, 'utf8');
  fs.mkdirSync(path.join(repo.target, 'newdir'), { recursive: true });
  for (let i = 1; i <= 2; i += 1) {
    fs.writeFileSync(path.join(repo.target, `newdir/n${i}.txt`), `n${i}\n`, 'utf8');
  }
  fs.writeFileSync(path.join(repo.target, 'brand-new.txt'), 'brand new\n', 'utf8');
  fs.rmSync(path.join(repo.target, 'olddir'), { recursive: true, force: true });
  if (options.lock !== false) fs.writeFileSync(path.join(repo.target, '.git/index.lock'), '', 'utf8');
}

/** 一个空的数据目录：没有 runtime.db（在途检查放行）、没有库（备份跳过）。 */
function makeDataDir(): string {
  return tempDir('pi-bot-interrupt-data-');
}

interface UpgradeRun {
  ok: boolean;
  message: string;
  steps: { step: string; ok: boolean; message: string }[];
}

function runUpgradeIn(
  repo: Repo,
  dataDir: string,
  extra: Record<string, unknown> = {},
): Promise<UpgradeRun> {
  const noopService = async (): Promise<{ ok: boolean; message: string }> => ({ ok: true, message: '假服务' });
  return runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    restartService: noopService,
    stopService: noopService,
    skipTypecheck: true,
    skipBuild: true,
    skipRestart: true,
    skipHealthProbe: true,
    writeLog: false,
    ...extra,
  }) as Promise<UpgradeRun>;
}

/** 与流水线同一口径（`-z -uall --no-renames`）：折叠成 `newdir/` 的 status 没法用来判断现场。 */
function porcelainLines(cwd: string): string[] {
  const raw = child_process.execFileSync('git', ['status', '--porcelain', '-z', '-uall', '--no-renames'], {
    cwd,
    encoding: 'utf8',
  });
  return raw.split('\0').filter(Boolean);
}

function head(cwd: string): string {
  return git(cwd, ['rev-parse', 'HEAD']);
}

// ---------------------------------------------------------------- 只清残留的锁，不碰在用的锁

test('Y-1 判据: 没有活进程持有的锁是残留；问不出持有者时退回「存在超过 1 分钟」', () => {
  assert.equal(isStaleLock({ ageMs: 0, holders: [] }), true, 'lsof 说没人开着：刚建出来的锁也是残留');
  assert.equal(isStaleLock({ ageMs: 999_999, holders: [4242] }), false, '有人开着：多老都不能删');
  assert.equal(isStaleLock({ ageMs: 5_000, holders: null }, 60_000), false, '问不出持有者时 5 秒不算残留');
  assert.equal(isStaleLock({ ageMs: 60_000, holders: null }, 60_000), true, '问不出持有者时超过时限才算残留');
});

test('Y-1: 残留的 index.lock 被清掉，升级照常合并（不再报 Unable to create index.lock）', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDataDir();
  // 没人持有的锁：上一次升级被 kill 时留下的那种。
  fs.writeFileSync(path.join(repo.target, '.git/index.lock'), '', 'utf8');

  const res = await runUpgradeIn(repo, dataDir);
  assert.equal(res.ok, true, res.message);
  assert.equal(fs.existsSync(path.join(repo.target, '.git/index.lock')), false, '残留的锁必须被清掉');
  assert.equal(head(repo.target), repo.target_, '代码要真的合并到目标提交');
  assert.equal(fs.readFileSync(path.join(repo.target, 'f1.txt'), 'utf8'), 'v2 1\n');
  const pullStep = res.steps.find((step) => step.step === 'pull');
  assert.match(pullStep?.message ?? '', /已清掉 1 个/, '报告要说清清掉了什么，别悄悄动手');
});

test('Y-1: 有活进程持有的 index.lock 一律不删，并拒绝升级点名那个 PID', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDataDir();
  const lock = path.join(repo.target, '.git/index.lock');
  fs.writeFileSync(lock, '', 'utf8');

  // 一个真进程打开这个文件（模拟「终端里正跑着另一个 git 命令」）：lsof 能看见它。
  const holder = child_process.spawn(
    process.execPath,
    ['-e', `const fs=require('fs');const fd=fs.openSync(${JSON.stringify(lock)},'r+');setTimeout(()=>{fs.closeSync(fd)},8000)`],
    { stdio: 'ignore' },
  );
  try {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const res = await runUpgradeIn(repo, dataDir);
    assert.equal(res.ok, false, '另一个 git 进程在用这个锁时不能升级');
    assert.match(res.message, /git 锁文件/);
    assert.match(res.message, new RegExp(String(holder.pid)), '报错必须点名是谁在持有');
    assert.equal(fs.existsSync(lock), true, '在用的锁一个字节都不能动');
    assert.equal(head(repo.target), repo.base, '拒绝时不能动代码');
  } finally {
    holder.kill('SIGKILL');
  }
});

// ---------------------------------------------------------------- 半合并自愈

test('Y-1: 合并中途被打断（半合并 + 残留锁）时自动退回起点，再合并成功', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDataDir();
  assert.equal(head(repo.target), repo.base, '夹具自检：克隆必须从 base 出发');
  makeHalfMerge(repo);
  const beforeStatus = porcelainLines(repo.target).length;
  assert.ok(beforeStatus > 10, `现场要够脏才有意义：${beforeStatus} 行`);
  // 断点标记：升级自己在 merge 之前写的（见 upgrade-checkpoint.ts）。
  writeUpgradeCheckpoint(dataDir, {
    phase: 'pull',
    pid: 4242,
    startedAt: Date.now(),
    fromCommit: repo.base,
    targetCommit: repo.target_,
  });

  const res = await runUpgradeIn(repo, dataDir);
  assert.equal(res.ok, true, res.message);
  assert.equal(head(repo.target), repo.target_, '恢复之后要能真的合并到目标提交');
  assert.deepEqual(porcelainLines(repo.target), [], '合并完成后工作树应当是干净的');
  assert.equal(fs.readFileSync(path.join(repo.target, 'f1.txt'), 'utf8'), 'v2 1\n');
  assert.equal(fs.readFileSync(path.join(repo.target, 'f31.txt'), 'utf8'), 'v1 31\n', '没写到的文件仍是旧内容');
  assert.equal(fs.existsSync(path.join(repo.target, 'olddir')), false, '目标提交删掉的目录不能再留');
  const pullSteps = res.steps.filter((step) => step.step === 'pull').map((step) => step.message);
  assert.ok(
    pullSteps.some((message) => message.includes('git merge --ff-only 合并中途被打断')),
    `要说明发生了什么：${pullSteps.join(' | ')}`,
  );
  assert.ok(pullSteps.some((message) => message.includes('已退回升级前的')), '要说明已经恢复');
  assert.equal(readUpgradeCheckpoint(dataDir), undefined, '合并成功后断点标记要划掉');
});

test('Y-1 负向: 用户自己改了代码时绝不把改动当中断现场丢掉', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDataDir();
  makeHalfMerge(repo);
  // 用户自己在中断之后改了 f31（目标提交根本没碰这个文件）并新建了一个文件。
  fs.writeFileSync(path.join(repo.target, 'f31.txt'), '我自己改的内容\n', 'utf8');
  fs.writeFileSync(path.join(repo.target, 'my-notes.txt'), '我的笔记\n', 'utf8');
  writeUpgradeCheckpoint(dataDir, {
    phase: 'pull',
    pid: 4242,
    startedAt: Date.now(),
    fromCommit: repo.base,
    targetCommit: repo.target_,
  });

  const res = await runUpgradeIn(repo, dataDir);
  assert.equal(res.ok, false, '有用户改动时必须拒绝');
  assert.match(res.message, /你自己|不能当成中断现场/, res.message);
  assert.equal(fs.readFileSync(path.join(repo.target, 'f31.txt'), 'utf8'), '我自己改的内容\n', '用户改的内容必须原样留在盘上');
  assert.equal(fs.readFileSync(path.join(repo.target, 'my-notes.txt'), 'utf8'), '我的笔记\n');
  assert.equal(head(repo.target), repo.base, '拒绝时不能 reset');
  assert.ok(readUpgradeCheckpoint(dataDir), '没恢复成功时断点标记要留着，下一次还能判断');
});

test('Y-1 负向: 目标提交里的文件被改成第三种内容（既不是旧版也不是新版）时拒绝', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDataDir();
  makeHalfMerge(repo);
  // f5 在目标提交里是「从 v1 改成 v2」，这里写成第三种内容：只可能是人改的。
  fs.writeFileSync(path.join(repo.target, 'f5.txt'), 'v3 这是谁改的\n', 'utf8');
  writeUpgradeCheckpoint(dataDir, {
    phase: 'pull',
    pid: 4242,
    startedAt: Date.now(),
    fromCommit: repo.base,
    targetCommit: repo.target_,
  });

  const res = await runUpgradeIn(repo, dataDir);
  assert.equal(res.ok, false);
  assert.match(res.message, /f5\.txt/);
  assert.match(res.message, /既不是升级前的版本，也不是这次要合并进去的版本/);
  assert.equal(fs.readFileSync(path.join(repo.target, 'f5.txt'), 'utf8'), 'v3 这是谁改的\n');
});

test('Y-1: 有残留锁但没有任何「上次升级被打断」的记录时，只清锁、脏树照旧拒绝', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDataDir();
  makeHalfMerge(repo);
  // 没有断点标记、也没有 upgrade-status.json（比如用户手工 kill 之后自己写过别的报告）。
  const res = await runUpgradeIn(repo, dataDir);
  assert.equal(res.ok, false, '没有证据时不许 reset 工作树');
  assert.match(res.message, /工作树干净/, res.message);
  assert.equal(fs.existsSync(path.join(repo.target, '.git/index.lock')), false, '残留的锁还是要清掉，否则用户连手工 git status 都做不了');
  assert.equal(head(repo.target), repo.base);
  assert.equal(fs.readFileSync(path.join(repo.target, 'f1.txt'), 'utf8'), 'v2 1\n', '工作树内容原样不动');
});

test('Y-1: 本版本之前留下的现场（只有 upgrade-status.json）也能自愈', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDataDir();
  makeHalfMerge(repo);
  // 老版本没有断点标记，只有那份给用户看进度的报告：current=pull、finished=false、fromCommit。
  writeUpgradeReport(dataDir, {
    ok: false,
    message: '',
    finished: false,
    startedAt: Date.now(),
    current: 'pull',
    fromCommit: repo.base.slice(0, 7),
    steps: [],
  });

  const res = await runUpgradeIn(repo, dataDir);
  assert.equal(res.ok, true, res.message);
  assert.equal(head(repo.target), repo.target_);
});

test('Y-1: 恢复前的现场存了一条 stash（半成品不值得留，但真要找还能找回来）', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDataDir();
  makeHalfMerge(repo);
  writeUpgradeCheckpoint(dataDir, {
    phase: 'pull',
    pid: 4242,
    startedAt: Date.now(),
    fromCommit: repo.base,
    targetCommit: repo.target_,
  });

  const res = await runUpgradeIn(repo, dataDir);
  assert.equal(res.ok, true, res.message);
  const stashes = git(repo.target, ['stash', 'list']);
  assert.match(stashes, /pi-bot 升级中断自动恢复前的现场/, `应当留下一条 stash：${stashes || '（空）'}`);
});

// ---------------------------------------------------------------- 单元：半合并核对

test('Y-1 核对: 目标提交没碰过的路径一律判失败（那只能是人的改动）', () => {
  const repo = makeRepoWithUpdate();
  const dirty = porcelainEntries(
    child_process.execFileSync('git', ['status', '--porcelain', '-z', '-uall', '--no-renames'], {
      cwd: repo.target,
      encoding: 'utf8',
    }),
  );
  // 工作树干净时，随便塞一条「目标提交没碰过的路径」进来。
  const verify = verifyHalfMerge({
    targetDir: repo.target,
    base: repo.base,
    target: repo.target_,
    dirty: [...dirty, { code: ' M', path: 'package.json', kind: 'tracked' }],
    git: (args, options) => {
      const res = child_process.spawnSync('git', args, {
        cwd: options?.cwd ?? repo.target,
        encoding: 'utf8',
      });
      return { code: res.status ?? 1, stdout: (res.stdout ?? '').trim(), stderr: (res.stderr ?? '').trim() };
    },
  });
  assert.equal(verify.ok, false);
  assert.match(verify.reason ?? '', /既不在这次要合并的改动里/);
});

// ---------------------------------------------------------------- 断点标记本身

test('Y-1 断点标记: 只认自己认识的相位；别人写的 pid 不会被顺手删掉', () => {
  const dataDir = makeDataDir();
  assert.equal(readUpgradeCheckpoint(dataDir), undefined, '没有标记时是 undefined');

  writeUpgradeCheckpoint(dataDir, { phase: 'pull', pid: 111, startedAt: 1, fromCommit: 'abcdef1' });
  assert.equal(readUpgradeCheckpoint(dataDir)?.fromCommit, 'abcdef1');
  // 别的进程（另一台/另一次升级）的标记：我不删。
  clearUpgradeCheckpoint(dataDir, 222);
  assert.ok(readUpgradeCheckpoint(dataDir), 'pid 对不上时不能删别人的断点');
  clearUpgradeCheckpoint(dataDir, 111);
  assert.equal(readUpgradeCheckpoint(dataDir), undefined);

  // 内容坏掉（手工改坏 / 半个 JSON）：当没有标记，不抛。
  fs.writeFileSync(path.join(dataDir, 'upgrade-checkpoint.json'), '{"phase":"weird"}', 'utf8');
  assert.equal(readUpgradeCheckpoint(dataDir), undefined);
});

test('Y-1 断点标记: phase 不是 pull 时不构成「合并中途被打断」的证据', () => {
  assert.equal(interruptionEvidence(null, { phase: 'deps' }), undefined);
  assert.equal(interruptionEvidence(null, { phase: 'pull', fromCommit: 'abc' }), undefined, '短 sha 不够定位');
  assert.deepEqual(interruptionEvidence(null, { phase: 'pull', fromCommit: 'abcdef1' }), { fromCommit: 'abcdef1' });
  // 报告里写着 finished:true（升级跑完了）时，哪怕 current 还留着 pull 也不算。
  assert.equal(
    interruptionEvidence({ ok: true, message: '', finished: true, startedAt: 1, current: 'pull', fromCommit: 'abcdef1', steps: [] }),
    undefined,
  );
});

// ---------------------------------------------------------------- Y-2：npm ci 断电

/**
 * 一个「lockfile 在这次升级里没变」的仓库：合并只动了一个普通文件。
 *
 * 这正是 Y-2 的现场形状：`npm ci` 被打断之后重试，两次指纹取样都在同一棵已合并的树上，`changed` 恒为空。
 */
function makeRepoWithoutLockfileChange(): Repo {
  const root = tempDir('pi-bot-interrupt-deps-');
  const remote = path.join(root, 'remote.git');
  const seed = path.join(root, 'seed');
  const target = path.join(root, 'target');
  child_process.execSync(`git init --bare "${remote}"`, { stdio: 'ignore' });
  fs.mkdirSync(seed);
  git(seed, ['init', '-b', 'master']);
  git(seed, ['config', 'user.name', 'Test']);
  git(seed, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ name: 'pi-bot', version: '0.2.0' }), 'utf8');
  fs.writeFileSync(path.join(seed, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }), 'utf8');
  fs.writeFileSync(path.join(seed, '.gitignore'), 'node_modules\n.tmp-*/\n', 'utf8');
  fs.writeFileSync(path.join(seed, 'README.md'), 'v1\n', 'utf8');
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-m', 'base']);
  git(seed, ['remote', 'add', 'origin', remote]);
  git(seed, ['push', 'origin', 'master']);
  const base = git(seed, ['rev-parse', 'HEAD']);
  child_process.execSync(`git clone "${remote}" "${target}"`, { stdio: 'ignore' });
  git(target, ['config', 'user.name', 'Test']);
  git(target, ['config', 'user.email', 'test@example.com']);

  // 只改文档：lockfile 一个字节都不动。
  fs.writeFileSync(path.join(seed, 'README.md'), 'v2 只是改了说明\n', 'utf8');
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-m', 'docs: 只改文档']);
  git(seed, ['push', 'origin', 'master']);
  git(target, ['fetch', '--tags', '--prune', 'origin']);
  return { root, seed, target, base, target_: git(seed, ['rev-parse', 'HEAD']) };
}

/** 记录 `npm` 调用，全部成功（不真装依赖）。 */
function fakeNpm(): { calls: { args: string[]; cwd: string }[]; fn: (cmd: string, args: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }> } {
  const calls: { args: string[]; cwd: string }[] = [];
  return {
    calls,
    fn: async (cmd, args, cwd) => {
      if (cmd === 'npm') calls.push({ args, cwd });
      return { code: 0, stdout: '', stderr: '' };
    },
  };
}

test('Y-2: npm ci 中途断电后重试——lockfile 没变也要强制重装，不让半残依赖留在盘上', async () => {
  const repo = makeRepoWithoutLockfileChange();
  const dataDir = makeDataDir();
  // 上一次升级留下的断点：它在 npm ci 之前写下「要装这两个目录」，然后断电（没划掉）。
  writeUpgradeCheckpoint(dataDir, { phase: 'deps', pid: 4242, startedAt: Date.now(), dirs: ['', 'web'] });

  const npm = fakeNpm();
  const res = await runUpgradeIn(repo, dataDir, { runCommand: npm.fn, platform: 'linux' });
  assert.equal(res.ok, true, res.message);
  const ciCalls = npm.calls.filter((call) => call.args[0] === 'ci');
  assert.deepEqual(
    ciCalls.map((call) => path.basename(call.cwd)),
    ['target', 'web'],
    `lockfile 没变，但两个目录都必须重装：${JSON.stringify(ciCalls.map((call) => call.cwd))}`,
  );
  const depsStep = res.steps.find((step) => step.step === 'deps');
  assert.match(depsStep?.message ?? '', /npm ci 中途被打断/, '报告要说清为什么装了一遍');
  assert.equal(readUpgradeCheckpoint(dataDir), undefined, '全部装完之后断点标记要划掉');
});

test('Y-2 负向: 没有断点标记时，lockfile 没变就不该跑 npm ci（不能变成每次都重装）', async () => {
  const repo = makeRepoWithoutLockfileChange();
  const dataDir = makeDataDir();
  const npm = fakeNpm();
  const res = await runUpgradeIn(repo, dataDir, { runCommand: npm.fn, platform: 'linux' });
  assert.equal(res.ok, true, res.message);
  assert.deepEqual(
    npm.calls.filter((call) => call.args[0] === 'ci'),
    [],
    '依赖没变化时一个 npm ci 都不该跑（否则每次升级都要多等几分钟）',
  );
  assert.equal(res.steps.find((step) => step.step === 'deps')?.message.includes('跳过'), true);
});

test('Y-2: 强制重装时 report.dependencies.reinstalled 也是 true（回滚才会按旧 lockfile 兜底）', async () => {
  const repo = makeRepoWithoutLockfileChange();
  const dataDir = makeDataDir();
  writeUpgradeCheckpoint(dataDir, { phase: 'deps', pid: 4242, startedAt: Date.now(), dirs: [''] });
  const npm = fakeNpm();
  const res = (await runUpgradeIn(repo, dataDir, { runCommand: npm.fn, platform: 'linux' })) as UpgradeRun & {
    dependencies?: { reinstalled: boolean; changed: string[]; dirs: string[] };
  };
  assert.equal(res.dependencies?.reinstalled, true, 'reinstalled=false 会让回滚整段跳过重装');
  assert.deepEqual(res.dependencies?.dirs, [''], 'dirs 要记下真的动过哪个目录');
  assert.deepEqual(res.dependencies?.changed, [], 'changed 只记「lockfile 真的变了哪些」，这一次没有变化');
});

test('Y-2: 只重装断点标记里记的那几个目录（上一次装到 web 就断了，不该把根目录也重装一遍）', async () => {
  const repo = makeRepoWithoutLockfileChange();
  const dataDir = makeDataDir();
  writeUpgradeCheckpoint(dataDir, { phase: 'deps', pid: 4242, startedAt: Date.now(), dirs: ['web'] });
  const npm = fakeNpm();
  await runUpgradeIn(repo, dataDir, { runCommand: npm.fn, platform: 'linux' });
  assert.deepEqual(
    npm.calls.filter((call) => call.args[0] === 'ci').map((call) => path.basename(call.cwd)),
    ['web'],
  );
});

test('Y-2: pull 阶段的断点标记不构成「依赖装了一半」的证据（那时依赖还没被动过）', async () => {
  const repo = makeRepoWithoutLockfileChange();
  const dataDir = makeDataDir();
  writeUpgradeCheckpoint(dataDir, { phase: 'pull', pid: 4242, startedAt: Date.now(), fromCommit: 'abcdef1' });
  const npm = fakeNpm();
  await runUpgradeIn(repo, dataDir, { runCommand: npm.fn, platform: 'linux' });
  assert.deepEqual(
    npm.calls.filter((call) => call.args[0] === 'ci'),
    [],
    '合并阶段的标记说明中断在合并那一步：依赖一个字节都没动过，不该重装',
  );
});

test('Y-2: npm ci 中途失败时断点标记留着，下一次升级还会强制重装', async () => {
  const repo = makeRepoWithoutLockfileChange();
  const dataDir = makeDataDir();
  writeUpgradeCheckpoint(dataDir, { phase: 'deps', pid: 4242, startedAt: Date.now(), dirs: [''] });
  const npm = {
    calls: [] as string[][],
    fn: async (cmd: string, args: string[]) => {
      if (cmd === 'npm') npm.calls.push(args);
      if (cmd === 'npm' && args[0] === 'ci') {
        return { code: 1, stdout: '', stderr: 'npm error code EPERM' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const res = await runUpgradeIn(repo, dataDir, { runCommand: npm.fn, platform: 'linux' });
  assert.equal(res.ok, false, 'npm ci 失败时整体必须失败');
  assert.ok(readUpgradeCheckpoint(dataDir), '装失败时断点不能划掉——否则下一次又会被当成「依赖没变」跳过');
});

test('Y-1 负向: git status 非零失败时拒绝恢复，绝不能拿空列表当干净去 reset --hard', () => {
  const repo = makeRepoWithUpdate();
  const gitCalls: string[][] = [];
  const outcome = recoverInterruptedUpgrade({
    targetDir: repo.target,
    priorReport: null,
    priorCheckpoint: {
      phase: 'pull',
      pid: 4242,
      startedAt: Date.now(),
      fromCommit: repo.base,
      targetCommit: repo.target_,
    },
    resolved: {
      kind: 'branch',
      remote: 'origin',
      branch: 'master',
      fetchArgs: ['origin', 'master'],
      mergeRef: 'FETCH_HEAD',
      label: 'origin/master',
    },
    now: () => Date.now(),
    git: (args) => {
      gitCalls.push(args);
      if (args[0] === 'status') return { code: 128, stdout: '', stderr: 'fatal: index file corrupt' };
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(outcome.kind, 'refused');
  assert.match(outcome.message, /index file corrupt/);
  assert.equal(gitCalls.some((args) => args[0] === 'reset'), false, 'status 失败时绝不许执行 git reset');
});

test('Y-1 负向: verifyHalfMerge 对新增(A)路径校验 blob 哈希，同路径用户文件不被当成半合并搬走', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDataDir();
  // brand-new.txt 在目标提交里是新增(A)，这里放入用户自己的不同内容 + 残留 pull 检查点。
  fs.writeFileSync(path.join(repo.target, 'brand-new.txt'), 'user private content\n', 'utf8');
  writeUpgradeCheckpoint(dataDir, {
    phase: 'pull',
    pid: 4242,
    startedAt: Date.now(),
    fromCommit: repo.base,
    targetCommit: repo.target_,
  });

  const res = await runUpgradeIn(repo, dataDir);
  assert.equal(res.ok, false, '新增路径内容对不上目标提交时必须拒绝恢复');
  assert.match(res.message, /brand-new\.txt/);
  assert.match(res.message, /既不是升级前的版本，也不是这次要合并进去的版本/);
  assert.equal(fs.readFileSync(path.join(repo.target, 'brand-new.txt'), 'utf8'), 'user private content\n');
  assert.equal(head(repo.target), repo.base);
});

test('Y-1: 工作树干净遇到陈旧 pull 检查点时先划掉；merge 干净失败也会清掉本次 pull 检查点', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDataDir();
  // 先放一个旧进程留下的 pull 检查点，但工作树是干净的。
  writeUpgradeCheckpoint(dataDir, {
    phase: 'pull',
    pid: 4242,
    startedAt: Date.now(),
    fromCommit: repo.base,
    targetCommit: repo.target_,
  });

  // 跑真 git 到 merge 那一步时模拟干净失败（未改工作树），验证：
  // 1) 上一轮陈旧 pull 检查点已被清掉；2) 本轮写入的 pull 检查点在干净失败后也被清掉。
  const failed = await runUpgradeIn(repo, dataDir, {
    execGit: (args: string[], opts?: { cwd?: string; timeout?: number }) => {
      if (args[0] === 'merge') {
        return { code: 1, stdout: '', stderr: 'fatal: refusing to merge cleanly' };
      }
      return realExecGit(args, opts);
    },
  });
  assert.equal(failed.ok, false);
  assert.match(failed.message, /未能快进合并/);
  assert.equal(readUpgradeCheckpoint(dataDir), undefined, '干净树下失败后不应留下 pull 检查点误伤后续碰撞文件');
});

// ---------------------------------------------------------------- #714：merge 已落地 → 写 deps 断点之前的真空窗

/**
 * 一个「lockfile 在这次升级里确实变了」的仓库，用于复现「merge 已成功、deps 尚未起步时被强杀」：
 * 重试时代码已在目标 commit，`locksBefore` 与 `locksAfter` 取自同一棵树，只看指纹 diff 一定会跳过 `npm ci`。
 */
function makeRepoWithLockfileChange(options: { root?: boolean; web?: boolean } = {}): Repo {
  const changeRoot = options.root ?? true;
  const changeWeb = options.web ?? false;
  const root = tempDir('pi-bot-interrupt-lock-git-');
  const remote = path.join(root, 'remote.git');
  const seed = path.join(root, 'seed');
  const target = path.join(root, 'target');
  child_process.execSync(`git init --bare "${remote}"`, { stdio: 'ignore' });
  fs.mkdirSync(seed);
  git(seed, ['init', '-b', 'master']);
  git(seed, ['config', 'user.name', 'Test']);
  git(seed, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ name: 'pi-bot', version: '0.2.0' }), 'utf8');
  fs.writeFileSync(path.join(seed, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { version: '0.2.0' } } }), 'utf8');
  fs.mkdirSync(path.join(seed, 'web'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'web/package.json'), JSON.stringify({ name: 'pi-bot-web', version: '0.2.0' }), 'utf8');
  fs.writeFileSync(path.join(seed, 'web/package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { version: '0.2.0' } } }), 'utf8');
  fs.writeFileSync(path.join(seed, '.gitignore'), 'node_modules\n.tmp-*/\n', 'utf8');
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-m', 'base']);
  git(seed, ['remote', 'add', 'origin', remote]);
  git(seed, ['push', 'origin', 'master']);
  const base = git(seed, ['rev-parse', 'HEAD']);
  child_process.execSync(`git clone "${remote}" "${target}"`, { stdio: 'ignore' });
  git(target, ['config', 'user.name', 'Test']);
  git(target, ['config', 'user.email', 'test@example.com']);

  fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ name: 'pi-bot', version: '0.3.0' }), 'utf8');
  if (changeRoot) {
    fs.writeFileSync(
      path.join(seed, 'package-lock.json'),
      JSON.stringify({ lockfileVersion: 3, packages: { '': { version: '0.3.0' } } }),
      'utf8',
    );
  }
  if (changeWeb) {
    fs.writeFileSync(
      path.join(seed, 'web/package.json'),
      JSON.stringify({ name: 'pi-bot-web', version: '0.3.0' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(seed, 'web/package-lock.json'),
      JSON.stringify({ lockfileVersion: 3, packages: { '': { version: '0.3.0' } } }),
      'utf8',
    );
  }
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-m', 'feat: bump deps']);
  git(seed, ['push', 'origin', 'master']);
  git(target, ['fetch', '--tags', '--prune', 'origin']);
  return { root, seed, target, base, target_: git(seed, ['rev-parse', 'HEAD']) };
}

test('Y-2 (#714): merge 成功、写 install 断点之前中断（未调任何 npm），重试必须跑 npm ci；完成后再重试不重复跑', async () => {
  const repo = makeRepoWithLockfileChange({ root: true, web: true });
  const dataDir = makeDataDir();
  const npm1 = fakeNpm();

  // 在 merge 完成之后、写 install 阶段 deps 断点之前（progress('deps', ...) 处）模拟强杀：一次 npm 都不调用。
  await assert.rejects(
    () =>
      runUpgradeIn(repo, dataDir, {
        runCommand: npm1.fn,
        platform: 'linux',
        onProgress: (_step: number, _total: number, message: string) => {
          if (message.includes('执行 npm ci')) {
            throw new Error('simulated kill between merge and deps checkpoint');
          }
        },
      }),
    /simulated kill between merge and deps checkpoint/,
  );

  assert.equal(head(repo.target), repo.target_, '第一次升级必须已把代码合并到目标 commit');
  assert.deepEqual(npm1.calls, [], '中断发生在启动 npm ci 之前，第一次不能调用任何 npm');
  const checkpointAfterCrash = readUpgradeCheckpoint(dataDir);
  assert.equal(checkpointAfterCrash?.phase, 'deps', 'merge 成功后必须已切到 deps 断点');
  assert.equal(checkpointAfterCrash?.stage, 'post-merge');
  assert.deepEqual(checkpointAfterCrash?.dirs, ['', 'web']);

  // 第二次重试：HEAD 已等于 target_，changedLockfiles 返回 []，必须靠断点强制重装。
  const npm2 = fakeNpm();
  const res2 = (await runUpgradeIn(repo, dataDir, { runCommand: npm2.fn, platform: 'linux' })) as UpgradeRun & {
    dependencies?: { reinstalled: boolean; changed: string[]; dirs: string[] };
  };
  assert.equal(res2.ok, true, res2.message);
  assert.deepEqual(
    npm2.calls.filter((call) => call.args[0] === 'ci').map((call) => path.basename(call.cwd)),
    ['target', 'web'],
    '合并后中断再重试必须补跑 root + web 的 npm ci',
  );
  assert.equal(res2.dependencies?.reinstalled, true);
  assert.deepEqual(res2.dependencies?.changed, []);
  assert.deepEqual(res2.dependencies?.dirs, ['', 'web']);
  const depsStep2 = res2.steps.find((step) => step.step === 'deps');
  assert.match(depsStep2?.message ?? '', /代码合并完成后、启动 npm ci 之前被打断/, '日志要说明因上次中断强制重装');
  assert.equal(readUpgradeCheckpoint(dataDir), undefined, '依赖装完后断点必须划掉');

  // 第三次正常重试：干净完成后再次执行不该多跑 npm ci。
  const npm3 = fakeNpm();
  const res3 = (await runUpgradeIn(repo, dataDir, { runCommand: npm3.fn, platform: 'linux' })) as UpgradeRun & {
    dependencies?: { reinstalled: boolean; changed: string[]; dirs: string[] };
  };
  assert.equal(res3.ok, true, res3.message);
  assert.deepEqual(
    npm3.calls.filter((call) => call.args[0] === 'ci'),
    [],
    '正常升级完成后的重试绝不能再跑多余 npm ci',
  );
  assert.equal(res3.dependencies?.reinstalled, false);
});

test('Y-2 (#714): git merge 刚推进 HEAD 就被强杀（尚未切走 pull 断点），重试识别 fromCommit..HEAD 变更并重装', async () => {
  const repo = makeRepoWithLockfileChange({ root: false, web: true });
  const dataDir = makeDataDir();
  const npm1 = fakeNpm();

  // 真 git merge 把 HEAD 推进到 target_ 后、返回值回到 run.ts 之前模拟强杀：盘上仍留着 pull 断点。
  await assert.rejects(
    () =>
      runUpgradeIn(repo, dataDir, {
        runCommand: npm1.fn,
        platform: 'linux',
        execGit: (args: string[], opts?: { cwd?: string; timeout?: number }) => {
          const out = realExecGit(args, opts);
          if (args[0] === 'merge' && out.code === 0) {
            throw new Error('simulated kill right after git merge moved HEAD');
          }
          return out;
        },
      }),
    /simulated kill right after git merge moved HEAD/,
  );

  assert.equal(head(repo.target), repo.target_);
  assert.deepEqual(npm1.calls, []);
  assert.equal(readUpgradeCheckpoint(dataDir)?.phase, 'pull');

  const npm2 = fakeNpm();
  const res2 = (await runUpgradeIn(repo, dataDir, { runCommand: npm2.fn, platform: 'linux' })) as UpgradeRun & {
    dependencies?: { reinstalled: boolean; changed: string[]; dirs: string[] };
  };
  assert.equal(res2.ok, true, res2.message);
  assert.deepEqual(
    npm2.calls.filter((call) => call.args[0] === 'ci').map((call) => path.basename(call.cwd)),
    ['web'],
    '仅 web lockfile 变更时只重装 web',
  );
  assert.equal(res2.dependencies?.reinstalled, true);
  assert.deepEqual(res2.dependencies?.dirs, ['web']);
  const depsStep2 = res2.steps.find((step) => step.step === 'deps');
  assert.match(depsStep2?.message ?? '', /代码合并完成后、启动 npm ci 之前被打断/);
  assert.equal(readUpgradeCheckpoint(dataDir), undefined);

  // 正常完成后的下一次重试不再跑 npm ci。
  const npm3 = fakeNpm();
  const res3 = await runUpgradeIn(repo, dataDir, { runCommand: npm3.fn, platform: 'linux' });
  assert.equal(res3.ok, true, res3.message);
  assert.deepEqual(npm3.calls.filter((call) => call.args[0] === 'ci'), []);
});

test('Y-2 (#714): 半合并残留目标 lockfile 时重试——恢复旧树再合并，必须恰好跑 1 次 npm ci', async () => {
  const repo = makeRepoWithLockfileChange({ root: true, web: false });
  const dataDir = makeDataDir();
  // 上一次 `git merge --ff-only` 中途被杀：HEAD 仍停在 base，工作树里已经写入了目标版本的
  // package-lock.json（内容与目标提交逐字节一致，才能通过半合并核对）。
  fs.copyFileSync(path.join(repo.seed, 'package-lock.json'), path.join(repo.target, 'package-lock.json'));
  assert.equal(head(repo.target), repo.base, '夹具自检：HEAD 必须仍停在升级前');
  assert.deepEqual(porcelainLines(repo.target), [' M package-lock.json'], '工作树里是合并写到一半的目标 lockfile');
  writeUpgradeCheckpoint(dataDir, {
    phase: 'pull',
    pid: 4242,
    startedAt: Date.now(),
    fromCommit: repo.base,
    targetCommit: repo.target_,
  });

  const npm = fakeNpm();
  const res = (await runUpgradeIn(repo, dataDir, { runCommand: npm.fn, platform: 'linux' })) as UpgradeRun & {
    dependencies?: { reinstalled: boolean; changed: string[]; dirs: string[] };
  };
  assert.equal(res.ok, true, res.message);
  assert.equal(head(repo.target), repo.target_, '恢复之后必须真的合并到目标提交');
  const ciCalls = npm.calls.filter((call) => call.args[0] === 'ci');
  assert.equal(ciCalls.length, 1, `必须恰好跑一次 npm ci，实际：${JSON.stringify(ciCalls)}`);
  assert.equal(path.basename(ciCalls[0]!.cwd), 'target', '变的是根 lockfile，只该重装根目录');
  assert.equal(res.dependencies?.reinstalled, true);
  assert.deepEqual(res.dependencies?.changed, ['package-lock.json']);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(repo.target, 'package-lock.json'), 'utf8')).packages[''].version,
    '0.3.0',
    '合并后盘上的依赖描述必须是新版本',
  );
  const depsStep = res.steps.find((step) => step.step === 'deps');
  assert.match(depsStep?.message ?? '', /npm ci 完成/, '报告要说明真的装了依赖');
  assert.doesNotMatch(depsStep?.message ?? '', /跳过 npm ci/);
});

test('Y-2 负向 (#714): lockfile 未变化的合并在 merge 后中断，或正常升级后重试，都不该多跑 npm ci', async () => {
  const repoNoLock = makeRepoWithoutLockfileChange();
  const dataNoLock = makeDataDir();
  const npmA1 = fakeNpm();
  // 没有 lockfile 变化时，merge 完成后断点直接清除；即便在此处中断，重试也不该多跑 npm ci。
  await assert.rejects(
    () =>
      runUpgradeIn(repoNoLock, dataNoLock, {
        runCommand: npmA1.fn,
        platform: 'linux',
        onProgress: (_step: number, _total: number, message: string) => {
          if (message.includes('跳过 npm ci')) {
            throw new Error('simulated kill after merge with unchanged lockfiles');
          }
        },
      }),
    /simulated kill after merge with unchanged lockfiles/,
  );
  assert.equal(head(repoNoLock.target), repoNoLock.target_);
  assert.equal(readUpgradeCheckpoint(dataNoLock), undefined);
  const npmA2 = fakeNpm();
  const resA = await runUpgradeIn(repoNoLock, dataNoLock, { runCommand: npmA2.fn, platform: 'linux' });
  assert.equal(resA.ok, true, resA.message);
  assert.equal(readUpgradeCheckpoint(dataNoLock), undefined);
  assert.deepEqual(npmA2.calls.filter((call) => call.args[0] === 'ci'), []);

  // 有 lockfile 变化的正常升级跑完一次后，再次重试不该多跑 npm ci。
  const repoWithLock = makeRepoWithLockfileChange({ root: true, web: false });
  const dataWithLock = makeDataDir();
  const npm1 = fakeNpm();
  const res1 = await runUpgradeIn(repoWithLock, dataWithLock, { runCommand: npm1.fn, platform: 'linux' });
  assert.equal(res1.ok, true, res1.message);
  assert.deepEqual(
    npm1.calls.filter((call) => call.args[0] === 'ci').map((call) => path.basename(call.cwd)),
    ['target'],
  );
  assert.equal(readUpgradeCheckpoint(dataWithLock), undefined);

  const npm2 = fakeNpm();
  const res2 = await runUpgradeIn(repoWithLock, dataWithLock, { runCommand: npm2.fn, platform: 'linux' });
  assert.equal(res2.ok, true, res2.message);
  assert.deepEqual(npm2.calls.filter((call) => call.args[0] === 'ci'), []);
});

test('Y-2 (#714): 先前已有未完成 deps 断点时，新一轮 merge 干净失败仍保留待装目录', async () => {
  const repo = makeRepoWithoutLockfileChange();
  const dataDir = makeDataDir();
  writeUpgradeCheckpoint(dataDir, { phase: 'deps', pid: 4242, startedAt: Date.now(), dirs: ['web'], stage: 'install' });

  const failed = await runUpgradeIn(repo, dataDir, {
    execGit: (args: string[], opts?: { cwd?: string; timeout?: number }) => {
      if (args[0] === 'merge') {
        return { code: 1, stdout: '', stderr: 'fatal: simulated clean merge failure' };
      }
      return realExecGit(args, opts);
    },
  });
  assert.equal(failed.ok, false);
  const preserved = readUpgradeCheckpoint(dataDir);
  assert.equal(preserved?.phase, 'deps');
  assert.deepEqual(preserved?.dirs, ['web']);

  const npm = fakeNpm();
  const retried = await runUpgradeIn(repo, dataDir, { runCommand: npm.fn, platform: 'linux' });
  assert.equal(retried.ok, true, retried.message);
  assert.deepEqual(
    npm.calls.filter((call) => call.args[0] === 'ci').map((call) => path.basename(call.cwd)),
    ['web'],
  );
  assert.equal(readUpgradeCheckpoint(dataDir), undefined);
});

test('Y-2 断点标记: 兼容旧版无 stage 字段、忽略未知 stage、保持 pid 清理语义', () => {
  const dataDir = makeDataDir();
  // 旧版本写下的 deps 断点没有 stage 字段。
  fs.writeFileSync(
    path.join(dataDir, 'upgrade-checkpoint.json'),
    JSON.stringify({ phase: 'deps', pid: 101, startedAt: 1, dirs: [''] }),
    'utf8',
  );
  const legacy = readUpgradeCheckpoint(dataDir);
  assert.equal(legacy?.phase, 'deps');
  assert.equal(legacy?.stage, undefined);
  assert.deepEqual(interruptedDependencyDirs(legacy), ['']);

  // 非法或未来版本的 stage 字段不会读崩，安全忽略。
  fs.writeFileSync(
    path.join(dataDir, 'upgrade-checkpoint.json'),
    JSON.stringify({ phase: 'deps', pid: 101, startedAt: 1, dirs: ['web'], stage: 'unknown-stage' }),
    'utf8',
  );
  const unknownStage = readUpgradeCheckpoint(dataDir);
  assert.equal(unknownStage?.phase, 'deps');
  assert.equal(unknownStage?.stage, undefined);
  assert.deepEqual(interruptedDependencyDirs(unknownStage), ['web']);

  // pid 清理隔离语义不变。
  clearUpgradeCheckpoint(dataDir, 202);
  assert.ok(readUpgradeCheckpoint(dataDir));
  clearUpgradeCheckpoint(dataDir, 101);
  assert.equal(readUpgradeCheckpoint(dataDir), undefined);
});
