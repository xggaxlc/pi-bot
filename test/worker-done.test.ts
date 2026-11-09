import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const { InboxDoc, LiveDoc, defineTask } = await import('@earendil-works/pi-durable');

// In-process server + throwaway data dir; no listener, no network, no model call.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-worker-done-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { createAssignmentTask } = await import('../src/runtime/assignment.js');
const { workerDoneRequestId } = await import('../src/runtime/work-ids.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'nope', modelId: 'nope' };

const delegator = platform.store.createBot({ name: 'A', model: noModel });
const executor = platform.store.createBot({ name: 'B', model: noModel });
const delegatorDm = String((await platform.ensureDmThread(delegator.id)).id);
const executorDm = String((await platform.ensureDmThread(executor.id)).id);
const executorConversation = Number(executorDm);

type Row = Parameters<typeof platform.db.upsertTask>[0];

const boardRow = (taskId: string, overrides: Partial<Row> = {}): Row => ({
  id: taskId,
  title: '后台任务',
  spec: 'spec',
  priority: 'normal',
  status: 'running',
  fromBotId: delegator.id,
  fromConversationId: delegatorDm,
  toBotId: executor.id,
  conversationId: executorDm,
  runtimeTaskId: null,
  depth: 1,
  progress: '执行中',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  ...overrides,
});

/** A live harness task the cancel path can actually abort (no model needed: its phase parks on the signal). */
const Hanging = defineTask<{ tag: string }, { phase: 'wait' }, void, object>({
  name: 'test.hanging',
  version: 1,
  initial: () => ({ phase: 'wait' }),
  phases: {
    wait: async (_task, runtime, _context) => {
      if (runtime.signal.aborted) return;
      await new Promise<void>((resolve) => runtime.signal.addEventListener('abort', () => resolve(), { once: true }));
    },
  },
});

const liveOwners: number[] = [];

async function liveOwner(tag: string): Promise<number> {
  const id = await platform.harnessInstance.commit(
    async (tx) =>
      tx.createTask(
        Hanging,
        { tag },
        { ownership: { kind: 'conversation' }, conversationId: conversationIdOf(delegatorDm), background: true },
      ),
    ctx,
  );
  liveOwners.push(Number(id));
  return Number(id);
}

/**
 * A settled submission written straight into storage — the state "that round is over" has. Ids come from a high base:
 * durable mints its own from `durable_metadata.next_id` and caches them, so `MAX(id)+1` can land on one it believes
 * it owns.
 */
function settledSubmission(status: 'done' | 'unanswered', reason?: string): number {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  try {
    const id = 900_000_000 + Number((db.prepare('SELECT COUNT(*) AS n FROM submissions').get() as { n: number }).n);
    db.prepare('INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, ?, ?, ?, ?)').run(
      id,
      executorConversation,
      null,
      status,
      JSON.stringify({
        id,
        conversationId: executorConversation,
        type: 'input',
        status,
        ...(status === 'done' ? { entry: 1, answer: 1 } : { reason: reason ?? 'model_error' }),
      }),
    );
    return id;
  } finally {
    db.close();
  }
}

const submissionStatus = (id: number): string => {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    return (db.prepare('SELECT status FROM submissions WHERE id = ?').get(id) as { status: string }).status;
  } finally {
    db.close();
  }
};

const requestIdOf = (id: number): string | undefined => {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    const row = db.prepare('SELECT request_id FROM submissions WHERE id = ?').get(id) as
      | { request_id: string | null }
      | undefined;
    return row?.request_id === null || row?.request_id === undefined ? undefined : String(row.request_id);
  } finally {
    db.close();
  }
};

/** What the executor's own conversation says: every wake-up carries the task id in its first line. */
const wakeUps = async (taskId: string) =>
  (await platform.transcript(executorDm)).filter(
    (entry) => entry.taskId === taskId && entry.text.startsWith(`[任务 #${taskId} 后台一轮结束]`),
  );

/** Make the executor's conversation look busy, the way a live run does: nothing may cut into it. */
async function fakeRunning(): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, executorConversation);
    (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
  }, ctx);
}

