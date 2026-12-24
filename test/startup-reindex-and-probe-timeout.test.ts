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
const { parseProbeTimeoutMs, resolveProbeTimeoutMs, runUpgrade } = await import('../src/cli/update.js');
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

test('incremental recall_seed_head watermark skips unchanged threads, keeps short messages indexable, and resets on forgetConversation', async () => {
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

    const entryCalls: Array<{ minEntryId?: number; order?: 'ascending' | 'descending' }> = [];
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
          entryCalls.push({ minEntryId: query.minEntryId, order: query.order });
          const minId = query.minEntryId ?? 0;
          const filtered = entries.filter((item) => item.id >= minId);
          filtered.sort((a, b) => (query.order === 'ascending' ? a.id - b.id : b.id - a.id));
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

    // 1. First seed starts from the **oldest** page (ascending) and queues entries 1 and 2; the watermark is NOT
    //    stamped before chunks flush, and a call that queued chunks asks for one more round after the drain.
    assert.equal(await service.seedThreadIndex('42', memDb), 'more');
    assert.equal(entryCalls.at(-1)?.order, 'ascending', 'first seed pages from the oldest entry, not the newest');
    assert.equal(entryCalls.at(-1)?.minEntryId, 1);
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

    // 4. A 1–2 char message is indexable (P2-2): it must reach `chunks`, and until it does the watermark must
    //    NOT move past it — 1,000 「好」 in a row used to be silently dropped from recall by a `length < 3` gate.
    entries.push({
      id: 3,
      conversationId: 42,
      kind: 'pi.user',
      model: [{ role: 'user', content: '好' }],
      data: { text: '好' },
    });
    assert.equal(await service.seedThreadIndex('42', memDb), 'more');
    assert.equal(memDb.recallSeedHead('42'), 2, 'a queued short message must hold the watermark back');
    assert.equal(live.indexQueueStats().pending, 1);
    live.flushIndexNow();
    assert.equal(origIndexedEntries('42').has('3'), true, 'the 1-char message must be persisted as a chunk');
    assert.deepEqual(
      memDb.searchChunks('好', ['bot-1'], 5).map((hit) => hit.text),
      ['好'],
      'the 1-char message must be recallable',
    );
    assert.equal(await service.seedThreadIndex('42', memDb), 'scanned');
    assert.equal(memDb.recallSeedHead('42'), 3);
    assert.equal(await service.seedThreadIndex('42', memDb), 'skipped');
    assert.equal(entryCalls.at(-1)?.minEntryId, 4);

    // 4b. A whitespace-only entry can never produce a chunk, so it must not stall the watermark (推进不能卡住).
    entries.push({
      id: 4,
      conversationId: 42,
      kind: 'pi.user',
      model: [{ role: 'user', content: '   ' }],
      data: { text: '   ' },
    });
    assert.equal(await service.seedThreadIndex('42', memDb), 'scanned');
    assert.equal(origIndexedEntries('42').has('4'), false, 'blank text must not be indexed');
    assert.equal(memDb.recallSeedHead('42'), 4, 'blank entries must still advance the watermark');

    // 5. New indexable entry advances watermark once flushed and confirmed.
    entries.push({
      id: 5,
      conversationId: 42,
      kind: 'pi.user',
      model: [{ role: 'user', content: 'fifth searchable line' }],
      data: { text: 'fifth searchable line' },
    });
    assert.equal(await service.seedThreadIndex('42', memDb), 'more');
    assert.equal(memDb.recallSeedHead('42'), 4);
    live.flushIndexNow();
    assert.equal(await service.seedThreadIndex('42', memDb), 'scanned');
    assert.equal(memDb.recallSeedHead('42'), 5);
    // 换行扫读：watermark 之后按 ascending 分页，绝不因为只看到「最新一页」就把中间那批跳过。
    assert.equal(entryCalls.at(-1)?.order, 'ascending');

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

    // Snapshot the first timer callback as it returns. Sleeping 60ms races the continuation tick:
    // the first flush is scheduled at 50ms (`INDEX_FLUSH_DELAY_MS`) and the next at +10ms
    // (`INDEX_FLUSH_CONTINUE_MS`), so a loaded event loop runs both before the sleep resolves and the
    // assertion used to see 50 (or all 60). The numbers below are those two delays, not a timeout to widen.
    const realSetTimeout = global.setTimeout;
    const firstSlice: { indexed: number; pending: number }[] = [];
    global.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
      if ((ms === 50 || ms === 10) && typeof fn === 'function') {
        return realSetTimeout(() => {
          fn(...rest);
          if (firstSlice.length === 0) {
            firstSlice.push({
              indexed: memDb.indexedEntries('99').size,
              pending: live.memoryIndexQueue.length,
            });
          }
        }, ms);
      }
      return realSetTimeout(fn as never, ms as never, ...(rest as []));
    }) as typeof setTimeout;
    try {
      for (let i = 1; i <= 60; i += 1) {
        const text = `chunk drain item ${i}`;
        const queued = live.indexEntry('99', {
          id: i as never,
          conversationId: 99 as never,
          kind: 'pi.user',
          model: [{ role: 'user', content: text }],
          data: { text },
        } as never);
        assert.equal(queued, 'queued');
      }

      await waitFor(() => (firstSlice.length > 0 ? true : undefined), 'first timer slice');
      const afterFirstTick = firstSlice[0]!.indexed;
      assert.ok(afterFirstTick > 0 && afterFirstTick <= 25, `expected sliced first tick (1..25), got ${afterFirstTick}`);
      assert.ok(firstSlice[0]!.pending > 0, 'queue should still hold remaining items after first slice');

      await waitFor(
        () => (memDb.indexedEntries('99').size === 60 ? true : undefined),
        'all 60 chunks drained across ticks',
      );
      assert.equal(live.memoryIndexQueue.length, 0);
    } finally {
      global.setTimeout = realSetTimeout;
    }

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
  // A negative number is out of range, not a missing value: the old code reported "requires a value" for `-1`
  // because it treated every leading dash as "next token is a flag".
  await assert.rejects(main(['upgrade', '--probe-timeout', '-1'], { runUpgrade: rejectSpy }), /1–3600/);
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

