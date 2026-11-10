import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/**
 * M-b (02-spec-memory §2): a conversation hit carries `c<conversationId>#e<entryId>` and `session_read` opens it
 * **by range**. The old reader called `transcript(…, 400)` and searched that page in memory, so a hit older than
 * the page (or older than the current topic) could never be opened — here the hit is entry #1 of 420.
 */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-session-read-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');

const ctx = BACKGROUND_CONTEXT;
const bot = platform.store.createBot({ name: 'AnchorBot' });
const other = platform.store.createBot({ name: 'OtherBot' });
const conversation = await platform.ensureDmThread(bot.id);
const conversationId = String(conversation.id);
const otherDm = String((await platform.ensureDmThread(other.id)).id);

const ENTRY_COUNT = 420;
const FIRST_NEEDLE = 'sessionreadfirstneedle';

await platform.harnessInstance.commit(async (tx) => {
  for (let i = 1; i <= ENTRY_COUNT; i += 1) {
    const text = i === 1 ? `最早的一条 ${FIRST_NEEDLE}` : `灌水第 ${i} 条消息`;
    await tx.appendEntry(conversation.id, {
      kind: 'pi.user',
      model: [{ role: 'user', content: [{ type: 'text', text }] }],
      data: { text, author: 'user' },
    } as never);
  }
}, ctx);

const ascending = await conversation.entries({ order: 'ascending' }, 1, undefined, ctx);
const firstEntryId = String(ascending.items[0]!.id);
const newest = await conversation.entries({ order: 'descending' }, 1, undefined, ctx);
const newestEntryId = String(newest.items[0]!.id);

// Index the two entries this file needs. Going through the live subscription would index all 420 through a
// 50ms timer — deterministic here matters more than realistic, and the mapping is the same one `live-view` uses.
platform.memoryDb.indexChunk({
  conversationId,
  entryId: firstEntryId,
  botId: bot.id,
  kind: 'user',
  ts: Date.now() - 60_000,
  text: `最早的一条 ${FIRST_NEEDLE}`,
});
platform.memoryDb.indexChunk({
  conversationId,
  entryId: newestEntryId,
  botId: bot.id,
  kind: 'user',
  ts: Date.now(),
  text: `灌水第 ${ENTRY_COUNT} 条消息`,
});

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('a hit on the oldest of 420 entries carries c<id>#e<id>, and session_read opens exactly that entry', async () => {
  const hits = await platform.searchMemory({
    conversationId,
    query: FIRST_NEEDLE,
    scope: 'conversations',
    via: 'tool',
  });
  assert.match(hits, new RegExp(`· \\[会话 c${conversationId}#e${firstEntryId}\\]`), hits);
  assert.match(hits, new RegExp(FIRST_NEEDLE));

  // The locator is what the tool description promises the model can split into two arguments.
  const locator = /· \[会话 c([^#\]]+)#e(\d+)\]/.exec(hits);
  assert.ok(locator, `hit has no locator: ${hits}`);

  // Proof that the range read replaced `transcript()`: the old path would throw here.
  const original = platform.transcript;
  platform.transcript = () => {
    throw new Error('session_read must not call transcript()');
  };
  try {
    const window = await platform.sessionRead({
      conversationId,
      targetConversationId: locator[1]!,
      aroundEntryId: locator[2]!,
      window: 12,
    });
    assert.match(window, new RegExp(FIRST_NEEDLE), window);
    assert.equal(
      window.split('\n\n').length,
      7,
      'half of 12 is 6, so the window is entries 1..7 at the head of the conversation',
    );
  } finally {
    platform.transcript = original;
  }
});

test('without entryId the newest window is returned; an unparsable or absent entryId says so instead of guessing', async () => {
  const newestWindow = await platform.sessionRead({ conversationId, targetConversationId: conversationId, window: 4 });
  assert.match(newestWindow, new RegExp(`灌水第 ${ENTRY_COUNT} 条消息`));

  const notANumber = await platform.sessionRead({
    conversationId,
    targetConversationId: conversationId,
    aroundEntryId: 'e42',
    window: 12,
  });
  assert.equal(notANumber, '没有找到该条目。');

  const beyondTheEnd = await platform.sessionRead({
    conversationId,
    targetConversationId: conversationId,
    aroundEntryId: String(Number(newestEntryId) + 500),
    window: 12,
  });
  assert.equal(beyondTheEnd, '没有找到该条目。', 'a miss must not fall back to "the newest 400 entries"');
});

test('session_read still refuses a conversation that belongs to another bot', async () => {
  const denied = await platform.sessionRead({
    conversationId: otherDm,
    targetConversationId: conversationId,
    aroundEntryId: firstEntryId,
    window: 12,
  });
  assert.equal(denied, '这个会话不属于你，无法读取。');
});
