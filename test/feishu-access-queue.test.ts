/** Narrowing who may mention the bot, end to end: queued messages go, a running one finishes. Feishu is a local fake. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { answered, bot, feishu, host, kinds, model, of, placed, queued, release, row, running, say, sleep, slow, until, world } from './helpers/feishu-e2e.js';

for (const kind of kinds) {
  test(`${kind}: a removed member's queued message is withdrawn, their running one is answered, the owner's still runs`, async () => {
    const w = world();
    const h = await host(w);
    const b = await bot(h, w, kind);
    await say(h, b, 'run', slow(kind, 2_500));
    await running(h, 'run', kind, b);
    await say(h, b, 'gone');
    await queued(h, 'gone');
    await say(h, b, 'stay');
    await queued(h, 'stay');
    // Both belong to somebody who is not let in (any more).
    await h.call('accessChanged', { botId: b, id: 'run', from: 'ou_removed' });
    await h.call('accessChanged', { botId: b, id: 'gone', from: 'ou_removed' });
    assert.equal((await row(h, 'gone')).status, 'dropped');
    assert.equal((await row(h, 'run')).status, 'submitted');
    release();
    await until(() => of('stay').length === 1 && of('run').length === 1, 'the others answered');
    await sleep(400);
    answered('run', ['gone']);
    answered('stay', ['gone']);
    assert.deepEqual(of('gone'), []);
    assert.equal(await placed(h, b, 'gone'), false);
    if (kind === 'native') assert.equal(model.calls.includes('MSG-gone'), false);
    assert.equal(feishu.raw.length, 2);
  });
}
