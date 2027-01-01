import fs from 'node:fs';
import path from 'node:path';

export interface LockStatus {
  exists: boolean;
  pid?: number;
  running: boolean;
  message: string;
}

export interface HealthCheckResult {
  ok: boolean;
  uptime?: number;
  version?: string;
  timestamp?: string;
  error?: string;
}

export function getRuntimeLock(dataDir: string): LockStatus {
  const resolved = path.resolve(dataDir);
  const lockFile = path.join(resolved, '.runtime.lock');

  if (!fs.existsSync(lockFile)) {
    return {
      exists: false,
      running: false,
      message: '未发现运行时锁文件 (.runtime.lock 不存在)',
    };
  }

  try {
    const raw = fs.readFileSync(lockFile, 'utf8').trim();
    const pid = parseInt(raw, 10);
    if (!Number.isFinite(pid)) {
      return {
        exists: true,
        running: false,
        message: `锁文件存在但 PID 无效: "${raw}"`,
      };
    }

    try {
      // kill with signal 0 checks whether the process is alive without killing it
      process.kill(pid, 0);
      return {
        exists: true,
        pid,
        running: true,
        message: `进程正在运行 (PID: ${pid})`,
      };
    } catch {
      return {
        exists: true,
        pid,
        running: false,
        message: `僵尸锁: 进程 PID ${pid} 已终止，但锁文件仍残留`,
      };
    }
  } catch (err) {
    return {
      exists: true,
      running: false,
      message: `读取锁文件失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * 本机探活该连哪个主机：服务用 `PI_BOT_HOST` 只监听某个地址时，回环上没人应答，升级会误判失败并回滚。
 * 未设置或监听全部地址时仍走 `127.0.0.1`。
 */
export function healthProbeHost(listenHost = process.env.PI_BOT_HOST): string {
  const host = listenHost?.trim();
  if (!host || host === '0.0.0.0' || host === '::') return '127.0.0.1';
  return host.includes(':') ? `[${host}]` : host;
}

export async function checkHttpHealth(port: number, timeoutMs = 2000): Promise<HealthCheckResult> {
  const url = `http://${healthProbeHost()}:${port}/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (res.ok) {
      const data = (await res.json()) as { uptime?: number; version?: string; timestamp?: string };
      return {
        ok: true,
        uptime: data.uptime,
        version: data.version,
        timestamp: data.timestamp,
      };
    }
    return {
      ok: false,
      error: `HTTP 响应状态码: ${res.status} ${res.statusText}`,
    };
  } catch (err) {
    clearTimeout(timer);
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export { formatUptime } from '../../util/runtime-info.js';
