import assert from 'node:assert/strict';
import test from 'node:test';
import { executeProviderGet } from '../src/domain/provider-probe.js';
import { RoutineService, type RoutineServiceDeps } from '../src/runtime/routines/service.js';
import { errorMessage } from '../src/runtime/errors.js';

test('errorMessage preserves Error.message and stringifies non-Error values', () => {
  assert.equal(errorMessage(new Error('boom')), 'boom');
  assert.equal(errorMessage(new Error('')), '');
  assert.equal(errorMessage('plain-text'), 'plain-text');
});

test('executeProviderGet falls back to String(err) when thrown Error has empty message', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('');
  }) as unknown as typeof fetch;

  try {
    const result = await executeProviderGet(
      { url: 'http://127.0.0.1:1/models', headers: {} },
      { timeoutMs: 500, timeoutMessage: 'timeout', httpErrorFallback: 'Request failed' },
    );
    assert.deepEqual(result, { ok: false, status: 0, error: 'Error' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('RoutineService preserves late-bound db, store, and ensureDmThread across RoutineAlarms and RoutineRuns', async () => {
  let dbSwapReads = 0;
  let storeSwapReads = 0;
  let ensureDmSwapCalls = 0;

  const initialDb = {
    listScheduledTasks: () => {
      throw new Error('stale initial db used');
    },
    getScheduledTask: () => {
      throw new Error('stale initial db used');
    },
  };
  const initialStore = {
    getBot: () => {
      throw new Error('stale initial store used');
    },
  };
  const initialEnsureDm = async () => {
    throw new Error('stale initial ensureDmThread used');
  };

  let activeDb: any = initialDb;
  let activeStore: any = initialStore;
  let activeEnsureDm: any = initialEnsureDm;

  const deps: RoutineServiceDeps = {
    get db() {
      return activeDb;
    },
    get store() {
      return activeStore;
    },
    get ensureDmThread() {
      return activeEnsureDm;
    },
    harness: () =>
      ({
        inspect: async () => ({ tasks: [] }),
        commit: async () => 'rt-1',
      }) as any,
    workTask: () => ({}) as any,
    routineTask: () => ({}) as any,
    settleWorkRun: async () => ({ settled: true, ignored: false, notify: false }) as any,
    notifyOwningBot: async () => undefined,
    now: () => 1_700_000_000_000,
    publish: () => undefined,
    timeoutMinFor: () => 5,
  };

  const service = new RoutineService(deps);

  const schedule = {
    id: 'st_1',
    botId: 'bot-a',
    title: 'Check',
    prompt: 'Ping',
    kind: 'every' as const,
    cronExpr: null,
    everyMs: 60_000,
    atMs: null,
    timezone: 'UTC',
    enabled: true,
    deleteAfterRun: false,
    deliver: 'if_needed' as const,
    context: 'fresh' as const,
    runningRunId: null,
    runtimeTaskId: null,
    routineTaskId: null,
    nextRunAt: 1_700_000_060_000,
    lastRunAt: null,
    lastStatus: null,
    lastResult: '',
    lastError: '',
    runCount: 0,
    consecutiveFailures: 0,
    createdBy: 'user' as const,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };

  activeDb = {
    listScheduledTasks: () => {
      dbSwapReads += 1;
      return [schedule];
    },
    getScheduledTask: () => {
      dbSwapReads += 1;
      return schedule;
    },
    setRoutineTaskId: () => undefined,
    claimScheduledRunSlot: () => {
      dbSwapReads += 1;
      return { claimed: true, schedule, run: { id: 'sr_1', scheduleId: schedule.id } };
    },
    upsertScheduledTaskRun: (r: any) => r,
    upsertScheduledTask: (s: any) => s,
    listScheduledTaskRuns: () => [],
    countRunningScheduledTasks: () => 0,
  };
  activeStore = {
    getBot: () => {
      storeSwapReads += 1;
      return { id: 'bot-a' };
    },
  };
  activeEnsureDm = async () => {
    ensureDmSwapCalls += 1;
    return { id: 'dm:bot-a' };
  };

  const rearmed = await service.ensureRoutines();
  assert.equal(rearmed, 1);
  assert.ok(dbSwapReads >= 1, 'RoutineAlarms reads swapped db');
  assert.equal(storeSwapReads, 1, 'RoutineAlarms reads swapped store');
  assert.equal(ensureDmSwapCalls, 1, 'RoutineAlarms reads swapped ensureDmThread');

  const runRes = await service.triggerNow(schedule.id);
  assert.equal(runRes.ok, true);
  assert.equal(storeSwapReads, 2, 'RoutineService.triggerNow reads swapped store');
  assert.equal(ensureDmSwapCalls, 2, 'RoutineRuns reads swapped ensureDmThread');
});
