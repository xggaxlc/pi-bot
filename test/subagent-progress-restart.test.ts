import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-subagent-progress-restart-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { createSubagentTask } = await import('../src/runtime/subagent.js');

const ctx = BACKGROUND_CONTEXT;

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

function fakeRuntime(taskId = 8888) {
  const commits: unknown[] = [];
  return {
    commits,
    runtime: {
      taskId,
      now: () => Date.now(),
      signal: new AbortController().signal,
      commit: async (change: () => unknown) => {
        commits.push(await change());
      },
      sleepUntil: async (until: number, checkpoint: unknown) => {
        commits.push({ status: 'sleeping', until, checkpoint });
      },
      setTimer: () => () => undefined,
      conversation: async (_id: number) => ({
        submit: async () => ({
          wait: async () => ({ status: 'done' as const }),
          abort: async () => 'aborted' as const,
        }),
      }),
    },
  };
}

test('派发后重启，从 checkpoint 恢复到 run 阶段：queued +「排队中」校正为 running +「执行中」', async () => {
  const services = (platform as unknown as { services: never }).services;
  const definition = createSubagentTask(services).definition;
  const phases = definition.phases;

  const now = Date.now();
  platform.db.upsertSubagent({
    id: 'sa-restart-queued',
    botId: 'test-bot',
    parentConversationId: '1',
    subagentConversationId: '42',
    runtimeTaskId: '8888',
    title: '重启测试-queued',
    spec: 'spec',
    status: 'queued',
    progress: '排队中',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });

  const runTask = {
    input: {
      runId: 'sa-restart-queued',
      title: '重启测试-queued',
      spec: 'spec',
      botId: 'test-bot',
      parentConversationId: '1',
      timeoutMin: 15,
    },
    state: {
      phase: 'run',
      checkpoint: {
        phase: 'run',
        subagentConversationId: '42',
        startedAt: now,
      },
    },
  };

  await phases.run(runTask as never, fakeRuntime(8888).runtime as never, ctx);

  const row = platform.db.getSubagent('sa-restart-queued')!;
  assert.equal(row.status, 'running', '状态拉回到 running');
  assert.equal(row.progress, '执行中', '恢复后 progress 不能还是「排队中」');
});

test('派发后重启，从 checkpoint 恢复到 run 阶段：running +「排队中」校正为「执行中」', async () => {
  const services = (platform as unknown as { services: never }).services;
  const definition = createSubagentTask(services).definition;
  const phases = definition.phases;

  const now = Date.now();
  platform.db.upsertSubagent({
    id: 'sa-restart-running',
    botId: 'test-bot',
    parentConversationId: '1',
    subagentConversationId: '42',
    runtimeTaskId: '8888',
    title: '重启测试-running',
    spec: 'spec',
    status: 'running',
    progress: '排队中',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });

  const runTask = {
    input: {
      runId: 'sa-restart-running',
      title: '重启测试-running',
      spec: 'spec',
      botId: 'test-bot',
      parentConversationId: '1',
      timeoutMin: 15,
    },
    state: {
      phase: 'run',
      checkpoint: {
        phase: 'run',
        subagentConversationId: '42',
        startedAt: now,
      },
    },
  };

  await phases.run(runTask as never, fakeRuntime(8888).runtime as never, ctx);

  const row = platform.db.getSubagent('sa-restart-running')!;
  assert.equal(row.status, 'running');
  assert.equal(row.progress, '执行中', '恢复后 progress 从「排队中」校正为「执行中」');
});

test('从 checkpoint 恢复到 drain 阶段：progress 从「排队中」校正为「执行中」', async () => {
  const services = (platform as unknown as { services: never }).services;
  const definition = createSubagentTask(services).definition;
  const phases = definition.phases;

  const now = Date.now();
  platform.db.upsertSubagent({
    id: 'sa-restart-drain',
    botId: 'test-bot',
    parentConversationId: '1',
    subagentConversationId: '42',
    runtimeTaskId: '8888',
    title: '重启测试-drain',
    spec: 'spec',
    status: 'running',
    progress: '排队中',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });

  const drainTask = {
    input: {
      runId: 'sa-restart-drain',
      title: '重启测试-drain',
      spec: 'spec',
      botId: 'test-bot',
      parentConversationId: '1',
      timeoutMin: 15,
    },
    state: {
      phase: 'drain',
      checkpoint: {
        phase: 'drain',
        subagentConversationId: '42',
        startedAt: now,
      },
    },
  };

  await phases.drain(drainTask as never, fakeRuntime(8888).runtime as never, ctx);

  const row = platform.db.getSubagent('sa-restart-drain')!;
  assert.equal(row.status, 'running');
  assert.equal(row.progress, '执行中');
});

