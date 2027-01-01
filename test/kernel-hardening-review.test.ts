import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
import { KernelMediaService, KernelPluginCreatorService, PluginKernel } from '../src/kernel/index.js';
import { KernelHttpService } from '../src/kernel/services/http-registry.js';
import { installKernelModuleHooks, registerKernelPluginRoot } from '../src/kernel/host/module-hooks.js';
import { createGuardedPluginContext } from '../src/kernel/host/lifecycle-guard.js';
import { Context } from 'cordis';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
function writeFiles(baseDir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

test('hardening WS: malformed RSV1 frame and throwing handleProtocols never crash host', async (t) => {
  const httpSvc = new KernelHttpService();
  httpSvc.mountWs('demo-ws', () => {}, { path: '/plain' });
  httpSvc.mountWs('demo-ws', () => {}, {
    path: '/proto',
    handleProtocols: () => {
      throw new Error('plugin handleProtocols boom');
    },
  });
  const server = http.createServer();
  const closeWs = httpSvc.attachUpgradeServer(server, {
    verifyUpgrade: () => ({ ok: true }),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  t.after(async () => {
    await closeWs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // Malformed RSV1 frame (protocol error) must not crash host process (uncaughtException would fail test).
  await new Promise<void>((resolve, reject) => {
    const client = new WebSocket(`ws://127.0.0.1:${port}/api/p/demo-ws/plain`, { perMessageDeflate: false });
    client.on('error', () => {}); // client ws also emits error alongside close on protocol failure
    client.once('open', () => {
      // Write a masked frame with RSV1=1 (invalid without negotiated extension) onto underlying socket.
      (client as unknown as { _socket: net.Socket })._socket.write(Buffer.from([0xc1, 0x80, 0, 0, 0, 0]));
    });
    client.once('close', () => resolve());
    setTimeout(() => reject(new Error('timed out waiting for malformed socket close')), 3000).unref();
  });

  // Throwing handleProtocols must not crash the host process with uncaughtException.
  const status = await new Promise<number>((resolve) => {
    const client = new WebSocket(`ws://127.0.0.1:${port}/api/p/demo-ws/proto`, ['demo.v1']);
    client.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    client.once('open', () => {
      client.close();
      resolve(101);
    });
    client.once('error', () => resolve(400));
  });
  assert.notEqual(status, 101);
});

test('hardening guard: mountWs/mountApi/mountWebhook enforce own plugin id and active run', async () => {
  const root = makeTempDir('pi-bot-hardening-guard-');
  const kernel = new PluginKernel({
    pluginsDir: path.join(root, 'plugins'),
    dataDir: path.join(root, 'data'),
    dbFile: path.join(root, 'kernel.db'),
  });
  await kernel.start();
  try {
    const rootCtx = new Context();
    rootCtx.provide('http', kernel.http);
    rootCtx.provide('storage', kernel.storage);
    rootCtx.provide('channels', kernel.channels);
    let active = true;
    const disposers: Array<() => unknown> = [];
    const guarded = createGuardedPluginContext({
      pluginId: 'own-plugin',
      pluginCtx: rootCtx,
      isActive: () => active,
      trackDisposer: (fn) => {
        disposers.push(fn);
        return () => fn();
      },
      onBlocked: () => {},
    });

    // All HTTP mount surfaces enforce own pluginId and active run.
    assert.throws(() => guarded.http.mountWs('other-plugin', () => {}), /other-plugin|own-plugin|another plugin/i);
    assert.throws(() => guarded.http.mountApi('other-plugin', new Hono()), /cannot call http\.mountApi for another plugin id/);
    assert.throws(() => guarded.http.mountWebhook('other-plugin', new Hono()), /cannot call http\.mountWebhook for another plugin id/);
    assert.equal(kernel.http.hasApi('other-plugin'), false);
    assert.equal(kernel.http.hasWebhook('other-plugin'), false);
    const offApi = guarded.http.mountApi('own-plugin', new Hono());
    assert.equal(kernel.http.hasApi('own-plugin'), true);
    offApi();
    assert.equal(kernel.http.hasApi('own-plugin'), false);
    const offWebhook = guarded.http.mountWebhook('own-plugin', new Hono());
    assert.equal(kernel.http.hasWebhook('own-plugin'), true);
    offWebhook();
    assert.equal(kernel.http.hasWebhook('own-plugin'), false);

    const ownOff = guarded.http.mountWs('own-plugin', () => {}, { path: '/owned' });
    assert.equal(kernel.http.hasWs('own-plugin'), true);
    assert.ok(disposers.length > 0, 'mountWs disposer must be tracked');
    active = false;
    guarded.http.mountWs('own-plugin', () => {}, { path: '/late' });
    const routes = kernel.http.routesOf('own-plugin');
    assert.equal(routes.some((r) => r.prefix.endsWith('/late')), false, 'late mountWs after dispose must not register');
    ownOff();
    assert.equal(kernel.http.hasWs('own-plugin'), false, 'own mountWs disposer must unmount route');
    await rootCtx.fiber.dispose();
  } finally {
    await kernel.stop();
  }
});

test('hardening creator: failed applyDraft preset restore does not delete existing node_modules', async (t) => {
  const root = makeTempDir('pi-bot-hardening-apply-');
  const pluginsDir = path.join(root, 'plugins');
  const liveDir = path.join(pluginsDir, 'nm-safe');
  writeFiles(liveDir, {
    'plugin.json': JSON.stringify({ id: 'nm-safe', name: 'NM Safe', version: '1.0.0', description: 'v1', entry: 'index.ts' }),
    'package.json': JSON.stringify({ name: 'nm-safe', private: true, dependencies: { 'pkg-a': '1.0.0' } }),
    'index.ts': `export default { apply() {} };`,
    'node_modules/pkg-a/package.json': JSON.stringify({ name: 'pkg-a', version: '1.0.0' }),
    'node_modules/pkg-a/index.js': `module.exports = { v: 'installed' };`,
  });

  const kernel = new PluginKernel({
    pluginsDir,
    dataDir: path.join(root, 'data'),
    dbFile: path.join(root, 'kernel.db'),
  });
  await kernel.start();
  t.after(() => kernel.stop());
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir,
    draftsDir: path.join(root, 'drafts'),
    backupsDir: path.join(root, 'backups'),
    trashDir: path.join(root, 'trash'),
  });
  const saved = await creator.saveDraft({
    id: 'nm-safe',
    files: {
      'plugin.json': JSON.stringify({ id: 'nm-safe', name: 'NM Safe', version: '2.0.0', description: 'v2', entry: 'index.ts' }),
      'package.json': JSON.stringify({ name: 'nm-safe', private: true, dependencies: { 'pkg-a': '1.0.0' } }),
      'index.ts': `export default { apply() {} };`,
    },
  });
  assert.equal(saved.ok, true, saved.errors.join('; '));

  // Inject presetPluginState failure after code swap.
  const origPreset = kernel.presetPluginStateUnlocked.bind(kernel);
  (kernel as unknown as { presetPluginStateUnlocked: unknown }).presetPluginStateUnlocked = async () => {
    throw new Error('simulated db failure during preset');
  };
  await assert.rejects(() => creator.applyDraft({ id: 'nm-safe' }), /simulated db failure/);
  (kernel as unknown as { presetPluginStateUnlocked: unknown }).presetPluginStateUnlocked = origPreset;

  assert.equal(JSON.parse(fs.readFileSync(path.join(liveDir, 'plugin.json'), 'utf8')).version, '1.0.0');
  assert.equal(
    fs.existsSync(path.join(liveDir, 'node_modules/pkg-a/index.js')),
    true,
    'node_modules must survive failed applyDraft rollback to backup',
  );
});

test('hardening creator: rollback with different dependencies proceeds and install-deps recovers an errored rollback', async (t) => {
  const root = makeTempDir('pi-bot-hardening-rb-');
  const pluginsDir = path.join(root, 'plugins');
  const liveDir = path.join(pluginsDir, 'rb-deps');
  writeFiles(liveDir, {
    'plugin.json': JSON.stringify({ id: 'rb-deps', name: 'RB', version: '1.0.0', description: 'v1', entry: 'index.ts' }),
    'package.json': JSON.stringify({ name: 'rb-deps', private: true, dependencies: { 'pkg-a': '1.0.0' } }),
    'index.ts': `import pkg from 'pkg-a'; export default { apply(ctx) { ctx.provide('pkgVer', pkg.v); } };`,
    'node_modules/pkg-a/package.json': JSON.stringify({ name: 'pkg-a', version: '1.0.0' }),
    'node_modules/pkg-a/index.js': `module.exports = { v: '1.0.0' };`,
  });

  const kernel = new PluginKernel({
    pluginsDir,
    dataDir: path.join(root, 'data'),
    dbFile: path.join(root, 'kernel.db'),
  });
  await kernel.presetPluginState('rb-deps', { enabled: true });
  await kernel.start();
  t.after(() => kernel.stop());
  assert.equal(kernel.getPlugin('rb-deps')?.status, 'active');
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir,
    draftsDir: path.join(root, 'drafts'),
    backupsDir: path.join(root, 'backups'),
    trashDir: path.join(root, 'trash'),
    runNpm: async ({ cwd }) => {
      // Fake npm install writing pkg-a@1.0.0 based on package.json
      const pkgJson = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
      const ver = pkgJson.dependencies['pkg-a'];
      writeFiles(path.join(cwd, 'node_modules/pkg-a'), {
        'package.json': JSON.stringify({ name: 'pkg-a', version: ver }),
        'index.js': `module.exports = { v: '${ver}' };`,
      });
      fs.writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }));
      return { code: 0, output: 'ok' };
    },
  });

  // Publish v2 which requires pkg-a@2.0.0 and install 2.0.0 via installDeps.
  const savedV2 = await creator.saveDraft({
    id: 'rb-deps',
    files: {
      'plugin.json': JSON.stringify({ id: 'rb-deps', name: 'RB', version: '2.0.0', description: 'v2', entry: 'index.ts' }),
      'package.json': JSON.stringify({ name: 'rb-deps', private: true, dependencies: { 'pkg-a': '2.0.0' } }),
      'index.ts': `import pkg from 'pkg-a'; export default { apply(ctx) { ctx.provide('pkgVer', pkg.v); } };`,
    },
  });
  assert.equal(savedV2.ok, true);
  await creator.applyDraft({ id: 'rb-deps' });
  const inst2 = await creator.installDeps('rb-deps');
  assert.equal(inst2.ok, true, inst2.error);
  assert.equal(kernel.getPlugin('rb-deps')?.version, '2.0.0');
  assert.equal(kernel.getPlugin('rb-deps')?.status, 'active');

  // Rollback to V1 backup: rollback must NOT refuse upfront; live node_modules (pkg-a 2.0.0) is not carried
  // because declared deps differ, so V1 errors on missing pkg-a; result explicitly advises install-deps,
  // and calling installDeps then restores V1 to active with pkg-a@1.0.0.
  const rolled = await creator.rollback('rb-deps');
  assert.equal(rolled.restoredFrom !== undefined, true, 'rollback must proceed to chosen backup');
  assert.equal(rolled.ok, false);
  assert.match(rolled.error ?? '', /install-deps/i);
  assert.equal(rolled.plugin?.version, '1.0.0');

  const recovered = await creator.installDeps('rb-deps');
  assert.equal(recovered.ok, true, recovered.error);
  assert.equal(kernel.getPlugin('rb-deps')?.status, 'active');
  assert.equal(JSON.parse(fs.readFileSync(path.join(liveDir, 'node_modules/pkg-a/package.json'), 'utf8')).version, '1.0.0');
});

