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

test('acp: a message still queued when the bot leaves ACP is answered by the native engine', async () => {
  for (const restart of [false, true]) {
    const w = world();
    let h = await host(w);
    await agent(h, w);
    const b = await bot(h, w, 'acp');
    await say(h, b, 'n1', `DELAY_MS:${restart ? 8000 : 2500}`);
    await running(h, 'n1', 'acp', b);
    await say(h, b, 'n2');
    await queued(h, 'n2');
    const patch = { acpAgentId: null, model: { provider: 'fake', modelId: 'fake-1' } };
    assert.equal((await h.call('api', { method: 'PATCH', url: `/api/bots/${b}`, body: patch })).status, 200);
    if (restart) {
      await h.kill();
      h = await host(w);
    }
    await until(() => of('n2').length > 0, 'n2');
    await sleep(400);
    assert.equal(of('n2')[0]!.markdown, '答 MSG-n2');
    assert.deepEqual([of('n1').length, of('n2').length], [1, 1]);
    assert.equal((await row(h, 'n2')).engine, 'native');
    await h.stop();
  }
});

test('names: a lookup that never answers holds a message for a moment only, and the name stays empty', async () => {
  const w = world();
  const h = await host(w, { HANG_NAMES: '1' });
  const b = await bot(h, w, 'native');
  await h.call('limits', { memberNameMs: 100 });
  await say(h, b, 'h1');
  await until(() => of('h1').length === 1, 'h1');
  answered('h1');
  assert.equal((await row(h, 'h1')).sender_name, '');
  await h.stop();
});

test('send: a call that never answers counts as an unknown result and is retried with its uuid', async () => {
  const w = world();
  const h = await host(w);
  const b = await bot(h, w, 'native');
  await h.call('limits', { sendMs: 200 });
  feishu.script = ['hang'];
  await say(h, b, 'i1');
  await until(async () => (await row(h, 'i1')).ambiguous === 1, 'unclear');
  await h.call('advance', { ms: 5_100 });
  await until(async () => (await row(h, 'i1')).status === 'sent', 'sent');
  assert.equal(feishu.raw.length, 2);
  assert.equal(feishu.raw[0]!.uuid, feishu.raw[1]!.uuid);
  await h.stop();
});

test('stop: a hanging call does not hold the shutdown; the reply goes out after the restart', async () => {
  const w = world();
  let h = await host(w);
  const b = await bot(h, w, 'native');
  await h.call('limits', { stopMs: 200 });
  feishu.script = ['hang'];
  await say(h, b, 'j1');
  await until(() => feishu.raw.length === 1, 'hanging call');
  const stopped = await Promise.race([h.stop().then(() => true), sleep(12_000).then(() => false)]);
  assert.equal(stopped, true);
  h = await host(w);
  await until(async () => (await row(h, 'j1')).status === 'sent', 'sent');
  assert.equal(feishu.raw[0]!.uuid, feishu.raw[1]!.uuid);
  await h.stop();
});

test('send: a final refusal asks once whether the group still exists; only a disbanded one is suspended', async () => {
  for (const [info, want] of [
    [{ external: false, chatStatus: 'dissolved' }, 'suspended'],
    ['error', 'active'],
    [{ external: false, chatStatus: 'normal' }, 'active'],
  ] as const) {
    const w = world();
    const h = await host(w);
    const b = await bot(h, w, 'native');
    await say(h, b, 'l0');
    await until(() => of('l0').length === 1, 'l0');
    const before = await h.call('lookups');
    await h.call('chat', { chatId: 'oc_1', info });
    feishu.script = ['refuse'];
    await say(h, b, 'l1');
    await until(async () => (await row(h, 'l1')).status === 'failed', 'failed');
    await sleep(300);
    const binding = await h.call('binding', { botId: b });
    assert.equal(binding.status, want, JSON.stringify(info));
    assert.equal(binding.last_error, want === 'suspended' ? '绑定的群已解散。可以在这里换一个群。' : '');
    assert.equal((await h.call('lookups')) - before, 2, 'one name, one group');
    await h.stop();
  }
});
