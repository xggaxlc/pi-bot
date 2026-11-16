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


// ============================================================================
// app.work 真实路径测试（G4b-wire 后 spawn_subagent 实际走 app.work，非 app.subagent_run）
// ============================================================================

test('【app.work 真路径】用例 1：派发后（progress=「排队中」）进入 run 阶段 → work_items.progress === 「执行中」', async () => {
  const workTask = (platform as unknown as { workTask: { definition: { phases: Record<string, Function> } } }).workTask;
  const phases = workTask.definition.phases;

  const now = Date.now();
  platform.db.upsertSubagent({
    id: 'sa-work-run-queued',
    botId: 'test-bot',
    parentConversationId: '1',
    subagentConversationId: '42',
    runtimeTaskId: '8888',
    title: 'app.work 测试-queued',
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
      workId: 'sa-work-run-queued',
      kind: 'subagent',
      title: 'app.work 测试-queued',
      spec: 'spec',
      botId: 'test-bot',
      parentConversationId: '1',
      timeoutMin: 15,
    },
    state: {
      phase: 'run',
      checkpoint: {
        phase: 'run',
        sessionConversationId: '42',
        startedAt: now,
      },
    },
  };

  await phases.run(runTask as never, fakeRuntime(8888).runtime as never, ctx);

  const row = platform.db.getSubagent('sa-work-run-queued')!;
  assert.equal(row.status, 'running', '状态拉回到 running');
  assert.equal(row.progress, '执行中', '进入 run 阶段后 progress 不能还是「排队中」');
});

test('【app.work 真路径】用例 2：模拟服务重启后从 checkpoint 直接进 run（跳过 open）→ progress 校正为「执行中」', async () => {
  const workTask = (platform as unknown as { workTask: { definition: { phases: Record<string, Function> } } }).workTask;
  const phases = workTask.definition.phases;

  const now = Date.now();
  platform.db.upsertSubagent({
    id: 'sa-work-restart-running',
    botId: 'test-bot',
    parentConversationId: '1',
    subagentConversationId: '42',
    runtimeTaskId: '8888',
    title: 'app.work 重启测试-running',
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
      workId: 'sa-work-restart-running',
      kind: 'subagent',
      title: 'app.work 重启测试-running',
      spec: 'spec',
      botId: 'test-bot',
      parentConversationId: '1',
      timeoutMin: 15,
    },
    state: {
      phase: 'run',
      checkpoint: {
        phase: 'run',
        sessionConversationId: '42',
        startedAt: now,
      },
    },
  };

  await phases.run(runTask as never, fakeRuntime(8888).runtime as never, ctx);

  const row = platform.db.getSubagent('sa-work-restart-running')!;
  assert.equal(row.status, 'running');
  assert.equal(row.progress, '执行中', '恢复后 progress 从「排队中」校正为「执行中」');
});

test('【app.work 真路径】用例 3：progress 已经是更具体文案（如「第 2 轮」）时，run 阶段不覆盖它', async () => {
  const workTask = (platform as unknown as { workTask: { definition: { phases: Record<string, Function> } } }).workTask;
  const phases = workTask.definition.phases;

  const now = Date.now();
  platform.db.upsertSubagent({
    id: 'sa-work-custom-progress',
    botId: 'test-bot',
    parentConversationId: '1',
    subagentConversationId: '42',
    runtimeTaskId: '8888',
    title: 'app.work 自定义进度测试',
    spec: 'spec',
    status: 'running',
    progress: '第 2 轮',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });

  const runTask = {
    input: {
      workId: 'sa-work-custom-progress',
      kind: 'subagent',
      title: 'app.work 自定义进度测试',
      spec: 'spec',
      botId: 'test-bot',
      parentConversationId: '1',
      timeoutMin: 15,
    },
    state: {
      phase: 'run',
      checkpoint: {
        phase: 'run',
        sessionConversationId: '42',
        startedAt: now,
      },
    },
  };

  await phases.run(runTask as never, fakeRuntime(8888).runtime as never, ctx);

  const row = platform.db.getSubagent('sa-work-custom-progress')!;
  assert.equal(row.progress, '第 2 轮', '保留具体 progress 文案，不被覆盖为「执行中」');
});

test('【app.work 真路径】从 checkpoint 恢复到 drain 阶段：progress 从「排队中」校正为「执行中」', async () => {
  const workTask = (platform as unknown as { workTask: { definition: { phases: Record<string, Function> } } }).workTask;
  const phases = workTask.definition.phases;

  const now = Date.now();
  platform.db.upsertSubagent({
    id: 'sa-work-drain-progress',
    botId: 'test-bot',
    parentConversationId: '1',
    subagentConversationId: '42',
    runtimeTaskId: '8888',
    title: 'app.work drain测试',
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
      workId: 'sa-work-drain-progress',
      kind: 'subagent',
      title: 'app.work drain测试',
      spec: 'spec',
      botId: 'test-bot',
      parentConversationId: '1',
      timeoutMin: 15,
    },
    state: {
      phase: 'drain',
      checkpoint: {
        phase: 'drain',
        sessionConversationId: '42',
        startedAt: now,
      },
    },
  };

  await phases.drain(drainTask as never, fakeRuntime(8888).runtime as never, ctx);

  const row = platform.db.getSubagent('sa-work-drain-progress')!;
  assert.equal(row.status, 'running');
  assert.equal(row.progress, '执行中');
});

test('【app.work 真路径】已进入终态的分身行：恢复时不被改回 running 或「执行中」', async () => {
  const workTask = (platform as unknown as { workTask: { definition: { phases: Record<string, Function> } } }).workTask;
  const phases = workTask.definition.phases;

  const now = Date.now();
  platform.db.upsertSubagent({
    id: 'sa-work-cancelled',
    botId: 'test-bot',
    parentConversationId: '1',
    subagentConversationId: '42',
    runtimeTaskId: '8888',
    title: 'app.work 已取消测试',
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
      workId: 'sa-work-cancelled',
      kind: 'subagent',
      title: 'app.work 已取消测试',
      spec: 'spec',
      botId: 'test-bot',
      parentConversationId: '1',
      timeoutMin: 15,
    },
    state: {
      phase: 'run',
      checkpoint: {
        phase: 'run',
        sessionConversationId: '42',
        startedAt: now,
      },
    },
  };

  await phases.run(runTask as never, fakeRuntime(8888).runtime as never, ctx);

  const row = platform.db.getSubagent('sa-work-cancelled')!;
  assert.equal(row.status, 'cancelled');
  assert.equal(row.progress, '已取消');
});
