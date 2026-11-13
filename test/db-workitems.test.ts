/**
 * C1-f2 工单 D：`BotDb` 的看板读写全部落在 `work_items` 上（N8 经 `BotDb` 再验一遍）。
 *
 * 方案 `docs/archive/refactor/c1f2-plan.md` §4 / §7 D。工单 C 的 `work-items-mutate.test.ts` 验的是「语句对不对」，
 * 这里验的是「`BotDb` 那层编排有没有把语句接错、有没有还在写旧三表」——尤其是**不双写**：
 * 旧三表那三行是手工铺的，任何一个 `upsert*` 之后它们的行数与内容都必须一字不动。
 *
 * 每个用例一个 `mkdtemp` 下的一次性 `bot.db`；`PI_BOT_DATA` 指向它，**不打开生产库**。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | `upsertTask` / `upsertSubagent` / `upsertScheduledTaskRun` 各一次 | 旧三表行数不变；`work_items` 对应 kind +1 |
 * | 2 | 同一个 id 再 upsert | 行数还是 1，是 UPDATE（`updated_at` 与状态都变），不是 DO NOTHING |
 * | 3 | 读 | `getTask` / `listTasks` / `scheduledRunByWorkerConversation` 读得到刚写的行 |
 * | 4 | 同一 `(schedule_id, scheduled_at)` 第二次 | `upsertScheduledTaskRun` 抛错；`claimScheduledRunSlot` 抢不到 |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// 一次性数据目录：`src/config.ts` 若被间接读到也只会读这里。
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-db-workitems-'));
process.env.PI_BOT_DATA = data;

const { BotDb } = await import('../src/db.js');
const { openLegacyBotDb, seedLegacyBoardTables } = await import('./helpers/legacy-bot-db.js');
const { createEmptyLedger } = await import('./helpers/workitems-ledger.js');

const T0 = 1_700_000_000_000;
const file = path.join(fs.mkdtempSync(path.join(data, 'case-')), 'bot.db');
const db = openLegacyBotDb(file);
// 直接开 `BotDb` 的夹具没有启动路径：补一份与 `bootWorkItems()` 空库首启一致的账本（老布局 → phase=backfilled）。
createEmptyLedger(db.db);

const count = (table: string): number =>
  Number((db.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
const workCount = (kind: string): number =>
  Number((db.db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE kind = ?").get(kind) as { n: number }).n);
/** 旧三表的 `id` 清单：比行数更严——换了行也算变了。 */
const legacyIds = (): Record<string, string[]> => ({
  tasks: (db.db.prepare('SELECT id FROM tasks ORDER BY id').all() as { id: string }[]).map((row) => row.id),
  subagent_runs: (db.db.prepare('SELECT id FROM subagent_runs ORDER BY id').all() as { id: string }[]).map(
    (row) => row.id,
  ),
  scheduled_task_runs: (
    db.db.prepare('SELECT id FROM scheduled_task_runs ORDER BY id').all() as { id: string }[]
  ).map((row) => row.id),
});

// 旧三表还在（`phase=backfilled`），各铺一行：切换之后看板不能再动它们。
db.db
  .prepare(
    `INSERT INTO tasks (id, title, spec, priority, status, from_bot_id, from_conversation_id, to_bot_id,
                        created_at, updated_at)
     VALUES ('legacy-task', '旧表里的工单', 'spec', 'normal', 'completed', 'b-from', 'c-from', 'b-to', ?, ?)`,
  )
  .run(T0, T0);
db.db
  .prepare(
    `INSERT INTO subagent_runs (id, bot_id, parent_conversation_id, title, spec, status, created_at, updated_at)
     VALUES ('legacy-sub', '旧表里的分身', 'b-to', 'c-parent', 'spec', 'completed', ?, ?)`,
  )
  .run(T0, T0);
db.db
  .prepare(
    `INSERT INTO scheduled_task_runs (id, schedule_id, bot_id, trigger, status, started_at)
     VALUES ('legacy-run', 'sched:legacy', 'b-to', 'scheduled', 'completed', ?)`,
  )
  .run(T0);
const before = legacyIds();
const legacyBefore = {
  tasks: count('tasks'),
  subagent_runs: count('subagent_runs'),
  scheduled_task_runs: count('scheduled_task_runs'),
};

