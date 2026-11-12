import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { importWeb } from './helpers/web.js';
const { LiveDoc } = await import('@earendil-works/pi-durable');

/**
 * C1-c 「全部停止」(`docs/archive/refactor/01-spec-stop-all.md` §5).
 *
 * No usable model and no listener: the fixture writes board rows / subagent rows directly and stubs
 * `harness.abortTask`, because a real run with an unresolvable model settles within milliseconds and the rows this
 * test is about would race with that. What is *not* stubbed is the orchestration itself: `listInitiated`,
 * `cancelTask`'s recursive sweep, the queue replay — the point of these cases.
 */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-stop-all-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

/**
 * 按钮上的数字（G-24）与「会停什么」必须是同一套口径。这里直接用**后端列举出来的真行**跑前端的纯函数：
 * 两边对不上就是用户看到 2、实际停 1 的那个 bug。
 */
const { stoppableTaskCount } = await importWeb<{
  stoppableTaskCount: (input: { botId: string; conversationId: string; tasks: readonly any[] }) => number;
}>('lib/stoppableCount');

/** 真的那个 `stop_all_work` 工具：用户（经模型）读到的就是它的输出。 */
type StopAllToolResult = { output: { text: string }[]; isError?: boolean; details?: Record<string, unknown> };
const stopAllTool = (() => {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions;
  const found = (extensions.get('bot-comm')?.tools ?? []).find((tool) => tool.name === 'stop_all_work');
  assert.ok(found, 'stop_all_work is offered');
  return found as unknown as {
    execute: (args: unknown, api: unknown, context: unknown) => Promise<StopAllToolResult>;
  };
})();

const callStopAllTool = (conversationId: string): Promise<StopAllToolResult> =>
  stopAllTool.execute({ reason: '用户点了全部停止' }, { conversationId: Number(conversationId) }, BACKGROUND_CONTEXT);

const noModel = { provider: 'nope', modelId: 'nope' };
const alpha = platform.store.createBot({ name: 'ALPHA', model: noModel });
const beta = platform.store.createBot({ name: 'BETA', model: noModel });
const charlie = platform.store.createBot({ name: 'CHARLIE', model: noModel });
const alphaDm = String((await platform.ensureDmThread(alpha.id)).id);
const betaDm = String((await platform.ensureDmThread(beta.id)).id);
const charlieDm = String((await platform.ensureDmThread(charlie.id)).id);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

// ---------------------------------------------------------------- fixtures
type RowOverrides = Partial<Parameters<typeof platform.db.upsertTask>[0]>;

const boardRow = (id: string, overrides: RowOverrides = {}) => ({
  id,
  title: `工单 ${id}`,
  spec: 'fixture',
  priority: 'normal' as const,
  status: 'running' as const,
  fromBotId: alpha.id,
  fromConversationId: alphaDm,
  toBotId: beta.id,
  conversationId: betaDm,
  runtimeTaskId: null as string | null,
  depth: 1,
  progress: '执行中',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  ...overrides,
});

const subagentRow = (id: string, overrides: Partial<Parameters<typeof platform.db.upsertSubagent>[0]> = {}) => {
  const now = Date.now();
  return {
    id,
    botId: alpha.id,
    parentConversationId: alphaDm,
    subagentConversationId: null as string | null,
    runtimeTaskId: null as string | null,
    title: `分身 ${id}`,
    spec: 'fixture',
    status: 'running' as const,
    progress: '执行中',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    ...overrides,
  };
};

