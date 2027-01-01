import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import sharp from 'sharp';
import { WebSocket } from 'ws';

import type { DesktopStatus } from '../kernel-plugins/desktop/shared/types.js';

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-desktop-test-'));
process.env.PI_BOT_DATA = tempDataDir;
process.env.PI_BOT_NO_SERVE = '1';
delete process.env.PI_BOT_PASSWORD;

const { app, platform } = await import('../src/server.js');
const { KernelHttpService } = await import('../src/kernel/services/http-registry.js');
const { KernelMediaService } = await import('../src/kernel/services/media-service.js');
const {
  DesktopService,
  buildIsolatedDesktopEnv,
  buildXstartupScript,
  defaultDetectPrimaryXorgDisplay,
  defaultVerifyManagedPid,
  normalizeVncPassword,
} = await import('../kernel-plugins/desktop/server/service.js');
const desktopEnvMod = await import('../kernel-plugins/desktop/server/env.js');
const {
  DIRTY_RECT_FORMAT_WEBP,
  DIRTY_RECT_MAGIC,
  QUALITY_PRESETS,
  RFB_ENCODING_COPYRECT,
  RFB_ENCODING_DESKTOP_SIZE,
  RFB_ENCODING_RAW,
  RfbBridgeSession,
  encodeVncPasswordFile,
  vncDesEncrypt,
} = await import('../kernel-plugins/desktop/server/rfb.js');
const { createDesktopApi, createDesktopWsHandler } = await import('../kernel-plugins/desktop/index.js');
const { verifyWebSocketUpgradeRequest } = await import('../src/routes/ws-guard.js');
const { AUTH_COOKIE_NAME, authenticateHeaders, createSessionToken, registerAuth, resolveInstanceSecret } = await import(
  '../src/routes/auth.js'
);
const { BrowserSessions } = await import('../src/runtime/browser-ext/sessions.js');
const { toAllowedHostSet, verifyHostHeader } = await import('../src/routes/host-guard.js');
const { isOriginAllowed, toAllowedOriginSet } = await import('../src/routes/write-guard.js');