test('probe timeout precedence: CLI > env > 300s, and a malformed env only warns (P2-1)', async () => {
  // --- resolver matrix ------------------------------------------------------------------------------
  assert.equal(resolveProbeTimeoutMs(45_000, '120'), 45_000, 'CLI beats a valid env');
  assert.equal(resolveProbeTimeoutMs(45_000, 'garbage'), 45_000, 'CLI beats a malformed env');
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  assert.equal(resolveProbeTimeoutMs(undefined, '120', warn), 120_000, 'env is used when the CLI is silent');
  assert.equal(warnings.length, 0);
  assert.equal(resolveProbeTimeoutMs(undefined, 'garbage', warn), 300_000, 'malformed env degrades to 300s');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /PI_BOT_UPGRADE_PROBE_TIMEOUT/);
  assert.equal(resolveProbeTimeoutMs(undefined, '   ', warn), 300_000, 'blank env counts as unset');
  assert.equal(warnings.length, 1, 'blank/absent env must not warn');
  assert.equal(resolveProbeTimeoutMs(undefined, undefined, warn), 300_000);

  // --- end to end through runUpgrade ----------------------------------------------------------------
  const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-probe-matrix-'));
  const origEnv = process.env.PI_BOT_UPGRADE_PROBE_TIMEOUT;
  try {
    fs.mkdirSync(path.join(tempRepo, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(tempRepo, 'package.json'), JSON.stringify({ name: 'mock', version: '1.0.0' }), 'utf8');
    const runOnce = async (options: { probeTimeoutMs?: number }) => {
      const progress: string[] = [];
      const warned: string[] = [];
      const result = await runUpgrade({
        targetDir: tempRepo,
        dataDir: path.join(tempRepo, 'data'),
        skipPreflight: true,
        skipBackup: true,
        skipPull: true,
        skipTypecheck: true,
        skipBuild: true,
        skipRestart: true,
        writeStatus: false,
        ...options,
        probeHealth: async () => ({ ok: true, version: '1.0.0' }),
        onProgress: (_step, _total, message) => progress.push(message),
        onWarning: (message) => warned.push(message),
      });
      return { result, progress, warned };
    };

    // 1. The regression itself: `PI_BOT_UPGRADE_PROBE_TIMEOUT=garbage pi-bot upgrade --probe-timeout 45`
    //    used to throw and fail the upgrade. It must now succeed with the CLI value.
    process.env.PI_BOT_UPGRADE_PROBE_TIMEOUT = 'garbage';
    const withCli = await runOnce({ probeTimeoutMs: 45_000 });
    assert.equal(withCli.result.ok, true, 'a valid CLI flag must survive a garbage env var');
    assert.ok(withCli.progress.some((m) => m.includes('最多等待 45 秒')), JSON.stringify(withCli.progress));
    assert.equal(withCli.warned.length, 0, 'nothing to warn about when the CLI value wins outright');

    // 2. env alone and malformed: warn + default 300s, upgrade still runs.
    const envOnly = await runOnce({});
    assert.equal(envOnly.result.ok, true);
    assert.ok(envOnly.progress.some((m) => m.includes('最多等待 300 秒')), JSON.stringify(envOnly.progress));
    assert.equal(envOnly.warned.length, 1);
    assert.match(envOnly.warned[0]!, /garbage/);

    // 3. env alone and valid is honoured.
    process.env.PI_BOT_UPGRADE_PROBE_TIMEOUT = '120';
    const envValid = await runOnce({});
    assert.ok(envValid.progress.some((m) => m.includes('最多等待 120 秒')), JSON.stringify(envValid.progress));

    // 4. env and CLI both valid: CLI wins.
    const bothValid = await runOnce({ probeTimeoutMs: 60_000 });
    assert.ok(bothValid.progress.some((m) => m.includes('最多等待 60 秒')), JSON.stringify(bothValid.progress));
    assert.equal(bothValid.warned.length, 0);
  } finally {
    if (origEnv === undefined) delete process.env.PI_BOT_UPGRADE_PROBE_TIMEOUT;
    else process.env.PI_BOT_UPGRADE_PROBE_TIMEOUT = origEnv;
    fs.rmSync(tempRepo, { recursive: true, force: true });
  }
});

