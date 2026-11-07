import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// In-process server + throwaway data dir; no listener, no network, no model call (same harness as `topics.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-transcript-compaction-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

const bot = platform.store.createBot({ name: 'Transcript' });
const dm = await platform.ensureDmThread(bot.id);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** Append one chat entry the way the write path does; returns its id (the `seq` the UI sorts by). */
async function add(text: string, role: 'user' | 'assistant' = 'user'): Promise<string> {
  const record = await platform.harnessInstance.commit(
    async (tx) =>
      tx.appendEntry(dm.id, {
        kind: 'app.chat',
        model: [{ role, content: [{ type: 'text', text }] }],
        data: { text, author: role, at: Date.now() },
      } as never),
    BACKGROUND_CONTEXT,
  );
  return String(record.id);
}

/**
 * Write a compaction summary the way the compaction task does: appended at the tail, `head` = the first kept
 * entry. Only the real shape makes `context()` hide the earlier entries, which is what the red check needs.
 * A model-driven `Conversation.compact()` would cost a request and produce the same record.
 */
async function compact(firstKeptId: string): Promise<void> {
  await platform.harnessInstance.commit(
    async (tx) =>
      tx.appendEntry(dm.id, {
        kind: 'pi.compaction',
        head: Number(firstKeptId),
        model: [{ role: 'user', content: [{ type: 'text', text: '早期对话的摘要' }] }],
        data: { reason: 'manual' },
      } as never),
    BACKGROUND_CONTEXT,
  );
}

const reset = async (): Promise<void> => {
  const response = await app.request(`/api/threads/${dm.id}/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(response.status, 200, 'POST /reset');
};

const texts = (entries: Array<{ text: string }>) => entries.map((entry) => entry.text);

test('a compaction does not hide the messages before it', async () => {
  await add('第一句');
  await add('第二句');
  await add('第三句');
  const kept = await add('压缩后的第四句', 'assistant');
  await add('压缩后的第五句');
  await compact(kept);

  const entries = await platform.transcript(String(dm.id));
  assert.equal(entries.length, 6, '5 messages + the divider: compaction is not a topic boundary');
  assert.deepEqual(
    texts(entries.filter((entry) => entry.role !== 'divider')),
    ['第一句', '第二句', '第三句', '压缩后的第四句', '压缩后的第五句'],
    'the three messages written before the compaction are still in the window, in order',
  );

  const divider = entries.find((entry) => entry.kind === 'app.compaction');
  assert.ok(divider, 'the compaction entry is still part of the transcript');
  assert.equal(divider?.role, 'divider');
  assert.equal(divider?.text, '早期对话的摘要', 'the summary still rides on the divider (it opens in a dialog)');
  // Display order: the divider goes in front of the entry it kept (`anchorSeq`, D39), not after it.
  const index = entries.findIndex((entry) => entry.kind === 'app.compaction');
  assert.equal(entries[index + 1]?.id, kept, 'the divider sits immediately before the first entry it kept');

  // Everything except the divider is in `seq` order (never `ts`); the divider is the documented exception.
  const seqs = entries.filter((entry) => entry.role !== 'divider').map((entry) => Number(entry.seq));
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'messages come back in id order');
});

test('a reset still starts a new topic: nothing before it is returned', async () => {
  await reset();
  await add('重置后的一句');

  const entries = await platform.transcript(String(dm.id));
  assert.equal(entries.length, 2, 'the reset divider plus the one message after it');
  assert.equal(entries[0].role, 'divider', 'the window starts at the reset entry');
  assert.equal(entries[0].kind, 'pi.reset');
  assert.deepEqual(texts(entries).slice(1), ['重置后的一句']);
  assert.doesNotMatch(texts(entries).join('\n'), /第一句|压缩后的/, 'nothing from before the reset leaks through');
});

test('a topic longer than the limit is windowed, and says so', async () => {
  const limit = 20;
  for (let i = 0; i < limit + 10; i += 1) await add(`窗口消息 ${i}`);

  const window = await platform.transcriptWindow(String(dm.id), limit);
  assert.equal(window.entries.length, limit, 'the newest `limit` entries');
  assert.equal(window.truncated, true, 'the caller is told that older messages exist');
  assert.match(window.entries[window.entries.length - 1].text, new RegExp(`窗口消息 ${limit + 9}$`), 'the newest one is last');
  assert.doesNotMatch(window.entries[0].text, /窗口消息 0$/, 'the oldest messages are the ones dropped');

  // A topic that fits is not marked truncated, and `transcript()` keeps its plain-list shape.
  const all = await platform.transcript(String(dm.id), 1000);
  assert.equal(all.length, limit + 12, 'reset divider + the message after it + the 30 window messages');
  const plain = await platform.transcript(String(dm.id), limit);
  assert.deepEqual(texts(plain), texts(window.entries), 'transcript() is transcriptWindow().entries');
});
