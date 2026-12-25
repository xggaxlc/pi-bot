import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { DesktopLogger, DesktopQualityMode } from '../shared/types.js';
import { vncDesEncrypt } from './des.js';
import {
  assertMaxRfbLength,
  buildClientCutText,
  buildFramebufferUpdateRequest,
  buildKeyEvent,
  buildPointerEvent,
  buildSetEncodings,
  buildSetPixelFormat,
  charToKeysym,
  decodeWsMessageText,
  detachListener,
  DIRTY_RECT_FORMAT_RAW_RGBA,
  DIRTY_RECT_FORMAT_WEBP,
  encodeDirtyRectPacket,
  MAX_RFB_COLOUR_MAP_ENTRIES,
  MAX_RFB_CUT_TEXT_BYTES,
  MAX_RFB_NAME_BYTES,
  MAX_RFB_REASON_BYTES,
  MAX_RFB_RECT_BYTES,
  MAX_WS_BACKPRESSURE_RETRIES,
  parseRfbVersion,
  QUALITY_PRESETS,
  RFB_ENCODING_COPYRECT,
  RFB_ENCODING_DESKTOP_SIZE,
  RFB_ENCODING_RAW,
  RfbStreamReader,
  WS_BACKPRESSURE_HIGH_WATER_BYTES,
  WS_BACKPRESSURE_LOW_WATER_BYTES,
  WS_BACKPRESSURE_POLL_MS,
} from './rfb-wire.js';

export {
  desEncryptBlock,
  encodeVncPasswordFile,
  vncDesEncrypt,
} from './des.js';
export {
  buildClientCutText,
  buildFramebufferUpdateRequest,
  buildKeyEvent,
  buildPointerEvent,
  buildSetEncodings,
  buildSetPixelFormat,
  charToKeysym,
  DIRTY_RECT_FORMAT_RAW_RGBA,
  DIRTY_RECT_FORMAT_WEBP,
  DIRTY_RECT_MAGIC,
  encodeDirtyRectPacket,
  MAX_RFB_COLOUR_MAP_ENTRIES,
  MAX_RFB_CUT_TEXT_BYTES,
  MAX_RFB_NAME_BYTES,
  MAX_RFB_REASON_BYTES,
  MAX_RFB_RECT_BYTES,
  MAX_WS_BACKPRESSURE_RETRIES,
  parseRfbVersion,
  QUALITY_PRESETS,
  RFB_ENCODING_COPYRECT,
  RFB_ENCODING_DESKTOP_SIZE,
  RFB_ENCODING_RAW,
  RfbStreamReader,
  WS_BACKPRESSURE_HIGH_WATER_BYTES,
  WS_BACKPRESSURE_LOW_WATER_BYTES,
  WS_BACKPRESSURE_POLL_MS,
} from './rfb-wire.js';

const noopLogger: DesktopLogger = {
  info() {},
  warn() {},
};

export type DesktopWebpEncoder = (
  rgba: Buffer,
  width: number,
  height: number,
  quality: number,
) => Promise<Buffer>;

export interface RfbWebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string | Buffer | Uint8Array, options?: { binary?: boolean }): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (data: unknown, isBinary?: boolean) => void): unknown;
  on(event: 'close', listener: (code?: number, reason?: unknown) => void): unknown;
  on(event: 'error', listener: (err: unknown) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
}

export interface RfbBridgeOptions {
  ws: RfbWebSocketLike;
  host?: string;
  port: number;
  password?: string;
  quality?: DesktopQualityMode;
  connect?: (host: string, port: number) => Duplex;
  stream?: Duplex;
  encodeWebp?: DesktopWebpEncoder;
  logger?: DesktopLogger;
}

export class RfbBridgeSession {
  private readonly ws: RfbWebSocketLike;
  private readonly host: string;
  private readonly port: number;
  private readonly password: string | undefined;
  private readonly connectFn: (host: string, port: number) => Duplex;
  private readonly injectedStream: Duplex | undefined;
  private readonly encodeWebp: DesktopWebpEncoder | undefined;
  private readonly log: DesktopLogger;

