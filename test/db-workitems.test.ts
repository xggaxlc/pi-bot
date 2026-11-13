/**
 * `BotDb` 的看板读写全部落在 `work_items` 上。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-db-workitems-'));
process.env.PI_BOT_DATA = data;

const { BotDb } = await import('../src/db.js');
const { createEmptyLedger } = await import('./helpers/workitems-ledger.js');

const T0 = 1_700_000_000_000;
const file = path.join(fs.mkdtempSync(path.join(data, 'case-')), 'bot.db');
const db = new BotDb(file);
createEmptyLedger(db.db);

const workCount = (kind: string): number =>
  Number((db.db.prepare('SELECT COUNT(*) AS n FROM work_items WHERE kind = ?').get(kind) as { n: number }).n);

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

test('经 BotDb：三种 upsert 各自写入 work_items 对应 kind', () => {
  assert.equal(workCount('assignment'), 1);
  assert.equal(workCount('subagent'), 1);
  assert.equal(workCount('routine_run'), 1);
});

test('经 BotDb：同 id 再 upsert 是 UPDATE（行数不变、字段真的改了）', () => {
  db.upsertTask({ ...task, status: 'completed', progress: '做完了', updatedAt: T0 + 5_000, completedAt: T0 + 5_000 });
  assert.equal(workCount('assignment'), 1, 'no second row for the same id');
  const after = db.getTask('d1');
  assert.equal(after?.status, 'completed');
  assert.equal(after?.progress, '做完了');
  assert.equal(after?.updatedAt, T0 + 5_000);

  db.upsertSubagent({ ...subagent, status: 'completed', result: 'ok', updatedAt: T0 + 5_000, completedAt: T0 + 5_000 });
  assert.equal(workCount('subagent'), 1);
  assert.equal(db.listSubagents({ botId: 'b-to' })[0]?.status, 'completed');
});

test('读也走 work_items：按会话/按 worker 会话都找得到刚写的行', () => {
  assert.equal(db.getTask('d1')?.title, '接线之后的工单');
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
  db.upsertScheduledTaskRun({
    ...run,
    id: 'd4',
    scheduledAt: T0 + 120_000,
    startedAt: T0 + 1,
    completedAt: null,
    status: 'running',
  });
  const claimed = db.claimScheduledRunSlot({
    run: { ...run, id: 'd5', scheduledAt: T0 + 120_000, startedAt: T0 + 2, completedAt: null },
    nextRunAt: T0 + 120_000,
    enabled: true,
    now: T0 + 2,
  });
  assert.equal(claimed.claimed, false, 'the slot is taken, so the claim loses');
  assert.equal(workCount('routine_run'), 2, 'the losing claim wrote nothing');

  assert.throws(
    () => db.upsertScheduledTaskRun({ ...run, id: 'd6', scheduledAt: T0 + 120_000, completedAt: null }),
    /槽位/,
    'a second id on the same slot throws instead of silently overwriting',
  );
  assert.equal(workCount('routine_run'), 2);
});

test('槽位是日程 + 时刻，不同时刻互不影响', () => {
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
