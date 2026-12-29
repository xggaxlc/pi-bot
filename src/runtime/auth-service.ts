import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config.js';
import { createLogger } from '../log.js';
import { BrowserSessions, defaultBrowserSessions } from './browser-sessions.js';

const log = createLogger('auth');

export const AUTH_COOKIE_NAME = 'pibot_session';
/** 默认登录有效期：365 天（秒）。配合滑动续期，常用设备只需登录一次。 */
export const AUTH_MAX_AGE_SEC = 365 * 24 * 60 * 60;
/** 滑动续期阈值：Cookie 签发满 24 小时后，下一次访问自动续期回 365 天。 */
export const AUTH_RENEW_AFTER_SEC = 24 * 60 * 60;
/** 登录失败限流窗口：60 秒内最多允许 10 次错误尝试。 */
export const AUTH_RATE_LIMIT_WINDOW_MS = 60_000;
export const AUTH_RATE_LIMIT_MAX_FAILURES = 10;

export const AUTH_EXEMPT_API_PATHS: ReadonlySet<string> = new Set([
  '/api/auth/status',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/browser-pair',
]);

/** External webhook / OAuth callback ingress for Cordis kernel plugins (plugin owns signature verification). */
export const PLUGIN_WEBHOOK_PATH = /^\/api\/webhooks\/p\/[a-z][a-z0-9-]{1,47}(?:\/.*)?$/;

export interface AuthOptions {
  /** Persistent server-side browser session registry (injectable for isolated tests). */
  sessions?: BrowserSessions;
  /** 显式注入密码（或读取函数）；不传则默认读 `process.env.PI_BOT_PASSWORD` 或 `<PI_BOT_DATA>/auth.password`。 */
  password?: string | (() => string | undefined);
  /** 显式注入实例签名密钥；不传则持久化在 `${PATHS.secrets}/.auth-secret`（0600）。 */
  secret?: string | (() => string);
  /** 当前时间戳（毫秒），供测试注入以验证过期与滑动续期。 */
  now?: () => number;
  /** Cookie 有效期（秒），默认 365 天。 */
  maxAgeSec?: number;
  /** 滑动续期阈值（秒），默认 24 小时。 */
  renewAfterSec?: number;
  /** 登录失败限流窗口（毫秒），默认 60 秒。 */
  rateLimitWindowMs?: number;
  /** 窗口内允许的最大连续失败次数，默认 10 次。 */
  rateLimitMaxFailures?: number;
  /** Optional shared rate limiter instance (e.g. shared across HTTP auth routes, `authGuard`, `/health`, and WS upgrades). */
  rateLimiter?: LoginRateLimiter;
  /**
   * 浏览器扩展「登录换令牌」的签发钩子：按扩展 instanceId 复用/新建资产并返回新 token。
   * `label` 是弹窗里的浏览器名称，`baseLabel` 是扩展本地记录的上次同步名（三态改名用）。
   * 不注入时 `/api/auth/browser-pair` 返回 503（生产由 server.ts 注入中继实现）。
   */
  browserPair?: (
    instanceId: string,
    label?: string,
    baseLabel?: string,
  ) => { assetId: string; token: string; label: string };
}

// ---------------------------------------------------------------- 凭据存储（明文兼容 + scrypt 哈希）
//
// 访问密码只有一个「凭据字符串」：要么是旧版明文密码，要么是 `scrypt$1$N$r$p$<salt>$<hash>`。
// 它是**整条鉴权链的根**：Cookie 的 HMAC 签名密钥由它派生，所以改密码 = 所有旧 Cookie 自然失效，
// 不需要额外轮换 `.auth-secret`（那样会把与密码无关的设备也踢下线）。

