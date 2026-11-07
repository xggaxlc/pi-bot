import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// In-process server + throwaway data dir; no listener, no network, no model call (same harness as
// `cancel-queued.test.ts`: the queued hand-off is written straight into harness storage, because producing one
// for real needs a model run).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-interrupt-handoff-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const boss = platform.store.createBot({ name: 'Boss' });
const worker = platform.store.createBot({ name: 'Worker' });
// An unresolvable model keeps every run these tests start free: it fails in `no_model` within milliseconds.
platform.store.saveBot({ ...boss, model: { provider: 'nope', modelId: 'nope' } });
platform.store.saveBot({ ...worker, model: { provider: 'nope', modelId: 'nope' } });

const bossDm = await platform.ensureDmThread(boss.id);
const bossConversationId = Number(bossDm.id);
const bossDmKey = String(bossDm.id);

/** A board row as `assignTask` leaves it after dispatch: running, with a conversation and a runtime task id. */
const boardRow = (taskId: string, overrides: Partial<Parameters<typeof platform.db.upsertTask>[0]> = {}) => ({
  id: taskId,
  title: `interrupt fixture ${taskId}`,
  spec: '这条件只会进 DM 队列，不会真的执行。',
  priority: 'normal' as const,
  status: 'running' as const,
  fromBotId: boss.id,
  fromConversationId: '1',
  toBotId: worker.id,
  conversationId: bossDmKey,
  runtimeTaskId: null,
  depth: 1,
  progress: '已派发，等待接单',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  ...overrides,
});

/** A queued (`assign:`) submission in the dm, written into harness storage: what an interrupt is about to drop. */
const insertSubmission = async (taskId: string, status: 'queued' | 'placed', requestId: string | null): Promise<number> => {
  // The harness holds its own connection to runtime.db; a write from here can hit `database is locked`.
  for (let attempt = 0; ; attempt += 1) {
    try {
      return insertSubmissionOnce(taskId, status, requestId);
    } catch (error) {
      if (attempt >= 20 || !String(error).includes('database is locked')) throw error;
      await sleep(50);
    }
  }
};

const insertSubmissionOnce = (taskId: string, status: 'queued' | 'placed', requestId: string | null): number => {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    const nextId = (db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM submissions').get() as { n: number }).n;
    db.prepare('INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, ?, ?, ?, ?)').run(
      nextId,
      bossConversationId,
      requestId === null ? null : JSON.stringify(requestId),
      status,
      JSON.stringify({
        id: nextId,
        conversationId: bossConversationId,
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
};

const interrupt = async (text = '打断一下') =>
  platform.sendUserMessage({ botId: boss.id, text, mode: 'interrupt' });

/** The DM's entries as the chat window sees them (needed for the note assertion). */
const transcript = async () => platform.transcript(bossDmKey);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('an interrupt closes the board row of a withdrawn hand-off instead of leaving it running', async () => {
  const taskId = 'tinterrupt1';
  platform.db.upsertTask(boardRow(taskId));
  const submissionId = await insertSubmission(taskId, 'queued', `assign:${taskId}`);

  // What the interrupt's `conversation.abort()` does to a queued input: settle it `unanswered` / reason `aborted`.
  const outcome = await platform.harnessInstance.abortSubmission(submissionId, BACKGROUND_CONTEXT, bossConversationId);
  assert.equal(outcome, 'aborted', 'the queued hand-off is withdrawn');

  const result = await interrupt();
  assert.equal(result.interruptedTasks, 1, 'the caller is told that one task was dropped');

  const board = platform.db.getTask(taskId)!;
  assert.equal(board.status, 'failed', 'a withdrawn hand-off must not stay running');
  assert.equal(board.progress, '用户打断：派发已被撤回，任务未执行');
  assert.match(board.error, /重新派发/);
  assert.ok(board.completedAt && board.completedAt > 0);

  const entries = await transcript();
  const note = entries.find((entry) => entry.kind === 'app.note' && entry.text.includes('用户打断'));
  assert.ok(note, 'the interrupt is visible in the chat, not silent');
  assert.match(note!.text, /1 个排队中的派发/);
  assert.match(note!.text, new RegExp(`#${taskId}`));
});

test('an interrupt leaves a live hand-off, a queued one and the user own input alone', async () => {
  const liveId = 'tinterrupt-live';
  const queuedId = 'tinterrupt-queued';
  const userInputId = 'tinterrupt-user';

  platform.db.upsertTask(boardRow(liveId));
  await insertSubmission(liveId, 'placed', `assign:${liveId}`); // the run owns it: an interrupt cannot take it back

  platform.db.upsertTask(boardRow(queuedId, { progress: '排队中' }));
  await insertSubmission(queuedId, 'queued', `assign:${queuedId}`); // still queued: nothing was withdrawn

  platform.db.upsertTask(boardRow(userInputId, { progress: '排队中' }));
  await insertSubmission(userInputId, 'queued', null); // the user's own queued message

  await interrupt('再打断一次');

  // Per-row assertion, not the global count: an earlier test may have left a row that this interrupt closes.
  for (const id of [liveId, queuedId, userInputId]) {
    const board = platform.db.getTask(id)!;
    assert.equal(board.status, 'running', `${id} must not be touched`);
    assert.equal(board.progress, id === liveId ? '已派发，等待接单' : '排队中', `${id} keeps its progress`);
  }
});

test('the stop button (abortThread) closes a withdrawn hand-off the same way', async () => {
  const taskId = 'tinterrupt-stop';
  platform.db.upsertTask(boardRow(taskId));
  const submissionId = await insertSubmission(taskId, 'queued', `assign:${taskId}`);
  const outcome = await platform.harnessInstance.abortSubmission(submissionId, BACKGROUND_CONTEXT, bossConversationId);
  assert.equal(outcome, 'aborted');

  await platform.abortThread(bossDmKey);

  const board = platform.db.getTask(taskId)!;
  assert.equal(board.status, 'failed', 'the other abort entry point must not leave it running either');
  assert.equal(board.progress, '用户打断：派发已被撤回，任务未执行');
});

test('the note is only written when something was actually withdrawn', async () => {
  const notes = (await transcript()).filter((entry) => entry.kind === 'app.note' && entry.text.includes('用户打断'));
  // One per test that actually withdrew something (the interrupt and the stop button); the interrupts with
  // nothing withdrawn added none.
  assert.equal(notes.length, 2, 'no note for an interrupt that withdrew nothing');
});

test('the interrupt itself still reaches the conversation', async () => {
  // The user's own text is submitted after the abort; give the run a beat to settle (`no_model`).
  for (let i = 0; i < 40; i += 1) {
    const entries = await transcript();
    if (entries.some((entry) => entry.role === 'user' && entry.text.includes('打断一下'))) break;
    await sleep(50);
  }
  const entries = await transcript();
  assert.ok(
    entries.some((entry) => entry.role === 'user' && entry.text.includes('打断一下')),
    'the interrupting message is in the transcript',
  );
});
