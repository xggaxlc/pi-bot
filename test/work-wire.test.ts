/**
 * G4b-wire：五个 `createTask` 换到 `app.work` 之后，行为层面必须成立的那几条。
 *
 * 准绳：[c1g-g4b-plan.md](../../docs/archive/refactor/c1g-g4b-plan.md) §1.5（四处换口的字段对照）、§1.2（各相位的终态写口）、
 * §2（settle 的时机与幂等）、§2.3（`run_count` / `next_run_at` 只动一次）。
 *
 * 分两段：
 *
 * 1. **交付三条口**（`work-delivery.ts`）：假 harness + 记录式 wiring。这里钉的是「形状」，不是业务：
 *    工单回执 `report:<id>[:round]` + dm 卡 `report-copy:`、分身 `subagent-report:`、取消只发 note、
 *    定时取消只结账不 +1。
 * 2. **真 Platform + 本地 SSE provider**（造法与 `test/scheduler-cards.test.ts` 相同）：工单 / 分身 / 定时
 *    三种 kind 各跑一遍，断言终态是 `work_items` 的（`apply` 一次、事件恰一条）、旧三表一行不加、
 *    `run_count` / `next_run_at` 只推一格，重放结算不再推。
 *
 * 墙钟不真等：定时那条用一个 5 分钟的 `every`，`tick()` 前把 `next_run_at` 拨到过去，跑完就断言。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-work-wire-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-work-wire-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

/** 挂住不回的响应：`HOLD-WORK` 的工单会话用它停在「执行中」，好让取消有用武之地。 */
const held = new Set<http.ServerResponse>();

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    if (body.includes('HOLD-WORK')) {
      held.add(res);
      res.on('close', () => held.delete(res));
      return;
    }
    const isWake = body.includes('[定时任务');
    const reply = isWake ? '好的，我看过了。' : 'WIRE-DONE 结论：一切正常。';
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

const ctx = BACKGROUND_CONTEXT;

const { app, platform } = await import('../src/server.js');
const { createWorkDeliveryPorts } = await import('../src/runtime/work-delivery.js');
const { pumpRoutines } = await import('./helpers/routine.js');
type WorkDelivery = import('../src/runtime/work-task.js').WorkDelivery;

const fakeModel = { provider: 'fake', modelId: 'fake-1' };

