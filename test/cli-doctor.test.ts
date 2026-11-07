import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// 1. Ensure current test process uses an isolated temporary data directory
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-test-cli-'));
process.env.PI_BOT_DATA = testDataDir;

import {
  checkDataDir,
  checkNodeVersion,
  checkPort,
  checkSharp,
  compareSemver,
  runDoctor,
} from '../src/cli/doctor.js';
import {
  formatUptime,
  getRuntimeLock,
} from '../src/cli/status.js';
import { waitForLockRelease } from '../src/cli/daemon.js';
import { locateLogFile, readLastLines } from '../src/cli/logs.js';

test('物理隔离守卫: PI_BOT_TEST=1 且 PI_BOT_DATA 为空时阻断', () => {
  const code = `
    try {
      await import('./src/config.js');
      console.log('UNEXPECTED_SUCCESS');
    } catch (err) {
      console.error(err.message);
      process.exit(42);
    }
  `;
  const res = child_process.spawnSync(
    process.execPath,
    ['--import', 'tsx', '-e', code],
    {
      env: { ...process.env, PI_BOT_TEST: '1', PI_BOT_DATA: '' },
      encoding: 'utf8',
    },
  );
  assert.equal(res.status, 42);
  assert.ok(
    res.stderr.includes('[FATAL] 测试运行严禁指向生产目录 ~/.pi-bot！必须配置独立 mktemp 目录。'),
    `Expected fatal error message, got: ${res.stderr}`,
  );
});

test('物理隔离守卫: PI_BOT_TEST=1 且 PI_BOT_DATA 指向生产目录 ~/.pi-bot 时阻断', () => {
  const prodPath = path.join(os.homedir(), '.pi-bot');
  const code = `
    try {
      await import('./src/config.js');
      console.log('UNEXPECTED_SUCCESS');
    } catch (err) {
      console.error(err.message);
      process.exit(43);
    }
  `;
  const res = child_process.spawnSync(
    process.execPath,
    ['--import', 'tsx', '-e', code],
    {
      env: { ...process.env, PI_BOT_TEST: '1', PI_BOT_DATA: prodPath },
      encoding: 'utf8',
    },
  );
  assert.equal(res.status, 43);
  assert.ok(
    res.stderr.includes('[FATAL] 测试运行严禁指向生产目录 ~/.pi-bot！必须配置独立 mktemp 目录。'),
    `Expected fatal error message, got: ${res.stderr}`,
  );
});

test('物理隔离守卫: PI_BOT_TEST=1 且 PI_BOT_DATA 指向生产目录子路径时阻断', () => {
  const prodSubPath = path.join(os.homedir(), '.pi-bot', 'sub', 'dir');
  const code = `
    try {
      await import('./src/config.js');
      console.log('UNEXPECTED_SUCCESS');
    } catch (err) {
      console.error(err.message);
      process.exit(44);
    }
  `;
  const res = child_process.spawnSync(
    process.execPath,
    ['--import', 'tsx', '-e', code],
    {
      env: { ...process.env, PI_BOT_TEST: '1', PI_BOT_DATA: prodSubPath },
      encoding: 'utf8',
    },
  );
  assert.equal(res.status, 44);
  assert.ok(
    res.stderr.includes('[FATAL] 测试运行严禁指向生产目录 ~/.pi-bot！必须配置独立 mktemp 目录。'),
    `Expected fatal error message, got: ${res.stderr}`,
  );
});

test('物理隔离守卫: 配置合法独立临时目录时正常放行', async () => {
  const code = `
    const { DATA_DIR } = await import('./src/config.js');
    console.log(DATA_DIR);
  `;
  const res = child_process.spawnSync(
    process.execPath,
    ['--import', 'tsx', '-e', code],
    {
      env: { ...process.env, PI_BOT_TEST: '1', PI_BOT_DATA: testDataDir },
      encoding: 'utf8',
    },
  );
  assert.equal(res.status, 0);
  assert.equal(res.stdout.trim(), path.resolve(testDataDir));
  assert.notEqual(res.stdout.trim(), path.join(os.homedir(), '.pi-bot'));
});

test('doctor: compareSemver 版本对比正确', () => {
  assert.equal(compareSemver('v22.19.0', '22.19.0'), 0);
  assert.equal(compareSemver('24.0.0', '22.19.0'), 1);
  assert.equal(compareSemver('v22.19.1', '22.19.0'), 1);
  assert.equal(compareSemver('22.18.9', '22.19.0'), -1);
  assert.equal(compareSemver('v20.10.0', '22.19.0'), -1);
});

test('doctor: checkNodeVersion 正确自检', () => {
  const current = checkNodeVersion('22.19.0');
  assert.equal(current.ok, true);
  assert.ok(current.message.includes('Node.js 引擎版本正常'));

  // Test with an impossibly high version requirement
  const failed = checkNodeVersion('999.0.0');
  assert.equal(failed.ok, false);
  assert.ok(failed.message.includes('Node.js 版本过低'));
});

