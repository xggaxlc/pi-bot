/**
 * Feishu step 1, end to end (split from feishu-restart.test.ts): interrupt, stale withdrawal and post-crash web turn recovery.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  answered, bot, feishu, host, model, of, queueItem, queued, release, row, running, say, sleep, told, until, world,
} from './helpers/feishu-e2e.js';

test('native: web interrupt goes first and the queued Feishu message still answers', async () => {
  const w = world();
  const h = await host(w);
  const b = await bot(h, w, 'native');
  await say(h, b, 'q1', 'HOLD');
  await running(h, 'q1', 'native', b);
  await say(h, b, 'q2');
  await queued(h, 'q2');
  await h.call('webSend', { botId: b, text: 'web MSG-int', mode: 'interrupt' });
  model.held = [];
  await until(() => feishu.raw.length >= 2, 'both');
  await sleep(400);
  assert.equal(feishu.raw.length, 2);
  told('q1', /^已停止。$/);
  answered('q2', ['q1', 'int']);
  assert.deepEqual(model.calls, ['MSG-q1', 'MSG-int', 'MSG-q2']);
  await h.stop();
});

test('native: a withdrawal mark written just before a crash does not revive a message cancelled later', async () => {
  const w = world();
  let h = await host(w, { CRASH_ON_WITHDRAW: '0' });
  const b = await bot(h, w, 'native');
  await say(h, b, 's1', 'HOLD');
  await running(h, 's1', 'native', b);
  await say(h, b, 's2');
  await queued(h, 's2');
  void h.call('stopRun', { botId: b }).catch(() => {});
  await h.exited;
  model.held = [];
  h = await host(w);
  await until(() => model.held.length > 0, 'resumed');
  assert.equal((await row(h, 's2')).withdrawn_at, 0, 'stale mark cleared on boot');
  const { cid, sid } = await queueItem(h, b, 's2');
  assert.equal((await h.call('api', { method: 'DELETE', url: `/api/threads/${cid}/queue/${sid}` })).data.ok, true);
  await h.kill();
  model.held = [];
  h = await host(w);
  await until(() => model.held.length > 0, 'resumed again');
  release();
  await until(() => feishu.raw.length >= 2, 'both');
  await sleep(400);
  told('s2', /^已取消，没有执行。$/);
  assert.ok(!model.calls.includes('MSG-s2'));
  await h.stop();
});

test('acp: a web turn that ran after a crash and before recovery is not taken for our answer', async () => {
  const w = world();
  let h = await host(w);
  const b = await bot(h, w, 'acp');
  await say(h, b, 't1', 'DELAY_MS:8000');
  await running(h, 't1', 'acp', b);
  await h.kill();
  h = await host(w, { HOLD_BOOT: '1' });
  // Worst case for the reader: the web turn is already complete when Feishu recovery starts.
  await h.call('webSend', { botId: b, text: 'web MSG-late' });
  await until(async () => (await h.call('entries', { botId: b })).some((e: { kind: string; data?: { text?: string } }) =>
    e.kind === 'app.acp-reply' && String(e.data?.text ?? '').includes('MSG-late')), 'web turn done');
  await h.call('boot');
  await until(() => feishu.raw.length > 0, 'reply');
  await sleep(1500);
  told('t1', /^处理被中断/);
  await say(h, b, 't2');
  await until(() => of('t2').length > 0, 't2');
  answered('t2', ['t1', 'late']);
  await h.stop();
});