/** Nothing from an earlier case may leak into the next one: every non-terminal row is closed by hand. */
function resetFixtures(): void {
  const now = Date.now();
  for (const task of platform.db.listTasks({ limit: 1000 })) {
    if (task.status !== 'queued' && task.status !== 'running') continue;
    platform.db.upsertTask({ ...task, status: 'cancelled', progress: 'fixture reset', updatedAt: now, completedAt: now });
  }
  for (const run of platform.db.listSubagents({ limit: 1000 })) {
    if (run.status !== 'queued' && run.status !== 'running') continue;
    platform.db.upsertSubagent({ ...run, status: 'cancelled', progress: 'fixture reset', updatedAt: now, completedAt: now });
  }
  for (const schedule of platform.db.listScheduledTasks({ botId: alpha.id })) {
    if (!schedule.runningRunId) continue;
    platform.db.upsertScheduledTask({ ...schedule, runningRunId: null, runtimeTaskId: null, lastStatus: 'cancelled' });
  }
}

/** Record (or throw from) every harness abort, and restore it afterwards. */
async function withAbortTask<T>(
  handler: (id: string) => void | Promise<void>,
  body: () => Promise<T>,
): Promise<T> {
  const harness = platform.harnessInstance;
  const original = harness.abortTask.bind(harness);
  (harness as unknown as { abortTask: unknown }).abortTask = async (id: number) => {
    await handler(String(id));
  };
  try {
    return await body();
  } finally {
    (harness as unknown as { abortTask: unknown }).abortTask = original;
  }
}

const abortIds = async <T>(body: (aborted: string[]) => Promise<T>): Promise<{ aborted: string[]; result: T }> => {
  const aborted: string[] = [];
  const result = await withAbortTask((id) => void aborted.push(id), () => body(aborted));
  return { aborted, result };
};

const stopAll = (botId: string, conversationId: string, extra: Record<string, unknown> = {}) =>
  platform.stopAllWork(botId, { conversationId, ...extra });

// ------------------------------------------------------------------- cases
test('stop-all stops the dispatched work orders, their downstream work and the dm subagent — and nothing else', async () => {
  resetFixtures();
  const S_BETA = '9101';
  const S_CHARLIE = '9102';
  platform.db.upsertTask(
    boardRow('t-stop-a-b', { toBotId: beta.id, conversationId: betaDm, taskConversationId: S_BETA, runtimeTaskId: '4101' }),
  );
  platform.db.upsertTask(
    boardRow('t-stop-b-c', {
      fromBotId: beta.id,
      fromConversationId: S_BETA,
      toBotId: charlie.id,
      conversationId: charlieDm,
      taskConversationId: S_CHARLIE,
      runtimeTaskId: '4102',
      depth: 2,
    }),
  );
  platform.db.upsertSubagent(subagentRow('sa-stop-a', { runtimeTaskId: '4103' }));
  // Another bot's own work, dispatched from *its* dm: not ALPHA's business.
  platform.db.upsertTask(
    boardRow('t-stop-other', {
      fromBotId: beta.id,
      fromConversationId: betaDm,
      toBotId: charlie.id,
      conversationId: charlieDm,
      runtimeTaskId: '4104',
    }),
  );

  const { aborted, result } = await abortIds(() => stopAll(alpha.id, alphaDm));

  assert.deepEqual(
    result.stopped.tasks.map((task) => task.id).sort(),
    ['t-stop-a-b', 't-stop-b-c'],
    'the root and its downstream work order are both stopped',
  );
  for (const task of result.stopped.tasks) assert.equal(task.status, 'cancelled');
  assert.deepEqual(result.stopped.subagents.map((run) => [run.id, run.status]), [['sa-stop-a', 'cancelled']]);
  assert.deepEqual(result.stopped.routines, [], 'C1-1 = B: nothing pretends a routine was stopped');
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.left, []);
  assert.deepEqual(aborted.sort(), ['4101', '4102', '4103'], 'each stopped item really reaches the runtime');

  assert.equal(platform.db.getTask('t-stop-a-b')!.status, 'cancelled');
  assert.equal(platform.db.getTask('t-stop-b-c')!.status, 'cancelled');
  assert.equal(platform.db.getSubagent('sa-stop-a')!.status, 'cancelled');
  assert.equal(platform.db.getTask('t-stop-other')!.status, 'running', 'another bot\'s work order is untouched');
  assert.equal(aborted.includes('4104'), false);
  assert.deepEqual(result.kept.inbound, [], 'ALPHA received nothing from another bot');
});