after(async () => {
  delete process.env.PI_BOT_PASSWORD;
  await platform.stop();
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

class FakeChildProcess extends EventEmitter {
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

class FakeBridgeWebSocket extends EventEmitter {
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

function makeFakeStatus(overrides: Partial<DesktopStatus> = {}): DesktopStatus {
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

function makePatternRgba(width: number, height: number): Buffer {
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

async function startMockRfbServer(options: {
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

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function decodeDirtyRect(buf: Buffer): { format: number; x: number; y: number; width: number; height: number; payload: Buffer } {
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

// ---------------------------------------------------------------------------
// 1. DesktopService (Linux & macOS & unsupported via injected test doubles)
// ---------------------------------------------------------------------------

test('DesktopService (simulated Linux): 未安装 -> runSetup -> 已安装 -> start -> stop -> restart 完整闭环', async () => {
  const svcDataDir = fs.mkdtempSync(path.join(tempDataDir, 'svc-linux-'));
  const installedBins = new Set<string>();
  let portUp = false;
  let nextPid = 41000;
  const spawned: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv; child: FakeChildProcess }> = [];
  const killed: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];

  const svc = new DesktopService({
    platform: 'linux',
    dataDir: svcDataDir,
    host: '127.0.0.1',
    port: 5999,
    display: ':99',
    resolution: '1280x800',
    readyTimeoutMs: 1000,
    readyPollIntervalMs: 10,
    stopTimeoutMs: 500,
    whichCommand: (cmd) => installedBins.has(cmd),
    checkPasswordlessSudo: () => true,
    probeTcpPort: async () => portUp,
    spawnProcess: (command, args, opts) => {
      const pid = ++nextPid;
      const child = new FakeChildProcess(pid);
      spawned.push({ command, args, env: opts?.env, child });
      if (command === 'Xvnc') {
        setTimeout(() => {
          portUp = true;
        }, 15);
      }
      return child;
    },
    killProcess: (pid, signal) => {
      killed.push({ pid, signal });
      if (signal === 'SIGTERM') {
        portUp = false;
      }
    },
    runSetupCommand: async (command, onLine) => {
      assert.match(command, /apt-get install -y tigervnc-standalone-server/);
      for (let i = 1; i <= 205; i++) {
        onLine(`setup log line ${i}`);
      }
      installedBins.add('Xvnc');
      installedBins.add('startxfce4');
      installedBins.add('dbus-launch');
      return { ok: true };
    },
  });

  // 1) 未安装状态
  const initial = await svc.status();
  assert.equal(initial.platform, 'linux');
  assert.equal(initial.mode, 'virtual-xvnc');
  assert.equal(initial.supported, true);
  assert.equal(initial.installed, false);
  assert.equal(initial.running, false);
  assert.equal(initial.managed, true);
  assert.equal(initial.passwordlessSudo, true);
  assert.equal(initial.installCommand, initial.aptCommand);
  assert.equal(initial.dependencies.length, 3);
  assert.equal(initial.dependencies.every((d) => !d.installed), true);

  const startBeforeInstall = await svc.start();
  assert.equal(startBeforeInstall.ok, false);
  assert.equal(spawned.length, 0);

  // 2) 异步安装并截断 200 行日志
  await svc.runSetup();
  const setupDone = await svc.waitForSetup();
  assert.equal(setupDone.state, 'succeeded');
  assert.equal(setupDone.logs.length, 200);
  assert.equal(setupDone.logs[0], 'setup log line 6');
  assert.equal(setupDone.logs[199], 'setup log line 205');

  const afterInstall = await svc.status();
  assert.equal(afterInstall.installed, true);
  assert.equal(afterInstall.running, false);

  // 3) 启动桌面：写入 xstartup (0755)、vnc.key/vnc.passwd (0600)、启动 Xvnc (VncAuth + -nolisten tcp) 与 xstartup、写 xvnc.pid
  const started = await svc.start();
  assert.equal(started.ok, true);
  assert.equal(started.status.running, true);
  assert.equal(started.status.pid, 41001);
  assert.equal(spawned.length, 2);
  assert.equal(spawned[0].command, 'Xvnc');
  assert.ok(spawned[0].args.includes(':99'));
  assert.ok(spawned[0].args.includes('-nolisten'));
  assert.ok(spawned[0].args.includes('tcp'));
  assert.ok(spawned[0].args.includes('VncAuth'));
  assert.ok(spawned[0].args.includes('-rfbauth'));
  assert.ok(spawned[0].args.includes(path.join(svcDataDir, 'desktop', 'vnc.passwd')));
  assert.ok(spawned[0].args.includes('1280x800'));
  assert.ok(spawned[0].args.includes('5999'));
  assert.equal(spawned[1].command, path.join(svcDataDir, 'desktop', 'xstartup'));
  assert.equal(spawned[1].env?.DISPLAY, ':99');

  const xstartupStat = fs.statSync(path.join(svcDataDir, 'desktop', 'xstartup'));
  assert.equal(xstartupStat.mode & 0o777, 0o755);
  const vncKeyStat = fs.statSync(path.join(svcDataDir, 'desktop', 'vnc.key'));
  assert.equal(vncKeyStat.mode & 0o777, 0o600);
  const vncPasswdStat = fs.statSync(path.join(svcDataDir, 'desktop', 'vnc.passwd'));
  assert.equal(vncPasswdStat.mode & 0o777, 0o600);
  assert.equal(vncPasswdStat.size, 8);
  assert.equal(svc.getRfbPassword()?.length, 8);
  assert.equal(fs.readFileSync(path.join(svcDataDir, 'desktop', 'xvnc.pid'), 'utf8').trim(), '41001');

  // 4) 停止桌面：只 SIGTERM 跟踪的 PID，清理 pid 文件
  const stopped = await svc.stop();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.status.running, false);
  assert.equal(fs.existsSync(path.join(svcDataDir, 'desktop', 'xvnc.pid')), false);
  assert.deepEqual(
    killed.map((k) => [k.pid, k.signal]),
    [
      [41002, 'SIGTERM'],
      [41001, 'SIGTERM'],
    ],
  );

  // 4b) 跨进程残留 xvnc.pid 防护：若 pid 不是 Xvnc 进程（或为自身 pid），stop() 仅清理 pidfile 而不发 SIGTERM
  killed.length = 0;
  fs.writeFileSync(path.join(svcDataDir, 'desktop', 'xvnc.pid'), `${process.pid}\n`, 'utf8');
  await svc.stop();
  assert.equal(killed.length, 0);
  assert.equal(fs.existsSync(path.join(svcDataDir, 'desktop', 'xvnc.pid')), false);

  fs.writeFileSync(path.join(svcDataDir, 'desktop', 'xvnc.pid'), '54321\n', 'utf8');
  await svc.stop();
  assert.equal(killed.length, 0);
  assert.equal(fs.existsSync(path.join(svcDataDir, 'desktop', 'xvnc.pid')), false);

  // 5) 重启桌面：起新进程
  const restarted = await svc.restart();
  assert.equal(restarted.ok, true);
  assert.equal(restarted.status.running, true);
  assert.equal(restarted.status.pid, 41003);

  await svc.stop();
});

test('DesktopService: runSetup 失败时记录 failed 状态，且 simulated macOS / unsupported 不越权管理进程', async () => {
  const failSvc = new DesktopService({
    platform: 'linux',
    dataDir: path.join(tempDataDir, 'svc-fail'),
    whichCommand: () => false,
    checkPasswordlessSudo: () => true,
    probeTcpPort: async () => false,
    runSetupCommand: async (_cmd, onLine) => {
      onLine('E: Unable to locate package');
      return { ok: false, error: '安装命令退出码: 100' };
    },
  });

  await failSvc.runSetup();
  const failed = await failSvc.waitForSetup();
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error, '安装命令退出码: 100');
  assert.deepEqual(failed.logs, ['E: Unable to locate package']);

  let macPortUp = false;
  let spawnCount = 0;
  let killCount = 0;
  const macSvc = new DesktopService({
    platform: 'darwin',
    dataDir: path.join(tempDataDir, 'svc-mac'),
    probeTcpPort: async () => macPortUp,
    spawnProcess: () => {
      spawnCount += 1;
      return new FakeChildProcess(99999);
    },
    killProcess: () => {
      killCount += 1;
    },
  });

  const macDown = await macSvc.status();
  assert.equal(macDown.platform, 'darwin');
  assert.equal(macDown.mode, 'darwin');
  assert.equal(macDown.supported, true);
  assert.equal(macDown.installed, true);
  assert.equal(macDown.managed, false);
  assert.equal(macDown.running, false);
  assert.equal(macDown.port, 5900);
  assert.match(macDown.message, /系统设置 → 通用 → 共享 → 屏幕共享/);
  assert.equal((await macSvc.start()).ok, false);

  macPortUp = true;
  const macUp = await macSvc.status();
  assert.equal(macUp.running, true);
  assert.equal((await macSvc.start()).ok, true);
  assert.equal((await macSvc.stop()).ok, true);
  assert.equal(spawnCount, 0);
  assert.equal(killCount, 0);

  const winSvc = new DesktopService({
    platform: 'win32',
    dataDir: path.join(tempDataDir, 'svc-win'),
  });
  const winStatus = await winSvc.status();
  assert.equal(winStatus.platform, 'unsupported');
  assert.equal(winStatus.mode, 'unsupported');
  assert.equal(winStatus.supported, false);
  assert.equal(winStatus.installed, false);
});

test('DesktopService (simulated Linux): 宿主机存在 GNOME Wayland 环境变量时彻底隔离 Xvnc/xstartup 环境与外部 VNC 模式', async () => {
  const svcDataDir = fs.mkdtempSync(path.join(tempDataDir, 'svc-wayland-iso-'));
  const spawned: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv; child: FakeChildProcess }> = [];
  let portUp = false;
  let nextPid = 51000;

  const envKeys = [
    'WAYLAND_DISPLAY',
    'XDG_SESSION_TYPE',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'GDK_BACKEND',
    'GNOME_DESKTOP_SESSION_ID',
    'PI_BOT_DESKTOP_EXTERNAL',
    'PI_BOT_DESKTOP_PORT',
    'PI_BOT_DESKTOP_PASSWORD',
  ] as const;
  const savedEnv = new Map<string, string | undefined>();
  for (const key of envKeys) {
    savedEnv.set(key, process.env[key]);
  }

  try {
    process.env.WAYLAND_DISPLAY = 'wayland-0';
    process.env.XDG_SESSION_TYPE = 'wayland';
    process.env.XDG_RUNTIME_DIR = '/run/user/1000';
    process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/run/user/1000/bus';
    process.env.GDK_BACKEND = 'wayland';
    process.env.GNOME_DESKTOP_SESSION_ID = 'this-is-deprecated';
    delete process.env.PI_BOT_DESKTOP_EXTERNAL;
    delete process.env.PI_BOT_DESKTOP_PORT;
    delete process.env.PI_BOT_DESKTOP_PASSWORD;

    const svc = new DesktopService({
      platform: 'linux',
      dataDir: svcDataDir,
      host: '127.0.0.1',
      port: 5999,
      display: ':99',
      readyTimeoutMs: 1000,
      readyPollIntervalMs: 10,
      stopTimeoutMs: 200,
      whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
      checkPasswordlessSudo: () => false,
      probeTcpPort: async () => portUp,
      spawnProcess: (command, args, opts) => {
        const pid = ++nextPid;
        const child = new FakeChildProcess(pid);
        spawned.push({ command, args, env: opts?.env, child });
        if (command === 'Xvnc') {
          setTimeout(() => {
            portUp = true;
          }, 15);
        }
        return child;
      },
      killProcess: (_pid, signal) => {
        if (signal === 'SIGTERM') portUp = false;
      },
    });

    const started = await svc.start();
    assert.equal(started.ok, true);
    assert.equal(spawned.length, 2);

    const expectedRuntimeDir = path.join(svcDataDir, 'desktop', 'runtime');
    assert.equal(fs.existsSync(expectedRuntimeDir), true);

    const xstartupEnv = spawned[1].env;
    assert.ok(xstartupEnv, 'expected xstartup env to be passed');
    assert.equal(xstartupEnv.WAYLAND_DISPLAY, undefined);
    assert.equal(xstartupEnv.DBUS_SESSION_BUS_ADDRESS, undefined);
    assert.equal(xstartupEnv.GNOME_DESKTOP_SESSION_ID, undefined);
    assert.equal(xstartupEnv.DISPLAY, ':99');
    assert.equal(xstartupEnv.GDK_BACKEND, 'x11');
    assert.equal(xstartupEnv.XDG_SESSION_TYPE, 'x11');
    assert.equal(xstartupEnv.XDG_CURRENT_DESKTOP, 'XFCE');
    assert.equal(xstartupEnv.XDG_RUNTIME_DIR, expectedRuntimeDir);
    assert.notEqual(xstartupEnv.XDG_RUNTIME_DIR, '/run/user/1000');

    const xvncEnv = spawned[0].env;
    assert.ok(xvncEnv, 'expected Xvnc env to be passed');
    assert.equal(xvncEnv.WAYLAND_DISPLAY, undefined);
    assert.equal(xvncEnv.XDG_RUNTIME_DIR, expectedRuntimeDir);

    const xstartupScript = fs.readFileSync(path.join(svcDataDir, 'desktop', 'xstartup'), 'utf8');
    assert.match(xstartupScript, /^unset WAYLAND_DISPLAY$/m);
    assert.match(xstartupScript, /^unset DBUS_SESSION_BUS_ADDRESS$/m);
    assert.match(xstartupScript, /^export GDK_BACKEND=x11$/m);
    assert.match(xstartupScript, /^export XDG_SESSION_TYPE=x11$/m);
    assert.match(xstartupScript, /\bdbus-run-session\b/);

    await svc.stop();

    // 外部 VNC 模式 (PI_BOT_DESKTOP_EXTERNAL=1)：直连宿主机现有桌面端口（默认 5900），不启动 Xvnc 且不泄露托管 vnc.key
    process.env.PI_BOT_DESKTOP_EXTERNAL = '1';
    let probedPort: number | undefined;
    const extSvc = new DesktopService({
      platform: 'linux',
      dataDir: svcDataDir,
      host: '127.0.0.1',
      whichCommand: () => false,
      probeTcpPort: async (_h, p) => {
        probedPort = p;
        return false;
      },
    });
    const extDown = await extSvc.status();
    assert.equal(extDown.mode, 'external');
    assert.equal(extDown.managed, false);
    assert.equal(extDown.installed, true);
    assert.equal(extDown.running, false);
    assert.equal(extDown.port, 5900);
    assert.equal(probedPort, 5900);
    assert.equal(extSvc.getRfbPassword(), undefined);

    process.env.PI_BOT_DESKTOP_PORT = '5901';
    process.env.PI_BOT_DESKTOP_PASSWORD = 'host-vnc-pw';
    const extUpSvc = new DesktopService({
      platform: 'linux',
      dataDir: svcDataDir,
      probeTcpPort: async (_h, p) => {
        probedPort = p;
        return true;
      },
    });
    const extUp = await extUpSvc.status();
    assert.equal(extUp.mode, 'external');
    assert.equal(extUp.managed, false);
    assert.equal(extUp.running, true);
    assert.equal(extUp.port, 5901);
    assert.equal(probedPort, 5901);
    assert.equal(extUpSvc.getRfbPassword(), 'host-vnc');
  } finally {
    for (const [key, value] of savedEnv) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
});

test('DesktopService (simulated Linux): 检测到主桌面 Xorg 与 x11vnc 时直接共享原桌面，不启动 xstartup', async () => {
  const svcDataDir = fs.mkdtempSync(path.join(tempDataDir, 'svc-primary-x11vnc-'));
  let portUp = false;
  let nextPid = 61000;
  const spawned: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv; child: FakeChildProcess }> = [];
  const killed: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];

  const svc = new DesktopService({
    platform: 'linux',
    dataDir: svcDataDir,
    host: '127.0.0.1',
    port: 5999,
    readyTimeoutMs: 1000,
    readyPollIntervalMs: 10,
    stopTimeoutMs: 300,
    detectPrimaryXorgDisplay: () => ({ display: ':0', authFile: '/run/user/1000/gdm/Xauthority' }),
    whichCommand: (cmd) => cmd === 'x11vnc',
    checkPasswordlessSudo: () => false,
    probeTcpPort: async () => portUp,
    spawnProcess: (command, args, opts) => {
      const pid = ++nextPid;
      const child = new FakeChildProcess(pid);
      spawned.push({ command, args, env: opts?.env, child });
      if (command === 'x11vnc') {
        setTimeout(() => {
          portUp = true;
        }, 15);
      }
      return child;
    },
    killProcess: (pid, signal) => {
      killed.push({ pid, signal });
      if (signal === 'SIGTERM') {
        portUp = false;
      }
    },
  });

  const initial = await svc.status();
  assert.equal(initial.platform, 'linux');
  assert.equal(initial.mode, 'primary-x11vnc');
  assert.equal(initial.supported, true);
  assert.equal(initial.installed, true);
  assert.equal(initial.managed, true);
  assert.equal(initial.running, false);
  assert.equal(initial.display, ':0');
  assert.match(initial.message, /已检测到本机主桌面 \(DISPLAY=:0\)/);

  const started = await svc.start();
  assert.equal(started.ok, true);
  assert.equal(started.status.running, true);
  assert.equal(started.status.display, ':0');
  assert.equal(started.status.pid, 61001);
  assert.match(started.status.message, /主桌面共享运行中/);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].command, 'x11vnc');
  assert.deepEqual(spawned[0].args, [
    '-display',
    ':0',
    '-auth',
    '/run/user/1000/gdm/Xauthority',
    '-localhost',
    '-rfbauth',
    path.join(svcDataDir, 'desktop', 'vnc.passwd'),
    '-rfbport',
    '5999',
    '-forever',
    '-shared',
    '-noxdamage',
  ]);
  assert.equal(fs.existsSync(path.join(svcDataDir, 'desktop', 'xstartup')), false);
  assert.equal(fs.readFileSync(path.join(svcDataDir, 'desktop', 'xvnc.pid'), 'utf8').trim(), '61001');

  const stopped = await svc.stop();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.status.running, false);
  assert.deepEqual(
    killed.map((k) => [k.pid, k.signal]),
    [[61001, 'SIGTERM']],
  );
  assert.equal(fs.existsSync(path.join(svcDataDir, 'desktop', 'xvnc.pid')), false);
});

