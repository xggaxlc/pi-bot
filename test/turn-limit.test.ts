/**
 * 撞工具轮次上限：可见、可继续（Phase 1 turn-limit / D146）。
 *
 * 事故背景：`pi-bot-2` 做 W-b 时撞上 `runtime.maxTurns`（默认 200），界面只写「运行未产出结果」。
 * 底座其实把那次 spec 提交结算成 `unanswered` + `reason: 'turn_limit'` + `detail: "N turns"`
 * （pi-durable 1.5.0 `dist/harness/live.d.ts:93/104`），工单 `run` 读到了 `settled.reason` 又丢掉了。
 *
 * 这份测试用**真 harness**（脚本化的假 provider，同 `test/scheduler.test.ts` / `test/dialog-batch3-cron.test.ts`
 * 的做法）+ 小 `maxTurns`，所以判定走的是生产那条路，不是对 `markSettled` 的桩调用：
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 工单跑到上限 | `failed`、`failure_reason=turn_limit`、两句文案逐字、回执标题带「已达轮次上限」 |
 * | 2 | 继续一次 + 再点一次 | 只有一次 `type:'continue'`、`resume_round=1`、第二次 `already:true`、最终 `completed` |
 * | 3 | 无 reason 的失败 | `error` 仍是「运行未产出结果」、`failure_reason` 空 |
 * | 4 | 墙钟超时 | `error`=`任务执行超时`、`progress`=`执行超时`、标题仍是 `[任务 #<id> 超时]`（D136 回归） |
 * | 5 | drain 时已有半句助手文本 | 结算仍是 `turn_limit`，不被洗成 `completed` |
 * | 6 | turn_limit 终态上 `message_task`；普通 failed 上再调 | 前者 `ok:true` 且正文不进会话；后者仍是「如需继续请新建任务」 |
 * | 7 | 供应商限流 / 配额（`model_error`） | `failure_reason=provider_error`、`error` 带原文；`message_task` 仍拒；恢复后点「重试」→ 同一个任务会话里跑完 |
 * | 8 | 无任务会话的 `provider_error` | claim 后回滚：`failed`、原因仍 `provider_error`、`resume_round=1`、进度「这次没开起来…」 |
 *
 * 表里第 3 行那个「无 reason 的失败」现在入库为 `failure_reason='unknown'`：三个取值就位后，「失败但说不出
 * 原因」也得有个名字，否则前端分不清「不能继续的普通失败」和「没结算的旧行」。
 *
 * 真实数据的形状（脱敏）：生产库里那条是 `status='failed'`、`error` 旧值「运行未产出结果」、会话里
 * `pi.generation` 恰好等于 `maxTurns` 的条数。这里不贴任何真实文本，只对齐形状（`failed` + 一个会话 + 一条回执）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-turn-limit-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-turn-limit-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

/** The half sentence the round-capped run manages to write before the cap stops it (spec §1 case 6). */
const HALF_SENTENCE = '我先把文件读完了，接下来';

// ---------------------------------------------------------------- scripted provider

/** One request → one reply. The key is the conversation, the number is that conversation's request count. */

const requests = new Map<string, number>();

/**
 * When set, the work-order session's requests fail at the provider instead of answering.
 *
 * The body carries Zhipu/Z.ai's code `1308` (usage limit reached), which pi-ai treats as **non-retryable**
 * (`pi-ai/dist/utils/retry.js`: `"code"\s*:\s*"?1308`), so the run fails at once instead of burning 3 retries.
 */
let providerError: string | null = null;

const sse = (res: http.ServerResponse): void => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
};

function chunk(res: http.ServerResponse, delta: Record<string, unknown>, finish: string | null): void {
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-turn-limit',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'scripted-1',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`,
  );
}

function answer(res: http.ServerResponse, text: string): void {
  sse(res);
  chunk(res, { role: 'assistant', content: text }, null);
  chunk(res, {}, 'stop');
  res.write('data: [DONE]\n\n');
  res.end();
}

