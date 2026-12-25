/**
 * Shared test-case bodies split out of `test/feishu-rebind.test.ts` so CI can run them in parallel.
 * Case bodies and assertions are verbatim from the original file.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  answered, bot, feishu, host, model, of, placed, queued, release, row, running, say, sleep, slow, told, until, world,
  type Host, type Kind,
} from './feishu-e2e.js';

const NAMES = JSON.stringify([['ou_owner', '甲'], ['ou_new', '乙']]);
const mention = (h: Host, botId: string, id: string, chatId: string, openId: string, text = `MSG-${id}`) =>
  h.call('event', { botId, ev: { messageId: `om_${id}`, chatId, senderOpenId: openId, text } });
const status = async (h: Host, id: string) => (await row(h, id)).status;
/** The text the engine got together with message `id`. */
const seenWith = (kind: string, id: string) => (kind === 'native' ? model.histories[model.calls.indexOf(`MSG-${id}`)]! : of(id)[0]!.markdown);

export function registerFeishuRebindSwitchTests(kind: Kind) {
  test(`${kind}: SIGKILL between the new owner and the new topic: the topic is still opened before the new owner's message runs`, async () => {
    const w = world();
    let h = await host(w, { NAMES, CRASH_ON_RESET: '1' });
    const b = await bot(h, w, kind);
    await say(h, b, 'a0');
    await until(() => of('a0').length === 1, 'a0');
    await h.call('rebind', { botId: b, changeOwner: true });
    await mention(h, b, 'a1', 'oc_2', 'ou_new');
    void h.call('confirm', { botId: b, messageId: 'om_a1' }).catch(() => {});
    await h.exited;
    h = await host(w, { NAMES, HOLD_BOOT: '1' });
    assert.equal((await h.call('binding', { botId: b })).owner_open_id, 'ou_new', 'the crash came after the switch');
    // Accepted before the topic is open: kept, not run.
    assert.equal(await mention(h, b, 'a2', 'oc_2', 'ou_new'), 'accepted');
    await h.call('boot');
    await until(() => of('a2').length === 1, 'a2');
    await until(() => of('a1').length === 1, 'bound notice');
    assert.equal(of('a1')[0]!.markdown, '已绑定这个群。之后在群里 @ 我就行。');
    answered('a2', ['a0']);
    if (kind === 'native') assert.doesNotMatch(seenWith(kind, 'a2'), /MSG-a0/, 'the old owner is not in the context');
    else assert.match(seenWith(kind, 'a2'), /turn=1 /, 'a new ACP session');
    await h.stop();
  });

  test(`${kind}: a new topic that fails to open is retried, and the binding message runs once after it`, async () => {
    const w = world();
    const h = await host(w, { NAMES, FAIL_RESET: '1' });
    const b = await bot(h, w, kind);
    await say(h, b, 'b0');
    await until(() => of('b0').length === 1, 'b0');
    await h.call('rebind', { botId: b, changeOwner: false });
    await mention(h, b, 'b1', 'oc_2', 'ou_new');
    assert.equal(await h.call('confirm', { botId: b, messageId: 'om_b1' }), 'bound');
    assert.equal(await mention(h, b, 'b2', 'oc_2', 'ou_new'), 'accepted');
    await sleep(500);
    assert.equal(of('b2').length, 0, 'nothing of the new owner runs before the topic is open');
    await h.call('advance', { ms: 2_100 });
    await until(() => of('b2').length === 1, 'b2');
    await sleep(300);
    answered('b2', ['b0']);
    if (kind === 'native') assert.doesNotMatch(seenWith(kind, 'b2'), /MSG-b0/);
    else assert.match(seenWith(kind, 'b2'), /turn=1 /);
    await h.stop();
  });

  for (const how of ['owner', 'group', 'unbind'] as const) {
    test(`${kind}: ${how === 'unbind' ? 'unbinding' : `changing the ${how}`} while a submission is on its way: it never runs`, async () => {
      const w = world();
      const h = await host(w, { NAMES });
      const b = await bot(h, w, kind);
      await h.call('gate');
      await say(h, b, 'c1');
      await until(async () => (await h.call('atGate')) > 0, 'submission held');
      if (how === 'unbind') await h.call('unbind', { botId: b });
      else {
        await h.call('rebind', { botId: b, changeOwner: how === 'owner' });
        if (how === 'owner') {
          await mention(h, b, 'c2', 'oc_2', 'ou_new');
          assert.equal(await h.call('confirm', { botId: b, messageId: 'om_c2' }), 'bound');
        } else {
          assert.equal(await mention(h, b, 'c2', 'oc_2', 'ou_owner'), 'bound');
        }
      }
      await h.call('ungate');
      if (how !== 'unbind') await until(() => of('c2').length + feishu.raw.filter((p) => p.replyTo === 'om_c2').length > 0, 'c2');
      await sleep(600);
      assert.equal(await placed(h, b, 'c1'), false, 'the message of the old binding was not run');
      assert.ok(!model.calls.includes('MSG-c1'));
      assert.equal(of('c1').length, 0);
      if (how !== 'unbind') assert.equal(await status(h, 'c1'), 'dropped');
      await h.stop();
    });
  }
}

