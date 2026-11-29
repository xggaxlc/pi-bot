import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-subscribe-'));
process.env.PI_BOT_DATA = data;

const unhandled: unknown[] = [];
process.on('unhandledRejection', (reason) => unhandled.push(reason));

const { createPlatform, Platform } = await import('../src/cli/create-platform.js');
const platform = createPlatform();

before(async () => {
  await platform.start();
});

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const subscriptions = () => (platform as unknown as { subscriptions: Map<string, unknown> }).subscriptions;

test('subscribing to a conversation that does not exist cleans up and never rejects', async () => {
  const before = subscriptions().size;
  platform.subscribe('999999');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(unhandled.length, 0, `no unhandled rejection, got ${String(unhandled[0])}`);
  assert.equal(subscriptions().size, before, 'the failed subscription entry must be removed');
});

test('a real subscription receives appended entries', async () => {
  platform.store.createBot({ name: 'Sub' });
  const bot = platform.store.listBots().find((entry) => entry.name === 'Sub')!;
  const conversation = await platform.ensureDmThread(bot.id);
  const conversationId = String(conversation.id);
  const texts: string[] = [];
  platform.subscribe(conversationId, {
    onEntries: (entries) => texts.push(...entries.map((entry) => entry.text)),
    onLive: () => {},
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversation.id, {
      kind: 'pi.user',
      model: [{ role: 'user', content: '订阅测试消息' }],
      data: { text: '订阅测试消息' },
    } as never);
  }, BACKGROUND_CONTEXT);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(texts, ['订阅测试消息']);
  assert.equal(unhandled.length, 0);
});

test('platform.unsubscribe(conversationId) stops watch and drops subscription', async () => {
  platform.store.createBot({ name: 'Unsub' });
  const bot = platform.store.listBots().find((entry) => entry.name === 'Unsub')!;
  const conversation = await platform.ensureDmThread(bot.id);
  const conversationId = String(conversation.id);

  platform.subscribe(conversationId);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(subscriptions().has(conversationId), true);

  platform.unsubscribe(conversationId);
  assert.equal(subscriptions().has(conversationId), false, 'subscription must be removed after unsubscribe');
});

test('pinned subscriber + SSE listener disconnecting keeps subscription alive; unsubscribe() stops pinned subscriptions', async () => {
  platform.store.createBot({ name: 'PinnedBot' });
  const bot = platform.store.listBots().find((entry) => entry.name === 'PinnedBot')!;
  const conversation = await platform.ensureDmThread(bot.id);
  const conversationId = String(conversation.id);

  // ensureDmThread already pinned it; calling subscribe without listener is also a pinned subscriber.
  const disposePinned = platform.subscribe(conversationId);
  const disposeSse = platform.subscribe(conversationId, { onEntries: () => {}, onLive: () => {} });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(subscriptions().has(conversationId), true);

  // Disconnecting the SSE listener must keep the pinned subscription alive.
  disposeSse();
  assert.equal(subscriptions().has(conversationId), true, 'pinned subscription must stay alive after SSE disconnect');

  // Calling the pinned disposer also keeps it alive.
  disposePinned();
  assert.equal(subscriptions().has(conversationId), true, 'pinned subscription stays alive until unsubscribe()');

  // Unsubscribe unconditionally stops pinned subscriptions.
  platform.unsubscribe(conversationId);
  assert.equal(subscriptions().has(conversationId), false, 'unsubscribe() must stop pinned subscriptions');
});

test('SSE-only subscribers stop subscription when last listener disconnects even on second/reused subscribe path', async () => {
  platform.store.createBot({ name: 'SseOnlyBot' });
  const bot = platform.store.listBots().find((entry) => entry.name === 'SseOnlyBot')!;
  const conversation = await platform.ensureDmThread(bot.id);
  const conversationId = String(conversation.id);

  // Clear the implicit DM pin from ensureDmThread so we can test SSE-only lifecycle cleanly.
  platform.unsubscribe(conversationId);
  assert.equal(subscriptions().has(conversationId), false);

  const dispose1 = platform.subscribe(conversationId, { onEntries: () => {}, onLive: () => {} });
  const dispose2 = platform.subscribe(conversationId, { onEntries: () => {}, onLive: () => {} });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(subscriptions().has(conversationId), true);

  // Disconnecting first SSE listener leaves second listener active.
  dispose1();
  assert.equal(subscriptions().has(conversationId), true, 'subscription stays active while second SSE listener remains');

  // Disconnecting the second (reused-path) SSE listener stops and removes the subscription.
  dispose2();
  assert.equal(subscriptions().has(conversationId), false, 'subscription must stop when last SSE listener disconnects');
});

test('SSE listener first, pinned subscriber added later: SSE disconnect keeps the pinned watch receiving entries', async () => {
  platform.store.createBot({ name: 'SseThenPinBot' });
  const bot = platform.store.listBots().find((entry) => entry.name === 'SseThenPinBot')!;
  const conversation = await platform.ensureDmThread(bot.id);
  const conversationId = String(conversation.id);

  // Drop the implicit DM pin so the browser connection is the one that opens the subscription.
  platform.unsubscribe(conversationId);
  assert.equal(subscriptions().has(conversationId), false);

  const disposeSse = platform.subscribe(conversationId, { onEntries: () => {}, onLive: () => {} });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const opened = subscriptions().get(conversationId) as { seen: Set<string>; pinned: boolean } | undefined;
  assert.ok(opened, 'the SSE listener opened the subscription');
  assert.equal(opened.pinned, false);

  // A resident watch arrives on the existing (reused) path.
  platform.subscribe(conversationId);
  assert.equal(opened.pinned, true, 'reused path must mark the subscription pinned');

  disposeSse();
  assert.equal(subscriptions().get(conversationId), opened, 'same subscription stays after the browser disconnects');

  const seenBefore = new Set(opened.seen);
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversation.id, {
      kind: 'pi.user',
      model: [{ role: 'user', content: '常驻观察仍在收' }],
      data: { text: '常驻观察仍在收' },
    } as never);
  }, BACKGROUND_CONTEXT);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const fresh = [...opened.seen].filter((id) => !seenBefore.has(id));
  assert.equal(fresh.length, 1, 'the pinned watch still processes appended entries after the SSE listener left');

  platform.unsubscribe(conversationId);
  assert.equal(subscriptions().has(conversationId), false);
  assert.equal(unhandled.length, 0);
});
