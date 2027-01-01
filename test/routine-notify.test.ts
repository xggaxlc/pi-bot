/**
 * D220：定时任务结构化收尾（`routine_complete`）+ 送达档 `if_needed`，删除 `[SILENT]`。
 *
 * | # | 用例 | 期望 |
 * |---|---|---|
 * | 1 | 投递真值表 / 在途判定（纯函数） | 失败必投；`notify` 优先；没调工具看正文是否为空；不认 `[SILENT]` |
 * | 2 | `routine_complete` 工具 | 只在 `sched:` 执行会话里可用；参数不合法拒绝；只进 worker 请求体 |
 * | 3 | `notify:false` | 执行记录有 summary，DM 零条目，不叫醒 |
 * | 4 | `if_needed` + `notify:true` | 卡片（`deliver: if_needed`）+ 叫醒；叫醒提示词说「修复在主对话 / 后台」 |
 * | 5 | 上一次叫醒的跟进还在跑 | 新巡检照跑、写历史，但不发卡片、不叫醒，回执 waived；跟进结束后恢复投递 |
 * | 6 | 主对话在聊别的 | 不算在途：照常投递 |
 * | 7 | 空气泡 | 只有空白的 assistant 正文不渲染；流式占位气泡照常画 |
 * | 8 | 三档 UI 文案 | 弹窗、设置页、汇报卡片三处都分得开 |
 * | 9 | 没有 `[SILENT]` 残留 | src / prompts 里没有这个记号的特判 |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-routine-notify-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-routine-notify-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_BOT_TEST = '1';

import { h, importWeb, installSsrDialogPortal, renderUi, repoRoot } from './helpers/web.js';

installSsrDialogPortal();

/** worker（请求体里有 `routine_complete`）这一轮怎么收尾。 */
let workerPlan: { notify: boolean; summary: string } = { notify: false, summary: '一切正常' };
/** 为 true 时，叫醒那一轮（最后一条 user 消息以 `<event kind="routine_wake"` 开头）挂起不答。 */
let holdWake = false;
/** 为 true 时，最后一条 user 消息带 `CHAT-HOLD` 的 DM 回合挂起不答。 */
let holdChat = false;
const held: (() => void)[] = [];
const requests: { tools: string[]; lastUser: string }[] = [];

