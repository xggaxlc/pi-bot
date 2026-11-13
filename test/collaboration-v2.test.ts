import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

/**
 * D131: message, work order, and private subagent are three separate paths.
 *
 * No usable model. An accepted `assign_task` still opens its session and submits the spec before the model
 * call fails, which is the boundary these cases pin.
 */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-collab-v2-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');

const noModel = { provider: 'nope', modelId: 'nope' };
const alpha = platform.store.createBot({ name: 'ALPHA', model: noModel });
const beta = platform.store.createBot({ name: 'BETA', model: noModel });
const alphaDm = String((await platform.ensureDmThread(alpha.id)).id);
const betaDm = String((await platform.ensureDmThread(beta.id)).id);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('assign_task opens a work-order session and does not run the spec in the executor dm', async () => {
  const spec = 'V2-SPEC 把结论写在工单会话里';
  const assigned = await platform.assignTask({
    fromConversationId: alphaDm,
    toBotId: beta.id,
    title: 'v2 工单',
    spec,
  });
  assert.equal(assigned.ok, true, assigned.message);
  const taskId = assigned.task!.id;

  let session = '';
  for (let i = 0; i < 80 && !session; i += 1) {
    session = platform.db.getTask(taskId)?.taskConversationId ?? '';
    if (!session) await sleep(50);
  }
  const row = platform.db.getTask(taskId)!;
  assert.ok(session, 'open records the work-order session');
  assert.equal(row.conversationId, betaDm, 'conversationId stays the executor dm');
  assert.notEqual(session, betaDm, 'the session is not that dm');

  const sessionText = (await platform.transcript(session)).map((entry) => entry.text).join('\n');
  assert.match(sessionText, /V2-SPEC/);

  const dmText = (await platform.transcript(betaDm)).map((entry) => entry.text).join('\n');
  assert.equal(dmText.includes('V2-SPEC'), false, 'the spec is not submitted into the executor dm');
  assert.ok(
    (await platform.transcript(betaDm)).some((entry) => entry.role === 'task-card'),
    'the dm gets a display card',
  );
});

test('spawn_subagent writes subagent_runs and never a board row', async () => {
  const before = platform.db.listTasks({ limit: 1000 }).length;
  const spawned = await platform.work.spawnSubagent({
    conversationId: alphaDm,
    spec: 'V2-SPAWN 私下把这段读完',
    title: '私有分身',
  });
  assert.equal(spawned.ok, true, spawned.message);
  assert.match(spawned.runId ?? '', /^sa/);
  assert.equal(platform.db.getTask(spawned.runId!), undefined, 'a subagent is not a board task');
  assert.equal(platform.db.listTasks({ limit: 1000 }).length, before);
  const run = platform.db.getSubagent(spawned.runId!)!;
  assert.equal(run.botId, alpha.id);
  assert.equal(run.parentConversationId, alphaDm);
  assert.equal(run.title, '私有分身');

  const foreign = await platform.work.cancelSubagent({ runId: run.id, fromBotId: beta.id });
  assert.equal(foreign.ok, false);
  assert.match(foreign.message, /不属于/);

  const stopped = await platform.work.cancelSubagent({ runId: run.id, fromBotId: alpha.id, reason: '测试收尾' });
  assert.equal(stopped.ok, true, stopped.message);
  assert.equal(platform.db.getSubagent(run.id)!.status, 'cancelled');
});

