import net from 'node:net';
import type { Duplex } from 'node:stream';
import sharp from 'sharp';
import type { DesktopQualityMode } from '../contracts/desktop.js';
import { createLogger, type Logger } from '../log.js';

const defaultLog = createLogger('desktop-rfb');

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

export interface RfbWebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string | Buffer | Uint8Array, options?: { binary?: boolean }): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (data: unknown, isBinary?: boolean) => void): unknown;
  on(event: 'close', listener: (code?: number, reason?: unknown) => void): unknown;
  on(event: 'error', listener: (err: unknown) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
}

export interface RfbBridgeOptions {
  ws: RfbWebSocketLike;
  host?: string;
  port: number;
  password?: string;
  quality?: DesktopQualityMode;
  connect?: (host: string, port: number) => Duplex;
  stream?: Duplex;
  logger?: Logger;
}

// ---------------------------------------------------------------------------
// Pure-TypeScript DES (FIPS 46-3) for RFB Type 2 VNC Authentication
// Node 24's OpenSSL 3 omits legacy `des-ecb` by default, so we implement
// single-DES block encryption directly with zero native/legacy flags.
// ---------------------------------------------------------------------------

// prettier-ignore
const DES_IP = [
  58, 50, 42, 34, 26, 18, 10, 2,
  60, 52, 44, 36, 28, 20, 12, 4,
  62, 54, 46, 38, 30, 22, 14, 6,
  64, 56, 48, 40, 32, 24, 16, 8,
  57, 49, 41, 33, 25, 17,  9, 1,
  59, 51, 43, 35, 27, 19, 11, 3,
  61, 53, 45, 37, 29, 21, 13, 5,
  63, 55, 47, 39, 31, 23, 15, 7,
];

// prettier-ignore
const DES_FP = [
  40, 8, 48, 16, 56, 24, 64, 32,
  39, 7, 47, 15, 55, 23, 63, 31,
  38, 6, 46, 14, 54, 22, 62, 30,
  37, 5, 45, 13, 53, 21, 61, 29,
  36, 4, 44, 12, 52, 20, 60, 28,
  35, 3, 43, 11, 51, 19, 59, 27,
  34, 2, 42, 10, 50, 18, 58, 26,
  33, 1, 41,  9, 49, 17, 57, 25,
];

// prettier-ignore
const DES_PC1 = [
  57, 49, 41, 33, 25, 17,  9,
   1, 58, 50, 42, 34, 26, 18,
  10,  2, 59, 51, 43, 35, 27,
  19, 11,  3, 60, 52, 44, 36,
  63, 55, 47, 39, 31, 23, 15,
   7, 62, 54, 46, 38, 30, 22,
  14,  6, 61, 53, 45, 37, 29,
  21, 13,  5, 28, 20, 12,  4,
];

// prettier-ignore
const DES_PC2 = [
  14, 17, 11, 24,  1,  5,
   3, 28, 15,  6, 21, 10,
  23, 19, 12,  4, 26,  8,
  16,  7, 27, 20, 13,  2,
  41, 52, 31, 37, 47, 55,
  30, 40, 51, 45, 33, 48,
  44, 49, 39, 56, 34, 53,
  46, 42, 50, 36, 29, 32,
];

const DES_SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];

// prettier-ignore
const DES_E = [
  32,  1,  2,  3,  4,  5,
   4,  5,  6,  7,  8,  9,
   8,  9, 10, 11, 12, 13,
  12, 13, 14, 15, 16, 17,
  16, 17, 18, 19, 20, 21,
  20, 21, 22, 23, 24, 25,
  24, 25, 26, 27, 28, 29,
  28, 29, 30, 31, 32,  1,
];

// prettier-ignore
const DES_P = [
  16,  7, 20, 21,
  29, 12, 28, 17,
   1, 15, 23, 26,
   5, 18, 31, 10,
   2,  8, 24, 14,
  32, 27,  3,  9,
  19, 13, 30,  6,
  22, 11,  4, 25,
];

