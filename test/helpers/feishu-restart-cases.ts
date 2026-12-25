/**
 * Shared test-case bodies split out of `test/feishu-restart.test.ts` so CI can run them in parallel.
 * Case bodies and assertions are verbatim from the original file.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  answered, bot, feishu, fixture, host, model, of, order, placed, queued, release, row, running, say,
  sleep, slow, told, until, world, type Kind,
} from './feishu-e2e.js';

export function registerFeishuRestartLifecycleTests(kind: Kind) {
  test(`${kind}: new topic while busy`, async () => {
    const w = world();
    const h = await host(w);
    const b = await bot(h, w, kind);
    await say(h, b, 'i1', slow(kind, 6000));
    await running(h, 'i1', kind, b);
    await say(h, b, 'i2');
    await queued(h, 'i2');
    const cid = await h.call('dm', { botId: b });
    assert.equal((await h.call('api', { method: 'POST', url: `/api/threads/${cid}/reset`, body: {} })).status, 200);
    model.held = [];
    await until(() => feishu.raw.length >= 2, 'both');
    await sleep(400);
    assert.equal(feishu.raw.length, 2);
    told('i1', /^已停止。$/);
    // Existing engine behaviour: native replays the queue into the new topic, ACP clears it.
    if (kind === 'native') answered('i2', ['i1']);
    else {
      told('i2', /^已取消，没有执行。$/);
      assert.equal(await placed(h, b, 'i2'), false);
    }
    await say(h, b, 'i3');
    await until(() => of('i3').length > 0, 'after reset');
    answered('i3', ['i1', 'i2']);
    await h.stop();
  });

  test(`${kind}: graceful restart keeps queued messages`, async () => {
    const w = world();
    let h = await host(w);
    const b = await bot(h, w, kind);
    await say(h, b, 'j1', slow(kind, 4000));
    await running(h, 'j1', kind, b);
    await say(h, b, 'j2');
    await queued(h, 'j2');
    await h.stop();
    model.held = [];
    assert.equal(feishu.raw.length, 0);
    h = await host(w);
    if (kind === 'native') {
      await until(() => model.held.length > 0, 'resumed');
      release();
    }
    await until(() => feishu.raw.length >= 2, 'both');
    await sleep(400);
    assert.deepEqual(order(), ['j1', 'j2']);
    answered('j2', ['j1']);
    if (kind === 'native') answered('j1');
    else told('j1', /已停止|被中断/);
    await h.stop();
  });

  test(`${kind}: SIGKILL mid-turn neither loses nor duplicates nor mixes up replies`, async () => {
    const w = world();
    let h = await host(w);
    const b = await bot(h, w, kind);
    await say(h, b, 'k1', slow(kind, 6000));
    await running(h, 'k1', kind, b);
    await say(h, b, 'k2');
    await say(h, b, 'k3');
    await queued(h, 'k3');
    await h.kill();
    model.held = [];
    assert.equal(feishu.raw.length, 0);
    h = await host(w);
    if (kind === 'native') {
      await until(() => model.held.length > 0, 'resumed');
      release();
    }
    await until(() => feishu.raw.length >= 3, 'all');
    await sleep(400);
    assert.deepEqual(order(), ['k1', 'k2', 'k3']);
    answered('k2', ['k1', 'k3']);
    answered('k3', ['k1', 'k2']);
    if (kind === 'native') answered('k1');
    else told('k1', /^处理被中断/);
    await h.stop();
  });

  test(`${kind}: stop ends only the running message`, async () => {
    const w = world();
    const h = await host(w);
    const b = await bot(h, w, kind);
    await say(h, b, 'n1', slow(kind, 8000));
    await running(h, 'n1', kind, b);
    await say(h, b, 'n2');
    await say(h, b, 'n3');
    await queued(h, 'n3');
    await h.call('stopRun', { botId: b });
    model.held = [];
    await until(() => feishu.raw.length >= 3, 'all');
    await sleep(400);
    assert.deepEqual(order(), ['n1', 'n2', 'n3']);
    told('n1', /^已停止。$/);
    answered('n2', ['n1', 'n3']);
    answered('n3', ['n1', 'n2']);
    if (kind === 'native') assert.deepEqual(model.calls, ['MSG-n1', 'MSG-n2', 'MSG-n3']);
    await h.stop();
  });
}

export function registerFeishuRestartSendTests(kind: Kind) {
  test(`${kind}: SIGKILL between a delivered send and its bookkeeping: two calls, one uuid`, async () => {
    const w = world();
    let h = await host(w, { CRASH_AFTER_SEND: '1' });
    const b = await bot(h, w, kind);
    void say(h, b, 'l1').catch(() => {});
    await h.exited;
    assert.equal(feishu.raw.length, 1);
    h = await host(w);
    await until(async () => (await row(h, 'l1')).status === 'sent', 'sent');
    await sleep(300);
    assert.equal(feishu.raw.length, 2, 'unavoidable second call');
    assert.equal(feishu.raw[0]!.uuid, feishu.raw[1]!.uuid);
    await h.stop();
  });

  test(`${kind}: SIGKILL after claiming a send but before the request leaves: one call in the end`, async () => {
    const w = world();
    let h = await host(w, { CRASH_BEFORE_SEND: '1' });
    const b = await bot(h, w, kind);
    void say(h, b, 'k1').catch(() => {});
    await h.exited;
    assert.equal(feishu.raw.length, 0);
    h = await host(w);
    await until(async () => (await row(h, 'k1')).status === 'sent', 'sent');
    await sleep(300);
    const k1 = await row(h, 'k1');
    assert.equal(feishu.raw.length, 1);
    assert.deepEqual([k1.attempts, k1.ambiguous], [2, 1]);
    await h.stop();
  });

  test(`${kind}: web steer into the running turn still yields one reply`, async () => {
    const w = world();
    const h = await host(w);
    const b = await bot(h, w, kind, { args: [fixture, '--steering'] });
    if (kind === 'acp') await h.call('api', { method: 'POST', url: '/api/acp/fake/probe', body: {} });
    await say(h, b, 'm1', slow(kind, 2500));
    await running(h, 'm1', kind, b);
    await h.call('webSend', { botId: b, text: 'web MSG-steer', mode: 'steer' });
    await say(h, b, 'm2');
    await sleep(200);
    release();
    await until(() => feishu.raw.length >= 2, 'both');
    await sleep(400);
    assert.deepEqual(order(), ['m1', 'm2']);
    assert.ok(of('m1')[0]!.markdown.length > 0);
    answered('m2', ['m1']);
    await h.stop();
  });
}
