import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const { LiveDoc } = await import('@earendil-works/pi-durable');

// In-process server + throwaway data dir; no listener, no network, no model call. Queued changes are produced
// **through the harness** (a phantom run makes the dm busy), so their submission ids come from durable itself.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-change-fold-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { foldChange } = await import('../src/runtime/change-fold.js');
const { changeRequestId } = await import('../src/runtime/work-ids.js');
const { writeGlobalSettings } = await import('../src/domain/settings.js');

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'nope', modelId: 'nope' };

const boss = platform.store.createBot({ name: 'Boss', model: noModel });
const worker = platform.store.createBot({ name: 'Worker', model: noModel });
const bossDm = String((await platform.ensureDmThread(boss.id)).id);
const workerDm = String((await platform.ensureDmThread(worker.id)).id);
const workerConversation = Number(workerDm);

type Row = Parameters<typeof platform.db.upsertTask>[0];

const boardRow = (taskId: string, overrides: Partial<Row> = {}): Row => ({
  id: taskId,
  title: '改方向',
  spec: '旧方向',
  priority: 'normal',
  status: 'running',
  fromBotId: boss.id,
  fromConversationId: bossDm,
  toBotId: worker.id,
  conversationId: workerDm,
  taskConversationId: workerDm,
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

/**
 * Pretend a run is in flight on the executor's dm: a real run needs a model, and the phantom one is what makes the
 * conversation busy so `message_task` queues instead of placing (same trick as `interrupt-handoff.test.ts`).
 */
async function fakeRunning(): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, workerConversation);
    (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
  }, ctx);
  assert.equal((await platform.liveState(workerDm)).running, true, 'the dm now looks busy');
}

/** A submission written straight into storage: the state a change sits in while the run is busy, or one already placed. */
function insertSubmission(requestId: string, status: 'queued' | 'placed' | 'done' | 'unanswered'): number {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  try {
    // Ids come from a high base on purpose: durable mints its own from `durable_metadata.next_id` and caches them in
    // memory, so a hand-written `MAX(id) + 1` can land on an id the harness believes it owns (`interrupt-handoff.test.ts`
    // learned this the hard way).
    const id = 900_000_000 + Number((db.prepare('SELECT COUNT(*) AS n FROM submissions').get() as { n: number }).n);
    db.prepare('INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, ?, ?, ?, ?)').run(
      id,
      workerConversation,
      JSON.stringify(requestId),
      status,
      JSON.stringify({
        id,
        conversationId: workerConversation,
        requestId,
        type: 'input',
        status,
        ...(status === 'placed' || status === 'done' ? { entry: 1 } : {}),
      }),
    );
    return id;
  } finally {
    db.close();
  }
}

const submissionStatus = (id: number): string => {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    return (db.prepare('SELECT status FROM submissions WHERE id = ?').get(id) as { status: string }).status;
  } finally {
    db.close();
  }
};

const submissionIdOf = (requestId: string): number | undefined => {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    const row = db
      .prepare('SELECT id FROM submissions WHERE request_id = ?')
      .get(JSON.stringify(requestId)) as { id: number } | undefined;
    return row?.id;
  } finally {
    db.close();
  }
};

/** Force a queued submission into `placed` (the state a live round has), leaving its id alone. */
function markPlaced(submissionId: number): void {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  try {
    const row = db.prepare('SELECT record FROM submissions WHERE id = ?').get(submissionId) as { record: string };
    const record = { ...JSON.parse(row.record), status: 'placed', entry: 1 };
    db.prepare('UPDATE submissions SET status = ?, record = ? WHERE id = ?').run(
      'placed',
      JSON.stringify(record),
      submissionId,
    );
  } finally {
    db.close();
  }
}

