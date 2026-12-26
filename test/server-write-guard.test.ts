// G-1 / D132：写请求的 Origin + Content-Type 闸门。地址一律用文档保留地址（RFC 5737 / RFC 3849 / CGNAT 段 / example 域）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-write-guard-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_BOT_ALLOWED_ORIGINS = 'https://bot-host.example.ts.net, not-an-origin';
// G-1a / D185：Host 白名单闸门在写请求闸门之前，MagicDNS 名字要先登记，否则这里测的是 421 而不是 403。
process.env.PI_BOT_ALLOWED_HOSTS = 'bot-host.example.ts.net';

const { app, platform } = await import('../src/server.js');
const { normalizeOrigin, parseAllowedOrigins, writeGuard } = await import('../src/routes/write-guard.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const JSON_TYPE = 'application/json';
let seq = 0;

function createBot(headers: Record<string, string>, body?: string) {
  seq += 1;
  return app.request('http://pi-bot.test/api/bots', {
    method: 'POST',
    headers,
    body: body ?? JSON.stringify({ name: `Guard${seq}` }),
  });
}

test('无 Origin（curl / CLI）的 JSON 写请求放行', async () => {
  const res = await createBot({ 'content-type': JSON_TYPE, host: '192.0.2.10:3210' });
  assert.equal(res.status, 200);
});

test('同源放行：Origin 的 host:port 与 Host 一致（IP / Tailscale IP / MagicDNS / IPv6 / 大小写）', async () => {
  const cases: Array<[string, string]> = [
    ['http://192.0.2.10:3210', '192.0.2.10:3210'],
    ['http://100.64.0.1:3210', '100.64.0.1:3210'],
    ['http://bot-host.example.ts.net:3210', 'bot-host.example.ts.net:3210'],
    ['http://Bot-Host.Example.TS.net:3210', 'bot-host.example.ts.net:3210'],
    ['http://[2001:db8::1]:3210', '[2001:db8::1]:3210'],
    ['http://[2001:DB8::1]:3210', '[2001:db8::1]:3210'],
  ];
  for (const [origin, host] of cases) {
    const res = await createBot({ 'content-type': JSON_TYPE, origin, host });
    assert.equal(res.status, 200, `${origin} vs ${host}`);
  }
});

test('默认端口规范化：Origin 省略 80/443 与 Host 显式写端口等价', async () => {
  const cases: Array<[string, string]> = [
    ['http://bot-host.example.ts.net', 'bot-host.example.ts.net:80'],
    ['http://bot-host.example.ts.net:80', 'bot-host.example.ts.net'],
    ['https://bot-host.example.ts.net', 'bot-host.example.ts.net:443'],
    ['https://192.0.2.10:443', '192.0.2.10'],
  ];
  for (const [origin, host] of cases) {
    const res = await createBot({ 'content-type': JSON_TYPE, origin, host });
    assert.equal(res.status, 200, `${origin} vs ${host}`);
  }
  // 80 只是 http 的默认端口：https 的 Origin 配 `:80` 的 Host 不是同一个 host:port
  const res = await createBot({ 'content-type': JSON_TYPE, origin: 'https://192.0.2.10', host: '192.0.2.10:80' });
  assert.equal(res.status, 403);
});

test('跨站 Origin 一律 403，且不建 Bot（含端口不一致、Origin: null、localhost 不特殊放行）', async () => {
  const before = platform.store.listBots().length;
  const cases: Array<[string, string]> = [
    ['https://evil.example', '192.0.2.10:3210'],
    ['http://192.0.2.10:5173', '192.0.2.10:3210'],
    ['http://192.0.2.10', '192.0.2.10:3210'],
    ['http://192.0.2.11:3210', '192.0.2.10:3210'],
    ['http://100.64.0.1:3210', 'bot-host.example.ts.net:3210'],
    ['http://localhost:3210', '192.0.2.10:3210'],
    ['http://[2001:db8::2]:3210', '[2001:db8::1]:3210'],
    ['null', '192.0.2.10:3210'],
    ['file://', '192.0.2.10:3210'],
  ];
  for (const [origin, host] of cases) {
    const res = await createBot({ 'content-type': JSON_TYPE, origin, host });
    assert.equal(res.status, 403, `${origin} vs ${host}`);
    const body = (await res.json()) as { code: string };
    assert.equal(body.code, 'forbidden_origin');
  }
  assert.equal(platform.store.listBots().length, before);

  // 带路径 / userinfo 的 Host 根本不是一个主机名：G-1a 的 Host 闸门（D185）在写请求闸门**之前**就拒了，
  // 状态码因此从 403 变成 421（仍然拒、仍然没建 Bot，安全属性不变）。
  for (const host of ['192.0.2.10:3210/evil', 'evil.example@192.0.2.10:3210']) {
    const res = await createBot({ 'content-type': JSON_TYPE, origin: 'http://192.0.2.10:3210', host });
    assert.equal(res.status, 421, host);
  }
  assert.equal(platform.store.listBots().length, before);
});

test('G-1 复现：跨站 text/plain 建 Bot / 发消息 / 触发升级都被 403', async () => {
  const bot = platform.store.createBot({ name: 'Victim' });
  const evil = { origin: 'https://evil.example', host: '192.0.2.10:3210', 'content-type': 'text/plain;charset=UTF-8' };
  const create = await createBot(evil);
  assert.equal(create.status, 403);
  const msg = await app.request(`http://pi-bot.test/api/bots/${bot.id}/messages`, {
    method: 'POST',
    headers: evil,
    body: JSON.stringify({ text: 'rm -rf ~' }),
  });
  assert.equal(msg.status, 403);
  const upgrade = await app.request('http://pi-bot.test/api/system/upgrade', { method: 'POST', headers: evil, body: '{}' });
  assert.equal(upgrade.status, 403);
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    const res = await app.request(`http://pi-bot.test/api/bots/${bot.id}`, { method, headers: evil, body: '{}' });
    assert.equal(res.status, 403, method);
  }
  assert.ok(platform.store.getBot(bot.id), 'DELETE 被拒后 Bot 仍在');
});