let botSeq = 0;
async function newBot(): Promise<{ id: string; dm: string }> {
  botSeq += 1;
  const bot = platform.store.createBot({ name: `Wire${botSeq}`, model: fakeModel });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  return { id: bot.id, dm };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

after(async () => {
  for (const res of held) res.destroy();
  held.clear();
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 1. 交付三条口（假 harness）

interface Submitted {
  conversationId: string;
  draft: Record<string, unknown>;
}

function fakeDeliveryWorld(options: { parentTerminal?: boolean } = {}) {
  const submitted: Submitted[] = [];
  const progress: Array<{ workId: string; text: string }> = [];
  const journal: Array<{ text: string; onceKey?: string }> = [];
  const distilled: string[] = [];
  const routine: WorkDelivery[] = [];
  const taskRows: Record<string, Record<string, unknown>> = {};

  const conversation = (conversationId: string) => ({
    submit: async (draft: Record<string, unknown>) => {
      submitted.push({ conversationId, draft });
      return { id: 1 };
    },
  });
  const harness = () => ({
    conversation: async (cid: unknown) => conversation(String(cid)),
  });

  const wiring = {
    db: {
      getTask: (id: string) => taskRows[id],
      listTasks: () => (options.parentTerminal ? [{ taskConversationId: '13', conversationId: '99', status: 'completed' }] : []),
    },
    harness,
    scheduleTaskMemoryDistill: async (taskId: string) => {
      distilled.push(taskId);
    },
    appendJournal: (line: { text: string; onceKey?: string }) => {
      journal.push(line);
      return true;
    },
    setProgress: (workId: string, text: string) => {
      progress.push({ workId, text });
    },
    routine: async (delivery: WorkDelivery) => {
      routine.push(delivery);
    },
  };
  return { wiring, submitted, progress, journal, distilled, routine, taskRows, conversation };
}

const assignmentDelivery = (overrides: Partial<WorkDelivery> = {}): WorkDelivery => ({
  workId: 't1',
  kind: 'assignment',
  botId: 'exec',
  title: '写报表',
  workerConversationId: 'tc1',
  status: 'completed',
  result: '报表好了',
  error: '',
  fromBotId: 'pm',
  originConversationId: '11',
  dmConversationId: '12',
  ...overrides,
});

test('工单终态：一条 report 回执 + 一张 dm 卡 + 进度文案，不写状态', async () => {
  const world = fakeDeliveryWorld();
  world.taskRows['t1'] = { toBotId: 'exec', resumeRound: 0 };
  const ports = createWorkDeliveryPorts(world.wiring as never);

  await ports.terminal(assignmentDelivery());

  const parent = world.submitted.find((s) => s.conversationId === '11')!;
  assert.equal(parent.draft.requestId, 'report:t1', '第 0 轮就是老的 report:<id>，不带轮次');
  assert.equal(parent.draft.type, 'input');
  assert.match(String(parent.draft.content), /报表好了/);

  const card = world.submitted.find((s) => s.conversationId === '12')!;
  assert.equal(card.draft.requestId, 'report-copy:t1');
  assert.equal(card.draft.type, 'write', 'dm 卡是 display-only，不叫醒执行方');
  assert.deepEqual(world.distilled, ['t1'], '完成的工单排一条记忆蒸馏');
  assert.deepEqual(world.progress, [{ workId: 't1', text: '已完成' }]);
});

test('工单续跑轮：回执 id 带轮次（第 1 轮不会复用第 0 轮的死 id）', async () => {
  const world = fakeDeliveryWorld();
  world.taskRows['t1'] = { toBotId: 'exec', resumeRound: 1 };
  const ports = createWorkDeliveryPorts(world.wiring as never);

  await ports.terminal(assignmentDelivery({ status: 'failed', result: '', error: '撞了轮次上限' }));

  assert.deepEqual(
    world.submitted.map((s) => s.draft.requestId),
    ['report:t1:1', 'report-copy:t1:1'],
  );
  assert.deepEqual(world.distilled, [], '失败的工单不蒸馏');
});

test('取消：工单只发一条 note（不叫醒模型），分身什么都不发，定时只结账', async () => {
  const world = fakeDeliveryWorld();
  const ports = createWorkDeliveryPorts(world.wiring as never);

  await ports.cancel(assignmentDelivery({ status: 'cancelled', result: '', error: '' }));
  const note = world.submitted.find((s) => s.conversationId === '11')!;
  assert.equal(note.draft.type, 'write');
  assert.match(JSON.stringify(note.draft.entry), /已取消/);
  assert.deepEqual(world.progress, [{ workId: 't1', text: '已取消' }]);

  world.submitted.length = 0;
  await ports.cancel(assignmentDelivery({ kind: 'subagent', status: 'cancelled' }));
  assert.deepEqual(world.submitted, [], '分身的取消不发东西（旧 abort 也不发）');
});

test('分身终态：回执进父会话；父工单已终态就丢掉这条 follow-up', async () => {
  const world = fakeDeliveryWorld();
  const ports = createWorkDeliveryPorts(world.wiring as never);
  const delivery = assignmentDelivery({
    kind: 'subagent',
    workId: 'sa1',
    parentConversationId: '13',
    originConversationId: undefined,
    dmConversationId: undefined,
  });

  await ports.terminal(delivery);
  const parent = world.submitted.find((s) => s.conversationId === '13')!;
  assert.equal(parent.draft.requestId, 'subagent-report:sa1');
  assert.equal(world.journal.length, 1);
  assert.match(world.journal[0]!.text, /分身「写报表」完成/);

  const terminalWorld = fakeDeliveryWorld({ parentTerminal: true });
  const terminalPorts = createWorkDeliveryPorts(terminalWorld.wiring as never);
  await terminalPorts.terminal(delivery);
  assert.deepEqual(terminalWorld.submitted, [], '父工单已终态：一条都不发');
});

test('定时运行的终态只走 routine 口（不在这里发工单回执）', async () => {
  const world = fakeDeliveryWorld();
  const ports = createWorkDeliveryPorts(world.wiring as never);

  await ports.terminal(
    assignmentDelivery({ kind: 'routine_run', workId: 'sr1', runId: 'sr1', scheduleId: 'st1', status: 'completed' }),
  );
  assert.equal(world.routine.length, 1);
  assert.deepEqual(world.submitted, []);
});

// ------------------------------------------------------------------ 2. 真 Platform：三种 kind + 取消

/** 事件表里某一行的事件键（顺序按 id）。 */
function eventKeys(workId: string): string[] {
  const rows = platform.db.db
    .prepare('SELECT event_key FROM work_item_events WHERE work_id = ? ORDER BY id')
    .all(workId) as { event_key: string }[];
  return rows.map((row) => row.event_key);
}

/** 旧三表还在不在、里面有没有新行（步骤 7 之前不 DROP；`C1-f2` 之后热路径不写它们）。 */
function legacyRows(table: string): number {
  const exists = platform.db.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name?: string } | undefined;
  if (!exists) return 0;
  return Number((platform.db.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: unknown }).n);
}

test('工单：终态进 work_items（事件一条），旧 tasks 表一行不加，回执回到派单方', async () => {
  const pm = await newBot();
  const exec = await newBot();
  const dispatched = await platform.assignTask({
    fromConversationId: pm.dm,
    toBotId: exec.id,
    title: 'wire 工单',
    spec: 'WIRE-ASSIGN 把结论写在工单会话里',
  });
  assert.equal(dispatched.ok, true, dispatched.message);
  const taskId = dispatched.task!.id;

  await waitFor(() => platform.db.getTask(taskId)?.status === 'completed', 'the work order completes');
  // H4b：可合并终态的父会话回执由刷桶器在窗口之后交（D172）。测试不能真等 60 秒，把窗口拨过去。
  await platform.flushReceiptBatches({ now: Date.now() + 130_000 });

  const row = platform.db.getTask(taskId)!;
  assert.equal(row.status, 'completed');
  assert.ok(row.taskConversationId, 'open 写了工单会话');
  assert.deepEqual(eventKeys(taskId), ['terminal:completed'], 'queued→running 不写事件，终态恰一条');
  assert.equal(legacyRows('tasks'), 0, '旧 tasks 表不加行');

  const parentText = (await platform.transcript(pm.dm)).map((entry) => entry.text).join('\n');
  assert.match(parentText, /WIRE-DONE/, '回执正文到了派单方会话');
});

test('分身：终态进 work_items（事件一条），旧 subagent_runs 表一行不加', async () => {
  const bot = await newBot();
  const spawned = await platform.work.spawnSubagent({
    conversationId: bot.dm,
    spec: 'WIRE-SUBAGENT 查一下',
    title: 'wire 分身',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const runId = spawned.runId!;

  await waitFor(() => platform.db.getSubagent(runId)?.status === 'completed', 'the subagent completes');
  await platform.flushReceiptBatches({ now: Date.now() + 130_000 });

  assert.equal(platform.db.getSubagent(runId)!.status, 'completed');
  assert.deepEqual(eventKeys(runId), ['terminal:completed']);
  assert.equal(legacyRows('subagent_runs'), 0, '旧 subagent_runs 表不加行');
  const parentText = (await platform.transcript(bot.dm)).map((entry) => entry.text).join('\n');
  assert.match(parentText, /WIRE-DONE/);
});

test('定时运行：claim 推一次、settle 不再推第二格；重放结算一个数都不动', async () => {
  const bot = await newBot();
  const res = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      botId: bot.id,
      title: 'wire 定时',
      prompt: '看看服务',
      kind: 'every',
      every: '5m',
      timezone: 'UTC',
      enabled: true,
    }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const scheduleId = ((await res.json()) as { id: string }).id;

  // 把这一格拨到过去，让 tick() 用**计划触发**那条路启动（手动触发不推进 next_run_at）。
  platform.db.db.prepare('UPDATE scheduled_tasks SET next_run_at = ? WHERE id = ?').run(Date.now() - 1_000, scheduleId);
  await pumpRoutines(platform);

  const claimed = platform.db.getScheduledTask(scheduleId)!;
  const runId = claimed.runningRunId!;
  assert.ok(runId, 'tick 认领了这一格');
  const afterClaim = claimed.nextRunAt;
  assert.ok(afterClaim !== null && afterClaim > Date.now(), 'next_run_at 在 claim 时就推到了未来');

  await waitFor(() => platform.db.getScheduledTaskRun(runId)?.status === 'completed', 'the scheduled run completes');

  const settled = platform.db.getScheduledTask(scheduleId)!;
  assert.equal(settled.runCount, 1, 'run_count 只 +1');
  assert.equal(settled.nextRunAt, afterClaim, 'settle 的兜底重算看到下一格已在未来，不再推');
  assert.equal(settled.runningRunId, null, '坑让出来了');
  assert.deepEqual(eventKeys(runId), ['terminal:completed'], '运行行的终态是 apply 写的');
  assert.equal(legacyRows('scheduled_task_runs'), 0, '旧 scheduled_task_runs 表不加行');

  // 重放：同一份 info 再结一次，账一个数不动（§2.3 第 3 步 already）。
  const replay = await platform.scheduler.settleWorkRun({
    scheduleId,
    runId,
    status: 'completed',
    trigger: 'scheduled',
    result: platform.db.getScheduledTaskRun(runId)!.result,
    error: '',
  });
  assert.equal(replay.already, true);
  assert.equal(platform.db.getScheduledTask(scheduleId)!.runCount, 1);
  assert.equal(platform.db.getScheduledTask(scheduleId)!.nextRunAt, afterClaim);
});

test('取消定时运行：清坑、run_count 不动（取消不是「这一格跑完了」）', async () => {
  const bot = await newBot();
  const res = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      botId: bot.id,
      title: 'wire 取消',
      prompt: 'HOLD-WORK 慢慢跑',
      kind: 'every',
      every: '5m',
      timezone: 'UTC',
      enabled: false,
    }),
  });
  assert.equal(res.status, 200);
  const scheduleId = ((await res.json()) as { id: string }).id;

  const started = await platform.triggerScheduledTaskNow(scheduleId);
  assert.equal(started.ok, true);
  const runId = started.run!.id;
  const beforeCount = platform.db.getScheduledTask(scheduleId)!.runCount;

  // 等执行会话真的开跑（挂住的那一轮），再取消：走 `app.work` 的 abort 相。
  await waitFor(() => platform.db.getScheduledTaskRun(runId)?.workerConversationId !== null, 'the worker starts');
  const cancelled = await platform.cancelScheduledTaskRun(scheduleId);
  assert.equal(cancelled.ok, true, cancelled.message);

  await waitFor(() => platform.db.getScheduledTaskRun(runId)?.status === 'cancelled', 'the run is cancelled');

  const afterCancel = platform.db.getScheduledTask(scheduleId)!;
  assert.equal(afterCancel.runCount, beforeCount, '取消不 +1');
  assert.equal(afterCancel.runningRunId, null);
  // `cancelCurrentRun` 自己也会写运行行（旧写口，先于延后执行的 abort 相），所以这次 apply 可能 0 行：
  // 事件只能是 `cancel` 或者没有，绝不能是别的终态键。
  assert.ok(eventKeys(runId).every((key) => key === 'cancel'), eventKeys(runId).join(','));
  assert.equal(legacyRows('scheduled_task_runs'), 0);
});

