import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-server-hardening-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('Malformed JSON in request body returns 400 with code bad_request instead of naked 500', async () => {
  const res = await app.request('/api/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: '{"broken": json',
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string; code: string };
  assert.equal(body.code, 'bad_request');
  assert.match(body.error, /Malformed JSON/);
});

test('Unhandled internal errors trigger app.onError and return standardized 500 JSON', async () => {
  const origList = platform.db.listAudit.bind(platform.db);
  try {
    platform.db.listAudit = () => {
      throw new Error('Simulated database corruption');
    };
    const res = await app.request('/api/audit');
    assert.equal(res.status, 500);
    const body = (await res.json()) as { error: string; code: string };
    assert.equal(body.code, 'internal_error');
    assert.equal(body.error, 'Simulated database corruption');
  } finally {
    platform.db.listAudit = origList;
  }
});

test('GET /api/bots/:id/uploads/:name asynchronously serves uploaded files and handles 404 correctly', async () => {
  const bot = platform.store.createBot({ name: 'UploadBot' });
  const uploadsDir = path.join(PATHS.bots, bot.id, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });

  const fileName = 'test-file.txt';
  const fileContent = 'Hello, async upload test!';
  fs.writeFileSync(path.join(uploadsDir, fileName), fileContent, 'utf-8');

  // 1. 成功异步读取
  const res = await app.request(`/api/bots/${bot.id}/uploads/${fileName}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'private, max-age=3600');
  const text = await res.text();
  assert.equal(text, fileContent);

  // 2. 文件不存在返回 404
  const res404 = await app.request(`/api/bots/${bot.id}/uploads/non-existent.png`);
  assert.equal(res404.status, 404);
  const body404 = (await res404.json()) as { error: string };
  assert.equal(body404.error, '文件不存在');

  // 3. 不存在的 Bot 返回 404
  const resBot404 = await app.request(`/api/bots/non-existent-bot/uploads/${fileName}`);
  assert.equal(resBot404.status, 404);
});

test('GET /api/bots/:id/uploads/:name serves .html and .svg as sandboxed attachments while keeping images inline', async () => {
  const bot = platform.store.createBot({ name: 'SandboxUploadBot' });
  const uploadsDir = path.join(PATHS.bots, bot.id, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });

  const htmlBody = '<!doctype html><script>alert(1)</script>';
  const svgBody = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  fs.writeFileSync(path.join(uploadsDir, 'page.html'), htmlBody, 'utf-8');
  fs.writeFileSync(path.join(uploadsDir, 'diagram.svg'), svgBody, 'utf-8');
  fs.writeFileSync(path.join(uploadsDir, 'pixel.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  for (const [name, expectedBody] of [
    ['page.html', htmlBody],
    ['diagram.svg', svgBody],
  ] as const) {
    const res = await app.request(`/api/bots/${bot.id}/uploads/${name}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.match(res.headers.get('content-disposition') ?? '', /^attachment;/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-security-policy'), 'sandbox');
    assert.equal(await res.text(), expectedBody);
  }

  const imgRes = await app.request(`/api/bots/${bot.id}/uploads/pixel.png`);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  assert.match(imgRes.headers.get('content-disposition') ?? '', /^inline;/);
  assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(imgRes.headers.get('content-security-policy'), null);
});

test('GET /api/bootstrap strips obsolete and unconsumed fields', async () => {
  const res = await app.request('/api/bootstrap');
  assert.equal(res.status, 200);
  const boot = (await res.json()) as Record<string, unknown>;

  // Retained and valid fields
  assert.ok(Array.isArray(boot.bots));
  assert.ok(Array.isArray(boot.groups));
  assert.ok(Array.isArray(boot.templates));
  assert.ok(Array.isArray(boot.models));
  assert.ok(typeof boot.statuses === 'object');
  assert.ok(boot.settings && typeof boot.settings === 'object');

  // Stripped redundant fields
  assert.equal(boot.workspaces, undefined);
  assert.equal(boot.plugins, undefined);
  assert.equal(boot.security, undefined);
  assert.equal(boot.securityPresets, undefined);
  assert.equal(boot.defaultModel, undefined);
  assert.equal(boot.limits, undefined);
});
