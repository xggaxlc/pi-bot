import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/**
 * D59: the executor stops its own background execution.
 *
 * The probe is a fake OpenAI-compatible provider behind a real socket: a round counts as stopped only if the request
 * that carries it is cut off (started but never answered), which no field on the board row could tell us. Nothing here
 * spends model money — the provider is a local `node:http` server.
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-stop-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-stop-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const HOLD_MS = 1500;
let started = 0;
let answered = 0;
let cutOff = 0;

const provider = http.createServer((req, res) => {
  started += 1;
  req.resume();
  req.on('end', () => {
    res.on('close', () => {
      if (!res.writableEnded) cutOff += 1;
    });
    setTimeout(() => {
      if (res.destroyed || res.writableEnded) return;
      answered += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = {
        id: 'chunk-1',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'fake-1',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'FAKE-ANSWER' }, finish_reason: null }],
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
        apiKey: '{{SECRET_2fq5nprt}}',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 1024 }],
      },
    },
  }),
);

const { defineTask } = await import('@earendil-works/pi-durable');
const { platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');

const ctx = BACKGROUND_CONTEXT;
const fakeModel = { provider: 'fake', modelId: 'fake-1' };
const pm = platform.store.createBot({ name: 'PM', model: fakeModel });
const dev = platform.store.createBot({ name: 'DEV', model: fakeModel });
const pmDm = String((await platform.ensureDmThread(pm.id)).id);
const devDm = String((await platform.ensureDmThread(dev.id)).id);

type Row = Parameters<typeof platform.db.upsertTask>[0];

const boardRow = (taskId: string, overrides: Partial<Row> = {}): Row => ({
  id: taskId,
  title: '后台任务',
  spec: 'spec',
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

/** A task that already moved its work into its own worker, as `continue_in_background` leaves it. */
async function backgroundedTask(taskId: string): Promise<{ worker: string; owner: number }> {
  const owner = Number(
    await platform.harnessInstance.commit(
      async (tx) =>
        tx.createTask(
          Hanging,
          { tag: `stop-${taskId}` },
          { ownership: { kind: 'conversation' }, conversationId: conversationIdOf(devDm), background: true },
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
  return { worker: created.conversationId, owner };
}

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
  (await platform.transcript(conversationId)).map((entry) => `${entry.role}|${entry.text}`);

/** Counters are global to the file: every test compares against the baseline it took when it started. */
const probe = () => ({ started, answered, cutOff });

/** Wait until the provider has been hit `n` times — the round is really in flight at that point. */
async function waitForRequests(n: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (started < n) {
    if (Date.now() > deadline) throw new Error(`provider never saw request ${n} (seen ${started})`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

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

// ------------------------------------------------------- the stop itself
test('stop_background cuts the round off mid-request and leaves the task running', async () => {
  const taskId = 'tstop-1';
  const base = probe();
  const { worker, owner } = await backgroundedTask(taskId);

  const begun = await callTool('message_worker', { taskId, text: '把缓存层换成 LRU，跑完压测再回来' }, devDm);
  assert.notEqual(begun.isError, true, begun.output[0]!.text);
  const round = platform.workerRound(taskId)!;
  assert.ok(round, 'the round is on the row before it ends');
  await waitForRequests(base.started + 1);
  assert.equal(answered, base.answered, 'the provider is still holding the round open');

  const stopped = await callTool('stop_background', { taskId }, devDm);
  assert.notEqual(stopped.isError, true, stopped.output[0]!.text);
  assert.match(stopped.output[0]!.text, /后台执行已停/);
  assert.match(stopped.output[0]!.text, /仍在进行中/);

  // The evidence that it really stopped: the request was cut off instead of answered, and no answer landed.
  await waitFor(() => cutOff === base.cutOff + 1, 'the aborted request to be closed');
  assert.equal(started, base.started + 1, 'no retry was issued after the abort');
  assert.equal(answered, base.answered, 'the provider never got to answer');
  assert.ok(
    !(await texts(worker)).some((entry) => entry.includes('FAKE-ANSWER')),
    'nothing from the aborted round reached the transcript',
  );

  // The round ended as unfinished, and the row is untouched: the task is still alive and still the executor's to run.
  const outcome = await platform.taskRoundOutcome(round);
  assert.deepEqual(outcome, { status: 'unanswered', reason: 'aborted' });
  const row = platform.db.getTask(taskId)!;
  assert.equal(row.status, 'running');
  assert.equal(row.workerConversationId, worker, 'the worker conversation is kept for the next round');
  const ownerState = (await platform.harnessInstance.getTask(owner as never, ctx))?.state as
    | { status?: string }
    | undefined;
  assert.ok(
    ownerState?.status === undefined || !['completed', 'failed', 'cancelled', 'timeout'].includes(ownerState.status),
    `the task that owns the worker keeps running, got ${String(ownerState?.status)}`,
  );
});

// ------------------------------------------------------- reusable after a stop
test('after a stop the executor can start a new round — and only then does the model run again', async () => {
  const taskId = 'tstop-2';
  const base = probe();
  await backgroundedTask(taskId);

  await callTool('message_worker', { taskId, text: '第一轮：先把索引补上' }, devDm);
  await waitForRequests(base.started + 1);
  const stopped = await callTool('stop_background', { taskId }, devDm);
  assert.notEqual(stopped.isError, true, stopped.output[0]!.text);
  await waitFor(() => cutOff === base.cutOff + 1, 'the aborted request to be closed');

  // `continue_in_background` is gated on the live driver task, so stand in for the assignment's run phase here.
  platform.markTaskDriver(devDm, taskId);
  const resumed = await callTool('continue_in_background', { spec: '换成先改读路径，别动写路径' }, devDm);
  assert.notEqual(resumed.isError, true, resumed.output[0]!.text);

  await waitForRequests(base.started + 2);
  assert.equal(platform.db.getTask(taskId)!.status, 'running');
  assert.equal(platform.workerRounds(taskId), 1, 'the new round was counted');
  assert.ok(platform.db.getTask(taskId)!.workerConversationId, 'and it went into the same worker conversation');
  // Let this round finish before the next test looks at the counters (the provider answers after HOLD_MS).
  await waitFor(() => answered === base.answered + 1, 'the new round to be answered');
});

// ------------------------------------------------------- who may call it
test('a task that never left the foreground has nothing to stop', async () => {
  const taskId = 'tstop-3';
  platform.db.upsertTask(boardRow(taskId));

  const result = await callTool('stop_background', { taskId }, devDm);
  assert.equal(result.isError, true);
  assert.match(result.output[0]!.text, /不是这个会话里的后台任务/);
});

test('a delegator cannot stop another bot’s worker: the task id does not resolve for it', async () => {
  const taskId = 'tstop-4';
  const base = probe();
  await backgroundedTask(taskId);
  await callTool('message_worker', { taskId, text: '跑一轮，等着被我停' }, devDm);
  await waitForRequests(base.started + 1);

  const fromPm = await callTool('stop_background', { taskId }, pmDm);
  assert.equal(fromPm.isError, true);
  assert.match(fromPm.output[0]!.text, /不是这个会话里的后台任务/);
  assert.equal(answered, base.answered, 'the round PM tried to stop is still the executor’s to stop');

  // ...and it is still the executor's to stop.
  const fromDev = await callTool('stop_background', { taskId }, devDm);
  assert.notEqual(fromDev.isError, true, fromDev.output[0]!.text);
  await waitFor(() => cutOff === base.cutOff + 1, 'the aborted request to be closed');
  assert.equal(answered, base.answered);
});