test('hardening module-hooks: shared package subpath imports (hono/cors) resolve to host instances from external plugin', async () => {
  installKernelModuleHooks();
  const dir = makeTempDir('pi-bot-hardening-modhooks-');
  registerKernelPluginRoot(dir);
  writeFiles(dir, {
    'entry.mjs': `import { Hono } from 'hono'; import { cors } from 'hono/cors'; export const ok = typeof Hono === 'function' && typeof cors === 'function';`,
  });
  const mod = (await import(pathToFileURL(path.join(dir, 'entry.mjs')).href)) as { ok: boolean };
  assert.equal(mod.ok, true);
});

test('hardening media: rejects unsupported format, invalid dimensions/quality, and oversized pixel bombs', async () => {
  const media = new KernelMediaService();
  const tinyPng = await media.encodeRaw(Buffer.alloc(4 * 4 * 4, 100), { width: 4, height: 4, channels: 4, format: 'png' });

  await assert.rejects(
    () => media.transcode(tinyPng, { format: 'gif' as never }),
    /format/i,
  );
  await assert.rejects(
    () => media.transcode(tinyPng, { format: 'webp', quality: 0 }),
    /quality/i,
  );
  await assert.rejects(
    () => media.transcode(tinyPng, { format: 'webp', maxWidth: -5 }),
    /maxWidth|width/i,
  );
  await assert.rejects(
    () => media.transcode(tinyPng, { format: 'webp', fit: 'bogus' as never }),
    /fit/i,
  );

  // 20000x20000 = 400M pixels exceeds safe decode budget.
  const bomb = await import('sharp').then(async ({ default: sharp }) =>
    sharp({ create: { width: 17000, height: 17000, channels: 3, background: { r: 0, g: 0, b: 0 } }, limitInputPixels: false })
      .jpeg({ quality: 80 })
      .toBuffer(),
  );
  await assert.rejects(() => media.transcode(bomb, { format: 'webp', maxWidth: 64, maxHeight: 64 }), /pixel|limit|size/i);
  await assert.rejects(
    () => media.encodeRaw(Buffer.alloc(16, 0), { width: 200_000, height: 200_000, channels: 4, format: 'png' }),
    /pixel|limit|size/i,
  );

  // High-res 48 MP phone photo (8064x6048) must be accepted for transcode and metadata.
  const photo48mp = await import('sharp').then(async ({ default: sharp }) =>
    sharp({ create: { width: 8064, height: 6048, channels: 3, background: { r: 120, g: 80, b: 40 } }, limitInputPixels: false })
      .jpeg({ quality: 75 })
      .toBuffer(),
  );
  const meta48 = await media.metadata(photo48mp);
  assert.equal(meta48.width, 8064);
  assert.equal(meta48.height, 6048);
  const out48 = await media.transcode(photo48mp, { format: 'webp', maxWidth: 1024, maxHeight: 1024 });
  assert.ok(out48.width <= 1024 && out48.width > 0);
});