/** A tool round: the answer carries both text (the half sentence) and one call, so the tool actually runs. */
function toolCall(res: http.ServerResponse, call: { name: string; args: unknown }, text: string): void {
  sse(res);
  chunk(
    res,
    {
      role: 'assistant',
      content: text,
      tool_calls: [
        {
          index: 0,
          id: `call_${Math.random().toString(36).slice(2, 8)}`,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        },
      ],
    },
    null,
  );
  chunk(res, {}, 'tool_calls');
  res.write('data: [DONE]\n\n');
  res.end();
}

/** The first user message of the context — enough to tell the work-order session from the delegator dm. */
function firstUserText(body: unknown): string {
  const messages = (body as { messages?: { role?: string; content?: unknown }[] })?.messages ?? [];
  const first = messages.find((message) => message.role === 'user');
  const content = first?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'object' && part && 'text' in part ? String((part as { text: string }).text) : ''))
      .join('\n');
  }
  return '';
}

/**
 * Which run this request belongs to.
 *
 * `委派任务 #` is the hand-off into the work-order session (the only place this test burns turns); `[任务 #` is the
 * receipt waking the delegator's dm; anything else is background noise (memory, compaction) and gets a short answer.
 */
function routeKey(first: string): string {
  if (first.startsWith('<event kind="task_spec"')) return 'work-order';
  if (first.startsWith('<event kind="work_receipt"')) return 'delegator';
  return 'other';
}

const provider = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (part) => (raw += part));
  req.on('end', () => {
    let body: unknown = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // keep {} — the routing below still answers
    }
    const key = routeKey(firstUserText(body));
    const n = (requests.get(key) ?? 0) + 1;
    requests.set(key, n);
    if (key === 'work-order' && providerError) {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(providerError);
      return;
    }
    if (key === 'work-order' && n === 1) {
      // First tool round of the first run: the cap is 1, so the harness ends the run right after this one.
      toolCall(res, { name: 'todo_write', args: { items: [{ text: 'burn one tool round', status: 'in_progress' }] } }, HALF_SENTENCE);
      return;
    }
    answer(res, key === 'work-order' ? '这一轮已经把结论写完了。' : '收到。');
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
        apiKey: 'test-key',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100_000, maxTokens: 2048 }],
      },
    },
  }),
);

const { platform } = await import('../src/server.js');
const { defineTask } = await import('@earendil-works/pi-durable');
const { writeGlobalSettings } = await import('../src/domain/settings.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');
const { taskContinueRequestId } = await import('../src/runtime/work-ids.js');
const { turnLimitCopy } = await import('../src/runtime/turn-limit.js');
type WorkTask = import('../src/runtime/work-task.js').WorkTask;

const ctx = BACKGROUND_CONTEXT;
const fakeModel = { provider: 'fake', modelId: 'fake-1' };
// The circuit breaker, not a work budget: the smallest value that can still stop a run (spec §5 leaves 200 alone).
writeGlobalSettings({ 'runtime.maxTurns': 1 });

const pm = platform.store.createBot({ name: 'TL-PM', model: fakeModel });
const dev = platform.store.createBot({ name: 'TL-DEV', model: fakeModel });
const pmDm = String((await platform.ensureDmThread(pm.id)).id);

/** The real `app.work` phases and the real `PluginServices`: these cases exercise the production write path. */
const phases = (platform as unknown as { workTask: WorkTask }).workTask.definition.phases;

type Row = Parameters<typeof platform.db.upsertTask>[0];

const boardRow = (overrides: Partial<Row> = {}): Row => ({
  id: `tturn-${Math.random().toString(36).slice(2, 8)}`,
  title: '轮次上限用例',
  spec: 'spec',
  priority: 'normal',
  status: 'running',
  fromBotId: pm.id,
  fromConversationId: pmDm,
  toBotId: dev.id,
  conversationId: null,
  runtimeTaskId: null,
  depth: 1,
  progress: '已派发',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  failureReason: '',
  resumeRound: 0,
  ...overrides,
});

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** A `TaskRuntime` stand-in for the phases called directly: real conversations, commits recorded. */
function phaseRuntime(taskId = 909_090) {
  const commits: unknown[] = [];
  return {
    commits,
    runtime: {
      taskId,
      now: () => Date.now(),
      signal: new AbortController().signal,
      commit: async (change: (tx: unknown) => unknown) => {
        commits.push(await change({}));
      },
      sleepUntil: async (until: number, checkpoint: unknown) => {
        commits.push({ status: 'sleeping', until, checkpoint });
      },
      setTimer: () => () => undefined,
      conversation: async (id: number, context: never) => platform.harnessInstance.conversation(id, context),
    },
  };
}

