import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// In-process server + throwaway data dir; no listener, no network, no model call.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-abort-progress-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { defineWorkTask } = await import('../src/runtime/work-task.js');
const { WorkService } = await import('../src/runtime/work.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

type Row = Parameters<typeof platform.db.upsertTask>[0];

/**
 * Run the assignment task's `abort` phase against a stub board, with no harness task behind it.
 *
 * The real ordering (harness marks first, then schedules the abort invocation, while `cancelTask` writes its
 * message after awaiting `abortTask`) cannot be produced without a live model run: a task only stays live while
 * its conversation is generating. Calling the phase directly is the same code path, deterministically.
 */
async function runAbort(row: Row): Promise<Row> {
  const rows = new Map<string, Row>([[row.id, row]]);
  const db = {
    getTask: (id: string) => rows.get(id),
    // Return the row like `BotDb.upsertTask` does: `markCancelled` / `markFailed` 的 `notifyStatusChange(next)`
    // （R-07 的 `activity`）读的就是它。
    upsertTask: (next: Row) => {
      rows.set(next.id, next);
      return next;
    },
  };
  // The abort phase no longer writes the row itself (D48 step 2): it calls a transition, so the stub services has
  // to provide one. Run the **real** `WorkService` against the same in-memory row map — the code under test stays
  // the production one, only the storage is fake.
  const work = new WorkService({
    db,
    store: {},
    events: { publish() {} },
    get threads() {
      return undefined;
    },
    harness: () => undefined,
    workTask: () => undefined,
    whoIs: async () => {
      throw new Error('not used by the abort phase');
    },
    ensureDmThread: async () => {
      throw new Error('not used by the abort phase');
    },
    refreshBeforeDispatch: async () => {},
    noteActivity() {},
  } as never);
  let abortCalled = false;
  const { definition } = defineWorkTask({
    apply: (change) => {
      const target = rows.get(change.workId);
      if (!target) return { applied: false };
      if (change.to === 'cancelled') work.markCancelled(change.workId);
      return { applied: true };
    },
    stampOpenColumns: () => undefined,
    createWorker: async () => ({ conversationId: '1' }),
    abortWorker: async () => {
      abortCalled = true;
    },
    transcript: async () => [],
    delivery: {
      terminal: async () => undefined,
      cancel: async () => undefined,
      routine: async () => undefined,
    },
  });
  const task = {
    input: {
      workId: row.id,
      kind: 'assignment' as const,
      title: row.title,
      spec: row.spec,
      fromBotId: row.fromBotId,
      originConversationId: '1',
      executorBotId: row.toBotId,
      timeoutMin: 5,
    },
    state: { phase: 'run' as const, checkpoint: { phase: 'run' as const, sessionConversationId: '2', startedAt: Date.now() } },
  };
  const runtime = { conversation: async () => undefined, commit: async () => undefined };
  await definition.abort(task as never, runtime as never, BACKGROUND_CONTEXT);
  assert.equal(abortCalled, true, 'abort phase aborts the worker conversation');
  return rows.get(row.id)!;
}

const boardRow = (overrides: Partial<Row> = {}): Row =>
  ({
    id: `tabort-${Math.random().toString(36).slice(2, 8)}`,
    title: 'abort progress',
    spec: 'spec',
    priority: 'normal',
    status: 'running',
    fromBotId: 'boss',
    fromConversationId: '1',
    toBotId: 'worker',
    conversationId: '2',
    runtimeTaskId: null,
    depth: 1,
    progress: '执行中',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
    ...overrides,
  }) as Row;

test("the abort phase does not flatten cancel_task's specific progress", async () => {
  // What `cancelTask` leaves behind once it knows the queued hand-off was withdrawn.
  const row = boardRow({ status: 'cancelled', progress: '已取消（排队中的派发已撤回）' });
  const after = await runAbort(row);

  assert.equal(after.status, 'cancelled');
  assert.equal(after.progress, '已取消（排队中的派发已撤回）', 'the line that says *whether* the hand-off was withdrawn survives');
  assert.ok(after.completedAt && after.completedAt > 0, 'completedAt is still stamped');

  const placed = await runAbort(boardRow({ status: 'cancelled', progress: '已取消（该任务已在执行，无法撤回当前这一轮）' }));
  assert.match(placed.progress, /无法撤回当前这一轮/, 'the other specific line survives too');
});

test('an abort without a prior cancel still writes 已取消', async () => {
  const after = await runAbort(boardRow({ status: 'running', progress: '执行中' }));
  assert.equal(after.status, 'cancelled');
  assert.equal(after.progress, '已取消', 'a plain abort has no specific line to preserve');
});

test('a cancelled row with no progress is filled in', async () => {
  const after = await runAbort(boardRow({ status: 'cancelled', progress: '   ' }));
  assert.equal(after.progress, '已取消');
});

test('reconciling before start() is a no-op, not a TypeError', async () => {
  // `start()` assigns the harness; calling the reconcile before it used to warn
  // `Cannot read properties of undefined (reading 'inspect')` and report a bogus failure.
  const instance = platform as unknown as { harness?: unknown; reconcileBoardTasks: () => Promise<{ failed: number; skipped: number }> };
  const saved = instance.harness;
  instance.harness = undefined;

  // The bug was visible as a log line, not as a return value: the catch below it swallows the TypeError into
  // `WARN board reconciliation failed TypeError: Cannot read properties of undefined (reading 'inspect')`.
  const captured: string[] = [];
  const stderr = process.stderr as unknown as { write: (chunk: unknown) => boolean };
  const original = stderr.write.bind(process.stderr);
  stderr.write = (chunk: unknown) => {
    captured.push(String(chunk));
    return true;
  };
  try {
    const result = await instance.reconcileBoardTasks();
    assert.deepEqual(result, { failed: 0, skipped: 0 }, 'nothing to reconcile before the runtime exists');
  } finally {
    stderr.write = original;
    instance.harness = saved;
  }

  const logged = captured.join('');
  assert.doesNotMatch(logged, /board reconciliation failed/, 'a platform that never started has nothing to report');
  assert.doesNotMatch(logged, /Cannot read properties of undefined/, 'no TypeError leaks into the log');
});
