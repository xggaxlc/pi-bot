/**
 * G4b-settle：`settleRoutine` 的幂等闸与调度账（方案 `docs/archive/refactor/c1g-g4b-plan.md` §2.3 / §3.1 A7–A10）。
 *
 * 每个用例一个 `mkdtemp` 下的一次性 `bot.db`（真 `BotDb` + 真 sqlite + 假时钟），不连模型、不等墙钟。
 * 「`apply` 已经把运行行写成终态」这一步由夹具直接 `upsertScheduledTaskRun` 模拟——settle 看到的终态就是
 * `apply` 留下的那一行，settle 自己只窄写 `apply` 不接受的 `turns` / `cost`。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | A8 | 计划触发：claim 已把 `next_run_at` 推到未来，再 settle 一次 `completed` | `next_run_at` 还是 claim 写下的值；`run_count` +1；坑清空 |
 * | A7 | 紧接着再 settle 一次 | `already`；`run_count` / `next_run_at` / `last_run_at` 与第一次之后相同 |
 * | A9 | settle 时运行行仍是 `running`（忘了 apply） | `retry`；计划行整行不动；不归档、不 `armTimer` |
 * | A10 | `countRun: false` 的取消 settle | 坑清空；`run_count` / `consecutive_failures` 不变；不重算 next |
 *
 * 另外两条是 §2.3 第 7 步 / §2.1 的直证：settle 不 `SET status`、`deleteAfterRun` 的 `deliver` 在删行之前读到。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// `src/config.ts` 在测试态下拒绝指向生产数据目录；本用例只用下面自己建的临时库。
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-routine-settle-'));
process.env.PI_BOT_DATA = data;

const { BotDb } = await import('../src/db.js');
const { settleRoutine } = await import('../src/runtime/routine-settle.js');
type RoutineSettleInput = import('../src/runtime/routine-settle.js').RoutineSettleInput;
type RoutineSettleResult = import('../src/runtime/routine-settle.js').RoutineSettleResult;
type ScheduledTask = import('../src/domain/types.js').ScheduledTask;
type ScheduledTaskRun = import('../src/domain/types.js').ScheduledTaskRun;
const { createEmptyLedger } = await import('./helpers/workitems-ledger.js');

const T0 = 1_700_000_000_000;
const SCHEDULE_ID = 'sched:settle';
const RUN_ID = 'sr_settle1';
/** `launchRun` 认领槽位时算出来的下一格：settle 的兜底重算不该把它再推一格。 */
const NEXT_SLOT = T0 + 60_000;

const opened: Array<InstanceType<typeof BotDb>> = [];
after(() => {
  for (const db of opened) db.close();
  fs.rmSync(data, { recursive: true, force: true });
});

const baseSchedule = {
  id: SCHEDULE_ID,
  botId: 'b-owner',
  title: '每个小时巡检一次',
  prompt: 'prompt',
  kind: 'every' as const,
  cronExpr: '',
  everyMs: 60_000,
  atMs: null,
  timezone: 'Asia/Shanghai',
  enabled: true,
  deleteAfterRun: false,
  deliver: 'card' as const,
  runningRunId: null,
  runtimeTaskId: null,
  nextRunAt: NEXT_SLOT,
  lastRunAt: null,
  lastStatus: null,
  lastResult: '',
  lastError: '',
  runCount: 0,
  consecutiveFailures: 0,
  createdBy: 'user' as const,
  createdAt: T0,
  updatedAt: T0,
};

const baseRun = {
  id: RUN_ID,
  scheduleId: SCHEDULE_ID,
  botId: 'b-owner',
  trigger: 'scheduled' as const,
  status: 'running' as const,
  workerConversationId: '4242',
  runtimeTaskId: '4242',
  startedAt: T0,
  completedAt: null as number | null,
  result: '',
  error: '',
  notifiedAt: null as number | null,
  scheduledAt: T0 as number | null,
};

/** 一个用例的库 + 记下 settle 的四个外部动作（归档 / 退订 / 唤醒 / 界面事件）。 */
function newCase(
  plan: Partial<ScheduledTask> = {},
  run: Partial<ScheduledTaskRun> | null = {},
): {
  db: InstanceType<typeof BotDb>;
  settle: (input: Partial<RoutineSettleInput> & { now?: number }) => Promise<RoutineSettleResult>;
  calls: {
    archived: string[];
    unsubscribed: string[];
    armTimer: number;
    published: Array<{ botId: string; scheduleId?: string; deletedId?: string }>;
  };
} {
  const file = path.join(fs.mkdtempSync(path.join(data, 'case-')), 'bot.db');
  const db = new BotDb(file);
  opened.push(db);
  createEmptyLedger(db.db, T0);
  db.upsertScheduledTask({ ...baseSchedule, ...plan });
  if (run) db.upsertScheduledTaskRun({ ...baseRun, ...run });

  const calls = {
    archived: [] as string[],
    unsubscribed: [] as string[],
    armTimer: 0,
    published: [] as Array<{ botId: string; scheduleId?: string; deletedId?: string }>,
  };
  const settle = async (input: Partial<RoutineSettleInput> & { now?: number }) => {
    const { now, ...rest } = input;
    return settleRoutine(
      {
        scheduleId: SCHEDULE_ID,
        runId: RUN_ID,
        trigger: 'scheduled',
        status: 'completed',
        result: '',
        error: '',
        ...rest,
      },
      {
        db,
        now: () => now ?? T0 + 1_000,
        publish: (botId, schedule, deletedId) => calls.published.push({ botId, scheduleId: schedule?.id, deletedId }),
        archiveThread: async (conversationId: string) => {
          calls.archived.push(conversationId);
        },
        unsubscribe: (conversationId: string) => {
          calls.unsubscribed.push(conversationId);
        },
        armTimer: () => {
          calls.armTimer += 1;
        },
      },
    );
  };
  return { db, settle, calls };
}