test('work created during the stop is cancelled by the rescan; work created during that pass is reported, not chased', async () => {
  resetFixtures();
  const S_BETA = '9201';
  platform.db.upsertTask(
    boardRow('t-rescan-root', { toBotId: beta.id, conversationId: betaDm, taskConversationId: S_BETA, runtimeTaskId: '4201' }),
  );

  const { result } = await abortIds(() =>
    stopAll(alpha.id, alphaDm, {
      // Only the tests see this hook (the HTTP route never forwards it): it is the deterministic stand-in for
      // "the model dispatched another work order while the stop was running".
      beforeRescan: () => {
        platform.db.upsertTask(boardRow('t-rescan-d', { runtimeTaskId: '4202' }));
      },
    }),
  );
  assert.ok(result.stopped.tasks.some((task) => task.id === 't-rescan-d'), 'D was cancelled by the rescan pass');
  assert.equal(platform.db.getTask('t-rescan-d')!.status, 'cancelled');

  // E appears *after* the rescan listing (from the abort of D itself): one pass only, so it is reported, not chased.
  resetFixtures();
  platform.db.upsertTask(
    boardRow('t-rescan2-root', { toBotId: beta.id, conversationId: betaDm, taskConversationId: '9202', runtimeTaskId: '4211' }),
  );
  const second = await abortIds(() =>
    withAbortTask(
      (id) => {
        assert.notEqual(id, '4213', 'no third round: E must never be cancelled');
        if (id === '4212') platform.db.upsertTask(boardRow('t-rescan-e', { runtimeTaskId: '4213' }));
      },
      () =>
        stopAll(alpha.id, alphaDm, {
          beforeRescan: () => {
            platform.db.upsertTask(boardRow('t-rescan2-d', { runtimeTaskId: '4212' }));
          },
        }),
    ),
  );
  assert.equal(second.result.stopped.tasks.some((task) => task.id === 't-rescan2-d'), true);
  assert.deepEqual(
    second.result.left.map((item) => item.id),
    ['t-rescan-e'],
    'work that appeared while the rescan was running is listed, not retried',
  );
  assert.equal(platform.db.getTask('t-rescan-e')!.status, 'running');
});

test('a running scheduled run is kept: its row, its runtime task and its run stay where they are', async () => {
  resetFixtures();
  // NOTE (G-26): this case only pins the *listing* shape — a hand-written `scheduled_runs` row with a stubbed
  // `harness.abortTask`, so no real background task is running and it would stay green even if `stopAllWork`
  // killed the run. The real gate for D147 (a live scheduled run must survive) is `stop-all-scheduled.test.ts`,
  // which runs one against a scripted SSE provider and checks the provider connection is still open afterwards.
  const now = Date.now();
  platform.db.upsertScheduledTask({
    id: 'st-stop-all',
    botId: alpha.id,
    title: '每天巡检',
    prompt: '巡检',
    kind: 'every',
    cronExpr: '',
    everyMs: 3_600_000,
    atMs: null,
    timezone: 'UTC',
    enabled: true,
    deleteAfterRun: false,
    runningRunId: 'sr-stop-all',
    runtimeTaskId: '4301',
    nextRunAt: now + 1_000,
    lastRunAt: now,
    lastStatus: 'running',
    lastResult: '',
    lastError: '',
    runCount: 1,
    consecutiveFailures: 0,
    createdBy: 'user',
    createdAt: now,
    updatedAt: now,
  });
  platform.db.upsertScheduledTaskRun({
    id: 'sr-stop-all',
    scheduleId: 'st-stop-all',
    botId: alpha.id,
    trigger: 'scheduled',
    status: 'running',
    workerConversationId: null,
    runtimeTaskId: '4301',
    startedAt: now,
    completedAt: null,
    result: '',
    error: '',
    notifiedAt: null,
  });
  // Work the routine dispatched looks like a dm dispatch (D121) and *is* stopped.
  platform.db.upsertTask(boardRow('t-routine-work', { runtimeTaskId: '4302' }));

  const { aborted, result } = await abortIds(() => stopAll(alpha.id, alphaDm));

  assert.deepEqual(result.stopped.routines, []);
  assert.deepEqual(
    result.kept.routines.map((routine) => [routine.id, routine.runId]),
    [['st-stop-all', 'sr-stop-all']],
  );
  assert.equal(platform.db.getScheduledTask('st-stop-all')!.runningRunId, 'sr-stop-all', 'the routine keeps running');
  assert.equal(platform.db.getScheduledTaskRun('sr-stop-all')!.status, 'running');
  assert.equal(aborted.includes('4301'), false, 'the scheduled run is never aborted');
  assert.equal(platform.db.getTask('t-routine-work')!.status, 'cancelled');
  assert.ok(aborted.includes('4302'));
});

