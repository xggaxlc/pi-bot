import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/**
 * D114: `message_worker` / `cancel_worker` can name **which** worker they mean.
 *
 * Two `continue_in_background` calls on the same task open two worker conversations that run in parallel (a double review
 * is a legitimate use, not a mistake). The row can only point at one of them, so with a single pointer every follow-up
 * landed on the later worker and the one the executor meant to correct kept going. These tests pin the replacement: the
 * worker list comes from the owner edge (`scanConversations({ ownerTaskId })`, the same enumeration the lost-receipt
 * repair uses), and "not specified" with more than one candidate is a refusal that lists them, never a guess.
 *
 * In-process, throwaway data dir. Most cases use a bot with no usable model — a submitted round then ends on its own and
 * nothing reaches the network. The one case that has to prove *which* request was cut open (a stop is only observable
 * mid-flight) uses a holding fake provider behind a real socket, like `worker-stop.test.ts`.
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-targeting-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-targeting-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const HOLD_MS = 1500;
/** Which tagged round the provider has seen, and which of them were cut off instead of answered. */
const seen = new Set<string>();
const cutOff = new Set<string>();

const tagOf = (body: string): string | undefined => {
  for (const tag of ['PROBE-ONE', 'PROBE-TWO']) if (body.includes(tag)) return tag;
  return undefined;
};

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const tag = tagOf(Buffer.concat(chunks).toString('utf8'));
    if (tag) seen.add(tag);
    res.on('close', () => {
      if (!res.writableEnded && tag) cutOff.add(tag);
    });
    setTimeout(() => {
      if (res.destroyed || res.writableEnded) return;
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
        apiKey: 'test-key',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 1024 }],
      },
    },
  }),
);

const { defineTask } = await import('@earendil-works/pi-durable');
const { platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');
const { workerSpecRequestId, workerMessageRequestId } = await import('../src/runtime/work-ids.js');

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'nope', modelId: 'nope' };
const fakeModel = { provider: 'fake', modelId: 'fake-1' };

const pm = platform.store.createBot({ name: 'PM', model: noModel });
const dev = platform.store.createBot({ name: 'DEV', model: noModel });
/** The executor of the one case that needs an observable in-flight round. */
const probeBot = platform.store.createBot({ name: 'DEV-PROBE', model: fakeModel });
const pmDm = String((await platform.ensureDmThread(pm.id)).id);
const devDm = String((await platform.ensureDmThread(dev.id)).id);
const probeDm = String((await platform.ensureDmThread(probeBot.id)).id);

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

const owners: number[] = [];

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
  owners.push(Number(id));
  return Number(id);
}

