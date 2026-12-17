/**
 * S-a 结果直投（D151 §2 / §5）：定时任务的运行结果是一条**卡片**，不是一条聊天。
 *
 * 这里钉四件事：
 *   1. `deliver: 'card'`（D220 起新计划默认 `if_needed`，这里显式选 `card`）只写一条 display-only entry——没有 `model`、没有 assistant 回合；
 *   2. 失败也照样出卡，状态词对得上；
 *   3. 「让它跟进」可以把一条已经直投的运行变成一次叫醒，且**重放不会叫醒两次**；静默的运行 409；
 *   4. `deliver` / `runAt` 出现在这两个字段之前的老 entry 仍然投影成同一张卡（不迁移、不丢数据）。
 *
 * 造「活的执行」的做法与 `test/scheduler.test.ts` 相同：本地 SSE provider + 自写 models.json。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sched-cards-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sched-cards-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

/** openai-completions 请求体里最后一条 user 消息的正文。 */
function lastUserText(bodyText: string): string {
  const body = JSON.parse(bodyText) as { messages?: { role: string; content: unknown }[] };
  const last = [...(body.messages ?? [])].reverse().find((message) => message.role === 'user');
  if (!last) return '';
  if (typeof last.content === 'string') return last.content;
  if (Array.isArray(last.content)) {
    return last.content.map((part: { type?: string; text?: string }) => (part.type === 'text' ? (part.text ?? '') : '')).join('');
  }
  return '';
}

let requestMode: 'normal' | 'fail' | 'silent' | 'hold-dm' = 'normal';
const seenPrompts: string[] = [];
/** `hold-dm` 挂住不回的响应：模拟「DM 正在长回合」（手工 `end()` 放行）。 */
const heldResponses = new Set<http.ServerResponse>();

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const bodyText = Buffer.concat(chunks).toString('utf8');
    seenPrompts.push(bodyText);
    const isWake = lastUserText(bodyText).trimStart().startsWith('<event kind="routine_wake"');

    // 只挂住 DM 的那一轮（worker 的执行 prompt 里没有这个标记），模拟用户正在跟 Bot 长聊。
    if (requestMode === 'hold-dm' && bodyText.includes('DM-BUSY')) {
      heldResponses.add(res);
      res.on('close', () => heldResponses.delete(res));
      return;
    }

    if (requestMode === 'fail' && !isWake) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '上游模型挂了', type: 'invalid_request_error' } }));
      return;
    }
    const reply = requestMode === 'silent' && !isWake ? '' : isWake ? '好的，我看过了。' : '巡检结果：0 告警。';
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = {
      id: `chunk-${seenPrompts.length}`,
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

const { app, platform } = await import('../src/server.js');
const { setRoutineAwaitSliceMsForTest } = await import('../src/runtime/work-task.js');
// 提速：把定时运行 await 相位的 5 秒轮询切片缩短到 100ms（只影响本测试进程，生产默认不变）。
setRoutineAwaitSliceMsForTest(100);
const { conversationIdOf } = await import('../src/domain/conversation-id.js');

const ctx = BACKGROUND_CONTEXT;
const fakeModel = { provider: 'fake', modelId: 'fake-1' };

/** 每个用例自己一个 Bot：卡片是按 DM 数的，共享 DM 会让断言算到别人头上。 */
async function newBot(name: string): Promise<{ id: string; dm: string }> {
  const bot = platform.store.createBot({ name, model: fakeModel });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  return { id: bot.id, dm };
}

async function createSchedule(botId: string, body: Record<string, unknown>): Promise<{ id: string }> {
  const res = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId, kind: 'every', every: '5m', enabled: false, timezone: 'UTC', deliver: 'card', ...body }),
  });
  assert.equal(res.status, 200, `create failed: ${await res.clone().text()}`);
  return (await res.json()) as { id: string };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

