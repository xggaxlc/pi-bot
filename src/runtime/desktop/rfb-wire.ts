import type { Duplex } from 'node:stream';
import type { DesktopQualityMode } from '../../contracts/desktop.js';

export const RFB_ENCODING_RAW = 0;
export const RFB_ENCODING_COPYRECT = 1;
export const RFB_ENCODING_DESKTOP_SIZE = -223;

export const DIRTY_RECT_MAGIC = 0x01;
export const DIRTY_RECT_FORMAT_WEBP = 1;
export const DIRTY_RECT_FORMAT_RAW_RGBA = 2;

export const QUALITY_PRESETS: Record<DesktopQualityMode, { intervalMs: number; webpQuality: number }> = {
  hd: { intervalMs: 50, webpQuality: 80 },
  saver: { intervalMs: 200, webpQuality: 38 },
};

export const MAX_RFB_REASON_BYTES = 64 * 1024;
export const MAX_RFB_NAME_BYTES = 64 * 1024;
export const MAX_RFB_CUT_TEXT_BYTES = 1024 * 1024;
export const MAX_RFB_COLOUR_MAP_ENTRIES = 4096;
export const MAX_RFB_RECT_BYTES = 64 * 1024 * 1024;

export const WS_BACKPRESSURE_HIGH_WATER_BYTES = 2 * 1024 * 1024;
export const WS_BACKPRESSURE_LOW_WATER_BYTES = 1024 * 1024;
export const WS_BACKPRESSURE_POLL_MS = 100;
export const MAX_WS_BACKPRESSURE_RETRIES = 300;

/** Throw a descriptive error if a wire-declared length exceeds the protocol safety bound. */
export function assertMaxRfbLength(len: number, maxLen: number, label: string): void {
  if (len > maxLen) {
    throw new Error(`RFB ${label} too large: ${len} (max ${maxLen})`);
  }
}

export function parseRfbVersion(banner: string): { major: number; minor: number; reply: string } {
  const match = /^RFB (\d{3})\.(\d{3})\n$/.exec(banner);
  if (!match) {
    throw new Error(`Invalid RFB version banner: ${JSON.stringify(banner)}`);
  }
  const major = Number(match[1]);
  const serverMinor = Number(match[2]);
  if (major !== 3) {
    throw new Error(`Unsupported RFB major version: ${major}`);
  }
  if (serverMinor >= 8) {
    return { major: 3, minor: 8, reply: 'RFB 003.008\n' };
  }
  if (serverMinor === 7) {
    return { major: 3, minor: 7, reply: 'RFB 003.007\n' };
  }
  return { major: 3, minor: 3, reply: 'RFB 003.003\n' };
}

/** SetPixelFormat (msg 0): 32bpp, depth 24, LE RGBA (redShift=0, greenShift=8, blueShift=16). */
export function buildSetPixelFormat(): Buffer {
  const buf = Buffer.alloc(20);
  buf[0] = 0; // msg type 0
  // 1..3 padding
  buf[4] = 32; // bits-per-pixel
  buf[5] = 24; // depth
  buf[6] = 0; // big-endian flag (LE)
  buf[7] = 1; // true-colour flag
  buf.writeUInt16BE(255, 8); // red-max
  buf.writeUInt16BE(255, 10); // green-max
  buf.writeUInt16BE(255, 12); // blue-max
  buf[14] = 0; // red-shift
  buf[15] = 8; // green-shift
  buf[16] = 16; // blue-shift
  // 17..19 padding
  return buf;
}

export function buildSetEncodings(
  encodings: readonly number[] = [RFB_ENCODING_RAW, RFB_ENCODING_COPYRECT, RFB_ENCODING_DESKTOP_SIZE],
): Buffer {
  const buf = Buffer.alloc(4 + encodings.length * 4);
  buf[0] = 2; // msg type 2
  buf[1] = 0; // padding
  buf.writeUInt16BE(encodings.length, 2);
  for (let i = 0; i < encodings.length; i++) {
    buf.writeInt32BE(encodings[i], 4 + i * 4);
  }
  return buf;
}

export function buildFramebufferUpdateRequest(
  incremental: boolean,
  x: number,
  y: number,
  width: number,
  height: number,
): Buffer {
  const buf = Buffer.alloc(10);
  buf[0] = 3; // msg type 3
  buf[1] = incremental ? 1 : 0;
  buf.writeUInt16BE(Math.max(0, Math.min(0xffff, Math.round(x))), 2);
  buf.writeUInt16BE(Math.max(0, Math.min(0xffff, Math.round(y))), 4);
  buf.writeUInt16BE(Math.max(0, Math.min(0xffff, Math.round(width))), 6);
  buf.writeUInt16BE(Math.max(0, Math.min(0xffff, Math.round(height))), 8);
  return buf;
}

export function buildKeyEvent(keysym: number, down: boolean): Buffer {
  const buf = Buffer.alloc(8);
  buf[0] = 4; // msg type 4
  buf[1] = down ? 1 : 0;
  // 2..3 padding
  buf.writeUInt32BE(keysym >>> 0, 4);
  return buf;
}

