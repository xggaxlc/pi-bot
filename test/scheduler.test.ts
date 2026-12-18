import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/** openai-completions 请求体里最后一条 user 消息的正文（content 是字符串或 `{ type: 'text' }` 片段数组）。 */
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

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sched-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sched-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

let requestMode: 'normal' | 'fail_worker' | 'hold' | 'silent_empty' | 'legacy_marker' = 'normal';
let releaseHold: (() => void) | null = null;
const seenPrompts: string[] = [];

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const bodyText = Buffer.concat(chunks).toString('utf8');
    seenPrompts.push(bodyText);

    const respondOk = (replyText: string) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = {
        id: `chunk-${seenPrompts.length}`,
        object: 'chat.completion.chunk',
        created: 0,
        model: 'fake-1',
        choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }],
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };

    // 叫醒主对话的那条输入以 `<event kind="routine_wake"` 开头。只看**最后一条 user 消息的开头**：系统提示（kernel/conversation.md）
    // 和更早的历史里也会出现这几个字，扫整个请求体会把它们误当成叫醒。
    const isDmReport = lastUserText(bodyText).trimStart().startsWith('<event kind="routine_wake"');

    if (requestMode === 'fail_worker' && !isDmReport) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'upstream model boom', type: 'invalid_request_error' } }));
      return;
    }

    if (requestMode === 'hold' && !isDmReport) {
      releaseHold = () => respondOk('HELD-OUTPUT');
      return;
    }

    // D220: a run that never calls `routine_complete` and answers with an empty body stays silent (fail open
    // otherwise). `legacy_marker` answers with the retired `[SILENT]` spelling, which is now ordinary text.
    if (requestMode === 'silent_empty' && !isDmReport) {
      respondOk('');
      return;
    }
    if (requestMode === 'legacy_marker' && !isDmReport) {
      respondOk('[SILENT]');
      return;
    }

    respondOk(isDmReport ? '主对话已收到定时任务汇报并整理完毕。' : '定时巡检结果：所有服务健康，0 告警。');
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
const { RESTART_CATCHUP_GRACE_MS } = await import('../src/runtime/scheduler.js');
const { pumpRoutines } = await import('./helpers/routine.js');

const ctx = BACKGROUND_CONTEXT;
const fakeModel = { provider: 'fake', modelId: 'fake-1' };
const alpha = platform.store.createBot({ name: 'Alpha', model: fakeModel });
const beta = platform.store.createBot({ name: 'Beta', model: fakeModel });
const alphaDm = String((await platform.ensureDmThread(alpha.id)).id);
await platform.ensureDmThread(beta.id);

const scheduleTools = (
  platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }
).extensions.get('schedule')!.tools!;

type ToolResult = { output: { text: string }[]; isError?: boolean; details?: Record<string, unknown> };

/** S-g：定时计划不再是单个 `schedule_task`（`action` 分派），而是 9 个 `routine_*` 工具。按工具名取。 */
const callRoutineTool = (name: string, args: Record<string, unknown>, conversationId: string): Promise<ToolResult> =>
  (
    scheduleTools.find((t) => t.name === name) as unknown as {
      execute: (a: unknown, api: unknown, c: unknown) => Promise<ToolResult>;
    }
  ).execute(
    args,
    {
      conversationId: conversationIdOf(conversationId),
      snapshot: platform.harnessInstance.snapshot.bind(platform.harnessInstance),
    },
    ctx,
  );

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