// prettier-ignore
const DES_SBOXES: number[][] = [
  [
    14,  4, 13,  1,  2, 15, 11,  8,  3, 10,  6, 12,  5,  9,  0,  7,
     0, 15,  7,  4, 14,  2, 13,  1, 10,  6, 12, 11,  9,  5,  3,  8,
     4,  1, 14,  8, 13,  6,  2, 11, 15, 12,  9,  7,  3, 10,  5,  0,
    15, 12,  8,  2,  4,  9,  1,  7,  5, 11,  3, 14, 10,  0,  6, 13,
  ],
  [
    15,  1,  8, 14,  6, 11,  3,  4,  9,  7,  2, 13, 12,  0,  5, 10,
     3, 13,  4,  7, 15,  2,  8, 14, 12,  0,  1, 10,  6,  9, 11,  5,
     0, 14,  7, 11, 10,  4, 13,  1,  5,  8, 12,  6,  9,  3,  2, 15,
    13,  8, 10,  1,  3, 15,  4,  2, 11,  6,  7, 12,  0,  5, 14,  9,
  ],
  [
    10,  0,  9, 14,  6,  3, 15,  5,  1, 13, 12,  7, 11,  4,  2,  8,
    13,  7,  0,  9,  3,  4,  6, 10,  2,  8,  5, 14, 12, 11, 15,  1,
    13,  6,  4,  9,  8, 15,  3,  0, 11,  1,  2, 12,  5, 10, 14,  7,
     1, 10, 13,  0,  6,  9,  8,  7,  4, 15, 14,  3, 11,  5,  2, 12,
  ],
  [
     7, 13, 14,  3,  0,  6,  9, 10,  1,  2,  8,  5, 11, 12,  4, 15,
    13,  8, 11,  5,  6, 15,  0,  3,  4,  7,  2, 12,  1, 10, 14,  9,
    10,  6,  9,  0, 12, 11,  7, 13, 15,  1,  3, 14,  5,  2,  8,  4,
     3, 15,  0,  6, 10,  1, 13,  8,  9,  4,  5, 11, 12,  7,  2, 14,
  ],
  [
     2, 12,  4,  1,  7, 10, 11,  6,  8,  5,  3, 15, 13,  0, 14,  9,
    14, 11,  2, 12,  4,  7, 13,  1,  5,  0, 15, 10,  3,  9,  8,  6,
     4,  2,  1, 11, 10, 13,  7,  8, 15,  9, 12,  5,  6,  3,  0, 14,
    11,  8, 12,  7,  1, 14,  2, 13,  6, 15,  0,  9, 10,  4,  5,  3,
  ],
  [
    12,  1, 10, 15,  9,  2,  6,  8,  0, 13,  3,  4, 14,  7,  5, 11,
    10, 15,  4,  2,  7, 12,  9,  5,  6,  1, 13, 14,  0, 11,  3,  8,
     9, 14, 15,  5,  2,  8, 12,  3,  7,  0,  4, 10,  1, 13, 11,  6,
     4,  3,  2, 12,  9,  5, 15, 10, 11, 14,  1,  7,  6,  0,  8, 13,
  ],
  [
     4, 11,  2, 14, 15,  0,  8, 13,  3, 12,  9,  7,  5, 10,  6,  1,
    13,  0, 11,  7,  4,  9,  1, 10, 14,  3,  5, 12,  2, 15,  8,  6,
     1,  4, 11, 13, 12,  3,  7, 14, 10, 15,  6,  8,  0,  5,  9,  2,
     6, 11, 13,  8,  1,  4, 10,  7,  9,  5,  0, 15, 14,  2,  3, 12,
  ],
  [
    13,  2,  8,  4,  6, 15, 11,  1, 10,  9,  3, 14,  5,  0, 12,  7,
     1, 15, 13,  8, 10,  3,  7,  4, 12,  5,  6, 11,  0, 14,  9,  2,
     7, 11,  4,  1,  9, 12, 14,  2,  0,  6, 10, 13, 15,  3,  5,  8,
     2,  1, 14,  7,  4, 10,  8, 13, 15, 12,  9,  0,  3,  5,  6, 11,
  ],
];

