import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// `src/config.ts` reads the data dir when it is first imported, so both knobs must be set before the
// dynamic import below. `PI_BOT_NO_SERVE` keeps `src/server.ts` from binding a port: this test drives the
// Hono app in-process with `app.request()`, it never listens.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-entries-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const bot = platform.store.createBot({ name: 'Hist' });
const named = platform.store.listBots().find((entry) => entry.name === 'Hist') ?? bot;
const conversation = await platform.ensureDmThread(named.id);
const conversationId = String(conversation.id);

/** Append one visible chat entry straight to the conversation, no model involved. */
async function appendChat(text: string, role: 'user' | 'assistant') {
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversation.id, {
      kind: 'app.chat',
      model: [{ role, content: [{ type: 'text', text }] }],
      data: { text, author: role },
    } as never);
  }, BACKGROUND_CONTEXT);
}

type Page = { entries: Array<{ id: string; text: string; role: string }>; nextCursor: string | null; prevCursor: string | null };

const page = async (query: string): Promise<Page> => {
  const response = await app.request(`/api/threads/${conversationId}/entries?${query}`);
  assert.equal(response.status, 200, `GET /entries?${query} -> ${response.status}`);
  return (await response.json()) as Page;
};

const pageIds = async (query: string): Promise<string[]> => (await page(query)).entries.map((entry) => entry.id);

// Topic 1: five entries, then a reset, then topic 2: two entries. Everything before the reset must stay
// reachable through /entries while the transcript (which reads `context()`) ends at the reset.
await appendChat('t1-u1', 'user');
await appendChat('t1-a1', 'assistant');
await appendChat('t1-u2', 'user');
await appendChat('t1-a2', 'assistant');
await appendChat('t1-u3', 'user');

