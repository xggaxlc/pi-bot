import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// In-process server + throwaway data dir; no listener, no network, no model call.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-worker-execution-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { defineTask } = await import('@earendil-works/pi-durable');
const { app, platform } = await import('../src/server.js');
const { botHome, ensureDir } = await import('../src/config.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const noModel = { provider: 'nope', modelId: 'nope' };

const boss = platform.store.createBot({ name: 'Boss', model: noModel });
const worker = platform.store.createBot({ name: 'Worker', model: noModel });
const bossDm = String((await platform.ensureDmThread(boss.id)).id);
const workerDm = String((await platform.ensureDmThread(worker.id)).id);

/**
 * A harness task that stays **live** for the whole file: the harness refuses to create a conversation owned by a
 * terminal task, and producing a live one through `assignTask` would need a model. Its phase parks on the abort signal
 * so `stop()` (and `abortTask`) can settle it.
 */
const Hanging = defineTask<{ tag: string }, { phase: 'wait' }, void, object>({
  name: 'test.hanging',
  version: 1,
  initial: () => ({ phase: 'wait' }),
  phases: {
    wait: async (_task, _runtime, context) => {
      if (context.signal.aborted) return;
      await new Promise<void>((resolve) => context.signal.addEventListener('abort', () => resolve(), { once: true }));
    },
  },
});

const liveOwners: number[] = [];

/** A fresh live owner task: one worker per owner, so tests must not share one when they create workers. */
async function liveOwner(tag: string): Promise<number> {
  const id = await platform.harnessInstance.commit(
    async (tx) =>
      tx.createTask(
        Hanging,
        { tag },
        // `conversationId` is the delegator the task belongs to; any dm will do, nothing is ever reported.
        { ownership: { kind: 'conversation' }, conversationId: conversationIdOf(bossDm), background: true },
      ),
    BACKGROUND_CONTEXT,
  );
  liveOwners.push(Number(id));
  return Number(id);
}

const liveRuntimeTaskId = await liveOwner('worker-fixture');

/**
 * A harness task id that already settled, for the paths that only need the row to *look* dispatched.
 */
const broken = platform.store.createBot({ name: 'Broken', model: noModel });
const brokenHome = botHome(broken.id);
ensureDir(path.dirname(brokenHome));
fs.rmSync(brokenHome, { recursive: true, force: true });
fs.writeFileSync(brokenHome, 'not a directory');

const failedDispatch = await app.request('/api/tasks', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ fromBotId: boss.id, toBotId: broken.id, title: 'harness task fixture', spec: '不会真的执行。' }),
});
const failedBoardId = ((await failedDispatch.json()) as { task: { id: string } }).task.id;
let terminalRuntimeTaskId = '';
for (let attempt = 0; attempt < 60; attempt += 1) {
  const row = platform.db.getTask(failedBoardId)!;
  if (row.status === 'failed' && row.runtimeTaskId) {
    terminalRuntimeTaskId = row.runtimeTaskId;
    break;
  }
  await sleep(100);
}
assert.ok(terminalRuntimeTaskId, 'a harness task id is needed as the worker owner');

type Row = Parameters<typeof platform.db.upsertTask>[0];

const boardRow = (taskId: string, overrides: Partial<Row> = {}): Row => ({
  id: taskId,
  title: 'worker 执行',
  spec: 'spec',
  priority: 'normal',
  status: 'running',
  fromBotId: boss.id,
  fromConversationId: '1',
  toBotId: worker.id,
  conversationId: workerDm,
  runtimeTaskId: terminalRuntimeTaskId,
  depth: 1,
  progress: '已派发，等待接单',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  ...overrides,
});

/** Run one real hand-off to its terminal state (the model is `nope`, so it fails fast — the entries still land). */
async function runTask(title: string, spec: string): Promise<{ row: Row; id: string }> {
  const result = await platform.assignTask({
    fromConversationId: bossDm,
    toBotId: worker.id,
    title,
    spec,
    priority: 'normal',
  });
  assert.equal(result.ok, true, result.message);
  const id = result.task!.id;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const row = platform.db.getTask(id)!;
    if (['completed', 'failed', 'cancelled', 'timeout'].includes(row.status)) return { row, id };
    await sleep(50);
  }
  throw new Error(`task ${id} never settled`);
}

let workerExecuted: { row: Row; id: string };

