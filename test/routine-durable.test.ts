/**
 * S-d（0.7.0）：定时不再由进程内 `setTimeout` 驱动，而是**每只启用的计划一只 `app.routine`**——一个长期
 * `sleeping` 的 durable 任务，醒来时在同一次调用里把四类判定判完再睡回去。
 *
 * 这份用例钉的是「换引擎之后定时还能不能按时跑、会不会跑两次」：
 *
 * | 用例 | 规格 §2 末段要求 |
 * |---|---|
 * | A | 到点前杀进程、到点后 1 分钟内起来 → **恰好 1 次** |
 * | B | 同一计划重启两次仍只有一只任务；两只活任务留 id 小的 |
 * | C | 满 3 个时第 4 个 `next` 不动且**没有** `skipped` |
 * | D | 过期 2 小时是 `restart-miss` 不补跑 |
 * | E | `grep -n armTimer src/runtime/scheduler.ts` 为空 |
 *
 * 「杀进程」在这里是**等价物**：`ensureRoutines()` 就是 `start()` 做的那件事（认领 + 修正），所以
 * 「进程起来一次」= 调一次；到点则完全靠那只任务自己 `sleepUntil` 醒来，测试不推它。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-routine-durable-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-routine-durable-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

/** `hold` 时把模型请求挂住：那一行才会真的处于 `running_run_id` 非空（并发上限只有真在跑时才有意义）。 */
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
        apiKey: 'test-key',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 1024 }],
      },
    },
  }),
);

const { app, platform } = await import('../src/server.js');
const { setRoutineAwaitSliceMsForTest } = await import('../src/runtime/work-task.js');
// 提速：把定时运行 await 相位的 5 秒轮询切片缩短到 100ms（只影响本测试进程，生产默认不变）。
setRoutineAwaitSliceMsForTest(100);
const { MAX_CONCURRENT_SCHEDULED_RUNS, RESTART_CATCHUP_GRACE_MS, ROUTINE_TASK_NAME } = await import(
  '../src/runtime/scheduler.js'
);
const { pumpRoutines, settleRoutines, liveRoutineTasks } = await import('./helpers/routine.js');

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

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function makeDue(scheduleId: string, slot: number): void {
  const schedule = platform.db.getScheduledTask(scheduleId)!;
  platform.db.upsertScheduledTask({ ...schedule, enabled: true, nextRunAt: slot });
}

function runRows(scheduleId: string) {
  return platform.db.listScheduledTaskRuns({ scheduleId });
}

async function releaseAll(scheduleIds: string[] = []): Promise<void> {
  requestMode = 'normal';
  while (holds.length > 0) holds.shift()!();
  if (scheduleIds.length === 0) return;
  await waitFor(
    () => scheduleIds.every((id) => platform.db.getScheduledTask(id)?.runningRunId === null),
    'held runs settle',
    25_000,
  );
}

