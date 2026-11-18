import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { DesktopPlatformKind } from '../contracts/desktop.js';
import { DesktopService } from '../runtime/desktop/service.js';

export interface DoctorResult {
  allOk: boolean;
  node: { ok: boolean; current: string; required: string; message: string };
  sharp: { ok: boolean; platform: string; message: string };
  dataDir: {
    ok: boolean;
    path: string;
    exists: boolean;
    writable: boolean;
    databases: Record<string, { exists: boolean; sizeBytes?: number }>;
    message: string;
  };
  port: { ok: boolean; port: number; inUse: boolean; message: string };
  desktop?: {
    ok: boolean;
    platform: DesktopPlatformKind;
    installed: boolean;
    running: boolean;
    message: string;
  };
}

export function compareSemver(v1: string, v2: string): number {
  const p1 = v1.replace(/^v/, '').split('.').map(Number);
  const p2 = v2.replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const a = p1[i] || 0;
    const b = p2[i] || 0;
    if (a > b) return 1;
    if (a < b) return -1;
  }
  return 0;
}

export function checkNodeVersion(minVersion = '22.19.0'): DoctorResult['node'] {
  const current = process.version;
  const ok = compareSemver(current, minVersion) >= 0;
  return {
    ok,
    current,
    required: `>= ${minVersion}`,
    message: ok
      ? `Node.js 引擎版本正常: ${current} (满足 ${minVersion}+)`
      : `Node.js 版本过低: 当前为 ${current}，系统要求 >= ${minVersion}`,
  };
}

export async function checkSharp(): Promise<DoctorResult['sharp']> {
  const platform = `${process.platform}-${process.arch}`;
  try {
    const sharpModule = await import('sharp');
    const sharp = sharpModule.default || sharpModule;
    if (typeof sharp === 'function') {
      return {
        ok: true,
        platform,
        message: `sharp 原生图像库加载成功 (平台架构: ${platform})`,
      };
    }
    return {
      ok: false,
      platform,
      message: `sharp 加载异常: 导出的不是函数`,
    };
  } catch (err) {
    return {
      ok: false,
      platform,
      message: `sharp 原生图像库加载失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function checkDataDir(dirPath: string): DoctorResult['dataDir'] {
  const resolved = path.resolve(dirPath);
  const exists = fs.existsSync(resolved);
  let writable = false;

  if (exists) {
    try {
      fs.accessSync(resolved, fs.constants.R_OK | fs.constants.W_OK);
      writable = true;
    } catch {
      writable = false;
    }
  }

  const databases: Record<string, { exists: boolean; sizeBytes?: number }> = {};
  for (const dbName of ['runtime.db', 'bot.db', 'memory.db']) {
    const dbFile = path.join(resolved, dbName);
    if (fs.existsSync(dbFile)) {
      try {
        const stat = fs.statSync(dbFile);
        databases[dbName] = { exists: true, sizeBytes: stat.size };
      } catch {
        databases[dbName] = { exists: true };
      }
    } else {
      databases[dbName] = { exists: false };
    }
  }

  const ok = exists && writable;
  let message = `数据目录正常: ${resolved}`;
  if (!exists) {
    message = `数据目录不存在: ${resolved} (启动时将自动建立)`;
  } else if (!writable) {
    message = `数据目录缺少写入权限: ${resolved}`;
  }

  return {
    ok,
    path: resolved,
    exists,
    writable,
    databases,
    message,
  };
}

export async function checkPort(port: number): Promise<DoctorResult['port']> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        resolve({
          ok: true,
          port,
          inUse: true,
          message: `端口 ${port} 已被占用 (若 pi-bot 已在运行则属正常)`,
        });
      } else {
        resolve({
          ok: false,
          port,
          inUse: false,
          message: `探测端口 ${port} 异常: ${err.message}`,
        });
      }
    });

    server.once('listening', () => {
      server.close(() => {
        resolve({
          ok: true,
          port,
          inUse: false,
          message: `端口 ${port} 空闲可用`,
        });
      });
    });

    server.listen(port, '127.0.0.1');
  });
}

export async function checkDesktop(
  service: DesktopService = new DesktopService(),
): Promise<NonNullable<DoctorResult['desktop']>> {
  try {
    const status = await service.status();
    return {
      ok: status.supported && status.installed,
      platform: status.platform,
      installed: status.installed,
      running: status.running,
      message: status.message,
    };
  } catch (err) {
    return {
      ok: false,
      platform: process.platform === 'linux' ? 'linux' : process.platform === 'darwin' ? 'darwin' : 'unsupported',
      installed: false,
      running: false,
      message: `远程桌面状态探测失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function runDoctor(options?: {
  dataDir?: string;
  port?: number;
  desktopService?: DesktopService;
}): Promise<DoctorResult> {
  const dataDir = options?.dataDir ?? process.env.PI_BOT_DATA ?? path.join(os.homedir(), '.pi-bot');
  const port = options?.port ?? Number(process.env.PI_BOT_PORT ?? 3210);

  const nodeResult = checkNodeVersion();
  const sharpResult = await checkSharp();
  const dataDirResult = checkDataDir(dataDir);
  const portResult = await checkPort(port);
  const desktopResult = await checkDesktop(options?.desktopService ?? new DesktopService({ dataDir }));

  const allOk = nodeResult.ok && sharpResult.ok && (dataDirResult.ok || !dataDirResult.exists) && portResult.ok;

  return {
    allOk,
    node: nodeResult,
    sharp: sharpResult,
    dataDir: dataDirResult,
    port: portResult,
    desktop: desktopResult,
  };
}