const subagentRow = (
  id: string,
  runtimeTaskId: string,
  parentConversationId: string,
  botId: string,
) => {
  const now = Date.now();
  return {
    id,
    botId,
    parentConversationId,
    subagentConversationId: null,
    runtimeTaskId,
    title: id,
    spec: 'spec',
    status: 'running' as const,
    progress: '执行中',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
};

async function stopRunningSubagents(botId: string): Promise<void> {
  const running = platform.db.listSubagents({ botId, status: ['queued', 'running'], limit: 50 });
  for (const run of running) {
    await platform.work.cancelSubagent({ runId: run.id, fromBotId: botId });
  }
}

test('orphan subagent rows release the quota, and a live one is kept', async () => {
  await stopRunningSubagents(alpha.id);
  platform.db.upsertSubagent(subagentRow('sa-live-1', '661661', alphaDm, alpha.id));
  platform.db.upsertSubagent(subagentRow('sa-orphan-1', '888888881', alphaDm, alpha.id));
  assert.equal(platform.db.countRunningSubagents(alpha.id), 2);

  const harness = platform.harnessInstance;
  const original = harness.inspect.bind(harness);
  (harness as unknown as { inspect: unknown }).inspect = async () => ({
    scheduling: 'running',
    tasks: [{ record: { id: 661661, kind: 'app.subagent_run', version: 1 }, state: { kind: 'running' } }],
    submissions: [],
  });
  try {
    const result = await platform.reconcileSubagentRuns();
    assert.ok(result.failed >= 1);
  } finally {
    (harness as unknown as { inspect: unknown }).inspect = original;
  }

  assert.equal(platform.db.getSubagent('sa-live-1')!.status, 'running');
  const orphan = platform.db.getSubagent('sa-orphan-1')!;
  assert.equal(orphan.status, 'failed');
  assert.match(orphan.error, /分身在运行时侧已不存在/);
  assert.equal(platform.db.countRunningSubagents(alpha.id), 1);

  const spawned = await platform.work.spawnSubagent({
    conversationId: alphaDm,
    spec: 'V2-QUOTA 名额已经空出来',
    title: '对账后还能开',
  });
  assert.equal(spawned.ok, true, spawned.message);
  await platform.work.cancelSubagent({ runId: spawned.runId!, fromBotId: alpha.id });
  await platform.work.cancelSubagent({ runId: 'sa-live-1', fromBotId: alpha.id });
  assert.equal(platform.db.countRunningSubagents(alpha.id), 0);
});

test('three orphan subagents over the limit refuse spawn until reconcile', async () => {
  await stopRunningSubagents(alpha.id);
  for (const [id, runtimeTaskId] of [
    ['sa-dead-a', '771771771'],
    ['sa-dead-b', '772772772'],
    ['sa-dead-c', '773773773'],
  ] as const) {
    platform.db.upsertSubagent(subagentRow(id, runtimeTaskId, alphaDm, alpha.id));
  }
  assert.equal(platform.db.countRunningSubagents(alpha.id), 3);
  const refused = await platform.work.spawnSubagent({
    conversationId: alphaDm,
    spec: 'V2-QUOTA 应该被拒',
    title: '超限',
  });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /已经有 3 个分身在跑（并发上限 2）/);

  await platform.reconcileSubagentRuns();
  assert.equal(platform.db.countRunningSubagents(alpha.id), 0);
  for (const id of ['sa-dead-a', 'sa-dead-b', 'sa-dead-c']) {
    assert.equal(platform.db.getSubagent(id)!.status, 'failed');
    assert.match(platform.db.getSubagent(id)!.error, /运行时侧已不存在/);
  }
  const spawned = await platform.work.spawnSubagent({
    conversationId: alphaDm,
    spec: 'V2-QUOTA 对账之后可以开',
    title: '名额恢复',
  });
  assert.equal(spawned.ok, true, spawned.message);
  await platform.work.cancelSubagent({ runId: spawned.runId!, fromBotId: alpha.id });
});

test('cancel_task stops child work orders and subagents of that session', async () => {
  const now = Date.now();
  const session = '9001';
  platform.db.upsertTask({
    id: 't-parent-cascade',
    title: '级联父工单',
    spec: 'CASCADE-PARENT',
    priority: 'normal',
    status: 'running',
    fromBotId: alpha.id,
    fromConversationId: alphaDm,
    toBotId: beta.id,
    conversationId: betaDm,
    taskConversationId: session,
    runtimeTaskId: '41414141',
    depth: 1,
    progress: '执行中',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });
  platform.db.upsertTask({
    id: 't-child-cascade',
    title: '子工单',
    spec: 'child',
    priority: 'normal',
    status: 'running',
    fromBotId: beta.id,
    fromConversationId: session,
    toBotId: alpha.id,
    conversationId: alphaDm,
    runtimeTaskId: '42424242',
    depth: 2,
    progress: '执行中',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });
  platform.db.upsertSubagent(subagentRow('sa-child-cascade', '43434343', session, beta.id));
  platform.db.upsertSubagent(subagentRow('sa-unrelated', '45454545', alphaDm, alpha.id));

  const harness = platform.harnessInstance;
  const original = harness.abortTask.bind(harness);
  const aborted: string[] = [];
  (harness as unknown as { abortTask: unknown }).abortTask = async (id: number) => {
    aborted.push(String(id));
  };
  try {
    const result = await platform.cancelTask({ taskId: 't-parent-cascade', reason: '测试级联', fromBotId: alpha.id });
    assert.equal(result.ok, true, result.message);
  } finally {
    (harness as unknown as { abortTask: unknown }).abortTask = original;
  }

  assert.equal(platform.db.getTask('t-parent-cascade')!.status, 'cancelled');
  assert.equal(platform.db.getTask('t-child-cascade')!.status, 'cancelled');
  assert.equal(platform.db.getSubagent('sa-child-cascade')!.status, 'cancelled');
  assert.equal(platform.db.getSubagent('sa-unrelated')!.status, 'running');
  assert.ok(aborted.includes('41414141'));
  assert.ok(aborted.includes('42424242'));
  assert.ok(aborted.includes('43434343'));
  await platform.work.cancelSubagent({ runId: 'sa-unrelated', fromBotId: alpha.id });
});

