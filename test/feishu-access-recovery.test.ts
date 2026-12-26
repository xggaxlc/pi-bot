/**
 * Member access recovery, end to end: a `chatInfo` blip is retried inside one check, a lasting outage answers the
 * member with fixed words without calling the model, a switch turned off during a retry drops the message, and a
 * member message kept across a restart runs exactly once when the transport attaches late.
 * Feishu and the model are local fakes.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { FEISHU_WORDS } from '../kernel-plugins/feishu/server/reply.js';
import {
  answered, bot, feishu, host, model, of, placed, row, say, sleep, until, world,
  type Host, type World,
} from './helpers/feishu-e2e.js';

async function setAccess(h: Host, botId: string, mode: 'owner' | 'everyone'): Promise<void> {
  const res = await h.call('api', { method: 'PUT', url: `/api/p/feishu/bots/${botId}/access`, body: { mode } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
}

test('a member message survives one chatInfo blip: the check retries inside the same pass and the reply is normal', async () => {
  const w = world();
  const h = await host(w);
  const b = await bot(h, w, 'native');
  await setAccess(h, b, 'everyone');
  await h.call('limits', { groupCheckRetryMs: [10, 10] });
  await h.call('chat', { chatId: 'oc_1', info: 'error-once' });
  const before = await h.call('lookups');

  assert.equal(await say(h, b, 'b1', 'hi', 'ou_member'), 'accepted');
  await until(() => of('b1').length === 1, 'b1 answered');
  await sleep(300);
  answered('b1');
  assert.ok(model.calls.includes('MSG-b1'), 'the model ran');
  assert.equal((await h.call('lookups')) - before, 3, 'two chatInfo calls and one member name lookup');
  assert.equal((await row(h, 'b1')).status, 'sent');
  assert.equal(JSON.parse((await h.call('binding', { botId: b })).warnings).group, undefined);
  await h.stop();
});

test('a lasting chatInfo outage tries 3 times, answers the member with fixed words and never calls the model', async () => {
  const w = world();
  const h = await host(w);
  const b = await bot(h, w, 'native');
  await setAccess(h, b, 'everyone');
  await h.call('limits', { groupCheckRetryMs: [10, 10] });
  await h.call('chat', { chatId: 'oc_1', info: 'error' });
  const before = await h.call('lookups');

  assert.equal(await say(h, b, 'f1', 'hi', 'ou_member'), 'accepted');
  await until(async () => (await row(h, 'f1'))?.status === 'sent', 'fixed reply sent');
  await sleep(300);
  assert.equal((await h.call('lookups')) - before, 3, 'three tries in one check');
  assert.deepEqual(of('f1').map((p) => p.markdown), [FEISHU_WORDS.unreadable]);
  assert.equal(model.calls.includes('MSG-f1'), false, 'the model was never called');
  assert.equal(await placed(h, b, 'f1'), false);
  const first = await row(h, 'f1');
  assert.deepEqual([first.status, first.outcome], ['sent', 'unreadable']);
  assert.match(JSON.parse((await h.call('binding', { botId: b })).warnings).group ?? '', /读不到绑定群的信息/);

  // Another member message inside the 30-second failure cache: answered with the same words, no call to Feishu.
  assert.equal(await say(h, b, 'f2', 'hi', 'ou_member'), 'accepted');
  await until(async () => (await row(h, 'f2'))?.status === 'sent', 'second fixed reply');
  assert.equal((await h.call('lookups')) - before, 3, 'cached failure, no extra chatInfo call');
  assert.deepEqual(of('f2').map((p) => p.markdown), [FEISHU_WORDS.unreadable]);
  assert.equal(model.calls.includes('MSG-f2'), false);

  // After 30 seconds the cache has expired and Feishu is back: the member runs normally and the warning clears.
  await h.call('chat', { chatId: 'oc_1', info: { external: false, chatStatus: 'normal', name: '内部群' } });
  await h.call('advance', { ms: 30_000 });
  assert.equal(await say(h, b, 'f3', 'hi', 'ou_member'), 'accepted');
  await until(() => of('f3').length === 1, 'f3 answered after recovery');
  answered('f3');
  assert.ok(model.calls.includes('MSG-f3'));
  assert.equal(JSON.parse((await h.call('binding', { botId: b })).warnings).group, undefined);
  await h.stop();
});

test('turning the access switch off during a retry drops the member message without running or answering it', async () => {
  const w = world();
  const h = await host(w);
  const b = await bot(h, w, 'native');
  await setAccess(h, b, 'everyone');
  await h.call('limits', { groupCheckRetryMs: [800, 800] });
  await h.call('chat', { chatId: 'oc_1', info: 'error' });
  const before = await h.call('lookups');

  assert.equal(await say(h, b, 't1', 'hi', 'ou_member'), 'accepted');
  await until(async () => (await h.call('lookups')) - before >= 1, 'first chatInfo attempt');
  const off = await h.call('api', { method: 'PUT', url: `/api/p/feishu/bots/${b}/access`, body: { mode: 'owner' } });
  assert.equal(off.status, 200);
  await until(async () => (await row(h, 't1'))?.status === 'dropped', 'dropped after the switch changed');
  await sleep(1_000);
  assert.equal((await h.call('lookups')) - before, 1, 'no retry after the switch changed');
  assert.equal(of('t1').length, 0, 'no reply');
  assert.equal(model.calls.includes('MSG-t1'), false, 'model not called');
  await h.stop();
});

test('restart: a member message kicked before the transport attaches waits as received and runs exactly once', async () => {
  const w = world();
  let h = await host(w, { LATE_TRANSPORT: '1' });
  const b = await bot(h, w, 'native');
  await setAccess(h, b, 'everyone');
  const before = await h.call('lookups');

  assert.equal(await say(h, b, 'r1', 'hi', 'ou_member'), 'accepted');
  await sleep(300);
  assert.equal((await row(h, 'r1')).status, 'received', 'kept while no transport is attached');
  assert.equal((await h.call('lookups')) - before, 0, 'no chatInfo call without a transport');
  assert.equal(feishu.raw.length, 0);
  await h.kill();

  // Boot again: FeishuService.start() kicks the received row while the transport is still missing.
  h = await host(w, { LATE_TRANSPORT: '1' });
  await sleep(300);
  assert.equal((await row(h, 'r1')).status, 'received', 'still waiting after the early kick');
  assert.equal(await placed(h, b, 'r1'), false, 'not submitted yet');
  assert.equal(feishu.raw.length, 0);

  await h.call('attachTransport');
  await until(() => of('r1').length === 1, 'r1 runs once the transport arrives');
  await sleep(400);
  answered('r1');
  assert.deepEqual(model.calls, ['MSG-r1'], 'executed exactly once');
  assert.equal(feishu.raw.length, 1);
  assert.equal((await row(h, 'r1')).status, 'sent');
  await h.stop();
});
