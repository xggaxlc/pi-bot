/**
 * G-31：「看板说在跑、但已经没人能推进」的行必须看得见，不能静默占着并发名额。
 *
 * 三组断言：
 *   1. **判据**（`src/runtime/stale-work.ts`）：`running` 但运行时任务没了 / 定义接不了 / 该唤醒没人叫 → 报；
 *      `running` / `pending` / `waiting` / 未到期的 `sleeping` → **不报**（健康的长任务不能被冤枉）；
 *   2. **接线**：`WorkService.staleRunningWork()` 用真 `bot.db` + 假 harness 拼出报告；`/health` 与
 *      `GET /api/system/stale-work` 都看得见，扫描失败时是 `ok:false` + degraded / 500，不是 `total:0`；
 *   3. **日志**：出现与消失各一行，`grep "stale running row"` 能拿到 id / kind / reason。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-stale-running-'));
process.env.PI_BOT_DATA = ROOT;
process.env.PI_BOT_NO_SERVE = '1';

const { BotDb, STALE_RUNNING_LIST_LIMIT } = await import('../src/db.js');
import { createEmptyLedger } from './helpers/workitems-ledger.js';
const {
  CLEAR_ACTION_BY_KIND,
  STALE_RUNNING_MIN_AGE_MS,
  STALE_SLEEP_OVERDUE_MS,
  StaleWorkMonitor,
  classifyStaleRunning,
  describeStaleRunningItem,
  unprobedStaleWork,
} = await import('../src/runtime/stale-work.js');
const { WorkService } = await import('../src/runtime/work.js');
const { createHealthRouter } = await import('../src/health.js');
const { registerSystemStaleWork } = await import('../src/routes/system-stale.js');

after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;

interface RowSeed {
  id: string;
  title?: string;
  status?: string;
  runtimeTaskId?: string | null;
  /** 多久以前写的（毫秒）。 */
  ageMs?: number;
}

/** 一个形状真实的 `bot.db`：走真 store（真 SQL、真索引、真默认值）。 */
function makeStore(seed: { tasks?: RowSeed[]; subagents?: RowSeed[]; schedules?: RowSeed[]; bots?: string[] } = {}): {
  db: InstanceType<typeof BotDb>;
  dir: string;
} {
  const dir = fs.mkdtempSync(path.join(ROOT, 'data-'));
  const db = new BotDb(path.join(dir, 'bot.db'));
  // 工单 D 之后读写都在 `work_items` 上（旧三表只留给回填与 CLI），夹具自己补一份空账本。
  createEmptyLedger(db.db);
  const insertTask = db.db.prepare(
    `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, title, spec, status, runtime_task_id,
       created_at, updated_at)
     VALUES (?, 'assignment', 'b-from', 'b-to', ?, 'spec', ?, ?, ?, ?)`,
  );
  for (const task of seed.tasks ?? []) {
    const at = NOW - (task.ageMs ?? 10 * MINUTE);
    insertTask.run(task.id, task.title ?? task.id, task.status ?? 'running', task.runtimeTaskId ?? null, at, at);
  }
  const insertSubagent = db.db.prepare(
    `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, origin_conversation_id, title, spec, status,
       runtime_task_id, created_at, updated_at)
     VALUES (?, 'subagent', 'b-to', 'b-to', 'c-parent', ?, 'spec', ?, ?, ?, ?)`,
  );
  for (const run of seed.subagents ?? []) {
    const at = NOW - (run.ageMs ?? 10 * MINUTE);
    insertSubagent.run(run.id, run.title ?? run.id, run.status ?? 'running', run.runtimeTaskId ?? null, at, at);
  }
  const insertSchedule = db.db.prepare(
    `INSERT INTO scheduled_tasks (id, bot_id, title, prompt, schedule_kind, cron_expr, timezone, enabled,
       created_by, created_at, updated_at)
     VALUES (?, 'b-to', ?, 'p', 'cron', '* * * * *', 'UTC', 1, 'user', ?, ?)`,
  );
  const insertRun = db.db.prepare(
    `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, schedule_id, title, status, runtime_task_id,
       started_at, created_at, updated_at)
     VALUES (?, 'routine_run', 'b-to', 'b-to', ?, '', 'running', ?, ?, ?, ?)`,
  );
  for (const run of seed.schedules ?? []) {
    const at = NOW - (run.ageMs ?? 10 * MINUTE);
    insertSchedule.run(`sched-${run.id}`, run.title ?? run.id, at, at);
    insertRun.run(run.id, `sched-${run.id}`, run.runtimeTaskId ?? null, at, at, at);
  }
  return { db, dir };
}

