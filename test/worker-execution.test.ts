import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// In-process server + throwaway data dir; no listener, no network, no model call.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-worker-execution-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { defineTask } = await import('@earendil-works/pi-durable');
const { app, platform } = await import('../src/server.js');
const { createAssignmentTask } = await import('../src/runtime/assignment.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');
const { botHome, ensureDir } = await import('../src/config.js');

const ctx = BACKGROUND_CONTEXT;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const noModel = { provider: 'nope', modelId: 'nope' };

const delegator = platform.store.createBot({ name: 'A', model: noModel });
const executor = platform.store.createBot({ name: 'B', model: noModel });
const delegatorDm = String((await platform.ensureDmThread(delegator.id)).id);
const executorDm = String((await platform.ensureDmThread(executor.id)).id);

/**
 * A harness task that stays **live** for the whole file. The harness refuses to create a conversation owned by a
 * terminal task, and producing a live one through `assignTask` would need a model. Its phase parks on the abort signal
 * (or on a stored sleep) so `stop()` can settle it.
 */
const Hanging = defineTask<{ tag: string }, { phase: 'wait' }, void, object>({
  name: 'test.hanging',
  version: 1,
  initial: () => ({ phase: 'wait' }),
  phases: {
    wait: async (_task, runtime, context) => {
      if (runtime.signal.aborted) return;
      await new Promise<void>((resolve) => runtime.signal.addEventListener('abort', () => resolve(), { once: true }));
      void context;
    },
  },
});

const liveOwners: number[] = [];

/** A fresh live owner task: one worker per owner, so tests must not share one when they create workers. */
async function liveOwner(tag: string): Promise<number> {
  const id = await platform.harnessInstance.commit(
    async (tx) =>
      tx.createTask(
        Hanging,
        { tag },
        // `conversationId` is the delegator the task belongs to; any dm will do, nothing is ever reported.
        { ownership: { kind: 'conversation' }, conversationId: conversationIdOf(delegatorDm), background: true },
      ),
    ctx,
  );
  liveOwners.push(Number(id));
  return Number(id);
}

type Row = Parameters<typeof platform.db.upsertTask>[0];

const boardRow = (taskId: string, overrides: Partial<Row> = {}): Row => ({
  id: taskId,
  title: '后台任务',
  spec: 'spec',
  priority: 'normal',
  status: 'running',
  fromBotId: delegator.id,
  fromConversationId: '1',
  toBotId: executor.id,
  conversationId: executorDm,
  runtimeTaskId: null,
  depth: 1,
  progress: '已派发，等待接单',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  ...overrides,
});

/** The tool exactly as the model gets it, reached through the extension the platform installed. */
const tool = (() => {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions;
  const botComm = extensions.get('bot-comm');
  const found = (botComm?.tools ?? []).find((candidate) => candidate.name === 'continue_in_background');
  assert.ok(found, 'continue_in_background must be offered to every bot (D54)');
  return found as unknown as {
    execute: (
      args: unknown,
      api: unknown,
      context: unknown,
    ) => Promise<{ output: { text: string }[]; isError?: boolean; details?: unknown }>;
  };
})();

/** A conversation by id: `undefined` when it is gone. */
const conversationHandle = async (conversationId: string) =>
  platform.harnessInstance.conversation(conversationIdOf(conversationId), ctx);

const callTool = (args: Record<string, unknown>, apiOverrides: Record<string, unknown> = {}) =>
  tool.execute(args, { conversationId: conversationIdOf(executorDm), ...apiOverrides } as never, ctx);

