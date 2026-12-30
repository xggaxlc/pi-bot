import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Ensure isolated test data dir
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-test-update-'));
process.env.PI_BOT_DATA = testDataDir;

import { checkUpdate, findRepoRoot, runUpgrade } from '../src/cli/update.js';

function git(cwd: string, args: string[]): string {
  return child_process
    .execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    .trim();
}

/** Seed a bare remote with v1.0.0 on master. */
function seedRemote(baseDir: string): { remoteDir: string; seedDir: string } {
  const remoteDir = path.join(baseDir, 'remote.git');
  const seedDir = path.join(baseDir, 'seed');
  git(baseDir, ['init', '--bare', remoteDir]);
  fs.mkdirSync(seedDir);
  git(seedDir, ['init']);
  git(seedDir, ['config', 'user.email', 'test@example.com']);
  git(seedDir, ['config', 'user.name', 'Test Runner']);
  fs.writeFileSync(path.join(seedDir, 'package.json'), JSON.stringify({ version: '1.0.0' }), 'utf8');
  git(seedDir, ['add', '.']);
  git(seedDir, ['commit', '-m', 'v1.0.0']);
  git(seedDir, ['tag', 'v1.0.0']);
  git(seedDir, ['remote', 'add', 'origin', remoteDir]);
  git(seedDir, ['push', 'origin', 'master']);
  git(seedDir, ['push', 'origin', 'v1.0.0']);
  return { remoteDir, seedDir };
}

/** Clone via file:// so --depth fetches stay effective. */
function cloneRepo(baseDir: string, remoteDir: string, name: string, shallow = false): string {
  const dir = path.join(baseDir, name);
  git(baseDir, ['clone', ...(shallow ? ['--depth', '1'] : []), `file://${remoteDir}`, dir]);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test Runner']);
  return dir;
}

function pushRelease(seedDir: string): void {
  fs.writeFileSync(path.join(seedDir, 'package.json'), JSON.stringify({ version: '1.0.1' }), 'utf8');
  fs.writeFileSync(path.join(seedDir, 'new_file.txt'), 'updated upstream content', 'utf8');
  git(seedDir, ['add', '.']);
  git(seedDir, ['commit', '-m', 'feat: v1.0.1']);
  git(seedDir, ['tag', 'v1.0.1']);
  git(seedDir, ['push', 'origin', 'master']);
  git(seedDir, ['push', 'origin', 'v1.0.1']);
}

/** Mimic a deployment whose release tag was fetched with --depth=1 (disconnected shallow root). */
function breakHistoryWithDepthFetch(dir: string): void {
  git(dir, ['fetch', '--depth=1', '--tags', 'origin']);
  assert.equal(git(dir, ['rev-parse', '--is-shallow-repository']), 'true');
}

