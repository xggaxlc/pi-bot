import { randomBytes } from 'node:crypto';
import type { Hono } from 'hono';
import { compress } from 'hono/compress';
import { HTTPException } from 'hono/http-exception';
import {
  AUTH_RATE_LIMIT_MAX_FAILURES,
  AUTH_RATE_LIMIT_WINDOW_MS,
  authGuard,
  createLoginRateLimiter,
  isAuthEnabled,
} from '../routes/auth.js';
import { defaultAllowedHosts, hostGuard, parseAllowedHosts } from '../routes/host-guard.js';
import { parseAllowedOrigins, writeGuard } from '../routes/write-guard.js';
import { createLogger, runWithLogContext } from '../log.js';

const log = createLogger('server');

export interface ServerMiddlewareContext {
  readonly extraAllowedHosts: string[];
  readonly allowedOrigins: string[];
  readonly authRateLimiter: ReturnType<typeof createLoginRateLimiter>;
}

/**
 * 安装服务端全局错误处理与安全/压缩中间件（顺序敏感，必须在所有路由之前注册）。
 * - `onError` + 基础安全响应头
 * - `hostGuard`（DNS rebinding 防护）→ `writeGuard`（跨站写闸门）→ `authGuard`（单密码鉴权）
 * - 请求级 `traceId`
 * - `/api/*` gzip 压缩（`compress()` 默认跳过 SSE 与小响应）
 */
export function registerServerMiddleware(app: Hono): ServerMiddlewareContext {
  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      const customCode = (err as HTTPException & { code?: string }).code;
      const code = customCode || (err.status === 400 ? 'bad_request' : 'http_error');
      return c.json({ error: err.message, code }, err.status);
    }
    if (err instanceof SyntaxError || err.name === 'SyntaxError') {
      return c.json({ error: `Malformed JSON: ${err.message}`, code: 'bad_request' }, 400);
    }
    log.error('unhandled route error', err);
    return c.json({ error: '服务器内部错误，请稍后重试', code: 'internal_error' }, 500);
  });

  // 基础安全响应头：仅在路由尚未设置同名响应头时补充，避免覆盖 `/oauth/authorize` 的 `DENY` 或上传路由的头。
  app.use('*', async (c, next) => {
    await next();
    if (c.res && !c.res.headers.has('X-Content-Type-Options')) {
      c.header('X-Content-Type-Options', 'nosniff');
    }
    if (c.res && !c.res.headers.has('X-Frame-Options')) {
      c.header('X-Frame-Options', 'SAMEORIGIN');
    }
  });

  // Host 白名单（G-1a，D185）：同样在所有路由之前。DNS rebinding 的攻击页 `Origin` 与 `Host` 是同一个攻击者域名，
  // 写请求闸门看不出异常、GET 更是完全不经它 —— 只有「Host 必须是本机自己的名字」这一条挡得住，命中不了 → 421。
  const extraAllowedHosts = parseAllowedHosts(process.env.PI_BOT_ALLOWED_HOSTS);
  app.use('*', hostGuard({ allowedHosts: extraAllowedHosts }));
  log.info(`Host 白名单：${[...defaultAllowedHosts(), ...extraAllowedHosts].join(', ')}（IP 直连一律放行；/health 豁免）`);

  // 写请求闸门（G-1，D132）：必须在所有路由之前注册。跨站 Origin → 403，非 JSON 请求体 → 415；GET / SSE 不受影响。
  const allowedOrigins = parseAllowedOrigins(process.env.PI_BOT_ALLOWED_ORIGINS, process.env.PI_BOT_PUBLIC_ORIGIN);
  app.use('*', writeGuard({ allowedOrigins }));

  // 共享同一限流器实例：登录、扩展配对、改密、Bearer 与非回环 /health 鉴权共享失败桶。
  const authRateLimiter = createLoginRateLimiter(AUTH_RATE_LIMIT_WINDOW_MS, AUTH_RATE_LIMIT_MAX_FAILURES);
  app.use('*', authGuard({ rateLimiter: authRateLimiter }));
  if (isAuthEnabled()) {
    log.info('密码鉴权：已启用（单密码模式，Cookie 有效期 365 天并支持滑动续期）');
  }

  // 请求级 traceId（R-15 / D205）：位置在 hostGuard / writeGuard 之后，被闸门挡掉的请求连 traceId 都不该有。
  app.use('*', (c, next) => runWithLogContext({ traceId: randomBytes(4).toString('hex') }, next));

  // /api/* 的 JSON 走 gzip（Hono 的默认过滤正则对 `text/event-stream` 有负向前瞻，SSE 既不会被压缩也不会被缓冲）。
  app.use('/api/*', compress());

  return { extraAllowedHosts, allowedOrigins, authRateLimiter };
}
