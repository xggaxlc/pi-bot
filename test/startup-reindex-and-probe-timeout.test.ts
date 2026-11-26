import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import './helpers/hermetic-models.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-startup-reindex-'));
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { Platform } = await import('../src/runtime/platform.js');
const { createLiveView } = await import('../src/runtime/live-view.js');
const { MemoryDb } = await import('../src/memory/db.js');
const { DomainStore } = await import('../src/domain/store.js');
const { ModelManager } = await import('../src/runtime/models.js');
const { ConversationService } = await import('../src/runtime/conversation-service.js');
const { parseProbeTimeoutMs, runUpgrade } = await import('../src/cli/update.js');
const { main } = await import('../src/cli/index.js');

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

async function waitFor<T>(read: () => T | undefined, what: string, timeoutMs = 5000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function appendUserEntry(platform: TestPlatform, conversationId: string, text: string): Promise<string> {
  return platform.harnessInstance.commit(async (tx) => {
    const record = await tx.appendEntry(Number(conversationId) as never, {
      kind: 'pi.user',
      model: [{ role: 'user', content: text }],
      data: { text },
    } as never);
    return String(record.id);
  }, BACKGROUND_CONTEXT);
}

test('startup reindex yields via macrotasks so start() and event loop are not blocked, and stop() cancels cleanly', async () => {
  const p1 = new Platform();
  activePlatform = p1;
  await p1.start();

  const bot = p1.store.createBot({ name: 'YieldBot', model: MODEL });
  const dm = await p1.ensureDmThread(bot.id);
  const cid = String(dm.id);
  const entryIds: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    entryIds.push(await appendUserEntry(p1, cid, `startup yield needle ${i}`));
  }

  // Wait for commit observer's queued chunks to flush, then wipe memoryDb chunks/watermarks to simulate cold seed.
  await waitFor(
    () => (p1.memoryDb.indexedEntries(cid).size === entryIds.length ? true : undefined),
    'initial chunks to flush',
  );
  await p1.stop();
  activePlatform = undefined;

  const memDbClean = new MemoryDb(path.join(dataDir, 'memory.db'));
  memDbClean.forgetConversation(cid);
  memDbClean.close();

  const p2 = new Platform();
  activePlatform = p2;
  await p2.start();

  // Immediately after start() resolves, reindexThreads() is still deferred behind its initial macrotask slot,
  // so a setTimeout(0) macrotask runs before seeding finishes.
  let timerRanBeforeSeeded = false;
  await new Promise<void>((resolve) => {
    setTimeout(() => {
      timerRanBeforeSeeded = p2.memoryDb.indexedEntries(cid).size < entryIds.length;
      resolve();
    }, 0);
  });
  assert.equal(timerRanBeforeSeeded, true, 'macrotask should run before background recall seeding completes');

  await waitFor(
    () => (p2.memoryDb.indexedEntries(cid).size === entryIds.length ? true : undefined),
    'background reindex to seed all entries',
  );
  await p2.stop();
  activePlatform = undefined;

  // Immediate stop() right after start() should cancel pending reindex timer cleanly without errors.
  const p3 = new Platform();
  activePlatform = p3;
  await p3.start();
  await p3.stop();
  activePlatform = undefined;
});

