import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import sharp from 'sharp';
import { WebSocket } from 'ws';

import type { DesktopStatus } from '../src/contracts/desktop.js';
import {
  FakeBridgeWebSocket,
  decodeDirtyRect,
  makeFakeStatus,
  makePatternRgba,
  startMockRfbServer,
  waitFor,
} from './helpers/desktop-harness.js';

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-desktop-test-'));
process.env.PI_BOT_DATA = tempDataDir;
process.env.PI_BOT_NO_SERVE = '1';
delete process.env.PI_BOT_PASSWORD;

const { app, platform, desktopService } = await import('../src/server.js');
const {
  DesktopService,
  buildIsolatedDesktopEnv,
  buildXstartupScript,
  defaultDetectPrimaryXorgDisplay,
  defaultVerifyManagedPid,
  normalizeVncPassword,
} = await import('../src/runtime/desktop/service.js');
const desktopEnvMod = await import('../src/runtime/desktop/env.js');
const {
  DIRTY_RECT_FORMAT_WEBP,
  QUALITY_PRESETS,
  RFB_ENCODING_COPYRECT,
  RFB_ENCODING_DESKTOP_SIZE,
  RFB_ENCODING_RAW,
  RfbBridgeSession,
} = await import('../src/runtime/desktop/rfb.js');
const { attachDesktopWebSocket, registerDesktop, verifyDesktopUpgradeRequest } = await import('../src/routes/desktop.js');
const { AUTH_COOKIE_NAME, authenticateHeaders, createSessionToken, registerAuth, resolveInstanceSecret } = await import(
  '../src/routes/auth.js'
);
const { BrowserSessions } = await import('../src/runtime/browser-sessions.js');
const { toAllowedHostSet, verifyHostHeader } = await import('../src/routes/host-guard.js');
const { isOriginAllowed, toAllowedOriginSet } = await import('../src/routes/write-guard.js');
const { buildEnablePrimaryDesktopCommand, runDesktopCli } = await import('../src/cli/desktop.js');
const { runDoctor } = await import('../src/cli/doctor.js');