test('a subagent does not wake a work-order session that is already terminal', async () => {
  const assigned = await platform.assignTask({
    fromConversationId: alphaDm,
    toBotId: beta.id,
    title: '先结束再回投',
    spec: 'FOLLOWUP-DROP',
  });
  assert.equal(assigned.ok, true, assigned.message);
  const taskId = assigned.task!.id;
  let row = platform.db.getTask(taskId)!;
  for (let i = 0; i < 80 && (!row.taskConversationId || row.status === 'queued' || row.status === 'running'); i += 1) {
    await sleep(50);
    row = platform.db.getTask(taskId)!;
  }
  assert.ok(row.taskConversationId, 'the work-order session was recorded');
  assert.equal(row.status === 'queued' || row.status === 'running', false, `parent stayed ${row.status}`);
  const session = row.taskConversationId;

  const spawned = await platform.work.spawnSubagent({
    conversationId: session,
    spec: 'FOLLOWUP-SHOULD-DROP',
    title: '晚到的分身',
  });
  assert.equal(spawned.ok, true, spawned.message);
  let run = platform.db.getSubagent(spawned.runId!)!;
  for (let i = 0; i < 80 && (run.status === 'queued' || run.status === 'running'); i += 1) {
    await sleep(50);
    run = platform.db.getSubagent(spawned.runId!)!;
  }
  assert.equal(run.status === 'queued' || run.status === 'running', false, `subagent stayed ${run.status}`);
  const entries = await platform.transcript(session);
  assert.equal(
    entries.some((entry) => entry.notice === 'subagent-done'),
    false,
    'a terminal work order must not receive the follow-up',
  );
  assert.equal(entries.some((entry) => entry.text.includes('晚到的分身')), false);
});

test('the dm prompt no longer carries the recent work digest (D134 / D168)', async () => {
  const now = Date.now();
  platform.db.upsertTask({
    id: 'tdigestv2',
    title: '刚做完的工单',
    spec: 'spec',
    priority: 'normal',
    status: 'completed',
    fromBotId: alpha.id,
    fromConversationId: alphaDm,
    toBotId: beta.id,
    conversationId: betaDm,
    taskConversationId: 'session-digest',
    runtimeTaskId: null,
    depth: 1,
    progress: '已完成',
    result: '结论：索引重建已完成，耗时两分钟。',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });
  // 摘要函数还在（08-spec：不删 `recentWorkDigest`），但已没有调用点；它现在只是这张表的读法。
  const digest = platform.db.recentWorkDigest(beta.id);
  assert.match(digest, /#tdigestv2 \| 刚做完的工单 \| completed \| 结论：索引重建已完成/);
  const change = platform.threadService.agentChangeFor(platform.store.getBot(beta.id)!, {
    kind: 'dm',
    title: 'BETA',
    depth: 0,
  });
  const instructions = String(change.instructions);
  assert.equal(instructions.includes('#tdigestv2'), false, '摘要不再进 dm 提示词（D134）');
  assert.equal(instructions.includes('## 近期任务'), false);
  assert.match(instructions, /问近期工作先 list_tasks，要细节再 get_task。/, '改成按需拉取，路径写死在提示词里');
  assert.match(instructions, /spawn_subagent/);
  assert.equal(instructions.includes('continue_in_background'), false);
});