const lastUserText = (body: { messages?: { role?: string; content?: unknown }[] }): string => {
  const users = (body.messages ?? []).filter((message) => message.role === 'user');
  const content = users.at(-1)?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => (part as { text?: string }).text ?? '').join('\n');
  return '';
};

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
      tools?: { function?: { name?: string } }[];
      messages?: { role?: string; content?: unknown }[];
    };
    const tools = (body.tools ?? []).map((tool) => tool.function?.name ?? '');
    const lastUser = lastUserText(body);
    requests.push({ tools, lastUser });
    const send = (delta: Record<string, unknown>, finish: string) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = { id: `c-${requests.length}`, object: 'chat.completion.chunk', created: 0, model: 'fake-1' };
      res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };
    const afterTool = body.messages?.at(-1)?.role === 'tool';
    if (tools.includes('routine_complete')) {
      if (afterTool) return send({ content: '' }, 'stop');
      return send(
        {
          content: '',
          tool_calls: [
            {
              index: 0,
              id: `call_${requests.length}`,
              type: 'function',
              function: { name: 'routine_complete', arguments: JSON.stringify(workerPlan) },
            },
          ],
        },
        'tool_calls',
      );
    }
    const respond = () => send({ content: '收到，我来处理。' }, 'stop');
    if ((holdWake && lastUser.startsWith('<event kind="routine_wake"')) || (holdChat && lastUser.includes('CHAT-HOLD'))) {
      held.push(respond);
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
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const outcome = await import('../src/runtime/routines/outcome.js');
const { pumpRoutines } = await import('./helpers/routine.js');
const { getReceiptForWork } = await import('../src/runtime/delivery/receipt-outbox-store.js');

const ctx = BACKGROUND_CONTEXT;
const fakeModel = { provider: 'fake', modelId: 'fake-1' };

after(async () => {
  while (held.length > 0) held.shift()!();
  await platform.stop();
  provider.closeAllConnections();
  provider.close();
});

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function newBot(name: string): Promise<{ botId: string; dmId: string }> {
  const bot = platform.store.createBot({ name, model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  return { botId: bot.id, dmId: String(dm.id) };
}

async function createSchedule(botId: string, title: string): Promise<{ id: string; deliver: string }> {
  const res = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId, title, prompt: '看一眼队列', kind: 'every', every: '30m', enabled: false, timezone: 'UTC' }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()) as { id: string; deliver: string };
}

type Run = {
  id: string;
  status: string;
  result: string;
  notify?: boolean;
  wakeRequestedAt?: number;
  followUpSuppressedBy?: string;
  notifiedAt: number | null;
  workerConversationId: string | null;
};
const runsOf = (scheduleId: string): Run[] => platform.db.listScheduledTaskRuns({ scheduleId }) as never;

/** 把计划拨到「刚刚到点」，推一次，等这一档的运行收尾（计划自动触发 = `trigger: 'scheduled'`）。 */
async function runScheduled(scheduleId: string): Promise<Run> {
  const before = new Set(runsOf(scheduleId).map((run) => run.id));
  const schedule = platform.db.getScheduledTask(scheduleId)!;
  platform.db.upsertScheduledTask({ ...schedule, enabled: true, nextRunAt: Date.now() - 50 });
  await pumpRoutines(platform);
  let fresh: Run | undefined;
  await waitFor(() => {
    fresh = runsOf(scheduleId).find((run) => !before.has(run.id) && run.status !== 'running' && run.status !== 'skipped');
    return fresh !== undefined && platform.db.getScheduledTask(scheduleId)!.runningRunId === null;
  }, `run of ${scheduleId} settles`);
  platform.db.upsertScheduledTask({ ...platform.db.getScheduledTask(scheduleId)!, enabled: false });
  return runsOf(scheduleId).find((run) => run.id === fresh!.id)!;
}

async function dmEntryCount(dmId: string): Promise<number> {
  const conversation = await platform.harnessInstance.conversation(dmId, ctx);
  const page = await conversation!.entries({ order: 'ascending' }, 500, undefined, ctx);
  return page.items.length;
}

async function cardsFor(dmId: string, runId: string) {
  return (await platform.transcript(dmId)).filter(
    (entry: { role: string; runId?: string }) => entry.role === 'scheduled-report' && entry.runId === runId,
  ) as { deliver?: string; text?: string }[];
}

const receiptOf = (runId: string): unknown => getReceiptForWork(platform.db.db, runId)?.status ?? 'silent';

const wakesFor = (scheduleId: string) =>
  requests.filter((request) => request.lastUser.startsWith('<event kind="routine_wake"') && request.lastUser.includes(scheduleId));

// ------------------------------------------------------------------ 1. 纯函数

test('1. 投递真值表与在途判定', () => {
  const { shouldDeliverRunResult, followUpInFlight, readRoutineCompletion, spawnedWorkIdsOf } = outcome;
  for (const status of ['failed', 'timeout', 'cancelled'] as const) {
    assert.equal(shouldDeliverRunResult(status, '', false), true, `${status} 一定投递`);
  }
  assert.equal(shouldDeliverRunResult('completed', '有字', false), false);
  assert.equal(shouldDeliverRunResult('completed', '', true), true);
  assert.equal(shouldDeliverRunResult('completed', ' \n '), false);
  assert.equal(shouldDeliverRunResult('completed', '无待处理反馈'), true, '不猜句子');
  assert.equal(shouldDeliverRunResult('completed', '[SILENT]'), true, '[SILENT] 只是普通正文');

  const toolResult = (toolName: string, details: unknown, isError = false) => ({
    model: [{ role: 'toolResult', toolName, details, isError }],
  });
  assert.equal(readRoutineCompletion([]), undefined);
  assert.deepEqual(
    readRoutineCompletion([
      toolResult('routine_complete', { notify: true, summary: '第一次' }),
      toolResult('routine_complete', { notify: false, summary: ' 最后一次 ' }),
      toolResult('routine_complete', { notify: true, summary: '报错的那次' }, true),
      toolResult('routine_complete', { notify: 'yes', summary: '形状不对' }),
    ]),
    { notify: false, summary: '最后一次' },
    '取最后一条成功且形状对的',
  );
  assert.deepEqual(
    spawnedWorkIdsOf([
      toolResult('assign_task', { taskId: 't1' }),
      toolResult('spawn_subagent', { runId: 'sa1' }),
      toolResult('spawn_subagent', { runId: 'sa2' }, true),
      toolResult('bash', { taskId: 'nope' }),
    ]),
    ['t1', 'sa1'],
  );

  assert.equal(followUpInFlight({ wake: [], spawnedStatuses: [] }), undefined);
  assert.equal(followUpInFlight({ wake: ['queued'], spawnedStatuses: [] }), 'wake-queued');
  assert.equal(followUpInFlight({ wake: ['done', 'placed'], spawnedStatuses: [] }), 'wake-running');
  assert.equal(followUpInFlight({ wake: ['done'], spawnedStatuses: ['completed', 'running'] }), 'spawned-work');
  assert.equal(followUpInFlight({ wake: ['done'], spawnedStatuses: ['completed', 'failed'] }), undefined);
  assert.equal(followUpInFlight({ wake: ['unanswered'], spawnedStatuses: [] }), undefined);
});

// ------------------------------------------------------------------ 2 + 3. 工具与静默

test('2/3. routine_complete({ notify:false })：summary 进执行记录，DM 零条目；工具只在 sched: 会话可用', async () => {
  const { botId, dmId } = await newBot('notify-false');
  const schedule = await createSchedule(botId, '静默巡检');
  assert.equal(schedule.deliver, 'if_needed', '新计划默认 if_needed');
  const before = await dmEntryCount(dmId);
  const requestsBefore = requests.length;
  workerPlan = { notify: false, summary: '队列为空，一切正常' };

  const run = await runScheduled(schedule.id);
  assert.equal(run.status, 'completed');
  assert.equal(run.result, '队列为空，一切正常');
  assert.equal(run.notify, false);
  assert.equal(run.notifiedAt, null);
  assert.equal(receiptOf(run.id), 'silent');
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(await dmEntryCount(dmId), before, '主对话零消息（没有卡片、没有叫醒）');
  assert.equal(wakesFor(schedule.id).length, 0);

  const mine = requests.slice(requestsBefore);
  assert.ok(mine.some((request) => request.tools.includes('routine_complete')), 'worker 请求体里有这个工具');

  // 工具本身：sched: 会话里成功，别处拒绝，参数不合法拒绝。
  const tool = (
    platform as unknown as { extensions: Map<string, { tools?: { name: string; execute: Function }[] }> }
  ).extensions
    .get('routine-worker')!
    .tools!.find((candidate) => candidate.name === 'routine_complete')!;
  const call = (conversationId: string, args: unknown) =>
    tool.execute(
      args,
      { conversationId: conversationIdOf(conversationId), snapshot: platform.harnessInstance.snapshot.bind(platform.harnessInstance) },
      ctx,
    ) as Promise<{ isError?: boolean; details?: Record<string, unknown> }>;
  const ok = await call(run.workerConversationId!, { notify: true, summary: ' 有问题 ' });
  assert.notEqual(ok.isError, true);
  assert.deepEqual(ok.details, { notify: true, summary: '有问题' });
  assert.equal((await call(dmId, { notify: false, summary: 'x' })).isError, true, 'DM 里不能用');
  assert.equal((await call(run.workerConversationId!, { notify: 'no', summary: 'x' })).isError, true);
  assert.equal((await call(run.workerConversationId!, { notify: false, summary: '  ' })).isError, true);
});

// ------------------------------------------------------------------ 4. if_needed 叫醒

test('4. if_needed + notify:true：卡片 + 叫醒，叫醒提示词把修复留在主对话', async () => {
  const { botId, dmId } = await newBot('notify-true');
  const schedule = await createSchedule(botId, '有事巡检');
  workerPlan = { notify: true, summary: '队列积压 12 条' };

  const run = await runScheduled(schedule.id);
  assert.equal(run.result, '队列积压 12 条');
  assert.equal(run.notify, true);
  await waitFor(async () => (await cardsFor(dmId, run.id)).length === 1, 'card');
  const [card] = await cardsFor(dmId, run.id);
  assert.equal(card!.deliver, 'if_needed');
  assert.match(card!.text ?? '', /队列积压 12 条/);
  await waitFor(() => wakesFor(schedule.id).length === 1, 'wake reaches the model');
  const wake = wakesFor(schedule.id)[0]!;
  assert.match(wake.lastUser, /耗时的开分身或派任务去做/);
  // D227：叫醒提示词不再假设每条都是巡检。
  assert.match(wake.lastUser, /巡检类只做了检查、没有修复；执行类已在那一轮做完能做的/);
  assert.match(wake.lastUser, /不要把长活放回定时任务里/);
  assert.ok(!wake.tools.includes('routine_complete'), '主对话请求体里没有收尾工具');
  assert.ok(runsOf(schedule.id)[0]!.wakeRequestedAt, '记下叫醒过');
});

// ------------------------------------------------------------------ 5. 在途不重复叫醒

test('5. 上一次跟进还在跑：新巡检照跑、写历史，不发卡片、不叫醒、回执 waived；结束后恢复', async () => {
  const { botId, dmId } = await newBot('in-flight');
  const schedule = await createSchedule(botId, '半小时巡检');
  workerPlan = { notify: true, summary: '服务 A 挂了' };
  holdWake = true;
  try {
    const first = await runScheduled(schedule.id);
    await waitFor(async () => (await cardsFor(dmId, first.id)).length === 1, 'first card');
    await waitFor(() => held.length === 1, 'first wake held at the model');

    workerPlan = { notify: true, summary: '服务 A 还是挂着' };
    const second = await runScheduled(schedule.id);
    assert.equal(second.status, 'completed', '巡检照跑');
    assert.equal(second.result, '服务 A 还是挂着', '历史照写');
    await new Promise((resolve) => setTimeout(resolve, 400));
    const secondRow = runsOf(schedule.id).find((run) => run.id === second.id)!;
    assert.equal(secondRow.followUpSuppressedBy, first.id);
    assert.equal((await cardsFor(dmId, second.id)).length, 0, '不发卡片');
    assert.equal(secondRow.notifiedAt, null);
    assert.equal(receiptOf(second.id), 'waived', '回执巡检不会再补发它');
    assert.equal(wakesFor(schedule.id).length, 1, '只叫醒过一次');
  } finally {
    holdWake = false;
    while (held.length > 0) held.shift()!();
  }

  // 跟进答完了：下一次巡检恢复投递。
  await new Promise((resolve) => setTimeout(resolve, 300));
  workerPlan = { notify: true, summary: '服务 A 恢复后又报警' };
  const third = await runScheduled(schedule.id);
  await waitFor(async () => (await cardsFor(dmId, third.id)).length === 1, 'third card');
  assert.equal(runsOf(schedule.id).find((run) => run.id === third.id)!.followUpSuppressedBy, undefined);
});

// ------------------------------------------------------------------ 6. 主对话聊别的不算在途

test('6. 主对话在和用户聊别的：不算在途，照常投递', async () => {
  const { botId, dmId } = await newBot('chatting');
  const schedule = await createSchedule(botId, '聊天中巡检');
  workerPlan = { notify: true, summary: '磁盘 91%' };
  const first = await runScheduled(schedule.id);
  await waitFor(async () => (await cardsFor(dmId, first.id)).length === 1, 'first card');
  await waitFor(async () => {
    const conversation = await platform.harnessInstance.conversation(dmId, ctx);
    const record = await conversation!.commit(
      async (tx: any) => tx.submissionByRequest(conversation!.id, `sched-notify:${first.id}`),
      ctx,
    );
    return record?.status === 'done';
  }, 'first wake answered');

  holdChat = true;
  try {
    await platform.sendUserMessage({ botId, text: 'CHAT-HOLD 顺便帮我看下周末天气' });
    await waitFor(() => held.length === 1, 'chat round held');
    workerPlan = { notify: true, summary: '磁盘 93%' };
    const second = await runScheduled(schedule.id);
    await waitFor(async () => (await cardsFor(dmId, second.id)).length === 1, 'second card while chatting');
    assert.equal(runsOf(schedule.id).find((run) => run.id === second.id)!.followUpSuppressedBy, undefined);
  } finally {
    holdChat = false;
    while (held.length > 0) held.shift()!();
  }
});

// ------------------------------------------------------------------ 7. 空气泡

test('7. 只有空白的 assistant 正文不画气泡；流式占位照常画', async () => {
  const { createLiveView } = await import('../src/runtime/live-view.js');
  const view = createLiveView({
    store: { getBot: () => undefined },
    models: { contextWindow: () => undefined, defaultModelRef: () => 'none/none' },
    threads: { botIdOf: () => undefined },
    memoryDb: { indexChunk: () => {}, indexChunksBatch: () => {} },
  } as never);
  const entry = view.toThreadEntry({
    id: 1,
    conversationId: 1,
    kind: 'app.chat',
    data: {},
    model: [{ role: 'assistant', content: [{ type: 'thinking', thinking: '想了想' }, { type: 'text', text: '  \n ' }] }],
  } as never);
  assert.equal(entry?.text, '', '空白正文交出去就是空串');

  const { shouldRenderChatEntry } = await importWeb<{ shouldRenderChatEntry: (e: any, o?: any) => boolean }>(
    'features/chat/ChatEntryRow',
  );
  assert.equal(shouldRenderChatEntry({ role: 'assistant', text: '  \n' }), false, '空白 assistant 不画');
  assert.equal(shouldRenderChatEntry({ role: 'assistant', text: ' ', thinking: '想了想' }), false, '思考关着也不画');
  assert.equal(shouldRenderChatEntry({ role: 'assistant', text: ' ', thinking: '想了想' }, { showThinking: true }), true);
  assert.equal(shouldRenderChatEntry({ role: 'assistant', text: '好的' }), true);

  const { LiveBubble } = await importWeb<{ LiveBubble: any }>('features/chat/LiveBubble');
  const bot = { id: 'b', name: 'B', icon: 'robot', color: 'emerald', group: 'default', soul: '', model: fakeModel };
  const placeholder = await renderUi(
    h(LiveBubble, { running: true, partial: '', activeBot: bot, allBots: [bot], showThinking: false, showTools: false, onSelectBot: () => {} }),
  );
  assert.ok(placeholder.length > 0, '流式中、还没出字的占位气泡不能被藏掉');
});

// ------------------------------------------------------------------ 8. 三档 UI 文案

test('8. 三档送达方式：弹窗、设置页、汇报卡片三处文案分得开', async () => {
  const deliver = await importWeb<{
    SCHEDULE_DELIVER_OPTIONS: { value: string; label: string }[];
    DEFAULT_SCHEDULE_DELIVER: string;
    reportDeliverLabel: (d?: string) => string;
  }>('lib/scheduleDeliver');
  assert.deepEqual(
    deliver.SCHEDULE_DELIVER_OPTIONS.map((option) => [option.value, option.label]),
    [
      ['if_needed', '有问题才通知'],
      ['wake', '每次都让 Bot 跟进'],
      ['card', '只送到聊天'],
    ],
  );
  assert.equal(deliver.DEFAULT_SCHEDULE_DELIVER, 'if_needed');
  const reportLabels = ['if_needed', 'wake', 'card'].map((d) => deliver.reportDeliverLabel(d));
  assert.equal(new Set(reportLabels).size, 3, '汇报卡片三档三句');
  assert.match(reportLabels[0]!, /有问题才通知/);
  assert.equal(deliver.reportDeliverLabel(undefined), '');

  const tab = await importWeb<{ scheduleDeliverLabel: (d?: string) => string }>('features/settings/lib/scheduleTab');
  const tabLabels = ['if_needed', 'wake', 'card'].map((d) => tab.scheduleDeliverLabel(d));
  assert.equal(new Set(tabLabels).size, 3, '设置页三档三句');
  assert.match(tabLabels[0]!, /有问题才通知/);

  const { ScheduleTaskModal } = await importWeb<{ ScheduleTaskModal: any }>('features/board/ScheduleTaskModal');
  const bot = { id: 'b', name: 'B', icon: 'robot', color: 'emerald', group: 'default', soul: '', model: fakeModel };
  const html = await renderUi(h(ScheduleTaskModal, { open: true, onOpenChange: () => {}, bot, onSave: async () => {} }));
  for (const label of ['送达方式', '有问题才通知', '每次都让 Bot 跟进', '只送到聊天']) {
    assert.ok(html.includes(label), `弹窗里有「${label}」`);
  }
  for (const value of ['if_needed', 'wake', 'card']) assert.ok(html.includes(`data-deliver="${value}"`));
});

// ------------------------------------------------------------------ 9. 没有 [SILENT] 残留

test('9. src / prompts 里没有 [SILENT] 的特判', () => {
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx|md)$/.test(name)) {
        const text = fs.readFileSync(full, 'utf8');
        const isPrompt = full.includes(`${path.sep}prompts${path.sep}`) && full.endsWith('.md');
        if (isPrompt && text.includes('[SILENT]')) offenders.push(full);
        if (/SILENT_MARKER|['"]\[SILENT\]['"]|\/\\\[SILENT\\\]\//i.test(text)) offenders.push(full);
      }
    }
  };
  for (const dir of ['src', 'prompts', 'web/src']) walk(path.join(repoRoot, dir));
  assert.deepEqual(offenders, []);
});
