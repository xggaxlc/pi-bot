/**
 * Phase 0 地基：检索排序（bm25 候选池 + service 融合）+ `recall_signals` 召回账本 + `memory_events.batch_id`。
 *
 * 三块各自的正反对照：
 * 1. `MemoryDb.searchDocs` / `searchChunks`：FTS MATCH 必须 `ORDER BY bm25()`（最相关的文档**故意最后插入**，
 *    无序 `LIMIT` 会先返回最早插入的弱匹配），同分时按时间倒序截断候选池（最新的同分命中必须先留在池里），
 *    候选池 = limit×4；LIKE 回退按时间倒序（短查询走 `likeDocs`，
 *    语法错误走 catch 分支的 LIKE）。`searchChunks` 不再先截断后由 service 在 JS 里按 ts 排。
 * 2. `MemoryService.searchMemory`：融合排序（BM25 归一 + 时间衰减 + 层级权重），文档 L1 > topics > journal、
 *    文档/会话块都遵守时间衰减；输出行格式与审计行不变。
 * 3. `recall_signals`：命中后批量 upsert（只存查询哈希指纹，绝不存原查询文本）；`topRecallSignals(owner, limit)`。
 * 4. `memory_events.batch_id`：写入/读取/batch 查询，以及旧库幂等迁移。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { BotConfig } from '../src/domain/types.js';

// Throwaway data dir before anything reads `PATHS` (same harness as `memory-index-batch.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-search-ranking-'));
process.env.PI_BOT_DATA = data;

const { MemoryDb } = await import('../src/memory/db.js');
const { MemoryService } = await import('../src/memory/service.js');
const { journalDay } = await import('../src/memory/journal.js');

type Db = InstanceType<typeof MemoryDb>;

const DOC_ROOT = '/data/bots/bot-1/memory';
const L1_PATH = `${DOC_ROOT}/MEMORY.md`;
const TOPIC_PATH = `${DOC_ROOT}/topics/topic-a.md`;
const JOURNAL_PATH = `${DOC_ROOT}/journal/${journalDay()}.md`;
const USER_PATH = '/data/USER.md';
const BOT = { id: 'bot-1' } as unknown as BotConfig;

const makeService = (db: Db): InstanceType<typeof MemoryService> =>
  new MemoryService({ memoryDb: db } as unknown as ConstructorParameters<typeof MemoryService>[0]);

const withDb = async <T>(fn: (db: Db) => T | Promise<T>): Promise<T> => {
  const dir = fs.mkdtempSync(path.join(data, 'db-'));
  const db = new MemoryDb(path.join(dir, 'memory.db'));
  try {
    return await fn(db);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const addDoc = (
  db: Db,
  input: { scope: 'user' | 'bot'; owner: string; path: string; text: string; updatedAt?: number },
): void => {
  db.upsertMemoryDoc({ scope: input.scope, owner: input.owner, path: input.path, text: input.text });
  if (input.updatedAt !== undefined) {
    db.db
      .prepare('UPDATE memory_docs SET updated_at = ? WHERE scope = ? AND owner = ? AND path = ?')
      .run(input.updatedAt, input.scope, input.owner, input.path);
  }
};

const chunk = (
  entryId: number | string,
  text: string,
  overrides: { conversationId?: string; botId?: string; ts?: number } = {},
) => ({
  conversationId: overrides.conversationId ?? 'conv-1',
  entryId: String(entryId),
  botId: overrides.botId ?? 'bot-1',
  kind: 'user',
  ts: overrides.ts ?? 1_000,
  text,
});

// ------------------------------------------------------------ db: bm25 + pool

test('searchDocs ranks FTS hits by bm25() and returns a limit×4 candidate pool', async () => {
  await withDb((db) => {
    const owner = { scope: 'bot' as const, owner: 'bot-1' };
    // 20 fillers keep the trigram idf sane; they never match the query token.
    for (let i = 0; i < 20; i += 1) {
      addDoc(db, {
        ...owner,
        path: `${DOC_ROOT}/topics/filler-${i}.md`,
        text: `filler document number ${i} with unrelated prose ${'z'.repeat(i)}`,
      });
    }
    // Weak matches are inserted FIRST and the strongest match LAST, so the old unordered `LIMIT` would
    // return a weak doc as the first hit.
    for (let i = 0; i < 11; i += 1) {
      addDoc(db, {
        ...owner,
        path: `${DOC_ROOT}/topics/weak-${i}.md`,
        text: `rankpooltoken ${'padding words '.repeat(i + 1)}`,
      });
    }
    addDoc(db, { ...owner, path: L1_PATH, text: 'rankpooltoken rankpooltoken rankpooltoken short strong' });

    const hits = db.searchDocs('rankpooltoken', [owner], 2);
    assert.equal(hits.length, 8, '12 matches are capped at the limit×4 candidate pool (2×4), not truncated to limit=2');
    assert.equal(hits[0]!.path, L1_PATH, 'the repeated-term doc has the best bm25 and comes first');
    assert.ok(hits.every((hit) => hit.bm25 !== null && hit.bm25 < 0), 'FTS rows carry the raw negative bm25 score');
    assert.ok(
      hits.every((hit, index) => index === 0 || hits[index - 1]!.bm25! <= hit.bm25!),
      'candidates are sorted by bm25 ascending (most relevant first)',
    );
  });
});

test('searchDocs LIKE fallback orders docs by updated_at DESC (short query and syntax-error query)', async () => {
  await withDb((db) => {
    const owner = { scope: 'bot' as const, owner: 'bot-1' };
    // Insertion order is deliberately not the time order.
    addDoc(db, { ...owner, path: `${DOC_ROOT}/topics/old.md`, text: '登录流程 old note', updatedAt: 1_000 });
    addDoc(db, { ...owner, path: `${DOC_ROOT}/topics/mid.md`, text: '登录流程 mid note', updatedAt: 3_000 });
    addDoc(db, { ...owner, path: `${DOC_ROOT}/topics/new.md`, text: '登录流程 new note', updatedAt: 2_000 });

    // A 2-character query makes trigram MATCH return zero rows without throwing -> `likeDocs()` path.
    const short = db.searchDocs('登录', [owner], 5);
    assert.deepEqual(
      short.map((hit) => hit.path),
      [`${DOC_ROOT}/topics/mid.md`, `${DOC_ROOT}/topics/new.md`, `${DOC_ROOT}/topics/old.md`],
      'LIKE fallback rows come back newest-updated_at first',
    );
    assert.ok(short.every((hit) => hit.bm25 === null), 'LIKE rows have no bm25 score');

    // `100%` throws an FTS5 syntax error -> the catch branch's LIKE query, which must also be ordered.
    addDoc(db, { ...owner, path: `${DOC_ROOT}/topics/p2.md`, text: 'hit 100% ratio a', updatedAt: 2_500 });
    addDoc(db, { ...owner, path: `${DOC_ROOT}/topics/p1.md`, text: 'hit 100% ratio b', updatedAt: 5_000 });
    assert.deepEqual(
      db.searchDocs('100%', [owner], 5).map((hit) => hit.path),
      [`${DOC_ROOT}/topics/p1.md`, `${DOC_ROOT}/topics/p2.md`],
    );
  });
});

test('searchChunks ranks FTS hits by bm25(), pools limit×4, and LIKE rows by ts DESC', async () => {
  await withDb((db) => {
    const rows = [];
    for (let i = 0; i < 20; i += 1) rows.push(chunk(`f${i}`, `filler conversation line ${i} ${'q'.repeat(i)}`));
    for (let i = 0; i < 10; i += 1) {
      rows.push(chunk(i, `chunkranktoken ${'padding words '.repeat(i + 1)}`, { ts: 1_000 + i }));
    }
    // Strongest bm25 match carries the OLDEST ts: an unordered LIMIT or the old "sort by ts after the SQL cut"
    // would both put it behind the weaker, newer rows.
    rows.push(chunk(99, 'chunkranktoken chunkranktoken chunkranktoken strong', { ts: 500 }));
    db.indexChunksBatch(rows);

    const hits = db.searchChunks('chunkranktoken', ['bot-1'], 2);
    assert.equal(hits.length, 8, '11 matches are capped at the limit×4 candidate pool (2×4)');
    assert.equal(hits[0]!.entryId, '99', 'the repeated-term chunk wins on bm25 despite its older ts');
    assert.ok(hits.every((hit) => hit.bm25 !== null && hit.bm25 < 0));
    assert.ok(
      hits.every((hit, index) => index === 0 || hits[index - 1]!.bm25! <= hit.bm25!),
      'candidates are sorted by bm25 ascending',
    );

    db.indexChunksBatch([
      chunk('l1', '登录流程 old', { ts: 1_000 }),
      chunk('l2', '登录流程 mid', { ts: 3_000 }),
      chunk('l3', '登录流程 new', { ts: 2_000 }),
    ]);
    const like = db.searchChunks('登录', ['bot-1'], 5);
    assert.deepEqual(
      like.map((hit) => hit.entryId),
      ['l2', 'l3', 'l1'],
      'LIKE fallback rows come back newest-ts first',
    );
    assert.ok(like.every((hit) => hit.bm25 === null));
  });
});

test('searchDocs keeps the newest tied docs in the candidate pool when ties exceed limit×4 (issue #1294)', async () => {
  await withDb((db) => {
    const owner = { scope: 'bot' as const, owner: 'bot-1' };
    // 5 identical bodies get the exact same bm25 score; limit=1 → pool=4 < 5, so the SQL LIMIT drops one tie
    // before the JS-side tie-break can ever see it. Inserted oldest → newest.
    for (let i = 0; i < 5; i += 1) {
      addDoc(db, {
        ...owner,
        path: `${DOC_ROOT}/topics/tie-${i}.md`,
        text: '请检查发布状态',
        updatedAt: 1_000 + i,
      });
    }
    const hits = db.searchDocs('请检查发布状态', [owner], 1);
    assert.equal(hits.length, 4, 'pool = limit×4 still caps the candidate list');
    assert.equal(hits[0]!.path, `${DOC_ROOT}/topics/tie-4.md`, 'the newest tied doc must survive the SQL cut');
    assert.equal(hits[0]!.updatedAt, 1_004);
    assert.deepEqual(
      hits.map((hit) => hit.updatedAt),
      [1_004, 1_003, 1_002, 1_001],
      'tied hits come back newest-first, dropping the oldest',
    );
  });
});

test('searchChunks keeps the newest tied chunks in the candidate pool when ties exceed limit×4 (issue #1294)', async () => {
  await withDb((db) => {
    // Same shape as above: 5 identical texts share one bm25 score, limit=1 → pool=4 drops a tie in SQL.
    db.indexChunksBatch(Array.from({ length: 5 }, (_, i) => chunk(i, '请检查发布状态', { ts: 1_000 + i })));
    const hits = db.searchChunks('请检查发布状态', ['bot-1'], 1);
    assert.equal(hits.length, 4, 'pool = limit×4 still caps the candidate list');
    assert.equal(hits[0]!.entryId, '4', 'the newest (last-inserted) tied chunk must survive the SQL cut');
    assert.equal(hits[0]!.ts, 1_004);
    assert.deepEqual(
      hits.map((hit) => hit.ts),
      [1_004, 1_003, 1_002, 1_001],
      'tied hits come back newest-first, dropping the oldest',
    );
  });
});

// ------------------------------------------------------ service: fusion weights

test('searchMemory fuses docs by tier: L1 > topics > journal at equal relevance and time', async () => {
  await withDb(async (db) => {
    const text = 'tierweightneedle shared body';
    const at = Date.now() - 10 * 24 * 60 * 60 * 1000;
    // Reverse tier order on purpose: the order must come from the tier weight, not insertion or bm25.
    addDoc(db, { scope: 'bot', owner: 'bot-1', path: JOURNAL_PATH, text, updatedAt: at });
    addDoc(db, { scope: 'bot', owner: 'bot-1', path: TOPIC_PATH, text, updatedAt: at });
    addDoc(db, { scope: 'bot', owner: 'bot-1', path: L1_PATH, text, updatedAt: at });

    const result = await makeService(db).searchMemory({ bot: BOT, query: 'tierweightneedle', scope: 'memory', via: 'tool' });
    const l1 = result.indexOf('MEMORY.md');
    const topic = result.indexOf('topic-a.md');
    const journal = result.indexOf(`[journal ${journalDay()}]`);
    assert.ok(l1 >= 0 && topic >= 0 && journal >= 0, result);
    assert.ok(l1 < topic && topic < journal, `expected L1 < topic < journal, got ${l1}/${topic}/${journal}\n${result}`);
  });
});

test('searchMemory fuses docs by recency: the fresher L1 doc wins at equal relevance and tier', async () => {
  await withDb(async (db) => {
    const text = 'recencyneedle shared body';
    const now = Date.now();
    const sixtyDays = 60 * 24 * 60 * 60 * 1000;
    addDoc(db, { scope: 'user', owner: 'global', path: USER_PATH, text, updatedAt: now - sixtyDays });
    addDoc(db, { scope: 'bot', owner: 'bot-1', path: L1_PATH, text, updatedAt: now });

    const service = makeService(db);
    const freshBot = await service.searchMemory({ bot: BOT, query: 'recencyneedle', scope: 'memory', via: 'tool' });
    assert.ok(
      freshBot.indexOf('MEMORY.md') >= 0 && freshBot.indexOf('MEMORY.md') < freshBot.indexOf('USER.md'),
      `the fresher bot L1 doc should rank first\n${freshBot}`,
    );

    // Flip the timestamps: now the (older-by-60d) bot doc must fall behind the fresh user doc.
    addDoc(db, { scope: 'user', owner: 'global', path: USER_PATH, text, updatedAt: now });
    addDoc(db, { scope: 'bot', owner: 'bot-1', path: L1_PATH, text, updatedAt: now - sixtyDays });
    const freshUser = await service.searchMemory({ bot: BOT, query: 'recencyneedle', scope: 'memory', via: 'tool' });
    assert.ok(
      freshUser.indexOf('USER.md') >= 0 && freshUser.indexOf('USER.md') < freshUser.indexOf('MEMORY.md'),
      `after flipping updated_at the fresh user doc should rank first\n${freshUser}`,
    );
  });
});

test('searchMemory lets relevance outrank tier and recency when the bm25 gap is large', async () => {
  await withDb(async (db) => {
    const now = Date.now();
    for (let i = 0; i < 20; i += 1) {
      addDoc(db, {
        scope: 'bot',
        owner: 'bot-1',
        path: `${DOC_ROOT}/topics/filler-${i}.md`,
        text: `filler document number ${i} with unrelated prose ${'z'.repeat(i)}`,
      });
    }
    // Strong match: repeated query term, older, and only a topic file.
    addDoc(db, {
      scope: 'bot',
      owner: 'bot-1',
      path: TOPIC_PATH,
      text: 'relevancegapneedle relevancegapneedle relevancegapneedle relevancegapneedle strong',
      updatedAt: now - 5 * 24 * 60 * 60 * 1000,
    });
    // Weak match: one occurrence buried in a long text, fresh, and the L1 file (highest tier).
    addDoc(db, {
      scope: 'bot',
      owner: 'bot-1',
      path: L1_PATH,
      text: `relevancegapneedle ${'unrelated long padding sentence '.repeat(6)}`,
      updatedAt: now,
    });
    const result = await makeService(db).searchMemory({ bot: BOT, query: 'relevancegapneedle', scope: 'memory', via: 'tool' });
    assert.ok(
      result.indexOf('topic-a.md') >= 0 && result.indexOf('topic-a.md') < result.indexOf('MEMORY.md'),
      `the much stronger bm25 match should outrank the fresher L1 doc\n${result}`,
    );
  });
});

test('searchMemory fuses chunks by bm25-weighted relevance + ts decay, and equal texts fall back to ts', async () => {
  await withDb(async (db) => {
    const now = Date.now();
    const fillers = Array.from({ length: 20 }, (_, i) => chunk(`f${i}`, `filler conversation line ${i} ${'q'.repeat(i)}`));
    db.indexChunksBatch([
      ...fillers,
      chunk('old-strong', 'chunkfusiontoken chunkfusiontoken chunkfusiontoken chunkfusiontoken strong', {
        ts: now - 3 * 24 * 60 * 60 * 1000,
      }),
      chunk('new-weak', `chunkfusiontoken ${'many irrelevant words in a long message '.repeat(4)}`, { ts: now }),
      chunk('tie-old', 'tiefusiontoken equal length body', { ts: now - 24 * 60 * 60 * 1000 }),
      chunk('tie-new', 'tiefusiontoken equal length body', { ts: now }),
    ]);
    const service = makeService(db);

    const fused = await service.searchMemory({ bot: BOT, query: 'chunkfusiontoken', scope: 'conversations', via: 'tool' });
    assert.ok(
      fused.indexOf('cconv-1#eold-strong') >= 0 && fused.indexOf('cconv-1#eold-strong') < fused.indexOf('cconv-1#enew-weak'),
      `the much stronger bm25 chunk should beat the fresh weak one\n${fused}`,
    );

    const tied = await service.searchMemory({ bot: BOT, query: 'tiefusiontoken', scope: 'conversations', via: 'tool' });
    assert.ok(
      tied.indexOf('cconv-1#etie-new') >= 0 && tied.indexOf('cconv-1#etie-new') < tied.indexOf('cconv-1#etie-old'),
      `identical texts have equal bm25, so the fresher chunk wins\n${tied}`,
    );

    // EVEN with limit 1 the stronger (older) chunk still wins -> relevance is fused BEFORE the cut.
    const single = await service.searchMemory({
      bot: BOT,
      query: 'chunkfusiontoken',
      scope: 'conversations',
      limit: 1,
      via: 'tool',
    });
    assert.equal((single.match(/· \[会话/g) ?? []).length, 1, single);
    assert.match(single, /chunkfusiontoken chunkfusiontoken/);
  });
});

test('a short query through the service keeps newest-first order via the LIKE fallback', async () => {
  await withDb(async (db) => {
    db.indexChunksBatch([
      chunk('k1', '登录流程 old', { ts: 1_000 }),
      chunk('k2', '登录流程 new', { ts: 2_000 }),
    ]);
    const result = await makeService(db).searchMemory({ bot: BOT, query: '登录', scope: 'conversations', via: 'tool' });
    const fresh = result.indexOf('cconv-1#ek2');
    const stale = result.indexOf('cconv-1#ek1');
    assert.ok(fresh >= 0 && stale >= 0 && fresh < stale, result);
  });
});

test('memory_search output lines and audit row keep their shapes after fusion', async () => {
  await withDb(async (db) => {
    addDoc(db, { scope: 'bot', owner: 'bot-1', path: L1_PATH, text: 'formatneedle doc body' });
    db.indexChunksBatch([chunk('7', 'formatneedle chunk body')]);
    const result = await makeService(db).searchMemory({ bot: BOT, query: 'formatneedle', scope: 'all', via: 'tool' });
    assert.match(result, /【记忆文件】\n· \[bot\] MEMORY\.md\n  formatneedle doc body/);
    assert.match(result, /【历史会话】\n· \[会话 cconv-1#e7\] formatneedle chunk body/);

    const rows = db.db.prepare("SELECT before, after, source FROM memory_events WHERE op = 'search'").all() as {
      before: string;
      after: string;
      source: string;
    }[];
    const audit = rows.at(-1)!;
    assert.equal(audit.source, 'memory_search via=tool hits=2 docs=1 chunks=1 scope=all');
    assert.equal(audit.before, '');
    assert.equal(audit.after, '', 'the query text must not land in the audit row either');
  });
});

// -------------------------------------------------------------- recall_signals

test('searchMemory upserts recall_signals with query fingerprints and never stores query text', async () => {
  await withDb(async (db) => {
    addDoc(db, { scope: 'bot', owner: 'bot-1', path: L1_PATH, text: 'signalone signaltwo recall doc body' });
    addDoc(db, { scope: 'user', owner: 'global', path: USER_PATH, text: 'signalone shared user doc' });
    db.indexChunksBatch([chunk('5', 'signalone recall chunk body')]);
    const service = makeService(db);

    const before = Date.now();
    await service.searchMemory({ bot: BOT, query: 'signalone', scope: 'all', via: 'tool' });
    const after = Date.now();

    type Row = {
      scope: string;
      owner: string;
      kind: string;
      key: string;
      hits: number;
      distinct_queries: number;
      query_hashes: string;
      last_hit_at: number;
    };
    const rows = db.db.prepare('SELECT * FROM recall_signals').all() as Row[];
    assert.equal(rows.length, 3, 'user doc, bot doc and chunk each get a row');

    const botDoc = rows.find((row) => row.kind === 'doc' && row.owner === 'bot-1')!;
    assert.equal(botDoc.scope, 'bot');
    assert.equal(botDoc.key, L1_PATH, 'doc keys are the memory file path');
    assert.equal(botDoc.hits, 1);
    assert.equal(botDoc.distinct_queries, 1);
    assert.ok(botDoc.last_hit_at >= before && botDoc.last_hit_at <= after);
    const hashes = JSON.parse(botDoc.query_hashes) as string[];
    assert.equal(hashes.length, 1);
    assert.match(hashes[0]!, /^[0-9a-f]{16}$/, 'query_hashes holds short fingerprints');

    const userDoc = rows.find((row) => row.owner === 'global')!;
    assert.equal(userDoc.scope, 'user');
    assert.equal(userDoc.kind, 'doc');
    assert.equal(userDoc.key, USER_PATH);

    const chunkRow = rows.find((row) => row.kind === 'chunk')!;
    assert.equal(chunkRow.scope, 'bot');
    assert.equal(chunkRow.owner, 'bot-1');
    assert.equal(chunkRow.key, 'conv-1#5', 'chunk keys are conversationId#entryId');
    assert.ok(!JSON.stringify(rows).includes('signalone'), 'the raw query text must never be stored');

    // Same query again: hits grow, distinct stays 1.
    await service.searchMemory({ bot: BOT, query: 'signalone', scope: 'all', via: 'tool' });
    // A different query matching only the bot doc: distinct grows to 2 and the chunk is untouched.
    await service.searchMemory({ bot: BOT, query: 'signaltwo', scope: 'all', via: 'tool' });

    const summary = db.topRecallSignals('bot-1', 10);
    assert.equal(summary.length, 2, 'topRecallSignals(owner) returns the bot-owned doc and chunk only');
    const topDoc = summary.find((entry) => entry.kind === 'doc')!;
    assert.deepEqual(Object.keys(topDoc).sort(), ['distinctQueries', 'hits', 'key', 'kind', 'lastHitAt']);
    assert.equal(topDoc.key, L1_PATH);
    assert.equal(topDoc.hits, 3);
    assert.equal(topDoc.distinctQueries, 2);
    assert.equal(topDoc.lastHitAt >= before && topDoc.lastHitAt <= Date.now(), true);
    const topChunk = summary.find((entry) => entry.kind === 'chunk')!;
    assert.equal(topChunk.hits, 2);
    assert.equal(topChunk.distinctQueries, 1);
    assert.equal(summary[0]!.key, L1_PATH, 'ordered by hits DESC');
    assert.equal(db.topRecallSignals('bot-1', 1).length, 1);
    assert.deepEqual(db.topRecallSignals('nobody', 10), []);

    // A query with no hits writes nothing.
    const countRows = () =>
      (db.db.prepare('SELECT COUNT(*) AS n FROM recall_signals').get() as { n: number }).n;
    const countBefore = countRows();
    await service.searchMemory({ bot: BOT, query: 'nomatchqueryxyz', scope: 'all', via: 'tool' });
    assert.equal(countRows(), countBefore, 'a miss must not touch recall_signals');
    assert.ok(!JSON.stringify(db.events('bot', 'bot-1', 50)).includes('signalone'));
  });
});

test('recordRecallSignals is one batch transaction: a failing row rolls the earlier ones back', async () => {
  await withDb((db) => {
    const base = {
      scope: 'bot',
      owner: 'bot-1',
      kind: 'doc' as const,
      key: L1_PATH,
      queryHash: 'aaaaaaaaaaaaaaaa',
      at: 1_000,
    };
    assert.throws(() => db.recordRecallSignals([base, { ...base, key: null as never }]));
    const count = (db.db.prepare('SELECT COUNT(*) AS n FROM recall_signals').get() as { n: number }).n;
    assert.equal(count, 0, 'the first row must not survive a failed batch');
  });
});

test("forgetConversation drops that conversation's recall_signals chunk rows, escaping LIKE wildcards", async () => {
  await withDb(async (db) => {
    addDoc(db, { scope: 'bot', owner: 'bot-1', path: L1_PATH, text: 'forgetneedle doc body' });
    db.indexChunksBatch([
      chunk('1', 'forgetneedle chunk body', { conversationId: 'conv_x' }),
      chunk('2', 'forgetneedle chunk body', { conversationId: 'convAx' }),
    ]);
    await makeService(db).searchMemory({ bot: BOT, query: 'forgetneedle', scope: 'all', via: 'tool' });
    const keys = () =>
      (db.db.prepare("SELECT key FROM recall_signals WHERE kind = 'chunk' ORDER BY key").all() as { key: string }[]).map(
        (row) => row.key,
      );
    assert.deepEqual(keys(), ['convAx#2', 'conv_x#1']);

    // `_` in the conversation id must be escaped: an unescaped `conv_x#%` pattern would also match `convAx#2`.
    db.forgetConversation('conv_x');
    assert.deepEqual(keys(), ['convAx#2'], "only the forgotten conversation's chunk signal is dropped");
    assert.deepEqual(
      db
        .topRecallSignals('bot-1', 10)
        .filter((signal) => signal.kind === 'chunk')
        .map((signal) => signal.key),
      ['convAx#2'],
      'topRecallSignals no longer lists the forgotten conversation',
    );
    const docSignals = (
      db.db.prepare("SELECT COUNT(*) AS n FROM recall_signals WHERE kind = 'doc'").get() as { n: number }
    ).n;
    assert.equal(docSignals, 1, 'doc signals are untouched by forgetting a conversation');
  });
});

// ------------------------------------------------------------------ batch_id

test('memory_events.batch_id: recordEvent stores it, reads carry it, eventsByBatch returns the batch oldest-first', async () => {
  await withDb((db) => {
    const indexes = (db.db.prepare('PRAGMA index_list(memory_events)').all() as { name: string }[]).map((row) => row.name);
    assert.ok(indexes.includes('memory_events_batch'), 'memory_events(batch_id) index exists');
    const base = {
      scope: 'bot' as const,
      owner: 'bot-1',
      before: '',
      after: 'a',
      actor: 'bot-1',
      source: 'flush',
      conversationId: null,
    };
    db.recordEvent({ ...base, op: 'replace', after: 'one', batchId: 'batch-1' });
    db.recordEvent({ ...base, op: 'remove', before: 'one', after: '', target: 'l1' });
    db.recordEvent({ ...base, op: 'add', after: 'two', batchId: 'batch-1' });
    db.recordEvent({ ...base, op: 'add', after: 'other', batchId: 'batch-2' });

    const all = db.events('bot', 'bot-1', 10);
    assert.equal(all.length, 4);
    assert.deepEqual(
      all.map((event) => event.batchId),
      ['batch-2', 'batch-1', null, 'batch-1'],
      'events() is newest-first and carries batchId (null for non-batch rows)',
    );

    const batch = db.eventsByBatch('batch-1');
    assert.deepEqual(
      batch.map((event) => event.after),
      ['one', 'two'],
      'eventsByBatch returns the whole batch oldest-first (id ASC)',
    );
    assert.ok(batch.every((event) => event.batchId === 'batch-1'));
    assert.equal(db.eventsByBatch('batch-2').length, 1);
    assert.deepEqual(db.eventsByBatch('missing'), []);
  });
});

test('migration adds memory_events.batch_id to a legacy database, idempotently', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = fs.mkdtempSync(path.join(data, 'legacy-'));
  const file = path.join(dir, 'memory.db');
  try {
    const raw = new DatabaseSync(file);
    raw.exec(`
      CREATE TABLE memory_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        scope TEXT NOT NULL,
        owner TEXT NOT NULL,
        op TEXT NOT NULL,
        before TEXT NOT NULL DEFAULT '',
        after TEXT NOT NULL DEFAULT '',
        actor TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        conversation_id TEXT
      );
      INSERT INTO memory_events (ts, scope, owner, op, before, after, actor, source, conversation_id)
      VALUES (1, 'bot', 'legacy', 'add', '', 'old', 'legacy', 'tool', NULL);
    `);
    raw.close();

    const migrated = new MemoryDb(file);
    const columns = (migrated.db.prepare('PRAGMA table_info(memory_events)').all() as { name: string }[]).map(
      (column) => column.name,
    );
    assert.ok(columns.includes('batch_id'));
    const legacyIndexes = (migrated.db.prepare('PRAGMA index_list(memory_events)').all() as { name: string }[]).map(
      (row) => row.name,
    );
    assert.ok(legacyIndexes.includes('memory_events_batch'), 'legacy DB gains the batch_id index on migration');
    assert.equal(migrated.events('bot', 'legacy', 5)[0]!.batchId, null, 'legacy rows read back with batchId null');
    migrated.recordEvent({
      scope: 'bot',
      owner: 'legacy',
      op: 'add',
      before: '',
      after: 'new',
      actor: 'claude',
      source: 'flush',
      conversationId: null,
      batchId: 'legacy-batch',
    });
    assert.deepEqual(
      migrated.eventsByBatch('legacy-batch').map((event) => event.after),
      ['new'],
    );
    migrated.close();

    // Second open stays idempotent (no duplicate-column error) and the batch row is still there.
    const reopened = new MemoryDb(file);
    assert.deepEqual(
      reopened.eventsByBatch('legacy-batch').map((event) => event.after),
      ['new'],
    );
    const reopenedIndexes = (reopened.db.prepare('PRAGMA index_list(memory_events)').all() as { name: string }[]).map(
      (row) => row.name,
    );
    assert.ok(reopenedIndexes.includes('memory_events_batch'));
    reopened.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deleteMemoryDoc clears doc recall_signals for that path only', async () => {
  await withDb((db) => {
    db.recordRecallSignals([
      { scope: 'bot', owner: 'bot-1', kind: 'doc', key: TOPIC_PATH, queryHash: 'aaaaaaaaaaaaaaaa', at: 1 },
      { scope: 'bot', owner: 'bot-1', kind: 'doc', key: L1_PATH, queryHash: 'aaaaaaaaaaaaaaaa', at: 1 },
      { scope: 'user', owner: 'global', kind: 'doc', key: USER_PATH, queryHash: 'aaaaaaaaaaaaaaaa', at: 1 },
      { scope: 'bot', owner: 'bot-1', kind: 'chunk', key: 'conv-1#1', queryHash: 'aaaaaaaaaaaaaaaa', at: 1 },
    ]);
    db.upsertMemoryDoc({ scope: 'bot', owner: 'bot-1', path: TOPIC_PATH, text: 'topic text' });
    db.deleteMemoryDoc({ scope: 'bot', owner: 'bot-1', path: TOPIC_PATH });
    const rows = db.db.prepare('SELECT scope, owner, kind, key FROM recall_signals').all() as {
      scope: string;
      owner: string;
      kind: string;
      key: string;
    }[];
    assert.equal(rows.some((row) => row.key === TOPIC_PATH), false, 'deleted doc signal is gone');
    assert.equal(rows.length, 3, 'other doc/chunk signals are untouched');
    // Even when the doc row is already missing, deleting it clears any orphaned doc signal rows.
    db.deleteMemoryDoc({ scope: 'bot', owner: 'bot-1', path: L1_PATH });
    const rowsAfterSecondDelete = db.db.prepare('SELECT scope, owner, kind, key FROM recall_signals').all() as {
      scope: string;
      owner: string;
      kind: string;
      key: string;
    }[];
    const remaining = rowsAfterSecondDelete.filter((row) => row.kind === 'doc' && row.key === L1_PATH).length;
    assert.equal(remaining, 0, 'orphan doc signal removed even without a memory_docs row');
    assert.equal(rowsAfterSecondDelete.length, 2, 'only the user doc and chunk signals remain');
    assert.equal(rowsAfterSecondDelete.filter((row) => row.kind === 'chunk').length, 1);
  });
});

test.after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});
