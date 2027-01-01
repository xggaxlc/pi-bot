import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test, { after } from 'node:test';
import { WebSocket } from 'ws';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-upgrade-dispatcher-'));
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { KernelHttpService } = await import('../src/kernel/services/http-registry.js');
const { BrowserExtRelay } = await import('../src/runtime/browser-ext/relay.js');
const { attachUpgradeDispatcher } = await import('../src/runtime/upgrade-dispatcher.js');
const { verifyWebSocketHostOnly, verifyWebSocketUpgradeRequest } = await import('../src/routes/ws-guard.js');
const { AUTH_COOKIE_NAME, createSessionToken, verifySessionToken } = await import('../src/routes/auth.js');
const { BrowserSessions } = await import('../src/runtime/browser-ext/sessions.js');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function rawUpgradeRequest(port: number, requestPath: string, extraHeaders: string[] = []): Promise<{
  head: string;
  closed: boolean;
  elapsedMs: number;
}> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let raw = '';
    let settled = false;
    const finish = (closed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ head: raw, closed, elapsedMs: Date.now() - startedAt });
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`upgrade request to ${requestPath} hung past 2000ms (received: ${JSON.stringify(raw)})`));
    }, 2000);
    socket.on('connect', () => {
      const lines = [
        `GET ${requestPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        ...extraHeaders,
        '',
        '',
      ];
      socket.write(lines.join('\r\n'));
    });
    socket.on('data', (chunk) => {
      raw += chunk.toString('utf8');
    });
    socket.on('end', () => finish(true));
    socket.on('close', () => finish(true));
    socket.on('error', reject);
  });
}

test('upgrade-dispatcher: 未匹配路径 2 秒内返回 404 并关闭；合法 WS 路径保持 401/101', async (t) => {
  const server = http.createServer((_req, res) => {
    res.statusCode = 200;
    res.end('http ok');
  });

  const sessions = new BrowserSessions(path.join(dataDir, 'sessions.db'));
  const password = 'ws-test-password';
  const secret = 'ws-test-secret-0123456789';
  const nowMs = Date.now();
  const validToken = createSessionToken({ password, secret, nowMs, maxAgeSec: 3600 });
  const verified = verifySessionToken(validToken, { password, secret, nowMs });
  assert.ok(verified.sessionId && verified.expiresAtSec);
  sessions.register(verified.sessionId, verified.expiresAtSec, Math.floor(nowMs / 1000));

  const relay = new BrowserExtRelay({ tokensFile: path.join(dataDir, 'ext-tokens.json') });
  const paired = relay.issueBrowserLoginToken('ext-instance-1', 'Test Browser');

  const httpRegistry = new KernelHttpService();
  httpRegistry.mountWs('desktop', (ws) => {
    ws.on('message', (msg) => ws.send(`echo:${msg.toString()}`));
  }, { path: '/ws', auth: 'session' });

  const browserExtUpgrade = relay.createUpgradeHandler();
  const kernelUpgrade = httpRegistry.createUpgradeHandler({
    verifyUpgrade: (req) => verifyWebSocketUpgradeRequest(req, { password, secret, sessions }),
    verifyHostOnly: (req) => verifyWebSocketHostOnly(req, {}),
  });

  const detach = attachUpgradeDispatcher(
    server,
    [
      browserExtUpgrade.handleUpgrade,
      kernelUpgrade.handleUpgrade,
      (_req, _socket, _head, url) => url.pathname === '/__stall-ws',
    ],
    { handshakeTimeoutMs: 120 },
  );

  assert.equal(server.listenerCount('upgrade'), 1, 'server 上应只挂一个中央 upgrade 监听器');

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  t.after(async () => {
    detach();
    await kernelUpgrade.close();
    await browserExtUpgrade.close();
    sessions.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // 1. 未匹配路径立即 404 并关闭（绝不挂起）
  for (const unmatched of ['/api/bots', '/', '/nonexistent-ws']) {
    const res = await rawUpgradeRequest(port, unmatched);
    assert.match(res.head, /^HTTP\/1\.1 404 Not Found\r\n/, `${unmatched} 应返回 404`);
    assert.equal(res.head.includes('101 Switching Protocols'), false);
    assert.equal(res.closed, true, `${unmatched} 必须关闭连接`);
    assert.ok(res.elapsedMs < 2000, `${unmatched} 耗时 ${res.elapsedMs}ms 超过 2000ms`);
  }

  // 2. 合法已挂载 WS 路径未认证时仍返回 401（不挂起、不 404）
  const desktopUnauth = await rawUpgradeRequest(port, '/api/p/desktop/ws');
  assert.match(desktopUnauth.head, /^HTTP\/1\.1 401 Unauthorized\r\n/);
  assert.equal(desktopUnauth.closed, true);

  const extUnauth = await rawUpgradeRequest(port, '/api/ext/ws');
  assert.match(extUnauth.head, /^HTTP\/1\.1 401 Unauthorized\r\n/);
  assert.equal(extUnauth.closed, true);

  // 3. 认领但永不完成握手的 socket 会在 handshakeTimeoutMs 后自动销毁
  const stalled = await rawUpgradeRequest(port, '/__stall-ws');
  assert.equal(stalled.closed, true);
  assert.ok(stalled.elapsedMs < 2000);

  // 4. 合法已认证 WS 连接正常完成握手，且超过 handshakeTimeoutMs 后依然保持连通
  const desktopWs = new WebSocket(`ws://127.0.0.1:${port}/api/p/desktop/ws`, {
    headers: { Cookie: `${AUTH_COOKIE_NAME}=${validToken}` },
  });
  await new Promise<void>((resolve, reject) => {
    desktopWs.once('open', resolve);
    desktopWs.once('error', reject);
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const echo = await new Promise<string>((resolve, reject) => {
    desktopWs.once('message', (data) => resolve(data.toString()));
    desktopWs.once('error', reject);
    desktopWs.send('ping');
  });
  assert.equal(echo, 'echo:ping');
  desktopWs.close();

  const extWs = new WebSocket(`ws://127.0.0.1:${port}/api/ext/ws`, [`pibot.token.${paired.token}`]);
  await new Promise<void>((resolve, reject) => {
    extWs.once('open', resolve);
    extWs.once('error', reject);
  });
  extWs.close();
});
