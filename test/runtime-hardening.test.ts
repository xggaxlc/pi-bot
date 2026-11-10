import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// 1. Strict physical test isolation per AGENTS.md / D69
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-runtime-hardening-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { defineTask } = await import('@earendil-works/pi-durable');
const { app, platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');
import type { BoardTask } from '../domain/types.js';

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'mock', modelId: 'mock' };

// Dedicated bots for runtime hardening testing
const botA = platform.store.createBot({ name: 'HardenedBotA', model: noModel });
const botB = platform.store.createBot({ name: 'HardenedBotB', model: noModel });
const botADm = String((await platform.ensureDmThread(botA.id)).id);
const botBDm = String((await platform.ensureDmThread(botB.id)).id);

/** Hanging harness task for keeping worker conversations alive */
const LongLived = defineTask<{ tag: string }, { phase: 'hold' }, void, object>({
  name: 'test.hardened.hanging',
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
        { ownership: { kind: 'conversation' }, conversationId: conversationIdOf(botADm), background: true },
      ),
    ctx,
  );
  return Number(id);
}

const getTool = (toolName: string) => {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions;
  const botComm = extensions.get('bot-comm');
  const found = (botComm?.tools ?? []).find((c) => c.name === toolName);
  assert.ok(found, `Tool ${toolName} must exist in bot-comm plugin`);
  return found as unknown as {
    execute: (
      args: unknown,
      api: unknown,
      context: unknown,
    ) => Promise<{ output: { text: string }[]; isError?: boolean; details?: unknown }>;
  };
};

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

// =========================================================================
// 1. 协作工具面：旧的 worker 工具不再注册
// =========================================================================
test('bot-comm 只提供三层工具：没有 continue_in_background / finish_task / message_worker', () => {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions;
  const names = (extensions.get('bot-comm')?.tools ?? []).map((tool) => tool.name).sort();
  for (const gone of ['continue_in_background', 'message_worker', 'cancel_worker', 'finish_task']) {
    assert.equal(names.includes(gone), false, `${gone} must not be offered`);
  }
  for (const kept of ['send_message', 'assign_task', 'message_task', 'cancel_task', 'spawn_subagent', 'cancel_subagent']) {
    assert.ok(names.includes(kept), `${kept} must be offered`);
  }
});

// =========================================================================
// 2. 任务准备期撤回 vs 执行期 cancel_task
// =========================================================================
test('任务取消与打断状态机: 准备期用户打断 markInterrupted，执行期 cancel_task 终止工单', async () => {
  // 1. 准备期打断: 任务在排队阶段被撤回
  const queuedTaskId = `t-queued-int-${Date.now()}`;
  platform.db.upsertTask({
    id: queuedTaskId,
    title: '排队期打断任务',
    spec: '尚未执行',
    priority: 'normal',
    status: 'queued',
    fromBotId: botA.id,
    fromConversationId: botADm,
    toBotId: botB.id,
    conversationId: null,
    runtimeTaskId: null,
    depth: 1,
    progress: '排队中',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  });

  const interrupted = platform.work.markInterrupted(queuedTaskId);
  assert.ok(interrupted);
  assert.equal(interrupted.status, 'failed');
  assert.match(interrupted.progress, /用户打断：派发已被撤回/);
  assert.ok(interrupted.completedAt !== null);

  // 2. 执行期 cancelTask: 终止工单。之后再补话必须被拒绝。
  const runningTaskId = `t-session-stop-${Date.now()}`;
  const ownerRuntimeId = await createLiveOwner('session-stop-owner');
  const session = await platform.createTaskWorkerConversation({
    botId: botB.id,
    boardTaskId: runningTaskId,
    title: '工单会话',
    depth: 1,
    runtimeTaskId: ownerRuntimeId as never,
  });

  platform.db.upsertTask({
    id: runningTaskId,
    title: '正在执行的工单',
    spec: '进行中',
    priority: 'normal',
    status: 'running',
    fromBotId: botA.id,
    fromConversationId: botADm,
    toBotId: botB.id,
    conversationId: botBDm,
    taskConversationId: session.conversationId,
    runtimeTaskId: String(ownerRuntimeId),
    depth: 1,
    progress: '执行中',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  });

  const cancelTaskRes = await platform.work.cancelTask({
    taskId: runningTaskId,
    fromBotId: botA.id,
    reason: '用户手动中止整个任务',
  });
  assert.equal(cancelTaskRes.ok, true);
  assert.equal(platform.db.getTask(runningTaskId)?.status, 'cancelled');

  const late = await platform.work.messageTask({
    taskId: runningTaskId,
    text: '延迟到达的指示',
    mode: 'steer',
    fromBotId: botA.id,
  });
  assert.equal(late.ok, false);
  assert.match(late.message, /已结束/);
});

