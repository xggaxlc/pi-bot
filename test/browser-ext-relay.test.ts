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

const { BrowserExtRelay, browserExtActBudget, BROWSER_EXT_ACT_TIMEOUT_CAP_MS } = await import(
  '../src/runtime/browser-ext-relay.js',
);
const { BrowserExtTokenStore } = await import('../src/runtime/browser-ext-tokens.js');
const {
  browserExtConnectionOrigin,
  matchBrowserExtRemoteMachine,
  normalizeBrowserExtPeerAddress,
} = await import('../src/domain/browser-ext-origin.js');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

type Command = {
  kind: string;
  id: string;
  tool: string;
  params: Record<string, unknown>;
  /** #844：回执期限随命令下发（平台时钟毫秒）。 */
  sentAt?: number;
  deadlineAt?: number;
};

interface FakeExtension {
  ws: WebSocket;
  received: Command[];
  welcome: { kind: string; assetId: string; label: string };
  closed: Promise<{ code: number; reason: string }>;
  close: () => void;
}

function connectFakeExtension(
  url: string,
  token: string,
  onCommand: (cmd: Command, reply: (result: unknown) => void, replyError: (code: string, message: string) => void) => void,
): Promise<FakeExtension> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, [`pibot.token.${token}`]);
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

/** 不提供子协议、只带查询参数等负对照：期望握手被拒并返回状态码。 */
function expectUpgradeRejected(url: string, protocols?: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('expected upgrade rejection, but connection hung'));
    }, 5000);
    ws.once('open', () => {
      clearTimeout(timer);
      ws.close();
      reject(new Error('expected upgrade rejection, but connection opened'));
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      resolve(String(err.message));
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
  assert.equal(minted.label, '浏览器');
  const verdict = store.verify(minted.token);
  assert.deepEqual(verdict, { ok: true, assetId: minted.assetId, label: '浏览器' });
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

test('token store r16: active cap 20 evicts oldest lastSeenAt; latest stays valid', () => {
  const file = path.join(dataDir, `cap-${Math.random().toString(36).slice(2)}.json`);
  let now = 1_000_000;
  const store = new BrowserExtTokenStore(file, () => now);
  const issued: Array<{ token: string; assetId: string }> = [];
  for (let i = 0; i < 20; i += 1) {
    issued.push(store.issueForInstance(`instance-cap-${i}`));
    now += 1000;
  }
  assert.equal(store.list().length, 20);
  // 第 5 条模拟「最近连接过」，淘汰必须落在最久未连接的第 0 条，而不是创建最早的任意一条。
  assert.equal(store.verify(issued[5]!.token).ok, true);
  const extra = store.issueForInstance('instance-cap-20');
  assert.equal(store.list().length, 20, '活跃资产不得超过 20 条');
  assert.deepEqual(extra.evicted, [issued[0]!.assetId], '应淘汰 lastSeenAt 最旧的一条');
  const evicted = store.verify(issued[0]!.token);
  assert.equal(evicted.ok, false);
  if (!evicted.ok) assert.equal(evicted.code, 'bad_token', '被淘汰资产的 token 必须立即失效');
  assert.equal(store.verify(issued[5]!.token).ok, true, '最近连接过的资产不能被误淘汰');
  assert.equal(store.verify(extra.token).ok, true, '最新登录的资产必须有效');
  assert.equal(store.list({ includeRevoked: true }).length, 20);
  const disk = JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number; assets: unknown[] };
  assert.equal(disk.version, 2);
  assert.equal(disk.assets.length, 20);
  assert.equal(fs.readFileSync(file, 'utf8').includes(extra.token), false, '磁盘仍只存哈希');
});

test('token store r16: revoked records pruned after 7 days; old token then bad_token (no resurrection)', () => {
  const file = path.join(dataDir, `prune-${Math.random().toString(36).slice(2)}.json`);
  let now = 5_000_000;
  const store = new BrowserExtTokenStore(file, () => now);
  const minted = store.issueForInstance('instance-prune');
  assert.equal(store.revoke(minted.assetId), true);

  now += 6 * 24 * 60 * 60 * 1000;
  const still = store.verify(minted.token);
  assert.equal(still.ok, false);
  if (!still.ok) assert.equal(still.code, 'revoked', '保留期内仍按 revoked 拒绝');
  assert.equal(store.list({ includeRevoked: true }).length, 1, '7 天内撤销记录必须保留');

  now += 24 * 60 * 60 * 1000 + 1;
  const pruned = store.verify(minted.token);
  assert.equal(pruned.ok, false);
  if (!pruned.ok) assert.equal(pruned.code, 'bad_token', '记录删除后旧 token 只能是 bad_token，不能复活');
  assert.equal(store.list({ includeRevoked: true }).length, 0, '满 7 天后撤销记录应被剪枝');
  const disk = JSON.parse(fs.readFileSync(file, 'utf8')) as { assets: unknown[] };
  assert.equal(disk.assets.length, 0);
});

test('relay: valid token connects, welcome carries assetId/label, command roundtrip, scope injected', async () => {
  const env = await startRelay();
  const minted = issue(env.relay);
  const ext = await connectFakeExtension(env.wsBase, minted.token, echoOk);
  assert.equal(ext.ws.protocol, `pibot.token.${minted.token}`, '服务端必须回显令牌子协议');
  assert.equal(ext.welcome.assetId, minted.assetId);
  assert.equal(ext.welcome.label, '浏览器');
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
  assert.equal(status.assets[0]!.label, '浏览器');
  assert.equal(status.assets[0]!.remoteAddress, '127.0.0.1');
  assert.equal(status.assets[0]!.origin, 'local');
  ext.close();
  await env.close();
});

test('relay r16: token in query string is rejected; only Sec-WebSocket-Protocol is accepted', async () => {
  const env = await startRelay();
  const minted = issue(env.relay);
  // 负对照：令牌再有效，只要放在查询参数里（且没有子协议）就必须 401。
  const legacy = await expectUpgradeRejected(`${env.wsBase}?token=${encodeURIComponent(minted.token)}`);
  assert.match(legacy, /401/);
  // 查询参数 + 合法子协议：子协议为准（查询参数被忽略），能连上。
  const ext = await connectFakeExtension(`${env.wsBase}?token=ignored`, minted.token, echoOk);
  assert.equal(ext.welcome.assetId, minted.assetId);
  ext.close();
  await env.close();
});

test('relay: bad token rejected at upgrade; revoked asset rejected and kicks live connection', async () => {
  const env = await startRelay();
  await assert.rejects(
    connectFakeExtension(env.wsBase, 'pbt_nope', echoOk),
    /401|Unexpected/,
  );
  const minted = issue(env.relay);
  const ext = await connectFakeExtension(env.wsBase, minted.token, echoOk);
  assert.equal(env.relay.revokeAsset(minted.assetId), true);
  const closed = await ext.closed;
  assert.equal(closed.code, 4403);
  await assert.rejects(
    connectFakeExtension(env.wsBase, minted.token, echoOk),
    /403|Unexpected/,
  );
  const status = env.relay.status();
  assert.equal(status.assets.some((a) => a.assetId === minted.assetId), false, 'status 不得列出已撤销资产');
  await env.close();
});

test('relay: routing — multiple assets need an explicit browser name; unknown name errors human-readably', async () => {
  const env = await startRelay();
  const a = issue(env.relay);
  const b = issue(env.relay);
  const extA = await connectFakeExtension(env.wsBase, a.token, echoOk);
  const extB = await connectFakeExtension(env.wsBase, b.token, echoOk);

  const ambiguous = await env.relay.call('snapshot', {});
  assert.equal(ambiguous.ok, false);
  if (!ambiguous.ok) {
    assert.equal(ambiguous.code, 'multiple_assets');
    assert.match(ambiguous.message, /「浏览器」（已连接）/);
    assert.match(ambiguous.message, /「浏览器 2」（已连接）/);
    assert.equal(ambiguous.message.includes(a.assetId), false, '提示不得出现 assetId');
    assert.equal(ambiguous.message.includes(b.assetId), false, '提示不得出现 assetId');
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
    assert.match(unknown.message, /「浏览器」/);
  }
  extA.close();
  extB.close();
  await env.close();
});

test('relay r17: name routing is case/space insensitive, unique match wins, miss lists names, rename applies live', async () => {
  const env = await startRelay();
  const a = env.relay.issueBrowserLoginToken('inst-name-a', '办公室 Mac 的 Chrome');
  const b = env.relay.issueBrowserLoginToken('inst-name-b', '家用 Windows 的 Edge');
  const extA = await connectFakeExtension(env.wsBase, a.token, echoOk);
  const extB = await connectFakeExtension(env.wsBase, b.token, echoOk);

  try {
    const byName = await env.relay.call('snapshot', {}, { assetId: '  办公室 mac 的 CHROME ' });
    assert.equal(byName.ok, true);
    if (byName.ok) assert.equal(byName.label, '办公室 Mac 的 Chrome');
    assert.equal(extA.received.length, 1, '名称应路由到 A');
    assert.equal(extB.received.length, 0, '不应误发给 B');

    const miss = await env.relay.call('snapshot', {}, { assetId: '不存在的浏览器' });
    assert.equal(miss.ok, false);
    if (!miss.ok) {
      assert.equal(miss.code, 'asset_not_connected');
      assert.match(miss.message, /办公室 Mac 的 Chrome/);
      assert.match(miss.message, /家用 Windows 的 Edge/);
      assert.equal(miss.message.includes(a.assetId), false, '未命中提示不得出现 assetId');
    }

    const idStillWorks = await env.relay.call('snapshot', {}, { assetId: b.assetId });
    assert.equal(idStillWorks.ok, true, 'assetId 仍兼容');
    assert.equal(extB.received.length, 1);

    assert.equal(env.relay.renameAsset(a.assetId, '改名后的 Chrome').ok, true);
    const renamed = await env.relay.call('snapshot', {}, { assetId: '改名后的 Chrome' });
    assert.equal(renamed.ok, true);
    if (renamed.ok) assert.equal(renamed.label, '改名后的 Chrome', '在线连接应同步新名字');
    const oldName = await env.relay.call('snapshot', {}, { assetId: '办公室 Mac 的 Chrome' });
    assert.equal(oldName.ok, false, '旧名字不再命中');
    assert.equal(extA.received.length, 2);
  } finally {
    extA.close();
    extB.close();
    await env.close();
  }
});

test('relay r17: duplicate connected names are an explicit error listing candidates', async () => {
  const env = await startRelay();
  const a = env.relay.issueBrowserLoginToken('inst-dup-a', '第一个');
  const b = env.relay.issueBrowserLoginToken('inst-dup-b', '第二个');
  // API 会自动加序号；这里直接改存档模拟历史数据里的同名资产。
  const data = JSON.parse(fs.readFileSync(env.tokensFile, 'utf8')) as { assets: Array<{ label: string }> };
  for (const asset of data.assets) asset.label = '同名浏览器';
  fs.writeFileSync(env.tokensFile, JSON.stringify(data), 'utf8');
  const extA = await connectFakeExtension(env.wsBase, a.token, echoOk);
  const extB = await connectFakeExtension(env.wsBase, b.token, echoOk);

  try {
    const dup = await env.relay.call('snapshot', {}, { assetId: '同名浏览器' });
    assert.equal(dup.ok, false);
    if (!dup.ok) {
      assert.equal(dup.code, 'multiple_assets');
      assert.match(dup.message, /同名/);
      assert.match(dup.message, /同名浏览器/);
      assert.equal(dup.message.includes(a.assetId), false);
      assert.equal(dup.message.includes(b.assetId), false);
    }
  } finally {
    extA.close();
    extB.close();
    await env.close();
  }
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
  const ext = await connectFakeExtension(env.wsBase, minted.token, (cmd, reply, replyError) => {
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
  const first = await connectFakeExtension(env.wsBase, minted.token, echoOk);
  const second = await connectFakeExtension(env.wsBase, minted.token, echoOk);
  const closedFirst = await first.closed;
  assert.equal(closedFirst.code, 4001);
  assert.equal(env.relay.status().assets[0]!.connected, true);

  const silent = await connectFakeExtension(env.wsBase, minted.token, (_cmd, _reply) => {});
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
  const ext = await connectFakeExtension(env.wsBase, minted.token, echoOk);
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

test('relay: hello 帧把扩展版本记进 status；老扩展不发 hello 不报错、版本留空', async () => {
  const env = await startRelay();
  const minted = issue(env.relay);
  const ext = await connectFakeExtension(env.wsBase, minted.token, echoOk);

  // 老版本扩展：连上但不发 hello —— 版本为空，命令照常能跑（不许因为没上报就报错/断连）。
  assert.equal(env.relay.status().assets[0]!.version, undefined, '没上报前版本必须为空');
  assert.equal(env.relay.assetVersion(minted.assetId), undefined);
  assert.equal(env.relay.assetVersion('asset_nonexistent'), undefined);
  assert.equal((await env.relay.call('snapshot', {})).ok, true);

  // hello 与后续命令走同一条 socket、服务端按序处理：命令回来时版本一定已记上。
  ext.ws.send(JSON.stringify({ kind: 'hello', version: '0.2.0' }));
  assert.equal((await env.relay.call('snapshot', {})).ok, true);
  assert.equal(env.relay.status().assets[0]!.version, '0.2.0');
  assert.equal(env.relay.assetVersion(minted.assetId), '0.2.0');

  // 同连接再次 hello 更新版本：assetVersion 实时反映新值，不缓存旧值。
  ext.ws.send(JSON.stringify({ kind: 'hello', version: '0.3.0' }));
  assert.equal((await env.relay.call('snapshot', {})).ok, true);
  assert.equal(env.relay.assetVersion(minted.assetId), '0.3.0');

  // 不带 version 的 hello、以及未来才有的未知 kind：都不许当未知命令报错，也不许断连。
  ext.ws.send(JSON.stringify({ kind: 'hello' }));
  ext.ws.send(JSON.stringify({ kind: 'some-future-frame', foo: 1 }));
  assert.equal((await env.relay.call('snapshot', {})).ok, true);
  const status = env.relay.status().assets[0]!;
  assert.equal(status.connected, true, '未知帧不得打断连接');
  assert.equal(status.version, undefined, '不带 version 的 hello 应把版本清回空');
  assert.equal(env.relay.assetVersion(minted.assetId), undefined);

  // 断连后 assetVersion 必须回到 undefined。
  ext.ws.send(JSON.stringify({ kind: 'hello', version: '0.2.0' }));
  assert.equal((await env.relay.call('snapshot', {})).ok, true);
  assert.equal(env.relay.assetVersion(minted.assetId), '0.2.0');
  ext.close();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(env.relay.assetVersion(minted.assetId), undefined);
  await env.close();
});

// ---------------------------------------------------------------- #832：browser_act 的回执预算按步骤等待核算

test('relay r20: browser_act 预算按 steps 里的等待时长核算（单步 30s wait 不再先被中继判超时）', () => {
  // 单步 wait 30s：固定 20s + 8s/步 = 28s 装不下，按需求算至少 28s + 30s = 58s。
  const single = browserExtActBudget([{ action: 'wait', condition: 'load', timeoutMs: 30_000 }]);
  assert.equal(single.ok, true);
  assert.equal(single.waitMs, 30_000);
  assert.ok(single.budgetMs >= 58_000, `预算 ${single.budgetMs}ms 必须覆盖 30s 的等待本身`);

  // 没给 timeoutMs 的 wait 按扩展侧默认 5s 计；非 wait 步骤不计等待。
  const defaults = browserExtActBudget([
    { action: 'click', uid: 'e1' },
    { action: 'wait', condition: 'networkIdle' },
  ]);
  assert.equal(defaults.waitMs, 5_000);
  // 5s 的默认等待落在这一步自己的 8s 开销里，不再重复叠加（旧公式给 41s；见下面 20 步的用例）。
  assert.equal(defaults.budgetMs, 20_000 + 2 * 8_000);

  // 超上限：指出第一个装不下的步骤（不是笼统报「太大」）。
  const tooLong = browserExtActBudget(
    Array.from({ length: 20 }, () => ({ action: 'wait', condition: 'load', timeoutMs: 30_000 })),
  );
  assert.equal(tooLong.ok, false);
  assert.ok(tooLong.overflowStep != null && tooLong.overflowStep >= 1 && tooLong.overflowStep <= 20);
  assert.ok(tooLong.totalMs > BROWSER_EXT_ACT_TIMEOUT_CAP_MS);
});

test('relay r20: 含 30s wait 的 browser_act 真的下发时带足预算（负对照：固定预算只有 28s）', async () => {
  const env = await startRelay();
  const ext = await connectFakeExtension(env.wsBase, issue(env.relay).token, echoOk);
  try {
    const res = await env.relay.call(
      'act',
      { steps: [{ action: 'wait', condition: 'load', timeoutMs: 30_000 }] },
      // 平台工具层给的是固定 20s + 8s/步 = 28s：中继必须按步骤等待把它抬到 58s。
      { timeoutMs: 28_000 },
    );
    assert.equal(res.ok, true);
    const frame = ext.received[0]!;
    assert.equal(frame.tool, 'act');
    const budget = (frame.deadlineAt as number) - (frame.sentAt as number);
    assert.ok(budget >= 58_000, `实际下发预算 ${budget}ms，必须覆盖 30s 等待；固定 28s 预算会先失去回执`);
  } finally {
    ext.close();
    await env.close();
  }
});

test('relay r20: 等待预算超过单批上限时提前拒绝，并点名哪一步装不下（不下发、不执行）', async () => {
  const env = await startRelay();
  const ext = await connectFakeExtension(env.wsBase, issue(env.relay).token, echoOk);
  try {
    const steps = Array.from({ length: 20 }, () => ({ action: 'wait', condition: 'load', timeoutMs: 30_000 }));
    const res = await env.relay.call('act', { steps }, { timeoutMs: 28_000 });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, 'act_too_long');
      assert.match(res.message, /超过单次调用上限/);
      assert.match(res.message, /第 \d+ 步之后就装不下了/);
      assert.match(res.message, /拆成多次 browser_act/);
    }
    assert.equal(ext.received.length, 0, '超预算的批次不许下发');
  } finally {
    ext.close();
    await env.close();
  }
});

test('relay r20: 命令帧带 sentAt/deadlineAt（老扩展不认识就忽略；新扩展据此作废排队过期的命令）', async () => {
  const env = await startRelay();
  const ext = await connectFakeExtension(env.wsBase, issue(env.relay).token, echoOk);
  try {
    const res = await env.relay.call('snapshot', {});
    assert.equal(res.ok, true);
    const frame = ext.received[0]!;
    assert.equal(typeof frame.sentAt, 'number');
    assert.equal(typeof frame.deadlineAt, 'number');
    assert.ok((frame.deadlineAt as number) > (frame.sentAt as number));
  } finally {
    ext.close();
    await env.close();
  }
});

// ---------------------------------------------------------------- P2：20 步夹一个 wait 不再被误拒

// 归因（P2）：旧公式 `20s + 8s×步数 + 等待合计`：20 步就已经 180s 用满上限，再夹一个 5s 的默认 wait
// 整批直接被 act_too_long 拒（这些批次以前是会下发的）。改法：wait ≤ 8s 的等待落在该步自己的 8s 开销里，
// 不重复叠加；> 8s 的大等待仍整额计入（#832：单步 30s wait 仍要 ≥ 58s）。
test('relay r26: 20 步（含一个 5s 默认 wait）不再被 act_too_long 误拒，大等待仍整额计入', () => {
  const steps = [
    ...Array.from({ length: 19 }, (_, index) => ({ action: 'click', uid: `e${index + 1}` })),
    { action: 'wait', condition: 'networkIdle' }, // 没给 timeoutMs → 扩展侧默认 5s
  ];
  const budget = browserExtActBudget(steps);
  assert.equal(budget.ok, true, `20 步含 5s wait 必须能下发（旧公式算出 ${20_000 + 20 * 8_000 + 5_000}ms > 上限）`);
  assert.equal(budget.overflowStep, null);
  assert.equal(budget.waitMs, 5_000, '等待总额仍如实统计（回执文案要用）');
  assert.equal(budget.budgetMs, BROWSER_EXT_ACT_TIMEOUT_CAP_MS, '刚好顶到上限：20s + 20×8s');
  assert.equal(budget.totalMs, 180_000);

  // 负对照 1：大等待仍整额计入 —— 20 步里塞一个 30s wait 还是装不下（要拆批），并点名第 20 步。
  const withBigWait = browserExtActBudget([
    ...Array.from({ length: 19 }, () => ({ action: 'click', uid: 'e1' })),
    { action: 'wait', condition: 'load', timeoutMs: 30_000 },
  ]);
  assert.equal(withBigWait.ok, false);
  assert.equal(withBigWait.overflowStep, 20);
  assert.equal(withBigWait.totalMs, 20_000 + 19 * 8_000 + 8_000 + 30_000);

  // 负对照 2：单步 30s wait 的预算没被顺手改小（#832 的原始口径）。
  const single = browserExtActBudget([{ action: 'wait', condition: 'load', timeoutMs: 30_000 }]);
  assert.equal(single.budgetMs, 58_000);
});

test('relay r26: 20 步含 5s wait 的批次真的能下发（不报 act_too_long）', async () => {
  const env = await startRelay();
  const ext = await connectFakeExtension(env.wsBase, issue(env.relay).token, echoOk);
  try {
    const steps = [
      ...Array.from({ length: 19 }, (_, index) => ({ action: 'click', uid: `e${index + 1}` })),
      { action: 'wait', condition: 'networkIdle' },
    ];
    const res = await env.relay.call('act', { steps }, { timeoutMs: 28_000 });
    assert.equal(res.ok, true, res.ok ? '' : res.message);
    assert.equal(ext.received.length, 1, '批次必须真的下发');
    const frame = ext.received[0]!;
    const sentBudget = (frame.deadlineAt as number) - (frame.sentAt as number);
    assert.equal(sentBudget, 180_000, `下发的回执预算应抬到上限 180s，实际 ${sentBudget}ms`);
  } finally {
    ext.close();
    await env.close();
  }
});