// ---------------------------------------------------------------------------
// 2. RfbBridgeSession against real local net.createServer mock RFB 3.8
// ---------------------------------------------------------------------------

test('RfbBridgeSession: 完整校验 RFB 3.8 握手、Raw->WebP、CopyRect、DesktopSize、指针/按键/中文文本/快捷键与 hd/saver 切换', async () => {
  const rfb = await startMockRfbServer({ width: 32, height: 32, name: 'PiTestDesktop' });
  const ws = new FakeBridgeWebSocket();
  const media = new KernelMediaService();
  const session = new RfbBridgeSession({
    ws,
    host: '127.0.0.1',
    port: rfb.port,
    quality: 'hd',
    encodeWebp: (rgba, width, height, quality) =>
      media.encodeRaw(rgba, { width, height, channels: 4, format: 'webp', removeAlpha: true, quality }),
  });

  try {
    session.start();

    // 1) 等待 ready + 首帧 WebP
    await waitFor(() => ws.sentText.some((m) => m.type === 'ready') && ws.sentBinary.length >= 1);

    assert.deepEqual(rfb.clientVersions, ['RFB 003.008\n']);
    assert.deepEqual(rfb.chosenSecurity, [1]);
    assert.deepEqual(rfb.clientInits, [1]);
    assert.deepEqual(rfb.pixelFormats[0], {
      bpp: 32,
      depth: 24,
      bigEndian: 0,
      trueColour: 1,
      redMax: 255,
      greenMax: 255,
      blueMax: 255,
      redShift: 0,
      greenShift: 8,
      blueShift: 16,
    });
    assert.deepEqual(rfb.encodings[0], [RFB_ENCODING_RAW, RFB_ENCODING_COPYRECT, RFB_ENCODING_DESKTOP_SIZE]);
    assert.deepEqual(rfb.updateRequests[0], { incremental: false, x: 0, y: 0, width: 32, height: 32 });

    assert.deepEqual(ws.sentText[0], {
      type: 'ready',
      width: 32,
      height: 32,
      name: 'PiTestDesktop',
      quality: 'hd',
    });

    const hdFrame = decodeDirtyRect(ws.sentBinary[0]);
    assert.equal(hdFrame.format, DIRTY_RECT_FORMAT_WEBP);
    assert.equal(hdFrame.x, 0);
    assert.equal(hdFrame.y, 0);
    assert.equal(hdFrame.width, 32);
    assert.equal(hdFrame.height, 32);
    const hdMeta = await sharp(hdFrame.payload).metadata();
    assert.equal(hdMeta.format, 'webp');
    assert.equal(hdMeta.width, 32);
    assert.equal(hdMeta.height, 32);

    // 2) 切换到 saver 并刷新同一帧：验证 quality 回显与更小的 WebP 负载
    assert.equal(QUALITY_PRESETS.hd.webpQuality, 80);
    assert.equal(QUALITY_PRESETS.saver.webpQuality, 38);

    const prevBinaryCount = ws.sentBinary.length;
    const prevReqCount = rfb.updateRequests.length;
    ws.emit('message', JSON.stringify({ type: 'quality', mode: 'saver' }), false);
    assert.equal(session.getQuality(), 'saver');
    assert.ok(ws.sentText.some((m) => m.type === 'quality' && m.mode === 'saver'));

    ws.emit('message', JSON.stringify({ type: 'refresh' }), false);
    await waitFor(() => rfb.updateRequests.length > prevReqCount);
    assert.equal(rfb.updateRequests[rfb.updateRequests.length - 1].incremental, false);

    rfb.sendRawRect(0, 0, 32, 32, makePatternRgba(32, 32));
    await waitFor(() => ws.sentBinary.length > prevBinaryCount);
    const saverFrame = decodeDirtyRect(ws.sentBinary[ws.sentBinary.length - 1]);
    assert.equal(saverFrame.format, DIRTY_RECT_FORMAT_WEBP);
    const saverMeta = await sharp(saverFrame.payload).metadata();
    assert.equal(saverMeta.format, 'webp');
    assert.ok(
      saverFrame.payload.length < hdFrame.payload.length,
      `expected saver WebP (${saverFrame.payload.length}B) < hd WebP (${hdFrame.payload.length}B)`,
    );

    // 3) CopyRect 与 DesktopSize
    rfb.sendCopyRect(4, 8, 12, 10, 1, 2);
    await waitFor(() => ws.sentText.some((m) => m.type === 'copyrect'));
    assert.deepEqual(
      ws.sentText.find((m) => m.type === 'copyrect'),
      { type: 'copyrect', x: 4, y: 8, width: 12, height: 10, srcX: 1, srcY: 2 },
    );

    const reqBeforeResize = rfb.updateRequests.length;
    rfb.sendDesktopSize(1024, 768);
    await waitFor(() => ws.sentText.some((m) => m.type === 'resize'));
    assert.deepEqual(
      ws.sentText.find((m) => m.type === 'resize'),
      { type: 'resize', width: 1024, height: 768 },
    );
    assert.deepEqual(session.getDimensions(), { width: 1024, height: 768 });

    await waitFor(() => rfb.updateRequests.length > reqBeforeResize);
    const incAfterResize = rfb.updateRequests[rfb.updateRequests.length - 1];
    assert.equal(incAfterResize.incremental, false);
    assert.equal(incAfterResize.width, 1024);
    assert.equal(incAfterResize.height, 768);

    // 4) PointerEvent & KeyEvent
    ws.emit('message', JSON.stringify({ type: 'pointer', x: 150, y: 220, mask: 5 }), false);
    await waitFor(() => rfb.pointerEvents.length >= 1);
    assert.deepEqual(rfb.pointerEvents[0], { x: 150, y: 220, mask: 5 });

    ws.emit('message', JSON.stringify({ type: 'key', keysym: 0xff0d, down: true }), false);
    ws.emit('message', JSON.stringify({ type: 'key', keysym: 0xff0d, down: false }), false);
    await waitFor(() => rfb.keyEvents.length >= 2);
    assert.deepEqual(rfb.keyEvents.slice(0, 2), [
      { down: true, keysym: 0xff0d },
      { down: false, keysym: 0xff0d },
    ]);

    // 5) Latin-1 text (ClientCutText + KeyEvents) & Unicode/CJK text (KeyEvents with 0x01000000 | cp)
    const keysBeforeText = rfb.keyEvents.length;
    ws.emit('message', JSON.stringify({ type: 'text', text: 'ab' }), false);
    await waitFor(() => rfb.cutTexts.length >= 1 && rfb.keyEvents.length >= keysBeforeText + 4);
    assert.deepEqual(rfb.cutTexts, ['ab']);
    assert.deepEqual(rfb.keyEvents.slice(keysBeforeText, keysBeforeText + 4), [
      { down: true, keysym: 0x61 },
      { down: false, keysym: 0x61 },
      { down: true, keysym: 0x62 },
      { down: false, keysym: 0x62 },
    ]);

    const keysBeforeCjk = rfb.keyEvents.length;
    ws.emit('message', JSON.stringify({ type: 'text', text: '你好\n' }), false);
    await waitFor(() => rfb.keyEvents.length >= keysBeforeCjk + 6);
    assert.equal(rfb.cutTexts.length, 1); // 非 Latin-1 不发 ClientCutText
    const cpNi = 0x01000000 | '你'.codePointAt(0)!;
    const cpHao = 0x01000000 | '好'.codePointAt(0)!;
    assert.deepEqual(rfb.keyEvents.slice(keysBeforeCjk, keysBeforeCjk + 6), [
      { down: true, keysym: cpNi },
      { down: false, keysym: cpNi },
      { down: true, keysym: cpHao },
      { down: false, keysym: cpHao },
      { down: true, keysym: 0xff0d },
      { down: false, keysym: 0xff0d },
    ]);

    // 6) Shortcut (按顺序按下，逆序松开)
    const keysBeforeShortcut = rfb.keyEvents.length;
    ws.emit('message', JSON.stringify({ type: 'shortcut', keys: [0xffe3, 0x0063] }), false);
    await waitFor(() => rfb.keyEvents.length >= keysBeforeShortcut + 4);
    assert.deepEqual(rfb.keyEvents.slice(keysBeforeShortcut, keysBeforeShortcut + 4), [
      { down: true, keysym: 0xffe3 },
      { down: true, keysym: 0x0063 },
      { down: false, keysym: 0x0063 },
      { down: false, keysym: 0xffe3 },
    ]);
  } finally {
    session.close();
    await rfb.close();
  }
});