/** 访问密码文件（`<PI_BOT_DATA>/auth.password`）：首行是明文（旧版）或 scrypt 哈希。 */
export const AUTH_PASSWORD_FILE_NAME = 'auth.password';
/** 部署方管理的访问密码环境变量；优先级高于密码文件，且只读（改不了）。 */
export const AUTH_PASSWORD_ENV_VAR = 'PI_BOT_PASSWORD';
/** 新密码长度下限 / 上限（按码点计，中文一个字算 1）。 */
export const AUTH_PASSWORD_MIN_LENGTH = 8;
export const AUTH_PASSWORD_MAX_LENGTH = 200;
/** scrypt 参数：N = 2^15 = 32768、r = 8、p = 1、16 字节随机盐、32 字节派生 key。 */
export const AUTH_SCRYPT_PARAMS = { N: 32768, r: 8, p: 1, keyLen: 32, saltBytes: 16 } as const;
export const AUTH_SCRYPT_PREFIX = 'scrypt$';
export const AUTH_SCRYPT_VERSION = '1';

/**
 * 只接受**确实由我们写出来过**的 scrypt 参数组合。
 *
 * 哈希串里的 N/r/p 是外部输入（密码文件 / 环境变量），照着算等于把 CPU 与内存交给文件作者：
 * 单看每个值都「不大」的组合（例如 `N=2^20, r=32, p=16` 一次校验就要上百秒、几 GB 内存，
 * `N=2^20, r=8, p=1` 也要约 3 秒）而 `/api/auth/login` 匿名可触发，能直接钉死单线程服务。
 * 所以校验只认已知集合，其它组合**立即 false**。
 *
 * 将来调参：新参数组合在这里登记，旧组合保留——否则已存在的密码会突然登不进。
 */
const ACCEPTED_SCRYPT_PARAMS: ReadonlySet<string> = new Set([
  `${AUTH_SCRYPT_PARAMS.N}:${AUTH_SCRYPT_PARAMS.r}:${AUTH_SCRYPT_PARAMS.p}`,
]);

/** `N:r:p` 是不是已知可接受的 scrypt 参数（纯查表，不耗 CPU）。 */
export function isAcceptedScryptParams(N: number, r: number, p: number): boolean {
  return ACCEPTED_SCRYPT_PARAMS.has(`${N}:${r}:${p}`);
}

/** Node 默认 `maxmem` 是 32 MiB，N=32768 / r=8 需要约 32 MiB 往上，留一倍余量。 */
function scryptMaxmem(params: { N: number; r: number }): number {
  return Math.max(32 * 1024 * 1024, 128 * params.N * params.r * 2);
}

/** 凭据字符串是不是 scrypt 哈希（否则按旧版明文处理）。 */
export function isHashedCredential(value: string | undefined): boolean {
  return typeof value === 'string' && value.startsWith(AUTH_SCRYPT_PREFIX);
}

/**
 * 把明文密码哈希成 `scrypt$1$32768$8$1$<salt base64url>$<hash base64url>`。
 *
 * N/r/p 写进哈希串本身：将来调参（比如升到 N=2^16）不影响已有密码的校验，也不需要迁移。
 */
