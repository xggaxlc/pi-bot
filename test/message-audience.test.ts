import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const { LiveDoc, defineTask } = await import('@earendil-works/pi-durable');

/**
 * D125: **who** a task follow-up is for.
 *
 * `message_task` (a bot) must keep talking to the executor's **dm** (D58) — a bot never drives another bot's subagent.
 * The human operator of the task console is not a delegator, so what they type there belongs in the **worker**
 * conversation the console is rendering. The two are told apart by an explicit `audience` argument, never by the
 * caller's identity (`fromBotId` defaults to `task.fromBotId`, so a human and the delegator look identical), and the
 * default is `'bot'` so every caller that has not been updated keeps its old behaviour.
 *
 * In-process server + throwaway data dir; no listener, no network, no model call. The target conversation is **idle**,
 * so its submission is placed at once: the entry in that conversation's transcript is the instruction the next round is
 * fed, which is exactly what "the worker's next round sees it" means. Each test gets its own bots, because the dm is a
 * per-bot queue and leftovers from one case would show up in the next.
 */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-message-audience-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'nope', modelId: 'nope' };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Session {
  bossId: string;
  executorId: string;
  bossDm: string;
  executorDm: string;
}

let seq = 0;
let who: Session;

/** Fresh bots (hence fresh dms) for one case. */
async function newSession(): Promise<Session> {
  seq += 1;
  const boss = platform.store.createBot({ name: `Boss${seq}`, model: noModel });
  const executor = platform.store.createBot({ name: `Executor${seq}`, model: noModel });
  who = {
    bossId: boss.id,
    executorId: executor.id,
    bossDm: String((await platform.ensureDmThread(boss.id)).id),
    executorDm: String((await platform.ensureDmThread(executor.id)).id),
  };
  return who;
}

type Row = Parameters<typeof platform.db.upsertTask>[0];

const boardRow = (taskId: string, overrides: Partial<Row> = {}): Row => ({
  id: taskId,
  title: '追加指示去哪',
  spec: '原方向',
  priority: 'normal',
  status: 'running',
  fromBotId: who.bossId,
  fromConversationId: who.bossDm,
  toBotId: who.executorId,
  conversationId: who.executorDm,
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

/** A live harness task, so the worker conversation has the owner D53 requires. */
const Hanging = defineTask<{ tag: string }, { phase: 'wait' }, void, object>({
  name: 'test.audience.hanging',
  version: 1,
  initial: () => ({ phase: 'wait' }),
  phases: {
    wait: async (_task, runtime) => {
      if (runtime.signal.aborted) return;
      await new Promise<void>((resolve) => runtime.signal.addEventListener('abort', () => resolve(), { once: true }));
    },
  },
});

let ownerSeq = 0;
async function workerConversationOf(taskId: string): Promise<string> {
  ownerSeq += 1;
  const ownerId = await platform.harnessInstance.commit(
    async (tx) =>
      tx.createTask(
        Hanging,
        { tag: `audience-${taskId}-${ownerSeq}` },
        { ownership: { kind: 'conversation' }, conversationId: conversationIdOf(who.bossDm), background: true },
      ),
    ctx,
  );
  const created = await platform.createTaskWorkerConversation({
    botId: who.executorId,
    boardTaskId: taskId,
    title: '追加指示去哪',
    depth: 1,
    runtimeTaskId: Number(ownerId) as never,
  });
  return created.conversationId;
}

/** A board row that already moved its work into its own worker conversation (D53/D54). */
async function backgroundTask(taskId: string): Promise<string> {
  const workerConversation = await workerConversationOf(taskId);
  platform.db.upsertTask(boardRow(taskId, { workerConversationId: workerConversation, runtimeTaskId: '1' }));
  return workerConversation;
}

/**
 * Make a conversation look busy. A real run needs a model; the phantom run also makes the platform *queue* the
 * follow-up instead of placing it, which is what the queue-level cases need in order to look at each side separately.
 */
async function fakeRunning(conversationId: string): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, Number(conversationId));
    (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
  }, ctx);
  assert.equal((await platform.liveState(conversationId)).running, true, `${conversationId} now looks busy`);
}

