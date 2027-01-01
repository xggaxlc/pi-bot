import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import * as desModule from '../kernel-plugins/desktop/server/des.js';
import * as rfbModule from '../kernel-plugins/desktop/server/rfb.js';
import * as wireModule from '../kernel-plugins/desktop/server/rfb-wire.js';
import { KernelMediaService } from '../src/kernel/services/media-service.js';

const media = new KernelMediaService();
const encodeWebp = (rgba: Buffer, width: number, height: number, quality: number) =>
  media.encodeRaw(rgba, { width, height, channels: 4, format: 'webp', removeAlpha: true, quality });

const {
  DIRTY_RECT_FORMAT_WEBP,
  DIRTY_RECT_MAGIC,
  MAX_RFB_COLOUR_MAP_ENTRIES,
  MAX_RFB_CUT_TEXT_BYTES,
  MAX_RFB_NAME_BYTES,
  MAX_RFB_REASON_BYTES,
  QUALITY_PRESETS,
  RFB_ENCODING_COPYRECT,
  RFB_ENCODING_DESKTOP_SIZE,
  RFB_ENCODING_RAW,
  RfbBridgeSession,
  WS_BACKPRESSURE_HIGH_WATER_BYTES,
  WS_BACKPRESSURE_LOW_WATER_BYTES,
  buildClientCutText,
  buildFramebufferUpdateRequest,
  buildKeyEvent,
  buildPointerEvent,
  buildSetEncodings,
  buildSetPixelFormat,
  charToKeysym,
  desEncryptBlock,
  encodeDirtyRectPacket,
  encodeVncPasswordFile,
  parseRfbVersion,
  vncDesEncrypt,
} = rfbModule;

class FakeWebSocket extends EventEmitter {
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

class LegacyRemoveListenerWs {
  readyState = 1;
  bufferedAmount = 0;
  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  on(event: string, listener: (...args: unknown[]) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  removeListener(event: string, listener: (...args: unknown[]) => void): void {
    const list = this.listeners.get(event);
    if (!list) return;
    this.listeners.set(
      event,
      list.filter((fn) => fn !== listener),
    );
  }

  listenerCount(event: string): number {
    return (this.listeners.get(event) ?? []).length;
  }

  send(): void {}

  close(): void {
    this.readyState = 3;
  }
}

/**
 * Bidirectional in-memory RFB stream pair for testing RfbBridgeSession without TCP sockets.
 */
class MockRfbPeer {
  readonly clientSide = new PassThrough();
  readonly serverSide = new PassThrough();
  readonly updateRequests: Array<{ incremental: boolean; x: number; y: number; width: number; height: number }> = [];
  readonly keyEvents: Array<{ down: boolean; keysym: number }> = [];
  readonly cutTexts: string[] = [];

  private buf = Buffer.alloc(0);
  private stage: 'version' | 'sec_choice' | 'client_init' | 'messages' = 'version';

  constructor(private readonly opts: { width?: number; height?: number; name?: string; banner?: string } = {}) {
    // Wire clientSide <-> serverSide
    this.clientSide.on('data', (chunk: Buffer) => {
      this.onClientData(chunk);
    });
  }

  /** Creates a Duplex adapter where writes go to server and reads come from server. */
  createClientDuplex(): PassThrough & { destroy: () => void } {
    const duplex = new PassThrough();
    const origWrite = duplex.write.bind(duplex);
    // Data written by RfbBridgeSession into `duplex` goes to `onClientData`
    duplex._write = (chunk: Buffer, _encoding: BufferEncoding, callback: (err?: Error | null) => void) => {
      this.onClientData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    };
    // Keep server -> duplex via serverSide.pipe
    this.serverSide.on('data', (chunk: Buffer) => {
      if (!duplex.destroyed) {
        duplex.push(chunk);
      }
    });
    void origWrite;
    return duplex;
  }

