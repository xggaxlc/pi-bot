/**
 * S-e（D181）：定时计划的运行上下文 `context`。
 *
 * 规格 10-spec-phase3 §6 的三条口径在这份用例里各钉一条：
 *
 * | 用例 | 钉的是 |
 * |---|---|
 * | continue / fresh | `continue` 两次 → **同一个** routine 会话；`fresh` 两次 → **各一个**新会话 |
 * | update / resume | 创建之外的路径**不许**把现有计划翻成 `continue`（正控在 `SchedulerService.update()` 的守卫注释里） |
 * | 老库 | 没有 `context` 列的 `bot.db` 首次启动补列，已有行读成 `fresh`（这条在 `test/db-migration.test.ts`） |
 *
 * 「同一个会话」不看运行行的一面之词：还数了一遍 `thread_index` 里 `task_id = 'sched:<id>'` 的行数——
 * 那才是「有没有真的新建第二只会话」的真值。`continue` 的会话 id 不出现在 DM 里，这里也顺带钉住（两轮
 * 运行之后 DM 的 entry 只有卡片，没有第二只会话的痕迹由 `thread_index` 的行数保证）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-schedule-context-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-schedule-context-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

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
      choices: [{ index: 0, delta: { role: 'assistant', content: '本轮跑完了。' }, finish_reason: null }],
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

/** 手动触发一次并等它收尾（`running_run_id` 清掉）：下一次触发才不会被「正在执行中」挡住。 */
async function runOnce(scheduleId: string): Promise<void> {
  const before = platform.db.listScheduledTaskRuns({ scheduleId }).length;
  const launched = await platform.scheduler.triggerNow(scheduleId);
  assert.equal(launched.ok, true, `trigger failed: ${launched.ok === false ? launched.message : ''}`);
  await waitFor(
    () => platform.db.getScheduledTask(scheduleId)?.runningRunId === null,
    'the manual run settles',
  );
  await waitFor(
    () => platform.db.listScheduledTaskRuns({ scheduleId }).length > before,
    'the run row is written',
  );
}

/** 这只计划的 routine 会话在 `thread_index` 里有几行（= 到底新建了几只会话）。 */
function routineThreads(scheduleId: string): string[] {
  const rows = platform.db.db
    .prepare("SELECT conversation_id AS id FROM thread_index WHERE kind = 'task' AND task_id = ?")
    .all(`sched:${scheduleId}`) as { id: string }[];
  return rows.map((row) => row.id);
}

after(async () => {
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 上下文

test('context=continue: 两次运行落在同一个 routine 会话；context=fresh: 各开一个', async () => {
  const botId = await newBot('ContextBot');

  // ---- continue：两轮同一个会话
  const continueId = await createSchedule(botId, { title: '周报', prompt: '写周报', context: 'continue' });
  assert.equal(platform.db.getScheduledTask(continueId)!.context, 'continue', '创建时显式 continue 要存下来');

  await runOnce(continueId);
  await runOnce(continueId);

  const continueRuns = platform.db.listScheduledTaskRuns({ scheduleId: continueId });
  assert.equal(continueRuns.length, 2);
  const [second, first] = continueRuns;
  assert.ok(first!.workerConversationId, '第一轮有 routine 会话');
  assert.ok(second!.workerConversationId, '第二轮有 routine 会话');
  assert.notEqual(first!.id, second!.id, '两轮是两次运行（两个 run 行）');
  assert.equal(
    second!.workerConversationId,
    first!.workerConversationId,
    'continue：第二轮复用第一轮那只会话',
  );
  assert.deepEqual(
    routineThreads(continueId),
    [first!.workerConversationId],
    'continue：全程只该有**一只** routine 会话（thread_index 里只有一行）',
  );

  // ---- fresh（默认）：两轮各一个会话
  const freshId = await createSchedule(botId, { title: '巡检', prompt: '巡检一遍' });
  assert.equal(platform.db.getScheduledTask(freshId)!.context, 'fresh', '不传 = fresh');

  await runOnce(freshId);
  await runOnce(freshId);

  const freshRuns = platform.db.listScheduledTaskRuns({ scheduleId: freshId });
  assert.equal(freshRuns.length, 2);
  assert.ok(freshRuns[0]!.workerConversationId && freshRuns[1]!.workerConversationId);
  assert.notEqual(
    freshRuns[0]!.workerConversationId,
    freshRuns[1]!.workerConversationId,
    'fresh：每一轮一个新会话',
  );
  assert.deepEqual(
    routineThreads(freshId).sort(),
    [freshRuns[0]!.workerConversationId!, freshRuns[1]!.workerConversationId!].sort(),
    'fresh：两轮两只会话',
  );
});

test('update / resume 改不动 context：PATCH 带 continue 也不算，永远是创建时那个值', async () => {
  const botId = await newBot('ContextGuardBot');
  const scheduleId = await createSchedule(botId, { title: '守卫', prompt: '干活' });
  assert.equal(platform.db.getScheduledTask(scheduleId)!.context, 'fresh');

  // 1) HTTP PATCH 显式带 `context: 'continue'`（路由把 body cast 成 patch，线上真会走到这里）
  const patched = await app.request(`/api/schedules/${scheduleId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ context: 'continue' }),
  });
  assert.equal(patched.status, 200, await patched.clone().text());
  assert.equal(
    platform.db.getScheduledTask(scheduleId)!.context,
    'fresh',
    'PATCH 不许把 fresh 翻成 continue',
  );

  // 2) `resume()` = `update(id, { enabled: true })`，同一条路
  await app.request(`/api/schedules/${scheduleId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  const resumed = await platform.scheduler.resume(scheduleId);
  assert.equal(resumed.ok, true, resumed.ok === false ? resumed.message : '');
  assert.equal(platform.db.getScheduledTask(scheduleId)!.context, 'fresh', 'resume 不许改 context');

  // 3) 反方向也一样：`continue` 的计划不会因为一次 update 退回 `fresh`
  const continueId = await createSchedule(botId, { title: '守卫2', prompt: '干活', context: 'continue' });
  const renamed = await app.request(`/api/schedules/${continueId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: '改了名字', context: 'fresh' }),
  });
  assert.equal(renamed.status, 200, await renamed.clone().text());
  const afterUpdate = platform.db.getScheduledTask(continueId)!;
  assert.equal(afterUpdate.title, '改了名字', '同一份 patch 的其他字段照旧生效');
  assert.equal(afterUpdate.context, 'continue', 'update 也不许把 continue 翻回 fresh');
});
