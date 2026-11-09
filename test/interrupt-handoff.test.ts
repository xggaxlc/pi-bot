import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
const { LiveDoc } = await import('@earendil-works/pi-durable');

// In-process server + throwaway data dir; no listener, no network, no model call. The queued inputs are produced
// **through the harness** (a phantom run makes the dm busy), so submission ids are minted by durable itself: the
// id space is global (`durable_metadata.next_id` + `record_ids`) and hand-written ids eventually collide.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-interrupt-handoff-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');

const boss = platform.store.createBot({ name: 'Boss' });
const worker = platform.store.createBot({ name: 'Worker' });
// An unresolvable model keeps every run these tests start free: it fails in `no_model` within milliseconds.
platform.store.saveBot({ ...boss, model: { provider: 'nope', modelId: 'nope' } });
platform.store.saveBot({ ...worker, model: { provider: 'nope', modelId: 'nope' } });

const bossDm = await platform.ensureDmThread(boss.id);
const bossConversationId = Number(bossDm.id);
const bossDmKey = String(bossDm.id);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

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

/**
 * Pretend a run is in flight: the interrupt then takes its real path (`conversation.abort()` withdraws the queued
 * inputs and they are replayed), and the same phantom run makes the dm "busy", which is what queues the fixtures
 * below through the harness. Producing a real run needs a model; the abort only reads `pi.live`, and a phantom
 * run aborts cleanly (no such task is marked, nothing runs).
 */
const fakeRunning = async (): Promise<void> => {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, bossConversationId);
    (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
  }, BACKGROUND_CONTEXT);
  assert.equal((await platform.liveState(bossDmKey)).running, true, 'the dm now looks busy');
};

const clearRunning = async (): Promise<void> => {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, bossConversationId);
    delete (live as never as { run?: unknown }).run;
  }, BACKGROUND_CONTEXT);
};

/**
 * Queue one input the way a busy dm does (`whenBusy: 'followUp'` + the phantom run). The id comes from the
 * harness, and the inbox item it lands in carries no request id — resolving that is part of what is under test.
 */