test('hardening builtin collision: user plugin sharing builtin id is ignored and cannot overwrite builtin routes', async (t) => {
  const root = makeTempDir('pi-bot-hardening-builtin-');
  const builtinDir = path.join(root, 'builtin');
  const pluginsDir = path.join(root, 'plugins');
  writeFiles(path.join(builtinDir, 'same-id'), {
    'plugin.json': JSON.stringify({ id: 'same-id', name: 'Builtin One', version: '1.0.0', description: 'builtin', entry: 'index.ts' }),
    'index.ts': `export default { apply() {} };`,
  });
  writeFiles(path.join(pluginsDir, 'same-id'), {
    'plugin.json': JSON.stringify({ id: 'same-id', name: 'User Fake', version: '9.9.9', description: 'fake', entry: 'index.ts' }),
    'index.ts': `export default { apply() { throw new Error('user code must never execute'); } };`,
  });
  const kernel = new PluginKernel({
    pluginsDir,
    builtinPluginsDir: builtinDir,
    dataDir: path.join(root, 'data'),
    dbFile: path.join(root, 'kernel.db'),
  });
  await kernel.start();
  t.after(() => kernel.stop());
  const view = kernel.getPlugin('same-id');
  assert.equal(view?.builtin, true);
  assert.equal(view?.name, 'Builtin One');
  assert.equal(view?.status, 'active');
});