test('doctor: checkSharp 验证原生 sharp 可用性', async () => {
  const result = await checkSharp();
  assert.equal(result.ok, true);
  assert.equal(result.platform, `${process.platform}-${process.arch}`);
  assert.ok(result.message.includes('sharp 原生图像库加载成功'));
});

test('doctor: checkDataDir 检查目录及核心数据库', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-doctor-db-'));
  try {
    // Initial: directory exists, empty databases
    let result = checkDataDir(tmpDir);
    assert.equal(result.ok, true);
    assert.equal(result.exists, true);
    assert.equal(result.writable, true);
    assert.equal(result.databases['runtime.db'].exists, false);
    assert.equal(result.databases['bot.db'].exists, false);
    assert.equal(result.databases['memory.db'].exists, false);

    // Create database files
    fs.writeFileSync(path.join(tmpDir, 'runtime.db'), 'runtime-content');
    fs.writeFileSync(path.join(tmpDir, 'bot.db'), 'bot-content');
    fs.writeFileSync(path.join(tmpDir, 'memory.db'), 'memory-content');

    result = checkDataDir(tmpDir);
    assert.equal(result.databases['runtime.db'].exists, true);
    assert.equal(result.databases['runtime.db'].sizeBytes, 15);
    assert.equal(result.databases['bot.db'].exists, true);
    assert.equal(result.databases['memory.db'].exists, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('doctor: checkPort 正确探测端口可用性', async () => {
  // Find a free port
  const freePort = await new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });

  const res1 = await checkPort(freePort);
  assert.equal(res1.ok, true);
  assert.equal(res1.inUse, false);

  // Now occupy the port and verify
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(freePort, '127.0.0.1', () => resolve()));
  try {
    const res2 = await checkPort(freePort);
    assert.equal(res2.ok, true);
    assert.equal(res2.inUse, true);
    assert.ok(res2.message.includes('已被占用'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('doctor: runDoctor 整体检测通过', async () => {
  const freePort = await new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });

  const res = await runDoctor({ dataDir: testDataDir, port: freePort });
  assert.equal(res.allOk, true);
  assert.equal(res.node.ok, true);
  assert.equal(res.sharp.ok, true);
  assert.equal(res.dataDir.ok, true);
  assert.equal(res.port.inUse, false);
});

test('status: getRuntimeLock 正确识别锁状态', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-lock-status-'));
  const lockFile = path.join(tmpDir, '.runtime.lock');

  try {
    // 1. No lock
    let status = getRuntimeLock(tmpDir);
    assert.equal(status.exists, false);
    assert.equal(status.running, false);

    // 2. Active lock with current pid
    fs.writeFileSync(lockFile, String(process.pid), 'utf8');
    status = getRuntimeLock(tmpDir);
    assert.equal(status.exists, true);
    assert.equal(status.running, true);
    assert.equal(status.pid, process.pid);

    // 3. Stale lock with dead pid
    fs.writeFileSync(lockFile, '999999', 'utf8');
    status = getRuntimeLock(tmpDir);
    assert.equal(status.exists, true);
    assert.equal(status.running, false);
    assert.ok(status.message.includes('僵尸锁'));

    // 4. Invalid content
    fs.writeFileSync(lockFile, 'invalid-pid', 'utf8');
    status = getRuntimeLock(tmpDir);
    assert.equal(status.exists, true);
    assert.equal(status.running, false);
    assert.ok(status.message.includes('PID 无效'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('status: formatUptime 格式化正确', () => {
  assert.equal(formatUptime(45), '45 秒');
  assert.equal(formatUptime(125), '2 分钟 5 秒');
  assert.equal(formatUptime(3665), '1 小时 1 分钟 5 秒');
  assert.equal(formatUptime(90061), '1 天 1 小时 1 分钟 1 秒');
});

test('daemon: waitForLockRelease 等待锁释放', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-daemon-wait-'));
  const lockFile = path.join(tmpDir, '.runtime.lock');

  try {
    // No lock immediately returns true
    const immediate = await waitForLockRelease(tmpDir, 1000);
    assert.equal(immediate, true);

    // Lock exists and gets removed after 150ms
    fs.writeFileSync(lockFile, '1234', 'utf8');
    setTimeout(() => {
      try {
        fs.unlinkSync(lockFile);
      } catch {}
    }, 150);

    const released = await waitForLockRelease(tmpDir, 2000, 50);
    assert.equal(released, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('logs: readLastLines 与 locateLogFile', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-test-logs-'));
  const logFile = path.join(tmpDir, 'test.log');

  try {
    const lines = Array.from({ length: 100 }, (_, i) => `log line ${i + 1}`);
    fs.writeFileSync(logFile, lines.join('\n') + '\n', 'utf8');

    const last20 = readLastLines(logFile, 20);
    assert.equal(last20.length, 20);
    assert.equal(last20[0], 'log line 81');
    assert.equal(last20[19], 'log line 100');

    // Locate custom file
    const located = locateLogFile(logFile);
    assert.equal(located, path.resolve(logFile));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