export function hashPassword(password: string, params = AUTH_SCRYPT_PARAMS): string {
  const salt = crypto.randomBytes(params.saltBytes);
  const derived = crypto.scryptSync(password, salt, params.keyLen, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: scryptMaxmem(params),
  });
  return `${AUTH_SCRYPT_PREFIX}${AUTH_SCRYPT_VERSION}$${params.N}$${params.r}$${params.p}`
    + `$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

/**
 * 按哈希串里自带的参数校验密码。格式损坏、参数越界、盐/摘要长度不符一律返回 `false`（不抛、不泄露细节）。
 * 参数上限是防「被改坏的哈希把 CPU 吃光」：超过就拒绝校验而不是照着算。
 */
export function verifyHashedPassword(input: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 7 || parts[0] !== 'scrypt' || parts[1] !== AUTH_SCRYPT_VERSION) return false;
  const N = Number(parts[2]);
  const r = Number(parts[3]);
  const p = Number(parts[4]);
  if (![N, r, p].every((value) => Number.isSafeInteger(value) && value > 0)) return false;
  // 参数来自文件内容：只认已知组合，其它一律不照着算（见 ACCEPTED_SCRYPT_PARAMS）。
  if (!isAcceptedScryptParams(N, r, p)) return false;
  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(parts[5]!, 'base64url');
    expected = Buffer.from(parts[6]!, 'base64url');
  } catch {
    return false;
  }
  if (salt.length < 8 || salt.length > 64 || expected.length < 16 || expected.length > 64) return false;
  // base64url 往返一致才认：避免带杂质的串解出「长度刚好对」的摘要。
  if (salt.toString('base64url') !== parts[5] || expected.toString('base64url') !== parts[6]) return false;
  let actual: Buffer;
  try {
    actual = crypto.scryptSync(input, salt, expected.length, { N, r, p, maxmem: scryptMaxmem({ N, r }) });
  } catch {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/** 统一校验入口：哈希走 scrypt，旧明文走恒定时间比较。登录 / Bearer / 改密码的「当前密码」都走这里。 */
export function verifyCredential(input: string, stored: string | undefined): boolean {
  if (typeof input !== 'string' || typeof stored !== 'string' || !stored) return false;
  if (isHashedCredential(stored)) return verifyHashedPassword(input, stored);
  return verifyPassword(input, stored);
}

export type PasswordSource = 'none' | 'env' | 'file';

export interface PasswordSourceInfo {
  source: PasswordSource;
  /** 当前凭据字符串：明文或 scrypt 哈希；`source === 'none'` 时缺省。 */
  credential?: string;
  hashed: boolean;
}

export type NewPasswordValidation =
  | { ok: true; value: string }
  | { ok: false; code: string; message: string };

/**
 * 新密码规则：8–200 个字符、不含 `\r` / `\n` / NUL、首尾不能有空白、不得以保留前缀 `scrypt$` 开头。
 *
 * 为什么要管首尾空白：登录接口和密码文件读取都会 `trim()`（历史行为，改不动），所以带首尾空白的密码
 * 存进去就永远登不上；这里直接拒绝，而不是悄悄裁掉用户输入的字符。
 *
 * 为什么要禁 `scrypt$` 前缀：凭据文件里以这个前缀开头的值会被当成哈希来解释，写成密码就等于
 * 下次一定登不进（而且被误认为「哈希损坏」后原因很难看出来）；旧明文若恰好以它开头，本来就登不了，
 * README 安全段已注明。
 */
export function validateNewPassword(raw: unknown): NewPasswordValidation {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ok: false, code: 'password_required', message: '请输入新密码' };
  }
  if (/[\r\n\0]/.test(raw)) {
    return { ok: false, code: 'password_invalid_chars', message: '密码不能包含换行符或空字符' };
  }
  if (raw !== raw.trim()) {
    return { ok: false, code: 'password_whitespace', message: '密码首尾不能包含空格等空白字符' };
  }
  if (raw.startsWith(AUTH_SCRYPT_PREFIX)) {
    return {
      ok: false,
      code: 'password_reserved_prefix',
      message: `密码不能以 ${AUTH_SCRYPT_PREFIX} 开头（这个前缀留给凭据哈希）`,
    };
  }
  const length = Array.from(raw).length;
  if (length < AUTH_PASSWORD_MIN_LENGTH) {
    return { ok: false, code: 'password_too_short', message: `新密码至少 ${AUTH_PASSWORD_MIN_LENGTH} 个字符` };
  }
  if (length > AUTH_PASSWORD_MAX_LENGTH) {
    return { ok: false, code: 'password_too_long', message: `新密码最多 ${AUTH_PASSWORD_MAX_LENGTH} 个字符` };
  }
  return { ok: true, value: raw };
}

const passwordFileCache = new Map<string, { key: string; value: string | undefined }>();

/** `<dataDir>/auth.password`：密码文件路径（测试可传隔离数据目录）。 */
export function authPasswordFile(dataDir: string = PATHS.data): string {
  return path.join(dataDir, AUTH_PASSWORD_FILE_NAME);
}

/**
 * 读密码文件首行。符号链接 / 非普通文件 / 空行一律当成「未配置」。
 * 缓存键带上 ino/mtime/ctime/size，改完密码（写文件）后下一次读就是新值；写文件时还会主动清缓存。
 */
export function readPasswordFile(dataDir: string = PATHS.data): string | undefined {
  const passwordFile = authPasswordFile(dataDir);
  try {
    const stat = fs.lstatSync(passwordFile);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      passwordFileCache.delete(passwordFile);
      return undefined;
    }
    const key = `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
    const cached = passwordFileCache.get(passwordFile);
    if (cached && cached.key === key) {
      return cached.value;
    }
    const line = fs.readFileSync(passwordFile, 'utf8').split(/\r?\n/)[0]?.trim();
    const value = line ? line : undefined;
    passwordFileCache.set(passwordFile, { key, value });
    return value;
  } catch {
    passwordFileCache.delete(passwordFile);
    // Ignore file read errors and treat as unset
  }
  return undefined;
}

function trimOrUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * 当前凭据来自哪里：未配置 / 环境变量（只读） / 密码文件（可改）。
 *
 * 显式注入的 `override`（生产不用，测试与 CLI 用）一律当成『文件来源』：可改、可设，只是不落到 `PATHS.data`。
 */
export function resolvePasswordSource(
  override?: string | (() => string | undefined),
  dataDir: string = PATHS.data,
): PasswordSourceInfo {
  if (override !== undefined) {
    const credential = trimOrUndefined(typeof override === 'function' ? override() : override);
    return credential
      ? { source: 'file', credential, hashed: isHashedCredential(credential) }
      : { source: 'none', hashed: false };
  }
  const fromEnv = trimOrUndefined(process.env[AUTH_PASSWORD_ENV_VAR]);
  if (fromEnv) return { source: 'env', credential: fromEnv, hashed: isHashedCredential(fromEnv) };
  const fromFile = readPasswordFile(dataDir);
  if (fromFile) return { source: 'file', credential: fromFile, hashed: isHashedCredential(fromFile) };
  return { source: 'none', hashed: false };
}

/** 读取当前配置的访问密码（凭据字符串）；未配置或为空白时返回 `undefined`（即不启用密码鉴权）。 */
export function resolveConfiguredPassword(override?: string | (() => string | undefined)): string | undefined {
  return resolvePasswordSource(override).credential;
}

/**
 * 原子写入凭据：同目录临时文件（`wx` + 0600）→ `rename`。
 *
 * 三个硬性边界：符号链接与非常规文件一律拒绝（防把密码写到别处）、目录保持 0700、写完清掉读取缓存。
 */
export function writePasswordCredential(credential: string, dataDir: string = PATHS.data): void {
  const target = authPasswordFile(dataDir);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dataDir, 0o700);
  } catch {
    // 非 POSIX（或目录属主不是自己）时不强求
  }
  let existing: fs.Stats | undefined;
  try {
    existing = fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`${target} 不是普通文件（符号链接或目录），拒绝写入`);
  }
  const tmp = path.join(dataDir, `.${AUTH_PASSWORD_FILE_NAME}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  // `writeFileSync` 的 `mode` 已经给了 0600；chmod 只是兜底（例如 umask 异常的文件系统），
  // **失败不能把一次已经写成功的改密报成 500** —— 与 `.auth-secret` 的处理保持一致。
  fs.writeFileSync(tmp, `${credential}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch (error) {
    log.warn('临时密码文件 chmod 0600 失败（新文件本来就是 0600，继续）', error);
  }
  try {
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 清理失败不影响主错误
    }
    throw error;
  }
  try {
    fs.chmodSync(target, 0o600);
  } catch (error) {
    log.warn('auth.password chmod 0600 失败，需人工收紧权限', error);
  }
  passwordFileCache.delete(target);
}

/** 设置 / 修改密码：哈希后写进 `<dataDir>/auth.password`（0600）。返回写入的哈希串（不记日志）。 */
export function writePasswordHash(password: string, dataDir: string = PATHS.data): string {
  const hashed = hashPassword(password);
  writePasswordCredential(hashed, dataDir);
  return hashed;
}

export function isAuthEnabled(override?: string | (() => string | undefined)): boolean {
  return resolveConfiguredPassword(override) !== undefined;
}

const instanceSecretByDir = new Map<string, string>();

/**
 * 读取或生成持久化的实例级签名盐（`${PATHS.secrets}/.auth-secret`，0600）。
 *
 * 为什么持久化在 `PATHS.secrets`：
 * 1. 服务重启或 `pi-bot update` 升级后密钥不变，已登录的手机 PWA 与桌面浏览器不会掉线；
 * 2. `PATHS.secrets` 目录权限为 `0700`，且被 `approvals.ts` 永久禁止任何 Bot 文件工具访问（含 `open` 预设）；
 * 3. 以 `.` 开头、非 `.json` 后缀，`secrets.ts` 扫描 Bot 凭据库时天然跳过。
 */
