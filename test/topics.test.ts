import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// Same harness as `entries-page.test.ts`: a throwaway data dir and no listener, because the routes are
// driven in-process with `app.request()` and the live instance owns port 3210.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-topics-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { TOPIC_MAX_RECORDS } = await import('../src/runtime/platform.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

type Topic = {
  id: string;
  index: number;
  startedAt: number;
  entryCount: number;
  preview: string;
  isCurrent: boolean;
};

/** A bot's dm plus the HTTP helpers bound to it. */
async function thread(name: string) {
  platform.store.createBot({ name });
  const bot = platform.store.listBots().find((entry) => entry.name === name)!;
  const conversation = await platform.ensureDmThread(bot.id);
  const id = String(conversation.id);

  const add = async (text: string, role: 'user' | 'assistant' = 'user', at?: number) => {
    await platform.harnessInstance.commit(async (tx) => {
      await tx.appendEntry(conversation.id, {
        kind: 'app.chat',
        model: [{ role, content: [{ type: 'text', text }] }],
        // `at` is what the write path now records; omitting it seeds pre-`at` (old) data.
        data: at === undefined ? { text, author: role } : { text, author: role, at },
      } as never);
    }, BACKGROUND_CONTEXT);
  };
  const reset = async () => {
    const response = await app.request(`/api/threads/${id}/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 200, 'POST /reset');
  };
  const topics = async (maxRecords?: number): Promise<{ topics: Topic[]; truncated: boolean }> => {
    const query = maxRecords !== undefined ? `?maxRecords=${maxRecords}` : '';
    const response = await app.request(`/api/threads/${id}/topics${query}`);
    assert.equal(response.status, 200, 'GET /topics');
    return (await response.json()) as { topics: Topic[]; truncated: boolean };
  };
  const page = async (query: string): Promise<{ entries: Array<{ id: string; text: string }> }> => {
    const response = await app.request(`/api/threads/${id}/entries?${query}`);
    assert.equal(response.status, 200, `GET /entries?${query}`);
    return (await response.json()) as { entries: Array<{ id: string; text: string }> };
  };
  return { id, add, reset, topics, page };
}

// ---------------------------------------------------------------- fixtures
// Topic 1 of `t1` starts with a multi-line, over-long user message so the preview rules are observable.
const LONG = `第一条消息第一行\n第二行有内容 ${'x'.repeat(80)}`;
const t1 = await thread('Top1');
await t1.add(LONG);
await t1.add('t1-a1', 'assistant');
await t1.add('t1-u2');
await t1.add('t1-a2', 'assistant');
await t1.add('t1-u3');
await t1.reset();
await t1.add('t2-u1');
await t1.add('t2-a1', 'assistant');

// Two resets with nothing in between, then content: the first of the two must not become its own topic.
const t2 = await thread('Top2');
await t2.add('t2-a');
await t2.add('t2-b');
await t2.reset();
await t2.reset();
await t2.add('t2-after');

// A conversation that was never reset.
const t3 = await thread('Top3');
await t3.add('only-1');
await t3.add('only-2');

// Time travels only through `data.at`, which the write path now records: earliest such entry wins,
// and the divider a reset leaves behind (no `at`) never supplies one.
const AT_EARLY = Date.UTC(2026, 0, 2, 3, 4, 5);
const AT_LATE = Date.UTC(2026, 0, 3, 3, 4, 5);
const t5 = await thread('Top5');
await t5.add('old-without-at');
await t5.add('with-at', 'user', AT_EARLY);
await t5.add('newer-at', 'user', AT_LATE);

// ---------------------------------------------------------------- tests
test('a reset splits the history into two topics, newest last', async () => {
  const { topics, truncated } = await t1.topics();
  assert.equal(truncated, false);
  assert.equal(topics.length, 2, 'topic 1 before the reset, topic 2 after it');
  assert.deepEqual(topics.map((topic) => topic.index), [1, 2]);
  assert.deepEqual(topics.map((topic) => topic.isCurrent), [false, true]);
  assert.equal(topics[0].entryCount, 5);
  assert.equal(topics[1].entryCount, 3, 'reset divider + t2-u1 + t2-a1');

  // entryCount has to match what the viewer will actually show for that segment. `?around=` does not know
  // segment boundaries (it pages on into the next topic), so the segment is the first `entryCount` entries.
  for (const [offset, topic] of topics.entries()) {
    const anchored = await t1.page(`around=${topic.id}&limit=200`);
    const segment = anchored.entries.slice(0, topic.entryCount);
    assert.equal(segment.length, topic.entryCount);
    assert.equal(segment[0].id, topic.id);
    const next = topics[offset + 1];
    if (next) {
      assert.equal(anchored.entries[topic.entryCount].id, next.id, `topic ${topic.index} ends at the next topic's head`);
      assert.equal(segment.some((entry) => entry.id === next.id), false);
    } else {
      assert.equal(anchored.entries.length, topic.entryCount, 'the last topic runs to the end of the history');
    }
  }
});

