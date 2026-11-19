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
]);

const WEBHOOK_INGRESS_PATH = /^\/api\/webhooks\/in\/[^/]+$/;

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
}

const passwordFileCache = new Map<string, { key: string; value: string | undefined }>();

/** 读取当前配置的访问密码；未配置或为空白时返回 `undefined`（即不启用密码鉴权）。 */
export function resolveConfiguredPassword(override?: string | (() => string | undefined)): string | undefined {
  if (typeof override === 'function') {
    const val = override()?.trim();
    return val ? val : undefined;
  }
  if (typeof override === 'string') {
    const val = override.trim();
    return val ? val : undefined;
  }
  const fromEnv = process.env.PI_BOT_PASSWORD?.trim();
  if (fromEnv) return fromEnv;

  const passwordFile = path.join(PATHS.data, 'auth.password');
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

/** 恒定时间比对密码（先做 SHA-256 摘要再 `timingSafeEqual`，不泄露密码长度与字符位置）。 */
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
  if (WEBHOOK_INGRESS_PATH.test(pathname)) return false;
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
    if (bearerToken && verifyPassword(bearerToken, params.password)) {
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

export function createLoginRateLimiter(windowMs: number, maxFailures: number) {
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
