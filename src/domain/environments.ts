import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { PATHS, ensureDir } from '../config.js';
import { readYaml } from '../util/files.js';

export interface RemoteEnvironmentConfig {
  id: string;
  name: string;
  description: string;
  host: string;
  port: number;
  user: string;
  identityFile?: string;
  cwd: string;
}

export const ID_REGEX = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function expandHome(filePath: string): string {
  if (filePath.startsWith('~/')) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

export function validateEnvironmentConfig(config: unknown): asserts config is RemoteEnvironmentConfig {
  if (!config || typeof config !== 'object') {
    throw new Error('配置必须是一个对象');
  }

  const c = config as Record<string, unknown>;

  // id
  if (typeof c.id !== 'string' || !ID_REGEX.test(c.id)) {
    throw new Error('环境 ID 格式不合法，仅支持小写字母、数字和连字符，且以字母或数字开头，长度 1-63 位');
  }

  // name
  if (typeof c.name !== 'string' || !c.name.trim()) {
    throw new Error('环境名称 (name) 不能为空');
  }

  // host
  if (typeof c.host !== 'string' || !c.host.trim()) {
    throw new Error('主机地址 (host) 不能为空');
  }

  // port
  const port = c.port ?? 22;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('端口号 (port) 必须是 1 到 65535 之间的整数');
  }

  // user
  if (typeof c.user !== 'string' || !c.user.trim()) {
    throw new Error('用户名 (user) 不能为空');
  }

  // cwd
  if (typeof c.cwd !== 'string' || !c.cwd.trim() || (!path.posix.isAbsolute(c.cwd) && !path.win32.isAbsolute(c.cwd))) {
    throw new Error('工作目录 (cwd) 必须是绝对路径');
  }

  // identityFile
  if (c.identityFile !== undefined && c.identityFile !== null && c.identityFile !== '') {
    if (typeof c.identityFile !== 'string') {
      throw new Error('私钥文件路径格式不正确');
    }
    const expanded = expandHome(c.identityFile);
    if (!path.posix.isAbsolute(expanded) && !path.win32.isAbsolute(expanded)) {
      throw new Error(`私钥文件路径必须是绝对路径: ${c.identityFile}`);
    }
    if (!fs.existsSync(expanded)) {
      throw new Error(`私钥文件不存在: ${c.identityFile}`);
    }
    try {
      const stat = fs.statSync(expanded);
      if (!stat.isFile()) {
        throw new Error(`私钥文件不是普通文件: ${c.identityFile}`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('不是普通文件')) throw err;
      throw new Error(`无法访问私钥文件: ${c.identityFile}`);
    }
  }

  // description
  if (c.description !== undefined && c.description !== null && typeof c.description !== 'string') {
    throw new Error('环境描述 (description) 必须是字符串');
  }
}

export function loadEnvironments(): Record<string, RemoteEnvironmentConfig> {
  const filePath = PATHS.environments;
  const raw = readYaml<unknown>(filePath, {});
  const result: Record<string, RemoteEnvironmentConfig> = {};

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === 'object' && 'id' in item) {
        try {
          const normalized = normalizeEnvironment(item);
          result[normalized.id] = normalized;
        } catch {
          // 忽略格式损坏的单个条目，保证系统健壮性
        }
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (value && typeof value === 'object') {
        try {
          const item = { ...value, id: (value as Record<string, unknown>).id || key };
          const normalized = normalizeEnvironment(item);
          result[normalized.id] = normalized;
        } catch {
          // ignore
        }
      }
    }
  }

  return result;
}

function normalizeEnvironment(item: unknown): RemoteEnvironmentConfig {
  validateEnvironmentConfig(item);
  return {
    id: item.id,
    name: item.name.trim(),
    description: typeof item.description === 'string' ? item.description : '',
    host: item.host.trim(),
    port: item.port ?? 22,
    user: item.user.trim(),
    cwd: item.cwd,
    identityFile: item.identityFile ? String(item.identityFile) : undefined,
  };
}

export function saveEnvironments(environments: Record<string, RemoteEnvironmentConfig>): void {
  const filePath = PATHS.environments;
  ensureDir(path.dirname(filePath));
  const yamlContent = stringifyYaml(environments);
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, yamlContent, { encoding: 'utf-8', mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // ignore
  }
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore
  }
}

export function listEnvironments(): RemoteEnvironmentConfig[] {
  return Object.values(loadEnvironments());
}

export function getEnvironment(id: string): RemoteEnvironmentConfig | undefined {
  const all = loadEnvironments();
  return all[id];
}

export function upsertEnvironment(config: RemoteEnvironmentConfig): RemoteEnvironmentConfig {
  validateEnvironmentConfig(config);
  const all = loadEnvironments();
  const normalized: RemoteEnvironmentConfig = {
    id: config.id,
    name: config.name.trim(),
    description: typeof config.description === 'string' ? config.description : '',
    host: config.host.trim(),
    port: config.port ?? 22,
    user: config.user.trim(),
    cwd: config.cwd,
    identityFile: config.identityFile ? String(config.identityFile) : undefined,
  };
  all[normalized.id] = normalized;
  saveEnvironments(all);
  return normalized;
}

export function deleteEnvironment(id: string): boolean {
  const all = loadEnvironments();
  if (!all[id]) {
    return false;
  }
  delete all[id];
  saveEnvironments(all);
  return true;
}
