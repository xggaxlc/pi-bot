/**
 * Shared test-case bodies split out of `test/feishu-topic.test.ts` so CI can run them in parallel.
 * Assertions are verbatim from the original file; positive retry/overdue waits poll `until()` instead of fixed sleeps.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { bot, feishu, host, model, of, placed, row, say, sleep, until, world, type Host, type Kind, type World } from './feishu-e2e.js';

const NAMES = JSON.stringify([['ou_owner', '甲'], ['ou_new', '乙']]);
const OVERDUE = '新主人的话题还没开好，消息会先排着，正在重试。';
const QUEUED = '前面还有任务没结束（可能在等主人审批），这条在排队。';
const EXPIRED = '等待太久，没有执行，请重新发送。';
const warnings = (h: Host) => h.log().split('could not open the new topic').length - 1;
const lastError = async (h: Host, botId: string) => (await h.call('binding', { botId })).last_error;
const replies = (id: string) => feishu.raw.filter((p) => p.replyTo === `om_${id}`).map((p) => p.markdown);
const mention = (h: Host, botId: string, id: string) =>
  h.call('event', { botId, ev: { messageId: `om_${id}`, chatId: 'oc_2', senderOpenId: 'ou_new', text: `MSG-${id}` } });
/** Lets the lanes pass a few times on the new clock. */
const advance = async (h: Host, ms: number) => {
  await h.call('advance', { ms });
  await sleep(150);
};

/** `ou_new` took over, and opening their topic behaves as `mode`. */
async function takenOver(w: World, kind: Kind, mode: 'fail' | 'hang'): Promise<{ h: Host; b: string }> {
  const h = await host(w, { NAMES });
  const b = await bot(h, w, kind);
  await say(h, b, 'old');
  await until(() => of('old').length === 1, 'old');
  await h.call('resets', { mode });
  await h.call('rebind', { botId: b, changeOwner: true });
  await mention(h, b, 'pick');
  assert.equal(await h.call('confirm', { botId: b, messageId: 'om_pick' }), 'bound');
  await until(async () => (await h.call('resets')) === 1, 'first attempt');
  return { h, b };
}

/** Ran exactly once, in a context without the old owner. */
async function ranOnce(h: Host, b: string, kind: Kind, id: string) {
  await until(() => of(id).some((p) => p.markdown.includes(`MSG-${id}`)), `${id} answered`);
  await sleep(400);
  assert.equal(replies(id).filter((t) => t.includes(`MSG-${id}`)).length, 1);
  const entries: Array<{ kind: string; data?: { messageId?: string } }> = await h.call('entries', { botId: b });
  assert.equal(entries.filter((e) => e.kind === 'app.feishu-message' && e.data?.messageId === `om_${id}`).length, 1);
  if (kind === 'native') {
    assert.equal(model.calls.filter((c) => c === `MSG-${id}`).length, 1);
    assert.doesNotMatch(model.histories[model.calls.indexOf(`MSG-${id}`)]!, /MSG-old/);
  } else {
    assert.match(replies(id).at(-1)!, /turn=1 /, 'a new ACP session');
  }
}

