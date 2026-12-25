import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Context, Hono } from 'hono';
import { WebSocketServer, type WebSocket } from 'ws';
import type { DesktopQualityMode } from '../contracts/desktop.js';
import { createLogger } from '../log.js';
import { normalizeVncPassword } from '../runtime/desktop/env.js';
import { RfbBridgeSession } from '../runtime/desktop/rfb.js';
import type { DesktopService } from '../runtime/desktop/service.js';
import {
  rejectWebSocketUpgrade,
  verifyWebSocketUpgradeRequest,
  type WsUpgradeGuardOptions,
  type WsUpgradeGuardResult,
} from './ws-guard.js';

const log = createLogger('desktop-route');

export interface DesktopWebSocketOptions extends WsUpgradeGuardOptions {
  rfbPassword?: string;
  connectRfb?: (host: string, port: number) => Duplex;
}

export interface DesktopUpgradeServerLike {
  on(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
  off?(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
  removeListener?(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
}

export type DesktopUpgradeGuardResult = WsUpgradeGuardResult;

export function verifyDesktopUpgradeRequest(
  req: IncomingMessage,
  options: DesktopWebSocketOptions = {},
): DesktopUpgradeGuardResult {
  return verifyWebSocketUpgradeRequest(req, options);
}

const rejectUpgrade = rejectWebSocketUpgrade;

function rejectNotStartable(c: Context, current: Awaited<ReturnType<DesktopService['status']>>) {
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
  return null;
}

export function registerDesktop(app: Hono, desktop: DesktopService): void {
  app.get('/api/desktop/status', async (c) => {
    const status = await desktop.status();
    return c.json(status);
  });

  app.post('/api/desktop/start', async (c) => {
    const current = await desktop.status();
    const rejected = rejectNotStartable(c, current);
    if (rejected) return rejected;
    const result = await desktop.start();
    return c.json(result);
  });

  app.post('/api/desktop/stop', async (c) => {
    const result = await desktop.stop();
    return c.json(result);
  });

  app.post('/api/desktop/restart', async (c) => {
    const current = await desktop.status();
    const rejected = rejectNotStartable(c, current);
    if (rejected) return rejected;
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
      const managedPassword = typeof desktop.getRfbPassword === 'function' ? desktop.getRfbPassword() : undefined;
      const envPassword = normalizeVncPassword(process.env.PI_BOT_DESKTOP_PASSWORD).password;
      const session = new RfbBridgeSession({
        ws,
        host: status.host || '127.0.0.1',
        port: status.port,
        password: options.rfbPassword ?? managedPassword ?? envPassword,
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