test('已有具体 progress（如自定义文案或轮次）：恢复时不被粗暴覆盖为「执行中」', async () => {
  const services = (platform as unknown as { services: never }).services;
  const definition = createSubagentTask(services).definition;
  const phases = definition.phases;

  const now = Date.now();
  platform.db.upsertSubagent({
    id: 'sa-restart-custom',
    botId: 'test-bot',
    parentConversationId: '1',
    subagentConversationId: '42',
    runtimeTaskId: '8888',
    title: '重启测试-custom',
    spec: 'spec',
    status: 'running',
    progress: '正在分析日志',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });

  const runTask = {
    input: {
      runId: 'sa-restart-custom',
      title: '重启测试-custom',
      spec: 'spec',
      botId: 'test-bot',
      parentConversationId: '1',
      timeoutMin: 15,
    },
    state: {
      phase: 'run',
      checkpoint: {
        phase: 'run',
        subagentConversationId: '42',
        startedAt: now,
      },
    },
  };

  await phases.run(runTask as never, fakeRuntime(8888).runtime as never, ctx);

  const row = platform.db.getSubagent('sa-restart-custom')!;
  assert.equal(row.progress, '正在分析日志', '保留具体 progress 文案，不被覆盖为「执行中」');
});

test('continuation 续用轮 open：把状态拉回 running 且 progress 设置为「执行中」', async () => {
  const services = (platform as unknown as { services: never }).services;
  const definition = createSubagentTask(services).definition;
  const phases = definition.phases;

  const now = Date.now();
  platform.db.upsertSubagent({
    id: 'sa-reused-open',
    botId: 'test-bot',
    parentConversationId: '1',
    subagentConversationId: null,
    runtimeTaskId: null,
    title: '续用轮-open',
    spec: 'spec',
    status: 'queued',
    progress: '排队中',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });

  // services.conversationById('conv-reused') 必须存在
  const origConversationById = services.conversationById.bind(services);
  (services as { conversationById: unknown }).conversationById = async (id: string) => {
    if (id === 'conv-reused') return { id: 'conv-reused' };
    return origConversationById(id);
  };

  try {
    const openTask = {
      input: {
        runId: 'sa-reused-open',
        title: '续用轮-open',
        spec: 'spec',
        botId: 'test-bot',
        parentConversationId: '1',
        timeoutMin: 15,
        reusedConversationId: 'conv-reused',
      },
      state: { phase: 'open' },
    };

    await phases.open(openTask as never, fakeRuntime(9999).runtime as never, ctx);

    const row = platform.db.getSubagent('sa-reused-open')!;
    assert.equal(row.status, 'running', 'reused 轮拉回 running');
    assert.equal(row.progress, '执行中', 'reused 轮 progress 变为执行中');
    assert.equal(row.subagentConversationId, 'conv-reused');
    assert.equal(row.runtimeTaskId, '9999');
  } finally {
    (services as { conversationById: unknown }).conversationById = origConversationById;
  }
});

test('已进入终态（如 cancelled）的分身行：恢复时不被改回 running 或「执行中」', async () => {
  const services = (platform as unknown as { services: never }).services;
  const definition = createSubagentTask(services).definition;
  const phases = definition.phases;

  const now = Date.now();
  platform.db.upsertSubagent({
    id: 'sa-restart-cancelled',
    botId: 'test-bot',
    parentConversationId: '1',
    subagentConversationId: '42',
    runtimeTaskId: '8888',
    title: '重启测试-cancelled',
    spec: 'spec',
    status: 'cancelled',
    progress: '已取消',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });

  const runTask = {
    input: {
      runId: 'sa-restart-cancelled',
      title: '重启测试-cancelled',
      spec: 'spec',
      botId: 'test-bot',
      parentConversationId: '1',
      timeoutMin: 15,
    },
    state: {
      phase: 'run',
      checkpoint: {
        phase: 'run',
        subagentConversationId: '42',
        startedAt: now,
      },
    },
  };

  await phases.run(runTask as never, fakeRuntime(8888).runtime as never, ctx);

  const row = platform.db.getSubagent('sa-restart-cancelled')!;
  assert.equal(row.status, 'cancelled', '保持 cancelled 状态');
  assert.equal(row.progress, '已取消', '保持已取消文案');
});
