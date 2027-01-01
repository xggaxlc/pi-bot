import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Context as HonoContext, Hono } from 'hono';
import { WebSocketServer, type WebSocket } from 'ws';
import type { KernelPluginRegisteredRoute } from '../../contracts/kernel-plugins.js';
import { EXTENSION_ID_RE } from '../../domain/plugin-scope.js';

interface MountedApp {
  pluginId: string;
  app: Hono;
}

export interface KernelWsUpgradeServerLike {
  on(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
  off?(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
  removeListener?(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
}

export type KernelWsGuardResult =
  | { ok: true }
  | { ok: false; status: number; statusText: string; body: Record<string, unknown> };

export type KernelWsUpgradeVerifier = (req: IncomingMessage) => KernelWsGuardResult;

export interface KernelWsConnectionContext {
  req: IncomingMessage;
  url: URL;
  subPath: string;
}

export type KernelWsHandler = (ws: WebSocket, ctx: KernelWsConnectionContext) => void | Promise<void>;

export interface KernelWsMountOptions {
  /** Mount path relative to `/api/p/:pluginId` (default `'/ws'`). */
  path?: string;
  /** `'session'` enforces host + origin + auth guards; `'custom'` enforces host guard only. */
  auth?: 'session' | 'custom';
  handleProtocols?: (protocols: Set<string>, req: IncomingMessage) => string | false;
}

export interface KernelWsAttachOptions {
  verifyUpgrade?: KernelWsUpgradeVerifier;
  verifyHostOnly?: KernelWsUpgradeVerifier;
}

interface MountedWs {
  pluginId: string;
  path: string;
  auth: 'session' | 'custom';
  handler: KernelWsHandler;
  wss: WebSocketServer;
  sockets: Set<WebSocket>;
  disposed: boolean;
}

const API_PREFIX_RE = /^\/api\/p\/[^/]+/;
const WEBHOOK_PREFIX_RE = /^\/api\/webhooks\/p\/[^/]+/;
const PLUGIN_WS_PATH_RE = /^\/api\/p\/([a-z][a-z0-9-]{1,47})(\/.*)?$/;

const MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;
const CLOSE_TERMINATE_GRACE_MS = 3_000;

function normalizeWsMountPath(rawPath: string | undefined): string {
  const value = (rawPath ?? '/ws').trim();
  if (
    !value ||
    !value.startsWith('/') ||
    value.includes('\0') ||
    value.includes('\\') ||
    value.includes('?') ||
    value.includes('#') ||
    value.includes('..') ||
    value.split('').some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
  ) {
    throw new Error(`Invalid kernel plugin WebSocket path: '${rawPath ?? ''}'`);
  }
  if (value.length > 1 && value.endsWith('/')) {
    return value.replace(/\/+$/, '') || '/';
  }
  return value;
}

function writeUpgradeJsonError(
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

function disposeMountedWs(entry: MountedWs, reason: string): void {
  if (entry.disposed) return;
  entry.disposed = true;
  for (const ws of entry.sockets) {
    try {
      ws.close(1001, reason);
    } catch {
      try {
        ws.terminate();
      } catch {
        // ignore close errors
      }
    }
    const timer = setTimeout(() => {
      if (ws.readyState !== ws.CLOSED) ws.terminate();
    }, CLOSE_TERMINATE_GRACE_MS);
    timer.unref?.();
  }
  entry.sockets.clear();
  try {
    entry.wss.close();
  } catch {
    // ignore close errors
  }
}

function buildRewrittenRequest(c: HonoContext, prefixRe: RegExp): Request {
  const url = new URL(c.req.url);
  let rest = url.pathname.replace(prefixRe, '');
  if (!rest.startsWith('/')) rest = `/${rest}`;
  url.pathname = rest;

  const init: RequestInit & { duplex?: 'half' } = {
    method: c.req.method,
    headers: new Headers(c.req.raw.headers),
  };
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    init.body = c.req.raw.body;
    init.duplex = 'half';
  }
  return new Request(url.toString(), init);
}

/**
 * Dynamic HTTP, Webhook, and WebSocket route registry for Cordis Kernel Plugins.
 *
 * - Authenticated API apps mount under `/api/p/:pluginId/*` (protected by hostGuard, writeGuard, authGuard).
 * - External webhook apps mount under `/api/webhooks/p/:pluginId/*` (exempt from browser auth/CSRF).
 * - WebSocket handlers mount under `/api/p/:pluginId<path>` (default `/ws`), protected by host/origin/auth guards
 *   unless `auth: 'custom'` is explicitly requested (which still enforces host guard).
 *
 * Every mount returns a disposer AND can be bulk-removed via `removePlugin(pluginId)` on unload/reload.
 */
export class KernelHttpService {
  private readonly apiMounts = new Map<string, MountedApp>();
  private readonly webhookMounts = new Map<string, MountedApp>();
  private readonly wsMounts = new Map<string, Map<string, MountedWs>>();

  mountApi(pluginId: string, subApp: Hono): () => void {
    if (!EXTENSION_ID_RE.test(pluginId)) {
      throw new Error(`Invalid kernel plugin id for API mount: '${pluginId}'`);
    }
    const entry: MountedApp = { pluginId, app: subApp };
    this.apiMounts.set(pluginId, entry);
    return () => {
      if (this.apiMounts.get(pluginId) === entry) {
        this.apiMounts.delete(pluginId);
      }
    };
  }

  mountWebhook(pluginId: string, subApp: Hono): () => void {
    if (!EXTENSION_ID_RE.test(pluginId)) {
      throw new Error(`Invalid kernel plugin id for webhook mount: '${pluginId}'`);
    }
    const entry: MountedApp = { pluginId, app: subApp };
    this.webhookMounts.set(pluginId, entry);
    return () => {
      if (this.webhookMounts.get(pluginId) === entry) {
        this.webhookMounts.delete(pluginId);
      }
    };
  }

  mountWs(pluginId: string, handler: KernelWsHandler, options?: KernelWsMountOptions): () => void {
    if (!EXTENSION_ID_RE.test(pluginId)) {
      throw new Error(`Invalid kernel plugin id for WebSocket mount: '${pluginId}'`);
    }
    const mountPath = normalizeWsMountPath(options?.path);
    const auth = options?.auth === 'custom' ? 'custom' : 'session';
    let byPath = this.wsMounts.get(pluginId);
    if (!byPath) {
      byPath = new Map();
      this.wsMounts.set(pluginId, byPath);
    }
    const existing = byPath.get(mountPath);
    if (existing) {
      disposeMountedWs(existing, 'plugin reloaded');
    }
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_WS_PAYLOAD_BYTES,
      perMessageDeflate: false,
      ...(options?.handleProtocols ? { handleProtocols: options.handleProtocols } : {}),
    });
    const entry: MountedWs = {
      pluginId,
      path: mountPath,
      auth,
      handler,
      wss,
      sockets: new Set(),
      disposed: false,
    };
    byPath.set(mountPath, entry);
    return () => {
      const currentByPath = this.wsMounts.get(pluginId);
      if (currentByPath?.get(mountPath) === entry) {
        currentByPath.delete(mountPath);
        if (currentByPath.size === 0) {
          this.wsMounts.delete(pluginId);
        }
      }
      disposeMountedWs(entry, 'plugin unloaded');
    };
  }

  hasApi(pluginId: string): boolean {
    return this.apiMounts.has(pluginId);
  }

  hasWebhook(pluginId: string): boolean {
    return this.webhookMounts.has(pluginId);
  }

  hasWs(pluginId: string): boolean {
    const byPath = this.wsMounts.get(pluginId);
    return Boolean(byPath && byPath.size > 0);
  }

  private findWsMount(pluginId: string, restPath: string): { entry: MountedWs; subPath: string } | undefined {
    const byPath = this.wsMounts.get(pluginId);
    if (!byPath || byPath.size === 0) return undefined;
    let best: MountedWs | undefined;
    let bestLen = -1;
    for (const [mountPath, entry] of byPath) {
      const exact = restPath === mountPath;
      const prefix = mountPath === '/' ? '/' : `${mountPath}/`;
      if (exact || restPath.startsWith(prefix)) {
        if (mountPath.length > bestLen) {
          best = entry;
          bestLen = mountPath.length;
        }
      }
    }
    if (!best) return undefined;
    const subPath = best.path === '/' ? restPath : (restPath.slice(best.path.length) || '/');
    return { entry: best, subPath };
  }

  createUpgradeHandler(
    options: KernelWsAttachOptions = {},
  ): {
    handleUpgrade: (
      req: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      url: URL,
      onEstablished?: () => void,
    ) => boolean;
    close: () => Promise<void>;
  } {
    const handleUpgrade = (
      req: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      url: URL,
      onEstablished?: () => void,
    ): boolean => {
      const match = PLUGIN_WS_PATH_RE.exec(url.pathname);
      if (!match) return false;

      // Attach an error handler to the raw TCP socket immediately on matched plugin paths:
      // writeUpgradeJsonError or handleUpgrade may write to a socket the client already reset
      // (EPIPE / ECONNRESET), which otherwise raises uncaughtException and kills the host process.
      socket.on('error', () => {});

      const pluginId = match[1]!;
      const restPath = match[2] || '/';
      const found = this.findWsMount(pluginId, restPath);
      if (!found) {
        writeUpgradeJsonError(socket, 404, 'Not Found', {
          error: `插件 WebSocket 未挂载或已停用: ${pluginId}${restPath}`,
          code: 'plugin_ws_not_found',
        });
        return true;
      }

      const { entry, subPath } = found;
      const verifier = entry.auth === 'custom' ? options.verifyHostOnly : options.verifyUpgrade;
      if (verifier) {
        try {
          const guard = verifier(req);
          if (!guard.ok) {
            writeUpgradeJsonError(socket, guard.status, guard.statusText, guard.body);
            return true;
          }
        } catch {
          writeUpgradeJsonError(socket, 500, 'Internal Server Error', {
            error: 'WebSocket upgrade guard failed',
            code: 'plugin_ws_guard_error',
          });
          return true;
        }
      }

      // Never let a plugin's handleProtocols callback (or any synchronous handshake bug) escape
      // as an uncaughtException that would terminate the whole host process.
      try {
        entry.wss.handleUpgrade(req, socket, head, (ws) => {
        onEstablished?.();
        // ws emits 'error' before 'close' on malformed frames / payload overflow; without a listener
        // Node's EventEmitter would throw uncaughtException and crash the host.
        ws.on('error', () => {});
        if (entry.disposed) {
          try {
            ws.close(1001, 'plugin unloaded');
          } catch {
            ws.terminate();
          }
          return;
        }
        entry.sockets.add(ws);
        ws.once('close', () => {
          entry.sockets.delete(ws);
        });
        const failSocket = (err: unknown) => {
          if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
            try {
              const message = err instanceof Error ? err.message : String(err);
              ws.close(1011, message.slice(0, 120) || 'error');
            } catch {
              try {
                ws.terminate();
              } catch {
                // ignore
              }
            }
          }
        };
        try {
          const maybePromise = entry.handler(ws, { req, url, subPath });
          if (maybePromise && typeof maybePromise.then === 'function') {
            void maybePromise.catch(failSocket);
          }
        } catch (err) {
          failSocket(err);
        }
      });
      } catch {
        try {
          socket.destroy();
        } catch {
          // ignore socket teardown errors
        }
      }
      return true;
    };

    const close = async () => {
      const closePromises: Array<Promise<void>> = [];
      for (const byPath of this.wsMounts.values()) {
        for (const entry of byPath.values()) {
          if (entry.disposed) continue;
          entry.disposed = true;
          for (const ws of entry.sockets) {
            try {
              ws.close(1001, 'server shutting down');
            } catch {
              try {
                ws.terminate();
              } catch {
                // ignore
              }
            }
            const timer = setTimeout(() => {
              if (ws.readyState !== ws.CLOSED) ws.terminate();
            }, CLOSE_TERMINATE_GRACE_MS);
            timer.unref?.();
          }
          entry.sockets.clear();
          closePromises.push(new Promise<void>((resolve) => entry.wss.close(() => resolve())));
        }
      }
      await Promise.all(closePromises);
    };

    return { handleUpgrade, close };
  }