/** Everything the delegator's conversation received, so the receipt's text and its request id can both be asserted. */
async function delegatorInputs(conversationId: string): Promise<{ text: string; requestId?: string }[]> {  const conversation = await platform.harnessInstance.conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) return [];
  const out: { text: string; requestId?: string }[] = [];
  let cursor: { toString(): string } | undefined;
  for (let page = 0; page < 20; page += 1) {
    const chunkPage = await conversation.entries({ order: 'ascending' }, 100, cursor as never, ctx);
    for (const record of chunkPage.items) {
      if (record.kind !== 'app.bot-message') continue;
      const message = record.model ?? [];
      const text = message
        .filter((part: { role?: string }) => part.role === 'user')
        .map((part: { content?: unknown }) =>
          typeof part.content === 'string'
            ? part.content
            : Array.isArray(part.content)
              ? part.content.map((piece: { text?: string }) => piece.text ?? '').join('')
              : '',
        )
        .join('\n');
      if (text.trim()) out.push({ text });
    }
    cursor = chunkPage.next as never;
    if (!cursor) break;
  }
  return out;
}

const assignmentInput = (taskId: string) => ({
  workId: taskId,
  kind: 'assignment' as const,
  title: '轮次上限用例',
  spec: '把这一轮做完',
  fromBotId: pm.id,
  originConversationId: pmDm,
  executorBotId: dev.id,
  timeoutMin: 5,
});

/** A live harness task, so `createTaskWorkerConversation` will open a session owned by it. */
const Holder = defineTask<{ tag: string }, { phase: 'hold' }, void, object>({
  name: 'test.turn_limit.holder',
  version: 1,
  initial: () => ({ phase: 'hold' }),
  phases: {
    hold: async (_task, runtime) => {
      if (runtime.signal.aborted) return;
      await new Promise<void>((resolve) => runtime.signal.addEventListener('abort', () => resolve(), { once: true }));
    },
  },
});

async function liveOwner(tag: string): Promise<string> {
  const id = await platform.harnessInstance.commit(
    async (tx) =>
      tx.createTask(
        Holder,
        { tag },
        { ownership: { kind: 'conversation' }, conversationId: conversationIdOf(pmDm), background: true },
      ),
    ctx,
  );
  return String(id);
}

/** Receipts arrive as inputs; a busy delegator dm places them from its inbox, so poll instead of reading once. */
async function waitForEntries(
  conversationId: string,
  predicate: (entries: { text: string }[]) => boolean,
  what: string,
  timeoutMs = 20_000,
): Promise<{ text: string }[]> {
  const deadline = Date.now() + timeoutMs;
  let last: { text: string }[] = [];
  while (Date.now() < deadline) {
    last = await delegatorInputs(conversationId);
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`timed out waiting for ${what}; saw:\n${last.map((entry) => entry.text.slice(0, 80)).join('\n')}`);
}