async function clearRunning(conversationId: string): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, Number(conversationId));
    delete (live as never as { run?: unknown }).run;
  }, ctx);
}

const flatten = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
          ? String((part as { text: string }).text)
          : '',
      )
      .join('');
  }
  return '';
};

interface Queued {
  mode: string;
  /** The user input the next round of this conversation will be fed (flattened to text). */
  content: string;
  entry?: { kind?: string; data?: Record<string, unknown> };
}

/** What is waiting in one conversation's queue — read per conversation, so "where did it land" is unambiguous. */
async function inboxOf(conversationId: string): Promise<Queued[]> {
  const conversation = await platform.harnessInstance.conversation(conversationIdOf(conversationId), ctx);
  const watch = await conversation!.watch(ctx);
  try {
    const inbox = watch.value.docs['pi.inbox'] as
      | {
          items?: Array<{
            mode?: string;
            content?: unknown;
            entry?: { kind?: string; data?: Record<string, unknown> };
          }>;
        }
      | undefined;
    return (inbox?.items ?? []).map((item) => ({
      mode: String(item.mode ?? ''),
      content: flatten(item.content),
      entry: item.entry,
    }));
  } finally {
    await watch.stop();
  }
}

const entriesOf = (conversationId: string) => platform.transcript(conversationId);
const textsOf = async (conversationId: string) => (await entriesOf(conversationId)).map((entry) => entry.text ?? '');
const has = async (conversationId: string, marker: string): Promise<boolean> =>
  (await textsOf(conversationId)).some((text) => text.includes(marker));

/** Wait until the marker reached this conversation's entries (an idle conversation places its input immediately). */
async function waitForText(conversationId: string, marker: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const texts = await textsOf(conversationId);
    const found = texts.find((text) => text.includes(marker));
    if (found !== undefined) return found;
    if (Date.now() > deadline) {
      assert.fail(`${marker} never reached conversation ${conversationId}; it has: ${texts.join(' | ') || '(nothing)'}`);
    }
    await sleep(50);
  }
}

const messageTask = (taskId: string, text: string, extra: Record<string, unknown> = {}) =>
  platform.messageTask({ taskId, text, mode: 'steer', fromBotId: who.bossId, ...extra } as never);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 1. worker
test('audience=worker：追加要求落进 worker 会话的 entry（下一轮读到的就是它），dm 里没有', async () => {
  await newSession();
  const taskId = 'taud-worker';
  const workerConversation = await backgroundTask(taskId);
  assert.notEqual(workerConversation, who.executorDm, 'the worker conversation is its own thread, not the dm');

  const result = await messageTask(taskId, 'WORKER-MARK 换个思路再试', { audience: 'worker' });
  assert.equal(result.ok, true, result.message);

  // The entry in the worker conversation is the instruction its next round is fed — the same text shape as before,
  // prefix included, and the same entry kind the dm path writes.
  const entryText = await waitForText(workerConversation, 'WORKER-MARK');
  assert.equal(entryText, `[任务 #${taskId} 追加要求]：\n\nWORKER-MARK 换个思路再试`);
  const entry = (await entriesOf(workerConversation)).find((candidate) => (candidate.text ?? '').includes('WORKER-MARK'))!;
  assert.equal(entry.kind, 'app.bot-message');
  assert.equal(entry.role, 'bot-message');
  assert.equal(entry.direction, 'request');
  assert.equal(entry.taskId, taskId);

  // ...and the executor's dm — where `message_task` would have put it — never saw it.
  assert.equal(await has(who.executorDm, 'WORKER-MARK'), false, 'nothing reached the dm transcript');
  assert.deepEqual(await inboxOf(who.executorDm), [], 'and nothing waits in the dm queue either');

  // An operator's instruction went straight to the thread they are reading: there is nobody to relay it.
  assert.equal(result.message.includes('message_worker'), false, 'no "asked the executor to relay it" wording');
});

