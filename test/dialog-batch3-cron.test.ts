/**
 * R7 — the cron dispatch chain.
 *
 * Every earlier dialog test starts from a user turn or from `assign_task`. A scheduled run is a third entry point:
 * `SchedulerService.launchRun` creates a harness task (`app.scheduled_run`) and, in its `open` phase, a **worker
 * conversation** for the owning bot — a conversation of thread kind `task` with a `sched:<id>` board label and **no
 * board row at all**. The tools a bot may call from inside it therefore resolve against a different world, and these
 * tests pin what that world actually does (D36 depth, D54 background rounds, D57 receipts):
 *
 *   - `assign_task` from a cron worker: dispatch succeeds, the depth is computed from the *board* chain (a cron run
 *     contributes none, so a first hop is depth 1) and is still capped by `runtime.maxDepth`;
 *   - the receipt of such a child task goes back to the owning bot's DM (D121). The cron worker conversation is
 *     archived when the run finishes;
 *   - `spawn_subagent` from a cron worker is refused: a scheduled run has no parent window to report a subagent to;
 *   - two consecutive triggers of one schedule get separate runs, separate worker conversations and never share a
 *     receipt;
 *   - a failed or timed-out run converges (row final state, no quota leak) and the schedule can run again.
 *
 * The provider is the same scripted SSE server the batch-2 race fixture uses, in-process here: a scheduled run is a
 * real harness task either way, and a held response is what makes a run genuinely in flight.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-b3cron-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-b3cron-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

// ------------------------------------------------------------------ scripted provider
type Reply =
  | { kind: 'answer'; text: string }
  | { kind: 'toolcalls'; calls: { name: string; args: unknown }[] }
  | { kind: 'error'; status: number }
  | { kind: 'hang' };

interface Hung {
  key: string;
  res: http.ServerResponse;
}

const hung = new Map<string, Hung>();
const counters = new Map<string, number>();

const sse = (res: http.ServerResponse) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
};
const chunk = (res: http.ServerResponse, delta: unknown, finish: string | null = null) =>
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-scripted',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'scripted-1',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`,
  );
const sendAnswer = (res: http.ServerResponse, text: string) => {
  sse(res);
  chunk(res, { role: 'assistant', content: text });
  chunk(res, {}, 'stop');
  res.write('data: [DONE]\n\n');
  res.end();
};
const sendToolCalls = (res: http.ServerResponse, calls: { name: string; args: unknown }[]) => {
  sse(res);
  chunk(res, {
    role: 'assistant',
    content: null,
    tool_calls: calls.map((call, index) => ({
      index,
      id: `call_${index}_${Math.random().toString(36).slice(2, 7)}`,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    })),
  });
  chunk(res, {}, 'tool_calls');
  res.write('data: [DONE]\n\n');
  res.end();
};

const messageText = (message: { content?: unknown } | undefined): string => {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) =>
        typeof part === 'string'
          ? part
          : typeof (part as { text?: string })?.text === 'string'
            ? (part as { text: string }).text
            : '',
      )
      .join('\n');
  }
  return '';
};

function firstUserText(body: unknown): string {
  const messages = (body as { messages?: { role?: string; content?: unknown }[] })?.messages ?? [];
  const first = messages.find((message) => message.role === 'user');
  return messageText(first);
}

/**
 * Which conversation this request belongs to.
 *
 * `【定时任务触发】` opens the prompt `SchedulerService` submits into the run's worker conversation; `[定时任务…]`
 * opens the wake-up it submits into the owning bot's DM. The two subtask markers separate the hand-offs one level
 * down, and `BATCH3-SUB2` has to be checked first because it contains `BATCH3-SUB`.
 */