/** A submission written straight into harness storage: the state a hand-off sits in while the conversation is busy. */
function insertSubmission(
  conversationId: string,
  status: 'queued' | 'placed' | 'done' | 'unanswered',
  requestId: string | null,
  extra: Record<string, unknown> = {},
): number {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    const nextId = (db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM submissions').get() as { n: number }).n;
    db.prepare('INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, ?, ?, ?, ?)').run(
      nextId,
      Number(conversationIdOf(conversationId)),
      requestId === null ? null : JSON.stringify(requestId),
      status,
      JSON.stringify({
        id: nextId,
        conversationId: Number(conversationIdOf(conversationId)),
        ...(requestId === null ? {} : { requestId }),
        type: 'input',
        status,
        ...(status === 'done' ? { entry: 1 } : {}),
        ...extra,
      }),
    );
    return nextId;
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

/** The board row (not the harness task) for a task, waiting until it settles. */
async function runForegroundTask(title: string, spec: string): Promise<{ row: Row; id: string }> {
  const result = await platform.assignTask({
    fromConversationId: delegatorDm,
    toBotId: executor.id,
    title,
    spec,
    priority: 'normal',
  });
  assert.equal(result.ok, true, result.message);
  const id = result.task!.id;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const row = platform.db.getTask(id)!;
    if (['completed', 'failed', 'cancelled', 'timeout'].includes(row.status)) return { row, id };
    await sleep(50);
  }
  throw new Error(`task ${id} never settled`);
}

/** The assignment phases, driven by hand: no model, no scheduler, but the real services and durable writes. */
const services = (platform as unknown as { services: never }).services;
const phases = createAssignmentTask(services as never).definition.phases;

type Captured = { state?: unknown };

/** A `TaskRuntime` stand-in: records what the phase committed and never runs anything itself. */
function fakeRuntime(runtimeTaskId: number) {
  const captured: Captured = {};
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

const assignmentInput = (taskId: string, title: string) => ({
  taskId,
  title,
  spec: 'FOREGROUND-SPEC',
  fromBotId: delegator.id,
  fromConversationId: delegatorDm,
  timeoutMin: 180,
});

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
test('a task that never calls the tool behaves exactly as before', async () => {
  const { row } = await runForegroundTask('短任务', 'SHORT-SPEC');

  assert.equal(row.workerConversationId, undefined, 'no worker was created');
  assert.equal(row.conversationId, executorDm, 'the task still runs in the executor dm');
  assert.equal(row.announcedStatus, undefined, 'nothing to announce');

  const inDm = await platform.transcript(executorDm);
  assert.ok(
    inDm.some((entry) => entry.text === 'SHORT-SPEC'),
    'the spec goes to the dm, exactly like before',
  );
  const reply = (await platform.transcript(delegatorDm)).find(
    (entry) => entry.kind === 'app.bot-message' && entry.direction === 'reply' && entry.taskId === row.id,
  );
  assert.ok(reply, 'and the delegator still gets its reply');
});

// ---------------------------------------------------------------- 工具门槛
test('the tool refuses when called from a non-dm conversation without a task', async () => {
  const ownerId = await liveOwner('dummy');
  const nonDm = await platform.createTaskWorkerConversation({
    botId: executor.id,
    boardTaskId: 'tdummy',
    title: 'dummy',
    depth: 1,
    runtimeTaskId: ownerId as never,
  });
  const threadsBefore = await platform.listThreads();
  const result = await callTool(
    { spec: 'NOTHING-TO-DO' },
    { conversationId: conversationIdOf(nonDm.conversationId) },
  );

  assert.equal(result.isError, true);
  assert.match(result.output[0]!.text, /只有 Bot 的主对话（DM）支持直接自建后台子 Agent/);
  assert.equal((await platform.listThreads()).length, threadsBefore.length, 'no conversation was created');
});

test('the tool refuses a task that is already terminal', async () => {
  platform.db.upsertTask(boardRow('tdone-gate', { status: 'cancelled' }));
  platform.markTaskDriver(executorDm, 'tdone-gate');
  try {
    const result = await callTool({ spec: 'NOTHING-TO-DO' });
    assert.equal(result.isError, true);
    assert.match(result.output[0]!.text, /没有正在执行的任务/);
  } finally {
    platform.clearTaskDriver(executorDm, 'tdone-gate');
  }
});

// ---------------------------------------------------------------- 验收 2 / 6 / 7
let backgroundRow = '';
let backgroundWorker = '';

test('calling it moves the work into a worker on the same row', async () => {
  const owner = await liveOwner('tool');
  backgroundRow = 'tbg-tool';
  platform.db.upsertTask(boardRow(backgroundRow, { runtimeTaskId: String(owner) }));
  platform.markTaskDriver(executorDm, backgroundRow);

  const rowsBefore = platform.db.listTasks({}).length;
  const depthBefore = platform.dispatchDepth(executorDm);

  const result = await callTool({ spec: 'BG-SPEC', done: '测试通过' });
  assert.notEqual(result.isError, true, result.output[0]!.text);

  const row = platform.db.getTask(backgroundRow)!;
  backgroundWorker = String(row.workerConversationId);
  assert.ok(backgroundWorker, 'the worker is written on the row');
  assert.equal(row.conversationId, executorDm, 'the dm stays the conversation the UI opens');
  assert.equal(platform.db.listTasks({}).length, rowsBefore, 'no second board row');
  assert.equal(platform.dispatchDepth(executorDm), depthBefore, 'the depth does not grow: it is not a new level');

  const inWorker = await platform.transcript(backgroundWorker);
  assert.ok(
    inWorker.some((entry) => entry.text.includes('BG-SPEC') && entry.text.includes('完成标准：测试通过')),
    'spec and completion criterion went into the worker',
  );
  const inDm = await platform.transcript(executorDm);
  assert.equal(inDm.some((entry) => entry.text.includes('BG-SPEC')), false, 'and never into the dm');
  assert.equal(inDm.some((entry) => entry.role === 'tool'), false, 'the dm holds no tool output of the worker');

  // The dm is idle once the call returns: the tool never waits for the worker.
  await Promise.race([
    (await conversationHandle(executorDm)).waitForIdle(ctx),
    sleep(2_000).then(() => assert.fail('the dm must be idle after the call')),
  ]);

  // 验收 6: the owner edge is the harness task on the row, never the board id.
  const ownerRecord = await platform.harnessInstance.commit(
    async (tx) => (await tx.conversation(conversationIdOf(backgroundWorker)))?.owner,
    ctx,
  );
  assert.equal(Number(ownerRecord?.taskId), Number(row.runtimeTaskId), 'owned by this task’s harness id');
  assert.ok(
    await platform.harnessInstance.getTask(Number(row.runtimeTaskId) as never, ctx),
    'and that task really exists',
  );
  assert.equal(
    await platform.harnessInstance.getTask(backgroundRow as never, ctx),
    undefined,
    'the board id is not a task: using it would create an owner that does not exist',
  );

  // A worker is a place work happens, not a window the user browses.
  assert.equal(
    (await platform.listThreads()).some((thread) => thread.conversationId === backgroundWorker),
    false,
    'the worker is not a sidebar thread',
  );
});

test('a second round reuses the same worker, and the round cap stops the sixth', async () => {
  const again = await callTool({ spec: 'BG-SPEC-2' });
  assert.notEqual(again.isError, true, again.output[0]!.text);
  assert.equal(
    platform.db.getTask(backgroundRow)!.workerConversationId,
    backgroundWorker,
    'the first worker is reused: a second conversation would throw away what it learned',
  );

  // Rounds 3..5 are accepted, the sixth is refused — the cap is per task, and it says so.
  for (const round of [3, 4, 5]) {
    const result = await callTool({ spec: `BG-SPEC-${round}` });
    assert.notEqual(result.isError, true, `round ${round}: ${result.output[0]!.text}`);
  }
  const sixth = await callTool({ spec: 'BG-SPEC-6' });
  assert.equal(sixth.isError, true);
  assert.match(sixth.output[0]!.text, /已经开过 5 轮后台执行/);
  assert.equal(platform.db.getTask(backgroundRow)!.workerConversationId, backgroundWorker, 'and nothing was created');
});

// ---------------------------------------------------------------- 挂起等宣布
test('the assignment parks on the worker instead of reporting the foreground line', async () => {
  const rowId = 'tbg-suspend';
  const owner = await liveOwner('suspend');
  const created = await platform.createTaskWorkerConversation({
    botId: executor.id,
    boardTaskId: rowId,
    title: '挂起',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  platform.db.upsertTask(boardRow(rowId, { runtimeTaskId: String(owner), workerConversationId: created.conversationId }));
  // The foreground hand-off is already settled (its own record), so the phase reaches the worker check at once.
  insertSubmission(executorDm, 'done', `assign:${rowId}`);

  const { runtime, captured } = fakeRuntime(owner);
  await phases.run({ input: assignmentInput(rowId, '挂起'), state: { status: 'running', checkpoint: { phase: 'run', conversationId: executorDm, startedAt: Date.now() } } } as never, runtime as never, ctx);

  const state = captured.state as { status?: string; until?: number; checkpoint?: { phase?: string; workerConversationId?: string } };
  assert.equal(state.status, 'sleeping', 'the task parks durably: a stored sleep, not an in-memory promise');
  assert.equal(state.checkpoint?.phase, 'awaiting');
  assert.equal(state.checkpoint?.workerConversationId, created.conversationId);
  assert.ok((state.until ?? 0) > Date.now(), 'and it is armed for a future wake-up');

  // 验收: A hears nothing while B has not announced.
  assert.equal(
    (await platform.transcript(delegatorDm)).some(
      (entry) => entry.kind === 'app.bot-message' && entry.direction === 'reply' && entry.taskId === rowId,
    ),
    false,
    'no report before the announcement',
  );
  assert.equal(platform.db.getTask(rowId)!.status, 'running', 'the board stays running: the work is still going on');
  assert.equal(platform.db.getTask(rowId)!.announcedStatus, undefined);
});

test('the announcement advances the parked phase to the existing report', async () => {
  const rowId = 'tbg-suspend';
  const row = platform.db.getTask(rowId)!;

  // One poll without an announcement: it parks again and reports nothing.
  const parked = fakeRuntime(Number(row.runtimeTaskId));
  await phases.awaiting(
    { input: assignmentInput(rowId, '挂起'), state: { status: 'sleeping', checkpoint: { phase: 'awaiting', conversationId: executorDm, workerConversationId: String(row.workerConversationId), startedAt: Date.now() } } } as never,
    parked.runtime as never,
    ctx,
  );
  assert.equal((parked.captured.state as { status?: string }).status, 'sleeping', 'still waiting');
  assert.equal(
    (await platform.transcript(delegatorDm)).some((entry) => entry.taskId === rowId && entry.direction === 'reply'),
    false,
    'and still no report',
  );

  // The executor announces (step 3 will do this from `finish_task`; the seam is `announceTask`).
  assert.equal(platform.announceTask(rowId, { answer: 'WORKER-SUMMARY', status: 'completed' }), true);

  const advanced = fakeRuntime(Number(row.runtimeTaskId));
  await phases.awaiting(
    { input: assignmentInput(rowId, '挂起'), state: { status: 'sleeping', checkpoint: { phase: 'awaiting', conversationId: executorDm, workerConversationId: String(row.workerConversationId), startedAt: Date.now() } } } as never,
    advanced.runtime as never,
    ctx,
  );
  const checkpoint = (advanced.captured.state as { checkpoint?: { phase: string; answer: string; status: string } })
    .checkpoint;
  assert.equal(checkpoint?.phase, 'report', 'it walks into the report phase that already exists');
  assert.equal(checkpoint?.answer, 'WORKER-SUMMARY', 'with the announced answer, not the foreground text');
  assert.equal(checkpoint?.status, 'completed');

  // The report itself: A gets it once, with the worker's summary.
  const report = fakeRuntime(Number(row.runtimeTaskId));
  const reportTask = {
    input: assignmentInput(rowId, '挂起'),
    state: { status: 'running', checkpoint: { phase: 'report', conversationId: executorDm, answer: 'WORKER-SUMMARY', status: 'completed' } },
  };
  await phases.report(reportTask as never, report.runtime as never, ctx);
  const replies = (await platform.transcript(delegatorDm)).filter(
    (entry) => entry.kind === 'app.bot-message' && entry.direction === 'reply' && entry.taskId === rowId,
  );
  assert.equal(replies.length, 1, 'exactly one reply');
  assert.match(replies[0]!.text, /WORKER-SUMMARY/, 'carrying the worker summary');
  assert.equal(platform.db.getTask(rowId)!.status, 'completed');

  // Replaying the report (a crash after the commit) must not send a second one.
  await phases.report(reportTask as never, report.runtime as never, ctx);
  assert.equal(
    (await platform.transcript(delegatorDm)).filter(
      (entry) => entry.kind === 'app.bot-message' && entry.direction === 'reply' && entry.taskId === rowId,
    ).length,
    1,
    'the request id keeps a replay from doubling the reply',
  );
});

// ---------------------------------------------------------------- 验收 5：取消
test('cancelling the task stops the worker too, and leaves both dms alive', async () => {
  const rowId = 'tbg-cancel';
  const owner = await liveOwner('cancel');
  const created = await platform.createTaskWorkerConversation({
    botId: executor.id,
    boardTaskId: rowId,
    title: '取消',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  platform.db.upsertTask(boardRow(rowId, { runtimeTaskId: String(owner), workerConversationId: created.conversationId }));

  const result = await platform.cancelTask({ taskId: rowId, reason: '测试取消', fromBotId: delegator.id });
  assert.equal(result.ok, true, result.message);

  const harnessTask = await platform.harnessInstance.getTask(owner as never, ctx);
  const status = (harnessTask?.state as { status?: string } | undefined)?.status;
  assert.ok(
    status === undefined || ['completing', 'terminal'].includes(status),
    `the task that owns the worker is settled, got ${String(status)}`,
  );
  assert.ok(await conversationHandle(created.conversationId), 'the worker conversation still exists');
  assert.ok(await conversationHandle(executorDm), 'and so does the dm');
  assert.equal(platform.db.getTask(rowId)!.status, 'cancelled');
});

// ---------------------------------------------------------------- 验收补充：重启对账
test('a parked assignment is live, so the startup reconciliation leaves its row running', async () => {
  const rowId = 'tbg-restart';
  const owner = await liveOwner('restart');
  const created = await platform.createTaskWorkerConversation({
    botId: executor.id,
    boardTaskId: rowId,
    title: '重启',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  platform.db.upsertTask(
    boardRow(rowId, { runtimeTaskId: null, workerConversationId: created.conversationId, progress: '已派发，等待接单' }),
  );

  // A real assignment task, dispatched exactly like `assignTask` does, with the worker already on the row: `open`
  // finds it, `run` submits the foreground spec and then parks in `awaiting` — the state a restart has to survive.
  const runtimeTaskId = await platform.harnessInstance.commit(
    async (tx) =>
      tx.createTask(assignmentTaskForTest(), assignmentInput(rowId, '重启'), {
        ownership: { kind: 'conversation' },
        conversationId: conversationIdOf(delegatorDm),
        background: true,
      }),
    ctx,
  );
  platform.db.upsertTask({ ...platform.db.getTask(rowId)!, runtimeTaskId: String(runtimeTaskId) });

  let parked = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const record = await platform.harnessInstance.getTask(runtimeTaskId, ctx);
    if ((record?.state as { status?: string } | undefined)?.status === 'sleeping') {
      parked = true;
      break;
    }
    await sleep(50);
  }
  assert.ok(parked, 'the assignment parked itself instead of finishing');

  const record = await platform.harnessInstance.getTask(runtimeTaskId, ctx);
  const checkpoint = (record?.state as { checkpoint?: { phase?: string } } | undefined)?.checkpoint;
  assert.equal(checkpoint?.phase, 'awaiting', 'the checkpoint is durable: a restart resumes waiting, it does not re-run');

  const reconciled = await platform.reconcileBoardTasks();
  assert.equal(reconciled.failed, 0, 'a parked assignment must not be failed by the reconciliation');
  assert.equal(platform.db.getTask(rowId)!.status, 'running', 'the row is still running');
});

/** The assignment definition with the real phases; the test file drives it through the harness, so it needs a token. */
function assignmentTaskForTest() {
  return createAssignmentTask(services as never);
}

void app;
void botHome;
void ensureDir;
