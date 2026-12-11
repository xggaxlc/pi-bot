import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { createLogger } from '../log.js';
import { BrowserExtTokenStore, DEFAULT_PAIRING_TTL_MS } from './browser-ext-tokens.js';

const log = createLogger('browser-ext-relay');

/** 扩展 WebSocket 端点（仿 `/api/desktop/ws` 的挂法，但鉴权走配对 token 而不是登录 Cookie）。 */
export const BROWSER_EXT_WS_PATH = '/api/ext/ws';

/** 一条命令等扩展回执的上限；超时报人话让 Bot 重取快照，而不是无限等。 */
export const BROWSER_EXT_COMMAND_TIMEOUT_MS = 30_000;

export type BrowserExtCallResult =
  | { ok: true; botId: string; result: unknown }
  | { ok: false; botId: string; code: string; message: string };

export interface BrowserExtStatus {
  botId: string;
  connected: boolean;
  connectedAt?: number;
}

export interface BrowserExtRelayOptions {
  /** 配对 token 落盘文件（`PATHS.browserExtTokens`）。只存哈希。 */
  tokensFile: string;
  commandTimeoutMs?: number;
  now?: () => number;
}

export interface BrowserExtUpgradeServerLike {
  on(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
  off?(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
  removeListener?(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
}

interface PendingCommand {
  tool: string;
  resolve: (result: BrowserExtCallResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface BrowserExtConnection {
  ws: WebSocket;
  botId: string;
  connectedAt: number;
  pending: Map<string, PendingCommand>;
}

function rejectUpgrade(socket: Duplex, status: number, statusText: string, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  const response =
    `HTTP/1.1 ${status} ${statusText}\r\n` +
    'Content-Type: application/json; charset=utf-8\r\n' +
    `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
    'Connection: close\r\n' +
    '\r\n' +
    payload;
  try {
    socket.write(response);
  } catch {
    // ignore
  }
  socket.destroy();
}

/**
 * 浏览器扩展中继：一个 bot 至多一个活跃扩展连接（新连顶掉旧连），
 * 工具调用按调用方 botId 找到连接后下发 JSON 命令并等回执。
 *
 * 协议（扩展侧实现见 `tools/browser-extension/`）：
 * - 连接：`GET /api/ext/ws?token=<配对 token>&botId=<可选自报>`
 * - 服务端 → 扩展：`{kind:'command', id, tool, params}`
 * - 扩展 → 服务端：`{kind:'result', id, ok:true, result}` 或 `{kind:'result', id, ok:false, error:{code,message}}`
 */
export class BrowserExtRelay {
  readonly tokens: BrowserExtTokenStore;
  private readonly commandTimeoutMs: number;
  private readonly now: () => number;
  private readonly connections = new Map<string, BrowserExtConnection>();
  private wss: WebSocketServer | undefined;
  private seq = 0;

  constructor(options: BrowserExtRelayOptions) {
    this.tokens = new BrowserExtTokenStore(options.tokensFile, options.now);
    this.commandTimeoutMs = options.commandTimeoutMs ?? BROWSER_EXT_COMMAND_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  mintToken(botId: string, ttlMs: number = DEFAULT_PAIRING_TTL_MS): { token: string; botId: string; expiresAt: number } {
    return this.tokens.mint(botId, ttlMs);
  }

  status(botId: string): BrowserExtStatus {
    const conn = this.connections.get(botId);
    if (!conn) return { botId, connected: false };
    return { botId, connected: true, connectedAt: conn.connectedAt };
  }

  async call(
    botId: string,
    tool: string,
    params: Record<string, unknown> = {},
    options: { timeoutMs?: number } = {},
  ): Promise<BrowserExtCallResult> {
    const conn = this.connections.get(botId);
    if (!conn || conn.ws.readyState !== conn.ws.OPEN) {
      return {
        ok: false,
        botId,
        code: 'not_connected',
        message: `浏览器扩展未连接（Bot ${botId}），请在 Chrome 扩展弹窗里连接后重试。`,
      };
    }
    this.seq += 1;
    const id = `cmd_${this.seq.toString(36)}_${randomBytes(6).toString('hex')}`;
    const timeoutMs = options.timeoutMs ?? this.commandTimeoutMs;
    return new Promise<BrowserExtCallResult>((resolve) => {
      const timer = setTimeout(() => {
        conn.pending.delete(id);
        resolve({
          ok: false,
          botId,
          code: 'timeout',
          message: `浏览器扩展在 ${Math.round(timeoutMs / 1000)} 秒内没有返回 ${tool} 的结果（可能页面已导航或扩展被挂起），请重新取快照后再试。`,
        });
      }, timeoutMs);
      timer.unref?.();
      conn.pending.set(id, { tool, resolve, timer });
      try {
        conn.ws.send(JSON.stringify({ kind: 'command', id, tool, params }));
      } catch (err) {
        conn.pending.delete(id);
        clearTimeout(timer);
        resolve({
          ok: false,
          botId,
          code: 'send_failed',
          message: `向浏览器扩展下发 ${tool} 命令失败：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    });
  }

  /** 把 `/api/ext/ws` 的 upgrade 接到这台 http server 上；返回 close（摘监听并断开全部连接）。 */
  attach(server: BrowserExtUpgradeServerLike): () => Promise<void> {
    const wss = new WebSocketServer({ noServer: true });
    this.wss = wss;

    const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      let url: URL;
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        socket.destroy();
        return;
      }
      if (url.pathname !== BROWSER_EXT_WS_PATH) return;

      const token = url.searchParams.get('token') ?? '';
      const claimedBotId = url.searchParams.get('botId') ?? undefined;
      const verdict = this.tokens.verify(token, claimedBotId);
      if (!verdict.ok) {
        const status = verdict.code === 'bad_token' ? 401 : 403;
        log.warn(`rejected browser-ext WebSocket upgrade (${verdict.code})`);
        rejectUpgrade(socket, status, status === 401 ? 'Unauthorized' : 'Forbidden', {
          error: verdict.message,
          code: verdict.code,
        });
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        this.registerConnection(ws, verdict.botId);
      });
    };