function getBit(buf: Uint8Array, bit1Based: number): number {
  const idx = bit1Based - 1;
  return (buf[idx >> 3] >> (7 - (idx & 7))) & 1;
}

function permuteBits(src: Uint8Array, table: readonly number[]): Uint8Array {
  const out = new Uint8Array(Math.ceil(table.length / 8));
  for (let i = 0; i < table.length; i++) {
    if (getBit(src, table[i]) === 1) {
      out[i >> 3] |= 1 << (7 - (i & 7));
    }
  }
  return out;
}

function leftShift28(half: number, shift: number): number {
  return ((half << shift) | (half >>> (28 - shift))) & 0x0fffffff;
}

function deriveDesSubkeys(key8: Uint8Array): Uint8Array[] {
  const permuted = permuteBits(key8, DES_PC1); // 56 bits = 7 bytes
  let c = 0;
  let d = 0;
  for (let i = 0; i < 28; i++) {
    const bitC = (permuted[i >> 3] >> (7 - (i & 7))) & 1;
    c = (c << 1) | bitC;
    const j = i + 28;
    const bitD = (permuted[j >> 3] >> (7 - (j & 7))) & 1;
    d = (d << 1) | bitD;
  }

  const subkeys: Uint8Array[] = [];
  const cd = new Uint8Array(7);
  for (let round = 0; round < 16; round++) {
    c = leftShift28(c, DES_SHIFTS[round]);
    d = leftShift28(d, DES_SHIFTS[round]);
    cd.fill(0);
    for (let i = 0; i < 28; i++) {
      if ((c >>> (27 - i)) & 1) cd[i >> 3] |= 1 << (7 - (i & 7));
      const j = i + 28;
      if ((d >>> (27 - i)) & 1) cd[j >> 3] |= 1 << (7 - (j & 7));
    }
    subkeys.push(permuteBits(cd, DES_PC2));
  }
  return subkeys;
}

function desFeistel(right4: Uint8Array, subkey6: Uint8Array): Uint8Array {
  const expanded = permuteBits(right4, DES_E);
  for (let i = 0; i < 6; i++) {
    expanded[i] ^= subkey6[i];
  }

  const sOut = new Uint8Array(4);
  for (let box = 0; box < 8; box++) {
    const base = box * 6;
    const b0 = getBit(expanded, base + 1);
    const b1 = getBit(expanded, base + 2);
    const b2 = getBit(expanded, base + 3);
    const b3 = getBit(expanded, base + 4);
    const b4 = getBit(expanded, base + 5);
    const b5 = getBit(expanded, base + 6);
    const row = (b0 << 1) | b5;
    const col = (b1 << 3) | (b2 << 2) | (b3 << 1) | b4;
    const val = DES_SBOXES[box][row * 16 + col];
    if ((box & 1) === 0) {
      sOut[box >> 1] = val << 4;
    } else {
      sOut[box >> 1] |= val;
    }
  }
  return permuteBits(sOut, DES_P);
}

export function desEncryptBlock(block8: Uint8Array, key8: Uint8Array): Uint8Array {
  const subkeys = deriveDesSubkeys(key8);
  const ip = permuteBits(block8, DES_IP);
  let left = ip.subarray(0, 4);
  let right = ip.subarray(4, 8);

  for (let round = 0; round < 16; round++) {
    const f = desFeistel(right, subkeys[round]);
    const nextRight = new Uint8Array(4);
    for (let i = 0; i < 4; i++) {
      nextRight[i] = left[i] ^ f[i];
    }
    left = right;
    right = nextRight;
  }

  const preOutput = new Uint8Array(8);
  preOutput.set(right, 0);
  preOutput.set(left, 4);
  return permuteBits(preOutput, DES_FP);
}

