import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const { defineTask } = await import('@earendil-works/pi-durable');

// In-process server + throwaway data dir; no listener, no network, no model call.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-finish-task-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { createAssignmentTask } = await import('../src/runtime/assignment.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');

const ctx = BACKGROUND_CONTEXT;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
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

/** A live harness task so workers (and the cancel path) have a real owner. */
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

/** A task row that already has a real worker conversation, plus the worker's id. */
async function backgroundTask(taskId: string): Promise<{ workerConversationId: string; owner: number }> {
  const owner = await liveOwner(`task-${taskId}`);
  const created = await platform.createTaskWorkerConversation({
    botId: executor.id,
    boardTaskId: taskId,
    title: '后台任务',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  platform.db.upsertTask(boardRow(taskId, { workerConversationId: created.conversationId, runtimeTaskId: String(owner) }));
  return { workerConversationId: created.conversationId, owner };
}

const tools = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions.get(
  'bot-comm',
)!.tools!;

const toolOf = <T>(name: string): T => tools.find((candidate) => candidate.name === name) as unknown as T;

type ToolResult = { output: { text: string }[]; isError?: boolean; details?: { taskId?: string | null } };

const callTool = (name: string, args: Record<string, unknown>, conversationId = executorDm): Promise<ToolResult> =>
  (
    toolOf<{ execute: (a: unknown, api: unknown, c: unknown) => Promise<ToolResult> }>(name)
  ).execute(args, { conversationId: conversationIdOf(conversationId) }, ctx);

/** The assignment phases, driven by hand: real services, real durable writes, no scheduler. */
const services = (platform as unknown as { services: never }).services;
const phases = createAssignmentTask(services as never).definition.phases;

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

/** Walk the parked assignment from `awaiting` to `report`, exactly the way the scheduler would. */
async function driveToReport(taskId: string, workerConversationId: string) {
  const runtimeTaskId = await liveOwner(`drive-${taskId}`);
  const awaiting = fakeRuntime(runtimeTaskId);
  await phases.awaiting(
    {
      input: input(taskId),
      state: {
        status: 'sleeping',
        checkpoint: { phase: 'awaiting', conversationId: executorDm, workerConversationId, startedAt: Date.now() },
      },
    } as never,
    awaiting.runtime as never,
    ctx,
  );
  const checkpoint = (awaiting.captured.state as { checkpoint?: { phase: string; answer: string; status: string } })
    .checkpoint;
  assert.equal(checkpoint?.phase, 'report', 'the announcement advances the parked phase');
  const report = fakeRuntime(runtimeTaskId);
  await phases.report(
    { input: input(taskId), state: { status: 'running', checkpoint } } as never,
    report.runtime as never,
    ctx,
  );
  return checkpoint!;
}

const replies = async (taskId: string) =>
  (await platform.transcript(delegatorDm)).filter(
    (entry) => entry.kind === 'app.bot-message' && entry.direction === 'reply' && entry.taskId === taskId,
  );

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
test('finish_task sends the delegator the receipt and completes the row', async () => {
  const taskId = 'tfinish-1';
  const { workerConversationId } = await backgroundTask(taskId);

  const result = await callTool('finish_task', { summary: '结论：缓存层换成了 LRU，压测 1200 rps 通过。' });
  assert.notEqual(result.isError, true, result.output[0]!.text);
  assert.equal(platform.db.getTask(taskId)!.announcedStatus, 'completed');
  assert.equal(platform.db.getTask(taskId)!.announcedAnswer, '结论：缓存层换成了 LRU，压测 1200 rps 通过。');

  await driveToReport(taskId, workerConversationId);
  const sent = await replies(taskId);
  assert.equal(sent.length, 1, 'exactly one receipt');
  assert.match(sent[0]!.text, /\[任务 #tfinish-1 完成\]/, 'the usual report channel and wording, not a new one');
  assert.match(sent[0]!.text, /缓存层换成了 LRU/, 'the delegator gets the conclusion, not an empty receipt');
  assert.equal(platform.db.getTask(taskId)!.status, 'completed');
});

// ---------------------------------------------------------------- 验收 2
test('finish_task with status=failed reports a failure', async () => {
  const taskId = 'tfinish-2';
  const { workerConversationId } = await backgroundTask(taskId);

  const result = await callTool('finish_task', { summary: '没做成：上游接口 500，等他们修。', status: 'failed' });
  assert.notEqual(result.isError, true, result.output[0]!.text);
  assert.equal(platform.db.getTask(taskId)!.announcedStatus, 'failed');

  await driveToReport(taskId, workerConversationId);
  const sent = await replies(taskId);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /\[任务 #tfinish-2 未完成\]/);
  assert.match(sent[0]!.text, /上游接口 500/);
  assert.equal(platform.db.getTask(taskId)!.status, 'failed');
});

// ---------------------------------------------------------------- 验收 3
test('finish_task refuses what it cannot finish, and writes nothing', async () => {
  // No background task at all in this conversation.
  const none = await callTool('finish_task', { summary: '随便' }, delegatorDm);
  assert.equal(none.isError, true);
  assert.match(none.output[0]!.text, /没有等你宣布的后台任务/);

  // A task that is already terminal cannot be announced again.
  const taskId = 'tfinish-3';
  platform.db.upsertTask(boardRow(taskId, { status: 'cancelled', workerConversationId: 'x' }));
  const terminal = await callTool('finish_task', { summary: '晚了一步', taskId });
  assert.equal(terminal.isError, true);
  assert.equal(platform.db.getTask(taskId)!.announcedStatus, undefined, 'no announcement written');

  // Two candidates and no task id: say so instead of guessing which delegator to answer.
  const first = await backgroundTask('tfinish-3a');
  const second = await backgroundTask('tfinish-3b');
  const ambiguous = await callTool('finish_task', { summary: '不知道是谁的' });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.output[0]!.text, /tfinish-3a/);
  assert.match(ambiguous.output[0]!.text, /tfinish-3b/);
  assert.equal(platform.db.getTask('tfinish-3a')!.announcedStatus, undefined);
  assert.equal(platform.db.getTask('tfinish-3b')!.announcedStatus, undefined);
  // ...and naming one works, which is what the message tells the executor to do.
  const named = await callTool('finish_task', { summary: '这个是 3a 的', taskId: 'tfinish-3a' });
  assert.notEqual(named.isError, true, named.output[0]!.text);
  assert.equal(platform.db.getTask('tfinish-3a')!.announcedStatus, 'completed');
  assert.equal(platform.db.getTask('tfinish-3b')!.announcedStatus, undefined);
  void first;
  void second;
});

// ---------------------------------------------------------------- 验收 4
test('a second round reuses the worker; fresh:true opens a new one', async () => {
  const taskId = 'tfinish-4';
  const owner = await liveOwner('rounds');
  platform.db.upsertTask(
    boardRow(taskId, { runtimeTaskId: String(owner) }),
  );
  platform.markTaskDriver(executorDm, taskId);
  const first = await callTool('continue_in_background', { spec: '第一轮的活' });
  assert.notEqual(first.isError, true, first.output[0]!.text);
  const worker = platform.db.getTask(taskId)!.workerConversationId!;

  const second = await callTool('continue_in_background', { spec: '第二轮的活' });
  assert.notEqual(second.isError, true, second.output[0]!.text);
  assert.equal(platform.db.getTask(taskId)!.workerConversationId, worker, 'same worker: it keeps what it learned');
  assert.equal(platform.db.workerRounds(taskId), 2);
  // ...and the second spec really was admitted: a reused request id would have been answered with round 1's submission
  // and silently dropped this text.
  const workerEntries = await platform.transcript(worker);
  assert.ok(
    workerEntries.some((entry) => entry.text.includes('第一轮的活')),
    'round 1 reached the worker',
  );
  assert.ok(
    workerEntries.some((entry) => entry.text.includes('第二轮的活')),
    'and so did round 2',
  );

  const fresh = await callTool('continue_in_background', { spec: '换一条干净的会话', fresh: 'true' });
  assert.notEqual(fresh.isError, true, fresh.output[0]!.text);
  assert.notEqual(platform.db.getTask(taskId)!.workerConversationId, worker, 'fresh:true opens a new conversation');
  assert.equal(platform.db.workerRounds(taskId), 3);
  platform.clearTaskDriver(executorDm, taskId);
});

// ---------------------------------------------------------------- 验收 5
test('the sixth background round is refused with the cap in the message', async () => {
  const taskId = 'tfinish-5';
  const owner = await liveOwner('cap');
  platform.db.upsertTask(boardRow(taskId, { runtimeTaskId: String(owner) }));
  platform.markTaskDriver(executorDm, taskId);
  for (let round = 1; round <= 5; round += 1) {
    const result = await callTool('continue_in_background', { spec: `第 ${round} 轮` });
    assert.notEqual(result.isError, true, `round ${round}: ${result.output[0]!.text}`);
  }
  const sixth = await callTool('continue_in_background', { spec: '第六轮' });
  assert.equal(sixth.isError, true);
  assert.match(sixth.output[0]!.text, /已经开过 5 轮后台执行/);
  assert.match(sixth.output[0]!.text, /墙钟不因新开一轮而重置/);
  assert.equal(platform.db.workerRounds(taskId), 5, 'the refused round is not counted');
  platform.clearTaskDriver(executorDm, taskId);
});

// ---------------------------------------------------------------- 验收 6
test('the row is written only after the spec was actually admitted', async () => {
  const taskId = 'tfinish-6';
  const owner = await liveOwner('attach-order');
  platform.db.upsertTask(boardRow(taskId, { runtimeTaskId: String(owner) }));
  platform.markTaskDriver(executorDm, taskId);

  // Make the admission impossible: the worker conversation looks gone, which is where the old code had already
  // written the row — leaving the assignment parked on a worker that never received anything, to time out silently.
  const harness = platform.harnessInstance as unknown as { conversation: unknown };
  const real = harness.conversation;
  harness.conversation = async () => undefined;
  try {
    await assert.rejects(() => callTool('continue_in_background', { spec: '永远不会被投递' }));
  } finally {
    harness.conversation = real;
  }

  const row = platform.db.getTask(taskId)!;
  assert.equal(row.workerConversationId, undefined, 'nothing written: the task carries on in the foreground');
  assert.equal(platform.db.workerRounds(taskId), 0, 'and no round was counted');
  assert.equal(platform.db.workerRound(taskId), undefined, 'no round submission either');
  platform.clearTaskDriver(executorDm, taskId);
});

// ---------------------------------------------------------------- 端到端
test('end to end: a real assignment is parked, announced, and the delegator gets the conclusion', async () => {
  const taskId = 'te2e';
  const { workerConversationId, owner } = await backgroundTask(taskId);

  // A real assignment task, dispatched the way `assignTask` does. With a model it would be the model that calls
  // `continue_in_background` and later `finish_task`; here the worker is already on the row, so `run` submits the
  // foreground spec, sees the worker and parks in `awaiting` — no model needed for the parking itself.
  const assignment = createAssignmentTask(services as never);
  const runtimeTaskId = await platform.harnessInstance.commit(
    async (tx) =>
      tx.createTask(assignment, input(taskId), {
        ownership: { kind: 'conversation' },
        conversationId: conversationIdOf(delegatorDm),
        background: true,
      }),
    ctx,
  );
  platform.db.upsertTask({ ...platform.db.getTask(taskId)!, runtimeTaskId: String(runtimeTaskId) });

  let parked = false;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const record = await platform.harnessInstance.getTask(runtimeTaskId, ctx);
    if ((record?.state as { status?: string } | undefined)?.status === 'sleeping') {
      parked = true;
      break;
    }
    await sleep(50);
  }
  assert.ok(parked, 'the assignment parked instead of returning the foreground line');

  // The executor announces. This is the whole point of the task: without it the row would sit until the 180-minute
  // timeout and the delegator would get "（执行方没有产出文本结果）".
  const finished = await callTool('finish_task', {
    taskId,
    summary: '结论：把 `orders` 表的索引补上了，慢查询从 1.8s 降到 40ms；未做部分：分区方案留待下个迭代。',
  });
  assert.notEqual(finished.isError, true, finished.output[0]!.text);
  assert.equal(finished.details?.taskId, taskId);

  // The parked phase wakes on its own (durable sleep) and walks the existing report path.
  let report = await replies(taskId);
  for (let attempt = 0; attempt < 400 && report.length === 0; attempt += 1) {
    await sleep(100);
    report = await replies(taskId);
  }
  assert.equal(report.length, 1, 'the delegator got exactly one receipt');
  assert.match(report[0]!.text, /\[任务 #te2e 完成\]/);
  assert.match(report[0]!.text, /慢查询从 1\.8s 降到 40ms/, 'and it carries the conclusion, not a timeout');
  assert.equal(platform.db.getTask(taskId)!.status, 'completed', 'the row settled as completed, not timeout');
  assert.equal(String(platform.db.getTask(taskId)!.result).includes('慢查询'), true, 'the row keeps the summary too');
  void owner;
});

// ---------------------------------------------------------------- D130：worker 会话里也能宣布
// 根因（D130）：`finishTask` 只认 `task.conversationId`（执行方的 dm），而 `continue_in_background` 之后执行方的
// 工具调用发生在 **worker 会话** 里，两个 id 永不相等 → 在后台现场收口必被拒。放宽边界 = 「这条任务的 dm ∪ 它的
// worker 会话」，不是「任何会话都能宣布任何任务」：越权反例见下面第 5 条。

test('finish_task works from the worker conversation, not only from the dm (D130)', async () => {
  const taskId = 'tworker-1';
  const { workerConversationId } = await backgroundTask(taskId);

  // Exactly the executor's situation after `continue_in_background`: the tool call happens in the worker, while the
  // row's `conversationId` is the executor's dm. Before D130 this answered「不是这个会话里等你宣布的后台任务」.
  const result = await callTool('finish_task', { summary: '结论：在 worker 会话里收口。' }, workerConversationId);
  assert.notEqual(result.isError, true, result.output[0]!.text);
  assert.equal(result.details?.taskId, taskId);
  assert.equal(platform.db.getTask(taskId)!.announcedStatus, 'completed');
  assert.equal(platform.db.getTask(taskId)!.announcedAnswer, '结论：在 worker 会话里收口。');
});

test('from a worker, taskId still picks that one task and cannot reach another task (D130)', async () => {
  const mine = 'tworker-2a';
  const theirs = 'tworker-2b';
  const worker = (await backgroundTask(mine)).workerConversationId;
  await backgroundTask(theirs);

  // A worker conversation belongs to one row: naming another row from it must not announce anything.
  const wrong = await callTool('finish_task', { summary: '串到别人头上', taskId: theirs }, worker);
  assert.equal(wrong.isError, true);
  assert.equal(platform.db.getTask(theirs)!.announcedStatus, undefined);

  const named = await callTool('finish_task', { summary: '这个是 2a 的', taskId: mine }, worker);
  assert.notEqual(named.isError, true, named.output[0]!.text);
  assert.equal(named.details?.taskId, mine);
  assert.equal(platform.db.getTask(mine)!.announcedStatus, 'completed');
  assert.equal(platform.db.getTask(theirs)!.announcedStatus, undefined, 'the other waiting task is untouched');
});

test('from a worker with several candidates and no taskId: list them, announce nothing (D130)', async () => {
  const taskId = 'tworker-3';
  const { workerConversationId } = await backgroundTask(taskId);
  // Two rows pointing at the same worker conversation is artificial (a worker is created per task), but it is the only
  // way to reach the ambiguity branch from a worker session — and「不许猜」must hold on the widened path too.
  platform.db.upsertTask(boardRow('tworker-3b', { workerConversationId, runtimeTaskId: null }));

  const ambiguous = await callTool('finish_task', { summary: '不知道是谁的' }, workerConversationId);
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.output[0]!.text, /tworker-3/);
  assert.match(ambiguous.output[0]!.text, /tworker-3b/);
  assert.equal(platform.db.getTask(taskId)!.announcedStatus, undefined, 'nothing announced');
  assert.equal(platform.db.getTask('tworker-3b')!.announcedStatus, undefined, 'nothing announced');
});

test('the dm path is unchanged by the widening (D130)', async () => {
  const taskId = 'tworker-4';
  await backgroundTask(taskId);
  // Same shape as 验收 1: the executor's own dm announces with or without taskId, and the row carries the summary.
  const result = await callTool('finish_task', { taskId, summary: '结论：dm 里照旧收口。' });
  assert.notEqual(result.isError, true, result.output[0]!.text);
  assert.equal(result.details?.taskId, taskId);
  assert.equal(platform.db.getTask(taskId)!.announcedStatus, 'completed');
  assert.equal(platform.db.getTask(taskId)!.announcedAnswer, '结论：dm 里照旧收口。');
});

test('a session that is neither the task dm nor its worker can announce nothing (D130)', async () => {
  const taskId = 'tworker-5';
  await backgroundTask(taskId);

  // (a) another bot's dm — the delegator's own dm included: delegating does not allow announcing on the executor's behalf.
  const stranger = platform.store.createBot({ name: 'S', model: noModel });
  const strangerDm = String((await platform.ensureDmThread(stranger.id)).id);
  const denied = await callTool('finish_task', { summary: '越权', taskId }, strangerDm);
  assert.equal(denied.isError, true);
  assert.match(denied.output[0]!.text, /不是这个会话里等你宣布的后台任务/);
  const fromDelegator = await callTool('finish_task', { summary: '越权（发起方）', taskId }, delegatorDm);
  assert.equal(fromDelegator.isError, true);

  // (b) another real worker conversation of the same bot — a different task's worker.
  const otherWorker = (await backgroundTask('tworker-5b')).workerConversationId;
  const crossWorker = await callTool('finish_task', { summary: '越权（别的 worker）', taskId }, otherWorker);
  assert.equal(crossWorker.isError, true);

  assert.equal(platform.db.getTask(taskId)!.announcedStatus, undefined, 'nothing announced by an unauthorised session');
});

test('from a worker, an already-announced or terminal task is still refused (D130)', async () => {
  const taskId = 'tworker-6';
  const { workerConversationId } = await backgroundTask(taskId);
  const first = await callTool('finish_task', { summary: '第一次', taskId }, workerConversationId);
  assert.notEqual(first.isError, true, first.output[0]!.text);

  const again = await callTool('finish_task', { summary: '第二次', taskId }, workerConversationId);
  assert.equal(again.isError, true);
  assert.equal(platform.db.getTask(taskId)!.announcedStatus, 'completed');
  assert.equal(platform.db.getTask(taskId)!.announcedAnswer, '第一次', 'the first announcement stands');

  // A terminal row is not a candidate at all, so the late call keeps answering the pre-D130 way.
  const cancelled = 'tworker-6c';
  platform.db.upsertTask(boardRow(cancelled, { status: 'cancelled', workerConversationId }));
  const late = await callTool('finish_task', { summary: '晚了一步', taskId: cancelled }, workerConversationId);
  assert.equal(late.isError, true);
  assert.match(late.output[0]!.text, /不是这个会话里等你宣布的后台任务/);
  assert.equal(platform.db.getTask(cancelled)!.announcedStatus, undefined, 'no announcement written');
  assert.equal(platform.db.getTask(cancelled)!.status, 'cancelled');
});
