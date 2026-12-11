import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import WebSocket from 'ws';

// 与 approvals.test.ts 同一口径：先把数据目录指到临时目录再动态 import src。
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-browser-ext-'));
process.env.PI_BOT_DATA = dataDir;

const { BrowserExtRelay } = await import('../src/runtime/browser-ext-relay.js');
const { BrowserExtTokenStore } = await import('../src/runtime/browser-ext-tokens.js');
const {
  browserExtConnectionOrigin,
  matchBrowserExtRemoteMachine,
  normalizeBrowserExtPeerAddress,
} = await import('../src/domain/browser-ext-origin.js');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

type Command = { kind: string; id: string; tool: string; params: Record<string, unknown> };

interface FakeExtension {
  ws: WebSocket;
  received: Command[];
  welcome: { kind: string; assetId: string; label: string };
  closed: Promise<{ code: number; reason: string }>;
  close: () => void;
}

function connectFakeExtension(
  url: string,
  onCommand: (cmd: Command, reply: (result: unknown) => void, replyError: (code: string, message: string) => void) => void,
): Promise<FakeExtension> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const received: Command[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) reject(new Error('fake extension connect timeout'));
    }, 5000);
    let resolveClosed: (v: { code: number; reason: string }) => void = () => {};
    const closed = new Promise<{ code: number; reason: string }>((r) => {
      resolveClosed = r;
    });
    ws.once('close', (code: number, reason: Buffer) => resolveClosed({ code, reason: reason.toString('utf8') }));
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as Command & { assetId?: string; label?: string };
      if (msg.kind === 'welcome') {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({
            ws,
            received,
            welcome: { kind: msg.kind, assetId: msg.assetId ?? '', label: msg.label ?? '' },
            closed,
            close: () => ws.close(),
          });
        }
        return;
      }
      if (msg.kind === 'command') {
        received.push(msg);
        onCommand(
          msg,
          (result) => ws.send(JSON.stringify({ kind: 'result', id: msg.id, ok: true, result })),
          (code, message) => ws.send(JSON.stringify({ kind: 'result', id: msg.id, ok: false, error: { code, message } })),
        );
      }
    });
    ws.once('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

async function startRelay() {
  const tokensFile = path.join(dataDir, `tokens-${Math.random().toString(36).slice(2)}.json`);
  const relay = new BrowserExtRelay({ tokensFile });
  const server = http.createServer();
  const detach = relay.attach(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  const wsBase = `ws://127.0.0.1:${port}/api/ext/ws`;
  const close = async () => {
    await detach();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return { relay, server, port, wsBase, tokensFile, close };
}

const echoOk = (_cmd: Command, reply: (r: unknown) => void) => reply({ done: true });

let instanceSeq = 0;
function issue(relay: InstanceType<typeof BrowserExtRelay>): { token: string; assetId: string; label: string } {
  instanceSeq += 1;
  return relay.issueBrowserLoginToken(`instance-${instanceSeq}`);
}

test('origin: loopback, IPv4-mapped loopback and remote IPs', () => {
  assert.equal(normalizeBrowserExtPeerAddress('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeBrowserExtPeerAddress('::FFFF:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeBrowserExtPeerAddress('[::1]'), '::1');
  for (const address of ['127.0.0.1', '127.0.0.9', '::1', '::ffff:127.0.0.1', '0:0:0:0:0:0:0:1']) {
    assert.equal(browserExtConnectionOrigin(address), 'local', `${address} 应判定为本机`);
  }
  for (const address of ['198.51.100.8', '203.0.113.11', '2001:db8::1', '::ffff:198.51.100.8']) {
    assert.equal(browserExtConnectionOrigin(address), 'remote', `${address} 应判定为远程`);
  }
  assert.equal(browserExtConnectionOrigin(undefined), undefined);
});

test('origin: remote machine name matches registered host only', () => {
  const machines = [
    { name: 'jp-arm', host: '203.0.113.10' },
    { name: 'mac', host: 'mac-mini.example.ts.net' },
  ];
  assert.equal(matchBrowserExtRemoteMachine('203.0.113.10', machines), 'jp-arm');
  assert.equal(matchBrowserExtRemoteMachine('::ffff:203.0.113.10', machines), 'jp-arm');
  assert.equal(matchBrowserExtRemoteMachine('203.0.113.99', machines), undefined);
  assert.equal(matchBrowserExtRemoteMachine('127.0.0.1', machines), undefined);
});

test('token store: instance login issues label, disk holds only hash, bad/revoked rejected', () => {  const file = path.join(dataDir, `store-${Math.random().toString(36).slice(2)}.json`);
  const store = new BrowserExtTokenStore(file);
  const minted = store.issueForInstance('instance-roundtrip');
  assert.match(minted.assetId, /^asset_/);
  assert.equal(minted.label, '扩展登录');
  const verdict = store.verify(minted.token);
  assert.deepEqual(verdict, { ok: true, assetId: minted.assetId, label: '扩展登录' });
  const disk = fs.readFileSync(file, 'utf8');
  assert.equal(disk.includes(minted.token), false, '磁盘不得含明文 token');
  assert.equal(store.verify('pbt_wrong').ok, false);
  assert.equal(store.revoke(minted.assetId), true);
  const afterRevoke = store.verify(minted.token);
  assert.equal(afterRevoke.ok, false);
  if (!afterRevoke.ok) assert.equal(afterRevoke.code, 'revoked');
  assert.equal(store.list().some((a) => a.assetId === minted.assetId), false, '列表默认不得包含已撤销资产');
  assert.equal(store.list({ includeRevoked: true }).some((a) => a.assetId === minted.assetId), true, '已撤销记录应保留在存储中（仅拒绝旧 token）');
  assert.equal(store.revoke('asset_missing'), false);
});

test('token store: same instance reuses assetId and rotates the old token; revoked instance creates a new asset', () => {
  const file = path.join(dataDir, `reuse-${Math.random().toString(36).slice(2)}.json`);
  const store = new BrowserExtTokenStore(file);
  const first = store.issueForInstance('instance-rotate');
  const second = store.issueForInstance('instance-rotate');
  assert.equal(second.assetId, first.assetId, '同一实例必须复用 assetId');
  assert.notEqual(second.token, first.token, '每次登录都应轮换 token');
  assert.equal(store.verify(first.token).ok, false, '旧 token 必须立即失效');
  assert.equal(store.verify(second.token).ok, true);
  assert.equal(store.list().length, 1, '同一实例只保留一条资产记录');

  assert.equal(store.revoke(first.assetId), true);
  const third = store.issueForInstance('instance-rotate');
  assert.notEqual(third.assetId, first.assetId, '已撤销实例再登录应新建资产');
  assert.equal(store.list().length, 1, '未撤销列表只应剩新资产');
  assert.equal(store.list({ includeRevoked: true }).length, 2, '撤销记录应保留（拒绝旧 token）');
});

test('relay: valid token connects, welcome carries assetId/label, command roundtrip, scope injected', async () => {
  const env = await startRelay();
  const minted = issue(env.relay);
  const ext = await connectFakeExtension(`${env.wsBase}?token=${minted.token}`, echoOk);
  assert.equal(ext.welcome.assetId, minted.assetId);
  assert.equal(ext.welcome.label, '扩展登录');
  const res = await env.relay.call('snapshot', { scope: 'model-forged' }, { scope: 'dm:conv-1' });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.assetId, minted.assetId);
    assert.deepEqual(res.result, { done: true });
  }
  assert.equal(ext.received.length, 1);
  assert.equal(ext.received[0]!.params.scope, 'dm:conv-1', '平台注入的作用域应覆盖模型传入值');
  const status = env.relay.status();
  assert.equal(status.assets.length, 1);
  assert.equal(status.assets[0]!.connected, true);
  assert.equal(status.assets[0]!.label, '扩展登录');
  assert.equal(status.assets[0]!.remoteAddress, '127.0.0.1');
  assert.equal(status.assets[0]!.origin, 'local');
  ext.close();
  await env.close();
});

test('relay: bad token rejected at upgrade; revoked asset rejected and kicks live connection', async () => {
  const env = await startRelay();
  await assert.rejects(
    connectFakeExtension(`${env.wsBase}?token=pbt_nope`, echoOk),
    /401|Unexpected/,
  );
  const minted = issue(env.relay);
  const ext = await connectFakeExtension(`${env.wsBase}?token=${minted.token}`, echoOk);
  assert.equal(env.relay.revokeAsset(minted.assetId), true);
  const closed = await ext.closed;
  assert.equal(closed.code, 4403);
  await assert.rejects(
    connectFakeExtension(`${env.wsBase}?token=${minted.token}`, echoOk),
    /403|Unexpected/,
  );
  const status = env.relay.status();
  assert.equal(status.assets.some((a) => a.assetId === minted.assetId), false, 'status 不得列出已撤销资产');
  await env.close();
});

test('relay: routing — multiple assets need explicit assetId; unknown asset errors human-readably', async () => {
  const env = await startRelay();
  const a = issue(env.relay);
  const b = issue(env.relay);
  const extA = await connectFakeExtension(`${env.wsBase}?token=${a.token}`, echoOk);
  const extB = await connectFakeExtension(`${env.wsBase}?token=${b.token}`, echoOk);

  const ambiguous = await env.relay.call('snapshot', {});
  assert.equal(ambiguous.ok, false);
  if (!ambiguous.ok) {
    assert.equal(ambiguous.code, 'multiple_assets');
    assert.match(ambiguous.message, new RegExp(a.assetId));
    assert.match(ambiguous.message, new RegExp(b.assetId));
    assert.match(ambiguous.message, /扩展登录/);
  }

  const routed = await env.relay.call('snapshot', {}, { assetId: b.assetId });
  assert.equal(routed.ok, true);
  assert.equal(extA.received.length, 0, '未指定时不应误发给 A');
  assert.equal(extB.received.length, 1);

  const unknown = await env.relay.call('snapshot', {}, { assetId: 'asset_missing' });
  assert.equal(unknown.ok, false);
  if (!unknown.ok) {
    assert.equal(unknown.code, 'asset_not_connected');
    assert.match(unknown.message, /当前已连接/);
  }
  extA.close();
  extB.close();
  await env.close();
});

test('relay: not-connected error is human-readable; extension error surfaces; timeout fires', async () => {
  const env = await startRelay();
  const none = await env.relay.call('snapshot', {});
  assert.equal(none.ok, false);
  if (!none.ok) {
    assert.equal(none.code, 'not_connected');
    assert.match(none.message, /扩展弹窗/);
  }
  const minted = issue(env.relay);
  const ext = await connectFakeExtension(`${env.wsBase}?token=${minted.token}`, (cmd, reply, replyError) => {
    if (cmd.tool === 'snapshot') replyError('stale_uid', 'uid e9 已失效，请重新取快照');
    // click 不回执，用于超时断言
  });
  const failed = await env.relay.call('snapshot', {});
  assert.equal(failed.ok, false);
  if (!failed.ok) {
    assert.equal(failed.code, 'stale_uid');
    assert.match(failed.message, /重新取快照/);
  }
  const timed = await env.relay.call('click', { uid: 'e1' }, { timeoutMs: 150 });
  assert.equal(timed.ok, false);
  if (!timed.ok) {
    assert.equal(timed.code, 'timeout');
    assert.match(timed.message, /重新取快照/);
  }
  ext.close();
  await env.close();
});

test('relay: a newer connection replaces the old one; disconnect fails pending commands', async () => {
  const env = await startRelay();
  const minted = issue(env.relay);
  const first = await connectFakeExtension(`${env.wsBase}?token=${minted.token}`, echoOk);
  const second = await connectFakeExtension(`${env.wsBase}?token=${minted.token}`, echoOk);
  const closedFirst = await first.closed;
  assert.equal(closedFirst.code, 4001);
  assert.equal(env.relay.status().assets[0]!.connected, true);

  const silent = await connectFakeExtension(`${env.wsBase}?token=${minted.token}`, (_cmd, _reply) => {});
  assert.equal((await second.closed).code, 4001);
  const pendingCall = env.relay.call('snapshot', {});
  silent.close();
  const settled = await pendingCall;
  assert.equal(settled.ok, false);
  if (!settled.ok) assert.equal(settled.code, 'disconnected');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(env.relay.status().assets[0]!.connected, false);
  silent.ws.terminate();
  await env.close();
});

test('relay r8: botLabel injected by platform options, model-supplied value overridden or stripped', async () => {
  const env = await startRelay();
  const minted = issue(env.relay);
  const ext = await connectFakeExtension(`${env.wsBase}?token=${minted.token}`, echoOk);
  const res = await env.relay.call(
    'navigate',
    { url: 'http://example.test/', botLabel: 'model-forged' },
    { scope: '106', botLabel: '平台维护' },
  );
  assert.equal(res.ok, true);
  assert.equal(ext.received[0]!.params.botLabel, '平台维护', '平台注入的 botLabel 应覆盖模型传入值');
  const res2 = await env.relay.call(
    'navigate',
    { url: 'http://example.test/', botLabel: 'model-forged' },
    { scope: '106' },
  );
  assert.equal(res2.ok, true);
  assert.equal(ext.received[1]!.params.botLabel, undefined, '无平台注入时模型自传的 botLabel 必须被剔除');
  ext.close();
  await env.close();
});
