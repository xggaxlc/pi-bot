import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/**
 * D60, the relay half of "the executor owns its worker": a delegator's addendum lands in the **executor's dm** and
 * nothing else, the executor wakes up and works, and the task does not settle just because that turn ended. Plus the
 * fold on the executor's own instructions to its worker.
 *
 * A fake OpenAI-compatible provider behind a real socket counts the requests, so "the executor was woken" is a measured
 * fact and not a field. No model money is spent.
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-relay-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-relay-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const HOLD_MS = 300;
let started = 0;

const provider = http.createServer((req, res) => {
  started += 1;
  req.resume();
  req.on('end', () => {
    setTimeout(() => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = {
        id: 'chunk-1',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'fake-1',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'DEV-ANSWER' }, finish_reason: null }],
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    }, HOLD_MS);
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
        apiKey: '{{SECRET_syu0de2f}}',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 1024 }],
      },
    },
  }),
);

const { LiveDoc, defineTask } = await import('@earendil-works/pi-durable');
const { platform } = await import('../src/server.js');
const { createAssignmentTask } = await import('../src/runtime/assignment.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');
const { workerMessageRequestId } = await import('../src/runtime/work-ids.js');

const ctx = BACKGROUND_CONTEXT;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const fakeModel = { provider: 'fake', modelId: 'fake-1' };

const pm = platform.store.createBot({ name: 'PM', model: fakeModel });
const dev = platform.store.createBot({ name: 'DEV', model: fakeModel });
const pmDm = String((await platform.ensureDmThread(pm.id)).id);
const devDm = String((await platform.ensureDmThread(dev.id)).id);

type Row = Parameters<typeof platform.db.upsertTask>[0];

const boardRow = (taskId: string, overrides: Partial<Row> = {}): Row => ({
  id: taskId,
  title: '后台任务',
  spec: 'FOREGROUND-SPEC',
  priority: 'normal',
  status: 'running',
  fromBotId: pm.id,
  fromConversationId: pmDm,
  toBotId: dev.id,
  conversationId: devDm,
  runtimeTaskId: null,
  depth: 1,
  progress: '执行中',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  ...overrides,
});

const assignmentInput = (taskId: string) => ({
  taskId,
  title: '后台任务',
  spec: 'FOREGROUND-SPEC',
  fromBotId: pm.id,
  fromConversationId: pmDm,
  timeoutMin: 180,
});

const services = (platform as unknown as { services: never }).services;

/** A live harness task, so the worker conversation has a real owner. */
const Hanging = defineTask<{ tag: string }, { phase: 'wait' }, void, object>({
  name: 'test.hanging',
  version: 1,
  initial: () => ({ phase: 'wait' }),
  phases: {
    wait: async (_task, runtime, _context) => {
      if (runtime.signal.aborted) return;
      await new Promise<void>((resolve) => runtime.signal.addEventListener('abort', () => resolve(), { once: true }));
    },
  },
});

const owners: number[] = [];

const tools = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions.get(
  'bot-comm',
)!.tools!;

type ToolResult = { output: { text: string }[]; isError?: boolean; details?: { taskId?: string | null } };

const callTool = (name: string, args: Record<string, unknown>, conversationId: string): Promise<ToolResult> =>
  (
    tools.find((candidate) => candidate.name === name) as unknown as {
      execute: (a: unknown, api: unknown, c: unknown) => Promise<ToolResult>;
    }
  ).execute(args, { conversationId: conversationIdOf(conversationId) }, ctx);

const texts = async (conversationId: string) =>
  (await platform.transcript(conversationId)).map((entry) => entry.text);

