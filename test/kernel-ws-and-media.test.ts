import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach } from 'node:test';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
import { KernelMediaService, KernelPluginCreatorService, PluginKernel } from '../src/kernel/index.js';
import { AUTH_COOKIE_NAME, createSessionToken, verifySessionToken } from '../src/routes/auth.js';
import { registerKernelPlugins } from '../src/routes/kernel-plugins.js';
import { verifyWebSocketHostOnly, verifyWebSocketUpgradeRequest } from '../src/routes/ws-guard.js';
import { BrowserSessions } from '../src/runtime/browser-ext/sessions.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writePlugin(
  pluginsDir: string,
  manifest: Record<string, unknown>,
  files: Record<string, string>,
): string {
  const dir = path.join(pluginsDir, String(manifest.id));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

async function openWsRawStatus(url: string, headers: Record<string, string> = {}, protocols?: string | string[]): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const client = protocols ? new WebSocket(url, protocols, { headers }) : new WebSocket(url, { headers });
    let settled = false;
    client.once('unexpected-response', (_req, res) => {
      settled = true;
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    client.once('open', () => {
      if (settled) return;
      settled = true;
      client.close();
      resolve(101);
    });
    client.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test('ctx.http.mountWs: routes, guards (421/403/401), subprotocol auth, binary echo, and cleanup on disable', async (t) => {
  const root = makeTempDir('pi-bot-kernel-ws-');
  const pluginsDir = path.join(root, 'kernel-plugins');
  const dataDir = path.join(root, 'plugin-data');
  const dbFile = path.join(root, 'kernel-plugins.db');
  fs.mkdirSync(pluginsDir, { recursive: true });

  writePlugin(
    pluginsDir,
    {
      id: 'ws-echo',
      name: 'WS Echo',
      version: '1.0.0',
      description: 'Test WebSocket plugin',
      entry: 'index.ts',
      inject: ['http'],
    },
    {
      'index.ts': `
        import { defineKernelPlugin } from 'pi-bot/kernel';

        export default defineKernelPlugin({
          inject: ['http'],
          apply(ctx) {
            ctx.effect(() =>
              ctx.http.mountWs('ws-echo', (ws, meta) => {
                ws.send(JSON.stringify({ type: 'hello', subPath: meta.subPath, query: meta.url.searchParams.get('q') }));
                ws.on('message', (data, isBinary) => {
                  ws.send(data, { binary: Boolean(isBinary) });
                });
              }),
            );
            ctx.effect(() =>
              ctx.http.mountWs(
                'ws-echo',
                (ws, meta) => {
                  ws.send(JSON.stringify({ type: 'custom', subPath: meta.subPath, proto: ws.protocol }));
                },
                {
                  path: '/stream',
                  auth: 'custom',
                  handleProtocols: (protocols) => (protocols.has('demo.v1') ? 'demo.v1' : false),
                },
              ),
            );
          },
        });
      `,
    },
  );

  const kernel = new PluginKernel({ pluginsDir, dataDir, dbFile, safeMode: false });
  await kernel.presetPluginState('ws-echo', { enabled: true });
  await kernel.start();

  const app = new Hono();
  registerKernelPlugins(app, { kernel });

  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end('not found');
  });

  const sessions = new BrowserSessions(path.join(root, 'browser-sessions.db'));
  const password = 'secret-test-password';
  const secret = 'test-instance-secret-0123456789';
  const nowMs = Date.now();
  const validToken = createSessionToken({ password, secret, nowMs, maxAgeSec: 3600 });
  const verified = verifySessionToken(validToken, { password, secret, nowMs });
  assert.ok(verified.sessionId && verified.expiresAtSec);
  sessions.register(verified.sessionId, verified.expiresAtSec, Math.floor(nowMs / 1000));

  const closeWs = kernel.http.attachUpgradeServer(server, {
    verifyUpgrade: (req) =>
      verifyWebSocketUpgradeRequest(req, {
        allowedHosts: ['127.0.0.1'],
        password,
        secret,
        sessions,
      }),
    verifyHostOnly: (req) =>
      verifyWebSocketHostOnly(req, {
        allowedHosts: ['127.0.0.1'],
      }),
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  t.after(async () => {
    await closeWs();
    await kernel.stop();
    sessions.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // 1. Registered routes include ws entries
  const listRes = await app.request('/api/kernel-plugins');
  const listBody = (await listRes.json()) as { plugins: Array<{ id: string; registeredRoutes: Array<{ kind: string; prefix: string }> }> };
  const view = listBody.plugins.find((p) => p.id === 'ws-echo');
  assert.ok(view);
  assert.deepEqual(view.registeredRoutes, [
    { kind: 'ws', prefix: '/api/p/ws-echo/stream' },
    { kind: 'ws', prefix: '/api/p/ws-echo/ws' },
  ]);

  // 2. Non-existent mount returns 404
  assert.equal(await openWsRawStatus(`ws://127.0.0.1:${port}/api/p/ws-echo/missing`), 404);
  assert.equal(await openWsRawStatus(`ws://127.0.0.1:${port}/api/p/unknown-plugin/ws`), 404);

  // 3. Session-guarded mount enforces Host (421), Origin (403), and Auth (401)
  assert.equal(
    await openWsRawStatus(`ws://127.0.0.1:${port}/api/p/ws-echo/ws`, { Host: 'evil.example.com' }),
    421,
  );
  assert.equal(
    await openWsRawStatus(`ws://127.0.0.1:${port}/api/p/ws-echo/ws`, { Origin: 'https://evil.example.com' }),
    403,
  );
  assert.equal(
    await openWsRawStatus(`ws://127.0.0.1:${port}/api/p/ws-echo/ws`),
    401,
  );

  // 4. Custom-auth mount enforces Host (421) but skips session cookie and negotiates subprotocol
  assert.equal(
    await openWsRawStatus(`ws://127.0.0.1:${port}/api/p/ws-echo/stream/room-1`, { Host: 'evil.example.com' }),
    421,
  );
  const customMsg = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const client = new WebSocket(`ws://127.0.0.1:${port}/api/p/ws-echo/stream/room-1`, ['demo.v1']);
    client.once('message', (data) => {
      resolve(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
      client.close();
    });
    client.once('error', reject);
  });
  assert.deepEqual(customMsg, { type: 'custom', subPath: '/room-1', proto: 'demo.v1' });

  // 5. Authenticated connection gets subPath, query, text echo, and binary echo
  const client = new WebSocket(`ws://127.0.0.1:${port}/api/p/ws-echo/ws/sub/a?q=hi`, {
    headers: { Cookie: `${AUTH_COOKIE_NAME}=${validToken}` },
  });
  const msgQueue: Array<{ binary: boolean; text?: string; buf?: Buffer }> = [];
  const waiters: Array<(msg: { binary: boolean; text?: string; buf?: Buffer }) => void> = [];
  client.on('message', (data, isBinary) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    const entry = isBinary ? { binary: true, buf } : { binary: false, text: buf.toString('utf8') };
    const waiter = waiters.shift();
    if (waiter) waiter(entry);
    else msgQueue.push(entry);
  });
  let closedCode = 0;
  const closedPromise = new Promise<void>((resolve) => {
    client.once('close', (code) => {
      closedCode = code;
      resolve();
    });
  });

  await new Promise<void>((resolve, reject) => {
    client.once('open', () => resolve());
    client.once('error', reject);
  });

  const nextMsg = () => {
    const queued = msgQueue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise<{ binary: boolean; text?: string; buf?: Buffer }>((resolve) => {
      waiters.push(resolve);
    });
  };

  const hello = await nextMsg();
  assert.equal(hello.binary, false);
  assert.deepEqual(JSON.parse(hello.text!), { type: 'hello', subPath: '/sub/a', query: 'hi' });

  client.send('ping-text');
  const echoedText = await nextMsg();
  assert.equal(echoedText.binary, false);
  assert.equal(echoedText.text, 'ping-text');

  const payload = Buffer.from([1, 2, 3, 4, 255]);
  client.send(payload, { binary: true });
  const echoedBin = await nextMsg();
  assert.equal(echoedBin.binary, true);
  assert.deepEqual(echoedBin.buf, payload);

  // 6. Disabling the plugin closes active sockets (1001) and subsequent upgrades return 404
  await kernel.updatePluginState('ws-echo', { enabled: false });
  await closedPromise;
  assert.equal(closedCode, 1001);
  assert.equal(kernel.http.hasWs('ws-echo'), false);
  assert.equal(
    await openWsRawStatus(`ws://127.0.0.1:${port}/api/p/ws-echo/ws`, {
      Cookie: `${AUTH_COOKIE_NAME}=${validToken}`,
    }),
    404,
  );
});

test('ctx.media: encodeRaw, transcode, and metadata work without plugin-local sharp', async () => {
  const media = new KernelMediaService();
  // 4x2 solid red RGBA buffer
  const width = 4;
  const height = 2;
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 220;
    rgba[i + 1] = 40;
    rgba[i + 2] = 60;
    rgba[i + 3] = 255;
  }

  const webp = await media.encodeRaw(rgba, {
    width,
    height,
    channels: 4,
    format: 'webp',
    quality: 80,
    removeAlpha: true,
  });
  const webpMeta = await media.metadata(webp);
  assert.equal(webpMeta.format, 'webp');
  assert.equal(webpMeta.width, 4);
  assert.equal(webpMeta.height, 2);

  const png = await media.encodeRaw(rgba, {
    width,
    height,
    channels: 4,
    format: 'png',
  });
  assert.equal((await media.metadata(png)).format, 'png');

  const jpeg = await media.encodeRaw(rgba, {
    width,
    height,
    channels: 4,
    format: 'jpeg',
    quality: 85,
    removeAlpha: true,
  });
  assert.equal((await media.metadata(jpeg)).format, 'jpeg');

  const bigPng = await media.encodeRaw(Buffer.alloc(16 * 8 * 4, 128), {
    width: 16,
    height: 8,
    channels: 4,
    format: 'png',
  });
  const transcoded = await media.transcode(bigPng, {
    format: 'webp',
    quality: 70,
    maxWidth: 8,
    maxHeight: 8,
  });
  assert.equal(transcoded.mimeType, 'image/webp');
  assert.equal(transcoded.width, 8);
  assert.equal(transcoded.height, 4);
});

test('dry-run mount supports inject: [http, media] and records ws routes', async (t) => {
  const root = makeTempDir('pi-bot-dryrun-ws-');
  const kernel = new PluginKernel({
    pluginsDir: path.join(root, 'plugins'),
    dataDir: path.join(root, 'data'),
    dbFile: path.join(root, 'kernel.db'),
  });
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir: path.join(root, 'plugins'),
    draftsDir: path.join(root, 'drafts'),
    backupsDir: path.join(root, 'backups'),
    trashDir: path.join(root, 'trash'),
  });
  t.after(() => kernel.stop());

  const saved = await creator.saveDraft({
    id: 'media-ws-draft',
    files: {
      'plugin.json': JSON.stringify({
        id: 'media-ws-draft',
        name: 'Media WS Draft',
        version: '1.0.0',
        description: 'Dry run test',
        entry: 'index.ts',
        inject: ['http', 'media'],
      }),
      'index.ts': `
        import { defineKernelPlugin } from 'pi-bot/kernel';
        export default defineKernelPlugin({
          inject: ['http', 'media'],
          apply(ctx) {
            ctx.effect(() => ctx.http.mountWs('media-ws-draft', () => {}, { path: '/live' }));
          },
        });
      `,
    },
  });
  assert.equal(saved.ok, true, saved.errors.join('; '));

  const tested = await creator.testDraft({ id: 'media-ws-draft', dryRunMount: true });
  assert.equal(tested.ok, true, tested.errors.join('; '));
  assert.equal(tested.dryRunStatus, 'mounted');
  assert.deepEqual(tested.registeredRoutes, [{ kind: 'ws', prefix: '/api/p/media-ws-draft/live' }]);
});