  attachUpgradeServer(
    server: KernelWsUpgradeServerLike,
    options: KernelWsAttachOptions = {},
  ): () => Promise<void> {
    const { handleUpgrade, close } = this.createUpgradeHandler(options);
    const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      let url: URL;
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        socket.destroy();
        return;
      }
      handleUpgrade(req, socket, head, url);
    };

    server.on('upgrade', onUpgrade);

    return async () => {
      if (typeof server.off === 'function') {
        server.off('upgrade', onUpgrade);
      } else if (typeof server.removeListener === 'function') {
        server.removeListener('upgrade', onUpgrade);
      }
      await close();
    };
  }

  removePlugin(pluginId: string): void {
    this.apiMounts.delete(pluginId);
    this.webhookMounts.delete(pluginId);
    const byPath = this.wsMounts.get(pluginId);
    if (byPath) {
      this.wsMounts.delete(pluginId);
      for (const entry of byPath.values()) {
        disposeMountedWs(entry, 'plugin unloaded');
      }
    }
  }

  routesOf(pluginId: string): KernelPluginRegisteredRoute[] {
    const out: KernelPluginRegisteredRoute[] = [];
    if (this.apiMounts.has(pluginId)) {
      out.push({ kind: 'api', prefix: `/api/p/${pluginId}` });
    }
    if (this.webhookMounts.has(pluginId)) {
      out.push({ kind: 'webhook', prefix: `/api/webhooks/p/${pluginId}` });
    }
    const byPath = this.wsMounts.get(pluginId);
    if (byPath && byPath.size > 0) {
      for (const mountPath of [...byPath.keys()].sort()) {
        out.push({ kind: 'ws', prefix: `/api/p/${pluginId}${mountPath}` });
      }
    }
    return out;
  }

  async handleApiRequest(pluginId: string, c: HonoContext): Promise<Response> {
    const mounted = this.apiMounts.get(pluginId);
    if (!mounted) {
      return c.json({ error: `插件 API 未挂载或已停用: ${pluginId}`, code: 'plugin_route_not_found' }, 404);
    }
    const req = buildRewrittenRequest(c, API_PREFIX_RE);
    return await mounted.app.fetch(req, c.env);
  }

  async handleWebhookRequest(pluginId: string, c: HonoContext): Promise<Response> {
    const mounted = this.webhookMounts.get(pluginId);
    if (!mounted) {
      return c.json({ error: `插件 Webhook 未挂载或已停用: ${pluginId}`, code: 'plugin_webhook_not_found' }, 404);
    }
    const req = buildRewrittenRequest(c, WEBHOOK_PREFIX_RE);
    return await mounted.app.fetch(req, c.env);
  }
}