/** 一张 `HarnessInspection` 的最小视图：真身只需要 id + state。 */
function live(id: number, state: Record<string, unknown>) {
  return { id: String(id), state };
}

/** WorkService 只要这几个依赖能跑这一条路径：真 db、Bot 名字、假 harness。 */
function makeWorkService(db: InstanceType<typeof BotDb>, inspect: () => Promise<unknown>): InstanceType<typeof WorkService> {
  return new WorkService({
    db,
    store: { listBots: () => [{ id: 'b-to', name: '豆见' }] },
    harness: () => ({ inspect }),
    noteActivity() {},
  } as never);
}

// ---------------------------------------------------------------- 1. 判据：候选与分类

test('候选只收「running 且够旧」的行：刚写的、已经结算的都不进候选', () => {
  const { db } = makeStore({
    tasks: [
      { id: 't-old', runtimeTaskId: '7', ageMs: 10 * MINUTE },
      { id: 't-young', runtimeTaskId: '8', ageMs: 30_000 },
      { id: 't-done', status: 'completed', runtimeTaskId: '9', ageMs: 60 * MINUTE },
    ],
    subagents: [{ id: 'sa-old', runtimeTaskId: '10', ageMs: 10 * MINUTE }],
    schedules: [{ id: 'run-old', runtimeTaskId: '11', ageMs: 10 * MINUTE }],
  });
  const candidates = db.listStaleRunningCandidates(NOW - STALE_RUNNING_MIN_AGE_MS);
  assert.deepEqual(
    candidates.map((row) => row.id).sort(),
    ['run-old', 'sa-old', 't-old'],
  );
  // 定时运行没有 updated_at，用 started_at。
  assert.equal(candidates.find((row) => row.id === 'run-old')?.at, NOW - 10 * MINUTE);
  assert.equal(candidates.find((row) => row.id === 'run-old')?.kind, 'schedule');
  db.close();
});

test('分类：运行时还在推进的一律不报（running / pending / waiting / 未到期的 sleeping）', () => {
  const candidates = [
    { kind: 'task' as const, id: 't-1', title: '跑着的工单', botId: 'b-to', runtimeTaskId: '1', at: NOW - 10 * MINUTE },
    { kind: 'task' as const, id: 't-2', title: '排队的工单', botId: 'b-to', runtimeTaskId: '2', at: NOW - 10 * MINUTE },
    { kind: 'task' as const, id: 't-3', title: '等子任务的工单', botId: 'b-to', runtimeTaskId: '3', at: NOW - 10 * MINUTE },
    { kind: 'subagent' as const, id: 'sa-1', title: '正常 drain', botId: 'b-to', runtimeTaskId: '4', at: NOW - 10 * MINUTE },
  ];
  const report = classifyStaleRunning({
    candidates,
    live: [
      live(1, { kind: 'running' }),
      live(2, { kind: 'pending' }),
      live(3, { kind: 'waiting' }),
      // 健康的 drain：2s 一轮，until 还在往后走。
      live(4, { kind: 'sleeping', until: NOW + 2_000 }),
    ],
    now: NOW,
  });
  assert.equal(report.total, 0, JSON.stringify(report.items));
  assert.deepEqual(report.items, []);
});

