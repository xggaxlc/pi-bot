import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const { defineTask } = await import('@earendil-works/pi-durable');

// In-process server + throwaway data dir; no listener, no network, no model call.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-worker-backfill-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { createAssignmentTask } = await import('../src/runtime/assignment.js');
const { workerDoneRequestId, workerSpecRequestId } = await import('../src/runtime/work-ids.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'nope', modelId: 'nope' };

const delegator = platform.store.createBot({ name: 'A', model: noModel });
const executor = platform.store.createBot({ name: 'B', model: noModel });
const delegatorDm = String((await platform.ensureDmThread(delegator.id)).id);
const executorDm = String((await platform.ensureDmThread(executor.id)).id);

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

/** A live harness task, so a worker conversation has a real owner. */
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

const owners: number[] = [];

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
  owners.push(Number(id));
  return Number(id);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Read the transcript until `check` holds (an admitted wake-up needs a placement to appear). */
async function waitFor<T>(read: () => Promise<T>, check: (value: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  let last = await read();
  while (!check(last) && Date.now() < deadline) {
    await sleep(50);
    last = await read();
  }
  assert.ok(check(last), label);
  return last;
}

/**
 * A settled round written straight into storage — the shape "that round is over" has.
 *
 * `request_id` is what the audit recognises a round by (`worker:<task>:<round>`), and the base stores it as
 * `JSON.stringify(value)`, so the raw insert encodes it the same way. Ids come from a high base: durable mints its own
 * from `durable_metadata.next_id` and caches them, so `MAX(id)+1` can land on one it believes it owns.
 */
function settledRound(
  workerConversationId: string,
  taskId: string,
  round: number,
  status: 'done' | 'unanswered',
): number {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  try {
    const id = 900_000_000 + Number((db.prepare('SELECT COUNT(*) AS n FROM submissions').get() as { n: number }).n);
    const conversationId = conversationIdOf(workerConversationId);
    db.prepare('INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, ?, ?, ?, ?)').run(
      id,
      conversationId,
      JSON.stringify(workerSpecRequestId(taskId, round)),
      status,
      JSON.stringify({
        id,
        conversationId,
        type: 'input',
        status,
        ...(status === 'done' ? { entry: 1, answer: 1 } : { reason: 'model_error' }),
      }),
    );
    return id;
  } finally {
    db.close();
  }
}

/** The round spec request ids stored for one task, with the conversation each was admitted into. */
function storedRounds(taskId: string): { requestId: string; conversationId: string }[] {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    const rows = db
      .prepare("SELECT conversation_id, request_id FROM submissions WHERE request_id LIKE ? ORDER BY id")
      .all(`"worker:${taskId}:%"`) as { conversation_id: number; request_id: string }[];
    return rows.map((row) => ({
      conversationId: String(row.conversation_id),
      requestId: JSON.parse(row.request_id) as string,
    }));
  } finally {
    db.close();
  }
}

/** How many submissions were ever admitted with one request id (a wake-up is idempotent by it). */
function admittedWith(requestId: string): number {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    return Number(
      (db.prepare('SELECT COUNT(*) AS n FROM submissions WHERE request_id = ?').get(JSON.stringify(requestId)) as {
        n: number;
      }).n,
    );
  } finally {
    db.close();
  }
}

/** What the executor's own conversation says: every wake-up carries the task id in its first line. */
const wakeUps = async (taskId: string) =>
  (await platform.transcript(executorDm)).filter(
    (entry) => entry.taskId === taskId && entry.text.startsWith(`[任务 #${taskId} 后台一轮结束]`),
  );

/** Abort whatever is still queued in the executor's dm, so a later test's transcript is its own. */
async function drainQueued(): Promise<void> {
  const inspection = await platform.harnessInstance.inspect(ctx);
  for (const submission of inspection.submissions) {
    if (submission.conversationId !== conversationIdOf(executorDm) || submission.status !== 'queued') continue;
    await platform.harnessInstance.abortSubmission(submission.id, ctx, conversationIdOf(executorDm));
  }
}

const tools = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions.get(
  'bot-comm',
)!.tools!;

type ToolResult = { output: { text: string }[]; isError?: boolean };

const callTool = (name: string, args: Record<string, unknown>, conversationId: string): Promise<ToolResult> =>
  (
    tools.find((candidate) => candidate.name === name) as unknown as {
      execute: (a: unknown, api: unknown, c: unknown) => Promise<ToolResult>;
    }
  ).execute(args, { conversationId: conversationIdOf(conversationId) }, ctx);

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