test('the preview changes nothing, and the ids it promises are the ids the stop returns', async () => {
  resetFixtures();
  platform.db.upsertTask(boardRow('t-preview', { runtimeTaskId: '4401' }));
  platform.db.upsertSubagent(subagentRow('sa-preview', { runtimeTaskId: '4402' }));

  const preview = await platform.previewStopAll(alpha.id, alphaDm);
  assert.equal(preview.botId, alpha.id);
  assert.equal(preview.conversationId, alphaDm);
  assert.equal(preview.turn, false, 'the fixture dm is idle');
  assert.equal(preview.queuedUserMessages, 0);
  assert.equal(preview.truncated, false);
  assert.equal(platform.db.getTask('t-preview')!.status, 'running', 'a preview writes nothing');
  assert.equal(platform.db.getSubagent('sa-preview')!.status, 'running');
  assert.deepEqual(
    preview.willStop.tasks.map((task) => [task.id, task.status, task.notStarted]),
    [['t-preview', 'running', false]],
  );
  assert.deepEqual(preview.willStop.subagents.map((run) => run.id), ['sa-preview']);

  const { result } = await abortIds(() => stopAll(alpha.id, alphaDm));
  assert.equal(result.turn, false, '空闲的 dm：没停任何对话回合（G-25）');
  const promised = [...preview.willStop.tasks.map((task) => task.id), ...preview.willStop.subagents.map((run) => run.id)].sort();
  const stopped = [...result.stopped.tasks.map((task) => task.id), ...result.stopped.subagents.map((run) => run.id)].sort();
  assert.deepEqual(stopped, promised);
  assert.deepEqual(result.kept.routines.map((routine) => routine.id), preview.kept.routines.map((routine) => routine.id));
  assert.deepEqual(result.kept.inbound.map((task) => task.id), preview.kept.inbound.map((task) => task.id));
  assert.equal(result.stopped.tasks[0]!.notStarted, false);
});

test('pressing it again on an idle dm stops nothing, writes no second note and leaves the queue alone', async () => {
  resetFixtures();
  await drainQueue();
  // A phantom run makes the dm busy so one input can be queued; clearing it leaves an *idle* dm with a queue, which
  // is exactly the state D118 §4 protects: no run, so the stop must not withdraw anything.
  await setPhantomRun(true);
  await queueInput(null, 'IDLE-MARK 空闲时排队的一句');
  await setPhantomRun(false);
  assert.equal((await platform.liveState(alphaDm)).running, false);
  const notesBefore = (await platform.transcript(alphaDm)).filter((entry) => entry.kind === 'app.note').length;

  const { result } = await abortIds(() => stopAll(alpha.id, alphaDm));

  assert.deepEqual(result.stopped.tasks, []);
  assert.deepEqual(result.stopped.subagents, []);
  assert.deepEqual(result.failed, []);
  assert.equal(result.requeuedUserMessages, 0);
  assert.equal(result.requeueFailed, false);
  assert.deepEqual(await inboxTexts(), ['IDLE-MARK 空闲时排队的一句'], 'the queue is not touched');
  const notesAfter = (await platform.transcript(alphaDm)).filter((entry) => entry.kind === 'app.note').length;
  assert.equal(notesAfter, notesBefore, 'nothing stopped, so no second 「已停止」 note');

  // Clean up: the queued item must not start a round in a later case.
  await drainQueue();
  assert.deepEqual(await inboxTexts(), []);
});

