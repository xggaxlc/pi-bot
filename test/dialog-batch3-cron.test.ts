/**
 * R7 — the cron dispatch chain.
 *
 * Every earlier dialog test starts from a user turn or from `assign_task`. A scheduled run is a third entry point:
 * `SchedulerService.launchRun` creates a harness task (`app.scheduled_run`) and, in its `open` phase, a **worker
 * conversation** for the owning bot — a conversation of thread kind `task` with a `sched:<id>` board label and **no
 * board row at all**. The tools a bot may call from inside it therefore resolve against a different world, and these
 * tests pin what that world actually does (D36 depth, D54 background rounds, D57 receipts):
 *
 *   - `assign_task` from a cron worker is refused before anything is written (D230, superseding D121's allowance):
 *     a child task would outlive the run and overlap the next trigger. The main conversation a routine wakes may
 *     still dispatch, and that receipt goes back to the DM like any DM dispatch;
 *   - `message_task` from a cron worker is refused the same way (D231): it would steer a task, or resume one stopped
 *     at the tool-round cap, past the end of the run. The woken main conversation may still use it;
 *   - `spawn_subagent` from a cron worker is refused: a scheduled run has no parent window to report a subagent to;
 *   - two consecutive triggers of one schedule get separate runs and separate worker conversations;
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
  if (first.includes('<event kind="routine_trigger"')) return 'cron';
  if (first.startsWith('<event kind="routine_wake"')) return 'notify';
  if (first.includes('BATCH3-SUB2')) return 'grandchild';
  // A hand-off names the board task it belongs to: `<event kind="task_spec" id="<id>" ...>`. Keying on that id keeps
  // two rounds of the same executor apart, and a held response stays addressable while a second one is queued.
  const handoff = /^<event kind="task_spec" id="([^"]+)"/.exec(first);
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
const { writeBotOverrides } = await import('../src/domain/settings.js');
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
  // oxlint-disable-next-line unicorn/no-useless-spread -- snapshot keys before release() mutates hung
  for (const key of [...hung.keys()]) release(key, { kind: 'answer', text: 'teardown' });
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

// ------------------------------------------------------------------ R7.1 assign_task refused (D230)
test('cron worker 调 assign_task：被拒（D230），不建看板行、不开任务会话，运行照常收尾', async () => {
  const owner = platform.store.createBot({ name: 'CronOwner', model });
  const child = platform.store.createBot({ name: 'CronChild', model });
  const ownerDm = String((await platform.ensureDmThread(owner.id)).id);
  await platform.ensureDmThread(child.id);

  resetScript((key, n) => {
    if (key === 'cron') {
      return n === 1
        ? {
            kind: 'toolcalls',
            calls: [{ name: 'assign_task', args: { to: child.id, title: 'BATCH3 子任务', spec: 'BATCH3-SUB 请做这一部分' } }],
          }
        : { kind: 'answer', text: '没派出去，本轮只做了检查。' };
    }
    return { kind: 'answer', text: '好的' };
  });

  const scheduleId = await createSchedule(owner.id, 'R7.1 派活被拒');
  await triggerNow(scheduleId);
  await waitRunSettled(scheduleId, 1);

  const run = runsOf(scheduleId)[0]!;
  assert.equal(run.status, 'completed');
  const workerCid = run.workerConversationId!;
  assert.ok(workerCid, 'a scheduled run always gets its own worker conversation');
  const workerTexts = await textsOf(workerCid);
  // assign_task 已从定时执行会话的工具表移除（omit 非 hideOnly），模型直调由 harness 返回 tool_unavailable；
  // 执行期 assignTask 守卫原样保留（见 test/session-tool-removal-lifecycle.test.ts）。
  assert.ok(
    workerTexts.some((text) => text.includes('Tool assign_task is not available')),
    `assign_task is removed from the routine tool table: ${JSON.stringify(workerTexts.slice(-4))}`,
  );

  // Refused before anything is written: no board row from either side, the child never got a model request.
  assert.equal(platform.db.listTasks({ botId: owner.id, limit: 500 }).length, 0);
  assert.equal(platform.db.listTasks({ limit: 500 }).filter((row) => row.title === 'BATCH3 子任务').length, 0);
  assert.equal(counters.get('child') ?? 0, 0);
  assert.equal(hungKeys('child:').length, 0);
  assert.equal(platform.db.countRunning(child.id), 0, 'no quota taken on the would-be executor');

  // The DM still learns about the run through the structured card.
  assert.ok((await entriesOf(ownerDm)).some((entry) => entry.role === 'scheduled-report' && entry.runId === run.id));
});

// ------------------------------------------------------------------ R7.1b the woken main conversation may assign
test('定时任务叫醒主对话后，主对话可以派任务：看板行挂在 DM，回执回到 DM', async () => {
  const owner = platform.store.createBot({ name: 'WakeOwner', model });
  const child = platform.store.createBot({ name: 'WakeChild', model });
  const ownerDm = String((await platform.ensureDmThread(owner.id)).id);
  await platform.ensureDmThread(child.id);

  let wakeRounds = 0;
  resetScript((key, n, first) => {
    if (key === 'cron') {
      return n === 1
        ? {
            kind: 'toolcalls',
            calls: [{ name: 'routine_complete', args: { notify: true, summary: '队列里有 1 条失败，需要修' } }],
          }
        : { kind: 'answer', text: '队列里有 1 条失败，需要修' };
    }
    // Only this schedule's wake: an earlier test's routine may still be waking its own DM.
    if (key === 'notify' && first.includes('R7.1b')) {
      wakeRounds += 1;
      // The wake round in the DM hands the repair to another bot — allowed: this is the main conversation.
      return wakeRounds === 1
        ? {
            kind: 'toolcalls',
            calls: [{ name: 'assign_task', args: { to: child.id, title: 'BATCH3 修复', spec: 'BATCH3-SUB 修掉那条失败' } }],
          }
        : { kind: 'answer', text: '已派给同伴去修。' };
    }
    if (key.startsWith('child:')) return { kind: 'answer', text: '修好了' };
    return { kind: 'answer', text: '好的' };
  });

  const scheduleId = await createSchedule(owner.id, 'R7.1b 叫醒后派活');
  assert.equal(platform.db.getScheduledTask(scheduleId)!.deliver, 'if_needed');
  await triggerNow(scheduleId);
  await waitRunSettled(scheduleId, 1);
  const run = runsOf(scheduleId)[0]!;
  assert.equal(run.status, 'completed');

  const repairRow = () =>
    platform.db.listTasks({ fromBotId: owner.id, limit: 500 }).find((candidate) => candidate.title === 'BATCH3 修复');
  await waitFor('the wake round dispatched', () => repairRow() !== undefined);
  const row = repairRow()!;
  assert.equal(row.fromBotId, owner.id);
  assert.equal(row.toBotId, child.id);
  assert.equal(row.fromConversationId, ownerDm, 'dispatched from the DM, so the receipt is addressed there');
  assert.notEqual(row.fromConversationId, run.workerConversationId);
  assert.equal(row.depth, 1);

  await waitFor('child task settled', () => platform.db.getTask(row.id)?.status === 'completed');
  await waitFor('receipt in the DM', async () =>
    (await textsOf(ownerDm)).some((text) => text.includes(`[任务 #${row.id} 完成]`)),
  );
  const workerTexts = await textsOf(run.workerConversationId!);
  assert.equal(workerTexts.filter((text) => text.includes('完成]')).length, 0, 'the worker session never gets a receipt');
});

// ------------------------------------------------------------------ R7.1c message_task refused (D231)
type BoardRowInput = Parameters<typeof platform.db.upsertTask>[0];
const turnLimitRow = (id: string, fromBotId: string, fromConversationId: string, toBotId: string): BoardRowInput => ({
  id,
  title: `轮次上限 ${id}`,
  spec: 'spec',
  priority: 'normal',
  // Stopped at the tool-round cap: the one terminal state `message_task` resumes in place (D146).
  status: 'failed',
  failureReason: 'turn_limit',
  fromBotId,
  fromConversationId,
  toBotId,
  conversationId: null,
  runtimeTaskId: null,
  depth: 1,
  progress: '已派发',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: Date.now(),
  resumeRound: 0,
});

test('cron worker 调 message_task：被拒（D231），轮次上限停住的任务不会被续跑，运行照常收尾', async () => {
  const owner = platform.store.createBot({ name: 'MsgOwner', model });
  const child = platform.store.createBot({ name: 'MsgChild', model });
  const ownerDm = String((await platform.ensureDmThread(owner.id)).id);
  await platform.ensureDmThread(child.id);
  const row = turnLimitRow('b3cron-msg-capped', owner.id, ownerDm, child.id);
  platform.db.upsertTask(row);

  resetScript((key, n) => {
    if (key === 'cron') {
      // `message_task` is deferred: load it with `tool_search` first, as the prompt tells the model to.
      if (n === 1) return { kind: 'toolcalls', calls: [{ name: 'tool_search', args: { query: 'message_task' } }] };
      return n === 2
        ? {
            kind: 'toolcalls',
            calls: [{ name: 'message_task', args: { taskId: row.id, text: 'BATCH3-SUB 接着做', mode: 'steer' } }],
          }
        : { kind: 'answer', text: '没续上，交给主对话。' };
    }
    return { kind: 'answer', text: '好的' };
  });

  const scheduleId = await createSchedule(owner.id, 'R7.1c 补话被拒');
  await triggerNow(scheduleId);
  await waitRunSettled(scheduleId, 1);

  const run = runsOf(scheduleId)[0]!;
  assert.equal(run.status, 'completed');
  const workerTexts = await textsOf(run.workerConversationId!);
  // message_task 是延迟工具：tool_search 搜不回它（不在 agent.deferred），直调仍返回 tool_unavailable。
  assert.ok(
    workerTexts.some((text) => text.includes('Tool message_task is not available')),
    `message_task is removed and cannot be loaded back by tool_search: ${JSON.stringify(workerTexts.slice(-4))}`,
  );

  // Refused before anything is written: the row is still the stopped one, no round was claimed.
  const after = platform.db.getTask(row.id)!;
  assert.equal(after.status, 'failed');
  assert.equal(after.failureReason, 'turn_limit');
  assert.equal(after.resumeRound, 0, 'no continue round was claimed');
  assert.equal(counters.get('child') ?? 0, 0);
  assert.equal(hungKeys('child:').length, 0);
});

test('定时任务叫醒主对话后，主对话照常能用 message_task（D231 只拦 sched: 会话）', async () => {
  const owner = platform.store.createBot({ name: 'MsgWakeOwner', model });
  const child = platform.store.createBot({ name: 'MsgWakeChild', model });
  const ownerDm = String((await platform.ensureDmThread(owner.id)).id);
  await platform.ensureDmThread(child.id);
  // No work-order session on purpose: the continue path is entered (the claim is taken) and then reports that it
  // has nowhere to submit — which is past the routine gate, the point of this test.
  const row = turnLimitRow('b3cron-msg-wake', owner.id, ownerDm, child.id);
  platform.db.upsertTask(row);

  let wakeRounds = 0;
  resetScript((key, n, first) => {
    if (key === 'cron') {
      return n === 1
        ? {
            kind: 'toolcalls',
            calls: [{ name: 'routine_complete', args: { notify: true, summary: `任务 ${row.id} 停在轮次上限，需要继续` } }],
          }
        : { kind: 'answer', text: '需要继续' };
    }
    if (key === 'notify' && first.includes('R7.1d')) {
      wakeRounds += 1;
      if (wakeRounds === 1) return { kind: 'toolcalls', calls: [{ name: 'tool_search', args: { query: 'message_task' } }] };
      return wakeRounds === 2
        ? {
            kind: 'toolcalls',
            calls: [{ name: 'message_task', args: { taskId: row.id, text: '接着做', mode: 'steer' } }],
          }
        : { kind: 'answer', text: '已处理。' };
    }
    return { kind: 'answer', text: '好的' };
  });

  const scheduleId = await createSchedule(owner.id, 'R7.1d 叫醒后补话');
  await triggerNow(scheduleId);
  await waitRunSettled(scheduleId, 1);
  assert.equal(runsOf(scheduleId)[0]!.status, 'completed');

  await waitFor('the wake round called message_task', async () =>
    (await textsOf(ownerDm)).some((text) => text.includes(`任务 #${row.id} 没有任务会话，无法继续`)),
  );
  const dmTexts = await textsOf(ownerDm);
  assert.equal(
    dmTexts.some((text) => text.includes('定时任务的执行会话里不能给已有任务补话')),
    false,
    'the DM is not a sched: session, so the routine gate does not fire there',
  );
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
  const refusal = workerTexts.find((text) => text.includes('Tool spawn_subagent is not available'));
  assert.ok(
    refusal,
    `spawn_subagent is removed from a cron worker's tool table: ${JSON.stringify(workerTexts.slice(-4))}`,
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
test('同一 schedule 连续两次触发：run / worker 会话各自独立，派活两次都被拒', async () => {
  const owner = platform.store.createBot({ name: 'TwiceOwner', model });
  const child = platform.store.createBot({ name: 'TwiceChild', model });
  await platform.ensureDmThread(owner.id);
  await platform.ensureDmThread(child.id);

  resetScript((key, n) => {
    if (key === 'cron') {
      // Every run asks for a hand-off on its first model request (odd n), answers on the second.
      return n % 2 === 1
        ? {
            kind: 'toolcalls',
            calls: [{ name: 'assign_task', args: { to: child.id, title: 'BATCH3 连续子任务', spec: 'BATCH3-SUB 连续两轮' } }],
          }
        : { kind: 'answer', text: `第 ${Math.ceil(n / 2)} 轮只做检查。` };
    }
    return { kind: 'answer', text: '好的' };
  });

  const scheduleId = await createSchedule(owner.id, 'R7.3 连续两次');
  await triggerNow(scheduleId);
  await waitRunSettled(scheduleId, 1);
  const firstRun = runsOf(scheduleId)[0]!;
  await triggerNow(scheduleId);
  await waitRunSettled(scheduleId, 2);
  const runs = runsOf(scheduleId);
  const secondRun = runs.find((candidate) => candidate.id !== firstRun.id)!;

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

  // Neither run left a child behind to overlap the next trigger (D230).
  assert.equal(platform.db.listTasks({ limit: 500 }).filter((row) => row.title === 'BATCH3 连续子任务').length, 0);
  for (const cid of [firstRun.workerConversationId!, secondRun.workerConversationId!]) {
    const texts = await textsOf(cid);
    assert.equal(texts.filter((text) => text.includes('<event kind="routine_trigger"')).length, 1, 'its own execution prompt only');
    assert.equal(texts.filter((text) => text.includes('Tool assign_task is not available')).length, 1);
  }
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
