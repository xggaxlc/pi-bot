import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { PATHS } from '../config.js';
import { createLogger } from '../log.js';
import { parseJsonBody } from './http.js';
import { BrowserSessions, defaultBrowserSessions } from '../runtime/browser-sessions.js';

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

const LOGIN_BODY_SCHEMA = obj(
  {
    password: opt(str()),
  },
  { open: true },
);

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

export function isSecureRequest(c: Context): boolean {
  const forwardedProto = c.req.header('x-forwarded-proto');
  if (forwardedProto) {
    const first = forwardedProto.split(',')[0]?.trim().toLowerCase();
    if (first === 'https') return true;
    if (first === 'http') return false;
  }
  try {
    return new URL(c.req.url).protocol === 'https:';
  } catch {
    return false;
  }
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

const WEBHOOK_INGRESS_PATH = /^\/api\/webhooks\/in\/[^/]+$/;

function isProtectedApiPath(pathname: string): boolean {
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

function authenticateRequest(
  c: Context,
  params: {
    password: string;
    secret: string;
    nowMs: number;
    renewAfterSec: number;
    sessions?: BrowserSessions;
  },
): AuthenticateHeadersResult {
  return authenticateHeaders({
    cookieHeader: c.req.header('cookie'),
    authorizationHeader: c.req.header('authorization'),
    ...params,
  });
}

function clientIpKey(c: Context): string {
  const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  if (forwarded) return forwarded;
  const realIp = c.req.header('x-real-ip')?.trim();
  if (realIp) return realIp;
  return 'local';
}

/**
 * 访问密码闸门：
 * - 未配置 `PI_BOT_PASSWORD`（且无 `<PI_BOT_DATA>/auth.password`）时完全透明放行；
 * - 配置后拦截所有 `/api/*`（除 `/api/auth/*`），静态资源与 `/health` 放行以承载登录页与升级探活；
 * - 校验通过且签发超过 24 小时时自动下发新 Cookie 顺延 365 天（滑动续期）。
 */
export function authGuard(options: AuthOptions = {}): MiddlewareHandler {
  const nowFn = options.now ?? Date.now;
  const maxAgeSec = options.maxAgeSec ?? AUTH_MAX_AGE_SEC;
  const renewAfterSec = options.renewAfterSec ?? AUTH_RENEW_AFTER_SEC;

  return async (c, next) => {
    if (!isProtectedApiPath(c.req.path)) return next();

    const password = resolveConfiguredPassword(options.password);
    if (!password) return next();

    const secret = resolveInstanceSecret(options.secret);
    const nowMs = nowFn();
    const result = authenticateRequest(c, { password, secret, nowMs, renewAfterSec, sessions: options.sessions });

    if (!result.authenticated) {
      if (result.hadInvalidCookie) {
        c.header('Set-Cookie', formatClearSessionCookie({ secure: isSecureRequest(c) }), { append: true });
      }
      return c.json({ error: '需要输入访问密码后继续', code: 'unauthorized' }, 401);
    }

    if (result.shouldRenewCookie && c.req.path !== '/api/events') {
      const refreshed = renewBrowserCookie(result, { password, secret, nowMs, maxAgeSec }, options.sessions);
      if (!refreshed) {
        // 会话在续期途中失效：对客户端就是「未登录」，与任何其他未认证请求同形，并清掉无用的 Cookie。
        c.header('Set-Cookie', formatClearSessionCookie({ secure: isSecureRequest(c) }), { append: true });
        return c.json({ error: '需要输入访问密码后继续', code: 'unauthorized' }, 401);
      }
      c.header(
        'Set-Cookie',
        formatSessionCookie(refreshed, { maxAgeSec, nowMs, secure: isSecureRequest(c) }),
        { append: true },
      );
    }

    if (result.browserOwner) c.set('browserSessionOwner', result.browserOwner);
    return next();
  };
}

/** Never available to passwordless LAN or password Bearer requests. */
export function browserSessionOwner(c: Context): string | undefined {
  return c.get('browserSessionOwner');
}

/**
 * 滑动续期：返回新 Cookie；会话已在续期途中失效（并发 logout）或注册表写入失败时返回 `undefined`。
 *
 * 续期撞上撤销是**正常**的客户端状态（会话已失效），不能当成服务端错误抛 500；但注册表写入失败是真正的
 * 基础设施故障，必须留下 error 级日志，不能静默吞掉。
 */
function renewBrowserCookie(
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

export function registerAuth(app: Hono, options: AuthOptions = {}): void {
  const nowFn = options.now ?? Date.now;
  const maxAgeSec = options.maxAgeSec ?? AUTH_MAX_AGE_SEC;
  const renewAfterSec = options.renewAfterSec ?? AUTH_RENEW_AFTER_SEC;
  const rateLimitWindowMs = options.rateLimitWindowMs ?? AUTH_RATE_LIMIT_WINDOW_MS;
  const rateLimitMaxFailures = options.rateLimitMaxFailures ?? AUTH_RATE_LIMIT_MAX_FAILURES;

  const failureBuckets = new Map<string, number[]>();

  const pruneFailures = (key: string, nowMs: number): number[] => {
    const prev = failureBuckets.get(key);
    if (!prev || prev.length === 0) return [];
    const cutoff = nowMs - rateLimitWindowMs;
    const kept = prev.filter((ts) => ts > cutoff);
    if (kept.length === 0) failureBuckets.delete(key);
    else failureBuckets.set(key, kept);
    return kept;
  };

  app.get('/api/auth/status', (c) => {
    const password = resolveConfiguredPassword(options.password);
    if (!password) {
      return c.json({ enabled: false, authenticated: true });
    }
    const secret = resolveInstanceSecret(options.secret);
    const nowMs = nowFn();
    const result = authenticateRequest(c, { password, secret, nowMs, renewAfterSec, sessions: options.sessions });
    if (result.authenticated && result.shouldRenewCookie) {
      const refreshed = renewBrowserCookie(result, { password, secret, nowMs, maxAgeSec }, options.sessions);
      if (!refreshed) {
        // 与慢速续期失败保持一致：状态接口自身的未认证形状（200 + authenticated: false）+ 清 Cookie。
        c.header('Set-Cookie', formatClearSessionCookie({ secure: isSecureRequest(c) }), { append: true });
        return c.json({ enabled: true, authenticated: false });
      }
      c.header(
        'Set-Cookie',
        formatSessionCookie(refreshed, { maxAgeSec, nowMs, secure: isSecureRequest(c) }),
        { append: true },
      );
    }
    return c.json({ enabled: true, authenticated: result.authenticated });
  });

  app.post('/api/auth/login', async (c) => {
    const body = await parseJsonBody(c, LOGIN_BODY_SCHEMA, { fallback: {} });
    const password = resolveConfiguredPassword(options.password);
    if (!password) {
      return c.json({ ok: true, enabled: false });
    }

    const nowMs = nowFn();
    const ipKey = clientIpKey(c);
    const recentFailures = pruneFailures(ipKey, nowMs);
    if (recentFailures.length >= rateLimitMaxFailures) {
      log.warn(`密码尝试次数过多（来源：${ipKey}）`);
      return c.json({ error: '密码尝试次数过多，请稍后再试', code: 'too_many_attempts' }, 429);
    }

    const inputPassword = typeof body.password === 'string' ? body.password.trim() : '';
    if (!inputPassword) {
      return c.json({ error: '请输入访问密码', code: 'password_required' }, 400);
    }

    if (!verifyPassword(inputPassword, password)) {
      recentFailures.push(nowMs);
      failureBuckets.set(ipKey, recentFailures);
      log.warn(`访问密码校验失败（来源：${ipKey}）`);
      return c.json({ error: '密码错误，请重试', code: 'invalid_password' }, 401);
    }

    failureBuckets.delete(ipKey);
    const secret = resolveInstanceSecret(options.secret);
    const token = createSessionToken({ password, secret, nowMs, maxAgeSec });
    const verified = verifySessionToken(token, { password, secret, nowMs });
    (options.sessions ?? defaultBrowserSessions()).register(verified.sessionId!, verified.expiresAtSec!, Math.floor(nowMs / 1000));
    c.header(
      'Set-Cookie',
      formatSessionCookie(token, { maxAgeSec, nowMs, secure: isSecureRequest(c) }),
      { append: true },
    );
    return c.json({ ok: true, enabled: true });
  });

  app.post('/api/auth/logout', (c) => {
    const password = resolveConfiguredPassword(options.password);
    if (password) {
      const verified = verifySessionToken(parseCookieValue(c.req.header('cookie')), {
        password, secret: resolveInstanceSecret(options.secret), nowMs: nowFn(),
      });
      if (verified.valid && verified.sessionId) (options.sessions ?? defaultBrowserSessions()).revoke(verified.sessionId);
    }
    c.header('Set-Cookie', formatClearSessionCookie({ secure: isSecureRequest(c) }), { append: true });
    return c.json({ ok: true });
  });
}