function addLocalCommit(dir: string, name: string): string {
  fs.writeFileSync(path.join(dir, name), 'local divergence', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', `local ${name}`]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function writeGitWrapper(dir: string, mode: 'fail-unshallow' | 'log'): string {
  const realGit = child_process.execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const wrapper = path.join(dir, mode === 'fail-unshallow' ? 'git-fail-unshallow.sh' : 'git-log.sh');
  const script =
    mode === 'fail-unshallow'
      ? `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "--unshallow" ]; then\n    echo "fatal: simulated unshallow failure" >&2\n    exit 128\n  fi\ndone\nexec "${realGit}" "$@"\n`
      : `#!/bin/sh\nprintf '%s\\n' "$*" >> "$PI_BOT_TEST_GIT_LOG"\nexec "${realGit}" "$@"\n`;
  fs.writeFileSync(wrapper, script, { mode: 0o755 });
  fs.chmodSync(wrapper, 0o755);
  return wrapper;
}

function withGitEnv<T>(vars: { PI_BOT_GIT?: string; PI_BOT_TEST_GIT_LOG?: string }, fn: () => Promise<T>): Promise<T> {
  const previous = { PI_BOT_GIT: process.env.PI_BOT_GIT, PI_BOT_TEST_GIT_LOG: process.env.PI_BOT_TEST_GIT_LOG };
  if (vars.PI_BOT_GIT === undefined) delete process.env.PI_BOT_GIT;
  else process.env.PI_BOT_GIT = vars.PI_BOT_GIT;
  if (vars.PI_BOT_TEST_GIT_LOG === undefined) delete process.env.PI_BOT_TEST_GIT_LOG;
  else process.env.PI_BOT_TEST_GIT_LOG = vars.PI_BOT_TEST_GIT_LOG;
  return fn().finally(() => {
    if (previous.PI_BOT_GIT === undefined) delete process.env.PI_BOT_GIT;
    else process.env.PI_BOT_GIT = previous.PI_BOT_GIT;
    if (previous.PI_BOT_TEST_GIT_LOG === undefined) delete process.env.PI_BOT_TEST_GIT_LOG;
    else process.env.PI_BOT_TEST_GIT_LOG = previous.PI_BOT_TEST_GIT_LOG;
  });
}

const upgradeSkipOptions = {
  skipPreflight: true,
  skipBackup: true,
  skipTypecheck: true,
  skipBuild: true,
  skipRestart: true,
  skipHealthProbe: true,
  writeLog: false,
} as const;

test('findRepoRoot 能够正确定位工程根目录', () => {
  const root = findRepoRoot();
  assert.ok(fs.existsSync(path.join(root, 'package.json')), '应存在 package.json');
  assert.ok(fs.existsSync(path.join(root, 'src')), '应存在 src 目录');
});

test('checkUpdate: 远程不可用或网络异常时优雅容错，不抛出异常', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-mock-repo-'));
  try {
    // 初始化一个本地 git 仓库
    child_process.execSync('git init', { cwd: tempDir, stdio: 'ignore' });
    child_process.execSync('git config user.email "test@example.com"', { cwd: tempDir, stdio: 'ignore' });
    child_process.execSync('git config user.name "Test Runner"', { cwd: tempDir, stdio: 'ignore' });

    fs.writeFileSync(
      path.join(tempDir, 'package.json'),
      JSON.stringify({ name: 'mock-bot', version: '0.2.5' }),
      'utf8',
    );
    child_process.execSync('git add . && git commit -m "initial commit"', { cwd: tempDir, stdio: 'ignore' });

    // 指向不存在的 remote 进行 checkUpdate
    const result = await checkUpdate({
      targetDir: tempDir,
      remote: 'nonexistent-remote',
      branch: 'master',
      timeoutMs: 1500,
    });

    assert.equal(result.currentVersion, '0.2.5');
    assert.ok(result.currentCommit && result.currentCommit.length >= 6);
    assert.equal(result.hasUpdate, false);
    assert.equal(result.commitsBehind, 0);
    assert.ok(result.error, '应返回错误提示');
    assert.ok(result.error.includes('无法连接远程更新源'));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('checkUpdate: 当远程有新提交与新版本时正确检测更新与 changelog', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-git-test-'));
  const remoteDir = path.join(baseDir, 'remote.git');
  const cloneDir = path.join(baseDir, 'clone');

  try {
    // 1. 创建 bare remote
    child_process.execSync(`git init --bare "${remoteDir}"`, { stdio: 'ignore' });

    // 2. 创建临时本地仓推送到 bare remote
    const seedDir = path.join(baseDir, 'seed');
    fs.mkdirSync(seedDir);
    child_process.execSync('git init', { cwd: seedDir, stdio: 'ignore' });
    child_process.execSync('git config user.email "test@example.com"', { cwd: seedDir, stdio: 'ignore' });
    child_process.execSync('git config user.name "Test Runner"', { cwd: seedDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(seedDir, 'package.json'), JSON.stringify({ version: '1.0.0' }), 'utf8');
    child_process.execSync('git add . && git commit -m "v1.0.0 initial release"', { cwd: seedDir, stdio: 'ignore' });
    child_process.execSync(`git remote add origin "${remoteDir}"`, { cwd: seedDir, stdio: 'ignore' });
    child_process.execSync('git push origin master', { cwd: seedDir, stdio: 'ignore' });

    // 3. Clone 到 cloneDir（模拟本地工作区）
    child_process.execSync(`git clone "${remoteDir}" "${cloneDir}"`, { stdio: 'ignore' });
    child_process.execSync('git config user.email "test@example.com"', { cwd: cloneDir, stdio: 'ignore' });
    child_process.execSync('git config user.name "Test Runner"', { cwd: cloneDir, stdio: 'ignore' });

    // 此时 cloneDir 与 remote 完全一致
    const check1 = await checkUpdate({ targetDir: cloneDir, remote: 'origin', branch: 'master' });
    assert.equal(check1.hasUpdate, false);
    assert.equal(check1.commitsBehind, 0);
    assert.equal(check1.currentVersion, '1.0.0');

    // 4. 在 seed 中提交新版本并推送到 remote
    fs.writeFileSync(path.join(seedDir, 'package.json'), JSON.stringify({ version: '1.1.0' }), 'utf8');
    fs.writeFileSync(path.join(seedDir, 'feature.txt'), 'new feature', 'utf8');
    child_process.execSync('git add . && git commit -m "feat: add awesome feature"', { cwd: seedDir, stdio: 'ignore' });
    child_process.execSync('git push origin master', { cwd: seedDir, stdio: 'ignore' });

    // 5. 再次在 cloneDir 执行 checkUpdate
    const check2 = await checkUpdate({ targetDir: cloneDir, remote: 'origin', branch: 'master' });
    assert.equal(check2.hasUpdate, true, '应检测到更新');
    assert.equal(check2.commitsBehind, 1, '应落后 1 个提交');
    assert.equal(check2.currentVersion, '1.0.0');
    assert.equal(check2.latestVersion, '1.1.0');
    assert.ok(check2.changelog.length > 0);
    assert.ok(check2.changelog[0].includes('feat: add awesome feature'));
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('runUpgrade: 端到端流程各步骤与同步逻辑测试', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-upgrade-test-'));
  const targetDir = path.join(baseDir, 'worktree');
  const liveDir = path.join(baseDir, 'live');

  try {
    fs.mkdirSync(path.join(targetDir, 'public/assets'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'public/index.html'), '<html>worktree</html>', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'public/assets/bundle.js'), 'console.log("new");', 'utf8');

    fs.mkdirSync(path.join(liveDir, 'public/assets'), { recursive: true });
    fs.writeFileSync(path.join(liveDir, 'public/index.html'), '<html>old live</html>', 'utf8');
    fs.writeFileSync(path.join(liveDir, 'public/assets/old.js'), 'console.log("old");', 'utf8');

    const stepsReported: string[] = [];
    const res = await runUpgrade({
      targetDir,
      liveDir,
      skipPull: true,
      skipTypecheck: true,
      skipBuild: true,
      skipRestart: true,
      skipHealthProbe: true,
      onProgress: (step, total, msg) => {
        stepsReported.push(`[${step}/${total}] ${msg}`);
      },
    });

    assert.equal(res.ok, true);
    // 流水线现在是 10 步（preflight / backup / pull / deps / typecheck / build / sync / restart / probe /
    // rollback）；这个用例跳过了探活，所以进度回调是 8 次。在途检查与备份排在最前面（P-h / G-3）。
    assert.equal(stepsReported.length, 8);
    assert.ok(stepsReported[0]!.includes('检查在途工作'));
    assert.ok(stepsReported[1]!.includes('备份数据库'));

    // 验证 live 目录中的 public 资源已正确同步覆盖
    const liveIndex = fs.readFileSync(path.join(liveDir, 'public/index.html'), 'utf8');
    assert.equal(liveIndex, '<html>worktree</html>');
    assert.ok(fs.existsSync(path.join(liveDir, 'public/assets/bundle.js')));
    assert.equal(fs.existsSync(path.join(liveDir, 'public/assets/old.js')), false, '旧 asset 应该被清空');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('runUpgrade: detach 模式启动后台脱钩进程并记录日志', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-detach-test-'));
  try {
    fs.mkdirSync(path.join(tempDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'package.json'), JSON.stringify({ name: 'mock' }), 'utf8');
    // 创建一个模拟的 bin 脚本
    fs.writeFileSync(
      path.join(tempDir, 'bin/pi-bot.mjs'),
      'console.log("detached upgrade running"); process.exit(0);',
      'utf8',
    );

    const res = await runUpgrade({
      targetDir: tempDir,
      detach: true,
      port: 3999,
    });

    assert.equal(res.ok, true);
    assert.ok(res.message.includes('平滑升级任务已脱钩在后台启动'));
    assert.ok(fs.existsSync(path.join(tempDir, 'scratch')));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('checkUpdate: 非 Git 仓库时返回 isGitRepo: false 并给出清晰提示', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-non-git-'));
  try {
    fs.writeFileSync(
      path.join(tempDir, 'package.json'),
      JSON.stringify({ name: 'mock-bot', version: '0.9.0' }),
      'utf8',
    );
    const result = await checkUpdate({ targetDir: tempDir });
    assert.equal(result.isGitRepo, false);
    assert.equal(result.hasUpdate, false);
    assert.ok(result.error && result.error.includes('非 Git 仓库'));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('runUpgrade: 步骤 0 自动执行 git fetch 与 git merge --ff-only 快进更新本地代码', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-upgrade-pull-test-'));
  const remoteDir = path.join(baseDir, 'remote.git');
  const cloneDir = path.join(baseDir, 'clone');
  const seedDir = path.join(baseDir, 'seed');

  try {
    // 1. 初始化 bare remote
    child_process.execSync(`git init --bare "${remoteDir}"`, { stdio: 'ignore' });

    // 2. 初始化 seed 仓库并推送到 bare remote
    fs.mkdirSync(seedDir);
    child_process.execSync('git init', { cwd: seedDir, stdio: 'ignore' });
    child_process.execSync('git config user.email "test@example.com"', { cwd: seedDir, stdio: 'ignore' });
    child_process.execSync('git config user.name "Test Runner"', { cwd: seedDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(seedDir, 'package.json'), JSON.stringify({ version: '1.0.0' }), 'utf8');
    child_process.execSync('git add . && git commit -m "v1.0.0"', { cwd: seedDir, stdio: 'ignore' });
    child_process.execSync('git tag v1.0.0', { cwd: seedDir, stdio: 'ignore' });
    child_process.execSync(`git remote add origin "${remoteDir}"`, { cwd: seedDir, stdio: 'ignore' });
    child_process.execSync('git push origin master', { cwd: seedDir, stdio: 'ignore' });
    child_process.execSync('git push origin v1.0.0', { cwd: seedDir, stdio: 'ignore' });

    // 3. 克隆到 cloneDir (作为单目录部署环境)
    child_process.execSync(`git clone "${remoteDir}" "${cloneDir}"`, { stdio: 'ignore' });
    child_process.execSync('git config user.email "test@example.com"', { cwd: cloneDir, stdio: 'ignore' });
    child_process.execSync('git config user.name "Test Runner"', { cwd: cloneDir, stdio: 'ignore' });

    // 4. 在 seed 中提交并打上新发版 tag，另加一个未发版提交
    fs.writeFileSync(path.join(seedDir, 'new_file.txt'), 'updated upstream content', 'utf8');
    fs.writeFileSync(path.join(seedDir, 'package.json'), JSON.stringify({ version: '1.0.1' }), 'utf8');
    child_process.execSync('git add . && git commit -m "feat: upstream change"', { cwd: seedDir, stdio: 'ignore' });
    child_process.execSync('git tag v1.0.1', { cwd: seedDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(seedDir, 'unpublished.txt'), 'master tip only', 'utf8');
    child_process.execSync('git add . && git commit -m "chore: unreleased"', { cwd: seedDir, stdio: 'ignore' });
    child_process.execSync('git push origin master', { cwd: seedDir, stdio: 'ignore' });
    child_process.execSync('git push origin v1.0.1', { cwd: seedDir, stdio: 'ignore' });

    // 此时 cloneDir 尚未更新，new_file.txt 不存在
    assert.equal(fs.existsSync(path.join(cloneDir, 'new_file.txt')), false);

    // 5. 执行 runUpgrade，未传 skipPull，应自动快进拉取最新代码
    const steps: string[] = [];
    const res = await runUpgrade({
      targetDir: cloneDir,
      skipTypecheck: true,
      skipBuild: true,
      skipRestart: true,
      skipHealthProbe: true,
      writeLog: false,
      onProgress: (step, total, msg) => {
        steps.push(`[${step}/${total}] ${msg}`);
      },
    });

    assert.equal(res.ok, true, `runUpgrade 应成功: ${res.message}`);
    // 验证 new_file.txt 已被拉取
    assert.equal(fs.existsSync(path.join(cloneDir, 'new_file.txt')), true);
    assert.equal(fs.readFileSync(path.join(cloneDir, 'new_file.txt'), 'utf8'), 'updated upstream content');
    assert.equal(fs.existsSync(path.join(cloneDir, 'unpublished.txt')), false, '默认升级不能把未发版 master 尖拉下来');
    // 验证步骤中包含拉取以及单目录提示
    assert.ok(steps.some((s) => s.includes('拉取最新代码')));
    assert.ok(steps.some((s) => s.includes('单目录部署环境')));
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('runUpgrade: 非 Git 仓库未 skipPull 时返回优雅错误提示', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-non-git-upgrade-'));
  try {
    fs.writeFileSync(
      path.join(tempDir, 'package.json'),
      JSON.stringify({ name: 'mock-bot', version: '1.0.0' }),
      'utf8',
    );
    const res = await runUpgrade({
      targetDir: tempDir,
      skipTypecheck: true,
      skipBuild: true,
      skipRestart: true,
      skipHealthProbe: true,
    });
    assert.equal(res.ok, false);
    assert.ok(res.message.includes('当前运行环境非 Git 仓库，无法执行 git pull'));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('runUpgrade: 单目录部署环境优雅回退（无外部 liveDir）', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-single-dir-test-'));
  try {
    // 创建一个包含 git 的单目录
    child_process.execSync('git init', { cwd: baseDir, stdio: 'ignore' });
    child_process.execSync('git config user.email "test@example.com"', { cwd: baseDir, stdio: 'ignore' });
    child_process.execSync('git config user.name "Test Runner"', { cwd: baseDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(baseDir, 'package.json'), JSON.stringify({ version: '1.0.0' }), 'utf8');
    child_process.execSync('git add . && git commit -m "init"', { cwd: baseDir, stdio: 'ignore' });

    const steps: string[] = [];
    const res = await runUpgrade({
      targetDir: baseDir,
      skipPull: true,
      skipTypecheck: true,
      skipBuild: true,
      skipRestart: true,
      skipHealthProbe: true,
      onProgress: (step, total, msg) => {
        steps.push(`[${step}/${total}] ${msg}`);
      },
    });

    assert.equal(res.ok, true);
    assert.equal(steps.length, 8);
    // 必须识别为单目录环境并跳过外部目录同步（sync 是第 7 步，数组下标 6）
    assert.ok(steps[6]!.includes('单目录部署环境'));
    assert.ok(steps[6]!.includes('跳过外部目录同步'));
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('浅克隆（depth=1 留下的断头历史）可快进：checkUpdate 自动补全并报告更新', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-shallow-check-'));
  try {
    const { remoteDir, seedDir } = seedRemote(baseDir);
    const cloneDir = cloneRepo(baseDir, remoteDir, 'clone');
    pushRelease(seedDir);
    breakHistoryWithDepthFetch(cloneDir);
    const before = git(cloneDir, ['rev-parse', 'HEAD']);
    const res = await checkUpdate({ targetDir: cloneDir });
    assert.equal(res.error, undefined, `unexpected error: ${res.error}`);
    assert.equal(res.hasUpdate, true);
    assert.equal(res.commitsBehind, 1);
    assert.equal(res.latestVersion, '1.0.1');
    assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), before, 'check must not move HEAD');
    assert.equal(git(cloneDir, ['rev-parse', '--is-shallow-repository']), 'false');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('浅克隆可快进：runUpgrade 自动补全历史后 --ff-only 成功', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-shallow-upgrade-'));
  try {
    const { remoteDir, seedDir } = seedRemote(baseDir);
    const cloneDir = cloneRepo(baseDir, remoteDir, 'clone');
    pushRelease(seedDir);
    breakHistoryWithDepthFetch(cloneDir);
    const res = await runUpgrade({ targetDir: cloneDir, ...upgradeSkipOptions });
    assert.equal(res.ok, true, res.message);
    assert.equal(fs.existsSync(path.join(cloneDir, 'new_file.txt')), true);
    assert.equal(git(cloneDir, ['rev-parse', '--is-shallow-repository']), 'false');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('浅克隆真分叉：checkUpdate 与 runUpgrade 仍拒绝，不放宽 --ff-only', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-shallow-diverge-'));
  try {
    const { remoteDir, seedDir } = seedRemote(baseDir);
    const checkClone = cloneRepo(baseDir, remoteDir, 'check-clone');
    const upgradeClone = cloneRepo(baseDir, remoteDir, 'upgrade-clone');
    const checkHead = addLocalCommit(checkClone, 'local-check.txt');
    const upgradeHead = addLocalCommit(upgradeClone, 'local-upgrade.txt');
    pushRelease(seedDir);
    breakHistoryWithDepthFetch(checkClone);
    breakHistoryWithDepthFetch(upgradeClone);

    const checked = await checkUpdate({ targetDir: checkClone });
    assert.equal(checked.hasUpdate, false);
    assert.match(checked.error ?? '', /无法安全快进更新到 v1\.0\.1/);
    assert.equal(checked.error?.includes('自动补全失败'), false);
    assert.equal(git(checkClone, ['rev-parse', 'HEAD']), checkHead);
    assert.equal(git(checkClone, ['rev-parse', '--is-shallow-repository']), 'false');

    const upgraded = await runUpgrade({ targetDir: upgradeClone, ...upgradeSkipOptions });
    assert.equal(upgraded.ok, false);
    assert.match(upgraded.message, /无法安全快进更新到 v1\.0\.1/);
    assert.equal(upgraded.message.includes('自动补全失败'), false);
    assert.equal(git(upgradeClone, ['rev-parse', 'HEAD']), upgradeHead);
    assert.equal(git(upgradeClone, ['rev-parse', '--is-shallow-repository']), 'false');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('浅克隆补全失败：checkUpdate 与 runUpgrade 拒绝并说明「本地 Git 历史不完整，自动补全失败（原因）」', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-shallow-fail-'));
  try {
    const { remoteDir, seedDir } = seedRemote(baseDir);
    const checkClone = cloneRepo(baseDir, remoteDir, 'check-clone');
    const upgradeClone = cloneRepo(baseDir, remoteDir, 'upgrade-clone');
    const checkHead = git(checkClone, ['rev-parse', 'HEAD']);
    const upgradeHead = git(upgradeClone, ['rev-parse', 'HEAD']);
    pushRelease(seedDir);
    breakHistoryWithDepthFetch(checkClone);
    breakHistoryWithDepthFetch(upgradeClone);
    const wrapper = writeGitWrapper(baseDir, 'fail-unshallow');
    await withGitEnv({ PI_BOT_GIT: wrapper }, async () => {
      const checked = await checkUpdate({ targetDir: checkClone });
      assert.equal(checked.hasUpdate, false);
      assert.match(checked.error ?? '', /本地 Git 历史不完整，自动补全失败（fatal: simulated unshallow failure）/);
      assert.equal(git(checkClone, ['rev-parse', 'HEAD']), checkHead);
      assert.equal(fs.existsSync(path.join(checkClone, 'new_file.txt')), false);

      const upgraded = await runUpgrade({ targetDir: upgradeClone, ...upgradeSkipOptions });
      assert.equal(upgraded.ok, false);
      assert.match(upgraded.message, /本地 Git 历史不完整，自动补全失败（fatal: simulated unshallow failure）/);
      assert.equal(git(upgradeClone, ['rev-parse', 'HEAD']), upgradeHead);
      assert.equal(fs.existsSync(path.join(upgradeClone, 'new_file.txt')), false);
    });
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('完整仓库真分叉：不触发 --unshallow（checkUpdate 与 runUpgrade）', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-complete-diverge-'));
  try {
    const { remoteDir, seedDir } = seedRemote(baseDir);
    const cloneDir = cloneRepo(baseDir, remoteDir, 'clone');
    const head = addLocalCommit(cloneDir, 'local.txt');
    pushRelease(seedDir);
    const logFile = path.join(baseDir, 'git.log');
    fs.writeFileSync(logFile, '', 'utf8');
    const wrapper = writeGitWrapper(baseDir, 'log');
    await withGitEnv({ PI_BOT_GIT: wrapper, PI_BOT_TEST_GIT_LOG: logFile }, async () => {
      const checked = await checkUpdate({ targetDir: cloneDir });
      assert.equal(checked.hasUpdate, false);
      assert.match(checked.error ?? '', /无法安全快进更新到 v1\.0\.1/);
      const upgraded = await runUpgrade({ targetDir: cloneDir, ...upgradeSkipOptions });
      assert.equal(upgraded.ok, false);
      assert.match(upgraded.message, /无法安全快进更新到 v1\.0\.1/);
      assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
    });
    const log = fs.readFileSync(logFile, 'utf8');
    assert.ok(log.length > 0, 'wrapper should have seen git calls');
    assert.equal(log.includes('--unshallow'), false, 'complete repository must not fetch --unshallow');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});
