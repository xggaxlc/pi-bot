import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// In-process server + throwaway data dir; no listener, no network (same harness as `topics.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-assign-reconcile-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { botHome, ensureDir } = await import('../src/config.js');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const boss = platform.store.createBot({ name: 'Boss' });
// The row's executor has to exist: reconciliation now treats a row whose executor is missing as unfinishable (D119),
// which has its own test below.
const executor = platform.store.createBot({ name: 'Executor' });

const boardRow = (overrides: Partial<Parameters<typeof platform.db.upsertTask>[0]> = {}) => ({
  id: `t${Math.random().toString(36).slice(2, 10)}`,
  title: 'reconcile fixture',
  spec: 'spec',
  priority: 'normal' as const,
  status: 'running' as const,
  fromBotId: boss.id,
  fromConversationId: '1',
  toBotId: executor.id,
  conversationId: null,
  runtimeTaskId: '424242',
  depth: 1,
  progress: '执行中',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  ...overrides,
});

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('a board row whose harness task is gone is marked failed', async () => {
  const row = boardRow({ id: 'tstale1', runtimeTaskId: '999999999' });
  platform.db.upsertTask(row);

  const result = await platform.reconcileBoardTasks();
  const after = platform.db.getTask(row.id)!;
  assert.equal(after.status, 'failed', 'a row without a live harness task must not stay running');
  assert.ok(after.error.length > 0, 'the failure carries a reason');
  assert.match(after.error, /运行时侧已不存在/);
  assert.ok(after.completedAt && after.completedAt > 0, 'completedAt is stamped');
  assert.ok(result.failed >= 1);
});

test('a genuinely running task is left alone', async () => {
  // The harness inspection is the only external input, so it is stubbed: a live task with id 777.
  const harness = platform.harnessInstance;
  const original = harness.inspect;
  (harness as unknown as { inspect: unknown }).inspect = async () => ({
    scheduling: 'running',
    tasks: [{ record: { id: 777 }, state: { kind: 'running' } }],
    submissions: [],
  });
  try {
    const row = boardRow({ id: 'tlive1', runtimeTaskId: '777' });
    platform.db.upsertTask(row);

    const result = await platform.reconcileBoardTasks();
    const after = platform.db.getTask(row.id)!;
    assert.equal(after.status, 'running', 'a live task must not be reconciled away');
    assert.equal(after.error, '');
    assert.equal(result.failed, 0, 'nothing else was running at this point');
  } finally {
    (harness as unknown as { inspect: unknown }).inspect = original;
  }
});

test('a row whose executor no longer exists is failed even when its runtime task is alive', async () => {
  // The live-task check cannot see this one: the harness task is still alive — parked, waiting for a bot that was
  // deleted. Nothing will ever finish it, and a restart must repair it (D119).
  const harness = platform.harnessInstance;
  const original = harness.inspect;
  (harness as unknown as { inspect: unknown }).inspect = async () => ({
    scheduling: 'running',
    tasks: [{ record: { id: 888 }, state: { kind: 'running' } }],
    submissions: [],
  });
  try {
    // P1-3：这一行带着一个可续跑的原因（`failed→running` 之后的旧值），但执行方没了就再也跑不动，
    // 不能把它原样带回去——那会让卡片挂一个点不动的「重试」。
    const row = boardRow({
      id: 'torphan1',
      runtimeTaskId: '888',
      toBotId: 'ghost-executor',
      failureReason: 'provider_error',
    });
    platform.db.upsertTask(row);

    const result = await platform.reconcileBoardTasks();
    const after = platform.db.getTask(row.id)!;
    assert.equal(after.status, 'failed', 'an executor that does not exist can never settle the row');
    assert.match(after.progress, /执行方已删除/);
    assert.match(after.error, /执行方 Bot 已不存在/);
    assert.equal(after.failureReason, '', 'P1-3：执行方没了，旧的 provider_error 必须清掉（否则重试按钮永远在）');
    assert.ok(result.failed >= 1);
  } finally {
    (harness as unknown as { inspect: unknown }).inspect = original;
  }
});

/**
 * P1-3（PR #543 评审）：启动对账的「任务定义过期 / 运行时侧不存在」分支也得清 `failure_reason`。
 *
 * 这一行的 `failure_reason` 是 `provider_error`，但运行时任务**在**（只是过期了），所以它不会走「可续跑原因 +
 * resume 任务没了」那条**保原因**的分支——那条的路由是能给下一次重试接着跑的，这里不是。
 */
