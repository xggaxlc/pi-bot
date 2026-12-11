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

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

type Command = { kind: string; id: string; tool: string; params: Record<string, unknown> };

interface FakeExtension {
  ws: WebSocket;
  received: Command[];
  welcome: { kind: string; botId: string };
  closed: Promise<{ code: number; reason: string }>;
  close: () => void;
}

function connectFakeExtension(
  url: string,
  onCommand: (cmd: Command, reply: (result: unknown) => void) => void,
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
      const msg = JSON.parse(String(raw)) as Command & { botId?: string };
      if (msg.kind === 'welcome') {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({
            ws,
            received,
            welcome: { kind: msg.kind, botId: msg.botId ?? '' },
            closed,
            close: () => ws.close(),
          });
        }
        return;
      }
      if (msg.kind === 'command') {
        received.push(msg);
        onCommand(msg, (result) =>
          ws.send(JSON.stringify({ kind: 'result', id: msg.id, ok: true, result })),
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

async function startRelay(botId = 'bot-a') {
  const tokensFile = path.join(dataDir, `tokens-${Math.random().toString(36).slice(2)}.json`);
  const relay = new BrowserExtRelay({ tokensFile });
  const server = http.createServer();
  const detach = relay.attach(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  const minted = relay.mintToken(botId);
  const wsBase = `ws://127.0.0.1:${port}/api/ext/ws`;
  const close = async () => {
    await detach();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return { relay, server, port, wsBase, token: minted.token, botId, tokensFile, close };
}

test('token store: mint/verify roundtrip, disk holds only hash, wrong/expired/mismatched rejected', () => {
  const store = new BrowserExtTokenStore(path.join(dataDir, 'store-test.json'));
  const minted = store.mint('bot-x', 60_000);
  assert.ok(minted.token.startsWith('pbt_'));
  const onDisk = fs.readFileSync(path.join(dataDir, 'store-test.json'), 'utf8');
  assert.equal(onDisk.includes(minted.token), false, '明文 token 不得落盘');
  assert.equal(store.verify(minted.token).ok, true);
  assert.equal(store.verify(minted.token, 'bot-x').ok, true);
  assert.deepEqual(store.verify('pbt_wrong'), { ok: false, code: 'bad_token', message: '配对 token 无效' });
  const mismatch = store.verify(minted.token, 'bot-y');
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.code, 'bot_mismatch');
  const expired = store.mint('bot-x', -1000);
  const expiredVerdict = store.verify(expired.token);
  assert.equal(expiredVerdict.ok, false);
  if (!expiredVerdict.ok) assert.equal(expiredVerdict.code, 'expired');
});

test('relay: valid token connects, welcome carries botId, command roundtrip works', async () => {
  const env = await startRelay();
  try {
    const ext = await connectFakeExtension(
      `${env.wsBase}?token=${env.token}&botId=${env.botId}`,
      (cmd, reply) => reply({ url: 'http://example.test/', gotTool: cmd.tool, gotParams: cmd.params }),
    );
    assert.equal(ext.welcome.botId, 'bot-a');
    assert.equal(env.relay.status('bot-a').connected, true);

    const res = await env.relay.call('bot-a', 'snapshot', { tabId: 7 });
    assert.equal(res.ok, true);
    if (res.ok) {
      const result = res.result as { gotTool: string; gotParams: { tabId: number } };
      assert.equal(result.gotTool, 'snapshot');
      assert.equal(result.gotParams.tabId, 7);
    }
    assert.equal(ext.received.length, 1);
    ext.close();
  } finally {
    await env.close();
  }
});

test('relay: bad token and bot mismatch are rejected at upgrade', async () => {
  const env = await startRelay();
  try {
    const attempt = (qs: string) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(`${env.wsBase}?${qs}`);
        ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.once('error', () => resolve(-1));
        ws.once('open', () => {
          ws.close();
          resolve(200);
        });
      });
    assert.equal(await attempt('token=pbt_nope&botId=bot-a'), 401);
    assert.equal(await attempt(`token=${env.token}&botId=bot-other`), 403);
    assert.equal(env.relay.status('bot-a').connected, false);
  } finally {
    await env.close();
  }
});

test('relay: not-connected error is human-readable; extension error surfaces; timeout fires', async () => {
  const env = await startRelay();
  try {
    const notConn = await env.relay.call('bot-a', 'snapshot');
    assert.equal(notConn.ok, false);
    if (!notConn.ok) {
      assert.equal(notConn.code, 'not_connected');
      assert.match(notConn.message, /浏览器扩展未连接/);
      assert.match(notConn.message, /扩展弹窗里连接/);
    }

    const ext = await connectFakeExtension(`${env.wsBase}?token=${env.token}&botId=bot-a`, (cmd, reply) => {
      if (cmd.tool === 'click') {
        ext.ws.send(JSON.stringify({ kind: 'result', id: cmd.id, ok: false, error: { code: 'stale_uid', message: 'uid 已失效' } }));
      }
      // snapshot 不回，故意触发超时
      void reply;
    });

    const failed = await env.relay.call('bot-a', 'click', { uid: 'e1' });
    assert.equal(failed.ok, false);
    if (!failed.ok) {
      assert.equal(failed.code, 'stale_uid');
      assert.equal(failed.message, 'uid 已失效');
    }

    const timed = await env.relay.call('bot-a', 'snapshot', {}, { timeoutMs: 150 });
    assert.equal(timed.ok, false);
    if (!timed.ok) {
      assert.equal(timed.code, 'timeout');
      assert.match(timed.message, /重新取快照/);
    }
    ext.close();
  } finally {
    await env.close();
  }
});

test('relay: a newer connection replaces the old one; disconnect fails pending commands', async () => {
  const env = await startRelay();
  try {
    const first = await connectFakeExtension(`${env.wsBase}?token=${env.token}&botId=bot-a`, (_cmd, reply) =>
      reply({ from: 'first' }),
    );
    const second = await connectFakeExtension(`${env.wsBase}?token=${env.token}&botId=bot-a`, (cmd, reply) => {
      // navigate 故意不回，等断开时由 pending 失败路径收尾
      if (cmd.tool === 'read') reply({ from: 'second', tool: cmd.tool });
    });
    const replaced = await first.closed;
    assert.equal(replaced.code, 4001);

    const res = await env.relay.call('bot-a', 'read', {});
    assert.equal(res.ok, true);
    if (res.ok) assert.equal((res.result as { from: string }).from, 'second');
    assert.equal(second.received.length, 1);

    // 不回的命令在连接断开时应立刻失败，而不是等到超时
    const pending = env.relay.call('bot-a', 'navigate', { url: 'http://example.test/' }, { timeoutMs: 10_000 });
    // 给命令一点时间发出去再断开
    await new Promise((r) => setTimeout(r, 30));
    second.close();
    const settled = await pending;
    assert.equal(settled.ok, false);
    if (!settled.ok) assert.equal(settled.code, 'disconnected');
    await second.closed;
    assert.equal(env.relay.status('bot-a').connected, false);
  } finally {
    await env.close();
  }
});
