import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// In-process server + throwaway data dir; no listener, no network, no model call.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-change-fold-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { foldChange } = await import('../src/runtime/change-fold.js');
const { changeRequestId } = await import('../src/runtime/work-ids.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'nope', modelId: 'nope' };

const boss = platform.store.createBot({ name: 'Boss', model: noModel });
const worker = platform.store.createBot({ name: 'Worker', model: noModel });
const bossDm = String((await platform.ensureDmThread(boss.id)).id);
const workerDm = String((await platform.ensureDmThread(worker.id)).id);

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
  runtimeTaskId: null,
  specVersion: 1,
  depth: 1,
  progress: '执行中',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  ...overrides,
});

/** A submission written straight into harness storage: the state a change sits in while the run is busy. */
function insertSubmission(
  conversationId: string,
  taskId: string,
  version: number,
  status: 'queued' | 'placed' | 'done' | 'unanswered',
): number {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    const nextId = (db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM submissions').get() as { n: number }).n;
    const requestId = changeRequestId(taskId, version);
    db.prepare('INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, ?, ?, ?, ?)').run(
      nextId,
      Number(conversationIdOf(conversationId)),
      JSON.stringify(requestId),
      status,
      JSON.stringify({
        id: nextId,
        conversationId: Number(conversationIdOf(conversationId)),
        requestId,
        type: 'input',
        status,
        ...(status === 'placed' || status === 'done' ? { entry: 1 } : {}),
      }),
    );
    return nextId;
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

/** Every stored submission for one task's change request ids, by version. */
const changeSubmissions = (taskId: string): { version: number; status: string }[] => {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    const rows = db
      .prepare('SELECT request_id, status FROM submissions WHERE request_id LIKE ? ORDER BY id')
      .all(JSON.stringify(`change:${taskId}:%`)) as { request_id: string; status: string }[];
    return rows.map((row) => ({
      version: Number(JSON.parse(row.request_id).split(':').pop()),
      status: row.status,
    }));
  } finally {
    db.close();
  }
};

const messageTask = (taskId: string, text: string, mode?: string) =>
  platform.messageTask({ taskId, text, mode: mode as never, fromBotId: boss.id });

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 验收 1
test('three changes in a row leave exactly one pending: the newest', async () => {
  const taskId = 'tfold-1';
  // Version 2 was already admitted (the row says so) and is still queued behind a busy run — a model run would be
  // needed to produce that for real, so the queue is seeded the way `cancel-queued.test.ts` seeds its hand-offs.
  platform.db.upsertTask(boardRow(taskId, { specVersion: 2 }));
  insertSubmission(workerDm, taskId, 2, 'queued');

  const third = await messageTask(taskId, '第三条：换用方案 B');
  assert.equal(third.ok, true, third.message);

  const versions = changeSubmissions(taskId);
  assert.deepEqual(
    versions.map((entry) => entry.version),
    [2, 3],
    'the newest version is admitted and the older one still exists as a record',
  );
  assert.equal(versions.find((entry) => entry.version === 2)!.status, 'unanswered', 'the queued version was withdrawn');
  assert.notEqual(versions.find((entry) => entry.version === 3)!.status, 'unanswered', 'the newest one is not withdrawn');
  assert.equal(platform.db.getTask(taskId)!.specVersion, 3);
  assert.match(third.message, /第 3 版/);
  assert.match(third.message, /已撤回/, 'and the answer says the older direction will not run');
});

// ---------------------------------------------------------------- 验收 2
test('a previous version that already started cannot be withdrawn, and the answer says so', async () => {
  const taskId = 'tfold-2';
  platform.db.upsertTask(boardRow(taskId, { specVersion: 2 }));
  insertSubmission(workerDm, taskId, 2, 'placed');

  const result = await messageTask(taskId, '第三条：改回方案 A');
  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /第 3 版/, 'the new direction is still admitted');
  assert.match(result.message, /已经开跑、撤不回来/, 'no pretending it stopped');
  assert.match(result.message, /最迟本轮工具结束时切换/);
  assert.equal(changeSubmissions(taskId).find((entry) => entry.version === 2)!.status, 'placed');
  assert.equal(platform.db.getTask(taskId)!.specVersion, 3);
});

// ---------------------------------------------------------------- 验收 3
test('the version grows on the row, leads the message, and reaches get_task', async () => {
  const taskId = 'tfold-3';
  platform.db.upsertTask(boardRow(taskId));
  assert.equal(platform.db.getTask(taskId)!.specVersion, 1, 'a fresh task is version 1');

  for (const text of ['第二条', '第三条', '第四条']) await messageTask(taskId, text);
  assert.equal(platform.db.getTask(taskId)!.specVersion, 4);
  assert.equal(platform.db.getTask(taskId)!.progress, '收到改口（第 4 版）');

  // The text the executor reads carries the number: it does not read the board row.
  const entries = await platform.transcript(workerDm);
  const fourth = entries.find((entry) => entry.text.startsWith('[变更 #4]'));
  assert.ok(fourth, 'the change message leads with its version');
  assert.match(fourth!.text, /第四条/);

  // ...and `get_task` / the API show it.
  const tools = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions.get(
    'bot-comm',
  )!.tools!;
  const getTask = tools.find((candidate) => candidate.name === 'get_task') as unknown as {
    execute: (args: unknown, api: unknown, context: unknown) => Promise<{ output: { text: string }[] }>;
  };
  const read = await getTask.execute({ taskId }, {}, ctx);
  assert.match(read.output[0]!.text, /规格版本: 第 4 版/);

  const response = await app.request(`/api/tasks/${taskId}`);
  const body = (await response.json()) as { specVersion: number };
  assert.equal(body.specVersion, 4, 'the API returns the version too');
});

// ---------------------------------------------------------------- 验收 4
test('a repeated change reuses its request id instead of admitting a second one', async () => {
  const taskId = 'tfold-4';
  platform.db.upsertTask(boardRow(taskId));

  await messageTask(taskId, '第二条');
  const first = changeSubmissions(taskId);
  assert.deepEqual(first.map((entry) => entry.version), [2]);

  // A retry that did not get to bump the row (a crash between the admission and the row write) computes the same
  // version again: the request id is the idempotency key, so the base hands back the same submission (D42).
  platform.db.upsertTask({ ...platform.db.getTask(taskId)!, specVersion: 1 });
  const again = await messageTask(taskId, '第二条');
  assert.equal(again.ok, true, again.message);
  assert.deepEqual(
    changeSubmissions(taskId).map((entry) => entry.version),
    [2],
    'no second submission for the same version',
  );
  assert.equal(
    (await platform.transcript(workerDm)).filter(
      (entry) => entry.taskId === taskId && entry.text.startsWith('[变更 #2]'),
    ).length,
    1,
    'and no second entry',
  );
});

// ---------------------------------------------------------------- 验收 5：顺序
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

  // The other half of the rule: a change that cannot be admitted must leave the previous one alone.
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

test('the first change of a task has nothing to withdraw', async () => {
  const taskId = 'tfold-5';
  platform.db.upsertTask(boardRow(taskId));
  const result = await messageTask(taskId, '第一次改');
  assert.equal(result.ok, true, result.message);
  assert.equal(platform.db.getTask(taskId)!.specVersion, 2);
  assert.doesNotMatch(result.message, /撤回/);
  assert.deepEqual(
    changeSubmissions(taskId).map((entry) => entry.version),
    [2],
    'one change, one submission',
  );
});