function reverseByteBits(b: number): number {
  let out = 0;
  for (let i = 0; i < 8; i++) {
    out = (out << 1) | ((b >>> i) & 1);
  }
  return out;
}

/**
 * Encrypt a 16-byte RFB Type 2 challenge using VNC's bit-reversed single-DES key.
 */
export function vncDesEncrypt(challenge: Uint8Array, password: string): Buffer {
  if (challenge.length !== 16) {
    throw new Error(`Expected 16-byte VNC challenge, got ${challenge.length}`);
  }
  const key = new Uint8Array(8);
  const pwBytes = Buffer.from(password, 'latin1');
  const len = Math.min(8, pwBytes.length);
  for (let i = 0; i < len; i++) {
    key[i] = reverseByteBits(pwBytes[i]);
  }
  const out = Buffer.alloc(16);
  out.set(desEncryptBlock(challenge.subarray(0, 8), key), 0);
  out.set(desEncryptBlock(challenge.subarray(8, 16), key), 8);
  return out;
}

const VNC_PASSWD_OBFUSCATION_KEY = new Uint8Array([23, 82, 107, 6, 35, 78, 88, 7]);

/**
 * Encode an up-to-8-character VNC password into the 8-byte `vncpasswd` file format
 * expected by `Xvnc -rfbauth <file>`.
 */
export function encodeVncPasswordFile(password: string): Buffer {
  const key = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    key[i] = reverseByteBits(VNC_PASSWD_OBFUSCATION_KEY[i]);
  }
  const block = new Uint8Array(8);
  const pwBytes = Buffer.from(password, 'latin1');
  const len = Math.min(8, pwBytes.length);
  for (let i = 0; i < len; i++) {
    block[i] = pwBytes[i];
  }
  return Buffer.from(desEncryptBlock(block, key));
}

// ---------------------------------------------------------------------------
// RFB wire helpers
// ---------------------------------------------------------------------------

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

export function buildSetEncodings(encodings: readonly number[] = [RFB_ENCODING_RAW, RFB_ENCODING_COPYRECT, RFB_ENCODING_DESKTOP_SIZE]): Buffer {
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

export function charToKeysym(ch: string): number | null {
  if (ch === '\n' || ch === '\r') return 0xff0d;
  if (ch === '\t') return 0xff09;
  const cp = ch.codePointAt(0);
  if (cp === undefined) return null;
  if (cp >= 0x20 && cp <= 0x7e) return cp;
  if (cp >= 0x80) return 0x01000000 | cp;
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

// ---------------------------------------------------------------------------
// Buffered Duplex stream reader (handles arbitrary TCP chunk splitting)
// ---------------------------------------------------------------------------

class RfbStreamReader {
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private ended = false;
  private streamError: Error | null = null;
  private waiter: { need: number; resolve: () => void; reject: (err: Error) => void } | null = null;

  constructor(stream: Duplex) {
    stream.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (buf.length === 0) return;
      this.chunks.push(buf);
      this.totalBytes += buf.length;
      if (this.waiter && this.totalBytes >= this.waiter.need) {
        const w = this.waiter;
        this.waiter = null;
        w.resolve();
      }
    });

    const handleEnd = () => {
      this.ended = true;
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w.reject(this.streamError ?? new Error('RFB stream closed'));
      }
    };
    stream.on('end', handleEnd);
    stream.on('close', handleEnd);
    stream.on('error', (err: Error) => {
      this.streamError = err;
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w.reject(err);
      }
    });
  }

  abort(err: Error): void {
    this.ended = true;
    this.streamError = err;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(err);
    }
  }

  async readBytes(n: number): Promise<Buffer> {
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

function decodeWsMessageText(data: unknown): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  return '';
}

// ---------------------------------------------------------------------------
// RfbBridgeSession
// ---------------------------------------------------------------------------

export class RfbBridgeSession {
  private readonly ws: RfbWebSocketLike;
  private readonly host: string;
  private readonly port: number;
  private readonly password: string | undefined;
  private readonly connectFn: (host: string, port: number) => Duplex;
  private readonly injectedStream: Duplex | undefined;
  private readonly log: Logger;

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