const messageTask = (taskId: string, text: string) =>
  platform.messageTask({ taskId, text, mode: 'steer', fromBotId: boss.id });

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 验收 1
test('three changes leave only the newest pending, and no token leaks into anything a model reads', async () => {
  const taskId = 'tfold-1';
  platform.db.upsertTask(boardRow(taskId));
  await fakeRunning();

  const answers: string[] = [];
  const tokens: string[] = [];
  for (const text of ['第一条：改用 A', '第二条：改用 B', '第三条：改用 C']) {
    const result = await messageTask(taskId, text);
    assert.equal(result.ok, true, result.message);
    answers.push(result.message);
    tokens.push(String(platform.db.pendingChange(taskId)));
  }
  assert.equal(new Set(tokens).size, 3, 'each change gets its own token');

  // The two older changes were withdrawn; only the newest is still waiting.
  for (const token of tokens.slice(0, 2)) {
    const id = submissionIdOf(changeRequestId(taskId, token));
    assert.ok(id, `the change ${token} was admitted`);
    assert.equal(submissionStatus(id!), 'unanswered', 'and it was withdrawn, so it will never run');
  }
  assert.equal(submissionStatus(submissionIdOf(changeRequestId(taskId, tokens[2]!))!), 'queued', 'only the newest waits');

  // Nothing a model can read carries the token or a version-like label.
  const visible = [
    ...answers,
    ...(await platform.transcript(workerDm)).filter((entry) => entry.taskId === taskId).map((entry) => entry.text),
  ];
  for (const text of visible) {
    for (const token of tokens) assert.equal(text.includes(token), false, `token leaked into "${text}"`);
    assert.equal(text.includes('change:'), false, 'the request-id prefix must not reach the model');
    assert.equal(text.includes('[变更'), false, 'no version label either');
    assert.equal(/\b第\s*\d+\s*版/.test(text), false, 'and no "version N" wording');
  }

  // The row keeps it for the next change to find; the board and the tool output never show it.
  assert.equal(platform.db.pendingChange(taskId), tokens[2]);
  const tools = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions.get(
    'bot-comm',
  )!.tools!;
  const getTask = tools.find((candidate) => candidate.name === 'get_task') as unknown as {
    execute: (args: unknown, api: unknown, context: unknown) => Promise<{ output: { text: string }[] }>;
  };
  const read = await getTask.execute({ taskId }, {}, ctx);
  assert.equal(read.output[0]!.text.includes(tokens[2]!), false, 'get_task never prints the token');

  const response = await app.request(`/api/tasks/${taskId}`);
  const body = JSON.stringify(await response.json());
  assert.equal(body.includes(tokens[2]!), false, 'and the API row does not carry it either');
  assert.equal(body.includes('specVersion'), false, 'there is no product-level version field');
});

// ---------------------------------------------------------------- 验收 2
test('a change that already started cannot be withdrawn, and the answer says so without a version number', async () => {
  const taskId = 'tfold-2';
  platform.db.upsertTask(boardRow(taskId));
  await fakeRunning();

  // The previous change is written straight into storage: a submission this process admitted through the harness is
  // cached in memory, so poking the table would not change what `abortSubmission` answers.
  const token = 'placed-token';
  platform.db.setPendingChange(taskId, token);
  insertSubmission(changeRequestId(taskId, token), 'placed');

  const second = await messageTask(taskId, '第二条：这次真的换方向');
  assert.equal(second.ok, true, second.message);
  assert.match(second.message, /已经开跑、撤不回来/, 'no pretending it stopped');
  assert.match(second.message, /最迟本轮工具结束时切换/);
  assert.equal(second.message.includes(token), false, 'and no internal id in the answer');
  assert.equal(submissionStatus(submissionIdOf(changeRequestId(taskId, token))!), 'placed', 'a placed change stays placed');
});

// ---------------------------------------------------------------- 验收 3
test('the request id is the idempotency key the fold relies on', async () => {
  const taskId = 'tfold-3';
  platform.db.upsertTask(boardRow(taskId));
  await fakeRunning();

  const conversation = (await platform.harnessInstance.conversation(workerConversation, ctx))!;
  const requestId = 'change:tfold-3:fixed-token';
  const submit = () =>
    conversation.submit({ type: 'input', content: '同样的方向', whenBusy: 'followUp', requestId }, ctx);
  const first = await submit();
  const again = await submit();
  assert.equal(again.id, first.id, 'the same request id hands back the same submission instead of admitting a second');
  assert.equal(submissionIdOf(requestId), Number(first.id));

  // ...and two *different* changes never collide, which is why the token must never repeat.
  const a = await messageTask(taskId, '第一条');
  const tokenA = String(platform.db.pendingChange(taskId));
  const b = await messageTask(taskId, '第二条');
  const tokenB = String(platform.db.pendingChange(taskId));
  assert.notEqual(tokenA, tokenB, 'a second change is a second submission');
  assert.equal(a.ok && b.ok, true);
  assert.equal(submissionStatus(submissionIdOf(changeRequestId(taskId, tokenB))!), 'queued');
});

