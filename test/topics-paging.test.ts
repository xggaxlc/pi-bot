/**
 * 「历史话题」的**服务端分页**与**新→旧排序**（`GET /api/threads/:cid/topics?paged=1`）。
 *
 * 为什么排序必须在服务端：一页是一个「已排序序列上的窗口」。若服务端按升序（老→新）切页、前端把每页
 * 倒过来，第 1 页只是「最老那一批里最新的排最前」，而第 2 页仍然比第 1 页更老 —— 整体顺序是乱的。
 * 本文件前半段钉住这件事（页与页之间严格新→旧），后半段钉住翻完全部页 = 不分页时的集合（无重复无遗漏），
 * 以及游标在同一套排序上取（新写入的话题不会让已发出的游标漏项或重项）。
 *
 * 接口约定：`paged=1&limit=&cursor=` → `{ topics（新→旧）, nextCursor, total, truncated }`；
 * 不带 `paged` 时保持旧形状（升序 + `truncated`），`test/topics.test.ts` 钉的是那一条。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-topics-page-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

interface TopicDto {
  id: string;
  index: number;
  startedAt: number | null;
  entryCount: number;
  preview: string;
  isCurrent: boolean;
}

interface PageDto {
  topics: TopicDto[];
  nextCursor: string | null;
  total: number;
  truncated: boolean;
}

/** A dm with `topics` segments, each opened by a `pi.reset` except the first and separated by `perTopic` messages. */
async function seeded(name: string, topics: number, perTopic: number): Promise<{ id: string }> {
  platform.store.createBot({ name });
  const bot = platform.store.listBots().find((entry) => entry.name === name)!;
  const conversation = await platform.ensureDmThread(bot.id);
  const id = String(conversation.id);

  const write = async (text: string) => {
    await platform.harnessInstance.commit(async (tx) => {
      await tx.appendEntry(conversation.id, {
        kind: 'app.chat',
        model: [{ role: 'user', content: [{ type: 'text', text }] }],
        data: { text, author: 'user', at: Date.now() },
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

  for (let topic = 0; topic < topics; topic += 1) {
    if (topic > 0) await reset();
    for (let step = 0; step < perTopic; step += 1) await write(`t${topic + 1}-m${step + 1}`);
  }
  return { id };
}

const getPage = async (cid: string, query = ''): Promise<PageDto> => {
  const response = await app.request(`/api/threads/${cid}/topics?paged=1${query}`);
  assert.equal(response.status, 200, `GET /topics?paged=1${query}`);
  return (await response.json()) as PageDto;
};

const getLegacy = async (cid: string): Promise<{ topics: TopicDto[]; truncated: boolean }> => {
  const response = await app.request(`/api/threads/${cid}/topics`);
  assert.equal(response.status, 200, 'GET /topics');
  return (await response.json()) as { topics: TopicDto[]; truncated: boolean };
};

/** Walk every page with the server's own cursor; returns the ids in the order the client would show them. */
async function walkAllPages(cid: string, limit: number): Promise<{ ids: string[]; pages: TopicDto[][] }> {
  const ids: string[] = [];
  const pages: TopicDto[][] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 200; guard += 1) {
    const page = await getPage(cid, `&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    pages.push(page.topics);
    ids.push(...page.topics.map((topic) => topic.id));
    cursor = page.nextCursor;
    if (cursor === null) return { ids, pages };
  }
  throw new Error('the cursor never ended');
}

// Every test seeds its own conversation: a test that appends a topic would otherwise move another test's
// `total` and page boundaries, which is exactly the kind of cross-test coupling that hides real bugs.

test('paged=1 returns newest first, and #1 is the current topic', async () => {
  const page = await getPage((await seeded('PageOrder', 7, 2)).id);
  assert.equal(page.total, 7);
  assert.equal(page.truncated, false);
  assert.deepEqual(
    page.topics.map((topic) => topic.index),
    [7, 6, 5, 4, 3, 2, 1],
    'newest topic first, oldest last',
  );
  assert.equal(page.topics[0].isCurrent, true, 'the newest topic is the current one');
  assert.equal(page.topics[0].id, page.topics[0].id.trim(), 'ids are non-empty');
  for (const topic of page.topics.slice(1)) {
    assert.equal(topic.isCurrent, false, 'only the newest topic is current');
  }
});

test('a page boundary keeps the order: every topic on page 1 is newer than every topic on page 2', async () => {
  const cid = (await seeded('PageBoundary', 7, 2)).id;
  const first = await getPage(cid, '&limit=3');
  assert.equal(first.topics.length, 3);
  assert.ok(first.nextCursor, 'five topics are left, so there is a next page');

  const second = await getPage(cid, `&limit=3&cursor=${encodeURIComponent(first.nextCursor!)}`);
  assert.equal(second.topics.length, 3);

  const lowestOnFirstPage = Math.min(...first.topics.map((topic) => topic.index));
  const highestOnSecondPage = Math.max(...second.topics.map((topic) => topic.index));
  assert.ok(
    lowestOnFirstPage > highestOnSecondPage,
    `page 1 ends at #${lowestOnFirstPage} but page 2 starts at #${highestOnSecondPage} — ` +
      'a page cut from an ascending list and reversed in the browser fails exactly here',
  );
});

test('walking every page yields the unpaged set exactly once, with no gap and no repeat', async () => {
  const cid = (await seeded('PageWalk', 7, 2)).id;
  const unpaged = await getLegacy(cid);
  const expected = unpaged.topics.map((topic) => topic.id).reverse(); // legacy is oldest-first
  const walked = await walkAllPages(cid, 3);

  assert.deepEqual(walked.ids, expected, 'every id, newest first, exactly once');
  assert.equal(new Set(walked.ids).size, walked.ids.length, 'no repeats');
  assert.equal(walked.ids.length, unpaged.topics.length, 'no gaps');
  assert.deepEqual(
    walked.pages.map((page) => page.length),
    [3, 3, 1],
    'seven topics in pages of three: two full pages and a partial last one',
  );
});

test('total stays the whole list on every page, and a single topic still ends the list', async () => {
  const cid = (await seeded('PageTotal', 7, 2)).id;
  const walked = await walkAllPages(cid, 3);
  for (const size of [3, 3, 1]) assert.ok(walked.pages.some((page) => page.length === size));

  for (const query of ['', '&limit=3', '&limit=200']) {
    assert.equal((await getPage(cid, query)).total, 7, `total is the whole list (${query || 'default limit'})`);
  }

  const only = await getPage((await seeded('PageSingle', 1, 1)).id);
  assert.equal(only.total, 1);
  assert.equal(only.topics.length, 1);
  assert.equal(only.nextCursor, null, 'one topic, nothing left to load');
  assert.equal(only.topics[0].isCurrent, true);
});

test('the cursor is taken on the same order, so a topic written between pages neither repeats nor disappears', async () => {
  const cid = (await seeded('PageCursor', 7, 2)).id;
  const first = await getPage(cid, '&limit=3');
  const firstIds = first.topics.map((topic) => topic.id);

  // A new topic appears while the reader is still on page 1: it takes a *higher* index than every topic
  // already handed out, so the cursor (index < before) is untouched and page 2 is exactly what it was.
  const reset = await app.request(`/api/threads/${cid}/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(reset.status, 200);
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(Number(cid) as never, {
      kind: 'app.chat',
      model: [{ role: 'user', content: [{ type: 'text', text: 't8-after-page-1' }] }],
      data: { text: 't8-after-page-1', author: 'user', at: Date.now() },
    } as never);
  }, BACKGROUND_CONTEXT);

  const second = await getPage(cid, `&limit=3&cursor=${encodeURIComponent(first.nextCursor!)}`);
  const secondIds = second.topics.map((topic) => topic.id);
  assert.deepEqual(
    secondIds.filter((id) => firstIds.includes(id)),
    [],
    'no topic appears on both pages',
  );
  assert.equal(second.topics[0].index, 4, 'page 2 still starts where page 1 stopped');
  assert.equal(second.total, 8, 'the new topic is counted in total');

  // The freshly written topic is only reachable from the top: re-reading page 1 shows it as #8 / current.
  const reread = await getPage(cid, '&limit=3');
  assert.equal(reread.topics[0].index, 8);
  assert.equal(reread.topics[0].isCurrent, true);
  assert.equal(reread.total, 8);
});

test('a malformed cursor falls back to the first page instead of failing the request', async () => {
  const page = await getPage((await seeded('PageGarbage', 7, 2)).id, '&limit=2&cursor=not-base64-at-all');
  assert.equal(page.topics[0].index, 7, 'garbage is not an error: the list still renders from the top');
  assert.equal(page.total, 7);
});

test('an impossible limit is rejected, an oversized one is clamped to the server maximum', async () => {
  const cid = (await seeded('PageLimit', 7, 2)).id;
  const bad = await app.request(`/api/threads/${cid}/topics?paged=1&limit=0`);
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as { code: string }).code, 'invalid_limit');

  const clamp = await app.request(`/api/threads/${cid}/topics?paged=1&limit=100000`);
  assert.equal(clamp.status, 200);
  assert.equal(((await clamp.json()) as PageDto).topics.length, 7, 'clamped to the maximum, not an error');
});

test('a conversation that does not exist still answers 404 in the paged shape', async () => {
  const missing = await app.request('/api/threads/999999/topics?paged=1');
  assert.equal(missing.status, 404);
  assert.equal(((await missing.json()) as { code?: string }).code, 'conversation_not_found');
});

test('the legacy shape is untouched: ascending, isCurrent last, same ids as the paged read', async () => {
  const cid = (await seeded('PageLegacy', 7, 2)).id;
  const legacy = await getLegacy(cid);
  const paged = await getPage(cid, '&limit=200');

  assert.deepEqual(
    legacy.topics.map((topic) => topic.index),
    [1, 2, 3, 4, 5, 6, 7],
    'legacy stays oldest-first',
  );
  assert.deepEqual(
    legacy.topics.map((topic) => topic.isCurrent),
    [false, false, false, false, false, false, true],
    'legacy keeps isCurrent on the tail',
  );
  assert.deepEqual(
    paged.topics.map((topic) => topic.id),
    [...legacy.topics].reverse().map((topic) => topic.id),
    'both reads describe the same topics, only the order differs',
  );
});

test('the topic cache is keyed on the newest entry, so a reset is visible on the very next request', async () => {
  const cid = (await seeded('PageCache', 1, 1)).id;
  const before = await getPage(cid);
  assert.equal(before.total, 1);

  const reset = await app.request(`/api/threads/${cid}/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(reset.status, 200);
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(Number(cid) as never, {
      kind: 'app.chat',
      model: [{ role: 'user', content: [{ type: 'text', text: 'after the cache was warm' }] }],
      data: { text: 'after the cache was warm', author: 'user', at: Date.now() },
    } as never);
  }, BACKGROUND_CONTEXT);

  const after = await getPage(cid);
  assert.equal(after.total, 2, 'appending an entry changes the key, so the stale list is never served');
  assert.equal(after.topics[0].index, 2);
  assert.equal(after.topics[0].isCurrent, true);
  assert.equal(after.topics[1].index, 1);
});
