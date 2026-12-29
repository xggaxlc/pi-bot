/**
 * Shared test-case bodies split out of `test/feishu-flow.test.ts` so CI can run them in parallel.
 * Case bodies and assertions are verbatim from the original file.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  agent, answered, bot, feishu, host, model, of, order, pendingApproval, placed, queueItem, queued, release, row,
  running, say, sleep, slow, told, until, world, type Kind,
} from './feishu-e2e.js';

export function registerFeishuFlowDeliveryTests(kind: Kind) {
  test(`${kind}: one message, one reply call; duplicate delivery ignored; webhook inbox untouched`, async () => {
    const w = world();
    const h = await host(w);
    const b = await bot(h, w, kind);
    assert.equal(await say(h, b, 'a1'), 'accepted');
    assert.equal(await say(h, b, 'a1'), 'duplicate');
    await until(() => feishu.raw.length > 0, 'reply');
    await sleep(300);
    assert.equal(feishu.raw.length, 1);
    answered('a1');
    const [call] = feishu.raw;
    assert.deepEqual([call!.appId, call!.chatId, call!.replyTo], [`cli_${b}`, 'oc_1', 'om_a1']);
    const entries = (await h.call('entries', { botId: b })) as Array<{ kind: string }>;
    assert.ok(entries.length > 0);
    assert.equal(entries.filter((e) => e.kind === 'app.webhooks-message').length, 0);
    assert.equal((await row(h, 'a1')).status, 'sent');
    await h.stop();
  });

  test(`${kind}: three messages in a burst are answered in order`, async () => {
    const w = world();
    const h = await host(w, { SLOW_NAMES: '1' });
    const b = await bot(h, w, kind);
    // The first name lookup takes 400 ms: a parallel intake would let b2 and b3 overtake b1.
    await Promise.all([say(h, b, 'b1'), say(h, b, 'b2'), say(h, b, 'b3')]);
    await until(() => feishu.raw.length >= 3, 'three replies');
    await sleep(200);
    assert.deepEqual(order(), ['b1', 'b2', 'b3']);
    answered('b1', ['b2', 'b3']);
    answered('b2', ['b1', 'b3']);
    answered('b3', ['b1', 'b2']);
    await h.stop();
  });

  test(`${kind}: three messages behind a running turn and a web message stay one-to-one and ordered`, async () => {
    const w = world();
    const h = await host(w);
    const b = await bot(h, w, kind);
    await say(h, b, 'c1', slow(kind));
    await running(h, 'c1', kind, b);
    await h.call('webSend', { botId: b, text: 'web MSG-web1' });
    await say(h, b, 'c2');
    await say(h, b, 'c3');
    await sleep(200);
    assert.equal(feishu.raw.length, 0);
    release();
    await until(() => feishu.raw.length >= 3, 'replies');
    await sleep(300);
    assert.deepEqual(order(), ['c1', 'c2', 'c3']);
    for (const id of ['c1', 'c2', 'c3']) answered(id, ['c1', 'c2', 'c3', 'web1'].filter((x) => x !== id));
    await h.stop();
  });

  test(`${kind}: a failed turn is reported without details and the next message still answers`, async () => {
    const w = world();
    const h = await host(w);
    const b = await bot(h, w, kind, { command: '/nonexistent/agent', args: [] });
    await say(h, b, 'd1', 'MODEL_ERROR');
    await until(() => of('d1').length > 0, 'error reply');
    told('d1', /^处理失败，详情请看网页。$/);
    if (kind === 'acp') await agent(h, w);
    await say(h, b, 'd2');
    await until(() => of('d2').length > 0, 'next');
    answered('d2', ['d1']);
    await h.stop();
  });
}

export function registerFeishuFlowApprovalTests(kind: Kind) {
  for (const decision of ['deny', 'allow'] as const) {
    test(`${kind}: approval parks the reply until it is decided (${decision}); after 2 minutes the group is told once`, async () => {
      const w = world();
      const h = await host(w);
      const b = await bot(h, w, kind, { permissionMode: 'follow_policy' });
      await say(h, b, 'e1', kind === 'native' ? 'NEED_APPROVAL' : 'ASK_PERMISSION_BASH');
      const id = await pendingApproval(h);
      await sleep(400);
      assert.equal(feishu.raw.length, 0, 'nothing sent while parked');
      await h.call('advance', { ms: 2 * 60_000 + 1_000 });
      await until(() => feishu.raw.length === 1, 'approval notice');
      await sleep(300);
      assert.equal(feishu.raw.length, 1);
      assert.equal(feishu.raw[0]!.markdown, '这条要等主人在网页上审批后才能继续。');
      assert.equal(feishu.raw[0]!.replyTo, 'om_e1');
      assert.equal((await h.call('api', { method: 'POST', url: `/api/approvals/${id}/decide`, body: { decision } })).status, 200);
      await until(() => feishu.raw.length === 2, 'reply after decision');
      await sleep(300);
      const reply = of('e1')[1]!;
      assert.ok(reply.markdown.includes('MSG-e1'));
      assert.notEqual(reply.uuid, feishu.raw[0]!.uuid);
      if (kind === 'acp') assert.match(reply.markdown, decision === 'allow' ? /perm=allow-1/ : /perm=reject-1/);
      await h.stop();
    });
  }

  test(`${kind}: behind a parked approval, later messages get one notice, then expire instead of waiting for ever`, async () => {
    const w = world();
    const h = await host(w);
    const b = await bot(h, w, kind, { permissionMode: 'follow_policy' });
    await say(h, b, 'f1', kind === 'native' ? 'NEED_APPROVAL' : 'ASK_PERMISSION_BASH');
    const id = await pendingApproval(h);
    await say(h, b, 'f2');
    await queued(h, 'f2');
    assert.equal(feishu.raw.length, 0);
    await h.call('advance', { ms: 3 * 60_000 });
    await until(() => feishu.raw.length === 2, 'notices');
    await sleep(300);
    assert.equal(feishu.raw.length, 2);
    assert.match(of('f1')[0]!.markdown, /审批/);
    assert.equal(of('f2')[0]!.markdown, '前面还有任务没结束（可能在等主人审批），这条在排队。');
    await h.call('advance', { ms: 2 * 60 * 60_000 });
    await until(async () => (await row(h, 'f2')).outcome === 'expired', 'expired');
    await sleep(200);
    assert.equal(of('f2').length, 1, 'held back for the order grace');
    await h.call('advance', { ms: 61_000 });
    await until(() => of('f2').length === 2, 'overtakes');
    assert.equal(of('f2')[1]!.markdown, '等待太久，没有执行，请重新发送。');
    await h.call('api', { method: 'POST', url: `/api/approvals/${id}/decide`, body: { decision: 'deny' } });
    await until(() => of('f1').length === 2, 'head answered');
    await sleep(500);
    assert.equal(of('f1').length, 2);
    assert.ok(of('f1')[1]!.markdown.includes('MSG-f1'));
    assert.equal(of('f2').length, 2);
    assert.equal(await placed(h, b, 'f2'), false, 'the expired message never ran');
    await h.stop();
  });
}

export function registerFeishuFlowBasicTests(kind: Kind) {
  registerFeishuFlowDeliveryTests(kind);
  registerFeishuFlowApprovalTests(kind);
}

function registerFeishuFlowQueueEditCancelTests(kind: Kind, restart: boolean) {
    test(`${kind}: cancelling a queued message on the web settles it for good${restart ? ' (SIGKILL right after)' : ''}`, async () => {
      const w = world();
      let h = await host(w);
      const b = await bot(h, w, kind);
      await say(h, b, 'g1', slow(kind, restart ? 6000 : 1500));
      await running(h, 'g1', kind, b);
      await say(h, b, 'g2');
      await say(h, b, 'g3');
      await queued(h, 'g3');
      const { cid, sid } = await queueItem(h, b, 'g2');
      const res = await h.call('api', { method: 'DELETE', url: `/api/threads/${cid}/queue/${sid}` });
      assert.equal(res.data.ok, true);
      if (restart) {
        await h.kill();
        model.held = [];
        h = await host(w);
        if (kind === 'native') await until(() => model.held.length > 0, 'resumed');
      }
      release();
      await until(() => feishu.raw.length >= 3, 'all told');
      await sleep(500);
      assert.deepEqual(order(), ['g1', 'g2', 'g3']);
      told('g2', /^已取消，没有执行。$/);
      answered('g3', ['g1', 'g2']);
      assert.equal(await placed(h, b, 'g2'), false);
      assert.ok(!model.calls.includes('MSG-g2'));
      assert.equal((await row(h, 'g2')).gen, 0);
      await h.stop();
    });

    test(`${kind}: editing a queued message is refused, so its label and its reply survive${restart ? ' (then SIGKILL)' : ''}`, async () => {
      const w = world();
      let h = await host(w);
      const b = await bot(h, w, kind);
      await say(h, b, 'h1', slow(kind, restart ? 6000 : 1500));
      await running(h, 'h1', kind, b);
      await say(h, b, 'h2');
      await queued(h, 'h2');
      const { cid, sid } = await queueItem(h, b, 'h2');
      const begin = await h.call('api', { method: 'POST', url: `/api/threads/${cid}/queue/${sid}/begin-edit` });
      assert.deepEqual(begin.data, { ok: false, reason: 'not_editable' });
      const patch = await h.call('api', { method: 'PATCH', url: `/api/threads/${cid}/queue/${sid}`, body: { text: 'changed MSG-zz' } });
      assert.equal(patch.data.ok, false);
      if (restart) {
        await h.kill();
        model.held = [];
        h = await host(w);
        if (kind === 'native') await until(() => model.held.length > 0, 'resumed');
      }
      release();
      await until(() => feishu.raw.length >= 2, 'both');
      await sleep(400);
      assert.deepEqual(order(), ['h1', 'h2']);
      answered('h2', ['h1', 'zz']);
      if (kind === 'native') assert.match(model.lastUserTexts.at(-1)!, /sender="甲" role="主人"/);
      else assert.match(of('h2')[0]!.markdown, /sender="甲" role="主人"/);
      await h.stop();
    });
}

export function registerFeishuFlowQueueNonCrashTests(kind: Kind) {
  test(`${kind}: the two minutes count from the approval, not from the message`, async () => {
    const w = world();
    const h = await host(w);
    const b = await bot(h, w, kind, { permissionMode: 'follow_policy' });
    await say(h, b, 'w1', kind === 'native' ? 'HOLD NEED_APPROVAL' : 'DELAY_MS:1500 ASK_PERMISSION_BASH');
    await running(h, 'w1', kind, b);
    // The turn worked for a while before it needed an approval.
    await h.call('shiftSubmitted', { id: 'w1', ms: 10 * 60_000 });
    release();
    await pendingApproval(h);
    await sleep(500);
    assert.equal(feishu.raw.length, 0, 'just parked');
    await h.call('advance', { ms: 2 * 60_000 + 1_000 });
    await until(() => feishu.raw.length === 1, 'notice');
    assert.equal(feishu.raw[0]!.markdown, '这条要等主人在网页上审批后才能继续。');
    await h.stop();
  });

  test(`${kind}: an approval that is not this message's own causes no notice`, async () => {
    const w = world();
    const h = await host(w);
    const b = await bot(h, w, kind);
    await h.call('strayApproval', { botId: b });
    await say(h, b, 'x1', slow(kind, 2500));
    await running(h, 'x1', kind, b);
    await h.call('advance', { ms: 3 * 60_000 });
    await sleep(500);
    assert.equal(feishu.raw.length, 0, JSON.stringify(feishu.raw));
    release();
    await until(() => feishu.raw.length === 1, 'reply');
    answered('x1');
    await h.stop();
  });

  registerFeishuFlowQueueEditCancelTests(kind, false);
}

export function registerFeishuFlowQueueCrashTests(kind: Kind) {
  registerFeishuFlowQueueEditCancelTests(kind, true);
}

export function registerFeishuFlowQueueTests(kind: Kind) {
  registerFeishuFlowQueueNonCrashTests(kind);
  registerFeishuFlowQueueCrashTests(kind);
}
