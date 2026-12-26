/**
 * Tests for `kernel-plugins/feishu/server/lark-upload.ts` against the real `@larksuiteoapi/node-sdk` (1.78.0) using only a
 * local fake HTTP server. Never contacts real Feishu.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createLarkPlatformWith } from '../kernel-plugins/feishu/server/lark-platform.js';
import { FeishuScopeMissing, FeishuSendRejected } from '../kernel-plugins/feishu/server/transport.js';
import {
  APP_ID,
  TOKEN_CANARY,
  assertNoCanaries,
  captureConsole,
  credsLookup,
} from './helpers/fake-feishu-lark.js';

async function startUploadServer(
  handler: (req: http.IncomingMessage, body: Buffer) => { status: number; json: unknown },
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.url?.includes('/tenant_access_token/internal')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, tenant_access_token: TOKEN_CANARY, expire: 7200 }));
        return;
      }
      const reply = handler(req, body);
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('lark-upload does not statically import @larksuiteoapi/node-sdk', () => {
  const source = fs.readFileSync('kernel-plugins/feishu/server/lark-upload.ts', 'utf8');
  assert.doesNotMatch(source, /^\s*import\s+(?!type\b).*@larksuiteoapi\/node-sdk/m);
  const script = `
    import { createRequire } from 'node:module';
    import { createLarkPlatform } from './kernel-plugins/feishu/server/lark-platform.ts';
    const platform = createLarkPlatform({ credentials: () => undefined });
    const req = createRequire(import.meta.url);
    const loaded = Object.keys(req.cache).filter((k) => k.includes('@larksuiteoapi/node-sdk'));
    console.log(JSON.stringify({ loaded, hasUpload: typeof platform.uploadImage === 'function' }));
  `;
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8' }).trim();
  assert.deepEqual(JSON.parse(out), { loaded: [], hasUpload: true });
});

test('uploadImage sends multipart/form-data with image_type=message and returns image_key', async (t) => {
  const cap = captureConsole();
  t.after(cap.restore);
  let seenAuth = '';
  let seenContentType = '';
  let seenBody = '';
  const srv = await startUploadServer((req, body) => {
    seenAuth = String(req.headers.authorization ?? '');
    seenContentType = String(req.headers['content-type'] ?? '');
    seenBody = body.toString('latin1');
    return { status: 200, json: { code: 0, data: { image_key: 'img_v2_abc123' } } };
  });
  t.after(srv.close);

  const platform = createLarkPlatformWith({ credentials: credsLookup }, { apiDomain: srv.url });
  const key = await platform.uploadImage({ appId: APP_ID, data: Buffer.from('\x89PNG\r\n\x1a\nDATA', 'latin1') });
  assert.equal(key, 'img_v2_abc123');
  assert.equal(seenAuth, `Bearer ${TOKEN_CANARY}`);
  assert.match(seenContentType, /^multipart\/form-data; boundary=/);
  assert.match(seenBody, /name="image_type"/);
  assert.match(seenBody, /message/);
  assert.match(seenBody, /name="image"/);
  assertNoCanaries(cap.entries.join('\n'), 'console');
});

test('uploadImage maps missing scope (HTTP 200 and HTTP 400) to FeishuScopeMissing', async (t) => {
  for (const status of [200, 400]) {
    const srv = await startUploadServer(() => ({ status, json: { code: 99991672, msg: `denied ${TOKEN_CANARY}` } }));
    t.after(srv.close);
    const platform = createLarkPlatformWith({ credentials: credsLookup }, { apiDomain: srv.url });
    await assert.rejects(
      () => platform.uploadImage({ appId: APP_ID, data: Buffer.from([1, 2, 3]) }),
      (err) => {
        assert.ok(err instanceof FeishuScopeMissing && err.scope === 'im:resource:upload');
        assertNoCanaries(err, `scope-${status}`);
        return true;
      },
    );
  }
});

test('uploadImage retries once on invalid tenant token (99991663) and classifies retry/permanent/empty errors', async (t) => {
  let uploadCalls = 0;
  const srv = await startUploadServer(() => {
    uploadCalls += 1;
    if (uploadCalls === 1) return { status: 200, json: { code: 99991663, msg: 'token expired' } };
    return { status: 200, json: { code: 0, data: { image_key: 'img_after_retry' } } };
  });
  t.after(srv.close);
  const platform = createLarkPlatformWith({ credentials: credsLookup }, { apiDomain: srv.url });
  assert.equal(await platform.uploadImage({ appId: APP_ID, data: Buffer.from([1, 2, 3]) }), 'img_after_retry');
  assert.equal(uploadCalls, 2);

  await assert.rejects(
    () => platform.uploadImage({ appId: APP_ID, data: Buffer.alloc(0) }),
    /empty data/,
  );

  for (const [status, code, expectedKind] of [
    [500, 0, 'retry'],
    [429, 0, 'retry'],
    [200, 11232, 'retry'],
    [200, 234006, 'permanent'],
  ] as const) {
    const errSrv = await startUploadServer(() => ({ status, json: { code, msg: `err ${TOKEN_CANARY}` } }));
    t.after(errSrv.close);
    const errPlatform = createLarkPlatformWith({ credentials: credsLookup }, { apiDomain: errSrv.url });
    await assert.rejects(
      () => errPlatform.uploadImage({ appId: APP_ID, data: Buffer.from([1, 2, 3]) }),
      (err) => {
        assert.ok(err instanceof FeishuSendRejected && err.kind === expectedKind, `${status}/${code}`);
        assertNoCanaries(err, `err-${status}-${code}`);
        return true;
      },
    );
  }
});
