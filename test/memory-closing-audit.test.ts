import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// In-process server + throwaway data dir; no listener, no network (same harness as `topics.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-memory-closing-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
// The instruction is a constant in `threads.ts` and the prompt is built from it, so this test fails if either
// half is removed — it is not a copy of the string.
const { CLOSING_MEMORY_INSTRUCTION } = await import('../src/runtime/threads.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const bot = platform.store.createBot({ name: 'MemBot' });

const searchEvents = (): { op: string; owner: string; before: string; after: string; source: string }[] =>
  platform.memoryDb.db
    .prepare('SELECT op, owner, before, after, source FROM memory_events WHERE op = ? ORDER BY id')
    .all('search') as { op: string; owner: string; before: string; after: string; source: string }[];

test('the prompt every run gets carries the closing memory instruction, right after the delivery rule', () => {
  // This is the exact object `threads.applyThread` writes into the agent doc; the system prompt is built from
  // it, so asserting here asserts what the model reads (a task runs in the target bot's DM — the `kind: 'task'`
  // branch is legacy only).
  const change = platform.threadService.agentChangeFor(platform.store.getBot(bot.id)!, {
    kind: 'dm',
    title: 'MemBot',
    depth: 0,
  });
  const instructions = String(change.instructions);

  assert.ok(instructions.includes(CLOSING_MEMORY_INSTRUCTION), 'the closing memory line is in the prompt');
  const closingAt = instructions.indexOf('收尾给结论');
  const memoryAt = instructions.indexOf(CLOSING_MEMORY_INSTRUCTION);
  assert.ok(closingAt >= 0, 'the delivery rule is still there');
  assert.ok(memoryAt > closingAt, 'the memory line sits right after the delivery rule');
  // The generic `<memory-guide>` section is not part of `instructions` — it is a plugin section. Both reach the
  // model only if the memory plugin is installed for this thread, so pin that too.
  assert.ok(!instructions.includes('<memory-guide>'), 'the guide is a section, not part of instructions');
  assert.ok(
    (change.extensions ?? []).some((extension: { name?: string }) => extension.name === 'memory'),
    'the memory plugin (and therefore its guide section) is installed for this thread',
  );
});

test('a search records exactly one audit row with the counts and without the query', async () => {
  const conversation = await platform.ensureDmThread(bot.id);
  const conversationId = String(conversation.id);
  const before = searchEvents().length;

  await platform.searchMemory({
    conversationId,
    query: '派发前到底查没查记忆 QUERYMARKER',
    scope: 'all',
    limit: 5,
  });

  const events = searchEvents();
  assert.equal(events.length, before + 1, 'one row per search, not one per hit');

  const event = events.at(-1)!;
  assert.equal(event.owner, bot.id, 'attributed to the bot that searched');
  // The query is user text: it must never be stored. `before`/`after` are the only columns that could hold it.
  assert.equal(event.before, '', 'before stays empty');
  assert.equal(event.after, '', 'after stays empty');
  assert.ok(!JSON.stringify(event).includes('QUERYMARKER'), 'the query text is nowhere in the row');
  // Counts ride in `source`, because the table has no numeric column for them and the schema must not change.
  assert.match(event.source, /^memory_search hits=\d+ docs=\d+ chunks=\d+ scope=all$/);
});

test('a search row cannot be undone into an empty memory file', async () => {
  await platform.searchMemory({ conversationId: String((await platform.ensureDmThread(bot.id)).id), query: '撤销守卫' });
  const searchId = Number(
    (platform.memoryDb.db.prepare("SELECT MAX(id) AS id FROM memory_events WHERE op = 'search'").get() as { id: number }).id,
  );

  const result = platform.memory.undo(searchId, { botId: 'user', source: 'test' });
  assert.equal(result.ok, false, 'a read is not a change');
  assert.match(result.message, /search/);
});
