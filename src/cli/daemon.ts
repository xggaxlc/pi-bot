import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getRuntimeLock } from './status.js';

export interface DaemonConfig {
  dataDir: string;
  serviceNameMac?: string;
  serviceNameLinux?: string;
}

export function getDefaultDaemonConfig(): DaemonConfig {
  return {
    dataDir: process.env.PI_BOT_DATA ?? path.join(os.homedir(), '.pi-bot'),
    serviceNameMac: 'com.pibot.live',
    serviceNameLinux: 'pi-bot',
  };
}

export async function waitForLockRelease(
  dataDir: string,
  timeoutMs = 10000,
  pollIntervalMs = 200,
): Promise<boolean> {
  const start = Date.now();
  const lockFile = path.join(path.resolve(dataDir), '.runtime.lock');

  while (Date.now() - start < timeoutMs) {
    if (!fs.existsSync(lockFile)) {
      return true;
    }
    // Check if the holding process has exited even if lock file wasn't cleanly unlinked yet
    const lock = getRuntimeLock(dataDir);
    if (!lock.running) {
      return true;
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  return !fs.existsSync(lockFile);
}

function execCommand(cmd: string, args: string[]): { code: number; stdout: string; stderr: string } {
  try {
    const res = child_process.spawnSync(cmd, args, { encoding: 'utf8' });
    return {
      code: res.status ?? (res.error ? 1 : 0),
      stdout: res.stdout || '',
      stderr: res.stderr || (res.error ? res.error.message : ''),
    };
  } catch (err) {
    return {
      code: 1,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function startDaemon(config = getDefaultDaemonConfig()): Promise<{ ok: boolean; message: string }> {
  const currentLock = getRuntimeLock(config.dataDir);
  if (currentLock.running) {
    return {
      ok: false,
      message: `服务已经在运行中 (PID: ${currentLock.pid})，无需重复启动。`,
    };
  }

  const platform = process.platform;
  if (platform === 'darwin') {
    const uid = process.getuid ? process.getuid() : 501;
    const target = `gui/${uid}/${config.serviceNameMac}`;
    // Try kickstart
    const res = execCommand('launchctl', ['kickstart', '-k', target]);
    if (res.code === 0) {
      return { ok: true, message: `已通过 launchctl 启动服务: ${target}` };
    }
    // Fallback: try legacy launchctl start
    const legacyRes = execCommand('launchctl', ['start', config.serviceNameMac || 'com.pibot.live']);
    if (legacyRes.code === 0) {
      return { ok: true, message: `已通过 launchctl start 启动服务: ${config.serviceNameMac}` };
    }
    return {
      ok: false,
      message: `启动 launchctl 守护服务失败: ${res.stderr || legacyRes.stderr || '未安装 launchd 服务'}`,
    };
  } else if (platform === 'linux') {
    const serviceName = config.serviceNameLinux || 'pi-bot';
    const res = execCommand('systemctl', ['--user', 'start', serviceName]);
    if (res.code === 0) {
      return { ok: true, message: `已通过 systemctl --user start 启动服务: ${serviceName}` };
    }
    return {
      ok: false,
      message: `启动 systemd 用户服务失败: ${res.stderr || '未安装 systemd 用户服务'}`,
    };
  }

  return {
    ok: false,
    message: `当前平台 (${platform}) 暂不支持自动系统守护启动，请在后台执行 npm start。`,
  };
}

export async function stopDaemon(
  config = getDefaultDaemonConfig(),
  timeoutMs = 10000,
): Promise<{ ok: boolean; message: string }> {
  const lock = getRuntimeLock(config.dataDir);
  if (!lock.running && !lock.exists) {
    return {
      ok: true,
      message: '服务未在运行，无需停止。',
    };
  }

  const platform = process.platform;
  let signaled = false;

  if (platform === 'darwin') {
    const uid = process.getuid ? process.getuid() : 501;
    const target = `gui/${uid}/${config.serviceNameMac}`;
    const res = execCommand('launchctl', ['kill', 'SIGTERM', target]);
    if (res.code === 0) {
      signaled = true;
    } else {
      const stopRes = execCommand('launchctl', ['stop', config.serviceNameMac || 'com.pibot.live']);
      if (stopRes.code === 0) signaled = true;
    }
  } else if (platform === 'linux') {
    const serviceName = config.serviceNameLinux || 'pi-bot';
    const res = execCommand('systemctl', ['--user', 'stop', serviceName]);
    if (res.code === 0) signaled = true;
  }

  // Fallback: directly signal PID if available and launchctl/systemctl was not effective
  if (!signaled && lock.pid && lock.running) {
    try {
      process.kill(lock.pid, 'SIGTERM');
      signaled = true;
    } catch {
      // ignore
    }
  }

  // Wait for .runtime.lock to release cleanly
  const released = await waitForLockRelease(config.dataDir, timeoutMs);
  if (released) {
    return {
      ok: true,
      message: '服务已成功停止，运行时锁已优雅释放。',
    };
  }

  return {
    ok: false,
    message: `服务停止超时 (${timeoutMs}ms)，锁文件仍未释放。可能需要手动排查进程。`,
  };
}

export async function restartDaemon(
  config = getDefaultDaemonConfig(),
  timeoutMs = 10000,
): Promise<{ ok: boolean; message: string }> {
  const platform = process.platform;

  // On Linux: if managed by systemd user service, use atomic native restart
  if (platform === 'linux') {
    const serviceName = config.serviceNameLinux || 'pi-bot';
    if (isSystemdManaged(serviceName)) {
      const res = execCommand('systemctl', ['--user', 'restart', serviceName]);
      if (res.code === 0) {
        return {
          ok: true,
          message: `已通过 systemctl --user restart 原子化重启服务: ${serviceName}`,
        };
      }
      // If native atomic restart returned error, fall back to stop & start
    }
  }

  const stopResult = await stopDaemon(config, timeoutMs);
  if (!stopResult.ok) {
    return {
      ok: false,
      message: `重启失败: 停止旧实例超时 (${stopResult.message})`,
    };
  }

  // Brief pause before starting up
  await new Promise((r) => setTimeout(r, 500));
  return startDaemon(config);
}

/**
 * Check if the specified service is managed by systemd user daemon (Linux only).
 */
export function isSystemdManaged(serviceName = 'pi-bot'): boolean {
  if (process.platform !== 'linux') return false;
  const activeRes = execCommand('systemctl', ['--user', 'is-active', serviceName]);
  if (activeRes.code === 0) return true;
  const enabledRes = execCommand('systemctl', ['--user', 'is-enabled', serviceName]);
  return enabledRes.code === 0;
}
