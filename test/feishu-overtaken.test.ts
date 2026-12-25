/**
 * Something waits for Feishu, and meanwhile the bot is unbound, purged or scanned into another app. Whatever was
 * waiting must then write nothing, and "enable here" must not hand its credentials to anybody else.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { newApp, until } from './helpers/feishu-connect.js';
import { connected, data, HERE, nothingLeft, plainChinese, refusal, world } from './helpers/feishu-world.js';

const { getFeishuBinding, insertFeishuBinding, listFeishuCandidates } = await import('../src/db/feishu.js');
const { readFeishuSecret } = await import('../src/domain/feishu-secrets.js');
const { FEISHU_LINK_TEXT } = await import('../src/runtime/feishu/link.js');

const COPY = { hostname: 'host-copy', dataDir: data };
const GOOD = { external: false, chatStatus: 'normal', name: '家' };
type World = ReturnType<typeof world>;

/** Suspended (the bot left its group) in a copied data directory, so "enable here" has to read the group first. */
async function suspendedCopy(over: { groupReadMs?: number } = {}) {
  const w = world();
  const botId = w.bot();
  const { app } = await connected(w, botId);
  const connection = w.fake.open()[0]!;
  await connection.deliver({ messageId: `om_${botId}`, senderOpenId: app.ownerOpenId!, chatId: 'oc_home' });
  await connection.events.onGroupLost('oc_home', 'bot_removed');
  await w.link.stop();
  await w.service.stop();
  const copy = w.boot({ here: COPY, ...over });
  copy.link.start();
  await copy.link.sync(botId);
  assert.equal(getFeishuBinding(w.db, botId)?.status, 'suspended');
  w.fake.holdChats = true;
  return { w, botId, app, ...copy };
}
/** Starts "enable here" and waits until it is reading the group. The outcome is the refusal, or `undefined`. */
async function enabling(c: Awaited<ReturnType<typeof suspendedCopy>>) {
  const before = c.w.fake.heldChats.length;
  const outcome = c.link.enable(c.botId).then(() => undefined, (error: unknown) => error as { status: number; message: string });
  await until(() => c.w.fake.heldChats.length === before + 1, 'reading the group');
  return { outcome, answer: c.w.fake.heldChats[before]! };
}
const said = async (outcome: Promise<{ status: number; message: string } | undefined>) => {
  const error = await outcome;
  return error && [error.status, error.message];
};

for (const how of ['unbind', 'purge'] as const) {
  test(`enable overtaken by ${how}: the deleted credentials do not come back`, async () => {
    const c = await suspendedCopy();
    const enable = await enabling(c);
    if (how === 'unbind') await c.link.unbind(c.botId);
    else c.link.forgetBot(c.botId);
    enable.answer(GOOD);
    assert.deepEqual(await said(enable.outcome), [409, FEISHU_LINK_TEXT.changed]);
    plainChinese(FEISHU_LINK_TEXT.changed);
    nothingLeft(c.w, c.botId);
  });
}

test('enable overtaken by an unbind and a new scan: the new app keeps its credentials and state', async () => {
  const c = await suspendedCopy();
  const enable = await enabling(c);
  await c.link.unbind(c.botId);
  const started = await c.registrations.start(c.botId);
  const app = c.w.fake.scans.at(-1)!.confirm();
  await until(() => c.registrations.status(c.botId, started.sessionId)?.status === 'success', 'scanned again');
  enable.answer(GOOD);
  assert.deepEqual(await said(enable.outcome), [409, FEISHU_LINK_TEXT.changed]);
  assert.deepEqual(readFeishuSecret(c.botId), { appId: app.appId, appSecret: app.appSecret, enabledOn: COPY });
  const binding = getFeishuBinding(c.w.db, c.botId)!;
  assert.deepEqual([binding.appId, binding.status], [app.appId, 'waiting_group']);
  await c.link.stop();
});