test('P1-3：启动对账把过期任务落 failed 时清掉旧的 failure_reason', async () => {
  const harness = platform.harnessInstance;
  const originalInspect = harness.inspect.bind(harness);
  const originalAbort = harness.abortTask.bind(harness);
  (harness as unknown as { inspect: unknown }).inspect = async () => ({
    scheduling: 'running',
    tasks: [
      // 在但是过期：v1 的 assignment（`staleAssignment` 的判据），不会被当成「resume 任务没了」。
      { record: { id: 991, kind: 'app.assignment', version: 1 }, state: { kind: 'sleeping', until: Date.now() + 60_000 } },
    ],
    submissions: [],
  });
  (harness as unknown as { abortTask: unknown }).abortTask = async () => undefined;
  try {
    const row = boardRow({
      id: 'tstale-provider1',
      runtimeTaskId: '991',
      failureReason: 'provider_error',
      error: '模型服务出错：quota',
    });
    platform.db.upsertTask(row);

    await platform.reconcileBoardTasks();
    const after = platform.db.getTask(row.id)!;
    assert.equal(after.status, 'failed');
    assert.match(after.error, /任务定义已升级/);
    assert.equal(after.failureReason, '', 'P1-3：过期不是「可以接着跑」，原因清空');
  } finally {
    (harness as unknown as { inspect: unknown }).inspect = originalInspect;
    (harness as unknown as { abortTask: unknown }).abortTask = originalAbort;
  }
});

/**
 * P1-3：`settleTasksOfDeletedBotRuns`（删 Bot 前的结算）同理。
 *
 * 行是 `running` + 一个可续跑原因（正是「用户点了重试、新的一轮刚起来」的形状）；执行方被删后这一行永远跑不动，
 * 原因必须清掉，否则卡片上那个「重试」是个死按钮。
 */
test('P1-3：执行方 Bot 被删时结算的行也清掉 failure_reason', async () => {
  const doomed = platform.store.createBot({ name: 'DoomedExec' });
  const row = boardRow({
    id: 'tdeleted-provider1',
    toBotId: doomed.id,
    status: 'running',
    runtimeTaskId: '',
    failureReason: 'provider_error',
  });
  platform.db.upsertTask(row);

  const settled = await platform.work.settleTasksOfDeletedBot({ botId: doomed.id, botName: 'DoomedExec' });
  assert.ok(settled.settled >= 1);
  const after = platform.db.getTask(row.id)!;
  assert.equal(after.status, 'failed');
  assert.match(after.progress, /执行方已删除/);
  assert.equal(after.failureReason, '', 'P1-3：执行方被删，旧原因不留（否则「重试」永远亮着）');
});

test('a row without a runtime task id is skipped (dispatch window)', async () => {
  const row = boardRow({ id: 'tmid1', status: 'queued', runtimeTaskId: '', conversationId: '42' });
  platform.db.upsertTask(row);

  const result = await platform.reconcileBoardTasks();
  const after = platform.db.getTask(row.id)!;
  assert.equal(after.status, 'queued', 'cannot judge a row that has not been dispatched yet');
  assert.ok(result.skipped >= 1);
});

test('a sleeping v1 assignment is failed even though the harness has not blocked it yet', async () => {
  const harness = platform.harnessInstance;
  const originalInspect = harness.inspect.bind(harness);
  const originalAbort = harness.abortTask.bind(harness);
  const aborted: string[] = [];
  const keep = platform.db
    .listTasks({ status: ['queued', 'running'], limit: 500 })
    .filter((row) => row.runtimeTaskId)
    .map((row) => ({
      record: { id: Number(row.runtimeTaskId), kind: 'app.assignment', version: 2 },
      state: { kind: 'running' as const },
    }));
  (harness as unknown as { inspect: unknown }).inspect = async () => ({
    scheduling: 'running',
    tasks: [
      ...keep,
      { record: { id: 555, kind: 'app.assignment', version: 1 }, state: { kind: 'sleeping', until: Date.now() + 60_000 } },
    ],
    submissions: [],
  });
  (harness as unknown as { abortTask: unknown }).abortTask = async (id: number) => {
    aborted.push(String(id));
  };
  try {
    const row = boardRow({ id: 'tv1sleep', runtimeTaskId: '555' });
    platform.db.upsertTask(row);
    const result = await platform.reconcileBoardTasks();
    const after = platform.db.getTask(row.id)!;
    assert.equal(after.status, 'failed');
    assert.match(after.error, /任务定义已升级，旧的挂起状态无法继续/);
    assert.ok(aborted.includes('555'), 'the sleeping v1 harness task is aborted so it cannot wake later');
    assert.ok(result.failed >= 1);
  } finally {
    (harness as unknown as { inspect: unknown }).inspect = originalInspect;
    (harness as unknown as { abortTask: unknown }).abortTask = originalAbort;
  }
});

