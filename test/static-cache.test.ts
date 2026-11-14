import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-static-cache-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

const publicDir = path.join(process.cwd(), 'public');
const assetsDir = path.join(publicDir, 'assets');
const testAssetFile = 'chunk-test.12345678.js';
let createdPublicDir = false;

before(() => {
  if (!fs.existsSync(publicDir)) {
    fs.mkdirSync(publicDir, { recursive: true });
    createdPublicDir = true;
  }
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><html><body>index</body></html>', 'utf-8');
  fs.writeFileSync(path.join(publicDir, 'favicon.ico'), 'fake-ico', 'utf-8');
  fs.writeFileSync(path.join(publicDir, 'sw.js'), 'self.addEventListener("fetch", () => {});', 'utf-8');
  fs.writeFileSync(path.join(publicDir, 'manifest.webmanifest'), '{"name":"Pi-Bot"}', 'utf-8');
  fs.writeFileSync(path.join(assetsDir, testAssetFile), 'console.log("asset");', 'utf-8');
});

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
  try {
    fs.unlinkSync(path.join(publicDir, 'index.html'));
    fs.unlinkSync(path.join(publicDir, 'favicon.ico'));
    fs.unlinkSync(path.join(publicDir, 'sw.js'));
    fs.unlinkSync(path.join(publicDir, 'manifest.webmanifest'));
    fs.unlinkSync(path.join(assetsDir, testAssetFile));
    if (createdPublicDir) {
      fs.rmSync(publicDir, { recursive: true, force: true });
    }
  } catch {}
});

test('GET / returns HTML with Cache-Control: no-cache', async () => {
  const res = await app.request('http://localhost/');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
});

test('GET /index.html returns Cache-Control: no-cache', async () => {
  const res = await app.request('http://localhost/index.html');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
});

test('GET /favicon.ico returns other static file with Cache-Control: no-cache', async () => {
  const res = await app.request('http://localhost/favicon.ico');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
});

test('GET /assets/:file for existing asset returns Cache-Control with immutable', async () => {
  const res = await app.request(`http://localhost/assets/${testAssetFile}`);
  assert.equal(res.status, 200);
  const cacheControl = res.headers.get('cache-control');
  assert.ok(cacheControl, 'Cache-Control header should exist');
  assert.match(cacheControl, /immutable/);
  assert.match(cacheControl, /public/);
  assert.match(cacheControl, /max-age=31536000/);
});

test('GET /assets/:file for missing asset returns 404 without immutable cache header', async () => {
  const res = await app.request('http://localhost/assets/non-existent-asset.js');
  assert.equal(res.status, 404);
  const cacheControl = res.headers.get('cache-control');
  if (cacheControl) {
    assert.doesNotMatch(cacheControl, /immutable/);
  }
});

test('GET /sw.js and /manifest.webmanifest return Cache-Control: no-cache and proper MIME types', async () => {
  const swRes = await app.request('http://localhost/sw.js');
  assert.equal(swRes.status, 200);
  assert.equal(swRes.headers.get('cache-control'), 'no-cache');
  assert.match(swRes.headers.get('content-type') ?? '', /javascript/);

  const manifestRes = await app.request('http://localhost/manifest.webmanifest');
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.headers.get('cache-control'), 'no-cache');
  assert.match(manifestRes.headers.get('content-type') ?? '', /manifest\+json/);
});

test('GET /api/* is never injected with static Cache-Control headers', async () => {
  // /api/health 本身不是本项目注册的路由（health 挂在根路径 /health），这里只断言“API 命名空间
  // 永远不会被静态缓存头污染”，无论它是 404 还是 200。
  const resHealth = await app.request('http://localhost/api/health');
  assert.notEqual(resHealth.headers.get('cache-control'), 'no-cache');
  assert.doesNotMatch(resHealth.headers.get('cache-control') ?? '', /immutable/);

  const resRootHealth = await app.request('http://localhost/health');
  assert.equal(resRootHealth.status, 200);
  assert.notEqual(resRootHealth.headers.get('cache-control'), 'no-cache');

  const resBootstrap = await app.request('http://localhost/api/bootstrap');
  assert.equal(resBootstrap.status, 200);
  assert.notEqual(resBootstrap.headers.get('cache-control'), 'no-cache');
  assert.doesNotMatch(resBootstrap.headers.get('cache-control') ?? '', /immutable/);
});