  startHandshake(): void {
    this.serverSide.write(this.opts.banner ?? 'RFB 003.008\n');
  }

  sendFramebufferUpdate(rects: Array<{ x: number; y: number; width: number; height: number; encoding: number; payload?: Buffer }>): void {
    const parts: Buffer[] = [];
    const hdr = Buffer.alloc(4);
    hdr[0] = 0; // FramebufferUpdate
    hdr[1] = 0;
    hdr.writeUInt16BE(rects.length, 2);
    parts.push(hdr);
    for (const r of rects) {
      const rh = Buffer.alloc(12);
      rh.writeUInt16BE(r.x, 0);
      rh.writeUInt16BE(r.y, 2);
      rh.writeUInt16BE(r.width, 4);
      rh.writeUInt16BE(r.height, 6);
      rh.writeInt32BE(r.encoding, 8);
      parts.push(rh);
      if (r.payload && r.payload.length > 0) {
        parts.push(r.payload);
      }
    }
    this.serverSide.write(Buffer.concat(parts));
  }

  sendRawRect(x: number, y: number, w: number, h: number): void {
    const rgba = Buffer.alloc(w * h * 4, 0x80);
    this.sendFramebufferUpdate([{ x, y, width: w, height: h, encoding: RFB_ENCODING_RAW, payload: rgba }]);
  }