test('a new task runs in its own worker conversation, not in the executor dm', async () => {
  workerExecuted = await runTask('worker 执行', 'SPEC-IN-WORKER');
  const { row } = workerExecuted;

  assert.equal(row.conversationId, workerDm, 'the dm is still on the row (the UI opens it, D1)');
  assert.ok(row.workerConversationId, 'and the worker is recorded next to it');
  assert.notEqual(row.workerConversationId, workerDm);

  const inWorker = await platform.transcript(String(row.workerConversationId));
  assert.ok(
    inWorker.some((entry) => entry.role === 'bot-message' && entry.text === 'SPEC-IN-WORKER'),
    'the spec was submitted into the worker',
  );

  const inDm = await platform.transcript(workerDm);
  assert.equal(
    inDm.some((entry) => entry.text === 'SPEC-IN-WORKER'),
    false,
    'the executor dm never sees the spec',
  );
  assert.equal(
    inDm.some((entry) => entry.role === 'bot-message' && entry.direction === 'request'),
    false,
    'and it holds no hand-off entry at all',
  );

  // 验收 2：执行方 DM 里只有回执副本，没有任何工具输出（那是 worker 的过程）。
  assert.equal(inDm.some((entry) => entry.role === 'tool'), false, 'no tool output leaked into the dm');
  assert.equal(
    inDm.some((entry) => entry.kind === 'app.task-card'),
    false,
    'the card belongs to the delegator, not to the executor',
  );
  assert.ok(
    inDm.some((entry) => entry.role === 'bot-message' && entry.direction === 'reply'),
    'the symmetric reply copy still lands in the dm (D53: checkpoint stays the dm)',
  );

  // The delegator's dm still shows exactly one card for the task, and nothing of the run itself.
  const cards = (await platform.transcript(bossDm)).filter(
    (entry) => entry.kind === 'app.task-card' && entry.taskId === workerExecuted.id,
  );
  assert.equal(cards.length, 1, 'one card in the delegator dm');

  // 验收 8：owner 边真的是 harness 任务 id（不是看板 id）。
  const owner = await platform.harnessInstance.commit(
    async (tx) => (await tx.conversation(conversationIdOf(String(row.workerConversationId))))?.owner,
    BACKGROUND_CONTEXT,
  );
  assert.equal(Number(owner?.taskId), Number(row.runtimeTaskId), 'the worker is owned by the harness task');
  assert.notEqual(Number(owner?.taskId), Number(workerExecuted.id), 'and not by the board id');
});

test('the task detail reads the worker, not the dm', async () => {
  const { row, id } = workerExecuted;
  const entries = await platform.transcriptForTask(workerDm, id);
  assert.ok(
    entries.some((entry) => entry.text === 'SPEC-IN-WORKER'),
    'transcriptForTask follows the worker even though the caller named the dm',
  );
  assert.equal(
    entries.some((entry) => entry.role === 'bot-message' && entry.direction === 'reply'),
    false,
    'the dm reply copy is not part of the task interval',
  );
  assert.ok(row.workerConversationId);
});

test('message_task delivers into the worker, not into the dm', async () => {
  const created = await platform.createTaskWorkerConversation({
    botId: worker.id,
    boardTaskId: 'tmsg-task',
    title: 'message fixture',
    depth: 1,
    runtimeTaskId: liveRuntimeTaskId as never,
  });
  platform.db.upsertTask(boardRow('tmsg-task', { workerConversationId: created.conversationId }));

  const result = await platform.messageTask({
    taskId: 'tmsg-task',
    text: 'STEER-IN-WORKER',
    mode: 'steer',
    fromBotId: boss.id,
  });
  assert.equal(result.ok, true, result.message);

  const inWorker = await platform.transcript(created.conversationId);
  assert.ok(
    inWorker.some((entry) => entry.text.includes('STEER-IN-WORKER')),
    'the steering text landed in the worker',
  );
  const inDm = await platform.transcript(workerDm);
  assert.equal(
    inDm.some((entry) => entry.text.includes('STEER-IN-WORKER')),
    false,
    'the executor dm stays out of it',
  );
});

