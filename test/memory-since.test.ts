import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// In-process server, throwaway data dir (same harness as `topics.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-memory-since-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');

platform.store.createBot({ name: 'Memo' });
const bot = platform.store.listBots().find((entry) => entry.name === 'Memo')!;
const conversation = await platform.ensureDmThread(bot.id);
const conversationId = String(conversation.id);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Append one chat entry. Usage passes `at`, which the write path stores in `data.at`. Assistant output and
 * tool results are written by the harness itself and carry no `at`, so `ThreadEntry.ts` stays 0 — that is
 * the shape this file exercises.
 */
const append = async (role: 'user' | 'assistant', text: string, at?: number) => {
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversation.id, {
      kind: role === 'assistant' ? 'pi.assistant' : 'pi.user',
      model: [{ role, content: [{ type: 'text', text }] }],
      data: at === undefined ? { text, author: role } : { text, author: role, at },
    } as never);
  }, BACKGROUND_CONTEXT);
};

/** Chunks are indexed through the live subscription and written by a 50ms timer: poll, do not guess. */
const searchWhenIndexed = async (query: string, since?: number): Promise<string> => {
  let last = '';
  for (let attempt = 0; attempt < 60; attempt += 1) {
    last = await platform.searchMemory({ conversationId, query, scope: 'conversations', since });
    // A hit line starts with `· [会话 …]`; «没有找到» only means "not indexed yet" while we wait.
    if (last.includes('[会话')) return last;
    await sleep(50);
  }
  return last;
};

const OLD_USER_AT = Date.now() - 120_000; // two minutes ago: a real `at`, genuinely older than `since`

// Indexing runs from the conversation subscription, exactly like production.
platform.subscribe(conversationId);
await sleep(200);
// 两条词文等长（43 字符）：Phase 0 融合排序后 bm25 相关度打平，顺序才真正由时间衰减决定（下面第二条用例）。
await append('user', 'userneedle sharedterm older message plus ok', OLD_USER_AT);
await append('assistant', 'assistantneedle sharedterm generated answer');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('an assistant entry without data.at is still found with since (chunk ts = indexing time)', async () => {
  const since = Date.now() - 60_000; // newer than the user message, older than the moment of indexing
  const hits = await searchWhenIndexed('sharedterm', since);
  assert.match(hits, /generated answer/, 'the assistant chunk must survive a `since` filter');
  assert.doesNotMatch(hits, /older message/, 'the user chunk really is older than `since`, so it stays out');
});

test('without since, the fresher assistant chunk sorts ahead of the older user chunk', async () => {
  const all = await searchWhenIndexed('sharedterm');
  assert.match(all, /older message/);
  assert.match(all, /generated answer/);
  assert.equal(
    all.indexOf('generated answer') < all.indexOf('older message'),
    true,
    'ordering follows the chunk time, so assistant output is not pushed behind older user messages',
  );
});