/** 「apply 已经收尾」：运行行到终态，`completed_at` 与结果都是 apply 写的。 */
function applyFinishedRun(db: InstanceType<typeof BotDb>, run: Partial<ScheduledTaskRun> = {}): void {
  const existing = db.getScheduledTaskRun(RUN_ID)!;
  db.upsertScheduledTaskRun({ ...existing, status: 'completed', completedAt: T0 + 1_000, result: '巡检 0 告警', ...run });
}

test('A8 + A7：settle 只在还握着本 run 时推一次账，第二次是 no-op', async () => {
  // claim 已经把 next_run_at 推到下一格、把坑写成本 run（`claimScheduledRunSlot`）。
  const c = newCase(
    { nextRunAt: NEXT_SLOT, runningRunId: RUN_ID, runtimeTaskId: '4242', runCount: 3, consecutiveFailures: 2 },
    {},
  );
  applyFinishedRun(c.db);

  const first = await c.settle({
    status: 'completed',
    result: '巡检 0 告警',
    turns: 7,
    cost: 0.25,
    workerConversationId: '4242',
  });
  assert.deepEqual(
    { already: first.already, retry: first.retry, deliver: first.deliver, deleted: first.deleted },
    { already: false, retry: false, deliver: 'card', deleted: false },
  );

  const afterFirst = c.db.getScheduledTask(SCHEDULE_ID)!;
  assert.equal(afterFirst.nextRunAt, NEXT_SLOT, 'claim 写下的下一格没被 settle 的兜底重算再推一格');
  assert.equal(afterFirst.runCount, 4, 'run_count 只 +1');
  assert.equal(afterFirst.consecutiveFailures, 0, 'completed 把连续失败清零');
  assert.equal(afterFirst.runningRunId, null, '坑让出去了');
  assert.equal(afterFirst.runtimeTaskId, null);
  assert.equal(afterFirst.lastStatus, 'completed');
  assert.equal(afterFirst.lastResult, '巡检 0 告警');
  assert.equal(afterFirst.enabled, true);

  const runRow = c.db.getScheduledTaskRun(RUN_ID)!;
  assert.deepEqual({ turns: runRow.turns, cost: runRow.cost }, { turns: 7, cost: 0.25 });
  assert.equal(runRow.status, 'completed', '状态是 apply 的，settle 只是读');

  assert.deepEqual(c.calls.archived, ['4242'], '归档一次');
  assert.deepEqual(c.calls.unsubscribed, ['4242']);
  assert.deepEqual(c.calls.published, [{ botId: 'b-owner', scheduleId: SCHEDULE_ID, deletedId: undefined }]);
  assert.equal(c.calls.armTimer, 1, 'armTimer 一次');

  // A7：进程死在通知之前 → report 重入再 settle。账一个数都不该再动。
  const second = await c.settle({ status: 'completed', result: '巡检 0 告警', turns: 7, cost: 0.25 });
  assert.equal(second.already, true);
  assert.equal(second.retry, false);
  const afterSecond = c.db.getScheduledTask(SCHEDULE_ID)!;
  assert.deepEqual(
    { runCount: afterSecond.runCount, nextRunAt: afterSecond.nextRunAt, lastRunAt: afterSecond.lastRunAt },
    { runCount: afterFirst.runCount, nextRunAt: afterFirst.nextRunAt, lastRunAt: afterFirst.lastRunAt },
    '重入不 +1、不再推 next、也不重写 last_run_at',
  );
  assert.equal(c.calls.armTimer, 2, '每次 settle 都重新武装一次（重入安全）');
});

