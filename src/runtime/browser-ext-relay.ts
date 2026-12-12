/**
 * 浏览器扩展中继：WS 接入、资产路由、命令下发与回执等待。
 *
 * 职责边界：只管「哪条已连接资产、命令怎么送达、回执怎么回来」，不管 token
 * 签发与校验（browser-ext-tokens.ts）、不读平台文件（browser-ext-upload.ts）、
 * 不拼工具文案（plugins/browser-ext.ts）。scope/botLabel 的平台注入与模型值
 * 剤除只在本文件 call() 的 wireParams 组装处发生（单点），见 BrowserExtCallOptions。
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { createLogger } from '../log.js';
import {
  browserExtConnectionOrigin,
  normalizeBrowserExtPeerAddress,
  type BrowserExtConnectionOrigin,
} from '../domain/browser-ext-origin.js';
import { BrowserExtTokenStore, BROWSER_EXT_WS_PATH, type BrowserExtRenameResult } from './browser-ext-tokens.js';

const log = createLogger('browser-ext-relay');

export { BROWSER_EXT_WS_PATH };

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
  /** 当前连接的对端地址（仅已连接时有值，IPv4-mapped IPv6 已归一化）。 */
  remoteAddress?: string;
  /** 由 remoteAddress 派生的来源；未连接时无值。 */
  origin?: BrowserExtConnectionOrigin;
  /** 扩展上报的自身版本（`hello` 帧）；老版本扩展不上报或未连接时无值。 */
  version?: string;
}

export interface BrowserExtStatus {
  assets: BrowserExtAssetStatus[];
}

export interface BrowserExtCallOptions {
  timeoutMs?: number;
  /** 浏览器名称或资产 ID；省略时仅当恰好一个资产连接才默认用它。 */
  assetId?: string;
  /** 调用方对话作用域（扩展按此隔离工作标签页，平台注入、不可由模型伪造）。 */
  scope?: string;
  /** 调用方 Bot 显示名（扩展做标签组标题，平台注入、不可由模型伪造）。 */
  botLabel?: string;
}

export interface BrowserExtRelayOptions {
  /** 资产 token 落盘文件（`PATHS.browserExtTokens`）。只存哈希。 */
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
  remoteAddress?: string;
  /** 扩展在 `hello` 帧里上报的 `manifest.version`；老版本扩展没有这一帧。 */
  version?: string;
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
 * 浏览器扩展中继：一个浏览器资产至多一个活跃扩展连接（新连顶掉旧连），
 * 工具调用按资产路由下发 JSON 命令并等回执；调用方 Bot 不再被绑定限制，
 * 任意 Bot 都能用已连接资产（多资产时须用浏览器名称指定；assetId 仍兼容）。
 *
 * 协议（扩展侧实现见 `tools/browser-extension/`）：
 * - 连接：`GET /api/ext/ws`，资产令牌只走 WebSocket 子协议 `pibot.token.<资产 token>`
 *   （`Sec-WebSocket-Protocol`）；地址查询参数不承载令牌，查询参数里的 token 一律按无效令牌拒绝。
 * - 服务端 → 扩展：`{kind:'command', id, tool, params}`
 * - 扩展 → 服务端：`{kind:'hello', version}`（连上第一帧，报自己的 manifest.version；老版本不发）
 * - 扩展 → 服务端：`{kind:'result', id, ok:true, result}` 或 `{kind:'result', id, ok:false, error:{code,message}}`
 * 未知 `kind` 一律忽略，不断连也不报错（给未来帧留余地）。
 */
const WS_TOKEN_PROTOCOL_PREFIX = 'pibot.token.';

/** 从 `Sec-WebSocket-Protocol` 里取资产令牌：只认 `pibot.token.` 前缀的子协议项。 */
export function browserExtTokenFromProtocols(header: string | string[] | undefined): string {
  const raw = Array.isArray(header) ? header.join(',') : header ?? '';
  for (const part of raw.split(',')) {
    const protocol = part.trim();
    if (protocol.startsWith(WS_TOKEN_PROTOCOL_PREFIX)) return protocol.slice(WS_TOKEN_PROTOCOL_PREFIX.length);
  }
  return '';
}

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

  /** 弹窗登录换令牌：按扩展 instanceId 复用未撤销资产并轮换 token，或新建资产（名称由弹窗传入）。 */
  issueBrowserLoginToken(
    instanceId: string,
    label?: string,
    baseLabel?: string,
  ): { token: string; assetId: string; label: string } {
    const issued = this.tokens.issueForInstance(instanceId, label, baseLabel);
    for (const assetId of issued.evicted ?? []) {
      this.disconnectAsset(assetId, '该浏览器已被新的登录淘汰（活跃资产超过上限），请重新登录。');
    }
    return { token: issued.token, assetId: issued.assetId, label: issued.label };
  }