export function resolveInstanceSecret(override?: string | (() => string)): string {
  if (typeof override === 'function') return override();
  if (typeof override === 'string' && override) return override;

  const secretsDir = path.resolve(PATHS.secrets);
  const cached = instanceSecretByDir.get(secretsDir);
  if (cached) return cached;

  const secretFile = path.join(secretsDir, '.auth-secret');
  try {
    if (fs.existsSync(secretFile)) {
      const stat = fs.lstatSync(secretFile);
      if (stat.isFile() && !stat.isSymbolicLink()) {
        const existing = fs.readFileSync(secretFile, 'utf8').trim();
        if (existing.length >= 32) {
          if ((stat.mode & 0o777) !== 0o600) {
            try {
              fs.chmodSync(secretFile, 0o600);
            } catch {
              // ignore chmod error
            }
          }
          instanceSecretByDir.set(secretsDir, existing);
          return existing;
        }
      }
    }
    fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(secretsDir, 0o700);
    const generated = crypto.randomBytes(32).toString('hex');
    const tmpFile = path.join(secretsDir, `.auth-secret.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    fs.writeFileSync(tmpFile, `${generated}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmpFile, 0o600);
    fs.renameSync(tmpFile, secretFile);
    fs.chmodSync(secretFile, 0o600);
    instanceSecretByDir.set(secretsDir, generated);
    return generated;
  } catch (err) {
    log.warn('无法持久化 .auth-secret，回退至进程内存密钥', err);
    const fallback = crypto.randomBytes(32).toString('hex');
    instanceSecretByDir.set(secretsDir, fallback);
    return fallback;
  }
}

let cachedDerivedKey: { password: string; secret: string; key: Buffer } | undefined;

/**
 * 由「当前密码 + 实例持久化密钥」共同派生 HMAC 签名密钥：
 * - 实例重启/升级不改密码 → 派生出的 key 完全一致，所有已登录设备继续有效；
 * - 用户修改 `PI_BOT_PASSWORD` → 派生出的 key 立即变化，所有旧 Cookie 自动失效。
 */
function deriveSigningKey(password: string, secret: string): Buffer {
  if (cachedDerivedKey && cachedDerivedKey.password === password && cachedDerivedKey.secret === secret) {
    return cachedDerivedKey.key;
  }
  const key = crypto.scryptSync(password, `pi-bot-auth-v1:${secret}`, 32);
  cachedDerivedKey = { password, secret, key };
  return key;
}

/** 旧版明文密码的恒定时间比对（先 SHA-256 摘要再 `timingSafeEqual`，不泄露长度与字符位置）。新版密码走 `verifyCredential`。 */
export function verifyPassword(input: string, expected: string): boolean {
  if (typeof input !== 'string' || typeof expected !== 'string' || !expected) return false;
  const digestInput = crypto.createHash('sha256').update(input, 'utf8').digest();
  const digestExpected = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(digestInput, digestExpected);
}

export function createSessionToken(params: {
  password: string;
  secret: string;
  nowMs?: number;
  maxAgeSec?: number;
  /** Only authenticated server-side renewal may reuse an id. */
  sessionId?: string;
}): string {
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const maxAgeSec = params.maxAgeSec ?? AUTH_MAX_AGE_SEC;
  const expiresAtSec = nowSec + maxAgeSec;
  const sessionId = params.sessionId ?? crypto.randomBytes(32).toString('base64url');
  const payload = `v2.${nowSec}.${expiresAtSec}.${sessionId}`;
  const key = deriveSigningKey(params.password, params.secret);
  const sig = crypto.createHmac('sha256', key).update(payload, 'utf8').digest('base64url');
  return `${payload}.${sig}`;
}

export interface VerifiedSessionToken {
  valid: boolean;
  sessionId?: string;
  issuedAtSec?: number;
  expiresAtSec?: number;
  shouldRenew?: boolean;
}