test('a replayed open reuses the worker instead of creating a second one', async () => {
  const owner = await liveOwner('replay');
  const first = await platform.createTaskWorkerConversation({
    botId: worker.id,
    boardTaskId: 'treplay',
    title: 'replay',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  const second = await platform.createTaskWorkerConversation({
    botId: worker.id,
    boardTaskId: 'treplay',
    title: 'replay',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  assert.equal(first.created, true);
  assert.equal(second.created, false, 'the owner edge is found again, nothing is created');
  assert.equal(second.conversationId, first.conversationId);

  assert.equal(
    (await platform.listThreads()).some((thread) => thread.conversationId === first.conversationId),
    false,
    'a worker is never a sidebar window',
  );
  const threads = (platform as unknown as { threads: import('../src/runtime/threads.js').ThreadService }).threads;
  assert.equal(
    (await threads.threads()).filter((thread) => thread.conversationId === first.conversationId).length,
    1,
    'exactly one index entry — the replay found it instead of adding another',
  );
});

test('the owner must be a harness task: a wrong id is refused before anything is created', async () => {
  await assert.rejects(
    () =>
      platform.createTaskWorkerConversation({
        botId: worker.id,
        boardTaskId: 'tbad',
        title: 'bad owner',
        depth: 1,
        runtimeTaskId: 987654321 as never,
      }),
    /不存在/,
  );
});

test('cancel stops the task-owned round, and leaves the dm alone', async () => {
  const created = await platform.createTaskWorkerConversation({
    botId: worker.id,
    boardTaskId: 'tcancel-worker',
    title: 'cancel fixture',
    depth: 1,
    runtimeTaskId: liveRuntimeTaskId as never,
  });
  platform.db.upsertTask(boardRow('tcancel-worker', { workerConversationId: created.conversationId }));

  // A placed hand-off inside the worker (the round already took it) and a queued user message in the dm.
  const placedHandoff = insertSubmission(created.conversationId, 'placed', 'assign:tcancel-worker');
  const dmQueued = insertSubmission(workerDm, 'queued', null);

  const response = await app.request('/api/tasks/tcancel-worker/cancel', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: '测试取消' }),
  });
  const body = (await response.json()) as { ok: boolean; message: string };
  assert.equal(response.status, 200);
  assert.match(body.message, /执行线程已中止/, 'the wording matches what the abort now really does');
  assert.equal(body.message.includes('无法撤回'), false, 'no more "cannot withdraw this round" for a worker task');

  const row = platform.db.getTask('tcancel-worker')!;
  assert.equal(row.status, 'cancelled');
  assert.equal(row.progress, '已取消（执行线程已中止）');

  assert.equal(submissionStatus(placedHandoff), 'placed', 'a placed hand-off is still in the worker transcript');
  assert.equal(submissionStatus(dmQueued), 'queued', "the dm's own queue is untouched (no Conversation.abort)");
});

test('depth follows the task chain through the worker, registration or not', async () => {
  const { row } = workerExecuted;
  const workerConv = String(row.workerConversationId);

  // Registered driver (the normal case while the run is live). The row has to be live: a terminal row never sets a
  // depth (D36's tombstone guard).
  platform.db.upsertTask(boardRow('tdepth-live', { workerConversationId: workerConv, depth: 1, status: 'running' }));
  platform.markTaskDriver(workerConv, 'tdepth-live');
  try {
    assert.equal(platform.dispatchDepth(workerConv), 2, 'a hand-off made inside the worker counts one level below its task');
  } finally {
    platform.clearTaskDriver(workerConv, 'tdepth-live');
  }

  // After a restart the registration map is empty: the row itself has to carry the chain, and it does so through
  // `workerConversationId` (D53). Without that, every worker-driven hand-off falls back to depth 1 and `maxDepth`
  // silently stops working (D36).
  const owner = await liveOwner('depth');
  const created = await platform.createTaskWorkerConversation({
    botId: worker.id,
    boardTaskId: 'tdepth-restart',
    title: 'depth fixture',
    depth: 3,
    runtimeTaskId: owner as never,
  });
  platform.db.upsertTask(
    boardRow('tdepth-restart', { workerConversationId: created.conversationId, depth: 3, status: 'running' }),
  );
  assert.equal(platform.dispatchDepth(created.conversationId), 4, 'a cold start still sees the parent through the worker id');
});


after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** A submission written straight into harness storage: the state a hand-off sits in while the conversation is busy. */
function insertSubmission(conversationId: string, status: 'queued' | 'placed', requestId: string | null): number {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    const nextId = (db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM submissions').get() as { n: number }).n;
    db.prepare('INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, ?, ?, ?, ?)').run(
      nextId,
      Number(conversationIdOf(conversationId)),
      requestId === null ? null : JSON.stringify(requestId),
      status,
      JSON.stringify({
        id: nextId,
        conversationId: Number(conversationIdOf(conversationId)),
        ...(requestId === null ? {} : { requestId }),
        type: 'input',
        status,
        ...(status === 'placed' ? { entry: 1 } : {}),
      }),
    );
    return nextId;
  } finally {
    db.close();
  }
}

function submissionStatus(id: number): string {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    return (db.prepare('SELECT status FROM submissions WHERE id = ?').get(id) as { status: string }).status;
  } finally {
    db.close();
  }
}
