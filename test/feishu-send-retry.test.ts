/**
 * Feishu step 1, end to end (split from feishu-send.test.ts): backoff, refusal, unknown result and multipart replies.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { bot, feishu, host, of, order, row, say, sleep, until, world } from './helpers/feishu-e2e.js';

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
