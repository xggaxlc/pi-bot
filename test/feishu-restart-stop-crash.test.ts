/**
 * Feishu step 1, end to end (split from feishu-restart.test.ts): SIGKILL during stop withdrawal cases.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  host, bot, model, of, queued, release, row, running, say, sleep, until, world,
} from './helpers/feishu-e2e.js';

for (const delay of ['0', '15', '60']) {
  test(`native: SIGKILL ${delay}ms into a stop still answers the queued message once`, async () => {
    const w = world();
    let h = await host(w, { CRASH_ON_WITHDRAW: delay });
    const b = await bot(h, w, 'native');
    await say(h, b, 'r1', 'HOLD');
    await running(h, 'r1', 'native', b);
    await say(h, b, 'r2');
    await queued(h, 'r2');
    void h.call('stopRun', { botId: b }).catch(() => {});
    await h.exited;
    model.held = [];
    h = await host(w);
    const timer = setInterval(release, 50);
    try {
      await until(async () => (await row(h, 'r2')).status === 'sent' && (await row(h, 'r1')).status === 'sent', 'both');
    } finally {
      clearInterval(timer);
    }
    await sleep(300);
    const r2 = await row(h, 'r2');
    assert.ok(of('r2').every((p) => p.uuid === of('r2')[0]!.uuid && p.markdown.includes('MSG-r2') && !p.markdown.includes('MSG-r1')));
    // A second attempt is allowed only when the kill landed inside a send; the first request may or may not have left.
    assert.ok(r2.attempts === 1 || (r2.attempts === 2 && r2.ambiguous === 1));
    assert.ok(of('r2').length >= 1 && of('r2').length <= r2.attempts);
    assert.equal(r2.withdrawn_at, 0);
    await h.stop();
  });
}