  /** 设置页改名：store 改名成功后同步在线连接的显示名（不影响 token 与工作标签页）。 */
  renameAsset(assetId: string, label: string): BrowserExtRenameResult {
    const result = this.tokens.rename(assetId, label);
    if (result.ok) {
      const conn = this.connections.get(assetId);
      if (conn) conn.label = result.label;
    }
    return result;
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
        remoteAddress: conn?.remoteAddress,
        origin: conn ? browserExtConnectionOrigin(conn.remoteAddress) : undefined,
        version: conn?.version,
      };
    });
    return { assets };
  }

  private openConnections(): BrowserExtConnection[] {
    return [...this.connections.values()].filter((c) => c.ws.readyState === c.ws.OPEN);
  }

  /** 供错误提示使用的已连接浏览器列表：只列名字与连接状态，不暴露 assetId。 */
  private describeAssets(conns: BrowserExtConnection[]): string {
    return conns.map((c) => `「${c.label}」（已连接）`).join('、');
  }

  /** 按名字（忽略大小写与首尾空白）找已连接浏览器；同名多条时返回全部候选。 */
  private connectionsByName(name: string): BrowserExtConnection[] {
    const wanted = name.trim().toLowerCase();
    return this.openConnections().filter((c) => c.label.trim().toLowerCase() === wanted);
  }

  async call(
    tool: string,
    params: Record<string, unknown> = {},
    options: BrowserExtCallOptions = {},
  ): Promise<BrowserExtCallResult> {
    const wanted = typeof options.assetId === 'string' ? options.assetId.trim() : '';
    let conn: BrowserExtConnection | undefined;
    if (wanted) {
      // 解析顺序：先按浏览器名称精确匹配（忽略大小写/首尾空白），再按 assetId。
      const byName = this.connectionsByName(wanted);
      if (byName.length === 1) {
        conn = byName[0];
      } else if (byName.length > 1) {
        return {
          ok: false,
          code: BROWSER_EXT_CODE_MULTIPLE_ASSETS,
          message:
            `有多个已连接浏览器同名「${wanted}」，请到设置页改名后再试。` +
            `候选：${byName.map((c) => `「${c.label}」（已连接）`).join('、')}。`,
        };
      } else {
        const byId = this.connections.get(wanted);
        if (byId && byId.ws.readyState === byId.ws.OPEN) {
          conn = byId;
        } else {
          const open = this.openConnections();
          const known = this.tokens.list().find((a) => a.assetId === wanted);
          const reason = known
            ? `浏览器「${known.label}」当前未连接`
            : `没有找到名为「${wanted}」或 ID 为 ${wanted} 的已连接浏览器`;
          return {
            ok: false,
            assetId: byId?.assetId ?? wanted,
            code: BROWSER_EXT_CODE_ASSET_NOT_CONNECTED,
            message: open.length
              ? `${reason}；当前已连接：${this.describeAssets(open)}。`
              : `${reason}，且当前没有任何浏览器在线。请在浏览器扩展弹窗里登录 pi-bot。`,
          };
        }
      }
    } else {
      const open = this.openConnections();
      if (open.length === 0) {
        return {
          ok: false,
          code: BROWSER_EXT_CODE_NOT_CONNECTED,
          message: '浏览器扩展未连接：请打开扩展弹窗，填 pi-bot 地址和登录密码连接，然后重试。',
        };
      }
      if (open.length > 1) {
        return {
          ok: false,
          code: BROWSER_EXT_CODE_MULTIPLE_ASSETS,
          message: `有多个浏览器已连接，请指定浏览器名称后重试：${this.describeAssets(open)}。`,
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
    const wss = new WebSocketServer({
      noServer: true,
      // 浏览器请求了子协议而服务端不回显会直接失败：选中并回显 `pibot.token.` 那一项。
      handleProtocols: (protocols) => {
        for (const protocol of protocols) {
          if (protocol.startsWith(WS_TOKEN_PROTOCOL_PREFIX)) return protocol;
        }
        return false;
      },
    });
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

      // 令牌只从子协议取；查询参数（含历史遗留的 token 参数）不参与校验。
      const token = browserExtTokenFromProtocols(req.headers['sec-websocket-protocol']);
      const verdict = this.tokens.verify(token);
      if (!verdict.ok) {
        const status = verdict.code === 'revoked' ? 403 : 401;
        log.warn(`rejected browser-ext WebSocket upgrade (${verdict.code})`);
        rejectUpgrade(socket, status, status === 401 ? 'Unauthorized' : 'Forbidden', {
          error: verdict.message,
          code: verdict.code,
        });
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        this.registerConnection(
          ws,
          verdict.assetId,
          verdict.label,
          normalizeBrowserExtPeerAddress(req.socket.remoteAddress),
        );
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

  private registerConnection(
    ws: WebSocket,
    assetId: string,
    label: string,
    remoteAddress?: string,
  ): void {
    const previous = this.connections.get(assetId);
    if (previous && previous.ws !== ws) {
      this.failPending(previous, 'replaced', '浏览器扩展连接已被新的连接顶替。');
      try {
        previous.ws.close(4001, 'replaced by a newer connection');
      } catch {
        // ignore
      }
    }
    const conn: BrowserExtConnection = {
      ws,
      assetId,
      label,
      connectedAt: this.now(),
      remoteAddress,
      pending: new Map(),
    };
    this.connections.set(assetId, conn);
    log.info(`browser extension connected for asset ${assetId} (${label}) from ${remoteAddress ?? 'unknown'}`);

    ws.on('message', (data) => {
      let parsed: {
        kind?: string;
        id?: string;
        ok?: boolean;
        version?: string;
        result?: unknown;
        error?: { code?: string; message?: string };
      };
      try {
        parsed = JSON.parse(
          typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data),
        );
      } catch {
        return;
      }
      if (parsed.kind === 'hello') {
        // 扩展连上后的第一帧：只记版本，不当未知命令报错。老版本扩展不发这一帧，版本留空即可。
        const version = typeof parsed.version === 'string' ? parsed.version.trim().slice(0, 32) : '';
        conn.version = version || undefined;
        if (version) log.info(`browser extension version ${version} for asset ${assetId}`);
        return;
      }
      if (parsed.kind !== 'result' || typeof parsed.id !== 'string') return;
      const pending = conn.pending.get(parsed.id);
      if (!pending) return;
      conn.pending.delete(parsed.id);
      clearTimeout(pending.timer);
      if (parsed.ok === true) {
        pending.resolve({ ok: true, assetId, label: conn.label, result: parsed.result });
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