test('白名单（PI_BOT_ALLOWED_ORIGINS）放行，非法项被忽略', async () => {
  const ok = await createBot({ 'content-type': JSON_TYPE, origin: 'https://bot-host.example.ts.net', host: '127.0.0.1:3210' });
  assert.equal(ok.status, 200);
  const otherPort = await createBot({ 'content-type': JSON_TYPE, origin: 'https://bot-host.example.ts.net:8443', host: '127.0.0.1:3210' });
  assert.equal(otherPort.status, 403);
  assert.deepEqual(parseAllowedOrigins(' http://192.0.2.10:5173 ,HTTPS://Bot-Host.example.ts.net:443  null'), [
    'http://192.0.2.10:5173',
    'https://bot-host.example.ts.net',
  ]);
  assert.equal(normalizeOrigin('http://[2001:DB8::1]:80'), 'http://[2001:db8::1]');
  assert.equal(normalizeOrigin('null'), null);
});

test('带请求体的写请求不是 application/json → 415（同源也一样）', async () => {
  const sameOrigin = { origin: 'http://192.0.2.10:3210', host: '192.0.2.10:3210' };
  for (const type of ['text/plain', 'text/plain;charset=UTF-8', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
    const res = await createBot({ ...sameOrigin, 'content-type': type });
    assert.equal(res.status, 415, type);
    const body = (await res.json()) as { code: string };
    assert.equal(body.code, 'unsupported_media_type');
  }
  // 无 Origin 的 text/plain 也拒
  assert.equal((await createBot({ 'content-type': 'text/plain' })).status, 415);
  // 有体却没有 Content-Type（如 Blob 体）也拒
  assert.equal((await createBot({ 'content-length': '20' }, '{"name":"NoTypeBot"}')).status, 415);
  // charset 参数与大小写允许
  assert.equal((await createBot({ ...sameOrigin, 'content-type': 'Application/JSON; charset=utf-8' })).status, 200);
});

test('无请求体的写请求不看 Content-Type（前端 DELETE / 空 POST）', async () => {
  const bot = platform.store.createBot({ name: 'ToDelete' });
  const res = await app.request(`http://pi-bot.test/api/bots/${bot.id}`, {
    method: 'DELETE',
    headers: { origin: 'http://192.0.2.10:3210', host: '192.0.2.10:3210', 'content-length': '0' },
  });
  assert.equal(res.status, 200);
  const noHeaders = await app.request('http://pi-bot.test/api/environments/ghost-machine/scan', { method: 'POST' });
  assert.notEqual(noHeaders.status, 415);
  assert.notEqual(noHeaders.status, 403);
});

test('发消息接口不再放行 multipart，仅扩展导入接口收 multipart', async () => {
  const bot = platform.store.createBot({ name: 'Uploader' });
  const form = new FormData();
  form.set('text', '');
  const res = await app.request(`http://pi-bot.test/api/bots/${bot.id}/messages`, {
    method: 'POST',
    headers: { origin: 'http://192.0.2.10:3210', host: '192.0.2.10:3210' },
    body: form,
  });
  assert.equal(res.status, 415);

  const importRes = await app.request('http://pi-bot.test/api/bots/transfer/preview', {
    method: 'POST',
    headers: { origin: 'http://192.0.2.10:3210', host: '192.0.2.10:3210' },
    body: form,
  });
  assert.notEqual(importRes.status, 415);

  const elsewhere = await app.request('http://pi-bot.test/api/bots', { method: 'POST', body: form });
  assert.equal(elsewhere.status, 415);
});

test('内核插件 zip 导入接口精确放行 multipart，其它路由仍 415、跨 Origin 仍 403', async () => {
  const sameOrigin = { origin: 'http://192.0.2.10:3210', host: '192.0.2.10:3210' };
  const form = new FormData();
  form.append('file', new Blob([Buffer.from('not-a-zip')], { type: 'application/zip' }), 'plugin.zip');

  // Same-origin multipart passes writeGuard (reaches route handler -> 400 bad zip / manifest, never 415).
  const res = await app.request('http://pi-bot.test/api/kernel-plugins/import', {
    method: 'POST',
    headers: sameOrigin,
    body: form,
  });
  assert.notEqual(res.status, 415);
  assert.notEqual(res.status, 403);
  assert.equal(res.status, 400);
  const json = (await res.json()) as { ok: boolean; code: string };
  assert.equal(json.ok, false);
  assert.equal(json.code, 'invalid_plugin_package');

  // Exact match only: POST /api/kernel-plugins/import/extra and GET-ish neighbors stay 415 on multipart.
  const sibling = await app.request('http://pi-bot.test/api/kernel-plugins/import/other', {
    method: 'POST',
    headers: sameOrigin,
    body: form,
  });
  assert.equal(sibling.status, 415);
  const creatorSave = await app.request('http://pi-bot.test/api/kernel-plugins/creator/save', {
    method: 'POST',
    headers: sameOrigin,
    body: form,
  });
  assert.equal(creatorSave.status, 415);

  // Cross-origin multipart on the import endpoint is still rejected with 403 forbidden_origin.
  const evil = await app.request('http://pi-bot.test/api/kernel-plugins/import', {
    method: 'POST',
    headers: { ...sameOrigin, origin: 'https://evil.example' },
    body: form,
  });
  assert.equal(evil.status, 403);
  assert.equal(((await evil.json()) as { code: string }).code, 'forbidden_origin');
});

test('application/octet-stream 只在流式暂存上传接口放行，仍守 Origin 闸门', async () => {
  const bot = platform.store.createBot({ name: 'StreamUploader' });
  const sameOrigin = {
    origin: 'http://192.0.2.10:3210',
    host: '192.0.2.10:3210',
    'content-type': 'application/octet-stream',
    'x-upload-filename': encodeURIComponent('empty.txt'),
  };
  // 过了 writeGuard 闸门，进到路由自己的校验（空内容 → 400，而不是 415）
  const allowedRes = await app.request(`http://pi-bot.test/api/bots/${bot.id}/uploads/stage`, {
    method: 'POST',
    headers: sameOrigin,
    body: new Uint8Array(0),
  });
  assert.equal(allowedRes.status, 400);

  // 跨站 Origin 仍然 403
  const evilRes = await app.request(`http://pi-bot.test/api/bots/${bot.id}/uploads/stage`, {
    method: 'POST',
    headers: {
      origin: 'https://evil.example',
      host: '192.0.2.10:3210',
      'content-type': 'application/octet-stream',
    },
    body: 'hello',
  });
  assert.equal(evilRes.status, 403);

  // 其他写接口发 application/octet-stream 仍然 415
  const otherRes = await app.request('http://pi-bot.test/api/bots', {
    method: 'POST',
    headers: sameOrigin,
    body: 'hello',
  });
  assert.equal(otherRes.status, 415);
});

test('GET / HEAD / OPTIONS 与 SSE 不受影响，即使是跨站 Origin', async () => {
  const headers = { origin: 'https://evil.example', host: '192.0.2.10:3210', 'content-type': 'text/plain' };
  assert.equal((await app.request('http://pi-bot.test/api/bots', { headers })).status, 200);
  assert.equal((await app.request('http://pi-bot.test/health', { method: 'HEAD', headers })).status, 200);
  assert.notEqual((await app.request('http://pi-bot.test/api/bots', { method: 'OPTIONS', headers })).status, 403);
  // 真实的 /api/events 是常驻流（20s ping 循环），进程内测试无法让它退出；用同一个中间件挂一条会结束的 SSE 路由验证。
  const mini = new Hono();
  mini.use('*', writeGuard());
  mini.get('/api/events', (c) => streamSSE(c, async (stream) => stream.writeSSE({ event: 'connected', data: '1' })));
  const sse = await mini.request('http://pi-bot.test/api/events', { headers });
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.match(await sse.text(), /event: connected/);
});

test('parseAllowedOrigins 自动并入合法 PI_BOT_PUBLIC_ORIGIN 并忽略非法值', () => {
  assert.deepEqual(
    parseAllowedOrigins('https://a.example.com', 'https://pub.example.com:8443/path'),
    ['https://a.example.com', 'https://pub.example.com:8443'],
  );
  assert.deepEqual(
    parseAllowedOrigins('https://a.example.com', 'not-an-origin'),
    ['https://a.example.com'],
  );
});