test('indexEntry reports queued vs skipped so 1-2 char messages stay recallable (P2-2)', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-short-entry-'));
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
    const userEntry = (id: number, text: string) =>
      ({ id, conversationId: 77, kind: 'pi.user', model: [{ role: 'user', content: text }], data: { text } }) as never;

    assert.equal(live.indexEntry('77', userEntry(1, '好')), 'queued');
    assert.equal(live.indexEntry('77', userEntry(2, '收到')), 'queued');
    assert.equal(live.indexEntry('77', userEntry(3, '可以')), 'queued');
    assert.equal(live.indexEntry('77', userEntry(4, '   \n\t ')), 'skipped', 'blank text is never indexable');
    assert.equal(live.indexEntry('77', userEntry(5, '')), 'skipped');

    live.flushIndexNow();
    assert.deepEqual(
      [...memDb.indexedEntries('77')].sort(),
      ['1', '2', '3'],
      'short messages are chunked, blank entries are not',
    );
    // Real recall (LIKE fallback covers queries shorter than one trigram): the acknowledgement is findable.
    assert.deepEqual(
      memDb.searchChunks('好', ['bot-1'], 5).map((hit) => hit.text),
      ['好'],
    );
    assert.deepEqual(
      memDb.searchChunks('收到', ['bot-1'], 5).map((hit) => hit.text),
      ['收到'],
    );
  } finally {
    memDb.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('recall index queue is bounded: the cap drops the oldest chunk and counts it (P2-3)', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-queue-cap-'));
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
    const cap = live.indexQueueStats().max;
    assert.ok(cap > 0 && cap <= 20_000, `unexpected queue cap ${cap}`);
    assert.deepEqual(live.indexQueueStats(), { pending: 0, dropped: 0, max: cap });

    // Synchronous burst: the 50ms timer cannot fire mid-loop, so the queue really has to hold the overflow.
    const overflow = 250;
    for (let i = 1; i <= cap + overflow; i += 1) {
      const text = `burst chunk ${i}`;
      live.indexEntry('88', {
        id: i as never,
        conversationId: 88 as never,
        kind: 'pi.user',
        model: [{ role: 'user', content: text }],
        data: { text },
      } as never);
    }
    const stats = live.indexQueueStats();
    assert.equal(stats.pending, cap, 'the queue must never exceed its cap');
    assert.equal(stats.dropped, overflow, 'every overflow is counted, never silently swallowed');
    // Oldest dropped, newest kept: the freshest messages survive a flood.
    assert.equal(live.memoryIndexQueue.at(-1)?.entryId, String(cap + overflow));

    // Do not let the background timer chew through 10k rows in teardown.
    live.memoryIndexQueue.length = 0;
    live.flushIndexNow(0);
  } finally {
    memDb.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('flushIndexNow honours its deadline, leaves the rest queued and never advances the watermark (P2-3)', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-flush-deadline-'));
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

    const entries = Array.from({ length: 400 }, (_, index) => ({
      id: index + 1,
      conversationId: 99,
      kind: 'pi.user',
      model: [{ role: 'user', content: `queued line ${index + 1}` }],
      data: { text: `queued line ${index + 1}` },
    }));
    const fakeHarness = {
      conversation: async () => ({
        entries: async (query: { order: 'ascending' | 'descending'; minEntryId?: number }) => {
          const minId = query.minEntryId ?? 0;
          const filtered = entries.filter((item) => item.id >= minId).slice(0, 200);
          filtered.sort((a, b) => (query.order === 'ascending' ? a.id - b.id : b.id - a.id));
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

    // Watermark 0 already exists, so this seeds **ascending** from entry 1 (see the P3 note in
    // `seedThreadIndex`): a full 200-entry page must never push the head over entries it never looked at.
    memDb.setRecallSeedHead('99', 0);
    assert.equal(await service.seedThreadIndex('99', memDb), 'more');
    assert.equal(live.indexQueueStats().pending, 200);
    assert.equal(memDb.recallSeedHead('99'), 0, 'a pending queue must not be watermarked');

    // A deadline of 0 still writes one chunk (guaranteed progress), then stops.
    const cut = live.flushIndexNow(0);
    assert.equal(cut.timedOut, true, 'the deadline must actually bite');
    assert.equal(cut.drained, 1);
    assert.equal(cut.pending, 199);
    assert.equal(live.indexQueueStats().pending, 199);
    // Nothing was watermarked, so the leftover is still the seed's job: this is why no data is lost.
    assert.equal(memDb.recallSeedHead('99'), 0);

    // "Restart": the next boot re-reads from the watermark and finishes the job.
    assert.equal(await service.seedThreadIndex('99', memDb), 'more');
    const full = live.flushIndexNow();
    assert.equal(full.timedOut, false);
    assert.equal(full.pending, 0);
    assert.equal(memDb.indexedEntries('99').size, 200);
    assert.equal(await service.seedThreadIndex('99', memDb), 'scanned');
    assert.equal(memDb.recallSeedHead('99'), 200, 'the first page is fully stored, so the head moves to its newest id');
    // Page two (201..400) is queued but not yet written: the head must stay at 200 until it lands.
    assert.equal(await service.seedThreadIndex('99', memDb), 'more');
    assert.equal(memDb.recallSeedHead('99'), 200, 'a full second page must not be skipped over');
    assert.equal(live.indexQueueStats().pending, 200);
    live.flushIndexNow();
    assert.equal(await service.seedThreadIndex('99', memDb), 'scanned');
    assert.equal(memDb.recallSeedHead('99'), 400, 'ascending paging walks the whole backlog instead of skipping it');
    assert.equal(memDb.indexedEntries('99').size, 400);
  } finally {
    memDb.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('Platform.stop() is bounded by the index flush deadline instead of a 112s synchronous drain (P2-3)', async () => {
  const prevDeadline = process.env.PI_BOT_INDEX_STOP_FLUSH_MS;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-stop-deadline-'));
  const dataBackup = process.env.PI_BOT_DATA;
  process.env.PI_BOT_DATA = scratch;
  process.env.PI_BOT_NO_SERVE = '1';
  process.env.PI_BOT_INDEX_STOP_FLUSH_MS = '50';
  let platform: TestPlatform | undefined;
  try {
    platform = new Platform();
    activePlatform = platform;
    await platform.start();

    // Slow chunks: 400 × 20ms is 8s of work, far beyond the 50ms deadline under test.
    // The drain writes through `indexChunksBatch` (one transaction per slice). `indexChunk` runs only when a
    // batch fails and is retried row by row, so hooking that leaves `writes` at 0 and `writes < 400` stays
    // green even if `stop()` is unbounded again.
    const origIndexChunksBatch = platform.memoryDb.indexChunksBatch.bind(platform.memoryDb);
    let writes = 0;
    platform.memoryDb.indexChunksBatch = (chunks) => {
      for (let i = 0; i < chunks.length; i += 1) {
        const until = Date.now() + 20;
        while (Date.now() < until) {
          /* simulate an expensive fts5 insert */
        }
        writes += 1;
      }
      origIndexChunksBatch(chunks);
    };

    const live = (platform as unknown as {
      live: {
        indexEntry(cid: string, record: unknown): string;
        indexQueueStats(): { pending: number };
      };
    }).live;
    for (let i = 1; i <= 400; i += 1) {
      const text = `stop deadline chunk ${i}`;
      live.indexEntry('55', {
        id: i as never,
        conversationId: 55 as never,
        kind: 'pi.user',
        model: [{ role: 'user', content: text }],
        data: { text },
      } as never);
    }

    assert.equal(live.indexQueueStats().pending, 400, 'the chunks must actually be queued before stop()');

    const started = performance.now();
    await platform.stop();
    const elapsedMs = performance.now() - started;
    const pending = live.indexQueueStats().pending;
    activePlatform = undefined;
    assert.ok(elapsedMs < 2_000, `stop() must not synchronously flush 400 slow chunks, took ${Math.round(elapsedMs)}ms`);
    assert.ok(writes > 0, `the flush must go through indexChunksBatch, wrote ${writes}`);
    assert.ok(writes < 400, `expected the flush to be cut short, wrote ${writes}/400`);
    assert.ok(pending > 0, `the deadline must leave chunks queued, pending=${pending}`);
  } finally {
    if (platform && activePlatform) {
      activePlatform = undefined;
    }
    if (prevDeadline === undefined) delete process.env.PI_BOT_INDEX_STOP_FLUSH_MS;
    else process.env.PI_BOT_INDEX_STOP_FLUSH_MS = prevDeadline;
    if (dataBackup === undefined) delete process.env.PI_BOT_DATA;
    else process.env.PI_BOT_DATA = dataBackup;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