after(async () => {
  await platform.stop();
  provider.close();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

// ------------------------------------------------------------------------- 1 + 2

/**
 * The one real end-to-end task of this file: dispatch → hit the cap → read the copy → continue → finish.
 *
 * It is one `test()` because the second half reads the state the first half produced; every assertion is numbered so
 * a failure names the spec row it belongs to.
 */
test('撞上限 → 可见 → 一键继续（真 harness，maxTurns=1）', async () => {
  const dispatched = await platform.assignTask({
    fromConversationId: pmDm,
    toBotId: dev.id,
    title: '把 W-b 的收尾做完',
    spec: '做两轮工具调用就够',
  });
  assert.equal(dispatched.ok, true, dispatched.message);
  const taskId = dispatched.task!.id;

  // ---- 1: the cap is reported as a named failure, not as an unknown one.
  await waitFor(() => platform.db.getTask(taskId)?.status === 'failed', 'the task to stop at its cap');
  const capped = platform.db.getTask(taskId)!;
  const copy = turnLimitCopy(1, 1);
  assert.equal(capped.failureReason, 'turn_limit', 'failure_reason carries the base reason');
  assert.equal(capped.error, copy.error);
  assert.equal(capped.error, '已达工具轮次上限（1/1）。上下文还在，可以继续，不要重派。');
  assert.equal(capped.progress, copy.progress);
  assert.equal(capped.progress, '已达轮次上限（1/1）');
  assert.notEqual(capped.error, '运行未产出结果', 'the accident string must be gone for this branch');
  assert.equal(capped.resumeRound, 0, 'nothing was resumed yet');
  assert.ok(capped.taskConversationId, 'the work-order session is recorded, which is what a continue reuses');

  const receipts = await waitForEntries(
    pmDm,
    (entries) => entries.some((entry) => entry.text.includes(`[任务 #${taskId} 未完成：已达轮次上限]`)),
    'the round-cap receipt',
  );
  const cappedReceipt = receipts.find((entry) => entry.text.includes(`[任务 #${taskId} 未完成：已达轮次上限]`));
  assert.ok(cappedReceipt, 'the delegator must see 已达轮次上限 in the header');
  assert.match(cappedReceipt!.text, /已达工具轮次上限（1\/1）/);

  // ---- 5 (spec §6.6): the half sentence the run managed to write must not turn the stop into a completion.
  const drain = phaseRuntime();
  await phases.drain(
    {
      input: assignmentInput(taskId),
      state: {
        phase: 'drain',
        checkpoint: {
          phase: 'drain',
          dmConversationId: platform.db.getTask(taskId)!.conversationId ?? '',
          sessionConversationId: capped.taskConversationId!,
          startedAt: Date.now(),
          failureReason: 'turn_limit',
          turns: 1,
          maxTurns: 1,
        },
      },
    } as never,
    drain.runtime as never,
    ctx,
  );
  const drained = drain.commits.find(
    (commit): commit is { checkpoint: { status: string; failureReason: string } } =>
      typeof commit === 'object' && commit !== null && 'checkpoint' in commit,
  );
  assert.ok(drained, 'drain commits a checkpoint');
  assert.equal(drained!.checkpoint.status, 'failed', 'a round-capped run stays failed even with assistant text');
  assert.equal(drained!.checkpoint.failureReason, 'turn_limit');

  // ---- 2: 连点两次「继续」只开一轮。
  const first = await platform.continueTask({ taskId });
  assert.equal(first.ok, true, first.message);
  assert.equal(first.round, 1, 'the claim hands back the round that keys the request ids');
  const second = await platform.continueTask({ taskId });
  assert.equal(second.ok, true, 'a second click is not an error — the row is already running');
  assert.equal(second.already, true);
  assert.equal(second.message, '已经在继续这一轮。');
  const continuing = platform.db.getTask(taskId)!;
  assert.equal(continuing.resumeRound, 1, 'the second click did not open a second round');
  assert.equal(continuing.status, 'running');
  assert.equal(continuing.completedAt, null);
  assert.match(continuing.progress, /继续中（第 1 轮）/);

  // Exactly one `type:'continue'` submission exists for round 1 (the same key for both clicks, D42).
  const continueId = await platform.harnessInstance.commit(
    async (tx) =>
      tx.submissionByRequest(
        conversationIdOf(capped.taskConversationId!),
        taskContinueRequestId(taskId, 1),
      ),
    ctx,
  );
  assert.ok(continueId, 'the continue is admitted under task-continue:<id>:<round>');
  const continued = await platform.harnessInstance.commit(
    async (tx) =>
      (
        await tx.scanSubmissions(
          { conversationId: conversationIdOf(capped.taskConversationId!) },
          100,
          undefined,
          ctx,
        )
      ).items,
    ctx,
  ).catch(() => undefined);
  if (continued) {
    const continues = continued.filter((record) => String(record.requestId ?? '').startsWith('task-continue:'));
    assert.equal(continues.length, 1, 'one continue for the two clicks');
  }

  // ---- 2/5: the second run starts the turn count over, so it can reach the end even with maxTurns=1.
  await waitFor(() => platform.db.getTask(taskId)?.status === 'completed', 'the continued round to finish');
  const done = platform.db.getTask(taskId)!;
  assert.equal(done.status, 'completed');
  assert.equal(done.failureReason, '', 'a finished round clears the reason');
  assert.equal(done.resumeRound, 1);
  // D249：终态回执完成即直投，不再等待合批窗口。
  const doneHeader = `[任务 #${taskId} 完成]`;
  const doneReceipts = await waitForEntries(
    pmDm,
    (entries) => entries.some((entry) => entry.text.includes(doneHeader)),
    'the second round receipt',
  );
  assert.ok(
    doneReceipts.some((entry) => entry.text.includes(doneHeader)),
    'the second round reports its own receipt',
  );

  // The second receipt keyed by its round, otherwise the first round's id would swallow it (spec §3.4).
  const roundReceipt = await platform.harnessInstance.commit(
    async (tx) => {
      const base = await tx.submissionByRequest(conversationIdOf(pmDm), `report:${taskId}`);
      const round = await tx.submissionByRequest(conversationIdOf(pmDm), `report:${taskId}:1`);
      return { base, round };
    },
    ctx,
  );
  assert.ok(roundReceipt.base, 'round 0 keeps the plain key');
  assert.ok(roundReceipt.round, 'round 1 uses report:<id>:1');

  // ---- 2: a third click on a completed row is refused, and the message says why.
  const third = await platform.continueTask({ taskId });
  assert.equal(third.ok, false);
  assert.equal(third.message, `任务 #${taskId} 不是可继续的失败（只有轮次上限和供应商报错可以接着跑）。`);

  // ---- 6 (spec §6.7): `message_task` is the tool name (D133) but the text never reaches the session.
  const resumedAgain = await platform.messageTask({
    taskId,
    text: '这是追加要求，不应该进会话',
    mode: 'steer',
    fromBotId: pm.id,
  });
  assert.equal(resumedAgain.ok, false, 'a completed row is still closed to message_task');
  assert.match(resumedAgain.message, /如需继续请新建任务/);

  // ---- 6: 这一轮继续跑出来的行要收尾，否则它会占着 dev 的并发槽位，后面的 provider_error 用例会被
  // 「已经有 N 个任务在跑」拦在闸门外（那里断的是续跑文案，不是并发文案）。
  await waitFor(
    () => platform.db.getTask(taskId)?.status !== 'running',
    'the continued turn-limit task to settle before the next case',
  );
});

// ------------------------------------------------------------------------------ 3 + 4

test('无 reason 的失败仍是「运行未产出结果」，墙钟超时文案一字不改（D136 回归）', async () => {
  const plain = boardRow({ id: 'tturn-plain-fail' });
  platform.db.upsertTask(plain);
  const plainRuntime = phaseRuntime();
  await phases.report(
    {
      input: assignmentInput(plain.id),
      state: {
        phase: 'report',
        checkpoint: {
          phase: 'report',
          dmConversationId: pmDm,
          workerConversationId: pmDm,
          result: '',
          error: '运行未产出结果',
          status: 'failed',
          failureReason: '',
        },
      },
    } as never,
    plainRuntime.runtime as never,
    ctx,
  );
  const failed = platform.db.getTask(plain.id)!;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, '运行未产出结果', 'the unnamed failure keeps the old sentence');
  assert.equal(failed.progress, '运行未产出结果');
  assert.equal(failed.failureReason, 'unknown', 'a failed row without a name is classified as unknown');

  const timedOut = boardRow({ id: 'tturn-timeout' });
  platform.db.upsertTask(timedOut);
  const timeoutRuntime = phaseRuntime();
  await phases.report(
    {
      input: assignmentInput(timedOut.id),
      state: {
        phase: 'report',
        checkpoint: {
          phase: 'report',
          dmConversationId: pmDm,
          workerConversationId: pmDm,
          result: '',
          error: '任务执行超时',
          status: 'timeout',
          failureReason: '',
        },
      },
    } as never,
    timeoutRuntime.runtime as never,
    ctx,
  );
  const stopped = platform.db.getTask(timedOut.id)!;
  assert.equal(stopped.status, 'timeout');
  assert.equal(stopped.error, '任务执行超时');
  assert.equal(stopped.progress, '任务执行超时');
  assert.equal(stopped.failureReason, '');
  const timeoutHeader = `[任务 #${timedOut.id} 超时]`;
  const timeoutReceipts = await waitForEntries(
    pmDm,
    (entries) => entries.some((entry) => entry.text.includes(timeoutHeader)),
    'the timeout receipt',
  );
  assert.ok(
    timeoutReceipts.some((entry) => entry.text.includes(timeoutHeader)),
    'the timeout header is unchanged: [任务 #<id> 超时]',
  );
});

// ---------------------------------------------------------------------------------- 6

test('turn_limit 的行上 message_task 放行：开一轮，正文不进会话', async () => {
  const capped = boardRow({ id: 'tturn-message-capped', status: 'failed', failureReason: 'turn_limit' });
  platform.db.upsertTask(capped);
  // A real session, so `continueTask` has somewhere to submit the continue into.
  const ownerRuntimeId = await liveOwner(`turn-limit-${capped.id}`);
  const session = await platform.createTaskWorkerConversation({
    botId: dev.id,
    boardTaskId: capped.id,
    title: capped.title,
    depth: 1,
    runtimeTaskId: ownerRuntimeId as never,
    fresh: true,
  });
  platform.db.upsertTask({
    ...capped,
    taskConversationId: session.conversationId,
    conversationId: String((await platform.ensureDmThread(dev.id)).id),
  });

  // Seed a user turn **without starting a run**: history only, so the sessions stays idle (`type:'continue'` rejects
  // a busy conversation with `ConversationBusy`, which is the base's rule, not this feature's).
  await platform.harnessInstance.commit(
    async (tx) =>
      tx.appendEntry(conversationIdOf(session.conversationId), {
        kind: 'app.chat',
        data: { author: 'user' },
        model: [{ role: 'user', content: '先把这一轮跑完' }],
      } as never),
    ctx,
  );
  const conversation = await platform.harnessInstance.conversation(conversationIdOf(session.conversationId), ctx);

  const result = await platform.messageTask({
    taskId: capped.id,
    text: '不应进会话的正文',
    mode: 'steer',
    fromBotId: pm.id,
  });
  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /没有把你的正文送进会话/);
  const row = platform.db.getTask(capped.id)!;
  assert.equal(row.resumeRound, 1, 'the claim opened exactly one round');
  assert.equal(row.status, 'running');

  // The text never became an input of the session: no `app.bot-message` carries it.
  const entries = await conversation!.entries({ order: 'ascending' }, 100, undefined, ctx);
  const leaked = entries.items.some((record) =>
    JSON.stringify(record.data ?? '').includes('不应进会话的正文'),
  );
  assert.equal(leaked, false, 'a continue submits no user message, so the text must not appear anywhere');

  // A row that is `failed` for another reason stays closed to `message_task`.
  const other = boardRow({ id: 'tturn-message-plain', status: 'failed', failureReason: '' });
  platform.db.upsertTask(other);
  const refused = await platform.messageTask({ taskId: other.id, text: 'x', mode: 'steer', fromBotId: pm.id });
  assert.equal(refused.ok, false);
  assert.equal(refused.message, `任务 #${other.id} 已结束（failed），如需继续请新建任务。`);

  // 这一轮 `message_task` 开出来的续跑也要收尾：它会占着 dev 的并发槽位，把后面的用例挤到闸门外。
  await waitFor(() => platform.db.getTask(capped.id)?.status !== 'running', 'the message_task continue to settle');
});