    server.on('upgrade', onUpgrade);

    return async () => {
      if (typeof server.off === 'function') server.off('upgrade', onUpgrade);
      else if (typeof server.removeListener === 'function') server.removeListener('upgrade', onUpgrade);
      await this.close();
    };
  }

  async close(): Promise<void> {
    for (const conn of this.connections.values()) {
      this.failPending(conn, 'disconnected', '浏览器扩展连接已断开（服务正在关闭）。');
      try {
        conn.ws.close(1001, 'server shutting down');
      } catch {
        // ignore
      }
    }
    this.connections.clear();
    const wss = this.wss;
    this.wss = undefined;
    if (wss) {
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    }
  }

  private registerConnection(ws: WebSocket, botId: string): void {
    const previous = this.connections.get(botId);
    if (previous && previous.ws !== ws) {
      this.failPending(previous, 'replaced', '浏览器扩展连接已被新的连接顶替。');
      try {
        previous.ws.close(4001, 'replaced by a newer connection');
      } catch {
        // ignore
      }
    }
    const conn: BrowserExtConnection = { ws, botId, connectedAt: this.now(), pending: new Map() };
    this.connections.set(botId, conn);
    log.info(`browser extension connected for bot ${botId}`);

    ws.on('message', (data) => {
      let parsed: { kind?: string; id?: string; ok?: boolean; result?: unknown; error?: { code?: string; message?: string } };
      try {
        parsed = JSON.parse(
          typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data),
        );
      } catch {
        return;
      }
      if (parsed.kind !== 'result' || typeof parsed.id !== 'string') return;
      const pending = conn.pending.get(parsed.id);
      if (!pending) return;
      conn.pending.delete(parsed.id);
      clearTimeout(pending.timer);
      if (parsed.ok === true) {
        pending.resolve({ ok: true, botId, result: parsed.result });
      } else {
        pending.resolve({
          ok: false,
          botId,
          code: parsed.error?.code || 'extension_error',
          message: parsed.error?.message || `浏览器扩展执行 ${pending.tool} 失败（无详情）。`,
        });
      }
    });

    const cleanup = () => {
      if (this.connections.get(botId) === conn) this.connections.delete(botId);
      this.failPending(conn, 'disconnected', '浏览器扩展连接已断开。');
    };
    ws.once('close', cleanup);
    ws.once('error', (err) => {
      log.warn(`browser extension connection error for bot ${botId}`, err);
      cleanup();
    });

    try {
      ws.send(JSON.stringify({ kind: 'welcome', botId, serverTime: this.now() }));
    } catch {
      // ignore：对端马上会触发 close 清理
    }
  }

  private failPending(conn: BrowserExtConnection, code: string, message: string): void {
    for (const [id, pending] of conn.pending) {
      clearTimeout(pending.timer);
      pending.resolve({
        ok: false,
        botId: conn.botId,
        code,
        message: code === 'replaced' ? message : `${message}（命令 ${pending.tool} 未能执行）`,
      });
      conn.pending.delete(id);
    }
  }
}
