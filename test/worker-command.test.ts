import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const { defineTask } = await import('@earendil-works/pi-durable');

// In-process server + throwaway data dir; no listener, no network, no model call.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-worker-command-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'nope', modelId: 'nope' };

/** PM (the delegator) and DEV (the executor). The red line is between them. */
const pm = platform.store.createBot({ name: 'PM', model: noModel });
const dev = platform.store.createBot({ name: 'DEV', model: noModel });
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

/** A live harness task, so a worker conversation has a real owner. */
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

const liveOwners: number[] = [];

async function liveOwner(tag: string): Promise<number> {
  const id = await platform.harnessInstance.commit(
    async (tx) =>
      tx.createTask(
        Hanging,
        { tag },
        { ownership: { kind: 'conversation' }, conversationId: conversationIdOf(pmDm), background: true },
      ),
    ctx,
  );
  liveOwners.push(Number(id));
  return Number(id);
}

/** A task that already moved work into its own worker, exactly as DEV's `continue_in_background` leaves it. */
async function backgroundedTask(taskId: string): Promise<{ worker: string; owner: number }> {
  const owner = await liveOwner(`redline-${taskId}`);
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
  (await platform.transcript(conversationId)).map((entry) => entry.text);

after(async () => {
  for (const id of liveOwners) {
    try {
      await platform.harnessInstance.abortTask(id as never, ctx);
    } catch {
      // already terminal
    }
  }
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 红线 1
test('a delegator’s message_task reaches DEV’s dm and never DEV’s worker', async () => {
  const taskId = 'tredline-1';
  const { worker } = await backgroundedTask(taskId);
  const workerBefore = (await texts(worker)).length;

  const result = await callTool('message_task', { taskId, text: 'PM：换成方案 B', mode: 'steer' }, pmDm);
  assert.notEqual(result.isError, true, result.output[0]!.text);

  assert.ok(
    (await texts(devDm)).some((text) => text.includes('PM：换成方案 B')),
    'the instruction lands in DEV’s own conversation',
  );
  assert.equal((await texts(worker)).length, workerBefore, 'the worker received nothing — the red line holds');
});

// ---------------------------------------------------------------- 红线 2
test('message_worker is reachable only from the executor’s own conversation', async () => {
  const taskId = 'tredline-2';
  const { worker } = await backgroundedTask(taskId);

  // PM tries the tool from its own dm: the task is not PM's (its `conversationId` is DEV's dm), so nothing matches.
  const fromPm = await callTool('message_worker', { text: 'PM 想直接指挥 worker' }, pmDm);
  assert.equal(fromPm.isError, true);
  assert.match(fromPm.output[0]!.text, /没有正在跑的后台任务/);
  assert.equal((await texts(worker)).length, 0, 'and the worker heard nothing');

  // DEV, in its own conversation, can — this is the only route into a worker. (Earlier tests left other background
  // tasks in this dm, so the executor names the one it means, exactly as the tool's own message asks it to.)
  const fromDev = await callTool('message_worker', { taskId, text: 'DEV：这一轮先别动缓存层' }, devDm);
  assert.notEqual(fromDev.isError, true, fromDev.output[0]!.text);
  assert.equal(fromDev.details?.taskId, taskId);
  assert.ok(
    (await texts(worker)).some((text) => text.includes('DEV：这一轮先别动缓存层')),
    'the executor’s own instruction reaches its worker',
  );
});

// ---------------------------------------------------------------- 红线 3
test('no parameter turns message_task into a route to a worker', async () => {
  const taskId = 'tredline-3';
  const { worker } = await backgroundedTask(taskId);
  const before = (await texts(worker)).length;

  // Every spelling of "aim at the worker" a model might try: the tool takes none of them.
  for (const args of [{ target: 'worker' }, { conversation: 'worker' }, { to: 'worker' }, { worker: true }]) {
    await callTool('message_task', { taskId, text: '试试打 worker', mode: 'steer', ...args }, pmDm);
  }
  assert.equal((await texts(worker)).length, before, 'still nothing in the worker');

  // The tool schema itself has no such field: reachability is a property of the surface, not of a runtime check.
  const schema = (tools.find((candidate) => candidate.name === 'message_task') as unknown as {
    parameters: { properties?: Record<string, unknown>; shape?: Record<string, unknown> };
  }).parameters;
  const fields = Object.keys(schema.properties ?? schema.shape ?? {});
  assert.deepEqual(fields.sort(), ['mode', 'taskId', 'text'], 'message_task only addresses a task, never a conversation');
});

// ---------------------------------------------------------------- 红线 4
test('cancelling is the one legitimate cross-bot action on a worker: it stops the whole task', async () => {
  const taskId = 'tredline-4';
  const { worker, owner } = await backgroundedTask(taskId);

  const result = await callTool('cancel_task', { taskId, reason: '方向没了' }, pmDm);
  assert.notEqual(result.isError, true, result.output[0]!.text);

  const record = await platform.harnessInstance.getTask(owner as never, ctx);
  const status = (record?.state as { status?: string } | undefined)?.status;
  assert.ok(
    status === undefined || ['completing', 'terminal'].includes(status),
    `the task that owns the worker is stopped too, got ${String(status)}`,
  );
  assert.equal(platform.db.getTask(taskId)!.status, 'cancelled');
  assert.ok(await platform.harnessInstance.conversation(conversationIdOf(worker), ctx), 'the conversation still exists');
});

// ---------------------------------------------------------------- 红线 5
test('a task without a worker has nothing to message, from either side', async () => {
  const taskId = 'tredline-5';
  platform.db.upsertTask(boardRow(taskId));

  const fromDev = await callTool('message_worker', { taskId, text: '还没转后台就想投' }, devDm);
  assert.equal(fromDev.isError, true);
  assert.match(fromDev.output[0]!.text, /不是这个会话里的后台任务/);

  // ...and `message_task` still works, because it never had anything to do with workers.
  const fromPm = await callTool('message_task', { taskId, text: 'PM：照原计划做', mode: 'steer' }, pmDm);
  assert.notEqual(fromPm.isError, true, fromPm.output[0]!.text);
  assert.ok((await texts(devDm)).some((text) => text.includes('PM：照原计划做')));
});