test('one failed cancellation is reported and the rest still stop', async () => {
  resetFixtures();
  platform.db.upsertTask(boardRow('t-fail-1', { runtimeTaskId: '4501' }));
  platform.db.upsertTask(boardRow('t-fail-d', { runtimeTaskId: '4502' }));
  platform.db.upsertTask(boardRow('t-fail-2', { runtimeTaskId: '4503' }));

  const result = await withAbortTask(
    (id) => {
      if (id === '4502') throw new Error('测试替身：abort 失败');
    },
    () => stopAll(alpha.id, alphaDm),
  );

  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0]!.id, 't-fail-d');
  assert.equal(result.failed[0]!.kind, 'task');
  assert.equal(result.failed[0]!.error, '测试替身：abort 失败');
  assert.equal(result.failed[0]!.error.includes('\n    at '), false, 'a report never carries a stack');
  assert.deepEqual(
    result.stopped.tasks.map((task) => task.id).sort(),
    ['t-fail-1', 't-fail-2'],
    'the other two still stop',
  );
  assert.equal(platform.db.getTask('t-fail-1')!.status, 'cancelled');
  assert.equal(platform.db.getTask('t-fail-2')!.status, 'cancelled');
  assert.equal(platform.db.getTask('t-fail-d')!.status, 'running');
});

test('unknown bot is 404 and another bot\'s dm is 400 — and neither moves a row', async () => {
  resetFixtures();
  platform.db.upsertTask(boardRow('t-guard', { runtimeTaskId: '4601' }));

  const unknown = await app.request('/api/bots/no-such-bot/stop-all', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId: alphaDm }),
  });
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: 'Bot 不存在' });

  const foreignDm = await app.request(`/api/bots/${alpha.id}/stop-all`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId: betaDm }),
  });
  assert.equal(foreignDm.status, 400);
  assert.deepEqual(await foreignDm.json(), { error: '全部停止只作用于这个 Bot 的主会话' });

  const missing = await app.request(`/api/bots/${alpha.id}/stop-all`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(missing.status, 400);

  const previewForeign = await app.request(`/api/bots/${alpha.id}/stop-all/preview?conversationId=${betaDm}`);
  assert.equal(previewForeign.status, 400);

  const unknownPreview = await app.request(`/api/bots/no-such-bot/stop-all/preview?conversationId=${alphaDm}`);
  assert.equal(unknownPreview.status, 404);

  assert.equal(platform.db.getTask('t-guard')!.status, 'running', 'a rejected request writes nothing');
});

test('work another bot sent in is kept and listed; what this bot started from that session still stops', async () => {
  resetFixtures();
  const S_BETA = '9301';
  // ALPHA → BETA: not BETA's own work, even though BETA is the executor.
  platform.db.upsertTask(
    boardRow('t-inbound-a-b', { toBotId: beta.id, conversationId: betaDm, taskConversationId: S_BETA, runtimeTaskId: '4701' }),
  );
  platform.db.upsertTask(
    boardRow('t-inbound-b-c', {
      fromBotId: beta.id,
      fromConversationId: S_BETA,
      toBotId: charlie.id,
      conversationId: charlieDm,
      runtimeTaskId: '4702',
      depth: 2,
    }),
  );
  platform.db.upsertSubagent(subagentRow('sa-inbound-beta', { botId: beta.id, parentConversationId: betaDm, runtimeTaskId: '4703' }));

  const { aborted, result } = await abortIds(() => stopAll(beta.id, betaDm));

  assert.equal(platform.db.getTask('t-inbound-a-b')!.status, 'running', 'the inbound work order keeps running');
  assert.deepEqual(
    result.kept.inbound.map((task) => [task.id, task.fromBotId]),
    [['t-inbound-a-b', alpha.id]],
  );
  assert.equal(platform.db.getTask('t-inbound-b-c')!.status, 'cancelled', 'dispatched from BETA\'s own session');
  assert.equal(platform.db.getSubagent('sa-inbound-beta')!.status, 'cancelled');
  assert.equal(aborted.includes('4701'), false);
  assert.ok(aborted.includes('4702'));
  assert.ok(aborted.includes('4703'));
});

