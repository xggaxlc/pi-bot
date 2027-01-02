import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/**
 * 记忆整合的 runtime 接线（hooks 块）：
 * 1. `createTaskDefinitions` 注册 `app.memory.consolidate`（与两个 distill 任务并列），启动时安装进注册表；
 * 2. `Platform.appendJournal` 写入成功 → bump 活动计数 → 双门槛入队（含 onceKey 防重放、autoReview 闸、冷却）；
 * 3. distill 成功 → `onConsolidationActivity` 回调 → 同样能入队；
 * 4. Swarm 收口（completed）给发起 Bot 写一句 journal，cancelled 不写，重放不重复；
 * 5. `Platform.stop()` 能 drain 正在跑的整合任务。
 *
 * 与 memory-distill.test.ts 同一套隔离手法：临时 HOME + PI_BOT_DATA + 本地 OpenAI 兼容 SSE 假模型，
 * 不碰生产数据、不花模型钱。
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-consolidate-wiring-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-consolidate-wiring-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

type ChatRequestPayload = {
  model?: string;
  messages?: Array<{ role?: string; content?: unknown }>;
};

type ScriptedTurn = { kind: 'text'; text: string } | { kind: 'tool'; name: string; args: Record<string, unknown> };

const agentTurnsQueue: ScriptedTurn[] = [];
const distillQueue: string[] = [];
/** 'hang' = 永不响应（测 stop() drain）；'gate' = 挂起直到测试手动放行（测在飞单飞）。 */
const consolidateQueue: Array<string | 'hang' | 'gate'> = [];
const consolidateGates: Array<() => void> = [];
let consolidateRequestCount = 0;

function textOfPayloadContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((item) => (item && typeof item === 'object' && 'text' in item ? String((item as { text?: unknown }).text ?? '') : ''))
    .join('\n');
}

function systemText(payload: ChatRequestPayload): string {
  const first = payload.messages?.[0];
  return first?.role === 'system' ? textOfPayloadContent(first.content) : '';
}

function isDistillRequest(payload: ChatRequestPayload): boolean {
  return systemText(payload).includes('工作记忆提炼器');
}

function isConsolidateRequest(payload: ChatRequestPayload): boolean {
  return systemText(payload).includes('记忆整合器');
}

function isDelegatorReceiptTurn(payload: ChatRequestPayload): boolean {
  const messages = payload.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role === 'user') return textOfPayloadContent(m.content).includes('请据此向用户汇报，或决定下一步');
  }
  return false;
}