test('RfbBridgeSession: 支持 RFB Type 2 VNC Auth DES 质询应答', async () => {
  const rfb = await startMockRfbServer({
    width: 16,
    height: 16,
    name: 'AuthDesktop',
    securityType: 2,
    password: 'my-vnc-pw',
    autoReplyFirstUpdate: false,
  });
  const ws = new FakeBridgeWebSocket();
  const session = new RfbBridgeSession({
    ws,
    host: '127.0.0.1',
    port: rfb.port,
    password: 'my-vnc-pw',
  });

  try {
    session.start();
    await waitFor(() => ws.sentText.some((m) => m.type === 'ready'));
    assert.deepEqual(rfb.chosenSecurity, [2]);
    assert.deepEqual(ws.sentText[0], {
      type: 'ready',
      width: 16,
      height: 16,
      name: 'AuthDesktop',
      quality: 'hd',
    });
  } finally {
    session.close();
    await rfb.close();
  }
});

// ---------------------------------------------------------------------------
// 3. HTTP routes & /api/p/desktop/ws guards + upgrade bridge
// ---------------------------------------------------------------------------

test('HTTP routes: /api/p/desktop/{status,start,stop,restart,setup} 正常路径与 409 错误分支', async () => {
  let currentStatus = makeFakeStatus({ installed: false, running: false, passwordlessSudo: false });
  const calls: string[] = [];
  const fakeDesktop = {
    status: async () => currentStatus,
    start: async () => {
      calls.push('start');
      currentStatus = { ...currentStatus, running: true };
      return { ok: true, status: currentStatus };
    },
    stop: async () => {
      calls.push('stop');
      currentStatus = { ...currentStatus, running: false };
      return { ok: true, status: currentStatus };
    },
    restart: async () => {
      calls.push('restart');
      currentStatus = { ...currentStatus, running: true };
      return { ok: true, status: currentStatus };
    },
    runSetup: async () => {
      calls.push('setup');
      return { state: 'running' as const, logs: ['starting'], startedAt: 1 };
    },
  };

  const mini = createDesktopApi(fakeDesktop as unknown as InstanceType<typeof DesktopService>);

  // GET /status
  const statusRes = await mini.request('http://localhost/status');
  assert.equal(statusRes.status, 200);
  assert.equal(((await statusRes.json()) as DesktopStatus).installed, false);

  // POST /start when not installed -> 409 desktop_not_installed
  const startUninstalled = await mini.request('http://localhost/start', { method: 'POST' });
  assert.equal(startUninstalled.status, 409);
  assert.equal(((await startUninstalled.json()) as { code: string }).code, 'desktop_not_installed');

  // POST /restart when not installed -> 409 desktop_not_installed
  const restartUninstalled = await mini.request('http://localhost/restart', { method: 'POST' });
  assert.equal(restartUninstalled.status, 409);
  assert.equal(((await restartUninstalled.json()) as { code: string }).code, 'desktop_not_installed');

  // POST /setup without passwordless sudo -> 409 sudo_password_required
  const setupNoSudo = await mini.request('http://localhost/setup', { method: 'POST' });
  assert.equal(setupNoSudo.status, 409);
  const setupNoSudoBody = (await setupNoSudo.json()) as { code: string; installCommand: string };
  assert.equal(setupNoSudoBody.code, 'sudo_password_required');
  assert.equal(setupNoSudoBody.installCommand, currentStatus.installCommand);

  // POST /start & /restart when unsupported -> 409 desktop_unsupported
  currentStatus = makeFakeStatus({
    platform: 'unsupported',
    mode: 'unsupported',
    supported: false,
    installed: false,
    running: false,
  });
  const startUnsupported = await mini.request('http://localhost/start', { method: 'POST' });
  assert.equal(startUnsupported.status, 409);
  assert.equal(((await startUnsupported.json()) as { code: string }).code, 'desktop_unsupported');

  const restartUnsupported = await mini.request('http://localhost/restart', { method: 'POST' });
  assert.equal(restartUnsupported.status, 409);
  assert.equal(((await restartUnsupported.json()) as { code: string }).code, 'desktop_unsupported');

  // POST /setup when non-linux -> 409 desktop_setup_unsupported
  const setupUnsupported = await mini.request('http://localhost/setup', { method: 'POST' });
  assert.equal(setupUnsupported.status, 409);
  assert.equal(((await setupUnsupported.json()) as { code: string }).code, 'desktop_setup_unsupported');

  // POST /setup on Linux with passwordlessSudo -> 200
  currentStatus = makeFakeStatus({ platform: 'linux', installed: false, running: false, passwordlessSudo: true });
  const setupOk = await mini.request('http://localhost/setup', { method: 'POST' });
  assert.equal(setupOk.status, 200);
  assert.equal(((await setupOk.json()) as { ok: boolean }).ok, true);

  // POST /start, /restart, /stop when installed -> 200
  currentStatus = makeFakeStatus({ platform: 'linux', installed: true, running: false });
  const startOk = await mini.request('http://localhost/start', { method: 'POST' });
  assert.equal(startOk.status, 200);
  assert.equal(((await startOk.json()) as { ok: boolean; status: DesktopStatus }).status.running, true);

  const restartOk = await mini.request('http://localhost/restart', { method: 'POST' });
  assert.equal(restartOk.status, 200);

  const stopOk = await mini.request('http://localhost/stop', { method: 'POST' });
  assert.equal(stopOk.status, 200);
  assert.equal(((await stopOk.json()) as { ok: boolean; status: DesktopStatus }).status.running, false);

  assert.deepEqual(calls, ['setup', 'start', 'restart', 'stop']);
});

test('server.ts 接线: /api/p/desktop/* 受 hostGuard (421)、writeGuard (403) 与 authGuard (401) 保护', async () => {
  const desktopPlugin = platform.kernel.getPlugin('desktop');
  assert.ok(desktopPlugin, 'built-in desktop plugin should be discovered by server platform');
  assert.equal(desktopPlugin.builtin, true);
  assert.equal(desktopPlugin.status, 'active');
  assert.ok(desktopPlugin.provides.includes('desktop'));
  assert.ok(desktopPlugin.registeredRoutes.some((r) => r.kind === 'api' && r.prefix === '/api/p/desktop'));
  assert.ok(desktopPlugin.registeredRoutes.some((r) => r.kind === 'ws' && r.prefix === '/api/p/desktop/ws'));

  const rebindRes = await app.request('http://pi-bot.test/api/p/desktop/status', {
    headers: { host: 'evil.example.com' },
  });
  assert.equal(rebindRes.status, 421);

  const crossOriginRes = await app.request('http://pi-bot.test/api/p/desktop/stop', {
    method: 'POST',
    headers: { host: '127.0.0.1:3210', origin: 'https://evil.example.com' },
  });
  assert.equal(crossOriginRes.status, 403);

  process.env.PI_BOT_PASSWORD = 'desktop-route-secret';
  try {
    const unauth = await app.request('http://localhost/api/p/desktop/status');
    assert.equal(unauth.status, 401);

    const authed = await app.request('http://localhost/api/p/desktop/status', {
      headers: { authorization: 'Bearer desktop-route-secret' },
    });
    assert.equal(authed.status, 200);
    const body = (await authed.json()) as DesktopStatus;
    assert.ok(['linux', 'darwin', 'unsupported'].includes(body.platform));
  } finally {
    delete process.env.PI_BOT_PASSWORD;
  }
});