test('the dm queue is replayed in order, and a still-queued hand-off is withdrawn instead of started', async () => {
  resetFixtures();
  await drainQueue();
  const handoff = 't-handoff-queued';
  // A row whose execution conversation *is* the dm (a historical shape, D53): its hand-off is therefore queued in
  // this dm, and aborting the dm is what withdraws it — that is the D42 path.
  platform.db.upsertTask(
    boardRow(handoff, {
      fromBotId: beta.id,
      fromConversationId: betaDm,
      toBotId: alpha.id,
      conversationId: alphaDm,
      runtimeTaskId: null,
    }),
  );
  await setPhantomRun(true);
  await queueInput(`assign:${handoff}`, 'HANDOFF-MARK 派发正文', 'app.bot-message', {
    from: alpha.id,
    to: beta.id,
    direction: 'request',
    taskId: handoff,
  });
  await queueInput(null, 'USER-MARK 用户排队的那句', 'app.chat', { author: 'user' });
  await queueInput('report:t-reply', 'REPLY-MARK 任务 #t-reply 完成', 'app.bot-message', {
    from: beta.id,
    to: alpha.id,
    direction: 'reply',
    taskId: 't-reply',
  });
  const preview = await platform.previewStopAll(alpha.id, alphaDm);
  assert.equal(preview.queuedUserMessages, 1, 'a hand-off and a reply are not the user\'s queued messages');
  assert.deepEqual(preview.kept.inbound.map((task) => task.id), [handoff], 'sent in by BETA, so not "initiated here"');

  const result = await stopAll(alpha.id, alphaDm);

  assert.equal(
    result.requeuedUserMessages,
    1,
    `only the user message is counted as a user message; result=${JSON.stringify(result)}`,
  );
  assert.equal(result.requeueFailed, false);
  assert.deepEqual(
    result.stopped.tasks.map((task) => [task.id, task.status]),
    [[handoff, 'failed']],
    'D42 closes the row of a withdrawn hand-off, and a stop-all keeps that verdict',
  );
  assert.equal(platform.db.getTask(handoff)!.status, 'failed');
  assert.match(platform.db.getTask(handoff)!.error, /重新派发/);
  // Nothing started: the withdrawn hand-off was not replayed as text, and the row never ran.
  assert.deepEqual(await inboxTexts(), ['USER-MARK 用户排队的那句', 'REPLY-MARK 任务 #t-reply 完成']);
  const transcript = (await platform.transcript(alphaDm)).map((entry) => entry.text).join('\n');
  assert.equal(transcript.includes('HANDOFF-MARK'), false);
  // The stop says what it did, in the same words the tool uses. (The transcript already holds notes from earlier
  // cases in this dm, so the note this stop wrote is the newest one.)
  const note = (await platform.transcript(alphaDm))
    .filter((entry) => entry.kind === 'app.note' && entry.text.includes('已停止：'))
    .at(-1);
  assert.ok(note, 'the stop is visible in the chat');
  assert.match(
    note!.text,
    /已停止：1 个任务、0 个后台任务。定时任务没有停。/,
    `stopped=${JSON.stringify(result.stopped)} left=${JSON.stringify(result.left)}`,
  );

  await drainQueue();
  await setPhantomRun(false);
});

