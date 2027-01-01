import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { DEFAULTS, PATHS } from '../config.js';
import { WorkItemsBootError } from '../db/work-items-boot.js';
import { createLogger } from '../log.js';
import { assertPrompts } from '../prompts/render.js';
import { verifyWebSocketHostOnly, verifyWebSocketUpgradeRequest } from '../routes/ws-guard.js';
import { createGracefulShutdown, installCrashHandlers } from '../runtime/crash.js';
import type { MaintenanceService } from '../runtime/maintenance.js';
import { Platform } from '../runtime/platform.js';
import { attachUpgradeDispatcher } from '../runtime/upgrade-dispatcher.js';
import { registerServerMiddleware, type ServerMiddlewareContext } from './middleware.js';
import { startServerMonitors, type ServerMonitors } from './monitors.js';
import { registerServerRoutes } from './routes.js';

const log = createLogger('server');

const DEFAULT_BODY_TIMEOUT_MS = 5 * 60 * 1000;
const STAGE_UPLOAD_URL_RE = /^\/api\/bots\/[^/]+\/uploads\/stage(?:[?]|$)/;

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

export interface ServerRuntime {
  readonly app: Hono;
  readonly platform: Platform;
  readonly monitors: ServerMonitors;
  readonly maintenance: MaintenanceService;
  readonly middleware: ServerMiddlewareContext;
  stop(started?: StartedServer): Promise<void>;
}

export interface StartedServer {
  readonly httpServer: ReturnType<typeof serve>;
  stop(): Promise<void>;
}

export interface CreateServerRuntimeOptions {
  readonly platform?: Platform;
  readonly exitOnBootError?: (exitCode: number) => never;
}

/** 启动 Platform、监控与 Hono 应用（不绑定监听端口，供测试与 `startServer` 复用）。 */
export async function createServerRuntime(options: CreateServerRuntimeOptions = {}): Promise<ServerRuntime> {
  const platform = options.platform ?? new Platform();
  // C1-f2 工单 D：启动闸门的退出码原样交出去（`WorkItemsBootError` 的 3 / 4 / 5）。
  try {
    await platform.start();
  } catch (error) {
    if (error instanceof WorkItemsBootError) {
      log.error(error.message);
      if (options.exitOnBootError) options.exitOnBootError(error.exitCode);
      process.exit(error.exitCode);
    }
    throw error;
  }

  const monitors = startServerMonitors(platform);
  const { maintenance } = monitors;
  const { app, middleware } = createServerApp(platform, monitors);

  // 提示词自检：名单上的 `prompts/*.md` 必须都在、剥换行后非空，缺一个就抛。
  assertPrompts();

  return {
    app,
    platform,
    monitors,
    maintenance,
    middleware,
    async stop(started?: StartedServer) {
      monitors.stop();
      await started?.stop();
      await platform.stop();
    },
  };
}

export interface StartServerOptions {
  readonly port?: number;
  readonly hostname?: string;
}

/** 绑定 HTTP 监听、超时守卫与 WebSocket upgrade 分发。 */
export function startServer(runtime: ServerRuntime, options: StartServerOptions = {}): StartedServer {
  const port = options.port ?? DEFAULTS.port;
  const hostname = options.hostname ?? (process.env.PI_BOT_HOST?.trim() || undefined);
  const { app, platform, middleware } = runtime;
  const { extraAllowedHosts, allowedOrigins, authRateLimiter } = middleware;

  const displayHost = hostname ? (hostname.includes(':') ? `[${hostname}]` : hostname) : 'localhost';
  const httpServer = serve({ fetch: app.fetch, port, ...(hostname ? { hostname } : {}) }, () => {
    log.info(`listening on http://${displayHost}:${port} (data: ${PATHS.data})`);
  });
  // Allow 500 MB streaming uploads over slower/remote links without Node's default 5-minute requestTimeout.
  if ('requestTimeout' in httpServer) {
    httpServer.requestTimeout = 30 * 60 * 1000;
  }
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
  const detachUpgrade = attachUpgradeDispatcher(httpServer, [
    browserExtUpgrade.handleUpgrade,
    kernelUpgrade.handleUpgrade,
  ]);

  return {
    httpServer,
    async stop() {
      detachUpgrade();
      httpServer.close();
      await kernelUpgrade.close();
      await browserExtUpgrade.close();
      (httpServer as { closeIdleConnections?: () => void }).closeIdleConnections?.();
    },
  };
}

/** 注册 SIGINT/SIGTERM 优雅停机与进程级崩溃处理器。 */
export function installServerShutdownHandlers(stopAll: () => Promise<void>): void {
  const gracefulShutdown = createGracefulShutdown({ stop: stopAll, logger: log });
  process.on('SIGINT', () => void gracefulShutdown.trigger('SIGINT'));
  process.on('SIGTERM', () => void gracefulShutdown.trigger('SIGTERM'));
  installCrashHandlers({ stop: stopAll, logger: log });
}