test('分类：四种真卡住都有判据与人话（含回滚留下的 task_too_old 与过期的 sleeping）', () => {
  const candidates = [
    { kind: 'task' as const, id: 't-gone', title: '运行时没了的工单', botId: 'b-to', runtimeTaskId: '7', at: NOW - 30 * MINUTE },
    { kind: 'subagent' as const, id: 'sa-old', title: '回滚留下的分身', botId: 'b-to', runtimeTaskId: '8', at: NOW - 20 * MINUTE },
    { kind: 'subagent' as const, id: 'sa-sleep', title: '该醒没醒的分身', botId: 'b-to', runtimeTaskId: '9', at: NOW - 15 * MINUTE },
    { kind: 'task' as const, id: 't-noid', title: '没有运行时 id 的工单', botId: 'b-to', runtimeTaskId: null, at: NOW - 10 * MINUTE },
  ];
  const report = classifyStaleRunning({
    candidates,
    live: [
      live(8, { kind: 'blocked', reason: 'task_too_old' }),
      live(9, { kind: 'sleeping', until: NOW - 10 * MINUTE }),
    ],
    now: NOW,
    botNames: new Map([['b-to', '豆见']]),
  });

  const byId = new Map(report.items.map((item) => [item.id, item]));
  assert.equal(report.total, 4);
  assert.equal(byId.get('t-gone')?.reason, 'runtime_missing');
  assert.equal(byId.get('sa-old')?.reason, 'runtime_blocked');
  assert.match(byId.get('sa-old')?.detail ?? '', /task_too_old/);
  assert.equal(byId.get('sa-sleep')?.reason, 'sleep_overdue');
  assert.match(byId.get('sa-sleep')?.detail ?? '', /晚了 10 分钟/);
  assert.equal(byId.get('t-noid')?.reason, 'no_runtime_task');
  // 人话 + 怎么清 + Bot 名字（面板不能显示内部 id 充当人名）。
  for (const item of report.items) {
    assert.equal(item.botName, '豆见');
    assert.equal(item.action, CLEAR_ACTION_BY_KIND[item.kind]);
    assert.ok(item.ageMs >= 10 * MINUTE);
    assert.ok(item.detail.length > 10);
    assert.match(describeStaleRunningItem(item), new RegExp(`id=${item.id}.*reason=${item.reason}`));
  }
  // 清单按上限裁剪，但 total 是真实条数。
  const capped = classifyStaleRunning({
    candidates,
    live: [live(8, { kind: 'blocked', reason: 'task_too_old' }), live(9, { kind: 'sleeping', until: NOW - 10 * MINUTE })],
    now: NOW,
    limit: 2,
  });
  assert.equal(capped.items.length, 2);
  assert.equal(capped.total, 4);
  assert.equal(capped.truncated, true);
  // 睡眠只差 30 秒（小于宽限）不算：别把正常的 2s 轮询误判成卡住。
  const notYetOverdue = classifyStaleRunning({
    candidates: [candidates[2]!],
    live: [live(9, { kind: 'sleeping', until: NOW - 30_000 })],
    now: NOW,
    sleepOverdueMs: STALE_SLEEP_OVERDUE_MS,
  });
  assert.equal(notYetOverdue.total, 0);
});

// ---------------------------------------------------------------- 2. 接线：真 bot.db + 假 harness

test('WorkService.staleRunningWork：没有候选就不读 harness（常态不付 inspect 的代价）', async () => {
  const { db } = makeStore({ tasks: [{ id: 't-young', runtimeTaskId: '7', ageMs: 1_000 }] });
  let inspected = 0;
  const service = makeWorkService(db, async () => {
    inspected += 1;
    return { tasks: [], submissions: [], scheduling: 'running' };
  });
  const report = await service.staleRunningWork({ now: NOW });
  assert.equal(inspected, 0, '年轻的行不该触发 inspect');
  assert.deepEqual(report.items, []);
  assert.equal(report.total, 0);
  assert.equal(report.ok, true);
  db.close();
});

test('WorkService.staleRunningWork：真行 + 假 harness → 报告带 id / 标题 / 判据 / 怎么清', async () => {
  const { db } = makeStore({
    tasks: [{ id: 't-night', title: '夜间巡检', runtimeTaskId: '7', ageMs: 30 * MINUTE }],
    subagents: [{ id: 'sa-1', title: '并行调研', runtimeTaskId: '8', ageMs: 20 * MINUTE }],
  });
  const service = makeWorkService(db, async () => ({
    scheduling: 'running',
    tasks: [{ record: { id: 8 }, state: { kind: 'blocked', reason: 'task_too_old' } }],
    submissions: [],
  }));
  const report = await service.staleRunningWork({ now: NOW });
  assert.equal(report.ok, true);
  assert.equal(report.checkedAt, NOW);
  assert.equal(report.minAgeMs, STALE_RUNNING_MIN_AGE_MS);
  assert.equal(report.total, 2);
  const ids = report.items.map((item) => `${item.kind}:${item.id}`).sort();
  assert.deepEqual(ids, ['subagent:sa-1', 'task:t-night']);
  assert.equal(report.items.find((item) => item.id === 'sa-1')?.botName, '豆见');
  db.close();
});