  private quality: DesktopQualityMode;
  private stream: Duplex | null = null;
  private reader: RfbStreamReader | null = null;
  private width = 0;
  private height = 0;
  private initialized = false;
  private started = false;
  private closed = false;
  private frameTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingUpdateInFlight = false;
  private pendingNonIncrementalInFlight = false;
  private pendingFullUpdate = false;
  private backpressurePaused = false;

  private wsMessageListener: ((data: unknown, isBinary?: boolean) => void) | null = null;
  private wsCloseListener: ((code?: number, reason?: unknown) => void) | null = null;
  private wsErrorListener: ((err: unknown) => void) | null = null;

  constructor(options: RfbBridgeOptions) {
    this.ws = options.ws;
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port;
    this.password = options.password;
    this.quality = options.quality === 'saver' ? 'saver' : 'hd';
    this.connectFn = options.connect ?? ((host, port) => net.createConnection({ host, port }));
    this.injectedStream = options.stream;
    this.encodeWebp = options.encodeWebp;
    this.log = options.logger ?? noopLogger;
  }

  getQuality(): DesktopQualityMode {
    return this.quality;
  }

  getDimensions(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  start(): void {
    if (this.started || this.closed) return;
    this.started = true;

    this.wsMessageListener = (data, isBinary) => {
      if (isBinary) return;
      this.handleWsMessage(decodeWsMessageText(data));
    };
    this.wsCloseListener = () => {
      this.close();
    };
    this.wsErrorListener = (err) => {
      this.log.warn('desktop WebSocket error', err);
      this.close();
    };

    this.ws.on('message', this.wsMessageListener);
    this.ws.on('close', this.wsCloseListener);
    this.ws.on('error', this.wsErrorListener);

    const stream = this.injectedStream ?? this.connectFn(this.host, this.port);
    this.stream = stream;
    this.reader = new RfbStreamReader(stream);

    void this.runProtocolLoop(stream, this.reader);
  }

  close(reason?: string): void {
    if (this.closed) return;
    this.closed = true;

    if (this.frameTimer) {
      clearTimeout(this.frameTimer);
      this.frameTimer = null;
    }

    if (this.wsMessageListener) {
      detachListener(this.ws, 'message', this.wsMessageListener);
      this.wsMessageListener = null;
    }
    if (this.wsCloseListener) {
      detachListener(this.ws, 'close', this.wsCloseListener);
      this.wsCloseListener = null;
    }
    if (this.wsErrorListener) {
      detachListener(this.ws, 'error', this.wsErrorListener);
      this.wsErrorListener = null;
    }

    if (this.reader) {
      this.reader.abort(new Error(reason || 'Session closed'));
    }

    if (this.stream) {
      try {
        if (typeof (this.stream as { destroy?: () => void }).destroy === 'function') {
          (this.stream as { destroy: () => void }).destroy();
        } else {
          this.stream.end();
        }
      } catch {
        // ignore stream teardown errors
      }
      this.stream = null;
    }

    if (this.ws.readyState === 1 || this.ws.readyState === 0) {
      try {
        this.ws.close(1000, reason ?? 'closed');
      } catch {
        // ignore ws close errors
      }
    }
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (this.closed || this.ws.readyState !== 1) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch {
      this.close();
    }
  }

  private sendBinary(buf: Buffer): void {
    if (this.closed || this.ws.readyState !== 1) return;
    try {
      this.ws.send(buf, { binary: true });
    } catch {
      this.close();
    }
  }

  private writeRfb(buf: Buffer): void {
    if (this.closed || !this.stream) return;
    try {
      this.stream.write(buf);
    } catch {
      this.close('RFB write failed');
    }
  }

  private async runProtocolLoop(stream: Duplex, reader: RfbStreamReader): Promise<void> {
    try {
      // 1. Version handshake
      const bannerBuf = await reader.readBytes(12);
      const version = parseRfbVersion(bannerBuf.toString('ascii'));
      stream.write(version.reply);

      // 2. Security negotiation
      if (version.minor === 3) {
        const secType = await reader.readUInt32BE();
        if (secType === 0) {
          const reasonLen = await reader.readUInt32BE();
          assertMaxRfbLength(reasonLen, MAX_RFB_REASON_BYTES, 'security reason length');
          const reason = (await reader.readBytes(reasonLen)).toString('utf8');
          throw new Error(`RFB security rejected: ${reason || 'unknown'}`);
        } else if (secType === 1) {
          // RFB 3.3 None has no SecurityResult
        } else if (secType === 2) {
          await this.performVncAuth(stream, reader);
          const result = await reader.readUInt32BE();
          if (result !== 0) {
            throw new Error('VNC authentication failed');
          }
        } else {
          throw new Error(`Unsupported RFB 3.3 security type: ${secType}`);
        }
      } else {
        const count = await reader.readUInt8();
        if (count === 0) {
          const reasonLen = await reader.readUInt32BE();
          assertMaxRfbLength(reasonLen, MAX_RFB_REASON_BYTES, 'security reason length');
          const reason = (await reader.readBytes(reasonLen)).toString('utf8');
          throw new Error(`RFB security rejected: ${reason || 'unknown'}`);
        }
        const types = [...(await reader.readBytes(count))];
        let chosen: number | undefined;
        if (this.password && types.includes(2)) {
          chosen = 2;
        } else if (types.includes(1)) {
          chosen = 1;
        } else if (types.includes(2)) {
          chosen = 2;
        }
        if (chosen === undefined) {
          if (types.some((t) => t === 30 || t === 33 || t === 35 || t === 36)) {
            throw new Error(
              `Unsupported RFB security types: [${types.join(', ')}]（macOS 屏幕共享当前仅开启了 Apple 私有认证，请在「系统设置 → 通用 → 共享 → 屏幕共享 → 电脑设置…」中勾选「VNC 显示器可以使用密码控制屏幕」并配置 PI_BOT_DESKTOP_PASSWORD）`,
            );
          }
          throw new Error(`Unsupported RFB security types: [${types.join(', ')}]`);
        }
        stream.write(Buffer.from([chosen]));
        if (chosen === 2) {
          await this.performVncAuth(stream, reader);
        }
        if (version.minor === 8 || chosen === 2) {
          const result = await reader.readUInt32BE();
          if (result !== 0) {
            let reason = 'VNC authentication failed';
            if (version.minor === 8) {
              const reasonLen = await reader.readUInt32BE();
              assertMaxRfbLength(reasonLen, MAX_RFB_REASON_BYTES, 'auth failure reason length');
              if (reasonLen > 0) {
                reason = (await reader.readBytes(reasonLen)).toString('utf8');
              }
            }
            if (chosen === 2 && !this.password) {
              reason = `${reason}（未配置 VNC 密码，请设置环境变量 PI_BOT_DESKTOP_PASSWORD）`;
            }
            throw new Error(reason);
          }
        }
      }

      // 3. ClientInit (shared = 1) & ServerInit
      stream.write(Buffer.from([1]));
      const serverInit = await reader.readBytes(24);
      this.width = serverInit.readUInt16BE(0);
      this.height = serverInit.readUInt16BE(2);
      const nameLen = serverInit.readUInt32BE(20);
      assertMaxRfbLength(nameLen, MAX_RFB_NAME_BYTES, 'desktop name length');
      const name = (await reader.readBytes(nameLen)).toString('utf8');

      // 4. Configure RGBA pixel format & supported encodings
      stream.write(buildSetPixelFormat());
      stream.write(buildSetEncodings([RFB_ENCODING_RAW, RFB_ENCODING_COPYRECT, RFB_ENCODING_DESKTOP_SIZE]));

      this.initialized = true;
      this.sendJson({
        type: 'ready',
        width: this.width,
        height: this.height,
        name,
        quality: this.quality,
      });

      // 5. Initial full framebuffer request
      this.requestUpdate(false);

      // 6. Server-to-client message loop
      while (!this.closed) {
        const msgType = await reader.readUInt8();
        if (msgType === 0) {
          await this.handleFramebufferUpdate(reader);
        } else if (msgType === 1) {
          await reader.readBytes(3);
          const count = await reader.readUInt16BE();
          assertMaxRfbLength(count, MAX_RFB_COLOUR_MAP_ENTRIES, 'colour map entry count');
          await reader.readBytes(count * 6);
        } else if (msgType === 2) {
          // Bell
        } else if (msgType === 3) {
          await reader.readBytes(3);
          const len = await reader.readUInt32BE();
          assertMaxRfbLength(len, MAX_RFB_CUT_TEXT_BYTES, 'ServerCutText length');
          await reader.readBytes(len);
        } else {
          throw new Error(`Unsupported RFB server message type: ${msgType}`);
        }
      }
    } catch (err) {
      if (!this.closed) {
        const message = err instanceof Error ? err.message : String(err);
        this.log.warn(`RFB bridge error (${this.host}:${this.port}): ${message}`);
        this.sendJson({ type: 'error', message });
        this.close(message);
      }
    }
  }

  private async performVncAuth(stream: Duplex, reader: RfbStreamReader): Promise<void> {
    const challenge = await reader.readBytes(16);
    const response = vncDesEncrypt(challenge, this.password ?? '');
    stream.write(response);
  }

  private async handleFramebufferUpdate(reader: RfbStreamReader): Promise<void> {
    await reader.readBytes(1); // padding
    const numRects = await reader.readUInt16BE();
    let sawDesktopSize = false;

    for (let i = 0; i < numRects; i++) {
      const rectHdr = await reader.readBytes(12);
      const x = rectHdr.readUInt16BE(0);
      const y = rectHdr.readUInt16BE(2);
      const width = rectHdr.readUInt16BE(4);
      const height = rectHdr.readUInt16BE(6);
      const encoding = rectHdr.readInt32BE(8);

      if (encoding === RFB_ENCODING_RAW) {
        const pixelBytes = width * height * 4;
        assertMaxRfbLength(pixelBytes, MAX_RFB_RECT_BYTES, 'raw rectangle byte size');
        const rgba = await reader.readBytes(pixelBytes);
        if (!this.closed && width > 0 && height > 0) {
          await this.sendRawRect(x, y, width, height, rgba);
        }
      } else if (encoding === RFB_ENCODING_COPYRECT) {
        const src = await reader.readBytes(4);
        const srcX = src.readUInt16BE(0);
        const srcY = src.readUInt16BE(2);
        if (!this.closed) {
          this.sendJson({ type: 'copyrect', x, y, width, height, srcX, srcY });
        }
      } else if (encoding === RFB_ENCODING_DESKTOP_SIZE) {
        this.width = width;
        this.height = height;
        sawDesktopSize = true;
        if (!this.closed) {
          this.sendJson({ type: 'resize', width, height });
        }
      } else {
        throw new Error(`Unsupported RFB rectangle encoding: ${encoding}`);
      }
    }

    this.pendingUpdateInFlight = false;
    this.pendingNonIncrementalInFlight = false;
    if (sawDesktopSize) {
      this.pendingFullUpdate = true;
    }
    this.scheduleNextFrame();
  }

  private async sendRawRect(x: number, y: number, width: number, height: number, rgba: Buffer): Promise<void> {
    if (this.encodeWebp) {
      const { webpQuality } = QUALITY_PRESETS[this.quality];
      try {
        const webp = await this.encodeWebp(rgba, width, height, webpQuality);
        this.sendBinary(encodeDirtyRectPacket(DIRTY_RECT_FORMAT_WEBP, x, y, width, height, webp));
        return;
      } catch {
        // Fall through to raw RGBA packet when encoder fails.
      }
    }

    const opaque = Buffer.from(rgba);
    for (let i = 3; i < opaque.length; i += 4) {
      opaque[i] = 0xff;
    }
    this.sendBinary(encodeDirtyRectPacket(DIRTY_RECT_FORMAT_RAW_RGBA, x, y, width, height, opaque));
  }

  private requestUpdate(incremental: boolean): void {
    if (this.closed || !this.initialized) return;
    if (this.width <= 0 || this.height <= 0) {
      if (!incremental) this.pendingFullUpdate = false;
      return;
    }
    if (incremental) {
      if (this.pendingUpdateInFlight) return;
      this.pendingUpdateInFlight = true;
    } else {
      if (this.pendingNonIncrementalInFlight) return;
      this.pendingFullUpdate = false;
      this.pendingNonIncrementalInFlight = true;
      this.pendingUpdateInFlight = true;
    }
    this.writeRfb(buildFramebufferUpdateRequest(incremental, 0, 0, this.width, this.height));
  }

  private scheduleNextFrame(backpressureRetries = 0): void {
    if (this.closed || !this.initialized || this.pendingUpdateInFlight) return;
    if (this.frameTimer) {
      clearTimeout(this.frameTimer);
      this.frameTimer = null;
    }

    const buffered = this.ws.bufferedAmount ?? 0;
    const threshold = this.backpressurePaused ? WS_BACKPRESSURE_LOW_WATER_BYTES : WS_BACKPRESSURE_HIGH_WATER_BYTES;
    if (buffered > threshold) {
      this.backpressurePaused = true;
      if (backpressureRetries >= MAX_WS_BACKPRESSURE_RETRIES) {
        const message = `WebSocket outbound buffer stalled (${buffered} bytes)`;
        this.log.warn(`desktop ${message}, closing session`);
        this.sendJson({ type: 'error', message });
        this.close(message);
        return;
      }
      this.frameTimer = setTimeout(() => {
        this.frameTimer = null;
        this.scheduleNextFrame(backpressureRetries + 1);
      }, WS_BACKPRESSURE_POLL_MS);
      return;
    }

    this.backpressurePaused = false;
    const { intervalMs } = QUALITY_PRESETS[this.quality];
    const delay = this.pendingFullUpdate ? 0 : intervalMs;
    this.frameTimer = setTimeout(() => {
      this.frameTimer = null;
      const incremental = !this.pendingFullUpdate;
      this.requestUpdate(incremental);
    }, delay);
  }

  private handleWsMessage(rawText: string): void {
    if (this.closed || !rawText) return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const type = msg.type;
    if (type === 'quality') {
      if (msg.mode === 'hd' || msg.mode === 'saver') {
        this.quality = msg.mode;
        this.sendJson({ type: 'quality', mode: this.quality });
        if (this.frameTimer) {
          clearTimeout(this.frameTimer);
          this.frameTimer = null;
          this.scheduleNextFrame();
        }
      }
      return;
    }

    if (!this.initialized) return;

    switch (type) {
      case 'pointer': {
        const x = Number(msg.x);
        const y = Number(msg.y);
        const mask = Number(msg.mask);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(mask)) {
          this.writeRfb(buildPointerEvent(x, y, mask));
        }
        break;
      }

      case 'key': {
        const keysym = Number(msg.keysym);
        const down = Boolean(msg.down);
        if (Number.isFinite(keysym)) {
          this.writeRfb(buildKeyEvent(keysym, down));
        }
        break;
      }

      case 'text': {
        if (typeof msg.text !== 'string' || msg.text.length === 0) break;
        const text = msg.text;
        let isLatin1 = true;
        for (const ch of text) {
          if ((ch.codePointAt(0) ?? 0) > 0xff) {
            isLatin1 = false;
            break;
          }
        }
        if (isLatin1) {
          this.writeRfb(buildClientCutText(text));
        }
        let skipNextLf = false;
        for (const ch of text) {
          if (skipNextLf && ch === '\n') {
            skipNextLf = false;
            continue;
          }
          skipNextLf = ch === '\r';
          const keysym = charToKeysym(ch);
          if (keysym !== null) {
            this.writeRfb(buildKeyEvent(keysym, true));
            this.writeRfb(buildKeyEvent(keysym, false));
          }
        }
        break;
      }

      case 'shortcut': {
        if (!Array.isArray(msg.keys)) break;
        const keys = msg.keys.map(Number).filter((k) => Number.isFinite(k));
        if (keys.length === 0) break;
        for (const k of keys) {
          this.writeRfb(buildKeyEvent(k, true));
        }
        for (let i = keys.length - 1; i >= 0; i--) {
          this.writeRfb(buildKeyEvent(keys[i], false));
        }
        break;
      }

      case 'refresh': {
        if (this.frameTimer) {
          clearTimeout(this.frameTimer);
          this.frameTimer = null;
        }
        this.requestUpdate(false);
        break;
      }
    }
  }
}