/** The task in the state `continue_in_background` leaves it: a worker on the row, and a real assignment parked. */
async function backgroundTask(taskId: string): Promise<{ worker: string; runtimeTaskId: number }> {
  const owner = Number(
    await platform.harnessInstance.commit(
      async (tx) =>
        tx.createTask(
          Hanging,
          { tag: `relay-${taskId}` },
          { ownership: { kind: 'conversation' }, conversationId: conversationIdOf(pmDm), background: true },
        ),
      ctx,
    ),
  );
  owners.push(owner);
  const created = await platform.createTaskWorkerConversation({
    botId: dev.id,
    boardTaskId: taskId,
    title: '后台任务',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  platform.db.upsertTask(boardRow(taskId, { workerConversationId: created.conversationId, runtimeTaskId: String(owner) }));

  const runtimeTaskId = Number(
    await platform.harnessInstance.commit(
      async (tx) =>
        tx.createTask(createAssignmentTask(services as never), assignmentInput(taskId), {
          ownership: { kind: 'conversation' },
          conversationId: conversationIdOf(pmDm),
          background: true,
        }),
      ctx,
    ),
  );
  owners.push(runtimeTaskId);
  platform.db.upsertTask({ ...platform.db.getTask(taskId)!, runtimeTaskId: String(runtimeTaskId) });

  // Parked = `sleepUntil` was taken: the assignment holds no invocation and wakes on its own (D54).
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const record = await platform.harnessInstance.getTask(runtimeTaskId as never, ctx);
    if ((record?.state as { status?: string } | undefined)?.status === 'sleeping') break;
    await sleep(50);
  }
  return { worker: created.conversationId, runtimeTaskId };
}

/** Make the worker look busy with a phantom run, so two instructions queue instead of being placed one by one. */
async function fakeRunning(conversationId: string): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, conversationIdOf(conversationId));
    (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
  }, ctx);
  assert.equal((await platform.liveState(conversationId)).running, true, 'the worker now looks busy');
}

const submissionStatusOf = (requestId: string): string | undefined => {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    const row = db
      .prepare('SELECT status FROM submissions WHERE request_id = ?')
      .get(JSON.stringify(requestId)) as { status: string } | undefined;
    return row?.status;
  } finally {
    db.close();
  }
};

