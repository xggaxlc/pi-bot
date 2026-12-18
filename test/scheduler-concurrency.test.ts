/**
 * S-b 并发与错过（D151 §3 / §5）：同一计划不重叠、全局最多 3 个、重启错过的档位留下历史。
 *
 * 这里的「活着的执行」不是假的：provider 把 worker 的模型请求挂住（`hold`），于是那一行确实处于
 * `running_run_id` 非空的状态——重叠、并发上限、手动触发被拒这三件事都只有在真的有东西在跑时才有意义。
 * `provider: 'nope'` 那套不行：run 会立刻失败归档，造不出「在跑」。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sched-conc-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sched-conc-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

let requestMode: 'normal' | 'hold' = 'normal';
const holds: Array<() => void> = [];

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const reply = /(?<!`)\[定时任务/.test(bodyText) ? '好的，我看过了。' : '巡检结果：0 告警。';
    const respond = () => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = {
        id: `chunk-${Date.now()}`,
        object: 'chat.completion.chunk',
        created: 0,
        model: 'fake-1',
        choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }],
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };
    if (requestMode === 'hold') {
      holds.push(respond);
      return;
    }
    respond();
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const port = (provider.address() as { port: number }).port;
fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
fs.writeFileSync(
  path.join(home, '.pi', 'agent', 'models.json'),
  JSON.stringify({
    providers: {
      fake: {
        name: 'Fake',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: 'openai-completions',
        apiKey: 'fake-key-local',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 1024 }],
      },
    },
  }),
);

const { app, platform } = await import('../src/server.js');
const { setRoutineAwaitSliceMsForTest } = await import('../src/runtime/work-task.js');
// 提速：把定时运行 await 相位的 5 秒轮询切片缩短到 100ms（只影响本测试进程，生产默认不变）。
setRoutineAwaitSliceMsForTest(100);
const { MAX_CONCURRENT_SCHEDULED_RUNS, RESTART_CATCHUP_GRACE_MS } = await import('../src/runtime/scheduler.js');
const { pumpRoutines } = await import('./helpers/routine.js');

const ctx = BACKGROUND_CONTEXT;
const fakeModel = { provider: 'fake', modelId: 'fake-1' };

async function newBot(name: string): Promise<string> {
  const bot = platform.store.createBot({ name, model: fakeModel });
  await platform.ensureDmThread(bot.id);
  return bot.id;
}

async function createSchedule(botId: string, body: Record<string, unknown>): Promise<string> {
  const res = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId, kind: 'every', every: '10m', enabled: false, timezone: 'UTC', ...body }),
  });
  assert.equal(res.status, 200, `create failed: ${await res.clone().text()}`);
  return ((await res.json()) as { id: string }).id;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** 放行所有被挂住的模型请求，并等到这次的运行真的收尾。 */
async function releaseAll(scheduleIds: string[] = []): Promise<void> {
  requestMode = 'normal';
  while (holds.length > 0) holds.shift()!();
  if (scheduleIds.length === 0) return;
  await waitFor(
    () => scheduleIds.every((id) => platform.db.getScheduledTask(id)?.runningRunId === null),
    'held runs settle',
    20_000,
  );
}

/** 把一条计划挪到「已到期」并让当前这一档的 next_run_at 落到 `slot`。 */
function makeDue(scheduleId: string, slot: number): void {
  const schedule = platform.db.getScheduledTask(scheduleId)!;
  platform.db.upsertScheduledTask({ ...schedule, enabled: true, nextRunAt: slot });
}

function runRows(scheduleId: string) {
  return platform.db.listScheduledTaskRuns({ scheduleId });
}

/**
 * 这只计划**跑了几次**的 harness 口径。`app.routine`（S-d 的闹钟）的 input 也带 `scheduleId`，它不是一次运行：
 * 把 kind 摘掉才是这条断言真正在数的东西（`app.work` 的 `routine_run`）。
 */
async function harnessTaskCount(scheduleId: string): Promise<number> {
  const inspection = await platform.harnessInstance.inspect(ctx);
  return inspection.tasks.filter(
    (task) => (task.record as any).input?.scheduleId === scheduleId && task.record.kind !== 'app.routine',
  ).length;
}

