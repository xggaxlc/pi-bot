import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import net from 'node:net';

import type { DesktopStatus } from '../../src/contracts/desktop.js';
import {
  DIRTY_RECT_MAGIC,
  RFB_ENCODING_COPYRECT,
  RFB_ENCODING_DESKTOP_SIZE,
  RFB_ENCODING_RAW,
  vncDesEncrypt,
} from '../../src/runtime/desktop/rfb.js';

export class FakeChildProcess extends EventEmitter {
  pid: number;
  killedSignals: Array<NodeJS.Signals | number | undefined> = [];
  unrefCalled = false;

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    return true;
  }

  unref(): void {
    this.unrefCalled = true;
  }
}

export class FakeBridgeWebSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sentText: Array<Record<string, unknown>> = [];
  sentBinary: Buffer[] = [];
  closedWith: { code?: number; reason?: string } | null = null;

  send(data: string | Buffer | Uint8Array, options?: { binary?: boolean }): void {
    if (options?.binary || Buffer.isBuffer(data) || data instanceof Uint8Array) {
      const buf = Buffer.isBuffer(data)
        ? Buffer.from(data)
        : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      this.sentBinary.push(buf);
      return;
    }
    this.sentText.push(JSON.parse(String(data)) as Record<string, unknown>);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith = { code, reason };
    this.emit('close', code, reason);
  }
}

export function makeFakeStatus(overrides: Partial<DesktopStatus> = {}): DesktopStatus {
  return {
    platform: 'linux',
    mode: 'virtual-xvnc',
    supported: true,
    installed: true,
    running: true,
    managed: true,
    host: '127.0.0.1',
    port: 5999,
    display: ':99',
    resolution: '1280x800',
    passwordlessSudo: true,
    installCommand: 'pi-bot desktop setup',
    aptCommand:
      'sudo apt-get update && sudo apt-get install -y tigervnc-standalone-server xfce4 xfce4-terminal dbus-x11 fonts-noto-cjk',
    dependencies: [],
    setup: { state: 'idle', logs: [] },
    message: 'ok',
    ...overrides,
  };
}

export function makePatternRgba(width: number, height: number): Buffer {
  const buf = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      buf[i] = ((x * 13 + y * 5) ^ ((x >> 2) * 37)) & 0xff;
      buf[i + 1] = ((y * 19 + x * 3) ^ ((y >> 2) * 53)) & 0xff;
      buf[i + 2] = (((x + y) * 11) ^ (x * y)) & 0xff;
      buf[i + 3] = 255;
    }
  }
  return buf;
}

interface MockRfbServerState {
  port: number;
  clientVersions: string[];
  chosenSecurity: number[];
  clientInits: number[];
  pixelFormats: Array<{
    bpp: number;
    depth: number;
    bigEndian: number;
    trueColour: number;
    redMax: number;
    greenMax: number;
    blueMax: number;
    redShift: number;
    greenShift: number;
    blueShift: number;
  }>;
  encodings: number[][];
  updateRequests: Array<{ incremental: boolean; x: number; y: number; width: number; height: number }>;
  keyEvents: Array<{ down: boolean; keysym: number }>;
  pointerEvents: Array<{ mask: number; x: number; y: number }>;
  cutTexts: string[];
  sendRawRect: (x: number, y: number, width: number, height: number, rgba: Buffer) => void;
  sendCopyRect: (x: number, y: number, width: number, height: number, srcX: number, srcY: number) => void;
  sendDesktopSize: (width: number, height: number) => void;
  close: () => Promise<void>;
}

