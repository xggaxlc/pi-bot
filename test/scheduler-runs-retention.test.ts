/**
 * G-46 / D157 — 定时任务运行记录的保留窗口：**真实运行与 `skipped` 分池**。
 *
 * 每次重叠插一行 `skipped`（`scheduler.ts` 的 `recordOverlapSkip`），而 D43 的修剪曾只按 `started_at DESC` 留最近
 * 50 条终态、**不看 status**（`db.ts` 的 `pruneScheduledTaskRuns`）：一个「每分钟触发、每次都撞上上一次还在跑」的长
 * 任务，跑过的真实结果会被自己的跳过记录挤光（实测 3 completed + 55 skipped → prune 后 0 completed / 50 skipped），
 * 用户看到的是「一直在跳过」，而不是「跑过，但历史被淘汰了」。
 *
 * 这里钉住四件事：
 *   1. 分池：真实池与 skipped 池各留 50 条，原始 bug 场景下 3 条 completed 一条不少；
 *   2. skipped 池按**槽位**（`scheduled_at`）排序，不是按「我们发现它的时刻」（`started_at`）；
 *   3. 幂等，且 `running` 行永不被修剪；
 *   4. 用户能看到的后果：`/api/schedules/:id/runs`（面板默认 30 条）在 skipped 很多时仍然返回真实运行。
 *
 * 这一层不需要真的跑模型：`work_items` 里的 `kind='routine_run'` 行（工单 D 起读写都走它，旧三表只留给回填与 CLI），
 * `upsertScheduledTaskRun` 写什么就存什么，修剪和接口都只看这些行。计划本身用 REST 建（`enabled: false`，
 * `next_run_at` 为 NULL），所以调度器永远不会碰它们。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import './helpers/hermetic-models.js';
import type { ScheduledRunStatus } from '../src/domain/types.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-prune-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-prune-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { SCHEDULE_RUNS_PER_TASK } = await import('../src/db.js');

const bot = platform.store.createBot({
  name: 'Pruner',
  model: { provider: 'pi-test', modelId: 'test-plain' } as never,
});

/** 一分钟一格，严格递增：裁剪顺序因此只由时间决定，不看 id 的字典序。 */
const TICK = 60_000;
const BASE = 1_700_000_000_000;

after(async () => {
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

/**
 * 建一个**不会自己跑**的定时任务：`enabled: false` → `next_run_at` 为 NULL → 调度器的每一轮都不看它。
 * 走 REST 是为了顺带覆盖面板用的那条建任务路径。
 */
async function newSchedule(title: string): Promise<string> {
  const res = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      botId: bot.id,
      title,
      prompt: '巡检一遍，回报结果',
      kind: 'cron',
      cronExpr: '* * * * *',
      timezone: 'Asia/Shanghai',
      enabled: false,
    }),
  });
  const body = await res.text();
  assert.equal(res.status, 200, body);
  return (JSON.parse(body) as { id: string }).id;
}

interface SeedOptions {
  /** `started_at` 用这个值（不传则按全局递增的格子算）——用来把一批行压成同一个「发现时刻」。 */
  startedAt?: number;
  /** `scheduled_at`（被认领的槽位）用这个值（不传则等于 `started_at`）。 */
  scheduledAt?: number;
}

let fill = 0;

/** 直接写行：`skipped` 与真实运行在库里是同一张表，只是 status 不同。 */
function seedRuns(
  scheduleId: string,
  status: ScheduledRunStatus,
  count: number,
  options: SeedOptions = {},
): string[] {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    fill += 1;
    const startedAt = options.startedAt ?? BASE + fill * TICK;
    // 部分唯一索引是 `(schedule_id, scheduled_at) WHERE scheduled_at IS NOT NULL`，同一个槽位只能有一行。
    const scheduledAt = options.scheduledAt !== undefined ? options.scheduledAt - i * TICK : startedAt;
    const id = `sr-${scheduleId}-${String(fill).padStart(4, '0')}`;
    platform.db.upsertScheduledTaskRun({
      id,
      scheduleId,
      botId: bot.id,
      trigger: 'scheduled',
      status,
      workerConversationId: null,
      runtimeTaskId: null,
      startedAt,
      completedAt: status === 'running' ? null : startedAt,
      result: status === 'skipped' ? '' : `result ${id}`,
      error: '',
      notifiedAt: null,
      scheduledAt,
      skipReason: status === 'skipped' ? 'overlap' : null,
    });
    ids.push(id);
  }
  return ids;
}

const statusCounts = (scheduleId: string): Record<string, number> =>
  Object.fromEntries(
    (
      platform.db.db
        .prepare(
          "SELECT status, COUNT(*) AS n FROM work_items WHERE kind = 'routine_run' AND schedule_id = ? GROUP BY status",
        )
        .all(scheduleId) as { status: string; n: number }[]
    ).map((row) => [row.status, Number(row.n)]),
  );

