import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

/**
 * D128: message, work order, and private subagent are three separate paths.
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

test('recentWorkDigest is a short line the dm prompt can quote', async () => {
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
  const digest = platform.db.recentWorkDigest(beta.id);
  assert.match(digest, /#tdigestv2 \| 刚做完的工单 \| completed \| 结论：索引重建已完成/);
  const change = platform.threadService.agentChangeFor(platform.store.getBot(beta.id)!, {
    kind: 'dm',
    title: 'BETA',
    depth: 0,
  });
  assert.match(String(change.instructions), /#tdigestv2/);
  assert.match(String(change.instructions), /spawn_subagent/);
  assert.equal(String(change.instructions).includes('continue_in_background'), false);
});
