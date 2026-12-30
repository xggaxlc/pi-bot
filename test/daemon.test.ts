import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Ensure isolated test data dir
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-test-daemon-'));
process.env.PI_BOT_DATA = testDataDir;

import {
  getDefaultDaemonConfig,
  isSystemdManaged,
  restartDaemon,
  waitForLockRelease,
} from '../src/cli/daemon.js';
import { hasSystemdRun, runUpgrade } from '../src/cli/update.js';

test('isSystemdManaged: 非 Linux 系统返回 false', () => {
  if (process.platform !== 'linux') {
    assert.equal(isSystemdManaged('pi-bot'), false);
  }
});

test('hasSystemdRun: 非 Linux 系统返回 false', () => {
  if (process.platform !== 'linux') {
    assert.equal(hasSystemdRun(), false);
  }
});

test('getDefaultDaemonConfig: 包含合理的默认服务名称与数据目录', () => {
  const config = getDefaultDaemonConfig();
  assert.equal(config.serviceNameMac, 'com.pibot.live');
  assert.equal(config.serviceNameLinux, 'pi-bot');
  assert.ok(config.dataDir.length > 0);
});

test('waitForLockRelease: 当锁文件不存在或进程终止时快速返回 true', async () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-empty-lock-'));
  try {
    const released = await waitForLockRelease(emptyDir, 500);
    assert.equal(released, true);
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('restartDaemon: Linux systemd 模式下优先调用原子化 restart', async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalSpawnSync = child_process.spawnSync;

  try {
    // 模拟 Linux 平台
    Object.defineProperty(process, 'platform', { value: 'linux' });

    let systemctlArgsCalled: string[][] = [];
    (child_process as any).spawnSync = (cmd: string, args: string[], options: any) => {
      if (cmd === 'systemctl') {
        systemctlArgsCalled.push(args);
        // 模拟 is-active 成功
        if (args[0] === '--user' && args[1] === 'is-active') {
          return { status: 0, stdout: 'active\n', stderr: '' };
        }
        // 模拟 restart 成功
        if (args[0] === '--user' && args[1] === 'restart') {
          return { status: 0, stdout: '', stderr: '' };
        }
      }
      return originalSpawnSync(cmd, args, options);
    };

    const dummyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-mock-daemon-'));
    const result = await restartDaemon({
      dataDir: dummyDir,
      serviceNameLinux: 'pi-bot-test',
    });

    assert.equal(result.ok, true);
    assert.ok(result.message.includes('systemctl --user restart 原子化重启服务: pi-bot-test'));
    assert.deepEqual(systemctlArgsCalled, [
      ['--user', 'is-active', 'pi-bot-test'],
      ['--user', 'restart', 'pi-bot-test'],
    ]);
  } finally {
    if (originalPlatform) {
      Object.defineProperty(process, 'platform', originalPlatform);
    }
    (child_process as any).spawnSync = originalSpawnSync;
  }
});

test('runUpgrade detach 模式: Linux 下检测到 systemd-run 时使用 transient scope 隔离逃逸', async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalSpawnSync = child_process.spawnSync;
  const originalSpawn = child_process.spawn;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-linux-detach-'));
  try {
    fs.mkdirSync(path.join(tempDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'package.json'), JSON.stringify({ name: 'mock' }), 'utf8');
    fs.writeFileSync(path.join(tempDir, 'bin/pi-bot.mjs'), 'process.exit(0);', 'utf8');

    Object.defineProperty(process, 'platform', { value: 'linux' });

    // 模拟 systemd-run --version 返回 0
    (child_process as any).spawnSync = (cmd: string, args: string[], options: any) => {
      if (cmd === 'systemd-run' && args && args[0] === '--version') {
        return { status: 0, stdout: 'systemd 255\n', stderr: '' };
      }
      return originalSpawnSync(cmd, args, options);
    };

    let spawnedCmd = '';
    let spawnedArgs: string[] = [];
    (child_process as any).spawn = (cmd: string, args: string[], _options: any) => {
      spawnedCmd = cmd;
      spawnedArgs = args;
      return {
        pid: 98765,
        unref: () => {},
      };
    };

    const res = await runUpgrade({
      targetDir: tempDir,
      detach: true,
      port: 3999,
    });

    assert.equal(res.ok, true);
    assert.equal(spawnedCmd, 'systemd-run');
    assert.equal(spawnedArgs[0], '--user');
    assert.equal(spawnedArgs[1], '--scope');
    assert.ok(spawnedArgs[2].startsWith('--unit=pibot-upgrade-'));
    assert.ok(spawnedArgs.includes('--quiet'));
    assert.ok(spawnedArgs.includes('upgrade'));
    assert.ok(spawnedArgs.includes('--foreground'));
    assert.ok(res.message.includes('systemd transient scope'));
  } finally {
    if (originalPlatform) {
      Object.defineProperty(process, 'platform', originalPlatform);
    }
    (child_process as any).spawnSync = originalSpawnSync;
    (child_process as any).spawn = originalSpawn;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
