/**
 * 执行控制台（BotHandoffDialog）排队队列、默认滚到底部与后端队列操作测试：
 * 1. `shouldScrollHandoffToBottom` 仅在首次打开且加载完条目后滚到底部，轮询不打断用户回看，重开重置；
 * 2. `QueuedMessageRow` 在 `allowBotQueueActions: true` 下开放 `干预中 / 干预 / 打断 / 取消`，而主对话保持只读；
 * 3. 任务会话（含普通工单与分身会话形态）的 `live.queue` 返回 pending steer，`DELETE` 撤回、`interrupt` 期间 `conversationBusy` 保持为真。
 */
import './helpers/hermetic-models.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const { LiveDoc, InboxDoc } = await import('@earendil-works/pi-durable');

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-handoff-queue-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { ConversationQueue } = await import('../src/runtime/conversation-queue.js');
const { QueuedMessageRow } = await importWeb<{ QueuedMessageRow: any }>('features/chat/QueuedMessageRow');
const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');
const { BotHandoffDialog, shouldScrollHandoffToBottom } = await importWeb<{
  BotHandoffDialog: any;
  shouldScrollHandoffToBottom: (input: {
    open: boolean;
    targetKey: string | null;
    entriesReady: boolean;
    alreadyScrolledKey: string | null;
  }) => boolean;
}>('features/chat/BotHandoffDialog');

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'nope', modelId: 'nope' };

const boss = platform.store.createBot({ name: 'BossBot', model: noModel });
const worker = platform.store.createBot({ name: 'WorkerBot', model: noModel });
const bossDm = await platform.ensureDmThread(boss.id);
const workerTaskConv = await platform.ensureDmThread(worker.id);
const workerConvId = Number(workerTaskConv.id);
const workerConvKey = String(workerTaskConv.id);
let taskSeq = 0;

const fakeRunning = async (): Promise<void> => {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, workerConvId);
    (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
  }, ctx);
};

const clearQueueAndRun = async (): Promise<void> => {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, workerConvId);
    delete (live as never as { run?: unknown }).run;
    const inbox = await tx.doc(InboxDoc, workerConvId);
    inbox.items.splice(0, inbox.items.length);
  }, ctx);
};

beforeEach(async () => {
  await clearQueueAndRun();
});

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 1. 打开弹窗默认滚到底部

test('shouldScrollHandoffToBottom 仅在打开且首次数据就绪时触发一次，关窗或切任务后重新触发', () => {
  assert.equal(
    shouldScrollHandoffToBottom({ open: false, targetKey: 't1:10', entriesReady: true, alreadyScrolledKey: null }),
    false,
  );
  assert.equal(
    shouldScrollHandoffToBottom({ open: true, targetKey: 't1:10', entriesReady: false, alreadyScrolledKey: null }),
    false,
    '异步拉取未落地前不提前锁死已滚标记',
  );
  assert.equal(
    shouldScrollHandoffToBottom({ open: true, targetKey: 't1:10', entriesReady: true, alreadyScrolledKey: null }),
    true,
    '就绪后首次自动到底部',
  );
  assert.equal(
    shouldScrollHandoffToBottom({ open: true, targetKey: 't1:10', entriesReady: true, alreadyScrolledKey: 't1:10' }),
    false,
    '同一轮打开期间轮询不再把用户拉回底部',
  );
  assert.equal(
    shouldScrollHandoffToBottom({ open: true, targetKey: 't2:12', entriesReady: true, alreadyScrolledKey: 't1:10' }),
    true,
    '切换到另一条任务时重新滚到底部',
  );
});

// ---------------------------------------------------------------- 2. 队列 UI（干预 / 打断 / 取消）

test('QueuedMessageRow 在主聊天对 bot 消息保持只读，在执行控制台开放打断与删除', async () => {
  const item = {
    id: '42',
    text: '[任务 #t1 追加要求]：\n\n先检查配置',
    mode: 'steer' as const,
    origin: 'bot' as const,
    from: boss.id,
  };
  const renderRow = (allowBotQueueActions: boolean, overItem: Record<string, unknown> = {}) =>
    renderUi(
      h(
        TooltipProvider,
        null,
        h(QueuedMessageRow, {
          item: { ...item, ...overItem },
          allBots: [boss, worker],
          allowBotQueueActions,
          onSteerQueue: async () => {},
          onInterruptQueue: async () => {},
          onCancelQueue: async () => {},
        }),
      ),
    );

  const dmRow = await renderRow(false);
  assert.match(dmRow, /干预中/, '主对话能看到状态徽标');
  assert.equal(dmRow.includes('>打断<'), false, '主对话的 bot 消息不允许打断');
  assert.equal(dmRow.includes('>取消<'), false, '主对话的 bot 消息不允许删除');

  const handoffSteerRow = await renderRow(true);
  assert.match(handoffSteerRow, /干预中/);
  assert.match(handoffSteerRow, />打断</);
  assert.match(handoffSteerRow, />取消</);
  assert.equal(handoffSteerRow.includes('>编辑<'), false, '未传入 onSaveEdit 时不留灰掉的编辑按钮');

  const handoffFollowUpRow = await renderRow(true, { mode: 'followUp' });
  assert.match(handoffFollowUpRow, /排队中/);
  assert.match(handoffFollowUpRow, />干预</);
  assert.match(handoffFollowUpRow, />打断</);
  assert.match(handoffFollowUpRow, />取消</);
});