test('/api/p/desktop/ws 升级守卫 (421/403/401) 与真实 HTTP+WebSocket 端到端桥接', async () => {
  const rfb = await startMockRfbServer({ width: 24, height: 24, name: 'WsBridgeBox' });
  let running = false;
  let startCount = 0;

  const fakeDesktop = {
    status: async () =>
      makeFakeStatus({
        installed: true,
        running,
        managed: true,
        host: '127.0.0.1',
        port: rfb.port,
      }),
    start: async () => {
      startCount += 1;
      running = true;
      return {
        ok: true,
        status: makeFakeStatus({
          installed: true,
          running: true,
          managed: true,
          host: '127.0.0.1',
          port: rfb.port,
        }),
      };
    },
  };

  const serverPassword = 'ws-guard-password';
  const serverSecret = resolveInstanceSecret();
  const authApp = new Hono();
  registerAuth(authApp, { password: serverPassword, secret: serverSecret });
  const login = await authApp.request('http://localhost/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: serverPassword }),
  });
  assert.equal(login.status, 200);
  const validCookie = login.headers.get('set-cookie')!.split(';')[0];

  // 1) verifyWebSocketUpgradeRequest 守卫单测
  const badHost = verifyWebSocketUpgradeRequest(
    { headers: { host: 'evil.example.com' } } as http.IncomingMessage,
    { defaultHosts: ['localhost'], password: serverPassword, secret: serverSecret },
  );
  assert.equal(badHost.ok, false);
  if (!badHost.ok) assert.equal(badHost.status, 421);

  const badOrigin = verifyWebSocketUpgradeRequest(
    { headers: { host: 'localhost:3210', origin: 'https://evil.example.com' } } as http.IncomingMessage,
    { defaultHosts: ['localhost'], password: serverPassword, secret: serverSecret },
  );
  assert.equal(badOrigin.ok, false);
  if (!badOrigin.ok) assert.equal(badOrigin.status, 403);

  const noAuth = verifyWebSocketUpgradeRequest(
    { headers: { host: 'localhost:3210', origin: 'http://localhost:3210' } } as http.IncomingMessage,
    { defaultHosts: ['localhost'], password: serverPassword, secret: serverSecret },
  );
  assert.equal(noAuth.ok, false);
  if (!noAuth.ok) assert.equal(noAuth.status, 401);

  const okBearer = verifyWebSocketUpgradeRequest(
    {
      headers: {
        host: 'localhost:3210',
        origin: 'http://localhost:3210',
        authorization: `Bearer ${serverPassword}`,
      },
    } as http.IncomingMessage,
    { defaultHosts: ['localhost'], password: serverPassword, secret: serverSecret },
  );
  assert.equal(okBearer.ok, true);

  // 2) 临时 HTTP 服务（port 0）通过 KernelHttpService.mountWs 验证 WS upgrade 守卫与桥接
  const httpServer = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const media = new KernelMediaService();
  const httpRegistry = new KernelHttpService();
  httpRegistry.mountWs(
    'desktop',
    createDesktopWsHandler(fakeDesktop as unknown as InstanceType<typeof DesktopService>, {
      encodeWebp: (rgba, width, height, quality) =>
        media.encodeRaw(rgba, { width, height, channels: 4, format: 'webp', removeAlpha: true, quality }),
    }),
    { path: '/ws', auth: 'session' },
  );
  const detachWs = httpRegistry.attachUpgradeServer(httpServer, {
    verifyUpgrade: (req) =>
      verifyWebSocketUpgradeRequest(req, {
        defaultHosts: ['localhost'],
        allowedOrigins: ['https://allowed.example.com'],
        password: serverPassword,
        secret: serverSecret,
      }),
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const { port } = httpServer.address() as net.AddressInfo;

  const expectRejectedStatus = (headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}/api/p/desktop/ws`, { headers });
      client.once('unexpected-response', (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      client.once('open', () => {
        client.close();
        reject(new Error('Expected WebSocket upgrade to be rejected'));
      });
      client.once('error', () => {
        // unexpected-response already resolves before close/error
      });
    });

  try {
    assert.equal(await expectRejectedStatus({ host: 'evil.example.com' }), 421);
    assert.equal(
      await expectRejectedStatus({ host: `127.0.0.1:${port}`, origin: 'https://evil.example.com' }),
      403,
    );
    assert.equal(
      await expectRejectedStatus({ host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` }),
      401,
    );

    const client = new WebSocket(`ws://127.0.0.1:${port}/api/p/desktop/ws?quality=saver`, {
      headers: {
        host: `127.0.0.1:${port}`,
        origin: 'https://allowed.example.com',
        cookie: validCookie,
      },
    });

    const receivedTexts: Array<Record<string, unknown>> = [];
    const receivedFrames: Buffer[] = [];

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for WS ready + frame')), 4000);
      client.on('message', (data, isBinary) => {
        if (isBinary) {
          receivedFrames.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
        } else {
          receivedTexts.push(JSON.parse(String(data)) as Record<string, unknown>);
        }
        if (receivedTexts.some((m) => m.type === 'ready') && receivedFrames.length >= 1) {
          clearTimeout(timer);
          resolve();
        }
      });
      client.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.equal(startCount, 1);
    assert.deepEqual(receivedTexts.find((m) => m.type === 'ready'), {
      type: 'ready',
      width: 24,
      height: 24,
      name: 'WsBridgeBox',
      quality: 'saver',
    });
    const decoded = decodeDirtyRect(receivedFrames[0]);
    assert.equal(decoded.format, DIRTY_RECT_FORMAT_WEBP);
    assert.equal(decoded.width, 24);
    assert.equal(decoded.height, 24);

    await new Promise<void>((resolve) => {
      if (client.readyState === WebSocket.CLOSED) {
        resolve();
        return;
      }
      client.once('close', () => resolve());
      client.close();
    });
    const logout = await authApp.request('http://localhost/api/auth/logout', {
      method: 'POST', headers: { cookie: validCookie, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(logout.status, 200);
    assert.equal(await expectRejectedStatus({ host: `127.0.0.1:${port}`, origin: 'https://allowed.example.com', cookie: validCookie }), 401);
  } finally {
    await detachWs();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await rfb.close();
  }
});

// ---------------------------------------------------------------------------
// 4. Built-in desktop plugin unload/reload lifecycle
// ---------------------------------------------------------------------------

test('built-in desktop plugin disables and re-enables cleanly via kernel', async () => {
  const before = platform.kernel.getPlugin('desktop');
  assert.equal(before?.status, 'active');

  await platform.kernel.updatePluginState('desktop', { enabled: false });
  assert.equal(platform.kernel.getPlugin('desktop')?.status, 'disabled');
  assert.equal(platform.kernel.http.hasApi('desktop'), false);
  assert.equal(platform.kernel.http.hasWs('desktop'), false);
  const disabledRes = await app.request('http://localhost/api/p/desktop/status');
  assert.equal(disabledRes.status, 404);

  await platform.kernel.updatePluginState('desktop', { enabled: true });
  const after = platform.kernel.getPlugin('desktop');
  assert.equal(after?.status, 'active');
  assert.equal(platform.kernel.http.hasApi('desktop'), true);
  assert.equal(platform.kernel.http.hasWs('desktop'), true);
  const reenabledRes = await app.request('http://localhost/api/p/desktop/status');
  assert.equal(reenabledRes.status, 200);
});

// ---------------------------------------------------------------------------
// 5. Phase 1 & Phase 2 regression tests
// ---------------------------------------------------------------------------

