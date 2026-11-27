import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/**
 * D260: 工单会话和分身会话里不能派单、开分身、给其他 Bot 发消息、给其他任务补话。
 * 拒绝发生在写库之前。主对话负对照；定时会话原有拒绝不回归。
 */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-collab-session-ban-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { defineTask } = await import('@earendil-works/pi-durable');
const { platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');
const {
  ASSIGNMENT_ASSIGN_REFUSAL,
  ASSIGNMENT_MESSAGE_TASK_REFUSAL,
  ASSIGNMENT_SEND_MESSAGE_REFUSAL,
  ASSIGNMENT_SPAWN_REFUSAL,
  SUBAGENT_ASSIGN_REFUSAL,
  SUBAGENT_MESSAGE_TASK_REFUSAL,
  SUBAGENT_SEND_MESSAGE_REFUSAL,
  SUBAGENT_SPAWN_REFUSAL,
} = await import('../src/runtime/session-kind.js');
const { ROUTINE_ASSIGN_REFUSAL, ROUTINE_MESSAGE_TASK_REFUSAL } = await import('../src/runtime/work.js');

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'nope', modelId: 'nope' };
const alpha = platform.store.createBot({ name: 'BAN-ALPHA', model: noModel });
const beta = platform.store.createBot({ name: 'BAN-BETA', model: noModel });
const alphaDm = String((await platform.ensureDmThread(alpha.id)).id);
const betaDm = String((await platform.ensureDmThread(beta.id)).id);

const LongLived = defineTask<{ tag: string }, { phase: 'hold' }, void, object>({
  name: 'test.collab-session-ban.hanging',
  version: 1,
  initial: () => ({ phase: 'hold' }),
  phases: {
    hold: async (_task, runtime) => {
      if (runtime.signal.aborted) return;
      await new Promise<void>((resolve) => runtime.signal.addEventListener('abort', () => resolve(), { once: true }));
    },
  },
});

async function createLiveOwner(tag: string): Promise<number> {
  const id = await platform.harnessInstance.commit(
    async (tx) =>
      tx.createTask(
        LongLived,
        { tag },
        { ownership: { kind: 'conversation' }, conversationId: conversationIdOf(alphaDm), background: true },
      ),
    ctx,
  );
  return Number(id);
}

async function openSession(boardTaskId: string, title: string): Promise<string> {
  const ownerRuntimeId = await createLiveOwner(boardTaskId);
  const created = await platform.createTaskWorkerConversation({
    botId: alpha.id,
    boardTaskId,
    title,
    depth: 1,
    runtimeTaskId: ownerRuntimeId as never,
  });
  return created.conversationId;
}

function countTasks(): number {
  return platform.db.listTasks({ limit: 1000 }).length;
}

function countSubagents(): number {
  return platform.db.listSubagents({ botId: alpha.id, limit: 1000 }).length;
}

async function botMessageCount(conversationId: string): Promise<number> {
  return (await platform.transcript(conversationId)).filter((entry) => entry.kind === 'app.bot-message').length;
}

async function upsertRunningTarget(): Promise<string> {
  const id = `ban-target-${Date.now().toString(36)}`;
  const now = Date.now();
  platform.db.upsertTask({
    id,
    title: '可被补话的目标',
    spec: 'spec',
    priority: 'normal',
    status: 'running',
    fromBotId: alpha.id,
    fromConversationId: alphaDm,
    toBotId: beta.id,
    conversationId: betaDm,
    taskConversationId: betaDm,
    runtimeTaskId: null,
    depth: 1,
    progress: '运行中',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });
  return id;
}

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('工单会话调用 spawn_subagent / assign_task / send_message / message_task 均拒绝，不写库', async () => {
  const session = await openSession(`ban-wo-${Date.now().toString(36)}`, '工单会话');
  const targetId = await upsertRunningTarget();
  const beforeTasks = countTasks();
  const beforeSubagents = countSubagents();
  const beforeMessages = await botMessageCount(betaDm);
  const beforeTarget = platform.db.getTask(targetId)!;

  const spawned = await platform.work.spawnSubagent({
    conversationId: session,
    spec: '不该建出来的分身',
    title: '被拒分身',
  });
  assert.equal(spawned.ok, false);
  assert.equal(spawned.message, ASSIGNMENT_SPAWN_REFUSAL);
  assert.equal(spawned.runId, undefined);
  assert.equal(countSubagents(), beforeSubagents, '不建分身行');

  const assigned = await platform.work.assignTask({
    fromConversationId: session,
    toBotId: beta.id,
    title: '不该建出来的子任务',
    spec: '被拒派单',
  });
  assert.equal(assigned.ok, false);
  assert.equal(assigned.message, ASSIGNMENT_ASSIGN_REFUSAL);
  assert.equal(assigned.task, undefined);
  assert.equal(countTasks(), beforeTasks, '不建子工单');

  const sent = await platform.sendBotMessage({
    fromBotId: alpha.id,
    toBotId: beta.id,
    text: '不该发出去的话',
    mode: 'followUp',
    fromConversationId: session,
  });
  assert.equal(sent.ok, false);
  assert.equal(sent.message, ASSIGNMENT_SEND_MESSAGE_REFUSAL);
  assert.equal(await botMessageCount(betaDm), beforeMessages, '不发消息');

  const messaged = await platform.messageTask({
    taskId: targetId,
    text: '不该补上的话',
    mode: 'steer',
    fromBotId: alpha.id,
    fromConversationId: session,
  });
  assert.equal(messaged.ok, false);
  assert.equal(messaged.message, ASSIGNMENT_MESSAGE_TASK_REFUSAL);
  const afterTarget = platform.db.getTask(targetId)!;
  assert.equal(afterTarget.updatedAt, beforeTarget.updatedAt, '不改已有任务');
  assert.equal(afterTarget.progress, beforeTarget.progress);
});