test('the route runs the same orchestration as the button and reports the counters', async () => {
  resetFixtures();
  await drainQueue();
  platform.db.upsertTask(boardRow('t-http', { runtimeTaskId: '4801' }));

  const preview = await app.request(`/api/bots/${alpha.id}/stop-all/preview?conversationId=${alphaDm}`);
  assert.equal(preview.status, 200);
  const previewBody = (await preview.json()) as { willStop: { tasks: Array<{ id: string }> } };
  assert.deepEqual(previewBody.willStop.tasks.map((task) => task.id), ['t-http']);

  const res = await abortIds(() =>
    app
      .request(`/api/bots/${alpha.id}/stop-all`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId: alphaDm, reason: '用户点了全部停止' }),
      })
      .then(async (response) => {
        assert.equal(response.status, 200);
        return (await response.json()) as Record<string, unknown>;
      }),
  );
  const body = res.result as {
    ok: boolean;
    stopped: { tasks: Array<{ id: string; status: string }>; subagents: unknown[]; routines: unknown[] };
    failed: unknown[];
    requeuedUserMessages: number;
    requeueFailed: boolean;
  };
  assert.equal(body.ok, true);
  assert.deepEqual(body.stopped.tasks.map((task) => [task.id, task.status]), [['t-http', 'cancelled']]);
  assert.deepEqual(body.stopped.routines, []);
  assert.deepEqual(body.failed, []);
  assert.equal(body.requeuedUserMessages, 0);
  assert.equal(body.requeueFailed, false);
  assert.match(platform.db.getTask('t-http')!.progress, /已取消：用户点了全部停止/);
});

test('an inbound work order is neither on the button nor stopped — and the number drops to 0', async () => {
  resetFixtures();
  await drainQueue();
  const S_MINE = '9501';
  platform.db.upsertTask(
    boardRow('t-mine', { toBotId: beta.id, conversationId: betaDm, taskConversationId: S_MINE, runtimeTaskId: '4901' }),
  );
  platform.db.upsertTask(
    boardRow('t-inbound-here', {
      fromBotId: beta.id,
      fromConversationId: betaDm,
      toBotId: alpha.id,
      conversationId: alphaDm,
      runtimeTaskId: '4902',
    }),
  );

  const buttonCount = () =>
    stoppableTaskCount({ botId: alpha.id, conversationId: alphaDm, tasks: platform.db.listTasks({ limit: 1000 }) });
  assert.equal(buttonCount(), 1, '1 张自己的 + 1 张别人派来的 = 1，不是 2');
  // 改之前按钮数的是这一句（`toBotId || fromBotId`），所以它显示 2：这就是 G-24 本身。留着当对照。
  const legacyCount = platform.db
    .listTasks({ limit: 1000 })
    .filter((task) => task.toBotId === alpha.id || task.fromBotId === alpha.id)
    .filter((task) => task.status === 'queued' || task.status === 'running').length;
  assert.equal(legacyCount, 2, '旧口径把 inbound 也数进去');

  const preview = (await (
    await app.request(`/api/bots/${alpha.id}/stop-all/preview?conversationId=${alphaDm}`)
  ).json()) as { willStop: { tasks: Array<{ id: string }> }; kept: { inbound: Array<{ id: string }> } };
  assert.deepEqual(preview.willStop.tasks.map((task) => task.id), ['t-mine'], 'inbound 只在「不会停」里');
  assert.deepEqual(preview.kept.inbound.map((task) => task.id), ['t-inbound-here']);

  const { result } = await abortIds(() =>
    app
      .request(`/api/bots/${alpha.id}/stop-all`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId: alphaDm }),
      })
      .then(async (response) => {
        assert.equal(response.status, 200);
        return (await response.json()) as {
          turn: boolean;
          stopped: { tasks: Array<{ id: string }>; subagents: Array<{ id: string }> };
          kept: { inbound: Array<{ id: string }> };
        };
      }),
  );
  assert.equal(result.turn, false);
  assert.deepEqual(result.stopped.tasks.map((task) => task.id), ['t-mine']);
  assert.deepEqual(result.stopped.subagents, []);
  assert.deepEqual(result.kept.inbound.map((task) => task.id), ['t-inbound-here']);
  assert.equal(platform.db.getTask('t-inbound-here')!.status, 'running', '别人派来的那张不动');
  assert.equal(buttonCount(), 0, '停完变 0');
});

