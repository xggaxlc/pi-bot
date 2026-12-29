import type { Context, Hono, MiddlewareHandler } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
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
  AUTH_SCRYPT_PARAMS,
  AUTH_SCRYPT_PREFIX,
  AUTH_PASSWORD_ENV_VAR,
  AUTH_PASSWORD_FILE_NAME,
  AUTH_PASSWORD_MAX_LENGTH,
  AUTH_PASSWORD_MIN_LENGTH,
  authenticateHeaders,
  authPasswordFile,
  createLoginRateLimiter,
  createSessionToken,
  formatClearSessionCookie,
  formatSessionCookie,
  hashPassword,
  isAuthEnabled,
  isHashedCredential,
  isProtectedApiPath,
  parseCookieValue,
  readPasswordFile,
  renewBrowserCookie,
  resolveConfiguredPassword,
  resolveInstanceSecret,
  resolvePasswordSource,
  validateNewPassword,
  verifyCredential,
  verifyHashedPassword,
  verifyPassword,
  verifySessionToken,
  writePasswordCredential,
  writePasswordHash,
  type AuthenticateHeadersParams,
  type AuthenticateHeadersResult,
  type AuthOptions,
  type LoginRateLimiter,
  type NewPasswordValidation,
  type PasswordSource,
  type PasswordSourceInfo,
  type VerifiedSessionToken,
} from '../runtime/auth-service.js';
import { parseJsonBody } from './http.js';
import { BROWSER_EXT_WS_PATH, isBrowserExtInstanceId } from '../runtime/browser-ext-tokens.js';

export {
  AUTH_COOKIE_NAME,
  AUTH_EXEMPT_API_PATHS,
  AUTH_MAX_AGE_SEC,
  AUTH_RATE_LIMIT_MAX_FAILURES,
  AUTH_RATE_LIMIT_WINDOW_MS,
  AUTH_RENEW_AFTER_SEC,
  AUTH_SCRYPT_PARAMS,
  AUTH_SCRYPT_PREFIX,
  AUTH_PASSWORD_ENV_VAR,
  AUTH_PASSWORD_FILE_NAME,
  AUTH_PASSWORD_MAX_LENGTH,
  AUTH_PASSWORD_MIN_LENGTH,
  authenticateHeaders,
  authPasswordFile,
  createLoginRateLimiter,
  createSessionToken,
  formatClearSessionCookie,
  formatSessionCookie,
  hashPassword,
  isAuthEnabled,
  isHashedCredential,
  parseCookieValue,
  readPasswordFile,
  resolveConfiguredPassword,
  resolveInstanceSecret,
  resolvePasswordSource,
  validateNewPassword,
  verifyCredential,
  verifyHashedPassword,
  verifyPassword,
  verifySessionToken,
  writePasswordCredential,
  writePasswordHash,
  type AuthenticateHeadersParams,
  type AuthenticateHeadersResult,
  type AuthOptions,
  type LoginRateLimiter,
  type NewPasswordValidation,
  type PasswordSource,
  type PasswordSourceInfo,
  type VerifiedSessionToken,
};

const log = createLogger('auth');

const LOGIN_BODY_SCHEMA = obj(
  {
    password: opt(str()),
  },
  { open: true },
);

const PASSWORD_BODY_SCHEMA = obj(
  {
    currentPassword: opt(str()),
    newPassword: opt(str()),
  },
  { open: true },
);

const BROWSER_PAIR_BODY_SCHEMA = obj(
  {
    instanceId: opt(str()),
    password: opt(str()),
    /** 弹窗里的浏览器名称（必填；旧客户端缺失时服务端兜底「浏览器」）。 */
    label: opt(str()),
    /** 扩展本地记录的上次同步名（用于三态改名，防止覆盖设置页的改名）。 */
    baseLabel: opt(str()),
  },
  { open: true },
);