// ------------------------------------------------------- 7（D262：同一句兜底还抹平了供应商错误）

/**
 * `provider_error`：供应商把原因写在 `errorMessage` 里（限流 / 配额 / 配置错），底座的 `model_error` 还把它
 * 放进了 `settled.detail`（`generation.js:334`）。
 *
 * D146 把这类失败归成「可读但不可续跑」；D262 把可续跑集合放宽成 `['turn_limit','provider_error']`：
 * 配额 / 鉴权恢复后在**原任务会话**里重试（同一路由、同一张卡），不是重派。本用例是该行为的端到端证据：
 *   1. 失败：`failure_reason=provider_error`、原文进 `error` 与回执；
 *   2. `message_task` 仍然拒（工具边界有意不放宽，§1.4），正文一个字都不进会话；
 *   3. 假供应商恢复 → `continueTask` 不再 400，`round:1`，同一个 `taskConversationId`，最终 `completed`；
 *   4. `task-continue:<id>:1` / `report:<id>:1` 都在账本里；第一轮的「未完成」回执不被撤回。
 */
test('供应商配额/限流：原文进 error，归类 provider_error；恢复后同一会话重试到完成', async () => {
  providerError = JSON.stringify({
    error: { code: '1308', message: '已达到 5 小时的使用上限，请稍后再试' },
  });
  try {
    const dispatched = await platform.assignTask({
      fromConversationId: pmDm,
      toBotId: dev.id,
      title: '撞供应商配额',
      spec: '这一轮会被供应商拒绝',
    });
    assert.equal(dispatched.ok, true, dispatched.message);
    const taskId = dispatched.task!.id;

    await waitFor(
      () => platform.db.getTask(taskId)?.status === 'failed',
      'the provider error to settle the task',
      60_000,
    );
    const row = platform.db.getTask(taskId)!;
    assert.equal(row.failureReason, 'provider_error', 'the second named reason is stored');
    assert.equal(row.progress, '模型服务出错');
    assert.match(row.error, /^模型服务出错：/, 'the copy says who failed');
    assert.match(row.error, /1308/, 'the provider code survives into tasks.error');
    assert.match(row.error, /已达到 5 小时的使用上限/, 'the original words are shown, not swallowed');
    assert.notEqual(row.error, '运行未产出结果', 'the fallback sentence must not cover a named provider error');
    assert.equal(row.resumeRound, 0, 'nothing was resumed yet');
    assert.ok(row.taskConversationId, 'the work-order session is recorded, which is what a retry reuses');

    // D249：终态回执完成即直投，不再等待合批窗口。
    const receipts = await waitForEntries(
      pmDm,
      (entries) =>
        entries.some(
          (entry) => entry.text.includes(`[任务 #${taskId} 未完成]`) && entry.text.includes('模型服务出错：'),
        ),
      'the provider-error receipt',
    );
    const receiptText = receipts.map((entry) => entry.text).join('\n');
    assert.match(receiptText, /模型服务出错：/);
    assert.match(receiptText, /1308/);

    // ---- 2 (spec §6.1 case 5): `message_task` 有意不放宽。它没有「一句话」可递——续跑不提交 user 消息——
    // 所以它对 provider_error 仍然回「如需继续请新建任务」，并且那句正文一个字都不许进会话。
    const steered = await platform.messageTask({
      taskId,
      text: '这段追加要求不应该进会话',
      mode: 'steer',
      fromBotId: pm.id,
    });
    assert.equal(steered.ok, false, 'the tool boundary is not widened (spec §1.4)');
    assert.match(steered.message, /如需继续请新建任务/);
    assert.equal(steered.message, `任务 #${taskId} 已结束（failed），如需继续请新建任务。`);
    const failedSession = await platform.harnessInstance.conversation(
      conversationIdOf(row.taskConversationId!),
      ctx,
    );
    const afterSteer = await failedSession!.entries({ order: 'ascending' }, 100, undefined, ctx);
    assert.equal(
      afterSteer.items.some((record) => JSON.stringify(record.data ?? '').includes('这段追加要求不应该进会话')),
      false,
      'a refused message_task submits nothing: the body must not appear in the work-order session',
    );
    assert.equal(platform.db.getTask(taskId)!.resumeRound, 0, 'the refused message_task opened no round either');

    // ---- 3 (spec §6.1 case 4): 供应商恢复 → 同一个会话重试。
    providerError = null;
    const retried = await platform.continueTask({ taskId });
    assert.equal(retried.ok, true, retried.message);
    assert.equal(retried.round, 1, 'the claim hands back the round that keys the request ids');
    assert.equal(retried.message, `任务 #${taskId} 重试中（第 1 轮）：从原任务会话接着跑，不是重派。`);
    assert.equal(platform.db.getTask(taskId)!.resumeRound, 1);
    assert.equal(
      platform.db.getTask(taskId)!.progress,
      '重试中（第 1 轮）',
      'the row says retry, not continue (the turn_limit copy would be a lie here)',
    );
    assert.equal(platform.db.getTask(taskId)!.taskConversationId, row.taskConversationId, 'same session');

    await waitFor(() => platform.db.getTask(taskId)?.status === 'completed', 'the retried round to finish', 60_000);
    const done = platform.db.getTask(taskId)!;
    assert.equal(done.taskConversationId, row.taskConversationId, 'the retry reused the original session');
    assert.equal(done.resumeRound, 1);
    assert.equal(done.failureReason, '', 'a finished round clears the reason');

    // 账本：继续占了它那一轮的 request id，报告也有自己的 round 键。
    const ledger = await platform.harnessInstance.commit(async (tx) => ({
      cont: await tx.submissionByRequest(conversationIdOf(row.taskConversationId!), taskContinueRequestId(taskId, 1)),
      receipt: await tx.submissionByRequest(conversationIdOf(pmDm), `report:${taskId}:1`),
    }), ctx);
    assert.ok(ledger.cont, 'the continue is admitted under task-continue:<id>:1');
    assert.ok(ledger.receipt, 'the retry round has its own receipt');

    // ---- 第一轮的「未完成」回执仍在（不撤回），第二轮是单独一条「完成」。
    const finalReceipts = await waitForEntries(
      pmDm,
      (entries) => entries.some((entry) => entry.text.includes(`[任务 #${taskId} 完成]`)),
      'the retry receipt',
    );
    assert.ok(
      finalReceipts.some(
        (entry) => entry.text.includes(`[任务 #${taskId} 未完成]`) && entry.text.includes('1308'),
      ),
      'the first round\'s 未完成 receipt is the ledger: it is never withdrawn',
    );
    assert.ok(
      finalReceipts.some((entry) => entry.text.includes(`[任务 #${taskId} 完成]`)),
      'the retry reports its own completion',
    );
  } finally {
    providerError = null;
  }
});