test('BotHandoffDialog 对派单任务与分身会话都能渲染队列区块', async () => {
  const queued = [
    { id: '101', text: '测试排队的 steer 指令', mode: 'steer' as const, origin: 'bot' as const, from: boss.id },
  ];
  const baseTask = {
    id: 't-dialog-q',
    title: '队列检查',
    spec: 'spec',
    priority: 'normal' as const,
    status: 'running' as const,
    fromBotId: boss.id,
    fromConversationId: String(bossDm.id),
    toBotId: worker.id,
    conversationId: workerConvKey,
    taskConversationId: workerConvKey,
    runtimeTaskId: null,
    depth: 1,
    progress: '执行中',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  };

  for (const id of ['t-dialog-q', 'sa-dialog-q']) {
    const html = await renderUi(
      h(
        TooltipProvider,
        null,
        h(BotHandoffDialog, {
          open: true,
          onOpenChange: () => {},
          task: { ...baseTask, id },
          fromBot: boss,
          toBot: worker,
          allBots: [boss, worker],
          initialQueue: queued,
        }),
      ),
    );
    assert.match(html, /role="dialog"/);
    assert.match(html, /发送追加/);
    assert.match(html, /立即中止/);
    assert.match(html, /<textarea/);
    assert.match(html, /追加补充要求或纠偏指示/);
    assert.equal(html.includes('私有分身不可追加指示'), false);
  }
  const completedSubagentHtml = await renderUi(
    h(
      TooltipProvider,
      null,
      h(BotHandoffDialog, {
        open: true,
        onOpenChange: () => {},
        task: { ...baseTask, id: 'sa-dialog-done', status: 'completed' },
        fromBot: boss,
        toBot: worker,
        allBots: [boss, worker],
        initialQueue: [],
      }),
    ),
  );
  assert.match(completedSubagentHtml, /data-handoff-terminal-footer/);
  assert.match(completedSubagentHtml, /本轮已结束/);
  assert.match(completedSubagentHtml, /如需继续请在主对话让 BossBot 接着处理/);
  assert.equal(completedSubagentHtml.includes("<textarea"), false);

  const queuedSubagentHtml = await renderUi(
    h(
      TooltipProvider,
      null,
      h(BotHandoffDialog, {
        open: true,
        onOpenChange: () => {},
        task: { ...baseTask, id: 'sa-dialog-queued', status: 'queued' },
        fromBot: boss,
        toBot: worker,
        allBots: [boss, worker],
        initialQueue: [],
      }),
    ),
  );
  assert.match(queuedSubagentHtml, /立即中止/);
  assert.match(queuedSubagentHtml, /分身排队启动中，开始执行后即可追加指示…/);
  assert.match(queuedSubagentHtml, /<textarea[^>]*disabled/);

  const queuedTaskHtml = await renderUi(
    h(
      TooltipProvider,
      null,
      h(BotHandoffDialog, {
        open: true,
        onOpenChange: () => {},
        task: { ...baseTask, status: 'queued', taskConversationId: undefined },
        fromBot: boss,
        toBot: worker,
        allBots: [boss, worker],
        initialQueue: queued,
      }),
    ),
  );
  assert.equal(queuedTaskHtml.includes('h-8 animate-pulse'), false, '无独立任务会话（回退到 DM/父会话）时不渲染其队列');
});

// ---------------------------------------------------------------- 3. 任务会话实时队列接口与重开不丢