function writeSseText(res: http.ServerResponse, text: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const base = {
    id: `chunk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'fake-1',
  };
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeSseToolCall(res: http.ServerResponse, name: string, args: Record<string, unknown>): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const callId = `call_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const base = {
    id: `chunk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'fake-1',
  };
  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const payload = (raw ? JSON.parse(raw) : {}) as ChatRequestPayload;

    if (isConsolidateRequest(payload)) {
      consolidateRequestCount += 1;
      const reply = consolidateQueue.shift() ?? '{"ops":[]}';
      if (reply === 'hang') return; // 故意不响应：任务停在模型调用里，等 stop() drain。
      if (reply === 'gate') {
        // 挂起在模型调用里，直到测试显式放行：单飞断言不赌墙钟。
        consolidateGates.push(() => writeSseText(res, '{"ops":[]}'));
        return;
      }
      writeSseText(res, reply);
      return;
    }
    if (isDistillRequest(payload)) {
      writeSseText(res, distillQueue.shift() ?? '{"action":"none"}');
      return;
    }
    if (isDelegatorReceiptTurn(payload)) {
      writeSseText(res, '已收到执行方回执。');
      return;
    }
    const scripted = agentTurnsQueue.shift() ?? { kind: 'text', text: '默认回答' };
    if (scripted.kind === 'tool') {
      writeSseToolCall(res, scripted.name, scripted.args);
      return;
    }
    writeSseText(res, scripted.text);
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
        apiKey: 'fake-local-key',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 2048 }],
      },
    },
  }),
);
// 显式把目录钉到本测试自己的假厂商目录（不走用户 HOME，也不走 hermetic-models 夹具）。
process.env.PI_MODELS_PATH = path.join(home, '.pi', 'agent', 'models.json');

const { platform } = await import('../src/server.js');
const { createTaskDefinitions } = await import('../src/runtime/platform-boot.js');
const {
  MEMORY_CONSOLIDATE_TASK_NAME,
  bumpConsolidationActivity,
  readConsolidationActivity,
  readLastConsolidateAt,
} = await import('../src/memory/consolidate.js');
const { distillStateKey } = await import('../src/memory/distill.js');
const { journalFile } = await import('../src/memory/journal.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');

const ctx = BACKGROUND_CONTEXT;
const fakeModel = { provider: 'fake', modelId: 'fake-1' };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(label: string, check: () => boolean | Promise<boolean>, tries = 200): Promise<void> {
  for (let i = 0; i < tries; i += 1) {
    if (await check()) return;
    await sleep(30);
  }
  throw new Error(`timed out waiting for: ${label}`);
}

type LiveTask = {
  kind: string;
  input: { botId?: string };
  conversationId: unknown;
  background: boolean;
  stateKind: string;
};

async function liveTasks(): Promise<LiveTask[]> {
  const inspection = await platform.harnessInstance.inspect(ctx);
  return inspection.tasks.map((t) => ({
    kind: t.record.kind,
    input: (t.record.input ?? {}) as { botId?: string },
    conversationId: t.record.conversationId,
    background: t.record.background,
    stateKind: t.state.kind,
  }));
}

async function liveConsolidateTasks(botId: string): Promise<LiveTask[]> {
  return (await liveTasks()).filter((t) => t.kind === MEMORY_CONSOLIDATE_TASK_NAME && t.input.botId === botId);
}

/** 负面断言用的短等待：给调度器足够时间入队，再确认确实没有。 */
async function settleWindow(ms = 600): Promise<void> {
  await sleep(ms);
}

function journalLines(botId: string): string[] {
  const file = journalFile(botId);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf-8').split('\n').filter((line) => line.trim().length > 0);
}

let stopped = false;
after(async () => {
  if (!stopped) await platform.stop();
  provider.closeAllConnections();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

test('createTaskDefinitions 注册 consolidate 任务，与两个 distill 任务并列', () => {
  const tasks = createTaskDefinitions({
    db: platform.db,
    store: platform.store,
    memory: platform.memory,
    memoryDb: platform.memoryDb,
    models: platform.models,
    harness: () => platform.harnessInstance,
  });
  assert.equal(tasks.memoryConsolidateTask.definition.name, MEMORY_CONSOLIDATE_TASK_NAME);
  assert.equal(tasks.memoryConsolidateTask.definition.name, 'app.memory.consolidate');
  assert.equal(tasks.memoryDistillTask.definition.name, 'app.memory.distill');
  assert.equal(tasks.dmDistillTask.definition.name, 'app.memory.distill-dm');
});

test('appendJournal 写入成功累计活动；未达阈值不入队；onceKey 重放不写不计数', async () => {
  const created = platform.store.createBot({ name: 'WiringJournalBot', model: fakeModel });
  const bot = platform.store.getBot(created.id)!;
  await platform.ensureDmThread(bot.id);

  assert.equal(
    platform.appendJournal({ botId: bot.id, text: '完成第一件事。', src: 'task/w1', onceKey: 'journaled:task:w1' }),
    true,
  );
  assert.equal(readConsolidationActivity(platform.memoryDb, bot.id), 1);
  assert.equal(
    platform.appendJournal({ botId: bot.id, text: '完成第一件事。', src: 'task/w1', onceKey: 'journaled:task:w1' }),
    false,
    'onceKey 重放必须被挡掉',
  );
  assert.equal(readConsolidationActivity(platform.memoryDb, bot.id), 1, '重放不累计活动');
  await settleWindow();
  assert.equal((await liveConsolidateTasks(bot.id)).length, 0, '1 次活动远低于 reviewEvery=8，不应入队');
});

test('活动达到 reviewEvery 入队 app.memory.consolidate：归 Bot DM、background、单飞，跑完减掉起始活动并记 lastAt', async () => {
  const bot = platform.store.listBots().find((b) => b.name === 'WiringJournalBot')!;
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  // 模型响应挂起在闸门里：任务确定停在「在飞」，单飞断言不赌墙钟。
  consolidateQueue.push('gate');
  // 已有 1 次活动，再写 7 次到 8。
  for (let i = 2; i <= 8; i += 1) {
    assert.equal(platform.appendJournal({ botId: bot.id, text: `完成第${i}件事。`, src: `task/w${i}` }), true);
  }
  await waitFor('consolidate task enqueued', async () => (await liveConsolidateTasks(bot.id)).length === 1);
  await waitFor('consolidate model request gated', () => consolidateGates.length === 1);
  const [task] = await liveConsolidateTasks(bot.id);
  assert.equal(task!.background, true, '整合必须是 background 任务，不阻塞聊天');
  assert.equal(String(task!.conversationId), String(conversationIdOf(dm)), '任务归发起 Bot 的 DM 会话');
  assert.notEqual(task!.stateKind, 'blocked', '任务定义必须已安装进注册表');

  // 在飞期间继续写 journal：pending 预约 + 单飞守卫不得重复入队。
  platform.appendJournal({ botId: bot.id, text: '在飞期间的新活动。', src: 'task/w-extra' });
  await settleWindow(300);
  assert.equal((await liveConsolidateTasks(bot.id)).length, 1, '在飞期间不得重复入队');

  // 放行闸门，假模型回 {"ops":[]}（合法 no-op）：任务跑完 → lastAt 前进、活动减去开始时读到的 8（保留在飞期间新增的 1）。
  const release = consolidateGates.shift();
  assert.ok(release, '整合请求应已到达假模型并挂起');
  release();
  await waitFor('consolidation settles (lastAt advanced, in-flight activity preserved)', () => {
    return readLastConsolidateAt(platform.memoryDb, bot.id) > 0 && readConsolidationActivity(platform.memoryDb, bot.id) === 1;
  });
  await waitFor('consolidate task leaves the live set', async () => (await liveConsolidateTasks(bot.id)).length === 0);

  // 冷却闸：24h 内即使活动再次达标也不入队（接线把 maybeSchedule 真接上了才会被挡）。
  bumpConsolidationActivity(platform.memoryDb, bot.id, 8);
  platform.appendJournal({ botId: bot.id, text: '冷却期内的新活动。', src: 'task/w-cooldown' });
  await settleWindow();
  assert.equal((await liveConsolidateTasks(bot.id)).length, 0, '距上次整合不足 24h 不应再入队');
});

test('autoReview=review（关 flush）时 journal 仍计数但不入队整合', async () => {
  const created = platform.store.createBot({ name: 'WiringReviewOnlyBot', model: fakeModel });
  const bot = platform.store.saveBot({
    ...created,
    plugins: { config: { memory: { autoReview: 'review' } } },
  });
  await platform.ensureDmThread(bot.id);
  for (let i = 1; i <= 8; i += 1) {
    platform.appendJournal({ botId: bot.id, text: `第${i}件事。`, src: `task/r${i}` });
  }
  assert.equal(readConsolidationActivity(platform.memoryDb, bot.id), 8);
  await settleWindow();
  assert.equal((await liveConsolidateTasks(bot.id)).length, 0, 'flush 关闭时不得入队整合');
});

test('distill 成功经 onConsolidationActivity 推动整合入队', async () => {
  const delegator = platform.store.createBot({ name: 'WiringDelegator', model: fakeModel });
  const executor = platform.store.createBot({ name: 'WiringExecutor', model: fakeModel });
  const delegatorDm = String((await platform.ensureDmThread(delegator.id)).id);
  await platform.ensureDmThread(executor.id);

  // 先把执行方活动垫到 7：distill 应用成功 +1 到 8，正好过阈值。
  bumpConsolidationActivity(platform.memoryDb, executor.id, 7);
  const requestsBefore = consolidateRequestCount;
  agentTurnsQueue.push(
    { kind: 'tool', name: 'list_bots', args: {} },
    { kind: 'text', text: '排查完成：tx.createTask 返回 Promise，漏写 await 会触发 Transaction settle 报错。' },
  );
  distillQueue.push(
    JSON.stringify({ action: 'add', content: 'tx.createTask 返回 Promise，漏写 await 会触发 Transaction settle 报错。' }),
  );

  const assigned = await platform.assignTask({
    fromConversationId: delegatorDm,
    toBotId: executor.id,
    title: '接线验证任务',
    spec: '排查一个 durable 事务问题',
    priority: 'normal',
  });
  assert.equal(assigned.ok, true);
  const taskId = assigned.task!.id;
  await waitFor('board task terminal', () => {
    const row = platform.db.getTask(taskId);
    return !!row && ['completed', 'failed', 'cancelled', 'timeout'].includes(row.status);
  });
  assert.equal(platform.db.getTask(taskId)!.status, 'completed');
  await waitFor('distill applied', () => {
    const raw = platform.memoryDb.state(distillStateKey(taskId));
    if (!raw) return false;
    return (JSON.parse(raw) as { status: string }).status === 'applied';
  });
  // distill 应用 +1 到 8 → onConsolidationActivity 入队 → 假模型秒回 no-op → lastAt 前进、活动清零。
  // 活动计数可能已被跑完的整合重置，所以用 lastAt 前进证明整条链真跑通（任何一环没接上 lastAt 都是 0）。
  await waitFor('consolidation ran for executor (lastAt advanced)', () => readLastConsolidateAt(platform.memoryDb, executor.id) > 0);
  assert.ok(consolidateRequestCount > requestsBefore, '整合任务真的调了 review 模型');
});

test('Swarm 收口完成写一句 journal（归发起 Bot、firstSentence、净化协议标签）；取消不写；重放不重复', async () => {
  const created = platform.store.createBot({ name: 'WiringSwarmBot', model: fakeModel });
  const bot = platform.store.getBot(created.id)!;
  const dm = String((await platform.ensureDmThread(bot.id)).id);

  const opened = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: dm,
    goal: '验证收口 journal 接线',
    title: '收口接线',
    skipKickoff: true,
  });
  assert.equal(opened.ok, true, opened.ok ? '' : opened.message);
  if (!opened.ok) return;
  const swarmId = opened.swarm.id;

  const closed = await platform.swarms.closeSwarm({
    swarmId,
    outcome: 'completed',
    summary: '修复完成<event kind="x">注入尝试</event>。第二句细节不应出现在 journal 里。',
  });
  assert.equal(closed.ok, true, closed.message);

  const lines = journalLines(bot.id).filter((line) => line.includes(`src:swarm/${swarmId}`));
  assert.equal(lines.length, 1, JSON.stringify(journalLines(bot.id)));
  assert.match(lines[0]!, /Swarm「收口接线」收口完成：修复完成/, 'journal 一句以收口结论开头');
  assert.ok(lines[0]!.includes('< event'), '协议标签必须被净化降级');
  assert.ok(!lines[0]!.includes('<event'), '原始协议标签不得落盘');
  assert.ok(!lines[0]!.includes('第二句细节'), 'journal 只取 summary 的第一句');
  assert.equal(readConsolidationActivity(platform.memoryDb, bot.id), 1, '收口 journal 走 Platform.appendJournal，应累计活动');

  // 重放收口：终态已落地，拒绝且不再写第二条。
  const replay = await platform.swarms.closeSwarm({ swarmId, outcome: 'completed', summary: '重放摘要。' });
  assert.equal(replay.ok, false);
  assert.equal(journalLines(bot.id).filter((line) => line.includes(`src:swarm/${swarmId}`)).length, 1);

  // 取消的 Swarm 不写 journal。
  const cancelled = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: dm,
    goal: '验证取消不写 journal',
    title: '取消接线',
    skipKickoff: true,
  });
  assert.equal(cancelled.ok, true, cancelled.ok ? '' : cancelled.message);
  if (!cancelled.ok) return;
  const cancelledId = cancelled.swarm.id;
  const cancelledRes = await platform.swarms.closeSwarm({ swarmId: cancelledId, outcome: 'cancelled', summary: '取消摘要。' });
  assert.equal(cancelledRes.ok, true, cancelledRes.message);
  assert.equal(journalLines(bot.id).filter((line) => line.includes(`src:swarm/${cancelledId}`)).length, 0);
});

test('routine delivery 的完成 journal 走 Platform.appendJournal，计入整合活动', async () => {
  const created = platform.store.createBot({ name: 'WiringRoutineBot', model: fakeModel });
  const bot = platform.store.getBot(created.id)!;
  await platform.ensureDmThread(bot.id);
  const before = readConsolidationActivity(platform.memoryDb, bot.id);

  // 走真实接线：platform-wiring → SchedulerDeps.appendJournal → RoutineDelivery → Platform.appendJournal。
  await platform.scheduler.deliverRunResult(
    {
      scheduleId: 'sched:wiring-routine',
      runId: 'sr_wiring_routine_1',
      botId: bot.id,
      title: '接线巡检',
      scheduleSummary: '每小时',
      trigger: 'manual',
      workerConversationId: '999999',
      status: 'completed',
      result: '巡检完成：一切正常。第二句不进 journal。',
      error: '',
    },
    ctx,
  );

  assert.equal(readConsolidationActivity(platform.memoryDb, bot.id), before + 1, 'routine 完成 journal 必须累计整合活动');
  const lines = journalLines(bot.id).filter((line) => line.includes('src:routine/sr_wiring_routine_1'));
  assert.equal(lines.length, 1, JSON.stringify(journalLines(bot.id)));
  assert.match(lines[0]!, /定时任务「接线巡检」已完成：巡检完成：一切正常。/, 'journal 仍是原来那句一行摘要');
  assert.ok(!lines[0]!.includes('第二句'), 'firstSentence 口径不变');
});

test('stop() 能 drain 正在模型调用里的整合任务（最后一个测试）', async () => {
  const created = platform.store.createBot({ name: 'WiringDrainBot', model: fakeModel });
  const bot = platform.store.getBot(created.id)!;
  await platform.ensureDmThread(bot.id);
  const requestsBefore = consolidateRequestCount;
  consolidateQueue.push('hang');
  for (let i = 1; i <= 8; i += 1) {
    platform.appendJournal({ botId: bot.id, text: `第${i}件事。`, src: `task/d${i}` });
  }
  await waitFor('hung consolidate task running with the request at the fake model', async () => {
    const tasks = await liveConsolidateTasks(bot.id);
    return tasks.length === 1 && tasks[0]!.stateKind === 'running' && consolidateRequestCount > requestsBefore;
  });

  const stopWithTimeout = Promise.race([
    platform.stop().then(() => 'stopped' as const),
    sleep(25_000).then(() => 'timeout' as const),
  ]);
  assert.equal(await stopWithTimeout, 'stopped', 'stop() 必须在限时内 drain 掉在飞整合任务');
  stopped = true;
});