export async function startMockRfbServer(options: {
  width?: number;
  height?: number;
  name?: string;
  securityType?: 1 | 2;
  password?: string;
  autoReplyFirstUpdate?: boolean;
} = {}): Promise<MockRfbServerState> {
  const width = options.width ?? 32;
  const height = options.height ?? 32;
  const desktopName = options.name ?? 'PiTestDesktop';
  const securityType = options.securityType ?? 1;
  const password = options.password ?? '';
  const autoReplyFirstUpdate = options.autoReplyFirstUpdate ?? true;

  let activeSocket: net.Socket | null = null;
  let repliedFirst = false;

  const state: MockRfbServerState = {
    port: 0,
    clientVersions: [],
    chosenSecurity: [],
    clientInits: [],
    pixelFormats: [],
    encodings: [],
    updateRequests: [],
    keyEvents: [],
    pointerEvents: [],
    cutTexts: [],
    sendRawRect(x, y, w, h, rgba) {
      if (!activeSocket) return;
      const out = Buffer.alloc(4 + 12 + rgba.length);
      out[0] = 0; // FramebufferUpdate
      out[1] = 0;
      out.writeUInt16BE(1, 2);
      out.writeUInt16BE(x, 4);
      out.writeUInt16BE(y, 6);
      out.writeUInt16BE(w, 8);
      out.writeUInt16BE(h, 10);
      out.writeInt32BE(RFB_ENCODING_RAW, 12);
      rgba.copy(out, 16);
      activeSocket.write(out);
    },
    sendCopyRect(x, y, w, h, srcX, srcY) {
      if (!activeSocket) return;
      const out = Buffer.alloc(4 + 12 + 4);
      out[0] = 0;
      out[1] = 0;
      out.writeUInt16BE(1, 2);
      out.writeUInt16BE(x, 4);
      out.writeUInt16BE(y, 6);
      out.writeUInt16BE(w, 8);
      out.writeUInt16BE(h, 10);
      out.writeInt32BE(RFB_ENCODING_COPYRECT, 12);
      out.writeUInt16BE(srcX, 16);
      out.writeUInt16BE(srcY, 18);
      activeSocket.write(out);
    },
    sendDesktopSize(newW, newH) {
      if (!activeSocket) return;
      const out = Buffer.alloc(4 + 12);
      out[0] = 0;
      out[1] = 0;
      out.writeUInt16BE(1, 2);
      out.writeUInt16BE(0, 4);
      out.writeUInt16BE(0, 6);
      out.writeUInt16BE(newW, 8);
      out.writeUInt16BE(newH, 10);
      out.writeInt32BE(RFB_ENCODING_DESKTOP_SIZE, 12);
      activeSocket.write(out);
    },
    close: () =>
      new Promise<void>((resolve) => {
        activeSocket?.destroy();
        server.close(() => resolve());
      }),
  };

  const server = net.createServer((socket) => {
    activeSocket = socket;
    let buf = Buffer.alloc(0);
    let stage: 'version' | 'sec_choice' | 'vnc_challenge' | 'client_init' | 'messages' = 'version';
    const expectedChallenge = Buffer.from('0123456789abcdef', 'ascii');

    socket.write('RFB 003.008\n');

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);

      while (true) {
        if (stage === 'version') {
          if (buf.length < 12) return;
          state.clientVersions.push(buf.subarray(0, 12).toString('ascii'));
          buf = buf.subarray(12);
          socket.write(Buffer.from([1, securityType]));
          stage = 'sec_choice';
        } else if (stage === 'sec_choice') {
          if (buf.length < 1) return;
          const chosen = buf[0];
          buf = buf.subarray(1);
          state.chosenSecurity.push(chosen);
          if (chosen === 2) {
            socket.write(expectedChallenge);
            stage = 'vnc_challenge';
          } else {
            socket.write(Buffer.alloc(4, 0));
            stage = 'client_init';
          }
        } else if (stage === 'vnc_challenge') {
          if (buf.length < 16) return;
          const resp = buf.subarray(0, 16);
          buf = buf.subarray(16);
          const expected = vncDesEncrypt(expectedChallenge, password);
          if (resp.equals(expected)) {
            socket.write(Buffer.alloc(4, 0));
            stage = 'client_init';
          } else {
            const errMsg = Buffer.from('bad vnc password');
            const fail = Buffer.alloc(8 + errMsg.length);
            fail.writeUInt32BE(1, 0);
            fail.writeUInt32BE(errMsg.length, 4);
            errMsg.copy(fail, 8);
            socket.end(fail);
            return;
          }
        } else if (stage === 'client_init') {
          if (buf.length < 1) return;
          state.clientInits.push(buf[0]);
          buf = buf.subarray(1);
          const nameBytes = Buffer.from(desktopName, 'utf8');
          const init = Buffer.alloc(24 + nameBytes.length);
          init.writeUInt16BE(width, 0);
          init.writeUInt16BE(height, 2);
          // 16-byte default pixel format (4..19)
          init[4] = 32;
          init[5] = 24;
          init[6] = 0;
          init[7] = 1;
          init.writeUInt16BE(255, 8);
          init.writeUInt16BE(255, 10);
          init.writeUInt16BE(255, 12);
          init[14] = 0;
          init[15] = 8;
          init[16] = 16;
          init.writeUInt32BE(nameBytes.length, 20);
          nameBytes.copy(init, 24);
          socket.write(init);
          stage = 'messages';
        } else if (stage === 'messages') {
          if (buf.length < 1) return;
          const msgType = buf[0];
          if (msgType === 0) {
            if (buf.length < 20) return;
            state.pixelFormats.push({
              bpp: buf[4],
              depth: buf[5],
              bigEndian: buf[6],
              trueColour: buf[7],
              redMax: buf.readUInt16BE(8),
              greenMax: buf.readUInt16BE(10),
              blueMax: buf.readUInt16BE(12),
              redShift: buf[14],
              greenShift: buf[15],
              blueShift: buf[16],
            });
            buf = buf.subarray(20);
          } else if (msgType === 2) {
            if (buf.length < 4) return;
            const count = buf.readUInt16BE(2);
            const totalLen = 4 + count * 4;
            if (buf.length < totalLen) return;
            const list: number[] = [];
            for (let i = 0; i < count; i++) {
              list.push(buf.readInt32BE(4 + i * 4));
            }
            state.encodings.push(list);
            buf = buf.subarray(totalLen);
          } else if (msgType === 3) {
            if (buf.length < 10) return;
            const req = {
              incremental: buf[1] !== 0,
              x: buf.readUInt16BE(2),
              y: buf.readUInt16BE(4),
              width: buf.readUInt16BE(6),
              height: buf.readUInt16BE(8),
            };
            state.updateRequests.push(req);
            buf = buf.subarray(10);
            if (autoReplyFirstUpdate && !repliedFirst) {
              repliedFirst = true;
              state.sendRawRect(0, 0, width, height, makePatternRgba(width, height));
            }
          } else if (msgType === 4) {
            if (buf.length < 8) return;
            state.keyEvents.push({
              down: buf[1] !== 0,
              keysym: buf.readUInt32BE(4),
            });
            buf = buf.subarray(8);
          } else if (msgType === 5) {
            if (buf.length < 6) return;
            state.pointerEvents.push({
              mask: buf[1],
              x: buf.readUInt16BE(2),
              y: buf.readUInt16BE(4),
            });
            buf = buf.subarray(6);
          } else if (msgType === 6) {
            if (buf.length < 8) return;
            const len = buf.readUInt32BE(4);
            if (buf.length < 8 + len) return;
            state.cutTexts.push(buf.subarray(8, 8 + len).toString('latin1'));
            buf = buf.subarray(8 + len);
          } else {
            socket.destroy(new Error(`Unexpected RFB client message: ${msgType}`));
            return;
          }
        }
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      state.port = (server.address() as net.AddressInfo).port;
      resolve();
    });
  });

  return state;
}

export async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

export function decodeDirtyRect(buf: Buffer): { format: number; x: number; y: number; width: number; height: number; payload: Buffer } {
  assert.ok(buf.length >= 10, `frame too short: ${buf.length}`);
  assert.equal(buf[0], DIRTY_RECT_MAGIC);
  return {
    format: buf[1],
    x: buf.readUInt16BE(2),
    y: buf.readUInt16BE(4),
    width: buf.readUInt16BE(6),
    height: buf.readUInt16BE(8),
    payload: buf.subarray(10),
  };
}