const clearRunning = async (): Promise<void> => {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, executorConversation);
    delete (live as never as { run?: unknown }).run;
  }, ctx);
};

/** Abort whatever is still queued here, so a later test's transcript is its own. */
async function drainQueued(): Promise<void> {
  const inspection = await platform.harnessInstance.inspect(ctx);
  for (const submission of inspection.submissions) {
    if (submission.conversationId !== executorConversation || submission.status !== 'queued') continue;
    await platform.harnessInstance.abortSubmission(submission.id, ctx, executorConversation);
  }
}

const services = (platform as unknown as { services: never }).services;
const phases = createAssignmentTask(services as never).definition.phases;

/** A `TaskRuntime` stand-in: records the checkpoint the phase commits and never runs anything itself. */
function fakeRuntime(runtimeTaskId: number) {
  const captured: { state?: unknown } = {};
  return {
    captured,
    runtime: {
      taskId: runtimeTaskId,
      now: () => Date.now(),
      signal: new AbortController().signal,
      commit: async (change: () => unknown) => {
        captured.state = await change();
      },
      sleepUntil: async (until: number, checkpoint: unknown) => {
        captured.state = { status: 'sleeping', until, checkpoint };
      },
      setTimer: (callback: () => void, delayMs: number) => {
        const handle = setTimeout(callback, delayMs);
        return () => clearTimeout(handle);
      },
      conversation: async (id: number) => platform.harnessInstance.conversation(id as never, ctx),
    },
  };
}

const input = (taskId: string) => ({
  taskId,
  title: '后台任务',
  spec: 'FOREGROUND-SPEC',
  fromBotId: delegator.id,
  fromConversationId: delegatorDm,
  timeoutMin: 180,
});

/** Drive one `awaiting` turn for a task whose current background round is `roundId`. */
async function poll(taskId: string, workerConversationId: string, reportedRound?: string) {
  const runtimeTaskId = await liveOwner(`poll-${taskId}`);
  const { runtime, captured } = fakeRuntime(runtimeTaskId);
  const state = {
    status: 'sleeping',
    checkpoint: { phase: 'awaiting', conversationId: executorDm, workerConversationId, startedAt: Date.now(), reportedRound },
  };
  await phases.awaiting(
    { input: input(taskId), state } as never,
    runtime as never,
    ctx,
  );
  return captured.state as { status?: string; checkpoint?: { phase?: string; reportedRound?: string } };
}

