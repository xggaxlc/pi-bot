import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/**
 * D115: `continue_in_background` must not take its board task from the single conversation slot.
 *
 * Two assignments share one DM. The later `markTaskDriver` overwrites the earlier one, so a tool call inside the
 * earlier run used to bind the later task — the worker and `worker_round_submission` landed on the wrong row, and a
 * terminal row with an empty slot fell through to `startDmSelfRun` and inserted a new task.
 *
 * The production path is a real harness task id (`ToolExecutionApi.taskId`). These tests build that shape without a
 * model turn: a conversation-owned stand-in for `pi.generation`, a child stand-in for `pi.tool`, and `pi.live.run`
 * pointing at the stand-in with the hand-off entry the assignment already writes. The stand-in is NOT the board row's
 * `runtime_task_id`, so a resolver that only matches the owner chain against `runtime_task_id` fails these tests.
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-driver-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-driver-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { defineTask, LiveDoc } = await import('@earendil-works/pi-durable');
const { platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');
const { AppThread } = await import('../src/runtime/docs.js');

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'nope', modelId: 'nope' };
const delegator = platform.store.createBot({ name: 'PM', model: noModel });
const executor = platform.store.createBot({ name: 'DEV', model: noModel });
const solo = platform.store.createBot({ name: 'SOLO', model: noModel });
const delegatorDm = String((await platform.ensureDmThread(delegator.id)).id);
const devDm = String((await platform.ensureDmThread(executor.id)).id);
const soloDm = String((await platform.ensureDmThread(solo.id)).id);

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
  conversationId: devDm,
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

const Hanging = defineTask<{ tag: string }, { phase: 'wait' }, void, object>({
  name: 'test.driver-hang',
  version: 1,
  initial: () => ({ phase: 'wait' }),
  phases: {
    wait: async (_task, runtime) => {
      if (runtime.signal.aborted) return;
      await new Promise<void>((resolve) => runtime.signal.addEventListener('abort', () => resolve(), { once: true }));
    },
  },
});

const liveIds: number[] = [];

async function hang(conversationId: string, tag: string, owner?: number): Promise<number> {
  const id = await platform.harnessInstance.commit(async (tx) => {
    if (owner == null) {
      return tx.createTask(
        Hanging,
        { tag },
        {
          ownership: { kind: 'conversation' },
          conversationId: conversationIdOf(conversationId),
          background: true,
        },
      );
    }
    return tx.createTask(
      Hanging,
      { tag },
      {
        ownership: { kind: 'task', taskId: owner as never },
        conversationId: conversationIdOf(conversationId),
      },
    );
  }, ctx);
  liveIds.push(Number(id));
  return Number(id);
}

/** Point `pi.live.run` at `root` and place the hand-off entry a real assignment would have submitted. */
async function pinRun(conversationId: string, root: number, boardTaskId: string, kind = 'app.bot-message'): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const entry = await tx.appendEntry(conversationIdOf(conversationId), {
      kind,
      data:
        kind === 'app.bot-message'
          ? {
              from: delegator.id,
              to: executor.id,
              text: boardTaskId,
              direction: 'request',
              taskId: boardTaskId,
              at: Date.now(),
            }
          : { text: '用户自己说的' },
      model: [{ role: 'user', content: `turn ${boardTaskId}`, timestamp: Date.now() }],
    });
    const live = await tx.doc(LiveDoc, conversationIdOf(conversationId));
    live.run = { taskId: root as never, inputs: [], turns: 0, first: entry.id };
  }, ctx);
}

async function appendRequest(conversationId: string, boardTaskId: string): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversationIdOf(conversationId), {
      kind: 'app.bot-message',
      data: {
        from: delegator.id,
        to: executor.id,
        text: boardTaskId,
        direction: 'request',
        taskId: boardTaskId,
        at: Date.now(),
      },
      model: [{ role: 'user', content: `turn ${boardTaskId}`, timestamp: Date.now() }],
    });
  }, ctx);
}

type ToolResult = {
  output: { text: string }[];
  isError?: boolean;
  details?: { taskId?: string; worker?: string };
};