test('consecutive resets with nothing between them do not create an empty topic', async () => {
  const { topics } = await t2.topics();
  assert.equal(topics.length, 2, 'the reset-only segment is merged into the next one');
  assert.deepEqual(topics.map((topic) => topic.index), [1, 2]);
  assert.deepEqual(topics.map((topic) => topic.isCurrent), [false, true]);
  assert.equal(topics[0].entryCount, 2);
  // The merged segment starts at the *first* of the two resets: its id is that reset's entry id.
  const merged = await t2.page(`around=${topics[1].id}&limit=200`);
  assert.equal(merged.entries[0].id, topics[1].id);
  assert.deepEqual(
    merged.entries.map((entry) => entry.text),
    ['上下文已重置', '上下文已重置', 't2-after'],
    'both reset dividers belong to the merged segment',
  );
  assert.equal(topics[1].entryCount, 3);
});

test('every topic id lands exactly on its own first entry through ?around=', async () => {
  for (const conversation of [t1, t2, t3]) {
    const { topics } = await conversation.topics();
    for (const topic of topics) {
      const anchored = await conversation.page(`around=${topic.id}&limit=1`);
      assert.equal(anchored.entries.length, 1, `topic ${topic.index} anchor resolves`);
      assert.equal(anchored.entries[0].id, topic.id, `topic ${topic.index} id is its first entry`);
    }
  }
});

test('preview is the first user message, flattened and clipped to 40 chars', async () => {
  const { topics } = await t1.topics();
  assert.equal(topics[0].preview, LONG.replace(/\s+/g, ' ').trim().slice(0, 40));
  assert.equal(topics[0].preview.includes('\n'), false, 'newlines are gone');
  assert.equal(topics[0].preview.length, 40, 'clipped to 40 characters');
  assert.equal(topics[1].preview, 't2-u1');
});

test('a conversation without resets is a single current topic', async () => {
  const { topics, truncated } = await t3.topics();
  assert.equal(truncated, false);
  assert.equal(topics.length, 1);
  assert.equal(topics[0].index, 1);
  assert.equal(topics[0].isCurrent, true);
  assert.equal(topics[0].entryCount, 2);
  assert.equal(topics[0].startedAt, null, 'entries without data.at report no time instead of a fake one');

  const missing = await app.request('/api/threads/999999/topics');
  assert.equal(missing.status, 404);
  assert.equal(((await missing.json()) as { code?: string }).code, 'conversation_not_found');
});

test('startedAt comes from data.at and is null when nobody recorded one', async () => {
  const { topics } = await t5.topics();
  assert.equal(topics.length, 1);
  assert.equal(topics[0].startedAt, AT_EARLY, 'the earliest entry that carries a time wins');

  const older = await t3.topics();
  assert.equal(older.topics[0].startedAt, null, 'pre-`at` history has no time to report');
});

test('the scan caps the oldest history, never the newest topic', async () => {
  const t4 = await thread('Top4');
  const conversation = (await platform.harnessInstance.conversation(Number(t4.id) as never, BACKGROUND_CONTEXT))!;
  const bulk = async (from: number, to: number) => {
    await platform.harnessInstance.commit(async (tx) => {
      for (let index = from; index < to; index += 1) {
        await tx.appendEntry(conversation.id, {
          kind: 'app.chat',
          model: [{ role: 'user', content: [{ type: 'text', text: `bulk-${index}` }] }],
          data: { text: `bulk-${index}`, author: 'user' },
        } as never);
      }
    }, BACKGROUND_CONTEXT);
  };
  const newestEntryId = async () => {
    const response = await app.request(`/api/threads/${t4.id}/entries?limit=1`);
    const body = (await response.json()) as { entries: Array<{ id: string; kind: string }> };
    return body.entries[0];
  };

  await bulk(0, 3000);
  await t4.reset();
  await bulk(3000, 4000);
  await t4.reset();
  const newestReset = await newestEntryId();
  await bulk(4000, 6000); // 6002 entries in total: the cap must bite inside the oldest topic

  assert.equal(TOPIC_MAX_RECORDS, 50000, 'default TOPIC_MAX_RECORDS is expanded to 50000');

  // Request with maxRecords=5000 to verify scan cap behaviour without populating 50k entries
  const { topics, truncated } = await t4.topics(5000);
  assert.equal(truncated, true, 'the scan reports that it stopped early');
  assert.equal(topics.length, 3, 'two resets split the history into three topics');
  assert.deepEqual(topics.map((topic) => topic.isCurrent), [false, false, true]);
  const current = topics[topics.length - 1];
  assert.equal(current.id, newestReset.id, 'the current topic is still headed by its real reset');
  assert.equal(current.entryCount, 2001, 'the newest topic is fully scanned (2000 entries + its reset divider)');
  assert.equal(
    topics.reduce((total, topic) => total + topic.entryCount, 0),
    5000,
    'every scanned record is accounted for in exactly one topic',
  );
});