after(async () => {
  releaseHold?.();
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

test('per-Bot schedule CRUD, REST bootstrap, and strict Bot isolation via routine_* tools', async () => {
  const createdByTool = await callRoutineTool(
    'routine_create',
    {
      title: '每日晨报',
      prompt: '汇总昨日变更',
      kind: 'cron',
      cronExpr: '0 9 * * 1-5',
      timezone: 'Asia/Shanghai',
    },
    alphaDm,
  );
  assert.notEqual(createdByTool.isError, true, createdByTool.output[0]!.text);
  const alphaScheduleId = String(createdByTool.details?.scheduleId);
  assert.ok(alphaScheduleId.startsWith('st_'));

  const resCreateBeta = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      botId: beta.id,
      title: 'Beta 每小时检查',
      prompt: '检查队列积压',
      kind: 'every',
      every: '1h',
      timezone: 'UTC',
    }),
  });
  assert.equal(resCreateBeta.status, 200);
  const betaSchedule = (await resCreateBeta.json()) as { id: string; scheduleSummary: string };
  assert.ok(betaSchedule.id.startsWith('st_'));
  assert.equal(betaSchedule.scheduleSummary, '每小时');
  const betaScheduleId = betaSchedule.id;

  // Bootstrap exposes schedules and defaultTimezone for sidebar hydration.
  const bootRes = await app.request('/api/bootstrap');
  const boot = (await bootRes.json()) as { schedules: { id: string; botId: string }[]; defaultTimezone: string };
  assert.ok(Array.isArray(boot.schedules));
  assert.ok(boot.schedules.some((s) => s.id === alphaScheduleId && s.botId === alpha.id));
  assert.ok(boot.schedules.some((s) => s.id === betaScheduleId && s.botId === beta.id));
  assert.ok(typeof boot.defaultTimezone === 'string' && boot.defaultTimezone.length > 0);

  // Alpha's `list` only sees Alpha's schedule, never Beta's.
  const alphaList = await callRoutineTool('routine_list', {}, alphaDm);
  assert.match(alphaList.output[0]!.text, /每日晨报/);
  assert.doesNotMatch(alphaList.output[0]!.text, /Beta 每小时检查/);

  // Alpha cannot pause, update, inspect runs, or delete Beta's schedule.
  const crossPause = await callRoutineTool('routine_pause', { id: betaScheduleId }, alphaDm);
  assert.equal(crossPause.isError, true);
  assert.match(crossPause.output[0]!.text, /不属于当前 Bot/);

  const crossDelete = await callRoutineTool('routine_delete', { id: betaScheduleId }, alphaDm);
  assert.equal(crossDelete.isError, true);

  const crossRuns = await callRoutineTool('routine_history', { id: betaScheduleId }, alphaDm);
  assert.equal(crossRuns.isError, true);

  // Alpha can pause and resume its own schedule.
  const paused = await callRoutineTool('routine_pause', { id: alphaScheduleId }, alphaDm);
  assert.notEqual(paused.isError, true);
  assert.equal(platform.db.getScheduledTask(alphaScheduleId)!.enabled, false);
  assert.equal(platform.db.getScheduledTask(alphaScheduleId)!.nextRunAt, null);

  const resumed = await callRoutineTool('routine_resume', { id: alphaScheduleId }, alphaDm);
  assert.notEqual(resumed.isError, true);
  assert.equal(platform.db.getScheduledTask(alphaScheduleId)!.enabled, true);
  assert.ok((platform.db.getScheduledTask(alphaScheduleId)!.nextRunAt ?? 0) > Date.now());
});

