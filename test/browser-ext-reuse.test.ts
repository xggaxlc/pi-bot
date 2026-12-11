/**
 * 同一浏览器重配复用记录（孤儿记录根因修复）与用户自助清理。
 *
 * 口径：
 * - 一键配对带上一轮 token（assetId 仅提示）→ 平台按哈希复用原本机记录并轮换 token；
 *   旧 token 立即失效，资产列表仍然只有一条。
 * - 旧 token 拿不到/哈希不符/记录已撤销 → 按现状新建，不拒绝配对。
 * - 远程绑定资产不参与复用；另一个浏览器配置没有旧凭据，各自独立一条。
 * - 清理接口只撤销「未连接 + 本机」资产；已连接与远程不动，重复点击不再撤销。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import WebSocket from 'ws';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-browser-reuse-'));
process.env.PI_BOT_DATA = dataDir;

const { BrowserExtRelay } = await import('../src/runtime/browser-ext-relay.js');
const { registerBrowserExt } = await import('../src/routes/browser-ext.js');
const { Hono } = await import('hono');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

let seq = 0;

interface Harness {
  relay: any;
  app: any;
  port: number;
  close: () => Promise<void>;
}

async function harness(withServer = false): Promise<Harness> {
  seq += 1;
  const relay = new BrowserExtRelay({ tokensFile: path.join(dataDir, `reuse-${seq}.json`) });
  const app = new Hono();
  registerBrowserExt(app, { relay });
  if (!withServer) {
    return { relay, app, port: 0, close: async () => {} };
  }
  const server = http.createServer();
  const detach = await relay.attach(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    relay,
    app,
    port,
    close: async () => {
      await detach();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function mint(app: any, body: Record<string, unknown> = {}): Promise<any> {
  const res = await app.request('/api/ext/pairing', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, '一键配对不得因旧凭据失效而失败');
  return res.json();
}

function connect(port: number, token: string): Promise<{ ws: WebSocket; assetId: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ext/ws?token=${token}`);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('fake extension connect timeout'));
    }, 4000);
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { kind: string; assetId?: string };
      if (msg.kind === 'welcome') {
        clearTimeout(timer);
        resolve({ ws, assetId: msg.assetId ?? '' });
      }
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function waitClosed(ws: WebSocket): Promise<void> {
  if (ws.readyState === 3) return Promise.resolve();
  return new Promise((resolve) => ws.once('close', () => resolve()));
}

test('reuse: same browser re-pair keeps one asset and rotates the token', async () => {
  const h = await harness(true);
  try {
    const first = await mint(h.app, { label: '网页一键配对' });
    const firstConn = await connect(h.port, first.token);
    assert.equal(firstConn.assetId, first.assetId);
    firstConn.ws.close();
    await waitClosed(firstConn.ws);

    const second = await mint(h.app, {
      label: '网页一键配对',
      previousToken: first.token,
      previousAssetId: first.assetId,
    });
    assert.equal(second.assetId, first.assetId, '重配必须复用原资产记录');
    assert.equal(second.reused, true);
    assert.notEqual(second.token, first.token, '重配必须轮换 token');
    assert.equal(h.relay.status().assets.length, 1, '不得出现第二条可见记录');

    assert.equal(h.relay.tokens.verify(first.token).ok, false, '旧 token 轮换后立即失效');
    const secondConn = await connect(h.port, second.token);
    assert.equal(secondConn.assetId, first.assetId);
    const view = h.relay.status().assets.find((a: any) => a.assetId === first.assetId);
    assert.equal(view?.connected, true, '重配后仍为已连接');
    assert.equal(h.relay.status().assets.length, 1);
    secondConn.ws.close();
    await waitClosed(secondConn.ws);
  } finally {
    await h.close();
  }
});

test('reuse: another browser profile without previous credentials stays a separate asset', async () => {
  const h = await harness();
  try {
    const first = await mint(h.app, { label: '网页一键配对' });
    const second = await mint(h.app, { label: '网页一键配对' });
    assert.notEqual(second.assetId, first.assetId);
    assert.equal(h.relay.status().assets.length, 2);
    assert.equal(second.reused, undefined);
  } finally {
    await h.close();
  }
});

test('reuse: missing, mismatched or revoked old credentials fall back to a new asset', async () => {
  const h = await harness();
  try {
    const first = await mint(h.app, { label: '网页一键配对' });

    const bogus = await mint(h.app, { previousToken: 'pbt_bogus', previousAssetId: first.assetId });
    assert.notEqual(bogus.assetId, first.assetId, '哈希不符不得复用');
    assert.equal(bogus.reused, undefined);

    const wrongHint = await mint(h.app, {
      previousToken: first.token,
      previousAssetId: 'asset_not_exists',
    });
    assert.notEqual(wrongHint.assetId, first.assetId, 'assetId 提示对不上时不得回退到哈希扫描复用');

    h.relay.tokens.revoke(first.assetId);
    const afterRevoke = await mint(h.app, {
      previousToken: first.token,
      previousAssetId: first.assetId,
    });
    assert.notEqual(afterRevoke.assetId, first.assetId, '已撤销记录不得复用');
    assert.equal(h.relay.status().assets.length, 3, '撤销记录不显示：先前两条新建 + 本次一条');
  } finally {
    await h.close();
  }
});

test('reuse: remote-bound assets never take part', async () => {
  const h = await harness();
  try {
    const remote = h.relay.tokens.createRemoteAsset({ label: '远程浏览器', machineId: 'mac' });
    const remoteMint = h.relay.tokens.mintPairingForAsset(remote.assetId);
    assert.ok(remoteMint);
    const local = await mint(h.app, { previousToken: remoteMint.token });
    assert.notEqual(local.assetId, remote.assetId);
    assert.equal(local.reused, undefined);
    assert.ok(h.relay.tokens.get(remote.assetId), '远程资产原样保留');
    assert.equal(h.relay.status().assets.length, 2);
  } finally {
    await h.close();
  }
});

test('cleanup: revokes only disconnected local assets, connected and remote stay', async () => {
  const h = await harness(true);
  let ws: WebSocket | undefined;
  try {
    const connected = await mint(h.app, { label: '已连接' });
    const conn = await connect(h.port, connected.token);
    ws = conn.ws;
    const disconnected = h.relay.mintPairing('未连接');
    const remote = h.relay.tokens.createRemoteAsset({ label: '远程', machineId: 'mac' });
    const revoked = h.relay.mintPairing('已撤销');
    h.relay.tokens.revoke(revoked.assetId);

    const res = await h.app.request('/api/ext/assets/cleanup-disconnected', { method: 'POST' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, revoked: 1 });

    const assets = h.relay.status().assets;
    assert.equal(assets.find((a: any) => a.assetId === disconnected.assetId), undefined, '未连接本机记录应被撤销');
    assert.equal(assets.find((a: any) => a.assetId === connected.assetId)?.connected, true, '已连接资产不得撤销');
    assert.ok(h.relay.tokens.get(remote.assetId), '远程资产不得撤销');

    const again = await h.app.request('/api/ext/assets/cleanup-disconnected', { method: 'POST' });
    assert.deepEqual(await again.json(), { ok: true, revoked: 0 }, '重复清理不应再撤销任何资产');
  } finally {
    ws?.close();
    if (ws) await waitClosed(ws);
    await h.close();
  }
});