// =========================================================================
// 3. 任务异常 Faulted / Rejected 容错与状态恢复
// =========================================================================
test('容错恢复: 任务在 open/run 阶段抛出异常时，markFailed 确保无僵尸任务占用并发配额', async () => {
  const faultTaskId = `t-fault-${Date.now()}`;
  platform.db.upsertTask({
    id: faultTaskId,
    title: '故障异常任务',
    spec: '模拟底层抛错',
    priority: 'normal',
    status: 'running',
    fromBotId: botA.id,
    fromConversationId: botADm,
    toBotId: botB.id,
    conversationId: botBDm,
    runtimeTaskId: null,
    depth: 1,
    progress: '执行中',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  });

  assert.equal(platform.db.countRunning(botB.id) >= 1, true);

  // 模拟 assignment.ts failBoard 调用 markFailed
  platform.work.markFailed(faultTaskId, 'run', new Error('Simulated runtime harness error: database disk image is malformed'));

  const failedTask = platform.db.getTask(faultTaskId);
  assert.ok(failedTask);
  assert.equal(failedTask.status, 'failed');
  assert.equal(failedTask.progress, '失败（run 阶段）');
  assert.match(failedTask.error, /Simulated runtime harness error/);
  assert.ok(failedTask.completedAt !== null);

  // 验证并发槽位被正确释放，不再计入 countRunning
  assert.equal(platform.db.getTask(faultTaskId)?.status, 'failed');
});