  private onClientData(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (true) {
      if (this.stage === 'version') {
        if (this.buf.length < 12) return;
        this.buf = this.buf.subarray(12);
        this.serverSide.write(Buffer.from([1, 1])); // 1 type: None(1)
        this.stage = 'sec_choice';
      } else if (this.stage === 'sec_choice') {
        if (this.buf.length < 1) return;
        this.buf = this.buf.subarray(1);
        this.serverSide.write(Buffer.alloc(4, 0)); // SecurityResult OK
        this.stage = 'client_init';
      } else if (this.stage === 'client_init') {
        if (this.buf.length < 1) return;
        this.buf = this.buf.subarray(1);
        const w = this.opts.width ?? 16;
        const h = this.opts.height ?? 16;
        const nameBytes = Buffer.from(this.opts.name ?? 'Test', 'utf8');
        const init = Buffer.alloc(24 + nameBytes.length);
        init.writeUInt16BE(w, 0);
        init.writeUInt16BE(h, 2);
        init[4] = 32;
        init[5] = 24;
        init[7] = 1;
        init.writeUInt32BE(nameBytes.length, 20);
        nameBytes.copy(init, 24);
        this.serverSide.write(init);
        this.stage = 'messages';
      } else if (this.stage === 'messages') {
        if (this.buf.length < 1) return;
        const msgType = this.buf[0];
        if (msgType === 0) {
          if (this.buf.length < 20) return;
          this.buf = this.buf.subarray(20);
        } else if (msgType === 2) {
          if (this.buf.length < 4) return;
          const count = this.buf.readUInt16BE(2);
          if (this.buf.length < 4 + count * 4) return;
          this.buf = this.buf.subarray(4 + count * 4);
        } else if (msgType === 3) {
          if (this.buf.length < 10) return;
          this.updateRequests.push({
            incremental: this.buf[1] !== 0,
            x: this.buf.readUInt16BE(2),
            y: this.buf.readUInt16BE(4),
            width: this.buf.readUInt16BE(6),
            height: this.buf.readUInt16BE(8),
          });
          this.buf = this.buf.subarray(10);
        } else if (msgType === 4) {
          if (this.buf.length < 8) return;
          this.keyEvents.push({
            down: this.buf[1] !== 0,
            keysym: this.buf.readUInt32BE(4),
          });
          this.buf = this.buf.subarray(8);
        } else if (msgType === 5) {
          if (this.buf.length < 6) return;
          this.buf = this.buf.subarray(6);
        } else if (msgType === 6) {
          if (this.buf.length < 8) return;
          const len = this.buf.readUInt32BE(4);
          if (this.buf.length < 8 + len) return;
          this.cutTexts.push(this.buf.subarray(8, 8 + len).toString('latin1'));
          this.buf = this.buf.subarray(8 + len);
        } else {
          return;
        }
      }
    }
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

// ---------------------------------------------------------------------------
// Phase 1 Bug 1: DesktopSize triggers non-incremental full update once per msg
// ---------------------------------------------------------------------------

test('DesktopSize rectangle triggers a single non-incremental full update without colliding with pendingUpdateInFlight', async () => {
  const peer = new MockRfbPeer({ width: 16, height: 16 });
  const stream = peer.createClientDuplex();
  const ws = new FakeWebSocket();
  const session = new RfbBridgeSession({ ws, host: '127.0.0.1', port: 5900, stream });

  try {
    session.start();
    peer.startHandshake();

    await waitFor(() => peer.updateRequests.length === 1);
    assert.equal(peer.updateRequests[0].incremental, false);

    // Reply with initial frame so session moves to incremental loop
    peer.sendRawRect(0, 0, 16, 16);
    await waitFor(() => ws.sentBinary.length >= 1);

    // Wait for incremental request to be in-flight
    await waitFor(() => peer.updateRequests.length >= 2);
    assert.equal(peer.updateRequests[1].incremental, true);

    const beforeResizeReqs = peer.updateRequests.length;

    // Send a single FramebufferUpdate containing a Raw rect AND two DesktopSize rects
    peer.sendFramebufferUpdate([
      { x: 0, y: 0, width: 8, height: 8, encoding: RFB_ENCODING_RAW, payload: Buffer.alloc(8 * 8 * 4, 0xff) },
      { x: 0, y: 0, width: 800, height: 600, encoding: RFB_ENCODING_DESKTOP_SIZE },
      { x: 0, y: 0, width: 1024, height: 768, encoding: RFB_ENCODING_DESKTOP_SIZE },
    ]);

    await waitFor(() => peer.updateRequests.length > beforeResizeReqs);
    // Give a brief tick to verify no duplicate full-update request was emitted
    await new Promise((r) => setTimeout(r, 30));

    const newReqs = peer.updateRequests.slice(beforeResizeReqs);
    assert.equal(newReqs.length, 1);
    assert.deepEqual(newReqs[0], { incremental: false, x: 0, y: 0, width: 1024, height: 768 });
    assert.deepEqual(session.getDimensions(), { width: 1024, height: 768 });

    // After full frame arrives, normal incremental polling resumes
    const reqsBeforeFullReply = peer.updateRequests.length;
    peer.sendRawRect(0, 0, 1024, 768);
    await waitFor(() => peer.updateRequests.length > reqsBeforeFullReply);
    assert.equal(peer.updateRequests[reqsBeforeFullReply].incremental, true);
  } finally {
    session.close();
  }
});

// ---------------------------------------------------------------------------
// Phase 1 Bug 2: Upper-bound checks on wire lengths
// ---------------------------------------------------------------------------

test('runProtocolLoop rejects oversized RFB 3.3 reasonLen before allocating buffer', async () => {
  const stream = new PassThrough();
  const ws = new FakeWebSocket();
  const session = new RfbBridgeSession({ ws, host: '127.0.0.1', port: 5900, stream });

  session.start();
  stream.push('RFB 003.003\n');
  const reject = Buffer.alloc(8);
  reject.writeUInt32BE(0, 0); // secType = 0 (rejected)
  reject.writeUInt32BE(MAX_RFB_REASON_BYTES + 1, 4);
  stream.push(reject);

  await waitFor(() => ws.sentText.some((m) => m.type === 'error'));
  const errMsg = ws.sentText.find((m) => m.type === 'error') as { message: string };
  assert.match(errMsg.message, /security reason length too large/);
  session.close();
});

test('runProtocolLoop rejects oversized RFB 3.8 security rejection reasonLen and auth reasonLen', async () => {
  // Case A: count === 0 rejection reasonLen too large
  {
    const stream = new PassThrough();
    const ws = new FakeWebSocket();
    const session = new RfbBridgeSession({ ws, host: '127.0.0.1', port: 5900, stream });

    session.start();
    stream.push('RFB 003.008\n');
    const buf = Buffer.alloc(5);
    buf[0] = 0; // count = 0
    buf.writeUInt32BE(MAX_RFB_REASON_BYTES + 10, 1);
    stream.push(buf);

    await waitFor(() => ws.sentText.some((m) => m.type === 'error'));
    const errMsg = ws.sentText.find((m) => m.type === 'error') as { message: string };
    assert.match(errMsg.message, /security reason length too large/);
    session.close();
  }

  // Case B: SecurityResult failure reasonLen too large
  {
    const stream = new PassThrough();
    const ws = new FakeWebSocket();
    const session = new RfbBridgeSession({ ws, host: '127.0.0.1', port: 5900, stream });

    session.start();
    stream.push('RFB 003.008\n');
    stream.push(Buffer.from([1, 1])); // 1 type: None
    const fail = Buffer.alloc(8);
    fail.writeUInt32BE(1, 0); // failed
    fail.writeUInt32BE(MAX_RFB_REASON_BYTES + 1, 4);
    stream.push(fail);

    await waitFor(() => ws.sentText.some((m) => m.type === 'error'));
    const errMsg = ws.sentText.find((m) => m.type === 'error') as { message: string };
    assert.match(errMsg.message, /auth failure reason length too large/);
    session.close();
  }
});

test('runProtocolLoop rejects oversized ServerInit nameLen before reading', async () => {
  const stream = new PassThrough();
  const ws = new FakeWebSocket();
  const session = new RfbBridgeSession({ ws, host: '127.0.0.1', port: 5900, stream });

  session.start();
  stream.push('RFB 003.008\n');
  stream.push(Buffer.from([1, 1])); // secType None
  stream.push(Buffer.alloc(4, 0)); // SecurityResult OK

  const serverInit = Buffer.alloc(24);
  serverInit.writeUInt16BE(800, 0);
  serverInit.writeUInt16BE(600, 2);
  serverInit.writeUInt32BE(MAX_RFB_NAME_BYTES + 1, 20);
  stream.push(serverInit);

  await waitFor(() => ws.sentText.some((m) => m.type === 'error'));
  const errMsg = ws.sentText.find((m) => m.type === 'error') as { message: string };
  assert.match(errMsg.message, /desktop name length too large/);
  session.close();
});

test('runProtocolLoop rejects oversized SetColourMapEntries count and ServerCutText len', async () => {
  // Case A: SetColourMapEntries count > MAX_RFB_COLOUR_MAP_ENTRIES
  {
    const peer = new MockRfbPeer();
    const stream = peer.createClientDuplex();
    const ws = new FakeWebSocket();
    const session = new RfbBridgeSession({ ws, host: '127.0.0.1', port: 5900, stream });

    session.start();
    peer.startHandshake();
    await waitFor(() => ws.sentText.some((m) => m.type === 'ready'));

    const msg = Buffer.alloc(6);
    msg[0] = 1; // SetColourMapEntries
    msg.writeUInt16BE(MAX_RFB_COLOUR_MAP_ENTRIES + 1, 4);
    peer.serverSide.write(msg);

    await waitFor(() => ws.sentText.some((m) => m.type === 'error'));
    const errMsg = ws.sentText.find((m) => m.type === 'error') as { message: string };
    assert.match(errMsg.message, /colour map entry count too large/);
    session.close();
  }

  // Case B: ServerCutText len > MAX_RFB_CUT_TEXT_BYTES
  {
    const peer = new MockRfbPeer();
    const stream = peer.createClientDuplex();
    const ws = new FakeWebSocket();
    const session = new RfbBridgeSession({ ws, host: '127.0.0.1', port: 5900, stream });

    session.start();
    peer.startHandshake();
    await waitFor(() => ws.sentText.some((m) => m.type === 'ready'));

    const msg = Buffer.alloc(8);
    msg[0] = 3; // ServerCutText
    msg.writeUInt32BE(MAX_RFB_CUT_TEXT_BYTES + 1, 4);
    peer.serverSide.write(msg);

    await waitFor(() => ws.sentText.some((m) => m.type === 'error'));
    const errMsg = ws.sentText.find((m) => m.type === 'error') as { message: string };
    assert.match(errMsg.message, /ServerCutText length too large/);
    session.close();
  }
});

test('handleFramebufferUpdate rejects oversized raw rectangle pixel byte size before allocating', async () => {
  const peer = new MockRfbPeer();
  const stream = peer.createClientDuplex();
  const ws = new FakeWebSocket();
  const session = new RfbBridgeSession({ ws, host: '127.0.0.1', port: 5900, stream });

  session.start();
  peer.startHandshake();
  await waitFor(() => ws.sentText.some((m) => m.type === 'ready'));

  // Malformed 65535 x 65535 raw rect header (~16 GiB) with zero pixel payload
  peer.sendFramebufferUpdate([{ x: 0, y: 0, width: 65535, height: 65535, encoding: RFB_ENCODING_RAW }]);

  await waitFor(() => ws.sentText.some((m) => m.type === 'error'));
  const errMsg = ws.sentText.find((m) => m.type === 'error') as { message: string };
  assert.match(errMsg.message, /raw rectangle byte size too large/);
  session.close();
});

// ---------------------------------------------------------------------------
// Phase 1 Bug 3: WebSocket backpressure pauses frame requests with hysteresis
// ---------------------------------------------------------------------------

test('scheduleNextFrame pauses when ws.bufferedAmount > 2 MiB and resumes below 1 MiB', async () => {
  const peer = new MockRfbPeer({ width: 16, height: 16 });
  const stream = peer.createClientDuplex();
  const ws = new FakeWebSocket();
  const session = new RfbBridgeSession({ ws, host: '127.0.0.1', port: 5900, quality: 'hd', stream });

  try {
    session.start();
    peer.startHandshake();
    await waitFor(() => peer.updateRequests.length === 1);

    // Simulate congested outbound WS buffer > 2 MiB before replying
    ws.bufferedAmount = WS_BACKPRESSURE_HIGH_WATER_BYTES + 1024;
    peer.sendRawRect(0, 0, 16, 16);
    await waitFor(() => ws.sentBinary.length >= 1);

    // Even after 350ms (well past 50ms hd interval and old 250ms delay), NO new update should be requested
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(peer.updateRequests.length, 1);

    // Drop to 1.5 MiB (between 1 MiB low-water and 2 MiB high-water) -> hysteresis keeps paused
    ws.bufferedAmount = WS_BACKPRESSURE_LOW_WATER_BYTES + 512 * 1024;
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(peer.updateRequests.length, 1);

    // Drop below 1 MiB -> frame requests resume!
    ws.bufferedAmount = WS_BACKPRESSURE_LOW_WATER_BYTES - 1;
    await waitFor(() => peer.updateRequests.length === 2);
    assert.equal(peer.updateRequests[1].incremental, true);

    // DesktopSize received while backpressured keeps pendingFullUpdate until drained
    ws.bufferedAmount = WS_BACKPRESSURE_HIGH_WATER_BYTES + 1024;
    peer.sendFramebufferUpdate([{ x: 0, y: 0, width: 640, height: 480, encoding: RFB_ENCODING_DESKTOP_SIZE }]);
    await waitFor(() => ws.sentText.some((m) => m.type === 'resize'));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(peer.updateRequests.length, 2);

    ws.bufferedAmount = 0;
    await waitFor(() => peer.updateRequests.length === 3);
    assert.deepEqual(peer.updateRequests[2], { incremental: false, x: 0, y: 0, width: 640, height: 480 });
  } finally {
    session.close();
  }
});

// ---------------------------------------------------------------------------
// Phase 1 Bug 4: charToKeysym rejects C1 controls (0x80..0x9f) and preserves Latin-1
// ---------------------------------------------------------------------------

test('charToKeysym rejects C0/DEL/C1 controls (0x80..0x9f) and maps Latin-1 (0xa0..0xff) & Unicode', () => {
  assert.equal(charToKeysym('\n'), 0xff0d);
  assert.equal(charToKeysym('\r'), 0xff0d);
  assert.equal(charToKeysym('\t'), 0xff09);
  assert.equal(charToKeysym('\x00'), null);
  assert.equal(charToKeysym('\x1b'), null);
  assert.equal(charToKeysym('\x7f'), null);

  // C1 control characters 0x80..0x9f must NOT be mapped
  for (let cp = 0x80; cp <= 0x9f; cp++) {
    assert.equal(charToKeysym(String.fromCodePoint(cp)), null, `expected null for 0x${cp.toString(16)}`);
  }

  // Printable ASCII & Latin-1 (0xa0..0xff)
  assert.equal(charToKeysym('A'), 0x41);
  assert.equal(charToKeysym('\u00a0'), 0x00a0);
  assert.equal(charToKeysym('é'), 0x00e9);
  assert.equal(charToKeysym('ÿ'), 0x00ff);

  // Beyond Latin-1 (> 0xff)
  assert.equal(charToKeysym('你'), 0x01000000 | '你'.codePointAt(0)!);
  assert.equal(charToKeysym('😀'), 0x01000000 | '😀'.codePointAt(0)!);
});

test('RfbBridgeSession text handler sends ClientCutText for printable Latin-1 and skips C1 KeyEvents', async () => {
  const peer = new MockRfbPeer();
  const stream = peer.createClientDuplex();
  const ws = new FakeWebSocket();
  const session = new RfbBridgeSession({ ws, host: '127.0.0.1', port: 5900, stream });

  try {
    session.start();
    peer.startHandshake();
    await waitFor(() => ws.sentText.some((m) => m.type === 'ready'));

    ws.emit('message', JSON.stringify({ type: 'text', text: 'café' }), false);
    await waitFor(() => peer.cutTexts.length === 1 && peer.keyEvents.length === 8);
    assert.deepEqual(peer.cutTexts, ['café']);
    assert.deepEqual(
      peer.keyEvents.map((e) => [e.down, e.keysym]),
      [
        [true, 0x63],
        [false, 0x63],
        [true, 0x61],
        [false, 0x61],
        [true, 0x66],
        [false, 0x66],
        [true, 0xe9],
        [false, 0xe9],
      ],
    );

    const beforeC1 = peer.keyEvents.length;
    ws.emit('message', JSON.stringify({ type: 'text', text: 'x\u0085y' }), false);
    await waitFor(() => peer.keyEvents.length >= beforeC1 + 4);
    assert.deepEqual(
      peer.keyEvents.slice(beforeC1).map((e) => e.keysym),
      [0x78, 0x78, 0x79, 0x79],
    );
  } finally {
    session.close();
  }
});

// ---------------------------------------------------------------------------
// Phase 1 Bug 5: Listener cleanup on ws and stream in close()
// ---------------------------------------------------------------------------

test('RfbBridgeSession.close() removes all attached listeners from ws and stream', async () => {
  const peer = new MockRfbPeer();
  const stream = peer.createClientDuplex();
  const ws = new FakeWebSocket();
  const externalClose = () => {};
  ws.once('close', externalClose);

  const session = new RfbBridgeSession({ ws, host: '127.0.0.1', port: 5900, stream });
  session.start();
  peer.startHandshake();
  await waitFor(() => ws.sentText.some((m) => m.type === 'ready'));

  assert.equal(ws.listenerCount('message'), 1);
  assert.equal(ws.listenerCount('error'), 1);
  assert.equal(stream.listenerCount('data'), 1);
  assert.equal(stream.listenerCount('end'), 1);
  assert.equal(stream.listenerCount('close'), 1);
  assert.equal(stream.listenerCount('error'), 1);

  session.close();

  assert.equal(ws.listenerCount('message'), 0);
  assert.equal(ws.listenerCount('close'), 0);
  assert.equal(ws.listenerCount('error'), 0);
  assert.equal(stream.listenerCount('data'), 0);
  assert.equal(stream.listenerCount('end'), 0);
  assert.equal(stream.listenerCount('close'), 0);
  assert.equal(stream.listenerCount('error'), 0);

  // Also test fallback to removeListener when off() is absent
  const legacyWs = new LegacyRemoveListenerWs();
  const stream2 = new PassThrough();
  const session2 = new RfbBridgeSession({
    ws: legacyWs as unknown as rfbModule.RfbWebSocketLike,
    host: '127.0.0.1',
    port: 5900,
    stream: stream2,
  });
  session2.start();
  assert.equal(legacyWs.listenerCount('message'), 1);
  assert.equal(legacyWs.listenerCount('close'), 1);
  assert.equal(legacyWs.listenerCount('error'), 1);
  session2.close();
  assert.equal(legacyWs.listenerCount('message'), 0);
  assert.equal(legacyWs.listenerCount('close'), 0);
  assert.equal(legacyWs.listenerCount('error'), 0);
});

// ---------------------------------------------------------------------------
// Phase 2: Re-exports & DES / wire helpers compatibility
// ---------------------------------------------------------------------------

test('Phase 2 split modules preserve all public exports and DES/wire behavior', () => {
  // Known FIPS 46-3 DES vectors:
  // 1) key=0x133457799bbcdff1, plaintext=0x0123456789abcdef -> 0x85e813540f0ab405
  // 2) key=0x0123456789abcdef, plaintext=0x0123456789abcdef -> 0x56cc09e7cfdc4cef
  const pt = Buffer.from('0123456789abcdef', 'hex');
  assert.equal(Buffer.from(desEncryptBlock(pt, Buffer.from('133457799bbcdff1', 'hex'))).toString('hex'), '85e813540f0ab405');
  assert.equal(Buffer.from(desEncryptBlock(pt, Buffer.from('0123456789abcdef', 'hex'))).toString('hex'), '56cc09e7cfdc4cef');
  assert.equal(desModule.desEncryptBlock, desEncryptBlock);
  assert.equal(desModule.vncDesEncrypt, vncDesEncrypt);
  assert.equal(desModule.encodeVncPasswordFile, encodeVncPasswordFile);

  // vncpasswd 8-byte file format
  const pwFile = encodeVncPasswordFile('secret');
  assert.equal(pwFile.length, 8);

  // Wire helpers & constants
  assert.equal(wireModule.parseRfbVersion, parseRfbVersion);
  assert.deepEqual(parseRfbVersion('RFB 003.008\n'), { major: 3, minor: 8, reply: 'RFB 003.008\n' });
  assert.deepEqual(parseRfbVersion('RFB 003.007\n'), { major: 3, minor: 7, reply: 'RFB 003.007\n' });
  assert.deepEqual(parseRfbVersion('RFB 003.003\n'), { major: 3, minor: 3, reply: 'RFB 003.003\n' });
  assert.equal(buildSetPixelFormat().length, 20);
  assert.equal(buildSetEncodings([RFB_ENCODING_RAW, RFB_ENCODING_COPYRECT, RFB_ENCODING_DESKTOP_SIZE]).length, 16);
  assert.equal(buildFramebufferUpdateRequest(true, 0, 0, 100, 200).length, 10);
  assert.equal(buildKeyEvent(0xff0d, true).length, 8);
  assert.equal(buildPointerEvent(10, 20, 1).length, 6);
  assert.equal(buildClientCutText('hi').length, 10);
  assert.equal(QUALITY_PRESETS.hd.webpQuality, 80);

  const pkt = encodeDirtyRectPacket(DIRTY_RECT_FORMAT_WEBP, 1, 2, 3, 4, Buffer.from([9, 8]));
  assert.equal(pkt[0], DIRTY_RECT_MAGIC);
  assert.equal(pkt[1], DIRTY_RECT_FORMAT_WEBP);
  assert.equal(pkt.readUInt16BE(2), 1);
  assert.equal(pkt.readUInt16BE(4), 2);
  assert.equal(pkt.readUInt16BE(6), 3);
  assert.equal(pkt.readUInt16BE(8), 4);
  assert.deepEqual(pkt.subarray(10), Buffer.from([9, 8]));
});

test('RfbBridgeSession uses injected encodeWebp and falls back to opaque raw RGBA when omitted or failing', async () => {
  const { DIRTY_RECT_FORMAT_RAW_RGBA } = rfbModule;

  // 1) With encodeWebp backed by KernelMediaService -> WebP packet
  const peer1 = new MockRfbPeer({ width: 4, height: 4 });
  const ws1 = new FakeWebSocket();
  const s1 = new RfbBridgeSession({ ws: ws1, host: '127.0.0.1', port: 5900, stream: peer1.createClientDuplex(), encodeWebp });
  try {
    s1.start();
    peer1.startHandshake();
    await waitFor(() => peer1.updateRequests.length === 1);
    peer1.sendRawRect(0, 0, 4, 4);
    await waitFor(() => ws1.sentBinary.length >= 1);
    assert.equal(ws1.sentBinary[0][0], DIRTY_RECT_MAGIC);
    assert.equal(ws1.sentBinary[0][1], DIRTY_RECT_FORMAT_WEBP);
  } finally {
    s1.close();
  }

  // 2) Without encodeWebp -> opaque raw RGBA fallback
  const peer2 = new MockRfbPeer({ width: 2, height: 2 });
  const ws2 = new FakeWebSocket();
  const s2 = new RfbBridgeSession({ ws: ws2, host: '127.0.0.1', port: 5900, stream: peer2.createClientDuplex() });
  try {
    s2.start();
    peer2.startHandshake();
    await waitFor(() => peer2.updateRequests.length === 1);
    peer2.sendRawRect(0, 0, 2, 2);
    await waitFor(() => ws2.sentBinary.length >= 1);
    assert.equal(ws2.sentBinary[0][0], DIRTY_RECT_MAGIC);
    assert.equal(ws2.sentBinary[0][1], DIRTY_RECT_FORMAT_RAW_RGBA);
    assert.equal(ws2.sentBinary[0].length, 10 + 2 * 2 * 4);
    assert.equal(ws2.sentBinary[0][13], 0xff);
  } finally {
    s2.close();
  }

  // 3) Throwing encodeWebp -> opaque raw RGBA fallback
  const peer3 = new MockRfbPeer({ width: 2, height: 2 });
  const ws3 = new FakeWebSocket();
  const s3 = new RfbBridgeSession({
    ws: ws3,
    host: '127.0.0.1',
    port: 5900,
    stream: peer3.createClientDuplex(),
    encodeWebp: async () => {
      throw new Error('encoder unavailable');
    },
  });
  try {
    s3.start();
    peer3.startHandshake();
    await waitFor(() => peer3.updateRequests.length === 1);
    peer3.sendRawRect(0, 0, 2, 2);
    await waitFor(() => ws3.sentBinary.length >= 1);
    assert.equal(ws3.sentBinary[0][1], DIRTY_RECT_FORMAT_RAW_RGBA);
  } finally {
    s3.close();
  }
});