after(async () => {
  delete process.env.PI_BOT_PASSWORD;
  await desktopService.stop();
  await platform.stop();
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 2. RfbBridgeSession against real local net.createServer mock RFB 3.8
// ---------------------------------------------------------------------------

test('RfbBridgeSession: 完整校验 RFB 3.8 握手、Raw->WebP、CopyRect、DesktopSize、指针/按键/中文文本/快捷键与 hd/saver 切换', async () => {
  const rfb = await startMockRfbServer({ width: 32, height: 32, name: 'PiTestDesktop' });
  const ws = new FakeBridgeWebSocket();
  const session = new RfbBridgeSession({
    ws,
    host: '127.0.0.1',
    port: rfb.port,
    quality: 'hd',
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
// 3. HTTP routes & /api/desktop/ws guards + upgrade bridge
// ---------------------------------------------------------------------------

test('HTTP routes: /api/desktop/{status,start,stop,restart,setup} 正常路径与 409 错误分支', async () => {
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

  const mini = new Hono();
  registerDesktop(mini, fakeDesktop as unknown as InstanceType<typeof DesktopService>);

  // GET /status
  const statusRes = await mini.request('http://localhost/api/desktop/status');
  assert.equal(statusRes.status, 200);
  assert.equal(((await statusRes.json()) as DesktopStatus).installed, false);

  // POST /start when not installed -> 409 desktop_not_installed
  const startUninstalled = await mini.request('http://localhost/api/desktop/start', { method: 'POST' });
  assert.equal(startUninstalled.status, 409);
  assert.equal(((await startUninstalled.json()) as { code: string }).code, 'desktop_not_installed');

  // POST /restart when not installed -> 409 desktop_not_installed
  const restartUninstalled = await mini.request('http://localhost/api/desktop/restart', { method: 'POST' });
  assert.equal(restartUninstalled.status, 409);
  assert.equal(((await restartUninstalled.json()) as { code: string }).code, 'desktop_not_installed');

  // POST /setup without passwordless sudo -> 409 sudo_password_required
  const setupNoSudo = await mini.request('http://localhost/api/desktop/setup', { method: 'POST' });
  assert.equal(setupNoSudo.status, 409);
  const setupNoSudoBody = (await setupNoSudo.json()) as { code: string; installCommand: string };
  assert.equal(setupNoSudoBody.code, 'sudo_password_required');
  assert.equal(setupNoSudoBody.installCommand, 'pi-bot desktop setup');

  // POST /start & /restart when unsupported -> 409 desktop_unsupported
  currentStatus = makeFakeStatus({
    platform: 'unsupported',
    mode: 'unsupported',
    supported: false,
    installed: false,
    running: false,
  });
  const startUnsupported = await mini.request('http://localhost/api/desktop/start', { method: 'POST' });
  assert.equal(startUnsupported.status, 409);
  assert.equal(((await startUnsupported.json()) as { code: string }).code, 'desktop_unsupported');

  const restartUnsupported = await mini.request('http://localhost/api/desktop/restart', { method: 'POST' });
  assert.equal(restartUnsupported.status, 409);
  assert.equal(((await restartUnsupported.json()) as { code: string }).code, 'desktop_unsupported');

  // POST /setup when non-linux -> 409 desktop_setup_unsupported
  const setupUnsupported = await mini.request('http://localhost/api/desktop/setup', { method: 'POST' });
  assert.equal(setupUnsupported.status, 409);
  assert.equal(((await setupUnsupported.json()) as { code: string }).code, 'desktop_setup_unsupported');

  // POST /setup on Linux with passwordlessSudo -> 200
  currentStatus = makeFakeStatus({ platform: 'linux', installed: false, running: false, passwordlessSudo: true });
  const setupOk = await mini.request('http://localhost/api/desktop/setup', { method: 'POST' });
  assert.equal(setupOk.status, 200);
  assert.equal(((await setupOk.json()) as { ok: boolean }).ok, true);

  // POST /start, /restart, /stop when installed -> 200
  currentStatus = makeFakeStatus({ platform: 'linux', installed: true, running: false });
  const startOk = await mini.request('http://localhost/api/desktop/start', { method: 'POST' });
  assert.equal(startOk.status, 200);
  assert.equal(((await startOk.json()) as { ok: boolean; status: DesktopStatus }).status.running, true);

  const restartOk = await mini.request('http://localhost/api/desktop/restart', { method: 'POST' });
  assert.equal(restartOk.status, 200);

  const stopOk = await mini.request('http://localhost/api/desktop/stop', { method: 'POST' });
  assert.equal(stopOk.status, 200);
  assert.equal(((await stopOk.json()) as { ok: boolean; status: DesktopStatus }).status.running, false);

  assert.deepEqual(calls, ['setup', 'start', 'restart', 'stop']);
});

test('server.ts 接线: /api/desktop/* 受 hostGuard (421)、writeGuard (403) 与 authGuard (401) 保护', async () => {
  const rebindRes = await app.request('http://pi-bot.test/api/desktop/status', {
    headers: { host: 'evil.example.com' },
  });
  assert.equal(rebindRes.status, 421);

  const crossOriginRes = await app.request('http://pi-bot.test/api/desktop/stop', {
    method: 'POST',
    headers: { host: '127.0.0.1:3210', origin: 'https://evil.example.com' },
  });
  assert.equal(crossOriginRes.status, 403);

  process.env.PI_BOT_PASSWORD = 'desktop-route-secret';
  try {
    const unauth = await app.request('http://localhost/api/desktop/status');
    assert.equal(unauth.status, 401);

    const authed = await app.request('http://localhost/api/desktop/status', {
      headers: { authorization: 'Bearer desktop-route-secret' },
    });
    assert.equal(authed.status, 200);
    const body = (await authed.json()) as DesktopStatus;
    assert.ok(['linux', 'darwin', 'unsupported'].includes(body.platform));
  } finally {
    delete process.env.PI_BOT_PASSWORD;
  }
});

test('/api/desktop/ws 升级守卫 (421/403/401) 与真实 HTTP+WebSocket 端到端桥接', async () => {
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
  // A signed token alone is no longer sufficient: use the actual login contract to register it.
  const authApp = new Hono();
  registerAuth(authApp, { password: serverPassword, secret: serverSecret });
  const login = await authApp.request('http://localhost/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: serverPassword }),
  });
  assert.equal(login.status, 200);
  const validCookie = login.headers.get('set-cookie')!.split(';')[0];

  // 1) verifyDesktopUpgradeRequest 守卫单测
  const badHost = verifyDesktopUpgradeRequest(
    { headers: { host: 'evil.example.com' } } as http.IncomingMessage,
    { defaultHosts: ['localhost'], password: serverPassword, secret: serverSecret },
  );
  assert.equal(badHost.ok, false);
  if (!badHost.ok) assert.equal(badHost.status, 421);

  const badOrigin = verifyDesktopUpgradeRequest(
    { headers: { host: 'localhost:3210', origin: 'https://evil.example.com' } } as http.IncomingMessage,
    { defaultHosts: ['localhost'], password: serverPassword, secret: serverSecret },
  );
  assert.equal(badOrigin.ok, false);
  if (!badOrigin.ok) assert.equal(badOrigin.status, 403);

  const noAuth = verifyDesktopUpgradeRequest(
    { headers: { host: 'localhost:3210', origin: 'http://localhost:3210' } } as http.IncomingMessage,
    { defaultHosts: ['localhost'], password: serverPassword, secret: serverSecret },
  );
  assert.equal(noAuth.ok, false);
  if (!noAuth.ok) assert.equal(noAuth.status, 401);

  const okBearer = verifyDesktopUpgradeRequest(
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

  // 2) 临时 HTTP 服务（port 0）验证 WS upgrade 拒绝对手与成功建立桥接
  const httpServer = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wsHandle = attachDesktopWebSocket(
    httpServer,
    fakeDesktop as unknown as InstanceType<typeof DesktopService>,
    {
      defaultHosts: ['localhost'],
      allowedOrigins: ['https://allowed.example.com'],
      password: serverPassword,
      secret: serverSecret,
    },
  );

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const { port } = httpServer.address() as net.AddressInfo;

  const expectRejectedStatus = (headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}/api/desktop/ws`, { headers });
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

    // 携带有效 Cookie + 允许来源，成功升级并自动启动桌面 + 收到 ready 与 WebP 二进制帧
    const client = new WebSocket(`ws://127.0.0.1:${port}/api/desktop/ws?quality=saver`, {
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
    await wsHandle.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await rfb.close();
  }
});

// ---------------------------------------------------------------------------
// 4. CLI (`src/cli/desktop.ts`) & `runDoctor` desktop informational field
// ---------------------------------------------------------------------------

test('CLI desktop 与 runDoctor desktop 信息字段', async () => {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origError = console.error;
  const origExitCode = process.exitCode;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));

  let setupCalls = 0;
  let interactiveCmd = '';
  let mockStatus = makeFakeStatus({
    platform: 'linux',
    installed: false,
    running: false,
    passwordlessSudo: true,
    dependencies: [{ name: 'Xvnc', installed: false, command: 'Xvnc', packageHint: 'tigervnc-standalone-server' }],
    message: '未安装',
  });
  let mockSetupProgress = { state: 'idle' as 'idle' | 'running' | 'succeeded' | 'failed', logs: [] as string[] };

  const fakeSvc = {
    status: async () => mockStatus,
    start: async () => ({ ok: true, status: makeFakeStatus({ running: true }) }),
    stop: async () => ({ ok: true, status: makeFakeStatus({ running: false }) }),
    restart: async () => ({ ok: true, status: makeFakeStatus({ running: true, display: ':99' }) }),
    runSetup: async () => {
      setupCalls += 1;
      mockSetupProgress = { state: 'succeeded', logs: ['done installing'] };
      return mockSetupProgress;
    },
    getSetupProgress: () => mockSetupProgress,
    waitForSetup: async () => mockSetupProgress,
  };

  try {
    await runDesktopCli(['--help']);
    assert.ok(logs.some((l) => l.includes('pi-bot desktop - 内置远程桌面环境管理')));
    assert.ok(logs.some((l) => l.includes('restart')));

    logs.length = 0;
    await runDesktopCli(['status'], { service: fakeSvc as unknown as InstanceType<typeof DesktopService> });
    assert.ok(logs.some((l) => l.includes('模式:     托管虚拟桌面 (Xvnc)')));
    assert.ok(logs.some((l) => l.includes('安装状态: ❌ 未安装')));
    assert.ok(logs.some((l) => l.includes('安装命令:')));

    for (const [mode, expectedLabel] of [
      ['primary-x11vnc', '主桌面共享 (x11vnc)'],
      ['virtual-xvnc', '托管虚拟桌面 (Xvnc)'],
      ['external', '外部 VNC 桌面'],
      ['darwin', 'macOS 屏幕共享'],
      ['unsupported', '不可用'],
    ] as const) {
      logs.length = 0;
      const saved = mockStatus;
      mockStatus = makeFakeStatus({ mode });
      await runDesktopCli(['status'], { service: fakeSvc as unknown as InstanceType<typeof DesktopService> });
      assert.ok(
        logs.some((l) => l.includes(`模式:     ${expectedLabel}`)),
        `expected mode label ${expectedLabel} for ${mode}`,
      );
      mockStatus = saved;
    }

    logs.length = 0;
    await runDesktopCli(['setup'], { service: fakeSvc as unknown as InstanceType<typeof DesktopService> });
    assert.equal(setupCalls, 1);
    assert.ok(logs.some((l) => l.includes('done installing')));
    assert.ok(logs.some((l) => l.includes('桌面环境安装完成')));

    // 需要 sudo 密码时走交互式命令
    mockStatus = { ...mockStatus, passwordlessSudo: false };
    await runDesktopCli(['setup'], {
      service: fakeSvc as unknown as InstanceType<typeof DesktopService>,
      runInteractiveCommand: async (cmd) => {
        interactiveCmd = cmd;
        return 0;
      },
    });
    assert.equal(interactiveCmd, mockStatus.aptCommand);

    await runDesktopCli(['start'], { service: fakeSvc as unknown as InstanceType<typeof DesktopService> });
    await runDesktopCli(['stop'], { service: fakeSvc as unknown as InstanceType<typeof DesktopService> });
    await runDesktopCli(['restart'], { service: fakeSvc as unknown as InstanceType<typeof DesktopService> });
    assert.ok(logs.some((l) => l.includes('远程桌面已启动')));
    assert.ok(logs.some((l) => l.includes('远程桌面已停止')));
    assert.ok(logs.some((l) => l.includes('远程桌面已重启')));

    const primaryCmd = buildEnablePrimaryDesktopCommand('duwei');
    assert.match(primaryCmd, /apt-get install -y x11vnc/);
    assert.match(primaryCmd, /WaylandEnable=false/);
    assert.match(primaryCmd, /AutomaticLogin=duwei/);

    let primaryRanCmd = '';
    await runDesktopCli(['primary'], {
      service: fakeSvc as unknown as InstanceType<typeof DesktopService>,
      runInteractiveCommand: async (cmd) => {
        primaryRanCmd = cmd;
        return 0;
      },
    });
    assert.match(primaryRanCmd, /apt-get install -y x11vnc/);
    assert.ok(logs.some((l) => l.includes('已安装 x11vnc 并配置 Xorg 会话')));

    // 未知子命令设 exitCode = 1
    process.exitCode = 0;
    await runDesktopCli(['bogus'], { service: fakeSvc as unknown as InstanceType<typeof DesktopService> });
    assert.equal(process.exitCode, 1);
    assert.ok(errors.some((e) => e.includes('未知子命令')));

    // runDoctor 包含可选 desktop 信息字段且不影响 allOk
    const freePort = await new Promise<number>((resolve) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });

    const doctorRes = await runDoctor({
      dataDir: tempDataDir,
      port: freePort,
      desktopService: fakeSvc as unknown as InstanceType<typeof DesktopService>,
    });
    assert.equal(doctorRes.allOk, true);
    assert.deepEqual(doctorRes.desktop, {
      ok: false,
      platform: 'linux',
      installed: false,
      running: false,
      message: '未安装',
    });
  } finally {
    console.log = origLog;
    console.error = origError;
    process.exitCode = origExitCode;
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
    const upgrade = () => verifyDesktopUpgradeRequest(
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
