import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
// Model catalog comes from the repo fixture: tests must not read the machine's `~/.pi/agent/models.json`.
import './helpers/hermetic-models.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-full-history-'));
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { Platform } = await import('../src/runtime/platform.js');
const { createLiveView } = await import('../src/runtime/live-view.js');
const { MemoryDb } = await import('../src/memory/db.js');
const { DomainStore } = await import('../src/domain/store.js');
const { ModelManager } = await import('../src/runtime/models.js');
const { ConversationService } = await import('../src/runtime/conversation-service.js');

const MODEL = { provider: 'pi-test', modelId: 'test-plain' };

type TestPlatform = InstanceType<typeof Platform>;
let activePlatform: TestPlatform | undefined;

after(async () => {
  if (activePlatform) {
    await activePlatform.stop();
    activePlatform = undefined;
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function waitFor<T>(read: () => T | undefined, what: string, timeoutMs = 30_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** ConversationService over a fake harness whose `entries()` honours limit + cursor like pi-durable does. */
async function makeService(records: Array<{ id: number; text: string }>, memDb: InstanceType<typeof MemoryDb>) {
  const calls: Array<{ order: string; minEntryId?: number; cursorAfter?: number; limit: number; returned: number }> = [];
  const entries = records.map((item) => ({
    id: item.id,
    conversationId: 1,
    kind: 'pi.user',
    model: [{ role: 'user', content: item.text }],
    data: { text: item.text },
  }));
  const fakeHarness = {
    conversation: async () => ({
      entries: async (
        query: { order: 'ascending' | 'descending'; minEntryId?: number },
        limit: number,
        cursor?: { after?: number },
      ) => {
        const minId = Number(query.minEntryId ?? 0);
        const after = cursor?.after;
        const filtered = entries
          .filter((record) => record.id >= minId && (after === undefined || record.id > after))
          .sort((a, b) => (query.order === 'ascending' ? a.id - b.id : b.id - a.id));
        const items = filtered.slice(0, limit);
        calls.push({
          order: query.order,
          minEntryId: query.minEntryId,
          cursorAfter: cursor?.after,
          limit,
          returned: items.length,
        });
        return { items, next: filtered.length > limit ? { after: Number(items.at(-1)!.id) } : undefined };
      },
    }),
  };
  const store = new DomainStore();
  const models = new ModelManager();
  await models.init();
  const live = createLiveView({
    store,
    models,
    threads: { botIdOf: () => 'bot-1' },
    memoryDb: memDb,
    decisionOf: () => undefined,
  });
  const service = new ConversationService({
    db: {} as never,
    store,
    models,
    harness: () => fakeHarness as never,
    threads: { botIdOf: () => 'bot-1' } as never,
    live,
    threadQuery: {} as never,
    subscriptions: new Map(),
    enqueueDmDistill: async () => {},
    releaseApprovals: () => {},
    queuedHandoffs: async () => [],
    markInterruptedHandoffs: async () => [],
    onUnreadAppended: () => {},
  });
  return { service, live, calls };
}

test('first seed walks full history ascending from the oldest page and catches the watermark up after the flush', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-full-history-unit-'));
  const memDb = new MemoryDb(path.join(scratch, 'memory.db'));
  try {
    const records = Array.from({ length: 450 }, (_, index) => ({
      id: index + 1,
      text: index === 0 ? 'fullhistoryneedle first entry' : `full history line ${index + 1}`,
    }));
    const { service, live, calls } = await makeService(records, memDb);

    // First seed pages **ascending** from the very first entry — not the newest page only — and hands back
    // `'more'` once it queued chunks. A call may stop after one page or several (the 15ms wall-clock budget),
    // so drive it exactly like `reindexThreads` does: flush the queue and call again until caught up.
    let outcome = await service.seedThreadIndex('42', memDb);
    assert.equal(outcome, 'more');
    assert.equal(calls[0]?.order, 'ascending');
    assert.equal(calls[0]?.minEntryId, 1);
    assert.equal(calls[0]?.cursorAfter, undefined);
    assert.equal(memDb.recallSeedHead('42'), undefined, 'un-flushed chunks keep the watermark unset');
    while (outcome === 'more') {
      live.flushIndexNow();
      outcome = await service.seedThreadIndex('42', memDb);
    }
    assert.equal(outcome, 'scanned');
    assert.equal(memDb.indexedEntries('42').size, 450, 'every entry, including the oldest, reaches chunks');
    assert.equal(memDb.recallSeedHead('42'), 450, 'the watermark catches up to the newest entry');

    // Page/order invariants hold **cumulatively over all calls**, independent of how many pages one call covered
    // before its wall-clock budget handed control back.
    assert.ok(calls.length >= 3, `450 entries need at least three page reads, got ${calls.length}`);
    assert.ok(calls.every((call) => call.order === 'ascending'), 'every page read walks ascending');
    assert.ok(calls.every((call) => call.limit === 200 && call.returned <= 200), 'one 200-entry page at a time');
    assert.ok(calls.some((call) => call.cursorAfter === 200), 'page two is reached through the cursor');
    assert.ok(calls.some((call) => call.cursorAfter === 400), 'page three is reached through the cursor');
    assert.equal(live.indexQueueStats().pending, 0);
    assert.equal(live.indexQueueStats().dropped, 0, 'a 450-entry catch-up never drops chunks');

    // Idempotent: an unchanged conversation triggers one query past the watermark, no chunk lookups, no queue.
    let chunkLookups = 0;
    const origIndexedEntries = memDb.indexedEntries.bind(memDb);
    memDb.indexedEntries = (cid: string) => {
      chunkLookups += 1;
      return origIndexedEntries(cid);
    };
    const callsBefore = calls.length;
    assert.equal(await service.seedThreadIndex('42', memDb), 'skipped');
    assert.equal(calls.length, callsBefore + 1);
    assert.equal(calls.at(-1)?.minEntryId, 451);
    assert.equal(calls.at(-1)?.cursorAfter, undefined);
    assert.equal(chunkLookups, 0, 'a skipped thread never loads its chunks');
    assert.equal(live.indexQueueStats().pending, 0);
    assert.equal(origIndexedEntries('42').size, 450, 'no duplicate rows');

    // The point of the change: the oldest entry is searchable.
    assert.deepEqual(
      memDb.searchChunks('fullhistoryneedle', ['bot-1'], 5).map((hit) => hit.entryId),
      ['1'],
    );
  } finally {
    memDb.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('a pruned conversation is backfilled from its oldest page after the watermark is reset, idempotently', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-full-history-pruned-'));
  const memDb = new MemoryDb(path.join(scratch, 'memory.db'));
  try {
    const records = Array.from({ length: 450 }, (_, index) => ({
      id: index + 1,
      text: index === 0 ? 'prunedoldneedle first entry' : `pruned history line ${index + 1}`,
    }));
    // Leaving the pruned state of the old 2000-chunk cap: only the newest 30 chunks remain, watermark at the newest.
    memDb.indexChunksBatch(
      records.slice(-30).map((record) => ({
        conversationId: '42',
        entryId: String(record.id),
        botId: 'bot-1',
        kind: 'user',
        ts: 1_000 + record.id,
        text: record.text,
      })),
    );
    memDb.setRecallSeedHead('42', 450);
    assert.equal(memDb.minIndexedEntryId('42'), 421);
    assert.deepEqual(memDb.searchChunks('prunedoldneedle', ['bot-1'], 5), [], 'the oldest entry is not indexed yet');

    // What the one-time backfill pass does: drop the watermark so the next seed starts at the oldest entry.
    memDb.resetRecallSeedHead('42');
    assert.equal(memDb.recallSeedHead('42'), undefined);

    const { service, live, calls } = await makeService(records, memDb);
    let outcome = await service.seedThreadIndex('42', memDb);
    assert.equal(outcome, 'more');
    assert.equal(calls[0]?.minEntryId, 1, 'backfill starts at the oldest entry, not at the old watermark');
    assert.equal(memDb.recallSeedHead('42'), undefined, 'un-flushed backfill chunks keep the watermark unset');
    while (outcome === 'more') {
      live.flushIndexNow();
      outcome = await service.seedThreadIndex('42', memDb);
    }
    assert.equal(outcome, 'scanned');
    assert.ok(calls.every((call) => call.order === 'ascending'), 'backfill only walks ascending');
    assert.ok(calls.every((call) => call.limit === 200 && call.returned <= 200), 'one 200-entry page at a time');
    assert.ok(calls.some((call) => call.cursorAfter === 200), 'backfill pages through the kept suffix');
    assert.ok(calls.some((call) => call.cursorAfter === 400), 'backfill reaches the last page');
    assert.equal(memDb.recallSeedHead('42'), 450, 'caught up to the newest entry');
    assert.equal(memDb.indexedEntries('42').size, 450, 'all entries indexed once — the 30 kept rows are not duplicated');
    assert.equal(
      (memDb.db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE conversation_id = ?').get('42') as { n: number }).n,
      450,
      'no duplicate chunk rows are written',
    );
    assert.deepEqual(
      memDb.searchChunks('prunedoldneedle', ['bot-1'], 5).map((hit) => hit.entryId),
      ['1'],
      'the pruned history is searchable again',
    );

    // Idempotent: seeding again does nothing and the row count stays the same.
    assert.equal(await service.seedThreadIndex('42', memDb), 'skipped');
    assert.equal(memDb.indexedEntries('42').size, 450);
  } finally {
    memDb.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

async function appendUserEntries(platform: TestPlatform, conversationId: string, texts: string[]): Promise<string[]> {
  return platform.harnessInstance.commit(async (tx) => {
    const ids: string[] = [];
    for (const text of texts) {
      const record = await tx.appendEntry(Number(conversationId) as never, {
        kind: 'pi.user',
        model: [{ role: 'user', content: text }],
        data: { text },
      } as never);
      ids.push(String(record.id));
    }
    return ids;
  }, BACKGROUND_CONTEXT);
}

test('boot backfill restores a pruned conversation and leaves an untouched one alone', async () => {
  // Set up two conversations: one will be scripted into the pruned state, the other already has full coverage.
  const p1 = new Platform();
  activePlatform = p1;
  await p1.start();
  const prunedBot = p1.store.createBot({ name: 'PrunedBot', model: MODEL });
  const healthyBot = p1.store.createBot({ name: 'HealthyBot', model: MODEL });
  const prunedCid = String((await p1.ensureDmThread(prunedBot.id)).id);
  const healthyCid = String((await p1.ensureDmThread(healthyBot.id)).id);
  const prunedIds = await appendUserEntries(
    p1,
    prunedCid,
    Array.from({ length: 450 }, (_, i) => (i === 0 ? 'BACKFILLOLDNEEDLE first entry' : `pruned line ${i + 1}`)),
  );
  const healthyIds = await appendUserEntries(
    p1,
    healthyCid,
    Array.from({ length: 20 }, (_, i) => `healthy line ${i + 1}`),
  );
  await p1.stop();
  activePlatform = undefined;

  const db = new MemoryDb(path.join(dataDir, 'memory.db'));
  try {
    db.forgetConversation(prunedCid);
    db.forgetConversation(healthyCid);
    // Healthy: every entry indexed from the oldest, watermark at the newest — nothing to backfill.
    db.indexChunksBatch(
      healthyIds.map((id, i) => ({
        conversationId: healthyCid,
        entryId: id,
        botId: healthyBot.id,
        kind: 'user',
        ts: 1_000 + i,
        text: `healthy line ${i + 1}`,
      })),
    );
    db.setRecallSeedHead(healthyCid, Number(healthyIds.at(-1)));
    // Pruned: only the newest 30 chunks survive, watermark already at the newest entry (old retention state).
    db.indexChunksBatch(
      prunedIds.slice(-30).map((id, i) => ({
        conversationId: prunedCid,
        entryId: id,
        botId: prunedBot.id,
        kind: 'user',
        ts: 2_000 + i,
        text: `pruned line ${421 + i}`,
      })),
    );
    db.setRecallSeedHead(prunedCid, Number(prunedIds.at(-1)));
    // Simulate a database from before the full-history backfill existed: the one-time marker is absent.
    db.db.prepare('DELETE FROM index_state WHERE key = ?').run('recall_full_history_backfill:v1');
    assert.deepEqual(db.searchChunks('BACKFILLOLDNEEDLE', [prunedBot.id], 5), []);
  } finally {
    db.close();
  }

  const p2 = new Platform();
  activePlatform = p2;
  // Spy before start(): reindexThreads only attaches/queues after its initial macrotask delay, and the spy
  // counts which conversations had their chunk set loaded (a skipped conversation never does).
  const chunkLookups = new Map<string, number>();
  const origIndexedEntries = p2.memoryDb.indexedEntries.bind(p2.memoryDb);
  p2.memoryDb.indexedEntries = (cid: string) => {
    chunkLookups.set(cid, (chunkLookups.get(cid) ?? 0) + 1);
    return origIndexedEntries(cid);
  };
  await p2.start();

  const prunedNewest = Number(prunedIds.at(-1));
  const healthyNewest = Number(healthyIds.at(-1));
  await waitFor(
    () => (p2.memoryDb.searchChunks('BACKFILLOLDNEEDLE', [prunedBot.id], 5).length === 1 ? true : undefined),
    'pruned history to be backfilled from the oldest entry',
  );
  await waitFor(
    () => (p2.memoryDb.recallSeedHead(prunedCid) === prunedNewest ? true : undefined),
    'backfilled conversation watermark to catch up',
  );

  assert.equal(p2.memoryDb.recallSeedHead(prunedCid), prunedNewest);
  assert.equal(p2.memoryDb.minIndexedEntryId(prunedCid), Number(prunedIds[0]));
  assert.equal(origIndexedEntries(prunedCid).size, 450, 'the whole pruned history is indexed again');
  assert.deepEqual(
    p2.memoryDb.searchChunks('BACKFILLOLDNEEDLE', [prunedBot.id], 5).map((hit) => hit.entryId),
    [prunedIds[0]],
  );

  // The untouched conversation kept its watermark and was never rescanned for chunks.
  assert.equal(p2.memoryDb.recallSeedHead(healthyCid), healthyNewest, 'healthy watermark untouched');
  assert.equal(origIndexedEntries(healthyCid).size, 20);
  assert.equal(chunkLookups.get(healthyCid) ?? 0, 0, 'a conversation indexed from its oldest entry is not rescanned');
  assert.equal(p2.memoryDb.recallBackfillDone(), true, 'the one-time marker is set after the pass completes');

  // Idempotent at the API level too: seeding the already caught-up conversation does nothing.
  const conversations = (p2 as unknown as { conversations: { seedThreadIndex: (cid: string, db: unknown) => Promise<string> } })
    .conversations;
  assert.equal(await conversations.seedThreadIndex(prunedCid, p2.memoryDb), 'skipped');
  assert.equal(origIndexedEntries(prunedCid).size, 450);
});