test('WorkService.staleRunningWork：候选读满一页 → truncated（不假装只有这些）', async () => {
  const tasks = Array.from({ length: STALE_RUNNING_LIST_LIMIT + 5 }, (_, index) => ({
    id: `t-${index}`,
    runtimeTaskId: String(100 + index),
    ageMs: 30 * MINUTE,
  }));
  const { db } = makeStore({ tasks });
  const service = makeWorkService(db, async () => ({ scheduling: 'running', tasks: [], submissions: [] }));
  const report = await service.staleRunningWork({ now: NOW, limit: 3 });
  assert.equal(report.items.length, 3, '只列 3 条');
  assert.equal(report.total, STALE_RUNNING_LIST_LIMIT, '判定的是这一页全部候选（50 条）');
  assert.equal(report.truncated, true, '候选读满了 STALE_RUNNING_LIST_LIMIT，必须说可能还有');
  db.close();
});

test('WorkService.staleRunningWork：harness 读不出来 → ok:false + error（不是「没有」）', async () => {
  const { db } = makeStore({ tasks: [{ id: 't-night', runtimeTaskId: '7', ageMs: 30 * MINUTE }] });
  const service = makeWorkService(db, async () => {
    throw new Error('harness closed');
  });
  const report = await service.staleRunningWork({ now: NOW });
  assert.equal(report.ok, false);
  assert.equal(report.error, 'harness closed');
  assert.equal(report.total, 0);
  assert.deepEqual(report.items, []);
  db.close();
});

// ---------------------------------------------------------------- 3. 看得见：/health 与 /api

test('/health：卡住的行进正文并变 degraded；扫描失败也是 degraded（不是 ok）', async () => {
  const report = {
    ok: true,
    checkedAt: NOW,
    minAgeMs: STALE_RUNNING_MIN_AGE_MS,
    total: 1,
    truncated: false,
    items: [
      {
        kind: 'subagent',
        id: 'sa-1',
        title: '并行调研',
        botId: 'b-to',
        botName: '豆见',
        runtimeTaskId: '8',
        at: NOW - 20 * MINUTE,
        ageMs: 20 * MINUTE,
        status: 'running' as const,
        reason: 'runtime_blocked',
        detail: '运行时没有能接手任务 #8 的定义（task_too_old）：它不会再有进展',
        action: CLEAR_ACTION_BY_KIND.subagent,
      },
    ],
  };
  const health = await import('../src/health.js');
  const okRouter = createHealthRouter({ probes: { staleWork: () => health.staleWorkSection(report) } });
  const okRes = await okRouter.request('http://x/health');
  const okBody = (await okRes.json()) as Record<string, any>;
  assert.equal(okRes.status, 200, '普通 /health 永远 200：升级探活只读状态码');
  assert.equal(okBody.staleWork.total, 1);
  assert.equal(okBody.staleWork.items[0].id, 'sa-1');
  assert.equal(okBody.status, 'degraded');

  const deep = await okRouter.request('http://x/health?deep=1');
  assert.equal(deep.status, 503, 'deep 是给人/监控看的：卡住的行算不健康');

  // 真没有 vs 没查成：两种都不能混。
  const clean = await createHealthRouter({
    probes: { staleWork: () => health.staleWorkSection({ ...report, total: 0, items: [] }) },
  }).request('http://x/health');
  assert.equal(((await clean.json()) as Record<string, any>).status, 'ok');

  const failed = await createHealthRouter({
    probes: {
      staleWork: () =>
        health.staleWorkSection({ ...report, ok: false, total: 0, items: [], error: 'harness closed' }),
    },
  }).request('http://x/health');
  const failedBody = (await failed.json()) as Record<string, any>;
  assert.equal(failedBody.status, 'degraded', '没查成也要显眼');
  assert.equal(failedBody.staleWork.ok, false);
  assert.equal(failedBody.staleWork.error, 'harness closed');

  // 没接扫描时是「还没查」，不是「没有」。
  const unprobed = await createHealthRouter().request('http://x/health');
  const unprobedBody = (await unprobed.json()) as Record<string, any>;
  assert.equal(unprobedBody.staleWork.checkedAt, null);
  assert.deepEqual(unprobedBody.staleWork, health.UNPROBED_STALE_WORK);
});