test('DesktopService: start()/stop()/restart() 生命周期串行化防止竞态生成孤儿 xstartup', async () => {
  const svcDataDir = fs.mkdtempSync(path.join(tempDataDir, 'svc-race-'));
  let nextPid = 71000;
  let portUp = false;
  const spawned: Array<{ command: string; child: FakeChildProcess }> = [];
  const killed: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];

  const svc = new DesktopService({
    platform: 'linux',
    dataDir: svcDataDir,
    host: '127.0.0.1',
    port: 5999,
    readyTimeoutMs: 500,
    readyPollIntervalMs: 10,
    stopTimeoutMs: 100,
    whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
    checkPasswordlessSudo: () => false,
    probeTcpPort: async () => portUp,
    spawnProcess: (command) => {
      const child = new FakeChildProcess(++nextPid);
      spawned.push({ command, child });
      return child;
    },
    killProcess: (pid, signal) => {
      killed.push({ pid, signal });
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        portUp = false;
      }
    },
  });

  // 1) start() 在探测就绪前被并发 stop() 中断：绝不继续启动 xstartup
  const pStart = svc.start();
  await waitFor(() => spawned.some((s) => s.command === 'Xvnc'));
  portUp = true; // 模拟刚好此刻端口起来，但 stop() 已被调用
  const pStop = svc.stop();

  const [startRes, stopRes] = await Promise.all([pStart, pStop]);
  assert.equal(startRes.ok, false);
  assert.equal(stopRes.ok, true);
  assert.equal(stopRes.status.running, false);
  assert.equal(
    spawned.some((s) => s.command.endsWith('xstartup')),
    false,
    'stop() called during start() must never spawn xstartup',
  );
  assert.ok(killed.some((k) => k.pid === 71001 && k.signal === 'SIGTERM'));

  // 2) start() 进行中被并发 restart() 中断：前一次中止，随后 restart() 正常拉起新实例
  spawned.length = 0;
  killed.length = 0;
  portUp = false;

  const svc2 = new DesktopService({
    platform: 'linux',
    dataDir: svcDataDir,
    host: '127.0.0.1',
    port: 5999,
    readyTimeoutMs: 500,
    readyPollIntervalMs: 10,
    stopTimeoutMs: 100,
    whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
    checkPasswordlessSudo: () => false,
    probeTcpPort: async () => portUp,
    spawnProcess: (command) => {
      const child = new FakeChildProcess(++nextPid);
      spawned.push({ command, child });
      if (command === 'Xvnc' && spawned.filter((s) => s.command === 'Xvnc').length >= 2) {
        setTimeout(() => {
          portUp = true;
        }, 15);
      }
      return child;
    },
    killProcess: (pid, signal) => {
      killed.push({ pid, signal });
      if (signal === 'SIGTERM') portUp = false;
    },
  });

  const pStart2 = svc2.start();
  await waitFor(() => spawned.some((s) => s.command === 'Xvnc'));
  const pRestart = svc2.restart();

  const [res2, restartRes] = await Promise.all([pStart2, pRestart]);
  assert.equal(res2.ok, false);
  assert.equal(restartRes.ok, true);
  assert.equal(restartRes.status.running, true);
  assert.equal(spawned.filter((s) => s.command.endsWith('xstartup')).length, 1);

  // 3) restart() 在 doStop() 阶段被并发 stop() 中断：绝不继续拉起新 Xvnc
  spawned.length = 0;
  killed.length = 0;
  let delayedStopResolve: (() => void) | null = null;
  const svc3 = new DesktopService({
    platform: 'linux',
    dataDir: svcDataDir,
    host: '127.0.0.1',
    port: 5999,
    readyTimeoutMs: 500,
    readyPollIntervalMs: 10,
    stopTimeoutMs: 300,
    whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
    checkPasswordlessSudo: () => false,
    probeTcpPort: async () => portUp,
    spawnProcess: (command) => {
      const child = new FakeChildProcess(++nextPid);
      spawned.push({ command, child });
      if (command === 'Xvnc') {
        setTimeout(() => {
          portUp = true;
        }, 10);
      }
      return child;
    },
    killProcess: (pid, signal) => {
      killed.push({ pid, signal });
      if (signal === 'SIGTERM') {
        if (delayedStopResolve) {
          // 模拟进程收到 SIGTERM 后稍晚释放端口，给并发 stop() 留出打断窗口
          setTimeout(() => {
            portUp = false;
            delayedStopResolve?.();
            delayedStopResolve = null;
          }, 30);
        } else {
          portUp = false;
        }
      }
    },
  });

  portUp = false;
  assert.equal((await svc3.start()).ok, true);
  spawned.length = 0;
  killed.length = 0;

  const sigtermSent = new Promise<void>((resolve) => {
    delayedStopResolve = resolve;
  });
  const pRestart3 = svc3.restart();
  await waitFor(() => killed.some((k) => k.signal === 'SIGTERM'));
  const pStop3 = svc3.stop();
  await sigtermSent;

  const [restartRes3, stopRes3] = await Promise.all([pRestart3, pStop3]);
  assert.equal(restartRes3.ok, false);
  assert.equal(stopRes3.ok, true);
  assert.equal(stopRes3.status.running, false);
  assert.equal(spawned.length, 0, 'restart() interrupted during doStop() must not spawn new Xvnc/xstartup');

  await svc2.stop();
});

test('DesktopService: doStart 超时保留超时报错不被 SIGTERM 覆盖，且失败路径仅调用两次 status()', async () => {
  const svcDataDir = fs.mkdtempSync(path.join(tempDataDir, 'svc-timeout-'));
  let probeCalls = 0;

  const svc = new DesktopService({
    platform: 'linux',
    dataDir: svcDataDir,
    host: '127.0.0.1',
    port: 5999,
    readyTimeoutMs: 40,
    readyPollIntervalMs: 10,
    stopTimeoutMs: 50,
    whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
    checkPasswordlessSudo: () => false,
    probeTcpPort: async () => {
      probeCalls += 1;
      return false;
    },
    spawnProcess: () => {
      const child = new FakeChildProcess(72001);
      // 模拟 kill('SIGTERM') 同步触发 exit(null, 'SIGTERM')
      child.kill = (sig) => {
        child.killedSignals.push(sig);
        child.emit('exit', null, typeof sig === 'string' ? sig : 'SIGTERM');
        return true;
      };
      return child;
    },
  });

  let statusCalls = 0;
  const origStatus = svc.status.bind(svc);
  svc.status = async () => {
    statusCalls += 1;
    return origStatus();
  };

  const failed = await svc.start();
  assert.equal(failed.ok, false);
  assert.match(failed.status.message, /Xvnc 启动超时（端口 5999 未就绪）/);
  assert.doesNotMatch(failed.status.message, /提前退出/);
  assert.equal(statusCalls, 2);
  assert.ok(probeCalls >= 2);
});

test('DesktopService: stop() 在 SIGTERM 超时后若端口仍由托管进程占用则发送 SIGKILL', async () => {
  const svcDataDir = fs.mkdtempSync(path.join(tempDataDir, 'svc-sigkill-'));
  // 启动真实子进程监听本地端口并忽略 SIGTERM
  const serverPortPromise = new Promise<{ child: child_process.ChildProcess; port: number }>((resolve, reject) => {
    const script = [
      "const net = require('node:net');",
      "process.on('SIGTERM', () => {});",
      'const s = net.createServer();',
      "s.listen(0, '127.0.0.1', () => { process.stdout.write(String(s.address().port) + '\\n'); });",
    ].join(' ');
    const child = child_process.spawn(process.execPath, ['-e', script], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout?.on('data', (chunk) => {
      out += chunk.toString('utf8');
      const m = /^(\d+)\r?\n/.exec(out);
      if (m) resolve({ child, port: Number(m[1]) });
    });
    child.once('error', reject);
  });

  const { child, port } = await serverPortPromise;
  let exitSignal: string | null = null;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', (_code, sig) => {
      exitSignal = sig;
      resolve();
    });
  });

  const svc = new DesktopService({
    platform: 'linux',
    dataDir: svcDataDir,
    host: '127.0.0.1',
    port,
    readyTimeoutMs: 500,
    readyPollIntervalMs: 15,
    stopTimeoutMs: 60,
    whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
    checkPasswordlessSudo: () => false,
    verifyManagedPid: (pid) => pid === child.pid,
    spawnProcess: () => child as unknown as FakeChildProcess,
  });

  try {
    // 写入托管 pid 文件并验证 stop() 走 SIGTERM -> SIGKILL 闭环（不传入 customKillProcess）
    fs.mkdirSync(path.join(svcDataDir, 'desktop'), { recursive: true });
    fs.writeFileSync(path.join(svcDataDir, 'desktop', 'xvnc.pid'), `${child.pid}\n`, 'utf8');

    const stopped = await svc.stop();
    await exited;
    assert.equal(stopped.ok, true);
    assert.equal(stopped.status.running, false);
    assert.equal(exitSignal, 'SIGKILL');
    assert.equal(fs.existsSync(path.join(svcDataDir, 'desktop', 'xvnc.pid')), false);
  } finally {
    try {
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        process.kill(-child.pid, 'SIGKILL');
      }
    } catch {
      // ignore
    }
  }
});

test('DesktopService: xstartupChild 启动期异常退出时记录日志、清理 Xvnc 并返回失败', async () => {
  const svcDataDir = fs.mkdtempSync(path.join(tempDataDir, 'svc-xstartup-fail-'));
  let portUp = false;
  let nextPid = 73000;
  const warnings: string[] = [];
  const killed: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];

  const svc = new DesktopService({
    platform: 'linux',
    dataDir: svcDataDir,
    host: '127.0.0.1',
    port: 5999,
    readyTimeoutMs: 500,
    readyPollIntervalMs: 10,
    stopTimeoutMs: 100,
    whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
    checkPasswordlessSudo: () => false,
    probeTcpPort: async () => portUp,
    spawnProcess: (command) => {
      const child = new FakeChildProcess(++nextPid);
      if (command === 'Xvnc') {
        setTimeout(() => {
          portUp = true;
        }, 10);
      } else if (command.endsWith('xstartup')) {
        setTimeout(() => {
          child.emit('exit', 1, null);
        }, 2);
      }
      return child;
    },
    killProcess: (pid, signal) => {
      killed.push({ pid, signal });
      if (signal === 'SIGTERM') portUp = false;
    },
    logger: {
      debug: () => {},
      info: () => {},
      warn: (msg) => warnings.push(msg),
      error: (msg) => warnings.push(msg),
    },
  });

  const res = await svc.start();
  assert.equal(res.ok, false);
  assert.match(res.status.message, /xstartup 提前退出 \(code=1/);
  assert.ok(warnings.some((w) => w.includes('xstartup 提前退出')));
  assert.ok(killed.some((k) => k.pid === 73001 && k.signal === 'SIGTERM'));
  assert.equal(fs.existsSync(path.join(svcDataDir, 'desktop', 'xvnc.pid')), false);
});

