import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// In-process server + throwaway data dir; no listener, no network (same harness as `assignment-reconcile.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-task-depth-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { writeGlobalSettings } = await import('../src/domain/settings.js');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const boss = platform.store.createBot({ name: 'DepthBoss' });
const helper = platform.store.createBot({ name: 'DepthHelper' });
// A model that cannot resolve: the hand-off fails in `no_model` within a second instead of calling a provider,
// so the depth tests never spend a model request. Every bot that can be a target gets one.
const noModel = { provider: 'nope', modelId: 'nope' };
platform.store.saveBot({ ...boss, model: noModel });
platform.store.saveBot({ ...helper, model: noModel });

const dmBoss = await platform.ensureDmThread(boss.id);
const dmHelper = await platform.ensureDmThread(helper.id);
const bossDm = String(dmBoss.id);
const helperDm = String(dmHelper.id);

const boardRow = (overrides: Partial<Parameters<typeof platform.db.upsertTask>[0]> = {}) => ({
  id: `d${Math.random().toString(36).slice(2, 10)}`,
  title: 'depth fixture',
  spec: 'spec',
  priority: 'normal' as const,
  status: 'running' as const,
  fromBotId: boss.id,
  fromConversationId: bossDm,
  toBotId: helper.id,
  conversationId: helperDm,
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

const assign = (fromConversationId: string, toBotId = helper.id) =>
  platform.assignTask({ fromConversationId, toBotId, title: 'depth', spec: 'spec', priority: 'normal' });

const countRows = () => platform.db.listTasks({ limit: 1000 }).length;

/** Wait for the dispatched task to reach a terminal state, so `after()` does not tear down under a live run. */
async function settle(taskId: string | undefined): Promise<void> {
  if (!taskId) return;
  for (let i = 0; i < 80; i++) {
    const row = platform.db.getTask(taskId);
    if (!row || ['completed', 'failed', 'cancelled'].includes(row.status)) return;
    await sleep(50);
  }
}

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('a hand-off from a conversation no task drives is depth 1', async () => {
  assert.equal(platform.dispatchDepth(bossDm), 1, 'a user-driven conversation has no parent task');

  const result = await assign(bossDm);
  assert.equal(result.ok, true, result.message);
  assert.equal(result.task?.depth, 1, 'the first hand-off of a chain is depth 1');
  await settle(result.task?.id);
});

test('a hand-off from inside a task is one deeper than that task', async () => {
  const parent = boardRow({ depth: 1, status: 'running' });
  platform.db.upsertTask(parent);
  platform.markTaskDriver(helperDm, parent.id);

  const result = await assign(helperDm, boss.id);
  assert.equal(result.ok, true, result.message);
  assert.equal(result.task?.depth, 2, 'depth = parent.depth + 1, not a constant 1');
  assert.equal(platform.db.getTask(result.task!.id)?.depth, 2, 'the board row carries it too');
  await settle(result.task?.id);

  platform.clearTaskDriver(helperDm, parent.id);
});

test('without a registration the newest non-terminal task in the conversation decides', async () => {
  const older = boardRow({ depth: 1, createdAt: Date.now() - 5000 });
  const newer = boardRow({ depth: 2 });
  platform.db.upsertTask(older);
  platform.db.upsertTask(newer);

  // No `markTaskDriver`: this is the restart / fallback path.
  assert.equal(platform.dispatchDepth(helperDm), 3, 'newest running task is depth 2, so the child is 3');

  const result = await assign(helperDm, boss.id);
  assert.equal(result.task?.depth, 3, result.message);
  await settle(result.task?.id);
});

test('a finished chain no longer counts as the driver', async () => {
  for (const row of platform.db.listTasks({ status: ['queued', 'running'], limit: 1000 })) {
    platform.db.upsertTask({ ...row, status: 'completed', completedAt: Date.now() });
  }
  assert.equal(platform.dispatchDepth(helperDm), 1, 'terminal tasks do not set the depth');
  assert.equal(platform.dispatchDepth('nobody'), 1, 'an unknown conversation is depth 1');
});

test('only the task that registered may clear the driver', () => {
  platform.markTaskDriver('conv-guard', 'task-a');
  platform.clearTaskDriver('conv-guard', 'task-b');
  assert.equal(platform.dispatchDepth('conv-guard'), 1, 'task-b cleared nothing (no row for task-a either)');

  const row = boardRow({ id: 'guard-a', depth: 2, conversationId: 'conv-guard' });
  platform.db.upsertTask(row);
  platform.clearTaskDriver('conv-guard', 'task-b');
  assert.equal(platform.dispatchDepth('conv-guard'), 3, 'a foreign clear is ignored');
  platform.clearTaskDriver('conv-guard', 'task-a');
  assert.equal(platform.dispatchDepth('conv-guard'), 3, 'clearing falls back to the running row');
});

test('a hand-off beyond runtime.maxDepth is refused and creates no task', async () => {
  const parent = boardRow({ depth: 1, status: 'running' });
  platform.db.upsertTask(parent);
  platform.markTaskDriver(helperDm, parent.id);

  const before = countRows();
  writeGlobalSettings({ 'runtime.maxDepth': 1 });
  try {
    const result = await assign(helperDm, boss.id);
    assert.equal(result.ok, false, 'depth 2 over a limit of 1 must be refused');
    assert.match(result.message, /协作链深度已达上限 1/);
    assert.match(result.message, /当前 depth 2/);
    assert.equal(result.task, undefined, 'a refused hand-off has no task');
    assert.equal(countRows(), before, 'no board row is written for a refused hand-off');
  } finally {
    writeGlobalSettings({ 'runtime.maxDepth': 3 });
    platform.clearTaskDriver(helperDm, parent.id);
  }
});