test('取消工单：终态 cancelled 写进 work_items，旧 tasks 表一行不加', async () => {
  const pm = await newBot();
  const exec = await newBot();
  const dispatched = await platform.assignTask({
    fromConversationId: pm.dm,
    toBotId: exec.id,
    title: 'wire 取消工单',
    spec: 'HOLD-WORK 这一轮不要结束',
  });
  assert.equal(dispatched.ok, true, dispatched.message);
  const taskId = dispatched.task!.id;

  await waitFor(() => platform.db.getTask(taskId)?.taskConversationId != null, 'the work-order session exists');
  await platform.cancelTask({ taskId, reason: '不做了', fromBotId: pm.id });

  await waitFor(() => platform.db.getTask(taskId)?.status === 'cancelled', 'the work order is cancelled');
  // abort 相的 invocation 在 run invocation 结束后才开始（pi-durable 的 abort 语义），所以取消 note 是**稍后**到的。
  await waitFor(
    async () => (await platform.transcript(pm.dm)).some((entry) => entry.text.includes('已取消')),
    'the cancel note arrives',
  );

  // 同上：`cancelTask` 的旧写口先落 cancelled 时，abort 相的 apply 命中 0 行，事件只能是 `cancel` 或没有。
  assert.ok(eventKeys(taskId).every((key) => key === 'cancel'), eventKeys(taskId).join(','));
  assert.equal(legacyRows('tasks'), 0);

  const parentText = (await platform.transcript(pm.dm)).map((entry) => entry.text).join('\n');
  assert.match(parentText, /已取消/, '派单方看到一条取消 note');
});