test('GET /api/system/stale-work：200 给完整清单；扫描失败 500 + ok:false', async () => {
  const items = [{ kind: 'task', id: 't-night', title: '夜间巡检', botName: '豆见', ageMs: 30 * MINUTE, reason: 'runtime_missing' }];
  const app = new Hono();
  registerSystemStaleWork(app, {
    provider: () => ({
      ok: true,
      checkedAt: NOW,
      minAgeMs: STALE_RUNNING_MIN_AGE_MS,
      total: 1,
      truncated: false,
      items: items as never,
    }),
  });
  const res = await app.request('http://x/api/system/stale-work');
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, any>;
  assert.equal(body.total, 1);
  assert.equal(body.items[0].id, 't-night');

  const failing = new Hono();
  registerSystemStaleWork(failing, {
    provider: () => {
      throw new Error('boom');
    },
  });
  const failed = await failing.request('http://x/api/system/stale-work');
  assert.equal(failed.status, 500);
  const failedBody = (await failed.json()) as Record<string, any>;
  assert.equal(failedBody.ok, false);
  assert.equal(failedBody.error, 'boom');

  const notOk = new Hono();
  registerSystemStaleWork(notOk, {
    provider: () => ({ ...unprobedStaleWork(), ok: false, error: 'harness closed' }),
  });
  assert.equal((await notOk.request('http://x/api/system/stale-work')).status, 500);
});

// ---------------------------------------------------------------- 4. 日志与快照

test('监控：出现时 warn、消失时 info、快照给 /health；失败一轮进 ok:false', async () => {
  const lines: string[] = [];
  const logger = { warn: (message: string) => lines.push(`warn:${message}`), info: (message: string) => lines.push(`info:${message}`) };
  const stamps: number[] = [];
  const reports = [
    { ok: true, checkedAt: NOW, minAgeMs: STALE_RUNNING_MIN_AGE_MS, total: 1, truncated: false, items: [{ kind: 'task', id: 't-night', title: '夜间巡检', botId: 'b-to', botName: '豆见', runtimeTaskId: '7', at: NOW - 30 * MINUTE, ageMs: 30 * MINUTE, status: 'running' as const, reason: 'runtime_missing' as const, detail: 'x', action: CLEAR_ACTION_BY_KIND.task }] },
    { ok: true, checkedAt: NOW + 1, minAgeMs: STALE_RUNNING_MIN_AGE_MS, total: 1, truncated: false, items: [{ kind: 'task', id: 't-night', title: '夜间巡检', botId: 'b-to', botName: '豆见', runtimeTaskId: '7', at: NOW - 30 * MINUTE, ageMs: 30 * MINUTE, status: 'running' as const, reason: 'runtime_missing' as const, detail: 'x', action: CLEAR_ACTION_BY_KIND.task }] },
    { ok: true, checkedAt: NOW + 2, minAgeMs: STALE_RUNNING_MIN_AGE_MS, total: 0, truncated: false, items: [] },
  ];
  const monitor = new StaleWorkMonitor({
    collect: async () => {
      const next = reports.shift();
      if (!next) throw new Error('boom');
      stamps.push(next.checkedAt);
      return next;
    },
    now: () => NOW,
    logger,
  });

  assert.equal(monitor.current().checkedAt, null, '第一轮之前是「还没查」');
  await monitor.refresh();
  assert.equal(monitor.current().total, 1);
  assert.equal(lines.filter((line) => line.startsWith('warn:stale running row:')).length, 1);
  assert.match(lines[0]!, /kind=task id=t-night.*reason=runtime_missing/);

  await monitor.refresh();
  assert.equal(lines.filter((line) => line.startsWith('warn:')).length, 1, '同一行不重复刷日志');

  await monitor.refresh();
  assert.ok(lines.some((line) => line === 'info:stale running row cleared: task:t-night'));
  assert.equal(monitor.current().total, 0);

  // 采集抛错：快照是 ok:false，不是「没有」。
  await monitor.refresh();
  assert.equal(monitor.current().ok, false);
  assert.match(monitor.current().error ?? '', /boom/);
  assert.deepEqual(stamps, [NOW, NOW + 1, NOW + 2]);
});