/** 原始 entry（不是投影）：要证明「这条 entry 没有 `model`」只能看原始记录。 */
async function rawEntries(conversationId: string): Promise<readonly { kind: string; model?: unknown; data?: any }[]> {
  const conversation = await platform.harnessInstance.conversation(conversationIdOf(conversationId), ctx);
  assert.ok(conversation, `conversation ${conversationId} not found`);
  const page = await conversation.entries({ order: 'ascending' }, 500, undefined, ctx);
  return page.items as readonly { kind: string; model?: unknown; data?: any }[];
}

async function runNowAndSettle(scheduleId: string): Promise<{ id: string; status: string }> {
  const res = await app.request(`/api/schedules/${scheduleId}/run`, { method: 'POST' });
  assert.equal(res.status, 200, `run failed: ${await res.clone().text()}`);
  await waitFor(() => {
    const runs = platform.db.listScheduledTaskRuns({ scheduleId });
    return runs.length === 1 && runs[0]!.status !== 'running' && runs[0]!.notifiedAt !== null;
  }, `schedule ${scheduleId} run settles`);
  const run = platform.db.listScheduledTaskRuns({ scheduleId })[0]!;
  return { id: run.id, status: run.status };
}

after(async () => {
  for (const res of heldResponses) res.destroy();
  heldResponses.clear();
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

// --------------------------------------------------------------- 正常跑：只有一张卡

test('a card-delivered run writes one display-only entry and never wakes the Bot', async () => {
  const bot = await newBot('CardAlpha');
  const schedule = await createSchedule(bot.id, { title: '健康巡检', prompt: '检查核心服务' });
  assert.equal(platform.db.getScheduledTask(schedule.id)!.deliver, 'card', 'this file pins deliver: card explicitly');

  const assistantsBefore = (await platform.transcript(bot.dm)).filter((entry) => entry.role === 'assistant').length;
  const run = await runNowAndSettle(schedule.id);
  assert.equal(run.status, 'completed');

  // 原始 entry：kind 仍是 `app.scheduled-report`，并且**没有 `model`** —— 这正是 pi-durable 的 `isDisplayOnly`，
  // 卡片进转录但不进模型上下文（所以也不会触发一轮 assistant）。
  const raw = await rawEntries(bot.dm);
  const cards = raw.filter((entry) => entry.kind === 'app.scheduled-report');
  assert.equal(cards.length, 1, 'exactly one scheduled-report entry');
  assert.equal(cards[0]!.model, undefined, 'the card is a display-only write: no model messages');
  assert.equal(cards[0]!.data.wake, undefined, 'the visible card never carries wake: true');
  assert.equal(cards[0]!.data.deliver, 'card');
  assert.match(String(cards[0]!.data.text), /0 告警/);
  assert.ok(typeof cards[0]!.data.runAt === 'number' && cards[0]!.data.runAt > 0, 'runAt is stamped for the title');

  const projected = (await platform.transcript(bot.dm)).filter((entry) => entry.role === 'scheduled-report');
  assert.equal(projected.length, 1);
  assert.equal(projected[0]!.runId, run.id);
  assert.equal(projected[0]!.deliver, 'card');

  const record = platform.db.listScheduledTaskRuns({ scheduleId: schedule.id })[0]!;
  assert.ok(record.notifiedAt && record.notifiedAt > 0);
  assert.equal(record.wokenAt ?? null, null, 'card delivery does not wake');
  assert.equal(record.scheduledAt ?? null, null, 'a manual run has no slot');

  const assistantsAfter = (await platform.transcript(bot.dm)).filter((entry) => entry.role === 'assistant').length;
  assert.equal(assistantsAfter, assistantsBefore, 'no assistant round is started for a card delivery');
});

// --------------------------------------------------------------- 失败也是卡

test('a failed run still writes a card, with the failure status and the error text', async () => {
  const bot = await newBot('CardBeta');
  const schedule = await createSchedule(bot.id, { title: '失败演练', prompt: '模拟上游异常' });

  requestMode = 'fail';
  try {
    const run = await runNowAndSettle(schedule.id);
    assert.equal(run.status, 'failed');
  } finally {
    requestMode = 'normal';
  }

  const runId = platform.db.listScheduledTaskRuns({ scheduleId: schedule.id })[0]!.id;
  const card = (await platform.transcript(bot.dm)).find(
    (entry) => entry.role === 'scheduled-report' && entry.runId === runId,
  );
  assert.ok(card, 'a failed run must never be silent');
  assert.equal(card!.status, 'failed');
  assert.equal(card!.deliver, 'card');
  assert.match(card!.text, /上游模型挂了|运行未完成|定时任务执行失败/);

  const assistants = (await platform.transcript(bot.dm)).filter((entry) => entry.role === 'assistant');
  assert.equal(assistants.length, 0, 'a failed card delivery does not wake either');
});

// --------------------------------------------------------------- 跟进

test('follow turns a delivered run into a wake-up exactly once, and refuses a silent run with 409', async () => {
  const bot = await newBot('CardGamma');
  const schedule = await createSchedule(bot.id, { title: '跟进演练', prompt: '看看服务' });
  const run = await runNowAndSettle(schedule.id);

  const first = await app.request(`/api/schedules/${schedule.id}/runs/${run.id}/follow`, { method: 'POST' });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { followed: true });

  // 幂等：再点一次还是 200，但**不会**再叫醒一轮。
  const second = await app.request(`/api/schedules/${schedule.id}/runs/${run.id}/follow`, { method: 'POST' });
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { followed: true });

  const isFollowWake = (body: string) => {
    const text = lastUserText(body);
    return text.includes('<event kind="routine_wake"') && text.includes('status="已完成"') && text.includes('跟进演练');
  };
  await waitFor(
    () => seenPrompts.some(isFollowWake),
    'the follow wake-up reaches the model',
  );
  const wakePrompts = seenPrompts.filter(isFollowWake);
  assert.equal(wakePrompts.length, 1, 'exactly one wake-up round, even though follow was called twice');
  await waitFor(
    () => Boolean(platform.db.listScheduledTaskRuns({ scheduleId: schedule.id })[0]?.wokenAt),
    'wokenAt is stamped',
  );

  // 叫醒那条 entry 不投影：时间线上仍然只有一张卡。
  const raw = await rawEntries(bot.dm);
  assert.equal(raw.filter((entry) => entry.kind === 'app.scheduled-report' && entry.data?.wake === true).length, 1);
  const cards = (await platform.transcript(bot.dm)).filter((entry) => entry.role === 'scheduled-report');
  assert.equal(cards.length, 1, 'the wake entry is dropped by the projection');

  // 静默的运行没有卡片，也就没法跟进。
  const silentSchedule = await createSchedule(bot.id, { title: '静默演练', prompt: '没事就别说' });
  requestMode = 'silent';
  let silentRunId: string;
  try {
    const res = await app.request(`/api/schedules/${silentSchedule.id}/run`, { method: 'POST' });
    assert.equal(res.status, 200);
    await waitFor(() => {
      const runs = platform.db.listScheduledTaskRuns({ scheduleId: silentSchedule.id });
      return runs.length === 1 && runs[0]!.status === 'completed';
    }, 'silent run settles');
    silentRunId = platform.db.listScheduledTaskRuns({ scheduleId: silentSchedule.id })[0]!.id;
  } finally {
    requestMode = 'normal';
  }
  const silentFollow = await app.request(`/api/schedules/${silentSchedule.id}/runs/${silentRunId}/follow`, {
    method: 'POST',
  });
  assert.equal(silentFollow.status, 409);
  assert.match(((await silentFollow.json()) as { error: string }).error, /这次没有送到聊天，不能跟进/);
});

