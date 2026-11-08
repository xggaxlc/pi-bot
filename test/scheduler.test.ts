import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sched-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sched-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

let requestMode: 'normal' | 'fail_worker' | 'hold' = 'normal';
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

    const isDmReport = bodyText.includes('[定时任务');

    if (requestMode === 'fail_worker' && !isDmReport) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'upstream model boom', type: 'invalid_request_error' } }));
      return;
    }

    if (requestMode === 'hold' && !isDmReport) {
      releaseHold = () => respondOk('HELD-OUTPUT');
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
const { conversationIdOf } = await import('../src/runtime/ids.js');
const { RESTART_CATCHUP_GRACE_MS } = await import('../src/runtime/scheduler.js');

const ctx = BACKGROUND_CONTEXT;
const fakeModel = { provider: 'fake', modelId: 'fake-1' };
const alpha = platform.store.createBot({ name: 'Alpha', model: fakeModel });
const beta = platform.store.createBot({ name: 'Beta', model: fakeModel });
const alphaDm = String((await platform.ensureDmThread(alpha.id)).id);
const betaDm = String((await platform.ensureDmThread(beta.id)).id);

const scheduleTools = (
  platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }
).extensions.get('schedule')!.tools!;

type ToolResult = { output: { text: string }[]; isError?: boolean; details?: Record<string, unknown> };

const callScheduleTool = (args: Record<string, unknown>, conversationId: string): Promise<ToolResult> =>
  (
    scheduleTools.find((t) => t.name === 'schedule_task') as unknown as {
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

test('per-Bot schedule CRUD, REST bootstrap, and strict Bot isolation via schedule_task tool', async () => {
  const createdByTool = await callScheduleTool(
    {
      action: 'create',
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
  const alphaList = await callScheduleTool({ action: 'list' }, alphaDm);
  assert.match(alphaList.output[0]!.text, /每日晨报/);
  assert.doesNotMatch(alphaList.output[0]!.text, /Beta 每小时检查/);

  // Alpha cannot pause, update, inspect runs, or delete Beta's schedule.
  const crossPause = await callScheduleTool({ action: 'pause', id: betaScheduleId }, alphaDm);
  assert.equal(crossPause.isError, true);
  assert.match(crossPause.output[0]!.text, /不属于当前 Bot/);

  const crossDelete = await callScheduleTool({ action: 'delete', id: betaScheduleId }, alphaDm);
  assert.equal(crossDelete.isError, true);

  const crossRuns = await callScheduleTool({ action: 'runs', id: betaScheduleId }, alphaDm);
  assert.equal(crossRuns.isError, true);

  // Alpha can pause and resume its own schedule.
  const paused = await callScheduleTool({ action: 'pause', id: alphaScheduleId }, alphaDm);
  assert.notEqual(paused.isError, true);
  assert.equal(platform.db.getScheduledTask(alphaScheduleId)!.enabled, false);
  assert.equal(platform.db.getScheduledTask(alphaScheduleId)!.nextRunAt, null);

  const resumed = await callScheduleTool({ action: 'resume', id: alphaScheduleId }, alphaDm);
  assert.notEqual(resumed.isError, true);
  assert.equal(platform.db.getScheduledTask(alphaScheduleId)!.enabled, true);
  assert.ok((platform.db.getScheduledTask(alphaScheduleId)!.nextRunAt ?? 0) > Date.now());
});

test('scheduled run executes in an isolated worker AND notifies the owning Bot DM to wake it', async () => {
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
    }),
  });
  const schedule = (await createRes.json()) as { id: string };

  // Force schedule due now and run scheduler tick so automatic scheduling path is exercised end-to-end.
  const existing = platform.db.getScheduledTask(schedule.id)!;
  platform.db.upsertScheduledTask({ ...existing, nextRunAt: Date.now() - 100 });
  const launched = await platform.scheduler.tick();
  assert.equal(launched, 1, 'due schedule must launch exactly one run');

  await waitFor(() => {
    const runs = platform.db.listScheduledTaskRuns({ scheduleId: schedule.id });
    return runs.length === 1 && runs[0]!.status === 'completed' && runs[0]!.notifiedAt !== null;
  }, 'scheduled run completion and DM notification');

  const run = platform.db.listScheduledTaskRuns({ scheduleId: schedule.id })[0]!;
  assert.equal(run.status, 'completed');
  assert.match(run.result, /所有服务健康/);
  assert.ok(run.notifiedAt && run.notifiedAt > 0, 'notifiedAt must be stamped once DM is notified');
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

  // Owning Bot's DM received structured `scheduled-report` entry AND woke up to reply as assistant!
  await waitFor(async () => {
    const dmEntries = await platform.transcript(alphaDm);
    return (
      dmEntries.some((e) => e.role === 'scheduled-report' && e.runId === run.id) &&
      dmEntries.some((e) => e.role === 'assistant' && e.text.includes('主对话已收到定时任务汇报'))
    );
  }, 'owning Bot DM scheduled-report card and follow-up assistant wake');

  const dmEntries = await platform.transcript(alphaDm);
  const reportEntry = dmEntries.find((e) => e.role === 'scheduled-report' && e.runId === run.id)!;
  assert.equal(reportEntry.scheduleId, schedule.id);
  assert.equal(reportEntry.title, '健康巡检');
  assert.equal(reportEntry.status, 'completed');
  assert.match(reportEntry.text, /所有服务健康/);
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

  // Read-only `list` is allowed inside the worker.
  const listInside = await callScheduleTool({ action: 'list' }, workerCid);
  assert.notEqual(listInside.isError, true);

  // Mutating `create` inside the worker is refused!
  const createInside = await callScheduleTool(
    {
      action: 'create',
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
