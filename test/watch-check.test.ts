/**
 * S-f（D182）：`watch` 的「先跑检查，有内容才开主运行」。
 *
 * | 用例 | 规格 §6 要求的判定 |
 * |---|---|
 * | 1 | `routine_complete({ notify: false })` / 空正文 → DM 无新 model run，历史里有检查记录；`notify: true` 或有正文（含整段 `[SILENT]`，D220 起它只是普通正文）→ 开主运行 |
 * | 2 | 有内容 → 开了主运行，且主运行会话是**独立的**（不是检查那个短会话） |
 * | 3 | 主运行还在跑 + 检查有内容 → 不新开主运行、记一行 `skipped`、检查仍然跑了 |
 * | 4 | 检查抛错 → 走**失败投递**（不是静默） |
 * | 5 | 满 3 个并发时检查也占名额（第 4 个等待，沿现有闸门口径） |
 *
 * 检查跑在 `app.routine` 的 `check` 相位里（没有第二个定时器）：`pumpRoutines()` 把「这一档到点了」推一下，
 * 之后就是相位自己的 `sleepUntil` 切片。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-watch-check-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-watch-check-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

/**
 * 模型这一轮说什么。每条用例自己改，检查与主运行共用同一个假 provider。
 *
 * D220：`{ complete }` = 请求里有 `routine_complete` 工具时先调它（带这组参数），拿到工具结果后空答结束；
 * 没有这个工具的请求（DM 的叫醒那一轮）照常空答。字符串 = 直接回这段正文。
 */