test('enable overtaken by a change of group: refused, nothing recorded', async () => {
  const c = await suspendedCopy();
  const enable = await enabling(c);
  assert.equal(await c.service.rebind(c.botId, false), true);
  enable.answer(GOOD);
  assert.deepEqual(await said(enable.outcome), [409, FEISHU_LINK_TEXT.changed]);
  assert.deepEqual(readFeishuSecret(c.botId)?.enabledOn, HERE);
  assert.equal(getFeishuBinding(c.w.db, c.botId)?.status, 'waiting_group');
});

test('enable while an unbind is under way is refused at once', async () => {
  const c = await suspendedCopy();
  let letGo!: () => void;
  const waiting = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  const unbind = c.service.unbind.bind(c.service);
  let reached = false;
  c.service.unbind = async (id: string) => {
    reached = true;
    await waiting;
    await unbind(id);
  };
  const unbinding = c.link.unbind(c.botId);
  await until(() => reached, 'unbind is waiting');
  const error = await refusal(() => c.link.enable(c.botId));
  assert.deepEqual([error.status, error.message], [409, FEISHU_LINK_TEXT.unbinding]);
  letGo();
  await unbinding;
  nothingLeft(c.w, c.botId);
});

test('two enables at once: one that ends does not take the group read away from the other', async () => {
  const c = await suspendedCopy();
  c.w.fake.recheckCredentials = true;
  const [first, second] = [await enabling(c), await enabling(c)];
  first.answer('error');
  assert.deepEqual(await said(first.outcome), [409, FEISHU_LINK_TEXT.groupNotBack]);
  second.answer(GOOD);
  assert.equal(await said(second.outcome), undefined);
  assert.equal(getFeishuBinding(c.w.db, c.botId)?.status, 'active');
  assert.deepEqual(readFeishuSecret(c.botId)?.enabledOn, COPY);
  assert.equal(c.w.fake.open().length, 1);
  await c.link.stop();

  // Both succeed: the slower one finds the work done.
  const d = await suspendedCopy();
  const [a, b] = [await enabling(d), await enabling(d)];
  a.answer(GOOD);
  assert.equal(await said(a.outcome), undefined);
  b.answer(GOOD);
  assert.equal(await said(b.outcome), undefined);
  assert.equal(getFeishuBinding(d.w.db, d.botId)?.status, 'active');
  assert.equal(d.w.fake.open().length, 1);
  await d.link.stop();
});

const message = (appId: string) => ({ appId, chatId: 'oc_home', uuid: 'u1', content: { kind: 'markdown' as const, markdown: '不该发出去' } });

test('enable: the credentials serve the group read only, nothing can be sent with them', async () => {
  const c = await suspendedCopy();
  // What the message service sends with.
  const transport = await c.link.platform();
  // The confirmation of the binding went out before; only what follows counts.
  c.w.fake.sent.length = 0;
  const enable = await enabling(c);
  await assert.rejects(transport.send(message(c.app.appId)), /no credentials/);
  await assert.rejects(transport.chatInfo(c.app.appId, 'oc_home'), /no credentials/);
  assert.deepEqual(c.w.fake.sent, []);
  enable.answer(GOOD);
  assert.equal(await said(enable.outcome), undefined);
  // Enabled now: sending works.
  await transport.send({ ...message(c.app.appId), content: { kind: 'markdown', markdown: '可以发' } });
  assert.deepEqual(c.w.fake.sent, ['可以发']);
  await c.link.stop();
});

test('enable: a group read that never answers ends, and takes its credentials with it', async () => {
  const c = await suspendedCopy({ groupReadMs: 30 });
  const transport = await c.link.platform();
  const enable = await enabling(c);
  const late = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1_000));
  assert.deepEqual(await said(Promise.race([enable.outcome, late])), [503, FEISHU_LINK_TEXT.groupTimeout]);
  plainChinese(FEISHU_LINK_TEXT.groupTimeout);
  await assert.rejects(transport.send(message(c.app.appId)), /no credentials/);
  // An answer after that changes nothing.
  enable.answer(GOOD);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(readFeishuSecret(c.botId)?.enabledOn, HERE);
  assert.equal(getFeishuBinding(c.w.db, c.botId)?.status, 'suspended');
  assert.equal(c.w.fake.open().length, 0);
});

// ---------------------------------------------------------------- a message whose lookups are still running

