import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Ensure isolated test data dir
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-test-update-'));
process.env.PI_BOT_DATA = testDataDir;

import { checkUpdate, execGit, findRepoRoot, runUpgrade } from '../src/cli/update.js';
import { formatUptime } from '../src/cli/status.js';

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
      skipTypecheck: true,
      skipBuild: true,
      skipRestart: true,
      skipHealthProbe: true,
      onProgress: (step, total, msg) => {
        stepsReported.push(`[${step}/${total}] ${msg}`);
      },
    });

    assert.equal(res.ok, true);
    assert.equal(stepsReported.length, 5);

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
