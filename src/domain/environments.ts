import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { PATHS, ensureDir } from '../config.js';
import { readYaml } from '../util/files.js';
import type {
  EnvironmentHostKeyRecord,
  HostKeyFingerprint,
  RemoteEnvironmentConfig,
  SshConfigHost,
} from '../contracts/environments.js';

export type {
  EnvironmentHostKeyRecord,
  HostKeyFingerprint,
  RemoteEnvironmentConfig,
  SshConfigHost,
};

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

  // enabled
  if (c.enabled !== undefined && c.enabled !== null && typeof c.enabled !== 'boolean') {
    throw new Error('机器启用状态 (enabled) 必须是布尔值');
  }

  // readOnly
  if (c.readOnly !== undefined && c.readOnly !== null && typeof c.readOnly !== 'boolean') {
    throw new Error('只读标记 (readOnly) 必须是布尔值');
  }

  // allowFileWrite
  if (c.allowFileWrite !== undefined && c.allowFileWrite !== null && typeof c.allowFileWrite !== 'boolean') {
    throw new Error('允许远程文件写入开关 (allowFileWrite) 必须是布尔值');
  }

  // protectedPaths
  if (c.protectedPaths !== undefined && c.protectedPaths !== null) {
    if (!Array.isArray(c.protectedPaths)) {
      throw new Error('受保护路径 (protectedPaths) 必须是字符串数组');
    }
    for (const p of c.protectedPaths) {
      if (typeof p !== 'string' || !p.trim() || (!path.posix.isAbsolute(p.trim()) && !path.win32.isAbsolute(p.trim()))) {
        throw new Error(`受保护路径必须是绝对路径: ${String(p)}`);
      }
    }
  }
}

/**
 * 把一条 known_hosts 行（`alias type key [comment]`）换算成指纹：
 * `SHA256:` + base64(sha256(公钥二进制)) 去掉尾部 `=` 填充，与 `ssh-keygen -lf` 一致。
 */
function fingerprintOfKnownHostsLine(line: string): HostKeyFingerprint | undefined {
  const [alias, type, key] = line.trim().split(/\s+/);
  if (!alias || !type || !key) return undefined;
  // `Buffer.from(x, 'base64')` 对非法字符不抛错（只跳字节），所以只需要判空。
  const blob = Buffer.from(key, 'base64');
  if (blob.length === 0) return undefined;
  const digest = crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
  const bits = keyBits(type);
  return { algorithm: algorithmOfKeyType(type), fingerprint: `SHA256:${digest}`, ...(bits ? { bits } : {}) };
}

/** known_hosts 行的密钥类型 -> 指纹展示用的算法名（与 `ssh-keygen -lf` 的括号内容对齐）。 */
function algorithmOfKeyType(type: string): string {
  const t = type.toLowerCase();
  if (t === 'ssh-ed25519') return 'ED25519';
  if (t === 'sk-ssh-ed25519@openssh.com') return 'ED25519-SK';
  if (t === 'ssh-rsa' || t === 'rsa-sha2-256' || t === 'rsa-sha2-512') return 'RSA';
  if (t.startsWith('ecdsa-sha2-')) return 'ECDSA';
  if (t.startsWith('sk-ecdsa-sha2-')) return 'ECDSA-SK';
  if (t === 'ssh-dss') return 'DSA';
  return t.toUpperCase();
}

/** 只有长度固定的算法才填 bits；RSA 的位数要从 ASN.1 里读，不在这里造。 */
function keyBits(type: string): number | undefined {
  const t = type.toLowerCase();
  if (t === 'ssh-ed25519' || t === 'sk-ssh-ed25519@openssh.com') return 256;
  const match = t.match(/^(?:sk-)?ecdsa-sha2-nistp(\d+)$/);
  return match ? Number(match[1]) : undefined;
}

/**
 * 从 `scanHostKey` 返回的 known_hosts 行算出指纹（不发起任何连接）。
 * 解析不出的行跳过——空数组表示「一条都没解析出来」，由调用方决定怎么报错。
 */
export function hostKeyFingerprintsFromLines(lines: readonly string[]): HostKeyFingerprint[] {
  const result: HostKeyFingerprint[] = [];
  for (const line of lines) {
    const parsed = fingerprintOfKnownHostsLine(line);
    if (parsed) result.push(parsed);
  }
  return result;
}