function isValidHostHeader(host: string): boolean {
  return Boolean(host) && !/[\s/\\@?#]/.test(host);
}

/** 扩展登录后要连的 WS 地址：以本次请求的协议与 Host 为准（https → wss），仅回环反代下采信 x-forwarded-host。 */
function browserPairWsUrl(c: Context): string {
  const trustedProxy = isTrustedProxy(c);
  const forwardedHost = trustedProxy ? c.req.header('x-forwarded-host')?.split(',')[0]?.trim() : undefined;
  const headerHost = c.req.header('host')?.trim();
  const host =
    (forwardedHost && isValidHostHeader(forwardedHost) ? forwardedHost : undefined) ||
    (headerHost && isValidHostHeader(headerHost) ? headerHost : undefined) ||
    'localhost';
  return `${isSecureRequest(c) ? 'wss' : 'ws'}://${host}${BROWSER_EXT_WS_PATH}`;
}

export function isSecureRequest(c: Context): boolean {
  if (isTrustedProxy(c)) {
    const forwardedProto = c.req.header('x-forwarded-proto');
    if (forwardedProto) {
      const first = forwardedProto.split(',')[0]?.trim().toLowerCase();
      if (first === 'https') return true;
      if (first === 'http') return false;
    }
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

/**
 * 真实连接地址（来自 socket，不是请求头）；拿不到（测试里的 `app.request`、内部调用）时返回 `undefined`。
 */
export function remoteAddress(c: Context): string | undefined {
  try {
    const address = getConnInfo(c).remote.address;
    return typeof address === 'string' && address ? address : undefined;
  } catch {
    return undefined;
  }
}

/** 回环地址（含 IPv4-mapped IPv6）：只有这种对端才可能是本机反代。 */
export function isLoopbackAddress(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === '::1' || normalized === 'localhost') return true;
  if (normalized.startsWith('::ffff:')) return isLoopbackAddress(normalized.slice('::ffff:'.length));
  return normalized.startsWith('127.');
}

/**
 * 登录限流的桶键：**以 socket 上的对端地址为准**，只在回头环地址时相信 `x-forwarded-for`。
 *
 * 为什么不能直接取 XFF：那个头是客户端随便写的，每换一个值就是一个新桶 → 10 次/60 秒的限流
 * 等于不存在，而每次校验都是 80ms 量级的 scrypt，匿名可以轻松把单线程打满。
 *
 * 只有对端是回环地址（部署方在本机放了反代 / tailscale serve，它会把真实客户地址写进 XFF）时才读 XFF 第一段；
 * 其它情况（直连、远端反代、拿不到 socket）一律忽略该头，拿不到 socket 时所有请求共用一个桶。
 */
/** 对端是否为本机回环反代（此时才采信 x-forwarded-* 头）。 */
export function isTrustedProxy(c: Context): boolean {
  const remote = remoteAddress(c);
  return remote !== undefined && isLoopbackAddress(remote);
}

const sharedOptionLimiters = new WeakMap<AuthOptions, LoginRateLimiter>();

function resolveRateLimiter(options: AuthOptions): LoginRateLimiter {
  if (options.rateLimiter) return options.rateLimiter;
  const existing = sharedOptionLimiters.get(options);
  if (existing) return existing;
  const created = createLoginRateLimiter(
    options.rateLimitWindowMs ?? AUTH_RATE_LIMIT_WINDOW_MS,
    options.rateLimitMaxFailures ?? AUTH_RATE_LIMIT_MAX_FAILURES,
  );
  sharedOptionLimiters.set(options, created);
  return created;
}

function hasNonEmptyBearerToken(authorizationHeader: string | undefined): boolean {
  if (typeof authorizationHeader !== 'string' || !/^bearer\s+/i.test(authorizationHeader)) return false;
  return authorizationHeader.replace(/^bearer\s+/i, '').trim().length > 0;
}

function retryAfterSeconds(options: AuthOptions): number {
  const windowMs = options.rateLimitWindowMs ?? AUTH_RATE_LIMIT_WINDOW_MS;
  return Math.max(1, Math.ceil(windowMs / 1000));
}

export function clientIpKey(c: Context): string {
  const remote = remoteAddress(c);
  if (!remote) return 'local';
  if (!isLoopbackAddress(remote)) return remote;
  const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  return forwarded || remote;
}

/**
 * 判断调用方是否为本机回环直连（或本机反代转来的回环客户端）。
 * 无 TCP socket（进程内 `app.request()` 单元测试）视为本机。
 */
export function isLoopbackCaller(c: Context): boolean {
  const remote = remoteAddress(c);
  if (!remote) return true;
  if (!isLoopbackAddress(remote)) return false;
  const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  return !forwarded || isLoopbackAddress(forwarded);
}

/**
 * 判断请求是否可查看 `/health` 与 `/healthz` 完整内部详情：
 * 1. 本机回环来源直接允许；
 * 2. 非回环来源必须通过正常登录认证（未启用密码时也只返回脱敏 `{ status: 'ok' }`）；
 * 3. 若非回环请求带了非空 Bearer 头，同样走共享限流器与失败审计，避免 `/health` 成为 scrypt 旁路。
 */
export function canViewHealthDetails(c: Context, options: AuthOptions = {}): boolean {
  if (isLoopbackCaller(c)) return true;
  const password = resolveConfiguredPassword(options.password);
  if (!password) return false;
  const nowMs = (options.now ?? Date.now)();
  const hasBearer = hasNonEmptyBearerToken(c.req.header('authorization'));
  const rateLimiter = resolveRateLimiter(options);
  const ipKey = clientIpKey(c);
  if (hasBearer && rateLimiter.isLimited(ipKey, nowMs)) {
    log.warn(`Bearer 鉴权尝试次数过多（来源：${ipKey}）`);
    return false;
  }
  const result = authenticateRequest(c, {
    password,
    secret: resolveInstanceSecret(options.secret),
    nowMs,
    renewAfterSec: options.renewAfterSec ?? AUTH_RENEW_AFTER_SEC,
    sessions: options.sessions,
  });
  if (!result.authenticated) {
    if (hasBearer) {
      rateLimiter.recordFailure(ipKey, nowMs);
      log.warn(`Bearer 鉴权失败（来源：${ipKey}）`);
    }
    return false;
  }
  if (hasBearer && !result.sessionId) {
    rateLimiter.clear(ipKey);
  }
  return true;
}

/**
 * 访问密码闸门：
 * - 未配置 `PI_BOT_PASSWORD`（且无 `<PI_BOT_DATA>/auth.password`）时完全透明放行；
 * - 配置后拦截所有 `/api/*`（除 `/api/auth/*`），静态资源与 `/health` 放行以承载登录页与升级探活；
 * - 校验通过且签发超过 24 小时时自动下发新 Cookie 顺延 365 天（滑动续期）；
 * - 携带非空 `Authorization: Bearer` 头时先过登录限流器并在失败时记失败与告警日志（绝不记录 token 明文），
 *   无 Bearer 头的普通 Cookie 用户不受此限流检查影响。
 */
export function authGuard(options: AuthOptions = {}): MiddlewareHandler {
  const nowFn = options.now ?? Date.now;
  const maxAgeSec = options.maxAgeSec ?? AUTH_MAX_AGE_SEC;
  const renewAfterSec = options.renewAfterSec ?? AUTH_RENEW_AFTER_SEC;
  const rateLimiter = resolveRateLimiter(options);

  return async (c, next) => {
    if (!isProtectedApiPath(c.req.path)) return next();

    const password = resolveConfiguredPassword(options.password);
    if (!password) return next();

    const nowMs = nowFn();
    const hasBearer = hasNonEmptyBearerToken(c.req.header('authorization'));
    const ipKey = hasBearer ? clientIpKey(c) : '';
    if (hasBearer && rateLimiter.isLimited(ipKey, nowMs)) {
      log.warn(`Bearer 鉴权尝试次数过多（来源：${ipKey}）`);
      c.header('Retry-After', String(retryAfterSeconds(options)));
      return c.json({ error: '密码尝试次数过多，请稍后再试', code: 'too_many_attempts' }, 429);
    }

    const secret = resolveInstanceSecret(options.secret);
    const result = authenticateRequest(c, { password, secret, nowMs, renewAfterSec, sessions: options.sessions });

    if (!result.authenticated) {
      if (hasBearer) {
        rateLimiter.recordFailure(ipKey, nowMs);
        log.warn(`Bearer 鉴权失败（来源：${ipKey}）`);
      }
      if (result.hadInvalidCookie) {
        c.header('Set-Cookie', formatClearSessionCookie({ secure: isSecureRequest(c) }), { append: true });
      }
      return c.json({ error: '需要输入访问密码后继续', code: 'unauthorized' }, 401);
    }

    if (hasBearer && !result.sessionId) {
      rateLimiter.clear(ipKey);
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
  const rateLimiter = resolveRateLimiter(options);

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

    if (!verifyCredential(inputPassword, password)) {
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

  /**
   * 浏览器扩展「登录换令牌」：与网页登录共用同一个限流器与 clientIpKey 桶，
   * 校验登录密码后按扩展 instanceId 签发长期资产 token；不注册/下发登录会话 Cookie。
   * 未配置密码的实例直接签发（enabled:false），密码留空即可。
   */
  app.post('/api/auth/browser-pair', async (c) => {
    const body = await parseJsonBody(c, BROWSER_PAIR_BODY_SCHEMA, { fallback: {} });
    const instanceId = typeof body.instanceId === 'string' ? body.instanceId.trim() : '';
    if (!instanceId) {
      return c.json({ error: '缺少浏览器实例标识', code: 'instance_required' }, 400);
    }
    if (!isBrowserExtInstanceId(instanceId)) {
      return c.json({ error: '浏览器实例标识格式不正确', code: 'invalid_instance' }, 400);
    }
    const issue = options.browserPair;
    if (!issue) {
      return c.json({ error: '浏览器扩展登录暂不可用', code: 'browser_pair_unavailable' }, 503);
    }

    const password = resolveConfiguredPassword(options.password);
    const enabled = !!password;
    if (password) {
      const nowMs = nowFn();
      const ipKey = clientIpKey(c);
      if (rateLimiter.isLimited(ipKey, nowMs)) {
        log.warn(`浏览器扩展登录尝试次数过多（来源：${ipKey}）`);
        return c.json({ error: '密码尝试次数过多，请稍后再试', code: 'too_many_attempts' }, 429);
      }
      const inputPassword = typeof body.password === 'string' ? body.password.trim() : '';
      if (!inputPassword) {
        return c.json({ error: '请输入访问密码', code: 'password_required' }, 400);
      }
      if (!verifyCredential(inputPassword, password)) {
        rateLimiter.recordFailure(ipKey, nowMs);
        log.warn(`浏览器扩展登录密码校验失败（来源：${ipKey}）`);
        return c.json({ error: '密码错误，请重试', code: 'invalid_password' }, 401);
      }
      rateLimiter.clear(ipKey);
    }

    let issued: { assetId: string; token: string; label: string };
    try {
      const label = typeof body.label === 'string' ? body.label : undefined;
      const baseLabel = typeof body.baseLabel === 'string' ? body.baseLabel : undefined;
      issued = issue(instanceId, label, baseLabel);
    } catch (err) {
      log.error('浏览器扩展登录换令牌失败', err);
      return c.json({ error: '浏览器扩展登录暂不可用', code: 'browser_pair_unavailable' }, 503);
    }
    log.info(`issued browser-ext login token for asset ${issued.assetId}`);
    return c.json({
      assetId: issued.assetId,
      token: issued.token,
      label: issued.label,
      wsUrl: browserPairWsUrl(c),
      enabled,
    });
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

  // ------------------------------------------------------------ 设置 / 修改访问密码
  //
  // 两个接口都在 `AUTH_EXEMPT_API_PATHS` 之外，所以 authGuard 会先拦一遍；但闸门只说明「路径被保护」，
  // 不说明「这个请求是谁」。路径将来一旦被加进豁免名单就会裸奔，所以这里**自己再认证一次**。

  /** 当前凭据来自哪里、能不能在这里改。未启用密码时可匿名读（用来决定要不要显风险提示）。 */
  app.get('/api/auth/password-status', (c) => {
    // 回答随登录态与凭据来源变化，不得被任何缓存层或浏览器缓存。
    c.header('Cache-Control', 'no-store');
    const info = resolvePasswordSource(options.password);
    if (info.source === 'none') {
      return c.json({ enabled: false, source: 'none', hashed: false, canSet: true, canChange: false });
    }
    const result = authenticateRequest(c, {
      password: info.credential ?? '',
      secret: resolveInstanceSecret(options.secret),
      nowMs: nowFn(),
      renewAfterSec,
      sessions: options.sessions,
    });
    if (!result.authenticated) {
      return c.json({ error: '需要输入访问密码后继续', code: 'unauthorized' }, 401);
    }
    return c.json({
      enabled: true,
      source: info.source,
      hashed: info.hashed,
      canSet: false,
      canChange: info.source === 'file',
    });
  });

  /** 设密码（未启用时）/ 改密码（文件来源时）。成功后不签新 Cookie：全部会话失效，前端回登录页。 */
  app.post('/api/auth/password', async (c) => {
    const body = await parseJsonBody(c, PASSWORD_BODY_SCHEMA, { fallback: {} });
    const info = resolvePasswordSource(options.password);
    if (info.source === 'env') {
      return c.json(
        { error: '访问密码由部署的环境变量管理，请修改环境变量后重启服务', code: 'password_managed_by_env' },
        409,
      );
    }

    const validated = validateNewPassword(body.newPassword);
    if (!validated.ok) {
      return c.json({ error: validated.message, code: validated.code }, 400);
    }

    const nowMs = nowFn();
    const ipKey = clientIpKey(c);

    if (info.source === 'file') {
      const result = authenticateRequest(c, {
        password: info.credential ?? '',
        secret: resolveInstanceSecret(options.secret),
        nowMs,
        renewAfterSec,
        sessions: options.sessions,
      });
      if (!result.authenticated) {
        return c.json({ error: '需要输入访问密码后继续', code: 'unauthorized' }, 401);
      }
      if (rateLimiter.isLimited(ipKey, nowMs)) {
        log.warn(`改密码尝试次数过多（来源：${ipKey}）`);
        return c.json({ error: '密码尝试次数过多，请稍后再试', code: 'too_many_attempts' }, 429);
      }
      const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
      if (!currentPassword.trim()) {
        return c.json({ error: '请输入当前密码', code: 'current_password_required' }, 400);
      }
      if (!verifyCredential(currentPassword.trim(), info.credential)) {
        rateLimiter.recordFailure(ipKey, nowMs);
        log.warn(`修改访问密码时当前密码校验失败（来源：${ipKey}）`);
        return c.json({ error: '当前密码错误，请重试', code: 'invalid_password' }, 401);
      }
      if (verifyCredential(validated.value, info.credential)) {
        return c.json({ error: '新密码不能与当前密码相同', code: 'password_unchanged' }, 400);
      }
      rateLimiter.clear(ipKey);
    }

    try {
      writePasswordHash(validated.value);
    } catch (err) {
      log.error('写入 <PI_BOT_DATA>/auth.password 失败', err);
      return c.json({ error: '写入访问密码失败，请检查数据目录权限', code: 'password_write_failed' }, 500);
    }

    // 凭据变了 → 派生出的签名密钥也变了，历史 Cookie 全部校验失败；注册表一并清空，不留在册的幽灵会话。
    // 清理失败（磁盘 / SQLite 出问题）不能让一次**已经写成功**的改密变成 500：密码已变，旧 Cookie 也已失效。
    try {
      (options.sessions ?? defaultBrowserSessions()).revokeAll();
    } catch (err) {
      log.error('清空浏览器会话注册表失败（改密已生效，旧签名已失效）', err);
    }
    c.header('Set-Cookie', formatClearSessionCookie({ secure: isSecureRequest(c) }), { append: true });
    log.info('访问密码已更新为 scrypt 哈希，所有浏览器会话已失效，需重新登录');
    return c.json({ ok: true, relogin: true });
  });
}