// ------------------------------------------------------------------ 2. bot (default)
test('audience=bot（显式）与不传 audience 都进 dm，worker 会话里没有', async () => {
  await newSession();
  // One task per message: two changes on one task fold into one (D55) and that is not what this case is about.
  const explicitWorker = await backgroundTask('taud-bot-explicit');
  const defaultWorker = await backgroundTask('taud-bot-default');

  const explicit = await messageTask('taud-bot-explicit', 'BOT-MARK 显式发给 dm', { audience: 'bot' });
  assert.equal(explicit.ok, true, explicit.message);
  const defaulted = await messageTask('taud-bot-default', 'DEFAULT-MARK 不传 audience');
  assert.equal(defaulted.ok, true, defaulted.message);

  assert.match(await waitForText(who.executorDm, 'BOT-MARK'), /\[任务 #taud-bot-explicit 追加要求\]/);
  assert.match(await waitForText(who.executorDm, 'DEFAULT-MARK'), /\[任务 #taud-bot-default 追加要求\]/);

  // The worker conversations — which exist on those very rows — got neither.
  for (const [taskId, workerConversation] of [
    ['taud-bot-explicit', explicitWorker],
    ['taud-bot-default', defaultWorker],
  ] as const) {
    assert.equal(
      await has(workerConversation, 'BOT-MARK'),
      false,
      `${taskId}: the explicit 'bot' audience must not touch the worker`,
    );
    assert.equal(
      await has(workerConversation, 'DEFAULT-MARK'),
      false,
      `${taskId}: the default must never be the worker (D58, D125)`,
    );
    assert.deepEqual(await inboxOf(workerConversation), [], `${taskId}: the worker queue stays empty`);
  }
});

// ------------------------------------------------------------------ 3. no worker yet
test('audience=worker 但任务还没有 worker 会话：明确报错，且一个字节都不写进 dm', async () => {
  await newSession();
  const taskId = 'taud-noworker';
  platform.db.upsertTask(boardRow(taskId)); // dm only — the task never moved into the background

  const result = await messageTask(taskId, 'NOWORKER-MARK 这条不该被悄悄改投到 dm', { audience: 'worker' });
  assert.equal(result.ok, false, 'refused, not silently redirected');
  assert.match(result.message, /worker/);
  assert.match(result.message, new RegExp(`#${taskId}`));

  assert.equal(await has(who.executorDm, 'NOWORKER-MARK'), false, 'the dm must stay untouched: that would look like success');
  assert.deepEqual(await inboxOf(who.executorDm), []);
});

// ------------------------------------------------------------------ 4. interrupt on the worker target
test('audience=worker + mode=interrupt：明确拒绝（撤回排队中的派发只属于 dm）', async () => {
  await newSession();
  const taskId = 'taud-interrupt';
  const workerConversation = await backgroundTask(taskId);

  const result = await messageTask(taskId, 'INTERRUPT-MARK 撤回重发', { audience: 'worker', mode: 'interrupt' });
  assert.equal(result.ok, false, 'no pretending it withdrew a hand-off it never submitted');
  assert.match(result.message, /interrupt/);
  assert.match(result.message, /steer|followUp/, 'the answer says what to use instead');

  assert.equal(await has(workerConversation, 'INTERRUPT-MARK'), false, 'nothing was admitted to the worker');
  assert.equal(await has(who.executorDm, 'INTERRUPT-MARK'), false, 'and the dm was not used as a fallback');
});

// ------------------------------------------------------------------ 5. the HTTP route parses it, and only 'worker' means worker
test('POST /api/tasks/:id/message 的 audience 只认字符串 worker，其余一律按 bot', async () => {
  await newSession();
  const taskId = 'taud-route';
  const workerConversation = await backgroundTask(taskId);
  // Both look busy, so the two queues can be read separately and the fold (D55) keeps at most one change per side.
  await fakeRunning(workerConversation);
  await fakeRunning(who.executorDm);

  const post = (body: Record<string, unknown>) =>
    app.request(`/api/tasks/${taskId}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ROUTE-MARK 走 HTTP', mode: 'steer', ...body }),
    });

  const workerResponse = await post({ audience: 'worker' });
  assert.equal(workerResponse.status, 200, await workerResponse.clone().text());
  assert.equal((await inboxOf(workerConversation)).length, 1, 'audience: worker reached the worker conversation');

  // A typo — and anything else an old client would never send — is not a reason to fail, and certainly not a reason to
  // reach into the worker: the default is 'bot'. Checked per value, because the previous dm change is withdrawn when
  // the next one is admitted (D55).
  for (const audience of ['WORKER', 'worker ', '', 42, null]) {
    const marker = `ROUTE-DM-MARK ${JSON.stringify(audience)}`;
    const response = await post({ text: marker, audience });
    assert.equal(response.status, 200, `audience=${JSON.stringify(audience)} must not fail`);
    const dmQueue = await inboxOf(who.executorDm);
    assert.equal(dmQueue.length, 1, `audience=${JSON.stringify(audience)}: exactly one change waits in the dm`);
    assert.ok(dmQueue[0]!.content.includes(marker), `audience=${JSON.stringify(audience)} landed in the dm`);
  }
  assert.equal((await inboxOf(workerConversation)).length, 1, 'and none of them reached the worker');

  await clearRunning(workerConversation);
  await clearRunning(who.executorDm);
});

// ------------------------------------------------------------------ 6. the two channels keep separate fold tokens
test('两个通道各自记住自己排队中的变更，互不覆盖（D55 在两边都成立）', async () => {
  await newSession();
  const taskId = 'taud-token';
  const workerConversation = await backgroundTask(taskId);
  await fakeRunning(workerConversation);
  await fakeRunning(who.executorDm);

  const first = await messageTask(taskId, 'TOKEN-W1 第一条给 worker', { audience: 'worker' });
  assert.equal(first.ok, true, first.message);
  const workerToken = platform.db.pendingChange(taskId, 'worker');
  assert.ok(workerToken, 'the worker channel remembers its change');

  const second = await messageTask(taskId, 'TOKEN-B1 第一条给 dm');
  assert.equal(second.ok, true, second.message);
  const dmToken = platform.db.pendingChange(taskId);
  assert.ok(dmToken, 'the dm channel remembers its own change (the old, default accessor)');
  assert.equal(
    platform.db.pendingChange(taskId, 'worker'),
    workerToken,
    'a dm change must not overwrite the worker channel token (its queued change would never be found again)',
  );

  // And each channel's own fold still works: a second worker instruction withdraws the first.
  const third = await messageTask(taskId, 'TOKEN-W2 第二条给 worker', { audience: 'worker' });
  assert.equal(third.ok, true, third.message);
  const workerAfter = platform.db.pendingChange(taskId, 'worker');
  assert.notEqual(workerAfter, workerToken, 'the newest worker change is the pending one');
  assert.equal((await inboxOf(workerConversation)).length, 1, 'only the newest worker change waits');
  assert.equal((await inboxOf(workerConversation))[0]!.content.includes('TOKEN-W2'), true);
  assert.equal(platform.db.pendingChange(taskId), dmToken, 'the dm channel is untouched by worker changes');

  await clearRunning(workerConversation);
  await clearRunning(who.executorDm);
});

// ------------------------------------------------------------------ 7. the one frontend call site
test('弹窗只在目标真是 worker 会话时才传 audience=worker（前端唯一调用点，源码级）', () => {
  // The dialog is the only thing that posts this route, and the parameter is the whole feature: dropping it silently
  // puts the operator's instruction back into the dm. There is no DOM harness in this repo, so the wiring is pinned at
  // the source level, like `spec-collapse.test.ts` does for the Spec panel.
  const source = fs.readFileSync(path.join(process.cwd(), 'web/src/components/BotHandoffDialog.tsx'), 'utf8');
  assert.equal(source.split('/message`').length - 1, 1, 'exactly one POST builds this request');
  assert.match(source, /const instructionAudience = target\.source === 'worker' \? 'worker' : 'bot';/);
  assert.match(source, /body: \{ text, mode: 'steer', audience: instructionAudience \}/);
  // The pre-D125 body (no audience) must not come back: it would send the instruction to the dm for every task.
  assert.equal(source.includes("body: { text, mode: 'steer' }"), false);
});