test('a sleeping v2 assignment is left running', async () => {
  const harness = platform.harnessInstance;
  const originalInspect = harness.inspect.bind(harness);
  const keep = platform.db
    .listTasks({ status: ['queued', 'running'], limit: 500 })
    .filter((row) => row.runtimeTaskId && row.runtimeTaskId !== '556')
    .map((row) => ({
      record: { id: Number(row.runtimeTaskId), kind: 'app.assignment', version: 2 },
      state: { kind: 'running' as const },
    }));
  (harness as unknown as { inspect: unknown }).inspect = async () => ({
    scheduling: 'running',
    tasks: [
      ...keep,
      { record: { id: 556, kind: 'app.assignment', version: 2 }, state: { kind: 'sleeping', until: Date.now() + 60_000 } },
    ],
    submissions: [],
  });
  try {
    const row = boardRow({ id: 'tv2sleep', runtimeTaskId: '556' });
    platform.db.upsertTask(row);
    await platform.reconcileBoardTasks();
    const after = platform.db.getTask(row.id)!;
    assert.equal(after.status, 'running', 'drain parks a live work order as sleeping; that is not a v1 migration');
    assert.equal(after.error, '');
  } finally {
    (harness as unknown as { inspect: unknown }).inspect = originalInspect;
    platform.db.upsertTask({ ...platform.db.getTask('tv2sleep')!, status: 'cancelled', updatedAt: Date.now(), completedAt: Date.now() });
  }
});

test('an open-phase throw writes failed to the board instead of leaving it running', async () => {
  const broken = platform.store.createBot({ name: 'Broken' });
  // Let the bot exist (bot.yaml intact) but make its working directory unusable: `ensureDmThread` →
  // `resolveCwd` → `ensureDir(botHome)` throws ENOTDIR during the `open` phase.
  const home = botHome(broken.id);
  ensureDir(path.dirname(home));
  fs.rmSync(home, { recursive: true, force: true });
  fs.writeFileSync(home, 'not a directory');

  const res = await app.request('/api/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fromBotId: boss.id, toBotId: broken.id, title: 'open 阶段失败', spec: '不会真的执行。' }),
  });
  const body = (await res.json()) as { ok: boolean; task?: { id: string } };
  assert.equal(res.status, 200);
  const taskId = body.task!.id;

  // G4b-wire 之后派发返回时行还是 `queued`（`queued→running` 是 `open` 里 `apply` 的活，不是同步 upsert），
  // 所以这里等到终态而不是「等它离开 running」。
  let board = platform.db.getTask(taskId)!;
  for (let attempt = 0; attempt < 60 && board.status !== 'failed'; attempt += 1) {
    await sleep(100);
    board = platform.db.getTask(taskId)!;
  }

  assert.equal(board.status, 'failed', 'the board must not be left at running when open throws');
  assert.ok(board.error.length > 0, 'the original error is kept');
  assert.match(board.progress, /open 阶段/);
  assert.ok(board.completedAt && board.completedAt > 0);
});

/**
 * D262（规格 §6.6）：续跑中的 `provider_error` 行，重试那一轮在运行时侧已经不见了。
 *
 * 判定必须回 `failed` 并且**保住原因与原文**：`turn_limit` 的文案（「已达工具轮次上限」）会把供应商原句洗掉，
 * 而且卡片会从一个「重试」变成一个「继续交代」。这个分支也**不 abort 工单会话**：会话里的上下文正是下一次
 * 重试要用的。
 */
test('a continued provider_error row whose resume task is gone goes back to failed with the provider copy', async () => {
  const harness = platform.harnessInstance;
  const originalInspect = harness.inspect;
  const originalAbort = harness.abortTask;
  const aborted: string[] = [];
  (harness as unknown as { inspect: unknown }).inspect = async () => ({
    scheduling: 'running',
    tasks: [],
    submissions: [],
  });
  (harness as unknown as { abortTask: unknown }).abortTask = async (id: number) => {
    aborted.push(String(id));
  };
  try {
    const row = boardRow({
      id: 'tproviderlost1',
      status: 'running',
      runtimeTaskId: '999999999',
      failureReason: 'provider_error',
      resumeRound: 1,
      progress: '重试中（第 1 轮）',
      error: '模型服务出错：quota',
      taskConversationId: '4242',
    });
    platform.db.upsertTask(row);

    await platform.reconcileBoardTasks();

    const after = platform.db.getTask(row.id)!;
    assert.equal(after.status, 'failed');
    assert.equal(after.failureReason, 'provider_error', 'the retry affordance must survive');
    assert.equal(after.progress, '模型服务出错');
    assert.match(after.error, /quota/, 'the provider text is not overwritten by the turn-limit copy');
    assert.equal(after.resumeRound, 1, 'the round is not rolled back: the next click uses round 2');
    // harness 只能记录 harness 任务那一侧的 abort。这个分支既没有 `tryAbortTask`，也没有
    // `conversation.abort`（「会话没被 abort」由评审钉住：分支里没有任何 abort 调用）；这里钉住两件能观测的：
    // 那个 runtime 任务没被 abort，以及工单会话仍然挂在这一行上。
    assert.equal(aborted.includes('999999999'), false, 'the retry branch never aborts the resume task');
    assert.equal(after.taskConversationId, '4242', 'the work-order session stays attached for the next retry');
  } finally {
    (harness as unknown as { inspect: unknown }).inspect = originalInspect;
    (harness as unknown as { abortTask: unknown }).abortTask = originalAbort;
  }
});
