/**
 * S-d 收尾（D175 的补完）：`resume` / `create` 不再把「闹钟没建起来」吞成 ok，`/health` 看得见「有启用的计划却没闹钟」。
 *
 * 背景（S-d 的开发在回执里自己指出的缺口）：`pause()` 已经把闹钟 abort 了，如果 `resume()` 之后的
 * `void this.ensureRoutines()` 抛错（DM 建不出、harness 正在关、库锁），`enabled=1` + `next_run_at` 在未来 +
 * **没有活着的闹钟** + 没有 `skipped` 行：UI 显示「已启用」，中间每一档全漏，只有下一次进程启动才认领回来。
 *
 * | 用例 | 钉住什么 |
 * |---|---|
 * | A | ensure 抛错 → `resume` / `PATCH enabled` 回**失败**，且 `enabled` / `next_run_at` 不留半截 |
 * | B | 闹钟被人为抹掉（清列 + abort 任务）→ `/health.schedules.withoutAlarm = 1` |
 * | C | 抹掉之后**下一次启动**仍能认领回来（S-d 的既有行为，回归） |
 * | D | `inspect()` 读不到 → 只计 `unknown`，不把故障报成「没有闹钟」 |
 *
 * 正控（A 必须能挂）：把 `update()` 里那次 `await this.armRoutine(updated)` 改回 `void this.ensureRoutines()`，
 * A 会拿到 `ok: true` 并留下 `enabled=1` 的行 —— 见 PR 里的正控输出。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-alarm-health-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-alarm-health-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

// 闹钟自己只睡不跑（到期时间在 10 分钟后），这里给个假 provider 只是为了让启动路径与其它定时用例一致。
const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = {
      id: `chunk-${Date.now()}`,
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fake-1',
      choices: [{ index: 0, delta: { role: 'assistant', content: '巡检结果：0 告警。' }, finish_reason: null }],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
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
        apiKey: 'sk-fake-for-tests',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 1024 }],
      },
    },
  }),
);

const { app, platform } = await import('../src/server.js');
const { liveRoutineTasks, settleRoutines } = await import('./helpers/routine.js');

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
    body: JSON.stringify({ botId, kind: 'every', every: '10m', timezone: 'UTC', ...body }),
  });
  assert.equal(res.status, 200, `create failed: ${await res.clone().text()}`);
  return ((await res.json()) as { id: string }).id;
}

/** 把 scheduler 的 harness 换成一个会抛错的替身（`harness` 是 deps 上的一个函数，`platform.harnessInstance` 不动）。 */
async function withBrokenHarness<T>(work: () => Promise<T>): Promise<T> {
  const deps = (platform.scheduler as unknown as { deps: { harness: () => unknown } }).deps;
  const original = deps.harness;
  deps.harness = () => {
    throw new Error('harness 正在关（测试故意）');
  };
  try {
    return await work();
  } finally {
    deps.harness = original;
  }
}

async function healthBody(): Promise<{
  status: string;
  schedules: { checkedAt: number | null; total: number; withoutAlarm: number; unknown: number; items: { id: string }[] };
}> {
  const res = await app.request('/health');
  assert.equal(res.status, 200, '/health 默认永远 200：探活只看状态码');
  return (await res.json()) as Awaited<ReturnType<typeof healthBody>>;
}