const task = {
  id: 'd1',
  title: '接线之后的工单',
  spec: 'spec',
  priority: 'normal' as const,
  status: 'running' as const,
  fromBotId: 'b-from',
  fromConversationId: 'c-from',
  toBotId: 'b-to',
  conversationId: 'dm-to',
  runtimeTaskId: '11',
  depth: 1,
  progress: '',
  result: '',
  error: '',
  createdAt: T0,
  updatedAt: T0,
  completedAt: null,
};
const subagent = {
  id: 'd2',
  botId: 'b-to',
  parentConversationId: 'dm-to',
  subagentConversationId: 'sa-1',
  runtimeTaskId: '12',
  title: '接线之后的分身',
  spec: 'spec',
  status: 'running' as const,
  progress: '',
  result: '',
  error: '',
  createdAt: T0,
  updatedAt: T0,
  completedAt: null,
};
const run = {
  id: 'd3',
  scheduleId: 'sched:d',
  botId: 'b-to',
  trigger: 'scheduled' as const,
  status: 'completed' as const,
  workerConversationId: 'sched:7',
  runtimeTaskId: '13',
  startedAt: T0,
  completedAt: T0 + 1000,
  result: '',
  error: '',
  notifiedAt: null,
};
const schedule = {
  id: 'sched:d',
  botId: 'b-to',
  title: '接线之后的计划',
  prompt: 'prompt',
  kind: 'every' as const,
  cronExpr: '',
  everyMs: 60_000,
  atMs: null,
  timezone: 'Asia/Shanghai',
  enabled: true,
  deleteAfterRun: false,
  runningRunId: null,
  runtimeTaskId: null,
  nextRunAt: T0 + 60_000,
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

test.before(() => {
  db.upsertScheduledTask(schedule);
  db.upsertTask(task);
  db.upsertSubagent(subagent);
  db.upsertScheduledTaskRun(run);
});

test.after(() => db.close());

test('N8 经 BotDb：三种 upsert 只写 work_items，旧三表一行没动', () => {
  assert.deepEqual(
    { tasks: count('tasks'), subagent_runs: count('subagent_runs'), scheduled_task_runs: count('scheduled_task_runs') },
    legacyBefore,
    'row counts of the legacy tables are unchanged',
  );
  assert.deepEqual(legacyIds(), before, 'and so are the ids in them (no rewrite, no delete)');
  assert.equal(workCount('assignment'), 1);
  assert.equal(workCount('subagent'), 1);
  assert.equal(workCount('routine_run'), 1);
});

test('N8 经 BotDb：同 id 再 upsert 是 UPDATE（行数不变、字段真的改了）', () => {
  db.upsertTask({ ...task, status: 'completed', progress: '做完了', updatedAt: T0 + 5_000, completedAt: T0 + 5_000 });
  assert.equal(workCount('assignment'), 1, 'no second row for the same id');
  const after = db.getTask('d1');
  assert.equal(after?.status, 'completed');
  assert.equal(after?.progress, '做完了');
  assert.equal(after?.updatedAt, T0 + 5_000);
  assert.deepEqual(legacyIds().tasks.length, 1, 'the legacy board still has exactly its own row');

  // 分身那条也一样（`continue_of` / `round` 是「永不覆盖」列，这里只钉状态类的更新）。
  db.upsertSubagent({ ...subagent, status: 'completed', result: 'ok', updatedAt: T0 + 5_000, completedAt: T0 + 5_000 });
  assert.equal(workCount('subagent'), 1);
  assert.equal(db.listSubagents({ botId: 'b-to' })[0]?.status, 'completed');
});

test('读也走 work_items：按会话/按 worker 会话都找得到刚写的行', () => {
  assert.equal(db.getTask('d1')?.title, '接线之后的工单');
  assert.equal(db.getTask('legacy-task'), undefined, '旧表里的行不在看板上（它们只能通过回填进来）');
  assert.deepEqual(
    db.listTasks({ limit: 10 }).map((row) => row.id),
    ['d1'],
  );
  assert.equal(db.taskByConversation('dm-to')?.id, 'd1');
  assert.equal(db.countInFlightWork('b-to').total, 0, 'd1 已经结算了');
  assert.equal(db.scheduledRunByWorkerConversation('sched:7')?.id, 'd3');
  assert.equal(db.listScheduledTaskRuns({ scheduleId: 'sched:d' })[0]?.id, 'd3');
  assert.ok(db.referencedConversationIds().has('sched:7'));
});

test('N9 经 BotDb：同一 (schedule_id, scheduled_at) 第二次插不进；claim 也抢不到', () => {
  // 另一行先占住槽位（`scheduledAt` 是槽位；手动触发写 NULL、不进唯一索引）。同一槽位再 upsert 另一个 id
  // 由写模块返回 false → `BotDb` 抛错（这里顺便钉住那个语义）。
  db.upsertScheduledTaskRun({
    ...run,
    id: 'd4',
    scheduledAt: T0 + 120_000,
    startedAt: T0 + 1,
    completedAt: null,
    status: 'running',
  });
  const claimed = db.claimScheduledRunSlot({
    // 认领时 `run.scheduledAt` 就是被认领的槽位（`next_run_at`），调度器两处传的是同一个值。
    run: { ...run, id: 'd5', scheduledAt: T0 + 120_000, startedAt: T0 + 2, completedAt: null },
    nextRunAt: T0 + 120_000,
    enabled: true,
    now: T0 + 2,
  });
  assert.equal(claimed.claimed, false, 'the slot is taken, so the claim loses');
  assert.equal(workCount('routine_run'), 2, 'the losing claim wrote nothing');

  // 同一个槽位再用另一个 id 手动 upsert：撞的是同一行槽位 → 抛错（不是静默成功）。
  assert.throws(
    () => db.upsertScheduledTaskRun({ ...run, id: 'd6', scheduledAt: T0 + 120_000, completedAt: null }),
    /槽位/,
    'a second id on the same slot throws instead of silently overwriting',
  );
  assert.equal(workCount('routine_run'), 2);
  assert.deepEqual(legacyIds(), before, 'still nothing written to the legacy tables');
});

test('槽位是日程 + 时刻，不同时刻互不影响', () => {
  // `claimScheduledRunSlot` 的第二参数是「被认领的 next_run_at」；T0+120_000 那个槽位刚才抢输了，
  // 换个时刻就能抢到——槽位不是「每个日程只许一行」。
  const claimed = db.claimScheduledRunSlot({
    run: { ...run, id: 'd7', scheduledAt: T0 + 180_000, startedAt: T0 + 3, completedAt: null, status: 'running' },
    nextRunAt: T0 + 180_000,
    enabled: true,
    now: T0 + 3,
  });
  assert.equal(claimed.claimed, true);
  assert.equal(claimed.run.id, 'd7');
  assert.equal(workCount('routine_run'), 3);
});