test('scheduled run executes in an isolated worker and delivers a straight-to-chat card (deliver: card)', async () => {
  const createRes = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      botId: alpha.id,
      title: '健康巡检',
      prompt: '检查核心服务健康状态',
      kind: 'at',
      at: Date.now() + 60_000,
      timezone: 'Asia/Shanghai',
      deliver: 'card',
    }),
  });
  const schedule = (await createRes.json()) as { id: string };
  // D220：新计划默认 `if_needed`；这一例显式选「只送到聊天」，只写卡片，不叫醒。
  assert.equal(platform.db.getScheduledTask(schedule.id)!.deliver, 'card');

  // Force schedule due now and run scheduler tick so automatic scheduling path is exercised end-to-end.
  const existing = platform.db.getScheduledTask(schedule.id)!;
  const slot = Date.now() - 100;
  platform.db.upsertScheduledTask({ ...existing, nextRunAt: slot });
  const launched = await pumpRoutines(platform);
  assert.equal(launched, 1, 'due schedule must launch exactly one run');

  await waitFor(() => {
    const runs = platform.db.listScheduledTaskRuns({ scheduleId: schedule.id });
    return runs.length === 1 && runs[0]!.status === 'completed' && runs[0]!.notifiedAt !== null;
  }, 'scheduled run completion and DM notification');

  const run = platform.db.listScheduledTaskRuns({ scheduleId: schedule.id })[0]!;
  assert.equal(run.status, 'completed');
  assert.match(run.result, /所有服务健康/);
  assert.ok(run.notifiedAt && run.notifiedAt > 0, 'notifiedAt must be stamped once DM is notified');
  assert.equal(run.scheduledAt, slot, 'the claimed slot is the next_run_at the run was launched for');
  assert.equal(run.wokenAt ?? null, null, 'card delivery never wakes the Bot');
  assert.ok(run.workerConversationId && run.workerConversationId !== alphaDm, 'worker conversation is isolated from DM');

  // One-shot `at` task automatically disables after scheduled trigger.
  const updatedSchedule = platform.db.getScheduledTask(schedule.id)!;
  assert.equal(updatedSchedule.enabled, false);
  assert.equal(updatedSchedule.runningRunId, null);
  assert.equal(updatedSchedule.lastStatus, 'completed');
  assert.equal(updatedSchedule.runCount, 1);
  assert.equal((platform as any).subscriptions.has(run.workerConversationId), false, 'worker conversation must be unsubscribed after run completes');

  // Worker transcript endpoint returns the isolated run's entries.
  const entriesRes = await app.request(`/api/schedules/${schedule.id}/runs/${run.id}/entries`);
  assert.equal(entriesRes.status, 200);
  const entriesBody = (await entriesRes.json()) as { entries: { role: string; text: string }[] };
  assert.ok(entriesBody.entries.some((e) => e.role === 'assistant' && e.text.includes('所有服务健康')));

  // #567 P2：这条路由以前直接 `c.json({ entries })`，没走客户端投影 —— 一次 `toolArgs` 上百 KB 的工具调用
  // 会整包塞进轮询响应。现在必须和 `/api/threads` 一样投影成 `toolArgsChars`（大参数由 `/content` 按需拉）。
  const workerCid = conversationIdOf(run.workerConversationId!);
  const bigArgs = { path: 'report.md', content: 'x'.repeat(4000) };
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(workerCid, {
      kind: 'pi.assistant',
      model: [
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'call_big_args', name: 'write', arguments: bigArgs }],
          stopReason: 'toolUse',
          timestamp: Date.now(),
        },
      ],
      data: { at: Date.now() },
    } as never);
    await tx.appendEntry(workerCid, {
      kind: 'pi.tool-result',
      model: [
        {
          role: 'toolResult',
          toolCallId: 'call_big_args',
          toolName: 'write',
          content: [{ type: 'text', text: '已写入 report.md' }],
          isError: false,
          timestamp: Date.now(),
        },
      ],
      data: { at: Date.now() },
    } as never);
  }, ctx);
  const projectedRes = await app.request(`/api/schedules/${schedule.id}/runs/${run.id}/entries`);
  assert.equal(projectedRes.status, 200);
  const projected = (await projectedRes.json()) as {
    entries: { toolName?: string; toolArgs?: Record<string, unknown>; toolArgsChars?: number; text: string; textChars?: number }[];
  };
  const bigEntry = projected.entries.find((e) => e.toolName === 'write');
  assert.ok(bigEntry, `运行记录里应有刚写入的 write 工具条目（实际：${JSON.stringify(projected.entries.map((e) => e.toolName))}）`);
  assert.equal(bigEntry!.toolArgs, undefined, '大参数不许整包下发（#567 P2 的回归点）');
  assert.equal(bigEntry!.toolArgsChars, JSON.stringify(bigArgs).length, '改下发 `toolArgsChars` 让前端按需补拉');
  assert.equal(bigEntry!.text, '', '工具输出同样投影成 `textChars`');
  assert.ok((bigEntry!.textChars ?? 0) > 0);

  // Owning Bot's DM received the structured `scheduled-report` card — and nothing else: no wake-up round, so no
  // assistant carrying a summary of it (D151 §5 #1).
  await waitFor(async () => {
    const dmEntries = await platform.transcript(alphaDm);
    return dmEntries.some((e) => e.role === 'scheduled-report' && e.runId === run.id);
  }, 'owning Bot DM scheduled-report card');

  const dmEntries = await platform.transcript(alphaDm);
  const reportEntry = dmEntries.find((e) => e.role === 'scheduled-report' && e.runId === run.id)!;
  assert.equal(reportEntry.scheduleId, schedule.id);
  assert.equal(reportEntry.title, '健康巡检');
  assert.equal(reportEntry.status, 'completed');
  assert.equal(reportEntry.deliver, 'card');
  assert.equal(reportEntry.runAt, slot, 'runAt is the claimed next_run_at, not the moment it finished');
  assert.match(reportEntry.text, /所有服务健康/);
  assert.equal(
    dmEntries.filter((e) => e.role === 'scheduled-report' && e.runId === run.id).length,
    1,
    'exactly one visible card per run',
  );
});