test('defaultDetectPrimaryXorgDisplay 与 status(): 检测 wayland-*、跳过死 X0 套接字及缺少 x11vnc 提示', async () => {
  // Unix socket sun_path 在 macOS 上限为 104 字节，使用短路径 /tmp/pbx-*
  const base = fs.mkdtempSync('/tmp/pbx-');
  const runUserDir = path.join(base, 'ru');
  const x11Dir = path.join(base, 'x11');
  const homeDir = path.join(base, 'hm');
  fs.mkdirSync(path.join(runUserDir, 'gdm'), { recursive: true });
  fs.mkdirSync(x11Dir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const xauthFile = path.join(runUserDir, 'gdm', 'Xauthority');
  fs.writeFileSync(xauthFile, 'mock-xauth-cookie', 'utf8');

  // 1) wayland-1 存在时返回 null；仅 wayland-0.lock 不应拦截
  fs.writeFileSync(path.join(runUserDir, 'wayland-0.lock'), '123', 'utf8');
  fs.writeFileSync(path.join(runUserDir, 'wayland-1'), '', 'utf8');

  // 建一个真实的 X1 Unix socket（X0 不监听）
  const liveX1Sock = path.join(x11Dir, 'X1');
  const x1Server = net.createServer();
  await new Promise<void>((resolve) => x1Server.listen(liveX1Sock, () => resolve()));

  try {
    const blockedByWayland = await defaultDetectPrimaryXorgDisplay('linux', {
      env: {},
      runUserDir,
      x11SocketDir: x11Dir,
      homedir: homeDir,
      ignoreTestEnv: true,
    });
    assert.equal(blockedByWayland, null);

    // 移除 wayland-1 后（仅保留 wayland-0.lock），应跳过不存在/不可连的 X0，命中真实可连的 :1
    fs.rmSync(path.join(runUserDir, 'wayland-1'));
    const staleX0Sock = path.join(x11Dir, 'X0');
    fs.writeFileSync(staleX0Sock, '', 'utf8');

    const detected = await defaultDetectPrimaryXorgDisplay('linux', {
      env: {},
      runUserDir,
      x11SocketDir: x11Dir,
      homedir: homeDir,
      ignoreTestEnv: true,
      probeUnixSocket: async (sockPath) => {
        if (sockPath === staleX0Sock) return false;
        const { defaultProbeUnixSocket } = desktopEnvMod;
        return defaultProbeUnixSocket(sockPath);
      },
    });
    assert.deepEqual(detected, { display: ':1', authFile: xauthFile });

    // 2) status(): 检测到主桌面但缺少 x11vnc 时，应明确暴露 x11vnc 依赖与提示
    const svcNoX11vnc = new DesktopService({
      platform: 'linux',
      dataDir: path.join(tempDataDir, 'svc-no-x11vnc'),
      detectPrimaryXorgDisplay: () => ({ display: ':0', authFile: xauthFile }),
      whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
      checkPasswordlessSudo: () => false,
      probeTcpPort: async () => false,
    });

    const st = await svcNoX11vnc.status();
    assert.equal(st.mode, 'virtual-xvnc');
    assert.equal(st.installed, true);
    assert.ok(st.dependencies.some((d) => d.command === 'x11vnc' && !d.installed));
    assert.match(st.message, /DISPLAY=:0/);
    assert.match(st.message, /x11vnc/);
    assert.match(st.message, /安装 x11vnc/);
  } finally {
    await new Promise<void>((resolve) => x1Server.close(() => resolve()));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('DesktopService: PI_BOT_DESKTOP_PASSWORD 规范化与 ensureManagedVncAuth / getRfbPassword 一致性', async () => {
  const svcDataDir = fs.mkdtempSync(path.join(tempDataDir, 'svc-pw-norm-'));
  const savedPw = process.env.PI_BOT_DESKTOP_PASSWORD;
  let portUp = false;
  const warnings: string[] = [];

  try {
    // 1) 前后空格 + 超长 (>8) 一致裁剪并截断为 8 位
    process.env.PI_BOT_DESKTOP_PASSWORD = '  my-long-secret-pw  ';
    const svc = new DesktopService({
      platform: 'linux',
      dataDir: svcDataDir,
      port: 5999,
      readyTimeoutMs: 300,
      readyPollIntervalMs: 10,
      stopTimeoutMs: 50,
      whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
      checkPasswordlessSudo: () => false,
      probeTcpPort: async () => portUp,
      spawnProcess: (cmd) => {
        if (cmd === 'Xvnc') setTimeout(() => { portUp = true; }, 10);
        return new FakeChildProcess(74001);
      },
      killProcess: (_pid, sig) => {
        if (sig === 'SIGTERM') portUp = false;
      },
      logger: {
        debug: () => {},
        info: () => {},
        warn: (msg) => warnings.push(msg),
        error: () => {},
      },
    });

    assert.equal(svc.getRfbPassword(), 'my-long-');
    const started = await svc.start();
    assert.equal(started.ok, true);
    const writtenPasswd = fs.readFileSync(path.join(svcDataDir, 'desktop', 'vnc.passwd'));
    assert.deepEqual(writtenPasswd, encodeVncPasswordFile('my-long-'));
    assert.ok(warnings.some((w) => w.includes('超过 8 位')));
    await svc.stop();

    // 2) 非 ASCII 密码回退到托管 vnc.key
    process.env.PI_BOT_DESKTOP_PASSWORD = '密码不能用';
    const svc2 = new DesktopService({
      platform: 'linux',
      dataDir: path.join(tempDataDir, 'svc-pw-nonascii'),
      port: 5999,
      readyTimeoutMs: 300,
      readyPollIntervalMs: 10,
      stopTimeoutMs: 50,
      whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
      checkPasswordlessSudo: () => false,
      probeTcpPort: async () => portUp,
      spawnProcess: (cmd) => {
        if (cmd === 'Xvnc') setTimeout(() => { portUp = true; }, 10);
        return new FakeChildProcess(74002);
      },
      killProcess: (_pid, sig) => {
        if (sig === 'SIGTERM') portUp = false;
      },
      logger: {
        debug: () => {},
        info: () => {},
        warn: (msg) => warnings.push(msg),
        error: () => {},
      },
    });
    assert.equal(svc2.getRfbPassword(), undefined);
    const started2 = await svc2.start();
    assert.equal(started2.ok, true);
    const fallbackPw = svc2.getRfbPassword();
    assert.ok(fallbackPw && fallbackPw.length === 8);
    await svc2.stop();
  } finally {
    if (savedPw === undefined) {
      delete process.env.PI_BOT_DESKTOP_PASSWORD;
    } else {
      process.env.PI_BOT_DESKTOP_PASSWORD = savedPw;
    }
  }
});

test('Phase 2 兼容导出与纯守卫辅助函数校验', async () => {
  assert.equal(buildIsolatedDesktopEnv, desktopEnvMod.buildIsolatedDesktopEnv);
  assert.equal(buildXstartupScript, desktopEnvMod.buildXstartupScript);
  assert.equal(defaultDetectPrimaryXorgDisplay, desktopEnvMod.defaultDetectPrimaryXorgDisplay);
  assert.equal(defaultVerifyManagedPid, desktopEnvMod.defaultVerifyManagedPid);
  assert.equal(normalizeVncPassword, desktopEnvMod.normalizeVncPassword);

  const hosts = toAllowedHostSet(['localhost'], ['example.ts.net:3210']);
  assert.equal(verifyHostHeader('example.ts.net:8443', hosts).ok, true);
  assert.equal(verifyHostHeader('evil.example', hosts).ok, false);

  const origins = toAllowedOriginSet(['https://allowed.example']);
  assert.equal(isOriginAllowed({ origin: 'https://allowed.example', host: 'localhost:3210', allowedOrigins: origins }), true);
  assert.equal(isOriginAllowed({ origin: 'http://localhost:3210', host: 'localhost:3210', allowedOrigins: origins }), true);
  assert.equal(isOriginAllowed({ origin: 'https://evil.example', host: 'localhost:3210', allowedOrigins: origins }), false);

  const secret = resolveInstanceSecret();
  const authApp = new Hono();
  registerAuth(authApp, { password: 'p1', secret });
  const login = await authApp.request('http://localhost/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'p1' }),
  });
  assert.equal(login.status, 200);
  const cookieHeader = login.headers.get('set-cookie')!.split(';')[0];
  assert.ok(cookieHeader.startsWith(`${AUTH_COOKIE_NAME}=`));
  assert.equal(
    authenticateHeaders({ cookieHeader, password: 'p1', secret })
      .authenticated,
    true,
  );
  assert.equal(authenticateHeaders({ authorizationHeader: 'Bearer p1', password: 'p1', secret }).authenticated, true);
  assert.equal(authenticateHeaders({ authorizationHeader: 'Bearer wrong', password: 'p1', secret }).authenticated, false);
});

test('桌面 WebSocket 升级与 HTTP 同源：Cookie 必须仍在服务器端浏览器会话注册表里', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-desktop-sessions-'));
  const sessions = new BrowserSessions(path.join(dir, 'sessions.db'));
  try {
    const secret = resolveInstanceSecret();
    const password = 'desktop-registry-password';
    const nowMs = 1_700_000_000_000;
    const options = { defaultHosts: ['localhost'], password, secret, now: () => nowMs, sessions };
    const sessionId = (await import('node:crypto')).randomBytes(32).toString('base64url');
    const signed = `${AUTH_COOKIE_NAME}=${encodeURIComponent(createSessionToken({ password, secret, nowMs, sessionId }))}`;
    const upgrade = () => verifyWebSocketUpgradeRequest(
      { headers: { host: 'localhost:3210', cookie: signed } } as unknown as http.IncomingMessage,
      options,
    );
    // A valid signature alone is not a browser session: it must be registered server-side.
    const unregistered = upgrade();
    assert.equal(unregistered.ok, false);
    if (!unregistered.ok) assert.equal(unregistered.status, 401);
    sessions.register(sessionId, nowMs / 1000 + 3600, nowMs / 1000);
    assert.deepEqual(upgrade(), { ok: true });
    sessions.revoke(sessionId);
    const revoked = upgrade();
    assert.equal(revoked.ok, false);
    if (!revoked.ok) assert.equal(revoked.status, 401);
  } finally {
    sessions.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('DesktopService legacy migration: copies vnc.key (keeps old file, 0600), moves xvnc.pid once, skips symlinks', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-desktop-mig-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const legacyDir = path.join(dataDir, 'desktop');
    const newDir = path.join(dataDir, 'plugin-data', 'desktop');
    fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(legacyDir, 'vnc.key'), 'VkTest88\n', { mode: 0o644 });
    fs.writeFileSync(path.join(legacyDir, 'xvnc.pid'), '12345\n', { mode: 0o644 });
    const warns: string[] = [];
    const makeSvc = () =>
      new DesktopService({
        platform: 'linux',
        desktopDir: newDir,
        legacyDesktopDir: legacyDir,
        probeTcpPort: async () => false,
        whichCommand: () => false,
        checkPasswordlessSudo: async () => false,
        logger: { info() {}, warn: (m: string) => warns.push(String(m)) },
      });

    const svc1 = makeSvc();
    assert.equal(svc1.getRfbPassword(), 'VkTest88');
    assert.ok(fs.existsSync(path.join(legacyDir, 'vnc.key')), 'vnc.key 原文件保留以便回退旧版');
    assert.ok(!fs.existsSync(path.join(legacyDir, 'xvnc.pid')), 'xvnc.pid 已移走');
    assert.equal(fs.readFileSync(path.join(newDir, 'xvnc.pid'), 'utf8').trim(), '12345');
    assert.equal(fs.statSync(path.join(newDir, 'vnc.key')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(newDir, 'xvnc.pid')).mode & 0o777, 0o600);
    assert.ok(!warns.some((w) => w.includes('VkTest88')), '日志不得包含密码内容');

    // 新位置已有文件时不覆盖；再次加载不搬回 pid
    const svc2 = makeSvc();
    assert.equal(svc2.getRfbPassword(), 'VkTest88');
    assert.equal(fs.existsSync(path.join(legacyDir, 'xvnc.pid')), false);

    // 新位置已存在 vnc.key 时不被旧值覆盖
    fs.writeFileSync(path.join(newDir, 'vnc.key'), 'NewKey88\n', { mode: 0o600 });
    const svc3 = makeSvc();
    assert.equal(svc3.getRfbPassword(), 'NewKey88');

    // 符号链接源拒绝读取/迁移
    const tmp2 = path.join(tmp, 'symlink-case');
    const legacy2 = path.join(tmp2, 'desktop');
    const new2 = path.join(tmp2, 'plugin-data', 'desktop');
    fs.mkdirSync(legacy2, { recursive: true });
    fs.mkdirSync(new2, { recursive: true });
    const outsideKey = path.join(tmp, 'outside.key');
    fs.writeFileSync(outsideKey, 'OutsideKey77\n');
    fs.symlinkSync(outsideKey, path.join(legacy2, 'vnc.key'));
    fs.symlinkSync(outsideKey, path.join(legacy2, 'xvnc.pid'));
    const svc4 = new DesktopService({
      platform: 'linux',
      desktopDir: new2,
      legacyDesktopDir: legacy2,
      logger: { info() {}, warn() {} },
    });
    assert.equal(svc4.getRfbPassword(), undefined);
    assert.equal(fs.existsSync(path.join(new2, 'vnc.key')), false);
    assert.equal(fs.existsSync(path.join(new2, 'xvnc.pid')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('DesktopService legacy migration: key copy failure does not silently rotate password on start', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-desktop-migfail-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const legacyDir = path.join(dataDir, 'desktop');
    const newDir = path.join(dataDir, 'plugin-data', 'desktop');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(newDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'vnc.key'), 'VkTest88\n');
    // 新目录设为只读让 vnc.key 写入失败
    fs.chmodSync(newDir, 0o555);
    const warns: string[] = [];
    const svc = new DesktopService({
      platform: 'linux',
      desktopDir: newDir,
      legacyDesktopDir: legacyDir,
      probeTcpPort: async () => false,
      logger: { info() {}, warn: (m: string) => warns.push(String(m)) },
    });
    assert.equal(svc.getRfbPassword(), undefined);
    const started = await svc.start();
    assert.equal(started.ok, false);
    assert.ok(!String(started.status.message).includes('VkTest88'), '报错不得含密码');
    assert.equal(fs.readdirSync(newDir).includes('vnc.passwd'), false, '迁移失败时不得生成新密码文件');
    fs.chmodSync(newDir, 0o755);
  } finally {
    try { fs.chmodSync(path.join(tmp, 'data', 'plugin-data', 'desktop'), 0o755); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('secret_bash redacts managed vnc.key from both legacy and plugin-data desktop dirs', async () => {
  const { runSecretBashTool } = await import('../src/runtime/acp-platform-bridge/tool-dispatch/secrets.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-vnc-redact-'));
  const savedData = process.env.PI_BOT_DATA;
  const savedPw = process.env.PI_BOT_DESKTOP_PASSWORD;
  try {
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(path.join(dataDir, 'desktop'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'plugin-data', 'desktop'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'desktop', 'vnc.key'), 'LegKey77\n', { mode: 0o600 });
    fs.writeFileSync(path.join(dataDir, 'plugin-data', 'desktop', 'vnc.key'), 'PlgKey99\n', { mode: 0o600 });
    process.env.PI_BOT_DATA = dataDir;
    delete process.env.PI_BOT_DESKTOP_PASSWORD;

    const deps = {
      getServices: () => ({
        store: { resolveCwd: () => tmp },
        evaluateCall: async () => ({ decision: 'allow', capability: 'shell', reason: 'test' }),
      }),
      options: { approvalWaitMs: 200 },
    } as never;
    const res = await runSecretBashTool(
      deps,
      { botId: 'b1', conversationId: 'c1', sessionKind: 'dm' } as never,
      { id: 'b1' } as never,
      { command: "printf '%s|%s' LegKey77 PlgKey99" },
    );
    assert.equal(res.isError, undefined, res.text);
    assert.ok(!res.text.includes('LegKey77'), `legacy vnc.key 泄漏: ${res.text}`);
    assert.ok(!res.text.includes('PlgKey99'), `plugin vnc.key 泄漏: ${res.text}`);
  } finally {
    if (savedData === undefined) delete process.env.PI_BOT_DATA;
    else process.env.PI_BOT_DATA = savedData;
    if (savedPw === undefined) delete process.env.PI_BOT_DESKTOP_PASSWORD;
    else process.env.PI_BOT_DESKTOP_PASSWORD = savedPw;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('createDesktopWsHandler: plugin disposal during status()/start() prevents late RFB session leak', async () => {
  const { EventEmitter } = await import('node:events');
  let releaseStatus!: () => void;
  const statusGate = new Promise<void>((r) => { releaseStatus = r; });
  let rfbConnected = 0;
  const fakeDesktop = {
    status: async () => {
      await statusGate;
      return makeFakeStatus({ installed: true, running: true, managed: true, port: 5999 });
    },
    getRfbPassword: () => 'Key12345',
  };

  const activeSessions = new Set<any>();
  let disposed = false;
  const handler = createDesktopWsHandler(fakeDesktop as any, {
    rfbPassword: 'Key12345',
    connectRfb: () => {
      rfbConnected += 1;
      return new PassThrough();
    },
    activeSessions,
    isDisposed: () => disposed,
  });

  const fakeWs: any = new EventEmitter();
  fakeWs.readyState = 1;
  fakeWs.OPEN = 1;
  fakeWs.send = () => {};
  fakeWs.close = (code?: number) => {
    fakeWs.closeCalled = code;
  };

  const runPromise = handler(fakeWs, { url: new URL('ws://localhost/api/p/desktop/ws') } as any);
  disposed = true;
  fakeWs.close();
  releaseStatus();
  await runPromise;

  assert.equal(rfbConnected, 0, '插件清理完成后不得再建立迟到的 RFB 连接');
  assert.equal(activeSessions.size, 0);
});


test('DesktopService legacy migration: destination xvnc.pid symlink is not followed or chmodded, legacy pid kept', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-desktop-pidsym-'));
  try {
    const legacyDir = path.join(tmp, 'legacy');
    const newDir = path.join(tmp, 'plugin-data', 'desktop');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(newDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'xvnc.pid'), '23456\n');
    const outside = path.join(tmp, 'outside.pid');
    fs.writeFileSync(outside, '0644 keep me\n', { mode: 0o644 });
    fs.symlinkSync(outside, path.join(newDir, 'xvnc.pid'));

    const warns: string[] = [];
    new DesktopService({
      platform: 'linux',
      desktopDir: newDir,
      legacyDesktopDir: legacyDir,
      logger: { info() {}, warn: (m: string) => warns.push(String(m)) },
    });

    assert.equal(fs.statSync(outside).mode & 0o777, 0o644, '不得改符号链接目标文件权限');
    assert.equal(fs.readFileSync(outside, 'utf8'), '0644 keep me\n', '不得写符号链接目标文件');
    assert.equal(fs.lstatSync(path.join(newDir, 'xvnc.pid')).isSymbolicLink(), true);
    assert.ok(warns.length > 0, '目标存在非普通文件时应给出不含敏感信息的告警');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
