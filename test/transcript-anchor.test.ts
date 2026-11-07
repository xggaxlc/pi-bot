import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// In-process server + throwaway data dir; no listener, no network, no model call (same harness as `topics.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-transcript-anchor-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

const bot = platform.store.createBot({ name: 'Anchor' });
const dm = await platform.ensureDmThread(bot.id);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

async function add(text: string, conversation = dm.id): Promise<string> {
  const record = await platform.harnessInstance.commit(
    async (tx) =>
      tx.appendEntry(conversation, {
        kind: 'app.chat',
        model: [{ role: 'user', content: [{ type: 'text', text }] }],
        data: { text, author: 'user', at: Date.now() },
      } as never),
    BACKGROUND_CONTEXT,
  );
  return String(record.id);
}

/** A compaction summary as the compaction task writes it: appended at the tail, `head` = first kept entry. */
async function compact(firstKeptId: string, conversation = dm.id): Promise<void> {
  await platform.harnessInstance.commit(
    async (tx) =>
      tx.appendEntry(conversation, {
        kind: 'pi.compaction',
        head: Number(firstKeptId),
        model: [{ role: 'user', content: [{ type: 'text', text: `摘要@${firstKeptId}` }] }],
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

const texts = (entries: Array<{ text: string; role: string }>) =>
  entries.map((entry) => (entry.role === 'divider' ? `<divider:${entry.text}>` : entry.text));

const dividerIndexes = (entries: Array<{ role: string; kind: string }>) =>
  entries.map((entry, index) => (entry.role === 'divider' && entry.kind === 'app.compaction' ? index : -1)).filter((index) => index >= 0);

test('a compaction divider renders immediately before the entry it kept', async () => {
  await add('第一条');
  await add('第二条');
  const third = await add('第三条'); // the compaction keeps this one
  await add('第四条');
  await add('第五条');
  await compact(third);

  const entries = await platform.transcript(String(dm.id));
  const dividers = dividerIndexes(entries);
  assert.equal(dividers.length, 1);
  assert.equal(dividers[0], 2, 'the line lands where the context was cut, not at the end');
  assert.equal(entries[3].text, '第三条', 'right above the first kept message');
  assert.equal(entries[2].anchorSeq, Number(third), 'the divider carries the kept entry its seq');
});

test('a compaction without a usable head falls back to its own position', async () => {
  // Old data: the harness wrote the summary without `head` (nothing to anchor to).
  await platform.harnessInstance.commit(
    async (tx) =>
      tx.appendEntry(dm.id, {
        kind: 'pi.compaction',
        model: [{ role: 'user', content: [{ type: 'text', text: '没有 head 的摘要' }] }],
        data: { reason: 'manual' },
      } as never),
    BACKGROUND_CONTEXT,
  );

  const entries = await platform.transcript(String(dm.id));
  const legacy = entries.find((entry) => entry.text === '没有 head 的摘要');
  assert.ok(legacy, 'the divider is still there — never dropped, never thrown');
  assert.equal(legacy?.anchorSeq, undefined, 'no anchor when there is nothing to anchor to');
  assert.equal(entries[entries.length - 1].text, '没有 head 的摘要', 'it keeps its own position (the tail)');
});

test('two compactions anchor independently', async () => {
  await reset();
  const first = await add('新话题 A');
  await add('新话题 B');
  await compact(first); // boundary: before A
  const third = await add('新话题 C');
  await compact(third); // boundary: before C

  const entries = await platform.transcript(String(dm.id));
  const dividers = dividerIndexes(entries);
  assert.equal(dividers.length, 2, 'both lines are present');
  assert.deepEqual(
    dividers.map((index) => entries[index + 1].text),
    ['新话题 A', '新话题 C'],
    'each line sits before its own first kept entry',
  );
});

/**
 * The previous implementation: read forward from the oldest entry and cut at the last `pi.reset`. Kept here as
 * the reference the reverse scan must match exactly (D39). It costs a full scan of the topic, which is the
 * reason the production path scans backwards.
 */
async function forwardScan(conversationId: string, limit: number): Promise<{ ids: string[]; messages: string[]; truncated: boolean }> {
  const conversation = await platform.harnessInstance.conversation(Number(conversationId), BACKGROUND_CONTEXT);
  assert.ok(conversation);
  const records: Array<{ id: number; kind: string }> = [];
  let cursor: unknown;
  for (let page = 0; page < 50; page += 1) {
    const chunk = await conversation!.entries({ order: 'ascending' }, 200, cursor as never, BACKGROUND_CONTEXT);
    records.push(...chunk.items);
    cursor = chunk.next;
    if (!cursor) break;
  }
  let start = 0;
  for (let i = records.length - 1; i >= 0; i -= 1) if (records[i].kind === 'pi.reset') { start = i; break; }
  const entries = records.slice(start).map((record) => String(record.id));
  const truncated = entries.length > limit;
  const kept = truncated ? entries.slice(-limit) : entries;
  return { ids: kept, messages: kept.filter((id) => !dividerIds.has(id)), truncated };
}

/** Which ids are compaction dividers (the reference needs this to compare message sets). */
const dividerIds = new Set<string>();

test('the reverse scan selects exactly what the forward scan did', async () => {
  // A dedicated conversation, so the comparison does not depend on what the tests above left behind.
  const other = platform.store.createBot({ name: 'AnchorEq' });
  const cid = String((await platform.ensureDmThread(other.id)).id);

  const ids: string[] = [];
  for (let i = 0; i < 12; i += 1) ids.push(await add(`eq-${i}`, Number(cid)));
  await compact(ids[9], Number(cid)); // keeps eq-9 onward: the divider is at the tail, anchored at eq-9

  const all = await platform.transcriptWindow(cid, 10_000);
  for (const entry of all.entries) if (entry.kind === 'app.compaction') dividerIds.add(entry.id);

  const allMessages = all.entries.filter((entry) => entry.kind !== 'app.compaction').map((entry) => entry.id);

  for (const limit of [3, 10, 12, 100]) {
    const expected = await forwardScan(cid, limit);
    const actual = await platform.transcriptWindow(cid, limit);
    // The window is a contiguous, newest-first suffix of the topic's messages: never a gap, never a stale one.
    const shown = actual.entries.filter((entry) => entry.kind !== 'app.compaction').map((entry) => entry.id);
    assert.deepEqual(
      shown,
      allMessages.slice(allMessages.length - shown.length),
      `limit ${limit}: the newest messages, in order, with nothing dropped in the middle`,
    );
    assert.equal(actual.entries.length, Math.min(limit, all.entries.length), `limit ${limit}: entry count`);
    assert.equal(actual.truncated, expected.truncated, `limit ${limit}: same truncated flag`);
    // Absolute equivalence holds for limit 12/100 (nothing cut); at limit 3 the two differ on purpose: the
    // forward scan leaves a widow divider at the tail, the anchored one drops it (its boundary is off-window).
    if (!expected.truncated) {
      assert.deepEqual(
        actual.entries.map((entry) => entry.id).sort(),
        [...expected.ids].sort(),
        `limit ${limit}: whole-topic window matches the forward scan`,
      );
    } else {
      assert.equal(
        expected.messages.length,
        Math.min(limit, allMessages.length) - 1,
        `limit ${limit}: the forward scan spends one slot on the widow divider`,
      );
    }
    // A divider survives only if its anchor is in the same window (its boundary is above the visible range
    // otherwise) — and when it survives, its anchor is there.
    for (const divider of actual.entries.filter((entry) => entry.kind === 'app.compaction')) {
      assert.ok(
        actual.entries.some((entry) => Number(entry.id) === divider.anchorSeq),
        `limit ${limit}: a kept divider still has its anchor inside the window`,
      );
    }
  }

  // Whole topic in view: the two implementations agree on every id, dividers included.
  const whole = await forwardScan(cid, 10_000);
  const wholeActual = await platform.transcriptWindow(cid, 10_000);
  assert.deepEqual(wholeActual.entries.map((entry) => entry.id).sort(), [...whole.ids].sort(), 'whole topic: same ids');
  assert.equal(wholeActual.truncated, false);
});