test("deliver: 'wake' keeps the old behaviour: the same card, then a wake-up input that is never projected", async () => {
  const createRes = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      botId: alpha.id,
      title: '叫醒巡检',
      prompt: '检查核心服务健康状态',
      kind: 'every',
      every: '5m',
      enabled: false,
    }),
  });
  const schedule = (await createRes.json()) as { id: string };
  // 本篇不改 `create()` 的默认：要 wake 就把这一行改回 wake（规格 §4）。
  platform.db.upsertScheduledTask({ ...platform.db.getScheduledTask(schedule.id)!, deliver: 'wake' });

  const promptsBefore = seenPrompts.length;
  const triggerRes = await app.request(`/api/schedules/${schedule.id}/run`, { method: 'POST' });
  assert.equal(triggerRes.status, 200);

  await waitFor(() => {
    const runs = platform.db.listScheduledTaskRuns({ scheduleId: schedule.id });
    return runs.length === 1 && runs[0]!.status === 'completed' && Boolean(runs[0]!.wokenAt);
  }, 'wake delivery settles');

  const run = platform.db.listScheduledTaskRuns({ scheduleId: schedule.id })[0]!;
  assert.ok(run.notifiedAt && run.notifiedAt > 0, 'the card is delivered first');
  assert.ok(run.wokenAt && run.wokenAt > 0, 'and then the Bot is woken');

  // D220 rewrote the wake-up instruction: fix things here (main DM) or in a background task, never back in the routine.
  // The Bot's round is a separate run, so wait for it to actually reach the model instead of racing the wake-up.
  const isDoneWake = (body: string) => {
    const text = lastUserText(body);
    return text.trimStart().startsWith('<event kind="routine_wake"') && text.includes('status="已完成"');
  };
  await waitFor(
    () => seenPrompts.slice(promptsBefore).some(isDoneWake),
    'the wake-up input reaches the model',
  );
  const wakePrompt = seenPrompts.slice(promptsBefore).find(isDoneWake);
  assert.ok(wakePrompt, 'the wake-up input reaches the model');
  assert.match(wakePrompt!, /巡检类只做了检查、没有修复/);
  assert.match(wakePrompt!, /耗时的开分身或派任务去做/);
  assert.match(wakePrompt!, /不要把长活放回定时任务里/);

  const dmEntries = await platform.transcript(alphaDm);
  const cards = dmEntries.filter((entry) => entry.role === 'scheduled-report' && entry.runId === run.id);
  assert.equal(cards.length, 1, 'the wake entry is dropped by the projection: still exactly one visible card');
  assert.equal(cards[0]!.deliver, 'wake');
  assert.equal(cards[0]!.runAt, run.startedAt, 'a manual run has no slot: runAt is when it started');
  assert.match(cards[0]!.text!, /所有服务健康/);
});