const keptIds = (scheduleId: string): string[] =>
  (
    platform.db.db
      .prepare("SELECT id FROM work_items WHERE kind = 'routine_run' AND schedule_id = ? ORDER BY id")
      .all(scheduleId) as { id: string }[]
  ).map((row) => row.id);

const totalRows = (): number =>
  Number(
    (
      platform.db.db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE kind = 'routine_run'").get() as { n: number }
    ).n,
  );

const runsApi = async (scheduleId: string, limit: number) => {
  const res = await app.request(`/api/schedules/${scheduleId}/runs?limit=${limit}`);
  assert.equal(res.status, 200);
  return (await res.json()) as { id: string; status: ScheduledRunStatus }[];
};

test('原始 bug 场景：3 条 completed + 55 条 skipped → 3 条 completed 仍在，skipped 只剩 50 条', async () => {
  const scheduleId = await newSchedule('长任务：每次触发都撞上上一次还在跑');
  seedRuns(scheduleId, 'completed', 3);
  // 跳过行都比那 3 次运行**更新**——这正是它们在旧代码里把真实结果挤出窗口的原因。
  seedRuns(scheduleId, 'skipped', 55);

  const before = totalRows();
  const removed = platform.db.pruneScheduledTaskRuns();

  assert.deepEqual(
    statusCounts(scheduleId),
    { completed: 3, skipped: SCHEDULE_RUNS_PER_TASK },
    '真实结果一条不少，skipped 自己留 50 条',
  );
  assert.equal(removed, 5, '只淘汰 skipped 池溢出那 5 条');
  assert.equal(totalRows(), before - 5);
});

test('真实池自己的窗口照旧：60 条 completed、没有 skipped → 只剩 50 条', async () => {
  const scheduleId = await newSchedule('每小时的巡检');
  seedRuns(scheduleId, 'completed', 60);

  assert.equal(platform.db.pruneScheduledTaskRuns(), 10);
  assert.deepEqual(statusCounts(scheduleId), { completed: SCHEDULE_RUNS_PER_TASK });
});

test('skipped 池自己的窗口：200 条 skipped、没有真实运行 → 只剩 50 条，且再跑一次 0 变更', async () => {
  const scheduleId = await newSchedule('一直在跳过');
  seedRuns(scheduleId, 'skipped', 200);

  assert.equal(platform.db.pruneScheduledTaskRuns(), 150);
  assert.deepEqual(statusCounts(scheduleId), { skipped: SCHEDULE_RUNS_PER_TASK });

  const settled = totalRows();
  assert.equal(platform.db.pruneScheduledTaskRuns(), 0, '幂等：第二次修剪没有可删的行');
  assert.equal(totalRows(), settled);
});

test('skipped 池按槽位排序：同一个「发现时刻」的 60 条，留下的是槽位最新的 50 条', async () => {
  const scheduleId = await newSchedule('停机后一轮补记的跳过');
  // 一次重启：`started_at`（发现时刻）全都一样，只有 `scheduled_at`（被跳过的槽位）不同。
  const discoveredAt = BASE + 9_000 * TICK;
  const ids = seedRuns(scheduleId, 'skipped', 60, { startedAt: discoveredAt, scheduledAt: discoveredAt });

  assert.equal(platform.db.pruneScheduledTaskRuns(), 10);
  // 槽位按 i 递减：i = 0 最新，i = 59 最老。留下的应该是槽位最新的 50 条（i = 0..49）。
  assert.deepEqual(keptIds(scheduleId), ids.slice(0, SCHEDULE_RUNS_PER_TASK).sort());
});

test('`running` 行永不被修剪，也不算进任何一个池', async () => {
  const scheduleId = await newSchedule('手动触发中');
  const [runningId] = seedRuns(scheduleId, 'running', 1);
  seedRuns(scheduleId, 'completed', 60);

  assert.equal(platform.db.pruneScheduledTaskRuns(), 10);
  assert.deepEqual(statusCounts(scheduleId), { completed: SCHEDULE_RUNS_PER_TASK, running: 1 });
  assert.ok(keptIds(scheduleId).includes(runningId!), '在跑的那一行必须还在');
});

test('面板能看到的后果：skipped 很多时 /api/schedules/:id/runs 仍返回真实运行', async () => {
  const scheduleId = await newSchedule('长任务：历史里也要看得见真实结果');
  seedRuns(scheduleId, 'completed', 3);
  seedRuns(scheduleId, 'skipped', 55);
  platform.db.pruneScheduledTaskRuns();

  // 面板（ScheduleRunsDialog）就是用 30 条来问的：窗口不能被 skipped 占满。
  const runs = await runsApi(scheduleId, 30);
  const completed = runs.filter((run) => run.status === 'completed');

  assert.equal(completed.length, 3, '3 次真实运行都要出现在默认窗口里');
  assert.ok(runs.length <= 30, '接口仍然只返回一个窗口');
  assert.ok(
    runs.filter((run) => run.status === 'skipped').length <= 15,
    '跳过行最多占窗口的一半，剩下的留给真实运行',
  );
});