after(async () => {
  await releaseAll();
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

// ------------------------------------------------------- 上一次还在跑 → 落一行 skipped

test('a slot that comes due while the previous run is still going is recorded as skipped / overlap', async () => {
  const botId = await newBot('OverlapBeta');
  const scheduleId = await createSchedule(botId, { title: '重叠演练', prompt: '长耗时' });

  requestMode = 'hold';
  const first = await app.request(`/api/schedules/${scheduleId}/run`, { method: 'POST' });
  assert.equal(first.status, 200);
  await waitFor(() => Boolean(platform.db.getScheduledTask(scheduleId)!.runningRunId), 'first run is live');

  const runningRunId = platform.db.getScheduledTask(scheduleId)!.runningRunId!;
  const runCountBefore = platform.db.getScheduledTask(scheduleId)!.runCount;
  const lastStatusBefore = platform.db.getScheduledTask(scheduleId)!.lastStatus;

  // 让下一个档位到期，而它自己还在跑。
  const overdueSlot = Date.now() - 1_000;
  makeDue(scheduleId, overdueSlot);
  await pumpRoutines(platform);

  const skipped = runRows(scheduleId).filter((run) => run.status === 'skipped');
  assert.equal(skipped.length, 1, 'the overlapping slot is recorded, not just logged');
  assert.equal(skipped[0]!.skipReason, 'overlap');
  assert.equal(skipped[0]!.scheduledAt, overdueSlot, 'scheduled_at is the slot that came due');
  assert.equal(skipped[0]!.notifiedAt ?? null, null, 'a skipped slot delivers nothing');

  const afterTick = platform.db.getScheduledTask(scheduleId)!;
  assert.equal(afterTick.runningRunId, runningRunId, 'the running run keeps the lock');
  assert.equal(afterTick.runCount, runCountBefore, 'a skip is not a run: run_count does not move');
  assert.equal(afterTick.lastStatus, lastStatusBefore, 'and it does not rewrite last_status');
  assert.ok((afterTick.nextRunAt ?? 0) > Date.now(), 'next_run_at moves past now');

  // 同一档不会被记第二次。
  await pumpRoutines(platform);
  assert.equal(runRows(scheduleId).filter((run) => run.status === 'skipped').length, 1);

  // 跳过的档没有卡片：时间线上此时一张 scheduled-report 都没有。
  const cards = (await platform.transcript(String((await platform.ensureDmThread(botId)).id))).filter(
    (entry) => entry.role === 'scheduled-report',
  );
  assert.equal(cards.length, 0, 'a skipped slot never posts a card');

  await releaseAll([scheduleId]);
});

// ------------------------------------------------------- 重启错过

test('a recurring slot missed for longer than the grace is recorded as restart-miss and not run', async () => {
  const botId = await newBot('MissZeta');
  const scheduleId = await createSchedule(botId, { title: '休眠错过', prompt: '两小时前该跑' });
  const before = platform.db.getScheduledTask(scheduleId)!;
  const missedSlot = Date.now() - RESTART_CATCHUP_GRACE_MS - 3_600_000;
  platform.db.upsertScheduledTask({
    ...before,
    enabled: true,
    nextRunAt: missedSlot,
    lastRunAt: missedSlot - 600_000,
  });

  const first = await platform.scheduler.reconcileScheduledTasks();
  assert.equal(first.advancedSchedules, 1);

  const skipped = runRows(scheduleId).filter((run) => run.status === 'skipped');
  assert.equal(skipped.length, 1, 'the missed slot leaves history');
  assert.equal(skipped[0]!.skipReason, 'restart-miss');
  assert.equal(skipped[0]!.scheduledAt, missedSlot);

  const afterReconcile = platform.db.getScheduledTask(scheduleId)!;
  assert.ok((afterReconcile.nextRunAt ?? 0) > Date.now(), 'the plan is moved into the future');
  assert.equal(afterReconcile.runCount, before.runCount, 'no catch-up run, so no run_count');
  assert.equal(runRows(scheduleId).filter((run) => run.status !== 'skipped').length, 0, 'nothing was executed');

  // 幂等：两次 reconcile 还是这一行。
  await platform.scheduler.reconcileScheduledTasks();
  assert.equal(runRows(scheduleId).filter((run) => run.status === 'skipped').length, 1);
});

test('a recurring slot missed within the grace is caught up once, on its own scheduled_at', async () => {
  const botId = await newBot('CatchEta');
  const scheduleId = await createSchedule(botId, { title: '五分钟前该跑', prompt: '补跑一次' });
  const slot = Date.now() - 5 * 60_000;
  makeDue(scheduleId, slot);

  const launched = await pumpRoutines(platform);
  assert.ok(launched >= 1, 'a slot inside the 15-minute grace is caught up');

  const runs = runRows(scheduleId);
  assert.equal(runs.filter((run) => run.status === 'skipped').length, 0, 'a caught-up slot is not a skip');
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.scheduledAt, slot, 'scheduled_at is the overdue slot, not Date.now()');

  await waitFor(() => platform.db.getScheduledTask(scheduleId)!.runningRunId === null, 'catch-up run settles');
});

test('a one-shot `at` task never enters the restart-miss path and still runs after a long downtime', async () => {
  const botId = await newBot('AtTheta');
  const scheduleId = await createSchedule(botId, {
    title: '两小时前的单次任务',
    prompt: '迟到也要跑',
    kind: 'at',
    every: undefined,
    everyMs: null,
    at: new Date(Date.now() + 3_600_000).toISOString(),
  });
  // 模拟「机器关了两小时，这条单次任务的时间已经过了」——创建时 `at` 必须在未来，所以建完再改库。
  const lateSlot = Date.now() - 2 * 3_600_000;
  const created = platform.db.getScheduledTask(scheduleId)!;
  platform.db.upsertScheduledTask({ ...created, atMs: lateSlot, nextRunAt: lateSlot, enabled: true });

  const reconciled = await platform.scheduler.reconcileScheduledTasks();
  assert.equal(reconciled.advancedSchedules, 0, '`at` does not take the grace window');
  assert.equal(runRows(scheduleId).length, 0, 'and nothing is written off');

  await pumpRoutines(platform);
  const runs = runRows(scheduleId);
  assert.equal(runs.filter((run) => run.status === 'skipped').length, 0);
  assert.equal(runs.length, 1, 'the late one-shot still runs once');
  assert.equal(runs[0]!.scheduledAt, lateSlot, 'on its own slot');

  await waitFor(() => platform.db.getScheduledTask(scheduleId)!.runningRunId === null, 'at run settles');
});

// ------------------------------------------------------- 幂等键

test('claiming the same (schedule_id, scheduled_at) twice yields one run row and one harness task', async () => {
  const botId = await newBot('DedupeIota');
  const scheduleId = await createSchedule(botId, { title: '去重演练', prompt: '只跑一次' });
  const slot = Date.now() - 200;
  makeDue(scheduleId, slot);

  await pumpRoutines(platform);
  const firstRuns = runRows(scheduleId);
  assert.equal(firstRuns.length, 1);
  assert.equal(firstRuns[0]!.scheduledAt, slot);
  assert.equal(await harnessTaskCount(scheduleId), 1, 'exactly one durable task was created');

  // 重放同一档：直接再认领一次（这就是并发 tick / 崩溃重放会走的那条路）。
  const claim = platform.db.claimScheduledRunSlot({
    run: {
      id: 'sr_replay1',
      scheduleId,
      botId,
      trigger: 'scheduled',
      status: 'running',
      workerConversationId: null,
      runtimeTaskId: null,
      startedAt: Date.now(),
      completedAt: null,
      result: '',
      error: '',
      notifiedAt: null,
      scheduledAt: slot,
    },
    nextRunAt: platform.db.getScheduledTask(scheduleId)!.nextRunAt,
    enabled: true,
    now: Date.now(),
  });
  assert.equal(claim.claimed, false, 'the slot is already claimed');
  assert.equal(claim.run.id, firstRuns[0]!.id, 'and the caller gets the winner back, not a second run');

  assert.equal(runRows(scheduleId).length, 1, 'still one run row for that slot');
  assert.equal(platform.db.getScheduledTaskRun('sr_replay1'), undefined, 'the replay wrote nothing');
  assert.equal(await harnessTaskCount(scheduleId), 1);

  await waitFor(() => platform.db.getScheduledTask(scheduleId)!.runningRunId === null, 'dedupe run settles');
});

// ------------------------------------------------------- 全局上限
//
// 这一节钉的是「数一数 → 认领」这条闸门**判定出来的结果**，不是 `SchedulerService.serializeDueDecision()` 那条
// 串行队列：那个窗口里没有任何 `await`，同一个事件循环上第二次判定插不进来，所以**把队列去掉这 6 条仍然全绿**
// （QA 2026-11 验收实测，真进程 4 只计划同一瞬间自然到点也一样）。它是防御性冗余，口径见
// `src/runtime/scheduler.ts` 里 `serializeDueDecision()` 的注释：别以为这条锁被这里的用例钉着。

test('the global cap holds the fourth due plan back (no row, no next_run_at change) and a manual run is refused', async () => {
  const botId = await newBot('CapKappa');
  const scheduleIds: string[] = [];
  for (let index = 0; index < 4; index += 1) {
    scheduleIds.push(await createSchedule(botId, { title: `并发演练 ${index + 1}`, prompt: '挂住' }));
  }

  requestMode = 'hold';
  const slot = Date.now() - 500;
  for (const id of scheduleIds) makeDue(id, slot);

  const launched = await pumpRoutines(platform);
  assert.equal(launched, MAX_CONCURRENT_SCHEDULED_RUNS, `at most ${MAX_CONCURRENT_SCHEDULED_RUNS} started`);
  assert.equal(platform.db.countRunningScheduledTasks(), MAX_CONCURRENT_SCHEDULED_RUNS);

  const running = scheduleIds.filter((id) => platform.db.getScheduledTask(id)!.runningRunId !== null);
  const waiting = scheduleIds.filter((id) => platform.db.getScheduledTask(id)!.runningRunId === null);
  assert.equal(running.length, MAX_CONCURRENT_SCHEDULED_RUNS);
  assert.equal(waiting.length, 1);
  assert.equal(runRows(waiting[0]!).length, 0, 'the held-back plan gets no row at all');
  assert.equal(platform.db.getScheduledTask(waiting[0]!)!.nextRunAt, slot, 'and keeps its slot for the next slice');

  // 手动触发不排队：直接告诉人。
  const manualSchedule = await createSchedule(botId, { title: '满员时手动', prompt: '手动' });
  const manual = await app.request(`/api/schedules/${manualSchedule}/run`, { method: 'POST' });
  assert.equal(manual.status, 400);
  const manualError = ((await manual.json()) as { error: string }).error;
  assert.match(manualError, new RegExp(`当前已有 ${MAX_CONCURRENT_SCHEDULED_RUNS} 个定时任务在跑`));
  assert.equal(runRows(manualSchedule).length, 0, 'the refused manual run wrote nothing');

  // 有空位之后的 tick 把第 4 个跑起来。切片缩到 100ms 后，这一轮可能在 `pumpRoutines` 返回前就已收尾，
  // 所以等 run 行出现再断言，而不是同步盯 `runningRunId`（跑得快时它已经回到 null）。
  await releaseAll(running);
  await pumpRoutines(platform);
  await waitFor(() => runRows(waiting[0]!).length === 1, 'the held-back plan runs once there is room');
  const heldRun = runRows(waiting[0]!)[0]!;
  assert.equal(runRows(waiting[0]!).length, 1);
  assert.equal(heldRun.scheduledAt, slot, 'on the slot it was waiting for');
  assert.notEqual(heldRun.status, 'skipped', 'the held-back plan really ran, not just recorded as skipped');

  await releaseAll(scheduleIds);
});