test('reset hides the previous topic from the transcript but not from /entries', async () => {
  const reset = await app.request(`/api/threads/${conversationId}/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(reset.status, 200, 'POST /reset');

  await appendChat('t2-u1', 'user');
  await appendChat('t2-a1', 'assistant');

  // The chat window is still the current topic only: the reset divider, then topic 2.
  const thread = await app.request(`/api/threads/${conversationId}`);
  assert.equal(thread.status, 200);
  const transcript = (await thread.json()) as { entries: Array<{ text: string; role: string }> };
  const transcriptTexts = transcript.entries.map((entry) => entry.text);
  assert.equal(transcriptTexts.includes('t1-u1'), false, 'transcript must not reach behind the reset');
  assert.deepEqual(transcriptTexts, ['上下文已重置', 't2-u1', 't2-a1']);

  // The raw history keeps it, so the read-back view can show it.
  const latest = await page('limit=200');
  assert.deepEqual(
    latest.entries.map((entry) => entry.text),
    ['t1-u1', 't1-a1', 't1-u2', 't1-a2', 't1-u3', '上下文已重置', 't2-u1', 't2-a1'],
    'chronological, oldest first, reset hidden entries included',
  );
});

test('paging walks toward older entries until the beginning', async () => {
  const first = await page('limit=2');
  assert.equal(first.entries.length, 2);
  assert.deepEqual(first.entries.map((entry) => entry.text), ['t2-u1', 't2-a1'], 'first page is the newest slice');
  assert.equal(first.prevCursor, null, 'nothing newer than the first page');
  assert.ok(first.nextCursor, 'more history exists');

  const seen = [...first.entries.map((entry) => entry.text)];
  let cursor: string | null = first.nextCursor;
  let pages = 1;
  while (cursor) {
    const next: Page = await page(`limit=2&cursor=${encodeURIComponent(cursor)}`);
    pages += 1;
    seen.unshift(...next.entries.map((entry) => entry.text));
    cursor = next.nextCursor;
    assert.ok(pages < 20, 'paging terminates');
  }
  assert.equal(cursor, null, 'the last page reports no continuation');
  assert.deepEqual(seen, ['t1-u1', 't1-a1', 't1-u2', 't1-a2', 't1-u3', '上下文已重置', 't2-u1', 't2-a1']);
  assert.equal(new Set(seen).size, seen.length, 'pages never overlap');
});

test('around anchors the page at that entry and reports a newer-side cursor', async () => {
  const all = await page('limit=200');
  const anchor = all.entries.find((entry) => entry.text === 't1-u2')!;

  const anchored = await page(`around=${anchor.id}&limit=3`);
  assert.deepEqual(
    anchored.entries.map((entry) => entry.text),
    ['t1-u2', 't1-a2', 't1-u3'],
    'the page starts at the anchor and reads forward',
  );
  assert.ok(anchored.prevCursor, 'there are newer entries, so prevCursor is present');

  // The derived prevCursor really walks toward newer entries, from the page boundary.
  const newer = await page(`limit=3&cursor=${encodeURIComponent(anchored.prevCursor!)}`);
  assert.deepEqual(newer.entries.map((entry) => entry.text), ['上下文已重置', 't2-u1', 't2-a1']);

  // The anchor's own nextCursor walks toward older entries.
  assert.ok(anchored.nextCursor);
  const older = await page(`limit=3&cursor=${encodeURIComponent(anchored.nextCursor!)}`);
  assert.deepEqual(older.entries.map((entry) => entry.text), ['t1-u1', 't1-a1'], 'chronological, oldest first');
  assert.equal(older.nextCursor, null, 'the oldest entry has nothing before it');
});

test('an unknown or malformed around is a 400, never an empty page', async () => {
  const missing = await app.request(`/api/threads/${conversationId}/entries?around=999999999`);
  assert.equal(missing.status, 400);
  assert.equal(((await missing.json()) as { code?: string }).code, 'entry_not_found');

  const malformed = await app.request(`/api/threads/${conversationId}/entries?around=abc`);
  assert.equal(malformed.status, 400);
  assert.equal(((await malformed.json()) as { code?: string }).code, 'entry_not_found');
});

test('bad paging parameters are rejected with a code', async () => {
  const badCursor = await app.request(`/api/threads/${conversationId}/entries?cursor=not-a-cursor`);
  assert.equal(badCursor.status, 400);
  assert.equal(((await badCursor.json()) as { code?: string }).code, 'invalid_cursor');

  const both = await app.request(`/api/threads/${conversationId}/entries?cursor=abc&around=1`);
  assert.equal(both.status, 400);
  assert.equal(((await both.json()) as { code?: string }).code, 'invalid_query');

  const badLimit = await app.request(`/api/threads/${conversationId}/entries?limit=0`);
  assert.equal(badLimit.status, 400);
  assert.equal(((await badLimit.json()) as { code?: string }).code, 'invalid_limit');

  const unknownThread = await app.request('/api/threads/999999/entries');
  assert.equal(unknownThread.status, 404);
  assert.equal(((await unknownThread.json()) as { code?: string }).code, 'conversation_not_found');
});

test('limit is capped, not rejected', async () => {
  const capped = await page('limit=100000');
  assert.equal(capped.entries.length, 8, 'everything there is, well under the cap');
});

test('ts comes from the writer (`data.at`), seq is the durable ordering key', async () => {
  // Entries seeded straight into storage carry no `at`: they must report no time rather than a fake one,
  // and they must still be orderable.
  const seeded = await page('limit=200');
  for (const entry of seeded.entries) {
    assert.equal(entry.ts, 0, 'no data.at → no time');
    assert.equal(entry.seq, Number(entry.id), 'seq is the entry id');
  }
  const seqs = seeded.entries.map((entry) => entry.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'seq is strictly increasing');

  // A real write through the platform: `reportToUser` appends an `app.work-progress` with `at` (C1-d / D148).
  const before = Date.now();
  await platform.reportToUser({ fromBotId: named.id, conversationId, text: '带时间戳的写入' });
  const after = Date.now();

  const latest = await page('limit=1');
  assert.equal(latest.entries.length, 1);
  assert.equal(latest.entries[0].role, 'work-progress');
  assert.equal(latest.entries[0].ts >= before && latest.entries[0].ts <= after, true, 'ts is the write time');
  assert.equal(latest.entries[0].seq > Math.max(...seqs), true, 'the new entry sorts after everything recorded before it');
});
