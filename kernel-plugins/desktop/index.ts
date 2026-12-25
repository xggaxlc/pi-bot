import path from 'node:path';
import type { Duplex } from 'node:stream';
import {
  Hono,
  defineKernelPlugin,
  type Context,
  type KernelWsHandler,
} from 'pi-bot/kernel';
import type {
  DesktopLogger,
  DesktopPluginConfig,
  DesktopQualityMode,
  DesktopStatus,
} from './shared/types.js';
import { normalizeVncPassword } from './server/env.js';
import { RfbBridgeSession, type DesktopWebpEncoder } from './server/rfb.js';
import { DesktopService } from './server/service.js';

export interface DesktopWsHandlerOptions {
  rfbPassword?: string;
  connectRfb?: (host: string, port: number) => Duplex;
  encodeWebp?: DesktopWebpEncoder;
  logger?: DesktopLogger;
  activeSessions?: Set<RfbBridgeSession>;
  isDisposed?: () => boolean;
}

const noopLogger: DesktopLogger = {
  info() {},
  warn() {},
};

function rejectNotStartable(c: { json: (body: unknown, status: 409) => Response }, current: DesktopStatus) {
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

export function createDesktopApi(desktop: DesktopService): Hono {
  const api = new Hono();

  api.get('/status', async (c) => {
    const status = await desktop.status();
    return c.json(status);
  });

  api.post('/start', async (c) => {
    const current = await desktop.status();
    const rejected = rejectNotStartable(c, current);
    if (rejected) return rejected;
    const result = await desktop.start();
    return c.json(result);
  });

  api.post('/stop', async (c) => {
    const result = await desktop.stop();
    return c.json(result);
  });

  api.post('/restart', async (c) => {
    const current = await desktop.status();
    const rejected = rejectNotStartable(c, current);
    if (rejected) return rejected;
    const result = await desktop.restart();
    return c.json(result);
  });

  api.post('/setup', async (c) => {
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

  return api;
}

export function createDesktopWsHandler(
  desktop: DesktopService,
  options: DesktopWsHandlerOptions = {},
): KernelWsHandler {
  const log = options.logger ?? noopLogger;
  const activeSessions = options.activeSessions ?? new Set<RfbBridgeSession>();
  const isDisposed = () => Boolean(options.isDisposed?.());

  return async (ws, { url }) => {
    if (isDisposed()) {
      ws.close(1001, 'plugin unloaded');
      return;
    }
    const rawQuality = url.searchParams.get('quality');
    let effectiveQuality: DesktopQualityMode = rawQuality === 'saver' ? 'saver' : 'hd';
    let clientClosed = false;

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
        // ignore malformed early control message
      }
    };
    ws.on('message', earlyMessageHandler);

    try {
      let status = await desktop.status();
      if (isDisposed() || clientClosed || ws.readyState !== ws.OPEN) {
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
        if (isDisposed() || clientClosed || ws.readyState !== ws.OPEN) {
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

      if (isDisposed()) {
        ws.off('message', earlyMessageHandler);
        try {
          ws.close(1001, 'plugin unloaded');
        } catch {
          // ignore
        }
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
        encodeWebp: options.encodeWebp,
        logger: log,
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
}

function parseDesktopConfig(config: DesktopPluginConfig | undefined): {
  resolution?: string;
  port?: number;
} {
  const rawRes = typeof config?.resolution === 'string' ? config.resolution.trim() : '';
  const resolution = rawRes ? rawRes : undefined;
  const rawPort = Number(config?.port);
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : undefined;
  return {
    ...(resolution ? { resolution } : {}),
    ...(port !== undefined ? { port } : {}),
  };
}

export default defineKernelPlugin<DesktopPluginConfig>({
  name: 'desktop',
  inject: ['http', 'media', 'storage'],
  apply(ctx: Context, config: DesktopPluginConfig) {
    const log = ctx.logger('desktop-plugin');
    const parsed = parseDesktopConfig(config);
    const desktopDir = ctx.storage.dataDir('desktop');
    // ctx.storage root is <DATA_DIR>/plugin-data; legacy hardcoded desktop kept files in <DATA_DIR>/desktop.
    const storageRoot = path.dirname(desktopDir);
    const legacyDesktopDir =
      path.basename(desktopDir) === 'desktop' && path.basename(storageRoot) === 'plugin-data'
        ? path.join(path.dirname(storageRoot), 'desktop')
        : undefined;
    const desktop = new DesktopService({
      desktopDir,
      ...(legacyDesktopDir ? { legacyDesktopDir } : {}),
      resolution: parsed.resolution,
      port: parsed.port,
      logger: log,
    });
    const activeSessions = new Set<RfbBridgeSession>();
    let disposed = false;

    ctx.provide('desktop', desktop);

    const disposeApi = ctx.http.mountApi('desktop', createDesktopApi(desktop));
    const disposeWs = ctx.http.mountWs(
      'desktop',
      createDesktopWsHandler(desktop, {
        encodeWebp: (rgba, width, height, quality) =>
          ctx.media.encodeRaw(rgba, {
            width,
            height,
            channels: 4,
            format: 'webp',
            removeAlpha: true,
            quality,
          }),
        logger: log,
        activeSessions,
        isDisposed: () => disposed,
      }),
      { path: '/ws', auth: 'session' },
    );

    ctx.effect(() => async () => {
      disposed = true;
      disposeWs();
      disposeApi();
      for (const session of activeSessions) {
        session.close('plugin unloading');
      }
      activeSessions.clear();
      await desktop.stop();
    });
  },
});
