import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// In-process server + throwaway data dir; no listener, no network (same harness as `assignment-reconcile.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-task-depth-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { writeGlobalSettings } = await import('../src/domain/settings.js');
const { defineWorkTask } = await import('../src/runtime/work-task.js');
const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const boss = platform.store.createBot({ name: 'DepthBoss' });
const helper = platform.store.createBot({ name: 'DepthHelper' });
// A model that cannot resolve: the hand-off fails in `no_model` within a second instead of calling a provider,
// so the depth tests never spend a model request. Every bot that can be a target gets one.
const noModel = { provider: 'nope', modelId: 'nope' };
platform.store.saveBot({ ...boss, model: noModel });
platform.store.saveBot({ ...helper, model: noModel });

const dmBoss = await platform.ensureDmThread(boss.id);
const dmHelper = await platform.ensureDmThread(helper.id);
const bossDm = String(dmBoss.id);
const helperDm = String(dmHelper.id);

const boardRow = (overrides: Partial<Parameters<typeof platform.db.upsertTask>[0]> = {}) => ({
  id: `d${Math.random().toString(36).slice(2, 10)}`,
  title: 'depth fixture',
  spec: 'spec',
  priority: 'normal' as const,
  status: 'running' as const,
  fromBotId: boss.id,
  fromConversationId: bossDm,
  toBotId: helper.id,
  conversationId: helperDm,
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

const assign = (fromConversationId: string, toBotId = helper.id) =>
  platform.assignTask({ fromConversationId, toBotId, title: 'depth', spec: 'spec', priority: 'normal' });

/**
 * 造一条**派生 depth 为 `depth`** 的工单行（C1-f2 工单 D）。
 *
 * `depth` 不再落列（方案 §3.1）：`BoardTask.depth` 由 `parent_work_id` 数边得到，所以夹具必须真的造出
 * `depth-1` 层祖先，而不是写一个 `depth: N` 就当数了。每一层的执行会话是唯一的（`chain-*`），下层的
 * `fromConversationId` 指向上层的执行会话 —— 这正是写路径（`work-items-mutate.ts` 的 `assignmentParent`）
 * 认父的规则，也是真实派发链的形状（从跑着父任务的那个会话派下一层）。
 */
function chainedRow(
  depth: number,
  overrides: Partial<Parameters<typeof platform.db.upsertTask>[0]> = {},
): ReturnType<typeof boardRow> {
  const chain = `chain-${Math.random().toString(36).slice(2, 8)}`;
  let origin = `${chain}-root`;
  let row: ReturnType<typeof boardRow> | undefined;
  for (let level = 1; level <= depth; level += 1) {
    const last = level === depth;
    const session = last && overrides.conversationId ? String(overrides.conversationId) : `${chain}-${level}`;
    row = boardRow({
      ...(last ? overrides : {}),
      ...(last && overrides.id ? { id: overrides.id } : { id: `${chain}-row${level}` }),
      fromConversationId: origin,
      conversationId: session,
      // 写路径照抄 `taskConversationId` → `session_conversation_id`；执行会话等于这一层的会话，下一层才认得到父。
      taskConversationId: session,
    });
    platform.db.upsertTask(row);
    origin = session;
  }
  return row!;
}

const countRows = () => platform.db.listTasks({ limit: 1000 }).length;

/** Wait for the dispatched task to reach a terminal state, so `after()` does not tear down under a live run. */
async function settle(taskId: string | undefined): Promise<void> {
  if (!taskId) return;
  for (let i = 0; i < 80; i++) {
    const row = platform.db.getTask(taskId);
    if (!row || ['completed', 'failed', 'cancelled'].includes(row.status)) return;
    await sleep(50);
  }
}

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('a hand-off from a conversation no task drives is depth 1', async () => {
  assert.equal(platform.dispatchDepth(bossDm), 1, 'a user-driven conversation has no parent task');

  const result = await assign(bossDm);
  assert.equal(result.ok, true, result.message);
  assert.equal(result.task?.depth, 1, 'the first hand-off of a chain is depth 1');
  await settle(result.task?.id);
});

test('a hand-off from inside a task is one deeper than that task', async () => {
  // 父任务跑在 helperDm 里（执行会话 = 那个会话），所以子任务的来源会话能对回它。
  const parent = chainedRow(1, { status: 'running', conversationId: helperDm });
  platform.markTaskDriver(helperDm, parent.id);

  const result = await assign(helperDm, boss.id);
  assert.equal(result.ok, true, result.message);
  assert.equal(result.task?.depth, 2, 'depth = parent.depth + 1, not a constant 1');
  assert.equal(platform.db.getTask(result.task!.id)?.depth, 2, 'the board row carries it too');
  await settle(result.task?.id);

  platform.clearTaskDriver(helperDm, parent.id);
});

test('without a registration the newest non-terminal task in the conversation decides', async () => {
  // 上一个用例的父行还跑在 helperDm 里；不结束它，这一层就会有两个候选父（多候选不挂父，§3.1）。
  for (const row of platform.db.listTasks({
    status: ['queued', 'running'],
    executionConversationId: helperDm,
    limit: 1000,
  })) {
    platform.db.upsertTask({ ...row, status: 'completed', completedAt: Date.now() });
  }
  // 两行都要被 `executionConversationId = helperDm` 这条回退查询命中：`older` 走「执行会话就是 DM」那一支
  // （`session_conversation_id` 为空），`newer` 走工单会话那一支。这样派生 depth 是 1 与 2（下一层才有唯一父）。
  const older = boardRow({ createdAt: Date.now() - 5000, conversationId: helperDm });
  const newer = chainedRow(2, { conversationId: helperDm });
  platform.db.upsertTask(older);
  platform.db.upsertTask(newer);

  // No `markTaskDriver`: this is the restart / fallback path.
  assert.equal(platform.dispatchDepth(helperDm), 3, 'newest running task is depth 2, so the child is 3');

  const result = await assign(helperDm, boss.id);
  // 守卫用的是 `dispatchDepth()`（= 3），看板上的 depth 却是 1：这一层在同一个会话里有两个候选父
  // （`older` 与 `newer` 都被 `EXECUTION_CONVERSATION_SQL` 命中），写路径按 §3.1「多候选不挂父」处理。
  // 旧实现把 dispatch 时算出的 depth 落列，两个数才会一致；现在 depth 是派生值，两者语义本就不一样。
  assert.equal(result.task?.depth, 1, result.message);
  await settle(result.task?.id);
});

test('a finished chain no longer counts as the driver', async () => {
  for (const row of platform.db.listTasks({ status: ['queued', 'running'], limit: 1000 })) {
    platform.db.upsertTask({ ...row, status: 'completed', completedAt: Date.now() });
  }
  assert.equal(platform.dispatchDepth(helperDm), 1, 'terminal tasks do not set the depth');
  assert.equal(platform.dispatchDepth('nobody'), 1, 'an unknown conversation is depth 1');
});

test('only the task that registered may clear the driver', () => {
  platform.markTaskDriver('conv-guard', 'task-a');
  platform.clearTaskDriver('conv-guard', 'task-b');
  assert.equal(platform.dispatchDepth('conv-guard'), 1, 'task-b cleared nothing (no row for task-a either)');

  // 这一步会登记一行 driver（有副作用），不能因为返回值没人用就删掉整句。
  chainedRow(2, { id: 'guard-a', conversationId: 'conv-guard' });
  platform.clearTaskDriver('conv-guard', 'task-b');
  assert.equal(platform.dispatchDepth('conv-guard'), 3, 'a foreign clear is ignored');
  platform.clearTaskDriver('conv-guard', 'task-a');
  assert.equal(platform.dispatchDepth('conv-guard'), 3, 'clearing falls back to the running row');
});

test('a hand-off beyond runtime.maxDepth is refused and creates no task', async () => {
  const parent = boardRow({ depth: 1, status: 'running' });
  platform.db.upsertTask(parent);
  platform.markTaskDriver(helperDm, parent.id);

  const before = countRows();
  writeGlobalSettings({ 'runtime.maxDepth': 1 });
  try {
    const result = await assign(helperDm, boss.id);
    assert.equal(result.ok, false, 'depth 2 over a limit of 1 must be refused');
    assert.match(result.message, /协作链深度已达上限 1/);
    assert.match(result.message, /当前 depth 2/);
    assert.equal(result.task, undefined, 'a refused hand-off has no task');
    assert.equal(countRows(), before, 'no board row is written for a refused hand-off');
  } finally {
    writeGlobalSettings({ 'runtime.maxDepth': 3 });
    platform.clearTaskDriver(helperDm, parent.id);
  }
});

test('a registration pointing at a finished task does not raise the depth', () => {
  // A leaked registration from a task that timed out / threw: the row is history, so it must not count (D36).
  const stale = chainedRow(3, { status: 'timeout', conversationId: 'conv-stale' });
  platform.markTaskDriver('conv-stale', stale.id);

  assert.equal(platform.dispatchDepth('conv-stale'), 1, 'a timeout row that still holds a registration is ignored');

  // The same id, while the task is genuinely running, does count: the filter is about the status, not the map.
  platform.db.upsertTask({ ...stale, status: 'running' });
  assert.equal(platform.dispatchDepth('conv-stale'), 4, 'a live row still sets the depth');
  platform.db.upsertTask({ ...stale, status: 'failed' });
  assert.equal(platform.dispatchDepth('conv-stale'), 1, 'failed rows are history too');
  platform.db.upsertTask({ ...stale, status: 'cancelled' });
  assert.equal(platform.dispatchDepth('conv-stale'), 1, 'cancelled rows are history too');

  platform.clearTaskDriver('conv-stale', stale.id);
});

test('a run that times out clears its registration, so the dm can still dispatch', async () => {
  // A fresh conversation, so only the registration can move its depth — nothing else runs in it.
  const late = platform.store.createBot({ name: 'DepthLate' });
  platform.store.saveBot({ ...late, model: noModel });
  const lateDm = String((await platform.ensureDmThread(late.id)).id);

  const row = boardRow({ depth: 1, status: 'running', conversationId: 'conv-elsewhere' });
  platform.db.upsertTask(row);

  const commits: Array<{ checkpoint?: { status?: string; error?: string } }> = [];
  const { definition } = defineWorkTask({
    apply: () => ({ applied: true }),
    stampOpenColumns: () => undefined,
    createWorker: async () => ({ conversationId: lateDm }),
    abortWorker: async () => undefined,
    transcript: async () => [],
    session: {
      conversationBusy: async () => false,
      conversationById: async () => undefined,
    },
    driver: (conversationId: string, taskId: string, registered: boolean) => {
      if (registered) platform.markTaskDriver(conversationId, taskId);
      else platform.clearTaskDriver(conversationId, taskId);
    },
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
      fromBotId: boss.id,
      originConversationId: bossDm,
      executorBotId: late.id,
      timeoutMin: 1,
    },
    state: { phase: 'run', checkpoint: { phase: 'run', sessionConversationId: lateDm, startedAt: Date.now() } },
  };
  const runtime = {
    conversation: async () => ({
      // Never settles, so the timer below is what ends the wait — the early `return` inside the timeout branch.
      submit: async () => ({ wait: () => new Promise(() => undefined), abort: async () => 'aborted' }),
    }),
    setTimer: (callback: () => void) => {
      queueMicrotask(callback);
      return () => undefined;
    },
    commit: async (change: () => unknown) => {
      commits.push((await change()) as { checkpoint?: { status?: string; error?: string } });
    },
  };

  await definition.phases.run(task as never, runtime as never, BACKGROUND_CONTEXT);
  assert.equal(commits[0]?.checkpoint?.status, 'timeout', 'the timeout branch really ran');
  assert.equal(commits[0]?.checkpoint?.error, '任务执行超时');

  assert.equal(platform.dispatchDepth(lateDm), 1, 'the registration is cleared on the timeout path too');
  const dispatched = await assign(lateDm, boss.id);
  assert.equal(dispatched.ok, true, `a dispatch after a timeout must still work: ${dispatched.message}`);
  assert.equal(dispatched.task?.depth, 1, 'and it starts a new chain at depth 1');
  await settle(dispatched.task?.id);
});

test('a run that times out leaves 任务执行超时 on the board (read back through the real projection)', async () => {
  // 这一条钉的是「超时之后**看板上读到的那句文案**」，不是 checkpoint 里的字符串（那是上一条用例的事）：
  // 用平台自己的 `app.work` 定义（真 `apply` 账本写 + 真交付）跑 run → report，然后按看板的读路径
  // （`platform.db.getTask` → `readAssignment` 投影）读回那一行。夹具把那一步 `open` 的结果摆好
  // （`status: 'running'` + 执行会话）：真 `open` 需要一个已经存在的 harness 任务 id，这里只走 run 之后的两相。
  const late = platform.store.createBot({ name: 'DepthBoard', model: noModel });
  platform.store.saveBot({ ...late, model: noModel });
  const lateDm = String((await platform.ensureDmThread(late.id)).id);
  const row = boardRow({
    id: 'depth-board-timeout',
    status: 'running',
    progress: '已派发，等待接单',
    fromBotId: boss.id,
    fromConversationId: bossDm,
    toBotId: late.id,
    conversationId: lateDm,
    taskConversationId: lateDm,
  });
  platform.db.upsertTask(row);

  const definition = (platform as unknown as { workTask: { definition: { phases: Record<string, (...args: never[]) => Promise<void>> } } })
    .workTask.definition;
  const commits: Array<{ checkpoint?: { phase?: string; status?: string; error?: string } }> = [];
  const aborted: string[] = [];
  const runtime = {
    taskId: 9_090,
    now: () => Date.now(),
    signal: new AbortController().signal,
    commit: async (change: (tx: unknown) => unknown) => {
      commits.push((await change({ submissionByRequest: async () => undefined })) as never);
    },
    sleepUntil: async () => undefined,
    setTimer: (callback: () => void) => {
      queueMicrotask(callback);
      return () => undefined;
    },
    conversation: async () => ({
      // 执行会话永不结算：结束这一轮的是墙钟（`setTimer` 立刻到点），也就是超时分支。
      submit: async () => ({
        wait: () => new Promise(() => undefined),
        abort: async () => {
          aborted.push(lateDm);
          return 'aborted';
        },
      }),
    }),
  };
  const input = {
    workId: row.id,
    kind: 'assignment' as const,
    title: row.title,
    spec: row.spec,
    fromBotId: boss.id,
    originConversationId: bossDm,
    executorBotId: late.id,
    timeoutMin: 1,
  };

  await definition.phases.run!(
    {
      input,
      state: {
        phase: 'run',
        checkpoint: {
          phase: 'run',
          sessionConversationId: lateDm,
          dmConversationId: lateDm,
          startedAt: Date.now() - 10 * 60_000,
        },
      },
    } as never,
    runtime as never,
    BACKGROUND_CONTEXT,
  );
  const report = commits.map((commit) => commit.checkpoint).filter((checkpoint) => checkpoint?.phase === 'report').at(-1);
  assert.equal(report?.status, 'timeout', 'run 的超时分支真的跑到了');
  assert.deepEqual(aborted, [lateDm], '超时那一轮中止了执行会话');

  await definition.phases.report!(
    { input, state: { phase: 'report', checkpoint: report } } as never,
    runtime as never,
    BACKGROUND_CONTEXT,
  );

  const board = platform.db.getTask(row.id)!;
  assert.equal(board.status, 'timeout');
  assert.equal(board.progress, '任务执行超时', '板面文案（行上的 progress，派单对话框读它）就是这句');
  assert.equal(board.error, '任务执行超时', '原因列也是这句');
  assert.equal(typeof board.completedAt, 'number');
});
