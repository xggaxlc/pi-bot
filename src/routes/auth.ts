import type { Context, Hono, MiddlewareHandler } from 'hono';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { createLogger } from '../log.js';
import { defaultBrowserSessions, type BrowserSessions } from '../runtime/browser-sessions.js';
import {
  AUTH_COOKIE_NAME,
  AUTH_EXEMPT_API_PATHS,
  AUTH_MAX_AGE_SEC,
  AUTH_RATE_LIMIT_MAX_FAILURES,
  AUTH_RATE_LIMIT_WINDOW_MS,
  AUTH_RENEW_AFTER_SEC,
  authenticateHeaders,
  createLoginRateLimiter,
  createSessionToken,
  formatClearSessionCookie,
  formatSessionCookie,
  isAuthEnabled,
  isProtectedApiPath,
  parseCookieValue,
  renewBrowserCookie,
  resolveConfiguredPassword,
  resolveInstanceSecret,
  verifyPassword,
  verifySessionToken,
  type AuthenticateHeadersParams,
  type AuthenticateHeadersResult,
  type AuthOptions,
  type VerifiedSessionToken,
} from '../runtime/auth-service.js';
import { parseJsonBody } from './http.js';

export {
  AUTH_COOKIE_NAME,
  AUTH_EXEMPT_API_PATHS,
  AUTH_MAX_AGE_SEC,
  AUTH_RATE_LIMIT_MAX_FAILURES,
  AUTH_RATE_LIMIT_WINDOW_MS,
  AUTH_RENEW_AFTER_SEC,
  authenticateHeaders,
  createSessionToken,
  formatClearSessionCookie,
  formatSessionCookie,
  isAuthEnabled,
  parseCookieValue,
  resolveConfiguredPassword,
  resolveInstanceSecret,
  verifyPassword,
  verifySessionToken,
  type AuthenticateHeadersParams,
  type AuthenticateHeadersResult,
  type AuthOptions,
  type VerifiedSessionToken,
};

const log = createLogger('auth');

const LOGIN_BODY_SCHEMA = obj(
  {
    password: opt(str()),
  },
  { open: true },
);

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

export function registerAuth(app: Hono, options: AuthOptions = {}): void {
  const nowFn = options.now ?? Date.now;
  const maxAgeSec = options.maxAgeSec ?? AUTH_MAX_AGE_SEC;
  const renewAfterSec = options.renewAfterSec ?? AUTH_RENEW_AFTER_SEC;
  const rateLimiter = createLoginRateLimiter(
    options.rateLimitWindowMs ?? AUTH_RATE_LIMIT_WINDOW_MS,
    options.rateLimitMaxFailures ?? AUTH_RATE_LIMIT_MAX_FAILURES,
  );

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
    if (rateLimiter.isLimited(ipKey, nowMs)) {
      log.warn(`密码尝试次数过多（来源：${ipKey}）`);
      return c.json({ error: '密码尝试次数过多，请稍后再试', code: 'too_many_attempts' }, 429);
    }

    const inputPassword = typeof body.password === 'string' ? body.password.trim() : '';
    if (!inputPassword) {
      return c.json({ error: '请输入访问密码', code: 'password_required' }, 400);
    }

    if (!verifyPassword(inputPassword, password)) {
      rateLimiter.recordFailure(ipKey, nowMs);
      log.warn(`访问密码校验失败（来源：${ipKey}）`);
      return c.json({ error: '密码错误，请重试', code: 'invalid_password' }, 401);
    }

    rateLimiter.clear(ipKey);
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