/** A task that moved its work into one background worker, as `continue_in_background` leaves it. */
async function oneWorker(taskId: string): Promise<{ owner: number; worker: string }> {
  const owner = await liveOwner(`one-${taskId}`);
  const created = await platform.createTaskWorkerConversation({
    botId: dev.id,
    boardTaskId: taskId,
    title: '后台任务',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  platform.db.upsertTask(
    boardRow(taskId, { workerConversationId: created.conversationId, runtimeTaskId: String(owner) }),
  );
  return { owner, worker: created.conversationId };
}

/**
 * Two workers on one task (`continue_in_background` twice, the parallel double review), with the row pointer on the
 * **later** one — exactly the shape that made both tools address the wrong worker.
 */
async function twoWorkers(
  taskId: string,
  executor: { id: string; dm: string } = { id: dev.id, dm: devDm },
): Promise<{ owner: number; first: string; second: string }> {
  const owner = await liveOwner(`two-${taskId}`);
  const first = await platform.createTaskWorkerConversation({
    botId: executor.id,
    boardTaskId: taskId,
    title: '后台任务',
    depth: 1,
    runtimeTaskId: owner as never,
  });
  const second = await platform.createTaskWorkerConversation({
    botId: executor.id,
    boardTaskId: taskId,
    title: '后台任务',
    depth: 1,
    runtimeTaskId: owner as never,
    fresh: true,
  });
  platform.db.upsertTask(
    boardRow(taskId, {
      toBotId: executor.id,
      conversationId: executor.dm,
      workerConversationId: second.conversationId,
      runtimeTaskId: String(owner),
    }),
  );
  return { owner, first: first.conversationId, second: second.conversationId };
}

/** Admit one round into a worker the way `continue_in_background` does (the request id is the round's identity). */
async function admitRound(taskId: string, worker: string, round: number, text: string): Promise<void> {
  const conversation = await platform.harnessInstance.conversation(conversationIdOf(worker), ctx);
  assert.ok(conversation, `worker conversation ${worker} exists`);
  await conversation.submit(
    {
      type: 'input',
      content: text,
      whenBusy: 'followUp',
      requestId: workerSpecRequestId(taskId, round),
      entry: {
        kind: 'app.bot-message',
        data: { from: dev.id, to: dev.id, text, direction: 'request', taskId, at: Date.now() },
      },
    },
    ctx,
  );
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

const texts = async (conversationId: string) => (await platform.transcript(conversationId)).map((entry) => entry.text);

/**
 * The instruction as the worker conversation really holds it. `texts()` proves *some* entry carries the text; this
 * proves it is the executor's own instruction to this worker (kind, direction, task, peer). Covers the "only asserted
 * `not throws` + the answer text mentioned an id" gap: the worker side has to actually receive it.
 */
async function instructionIn(worker: string, taskId: string, text: string): Promise<void> {
  const conversation = await platform.harnessInstance.conversation(conversationIdOf(worker), ctx);
  assert.ok(conversation, `worker conversation ${worker} exists`);
  const page = await conversation.entries({ order: 'descending' }, 200, undefined, ctx);
  const found = page.items.filter(
    (record) => record.kind === 'app.bot-message' && (record.data as { text?: string } | undefined)?.text === text,
  );
  assert.equal(found.length, 1, `the worker holds exactly one entry for “${text}”`);
  const data = found[0]!.data as { from?: string; to?: string; direction?: string; taskId?: string };
  assert.equal(data.direction, 'request', 'an instruction is a request, not a reply');
  assert.equal(data.taskId, taskId, 'it belongs to this task');
  assert.equal(data.from, dev.id, 'it comes from the executor itself');
  assert.equal(data.to, dev.id);
}

/**
 * The instruction went through admission: `message_worker` submits with a `wmsg:` request id, so a durable submission
 * keyed by the latest token is the proof that the text was *delivered*, not appended by hand to the transcript.
 * (Only the newest instruction's token is kept on the row, so call this for the latest one of a task.)
 */
async function admittedTo(worker: string, taskId: string): Promise<void> {
  const token = platform.db.workerMessage(taskId);
  assert.ok(token, `the row remembers the token of its latest instruction`);
  const record = await platform.harnessInstance.commit(
    async (tx) => tx.submissionByRequest(conversationIdOf(worker), workerMessageRequestId(taskId, token!)),
    ctx,
  );
  assert.ok(record, `the instruction was admitted as a submission (${workerMessageRequestId(taskId, token!)})`);
  assert.equal(record!.type, 'input');
  assert.notEqual(
    record!.status === 'unanswered' && (record as { reason?: string }).reason === 'aborted',
    true,
    'and it was not withdrawn afterwards',
  );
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

// ---------------------------------------------------------------- the list itself
test('worker 列表按创建顺序给序号，状态来自该 worker 自己的轮次记录', async () => {
  const taskId = 'dtarget-list';
  const { first, second } = await twoWorkers(taskId);

  const before = await platform.workerSessions(taskId);
  assert.deepEqual(
    before.map((session) => ({ id: session.conversationId, ordinal: session.ordinal })),
    [
      { id: first, ordinal: 1 },
      { id: second, ordinal: 2 },
    ],
    'both workers come from the owner edge, oldest first',
  );
  assert.equal(before[0]!.state, 'idle');
  assert.equal(before[1]!.state, 'idle');

  // One round in the first worker: its state must follow the round, the other must not.
  await admitRound(taskId, first, 1, 'PROBE-ONE 第一轮');
  const deadline = Date.now() + 10_000;
  while (!['done', 'unanswered'].includes((await platform.workerSessions(taskId))[0]!.state)) {
    if (Date.now() > deadline) throw new Error('the round never reached a terminal state');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const after1 = await platform.workerSessions(taskId);
  // The no-model bot cannot answer, so the round ends unfinished — the label comes from the round's own record.
  assert.equal(after1[0]!.state, 'unanswered');
  assert.equal(after1[1]!.state, 'idle', 'the other worker is untouched');
});

// ---------------------------------------------------------------- one worker: unchanged
test('只有一个 worker 时不传 worker，照旧打给它（向后兼容）', async () => {
  const taskId = 'dtarget-single';
  const { worker } = await oneWorker(taskId);

  const result = await callTool('message_worker', { taskId, text: '继续，只要结论' }, devDm);
  assert.notEqual(result.isError, true, result.output[0]!.text);
  assert.match(result.output[0]!.text, new RegExp(worker), 'the answer names the worker it went to');
  assert.ok(
    (await texts(worker)).some((text) => text.includes('继续，只要结论')),
    'the single worker received it',
  );
  // ...and it really arrived: the entry shape, plus the admitted submission behind it.
  await instructionIn(worker, taskId, '继续，只要结论');
  await admittedTo(worker, taskId);
});

// ---------------------------------------------------------------- several workers: refuse, never guess
test('多个 worker 不传 worker：拒绝执行，并列出全部候选（id + 序号 + 状态）', async () => {
  const taskId = 'dtarget-refuse';
  const { first, second } = await twoWorkers(taskId);

  // One of the two already ran a round (and ended unfinished: this bot has no model) — the list has to say so, because
  // "this one already answered, that one is still going" is the whole reason the executor is picking.
  await admitRound(taskId, first, 1, 'PROBE-ONE 已经跑完的一轮');
  const deadline = Date.now() + 10_000;
  while (!['done', 'unanswered'].includes((await platform.workerSessions(taskId))[0]!.state)) {
    if (Date.now() > deadline) throw new Error('the round never reached a terminal state');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const beforeFirst = (await texts(first)).length;

  const result = await callTool('message_worker', { taskId, text: '只改 A' }, devDm);
  assert.equal(result.isError, true);
  const text = result.output[0]!.text;

  // The real string a model reads — printed once so a change to it is visible in CI, not just in a diff.
  console.log(`[D114 多 worker 拒绝样本] ${text}`);

  assert.match(text, new RegExp(`有 2 个后台 worker`));
  assert.ok(text.includes(first), 'the first worker id is listed');
  assert.ok(text.includes(second), 'the second worker id is listed');
  assert.match(text, new RegExp(`1\\. worker 会话 ${first}（`), 'ordinal 1 is in creation order');
  assert.match(text, new RegExp(`2\\. worker 会话 ${second}（`), 'ordinal 2 is in creation order');
  assert.match(text, new RegExp(`1\\. worker 会话 ${first}（已终态`), 'the finished round is reported as finished');
  assert.match(text, new RegExp(`2\\. worker 会话 ${second}（未见轮次）`), 'a worker that never ran is reported as such');
  assert.match(text, /worker 参数/, 'and says how to retry');
  assert.equal((await texts(first)).length, beforeFirst, 'nothing was delivered to the worker that already ran');
  assert.equal((await texts(second)).length, 0, 'nor to the idle one');
});

// ---------------------------------------------------------------- naming one
test('多个 worker + 会话 id：只投给指定的那个，另一个收不到', async () => {
  const taskId = 'dtarget-by-id';
  const { first, second } = await twoWorkers(taskId);

  const result = await callTool('message_worker', { taskId, text: '只改 A 不改 B', worker: second }, devDm);
  assert.notEqual(result.isError, true, result.output[0]!.text);
  assert.ok(result.output[0]!.text.includes(second), 'the answer says which worker got it');

  assert.ok((await texts(second)).some((text) => text.includes('只改 A 不改 B')), 'the named worker got it');
  assert.equal((await texts(first)).length, 0, 'the other worker got nothing');
  // The named worker really received it — entry shape and admission, not just "the answer text mentioned the id".
  await instructionIn(second, taskId, '只改 A 不改 B');
  await admittedTo(second, taskId);
});

test('多个 worker + 序号：1/2 与按 id 的结果一致', async () => {
  const taskId = 'dtarget-by-ordinal';
  const { first, second } = await twoWorkers(taskId);

  const toFirst = await callTool('message_worker', { taskId, text: '第一号：只改 A', worker: '1' }, devDm);
  assert.notEqual(toFirst.isError, true, toFirst.output[0]!.text);
  assert.ok(toFirst.output[0]!.text.includes(first), 'ordinal 1 resolved to the first-created worker');

  const toSecond = await callTool('message_worker', { taskId, text: '第二号：只改 B', worker: '2' }, devDm);
  assert.notEqual(toSecond.isError, true, toSecond.output[0]!.text);
  assert.ok(toSecond.output[0]!.text.includes(second), 'ordinal 2 resolved to the second-created worker');

  assert.ok((await texts(first)).some((text) => text.includes('第一号：只改 A')));
  assert.ok(!(await texts(first)).some((text) => text.includes('第二号：只改 B')), 'no cross-delivery');
  assert.ok((await texts(second)).some((text) => text.includes('第二号：只改 B')));
  assert.ok(!(await texts(second)).some((text) => text.includes('第一号：只改 A')));

  // Both deliveries are real entries in the right conversation, with the right shape; the latest one is also an
  // admitted submission (the row only keeps the newest token, so that check belongs to the second delivery).
  await instructionIn(first, taskId, '第一号：只改 A');
  await instructionIn(second, taskId, '第二号：只改 B');
  await admittedTo(second, taskId);
});

test('序号越界（0 / 99）与不属于该任务的 id 都被拒绝', async () => {
  const taskId = 'dtarget-bad';
  // A second task in the same dm: its worker id is a real conversation, just not this task's.
  const other = await oneWorker('dtarget-other');
  const { first } = await twoWorkers(taskId);

  const zero = await callTool('message_worker', { taskId, text: 'x', worker: '0' }, devDm);
  assert.equal(zero.isError, true);
  assert.match(zero.output[0]!.text, /「0」不是任务/);
  assert.match(zero.output[0]!.text, /超出范围/);

  const far = await callTool('message_worker', { taskId, text: 'x', worker: '99' }, devDm);
  assert.equal(far.isError, true);
  assert.match(far.output[0]!.text, /超出范围（任务只有 2 个 worker）/);

  const foreign = await callTool('message_worker', { taskId, text: 'x', worker: other.worker }, devDm);
  assert.equal(foreign.isError, true);
  assert.match(foreign.output[0]!.text, new RegExp(`worker「${other.worker}」不是任务 #${taskId} 的后台 worker`));
  assert.ok(foreign.output[0]!.text.includes(first), 'the refusal still lists this task’s candidates');

  for (const worker of [first, other.worker]) {
    assert.equal((await texts(worker)).length, 0, `nothing reached ${worker}`);
  }
});

// ---------------------------------------------------------------- cancel_worker
test('cancel_worker 单 worker：不传 worker 照旧停它（向后兼容）', async () => {
  const taskId = 'dtarget-stop-single';
  const { worker } = await oneWorker(taskId);

  const result = await callTool('cancel_worker', { taskId, reason: '方向没了' }, devDm);
  assert.notEqual(result.isError, true, result.output[0]!.text);
  assert.match(result.output[0]!.text, /后台执行已停/);
  assert.ok(result.output[0]!.text.includes(worker), 'the answer names the worker it stopped');
});

test('cancel_worker 多 worker：不指定就拒绝并列出候选，指定后只停那一个', async () => {
  const taskId = 'dtarget-stop-multi';
  const { first, second } = await twoWorkers(taskId);

  const refused = await callTool('cancel_worker', { taskId }, devDm);
  assert.equal(refused.isError, true);
  assert.match(refused.output[0]!.text, /有 2 个后台 worker 并行在跑，不指定 worker 不知道该停哪一个/);
  assert.ok(refused.output[0]!.text.includes(first) && refused.output[0]!.text.includes(second));

  const byId = await callTool('cancel_worker', { taskId, worker: second }, devDm);
  assert.notEqual(byId.isError, true, byId.output[0]!.text);
  assert.ok(byId.output[0]!.text.includes(second), 'it stopped the worker it was told to');

  const byOrdinal = await callTool('cancel_worker', { taskId, worker: '1' }, devDm);
  assert.notEqual(byOrdinal.isError, true, byOrdinal.output[0]!.text);
  assert.ok(byOrdinal.output[0]!.text.includes(first), 'ordinal 1 = the first-created worker');

  const bad = await callTool('cancel_worker', { taskId, worker: '7' }, devDm);
  assert.equal(bad.isError, true);
  assert.match(bad.output[0]!.text, /超出范围（任务只有 2 个 worker）/);
});

test('cancel_worker 只切指定的那个 worker 的请求，另一个继续跑', async () => {
  const taskId = 'dtarget-stop-probe';
  const { first, second } = await twoWorkers(taskId, { id: probeBot.id, dm: probeDm });

  // Both workers get a round that the provider holds open: only then is "stopped" visible as a cut-off request.
  await admitRound(taskId, first, 1, 'PROBE-ONE 先跑');
  await admitRound(taskId, second, 2, 'PROBE-TWO 后跑');
  await waitFor(() => seen.has('PROBE-ONE') && seen.has('PROBE-TWO'), 'both rounds to be in flight');

  const stopped = await callTool('cancel_worker', { taskId, worker: first }, probeDm);
  assert.notEqual(stopped.isError, true, stopped.output[0]!.text);

  await waitFor(() => cutOff.has('PROBE-ONE'), 'the named worker’s request to be cut off');
  assert.ok(!cutOff.has('PROBE-TWO'), 'the other worker’s request was left alone');
  assert.ok(!(await texts(second)).some((text) => text.includes('FAKE-ANSWER')), 'and it had not answered yet');

  // No retry behind the abort: the round that was cut off stays cut off.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(seen.size, 2, 'the provider saw exactly the two rounds, no repeat of the stopped one');
});

// ---------------------------------------------------------------- the visible worker id
 test('continue_in_background 的返回文本里带着 worker 会话 id（后续 worker 参数的来源）', async () => {
  const taskId = 'dtarget-visible';
  const { worker } = await oneWorker(taskId);

  // Stand in for the assignment's run phase: `continue_in_background` is gated on a live driver task.
  platform.markTaskDriver(devDm, taskId);
  const resumed = await callTool('continue_in_background', { spec: '接着把索引补上' }, devDm);
  assert.notEqual(resumed.isError, true, resumed.output[0]!.text);
  assert.ok(
    resumed.output[0]!.text.includes(worker),
    'the worker id is in the answer text, not only in `details` — that is what a later `worker:` argument is read from',
  );
});

// ---------------------------------------------------------------- the gate is unchanged
test('指定 worker 不放宽权限：非执行方仍然进不来', async () => {
  const taskId = 'dtarget-gate';
  const { first } = await twoWorkers(taskId);

  const fromPm = await callTool('message_worker', { text: 'PM 直接指挥 worker', worker: first }, pmDm);
  assert.equal(fromPm.isError, true);
  assert.match(fromPm.output[0]!.text, /没有正在跑的后台任务/);

  const stopFromPm = await callTool('cancel_worker', { taskId, worker: first }, pmDm);
  assert.equal(stopFromPm.isError, true);
  assert.match(stopFromPm.output[0]!.text, /不是这个会话里的后台任务/);

  // The capability is on the surface a model reads, not only inside the two services: both tools advertise `worker`.
  for (const name of ['message_worker', 'cancel_worker']) {
    const schema = (
      tools.find((candidate) => candidate.name === name) as unknown as {
        parameters: { properties?: Record<string, unknown>; shape?: Record<string, unknown> };
      }
    ).parameters;
    assert.ok(Object.keys(schema.properties ?? schema.shape ?? {}).includes('worker'), `${name} takes a worker`);
  }
});