test('the stop_all_work tool says what actually happened — three shapes, never 「已停止这一轮回答」 on an idle dm', async () => {
  resetFixtures();
  await drainQueue();

  // 1) 什么都没停：不能再回「已停止这一轮回答」（G-25）。
  const idle = await callStopAllTool(alphaDm);
  assert.equal(idle.output[0]!.text, '没有在跑的工作。');
  assert.equal((idle.details as { turn?: boolean }).turn, false);

  // 2) 停了工单、没停回合：开工单那句话，turn 是 false。
  platform.db.upsertTask(boardRow('t-tool', { runtimeTaskId: '4951' }));
  const workOrder = await abortIds(() => callStopAllTool(alphaDm));
  assert.equal(workOrder.result.output[0]!.text, '已停止：1 个任务、0 个后台任务。定时任务没有停。');
  assert.equal((workOrder.result.details as { turn?: boolean }).turn, false);

  // 3) 只有这一轮在跑：只说这一轮，不编出「0 个任务」。
  await setPhantomRun(true);
  try {
    const turnOnly = await callStopAllTool(alphaDm);
    assert.equal(turnOnly.output[0]!.text, '已停止这一轮回答。定时任务没有停。');
    assert.equal((turnOnly.details as { turn?: boolean }).turn, true);
  } finally {
    await setPhantomRun(false);
  }
});

// ----------------------------------------------------------------- helpers
/** Put a run in the dm's live doc so queued inputs stay queued (`interrupt-handoff.test.ts`'s phantom run). */
async function setPhantomRun(running: boolean): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, Number(alphaDm));
    if (running) {
      (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
    } else {
      delete (live as never as { run?: unknown }).run;
    }
  }, BACKGROUND_CONTEXT);
  assert.equal((await platform.liveState(alphaDm)).running, running);
}

async function queueInput(
  requestId: string | null,
  text: string,
  kind = 'app.chat',
  data: Record<string, unknown> = {},
): Promise<string> {
  const conversation = await platform.harnessInstance.conversation(Number(alphaDm), BACKGROUND_CONTEXT);
  const submission = await conversation!.submit(
    {
      type: 'input',
      content: [{ type: 'text', text }],
      whenBusy: 'followUp',
      ...(requestId === null ? {} : { requestId }),
      entry: { kind, data: { text, at: Date.now(), ...data } } as never,
    },
    BACKGROUND_CONTEXT,
  );
  return String(submission.id);
}

/**
 * Abort every input still queued in ALPHA's dm, so one case's leftovers can never be replayed by the next one's
 * stop (a replayed user message counts, and would make `requeuedUserMessages` say 2).
 */
async function drainQueue(): Promise<void> {
  const inspection = await platform.harnessInstance.inspect(BACKGROUND_CONTEXT);
  for (const submission of inspection.submissions) {
    if (submission.conversationId !== Number(alphaDm) || submission.status !== 'queued') continue;
    await platform.harnessInstance.abortSubmission(submission.id, BACKGROUND_CONTEXT, Number(alphaDm));
  }
}

/** What is queued in the dm right now, in order. */
async function inboxTexts(): Promise<string[]> {  const conversation = await platform.harnessInstance.conversation(Number(alphaDm), BACKGROUND_CONTEXT);
  const watch = await conversation!.watch(BACKGROUND_CONTEXT);
  try {
    const inbox = watch.value.docs['pi.inbox'] as
      | { items?: Array<{ entry?: { data?: { text?: string } } }> }
      | undefined;
    return (inbox?.items ?? []).map((item) => String(item?.entry?.data?.text ?? ''));
  } finally {
    await watch.stop();
  }
}
