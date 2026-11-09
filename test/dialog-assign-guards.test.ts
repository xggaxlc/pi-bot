import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/**
 * R9: the pre-flight refusals of `assign_task` had zero coverage (`task-depth.test.ts` only covered `maxDepth` on the
 * service, never through the tool, and never with "no row was left behind" as the point).
 *
 * Every case here asserts three things, because each of them is a different way to get hurt:
 *  1. the call is refused (`isError`, `details.taskId === null`);
 *  2. the text a model reads is usable — Chinese, says *why*, and for "unknown bot" lists what it could have meant;
 *  3. **no board row was left behind**: a refusal that still writes half a task is worse than a wrong task, because
 *     the board (and `runtime.concurrency`, which counts `queued`/`running` rows) believes in it forever.
 *
 * The depth case builds a real chain: `runtime.maxDepth` is lowered first, then level 1 comes out of a real hand-off
 * and the refusal happens on the next level — so the guard is measured against depth arithmetic that really ran, not
 * against a hand-written number.
 */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-assign-guards-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { writeGlobalSettings } = await import('../src/domain/settings.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');

const ctx = BACKGROUND_CONTEXT;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// No usable model on purpose: a hand-off that is accepted fails within a second instead of calling a provider, so
// these tests never spend a model request.
const noModel = { provider: 'nope', modelId: 'nope' };
const alpha = platform.store.createBot({ name: 'ALPHA', model: noModel });
const beta = platform.store.createBot({ name: 'BETA', model: noModel });
const gamma = platform.store.createBot({ name: 'GAMMA', model: noModel });
const alphaDm = String((await platform.ensureDmThread(alpha.id)).id);
const betaDm = String((await platform.ensureDmThread(beta.id)).id);
const gammaDm = String((await platform.ensureDmThread(gamma.id)).id);

type Row = Parameters<typeof platform.db.upsertTask>[0];

