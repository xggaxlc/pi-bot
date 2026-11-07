import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';

// In-process server + throwaway data dir; no listener, no network, no model call.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-cancel-queued-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { botHome, ensureDir } = await import('../src/config.js');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const boss = platform.store.createBot({ name: 'Boss' });
const worker = platform.store.createBot({ name: 'Worker' });
const workerDm = await platform.ensureDmThread(worker.id);
const workerConversationId = Number(workerDm.id);

// A real, already-terminal harness task so `abortTask` has something to mark (it throws on an unknown id, and
// the cancel path always has a dispatched task behind the board row). It comes from an `open`-phase failure:
// the target bot's `home` is a plain file, so nothing ever reaches a model.
const broken = platform.store.createBot({ name: 'Broken' });
const brokenHome = botHome(broken.id);
ensureDir(path.dirname(brokenHome));
fs.rmSync(brokenHome, { recursive: true, force: true });
fs.writeFileSync(brokenHome, 'not a directory');

const failedAssignment = await app.request('/api/tasks', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ fromBotId: boss.id, toBotId: broken.id, title: 'terminal task fixture', spec: '不会真的执行。' }),
});
const failedTaskId = ((await failedAssignment.json()) as { task: { id: string } }).task.id;
let terminalRuntimeTaskId = '';
for (let attempt = 0; attempt < 60; attempt += 1) {
  const row = platform.db.getTask(failedTaskId)!;
  if (row.status === 'failed' && row.runtimeTaskId) {
    terminalRuntimeTaskId = row.runtimeTaskId;
    break;
  }
  await sleep(100);
}
assert.ok(terminalRuntimeTaskId, 'a terminal harness task id is needed for the fixtures');

/** A board row as `assignTask` leaves it after dispatch: running, with a conversation and a runtime task id. */
const boardRow = (taskId: string) => ({
  id: taskId,
  title: 'queued hand-off fixture',
  spec: '这条件只会进 DM 队列，不会真的执行。',
  priority: 'normal' as const,
  status: 'running' as const,
  fromBotId: boss.id,
  fromConversationId: '1',
  toBotId: worker.id,
  conversationId: String(workerConversationId),
  runtimeTaskId: terminalRuntimeTaskId,
  depth: 1,
  progress: '已派发，等待接单',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
});

/**
 * A queued/placed submission in the target dm, written straight into harness storage: the state a hand-off sits
 * in while the dm is busy. Producing it for real would need a model run (which is exactly what this file proves
 * no longer happens), and the harness has no pause API to freeze a conversation.
 */
const insertSubmission = (taskId: string, status: 'queued' | 'placed', requestId: string | null): number => {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    const nextId = (db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM submissions').get() as { n: number }).n;
    db.prepare('INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, ?, ?, ?, ?)').run(
      nextId,
      workerConversationId,
      requestId === null ? null : JSON.stringify(requestId),
      status,
      JSON.stringify({
        id: nextId,
        conversationId: workerConversationId,
        ...(requestId === null ? {} : { requestId }),
        type: 'input',
        status,
        // `placed` means the input is in the transcript and owned by a run: the record carries the entry id.
        ...(status === 'placed' ? { entry: 1 } : {}),
      }),
    );
    return nextId;
  } finally {
    db.close();
  }
};

const submissionStatus = (id: number): string => {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    return (db.prepare('SELECT status FROM submissions WHERE id = ?').get(id) as { status: string }).status;
  } finally {
    db.close();
  }
};

const cancel = async (taskId: string) => {
  const res = await app.request(`/api/tasks/${taskId}/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: '测试取消' }),
  });
  return { status: res.status, body: (await res.json()) as { ok: boolean; message: string } };
};

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('a queued hand-off is withdrawn, so the cancelled task never runs', async () => {
  platform.db.upsertTask(boardRow('tcancel-queued'));
  const submissionId = insertSubmission('tcancel-queued', 'queued', 'assign:tcancel-queued');

  const result = await cancel('tcancel-queued');
  assert.equal(result.status, 200);
  assert.match(result.body.message, /撤回/, 'the answer says the queued hand-off was withdrawn');

  assert.equal(submissionStatus(submissionId), 'unanswered', 'the queued input must be settled as withdrawn');
  const board = platform.db.getTask('tcancel-queued')!;
  assert.equal(board.status, 'cancelled');
  assert.equal(board.progress, '已取消（排队中的派发已撤回）');
});

test('a hand-off that is already executing is not withdrawn, and the board says so', async () => {
  platform.db.upsertTask(boardRow('tcancel-placed'));
  const submissionId = insertSubmission('tcancel-placed', 'placed', 'assign:tcancel-placed');

  const result = await cancel('tcancel-placed');
  assert.equal(result.status, 200);
  assert.match(result.body.message, /已经在执行/, 'no pretending the work stopped');
  assert.match(result.body.message, /无法撤回/);

  assert.equal(submissionStatus(submissionId), 'placed', 'a placed submission stays in the transcript');
  const board = platform.db.getTask('tcancel-placed')!;
  assert.equal(board.status, 'cancelled');
  assert.equal(board.progress, '已取消（该任务已在执行，无法撤回当前这一轮）');
});

test("the dm's other queued inputs survive a cancel (never Conversation.abort)", async () => {
  platform.db.upsertTask(boardRow('tcancel-scoped'));
  const handoffId = insertSubmission('tcancel-scoped', 'queued', 'assign:tcancel-scoped');
  // The user's own queued message, and another bot's queued hand-off: both share the same dm.
  const userInputId = insertSubmission('tcancel-scoped', 'queued', null);
  const otherHandoffId = insertSubmission('tcancel-scoped', 'queued', 'assign:someonet-else');

  await cancel('tcancel-scoped');

  assert.equal(submissionStatus(handoffId), 'unanswered', 'our hand-off is withdrawn');
  assert.equal(submissionStatus(userInputId), 'queued', "the user's own queued input is untouched");
  assert.equal(submissionStatus(otherHandoffId), 'queued', "another task's queued hand-off is untouched");
});