after(async () => {
  for (const id of liveOwners) {
    try {
      await platform.harnessInstance.abortTask(id as never, ctx);
    } catch {
      // already terminal
    }
  }
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 验收 1
test('a finished round wakes the executor exactly once, and never cuts into its turn', async () => {
  const taskId = 'tdone-1';
  const owner = await liveOwner('done-1');
  const created = await platform.createTaskWorkerConversation({
    botId: executor.id,
    boardTaskId: taskId,
    title: '后台任务',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  platform.db.upsertTask(boardRow(taskId, { workerConversationId: created.conversationId }));
  const roundId = settledSubmission('done');
  platform.db.setWorkerRound(taskId, String(roundId));
  await fakeRunning();

  const state = await poll(taskId, created.conversationId);

  // The executor's conversation was busy: a follow-up queues instead of cutting in, so it is *not* in the transcript
  // yet — that is exactly the property "不插队" has.
  const wiring = (await platform.harnessInstance.inspect(ctx)).submissions.filter(
    (submission) => submission.requestId === workerDoneRequestId(created.conversationId, String(roundId)),
  );
  assert.equal(wiring.length, 1, 'one wake-up for one finished round');
  assert.equal(wiring[0]!.status, 'queued', 'delivered as a follow-up: it waits for the executor to finish its turn');
  // ...and the inbox item says *how* it waits: a `steer` would be placed at the next tool-round boundary, which is the
  // queue-jumping this must not do.
  const inbox = await platform.harnessInstance.snapshot(InboxDoc, executorConversation, ctx);
  const item = inbox?.items.find((candidate) => Number(candidate.id) === Number(wiring[0]!.id));
  assert.equal(item?.mode, 'followUp', 'a wake-up never steers into the executor’s current turn');

  // The phase remembers what it reported, so the next poll does not look at it again.
  assert.equal(state.checkpoint?.reportedRound, String(roundId));
  assert.equal(state.checkpoint?.phase, 'awaiting', 'and it stays parked: a round ending is not the task ending');

  // Clear the phantom run and the queue, so the tests below read a normal transcript.
  await clearRunning();
  await drainQueued();
});

// ---------------------------------------------------------------- 验收 2
test('a replay of the same round does not wake the executor twice', async () => {
  const taskId = 'tdone-2';
  const owner = await liveOwner('done-2');
  const created = await platform.createTaskWorkerConversation({
    botId: executor.id,
    boardTaskId: taskId,
    title: '后台任务',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  platform.db.upsertTask(boardRow(taskId, { workerConversationId: created.conversationId }));
  const roundId = settledSubmission('done');
  platform.db.setWorkerRound(taskId, String(roundId));

  await poll(taskId, created.conversationId);
  assert.equal((await wakeUps(taskId)).length, 1);

  // A crash before the checkpoint commit: the same round is polled again with no `reportedRound` at all.
  await poll(taskId, created.conversationId);
  assert.equal((await wakeUps(taskId)).length, 1, 'the request id is the idempotency key, so no second entry');
});

// ---------------------------------------------------------------- 验收 3
test('two rounds wake the executor twice, with different request ids', async () => {
  const taskId = 'tdone-3';
  const owner = await liveOwner('done-3');
  const created = await platform.createTaskWorkerConversation({
    botId: executor.id,
    boardTaskId: taskId,
    title: '后台任务',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  platform.db.upsertTask(boardRow(taskId, { workerConversationId: created.conversationId }));

  // Both rounds are written before the first poll: a raw insert while the platform is committing can hit a locked
  // database, and nothing here needs to interleave them.
  const first = settledSubmission('done');
  const second = settledSubmission('done');

  platform.db.setWorkerRound(taskId, String(first));
  await poll(taskId, created.conversationId);

  platform.db.setWorkerRound(taskId, String(second));
  await poll(taskId, created.conversationId, String(first));

  assert.equal((await wakeUps(taskId)).length, 2, 'one per round');
  const ids = [first, second].map((round) => workerDoneRequestId(created.conversationId, String(round)));
  assert.notEqual(ids[0], ids[1], 'a second round is a second message');
  for (const requestId of ids) {
    assert.equal(requestId.startsWith('workerdone:'), true, 'the prefix is stable');
    // This used to be `assert.ok(found || true, …)`, which is always true and therefore asserted nothing at all. The
    // intent was "every request id was written": ask the durable store for the committed submission instead. The
    // request id **is** the idempotency key, so a record whose status is still live is exactly the fact "this round's
    // wake-up was admitted and never withdrawn".
    const record = await platform.harnessInstance.commit(
      async (tx) => tx.submissionByRequest(conversationIdOf(executorDm), requestId),
      ctx,
    );
    assert.ok(record, `round ${requestId} was written into the executor’s dm`);
    assert.equal(record!.type, 'input', 'a wake-up is an input, not a passive write');
    // A delivered wake-up either waits (`queued`), is being answered (`placed`/`done`) or ended unanswered because this
    // bot has no model — that last one must not hide a **withdrawal**, which is the one state that means "lost".
    const withdrawn = record!.status === 'unanswered' && (record as { reason?: string }).reason === 'aborted';
    assert.equal(withdrawn, false, `round ${requestId} is still there (status ${record!.status})`);
  }
});

// ---------------------------------------------------------------- 验收 4
test('a round that failed is reported too, with the failure in the body', async () => {
  const taskId = 'tdone-4';
  const owner = await liveOwner('done-4');
  const created = await platform.createTaskWorkerConversation({
    botId: executor.id,
    boardTaskId: taskId,
    title: '后台任务',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  platform.db.upsertTask(boardRow(taskId, { workerConversationId: created.conversationId }));
  const roundId = settledSubmission('unanswered', 'model_error');
  platform.db.setWorkerRound(taskId, String(roundId));

  await poll(taskId, created.conversationId);
  const entries = await wakeUps(taskId);
  assert.equal(entries.length, 1, 'a failed round still wakes the executor, or it would wait forever');
  assert.match(entries[0]!.text, /这一轮：未完成/);
  assert.match(entries[0]!.text, /model_error/);
  // D123: the outcome rides on a structured field too, so the banner's tail never parses the body.
  assert.equal(entries[0]!.roundStatus, 'unanswered');
  assert.equal(entries[0]!.notice, 'worker-round');
});

// ---------------------------------------------------------------- 验收 5
test('cancelling the task tells the executor its background round is gone', async () => {
  const taskId = 'tdone-5';
  const owner = await liveOwner('done-5');
  const created = await platform.createTaskWorkerConversation({
    botId: executor.id,
    boardTaskId: taskId,
    title: '后台任务',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  platform.db.upsertTask(boardRow(taskId, { workerConversationId: created.conversationId, runtimeTaskId: String(owner) }));

  const result = await platform.cancelTask({ taskId, reason: '不要了', fromBotId: delegator.id });
  assert.equal(result.ok, true, result.message);

  const entries = await wakeUps(taskId);
  assert.equal(entries.length, 1, 'the assignment is gone, so the cancel path is the only one that can say it');
  assert.match(entries[0]!.text, /已被取消/);
  assert.equal(entries[0]!.roundStatus, 'cancelled');
  assert.equal(entries[0]!.notice, 'worker-round');
  assert.equal(platform.db.getTask(taskId)!.status, 'cancelled');

  // Replaying the cancel (its own request id) does not post a second one.
  await platform.postWorkerDone({
    taskId,
    workerConversationId: created.conversationId,
    round: 'cancelled',
    outcome: 'cancelled',
  });
  assert.equal((await wakeUps(taskId)).length, 1, 'the cancel wake-up is idempotent too');
});

// ---------------------------------------------------------------- 验收 6：不抢跑
test('a round still running is not reported at all', async () => {
  const taskId = 'tdone-6';
  const owner = await liveOwner('done-6');
  const created = await platform.createTaskWorkerConversation({
    botId: executor.id,
    boardTaskId: taskId,
    title: '后台任务',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  platform.db.upsertTask(boardRow(taskId, { workerConversationId: created.conversationId }));
  // No round submission at all: nothing has finished, so the poll must not invent a wake-up.
  const state = await poll(taskId, created.conversationId);
  assert.equal((await wakeUps(taskId)).length, 0);
  assert.equal((state as { status?: string }).status, 'sleeping', 'and it goes back to sleep');
});

// ---------------------------------------------------------------- D123：回执的结构化标识
test('the round-end receipt is a structured notice the UI can classify without reading its wording', async () => {
  const taskId = 'tdone-9';
  const owner = await liveOwner('done-9');
  const created = await platform.createTaskWorkerConversation({
    botId: executor.id,
    boardTaskId: taskId,
    title: '后台任务',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  platform.db.upsertTask(boardRow(taskId, { workerConversationId: created.conversationId }));
  const roundId = settledSubmission('done');
  platform.db.setWorkerRound(taskId, String(roundId));

  await poll(taskId, created.conversationId);
  const [entry] = await wakeUps(taskId);
  assert.ok(entry, 'the round was reported');

  // What the banner keys on (never the `[任务 #x 后台一轮结束]` prefix — that is copy, and copy changes).
  assert.equal(entry.notice, 'worker-round');
  assert.equal(entry.roundStatus, 'done');

  // …and what the rest of the system keys on, unchanged: `assignment.ts` delimits a task's answer interval with
  // `direction === 'request' && taskId`. Turning this entry into a `reply` would make it look like the task result.
  assert.equal(entry.direction, 'request', 'answer extraction still anchors on request + taskId');
  assert.equal(entry.taskId, taskId);

  // Why the old wording was nonsense: this notice is addressed by the bot to itself.
  assert.equal(entry.from, executor.id);
  assert.equal(entry.to, executor.id, 'from === to: nobody sent anything, so 「已发消息给 <自己>」 was wrong twice over');
});
