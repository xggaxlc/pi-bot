/**
 * Feishu step 1, end to end (split from feishu-send.test.ts): hanging lookups/sends/stops and disbanded group checks.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { answered, bot, feishu, host, of, row, say, sleep, until, world } from './helpers/feishu-e2e.js';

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