test('failed scheduled execution still notifies owning Bot DM so failures are never silent', async () => {
  const createRes = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      botId: alpha.id,
      title: '失败演练任务',
      prompt: '模拟上游异常',
      kind: 'every',
      every: '5m',
      enabled: false,
    }),
  });
  const schedule = (await createRes.json()) as { id: string };

  requestMode = 'fail_worker';
  try {
    const triggerRes = await app.request(`/api/schedules/${schedule.id}/run`, { method: 'POST' });
    assert.equal(triggerRes.status, 200);

    await waitFor(() => {
      const runs = platform.db.listScheduledTaskRuns({ scheduleId: schedule.id });
      return runs.length === 1 && runs[0]!.status === 'failed' && runs[0]!.notifiedAt !== null;
    }, 'failed scheduled run notification');
  } finally {
    requestMode = 'normal';
  }

  const run = platform.db.listScheduledTaskRuns({ scheduleId: schedule.id })[0]!;
  assert.equal(run.status, 'failed');
  assert.ok(run.notifiedAt && run.notifiedAt > 0);
  assert.equal(platform.db.getScheduledTask(schedule.id)!.consecutiveFailures, 1);

  await waitFor(async () => {
    const dmEntries = await platform.transcript(alphaDm);
    return dmEntries.some((e) => e.role === 'scheduled-report' && e.runId === run.id && e.status === 'failed');
  }, 'failed scheduled-report entry in DM');
});