after(async () => {
  await releaseAll();
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

// ------------------------------------------------------------------ A + B

test('A/B: 到点前进程不在、到点后起来只有一次；重启两次仍只有一只闹钟', async () => {
  const botId = await newBot('DurableAlpha');
  const scheduleId = await createSchedule(botId, { title: '换引擎演练', prompt: '只跑一次' });

  // 一档未来 0.8 秒的槽位：模拟「进程在到点前死掉」。
  const slot = Date.now() + 800;
  makeDue(scheduleId, slot);

  // 「进程起来」= `start()` 做的那件事。到这里为止，叫醒完全指望那只任务自己。
  await platform.scheduler.ensureRoutines();
  await settleRoutines(platform);
  const claimed = await liveRoutineTasks(platform);
  assert.equal(claimed.get(scheduleId)?.length, 1, '一只计划一只闹钟');
  assert.equal(claimed.get(scheduleId)![0]!.dueAt, slot, 'dueAt 是当时的 next_run_at，不是 Date.now()');
  assert.equal(
    platform.db.getScheduledTask(scheduleId)!.routineTaskId,
    claimed.get(scheduleId)![0]!.id,
    'routine_task_id 认了那一只（缓存列）',
  );

  // 第二次「重启」：认领幂等，不会多出一只。
  await platform.scheduler.ensureRoutines();
  await settleRoutines(platform);
  assert.equal((await liveRoutineTasks(platform)).get(scheduleId)?.length, 1, '重启两次仍只有一只');

  // 到点：它自己醒（没有 tick），并且只跑一次。窗口给 1 分钟。
  await waitFor(() => runRows(scheduleId).length === 1, 'the sleeping routine wakes on its own', 60_000);
  await waitFor(() => platform.db.getScheduledTask(scheduleId)!.runningRunId === null, 'the run settles');

  const runs = runRows(scheduleId);
  assert.equal(runs.length, 1, '恰好 1 次');
  assert.equal(runs[0]!.scheduledAt, slot, '认领的是它等的那一档');
  assert.equal(runs[0]!.status, 'completed');

  // 子任务 id 与闹钟 id 不是同一列：跑完 `runtime_task_id` 清掉，闹钟还在。
  const settled = platform.db.getScheduledTask(scheduleId)!;
  assert.ok((await liveRoutineTasks(platform)).get(scheduleId)?.length === 1, '闹钟还在等下一档');
  assert.notEqual(settled.routineTaskId, null);
});

test('B2: 同一计划两只活闹钟 —— 留 id 小的，另一只进下一次 wait 之前被 abort', async () => {
  const botId = await newBot('DurableBeta');
  const scheduleId = await createSchedule(botId, { title: '双闹钟演练', prompt: '只跑一次' });
  const slot = Date.now() + 3_600_000;
  makeDue(scheduleId, slot);
  await platform.scheduler.ensureRoutines();
  await settleRoutines(platform);
  const first = (await liveRoutineTasks(platform)).get(scheduleId)!;
  assert.equal(first.length, 1);
  const keptId = first[0]!.id;

  // 手工造出第二只（模拟「列没写上、又认了一次」那种崩溃现场）。
  const dm = await platform.ensureDmThread(botId);
  const extraId = await platform.harnessInstance.commit(
    async (tx: any) =>
      String(
        await tx.createTask(
          platform.scheduler.routineTask,
          { scheduleId },
          { ownership: { kind: 'conversation' }, conversationId: dm.id, background: true },
        ),
      ),
    ctx,
  );
  assert.ok(Number(extraId) > Number(keptId), '新造的那只 id 更大');

  await platform.scheduler.ensureRoutines();
  await settleRoutines(platform);
  const after = (await liveRoutineTasks(platform)).get(scheduleId)!;
  assert.equal(after.length, 1, '对账之后只剩一只');
  assert.equal(after[0]!.id, keptId, '留 id 小的那只');
});

// ------------------------------------------------------------------ C

test('C: 满 3 个时第 4 只留档：next_run_at 不动、没有 skipped', async () => {
  const botId = await newBot('DurableCap');
  const scheduleIds: string[] = [];
  for (let index = 0; index < MAX_CONCURRENT_SCHEDULED_RUNS + 1; index += 1) {
    scheduleIds.push(await createSchedule(botId, { title: `满员演练 ${index + 1}`, prompt: '挂住' }));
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

  const held = platform.db.getScheduledTask(waiting[0]!)!;
  assert.equal(held.nextRunAt, slot, '满员不改 next_run_at');
  assert.equal(runRows(waiting[0]!).length, 0, 'the held-back plan gets no row at all');
  assert.equal(
    runRows(waiting[0]!).filter((run) => run.status === 'skipped').length,
    0,
    '满员不写 skipped（那一档没被写掉）',
  );
  const heldRoutine = (await liveRoutineTasks(platform)).get(waiting[0]!)!;
  assert.equal(heldRoutine.length, 1, '它还留着自己的闹钟');
  assert.equal(heldRoutine[0]!.dueAt, slot, 'dueAt 不动，30 秒后重看');

  // 有空位之后它接着跑，仍然on它自己那一档。
  await releaseAll(running);
  const relaunched = await pumpRoutines(platform);
  assert.equal(relaunched, 1, 'the held-back plan runs once there is room');
  assert.equal(runRows(waiting[0]!).length, 1);
  assert.equal(runRows(waiting[0]!)[0]!.scheduledAt, slot);

  await releaseAll(scheduleIds);
});

// ------------------------------------------------------------------ D

test('D: 过期 2 小时是 restart-miss，不补跑', async () => {
  const botId = await newBot('DurableDelta');
  const scheduleId = await createSchedule(botId, { title: '停机两小时', prompt: '不要补跑' });
  const before = platform.db.getScheduledTask(scheduleId)!;
  const missedSlot = Date.now() - RESTART_CATCHUP_GRACE_MS - 2 * 3_600_000;
  platform.db.upsertScheduledTask({ ...before, enabled: true, nextRunAt: missedSlot, lastRunAt: missedSlot - 600_000 });

  const launched = await pumpRoutines(platform);
  assert.equal(launched, 0, '过期超过宽限不补跑');

  const rows = runRows(scheduleId);
  assert.equal(rows.length, 1, 'the missed slot leaves history');
  assert.equal(rows[0]!.status, 'skipped');
  assert.equal(rows[0]!.skipReason, 'restart-miss');
  assert.equal(rows[0]!.scheduledAt, missedSlot);
  const after = platform.db.getScheduledTask(scheduleId)!;
  assert.ok((after.nextRunAt ?? 0) > Date.now(), 'the plan is moved into the future');
  assert.equal(after.runCount, before.runCount, 'no catch-up run, so no run_count');

  // 幂等：再「起一次」也不会写第二行、不会再跑。
  assert.equal(await pumpRoutines(platform), 0);
  assert.equal(runRows(scheduleId).filter((run) => run.status === 'skipped').length, 1);
});

// ------------------------------------------------------------------ E

test('E: scheduler.ts 里 grep armTimer 为空（进程定时器真的没了）', () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'src', 'runtime', 'scheduler.ts'), 'utf8');
  assert.equal(/armTimer/.test(source), false, 'armTimer 必须从 scheduler.ts 里消失');
  assert.equal(/setTimeout\(/.test(source), false, 'scheduler.ts 不自己起任何进程定时器');
  assert.equal(/earliestNextRunAt|listDueScheduledTasks|listOverlappingScheduledTasks/.test(source), false);
});

test('E2: app.routine 是 background 的会话任务（「全部停止」的会话 abort 与空闲等待都绕开它）', async () => {
  const botId = await newBot('DurableEpsilon');
  const scheduleId = await createSchedule(botId, { title: '后台演练', prompt: '跑一次' });
  makeDue(scheduleId, Date.now() + 3_600_000);
  await platform.scheduler.ensureRoutines();
  await settleRoutines(platform);

  const inspection = await platform.harnessInstance.inspect(ctx);
  const routine = inspection.tasks.find(
    (task: any) => task.record.kind === ROUTINE_TASK_NAME && task.record.input?.scheduleId === scheduleId,
  ) as any;
  assert.ok(routine, 'a routine task exists');
  assert.equal(routine.record.background, true, 'background: true');
  assert.equal(routine.state.kind, 'sleeping', '长期 sleeping 才是它的常态');
});