/**
 * Drive one `awaiting` turn for a task whose current background round is `roundId`.
 *
 * `owner` is the harness task the assignment runs as — the owner edge that names its worker conversations. It must be
 * the id the workers were created under (`continue_in_background` passes `runtime.taskId`), so the audit can find them.
 */
async function poll(taskId: string, workerConversationId: string, reportedRound?: string, owner?: number) {
  const runtimeTaskId = owner ?? (await liveOwner(`poll-${taskId}`));
  const { runtime, captured } = fakeRuntime(runtimeTaskId);
  const state = {
    status: 'sleeping',
    checkpoint: {
      phase: 'awaiting',
      conversationId: executorDm,
      workerConversationId,
      startedAt: Date.now(),
      reportedRound,
    },
  };
  await phases.awaiting({ input: input(taskId), state } as never, runtime as never, ctx);
  return captured.state as {
    status?: string;
    checkpoint?: { phase?: string; reportedRound?: string; answer?: string; status?: string };
  };
}

/** A worker conversation owned by `owner`, the way `continue_in_background` creates one. */
async function workerFor(taskId: string, owner: number, fresh = false): Promise<string> {
  const created = await platform.createTaskWorkerConversation({
    botId: executor.id,
    boardTaskId: taskId,
    title: '后台任务',
    depth: 1,
    runtimeTaskId: owner as never,
    fresh,
  });
  return created.conversationId;
}