export function registerFeishuRebindQueueTests(kind: Kind) {
  test(`${kind}: same owner, another group: the queue of the old group is dropped, the topic goes on`, async () => {
    const w = world();
    const h = await host(w, { NAMES });
    const b = await bot(h, w, kind);
    await say(h, b, 'd0');
    await until(() => of('d0').length === 1, 'd0');
    await say(h, b, 'd1', slow(kind));
    await running(h, 'd1', kind, b);
    await say(h, b, 'd2');
    await queued(h, 'd2');
    assert.equal(await h.call('rebind', { botId: b, changeOwner: false }), true);
    assert.equal(await h.call('rebind', { botId: b, changeOwner: true }), true, 'a second click while waiting is harmless');
    assert.equal(await mention(h, b, 'd3', 'oc_2', 'ou_owner'), 'bound', 'the owner is still expected');
    release();
    await until(() => of('d3').length === 1, 'd3');
    await sleep(300);
    assert.deepEqual([of('d1').length, of('d2').length], [0, 0]);
    assert.deepEqual([await status(h, 'd1'), await status(h, 'd2')], ['dropped', 'dropped']);
    assert.equal(await placed(h, b, 'd2'), false);
    assert.equal(of('d3')[0]!.chatId, 'oc_2');
    if (kind === 'native') assert.match(seenWith(kind, 'd3'), /MSG-d0/, 'same owner, same topic');
    else assert.doesNotMatch(seenWith(kind, 'd3'), /turn=1 /, 'same ACP session');
    await h.stop();
  });

  test(`${kind}: the group is lost: the queue stops, the running turn finishes unsent`, async () => {
    const w = world();
    const h = await host(w, { NAMES });
    const b = await bot(h, w, kind);
    await say(h, b, 'e1', slow(kind));
    await running(h, 'e1', kind, b);
    await say(h, b, 'e2');
    await queued(h, 'e2');
    assert.equal(await h.call('groupLost', { botId: b, chatId: 'oc_9' }), false);
    assert.equal(await h.call('groupLost', { botId: b }), true);
    assert.equal((await h.call('binding', { botId: b })).status, 'suspended');
    await until(async () => (await status(h, 'e2')) === 'dropped', 'queue dropped at once, not when its turn comes');
    assert.equal(await mention(h, b, 'e3', 'oc_1', 'ou_owner'), 'suspended');
    release();
    const cid = await h.call('dm', { botId: b });
    await until(async () => !(await h.call('api', { method: 'GET', url: `/api/threads/${cid}` })).data.live?.running, 'the running turn finished');
    const notes = (await h.call('entries', { botId: b })).filter((e: { data?: { turnCancelled?: boolean } }) => e.data?.turnCancelled);
    assert.deepEqual(notes, [], 'it was not interrupted');
    await sleep(500);
    assert.equal(feishu.raw.length, 0);
    assert.equal(await placed(h, b, 'e2'), false);
    assert.ok(!model.calls.includes('MSG-e2'));
    await h.stop();
  });

  test(`${kind}: unbinding with a queue: nothing queued runs, nothing is sent, nothing stays in memory`, async () => {
    const w = world();
    const h = await host(w, { NAMES });
    const b = await bot(h, w, kind);
    await say(h, b, 'f1', slow(kind));
    await running(h, 'f1', kind, b);
    await say(h, b, 'f2');
    await queued(h, 'f2');
    await h.call('unbind', { botId: b });
    release();
    await sleep(kind === 'native' ? 600 : 2_000);
    assert.equal(feishu.raw.length, 0);
    assert.equal(await placed(h, b, 'f2'), false);
    assert.deepEqual(await h.call('held'), { lanes: [], retry: 0, bots: 0, timer: false });
    // Bound again, it works like new.
    await h.call('bind', { botId: b });
    await say(h, b, 'f3');
    await until(() => of('f3').length === 1, 'f3');
    answered('f3', ['f2']);
    await h.stop();
  });

  test(`${kind}: SIGKILL in the middle of a rebind: the queue of the old group does not run after the restart`, async () => {
    const w = world();
    let h = await host(w, { NAMES, CRASH_ON_ABORT: '1' });
    const b = await bot(h, w, kind);
    await say(h, b, 'g1', slow(kind, 6000));
    await running(h, 'g1', kind, b);
    await say(h, b, 'g2');
    await queued(h, 'g2');
    if (kind === 'native') {
      void h.call('rebind', { botId: b, changeOwner: false }).catch(() => {});
      await h.exited;
    } else {
      // ACP withdraws nothing: the binding alone must stop the persisted wake, as if killed right after the switch.
      await h.call('waitingOnly', { botId: b });
      await h.kill();
    }
    model.held = [];
    h = await host(w, { NAMES });
    const timer = setInterval(release, 50);
    try {
      await until(async () => (await status(h, 'g2')) === 'dropped', 'dropped on boot');
      const cid = await h.call('dm', { botId: b });
      if (kind === 'native') await until(() => model.calls.filter((c) => c === 'MSG-g1').length === 2, 'the running turn resumed');
      await until(async () => !(await h.call('api', { method: 'GET', url: `/api/threads/${cid}` })).data.live?.running, 'idle');
      await sleep(300);
    } finally {
      clearInterval(timer);
    }
    assert.equal(await placed(h, b, 'g2'), false);
    assert.ok(!model.calls.includes('MSG-g2'));
    assert.equal(feishu.raw.length, 0);
    await h.stop();
  });
}

export function registerFeishuRetentionTest() {
test('retention on start removes finished messages after 30 days and keeps unfinished ones', async () => {
  const w = world();
  const h = await host(w);
  const b = await bot(h, w, 'native');
  await say(h, b, 'r1');
  await say(h, b, 'r2');
  await until(async () => (await status(h, 'r2')) === 'sent', 'r2');
  await say(h, b, 'r3', 'HOLD');
  await running(h, 'r3', 'native', b);
  for (const [id, days] of [['r1', 31], ['r2', 29], ['r3', 31]] as const) assert.equal(await h.call('age', { id, days }), 1);
  assert.equal(await h.call('retention'), true);
  assert.deepEqual((await h.call('rows')).map((r: { message_id: string }) => r.message_id), ['om_r2', 'om_r3']);
  release();
  await until(() => of('r3').length === 1, 'r3');
  told('r3', /MSG-r3/);
  await h.stop();
});
}