const boardRow = (overrides: Partial<Row> = {}): Row => ({
  id: `aguard-${Math.random().toString(36).slice(2, 8)}`,
  title: '占位',
  spec: 'spec',
  priority: 'normal',
  status: 'running',
  fromBotId: alpha.id,
  fromConversationId: alphaDm,
  toBotId: beta.id,
  conversationId: betaDm,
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

type ToolResult = { output: { text: string }[]; isError?: boolean; details?: { taskId?: string | null } };

const assignTool = (() => {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions;
  const found = (extensions.get('bot-comm')?.tools ?? []).find((candidate) => candidate.name === 'assign_task');
  assert.ok(found, 'assign_task is offered');
  return found as unknown as { execute: (args: unknown, api: unknown, context: unknown) => Promise<ToolResult> };
})();

const assign = (args: Record<string, unknown>, fromConversationId: string): Promise<ToolResult> =>
  assignTool.execute(args, { conversationId: conversationIdOf(fromConversationId) }, ctx);

const countRows = () => platform.db.listTasks({ limit: 1000 }).length;

/** Wait for an accepted hand-off to reach a terminal state, so nothing is still running when the next case starts. */
async function settle(taskId: string | null | undefined): Promise<void> {
  if (!taskId) return;
  for (let i = 0; i < 80; i += 1) {
    const row = platform.db.getTask(taskId);
    if (!row || ['completed', 'failed', 'cancelled', 'timeout'].includes(row.status)) return;
    await sleep(50);
  }
}

after(async () => {
  writeGlobalSettings({ 'runtime.maxDepth': null, 'runtime.concurrency': null });
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('派给自己：拒绝、说清原因，不留任务行', async () => {
  const before = countRows();
  const result = await assign({ to: alpha.id, title: '自己干', spec: 'spec' }, alphaDm);
  assert.equal(result.isError, true);
  assert.equal(result.output[0]!.text, '不能把任务派给自己。');
  assert.equal(result.details?.taskId, null, 'a refused hand-off returns no task id');
  assert.equal(countRows(), before, 'no board row was written for a refusal');
});

test('派给不存在的 Bot：拒绝、列出可用 Bot，不留任务行', async () => {
  const before = countRows();
  const result = await assign({ to: 'bot-ghost', title: '对着空气派活', spec: 'spec' }, alphaDm);
  assert.equal(result.isError, true);
  const text = result.output[0]!.text;
  assert.match(text, /未知 Bot「bot-ghost」/, 'the id it was given is echoed back');
  assert.match(text, /可用：/, 'and the refusal says what the valid targets are, so the model can retry');
  assert.ok(text.includes(beta.id) && text.includes(gamma.id), `the candidates are the real bot ids: ${text}`);
  assert.equal(result.details?.taskId, null);
  assert.equal(countRows(), before, 'no board row was written for a refusal');
});

test('空 spec 与空 title：拒绝、说清原因，不留任务行', async () => {
  const before = countRows();

  const noSpec = await assign({ to: beta.id, title: '只有标题', spec: '   ' }, alphaDm);
  assert.equal(noSpec.isError, true);
  assert.equal(noSpec.output[0]!.text, 'title 和 spec 不能为空。');
  assert.equal(noSpec.details?.taskId, null);
  assert.equal(countRows(), before, 'an empty spec leaves no board row behind');

  const noTitle = await assign({ to: beta.id, title: '', spec: '有活没标题' }, alphaDm);
  assert.equal(noTitle.isError, true);
  assert.equal(noTitle.output[0]!.text, 'title 和 spec 不能为空。');
  assert.equal(noTitle.details?.taskId, null);
  assert.equal(countRows(), before, 'an empty title leaves no board row behind');

  // Neither attempt started a harness task either: the board row is what a dispatch writes first.
  assert.equal(platform.db.listTasks({ status: ['queued', 'running'], limit: 1000 }).length, 0);
});

test('超过 runtime.maxDepth：先调小上限再构造链条，第三层被拒绝且不留任务行', async () => {
  writeGlobalSettings({ 'runtime.maxDepth': 2, 'runtime.concurrency': 8 });
  const drivers: Array<[string, string]> = [];
  try {
    // Level 1: alpha's dm is user-driven, so the first hand-off is depth 1 — and it comes out of the real path.
    const level1 = await assign({ to: beta.id, title: '一层', spec: '一层 spec' }, alphaDm);
    assert.notEqual(level1.isError, true, level1.output[0]!.text);
    const level1Id = level1.details!.taskId!;
    assert.equal(platform.db.getTask(level1Id)!.depth, 1, 'the first hand-off of a chain is depth 1');

    // That task ran in beta's dm. Its run has already ended (no model), so mark the row live again: `running` with a
    // registered driver is exactly the state a *running* task leaves, and it is what the depth of the next hand-off
    // is computed from.
    platform.db.upsertTask({ ...platform.db.getTask(level1Id)!, status: 'running', completedAt: null });
    platform.markTaskDriver(betaDm, level1Id);
    drivers.push([betaDm, level1Id]);

    // Level 2 is still inside the limit, so it must be accepted (the guard is a limit, not a blanket refusal).
    const level2 = await assign({ to: gamma.id, title: '二层', spec: '二层 spec' }, betaDm);
    assert.notEqual(level2.isError, true, level2.output[0]!.text);
    const level2Id = level2.details!.taskId!;
    assert.equal(platform.db.getTask(level2Id)!.depth, 2, 'one level deeper than the task that dispatched it');

    platform.db.upsertTask({ ...platform.db.getTask(level2Id)!, status: 'running', completedAt: null });
    platform.markTaskDriver(gammaDm, level2Id);
    drivers.push([gammaDm, level2Id]);

    // Level 3 is over the limit: refused, and nothing is written.
    const before = countRows();
    const level3 = await assign({ to: alpha.id, title: '三层', spec: '三层 spec' }, gammaDm);
    assert.equal(level3.isError, true);
    const text = level3.output[0]!.text;
    assert.match(text, /协作链深度已达上限 2/, 'the ceiling it hit is named');
    assert.match(text, /当前 depth 3/, 'and the depth it would have been, so the model can see why');
    assert.match(text, /自己完成|拆小/, 'with a way forward instead of a dead end');
    assert.equal(level3.details?.taskId, null);
    assert.equal(countRows(), before, 'a too-deep hand-off leaves no board row behind');
    assert.equal(
      platform.db.listTasks({ limit: 1000 }).filter((row) => row.depth > 2).length,
      0,
      'and no row deeper than the ceiling exists at all',
    );

    await settle(level1Id);
    await settle(level2Id);
  } finally {
    for (const [conversationId, taskId] of drivers) platform.clearTaskDriver(conversationId, taskId);
    writeGlobalSettings({ 'runtime.maxDepth': null, 'runtime.concurrency': null });
  }
});

test('目标 Bot 并发已满：拒绝、说清上限，不留任务行', async () => {
  writeGlobalSettings({ 'runtime.concurrency': 1 });
  const busy = boardRow({ toBotId: beta.id, conversationId: betaDm, status: 'running' });
  platform.db.upsertTask(busy);
  try {
    assert.equal(platform.db.countRunning(beta.id), 1, 'the fixture really occupies the single slot');
    const before = countRows();
    const result = await assign({ to: beta.id, title: '再派一个', spec: 'spec' }, alphaDm);
    assert.equal(result.isError, true);
    assert.match(result.output[0]!.text, /已经有 1 个任务在跑/);
    assert.match(result.output[0]!.text, /并发上限 1/);
    assert.equal(result.details?.taskId, null);
    assert.equal(countRows(), before, 'a refused hand-off does not queue up behind the running one');
  } finally {
    platform.db.upsertTask({ ...platform.db.getTask(busy.id)!, status: 'cancelled', completedAt: Date.now() });
    writeGlobalSettings({ 'runtime.concurrency': null });
  }
});