test('follow 404s for an unknown schedule or a run that belongs to another one', async () => {
  const bot = await newBot('CardDelta');
  const a = await createSchedule(bot.id, { title: 'A', prompt: 'a' });
  const b = await createSchedule(bot.id, { title: 'B', prompt: 'b' });
  const run = await runNowAndSettle(a.id);

  const missingSchedule = await app.request(`/api/schedules/st_nope/runs/${run.id}/follow`, { method: 'POST' });
  assert.equal(missingSchedule.status, 404);
  assert.match(((await missingSchedule.json()) as { error: string }).error, /定时任务不存在/);

  const wrongSchedule = await app.request(`/api/schedules/${b.id}/runs/${run.id}/follow`, { method: 'POST' });
  assert.equal(wrongSchedule.status, 404);
  assert.match(((await wrongSchedule.json()) as { error: string }).error, /运行记录不存在/);
});

// --------------------------------------------------------------- 忙时也立刻落盘

test('the card lands while the DM is mid-turn, and an abort does not take it away', async () => {
  const bot = await newBot('CardZeta');
  const schedule = await createSchedule(bot.id, { title: '忙时投递', prompt: '看看服务' });

  // 1. 让 DM 进入一个挂住的长回合（provider 不回，模拟模型慢慢想）。
  requestMode = 'hold-dm';
  try {
    const conversation = await platform.harnessInstance.conversation(conversationIdOf(bot.dm), ctx);
    assert.ok(conversation);
    const pending = conversation.submit({ type: 'input', content: 'DM-BUSY：先聊一会儿' }, ctx);
    pending.catch(() => {}); // abort 之后会 reject，别让它变成未处理的拒绝
    await waitFor(() => seenPrompts.some((body) => body.includes('DM-BUSY')), 'the DM turn reaches the model');

    // 2. DM 还忙着，这次运行就跑完了：卡片必须已经进转录（需求：不排队等 DM 空下来）。
    const run = await runNowAndSettle(schedule.id);
    assert.equal(run.status, 'completed');

    const card = (await platform.transcript(bot.dm)).find((entry) => entry.runId === run.id);
    assert.ok(card, 'the card is already in the transcript while the DM turn is still open');
    assert.equal(card!.role, 'scheduled-report');
    assert.equal(card!.deliver, 'card');
    assert.equal(
      (await platform.transcript(bot.dm)).filter((entry) => entry.role === 'assistant').length,
      0,
      'and the DM round has not produced anything yet — we really are mid-turn',
    );

    // 3. 中止这一轮：卡片是已落盘的一条 entry，不该被回滚带走。
    await platform.abortThread(bot.dm);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const afterAbort = (await platform.transcript(bot.dm)).filter((entry) => entry.role === 'scheduled-report');
    assert.equal(afterAbort.length, 1, 'the card survives the abort');
    assert.equal(afterAbort[0]!.runId, run.id);
  } finally {
    requestMode = 'normal';
    for (const res of heldResponses) res.destroy();
    heldResponses.clear();
  }
});