test('分身会话调用 spawn_subagent / assign_task / send_message / message_task 均拒绝，不写库', async () => {
  const session = await openSession(`sa-ban-${Date.now().toString(36)}`, '分身会话');
  const targetId = await upsertRunningTarget();
  const beforeTasks = countTasks();
  const beforeSubagents = countSubagents();
  const beforeMessages = await botMessageCount(betaDm);
  const beforeTarget = platform.db.getTask(targetId)!;

  const spawned = await platform.work.spawnSubagent({
    conversationId: session,
    spec: '分身里再开分身',
    title: '被拒嵌套',
  });
  assert.equal(spawned.ok, false);
  assert.equal(spawned.message, SUBAGENT_SPAWN_REFUSAL);
  assert.equal(spawned.runId, undefined);
  assert.equal(countSubagents(), beforeSubagents, '不建分身行');

  const assigned = await platform.work.assignTask({
    fromConversationId: session,
    toBotId: beta.id,
    title: '分身里派单',
    spec: '被拒派单',
  });
  assert.equal(assigned.ok, false);
  assert.equal(assigned.message, SUBAGENT_ASSIGN_REFUSAL);
  assert.equal(assigned.task, undefined);
  assert.equal(countTasks(), beforeTasks, '不建子工单');

  const sent = await platform.sendBotMessage({
    fromBotId: alpha.id,
    toBotId: beta.id,
    text: '分身里发消息',
    mode: 'followUp',
    fromConversationId: session,
  });
  assert.equal(sent.ok, false);
  assert.equal(sent.message, SUBAGENT_SEND_MESSAGE_REFUSAL);
  assert.equal(await botMessageCount(betaDm), beforeMessages, '不发消息');

  const messaged = await platform.messageTask({
    taskId: targetId,
    text: '分身里补话',
    mode: 'steer',
    fromBotId: alpha.id,
    fromConversationId: session,
  });
  assert.equal(messaged.ok, false);
  assert.equal(messaged.message, SUBAGENT_MESSAGE_TASK_REFUSAL);
  const afterTarget = platform.db.getTask(targetId)!;
  assert.equal(afterTarget.updatedAt, beforeTarget.updatedAt, '不改已有任务');
});

function completeRunningFor(botId: string): void {
  for (const row of platform.db.listTasks({ limit: 1000 })) {
    if (row.toBotId !== botId) continue;
    if (row.status !== 'queued' && row.status !== 'running') continue;
    platform.db.upsertTask({ ...row, status: 'completed', completedAt: Date.now(), progress: '已完成' });
  }
}

test('主对话仍能派单、开分身、发消息（负对照）', async () => {
  completeRunningFor(beta.id);
  const beforeTasks = countTasks();
  const beforeSubagents = countSubagents();
  const beforeMessages = await botMessageCount(betaDm);

  const assigned = await platform.work.assignTask({
    fromConversationId: alphaDm,
    toBotId: beta.id,
    title: '主对话派单',
    spec: 'BAN-DM-ASSIGN 负对照',
  });
  assert.equal(assigned.ok, true, assigned.message);
  assert.ok(assigned.task?.id);
  assert.equal(countTasks(), beforeTasks + 1);

  const spawned = await platform.work.spawnSubagent({
    conversationId: alphaDm,
    spec: 'BAN-DM-SPAWN 负对照',
    title: '主对话分身',
  });
  assert.equal(spawned.ok, true, spawned.message);
  assert.match(spawned.runId ?? '', /^sa/);
  assert.equal(countSubagents(), beforeSubagents + 1);
  await platform.work.cancelSubagent({ runId: spawned.runId!, fromBotId: alpha.id });

  const sent = await platform.sendBotMessage({
    fromBotId: alpha.id,
    toBotId: beta.id,
    text: '主对话传话负对照',
    mode: 'followUp',
    fromConversationId: alphaDm,
  });
  assert.equal(sent.ok, true, sent.message);
  assert.equal(await botMessageCount(betaDm), beforeMessages + 1);
});

test('定时会话原有拒绝不回归，send_message 仍可发', async () => {
  const session = await openSession(`sched:ban-${Date.now().toString(36)}`, '定时会话');
  const targetId = await upsertRunningTarget();
  const beforeTasks = countTasks();
  const beforeSubagents = countSubagents();
  const beforeMessages = await botMessageCount(betaDm);

  const assigned = await platform.work.assignTask({
    fromConversationId: session,
    toBotId: beta.id,
    title: '定时派单',
    spec: '应被 D230 拒绝',
  });
  assert.equal(assigned.ok, false);
  assert.equal(assigned.message, ROUTINE_ASSIGN_REFUSAL);
  assert.equal(countTasks(), beforeTasks);

  const spawned = await platform.work.spawnSubagent({
    conversationId: session,
    spec: '定时开分身',
    title: '应被拒',
  });
  assert.equal(spawned.ok, false);
  assert.match(spawned.message, /定时任务的执行会话里不能开分身/);
  assert.equal(countSubagents(), beforeSubagents);

  const messaged = await platform.messageTask({
    taskId: targetId,
    text: '定时补话',
    mode: 'steer',
    fromBotId: alpha.id,
    fromConversationId: session,
  });
  assert.equal(messaged.ok, false);
  assert.equal(messaged.message, ROUTINE_MESSAGE_TASK_REFUSAL);

  const sent = await platform.sendBotMessage({
    fromBotId: alpha.id,
    toBotId: beta.id,
    text: '定时会话传话仍放行',
    mode: 'followUp',
    fromConversationId: session,
  });
  assert.equal(sent.ok, true, sent.message);
  assert.equal(await botMessageCount(betaDm), beforeMessages + 1);
});
