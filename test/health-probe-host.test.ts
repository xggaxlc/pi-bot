import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { checkHttpHealth, healthProbeHost } from '../src/cli/status.js';

test('healthProbeHost：未设置或监听全部地址走 127.0.0.1，指定地址时连该地址', () => {
  for (const host of ['', '  ', '0.0.0.0', '::']) assert.equal(healthProbeHost(host), '127.0.0.1');
  assert.equal(healthProbeHost('192.168.1.10'), '192.168.1.10');
  assert.equal(healthProbeHost(' ::1 '), '[::1]');
});

test('checkHttpHealth：服务只监听 PI_BOT_HOST 指定的地址时也能探到', { skip: process.platform !== 'linux' }, async () => {
  // Linux 整个 127/8 都可绑定：只监听 127.0.0.2 时，127.0.0.1 上没有应答，等价于只监听局域网地址。
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end('{"status":"ok"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.2', resolve));
  const { port } = server.address() as AddressInfo;
  const previous = process.env.PI_BOT_HOST;
  try {
    process.env.PI_BOT_HOST = '127.0.0.2';
    assert.equal((await checkHttpHealth(port)).ok, true);
  } finally {
    if (previous === undefined) delete process.env.PI_BOT_HOST;
    else process.env.PI_BOT_HOST = previous;
    await new Promise((resolve) => server.close(resolve));
  }
});
