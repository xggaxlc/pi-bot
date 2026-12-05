import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { AgentDoc, AssistantEntry } from '@earendil-works/pi-durable';
// 模型目录来自仓库夹具，不依赖本机 ~/.pi/agent/models.json
import './helpers/hermetic-models.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-task-runtime-meta-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { patchWorkRuntimeMeta, upsertAssignment } = await import('../src/runtime/work-items-mutate.js');
const { readAssignment } = await import('../src/runtime/work-items-read.js');
type WorkTask = import('../src/runtime/work-task.js').WorkTask;

const ctx = BACKGROUND_CONTEXT;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const waitForCondition = async (label: string, check: () => Promise<boolean> | boolean): Promise<void> => {
  for (let i = 0; i < 80; i += 1) {
    if (await check()) return;
    await sleep(50);
  }
  throw new Error(`等待超时：${label}`);
};

const cancelTaskAndWait = async (taskId: string, fromBotId: string) => {
  await platform.work.cancelTask({ taskId, fromBotId, reason: '测试结束清理' });
  await waitForCondition(`task ${taskId} settled`, () => {
    const status = platform.db.getTask(taskId)?.status;
    return status !== undefined && status !== 'queued' && status !== 'running';
  });
  return platform.db.getTask(taskId)!;
};

const cancelSubagentAndWait = async (runId: string, fromBotId: string) => {
  await platform.work.cancelSubagent({ runId, fromBotId, reason: '测试结束清理' });
  await waitForCondition(`subagent ${runId} settled`, () => {
    const status = platform.db.getSubagent(runId)?.status;
    return status !== undefined && status !== 'queued' && status !== 'running';
  });
  return platform.db.getSubagent(runId)!;
};

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const reasonerModel = { provider: 'pi-test', modelId: 'test-reasoning' };
const plainModel = { provider: 'pi-test', modelId: 'test-plain' };
const catalogModel = { provider: 'pi-test', modelId: 'test-catalog-levels' };

const boss = platform.store.createBot({
  name: 'MetaBoss',
  model: catalogModel,
  thinkingLevel: 'medium',
});
const plainWorker = platform.store.createBot({
  name: 'MetaPlainWorker',
  model: plainModel,
  thinkingLevel: 'high', // test-plain only supports 'off' -> must clamp to 'off'
});
const reasonWorker = platform.store.createBot({
  name: 'MetaReasonWorker',
  model: reasonerModel,
  thinkingLevel: 'high',
});

const bossDm = String((await platform.ensureDmThread(boss.id)).id);