/**
 * 解析 `ssh-keygen -lf` 的输出行（`256 SHA256:xxx comment (ED25519)`），
 * 归一成与 `hostKeyFingerprintsFromLines` 相同的形状，便于 UI 只认一种数据。
 */
export function parseHostKeyFingerprints(keygenOutput: readonly string[]): HostKeyFingerprint[] {
  const result: HostKeyFingerprint[] = [];
  for (const raw of keygenOutput) {
    const tokens = raw.trim().split(/\s+/).filter(Boolean);
    const fingerprint = tokens.find((token) => token.startsWith('SHA256:') || token.startsWith('MD5:'));
    if (!fingerprint) continue;
    const bitsToken = tokens[0];
    const algorithmToken = /^\((.+)\)$/.exec(tokens[tokens.length - 1] ?? '');
    const bits = /^\d+$/.test(bitsToken) ? Number(bitsToken) : undefined;
    const algorithm = algorithmToken ? algorithmToken[1] : undefined;
    result.push({
      algorithm: algorithm ?? 'UNKNOWN',
      fingerprint,
      ...(bits === undefined ? {} : { bits }),
    });
  }
  return result;
}

/**
 * 记录「人工核对并接受」的指纹与时间（D138）。只写审计字段，不碰 known_hosts。
 * 环境不在 `environments.yaml` 里时返回 `undefined`（调用方传入的是临时环境，例如测试）。
 */
export function recordEnvironmentHostKey(
  id: string,
  fingerprints: readonly HostKeyFingerprint[],
  acceptedAt: string = new Date().toISOString(),
): EnvironmentHostKeyRecord | undefined {
  const all = loadEnvironments();
  const existing = all[id];
  if (!existing) return undefined;
  const record: EnvironmentHostKeyRecord = { fingerprints: [...fingerprints], acceptedAt };
  saveEnvironments({ ...all, [id]: { ...existing, hostKey: record } });
  return record;
}

/** 校验并归一 `hostKey` 字段；形状不对就丢弃（老数据/手改 YAML 不该让整台机器消失）。 */
function normalizeHostKey(raw: unknown): EnvironmentHostKeyRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const item = raw as Record<string, unknown>;
  const acceptedAt = typeof item.acceptedAt === 'string' ? item.acceptedAt : '';
  if (!acceptedAt) return undefined;
  const fingerprints: HostKeyFingerprint[] = [];
  if (Array.isArray(item.fingerprints)) {
    for (const entry of item.fingerprints) {
      if (!entry || typeof entry !== 'object') continue;
      const fp = entry as Record<string, unknown>;
      if (typeof fp.fingerprint !== 'string' || !fp.fingerprint) continue;
      const algorithm = typeof fp.algorithm === 'string' && fp.algorithm ? fp.algorithm : 'UNKNOWN';
      const bits = typeof fp.bits === 'number' && Number.isInteger(fp.bits) ? fp.bits : undefined;
      fingerprints.push({ algorithm, fingerprint: fp.fingerprint, ...(bits === undefined ? {} : { bits }) });
    }
  }
  return { fingerprints, acceptedAt };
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

function normalizeProtectedPaths(raw: readonly string[] | undefined): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = [...new Set(raw.map((p) => p.trim()).filter(Boolean))];
  return cleaned.length > 0 ? cleaned : undefined;
}

