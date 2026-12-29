import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

import './helpers/hermetic-models.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-boot-backfill-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-boot-backfill-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { Platform } = await import('../src/runtime/platform.js');
const { AppThread, AppThreadIndex } = await import('../src/domain/docs.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { threadIndexRow, upsertThreadIndexRows } = await import('../src/db/thread-index.js');
const { backfillThreadDocs } = await import('../src/runtime/threads/records.js');
const { createBootTimer, runBootRepairs } = await import('../src/runtime/platform-boot.js');
import type { ThreadServiceState } from '../src/runtime/threads/internal.js';
import type { ThreadService } from '../src/runtime/threads.js';
import type { BotDb } from '../src/db.js';
import type { MemoryStore } from '../src/memory/store.js';
import type { MemoryDb } from '../src/memory/db.js';

const MODEL = { provider: 'nope', modelId: 'nope' };
const MISSING_CONVERSATION_ID = '999999';

const platform = new Platform();
await platform.start();

after(async () => {
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

const threadsOf = (target: InstanceType<typeof Platform>) =>
  (target as unknown as { threads: ThreadService }).threads;

const stateOf = (threads: ThreadService) =>
  (threads as unknown as { state: ThreadServiceState }).state;

async function captureStreams(fn: () => Promise<void>): Promise<{ stdout: string; stderr: string }> {
  const origStdout = process.stdout.write.bind(process.stdout);
  const origStderr = process.stderr.write.bind(process.stderr);
  let stdout = '';
  let stderr = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;
  try {
    await fn();
  } finally {
    process.stdout.write = origStdout;
    process.stderr.write = origStderr;
  }
  return { stdout, stderr };
}

test('backfillThreadDocs skips missing conversations, backfills healthy ones, and preserves thread_index rows', async () => {
  const bot = platform.store.createBot({ name: 'BackfillBot', model: MODEL });
  const healthyIds: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    const conv = await platform.harnessInstance.createConversation(
      { ownership: { kind: 'ownerless' } },
      BACKGROUND_CONTEXT,
    );
    healthyIds.push(String(conv.id));
  }

  const baseTime = 1_700_000_000_000;
  const rows = [
    ...healthyIds.map((conversationId, idx) => ({
      conversationId,
      botId: bot.id,
      kind: 'dm' as const,
      taskId: '',
      title: `Healthy ${idx + 1}`,
      depth: 0,
      createdAt: baseTime + idx,
      archived: false,
    })),
    {
      conversationId: MISSING_CONVERSATION_ID,
      botId: bot.id,
      kind: 'dm' as const,
      taskId: '',
      title: 'Missing Conversation',
      depth: 0,
      createdAt: baseTime + 99,
      archived: false,
    },
  ];

  // Put entries in both app.thread-index and thread_index, leaving app.thread docs absent.
  await platform.harnessInstance.commit(async (tx) => {
    const index = await tx.doc(AppThreadIndex);
    for (const row of rows) index.threads[row.conversationId] = row;
  }, BACKGROUND_CONTEXT);
  upsertThreadIndexRows(platform.db.db, rows);

  const threads = threadsOf(platform);
  const result = await threads.backfillThreadDocs();
  assert.deepEqual(result, { written: 3, skipped: 1 });

  for (let i = 0; i < healthyIds.length; i += 1) {
    const doc = await platform.harnessInstance.snapshot(
      AppThread,
      conversationIdOf(healthyIds[i]!),
      BACKGROUND_CONTEXT,
    );
    assert.equal(doc?.botId, bot.id, `healthy conversation ${healthyIds[i]} should get app.thread.botId`);
    assert.equal(doc?.title, `Healthy ${i + 1}`);
  }

  // The missing conversation row must stay in thread_index (skip only, do not delete).
  assert.equal(threadIndexRow(platform.db.db, MISSING_CONVERSATION_ID)?.conversationId, MISSING_CONVERSATION_ID);

  // Idempotent on subsequent boot: healthy docs already exist, only missing conversation is skipped again.
  assert.deepEqual(await threads.backfillThreadDocs(), { written: 0, skipped: 1 });
});

test('backfillThreadDocs still throws genuine storage errors', async () => {
  const realState = stateOf(threadsOf(platform));
  const convError = new Error('SQLITE_IOERR: disk I/O error');
  const docError = new Error('SQLITE_CORRUPT: database disk image is malformed');
  const snapshotError = new Error('SQLITE_BUSY: database is locked');

  const baseHarness = realState.harness;
  await assert.rejects(
    () =>
      backfillThreadDocs({
        ...realState,
        harness: {
          snapshot: async () => {
            throw snapshotError;
          },
          commit: baseHarness.commit.bind(baseHarness),
        } as unknown as ThreadServiceState['harness'],
      }),
    (err) => err === snapshotError,
  );

  await assert.rejects(
    () =>
      backfillThreadDocs({
        ...realState,
        harness: {
          snapshot: async () => undefined,
          commit: async (fn: (tx: unknown) => Promise<unknown>) =>
            fn({
              conversation: async () => {
                throw convError;
              },
              doc: async () => {
                throw new Error('doc should not be reached');
              },
            }),
        } as unknown as ThreadServiceState['harness'],
      }),
    (err) => err === convError,
  );

  await assert.rejects(
    () =>
      backfillThreadDocs({
        ...realState,
        harness: {
          snapshot: async () => undefined,
          commit: async (fn: (tx: unknown) => Promise<unknown>) =>
            fn({
              conversation: async () => ({ id: 1 }),
              doc: async () => {
                throw docError;
              },
            }),
        } as unknown as ThreadServiceState['harness'],
      }),
    (err) => err === docError,
  );
});

test('createBootTimer formats summary with injected clock, folds short steps, and preserves errors', async () => {
  let now = 100;
  const timer = createBootTimer(() => now);

  const syncValue = timer.time('models.init', () => {
    now += 12;
    return 'ok';
  });
  assert.equal(syncValue, 'ok');

  timer.time('tiny.a', () => {
    now += 0.4;
  });
  timer.time('tiny.b', () => {
    now += 0.4;
  });
  timer.time('tiny.c', () => {
    now += 0.4;
  });

  const asyncError = new Error('boom');
  await assert.rejects(
    () =>
      timer.timeAsync('failing.step', async () => {
        now += 7;
        throw asyncError;
      }),
    (err) => err === asyncError,
  );

  const syncError = new Error('sync boom');
  assert.throws(
    () =>
      timer.time('failing.sync', () => {
        now += 3;
        throw syncError;
      }),
    (err) => err === syncError,
  );

  assert.equal(timer.totalMs(), 23);
  assert.equal(
    timer.formatSummary(),
    'boot timing: total=23ms (models.init=12ms, failing.step=7ms, failing.sync=3ms, other(3)=1ms)',
  );
  assert.equal(
    timer.formatSummary(0),
    'boot timing: total=23ms (models.init=12ms, tiny.a=0ms, tiny.b=0ms, tiny.c=0ms, failing.step=7ms, failing.sync=3ms)',
  );
});

test('runBootRepairs logs one backfill summary line and records per-step timings without altering throw behavior', async () => {
  let now = 0;
  const timer = createBootTimer(() => now);
  const makeDeps = (overrides?: {
    backfill?: () => Promise<{ written: number; skipped: number }>;
    reindex?: () => number;
  }) => ({
    threads: {
      reconcileThreadIndex: async () => {
        now += 2;
        return { entries: 1, changed: 0 };
      },
      hideLegacyTaskThreads: async () => {
        now += 3;
        return { hidden: 0 };
      },
      archiveDuplicateDmThreads: async () => {
        now += 4;
        return { archived: 0 };
      },
      botIdOf: () => undefined,
      backfillThreadDocs: async () => {
        now += 5;
        return overrides?.backfill ? overrides.backfill() : { written: 2, skipped: 1 };
      },
    } as unknown as ThreadService,
    db: { db: platform.db.db } as unknown as BotDb,
    memory: {
      reindex: () => {
        now += 6;
        return overrides?.reindex ? overrides.reindex() : 0;
      },
    } as unknown as MemoryStore,
    memoryDb: {
      backfillMissingBotIds: () => {
        now += 7;
        return { updated: 0, unresolved: 0 };
      },
      rebuildIndexesIfNeeded: () => {
        now += 8;
        return { memoryDocs: false, chunks: false };
      },
    } as unknown as MemoryDb,
    migrateLegacyConfig: () => {
      now += 1;
    },
    migrateLegacyTeamsDir: () => {
      now += 1;
    },
    migrateLegacyWorkspaces: () => {
      now += 1;
    },
    reindexThreads: async () => {},
    timer,
  });

  const out1 = await captureStreams(() => runBootRepairs(makeDeps()));
  const backfillLines = out1.stdout.split('\n').filter((line) => line.includes('app.thread'));
  assert.deepEqual(backfillLines.length, 1, 'should emit a single summary line for backfill');
  assert.match(backfillLines[0]!, /backfilled app\.thread for 2 conversation\(s\), skipped 1 missing/);
  assert.equal(out1.stderr, '', 'skipping missing conversations should not warn');
  assert.equal(
    timer.formatSummary(0),
    'boot timing: total=38ms (repair.reconcileThreadIndex=2ms, repair.hideLegacyTaskThreads=3ms, repair.migrateLegacyConfig=1ms, repair.migrateLegacyTeamsDir=1ms, repair.migrateLegacyWorkspaces=1ms, repair.archiveDuplicateDmThreads=4ms, repair.backfillMissingBotIds=7ms, repair.backfillThreadDocs=5ms, repair.memory.reindex=6ms, repair.rebuildIndexesIfNeeded=8ms)',
  );

  // When both written and skipped are 0, emit no backfill summary line.
  const out2 = await captureStreams(() =>
    runBootRepairs(makeDeps({ backfill: async () => ({ written: 0, skipped: 0 }) })),
  );
  assert.equal(out2.stdout.includes('app.thread'), false);

  // Non-best-effort step failure still rejects unchanged and records its timing.
  const reindexError = new Error('reindex failed');
  const errTimer = createBootTimer(() => now);
  await assert.rejects(
    () =>
      runBootRepairs({
        ...makeDeps({
          reindex: () => {
            throw reindexError;
          },
        }),
        timer: errTimer,
      }),
    (err) => err === reindexError,
  );
  assert.match(errTimer.formatSummary(0), /repair\.memory\.reindex=6ms/);
});