after(async () => {
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

// ------------------------------------------------------------------ A

test('A: ensure 抛错时 resume / PATCH enabled 回失败，enabled 与 next_run_at 不留半截', async () => {
  const botId = await newBot('AlarmFail');
  const scheduleId = await createSchedule(botId, { title: '建不出闹钟', prompt: '不该跑', enabled: false });
  const before = platform.db.getScheduledTask(scheduleId)!;
  assert.equal(before.enabled, false);
  assert.equal(before.nextRunAt, null, '停用的行没有下次时间');

  const resumed = await withBrokenHarness(() => platform.scheduler.resume(scheduleId));
  assert.equal(resumed.ok, false, '闹钟没建起来就不能回 ok（改回 void ensure 时这里会拿到 ok:true）');
  if (resumed.ok === false) {
    assert.match(resumed.message, /harness 正在关（测试故意）/, '失败原因要说清楚，不能是「未知错误」');
  }

  const afterResume = platform.db.getScheduledTask(scheduleId)!;
  assert.equal(afterResume.enabled, false, '不能留下 enabled=1 的半截行');
  assert.equal(afterResume.nextRunAt, null, 'next_run_at 也不能留着未来的时间（那正是「显示已启用、其实没人叫醒」）');
  assert.equal(afterResume.routineTaskId, null);

  // UI 的「启用」走的是 PATCH /api/schedules/:id（update），同一条失败口径。
  const patched = await withBrokenHarness(() =>
    app.request(`/api/schedules/${scheduleId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    }),
  );
  assert.equal(patched.status, 400, `PATCH 启用也要回失败：${await patched.clone().text()}`);
  const afterPatch = platform.db.getScheduledTask(scheduleId)!;
  assert.equal(afterPatch.enabled, false);
  assert.equal(afterPatch.nextRunAt, null);

  // 行没被删掉：失败的是启用，计划本身还在（用户下次点开关就好）。
  assert.ok(platform.db.getScheduledTask(scheduleId), '计划行不该因为一次失败的 resume 消失');
});

// ------------------------------------------------------------------ B → C

let wipedScheduleId = '';

test('B: 闹钟被人为抹掉（清 routine_task_id + abort）→ /health.schedules.withoutAlarm = 1', async () => {
  const botId = await newBot('AlarmWiped');
  const scheduleId = await createSchedule(botId, { title: '闹钟被抹掉', prompt: '巡检', enabled: true });
  await settleRoutines(platform);

  const live = (await liveRoutineTasks(platform)).get(scheduleId)!;
  assert.equal(live.length, 1, 'create 之后就该有一只闹钟（create 也等 ensure 了）');
  assert.equal(platform.db.getScheduledTask(scheduleId)!.routineTaskId, live[0]!.id);

  // 人为抹掉：缓存列清空 + abort 那只任务。这正是「崩溃在建任务与写列之间 / harness 重开」之后的样子。
  platform.db.setRoutineTaskId(scheduleId, null);
  await platform.harnessInstance.abortTask(Number(live[0]!.id) as never, ctx);
  await settleRoutines(platform);
  assert.equal((await liveRoutineTasks(platform)).get(scheduleId)?.length ?? 0, 0, '闹钟确实没了');

  const report = await platform.scheduler.auditAlarms();
  assert.equal(report.items.length, 1, `自检要看见它：${JSON.stringify(report)}`);
  assert.equal(report.items[0]!.id, scheduleId);
  assert.equal(report.unknown, 0, 'inspect() 读得到，就不是 unknown');

  const body = await healthBody();
  assert.equal(body.schedules.withoutAlarm, 1, '/health 要把它报出来');
  assert.equal(body.schedules.unknown, 0);
  assert.ok(body.schedules.total >= 1);
  assert.equal(body.schedules.items[0]!.id, scheduleId);
  assert.equal(body.status, 'degraded', '有启用的计划却没闹钟 = 告警');

  wipedScheduleId = scheduleId;
});

test('C: 抹掉之后下一次启动仍能认领回来（S-d 既有行为，回归）', async () => {
  assert.ok(wipedScheduleId, 'B 要先跑过');
  await platform.scheduler.ensureRoutines();
  await settleRoutines(platform);

  const live = (await liveRoutineTasks(platform)).get(wipedScheduleId)!;
  assert.equal(live.length, 1, '下一次启动要认领回来（不然只能靠人重新点一次开关）');
  assert.equal(platform.db.getScheduledTask(wipedScheduleId)!.routineTaskId, live[0]!.id, '缓存列也跟着写回');

  const report = await platform.scheduler.auditAlarms();
  assert.equal(report.items.length, 0, '认领回来之后自检就不再报它');
  const body = await healthBody();
  assert.equal(body.schedules.withoutAlarm, 0);
  assert.equal(body.schedules.unknown, 0);
});

// ------------------------------------------------------------------ D

test('D: inspect() 读不到 → 只计 unknown，不把故障报成「没有闹钟」', async () => {
  const botId = await newBot('AlarmUnknown');
  const scheduleId = await createSchedule(botId, { title: '读不到', prompt: '巡检', enabled: true });
  await settleRoutines(platform);
  // 清掉缓存列：这一只从此只能靠 inspect() 判，正是「读不到」时最该被保护的那批。
  platform.db.setRoutineTaskId(scheduleId, null);

  const report = await withBrokenHarness(() => platform.scheduler.auditAlarms());
  assert.equal(report.items.length, 0, '读不到不能算「没有」：那是把故障变成误报');
  assert.ok(report.unknown >= 1, `读不到要单独计数：${JSON.stringify(report)}`);

  const body = await healthBody();
  assert.equal(body.schedules.withoutAlarm, 0);
  assert.equal(body.schedules.unknown, report.unknown);

  // 恢复之后它照样被认领（缓存列写回），自检回到 0。
  await platform.scheduler.ensureRoutines();
  await settleRoutines(platform);
  const healed = await platform.scheduler.auditAlarms();
  assert.equal(healed.unknown, 0);
  assert.equal(healed.items.length, 0);
});