/** Cryptographic validation only; authenticateHeaders additionally requires the live server registry. */
export function verifySessionToken(
  token: string | undefined,
  params: {
    password: string;
    secret: string;
    nowMs?: number;
    renewAfterSec?: number;
  },
): VerifiedSessionToken {
  if (!token || typeof token !== 'string') return { valid: false };
  const parts = token.split('.');
  if (parts.length !== 5 || parts[0] !== 'v2') return { valid: false };
  const [, issuedRaw, expiresRaw, sessionId, sigRaw] = parts;
  if (!/^[A-Za-z0-9_-]{43}$/.test(sessionId) || !/^[A-Za-z0-9_-]{43}$/.test(sigRaw)) return { valid: false };
  if (!/^(0|[1-9]\d*)$/.test(issuedRaw) || !/^(0|[1-9]\d*)$/.test(expiresRaw)) {
    return { valid: false };
  }
  const issuedAtSec = Number(issuedRaw);
  const expiresAtSec = Number(expiresRaw);
  if (!Number.isSafeInteger(issuedAtSec) || !Number.isSafeInteger(expiresAtSec) || expiresAtSec <= issuedAtSec) {
    return { valid: false };
  }
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (nowSec >= expiresAtSec || issuedAtSec > nowSec + 300) {
    return { valid: false };
  }

  const payload = `v2.${issuedAtSec}.${expiresAtSec}.${sessionId}`;
  const key = deriveSigningKey(params.password, params.secret);
  const expectedSig = crypto.createHmac('sha256', key).update(payload, 'utf8').digest();
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(sigRaw, 'base64url');
  } catch {
    return { valid: false };
  }
  if (actualSig.toString('base64url') !== sigRaw || actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
    return { valid: false };
  }

  const renewAfterSec = params.renewAfterSec ?? AUTH_RENEW_AFTER_SEC;
  const shouldRenew = nowSec - issuedAtSec >= renewAfterSec;
  return {
    valid: true,
    sessionId,
    issuedAtSec,
    expiresAtSec,
    shouldRenew,
  };
}

export function parseCookieValue(cookieHeader: string | undefined, cookieName = AUTH_COOKIE_NAME): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const name = part.slice(0, eqIdx).trim();
    if (name !== cookieName) continue;
    const rawValue = part.slice(eqIdx + 1).trim();
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }
  return undefined;
}

export function formatSessionCookie(
  token: string,
  options: { maxAgeSec?: number; nowMs?: number; secure?: boolean } = {},
): string {
  const maxAgeSec = options.maxAgeSec ?? AUTH_MAX_AGE_SEC;
  const nowMs = options.nowMs ?? Date.now();
  const expires = new Date(nowMs + maxAgeSec * 1000).toUTCString();
  const secureFlag = options.secure ? '; Secure' : '';
  return `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}; Expires=${expires}${secureFlag}`;
}

export function formatClearSessionCookie(options: { secure?: boolean } = {}): string {
  const secureFlag = options.secure ? '; Secure' : '';
  return `${AUTH_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secureFlag}`;
}

export function isProtectedApiPath(pathname: string): boolean {
  if (pathname !== '/api' && !pathname.startsWith('/api/')) return false;
  if (AUTH_EXEMPT_API_PATHS.has(pathname)) return false;
  if (PLUGIN_WEBHOOK_PATH.test(pathname)) return false;
  return true;
}

export interface AuthenticateHeadersParams {
  sessions?: BrowserSessions;
  cookieHeader?: string;
  authorizationHeader?: string;
  password: string;
  secret: string;
  nowMs?: number;
  renewAfterSec?: number;
}

export interface AuthenticateHeadersResult {
  /** Only registered cookies have an owner; Bearer authentication never does. */
  browserOwner?: string;
  sessionId?: string;
  authenticated: boolean;
  shouldRenewCookie: boolean;
  hadInvalidCookie: boolean;
}