export function buildPointerEvent(x: number, y: number, mask: number): Buffer {
  const buf = Buffer.alloc(6);
  buf[0] = 5; // msg type 5
  buf[1] = mask & 0xff;
  buf.writeUInt16BE(Math.max(0, Math.min(0xffff, Math.round(x))), 2);
  buf.writeUInt16BE(Math.max(0, Math.min(0xffff, Math.round(y))), 4);
  return buf;
}

export function buildClientCutText(text: string): Buffer {
  const body = Buffer.from(text, 'latin1');
  const buf = Buffer.alloc(8 + body.length);
  buf[0] = 6; // msg type 6
  // 1..3 padding
  buf.writeUInt32BE(body.length, 4);
  body.copy(buf, 8);
  return buf;
}

/** Map a single Unicode character to an X11/RFB keysym, rejecting C0/DEL/C1 control codes. */
export function charToKeysym(ch: string): number | null {
  if (ch === '\n' || ch === '\r') return 0xff0d;
  if (ch === '\t') return 0xff09;
  const cp = ch.codePointAt(0);
  if (cp === undefined) return null;
  if (cp >= 0x20 && cp <= 0x7e) return cp;
  if (cp >= 0xa0 && cp <= 0xff) return cp;
  if (cp > 0xff) return 0x01000000 | cp;
  return null;
}

export function encodeDirtyRectPacket(
  format: typeof DIRTY_RECT_FORMAT_WEBP | typeof DIRTY_RECT_FORMAT_RAW_RGBA,
  x: number,
  y: number,
  width: number,
  height: number,
  payload: Uint8Array,
): Buffer {
  const out = Buffer.allocUnsafe(10 + payload.length);
  out[0] = DIRTY_RECT_MAGIC;
  out[1] = format;
  out.writeUInt16BE(x & 0xffff, 2);
  out.writeUInt16BE(y & 0xffff, 4);
  out.writeUInt16BE(width & 0xffff, 6);
  out.writeUInt16BE(height & 0xffff, 8);
  Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(out, 10);
  return out;
}

export function decodeWsMessageText(data: unknown): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  return '';
}

export interface ListenerDetachable {
  off?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
}

/** Detach an event listener using `off` or `removeListener` when available. */
export function detachListener(
  target: ListenerDetachable,
  event: string,
  listener: (...args: any[]) => void,
): void {
  if (typeof target.off === 'function') {
    target.off(event, listener);
  } else if (typeof target.removeListener === 'function') {
    target.removeListener(event, listener);
  }
}

/**
 * Buffered Duplex stream reader that handles arbitrary TCP chunk splitting.
 */
export class RfbStreamReader {
  private readonly stream: Duplex;
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private ended = false;
  private streamError: Error | null = null;
  private waiter: { need: number; resolve: () => void; reject: (err: Error) => void } | null = null;

  private readonly onData: (chunk: Buffer | string) => void;
  private readonly onEnd: () => void;
  private readonly onError: (err: Error) => void;

  constructor(stream: Duplex) {
    this.stream = stream;

    this.onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (buf.length === 0) return;
      this.chunks.push(buf);
      this.totalBytes += buf.length;
      if (this.waiter && this.totalBytes >= this.waiter.need) {
        const w = this.waiter;
        this.waiter = null;
        w.resolve();
      }
    };

    this.onEnd = () => {
      this.ended = true;
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w.reject(this.streamError ?? new Error('RFB stream closed'));
      }
    };

    this.onError = (err: Error) => {
      this.streamError = err;
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w.reject(err);
      }
    };

    stream.on('data', this.onData);
    stream.on('end', this.onEnd);
    stream.on('close', this.onEnd);
    stream.on('error', this.onError);
  }

  /** Remove all stream event listeners attached by this reader. */
  cleanup(): void {
    detachListener(this.stream, 'data', this.onData);
    detachListener(this.stream, 'end', this.onEnd);
    detachListener(this.stream, 'close', this.onEnd);
    detachListener(this.stream, 'error', this.onError);
  }

  abort(err: Error): void {
    this.ended = true;
    this.streamError = err;
    this.cleanup();
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(err);
    }
  }

  async readBytes(n: number): Promise<Buffer> {
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new Error(`Invalid RFB read length: ${n}`);
    }
    if (n === 0) return Buffer.alloc(0);
    while (this.totalBytes < n) {
      if (this.streamError) throw this.streamError;
      if (this.ended) throw new Error('RFB connection closed unexpectedly');
      await new Promise<void>((resolve, reject) => {
        this.waiter = { need: n, resolve, reject };
      });
    }

    const out = Buffer.allocUnsafe(n);
    let offset = 0;
    while (offset < n) {
      const head = this.chunks[0];
      const need = n - offset;
      if (head.length <= need) {
        head.copy(out, offset);
        offset += head.length;
        this.chunks.shift();
      } else {
        head.copy(out, offset, 0, need);
        this.chunks[0] = head.subarray(need);
        offset += need;
      }
    }
    this.totalBytes -= n;
    return out;
  }

  async readUInt8(): Promise<number> {
    return (await this.readBytes(1))[0];
  }

  async readUInt16BE(): Promise<number> {
    return (await this.readBytes(2)).readUInt16BE(0);
  }

  async readUInt32BE(): Promise<number> {
    return (await this.readBytes(4)).readUInt32BE(0);
  }
}