test('incremental recall_seed_head watermark skips unchanged threads, advances past short entries, and resets on forgetConversation', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-seed-watermark-'));
  const memDb = new MemoryDb(path.join(scratch, 'memory.db'));
  try {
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

    const entryCalls: Array<{ minEntryId?: number }> = [];
    const entries: Array<{ id: number; conversationId: number; kind: string; model: unknown[]; data: Record<string, unknown> }> = [
      {
        id: 1,
        conversationId: 42,
        kind: 'pi.user',
        model: [{ role: 'user', content: 'first searchable line' }],
        data: { text: 'first searchable line' },
      },
      {
        id: 2,
        conversationId: 42,
        kind: 'pi.user',
        model: [{ role: 'user', content: 'second searchable line' }],
        data: { text: 'second searchable line' },
      },
    ];

    const fakeHarness = {
      conversation: async () => ({
        entries: async (query: { order: 'ascending' | 'descending'; minEntryId?: number }) => {
          entryCalls.push({ minEntryId: query.minEntryId });
          const minId = query.minEntryId ?? 0;
          const filtered = entries.filter((item) => item.id >= minId).sort((a, b) => b.id - a.id);
          return { items: filtered, next: undefined };
        },
      }),
    };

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

    // Spy on indexedEntries to verify unchanged threads skip querying chunks altogether.
    let indexedEntriesLookups = 0;
    const origIndexedEntries = memDb.indexedEntries.bind(memDb);
    memDb.indexedEntries = (cid: string) => {
      indexedEntriesLookups += 1;
      return origIndexedEntries(cid);
    };

    // 1. First seed queues entries 1 and 2; watermark is NOT stamped before chunks flush.
    assert.equal(await service.seedThreadIndex('42', memDb), 'scanned');
    assert.equal(memDb.recallSeedHead('42'), undefined);
    assert.equal(indexedEntriesLookups, 1);

    // 2. Flush chunks synchronously, then re-seed: now queued === 0, so watermark stamps at 2.
    live.flushIndexNow();
    assert.equal(origIndexedEntries('42').size, 2);
    assert.equal(await service.seedThreadIndex('42', memDb), 'scanned');
    assert.equal(memDb.recallSeedHead('42'), 2);
    assert.equal(indexedEntriesLookups, 2);

    // 3. Subsequent seed sees minEntryId = 3 and 0 new entries -> skipped without touching indexedEntries().
    assert.equal(await service.seedThreadIndex('42', memDb), 'skipped');
    assert.equal(entryCalls.at(-1)?.minEntryId, 3);
    assert.equal(indexedEntriesLookups, 2, 'skipped thread must not scan chunks');

    // 4. Short 1-2 char entry ("ok") is non-indexable; seedThreadIndex still advances watermark past it.
    entries.push({
      id: 3,
      conversationId: 42,
      kind: 'pi.user',
      model: [{ role: 'user', content: 'ok' }],
      data: { text: 'ok' },
    });
    assert.equal(await service.seedThreadIndex('42', memDb), 'scanned');
    assert.equal(memDb.recallSeedHead('42'), 3);
    assert.equal(await service.seedThreadIndex('42', memDb), 'skipped');
    assert.equal(entryCalls.at(-1)?.minEntryId, 4);

    // 5. New indexable entry advances watermark once flushed and confirmed.
    entries.push({
      id: 4,
      conversationId: 42,
      kind: 'pi.user',
      model: [{ role: 'user', content: 'fourth searchable line' }],
      data: { text: 'fourth searchable line' },
    });
    assert.equal(await service.seedThreadIndex('42', memDb), 'scanned');
    assert.equal(memDb.recallSeedHead('42'), 3);
    live.flushIndexNow();
    assert.equal(await service.seedThreadIndex('42', memDb), 'scanned');
    assert.equal(memDb.recallSeedHead('42'), 4);

    // 6. forgetConversation clears the watermark.
    memDb.forgetConversation('42');
    assert.equal(memDb.recallSeedHead('42'), undefined);
  } finally {
    memDb.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('live-view drainIndexQueue slices timer flushes and flushIndexNow drains everything synchronously', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-chunk-drain-'));
  const memDb = new MemoryDb(path.join(scratch, 'memory.db'));
  try {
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

    for (let i = 1; i <= 60; i += 1) {
      const text = `chunk drain item ${i}`;
      const queued = live.indexEntry('99', {
        id: i as never,
        conversationId: 99 as never,
        kind: 'pi.user',
        model: [{ role: 'user', content: text }],
        data: { text },
      } as never);
      assert.equal(queued, true);
    }

    // First timer tick (50ms) processes at most 25 items, leaving >0 items for continuation ticks.
    await new Promise((resolve) => setTimeout(resolve, 60));
    const afterFirstTick = memDb.indexedEntries('99').size;
    assert.ok(afterFirstTick > 0 && afterFirstTick <= 25, `expected sliced first tick (1..25), got ${afterFirstTick}`);
    assert.ok(live.memoryIndexQueue.length > 0, 'queue should still hold remaining items after first slice');

    // Wait for continuation ticks to drain all 60 chunks.
    await waitFor(() => (memDb.indexedEntries('99').size === 60 ? true : undefined), 'all 60 chunks drained across ticks');
    assert.equal(live.memoryIndexQueue.length, 0);

    // flushIndexNow() drains >25 items synchronously without waiting for timers.
    for (let i = 61; i <= 120; i += 1) {
      const text = `sync drain item ${i}`;
      live.indexEntry('99', {
        id: i as never,
        conversationId: 99 as never,
        kind: 'pi.user',
        model: [{ role: 'user', content: text }],
        data: { text },
      } as never);
    }
    live.flushIndexNow();
    assert.equal(live.memoryIndexQueue.length, 0);
    assert.equal(memDb.indexedEntries('99').size, 120);
  } finally {
    memDb.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('parseProbeTimeoutMs, CLI --probe-timeout, PI_BOT_UPGRADE_PROBE_TIMEOUT, and --detach propagation', async () => {
  // 1. Unit parsing
  assert.equal(parseProbeTimeoutMs('180'), 180_000);
  assert.equal(parseProbeTimeoutMs('180s'), 180_000);
  assert.equal(parseProbeTimeoutMs('1.5'), 1_500);
  assert.equal(parseProbeTimeoutMs('2500ms'), 2_500);
  for (const bad of ['0', '-10', 'abc', '500ms', '3601', '']) {
    assert.throws(() => parseProbeTimeoutMs(bad), /--probe-timeout/);
  }

  // 2. CLI forwarding (space and = forms, foreground and detach)
  const seen: Array<{ detach?: boolean; probeTimeoutMs?: number }> = [];
  const fakeRunUpgrade: typeof runUpgrade = async (options) => {
    seen.push({ detach: options?.detach, probeTimeoutMs: options?.probeTimeoutMs });
    return { ok: true, message: 'mock', steps: [], startedAt: 0, finished: true };
  };
  await main(['upgrade', '--probe-timeout', '180'], { runUpgrade: fakeRunUpgrade });
  await main(['upgrade', '--detach', '--probe-timeout=240'], { runUpgrade: fakeRunUpgrade });
  assert.deepEqual(seen, [
    { detach: false, probeTimeoutMs: 180_000 },
    { detach: true, probeTimeoutMs: 240_000 },
  ]);

  let calledOnError = 0;
  const rejectSpy: typeof runUpgrade = async () => {
    calledOnError += 1;
    return { ok: true, message: 'mock', steps: [], startedAt: 0, finished: true };
  };
  await assert.rejects(main(['upgrade', '--probe-timeout'], { runUpgrade: rejectSpy }), /requires a value/);
  await assert.rejects(main(['upgrade', '--probe-timeout', '--detach'], { runUpgrade: rejectSpy }), /requires a value/);
  await assert.rejects(main(['upgrade', '--probe-timeout='], { runUpgrade: rejectSpy }), /requires a value/);
  await assert.rejects(main(['upgrade', '--probe-timeout', '0'], { runUpgrade: rejectSpy }), /--probe-timeout/);
  assert.equal(calledOnError, 0);

  // 3. --detach spawns detached child with --probe-timeout forwarded
  const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-detach-probe-'));
  const origSpawn = child_process.spawn;
  const origEnv = process.env.PI_BOT_UPGRADE_PROBE_TIMEOUT;
  try {
    fs.mkdirSync(path.join(tempRepo, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(tempRepo, 'package.json'), JSON.stringify({ name: 'mock', version: '1.0.0' }), 'utf8');
    fs.writeFileSync(path.join(tempRepo, 'bin/pi-bot.mjs'), 'process.exit(0);', 'utf8');

    let spawnedArgs: string[] = [];
    (child_process as { spawn: unknown }).spawn = (_cmd: string, args: string[]) => {
      spawnedArgs = args;
      return { pid: 12345, unref: () => {} };
    };

    const detachRes = await runUpgrade({
      targetDir: tempRepo,
      dataDir: path.join(tempRepo, 'data'),
      detach: true,
      skipPreflight: true,
      writeStatus: false,
      probeTimeoutMs: 180_000,
    });
    assert.equal(detachRes.ok, true);
    const idx = spawnedArgs.indexOf('--probe-timeout');
    assert.ok(idx >= 0, `expected --probe-timeout in detached args: ${JSON.stringify(spawnedArgs)}`);
    assert.equal(spawnedArgs[idx + 1], '180');

    // 4. PI_BOT_UPGRADE_PROBE_TIMEOUT env var fallback & explicit override
    process.env.PI_BOT_UPGRADE_PROBE_TIMEOUT = '120';
    const progressMsgs: string[] = [];
    await runUpgrade({
      targetDir: tempRepo,
      dataDir: path.join(tempRepo, 'data'),
      skipPreflight: true,
      skipBackup: true,
      skipPull: true,
      skipTypecheck: true,
      skipBuild: true,
      skipRestart: true,
      writeStatus: false,
      probeHealth: async () => ({ ok: true, version: '1.0.0' }),
      onProgress: (_s, _t, msg) => progressMsgs.push(msg),
    });
    assert.ok(progressMsgs.some((m) => m.includes('最多等待 120 秒')), `expected env timeout 120s in ${JSON.stringify(progressMsgs)}`);

    progressMsgs.length = 0;
    await runUpgrade({
      targetDir: tempRepo,
      dataDir: path.join(tempRepo, 'data'),
      skipPreflight: true,
      skipBackup: true,
      skipPull: true,
      skipTypecheck: true,
      skipBuild: true,
      skipRestart: true,
      writeStatus: false,
      probeTimeoutMs: 45_000,
      probeHealth: async () => ({ ok: true, version: '1.0.0' }),
      onProgress: (_s, _t, msg) => progressMsgs.push(msg),
    });
    assert.ok(progressMsgs.some((m) => m.includes('最多等待 45 秒')), `expected explicit override 45s in ${JSON.stringify(progressMsgs)}`);
  } finally {
    (child_process as { spawn: unknown }).spawn = origSpawn;
    if (origEnv === undefined) delete process.env.PI_BOT_UPGRADE_PROBE_TIMEOUT;
    else process.env.PI_BOT_UPGRADE_PROBE_TIMEOUT = origEnv;
    fs.rmSync(tempRepo, { recursive: true, force: true });
  }
});