// -------------------------------------------------------------- 8（D262：无任务会话的 provider_error）

/**
 * 无任务会话的 `provider_error`（规格 §6.1 用例 6）：按钮仍然在（UI 不做预判），点下去先 claim，发现没有
 * 会话就回滚。回滚必须**保留原因**，否则卡片会从一个「重试」变成「继续交代」，文案就错了。
 *
 * 用一个自己的执行方 Bot：这篇文件其他用例会在 `dev` 上留下 running 行，撞 `runtime.concurrency` 的话
 * 这里断的就不是回滚了。
 */
test('无任务会话的 provider_error：claim 后回滚，原因仍是 provider_error、round 仍是 1', async () => {
  const lonely = platform.store.createBot({ name: 'TL-NOSESSION', model: fakeModel });
  const dm = String((await platform.ensureDmThread(lonely.id)).id);
  const row = boardRow({
    id: 'tturn-provider-nosession',
    toBotId: lonely.id,
    status: 'failed',
    failureReason: 'provider_error',
    error: '模型服务出错：quota exceeded',
    progress: '模型服务出错',
    completedAt: Date.now(),
    conversationId: dm,
    // 没有工单会话：真实形状是「会话还没建起来就失败了」。
    taskConversationId: undefined,
    resumeRound: 0,
  });
  platform.db.upsertTask(row);

  const refused = await platform.continueTask({ taskId: row.id });
  assert.equal(refused.ok, false);
  assert.equal(refused.message, `任务 #${row.id} 没有任务会话，无法继续。`);

  const after = platform.db.getTask(row.id)!;
  assert.equal(after.status, 'failed');
  assert.equal(after.failureReason, 'provider_error', '回滚保原因：卡片还能给「重试」');
  assert.equal(after.progress, '这次没开起来（任务会话不可用），可以再点一次');
  assert.equal(after.resumeRound, 1, 'round 不减：下一次点击用第 2 轮、新的 requestId');
  assert.equal(after.error, '模型服务出错：quota exceeded', '供应商原文不被回滚洗掉');
});