// ---------------------------------------------------------------- 验收 4：顺序
test('the new direction is admitted before the old one is withdrawn', async () => {
  const calls: string[] = [];
  const result = await foldChange({
    hasPrevious: true,
    submit: async () => {
      calls.push('submit');
      return { submission: { id: 7 } as never, used: 'steer' as const };
    },
    abortPrevious: async () => {
      calls.push('abort');
      return 'aborted' as const;
    },
  });
  assert.deepEqual(calls, ['submit', 'abort'], 'never withdraw first: that would leave the executor with no direction');
  assert.equal(result.previous, 'aborted');

  const untouched: string[] = [];
  await assert.rejects(() =>
    foldChange({
      hasPrevious: true,
      submit: async () => {
        throw new Error('admission failed');
      },
      abortPrevious: async () => {
        untouched.push('abort');
        return 'aborted' as const;
      },
    }),
  );
  assert.deepEqual(untouched, [], 'a failed admission must not withdraw anything');
});

// ---------------------------------------------------------------- 验收 5：并发上限
test('the concurrency limit is a setting: global value, per-bot override, nothing else', async () => {
  // Fresh bots: earlier tests left `running` fixtures on `worker`, and the guard counts rows, not intentions.
  const bots = ['limit-default', 'limit-raised', 'limit-overridden'].map((name) =>
    platform.store.createBot({ name, model: noModel }),
  );
  // Two slots taken on each target: a row in `running` (or `queued`) is exactly what the guard counts.
  for (const bot of bots) {
    for (let slot = 0; slot < 2; slot += 1) {
      platform.db.upsertTask(boardRow(`tconc-${bot.id}-${slot}`, { toBotId: bot.id, status: 'running' }));
    }
  }

  // Global default is 2: nobody accepts a third.
  const refused = await platform.assignTask({ fromConversationId: bossDm, toBotId: bots[0]!.id, title: 'g2', spec: 's' });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /并发上限 2/);

  // Global set to 3: the same two slots are no longer the limit.
  writeGlobalSettings({ 'runtime.concurrency': 3 });
  const accepted = await platform.assignTask({ fromConversationId: bossDm, toBotId: bots[1]!.id, title: 'g3', spec: 's' });
  assert.equal(accepted.ok, true, accepted.message);

  // One bot overrides it to 1 **through the API the UI uses**: it stops at one while the global value keeps applying
  // to everyone else. This also proves the key is overridable now — the same route rejects a non-overridable key.
  const put = await app.request(`/api/bots/${bots[2]!.id}/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ overrides: { 'runtime.concurrency': 1 } }),
  });
  assert.equal(put.status, 200, await put.clone().text());
  const resolved = (await put.json()) as { values: Record<string, unknown>; sources: Record<string, string> };
  assert.equal(resolved.values['runtime.concurrency'], 1, 'the API echoes the overridden value');
  assert.equal(resolved.sources['runtime.concurrency'], 'bot', 'and says it came from the bot');

  // Control: a key that is still global-only is refused by the same route, so the flag is what opened this one up.
  const refusedKey = await app.request(`/api/bots/${bots[2]!.id}/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ overrides: { 'runtime.maxDepth': 1 } }),
  });
  assert.equal(refusedKey.status, 400, 'a non-overridable key cannot be overridden per bot');
  const overridden = await platform.assignTask({
    fromConversationId: bossDm,
    toBotId: bots[2]!.id,
    title: 'b1',
    spec: 's',
  });
  assert.equal(overridden.ok, false);
  assert.match(overridden.message, /并发上限 1/, 'the bot override wins over the global 3');
  const unaffected = await platform.assignTask({ fromConversationId: bossDm, toBotId: bots[0]!.id, title: 'g3b', spec: 's' });
  assert.equal(unaffected.ok, true, 'another bot still follows the global limit');
});