function normalizeEnvironment(item: unknown): RemoteEnvironmentConfig {
  validateEnvironmentConfig(item);
  const hostKey = normalizeHostKey(item.hostKey);
  const protectedPaths = normalizeProtectedPaths(item.protectedPaths);
  return {
    id: item.id,
    name: item.name.trim(),
    description: typeof item.description === 'string' ? item.description : '',
    host: item.host.trim(),
    port: item.port ?? 22,
    user: item.user.trim(),
    cwd: item.cwd,
    identityFile: item.identityFile ? String(item.identityFile) : undefined,
    enabled: item.enabled !== false,
    ...(item.readOnly === true ? { readOnly: true } : {}),
    ...(item.allowFileWrite === false ? { allowFileWrite: false } : {}),
    ...(protectedPaths ? { protectedPaths } : {}),
    ...(hostKey ? { hostKey } : {}),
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
  return Object.hasOwn(all, id) ? all[id] : undefined;
}

function formatMachineCandidates(envs: Record<string, RemoteEnvironmentConfig>): {
  candidateList: string;
  first: string;
} {
  const candidates = Object.keys(envs);
  return {
    candidateList: candidates.length > 0 ? candidates.join(', ') : '（暂无已配置的远程机器）',
    first: candidates[0] ?? 'dev-vps',
  };
}

function looksLikeShellCommand(value: string): boolean {
  return /[\s/\\;\n|]|&&/.test(value);
}

export function resolveRemoteEnvironment(machine: string): RemoteEnvironmentConfig {
  const envs = loadEnvironments();
  if (!machine || !machine.trim()) {
    const { candidateList, first } = formatMachineCandidates(envs);
    throw new Error(
      `参数错误：machine 不能为空，请指定远程机器 ID。当前可用机器：${candidateList}（示例：remote_bash(machine="${first}", command="...")）。`,
    );
  }
  const env = Object.hasOwn(envs, machine) ? envs[machine] : undefined;
  if (!env) {
    const { candidateList, first } = formatMachineCandidates(envs);
    if (looksLikeShellCommand(machine)) {
      const normalized = machine.trim().replace(/\s+/g, ' ');
      const preview = normalized.length > 60 ? `${normalized.slice(0, 57)}...` : normalized;
      throw new Error(
        `参数错误：machine="${preview}" 看起来像 Shell 命令，而不是远程机器 ID。请把机器 ID 填在 machine，命令填在 command。当前可用机器：${candidateList}（示例：remote_bash(machine="${first}", command="...")）。`,
      );
    }
    throw new Error(`未找到远程机器环境 "${machine}"。当前已配置的可用候选机器：${candidateList}`);
  }
  if (env.enabled === false) {
    throw new Error(`远程机器环境 "${machine}" 已停用`);
  }
  return env;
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
    enabled: config.enabled !== false,
    ...(config.readOnly === true ? { readOnly: true } : {}),
    ...(config.allowFileWrite === false ? { allowFileWrite: false } : {}),
    ...(normalizeProtectedPaths(config.protectedPaths) ? { protectedPaths: normalizeProtectedPaths(config.protectedPaths) } : {}),
    // 指纹记录只由 `recordEnvironmentHostKey` 写：保存机器配置（PUT）不能把别人的核对结果改成“已核对”。
    ...(all[config.id]?.hostKey ? { hostKey: all[config.id].hostKey } : {}),
  };
  all[normalized.id] = normalized;
  saveEnvironments(all);
  return normalized;
}

export function deleteEnvironment(id: string): boolean {
  const all = loadEnvironments();
  if (!Object.hasOwn(all, id)) {
    return false;
  }
  delete all[id];
  saveEnvironments(all);
  return true;
}

/**
 * 探测本机 ~/.ssh 目录中的默认私钥文件。
 * 按优先级探测：id_ed25519 -> id_rsa -> id_ecdsa。
 * 若找到存在且为普通文件，返回 '~/.ssh/<keyName>'，否则返回 undefined。
 */
export function detectDefaultIdentityFile(customSshDir?: string): string | undefined {
  const sshDir = customSshDir || path.join(os.homedir(), '.ssh');
  const candidates = ['id_ed25519', 'id_rsa', 'id_ecdsa'];
  for (const name of candidates) {
    const filePath = path.join(sshDir, name);
    try {
      if (fs.existsSync(filePath)) {
        const stat = fs.statSync(filePath);
        if (stat.isFile()) {
          return `~/.ssh/${name}`;
        }
      }
    } catch {
      // 忽略文件读取与权限异常
    }
  }
  return undefined;
}

/**
 * 解析本机 ~/.ssh/config 配置文件。
 * 忽略包含通配符的块（Host * 或包含 ? / *）。
 * 提取 HostName（无则回退 alias）、User（无则回退 root）、Port（默认 22）、IdentityFile（提取首条，保留 ~ 路径）。
 * 文件不存在或读取受限时安全返回 []。
 */