  constructor(options: RfbBridgeOptions) {
    this.ws = options.ws;
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port;
    this.password = options.password;
    this.quality = options.quality === 'saver' ? 'saver' : 'hd';
    this.connectFn = options.connect ?? ((host, port) => net.createConnection({ host, port }));
    this.injectedStream = options.stream;
    this.log = options.logger ?? defaultLog;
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

    this.ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      this.handleWsMessage(decodeWsMessageText(data));
    });

    this.ws.on('close', () => {
      this.close();
    });

    this.ws.on('error', (err) => {
      this.log.warn('desktop WebSocket error', err);
      this.close();
    });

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
          // SetColourMapEntries: pad(1) + firstColour(2) + numColours(2) + N*6
          await reader.readBytes(3);
          const count = await reader.readUInt16BE();
          await reader.readBytes(count * 6);
        } else if (msgType === 2) {
          // Bell: 0 extra bytes
        } else if (msgType === 3) {
          // ServerCutText: pad(3) + length(4) + text
          await reader.readBytes(3);
          const len = await reader.readUInt32BE();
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

    for (let i = 0; i < numRects; i++) {
      const rectHdr = await reader.readBytes(12);
      const x = rectHdr.readUInt16BE(0);
      const y = rectHdr.readUInt16BE(2);
      const width = rectHdr.readUInt16BE(4);
      const height = rectHdr.readUInt16BE(6);
      const encoding = rectHdr.readInt32BE(8);

      if (encoding === RFB_ENCODING_RAW) {
        const rgba = await reader.readBytes(width * height * 4);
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
        if (!this.closed) {
          this.sendJson({ type: 'resize', width, height });
        }
      } else {
        throw new Error(`Unsupported RFB rectangle encoding: ${encoding}`);
      }
    }

    this.pendingUpdateInFlight = false;
    this.pendingNonIncrementalInFlight = false;
    this.scheduleNextFrame();
  }

  private async sendRawRect(x: number, y: number, width: number, height: number, rgba: Buffer): Promise<void> {
    const { webpQuality } = QUALITY_PRESETS[this.quality];
    try {
      const webp = await sharp(rgba, {
        raw: { width, height, channels: 4 },
      })
        .removeAlpha()
        .webp({ quality: webpQuality })
        .toBuffer();
      this.sendBinary(encodeDirtyRectPacket(DIRTY_RECT_FORMAT_WEBP, x, y, width, height, webp));
    } catch {
      // Fallback to raw RGBA with opaque alpha channel
      const opaque = Buffer.from(rgba);
      for (let i = 3; i < opaque.length; i += 4) {
        opaque[i] = 0xff;
      }
      this.sendBinary(encodeDirtyRectPacket(DIRTY_RECT_FORMAT_RAW_RGBA, x, y, width, height, opaque));
    }
  }

  private requestUpdate(incremental: boolean): void {
    if (this.closed || !this.initialized || this.width <= 0 || this.height <= 0) return;
    if (incremental) {
      if (this.pendingUpdateInFlight) return;
      this.pendingUpdateInFlight = true;
    } else {
      if (this.pendingNonIncrementalInFlight) return;
      this.pendingNonIncrementalInFlight = true;
      this.pendingUpdateInFlight = true;
    }
    this.writeRfb(buildFramebufferUpdateRequest(incremental, 0, 0, this.width, this.height));
  }

  private scheduleNextFrame(): void {
    if (this.closed || !this.initialized || this.pendingUpdateInFlight) return;
    if (this.frameTimer) {
      clearTimeout(this.frameTimer);
      this.frameTimer = null;
    }
    const { intervalMs } = QUALITY_PRESETS[this.quality];
    const delay = (this.ws.bufferedAmount ?? 0) > 2 * 1024 * 1024 ? Math.max(intervalMs, 250) : intervalMs;
    this.frameTimer = setTimeout(() => {
      this.frameTimer = null;
      this.requestUpdate(true);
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