function routeKey(first: string): string {
  if (first.includes('【定时任务触发】')) return 'cron';
  if (first.startsWith('[定时任务')) return 'notify';
  if (first.includes('BATCH3-SUB2')) return 'grandchild';
  // A hand-off names the board task it belongs to: `[来自同伴智能体 <bot> 的委派任务 #<id>]`. Keying on that id keeps
  // two rounds of the same executor apart, and a held response stays addressable while a second one is queued.
  const handoff = /^\[来自同伴智能体 .+? 的委派任务 #([^\]]+)\]/.exec(first);
  if (handoff) return `child:${handoff[1]}`;
  if (first.includes('BATCH3-SUB')) return 'child';
  return 'other';
}

let script: (key: string, n: number, first: string) => Reply = () => ({ kind: 'answer', text: '好的' });

const provider = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (part) => (raw += part));
  req.on('end', () => {
    let body: unknown = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // keep {} — routing below still answers
    }
    const first = firstUserText(body);
    const key = routeKey(first);
    const n = (counters.get(key) ?? 0) + 1;
    counters.set(key, n);
    const reply = script(key, n, first);
    if (reply.kind === 'hang') {
      hung.set(key, { key, res });
      return;
    }
    if (reply.kind === 'answer') sendAnswer(res, reply.text);
    else if (reply.kind === 'toolcalls') sendToolCalls(res, reply.calls);
    else {
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'scripted provider failure', type: 'invalid_request_error' } }));
    }
  });
});
await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', () => resolve()));
const providerPort = (provider.address() as import('node:net').AddressInfo).port;

const modelsPath = path.join(home, 'models.json');
fs.writeFileSync(
  modelsPath,
  JSON.stringify({
    providers: {
      scripted: {
        name: 'Scripted provider',
        api: 'openai-completions',
        apiKey: 'sk-test',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        models: [{ id: 'scripted-1', name: 'Scripted 1', contextWindow: 100000 }],
      },
    },
  }),
  { mode: 0o600 },
);
process.env.PI_MODELS_PATH = modelsPath;

const { app, platform } = await import('../src/server.js');
const { writeGlobalSettings, writeBotOverrides } = await import('../src/domain/settings.js');
const model = { provider: 'scripted', modelId: 'scripted-1' };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(what: string, check: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

/** Release a held response: the only way a scripted "in flight" run finishes. */
function release(key: string, reply: Reply): boolean {
  const pending = hung.get(key);
  if (!pending) return false;
  hung.delete(key);
  if (reply.kind === 'answer') sendAnswer(pending.res, reply.text);
  else if (reply.kind === 'toolcalls') sendToolCalls(pending.res, reply.calls);
  else if (reply.kind === 'error') {
    pending.res.writeHead(reply.status, { 'content-type': 'application/json' });
    pending.res.end(JSON.stringify({ error: { message: 'scripted provider failure', type: 'invalid_request_error' } }));
  }
  return true;
}

/** Held responses, by route key prefix — a hand-off key carries the board task id. */
const hungKeys = (prefix: string) => [...hung.keys()].filter((key) => key.startsWith(prefix));
const releaseOne = (prefix: string, reply: Reply): boolean => {
  const key = hungKeys(prefix)[0];
  return key === undefined ? false : release(key, reply);
};

const resetScript = (next: typeof script) => {
  counters.clear();
  script = next;
};

const runsOf = (scheduleId: string) => platform.db.listScheduledTaskRuns({ scheduleId });
const textsOf = async (conversationId: string) => (await platform.transcript(conversationId, 500)).map((e) => e.text);
const entriesOf = async (conversationId: string) => platform.transcript(conversationId, 500);

const createSchedule = async (botId: string, title: string): Promise<string> => {
  const res = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // Enabled on purpose: a real schedule carries a `nextRunAt`, which is what has to advance after a failure.
    body: JSON.stringify({ botId, title, prompt: '巡检任务', kind: 'every', every: '5m' }),
  });
  assert.equal(res.status, 200);
  return ((await res.json()) as { id: string }).id;
};

const triggerNow = async (scheduleId: string): Promise<void> => {
  const res = await app.request(`/api/schedules/${scheduleId}/run`, { method: 'POST' });
  assert.equal(res.status, 200, await res.text());
};

const waitRunSettled = async (scheduleId: string, count: number): Promise<void> =>
  waitFor(`run ${count} of ${scheduleId} to settle`, () => {
    const runs = runsOf(scheduleId);
    return (
      runs.length === count &&
      runs.every((run) => run.status !== 'running' && run.notifiedAt !== null)
    );
  });