async function queueInput(
  requestId: string | null,
  text: string,
  kind = 'app.chat',
  data: Record<string, unknown> = {},
): Promise<string> {
  const conversation = await platform.harnessInstance.conversation(bossConversationId, BACKGROUND_CONTEXT);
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

/** Force a queued submission into `placed` (the state a live round has) without touching its id. */
function markPlaced(submissionId: string): void {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  // `node:sqlite` defaults to `busy_timeout = 0`: a write landing while the platform is committing would fail with
  // `database is locked` (the old `insertSubmission` had 20 retries; this direct UPDATE has none). Wait instead.
  db.exec('PRAGMA busy_timeout = 5000');
  try {
    const row = db.prepare('SELECT record FROM submissions WHERE id = ?').get(Number(submissionId)) as { record: string };
    const record = { ...JSON.parse(row.record), status: 'placed', entry: 1 };
    db.prepare('UPDATE submissions SET status = ?, record = ? WHERE id = ?').run('placed', JSON.stringify(record), Number(submissionId));
  } finally {
    db.close();
  }
}

/** Abort whatever is still queued here, so the next test's `interruptedTasks` count is its own. */
async function drainQueue(): Promise<void> {
  const inspection = await platform.harnessInstance.inspect(BACKGROUND_CONTEXT);
  for (const submission of inspection.submissions) {
    if (submission.conversationId !== bossConversationId || submission.status !== 'queued') continue;
    await platform.harnessInstance.abortSubmission(submission.id, BACKGROUND_CONTEXT, bossConversationId);
  }
}

/** What the interrupt's own `conversation.abort()` does to a queued input. */
const withdraw = async (submissionId: string): Promise<void> => {
  const outcome = await platform.harnessInstance.abortSubmission(
    Number(submissionId) as never,
    BACKGROUND_CONTEXT,
    bossConversationId,
  );
  assert.equal(outcome, 'aborted', `fixture ${submissionId} must be withdrawn`);
};

/** What is queued in the dm right now, as the entry text of each item. */
async function inboxTexts(): Promise<string[]> {
  const conversation = await platform.harnessInstance.conversation(bossConversationId, BACKGROUND_CONTEXT);
  const watch = await conversation!.watch(BACKGROUND_CONTEXT);
  try {
    const inbox = watch.value.docs['pi.inbox'] as { items?: Array<{ entry?: { data?: { text?: string } } }> } | undefined;
    return (inbox?.items ?? []).map((item) => String(item?.entry?.data?.text ?? ''));
  } finally {
    await watch.stop();
  }
}

const interrupt = async (text = '打断一下') => platform.sendUserMessage({ botId: boss.id, text, mode: 'interrupt' });

/** The DM's entries as the chat window sees them (needed for the note assertion). */
const transcript = async () => platform.transcript(bossDmKey);

test('an interrupt closes the board row of a withdrawn hand-off instead of leaving it running', async () => {
  const taskId = 'tinterrupt1';
  platform.db.upsertTask(boardRow(taskId));

  await fakeRunning();
  // No manual withdrawal: the interrupt's own `conversation.abort()` is what drops it.
  await queueInput(`assign:${taskId}`, '派发正文');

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
  await clearRunning();
});

test('an interrupt leaves work that is already executing alone', async () => {
  const liveId = 'tinterrupt-live';
  // A hand-off that had been *placed*: the target dm took it and started answering, so aborting the run cannot
  // un-deliver it. Its submission reads `unanswered` after the abort, yet the work really ran — the row must not
  // be closed as "never executed" (that is why the queued set is recorded before the abort).
  await fakeRunning();
  platform.db.upsertTask(boardRow(liveId));
  const placed = await queueInput(`assign:${liveId}`, 'PLACED-MARK 正在跑的那一轮');
  markPlaced(placed);
  // A user's own queued message has no board row at all; it is replayed (asserted in the matrix test).
  const userQueued = await queueInput(null, 'USERKEEP-MARK 用户自己的排队文本');

  await interrupt('再打断一次');

  const board = platform.db.getTask(liveId)!;
  assert.equal(board.status, 'running', 'an in-flight hand-off keeps its row');
  assert.equal(board.progress, '已派发，等待接单');

  // The interrupt's own message is queued behind the phantom run; it must still be there.
  assert.ok((await inboxTexts()).some((text) => text.includes('再打断一次')), 'the interrupt text is submitted');

  await drainQueue();
  await clearRunning();
});

test('the stop button (abortThread) closes a withdrawn hand-off the same way', async () => {
  const taskId = 'tinterrupt-stop';
  platform.db.upsertTask(boardRow(taskId));

  await fakeRunning();
  await queueInput(`assign:${taskId}`, '派发正文（停止按钮）');

  await platform.abortThread(bossDmKey);

  const board = platform.db.getTask(taskId)!;
  assert.equal(board.status, 'failed', 'the other abort entry point must not leave it running either');
  assert.equal(board.progress, '用户打断：派发已被撤回，任务未执行');
  // D42 visibility applies to both entry points: the stop button says what it dropped.
  const notes = (await transcript()).filter((entry) => entry.kind === 'app.note' && entry.text.includes('用户打断'));
  assert.ok(notes.length > 0, 'the stop button is visible in the chat, not silent');
  assert.ok(
    notes.some((entry) => entry.text.includes(`#${taskId}`)),
    `the note names the task it dropped, got: ${notes.map((entry) => entry.text).join(' | ')}`,
  );
  await clearRunning();
});

test('the stop button keeps the queued messages it never meant to stop (D118)', async () => {
  const taskId = 'tstop-matrix';
  platform.db.upsertTask(boardRow(taskId));

  await fakeRunning();
  await queueInput(`assign:${taskId}`, 'STOPHANDOFF-MARK 派发正文', 'app.bot-message', {
    from: boss.id, to: worker.id, direction: 'request', taskId,
  });
  // The three that must survive: a finished task's reply, a `message_task` instruction, the user's own text.
  await queueInput('report:tstop-reply', 'STOPREPLY-MARK 任务 #tstop-reply 完成', 'app.bot-message', {
    from: worker.id, to: boss.id, direction: 'reply', taskId: 'tstop-reply',
  });
  await queueInput(null, 'STOPINSTRUCTION-MARK 再看一眼日志', 'app.bot-message', {
    from: boss.id, to: worker.id, direction: 'request', taskId: 'tstop-other',
  });
  await queueInput(null, 'STOPUSER-MARK 用户排队的那句', 'app.chat', { author: 'user' });

  await platform.abortThread(bossDmKey);

  assert.equal(platform.db.getTask(taskId)!.status, 'failed', 'the hand-off is closed, not replayed');
  const queued = await inboxTexts();
  for (const marker of ['STOPREPLY-MARK', 'STOPINSTRUCTION-MARK', 'STOPUSER-MARK']) {
    assert.ok(queued.some((text) => text.includes(marker)), `${marker} must survive the stop button`);
  }
  assert.equal(
    queued.some((text) => text.includes('STOPHANDOFF-MARK')),
    false,
    'a hand-off is never replayed as plain text',
  );
  await clearRunning();
});

test('the stop button with nothing queued but a message never writes a note', async () => {
  const notes = async () =>
    (await transcript()).filter((entry) => entry.kind === 'app.note' && entry.text.includes('用户打断')).length;
  const before = await notes();

  await fakeRunning();
  await queueInput('report:tstop-only', 'STOPONLY-MARK 只有一条回执', 'app.bot-message', {
    from: worker.id, to: boss.id, direction: 'reply', taskId: 'tstop-only',
  });
  await platform.abortThread(bossDmKey);

  assert.ok(
    (await inboxTexts()).some((text) => text.includes('STOPONLY-MARK')),
    'a queued reply is not a reason to claim anything was withdrawn',
  );
  assert.equal(await notes(), before, 'no note when no hand-off was withdrawn');
  await clearRunning();
});

test('an idle stop button withdraws nothing at all', async () => {
  // Queued while a run existed, then the run ends: the dm is idle with items still waiting. A stop pressed now
  // must not act as an excuse to empty the queue (`Conversation.abort()` withdraws every queued input).
  await fakeRunning();
  await queueInput(null, 'IDLEKEEP-MARK 用户排队的文本', 'app.chat', { author: 'user' });
  await clearRunning();
  assert.equal((await platform.liveState(bossDmKey)).running, false, 'the dm is idle now');

  await platform.abortThread(bossDmKey);

  assert.ok(
    (await inboxTexts()).some((text) => text.includes('IDLEKEEP-MARK')),
    'an idle stop must not swallow what was queued',
  );
  await drainQueue();
});

test('only hand-offs are dropped: a reply, a message_task instruction and a send_message all come back', async () => {
  const taskId = 'tmatrix-assign';
  platform.db.upsertTask(boardRow(taskId));

  await fakeRunning();
  await queueInput(`assign:${taskId}`, 'HANDOFF-MARK 派发正文', 'app.bot-message', {
    from: boss.id, to: worker.id, direction: 'request', taskId,
  });
  await queueInput('report:tsome-task', 'REPLY-MARK 任务 #tsome-task 完成', 'app.bot-message', {
    from: worker.id, to: boss.id, direction: 'reply', taskId: 'tsome-task',
  });
  // `message_task` submits without a request id (only `assign:` and `report:` carry one).
  await queueInput(null, 'INSTRUCTION-MARK 再检查一下日志', 'app.bot-message', {
    from: boss.id, to: worker.id, direction: 'request', taskId: 'tother-task',
  });
  await queueInput(null, 'SEND-MARK 随便聊聊', 'app.bot-message', { from: boss.id, to: worker.id, direction: 'request' });
  await queueInput(null, 'USER-MARK 用户排队的那句', 'app.chat', { author: 'user' });

  const result = await interrupt('打断-矩阵').finally(clearRunning);

  // The hand-off is closed and counted; every other queued input is put back in the queue.
  assert.equal(result.interruptedTasks, 1, 'exactly one hand-off was dropped');
  assert.equal(platform.db.getTask(taskId)!.status, 'failed', 'the hand-off row is closed');

  const queued = await inboxTexts();
  for (const marker of ['REPLY-MARK', 'INSTRUCTION-MARK', 'SEND-MARK', 'USER-MARK']) {
    assert.ok(queued.some((text) => text.includes(marker)), `${marker} must be re-queued, not swallowed`);
  }
  assert.equal(queued.some((text) => text.includes('HANDOFF-MARK')), false, 'a hand-off is never replayed as plain text');
});

test('a queued task reply survives an interrupt on its own', async () => {
  await fakeRunning();
  await queueInput('report:tsecond-task', 'REPLY2-MARK 任务 #tsecond-task 完成', 'app.bot-message', {
    from: worker.id, to: boss.id, direction: 'reply', taskId: 'tsecond-task',
  });

  const result = await interrupt('打断-回执').finally(clearRunning);
  assert.equal(result.interruptedTasks, 0, 'a reply is not a hand-off');

  const queued = await inboxTexts();
  assert.ok(queued.some((text) => text.includes('REPLY2-MARK')), 'the delegator still learns that the task finished');
});

test('the note is only written when something was actually withdrawn', async () => {
  const notes = async () =>
    (await transcript()).filter((entry) => entry.kind === 'app.note' && entry.text.includes('用户打断')).length;
  const before = await notes();

  // Nothing queued: the abort drops nothing, so it must not claim it did.
  await fakeRunning();
  await interrupt('打断-空').finally(clearRunning);
  assert.equal(await notes(), before, 'no note for an interrupt that withdrew nothing');
});

test('the interrupt itself still reaches the conversation', async () => {
  await fakeRunning();
  await interrupt('打断-送达').finally(clearRunning);
  // The dm was busy, so the text waits in the inbox; either place counts as "submitted", and it must not vanish.
  const queued = await inboxTexts();
  assert.ok(queued.some((text) => text.includes('打断-送达')), 'the interrupting message is submitted, not dropped');
  await drainQueue();
});
