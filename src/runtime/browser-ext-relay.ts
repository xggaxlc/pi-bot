/**
 * 浏览器扩展中继：WS 接入、资产路由、命令下发与回执等待。
 *
 * 职责边界：只管「哪条已连接资产、命令怎么送达、回执怎么回来」，不管 token
 * 铸造校验（browser-ext-tokens.ts）、不读平台文件（browser-ext-upload.ts）、
 * 不拼工具文案（plugins/browser-ext.ts）。scope/botLabel 的平台注入与模型值
 * 剤除只在本文件 call() 的 wireParams 组装处发生（单点），见 BrowserExtCallOptions。
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { createLogger } from '../log.js';
import {
  BrowserExtTokenStore,
  BROWSER_EXT_PAIRING_TTL_MS,
  type BrowserExtPairingState,
} from './browser-ext-tokens.js';
import type { BrowserExtTunnelManager } from './browser-ext-tunnels.js';

const log = createLogger('browser-ext-relay');

/** 扩展 WebSocket 端点（仿 `/api/desktop/ws` 的挂法，但鉴权走配对 token 而不是登录 Cookie）。 */
export const BROWSER_EXT_WS_PATH = '/api/ext/ws';

/** 一条命令等扩展回执的上限；超时报人话让 Bot 重取快照，而不是无限等。 */
export const BROWSER_EXT_COMMAND_TIMEOUT_MS = 30_000;

/** 中继产生的错误码（单点定义；扩展侧回传的 code 原样透传，缺省时用 extension_error）。 */
export const BROWSER_EXT_CODE_ASSET_NOT_CONNECTED = 'asset_not_connected';
export const BROWSER_EXT_CODE_NOT_CONNECTED = 'not_connected';
export const BROWSER_EXT_CODE_MULTIPLE_ASSETS = 'multiple_assets';
export const BROWSER_EXT_CODE_TIMEOUT = 'timeout';
export const BROWSER_EXT_CODE_SEND_FAILED = 'send_failed';
export const BROWSER_EXT_CODE_EXTENSION_ERROR = 'extension_error';

export type BrowserExtCallResult =
  | { ok: true; assetId: string; label?: string; result: unknown }
  | { ok: false; assetId?: string; code: string; message: string };

export interface BrowserExtAssetStatus {
  assetId: string;
  label: string;
  connected: boolean;
  connectedAt?: number;
  createdAt: number;
  lastSeenAt: number;
  revoked: boolean;
  /** 远程资产绑定机器；本机资产不带该字段。 */
  machineId?: string;
  /** 远程资产标签。 */
  tag?: string;
  /** 远程资产启用状态；本机资产不带该字段。 */
  enabled?: boolean;
  /** 远程资产配对状态；本机资产不带该字段。 */
  pairingState?: BrowserExtPairingState;
  /** 平台分配的远程映射端口（目标机 loopback）。 */
  tunnelPort?: number;
  /** 最近一次隧道/配对错误（用户可读）。 */
  lastError?: string;
}

export interface BrowserExtStatus {
  assets: BrowserExtAssetStatus[];
}

export interface BrowserExtCallOptions {
  timeoutMs?: number;
  /** 指定浏览器资产；省略时仅当恰好一个资产连接才默认用它。 */
  assetId?: string;
  /** 调用方对话作用域（扩展按此隔离工作标签页，平台注入、不可由模型伪造）。 */
  scope?: string;
  /** 调用方 Bot 显示名（扩展做标签组标题，平台注入、不可由模型伪造）。 */
  botLabel?: string;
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
  assetId: string;
  label: string;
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

function hostParts(hostHeader: string | undefined): { hostname?: string; port?: number } {
  const raw = (hostHeader ?? '').trim();
  if (!raw) return {};
  try {
    const url = new URL(`http://${raw}`);
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    return { hostname, port: url.port ? Number(url.port) : 80 };
  } catch {
    return {};
  }
}

/**
 * 浏览器扩展中继：一个浏览器资产至多一个活跃扩展连接（新连顶掉旧连），
 * 工具调用按资产路由下发 JSON 命令并等回执；调用方 Bot 不再被绑定限制，
 * 任意 Bot 都能用已连接资产（多资产时须用 assetId 指定）。
 *
 * 协议（扩展侧实现见 `tools/browser-extension/`）：
 * - 连接：`GET /api/ext/ws?token=<资产 token>`
 * - 服务端 → 扩展：`{kind:'command', id, tool, params}`
 * - 扩展 → 服务端：`{kind:'result', id, ok:true, result}` 或 `{kind:'result', id, ok:false, error:{code,message}}`
 */
export class BrowserExtRelay {
  readonly tokens: BrowserExtTokenStore;
  /** 远程浏览器隧道管理器；由 platform-wiring 注入，本机资产不依赖。 */
  tunnels?: BrowserExtTunnelManager;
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