after(async () => {
  for (const id of owners) {
    try {
      await platform.harnessInstance.abortTask(id as never, ctx);
    } catch {
      // already terminal
    }
  }
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 验收 1 + 2
test('a delegator’s addendum wakes the executor in its dm, and that turn does not complete the task', async () => {
  const taskId = 'trelay-1';
  const { worker } = await backgroundTask(taskId);

  // Let the assignment's own spec run finish first, so what follows can only be the addendum waking DEV up.
  const idleBy = Date.now() + 20_000;
  while ((await platform.liveState(devDm)).running && Date.now() < idleBy) await sleep(50);
  assert.equal((await platform.liveState(devDm)).running, false, 'DEV is idle before the addendum');
  const beforeRequests = started;
  const workerBefore = (await texts(worker)).length;

  const result = await callTool('message_task', { taskId, text: 'PM：这个任务加一条——把读路径也换成新接口。' }, pmDm);
  assert.notEqual(result.isError, true, result.output[0]!.text);

  // It landed in DEV's own conversation, framed as an addendum it has to relay...
  const dm = await texts(devDm);
  const addendum = dm.find((text) => text.includes('把读路径也换成新接口'));
  assert.ok(addendum, 'the addendum is in DEV’s dm');
  assert.match(addendum!, /任务 #trelay-1/);
  assert.match(addendum!, /追加要求/);
  assert.match(addendum!, /message_worker/);
  // ...and the worker heard nothing.
  assert.equal((await texts(worker)).length, workerBefore, 'the worker received nothing — the red line holds');

  // DEV was woken: a new model request goes out, and its answer lands in the dm.
  const wokeBy = Date.now() + 20_000;
  while (started === beforeRequests && Date.now() < wokeBy) await sleep(50);
  assert.ok(started > beforeRequests, 'the executor ran a turn for the addendum');
  const answeredBy = Date.now() + 20_000;
  while (!(await texts(devDm)).some((text) => text.includes('DEV-ANSWER')) && Date.now() < answeredBy) await sleep(50);
  assert.ok((await texts(devDm)).some((text) => text.includes('DEV-ANSWER')), 'and finished it');

  // That turn is not the task's result: the row stands still and the assignment is still parked. (The phase-level
  // proof — that `awaiting` parks again instead of walking to `report` — is the test below, because the parked phase
  // only polls every 15s and a wall-clock wait here would prove nothing.)
  const row = platform.db.getTask(taskId)!;
  assert.equal(row.status, 'running', 'the dm turn did not complete the task');
  assert.equal(row.result, '', 'and no result was written');
  const assignment = await platform.harnessInstance.getTask(Number(row.runtimeTaskId) as never, ctx);
  const status = (assignment?.state as { status?: string } | undefined)?.status;
  assert.ok(status === undefined || status === 'sleeping', `the assignment is still waiting, got ${String(status)}`);
});

// ---------------------------------------------------------------- 验收 2（相级）
test('the parked phase parks again when nothing was announced — a finished dm round is not a result', async () => {
  const taskId = 'trelay-3';
  const { worker } = await backgroundTask(taskId);
  const phases = createAssignmentTask(services as never).definition.phases;
  const captured: { state?: unknown } = {};
  const runtimeTaskId = Number(platform.db.getTask(taskId)!.runtimeTaskId);
  await phases.awaiting(
    {
      input: assignmentInput(taskId),
      state: {
        status: 'sleeping',
        checkpoint: { phase: 'awaiting', conversationId: devDm, workerConversationId: worker, startedAt: Date.now() },
      },
    } as never,
    {
      taskId: runtimeTaskId,
      now: () => Date.now(),
      signal: new AbortController().signal,
      commit: async (change: () => unknown) => {
        captured.state = await change();
      },
      sleepUntil: async (until: number, checkpoint: unknown) => {
        captured.state = { status: 'sleeping', until, checkpoint };
      },
      setTimer: (callback: () => void, delayMs: number) => {
        const handle = setTimeout(callback, delayMs);
        return () => clearTimeout(handle);
      },
      conversation: async (id: number) => platform.harnessInstance.conversation(id as never, ctx),
    } as never,
    ctx,
  );
  const state = captured.state as { status?: string; checkpoint?: { phase?: string } };
  assert.equal(state.status, 'sleeping', 'it parks again instead of reporting');
  assert.equal(state.checkpoint?.phase, 'awaiting', 'and it stays in the same phase');
});

// ---------------------------------------------------------------- 验收 3
test('two instructions to the worker fold: only the newest one is left waiting', async () => {
  const taskId = 'trelay-2';
  const { worker } = await backgroundTask(taskId);
  await fakeRunning(worker);

  const first = await callTool('message_worker', { taskId, text: 'DEV：先把索引补上' }, devDm);
  assert.notEqual(first.isError, true, first.output[0]!.text);
  const firstToken = platform.db.workerMessage(taskId)!;
  const second = await callTool('message_worker', { taskId, text: 'DEV：算了，先看写路径' }, devDm);
  assert.notEqual(second.isError, true, second.output[0]!.text);
  const secondToken = platform.db.workerMessage(taskId)!;
  assert.notEqual(firstToken, secondToken, 'each instruction gets its own token');

  assert.match(second.output[0]!.text, /上一条还排着队，已撤回/);
  assert.match(second.output[0]!.text, /当前工具轮结束后看到它/, 'it is steered in, not queued behind the round');
  assert.equal(
    submissionStatusOf(workerMessageRequestId(taskId, firstToken)),
    'unanswered',
    'the withdrawn instruction will never run',
  );
  assert.equal(submissionStatusOf(workerMessageRequestId(taskId, secondToken)), 'queued', 'only the newest waits');

  // Nothing a model can read carries the token.
  for (const text of await texts(worker)) {
    for (const token of [firstToken, secondToken]) assert.equal(text.includes(token), false);
    assert.equal(text.includes('wmsg:'), false, 'the request-id prefix must not reach the model');
  }
});