export function authenticateHeaders(params: AuthenticateHeadersParams): AuthenticateHeadersResult {
  const cookieToken = parseCookieValue(params.cookieHeader);
  if (cookieToken) {
    const verified = verifySessionToken(cookieToken, {
      password: params.password,
      secret: params.secret,
      nowMs: params.nowMs,
      renewAfterSec: params.renewAfterSec,
    });
    const sessions = verified.valid ? (params.sessions ?? defaultBrowserSessions()) : undefined;
    if (verified.valid && verified.sessionId && sessions?.active(verified.sessionId, Math.floor((params.nowMs ?? Date.now()) / 1000))) {
      return {
        browserOwner: sessions.owner(verified.sessionId),
        sessionId: verified.sessionId,
        authenticated: true,
        shouldRenewCookie: Boolean(verified.shouldRenew),
        hadInvalidCookie: false,
      };
    }
  }

  const authHeader = params.authorizationHeader;
  if (typeof authHeader === 'string' && /^bearer\s+/i.test(authHeader)) {
    const bearerToken = authHeader.replace(/^bearer\s+/i, '').trim();
    if (bearerToken && verifyCredential(bearerToken, params.password)) {
      return {
        authenticated: true,
        shouldRenewCookie: false,
        hadInvalidCookie: false,
      };
    }
  }

  return {
    authenticated: false,
    shouldRenewCookie: false,
    hadInvalidCookie: Boolean(cookieToken),
  };
}

/**
 * 滑动续期：返回新 Cookie；会话已在续期途中失效（并发 logout）或注册表写入失败时返回 `undefined`。
 *
 * 续期撞上撤销是**正常**的客户端状态（会话已失效），不能当成服务端错误抛 500；但注册表写入失败是真正的
 * 基础设施故障，必须留下 error 级日志，不能静默吞掉。
 */
export function renewBrowserCookie(
  result: AuthenticateHeadersResult,
  params: { password: string; secret: string; nowMs: number; maxAgeSec: number },
  store = defaultBrowserSessions(),
): string | undefined {
  if (!result.sessionId) return undefined;
  const nowSec = Math.floor(params.nowMs / 1000);
  let renewed: boolean;
  try {
    renewed = store.renew(result.sessionId, nowSec + params.maxAgeSec, nowSec);
  } catch (error) {
    log.error('浏览器会话续期写入注册表失败，按会话失效处理', error);
    return undefined;
  }
  if (!renewed) {
    log.warn('浏览器会话在续期过程中已被撤销（并发登出）');
    return undefined;
  }
  return createSessionToken({ ...params, sessionId: result.sessionId });
}

export type LoginRateLimiter = {
  isLimited(key: string, nowMs: number): boolean;
  recordFailure(key: string, nowMs: number): void;
  clear(key: string): void;
};

export function createLoginRateLimiter(windowMs: number, maxFailures: number): LoginRateLimiter {
  const failureBuckets = new Map<string, number[]>();

  const prune = (key: string, nowMs: number): number[] => {
    const prev = failureBuckets.get(key);
    if (!prev || prev.length === 0) return [];
    const cutoff = nowMs - windowMs;
    const kept = prev.filter((ts) => ts > cutoff);
    if (kept.length === 0) failureBuckets.delete(key);
    else failureBuckets.set(key, kept);
    return kept;
  };

  return {
    isLimited(key: string, nowMs: number): boolean {
      return prune(key, nowMs).length >= maxFailures;
    },
    recordFailure(key: string, nowMs: number): void {
      const recent = prune(key, nowMs);
      recent.push(nowMs);
      failureBuckets.set(key, recent);
    },
    clear(key: string): void {
      failureBuckets.delete(key);
    },
  };
}

/** 回环地址（含 IPv4-mapped IPv6）：只有这种对端才可能是本机反代。 */
export function isLoopbackAddress(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === '::1' || normalized === 'localhost') return true;
  if (normalized.startsWith('::ffff:')) return isLoopbackAddress(normalized.slice('::ffff:'.length));
  return normalized.startsWith('127.');
}

/** 以 socket 对端地址为准生成限流桶键，仅回环反代采信 `x-forwarded-for` 首段。 */
export function clientIpKeyFromAddress(remote: string | undefined, forwardedForHeader: string | undefined): string {
  if (!remote) return 'local';
  if (!isLoopbackAddress(remote)) return remote;
  const forwarded = forwardedForHeader?.split(',')[0]?.trim();
  return forwarded || remote;
}