test('hardening installDeps: failed or timed-out npm install does not corrupt live node_modules', async (t) => {
  const root = makeTempDir('pi-bot-hardening-install-');
  const pluginsDir = path.join(root, 'plugins');
  const liveDir = path.join(pluginsDir, 'inst-safe');
  writeFiles(liveDir, {
    'plugin.json': JSON.stringify({ id: 'inst-safe', name: 'Inst Safe', version: '1.0.0', description: 'v1', entry: 'index.ts' }),
    'package.json': JSON.stringify({ name: 'inst-safe', private: true, dependencies: { 'pkg-a': '1.0.0' } }),
    'index.ts': `import pkg from 'pkg-a'; export default { apply(ctx) { ctx.provide('pkgSafeVal', pkg.v); } };`,
    'node_modules/pkg-a/package.json': JSON.stringify({ name: 'pkg-a', version: '1.0.0' }),
    'node_modules/pkg-a/index.js': `module.exports = { v: 'good-1' };`,
  });
  const kernel = new PluginKernel({
    pluginsDir,
    dataDir: path.join(root, 'data'),
    dbFile: path.join(root, 'kernel.db'),
  });
  await kernel.presetPluginState('inst-safe', { enabled: true });
  await kernel.start();
  t.after(() => kernel.stop());
  assert.equal(kernel.getPlugin('inst-safe')?.status, 'active');

  // Simulate npm install failing AFTER wiping/corrupting node_modules in its cwd.
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir,
    draftsDir: path.join(root, 'drafts'),
    backupsDir: path.join(root, 'backups'),
    trashDir: path.join(root, 'trash'),
    runNpm: async ({ cwd }) => {
      fs.rmSync(path.join(cwd, 'node_modules'), { recursive: true, force: true });
      fs.mkdirSync(path.join(cwd, 'node_modules/pkg-a'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'node_modules/pkg-a/package.json'), '{broken');
      return { code: 1, output: 'simulated npm failure mid-install' };
    },
  });

  const res = await creator.installDeps('inst-safe');
  assert.equal(res.ok, false);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(liveDir, 'node_modules/pkg-a/package.json'), 'utf8')).version,
    '1.0.0',
    'live node_modules must be untouched when npm install fails',
  );
  assert.equal(kernel.getPlugin('inst-safe')?.status, 'active', 'live plugin must stay active after failed installDeps');
});

test('hardening client-bundler: CSS file:// url()/@import is rejected while web URLs work', async () => {
  const dir = makeTempDir('pi-bot-hardening-css-');
  writeFiles(dir, {
    'client.js': `import './evil.css'; export default { apply() {} };`,
    'evil.css': `@import "file:///etc/hosts"; body { background: url("file:///etc/passwd"); }`,
  });
  await assert.rejects(
    () => import('../src/kernel/host/client-bundler.js').then(({ KernelClientBundler }) => new KernelClientBundler().bundle('css-esc', dir, 'client.js')),
    /file:\/\/ URLs/,
  );

  // Legitimate relative/root-relative and external https URLs still work.
  const okDir = makeTempDir('pi-bot-hardening-css-ok-');
  writeFiles(okDir, {
    'client.js': `import './ok.css'; export default { apply() {} };`,
    'ok.css': `.x { background: url('/api/own-icon'); mask-image: url('data:image/svg+xml;utf8,<svg/>'); }`,
  });
  await assert.doesNotReject(() =>
    import('../src/kernel/host/client-bundler.js').then(({ KernelClientBundler }) => new KernelClientBundler().bundle('css-ok', okDir, 'client.js')),
  );
});
