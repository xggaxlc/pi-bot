/**
 * Feishu step 1, end to end (split from feishu-send.test.ts): tool turn output and engine switching.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { agent, answered, bot, feishu, host, of, order, queued, release, row, running, say, sleep, until, world } from './helpers/feishu-e2e.js';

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