export function clientIpKeyFromIncoming(req: {
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string | undefined } | null;
}): string {
  const rawRemote = req.socket?.remoteAddress;
  const remote = typeof rawRemote === 'string' && rawRemote ? rawRemote : undefined;
  const rawXff = req.headers['x-forwarded-for'];
  const forwardedFor = Array.isArray(rawXff) ? rawXff[0] : rawXff;
  return clientIpKeyFromAddress(remote, typeof forwardedFor === 'string' ? forwardedFor : undefined);
}

export function hasNonEmptyBearerToken(authorizationHeader: string | undefined): boolean {
  if (typeof authorizationHeader !== 'string' || !/^bearer\s+/i.test(authorizationHeader)) return false;
  return authorizationHeader.replace(/^bearer\s+/i, '').trim().length > 0;
}

export function retryAfterSeconds(options: Pick<AuthOptions, 'rateLimitWindowMs'> = {}): number {
  const windowMs = options.rateLimitWindowMs ?? AUTH_RATE_LIMIT_WINDOW_MS;
  return Math.max(1, Math.ceil(windowMs / 1000));
}

const sharedOptionLimiters = new WeakMap<AuthOptions, LoginRateLimiter>();
const defaultAuthRateLimiter = createLoginRateLimiter(AUTH_RATE_LIMIT_WINDOW_MS, AUTH_RATE_LIMIT_MAX_FAILURES);

export function resolveAuthRateLimiter(options: AuthOptions = {}): LoginRateLimiter {
  if (options.rateLimiter) return options.rateLimiter;
  if (options.rateLimitWindowMs !== undefined || options.rateLimitMaxFailures !== undefined) {
    const existing = sharedOptionLimiters.get(options);
    if (existing) return existing;
    const created = createLoginRateLimiter(
      options.rateLimitWindowMs ?? AUTH_RATE_LIMIT_WINDOW_MS,
      options.rateLimitMaxFailures ?? AUTH_RATE_LIMIT_MAX_FAILURES,
    );
    sharedOptionLimiters.set(options, created);
    return created;
  }
  return defaultAuthRateLimiter;
}

export interface AuthenticateWithRateLimitParams extends AuthenticateHeadersParams {
  ipKey: string;
  rateLimiter: LoginRateLimiter;
  retryAfterSec?: number;
}

export type AuthenticateWithRateLimitResult =
  | (AuthenticateHeadersResult & { rateLimited: false })
  | {
      authenticated: false;
      shouldRenewCookie: false;
      hadInvalidCookie: false;
      rateLimited: true;
      retryAfterSec: number;
    };

/**
 * 统一鉴权入口：仅当请求携带非空 `Authorization: Bearer <token>` 时触发限流检查与失败计数，
 * 纯 Cookie 请求不受 Bearer 限流桶影响。失败告警仅记录来源 IP，绝不记录 token 明文。
 */
export function authenticateWithRateLimit(
  params: AuthenticateWithRateLimitParams,
): AuthenticateWithRateLimitResult {
  const nowMs = params.nowMs ?? Date.now();
  const hasBearer = hasNonEmptyBearerToken(params.authorizationHeader);
  if (hasBearer && params.rateLimiter.isLimited(params.ipKey, nowMs)) {
    log.warn(`Bearer 鉴权尝试次数过多（来源：${params.ipKey}）`);
    return {
      authenticated: false,
      shouldRenewCookie: false,
      hadInvalidCookie: false,
      rateLimited: true,
      retryAfterSec: params.retryAfterSec ?? retryAfterSeconds(),
    };
  }
  const result = authenticateHeaders({
    sessions: params.sessions,
    cookieHeader: params.cookieHeader,
    authorizationHeader: params.authorizationHeader,
    password: params.password,
    secret: params.secret,
    nowMs,
    renewAfterSec: params.renewAfterSec,
  });
  if (!result.authenticated) {
    if (hasBearer) {
      params.rateLimiter.recordFailure(params.ipKey, nowMs);
      log.warn(`Bearer 鉴权失败（来源：${params.ipKey}）`);
    }
    return { ...result, rateLimited: false };
  }
  if (hasBearer && !result.sessionId) {
    params.rateLimiter.clear(params.ipKey);
  }
  return { ...result, rateLimited: false };
}