test('assignTask 持久化目标 Bot 的模型、钳位后思考等级与 contextWindow，且可从 GET /api/tasks 读取', async () => {
  const dispatchedPlain = await platform.assignTask({
    fromConversationId: bossDm,
    toBotId: plainWorker.id,
    title: '验证钳位与窗口写入',
    spec: '检查初始 metadata 落库',
    fromTool: true,
  });
  assert.equal(dispatchedPlain.ok, true, dispatchedPlain.message);
  const plainTaskId = dispatchedPlain.task!.id;

  const plainRow = platform.db.getTask(plainTaskId)!;
  assert.deepEqual(plainRow.model, plainModel);
  assert.equal(plainRow.thinkingLevel, 'off', '不支持推理的模型思考等级必须钳位为 off');
  assert.equal(plainRow.contextWindow, 8000);

  const listMatch = platform.db.listTasks({ botId: plainWorker.id }).find((t) => t.id === plainTaskId);
  assert.ok(listMatch);
  assert.deepEqual(listMatch!.model, plainModel);
  assert.equal(listMatch!.thinkingLevel, 'off');
  assert.equal(listMatch!.contextWindow, 8000);

  const res = await app.request(`/api/tasks/${encodeURIComponent(plainTaskId)}`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { model?: unknown; thinkingLevel?: unknown; contextWindow?: unknown };
  assert.deepEqual(body.model, plainModel);
  assert.equal(body.thinkingLevel, 'off');
  assert.equal(body.contextWindow, 8000);

  await cancelTaskAndWait(plainTaskId, boss.id);

  const dispatchedReason = await platform.assignTask({
    fromConversationId: bossDm,
    toBotId: reasonWorker.id,
    title: '验证推理模型元数据',
    spec: '检查 high 等级与 32k 窗口',
    fromTool: true,
  });
  assert.equal(dispatchedReason.ok, true, dispatchedReason.message);
  const reasonId = dispatchedReason.task!.id;
  const reasonRow = platform.db.getTask(reasonId)!;
  assert.deepEqual(reasonRow.model, reasonerModel);
  assert.equal(reasonRow.thinkingLevel, 'high');
  assert.equal(reasonRow.contextWindow, 32000);

  await cancelTaskAndWait(reasonId, boss.id);
});

test('patchWorkRuntimeMeta 原子保留 meta 内其余键并单调推进 updated_at', () => {
  const workId = 't_meta_patch_001';
  const baseAt = 2_000_000_000_000;
  upsertAssignment(platform.db.db, {
    id: workId,
    title: '保留账本字段',
    spec: 'spec',
    priority: 'normal',
    status: 'running',
    fromBotId: boss.id,
    fromConversationId: bossDm,
    toBotId: reasonWorker.id,
    conversationId: null,
    taskConversationId: 'conv-fake-1',
    runtimeTaskId: '9000',
    depth: 1,
    progress: '执行中',
    result: '',
    error: '',
    model: reasonerModel,
    thinkingLevel: 'high',
    contextWindow: 32000,
    createdAt: baseAt,
    updatedAt: baseAt,
    completedAt: null,
  });

  // 模拟账本与通知字段已存在同一 JSON meta 中
  platform.db.db
    .prepare(`UPDATE work_items SET meta = json_set(meta, '$.receipt', 'required', '$.notify', json('true')) WHERE id = ?`)
    .run(workId);

  // 用更旧的 now 写入：updated_at 不能倒退（SSE 乱序守卫依赖单调推进）
  const olderOk = patchWorkRuntimeMeta(
    platform.db.db,
    workId,
    { contextTokens: 4321, thinkingLevel: 'low' },
    baseAt - 5000,
  );
  assert.equal(olderOk, true);

  const afterOlder = platform.db.db.prepare('SELECT updated_at, meta FROM work_items WHERE id = ?').get(workId) as {
    updated_at: number;
    meta: string;
  };
  assert.equal(afterOlder.updated_at, baseAt);
  const parsedAfterOlder = JSON.parse(afterOlder.meta) as Record<string, unknown>;
  assert.equal(parsedAfterOlder.receipt, 'required');
  assert.equal(parsedAfterOlder.notify, true);

  const rowAfterOlder = platform.db.getTask(workId)!;
  assert.equal(rowAfterOlder.contextTokens, 4321);
  assert.equal(rowAfterOlder.thinkingLevel, 'low');
  assert.deepEqual(rowAfterOlder.model, reasonerModel);
  assert.equal(rowAfterOlder.contextWindow, 32000);

  // 用更新的 now 切换模型并更新 contextWindow：updated_at 向前推进且其余字段仍在
  const newerAt = baseAt + 1234;
  const newerOk = patchWorkRuntimeMeta(
    platform.db.db,
    workId,
    { model: catalogModel, contextWindow: 16000 },
    newerAt,
  );
  assert.equal(newerOk, true);
  const rawNewer = platform.db.db.prepare('SELECT updated_at, meta FROM work_items WHERE id = ?').get(workId) as {
    updated_at: number;
    meta: string;
  };
  assert.equal(rawNewer.updated_at, newerAt);
  const parsedNewer = JSON.parse(rawNewer.meta) as Record<string, unknown>;
  assert.equal(parsedNewer.receipt, 'required');
  assert.equal(parsedNewer.notify, true);

  const readBack = readAssignment(
    platform.db.db.prepare('SELECT *, 1 AS derived_depth FROM work_items WHERE id = ?').get(workId) as never,
  );
  assert.deepEqual(readBack.model, catalogModel);
  assert.equal(readBack.contextWindow, 16000);
  assert.equal(readBack.contextTokens, 4321);
});

test('spawnSubagent 写入 contextWindow 到台账与 API', async () => {
  const spawned = await platform.work.spawnSubagent({
    conversationId: bossDm,
    spec: '验证分身 contextWindow 落库',
    title: '分身窗口测试',
    model: 'pi-test/test-reasoning',
    thinkingLevel: 'low',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const runId = spawned.runId!;

  const row = platform.db.getSubagent(runId)!;
  assert.deepEqual(row.model, reasonerModel);
  assert.equal(row.thinkingLevel, 'low');
  assert.equal(row.contextWindow, 32000);

  const res = await app.request(`/api/subagents/${encodeURIComponent(runId)}`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { contextWindow?: unknown; model?: unknown; thinkingLevel?: unknown };
  assert.equal(body.contextWindow, 32000);
  assert.deepEqual(body.model, reasonerModel);
  assert.equal(body.thinkingLevel, 'low');

  await cancelSubagentAndWait(runId, boss.id);
});

test('实时提交观察与终态同步：更新工单/分身 contextTokens、模型切换并广播 SSE 事件', async () => {
  // 1) 真实派发一条任务以拿到合法 harness 任务会话，取消 provider 请求后测试实时 commit observer 与 SSE 广播
  const dispatched = await platform.assignTask({
    fromConversationId: bossDm,
    toBotId: reasonWorker.id,
    title: '实时元信息同步',
    spec: '等待会话建好后测 commit observer',
    fromTool: true,
  });
  assert.equal(dispatched.ok, true, dispatched.message);
  const taskId = dispatched.task!.id;

  await waitForCondition(`task ${taskId} opens session`, () => Boolean(platform.db.getTask(taskId)?.taskConversationId));
  const convId = platform.db.getTask(taskId)!.taskConversationId!;
  await cancelTaskAndWait(taskId, boss.id);

  const publishedTasks: Array<Record<string, unknown>> = [];
  const off = platform.events.subscribe((event) => {
    if (event.type === 'task') {
      const data = event.data as Record<string, unknown>;
      if (data?.id === taskId) publishedTasks.push(data);
    }
  });

  try {
    const cid = conversationIdOf(convId);
    await platform.harnessInstance.commit(async (tx) => {
      const agent = await tx.doc(AgentDoc, cid);
      agent.model = catalogModel;
      agent.thinkingLevel = 'medium';
      await tx.appendEntry(AssistantEntry, cid, {
        model: [
          {
            role: 'assistant',
            content: [{ type: 'text', text: '分析完成' }],
            api: 'openai-completions',
            provider: 'pi-test',
            model: 'test-catalog-levels',
            usage: {
              input: 2400,
              output: 120,
              cacheRead: 600,
              cacheWrite: 0,
              totalTokens: 3120,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'stop',
            timestamp: Date.now(),
          },
        ],
      });
    }, ctx);

    await waitForCondition('task runtime meta synced via commit observer', () => {
      const row = platform.db.getTask(taskId);
      return (
        row?.contextTokens === 3000 &&
        row?.model?.modelId === 'test-catalog-levels' &&
        row?.thinkingLevel === 'medium' &&
        row?.contextWindow === 16000
      );
    });

    const synced = platform.db.getTask(taskId)!;
    assert.equal(synced.contextTokens, 3000, 'promptTokens = input(2400) + cacheRead(600) + cacheWrite(0)');
    assert.deepEqual(synced.model, catalogModel);
    assert.equal(synced.thinkingLevel, 'medium');
    assert.equal(synced.contextWindow, 16000);
    assert.ok(
      publishedTasks.some((t) => t.contextTokens === 3000 && t.thinkingLevel === 'medium'),
      'commit observer 应向事件总线广播带更新后元数据的 task 事件',
    );
  } finally {
    off();
  }

  // 2) 分身终态交付兜底同步：开一条真实分身拿到合法会话后中止，写入 AssistantEntry 并清空 meta 后跑 report 相位
  const spawned = await platform.work.spawnSubagent({
    conversationId: bossDm,
    spec: '终态同步测试',
    title: '终态同步分身',
    model: 'pi-test/test-reasoning',
    thinkingLevel: 'low',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const runId = spawned.runId!;

  await waitForCondition(`subagent ${runId} opens session`, () => Boolean(platform.db.getSubagent(runId)?.subagentConversationId));
  const saConvId = platform.db.getSubagent(runId)!.subagentConversationId!;
  await cancelSubagentAndWait(runId, boss.id);

  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(AssistantEntry, conversationIdOf(saConvId), {
      model: [
        {
          role: 'assistant',
          content: [{ type: 'text', text: '分身结果' }],
          api: 'openai-completions',
          provider: 'pi-test',
          model: 'test-reasoning',
          usage: {
            input: 4100,
            output: 80,
            cacheRead: 400,
            cacheWrite: 0,
            totalTokens: 4580,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop',
          timestamp: Date.now(),
        },
      ],
    });
  }, ctx);

  // 将该行状态重置为 running 且清空 meta，验证 report 相位终态兜底同步能力
  platform.db.db
    .prepare(`UPDATE work_items SET status = 'running', completed_at = NULL, meta = '{}' WHERE id = ?`)
    .run(runId);

  const publishedSubagents: Array<Record<string, unknown>> = [];
  const offSub = platform.events.subscribe((event) => {
    if (event.type === 'subagent') {
      const data = event.data as Record<string, unknown>;
      if (data?.id === runId) publishedSubagents.push(data);
    }
  });

  try {
    const workTask = (platform as unknown as { workTask: WorkTask }).workTask;
    await workTask.definition.phases.report(
      {
        input: {
          workId: runId,
          kind: 'subagent',
          botId: boss.id,
          parentConversationId: bossDm,
          title: '终态同步分身',
          timeoutMin: 10,
        },
        state: {
          phase: 'report',
          checkpoint: {
            phase: 'report',
            workerConversationId: saConvId,
            status: 'completed',
            result: '分身结果',
            error: '',
          },
        },
      } as never,
      {
        taskId: Number(platform.db.getSubagent(runId)!.runtimeTaskId ?? 1),
        now: () => Date.now(),
        signal: new AbortController().signal,
        commit: async () => undefined,
        sleepUntil: async () => undefined,
        setTimer: () => () => undefined,
        conversation: async () => undefined,
      } as never,
      ctx,
    );

    const terminalSub = platform.db.getSubagent(runId)!;
    assert.equal(terminalSub.status, 'completed');
    assert.equal(terminalSub.contextTokens, 4500);
    assert.deepEqual(terminalSub.model, reasonerModel);
    assert.equal(terminalSub.thinkingLevel, 'low');
    assert.equal(terminalSub.contextWindow, 32000);
    assert.equal(
      publishedSubagents.filter((s) => s.contextTokens === 4500 && s.status === 'completed').length,
      1,
      '终态同步 + noteWorkProgress 合并为单次 SSE 广播，携带完整元信息',
    );
  } finally {
    offSub();
  }
});