test('A9：运行行仍是 running（忘了 apply）时计划行一个字段都不动，返回 retry', async () => {
  const c = newCase({ nextRunAt: NEXT_SLOT, runningRunId: RUN_ID, runtimeTaskId: '4242', runCount: 3 }, {});
  const before = c.db.getScheduledTask(SCHEDULE_ID)!;

  const result = await c.settle({ status: 'completed', result: '半句', turns: 3, workerConversationId: '4242' });
  assert.equal(result.retry, true, '不清坑、不 +1，把这一步交回调用方重试');
  assert.equal(result.already, false);

  assert.deepEqual(c.db.getScheduledTask(SCHEDULE_ID), before, '计划行整行不变');
  const runRow = c.db.getScheduledTaskRun(RUN_ID)!;
  assert.deepEqual(
    { status: runRow.status, turns: runRow.turns },
    { status: 'running', turns: undefined },
    '运行行也没被写（窄写也得先过 status = 目标态）',
  );
  assert.deepEqual(c.calls.archived, []);
  assert.equal(c.calls.armTimer, 0);
  assert.deepEqual(c.calls.published, []);
});

test('A10：countRun:false 的取消 settle 清坑但不 +1、不改 consecutive_failures、不重算 next', async () => {
  const c = newCase(
    { nextRunAt: NEXT_SLOT, runningRunId: RUN_ID, runtimeTaskId: '4242', runCount: 3, consecutiveFailures: 2 },
    { status: 'cancelled', completedAt: T0 + 500 },
  );

  const result = await c.settle({ status: 'cancelled', error: '定时任务已中止', countRun: false });
  assert.equal(result.already, false);
  assert.equal(result.retry, false);

  const sched = c.db.getScheduledTask(SCHEDULE_ID)!;
  assert.equal(sched.runningRunId, null, '坑要清（否则之后每一次到点都走重叠 skipped）');
  assert.equal(sched.runtimeTaskId, null);
  assert.equal(sched.runCount, 3, '取消不是「这一格跑完了」');
  assert.equal(sched.consecutiveFailures, 2);
  assert.equal(sched.nextRunAt, NEXT_SLOT, 'next 已在 claim 时推过，取消不再重算');
  assert.equal(sched.lastStatus, 'cancelled');
  assert.equal(sched.lastError, '定时任务已中止');
  assert.equal(c.calls.armTimer, 1);
});

test('settle 只窄写 turns / cost：不 SET status、不写 result / error / completed_at', async () => {
  // (a) 目标态与运行行一致：turns 写进去，别的列一动没动。
  const a = newCase({ runningRunId: RUN_ID, runCount: 1 }, { status: 'completed', completedAt: T0 + 2_000, result: 'apply 的正文' });
  await a.settle({ status: 'completed', result: 'settle 传进来的正文', error: '不该写进运行行', turns: 5 });
  const rowA = a.db.getScheduledTaskRun(RUN_ID)!;
  assert.deepEqual(
    { status: rowA.status, result: rowA.result, error: rowA.error, completedAt: rowA.completedAt, turns: rowA.turns },
    { status: 'completed', result: 'apply 的正文', error: '', completedAt: T0 + 2_000, turns: 5 },
    '运行行的终态列归 apply，settle 只补 turns',
  );

  // (b) 故意让两边不一致：窄写的 `WHERE status = 目标态` 不匹配，于是运行行整行不动 —— 如果 settle 里有
  // `SET status`，这一行会被改成 failed。
  const b = newCase({ runningRunId: RUN_ID, runCount: 1 }, { status: 'completed', completedAt: T0 + 2_000, result: 'apply 的正文' });
  await b.settle({ status: 'failed', error: '运行未完成', turns: 9 });
  const rowB = b.db.getScheduledTaskRun(RUN_ID)!;
  assert.deepEqual(
    { status: rowB.status, result: rowB.result, turns: rowB.turns },
    { status: 'completed', result: 'apply 的正文', turns: undefined },
    'settle 没有第二个写口',
  );
  assert.equal(b.db.getScheduledTask(SCHEDULE_ID)!.lastStatus, 'failed', '计划行的 last_* 才归 settle');
});

test('deleteAfterRun：deliver 在删行之前读到，运行行随计划一起删（现状）', async () => {
  const c = newCase(
    { kind: 'at', atMs: T0, everyMs: null, deleteAfterRun: true, runningRunId: RUN_ID, nextRunAt: null },
    { status: 'completed', completedAt: T0 + 1_000 },
  );

  const result = await c.settle({ status: 'completed', result: '一次性任务跑完了' });
  assert.equal(result.deleted, true);
  assert.equal(result.deliver, 'card', '删行之前从计划行读到投递方式（通知侧还得靠它）');
  assert.equal(c.db.getScheduledTask(SCHEDULE_ID), undefined);
  assert.equal(c.db.getScheduledTaskRun(RUN_ID), undefined, '现状：运行行一起删（本刀不改「留历史」）');
  assert.deepEqual(c.calls.published, [{ botId: 'b-owner', scheduleId: undefined, deletedId: SCHEDULE_ID }]);
  assert.equal(c.calls.armTimer, 1);

  // 行已经没了：重入是 already，不抛，也不再给 deliver。
  const replay = await c.settle({ status: 'completed', result: '一次性任务跑完了' });
  assert.deepEqual({ already: replay.already, deliver: replay.deliver, deleted: replay.deleted }, {
    already: true,
    deliver: null,
    deleted: false,
  });
});
