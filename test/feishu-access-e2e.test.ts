/**
 * End-to-end tests for Task A (`PUT /api/p/feishu/bots/:id/access`):
 * - turning the switch off drops queued member messages (native & ACP) while running turns finish
 * - owner & same-named member handling (nickname never grants owner)
 * - external group check blocks members only and clears after recovery
 * Feishu is a local fake.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  answered,
  bot,
  feishu,
  host,
  kinds,
  model,
  of,
  placed,
  queued,
  release,
  row,
  running,
  say,
  sleep,
  slow,
  until,
  world,
} from './helpers/feishu-e2e.js';

for (const kind of kinds) {
  test(`${kind}: access switch off blocks same-named member, on allows, off drops queued member message while running finishes`, async () => {
    const w = world();
    const h = await host(w, {
      NAMES: JSON.stringify([
        ['ou_owner', '甲'],
        ['ou_same_name', '甲'],
        ['ou_member', '乙'],
      ]),
    });
    const b = await bot(h, w, kind);

    // Default off: member with the exact same display name as the owner is ignored and not persisted.
    assert.equal(await say(h, b, 'imposter', 'hi', 'ou_same_name'), 'not_allowed');
    assert.equal(await row(h, 'imposter'), undefined);

    // Turn switch ON via the real route.
    const open = await h.call('api', { method: 'PUT', url: `/api/p/feishu/bots/${b}/access`, body: { mode: 'everyone' } });
    assert.equal(open.status, 200);
    assert.equal(open.data.binding.accessMode, 'everyone');

    // Member sends a slow message (starts running), then a queued message; owner also queues one.
    assert.equal(await say(h, b, 'mrun', slow(kind, 2_500), 'ou_member'), 'accepted');
    await running(h, 'mrun', kind, b);
    assert.equal(await say(h, b, 'mqueue', '', 'ou_member'), 'accepted');
    await queued(h, 'mqueue');
    assert.equal(await say(h, b, 'oqueue', '', 'ou_owner'), 'accepted');
    await queued(h, 'oqueue');

    // Turn switch OFF via the real route: queued member message drops, running member & owner finish.
    const close = await h.call('api', { method: 'PUT', url: `/api/p/feishu/bots/${b}/access`, body: { mode: 'owner' } });
    assert.equal(close.status, 200);
    assert.equal(close.data.binding.accessMode, 'owner');
    assert.equal((await row(h, 'mqueue')).status, 'dropped');
    assert.equal((await row(h, 'mrun')).status, 'submitted');

    release();
    await until(() => of('mrun').length === 1 && of('oqueue').length === 1, 'running member and owner answered');
    await sleep(400);
    answered('mrun', ['mqueue']);
    answered('oqueue', ['mqueue']);
    assert.deepEqual(of('mqueue'), []);
    assert.equal(await placed(h, b, 'mqueue'), false);
    if (kind === 'native') assert.equal(model.calls.includes('MSG-mqueue'), false);
    assert.equal(feishu.raw.length, 2);

    // Wait-free check: after switch is off, member is ignored again.
    assert.equal(await say(h, b, 'afteroff', 'hi', 'ou_member'), 'not_allowed');
    assert.equal(await row(h, 'afteroff'), undefined);

    await h.stop();
  });
}

test('external group pauses non-owner messages with warning, owner unaffected, and recovers after 10 minutes', async () => {
  const w = world();
  const h = await host(w, {
    NAMES: JSON.stringify([
      ['ou_owner', '甲'],
      ['ou_member', '乙'],
    ]),
  });
  const b = await bot(h, w, 'native');
  await h.call('api', { method: 'PUT', url: `/api/p/feishu/bots/${b}/access`, body: { mode: 'everyone' } });

  // Group turns external: member message is dropped and the binding records the group warning.
  await h.call('chat', { chatId: 'oc_1', info: { external: true, chatStatus: 'normal', name: '外部群' } });
  assert.equal(await say(h, b, 'ext_member', 'hi', 'ou_member'), 'accepted');
  await until(async () => (await row(h, 'ext_member'))?.status === 'dropped', 'member dropped on external group');
  const warnedBinding = await h.call('binding', { botId: b });
  assert.match(JSON.parse(warnedBinding.warnings).group ?? '', /外部群/);
  assert.equal(of('ext_member').length, 0);

  // Owner still runs normally.
  assert.equal(await say(h, b, 'ext_owner', 'hi', 'ou_owner'), 'accepted');
  await until(() => of('ext_owner').length === 1, 'owner answered while group external');
  answered('ext_owner');

  // Fix group back to internal and advance past the 10-minute cache TTL.
  await h.call('chat', { chatId: 'oc_1', info: { external: false, chatStatus: 'normal', name: '内部群' } });
  await h.call('advance', { ms: 10 * 60_000 + 1 });
  assert.equal(await say(h, b, 'recovered', 'hi', 'ou_member'), 'accepted');
  await until(() => of('recovered').length === 1, 'member answered after recovery');
  answered('recovered');
  const clearedBinding = await h.call('binding', { botId: b });
  assert.equal(JSON.parse(clearedBinding.warnings).group, undefined);

  await h.stop();
});