test('overlap guard blocks concurrent duplicate runs and cancel endpoint stops an in-flight run', async () => {
  const createRes = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      botId: alpha.id,
      title: '长耗时任务',
      prompt: '等待取消测试',
      kind: 'every',
      every: '10m',
      enabled: false,
    }),
  });
  const schedule = (await createRes.json()) as { id: string };

  requestMode = 'hold';
  try {
    const firstRun = await app.request(`/api/schedules/${schedule.id}/run`, { method: 'POST' });
    assert.equal(firstRun.status, 200);

    // Second manual trigger while running must be rejected with 400.
    const duplicateRun = await app.request(`/api/schedules/${schedule.id}/run`, { method: 'POST' });
    assert.equal(duplicateRun.status, 400);
    const dupBody = (await duplicateRun.json()) as { ok: boolean; error: string };
    assert.match(dupBody.error, /正在执行中/);

    // Cancel the in-flight run cleanly.
    const cancelRes = await app.request(`/api/schedules/${schedule.id}/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    const afterCancel = platform.db.getScheduledTask(schedule.id)!;
    assert.equal(afterCancel.runningRunId, null);
    assert.equal(afterCancel.lastStatus, 'cancelled');
  } finally {
    requestMode = 'normal';
    releaseHold?.();
    releaseHold = null;
  }
});

test('recursion guard prevents mutating schedules from inside a scheduled worker conversation', async () => {
  // Grab the worker conversation created in the earlier scheduled run (`sched:<id>`).
  const allRuns = platform.db.listScheduledTaskRuns({ botId: alpha.id });
  const completedWithWorker = allRuns.find((r) => r.workerConversationId);
  assert.ok(completedWithWorker?.workerConversationId);
  const workerCid = completedWithWorker.workerConversationId;

  // Read-only `routine_list` is allowed inside the worker.
  const listInside = await callRoutineTool('routine_list', {}, workerCid);
  assert.notEqual(listInside.isError, true);

  // Mutating `routine_create` inside the worker is refused!
  const createInside = await callRoutineTool(
    'routine_create',
    {
      title: '递归炸弹',
      prompt: '再建一个定时任务',
      kind: 'every',
      every: '1m',
    },
    workerCid,
  );
  assert.equal(createInside.isError, true);
  assert.match(createInside.output[0]!.text, /防止递归衍生/);
});

test('startup reconciliation recovers stale runs with DM notification, skips ancient missed intervals, and cleans up on Bot delete', async () => {
  const now = Date.now();
  // 1. Stale running run whose runtimeTaskId (88888888) does not exist in harness.
  const staleSched = platform.db.upsertScheduledTask({
    id: 'st_stale1',
    botId: alpha.id,
    title: '重启中断任务',
    prompt: '测试恢复',
    kind: 'every',
    cronExpr: '',
    everyMs: 300_000,
    atMs: null,
    timezone: 'UTC',
    enabled: true,
    deleteAfterRun: false,
    runningRunId: 'sr_stale1',
    runtimeTaskId: '88888888',
    nextRunAt: now + 300_000,
    lastRunAt: null,
    lastStatus: 'running',
    lastResult: '',
    lastError: '',
    runCount: 0,
    consecutiveFailures: 0,
    createdBy: 'user',
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
  });
  platform.db.upsertScheduledTaskRun({
    id: 'sr_stale1',
    scheduleId: staleSched.id,
    botId: alpha.id,
    trigger: 'scheduled',
    status: 'running',
    workerConversationId: null,
    runtimeTaskId: '88888888',
    startedAt: now - 60_000,
    completedAt: null,
    result: '',
    error: '',
    notifiedAt: null,
  });

  // 2. Recurring schedule overdue by 2 hours (> RESTART_CATCHUP_GRACE_MS) should skip ahead into the future.
  const overdueSched = platform.db.upsertScheduledTask({
    id: 'st_overdue1',
    botId: beta.id,
    title: '休眠期间错过的周期任务',
    prompt: '跳过旧周期',
    kind: 'every',
    cronExpr: '',
    everyMs: 600_000,
    atMs: null,
    timezone: 'UTC',
    enabled: true,
    deleteAfterRun: false,
    runningRunId: null,
    runtimeTaskId: null,
    nextRunAt: now - RESTART_CATCHUP_GRACE_MS - 3_600_000,
    lastRunAt: now - RESTART_CATCHUP_GRACE_MS - 4_200_000,
    lastStatus: 'completed',
    lastResult: 'ok',
    lastError: '',
    runCount: 1,
    consecutiveFailures: 0,
    createdBy: 'user',
    createdAt: now - 86_400_000,
    updatedAt: now - 86_400_000,
  });

  const rec = await platform.scheduler.reconcileScheduledTasks();
  assert.equal(rec.recoveredRuns, 1);
  assert.equal(rec.advancedSchedules, 1);

  const recoveredRun = platform.db.getScheduledTaskRun('sr_stale1')!;
  assert.equal(recoveredRun.status, 'failed');
  assert.ok(recoveredRun.notifiedAt && recoveredRun.notifiedAt > 0, 'reconciled crash run notifies owning Bot DM');
  assert.equal(platform.db.getScheduledTask(staleSched.id)!.runningRunId, null);

  const advanced = platform.db.getScheduledTask(overdueSched.id)!;
  assert.ok(advanced.nextRunAt && advanced.nextRunAt > now, 'ancient overdue recurring schedule advances past now');

  // 3. Deleting Beta removes all of Beta's scheduled tasks.
  assert.ok(platform.db.listScheduledTasks({ botId: beta.id }).length >= 2);
  const delBotRes = await app.request(`/api/bots/${beta.id}`, { method: 'DELETE' });
  assert.equal(delBotRes.status, 200);
  assert.equal(platform.db.listScheduledTasks({ botId: beta.id }).length, 0);
});

// ------------------------------------------------------------------ D220 delivery semantics (amends C3/D122)

test('shouldDeliverRunResult: failures always deliver; notify decides; otherwise empty = silent (no [SILENT])', async () => {
  const scheduler = await import('../src/runtime/scheduler.js');
  const { shouldDeliverRunResult } = scheduler;

  // Failures always report — a schedule exists to surface them, whatever `notify` says.
  for (const status of ['failed', 'timeout', 'cancelled'] as const) {
    assert.equal(shouldDeliverRunResult(status, ''), true, `${status} with no output still reports`);
    assert.equal(shouldDeliverRunResult(status, '', false), true, `${status} ignores notify:false`);
  }

  // Explicit `routine_complete` wins over the text.
  assert.equal(shouldDeliverRunResult('completed', '一切正常', false), false);
  assert.equal(shouldDeliverRunResult('completed', '', true), true);
  assert.equal(shouldDeliverRunResult('completed', '磁盘 95%', true), true);

  // No tool call: empty/blank = silent, anything else is delivered (fail open, no NLP).
  assert.equal(shouldDeliverRunResult('completed', ''), false);
  assert.equal(shouldDeliverRunResult('completed', '   \n\t '), false);
  assert.equal(shouldDeliverRunResult('completed', undefined as unknown as string), false);
  assert.equal(shouldDeliverRunResult('completed', '所有服务健康'), true);
  assert.equal(shouldDeliverRunResult('completed', '无待处理反馈'), true, 'no guessing from sentences');

  // The retired marker is plain text now: no alias, no constant.
  assert.equal(shouldDeliverRunResult('completed', '[SILENT]'), true);
  assert.equal(shouldDeliverRunResult('completed', '  [silent]\n'), true);
  assert.equal('SILENT_MARKER' in scheduler, false, 'the marker constant is gone');
});

test('empty result on success: the run is recorded but nothing is delivered to the DM', async () => {
  // A bot of its own: the reconciliation case above leaves a late crash-recovery card in `alpha`'s DM, and this
  // test counts cards per DM.
  const delta = platform.store.createBot({ name: 'Delta', model: fakeModel });
  const deltaDm = String((await platform.ensureDmThread(delta.id)).id);
  const createRes = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      botId: delta.id,
      title: '静默巡检（空正文）',
      prompt: '巡检一下，一切正常就什么都别说',
      kind: 'every',
      every: '5m',
      enabled: false,
    }),
  });
  assert.equal(createRes.status, 200);
  const schedule = (await createRes.json()) as { id: string };
  assert.equal(createRes.status, 200, `silent schedule create failed: ${JSON.stringify(schedule)}`);

  const reportsBefore = (await platform.transcript(deltaDm)).filter((entry) => entry.role === 'scheduled-report').length;
  const promptsBefore = seenPrompts.length;
  requestMode = 'silent_empty';
  try {
    const triggerRes = await app.request(`/api/schedules/${schedule.id}/run`, { method: 'POST' });
    assert.equal(triggerRes.status, 200);

    await waitFor(
      () => platform.db.listScheduledTaskRuns({ scheduleId: schedule.id }).some((run) => run.status === 'completed'),
      'silent run settles',
    );
  } finally {
    requestMode = 'normal';
  }

  const run = platform.db.listScheduledTaskRuns({ scheduleId: schedule.id })[0]!;
  // The execution is auditable: the run exists, it completed, and its (empty) result is stored.
  assert.equal(run.status, 'completed');
  assert.equal(run.result, '');
  assert.equal(run.completedAt !== null, true);
  // Nothing was notified, and that is the truth of this run — not a gap waiting to be replayed.
  assert.equal(run.notifiedAt, null, 'a silent run never claims to have notified the bot');

  const scheduleAfter = platform.db.getScheduledTask(schedule.id)!;
  assert.equal(scheduleAfter.lastStatus, 'completed');
  assert.equal(scheduleAfter.runCount, 1);
  assert.equal(scheduleAfter.runningRunId, null, 'the lock is released even when nothing is delivered');

  // Give any (wrong) delivery a chance to land, then assert nothing was delivered **for this run**:
  // no card, and — the causal proof — no wake-up model round was ever requested.
  await new Promise((resolve) => setTimeout(resolve, 600));
  const dmEntries = await platform.transcript(deltaDm);
  assert.equal(
    dmEntries.filter((entry) => entry.role === 'scheduled-report' && (entry as { runId?: string }).runId === run.id).length,
    0,
    'no scheduled-report card for a silent run',
  );
  assert.equal(
    dmEntries.filter((entry) => entry.role === 'scheduled-report').length,
    reportsBefore,
    'no new scheduled-report card at all',
  );
  // Only this run's *notification* counts. The worker execution prompt also carries the schedule id (the thread title
  // is `sched:<id>`), so the discriminator is the `<event kind="routine_wake"` envelope; other schedules in this file
  // recover late and would pollute a global count.
  const newPrompts = seenPrompts
    .slice(promptsBefore)
    .filter((body) => lastUserText(body).trimStart().startsWith('<event kind="routine_wake"') && body.includes(schedule.id));
  assert.deepEqual(newPrompts, [], 'a silent run must not wake the bot (no dm notification prompt was built)');
});

test('[SILENT] as the whole answer is ordinary text now: the run is delivered (D220, no compatibility)', async () => {
  // A bot of its own: earlier cases in this file delete `beta` (delete-cleanup) and would 404 the create call.
  const gamma = platform.store.createBot({ name: 'Gamma', model: fakeModel });
  const gammaDm = String((await platform.ensureDmThread(gamma.id)).id);
  const createRes = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      botId: gamma.id,
      title: '旧标记巡检',
      prompt: '巡检一下',
      kind: 'every',
      every: '5m',
      enabled: false,
    }),
  });
  const schedule = (await createRes.json()) as { id: string; deliver: string };
  assert.equal(createRes.status, 200, `marker schedule create failed: ${JSON.stringify(schedule)}`);
  assert.equal(schedule.deliver, 'if_needed', 'new schedules default to if_needed');

  requestMode = 'legacy_marker';
  try {
    await app.request(`/api/schedules/${schedule.id}/run`, { method: 'POST' });
    await waitFor(
      () => platform.db.listScheduledTaskRuns({ scheduleId: schedule.id }).some((run) => run.status === 'completed'),
      'marker run settles',
    );
  } finally {
    requestMode = 'normal';
  }

  const run = platform.db.listScheduledTaskRuns({ scheduleId: schedule.id })[0]!;
  assert.equal(run.status, 'completed');
  assert.equal(run.result, '[SILENT]');
  await waitFor(
    async () =>
      (await platform.transcript(gammaDm)).some(
        (entry) => entry.role === 'scheduled-report' && (entry as { runId?: string }).runId === run.id,
      ),
    'the marker-only run is posted as an ordinary report',
  );
});

test('the run prompt teaches routine_complete instead of a text marker', async () => {
  const createRes = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      botId: alpha.id,
      title: '提示词审计',
      prompt: '随便看看',
      kind: 'every',
      every: '5m',
      enabled: false,
    }),
  });
  const schedule = (await createRes.json()) as { id: string };

  seenPrompts.length = 0;
  await app.request(`/api/schedules/${schedule.id}/run`, { method: 'POST' });
  await waitFor(
    () => platform.db.listScheduledTaskRuns({ scheduleId: schedule.id }).some((run) => run.completedAt !== null),
    'prompt audit run settles',
  );

  // D228：巡检 / 执行与 routine_complete 的规则在 system（thread/routine.md），事件只带任务内容；整份请求体都算。
  const execPrompt = seenPrompts.find((body) => lastUserText(body).includes('<event kind="routine_trigger"'));
  assert.ok(execPrompt, 'the run prompt reaches the provider');
  assert.match(execPrompt!, /routine_complete/, 'the model is told to end with routine_complete');
  assert.match(execPrompt!, /notify: false/);
  assert.match(execPrompt!, /巡检类（检查、监控、看有没有问题）：只做简短的检查和汇报，不在这里做耗时的修复/, 'inspection routines only inspect and report');
  assert.match(execPrompt!, /执行类.*：在这一轮做完/, 'execution routines finish the work in this run (D227)');
  assert.match(execPrompt!, /两类都不开分身、不派任务给别的 Bot/, 'the anti-overlap rule holds for both kinds');
  assert.doesNotMatch(execPrompt!, /\[SILENT\]/, 'the retired marker is not taught anywhere');
  assert.doesNotMatch(execPrompt!, /给出清晰、完整的结果摘要/, 'the old "always summarise" instruction is gone');
});