// --------------------------------------------------------------- 老 entry 的投影

test('an entry written before deliver/runAt existed still projects as the same card', async () => {
  const bot = await newBot('CardEpsilon');
  const conversation = await platform.harnessInstance.conversation(conversationIdOf(bot.dm), ctx);
  assert.ok(conversation);

  // 老数据的样子：只有今天的那些字段，没有 deliver / runAt。
  const at = Date.now() - 60_000;
  await conversation.submit(
    {
      type: 'write',
      entry: {
        kind: 'app.scheduled-report',
        data: {
          scheduleId: 'st_legacy',
          runId: 'sr_legacy',
          title: '老计划',
          scheduleSummary: '每小时',
          status: 'completed',
          trigger: 'scheduled',
          workerConversationId: '',
          text: '老卡片正文',
          error: '',
          at,
        },
      },
    },
    ctx,
  );

  const entries = await platform.transcript(bot.dm);
  const card = entries.find((entry) => entry.runId === 'sr_legacy');
  assert.ok(card, 'the old entry still projects');
  assert.equal(card!.role, 'scheduled-report');
  assert.equal(card!.text, '老卡片正文');
  assert.equal(card!.deliver, undefined, 'a missing deliver stays missing: the UI renders no delivery line');
  assert.equal(card!.runAt, undefined, 'and no runAt: the title falls back to ts');
});