let reply: string | { complete: { notify: boolean; summary: string } } = '';
/** `true` 时所有请求直接回 500：用来造「检查自己挂了」（失败投递那条路）。 */
let failAll = false;

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    if (res.destroyed || res.writableEnded) return;
    if (failAll) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'provider exploded', type: 'server_error' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
      tools?: { function?: { name?: string } }[];
      messages?: { role?: string }[];
    };
    const offersComplete = (body.tools ?? []).some((tool) => tool.function?.name === 'routine_complete');
    const afterTool = body.messages?.at(-1)?.role === 'tool';
    if (typeof reply !== 'string' && offersComplete && !afterTool) {
      const call = {
        id: `chunk-${Date.now()}`,
        object: 'chat.completion.chunk',
        created: 0,
        model: 'fake-1',
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  index: 0,
                  id: `call_${Math.random().toString(36).slice(2, 8)}`,
                  type: 'function',
                  function: { name: 'routine_complete', arguments: JSON.stringify(reply.complete) },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      };
      res.write(`data: ${JSON.stringify(call)}\n\n`);
      res.write(`data: ${JSON.stringify({ ...call, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    const content = typeof reply === 'string' ? reply : '';
    const chunk = {
      id: `chunk-${Date.now()}`,
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fake-1',
      choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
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
const { MAX_CONCURRENT_SCHEDULED_RUNS } = await import('../src/runtime/scheduler.js');
const { pumpRoutines } = await import('./helpers/routine.js');

const ctx = BACKGROUND_CONTEXT;
const fakeModel = { provider: 'fake', modelId: 'fake-1' };

after(async () => {
  provider.closeAllConnections();
  provider.close();
  await platform.stop();
});

async function newBot(name: string): Promise<string> {
  const bot = platform.store.createBot({ name, model: fakeModel });
  await platform.ensureDmThread(bot.id);
  return bot.id;
}

/** 建一只 `watch` 计划：N=10 分钟（`enabled: false`，由用例自己把它拨到「到点」）。 */
async function createWatch(botId: string, prompt = '看下磁盘和队列'): Promise<string> {
  const res = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId, kind: 'watch', every: '10m', enabled: false, timezone: 'UTC', title: 'watch', prompt }),
  });
  assert.equal(res.status, 200, `create failed: ${await res.clone().text()}`);
  return ((await res.json()) as { id: string }).id;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** 把这一档拨到「刚刚到点」（不早于 15 分钟宽限，否则是 `restart-miss` 而不是一次检查）。 */
function makeDue(scheduleId: string, slot: number): void {
  const schedule = platform.db.getScheduledTask(scheduleId)!;
  platform.db.upsertScheduledTask({ ...schedule, enabled: true, nextRunAt: slot });
}

function runsOf(scheduleId: string): { id: string; status: string; result: string; scheduledAt?: number | null }[] {
  return platform.db.listScheduledTaskRuns({ scheduleId }) as never;
}

function checkRunsOf(scheduleId: string) {
  return runsOf(scheduleId).filter((run) => run.id.startsWith('sr_check_'));
}

function mainRunsOf(scheduleId: string) {
  return runsOf(scheduleId).filter((run) => !run.id.startsWith('sr_check_') && run.status !== 'skipped');
}

/**
 * 每条用例开头把**所有**计划的占位列清掉：`MAX_CONCURRENT_SCHEDULED_RUNS` 是全进程级的，上一个用例留下的
 * `running_run_id` / `check_run_id` 会把下一条用例的检查堵在门外（共用同一个临时库）。
 */
function releaseAllSlots(): void {
  for (const row of platform.db.listScheduledTasks()) {
    if (row.runningRunId === null && (row.checkRunId ?? null) === null) continue;
    platform.db.upsertScheduledTask({ ...row, runningRunId: null, checkRunId: null });
  }
}

/** DM 里现在有几条 entry（「有没有新 model run」看它）。 */
async function dmEntries(botId: string): Promise<{ kind: string }[]> {
  const dm = await platform.ensureDmThread(botId);
  const conversation = await platform.harnessInstance.conversation(dm.id, ctx);
  const page = await conversation!.entries({ order: 'ascending' }, 500, undefined, ctx);
  return page.items as unknown as { kind: string }[];
}

async function settle(scheduleId: string, want: (runs: ReturnType<typeof runsOf>) => boolean): Promise<void> {
  await waitFor(() => want(runsOf(scheduleId)), `schedule ${scheduleId} runs to settle`);
}

test('1. routine_complete({ notify: false })：不创建主运行，历史里只有一行检查（summary 记在那一行）', async () => {
  releaseAllSlots();
  const botId = await newBot('watch-silent');
  const scheduleId = await createWatch(botId);
  const before = (await dmEntries(botId)).length;
  reply = { complete: { notify: false, summary: '磁盘 41%，队列为空' } };
  const slot = Date.now();
  makeDue(scheduleId, slot);

  await pumpRoutines(platform);
  await settle(scheduleId, () => checkRunsOf(scheduleId).length === 1 && checkRunsOf(scheduleId)[0]!.status === 'completed');

  const check = checkRunsOf(scheduleId)[0]! as ReturnType<typeof checkRunsOf>[number] & { notify?: boolean };
  assert.equal(check.status, 'completed');
  assert.equal(check.result, '磁盘 41%，队列为空', '不找人的那一轮，summary 照样进执行记录');
  assert.equal(check.notify, false, 'notify 记在检查行上（meta.notify），不是从正文猜的');
  assert.equal(mainRunsOf(scheduleId).length, 0, 'notify=false 不创建主运行');
  assert.equal(platform.db.getScheduledTask(scheduleId)!.runCount, 0, '检查不是一次运行');
  assert.notEqual(platform.db.getScheduledTask(scheduleId)!.nextRunAt, slot, '这一档已经认掉了');
  assert.equal((await dmEntries(botId)).length, before, 'DM 里没有新 model run、也没有卡片');
});

test('1b. 没调收尾工具：空正文不开主运行；有正文（含整段 [SILENT]）开主运行；notify=true 开主运行', async () => {
  releaseAllSlots();
  const botId = await newBot('watch-silent-b');

  const emptyId = await createWatch(botId, '空正文那条');
  reply = '';
  makeDue(emptyId, Date.now());
  await pumpRoutines(platform);
  await settle(emptyId, () => checkRunsOf(emptyId).length === 1 && checkRunsOf(emptyId)[0]!.status === 'completed');
  assert.equal(mainRunsOf(emptyId).length, 0, '没调工具且正文为空 = 不找人');

  // D220：`[SILENT]` 不再是记号。整段写它、又没调收尾工具，就是一段普通正文：fail open，要开主运行。
  releaseAllSlots();
  const markerId = await createWatch(botId, '整段 [SILENT] 那条');
  reply = '[SILENT]';
  makeDue(markerId, Date.now());
  await pumpRoutines(platform);
  await settle(markerId, () => mainRunsOf(markerId).length === 1);
  assert.equal(checkRunsOf(markerId)[0]!.result, '[SILENT]');
  assert.equal(mainRunsOf(markerId).length, 1, '整段 [SILENT] 不再是静默：要开主运行');

  releaseAllSlots();
  const notifyId = await createWatch(botId, 'notify=true 那条');
  reply = { complete: { notify: true, summary: '队列积压 12 条' } };
  makeDue(notifyId, Date.now());
  await pumpRoutines(platform);
  await settle(notifyId, () => mainRunsOf(notifyId).length === 1);
  const check = checkRunsOf(notifyId)[0]! as ReturnType<typeof checkRunsOf>[number] & { notify?: boolean };
  assert.equal(check.result, '队列积压 12 条');
  assert.equal(check.notify, true);
  assert.equal(mainRunsOf(notifyId).length, 1, 'notify=true 开主运行');
});

test('2. 有内容：开主运行，且主运行会话与检查那个短会话是两个会话', async () => {
  releaseAllSlots();
  const botId = await newBot('watch-content');
  const scheduleId = await createWatch(botId);
  reply = '发现异常：队列积压 12 条';
  const slot = Date.now();
  makeDue(scheduleId, slot);

  await pumpRoutines(platform);
  await settle(scheduleId, () => mainRunsOf(scheduleId).length === 1);

  const check = checkRunsOf(scheduleId)[0]! as typeof check & { workerConversationId: string | null };
  const main = mainRunsOf(scheduleId)[0]! as typeof check & { workerConversationId: string | null };
  assert.equal(check.status, 'completed');
  assert.ok(check.result.length > 0);
  assert.notEqual(main.workerConversationId, check.workerConversationId, '主运行不复用检查会话');
  assert.equal(main.scheduledAt, slot, '主运行认领的是这一档');

  // 检查会话是 `kind: 'task'` 的短会话：侧栏（`listThreads()` 只列 dm）看不见它。
  const dmThreads = await platform.listThreads(botId);
  assert.ok(
    !dmThreads.some((thread: { conversationId: string }) => thread.conversationId === check.workerConversationId),
    '检查会话不进 DM 可见面',
  );
});

test('3. 主运行还在跑 + 检查有内容：不开新主运行，记一行 skipped，检查照跑', async () => {
  releaseAllSlots();
  const botId = await newBot('watch-overlap');
  const scheduleId = await createWatch(botId);
  const schedule = platform.db.getScheduledTask(scheduleId)!;
  // 主运行在跑（只要那一列非空；检查必须照跑，不能被它挡住）。
  platform.db.upsertScheduledTask({ ...schedule, runningRunId: 'sr_running_main' });
  reply = '又发现一条新异常';
  const slot = Date.now();
  makeDue(scheduleId, slot);

  await pumpRoutines(platform);
  await settle(scheduleId, () => runsOf(scheduleId).some((run) => run.status === 'skipped'));

  const skipped = runsOf(scheduleId).find((run) => run.status === 'skipped')!;
  assert.equal((skipped as { skipReason?: string }).skipReason, 'overlap', '沿用现有 skipped 口径');
  assert.equal(skipped.scheduledAt, slot);
  assert.equal(checkRunsOf(scheduleId).length, 1, '检查仍然跑了');
  assert.equal(checkRunsOf(scheduleId)[0]!.status, 'completed');
  assert.equal(mainRunsOf(scheduleId).length, 0, '不再开主运行');
});
test('4. 检查抛错：走失败投递，不当作静默', async () => {
  releaseAllSlots();
  const botId = await newBot('watch-fail');
  const scheduleId = await createWatch(botId);
  // 检查那一轮模型直接 500：这是「检查自己挂了」，必须走失败投递，不能静默成一次正常检查。
  failAll = true;
  const slot = Date.now();
  makeDue(scheduleId, slot);

  await pumpRoutines(platform);

  await settle(scheduleId, () => checkRunsOf(scheduleId).length === 1 && checkRunsOf(scheduleId)[0]!.status === 'failed');
  failAll = false;
  const check = checkRunsOf(scheduleId)[0]!;
  assert.equal(check.status, 'failed');
  assert.ok(((check as { error?: string }).error ?? '').length > 0, '失败原因写进历史行');
  assert.equal(mainRunsOf(scheduleId).length, 0, '检查挂了不开主运行');
  // 失败投递：DM 里多出一条 `app.scheduled-report` 卡片（这就是「不是静默」）。
  assert.ok(
    (await dmEntries(botId)).some((entry) => entry.kind === 'app.scheduled-report'),
    '失败走现有投递（卡片），不静默',
  );
});

test('5. 满 3 个并发时检查也占名额：第 4 个等到有位子才跑', async () => {
  releaseAllSlots();
  const botId = await newBot('watch-gate');
  // 三只别的计划占满闸门（只写列，不建运行）。
  for (let index = 0; index < MAX_CONCURRENT_SCHEDULED_RUNS; index += 1) {
    const otherId = await createWatch(botId, `别的计划 ${index}`);
    const other = platform.db.getScheduledTask(otherId)!;
    platform.db.upsertScheduledTask({ ...other, runningRunId: `sr_busy_${index}` });
  }
  const scheduleId = await createWatch(botId);
  reply = '';
  const slot = Date.now();
  makeDue(scheduleId, slot);

  await pumpRoutines(platform);
  assert.equal(checkRunsOf(scheduleId).length, 0, '满员时检查不启动');
  assert.equal(platform.db.getScheduledTask(scheduleId)!.nextRunAt, slot, '这一档没被吞掉，留到下次再看');
  assert.equal(platform.db.getScheduledTask(scheduleId)!.checkRunId ?? null, null);

  // 放开一个名额：再推一次，检查就跑了。
  const busy = platform.db
    .listScheduledTasks({ botId })
    .filter((row: { runningRunId: string | null }) => row.runningRunId?.startsWith('sr_busy_'));
  platform.db.upsertScheduledTask({ ...busy[0]!, runningRunId: null });
  await pumpRoutines(platform);
  await settle(scheduleId, () => checkRunsOf(scheduleId).length === 1);
  assert.equal(checkRunsOf(scheduleId)[0]!.status, 'completed');
});