export function parseLocalSshConfig(customConfigPath?: string): SshConfigHost[] {
  const configPath = customConfigPath || path.join(os.homedir(), '.ssh', 'config');
  let content = '';
  try {
    if (!fs.existsSync(configPath)) {
      return [];
    }
    content = fs.readFileSync(configPath, 'utf-8');
  } catch {
    return [];
  }

  const lines = content.split(/\r?\n/);
  const results: SshConfigHost[] = [];

  interface CurrentHostBlock {
    aliases: string[];
    hostName?: string;
    port?: number;
    user?: string;
    identityFile?: string;
  }

  let current: CurrentHostBlock | null = null;

  const flush = () => {
    if (!current || current.aliases.length === 0) return;
    for (const alias of current.aliases) {
      results.push({
        alias,
        host: current.hostName || alias,
        port:
          current.port !== undefined && Number.isInteger(current.port) && current.port >= 1 && current.port <= 65535
            ? current.port
            : 22,
        user: current.user || 'root',
        ...(current.identityFile ? { identityFile: current.identityFile } : {}),
      });
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // 分隔 key 和 value：支持空格、Tab 或等号
    const match = trimmed.match(/^([^\s=]+)[\s=]+(.*)$/);
    if (!match) continue;

    const key = match[1].trim().toLowerCase();
    let val = match[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).trim();
    }

    if (key === 'host') {
      flush();
      const rawAliases = val.split(/\s+/).filter(Boolean);
      const validAliases = rawAliases.filter((a) => !a.includes('*') && !a.includes('?'));
      if (validAliases.length > 0) {
        current = { aliases: validAliases };
      } else {
        current = null;
      }
    } else if (key === 'match') {
      flush();
      current = null;
    } else if (current) {
      if (key === 'hostname') {
        if (!current.hostName) current.hostName = val;
      } else if (key === 'user') {
        if (!current.user) current.user = val;
      } else if (key === 'port') {
        if (current.port === undefined) {
          const parsed = parseInt(val, 10);
          if (!isNaN(parsed)) current.port = parsed;
        }
      } else if (key === 'identityfile') {
        if (!current.identityFile) {
          current.identityFile = val;
        }
      }
    }
  }

  flush();
  return results;
}

export function sanitizeSshError(err: unknown): { message: string; stderr?: string } {
  const rawMsg = err instanceof Error ? err.message : String(err);
  const rawStderr =
    err && typeof err === 'object' && 'stderr' in err && typeof (err as { stderr: unknown }).stderr === 'string'
      ? (err as { stderr: string }).stderr
      : '';

  const clean = (text: string) => {
    return text
      // 将绝对路径（如 /Users/xxx, /home/xxx, /var/folders/xxx 等）脱敏为安全占位符
      .replace(/(?:\/[a-zA-Z0-9._-]+){2,}/g, (p) => {
        if (p.includes('known_hosts')) return '<known_hosts>';
        if (p.includes('id_') || p.includes('.ssh') || p.includes('key')) return '<identity-file>';
        return '<path>';
      })
      // Windows 盘符路径脱敏
      .replace(/[a-zA-Z]:\\[^\s]+/g, '<path>')
      .trim();
  };

  const combined = `${rawMsg} ${rawStderr}`;
  let userFriendly = '';

  if (/Permission denied/i.test(combined)) {
    userFriendly = 'SSH 认证失败：公钥凭据未被远端接受 (Permission denied)';
  } else if (/Connection refused/i.test(combined)) {
    userFriendly = 'SSH 连接被拒绝：目标端口未开放或服务未运行 (Connection refused)';
  } else if (/Could not resolve hostname/i.test(combined)) {
    userFriendly = '无法解析远程主机名或网络不可达 (Could not resolve hostname)';
  } else if (/timed out|did not finish within/i.test(combined)) {
    userFriendly = 'SSH 连接超时：网络不通或防火墙阻断 (Connection timed out)';
  } else if (/No route to host/i.test(combined)) {
    userFriendly = '网络不可达 (No route to host)';
  } else {
    userFriendly = clean(rawMsg) || 'SSH 连接执行失败';
  }

  const cleanedStderr = rawStderr ? clean(rawStderr) : undefined;
  return { message: userFriendly, stderr: cleanedStderr };
}