export function registerFeishuTopicTests(kind: Kind) {
  test(`${kind}: a topic that keeps failing: slower retries, one log line, a word on the web and in the group; then the message runs once`, async () => {
    const w = world();
    const { h, b } = await takenOver(w, kind, 'fail');
    await mention(h, b, 'a1');
    await sleep(150);
    assert.equal(await lastError(h, b), '');
    // Waits of 2, 4, 8, 16, 32, 60, 60 seconds: not a moment earlier, and once each.
    let tries = 1;
    let elapsed = 0;
    for (const wait of [2, 4, 8, 16, 32, 60, 60]) {
      await advance(h, wait * 1000 - 700);
      assert.equal(await h.call('resets'), tries, `no retry before ${wait} s`);
      await h.call('advance', { ms: 700 });
      tries += 1;
      await until(async () => (await h.call('resets')) >= tries, `a retry after ${wait} s`);
      assert.equal(await h.call('resets'), tries, `a retry after ${wait} s`);
      elapsed += wait;
      if (elapsed < 25) {
        await sleep(150);
        assert.equal(await lastError(h, b), '', `${elapsed} s: too early to alarm anybody`);
      }
      if (elapsed > 30) await until(async () => (await lastError(h, b)) === OVERDUE, `${elapsed} s`);
    }
    assert.equal(warnings(h), 1, 'the same failure is logged once');
    assert.deepEqual(replies('a1'), [QUEUED], 'told once');
    assert.equal(await placed(h, b, 'a1'), false);
    assert.equal((await row(h, 'a1')).status, 'received');
    await h.call('resets', { mode: 'ok' });
    await advance(h, 60_000);
    await ranOnce(h, b, kind, 'a1');
    assert.equal(replies('a1').length, 2, 'the notice was not repeated after the submission');
    assert.equal(await lastError(h, b), '');
    await h.stop();
  });

  test(`${kind}: a topic that hangs is reported as well`, async () => {
    const w = world();
    const { h, b } = await takenOver(w, kind, 'hang');
    await mention(h, b, 'b1');
    await advance(h, 31_000);
    await until(async () => (await lastError(h, b)) === OVERDUE, 'web');
    await advance(h, 90_000);
    await until(() => replies('b1').length === 1, 'group');
    assert.deepEqual(replies('b1'), [QUEUED]);
    assert.equal(await h.call('resets'), 1);
    await h.kill();
  });

  test(`${kind}: waiting for the topic for more than two hours expires the message for good`, async () => {
    const w = world();
    const { h, b } = await takenOver(w, kind, 'fail');
    await mention(h, b, 'c1');
    await advance(h, 3 * 60_000);
    await until(() => replies('c1').length === 1, 'notice');
    await advance(h, 2 * 60 * 60_000);
    await until(() => replies('c1').length === 2, 'expired');
    assert.deepEqual(replies('c1'), [QUEUED, EXPIRED]);
    await h.call('resets', { mode: 'ok' });
    await mention(h, b, 'c2');
    await advance(h, 60_000);
    await ranOnce(h, b, kind, 'c2');
    assert.equal(await placed(h, b, 'c1'), false);
    assert.equal(replies('c1').length, 2);
    await h.stop();
  });

  test(`${kind}: in the trash nothing is tried, logged or lost; back again, the topic is opened and the message runs`, async () => {
    const w = world();
    const { h, b } = await takenOver(w, kind, 'fail');
    await mention(h, b, 'd1');
    await sleep(150);
    assert.equal((await h.call('api', { method: 'DELETE', url: `/api/bots/${b}` })).status, 200);
    await sleep(150);
    const [tries, logged] = [await h.call('resets'), h.log()];
    for (let i = 0; i < 6; i += 1) await advance(h, 60_000);
    assert.equal(await h.call('resets'), tries);
    assert.doesNotMatch(h.log().slice(logged.length), /feishu/i);
    assert.deepEqual(replies('d1'), []);
    const binding = await h.call('binding', { botId: b });
    assert.deepEqual([binding.status, binding.topic_pending, binding.owner_open_id], ['active', 1, 'ou_new']);
    assert.equal((await row(h, 'd1')).status, 'received');
    await h.call('resets', { mode: 'ok' });
    const { data } = await h.call('api', { method: 'GET', url: '/api/trash' });
    const dirname = (data.entries ?? data).find((e: { botId: string }) => e.botId === b).dirname;
    assert.equal((await h.call('api', { method: 'POST', url: `/api/trash/${encodeURIComponent(dirname)}/restore` })).status, 200);
    await ranOnce(h, b, kind, 'd1');
    assert.equal((await h.call('binding', { botId: b })).topic_pending, 0);
    await h.stop();
  });

  test(`${kind}: a message that got too old in the trash is not run after the bot is back, also across a restart`, async () => {
    const w = world();
    let h = await host(w, { NAMES });
    const b = await bot(h, w, kind);
    assert.equal((await h.call('api', { method: 'DELETE', url: `/api/bots/${b}` })).status, 200);
    await say(h, b, 'e1');
    await sleep(150);
    assert.equal((await row(h, 'e1')).status, 'received', 'kept, not dropped');
    await h.stop();
    h = await host(w, { NAMES });
    assert.doesNotMatch(h.log(), /feishu/i);
    await h.call('advance', { ms: 2 * 60 * 60_000 + 1_000 });
    const { data } = await h.call('api', { method: 'GET', url: '/api/trash' });
    const dirname = (data.entries ?? data).find((e: { botId: string }) => e.botId === b).dirname;
    assert.equal((await h.call('api', { method: 'POST', url: `/api/trash/${encodeURIComponent(dirname)}/restore` })).status, 200);
    await until(() => replies('e1').length === 1, 'expired');
    await sleep(300);
    assert.deepEqual(replies('e1'), [EXPIRED]);
    assert.equal(await placed(h, b, 'e1'), false);
    await h.stop();
  });
}
