import fs from 'node:fs';
import os from 'node:os';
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

export async function checkHttpHealth(port: number, timeoutMs = 2000): Promise<HealthCheckResult> {
  const url = `http://127.0.0.1:${port}/health`;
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

export function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / (3600 * 24));
  const h = Math.floor((seconds % (3600 * 24)) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const parts: string[] = [];
  if (d > 0) parts.push(`${d} 天`);
  if (h > 0 || d > 0) parts.push(`${h} 小时`);
  if (m > 0 || h > 0 || d > 0) parts.push(`${m} 分钟`);
  parts.push(`${s} 秒`);
  return parts.join(' ');
}
