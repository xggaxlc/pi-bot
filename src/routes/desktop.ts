import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Hono } from 'hono';
import { WebSocketServer, type WebSocket } from 'ws';
import type { DesktopQualityMode } from '../contracts/desktop.js';
import { createLogger } from '../log.js';
import { RfbBridgeSession } from '../runtime/desktop-rfb.js';
import type { DesktopService } from '../runtime/desktop-service.js';
import {
  parseCookieValue,
  resolveConfiguredPassword,
  resolveInstanceSecret,
  verifyPassword,
  verifySessionToken,
} from './auth.js';
import { defaultAllowedHosts, isHostAllowed, normalizeHostToken } from './host-guard.js';
import { normalizeOrigin } from './write-guard.js';

const log = createLogger('desktop-route');

export interface DesktopWebSocketOptions {
  allowedHosts?: readonly string[];
  defaultHosts?: readonly string[];
  allowedOrigins?: readonly string[];
  password?: string | (() => string | undefined);
  secret?: string | (() => string);
  now?: () => number;
  rfbPassword?: string;
  connectRfb?: (host: string, port: number) => Duplex;
}

export interface DesktopUpgradeServerLike {
  on(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
  off?(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
  removeListener?(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
}

export type DesktopUpgradeGuardResult =
  | { ok: true }
  | { ok: false; status: number; statusText: string; body: Record<string, unknown> };

function toAllowedHostSet(...groups: ReadonlyArray<readonly string[] | undefined>): Set<string> {
  const set = new Set<string>();
  for (const group of groups) {
    for (const item of group ?? []) {
      const normalized = normalizeHostToken(item);
      if (normalized) set.add(normalized);
    }
  }
  return set;
}

function normalizeHostForOrigin(host: string, protocol: string): string | null {
  const raw = host.trim();
  if (!raw || /[\s/\\@?#]/.test(raw)) return null;
  try {
    return new URL(`${protocol}//${raw}`).host;
  } catch {
    return null;
  }
}

export function verifyDesktopUpgradeRequest(
  req: IncomingMessage,
  options: DesktopWebSocketOptions = {},
): DesktopUpgradeGuardResult {
  // 1. Host whitelist guard (421)
  const allowedHosts = toAllowedHostSet(options.defaultHosts ?? defaultAllowedHosts(), options.allowedHosts);
  const rawHost = req.headers.host;
  if (rawHost !== undefined && !isHostAllowed(rawHost, allowedHosts)) {
    const names = [...allowedHosts].sort();
    return {
      ok: false,
      status: 421,
      statusText: 'Misdirected Request',
      body: {
        error: `Host 不在允许列表里：${rawHost}`,
        code: 'host_not_allowed',
        host: rawHost,
        allowedHosts: names,
      },
    };
  }

  // 2. Same-origin / allowedOrigins guard when Origin header is present (403)
  const rawOrigin = req.headers.origin;
  if (rawOrigin !== undefined) {
    const normalizedOrigin = normalizeOrigin(rawOrigin);
    let originOk = false;
    if (normalizedOrigin) {
      const protocol = normalizedOrigin.slice(0, normalizedOrigin.indexOf('//'));
      const expectedHost = normalizedOrigin.slice(protocol.length + 2);
      const allowedOrigins = new Set(
        (options.allowedOrigins ?? [])
          .map((item) => normalizeOrigin(item))
          .filter((item): item is string => Boolean(item)),
      );
      if (allowedOrigins.has(normalizedOrigin)) {
        originOk = true;
      } else if (rawHost !== undefined) {
        originOk = normalizeHostForOrigin(rawHost, protocol) === expectedHost;
      }
    }
    if (!originOk) {
      return {
        ok: false,
        status: 403,
        statusText: 'Forbidden',
        body: {
          error: '跨站 WebSocket 请求被拒绝：Origin 与 Host 不一致，且不在 PI_BOT_ALLOWED_ORIGINS 白名单里',
          code: 'forbidden_origin',
        },
      };
    }
  }

  // 3. Single-password auth guard (401)
  const password = resolveConfiguredPassword(options.password);
  if (password) {
    const secret = resolveInstanceSecret(options.secret);
    const nowMs = options.now?.();
    let authenticated = false;

    const cookieToken = parseCookieValue(req.headers.cookie);
    if (cookieToken) {
      const verified = verifySessionToken(cookieToken, { password, secret, nowMs });
      if (verified.valid) {
        authenticated = true;
      }
    }

    if (!authenticated) {
      const authHeader = req.headers.authorization;
      if (typeof authHeader === 'string' && /^bearer\s+/i.test(authHeader)) {
        const bearer = authHeader.replace(/^bearer\s+/i, '').trim();
        if (bearer && verifyPassword(bearer, password)) {
          authenticated = true;
        }
      }
    }

    if (!authenticated) {
      return {
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        body: {
          error: '需要输入访问密码后继续',
          code: 'unauthorized',
        },
      };
    }
  }

  return { ok: true };
}

function rejectUpgrade(
  socket: Duplex,
  status: number,
  statusText: string,
  body: Record<string, unknown>,
): void {
  const payload = JSON.stringify(body);
  const response =
    `HTTP/1.1 ${status} ${statusText}\r\n` +
    'Content-Type: application/json; charset=utf-8\r\n' +
    `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
    'Connection: close\r\n' +
    '\r\n' +
    payload;
  try {
    socket.end(response);
  } catch {
    socket.destroy();
  }
  setTimeout(() => {
    if (!socket.destroyed) socket.destroy();
  }, 1000).unref();
}

export function registerDesktop(app: Hono, desktop: DesktopService): void {
  app.get('/api/desktop/status', async (c) => {
    const status = await desktop.status();
    return c.json(status);
  });

  app.post('/api/desktop/start', async (c) => {
    const current = await desktop.status();
    if (!current.supported) {
      return c.json(
        {
          error: current.message || '当前平台不支持内置远程桌面',
          code: 'desktop_unsupported',
          status: current,
        },
        409,
      );
    }
    if (!current.installed) {
      return c.json(
        {
          error: '尚未安装轻量桌面运行环境',
          code: 'desktop_not_installed',
          status: current,
        },
        409,
      );
    }
    const result = await desktop.start();
    return c.json(result);
  });

  app.post('/api/desktop/stop', async (c) => {
    const result = await desktop.stop();
    return c.json(result);
  });

  app.post('/api/desktop/restart', async (c) => {
    const result = await desktop.restart();
    return c.json(result);
  });

  app.post('/api/desktop/setup', async (c) => {
    const current = await desktop.status();
    if (current.platform !== 'linux') {
      return c.json(
        {
          error: current.message || '当前平台不支持自动安装桌面组件',
          code: 'desktop_setup_unsupported',
          installCommand: current.installCommand,
        },
        409,
      );
    }
    if (!current.passwordlessSudo) {
      return c.json(
        {
          error: '需要免密 sudo 权限才能在网页端一键安装，请在终端运行安装命令',
          code: 'sudo_password_required',
          installCommand: current.installCommand,
        },
        409,
      );
    }
    const setup = await desktop.runSetup();
    return c.json({ ok: true, setup });
  });
}

export interface DesktopWebSocketHandle {
  wss: WebSocketServer;
  close: () => Promise<void>;
}

export function attachDesktopWebSocket(
  server: DesktopUpgradeServerLike,
  desktop: DesktopService,
  options: DesktopWebSocketOptions = {},
): DesktopWebSocketHandle {
  const wss = new WebSocketServer({ noServer: true });
  const activeSessions = new Set<RfbBridgeSession>();

  const handleClient = async (ws: WebSocket, initialQuality: DesktopQualityMode) => {
    let clientClosed = false;
    let effectiveQuality: DesktopQualityMode = initialQuality;
    ws.once('close', () => {
      clientClosed = true;
    });

    const earlyMessageHandler = (data: unknown, isBinary?: boolean) => {
      if (isBinary) return;
      try {
        const text =
          typeof data === 'string'
            ? data
            : Buffer.isBuffer(data)
              ? data.toString('utf8')
              : String(data);
        const parsed = JSON.parse(text) as { type?: string; mode?: string };
        if (parsed?.type === 'quality' && (parsed.mode === 'hd' || parsed.mode === 'saver')) {
          effectiveQuality = parsed.mode;
        }
      } catch {
        // ignore
      }
    };
    ws.on('message', earlyMessageHandler);

    try {
      let status = await desktop.status();
      if (clientClosed || ws.readyState !== ws.OPEN) {
        ws.off('message', earlyMessageHandler);
        return;
      }

      if (!status.supported) {
        ws.off('message', earlyMessageHandler);
        ws.send(JSON.stringify({ type: 'error', message: status.message, code: 'desktop_unsupported' }));
        ws.close(1011, 'unsupported');
        return;
      }
      if (!status.installed) {
        ws.off('message', earlyMessageHandler);
        ws.send(JSON.stringify({ type: 'error', message: '尚未安装轻量桌面运行环境', code: 'desktop_not_installed' }));
        ws.close(1011, 'not installed');
        return;
      }

      if (!status.running && status.managed) {
        const started = await desktop.start();
        status = started.status;
        if (clientClosed || ws.readyState !== ws.OPEN) {
          ws.off('message', earlyMessageHandler);
          return;
        }
        if (!started.ok || !status.running) {
          ws.off('message', earlyMessageHandler);
          ws.send(JSON.stringify({ type: 'error', message: status.message || '桌面启动失败', code: 'desktop_start_failed' }));
          ws.close(1011, 'start failed');
          return;
        }
      }

      if (!status.running) {
        ws.off('message', earlyMessageHandler);
        ws.send(JSON.stringify({ type: 'error', message: status.message || '桌面未运行', code: 'desktop_not_running' }));
        ws.close(1011, 'not running');
        return;
      }

      ws.off('message', earlyMessageHandler);
      const managedPassword =
        typeof (desktop as { getRfbPassword?: () => string | undefined }).getRfbPassword === 'function'
          ? (desktop as { getRfbPassword: () => string | undefined }).getRfbPassword()
          : undefined;
      const session = new RfbBridgeSession({
        ws,
        host: status.host || '127.0.0.1',
        port: status.port,
        password: options.rfbPassword ?? process.env.PI_BOT_DESKTOP_PASSWORD ?? managedPassword,
        quality: effectiveQuality,
        connect: options.connectRfb,
      });

      activeSessions.add(session);
      ws.once('close', () => {
        activeSessions.delete(session);
      });
      session.start();
    } catch (err) {
      ws.off('message', earlyMessageHandler);
      const message = err instanceof Error ? err.message : String(err);
      log.warn('desktop WebSocket connection failed', err);
      if (ws.readyState === ws.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'error', message }));
          ws.close(1011, 'error');
        } catch {
          // ignore
        }
      }
    }
  };

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let url: URL;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== '/api/desktop/ws') return;

    const guard = verifyDesktopUpgradeRequest(req, options);
    if (!guard.ok) {
      log.warn(`rejected desktop WebSocket upgrade (${guard.status} ${guard.body.code ?? ''})`);
      rejectUpgrade(socket, guard.status, guard.statusText, guard.body);
      return;
    }

    const rawQuality = url.searchParams.get('quality');
    const quality: DesktopQualityMode = rawQuality === 'saver' ? 'saver' : 'hd';

    wss.handleUpgrade(req, socket, head, (ws) => {
      void handleClient(ws, quality);
    });
  };

  server.on('upgrade', onUpgrade);

  const close = async () => {
    if (typeof server.off === 'function') {
      server.off('upgrade', onUpgrade);
    } else if (typeof server.removeListener === 'function') {
      server.removeListener('upgrade', onUpgrade);
    }
    for (const session of activeSessions) {
      session.close('server shutting down');
    }
    activeSessions.clear();
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
  };

  return { wss, close };
}