after(async () => {
  for (const id of owners) {
    try {
      await platform.harnessInstance.abortTask(id as never, ctx);
    } catch {
      // already terminal
    }
  }
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 改动点 2：轮次号串行化
test('two parallel continue_in_background calls claim different round numbers', async () => {
  const taskId = 'tback-rounds';
  const owner = await liveOwner('rounds');
  platform.db.upsertTask(boardRow(taskId, { runtimeTaskId: String(owner) }));
  platform.markTaskDriver(executorDm, taskId);

  // The double review: two calls in one turn, both `fresh` so they cannot share a conversation and hide the collision.
  const [first, second] = await Promise.all([
    callTool('continue_in_background', { spec: '并行 A', fresh: 'true' }, executorDm),
    callTool('continue_in_background', { spec: '并行 B', fresh: 'true' }, executorDm),
  ]);
  assert.notEqual(first.isError, true, first.output[0]!.text);
  assert.notEqual(second.isError, true, second.output[0]!.text);

  const rounds = storedRounds(taskId);
  assert.equal(rounds.length, 2, 'two admitted round specs');
  assert.equal(new Set(rounds.map((round) => round.requestId)).size, 2, 'the read-then-write race gave both of them :1');
  assert.deepEqual(
    rounds.map((round) => round.requestId).sort(),
    [workerSpecRequestId(taskId, 1), workerSpecRequestId(taskId, 2)].sort(),
    'the two rounds are 1 and 2, in whichever order they won the claim',
  );
  assert.equal(new Set(rounds.map((round) => round.conversationId)).size, 2, 'fresh:true keeps them in separate workers');
  assert.equal(platform.db.workerRounds(taskId), 2, 'both rounds are counted');
  platform.clearTaskDriver(executorDm, taskId);
});

// ---------------------------------------------------------------- 改动点 1 + 4：丢失的回执被补发
test('a round whose wake-up was never written is backfilled once, and does not finish the task', async () => {
  const taskId = 'tback-lost';
  const owner = await liveOwner('lost');
  const firstWorker = await workerFor(taskId, owner);
  const secondWorker = await workerFor(taskId, owner, true);
  platform.db.upsertTask(
    boardRow(taskId, { workerConversationId: secondWorker, runtimeTaskId: String(owner) }),
  );

  // The production shape: round 1 lost its receipt entirely, round 2 got one, and the row only points at round 2 —
  // which is exactly why the awaiting poll used to look at round 2 forever.
  const firstRound = settledRound(firstWorker, taskId, 1, 'done');
  const secondRound = settledRound(secondWorker, taskId, 2, 'done');
  platform.db.setWorkerRound(taskId, String(secondRound));
  assert.equal(
    await platform.postWorkerDone({
      taskId,
      workerConversationId: secondWorker,
      round: String(secondRound),
      outcome: { status: 'done' },
    }),
    true,
    'round 2 was announced normally',
  );

  const state = await poll(taskId, secondWorker, String(secondRound), owner);
  const entries = await waitFor(() => wakeUps(taskId), (found) => found.length === 2, 'both rounds have a wake-up');

  const backfilled = entries.filter((entry) => entry.text.includes('（回执丢失，补发）'));
  assert.equal(backfilled.length, 1, 'the lost round is repaired, and the delivered one is not repeated');
  assert.match(backfilled[0]!.text, /这一轮：已完成/);
  // ...and it is the *first* worker's round: same request id the normal path would have used, one entry only.
  assert.equal(
    admittedWith(workerDoneRequestId(firstWorker, String(firstRound))),
    1,
    'a backfill is idempotent by the normal request id',
  );

  // A backfill only tells: the conclusion is still the executor's own call.
  const row = platform.db.getTask(taskId)!;
  assert.equal(row.announcedStatus, undefined, 'the backfill does not announce a result');
  assert.equal(row.status, 'running', 'and does not settle the task');
  assert.equal(state.status, 'sleeping', 'the phase keeps waiting for the executor');

  // Replaying the same poll repairs nothing twice.
  await poll(taskId, secondWorker, String(secondRound), owner);
  assert.equal((await wakeUps(taskId)).length, 2, 'already-announced is the base’s own answer');
  await drainQueued();
});

// ---------------------------------------------------------------- 改动点 3：写不进去就不记账
test('a wake-up that could not be written does not advance the checkpoint, and the next poll retries', async () => {
  const taskId = 'tback-retry';
  const owner = await liveOwner('retry');
  const worker = await workerFor(taskId, owner);
  // The board row points at a conversation that does not exist: `postWorkerDone` cannot write and returns false.
  platform.db.upsertTask(
    boardRow(taskId, { workerConversationId: worker, runtimeTaskId: String(owner), conversationId: '999999999' }),
  );
  const roundId = settledRound(worker, taskId, 1, 'done');
  platform.db.setWorkerRound(taskId, String(roundId));

  const failed = await poll(taskId, worker, undefined, owner);
  assert.equal(failed.checkpoint?.reportedRound, undefined, 'nothing was delivered, so nothing is recorded');
  assert.equal(failed.status, 'sleeping', 'and the phase parks again instead of ending');
  assert.equal((await wakeUps(taskId)).length, 0);

  // The next tick, with the row repaired: the round is still reported exactly once — the loss was not permanent.
  platform.db.upsertTask({ ...platform.db.getTask(taskId)!, conversationId: executorDm });
  const retried = await poll(taskId, worker, undefined, owner);
  assert.equal(retried.checkpoint?.reportedRound, String(roundId), 'delivered now, and recorded now');
  await waitFor(() => wakeUps(taskId), (found) => found.length === 1, 'the retried wake-up is there');
  await drainQueued();
});

// ---------------------------------------------------------------- 改动点 1 + 4：announcedStatus 不吞掉未补发的轮次
test('an existing announcedStatus does not skip an unannounced round on the way to report', async () => {
  const taskId = 'tback-announced';
  const owner = await liveOwner('announced');
  const firstWorker = await workerFor(taskId, owner);
  const secondWorker = await workerFor(taskId, owner, true);
  platform.db.upsertTask(
    boardRow(taskId, {
      workerConversationId: secondWorker,
      runtimeTaskId: String(owner),
      announcedStatus: 'completed',
      announcedAnswer: '执行方给的结论',
    }),
  );
  settledRound(firstWorker, taskId, 1, 'done');
  const lastRound = settledRound(secondWorker, taskId, 2, 'done');
  platform.db.setWorkerRound(taskId, String(lastRound));
  await platform.postWorkerDone({
    taskId,
    workerConversationId: secondWorker,
    round: String(lastRound),
    outcome: { status: 'done' },
  });

  const state = await poll(taskId, secondWorker, String(lastRound), owner);
  const entries = await waitFor(() => wakeUps(taskId), (found) => found.length === 2, 'the lost round is not swallowed');
  assert.equal(
    entries.filter((entry) => entry.text.includes('（回执丢失，补发）')).length,
    1,
    'exactly the lost round is backfilled',
  );

  // ...and the report still happens in the same turn, from the announcement the executor wrote.
  assert.equal(state.checkpoint?.phase, 'report');
  assert.equal(state.checkpoint?.answer, '执行方给的结论');
  assert.equal(state.checkpoint?.status, 'completed');
  assert.equal(platform.db.getTask(taskId)!.announcedStatus, 'completed', 'the backfill wrote no announcement itself');
  await drainQueued();
});