  mintAsset(label?: string): { token: string; assetId: string; label: string } {
    return this.tokens.mintAsset(label);
  }

  mintPairing(label?: string, ttlMs: number = BROWSER_EXT_PAIRING_TTL_MS): { token: string; assetId: string; label: string; expiresAt: number } {
    return this.tokens.mintPairing(label, ttlMs);
  }

  /** 同一浏览器重配：按旧 token 哈希复用本机资产记录并轮换 token。 */
  reusePairingAsset(
    previousToken: string,
    previousAssetId?: string,
    ttlMs: number = BROWSER_EXT_PAIRING_TTL_MS,
  ): { token: string; assetId: string; label: string; expiresAt: number } | undefined {
    return this.tokens.reusePairingAsset(previousToken, previousAssetId, ttlMs);
  }

  /** 为预建的远程资产铸造一次性配对 token（绑定既有 assetId，不新建资产）。 */
  mintPairingForAsset(
    assetId: string,
    ttlMs: number = BROWSER_EXT_PAIRING_TTL_MS,
  ): { token: string; assetId: string; label: string; expiresAt: number } | undefined {
    return this.tokens.mintPairingForAsset(assetId, ttlMs);
  }

  /** 断开指定资产的扩展连接（停用/删除/撤销时用）；返回是否有活动连接。 */
  disconnectAsset(assetId: string, message = '该浏览器资产连接已断开。'): boolean {
    const conn = this.connections.get(assetId);
    if (!conn) return false;
    this.failPending(conn, 'disconnected', message);
    this.connections.delete(assetId);
    try {
      conn.ws.close(4403, 'asset disconnected');
    } catch {
      // ignore
    }
    return true;
  }

  /** 删除资产：断开现有连接并移除记录（旧 token 随之失效）。 */
  forgetAsset(assetId: string): boolean {
    this.disconnectAsset(assetId, '该浏览器资产已删除，连接已断开。');
    return this.tokens.delete(assetId);
  }

  /** 撤销资产：token 立即失效，现有连接同步断开。 */
  revokeAsset(assetId: string): boolean {
    const revoked = this.tokens.revoke(assetId);
    if (!revoked) return false;
    this.disconnectAsset(assetId, '该浏览器资产已被撤销，连接已断开。');
    return true;
  }

  status(): BrowserExtStatus {
    const assets: BrowserExtAssetStatus[] = this.tokens.list().map((a) => {
      const conn = this.connections.get(a.assetId);
      return {
        assetId: a.assetId,
        label: a.label,
        connected: !!conn && a.revokedAt == null,
        connectedAt: conn?.connectedAt,
        createdAt: a.createdAt,
        lastSeenAt: a.lastSeenAt,
        revoked: a.revokedAt != null,
        ...(a.machineId != null ? { machineId: a.machineId } : {}),
        ...(a.tag != null ? { tag: a.tag } : {}),
        ...(a.machineId != null ? { enabled: a.enabled !== false } : {}),
        ...(a.pairingState != null ? { pairingState: a.pairingState } : {}),
        ...(a.tunnelPort != null ? { tunnelPort: a.tunnelPort } : {}),
        ...(a.lastError != null ? { lastError: a.lastError } : {}),
      };
    });
    return { assets };
  }

  private openConnections(): BrowserExtConnection[] {
    return [...this.connections.values()].filter((c) => c.ws.readyState === c.ws.OPEN);
  }

  private describeAssets(conns: BrowserExtConnection[]): string {
    return conns.map((c) => `${c.assetId}「${c.label}」`).join('、');
  }

