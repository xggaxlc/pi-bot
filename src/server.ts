import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { DEFAULTS, PATHS } from './config.js';
import { createLogger } from './log.js';
import { assertPrompts } from './prompts/render.js';
import { verifyWebSocketHostOnly, verifyWebSocketUpgradeRequest } from './routes/ws-guard.js';
import { createGracefulShutdown, installCrashHandlers } from './runtime/crash.js';
import { Platform } from './runtime/platform.js';
import { attachUpgradeDispatcher } from './runtime/upgrade-dispatcher.js';
import { WorkItemsBootError } from './runtime/work-items-boot.js';
import { registerServerMiddleware, type ServerMiddlewareContext } from './server/middleware.js';
import { startServerMonitors, type ServerMonitors } from './server/monitors.js';
import { registerServerRoutes } from './server/routes.js';

// 实现已搬进 `src/routes/http.ts`（D129）；保留同名导出，`import { parseJsonBody } from './server.js'` 不变。
export { parseJsonBody } from './routes/http.js';

const log = createLogger('server');

export interface CreatedServerApp {
  readonly app: Hono;
  readonly middleware: ServerMiddlewareContext;
}

/** 构造并装配 Hono 应用（中间件先于全部路由注册，供进程启动与测试复用）。 */
export function createServerApp(platform: Platform, monitors: ServerMonitors): CreatedServerApp {
  const app = new Hono();
  const middleware = registerServerMiddleware(app);
  registerServerRoutes(app, {
    platform,
    monitors,
    authRateLimiter: middleware.authRateLimiter,
  });
  return { app, middleware };
}

const platform = new Platform();
// C1-f2 工单 D：启动闸门的退出码原样交出去（`WorkItemsBootError` 的 3 / 4 / 5）。
try {
  await platform.start();
} catch (error) {
  if (error instanceof WorkItemsBootError) {
    log.error(error.message);
    process.exit(error.exitCode);
  }
  throw error;
}

const monitors = startServerMonitors(platform);
const { maintenance } = monitors;
const { app, middleware } = createServerApp(platform, monitors);
const { extraAllowedHosts, allowedOrigins, authRateLimiter } = middleware;

// 提示词自检：名单上的 `prompts/*.md` 必须都在、剥换行后非空，缺一个就抛。
assertPrompts();

const port = DEFAULTS.port;
const hostname = process.env.PI_BOT_HOST?.trim() || undefined;
let httpServer: ReturnType<typeof serve> | undefined;
let detachUpgrade: (() => void) | undefined;
let browserExtWsClose: (() => Promise<void>) | undefined;
let kernelWsClose: (() => Promise<void>) | undefined;

// In-process tests import this module and drive `app.request()` directly; listening would bind the live port.
if (!process.env.PI_BOT_NO_SERVE) {
  const displayHost = hostname ? (hostname.includes(':') ? `[${hostname}]` : hostname) : 'localhost';
  httpServer = serve({ fetch: app.fetch, port, ...(hostname ? { hostname } : {}) }, () => {
    log.info(`listening on http://${displayHost}:${port} (data: ${PATHS.data})`);
  });
  // Allow 500 MB streaming uploads over slower/remote links without Node's default 5-minute requestTimeout.
  if ('requestTimeout' in httpServer) {
    httpServer.requestTimeout = 30 * 60 * 1000;
  }
  const DEFAULT_BODY_TIMEOUT_MS = 5 * 60 * 1000;
  const STAGE_UPLOAD_URL_RE = /^\/api\/bots\/[^/]+\/uploads\/stage(?:[?]|$)/;
  httpServer.on('request', (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
    const url = req.url ?? '';
    if (method === 'POST' && STAGE_UPLOAD_URL_RE.test(url)) return;
    const timer = setTimeout(() => {
      if (!res.headersSent) {
        res.statusCode = 408;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: '请求体超时', code: 'request_timeout' }));
      }
      req.destroy();
    }, DEFAULT_BODY_TIMEOUT_MS);
    timer.unref?.();
    const clear = () => clearTimeout(timer);
    req.once('end', clear);
    req.once('close', clear);
    res.once('close', clear);
  });
  const browserExtUpgrade = platform.browserExt.createUpgradeHandler();
  const kernelUpgrade = platform.kernel.http.createUpgradeHandler({
    verifyUpgrade: (req) =>
      verifyWebSocketUpgradeRequest(req, {
        allowedHosts: extraAllowedHosts,
        allowedOrigins,
        rateLimiter: authRateLimiter,
      }),
    verifyHostOnly: (req) => verifyWebSocketHostOnly(req, { allowedHosts: extraAllowedHosts }),
  });
  browserExtWsClose = browserExtUpgrade.close;
  kernelWsClose = kernelUpgrade.close;
  detachUpgrade = attachUpgradeDispatcher(httpServer, [
    browserExtUpgrade.handleUpgrade,
    kernelUpgrade.handleUpgrade,
  ]);
}

export { app, platform, maintenance };

const stopAll = async () => {
  monitors.stop();
  detachUpgrade?.();
  httpServer?.close();
  await kernelWsClose?.();
  await browserExtWsClose?.();
  (httpServer as { closeIdleConnections?: () => void } | undefined)?.closeIdleConnections?.();
  await platform.stop();
};
const gracefulShutdown = createGracefulShutdown({ stop: stopAll, logger: log });
process.on('SIGINT', () => void gracefulShutdown.trigger('SIGINT'));
process.on('SIGTERM', () => void gracefulShutdown.trigger('SIGTERM'));

installCrashHandlers({ stop: stopAll, logger: log });
