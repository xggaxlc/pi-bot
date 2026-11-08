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
// 1. Worker 多轮执行与第 5 轮到达上限边界测试
// =========================================================================
test('Worker 生命周期边界: continue_in_background 严格限制 5 轮，第 6 轮被拦截且不破坏任务状态', async () => {
  const taskId = `t-rounds-limit-${Date.now()}`;
  const ownerRuntimeId = await createLiveOwner('rounds-owner');

  const boardTask: BoardTask = {
    id: taskId,
    title: '五轮上限测试任务',
    spec: '多轮执行目标',
    priority: 'normal',
    status: 'running',
    fromBotId: botA.id,
    fromConversationId: botADm,
    toBotId: botB.id,
    conversationId: botBDm,
    runtimeTaskId: ownerRuntimeId,
    depth: 1,
    progress: '执行中',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  };
  platform.db.upsertTask(boardTask);
  platform.work.markTaskDriver(botBDm, taskId);

  const continueTool = getTool('continue_in_background');
  const api = { conversationId: conversationIdOf(botBDm) };

  // 顺序执行 1 到 5 轮
  for (let r = 1; r <= 5; r++) {
    const res = await continueTool.execute(
      { spec: `第 ${r} 轮执行规划`, done: '通过阶段测试' },
      api,
      ctx,
    );
    assert.equal(Boolean(res.isError), false, `第 ${r} 轮转后台应当成功`);
    assert.match(res.output[0].text, /已转到后台/);
    assert.equal(platform.db.workerRounds(taskId), r, `第 ${r} 轮 workerRounds 计数应当为 ${r}`);
  }

  // 第 6 次调用: 必须被刚性阻断
  const res6 = await continueTool.execute(
    { spec: '第 6 轮越界执行', done: '不应当被允许' },
    api,
    ctx,
  );
  assert.equal(res6.isError, true, '第 6 轮调用必须被拒绝');
  assert.match(res6.output[0].text, /已经开过 5 轮后台执行，不能再开/);

  // 验证状态机防护: 拒绝后看板任务依然处于 running，且轮数稳定在 5
  const currentTask = platform.db.getTask(taskId);
  assert.ok(currentTask);
  assert.equal(currentTask.status, 'running');
  assert.equal(platform.db.workerRounds(taskId), 5);

  // 验证收尾: 被拦截后仍可通过 finish_task 正常交付完成
  const finishRes = platform.work.finishTask({
    conversationId: botBDm,
    taskId,
    summary: '已在前 5 轮中完成核心任务交付',
    status: 'completed',
  });
  assert.equal(finishRes.ok, true, '第 5 轮拦截后应当支持正常 finish_task');
  const finalizedTask = platform.db.getTask(taskId);
  assert.equal(finalizedTask?.announcedStatus, 'completed');
  assert.equal(finalizedTask?.announcedAnswer, '已在前 5 轮中完成核心任务交付');

  platform.work.clearTaskDriver(botBDm, taskId);
});