  async call(
    tool: string,
    params: Record<string, unknown> = {},
    options: BrowserExtCallOptions = {},
  ): Promise<BrowserExtCallResult> {
    const wanted = typeof options.assetId === 'string' ? options.assetId.trim() : '';
    let conn: BrowserExtConnection | undefined;
    if (wanted) {
      conn = this.connections.get(wanted);
      if (!conn || conn.ws.readyState !== conn.ws.OPEN) {
        const open = this.openConnections();
        return {
          ok: false,
          assetId: wanted,
          code: BROWSER_EXT_CODE_ASSET_NOT_CONNECTED,
          message: open.length
            ? `浏览器资产 ${wanted} 未连接（当前已连接：${this.describeAssets(open)}）。`
            : `浏览器资产 ${wanted} 未连接，且当前没有任何浏览器资产在线。请在平台网页点「连接此浏览器」完成配对。`,
        };
      }
    } else {
      const open = this.openConnections();
      if (open.length === 0) {
        return {
          ok: false,
          code: BROWSER_EXT_CODE_NOT_CONNECTED,
          message: '浏览器扩展未连接：请在平台网页里点「连接此浏览器」完成配对（或打开扩展弹窗确认已连接），然后重试。',
        };
      }
      if (open.length > 1) {
        return {
          ok: false,
          code: BROWSER_EXT_CODE_MULTIPLE_ASSETS,
          message: `有多个浏览器资产已连接，请指定 assetId 后重试：${this.describeAssets(open)}。`,
        };
      }
      conn = open[0];
    }
    const { assetId, label } = conn;
    // 平台注入单点：scope/botLabel 只由 options（平台侧）写入 wire，模型经 params 自传的值在此被覆盖/剤除；assetId 只用于路由、永不下发。
    const wireParams: Record<string, unknown> = { ...params };
    if (options.scope !== undefined) wireParams.scope = options.scope;
    if (typeof options.botLabel === 'string' && options.botLabel) wireParams.botLabel = options.botLabel;
    else delete wireParams.botLabel;
    delete wireParams.assetId;
    this.seq += 1;
    const id = `cmd_${this.seq.toString(36)}_${randomBytes(6).toString('hex')}`;
    const timeoutMs = options.timeoutMs ?? this.commandTimeoutMs;
    return new Promise<BrowserExtCallResult>((resolve) => {
      const timer = setTimeout(() => {
        conn!.pending.delete(id);
        resolve({
          ok: false,
          assetId,
          code: BROWSER_EXT_CODE_TIMEOUT,
          message: `浏览器扩展在 ${Math.round(timeoutMs / 1000)} 秒内没有返回 ${tool} 的结果（可能页面已导航或扩展被挂起），请重新取快照后再试。`,
        });
      }, timeoutMs);
      timer.unref?.();
      conn!.pending.set(id, { tool, resolve, timer });
      try {
        conn!.ws.send(JSON.stringify({ kind: 'command', id, tool, params: wireParams }));
      } catch (err) {
        conn!.pending.delete(id);
        clearTimeout(timer);
        resolve({
          ok: false,
          assetId,
          code: BROWSER_EXT_CODE_SEND_FAILED,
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
      const { hostname, port: hostPort } = hostParts(req.headers.host);
      const remoteAddress = (socket as Duplex & { remoteAddress?: string }).remoteAddress;
      const verdict = this.tokens.verify(token, { hostname, hostPort, remoteAddress });
      if (!verdict.ok) {
        const status =
          verdict.code === 'revoked' || verdict.code === 'disabled' || verdict.code === 'port_mismatch'
            ? 403
            : verdict.code === 'tunnel_not_ready'
              ? 503
              : 401;
        log.warn(`rejected browser-ext WebSocket upgrade (${verdict.code})`);
        rejectUpgrade(socket, status, status === 401 ? 'Unauthorized' : status === 503 ? 'Service Unavailable' : 'Forbidden', {
          error: verdict.message,
          code: verdict.code,
        });
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        this.registerConnection(ws, verdict.assetId, verdict.label);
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
    await this.tunnels?.stop();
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

  private registerConnection(ws: WebSocket, assetId: string, label: string): void {
    const previous = this.connections.get(assetId);
    if (previous && previous.ws !== ws) {
      this.failPending(previous, 'replaced', '浏览器扩展连接已被新的连接顶替。');
      try {
        previous.ws.close(4001, 'replaced by a newer connection');
      } catch {
        // ignore
      }
    }
    const conn: BrowserExtConnection = { ws, assetId, label, connectedAt: this.now(), pending: new Map() };
    this.connections.set(assetId, conn);
    log.info(`browser extension connected for asset ${assetId} (${label})`);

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
        pending.resolve({ ok: true, assetId, label, result: parsed.result });
      } else {
        pending.resolve({
          ok: false,
          assetId,
          code: parsed.error?.code || BROWSER_EXT_CODE_EXTENSION_ERROR,
          message: parsed.error?.message || `浏览器扩展执行 ${pending.tool} 失败（无详情）。`,
        });
      }
    });

    const cleanup = () => {
      if (this.connections.get(assetId) === conn) this.connections.delete(assetId);
      this.failPending(conn, 'disconnected', '浏览器扩展连接已断开。');
    };
    ws.once('close', cleanup);
    ws.once('error', (err) => {
      log.warn(`browser extension connection error for asset ${assetId}`, err);
      cleanup();
    });

    try {
      ws.send(JSON.stringify({ kind: 'welcome', assetId, label, serverTime: this.now() }));
    } catch {
      // ignore：对端马上会触发 close 清理
    }
  }

  private failPending(conn: BrowserExtConnection, code: string, message: string): void {
    for (const [id, pending] of conn.pending) {
      clearTimeout(pending.timer);
      pending.resolve({
        ok: false,
        assetId: conn.assetId,
        code,
        message: code === 'replaced' ? message : `${message}（命令 ${pending.tool} 未能执行）`,
      });
      conn.pending.delete(id);
    }
  }
}
