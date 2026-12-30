import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { modelsPath } from './helpers/hermetic-models.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-startup-perf-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { PATHS, botDir, botMemoryDir } = await import('../src/config.js');
const { writeGlobalSettings } = await import('../src/domain/settings.js');
const { DomainStore } = await import('../src/domain/store.js');
const { MemoryDb } = await import('../src/memory/db.js');
const { MemoryStore } = await import('../src/memory/store.js');
const { CompactionGate } = await import('../src/runtime/compaction-gate.js');
const { EnvironmentsPool } = await import('../src/runtime/environments-pool.js');
const { EventBus } = await import('../src/runtime/events.js');
const { ModelManager } = await import('../src/runtime/models.js');
const { openPlatformHarness } = await import('../src/runtime/platform-boot.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

test('CompactionGate.compactionSettings() caches across repeated reads and invalidates on config/bot/model changes', async () => {
  const store = new DomainStore();
  const models = new ModelManager();
  await models.init();

  let listBotsCalls = 0;
  const origListBots = store.listBots.bind(store);
  store.listBots = () => {
    listBotsCalls += 1;
    return origListBots();
  };

  const gate = new CompactionGate({
    store,
    models,
    harness: () => {
      throw new Error('harness unused');
    },
    whoIs: async () => {
      throw new Error('whoIs unused');
    },
  });

  // 1. Repeated calls without changes hit cache.
  const first = gate.compactionSettings();
  const second = gate.compactionSettings();
  const third = gate.compactionSettings();
  assert.deepEqual(second, first);
  assert.deepEqual(third, first);
  assert.equal(listBotsCalls, 1, 'repeated compactionSettings() calls must hit cache');

  // Mutating returned object must not poison cached copy.
  second.modelOverrides['bogus/model'] = { reserveTokens: 123 };
  assert.equal('bogus/model' in gate.compactionSettings().modelOverrides, false);
  assert.equal(listBotsCalls, 1);

  // 2. Creating a new bot invalidates cache even though existing bot.yaml files are untouched.
  const bot = store.createBot({ name: 'PerfBot', model: { provider: 'pi-test', modelId: 'test-reasoning' } });
  const afterBotCreate = gate.compactionSettings();
  assert.equal(listBotsCalls, 2);
  assert.ok('pi-test/test-reasoning' in afterBotCreate.modelOverrides);

  // 3. Updating settings.yaml with same byte length (20000 -> 10000) invalidates cache.
  writeGlobalSettings({ 'compaction.triggerTokens': 20_000 });
  const after20k = gate.compactionSettings();
  assert.equal(listBotsCalls, 3);
  assert.equal(after20k.modelOverrides['pi-test/test-reasoning']?.reserveTokens, 12_000);
  writeGlobalSettings({ 'compaction.triggerTokens': 10_000 });
  const after10k = gate.compactionSettings();
  assert.equal(listBotsCalls, 4);
  assert.equal(after10k.modelOverrides['pi-test/test-reasoning']?.reserveTokens, 22_000);
  assert.notDeepEqual(after10k, after20k);

  // 4. Updating bot.yaml model invalidates cache.
  store.saveBot({ ...bot, model: { provider: 'pi-test', modelId: 'test-plain' } });
  const afterBotEdit = gate.compactionSettings();
  assert.equal(listBotsCalls, 5);
  assert.ok('pi-test/test-plain' in afterBotEdit.modelOverrides);

  // 5. Deleting the bot invalidates cache.
  store.deleteBot(bot.id);
  gate.compactionSettings();
  assert.equal(listBotsCalls, 6);

  // 6. ModelManager.reload() increments catalogVersion and invalidates cache.
  const versionBefore = models.catalogVersion;
  await models.reload();
  assert.equal(models.catalogVersion, versionBefore + 1);
  gate.compactionSettings();
  assert.equal(listBotsCalls, 7);

  // 7. Modifying models.json on disk invalidates cache even before reload().
  const rawModels = fs.readFileSync(modelsPath, 'utf8');
  fs.writeFileSync(modelsPath, `${rawModels}\n`, 'utf8');
  gate.compactionSettings();
  assert.equal(listBotsCalls, 8);
});

test('openPlatformHarness() does not evaluate compactionSettings() on session document touches', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-harness-lazy-'));
  const runtimeDb = path.join(scratch, 'runtime.db');
  const storage = await openNodeSqliteStorage(runtimeDb);
  const models = new ModelManager();
  await models.init();
  const store = new DomainStore();
  const events = new EventBus();
  const environmentsPool = new EnvironmentsPool();

  let compactionCalls = 0;
  const harness = await openPlatformHarness(
    storage,
    {
      models,
      registry: createRegistry(),
      store,
      events,
      environmentsPool,
      threads: () => undefined,
      compactionSettings: () => {
        compactionCalls += 1;
        return {
          enabled: true,
          reserveTokens: 16_384,
          keepRecentTokens: 20_000,
          backgroundTokens: 32_768,
          modelOverrides: {},
        };
      },
    },
    BACKGROUND_CONTEXT,
  );

  try {
    assert.equal(compactionCalls, 0);
    const first = await harness.createConversation({ ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
    const firstWatch = await first.watch(BACKGROUND_CONTEXT);
    await firstWatch.stop();
    await first.entries({ order: 'descending' }, 50, undefined, BACKGROUND_CONTEXT);
    const afterFirst = compactionCalls;
    assert.ok(afterFirst <= 1, `expected at most 1 settings read on initial conversation, got ${afterFirst}`);
    for (let i = 0; i < 10; i += 1) {
      const conv = await harness.createConversation({ ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
      const watch = await conv.watch(BACKGROUND_CONTEXT);
      await watch.stop();
      await conv.entries({ order: 'descending' }, 50, undefined, BACKGROUND_CONTEXT);
    }
    assert.equal(
      compactionCalls,
      afterFirst,
      'documentRetentionMs / watch / entries must not eagerly compute compactionSettings() per conversation',
    );
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await storage.close(BACKGROUND_CONTEXT);
    environmentsPool.closeAll();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('MemoryDb.rebuildIndexesIfNeeded() skips clean tables and catches missing, phantom, middle-gap, and migrated FTS drift', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-memory-fts-'));
  const memDbFile = path.join(scratch, 'memory.db');
  const memoryDb = new MemoryDb(memDbFile);

  try {
    // 1. Empty tables are in sync -> no rebuild.
    assert.deepEqual(memoryDb.rebuildIndexesIfNeeded(), { memoryDocs: false, chunks: false });

    // 2. Normal atomic writes stay in sync -> no rebuild.
    memoryDb.upsertMemoryDoc({ scope: 'user', owner: 'global', path: path.join(scratch, 'USER.md'), text: 'alpha memory needle' });
    memoryDb.indexChunk({ conversationId: '1', entryId: '1', botId: 'bot1', kind: 'user', ts: 100, text: 'chunk one needle' });
    memoryDb.indexChunk({ conversationId: '1', entryId: '2', botId: 'bot1', kind: 'user', ts: 101, text: 'chunk two needle' });
    memoryDb.indexChunk({ conversationId: '1', entryId: '3', botId: 'bot1', kind: 'user', ts: 102, text: 'chunk three needle' });
    assert.deepEqual(memoryDb.rebuildIndexesIfNeeded(), { memoryDocs: false, chunks: false });

    // 3. Direct insert into chunks without chunks_fts -> external-content COUNT(*) on chunks_fts lies (matches chunks),
    //    but rebuildIndexesIfNeeded() checks chunks_fts_docsize and detects the missing row.
    memoryDb.db
      .prepare('INSERT INTO chunks (conversation_id, entry_id, bot_id, kind, ts, text) VALUES (?, ?, ?, ?, ?, ?)')
      .run('1', '4', 'bot1', 'user', 103, 'unsyncedchunkfour');
    assert.equal(memoryDb.searchChunks('unsyncedchunkfour', ['bot1'], 10).length > 0, true, 'sanity: LIKE fallback finds it');
    const directFtsBefore = memoryDb.db.prepare("SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH 'unsyncedchunkfour'").get() as { n: number };
    assert.equal(directFtsBefore.n, 0);
    assert.deepEqual(memoryDb.rebuildIndexesIfNeeded(), { memoryDocs: false, chunks: true });
    const directFtsAfter = memoryDb.db.prepare("SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH 'unsyncedchunkfour'").get() as { n: number };
    assert.equal(directFtsAfter.n, 1);
    assert.deepEqual(memoryDb.rebuildIndexesIfNeeded(), { memoryDocs: false, chunks: false });

    // 4. Direct delete from chunks without deleting from chunks_fts -> phantom FTS row detected & cleared.
    memoryDb.db.prepare("DELETE FROM chunks WHERE entry_id = '2'").run();
    assert.deepEqual(memoryDb.rebuildIndexesIfNeeded(), { memoryDocs: false, chunks: true });
    const phantomHit = memoryDb.db.prepare("SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH 'chunk two'").get() as { n: number };
    assert.equal(phantomHit.n, 0);

    // 5. Middle-gap drift where COUNT, MIN(id), and MAX(id) still match (e.g. one row missing in FTS, one phantom in FTS).
    memoryDb.db.prepare("INSERT INTO chunks_fts (chunks_fts, rowid, text) VALUES ('delete', 3, 'chunk three needle')").run();
    memoryDb.db.prepare("INSERT INTO chunks_fts (rowid, text) VALUES (9999, 'phantommiddle')").run();
    assert.deepEqual(memoryDb.rebuildIndexesIfNeeded(), { memoryDocs: false, chunks: true });
    assert.deepEqual(memoryDb.rebuildIndexesIfNeeded(), { memoryDocs: false, chunks: false });

    // 6. memory_docs drift only rebuilds memory_docs_fts: missing row, phantom row, and equal-count different-id drift.
    memoryDb.db
      .prepare("INSERT INTO memory_docs (scope, owner, path, rev, text, updated_at) VALUES ('user', 'global', '/tmp/missing.md', 1, 'unsynceddocneedle', 1000)")
      .run();
    assert.deepEqual(memoryDb.rebuildIndexesIfNeeded(), { memoryDocs: true, chunks: false });
    assert.deepEqual(memoryDb.rebuildIndexesIfNeeded(), { memoryDocs: false, chunks: false });

    // Phantom row in memory_docs_fts (delete from content table without deleting from FTS).
    memoryDb.db.prepare("DELETE FROM memory_docs WHERE path = '/tmp/missing.md'").run();
    assert.deepEqual(memoryDb.rebuildIndexesIfNeeded(), { memoryDocs: true, chunks: false });
    assert.deepEqual(memoryDb.rebuildIndexesIfNeeded(), { memoryDocs: false, chunks: false });

    // Equal COUNT/MIN/MAX in memory_docs with one missing and one phantom id in the middle.
    memoryDb.db
      .prepare("INSERT INTO memory_docs (scope, owner, path, rev, text, updated_at) VALUES ('user', 'global', '/tmp/mid1.md', 1, 'docmidone', 1001)")
      .run();
    memoryDb.db
      .prepare("INSERT INTO memory_docs (scope, owner, path, rev, text, updated_at) VALUES ('user', 'global', '/tmp/mid2.md', 1, 'docmidtwo', 1002)")
      .run();
    memoryDb.db
      .prepare("INSERT INTO memory_docs (scope, owner, path, rev, text, updated_at) VALUES ('user', 'global', '/tmp/mid3.md', 1, 'docmidthree', 1003)")
      .run();
    memoryDb.rebuildIndexesIfNeeded();
    const midRow = memoryDb.db
      .prepare("SELECT rowid AS rid FROM memory_docs WHERE path = '/tmp/mid2.md'")
      .get() as { rid: number };
    memoryDb.db
      .prepare("INSERT INTO memory_docs_fts (memory_docs_fts, rowid, text) VALUES ('delete', ?, 'docmidtwo')")
      .run(midRow.rid);
    memoryDb.db.prepare("INSERT INTO memory_docs_fts (rowid, text) VALUES (?, 'phantomdocmid')").run(midRow.rid + 1000);
    // Keep MIN/MAX anchored by inserting a higher real doc id that is indexed.
    memoryDb.db
      .prepare("INSERT INTO memory_docs (rowid, scope, owner, path, rev, text, updated_at) VALUES (?, 'user', 'global', '/tmp/anchor.md', 1, 'docanchor', 1004)")
      .run(midRow.rid + 2000);
    const anchorRow = memoryDb.db
      .prepare("SELECT rowid AS rid FROM memory_docs WHERE path = '/tmp/anchor.md'")
      .get() as { rid: number };
    memoryDb.db.prepare('INSERT INTO memory_docs_fts (rowid, text) VALUES (?, ?)').run(anchorRow.rid, 'docanchor');
    const docCounts = memoryDb.db
      .prepare('SELECT COUNT(*) AS n, MIN(rowid) AS minId, MAX(rowid) AS maxId FROM memory_docs')
      .get() as { n: number; minId: number; maxId: number };
    const docFtsCounts = memoryDb.db
      .prepare('SELECT COUNT(*) AS n, MIN(id) AS minId, MAX(id) AS maxId FROM memory_docs_fts_docsize')
      .get() as { n: number; minId: number; maxId: number };
    assert.deepEqual(docFtsCounts, docCounts, 'sanity: COUNT/MIN/MAX match before equal-count drift check');
    assert.deepEqual(memoryDb.rebuildIndexesIfNeeded(), { memoryDocs: true, chunks: false });
    assert.deepEqual(memoryDb.rebuildIndexesIfNeeded(), { memoryDocs: false, chunks: false });

    // 7. Legacy team_id migration forces a one-time chunks_fts rebuild on reopen.
    memoryDb.db.exec('ALTER TABLE chunks ADD COLUMN team_id TEXT');
    memoryDb.close();
    const reopened = new MemoryDb(memDbFile);
    try {
      assert.deepEqual(reopened.rebuildIndexesIfNeeded(), { memoryDocs: false, chunks: true });
      assert.deepEqual(reopened.rebuildIndexesIfNeeded(), { memoryDocs: false, chunks: false });
    } finally {
      reopened.close();
    }
  } finally {
    if (memoryDb.db.isOpen) memoryDb.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('MemoryStore.reindex() skips unchanged files without bumping rev/updated_at, and picks up changed files', () => {
  const memoryDb = new MemoryDb(path.join(PATHS.data, 'reindex-test-memory.db'));
  const store = new MemoryStore(memoryDb);

  try {
    fs.mkdirSync(path.dirname(PATHS.user), { recursive: true });
    fs.writeFileSync(PATHS.user, 'first memory line\n', 'utf8');
    fs.mkdirSync(botMemoryDir('b1'), { recursive: true });
    fs.mkdirSync(botDir('b1'), { recursive: true });
    fs.writeFileSync(path.join(botMemoryDir('b1'), 'MEMORY.md'), 'bot memory line\n', 'utf8');

    store.reindex();
    const rev1 = memoryDb.docRev('user', 'global', PATHS.user);
    assert.equal(rev1, 1);
    const updatedAt1 = (
      memoryDb.db.prepare('SELECT updated_at FROM memory_docs WHERE scope = ? AND owner = ? AND path = ?').get('user', 'global', PATHS.user) as {
        updated_at: number;
      }
    ).updated_at;

    // Second reindex with identical content does not bump rev or updated_at.
    store.reindex();
    assert.equal(memoryDb.docRev('user', 'global', PATHS.user), 1);
    const updatedAt2 = (
      memoryDb.db.prepare('SELECT updated_at FROM memory_docs WHERE scope = ? AND owner = ? AND path = ?').get('user', 'global', PATHS.user) as {
        updated_at: number;
      }
    ).updated_at;
    assert.equal(updatedAt2, updatedAt1);

    // Modified file bumps rev and updates FTS index.
    fs.writeFileSync(PATHS.user, 'first memory line\nsecondchangedline\n', 'utf8');
    store.reindex();
    assert.equal(memoryDb.docRev('user', 'global', PATHS.user), 2);
    assert.equal(memoryDb.searchDocs('secondchangedline', [{ scope: 'user', owner: 'global' }], 5).length, 1);
    assert.deepEqual(memoryDb.rebuildIndexesIfNeeded(), { memoryDocs: false, chunks: false });
  } finally {
    memoryDb.close();
  }
});