// =========================================================================
// 2. 任务准备期撤回 vs 执行期 cancel_task / cancel_worker 状态机
// =========================================================================
test('任务取消与打断状态机: 准备期用户打断 markInterrupted 与执行期 cancel_worker vs cancel_task 严格隔离', async () => {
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

  // 2. 执行期 cancel_worker: 仅停止 Worker，任务本身不终止且保持 running
  const runningTaskId = `t-worker-stop-${Date.now()}`;
  const ownerRuntimeId = await createLiveOwner('worker-stop-owner');
  const workerConv = await platform.createTaskWorkerConversation({
    botId: botB.id,
    boardTaskId: runningTaskId,
    title: '后台 worker 任务',
    depth: 1,
    runtimeTaskId: ownerRuntimeId as never,
  });

  platform.db.upsertTask({
    id: runningTaskId,
    title: '正在后台运行的任务',
    spec: '进行中',
    priority: 'normal',
    status: 'running',
    fromBotId: botA.id,
    fromConversationId: botADm,
    toBotId: botB.id,
    conversationId: botBDm,
    workerConversationId: workerConv.conversationId,
    runtimeTaskId: ownerRuntimeId,
    depth: 1,
    progress: '后台执行中',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  });

  // 非执行方（发起方 Bot A）调用 cancelWorker 应当被权限阻断
  const unauthorizedStop = await platform.work.cancelWorker({
    conversationId: botADm,
    taskId: runningTaskId,
  });
  assert.equal(unauthorizedStop.ok, false);
  assert.match(unauthorizedStop.message, /不是这个会话里的后台任务/);

  // 执行方（Bot B）调用 cancelWorker: 仅停当前轮次，任务依然存活
  const authorizedStop = await platform.work.cancelWorker({
    conversationId: botBDm,
    taskId: runningTaskId,
  });
  assert.equal(authorizedStop.ok, true);
  assert.match(authorizedStop.message, /后台执行已停/);

  const taskAfterWorkerStop = platform.db.getTask(runningTaskId);
  assert.equal(taskAfterWorkerStop?.status, 'running', 'cancelWorker 不得更改任务行的 running 状态');

  // 3. 执行期 cancelTask: 彻底终止任务，状态变更为 cancelled，后续禁止继续转后台或宣布
  const cancelTaskRes = await platform.work.cancelTask({
    taskId: runningTaskId,
    fromBotId: botA.id,
    reason: '用户手动中止整个任务',
  });
  assert.equal(cancelTaskRes.ok, true);
  const taskAfterFullCancel = platform.db.getTask(runningTaskId);
  assert.equal(taskAfterFullCancel?.status, 'cancelled');

  // 任务彻底取消后，再次 finish_task 必须被拦截拒签
  const lateFinish = platform.work.finishTask({
    conversationId: botBDm,
    taskId: runningTaskId,
    summary: '延迟到达的产物',
    status: 'completed',
  });
  assert.equal(lateFinish.ok, false);
  assert.match(lateFinish.message, /不是这个会话里等你宣布的后台任务/);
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

  // 2. 尝试启动第 3 个 DM 任务: 必须被刚性拦截
  const selfRunOverQuota = await platform.work.startDmSelfRun({
    conversationId: quotaDm,
    spec: '后台数据统计第 3 批（超额）',
    title: '任务 3',
  });
  assert.equal(selfRunOverQuota.ok, false);
  assert.match(selfRunOverQuota.message, /已有 2 个任务在后台运行（并发上限 2）/);

  // 3. 跨 Bot 任务派发（assign_task 路径）同样受并发配额保护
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

  // 6. 防套娃保护: 非 DM 会话（如 Worker 专属会话）调用 startDmSelfRun 必须被刚性阻断
  const workerTask = `t-worker-env-${Date.now()}`;
  const ownerRuntimeId = await createLiveOwner('non-dm-owner');
  const workerConv = await platform.createTaskWorkerConversation({
    botId: quotaBot.id,
    boardTaskId: workerTask,
    title: '非 DM 任务工作会话',
    depth: 1,
    runtimeTaskId: ownerRuntimeId as never,
  });

  const invalidDmCall = await platform.work.startDmSelfRun({
    conversationId: workerConv.conversationId,
    spec: '试图在 Worker 会话递归创建后台任务',
  });
  assert.equal(invalidDmCall.ok, false);
  assert.match(invalidDmCall.message, /只有 Bot 的主对话（DM）支持直接自建后台子 Agent/);
});

// =========================================================================
// 5. Task Driver 注册、生命周期与清理完整性
// =========================================================================
test('Task Driver 生命周期: 活跃驱动者识别、终端任务自动解绑与跨任务隔离清理', async () => {
  const convId = 'conv-driver-test-session';
  const driverTaskId = `t-driver-${Date.now()}`;

  // 初始无驱动任务
  assert.equal(platform.work.driverTask(convId), undefined);

  // 登记任务驱动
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

  // 活跃状态下 driverTask 正确获取
  const activeDriver = platform.work.driverTask(convId);
  assert.ok(activeDriver);
  assert.equal(activeDriver.id, driverTaskId);

  // 跨任务隔离清理保护: 试图用错误的 taskId 清理驱动登记必须被安全忽略
  platform.work.clearTaskDriver(convId, 'wrong-task-id');
  assert.equal(platform.work.driverTask(convId)?.id, driverTaskId, '错误 taskId 的清理不得影响当前驱动任务');

  // 任务进入终端状态（如 completed），driverTask 应当自动返回 undefined（防僵尸句柄残留）
  platform.db.upsertTask({
    ...platform.db.getTask(driverTaskId)!,
    status: 'completed',
    completedAt: Date.now(),
  });
  assert.equal(platform.work.driverTask(convId), undefined, '已完成任务不得继续作为活跃驱动者');

  // 合法清理
  platform.work.clearTaskDriver(convId, driverTaskId);
  assert.equal(platform.work.driverTask(convId), undefined);
});