test('任务发送 steer 后，关闭重开可通过 live.queue 读回，且支持删除与重新发送', async () => {
  const taskId = `thq-${++taskSeq}`;
  platform.db.upsertTask({
    id: taskId,
    title: '重构任务',
    spec: '原目标',
    priority: 'normal',
    status: 'running',
    fromBotId: boss.id,
    fromConversationId: String(bossDm.id),
    toBotId: worker.id,
    conversationId: workerConvKey,
    taskConversationId: workerConvKey,
    runtimeTaskId: null,
    depth: 1,
    progress: '执行中',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  });
  await fakeRunning();

  // 1) 发一条 steer 追加指示
  const sendRes = await app.request(`/api/tasks/${taskId}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '补充条件：顺带看下日志', mode: 'steer' }),
  });
  assert.equal(sendRes.status, 200);

  // 2) 模拟弹窗关闭再重新打开：重新 GET /api/threads/:workerConvKey
  const reopenRes = await app.request(`/api/threads/${workerConvKey}?taskId=${taskId}`);
  assert.equal(reopenRes.status, 200);
  const reopenBody = (await reopenRes.json()) as {
    live: { queue: Array<{ id: string; text: string; mode: string; origin: string }> };
  };
  assert.equal(reopenBody.live.queue.length, 1, '关闭再打开仍能在 live.queue 里看见待生效的 steer');
  assert.equal(reopenBody.live.queue[0]!.mode, 'steer');
  assert.equal(reopenBody.live.queue[0]!.origin, 'user');
  assert.match(reopenBody.live.queue[0]!.text, /补充条件：顺带看下日志/);

  // 3) 删掉这条队列消息
  const subId = reopenBody.live.queue[0]!.id;
  const delRes = await app.request(`/api/threads/${workerConvKey}/queue/${subId}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.deepEqual(await delRes.json(), { ok: true });

  const afterDelRes = await app.request(`/api/threads/${workerConvKey}?taskId=${taskId}`);
  const afterDelBody = (await afterDelRes.json()) as { live: { queue: unknown[] } };
  assert.equal(afterDelBody.live.queue.length, 0, '删除后队列清空');

  // 4) 再次发送新指示：不该误报「上一版已经在上一轮里被执行过了」
  const secondRes = await app.request(`/api/tasks/${taskId}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '改为第二步执行', mode: 'steer' }),
  });
  assert.equal(secondRes.status, 200);
  const secondBody = (await secondRes.json()) as { ok: boolean; message: string };
  assert.equal(secondBody.ok, true);
  assert.equal(secondBody.message.includes('已经被执行过了'), false);

  // 5) 对仍在队列里的消息切换成打断，并验证路由返回成功
  const queueAfterSecond = ((await (await app.request(`/api/threads/${workerConvKey}?taskId=${taskId}`)).json()) as {
    live: { queue: Array<{ id: string }> };
  }).live.queue;
  assert.equal(queueAfterSecond.length, 1);
  const interruptRes = await app.request(`/api/threads/${workerConvKey}/queue/${queueAfterSecond[0]!.id}/interrupt`, {
    method: 'POST',
  });
  assert.equal(interruptRes.status, 200);
  assert.deepEqual(await interruptRes.json(), { ok: true });

  // 6) `interruptQueueItem` 执行期间 `isInterrupting` 置位，防止 `settleAssignmentRun` 在 abort 与重投之间误判空闲
  let busyInsideAbort = false;
  const fakeQueue = new ConversationQueue({
    harness: () =>
      ({
        conversation: async () => ({
          watch: async () => ({
            value: { docs: { 'pi.inbox': { items: [{ id: 88, mode: 'steer', content: 'hi' }] } } },
            stop: async () => {},
          }),
          abort: async () => {
            busyInsideAbort = fakeQueue.isInterrupting(workerConvKey);
          },
          submit: async () => ({ id: 89 }),
        }),
        inspect: async () => ({ submissions: [{ id: 88, requestId: 'change:x:1' }] }),
        submission: async () => ({
          status: async () => ({ type: 'input', status: 'unanswered', reason: 'aborted' }),
        }),
      }) as never,
    liveState: async () => ({ conversationId: workerConvKey, running: true, partial: '', queue: [] }) as never,
    releaseApprovals: () => {},
    queuedHandoffs: async () => [],
    markInterruptedHandoffs: async () => [],
  });
  const ok = await fakeQueue.interruptQueueItem(workerConvKey, '88');
  assert.equal(ok, true);
  assert.equal(busyInsideAbort, true, 'abort 窗口内必须报告会话忙，避免任务提前 settle');
  assert.equal(fakeQueue.isInterrupting(workerConvKey), false, '完成后清理占用计数');
});

test('分身控制台 POST /api/subagents/:id/message 参数校验、拒绝条件与 live.queue 操作', async () => {
  const missingRes = await app.request('/api/subagents/sa-missing/message', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '补充条件' }),
  });
  assert.equal(missingRes.status, 404);
  assert.deepEqual(await missingRes.json(), { error: '分身不存在' });

  const now = Date.now();
  const runId = `sa-hq-${++taskSeq}`;
  platform.db.upsertSubagent({
    id: runId,
    botId: worker.id,
    parentConversationId: String(bossDm.id),
    subagentConversationId: null,
    runtimeTaskId: null,
    continueOf: null,
    round: 1,
    title: '分身排队校验',
    spec: '原目标',
    status: 'queued',
    progress: '排队中',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });

  const emptyRes = await app.request(`/api/subagents/${runId}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '   ' }),
  });
  assert.equal(emptyRes.status, 400);
  assert.deepEqual(await emptyRes.json(), { error: 'text 不能为空' });

  const queuedRes = await app.request(`/api/subagents/${runId}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '先查配置' }),
  });
  assert.equal(queuedRes.status, 400);
  const queuedBody = (await queuedRes.json()) as { ok: boolean; error: string };
  assert.equal(queuedBody.ok, false);
  assert.match(queuedBody.error, /排队等待启动/);

  platform.db.upsertSubagent({
    ...platform.db.getSubagent(runId)!,
    status: 'running',
  });
  const noSessionRes = await app.request(`/api/subagents/${runId}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '先查配置' }),
  });
  assert.equal(noSessionRes.status, 400);
  const noSessionBody = (await noSessionRes.json()) as { ok: boolean; error: string };
  assert.equal(noSessionBody.ok, false);
  assert.match(noSessionBody.error, /会话还没建好/);

  platform.db.upsertSubagent({
    ...platform.db.getSubagent(runId)!,
    status: 'running',
    subagentConversationId: workerConvKey,
  });

  // 会话当前空闲时（例如刚结束前的竞态窗口），whenIdle: 'reject' 必须拒绝而不拉起孤儿回合。
  const idleRes = await app.request(`/api/subagents/${runId}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '空闲窗口测试' }),
  });
  assert.equal(idleRes.status, 400);
  const idleBody = (await idleRes.json()) as { ok: boolean; error: string };
  assert.equal(idleBody.ok, false);
  assert.match(idleBody.error, /未在执行或已结束/);

  await fakeRunning();

  const sendRes = await app.request(`/api/subagents/${runId}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '用户补充：顺带核对日志', mode: 'steer' }),
  });
  assert.equal(sendRes.status, 200);
  const sendBody = (await sendRes.json()) as { ok: boolean; runId: string; message: string };
  assert.equal(sendBody.ok, true);
  assert.equal(sendBody.runId, runId);
  assert.match(sendBody.message, new RegExp(`已向分身 #${runId} 追加指示`));
  assert.equal(sendBody.message.includes('已转到后台'), false);

  const reopenRes = await app.request(`/api/threads/${workerConvKey}?taskId=${runId}`);
  assert.equal(reopenRes.status, 200);
  const reopenBody = (await reopenRes.json()) as {
    live: { queue: Array<{ id: string; text: string; mode: string; origin: string }> };
  };
  assert.equal(reopenBody.live.queue.length, 1);
  assert.equal(reopenBody.live.queue[0]!.mode, 'steer');
  assert.equal(reopenBody.live.queue[0]!.origin, 'user');
  assert.match(reopenBody.live.queue[0]!.text, /用户补充：顺带核对日志/);

  const delRes = await app.request(`/api/threads/${workerConvKey}/queue/${reopenBody.live.queue[0]!.id}`, {
    method: 'DELETE',
  });
  assert.equal(delRes.status, 200);
  assert.deepEqual(await delRes.json(), { ok: true });

  const followRes = await app.request(`/api/subagents/${runId}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '改成排队模式', mode: 'followUp' }),
  });
  assert.equal(followRes.status, 200);
  const followQueue = ((await (await app.request(`/api/threads/${workerConvKey}?taskId=${runId}`)).json()) as {
    live: { queue: Array<{ id: string; mode: string }> };
  }).live.queue;
  assert.equal(followQueue.length, 1);
  assert.equal(followQueue[0]!.mode, 'followUp');

  const steerSwitchRes = await app.request(`/api/threads/${workerConvKey}/queue/${followQueue[0]!.id}/steer`, {
    method: 'POST',
  });
  assert.equal(steerSwitchRes.status, 200);
  assert.deepEqual(await steerSwitchRes.json(), { ok: true });
  const switchedQueue = ((await (await app.request(`/api/threads/${workerConvKey}?taskId=${runId}`)).json()) as {
    live: { queue: Array<{ id: string; mode: string }> };
  }).live.queue;
  assert.equal(switchedQueue[0]!.mode, 'steer');

  const interruptRes = await app.request(`/api/threads/${workerConvKey}/queue/${followQueue[0]!.id}/interrupt`, {
    method: 'POST',
  });
  assert.equal(interruptRes.status, 200);
  assert.deepEqual(await interruptRes.json(), { ok: true });

  platform.db.upsertSubagent({
    ...platform.db.getSubagent(runId)!,
    status: 'completed',
    completedAt: Date.now(),
  });
  const doneRes = await app.request(`/api/subagents/${runId}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '已结束后再发' }),
  });
  assert.equal(doneRes.status, 400);
  const doneBody = (await doneRes.json()) as { ok: boolean; error: string };
  assert.equal(doneBody.ok, false);
  assert.match(doneBody.error, /已结束/);
});