after(async () => {
  // 必须先快照：release() 里会 hung.delete(key)，边遍历边删是未定义行为。
  // oxlint-disable-next-line unicorn/no-useless-spread
  for (const key of [...hung.keys()]) release(key, { kind: 'answer', text: 'teardown' });
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

// ------------------------------------------------------------------ R7.1 depth + receipt ownership
test('cron worker 调 assign_task：派得出去、深度按看板链算、回执落进 Bot 的 DM', async () => {
  // `runtime.maxDepth` is global-only (`overridable: false`), so the ceiling is set on the global layer.
  writeGlobalSettings({ 'runtime.maxDepth': 1 });
  try {
    const owner = platform.store.createBot({ name: 'CronOwner', model });
    const child = platform.store.createBot({ name: 'CronChild', model });
    const grandchild = platform.store.createBot({ name: 'CronGrandchild', model });
    const ownerDm = String((await platform.ensureDmThread(owner.id)).id);
    await platform.ensureDmThread(child.id);

    resetScript((key, n) => {
      if (key === 'cron') {
        // First model request of the run: hand work to the child bot. Second one: its final answer.
        return n === 1
          ? {
              kind: 'toolcalls',
              calls: [{ name: 'assign_task', args: { to: child.id, title: 'BATCH3 子任务', spec: 'BATCH3-SUB 请做这一部分' } }],
            }
          : { kind: 'answer', text: '已把子任务派给子 Bot，本轮结束。' };
      }
      if (key.startsWith('child:')) {
        // The child tries to hop one level further: depth 2 against maxDepth 1 must be refused.
        return n === 1
          ? {
              kind: 'toolcalls',
              calls: [
                { name: 'assign_task', args: { to: grandchild.id, title: 'BATCH3 孙任务', spec: 'BATCH3-SUB2 再往下派' } },
              ],
            }
          : { kind: 'hang' };
      }
      return { kind: 'answer', text: '好的' };
    });

    const scheduleId = await createSchedule(owner.id, 'R7.1 派活链');
    await triggerNow(scheduleId);

    // The child's hand-off is held open so the timing of the cron run's own finish is not a race.
    await waitFor('child hand-off in flight', () => hungKeys('child:').length === 1);
    await waitRunSettled(scheduleId, 1);

    const run = runsOf(scheduleId)[0]!;
    assert.equal(run.status, 'completed');
    const workerCid = run.workerConversationId!;
    assert.ok(workerCid, 'a scheduled run always gets its own worker conversation');
    assert.notEqual(workerCid, ownerDm);

    // --- the dispatch itself
    const rows = platform.db.listTasks({ limit: 500 });
    const childRow = rows.find((row) => row.title === 'BATCH3 子任务');
    assert.ok(childRow, `a cron worker must be able to dispatch: rows=${JSON.stringify(rows.map((r) => r.title))}`);
    assert.equal(childRow.depth, 1, 'a cron run contributes no board depth, so its first hop is depth 1');
    assert.equal(childRow.fromBotId, owner.id);
    assert.equal(childRow.toBotId, child.id);
    // D121: the delegator is the bot's DM, not the run's worker conversation — that one is archived when the run
    // ends, so a receipt sent there would wake nobody and a scheduled task could never learn the result.
    assert.equal(
      childRow.fromConversationId,
      ownerDm,
      'the receipt is addressed to the owning bot DM, not to the archived cron worker conversation',
    );
    assert.equal(rows.filter((row) => row.title === 'BATCH3 孙任务').length, 0, 'depth 2 > maxDepth 1 must not create a row');

    // --- the refusal is in the work-order session, not the executor dm (D131)
    const childDm = String((await platform.ensureDmThread(child.id)).id);
    const sessionId = platform.db.getTask(childRow.id)!.taskConversationId!;
    assert.ok(sessionId, 'assign_task opens a work-order session');
    assert.notEqual(sessionId, childDm, 'the session is not the executor dm');
    await waitFor('work-order session noticed the refusal', async () =>
      (await textsOf(sessionId)).some((text) => text.includes('协作链深度已达上限 1')),
    );
    assert.ok(
      (await textsOf(sessionId)).some((text) => text.includes('协作链深度已达上限 1（当前 depth 2）')),
      'the grand-child dispatch is refused by runtime.maxDepth, so a cron chain is not a way around it',
    );

    // --- the cron run is finished and its worker conversation archived; now let the child answer
    const archivedAtFinish = platform.db.getTask(childRow.id);
    assert.ok(archivedAtFinish, 'the child row survives its delegator finishing');
    assert.ok(releaseOne('child:', { kind: 'answer', text: '子任务做完了' }), 'the held child round must be releasable');
    await waitFor('child task settled', () => platform.db.getTask(childRow.id)?.status === 'completed');
    // The receipt waits in the D172 merge window (60s after the last receipt). Flush it now instead of waiting on the
    // real timer: what this test pins is *where* the receipt goes, not the window length (delivery-batch tests own that).
    await platform.flushReceiptBatches({ now: Date.now() + 130_000 });

    // --- where the receipt actually went: the bot's DM, so the bot is woken and the user sees the answer
    await waitFor(
      'child receipt in the owning DM',
      async () => (await entriesOf(ownerDm)).some((entry) => entry.text.startsWith(`[任务 #${childRow.id} 完成]`)),
    );
    const ownerDmEntries = await entriesOf(ownerDm);
    const receipt = ownerDmEntries.find((entry) => entry.text.startsWith(`[任务 #${childRow.id} 完成]`));
    assert.ok(
      receipt,
      `the child's receipt must wake the owning bot in its DM: ${JSON.stringify(ownerDmEntries.slice(-6).map((entry) => entry.text.slice(0, 80)))}`,
    );
    assert.match(receipt!.text, /子任务做完了/);
    // The structured scheduled-report card is still there: both arrive in the same window.
    assert.ok(
      ownerDmEntries.some((entry) => entry.role === 'scheduled-report' && entry.runId === run.id),
      'the DM gets the structured scheduled-report entry too',
    );

    // ...and the archived cron worker conversation never receives it (nobody is there to read it).
    await sleep(1500);
    const workerTexts = await textsOf(workerCid);
    assert.equal(
      workerTexts.filter((text) => text.startsWith(`[任务 #${childRow.id} 完成]`)).length,
      0,
      `the archived cron worker conversation must not receive the receipt: ${JSON.stringify(workerTexts.slice(-6))}`,
    );

    // The cron worker conversation is a `task` thread, so it never shows up as a sidebar window.
    const threads = (await platform.listThreads(owner.id)) as { conversationId: string; kind: string }[];
    assert.equal(threads.filter((thread) => thread.conversationId === workerCid).length, 0);
  } finally {
    writeGlobalSettings({ 'runtime.maxDepth': null });
  }
});

// ------------------------------------------------------------------ R7.2 spawn_subagent
test('cron worker 调 spawn_subagent：被拒，不建分身、不建看板行，运行照常收尾', async () => {
  const owner = platform.store.createBot({ name: 'BgOwner', model });
  const ownerDm = String((await platform.ensureDmThread(owner.id)).id);

  resetScript((key, n) => {
    if (key === 'cron') {
      return n === 1
        ? { kind: 'toolcalls', calls: [{ name: 'spawn_subagent', args: { spec: 'BATCH3-BG 把这轮挪到后台' } }] }
        : { kind: 'answer', text: '后台没挂上，本轮直接做完。' };
    }
    return { kind: 'answer', text: '好的' };
  });

  const scheduleId = await createSchedule(owner.id, 'R7.2 转后台');
  await triggerNow(scheduleId);
  await waitRunSettled(scheduleId, 1);

  const run = runsOf(scheduleId)[0]!;
  const workerCid = run.workerConversationId!;
  const workerTexts = await textsOf(workerCid);
  const refusal = workerTexts.find((text) => text.includes('定时任务的执行会话里不能开分身'));
  assert.ok(
    refusal,
    `a cron worker cannot open a subagent: ${JSON.stringify(workerTexts.slice(-4))}`,
  );

  const rows = platform.db.listTasks({ botId: owner.id, limit: 500 });
  assert.equal(rows.length, 0, 'a refused spawn_subagent must not leave a board row behind');
  assert.equal(
    platform.db.listSubagents({ botId: owner.id, limit: 50 }).length,
    0,
    'and it must not leave a subagent row behind',
  );

  // The run still converges normally, and the DM learns about it through the scheduled-report card.
  assert.equal(run.status, 'completed');
  assert.match(run.result, /后台没挂上/);
  const dmEntries = await entriesOf(ownerDm);
  assert.ok(dmEntries.some((entry) => entry.role === 'scheduled-report' && entry.runId === run.id));
});

// ------------------------------------------------------------------ R7.3 two consecutive triggers
test('同一 schedule 连续两次触发：run / worker 会话 / 回执各自独立，不串链', async () => {
  const owner = platform.store.createBot({ name: 'TwiceOwner', model });
  const child = platform.store.createBot({ name: 'TwiceChild', model });
  await platform.ensureDmThread(owner.id);
  await platform.ensureDmThread(child.id);

  resetScript((key, n) => {
    if (key === 'cron') {
      // Every run asks for its hand-off on the run's first model request (odd n), answers on the second.
      return n % 2 === 1
        ? {
            kind: 'toolcalls',
            calls: [{ name: 'assign_task', args: { to: child.id, title: 'BATCH3 连续子任务', spec: 'BATCH3-SUB 连续两轮' } }],
          }
        : { kind: 'answer', text: `第 ${Math.ceil(n / 2)} 轮已派活。` };
    }
    // Each hand-off runs in its own work-order session, so the two rounds do not share a queue.
    if (key.startsWith('child:')) {
      return n === 1 ? { kind: 'hang' } : { kind: 'answer', text: '第 ' + n + ' 轮子任务做完' };
    }
    return { kind: 'answer', text: '好的' };
  });

  const scheduleId = await createSchedule(owner.id, 'R7.3 连续两次');
  await triggerNow(scheduleId);
  await waitRunSettled(scheduleId, 1);
  const firstRun = runsOf(scheduleId)[0]!;
  await waitFor('first child hand-off held', () => hungKeys('child:').length === 1);

  await triggerNow(scheduleId);
  await waitRunSettled(scheduleId, 2);
  const runs = runsOf(scheduleId);
  // `listScheduledTaskRuns` is newest-first, so the second run is the one that is not `firstRun`.
  const secondRun = runs.find((candidate) => candidate.id !== firstRun.id)!;

  // Two runs, two worker conversations: a replay must not reuse the archived worker of the previous run.
  assert.equal(runs.length, 2);
  assert.ok(firstRun.workerConversationId && secondRun.workerConversationId);
  assert.notEqual(
    firstRun.workerConversationId,
    secondRun.workerConversationId,
    'each trigger opens its own worker conversation (ownerTaskId is the run harness task, which is new every run)',
  );

  const schedule = platform.db.getScheduledTask(scheduleId)!;
  assert.equal(schedule.runCount, 2);
  assert.equal(schedule.runningRunId, null);
  assert.equal(schedule.consecutiveFailures, 0);

  // Two board rows, each addressed to the **owning bot's DM** (D121: the run's worker conversation is archived when
  // the run ends, so a receipt there wakes nobody). Both hand-offs target the same executor dm, so the second one is
  // queued behind the first (`whenBusy: 'followUp'`) — one model request in flight at a time.
  const ownerDm = String((await platform.ensureDmThread(owner.id)).id);
  const childRows = () =>
    platform.db
      .listTasks({ limit: 500 })
      .filter((row) => row.title === 'BATCH3 连续子任务')
      // `listTasks` is newest-first; dispatch order is the run order, which is what the two rows mean here.
      .sort((left, right) => left.createdAt - right.createdAt);
  const rows = childRows();
  assert.equal(rows.length, 2, 'each trigger dispatches its own child task');
  // Both runs dispatch as the same bot, so ownership cannot be read from the conversation any more — it is asserted
  // directly, and the rows stay distinguishable by identity and by the receipt each one produces.
  for (const row of rows) {
    assert.equal(row.fromConversationId, ownerDm, 'both rows report to the owning bot DM, not to the per-run workers');
  }
  const [firstRow, secondRow] = rows;
  assert.ok(firstRow, 'run 1 dispatched its own row');
  assert.ok(secondRow, 'run 2 dispatched its own row');
  assert.notEqual(firstRow.id, secondRow.id);
  assert.equal(firstRow.depth, 1);
  assert.equal(secondRow.depth, 1, 'a second trigger starts a new chain, it does not inherit the previous depth');
  await waitFor('both work-order sessions in flight', () => hungKeys('child:').length === 2);
  assert.notEqual(firstRow.taskConversationId, secondRow.taskConversationId, 'each order has its own session');
  assert.equal(firstRow.status, 'running');
  assert.equal(secondRow.status, 'running');

  assert.ok(releaseOne('child:', { kind: 'answer', text: '第一轮子任务做完' }), 'first session is held');
  assert.ok(releaseOne('child:', { kind: 'answer', text: '第二轮子任务做完' }), 'second session is held');
  await waitFor('both child rows settled', () => childRows().every((row) => row.status === 'completed'));
  // H4b（D172）：两条子在同一个来源会话（owner DM）的同一个窗口里完成，回执会合成**一条** `[本窗口 N 项回执]`。
  // 测试不能真等 60 秒窗口，把窗口拨过去（下面的断言按「正文里含这一条」数，单条桶仍是原形状）。
  await platform.flushReceiptBatches({ now: Date.now() + 130_000 });

  // Each child's receipt — and only its own — lands in the DM; neither archived worker conversation receives one.
  const dmTexts = await textsOf(ownerDm);
  for (const row of [firstRow, secondRow]) {
    assert.equal(
      dmTexts.filter((text) => text.includes(`[任务 #${row.id} 完成]`)).length,
      1,
      `task #${row.id} reports to the DM exactly once`,
    );
  }
  assert.equal(
    dmTexts.filter((text) => /\[任务 #t[^\]]+ 完成\]/.test(text)).length,
    1,
    'two child tasks of one window = one merged receipt in the DM — no cross-chaining, no duplicates',
  );
  for (const cid of [firstRun.workerConversationId!, secondRun.workerConversationId!]) {
    const texts = await textsOf(cid);
    assert.equal(
      texts.filter((text) => text.includes('完成]')).length,
      0,
      `archived cron worker ${cid} must not receive a child receipt`,
    );
  }

  // Each run's worker conversation holds exactly its own execution prompt.
  const executionPrompts = async (cid: string) =>
    (await textsOf(cid)).filter((text) => text.includes('【定时任务触发】')).length;
  assert.equal(await executionPrompts(firstRun.workerConversationId!), 1);
  assert.equal(await executionPrompts(secondRun.workerConversationId!), 1);
});

// ------------------------------------------------------------------ R7.4 failure convergence + quota
test('cron 运行失败：行终态收敛、schedule 不再锁定、不占并发配额、可立即再触发', async () => {
  const owner = platform.store.createBot({ name: 'FailOwner', model });
  const other = platform.store.createBot({ name: 'FailOther', model });
  const ownerDm = String((await platform.ensureDmThread(owner.id)).id);

  resetScript((key) => {
    if (key === 'cron') return { kind: 'error', status: 400 };
    return { kind: 'answer', text: '好的' };
  });

  const scheduleId = await createSchedule(owner.id, 'R7.4a 失败收敛');
  const before = platform.db.getScheduledTask(scheduleId)!;
  await triggerNow(scheduleId);
  await waitRunSettled(scheduleId, 1);

  const run = runsOf(scheduleId)[0]!;
  assert.equal(run.status, 'failed');
  assert.ok(run.completedAt && run.completedAt > 0);
  assert.ok(run.notifiedAt && run.notifiedAt > 0, 'a failed scheduled run still notifies the owning bot');

  const afterFailure = platform.db.getScheduledTask(scheduleId)!;
  assert.equal(afterFailure.runningRunId, null, 'the running lock is released');
  assert.equal(afterFailure.lastStatus, 'failed');
  assert.equal(afterFailure.consecutiveFailures, 1);
  assert.equal(afterFailure.runCount, before.runCount + 1);
  assert.ok(
    (afterFailure.nextRunAt ?? 0) > Date.now(),
    'a recurring schedule advances past now instead of staying due (no failure storm)',
  );

  // Quota: a scheduled run is not a board row, so it never counts against `runtime.concurrency`.
  assert.equal(platform.db.countRunning(owner.id), 0);
  const dispatch = await platform.assignTask({
    fromConversationId: ownerDm,
    toBotId: other.id,
    title: 'R7.4a 配额探针',
    spec: 'BATCH3-PROBE 配额是否被 cron 占用',
  });
  assert.equal(dispatch.ok, true, `a cron run must not hold the concurrency quota: ${dispatch.message}`);
  if (dispatch.task) {
    await platform.cancelTask({ taskId: dispatch.task.id, reason: 'test cleanup', fromBotId: owner.id });
  }

  // A failed run does not lock the schedule: the very next manual trigger runs again.
  resetScript((key) => (key === 'cron' ? { kind: 'answer', text: '第二次跑通了' } : { kind: 'answer', text: '好的' }));
  await triggerNow(scheduleId);
  await waitRunSettled(scheduleId, 2);
  const second = runsOf(scheduleId).find((candidate) => candidate.id !== run.id)!;
  assert.equal(second.status, 'completed');
  const recovered = platform.db.getScheduledTask(scheduleId)!;
  assert.equal(recovered.consecutiveFailures, 0, 'a success resets the failure streak');
  assert.equal(recovered.runCount, 2);
});

// ------------------------------------------------------------------ R7.4 timeout convergence
test(
  'cron 运行超时：行终态为 timeout、锁释放、DM 收到失败卡、会话被中止（墙钟拨过 1 分钟下限，不真等）',
  { timeout: 60_000 },
  async () => {
    const owner = platform.store.createBot({ name: 'TimeoutOwner', model });
    const ownerDm = String((await platform.ensureDmThread(owner.id)).id);
    // The floor of the wall clock is one minute (`Math.max(1, timeoutMin) * 60_000` in the run phase).
    writeBotOverrides(owner.id, { 'runtime.taskTimeoutMin': 1 });

    resetScript((key) => (key === 'cron' ? { kind: 'hang' } : { kind: 'answer', text: '好的' }));

    const scheduleId = await createSchedule(owner.id, 'R7.4b 超时收敛');
    await triggerNow(scheduleId);
    await waitFor('cron worker round in flight', () => hung.has('cron'));

    // While the run is in flight it still holds no board row: quota is free for real work.
    assert.equal(platform.db.countRunning(owner.id), 0, 'a scheduled run never counts as a board row');

    // Move app.work's clock past the one-minute floor instead of waiting for it: the next 5s await slice sees no
    // time left and takes the timeout path, exactly as it would after a real minute. `workClock` is private on
    // purpose (no test hook on the public surface); it is read on every call.
    const clock = platform as unknown as { workClock: () => number };
    const realClock = clock.workClock;
    clock.workClock = () => Date.now() + 61_000;
    try {
      await waitRunSettled(scheduleId, 1);
    } finally {
      clock.workClock = realClock;
    }
    const run = runsOf(scheduleId)[0]!;
    assert.equal(run.status, 'timeout');
    assert.match(run.error, /超过单任务墙钟上限（1 分钟）/);
    assert.ok(run.completedAt && run.completedAt > 0);
    assert.ok(run.notifiedAt && run.notifiedAt > 0);

    const schedule = platform.db.getScheduledTask(scheduleId)!;
    assert.equal(schedule.runningRunId, null, 'the running lock is released after a timeout');
    assert.equal(schedule.runtimeTaskId, null);
    assert.equal(schedule.lastStatus, 'timeout');
    assert.equal(schedule.consecutiveFailures, 1);
    assert.ok((schedule.nextRunAt ?? 0) > Date.now());

    // The timeout aborts the run's own worker conversation (`deps.abortConversation`), so the held response is
    // released by the abort and nothing is left running under it.
    release('cron', { kind: 'answer', text: '太晚了' });

    // The DM learns about the timeout through the same structured card.
    await waitFor('timeout scheduled-report entry', async () =>
      (await entriesOf(ownerDm)).some(
        (entry) => entry.role === 'scheduled-report' && entry.runId === run.id && entry.status === 'timeout',
      ),
    );
    const card = (await entriesOf(ownerDm)).find((entry) => entry.role === 'scheduled-report' && entry.runId === run.id)!;
    assert.match(card.text, /超过单任务墙钟上限/);
    assert.equal(platform.db.countRunning(owner.id), 0, 'no quota leaked by the timed-out run');
  },
);
