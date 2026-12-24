/**
 * Feishu step 1, end to end: sending. Backoff and uuid reuse, permanent refusal, unknown results past the uuid window,
 * long replies in parts, a tool turn, switching the engine while busy. Feishu is a local fake.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { agent, answered, bot, feishu, host, of, order, queued, release, row, running, say, sleep, until, world } from './helpers/feishu-e2e.js';

test('send: retryable refusal and dropped connection back off, keep the uuid and hold later replies only briefly', async () => {
  const w = world();
  const h = await host(w);
  const b = await bot(h, w, 'native');
  feishu.script = ['busy', 'drop'];
  await say(h, b, 'v1');
  await until(() => feishu.raw.length === 1, 'first call');
  await say(h, b, 'v2');
  await until(async () => (await row(h, 'v2')).status === 'ready', 'v2 ready');
  await sleep(200);
  assert.deepEqual(order(), ['v1'], 'no retry before the backoff; v2 waits');
  await h.call('advance', { ms: 5_100 });
  await until(() => feishu.raw.length === 2, 'second call');
  await sleep(200);
  assert.deepEqual(order(), ['v1', 'v1']);
  await h.call('advance', { ms: 30_100 });
  await until(() => feishu.raw.length === 4, 'sent');
  await sleep(200);
  assert.deepEqual(order(), ['v1', 'v1', 'v1', 'v2']);
  assert.equal(new Set(of('v1').map((p) => p.uuid)).size, 1);
  assert.equal((await row(h, 'v1')).status, 'sent');
  await h.stop();
});

test('send: a permanent refusal fails at once and does not block the next reply', async () => {
  const w = world();
  const h = await host(w);
  const b = await bot(h, w, 'native');
  feishu.script = ['refuse'];
  await say(h, b, 'w1');
  await say(h, b, 'w2');
  await until(() => feishu.raw.length === 2, 'both');
  await sleep(200);
  assert.deepEqual(order(), ['w1', 'w2']);
  assert.equal((await row(h, 'w1')).status, 'failed');
  await h.stop();
});

test('send: an unclear result older than the uuid window is reported as unknown and never sent again', async () => {
  const w = world();
  let h = await host(w);
  const b = await bot(h, w, 'native');
  feishu.script = ['drop'];
  await say(h, b, 'x1');
  await until(async () => (await row(h, 'x1')).ambiguous === 1, 'unclear');
  await h.call('advance', { ms: 60 * 60_000 });
  await until(async () => (await row(h, 'x1')).status === 'unknown', 'unknown');
  await h.stop();
  h = await host(w);
  await sleep(500);
  assert.equal(feishu.raw.length, 1);
  await h.stop();
});

test('send: a long reply goes out in parts, each a reply to the original message; a retry keeps its uuid', async () => {
  const w = world();
  const h = await host(w);
  const b = await bot(h, w, 'native');
  await h.call('limits', { partChars: 7 });
  feishu.script = ['ok', 'busy'];
  await say(h, b, 'p1');
  await until(() => feishu.raw.length === 2, 'two calls');
  await sleep(200);
  await h.call('advance', { ms: 5_100 });
  await until(async () => (await row(h, 'p1')).status === 'sent', 'sent');
  await sleep(200);
  assert.equal(feishu.raw.length, 4);
  assert.ok(feishu.raw.every((p) => p.replyTo === 'om_p1' && p.chatId === 'oc_1'));
  assert.equal(feishu.raw[1]!.uuid, feishu.raw[2]!.uuid, 'the retried part');
  assert.equal(new Set(feishu.raw.map((p) => p.uuid)).size, 3);
  assert.equal(feishu.raw.filter((_, i) => i !== 1).map((p) => p.markdown).join(''), '答 MSG-p1');
  await h.stop();
});

test('acp: a turn with a tool call sends only the last text segment', async () => {
  const w = world();
  const h = await host(w);
  const b = await bot(h, w, 'acp');
  await say(h, b, 'u1', 'THINK_AND_TOOL');
  await until(() => feishu.raw.length > 0, 'reply');
  await sleep(300);
  answered('u1');
  await h.stop();
});

test('native: switching the engine while busy keeps each reply with its own message', async () => {
  const w = world();
  const h = await host(w);
  await agent(h, w);
  const b = await bot(h, w, 'native');
  await say(h, b, 'm1', 'HOLD');
  await running(h, 'm1', 'native', b);
  await say(h, b, 'm2');
  await queued(h, 'm2');
  assert.equal((await h.call('api', { method: 'PATCH', url: `/api/bots/${b}`, body: { acpAgentId: 'fake' } })).status, 200);
  release();
  await until(() => feishu.raw.length >= 2, 'native two');
  await say(h, b, 'm3');
  await until(() => feishu.raw.length >= 3, 'acp one');
  await sleep(400);
  assert.deepEqual(order(), ['m1', 'm2', 'm3']);
  answered('m1', ['m2']);
  answered('m2', ['m1']);
  answered('m3', ['m1', 'm2']);
  assert.deepEqual([(await row(h, 'm1')).engine, (await row(h, 'm2')).engine, (await row(h, 'm3')).engine], ['native', 'native', 'acp']);
  assert.match(of('m3')[0]!.markdown, /echo=/);
  await h.stop();
});