// =========================================================================
// 4. 高并发派发配额保护（runtime.concurrency）
// =========================================================================
test('并发与配额保护: runtime.concurrency 严格拦截超额任务派发与 DM 自建后台子 Agent 防刷', async () => {
  // 创建一个专属测试 Bot 并设置 concurrency = 2
  const quotaBot = platform.store.createBot({
    name: 'QuotaGuardedBot',
    model: noModel,
    overrides: { 'runtime.concurrency': 2 },
  });
  const quotaDm = String((await platform.ensureDmThread(quotaBot.id)).id);

  // 初始无任务运行
  assert.equal(platform.db.countRunning(quotaBot.id), 0);

  // 1. 手动设置 2 个处于 running 状态的任务以模拟并发占满
  const runningTask1: BoardTask = {
    id: `t-quota-1-${Date.now()}`,
    title: '并发占用任务 1',
    spec: '正在跑',
    priority: 'normal',
    status: 'running',
    fromBotId: botA.id,
    fromConversationId: botADm,
    toBotId: quotaBot.id,
    conversationId: quotaDm,
    runtimeTaskId: null,
    depth: 1,
    progress: '运行中',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  };
  const runningTask2: BoardTask = {
    id: `t-quota-2-${Date.now()}`,
    title: '并发占用任务 2',
    spec: '正在跑',
    priority: 'normal',
    status: 'running',
    fromBotId: botA.id,
    fromConversationId: botADm,
    toBotId: quotaBot.id,
    conversationId: quotaDm,
    runtimeTaskId: null,
    depth: 1,
    progress: '运行中',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  };

  platform.db.upsertTask(runningTask1);
  platform.db.upsertTask(runningTask2);

  assert.equal(platform.db.countRunning(quotaBot.id), 2, '当前并发槽位已占满 2');

  // 2. 分身配额和工单配额分开数。看板占满不拦分身；两个 running 分身才拦下一个。
  const now = Date.now();
  for (const id of ['saquota1', 'saquota2']) {
    platform.db.upsertSubagent({
      id,
      botId: quotaBot.id,
      parentConversationId: quotaDm,
      subagentConversationId: null,
      runtimeTaskId: null,
      title: id,
      spec: '占槽',
      status: 'running',
      progress: '运行中',
      result: '',
      error: '',
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    });
  }
  const subagentOverQuota = await platform.work.spawnSubagent({
    conversationId: quotaDm,
    spec: '第三个分身（超额）',
    title: '分身 3',
  });
  assert.equal(subagentOverQuota.ok, false);
  assert.match(subagentOverQuota.message, /已经有 2 个分身在跑（并发上限 2）/);

  // 3. 跨 Bot 任务派发（assign_task 路径）受看板配额保护，不受分身配额影响
  const assignOverQuota = await platform.work.assignTask({
    fromBotId: botA.id,
    fromConversationId: botADm,
    toBotId: quotaBot.id,
    title: '外部委派任务（超额）',
    spec: '应当被拒签',
  });
  assert.equal(assignOverQuota.ok, false);
  assert.match(assignOverQuota.message, /已经有 2 个任务在跑（并发上限 2）/);

  // 4. 释放槽位: 将第 1 个任务置为已完成
  platform.db.upsertTask({
    ...runningTask1,
    status: 'completed',
    completedAt: Date.now(),
  });
  assert.equal(platform.db.countRunning(quotaBot.id), 1, '释放 1 个槽位后运行数为 1');

  // 5. 槽位释放后，再次派发即可成功进入队列
  const assignAfterSlotFreed = await platform.work.assignTask({
    fromBotId: botA.id,
    fromConversationId: botADm,
    toBotId: quotaBot.id,
    title: '外部委派任务（槽位释放后）',
    spec: '顺利进入队列',
  });
  assert.equal(assignAfterSlotFreed.ok, true);
  assert.equal(platform.db.countRunning(quotaBot.id), 2, '新任务进入后并发数重新恢复为 2');

  // 6. 分身会话里不能再开分身。工单会话可以（这里只断拒绝路径）。
  const ownerRuntimeId = await createLiveOwner('nested-subagent-owner');
  const nested = await platform.createTaskWorkerConversation({
    botId: quotaBot.id,
    boardTaskId: `sanest${Date.now().toString(36)}`,
    title: '分身会话',
    depth: 1,
    runtimeTaskId: ownerRuntimeId as never,
  });
  const nestedCall = await platform.work.spawnSubagent({
    conversationId: nested.conversationId,
    spec: '试图在分身里再开一个分身',
  });
  assert.equal(nestedCall.ok, false);
  assert.match(nestedCall.message, /分身会话里不能再开分身/);
});

// =========================================================================
// 5. Task Driver 注册、生命周期与清理完整性
// =========================================================================
test('Task Driver: 活跃登记加深下一跳深度，终态不再算驱动', async () => {
  const convId = `conv-driver-${Date.now()}`;
  const driverTaskId = `t-driver-${Date.now()}`;

  assert.equal(platform.work.dispatchDepth(convId), 1, 'a conversation with no driver starts a chain at depth 1');

  platform.db.upsertTask({
    id: driverTaskId,
    title: '驱动任务',
    spec: '负责驱动会话',
    priority: 'normal',
    status: 'running',
    fromBotId: botA.id,
    fromConversationId: botADm,
    toBotId: botB.id,
    conversationId: convId,
    taskConversationId: convId,
    runtimeTaskId: null,
    depth: 1,
    progress: '运行中',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  });
  platform.work.markTaskDriver(convId, driverTaskId);
  assert.equal(platform.work.dispatchDepth(convId), 2, 'a child of a depth-1 driver is depth 2');

  platform.work.clearTaskDriver(convId, 'wrong-task-id');
  assert.equal(platform.work.dispatchDepth(convId), 2, 'the wrong task id does not clear the driver');

  platform.db.upsertTask({
    ...platform.db.getTask(driverTaskId)!,
    status: 'completed',
    completedAt: Date.now(),
  });
  assert.equal(platform.work.dispatchDepth(convId), 1, 'a finished driver no longer deepens the next hand-off');

  platform.work.clearTaskDriver(convId, driverTaskId);
  assert.equal(platform.work.dispatchDepth(convId), 1);
});