const tool = (() => {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions;
  const found = (extensions.get('bot-comm')?.tools ?? []).find((candidate) => candidate.name === 'continue_in_background');
  assert.ok(found, 'continue_in_background is offered');
  return found as unknown as {
    execute: (args: unknown, api: unknown, context: unknown) => Promise<ToolResult>;
  };
})();

const callContinue = (args: Record<string, unknown>, conversationId: string, harnessTaskId?: number) =>
  tool.execute(
    args,
    {
      conversationId: conversationIdOf(conversationId),
      ...(harnessTaskId == null ? {} : { taskId: harnessTaskId }),
    },
    ctx,
  );

after(async () => {
  for (const id of liveIds) {
    try {
      await platform.harnessInstance.abortTask(id as never, ctx);
    } catch {
      // already terminal
    }
  }
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

test('前一个任务的 clear 不会清掉后一个任务的登记', () => {
  const conv = 'conv-clear-seq';
  platform.db.upsertTask(boardRow('dident-clear-a', { conversationId: conv, title: '先登记' }));
  platform.db.upsertTask(boardRow('dident-clear-b', { conversationId: conv, title: '后登记' }));
  platform.work.markTaskDriver(conv, 'dident-clear-a');
  platform.work.markTaskDriver(conv, 'dident-clear-b');
  platform.work.clearTaskDriver(conv, 'dident-clear-a');
  assert.equal(platform.work.driverTask(conv)?.id, 'dident-clear-b', '先登记的 clear 不能把后登记的一起清掉');
  platform.work.clearTaskDriver(conv, 'dident-clear-b');
  assert.equal(platform.work.driverTask(conv), undefined);
});

test('两个任务共用一个 DM，交错 continue_in_background 各自绑定自己，worker 记在自己的行上', async () => {
  const idA = 'dident-a';
  const idB = 'dident-b';
  const runtimeA = await hang(devDm, 'runtime-a');
  const runtimeB = await hang(devDm, 'runtime-b');
  const rootA = await hang(devDm, 'run-a');
  const rootB = await hang(devDm, 'run-b');
  const toolA = await hang(devDm, 'tool-a', rootA);
  const toolB = await hang(devDm, 'tool-b', rootB);
  platform.db.upsertTask(boardRow(idA, { title: '任务甲', runtimeTaskId: String(runtimeA) }));
  platform.db.upsertTask(boardRow(idB, { title: '任务乙', runtimeTaskId: String(runtimeB) }));

  // The slot says B while A's run is the one actually executing — the overwrite this bug is.
  platform.work.markTaskDriver(devDm, idB);
  await pinRun(devDm, rootA, idA);

  const [left, right] = await Promise.all([
    callContinue({ spec: '并行甲', fresh: 'true' }, devDm, toolA),
    callContinue({ spec: '并行乙', fresh: 'true' }, devDm, toolA),
  ]);
  for (const result of [left, right]) {
    assert.notEqual(result.isError, true, result.output[0]?.text);
    assert.ok(result.output[0]!.text.includes(`#${idA}「任务甲」`), result.output[0]!.text);
    assert.equal(result.details?.taskId, idA);
  }
  assert.notEqual(left.details?.worker, right.details?.worker, '同一任务的两次调用仍是两个 worker（#56）');
  assert.equal(platform.db.workerRounds(idA), 2);
  assert.equal(platform.db.workerRound(idB), undefined, 'worker_round_submission 不能写到另一个任务');
  assert.equal(platform.db.getTask(idB)!.workerConversationId, undefined);
  const workerA = platform.db.getTask(idA)!.workerConversationId;
  assert.ok(workerA, 'worker 记在任务甲的行上');
  assert.ok(left.output[0]!.text.includes(left.details!.worker!));
  assert.ok(right.output[0]!.text.includes(right.details!.worker!));

  // Now B's run is active, and the slot has been pointed back at A.
  platform.work.markTaskDriver(devDm, idA);
  await pinRun(devDm, rootB, idB);
  const movedB = await callContinue({ spec: '任务乙的活', fresh: 'true' }, devDm, toolB);
  assert.notEqual(movedB.isError, true, movedB.output[0]?.text);
  assert.ok(movedB.output[0]!.text.includes(`#${idB}「任务乙」`), movedB.output[0]!.text);
  assert.equal(movedB.details?.taskId, idB);
  assert.ok(platform.db.getTask(idB)!.workerConversationId);
  assert.ok(platform.db.workerRound(idB), 'worker_round_submission 记在任务乙上');
  assert.notEqual(platform.db.getTask(idB)!.workerConversationId, workerA);
  assert.equal(platform.db.getTask(idA)!.workerConversationId, workerA, '任务甲的 worker 指针不被任务乙盖掉');
});

test('任务已终态时调用报错，不新建看板行', async () => {
  const id = 'dident-done';
  const runtime = await hang(devDm, 'runtime-done');
  const root = await hang(devDm, 'run-done');
  const toolId = await hang(devDm, 'tool-done', root);
  platform.db.upsertTask(
    boardRow(id, {
      title: '已经取消',
      status: 'cancelled',
      runtimeTaskId: String(runtime),
      completedAt: Date.now(),
    }),
  );
  platform.work.markTaskDriver(devDm, id);
  platform.work.clearTaskDriver(devDm, id);
  await pinRun(devDm, root, id);
  const before = platform.db.listTasks({}).length;
  const result = await callContinue({ spec: '终态之后还想转后台' }, devDm, toolId);
  assert.equal(result.isError, true);
  assert.match(result.output[0]!.text, new RegExp(`#${id}「已经取消」`));
  assert.match(result.output[0]!.text, /已取消/);
  assert.match(result.output[0]!.text, /不能转后台/);
  assert.equal(platform.db.listTasks({}).length, before, '不能走 DM 自跑去新建任务');
  assert.equal(platform.db.getTask(id)!.status, 'cancelled');
  assert.equal(platform.db.getTask(id)!.workerConversationId, undefined);
  assert.equal(platform.db.workerRounds(id), 0);
});

test('同一轮里两张派发单无法区分时拒绝，不猜', async () => {
  const idP = 'dident-p';
  const idQ = 'dident-q';
  const runtimeP = await hang(devDm, 'runtime-p');
  const runtimeQ = await hang(devDm, 'runtime-q');
  const root = await hang(devDm, 'run-both');
  const toolId = await hang(devDm, 'tool-both', root);
  platform.db.upsertTask(boardRow(idP, { title: '任务丙', runtimeTaskId: String(runtimeP) }));
  platform.db.upsertTask(boardRow(idQ, { title: '任务丁', runtimeTaskId: String(runtimeQ) }));
  await pinRun(devDm, root, idP);
  await appendRequest(devDm, idQ);
  const before = platform.db.listTasks({}).length;
  const result = await callContinue({ spec: '不知道是哪一个' }, devDm, toolId);
  assert.equal(result.isError, true, result.output[0]?.text);
  // The refusal has to name both candidates with **id and title**: the model only has this text to retry with.
  assert.ok(result.output[0]!.text.includes(`#${idP}「任务丙」`), result.output[0]!.text);
  assert.ok(result.output[0]!.text.includes(`#${idQ}「任务丁」`), result.output[0]!.text);
  assert.equal(platform.db.listTasks({}).length, before);
  assert.equal(platform.db.getTask(idP)!.workerConversationId, undefined);
  assert.equal(platform.db.getTask(idQ)!.workerConversationId, undefined);
  assert.equal(platform.db.workerRounds(idP), 0, 'no round was claimed for the refused call');
  assert.equal(platform.db.workerRounds(idQ), 0);
});

test('已终态的任务（完成 / 失败 / 超时）调用都报错，且不新建任务、不占轮次', async () => {
  const cases = [
    ['completed', '已完成'],
    ['failed', '已失败'],
    ['timeout', '已超时'],
  ] as const;
  for (const [status, phrase] of cases) {
    const id = `dident-terminal-${status}`;
    const title = `已经${phrase.slice(1)}的`;
    const runtime = await hang(devDm, `runtime-${status}`);
    const root = await hang(devDm, `run-${status}`);
    const toolId = await hang(devDm, `tool-${status}`, root);
    platform.db.upsertTask(
      boardRow(id, { title, status, runtimeTaskId: String(runtime), completedAt: Date.now() }),
    );
    // Registered, then cleared — the state a run's `finally` leaves. The harness task id has to be what resolves it.
    platform.work.markTaskDriver(devDm, id);
    platform.work.clearTaskDriver(devDm, id);
    await pinRun(devDm, root, id);
    const before = platform.db.listTasks({}).length;

    const result = await callContinue({ spec: '终态之后还想转后台' }, devDm, toolId);
    assert.equal(result.isError, true, `${status}: a terminal task cannot move work into the background`);
    assert.match(result.output[0]!.text, new RegExp(`#${id}「${title}」`), `the refusal names the task: ${result.output[0]!.text}`);
    assert.ok(result.output[0]!.text.includes(phrase), `and says which terminal state it is in (${phrase})`);
    assert.match(result.output[0]!.text, /不能转后台/);
    assert.equal(platform.db.listTasks({}).length, before, 'no new board row (the DM self-run fallback must not fire)');
    assert.equal(platform.db.getTask(id)!.status, status, 'the row is not resurrected');
    assert.equal(platform.db.getTask(id)!.workerConversationId, undefined);
    assert.equal(platform.db.workerRounds(id), 0, 'no round number was spent on the refusal');
    assert.equal(result.details?.taskId, undefined);
  }
});

test('交错 A→B→A：每次调用落回自己那行，worker 的 depth 各沿自己的链算', async () => {
  const idA = 'dident-inter-a';
  const idB = 'dident-inter-b';
  const runtimeA = await hang(devDm, 'inter-runtime-a');
  const runtimeB = await hang(devDm, 'inter-runtime-b');
  const rootA = await hang(devDm, 'inter-run-a');
  const rootB = await hang(devDm, 'inter-run-b');
  const toolA1 = await hang(devDm, 'inter-tool-a1', rootA);
  const toolB = await hang(devDm, 'inter-tool-b', rootB);
  const toolA2 = await hang(devDm, 'inter-tool-a2', rootA);
  platform.db.upsertTask(boardRow(idA, { title: '浅层任务', depth: 1, runtimeTaskId: String(runtimeA) }));
  platform.db.upsertTask(boardRow(idB, { title: '深层任务', depth: 3, runtimeTaskId: String(runtimeB) }));

  const workerOf = (taskId: string) => platform.db.getTask(taskId)!.workerConversationId;
  const depthOf = async (worker: string) =>
    (await platform.harnessInstance.snapshot(AppThread, conversationIdOf(worker), ctx))?.depth;

  // 1) A's run is executing while the slot says B.
  platform.work.markTaskDriver(devDm, idB);
  await pinRun(devDm, rootA, idA);
  const a1 = await callContinue({ spec: '甲的第一轮', fresh: 'true' }, devDm, toolA1);
  assert.notEqual(a1.isError, true, a1.output[0]?.text);
  assert.equal(a1.details?.taskId, idA);
  assert.equal(platform.db.workerRounds(idA), 1);
  assert.equal(platform.db.workerRounds(idB), 0);
  const workerA1 = workerOf(idA)!;
  assert.equal(await depthOf(workerA1), 1, 'A’s worker runs at A’s depth (1), not the slot’s (3)');

  // 2) Then B's run takes the turn — the slot is flipped back to A first.
  platform.work.markTaskDriver(devDm, idA);
  await pinRun(devDm, rootB, idB);
  const b1 = await callContinue({ spec: '乙的第一轮', fresh: 'true' }, devDm, toolB);
  assert.notEqual(b1.isError, true, b1.output[0]?.text);
  assert.equal(b1.details?.taskId, idB);
  assert.equal(platform.db.workerRounds(idB), 1);
  assert.equal(platform.db.workerRounds(idA), 1, 'B’s round did not land on A');
  const workerB = workerOf(idB)!;
  assert.equal(await depthOf(workerB), 3, 'B’s worker carries B’s depth (3): depth follows the task, not the dm');
  assert.notEqual(platform.db.workerRound(idA), platform.db.workerRound(idB), 'each row remembers its own round');
  assert.equal(workerOf(idA), workerA1, 'A’s worker pointer is untouched by B’s round');

  // 3) Back to A for a second round: the counter is per task, so A is at 2 and B stays at 1.
  platform.work.markTaskDriver(devDm, idB);
  await pinRun(devDm, rootA, idA);
  const a2 = await callContinue({ spec: '甲的第二轮', fresh: 'true' }, devDm, toolA2);
  assert.notEqual(a2.isError, true, a2.output[0]?.text);
  assert.equal(a2.details?.taskId, idA);
  assert.equal(platform.db.workerRounds(idA), 2, 'A counted its own two rounds');
  assert.equal(platform.db.workerRounds(idB), 1, 'and B is still on its own single round');
  assert.notEqual(workerOf(idA), workerA1, 'fresh: true opened a new worker for the second round');
  assert.equal(await depthOf(workerOf(idA)!), 1, 'the second worker of A is depth 1 as well');
  assert.equal(workerOf(idB), workerB, 'B’s worker pointer is untouched by A’s second round');
});

test('worker 会话的 owner 边优先于登记槽和手写 entry', async () => {
  const id = 'dident-owned';
  const decoy = 'dident-decoy';
  const owner = await hang(devDm, 'owner-edge');
  const created = await platform.createTaskWorkerConversation({
    botId: executor.id,
    boardTaskId: id,
    title: '任务戊',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  const worker = created.conversationId;
  const root = await hang(worker, 'run-in-worker');
  const toolId = await hang(worker, 'tool-in-worker', root);
  platform.db.upsertTask(boardRow(id, { title: '任务戊', runtimeTaskId: String(owner), workerConversationId: worker }));
  platform.db.upsertTask(boardRow(decoy, { title: '诱饵', runtimeTaskId: String(await hang(devDm, 'decoy-runtime')) }));
  platform.work.markTaskDriver(worker, decoy);
  await pinRun(worker, root, decoy);
  const result = await callContinue({ spec: 'worker 里再转一轮', fresh: 'true' }, worker, toolId);
  assert.notEqual(result.isError, true, result.output[0]?.text);
  assert.ok(result.output[0]!.text.includes(`#${id}「任务戊」`), result.output[0]!.text);
  assert.equal(result.details?.taskId, id);
  assert.notEqual(platform.db.getTask(id)!.workerConversationId, worker, 'fresh 开了新 worker');
  assert.equal(platform.db.getTask(decoy)!.workerConversationId, undefined);
  assert.equal(platform.db.workerRound(decoy), undefined);
});

test('有 harness 任务号但不在任何派发里：忽略过期登记，走 DM 自跑', async () => {
  const stale = 'dident-stale';
  const runtime = await hang(soloDm, 'stale-runtime');
  const root = await hang(soloDm, 'user-run');
  const toolId = await hang(soloDm, 'user-tool', root);
  platform.db.upsertTask(
    boardRow(stale, {
      title: '过期登记',
      toBotId: solo.id,
      conversationId: soloDm,
      runtimeTaskId: String(runtime),
    }),
  );
  platform.work.markTaskDriver(soloDm, stale);
  await pinRun(soloDm, root, 'user', 'app.chat');
  const before = platform.db.listTasks({}).length;
  const result = await callContinue({ spec: '用户自己要转后台', title: '用户自跑' }, soloDm, toolId);
  assert.notEqual(result.isError, true, result.output[0]?.text);
  assert.match(result.output[0]!.text, /已转到后台，完成后直接在这个对话里汇报/);
  assert.ok(result.details?.taskId && result.details.taskId !== stale);
  assert.equal(platform.db.listTasks({}).length, before + 1);
  assert.equal(platform.db.getTask(stale)!.workerConversationId, undefined, '不能把自跑记到过期登记上');
  assert.equal(platform.db.workerRound(stale), undefined);
});

test('没有 harness 任务号时仍按登记槽绑定（单任务单 worker 回归）', async () => {
  const id = 'dident-legacy';
  const runtime = await hang(devDm, 'legacy-runtime');
  platform.db.upsertTask(boardRow(id, { title: '单任务', runtimeTaskId: String(runtime) }));
  platform.work.markTaskDriver(devDm, id);
  const result = await callContinue({ spec: '没有 taskId 的直接调用' }, devDm);
  assert.notEqual(result.isError, true, result.output[0]?.text);
  assert.ok(result.output[0]!.text.includes(`#${id}「单任务」`), result.output[0]!.text);
  assert.equal(result.details?.taskId, id);
  assert.ok(platform.db.getTask(id)!.workerConversationId);
  assert.ok(result.output[0]!.text.includes(result.details!.worker!));
});