const mention = (over: object) => ({
  messageId: 'om_late', chatId: 'oc_old', chatType: 'group', senderType: 'user', senderOpenId: 'ou_stranger_9999',
  mentionedBot: true, text: '在吗', attachments: 0, unsupported: false, ...over,
});
const removals = {
  forgetBot: async (w: World, botId: string) => w.service.forgetBot(botId),
  unbind: async (w: World, botId: string) => await w.service.unbind(botId),
};
const rows = (w: World, table: string) => (w.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

for (const [how, remove] of Object.entries(removals)) {
  test(`${how} while a message is being looked up: no candidate, message or binding is left`, async () => {
    for (const senderOpenId of ['ou_stranger_9999', 'ou_owner_abcd1234']) {
      const w = world();
      const botId = w.bot();
      await connected(w, botId);
      w.fake.holdChats = true;
      const handled = w.service.onMessage(botId, mention({ senderOpenId }));
      await until(() => w.fake.heldChats.length === 1, 'looking up');
      await remove(w, botId);
      w.fake.heldChats[0]!(GOOD);
      await handled;
      // Delivered again afterwards: nothing is bound, nothing is stored.
      assert.equal(await w.service.onMessage(botId, mention({ senderOpenId })), 'no_binding');
      assert.deepEqual([rows(w, 'feishu_bind_candidates'), rows(w, 'feishu_messages'), rows(w, 'feishu_bindings')], [0, 0, 0]);
      await w.link.stop();
    }
  });

  for (const waitsFor of ['the name', 'the group', 'an external group'] as const) {
    test(`${how} and a new app while the owner's first @ waits for ${waitsFor}: the new app is not bound by it`, async () => {
      const w = world();
      const botId = w.bot();
      await connected(w, botId);
      let named!: () => void;
      if (waitsFor === 'the name') {
        w.fake.nameGate = new Promise((resolve) => {
          named = resolve;
        });
      } else w.fake.holdChats = true;
      const handled = w.service.onMessage(botId, mention({ senderOpenId: 'ou_owner_abcd1234' }));
      if (waitsFor !== 'the name') await until(() => w.fake.heldChats.length === 1, 'looking up');
      await remove(w, botId);
      const app = newApp('ou_owner_in_new_app');
      insertFeishuBinding(w.db, { botId, appId: app.appId, botOpenId: 'ou_bot_1111', expectedOwnerOpenId: app.ownerOpenId!, now: w.clock.at });
      if (waitsFor === 'the name') named();
      else w.fake.heldChats[0]!(waitsFor === 'the group' ? GOOD : { ...GOOD, external: true });
      assert.equal(await handled, 'lost');
      const b = getFeishuBinding(w.db, botId)!;
      assert.deepEqual(
        [b.appId, b.status, b.chatId, b.ownerOpenId, b.expectedOwnerOpenId, b.lastError],
        [app.appId, 'waiting_group', '', '', 'ou_owner_in_new_app', ''],
      );
      assert.equal(rows(w, 'feishu_messages'), 0);
      await w.link.stop();
    });
  }

  test(`${how} and a new app while a candidate is being confirmed: the new app is not bound by it`, async () => {
    const w = world();
    const botId = w.bot();
    await connected(w, botId);
    await w.service.onMessage(botId, mention({ messageId: 'om_pick' }));
    assert.equal(listFeishuCandidates(w.db, botId, 0).length, 1);
    w.fake.holdChats = true;
    const confirmed = w.service.confirmCandidate(botId, 'om_pick');
    await until(() => w.fake.heldChats.length === 1, 'looking up');
    await remove(w, botId);
    const app = newApp();
    insertFeishuBinding(w.db, { botId, appId: app.appId, botOpenId: 'ou_bot_1111', expectedOwnerOpenId: '', now: w.clock.at });
    w.fake.heldChats[0]!(GOOD);
    assert.equal(await confirmed, 'gone');
    assert.deepEqual([getFeishuBinding(w.db, botId)?.status, getFeishuBinding(w.db, botId)?.ownerOpenId], ['waiting_group', '']);
    await w.link.stop();
  });
}
