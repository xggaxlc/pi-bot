import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-dispatch-card-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { closeAllAcpClients } = await import('../src/runtime/acp-manager.js');
const { AcpPlatformBridge } = await import('../src/runtime/acp-platform-bridge/bridge.js');
const { importWeb } = await import('./helpers/web.js');

const { buildWorkCardLayout } = await importWeb<{
  buildWorkCardLayout: (entries: any[], tasks?: any[]) => any;
}>('lib/workCard');

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

await platform.ready;

after(async () => {
  await closeAllAcpClients();
  await platform.stop();
  fs.rmSync(testDir, { recursive: true, force: true });
});

async function apiJson(
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const res = await app.request(urlPath, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function waitForThread(
  cid: string,
  predicate: (data: any) => boolean,
  timeoutMs = 20_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let lastData: any;
  while (Date.now() < deadline) {
    const res = await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`);
    lastData = res.data;
    if (predicate(lastData)) return lastData;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`waitForThread timed out for ${cid}; entries=${JSON.stringify(lastData?.entries?.slice(-4))}`);
}

async function setupFakeAgent(id: string): Promise<void> {
  const putRes = await apiJson('PUT', `/api/acp/${encodeURIComponent(id)}`, {
    name: `Agent ${id}`,
    description: 'Fake ACP Agent',
    command: process.execPath,
    args: [fixturePath],
    cwd: workspaceDir,
  });
  assert.equal(putRes.status, 200);
}

async function createAcpBot(name: string, agentId: string): Promise<any> {
  const res = await apiJson('POST', '/api/bots', { name, acpAgentId: agentId });
  assert.equal(res.status, 200);
  return res.data;
}

test('ACP assign_task：桥接结果带结构化 taskId，并入工作卡只画一张卡', async () => {
  await setupFakeAgent('fake-dispatch-one');
  const delegator = await createAcpBot('ACP 派单方', 'fake-dispatch-one');
  const worker = await createAcpBot('ACP 执行方', 'fake-dispatch-one');
  const args = JSON.stringify({ to: worker.id, title: 'ACP 单派单', spec: '输出 SINGLE_DISPATCH_OK' });
  const sent = await apiJson('POST', `/api/bots/${encodeURIComponent(delegator.id)}/messages`, {
    text: `CALL_MCP:assign_task:${args}`,
  });
  assert.equal(sent.status, 200);
  const cid = sent.data.conversationId as string;

  const thread = await waitForThread(
    cid,
    (data) =>
      Array.isArray(data?.entries) &&
      data.entries.filter((e: any) => e.role === 'tool' && e.toolName === 'assign_task').length === 1 &&
      data.entries.some((e: any) => e.role === 'assistant' && e.text.includes('MCP_RESULT[assign_task]')) &&
      !data.live?.running,
  );

  const tools = thread.entries.filter((e: any) => e.role === 'tool' && e.toolName === 'assign_task');
  assert.equal(tools.length, 1);
  const taskId = tools[0].taskId;
  assert.equal(typeof taskId, 'string');
  assert.ok(taskId, 'ACP 的 assign_task 记录必须带结构化 taskId');
  assert.equal(tools[0].isDispatch, true);
  assert.notEqual(tools[0].failed, true);
  assert.ok(platform.db.getTask(taskId), 'taskId 对应真实任务');

  const taskCard = thread.entries.find((e: any) => e.role === 'task-card' && e.taskId === taskId);
  assert.ok(taskCard, 'app.task-card 与工具记录共享 taskId');
  const layout = buildWorkCardLayout(thread.entries, []);
  assert.equal(layout.cards.length, 1);
  assert.equal(layout.cards[0].taskId, taskId);
  assert.ok(layout.cards[0].stages.some((stage: any) => stage.kind === 'dispatch'));
  assert.equal(layout.hidden.has(thread.entries.indexOf(tools[0])), true, '派单工具行折进唯一工作卡');
});

test('ACP 同一轮并行派两个任务：两张卡，taskId 不串', async () => {
  await setupFakeAgent('fake-dispatch-parallel');
  const delegator = await createAcpBot('ACP 并行派单方', 'fake-dispatch-parallel');
  const workerA = await createAcpBot('ACP 并行执行 A', 'fake-dispatch-parallel');
  const workerB = await createAcpBot('ACP 并行执行 B', 'fake-dispatch-parallel');
  const argsA = JSON.stringify({ to: workerA.id, title: '并行派单 A', spec: '输出 PARALLEL_A' });
  const argsB = JSON.stringify({ to: workerB.id, title: '并行派单 B', spec: '输出 PARALLEL_B' });
  const sent = await apiJson('POST', `/api/bots/${encodeURIComponent(delegator.id)}/messages`, {
    text: `CALL_MCP_PARALLEL:assign_task:${argsA}\nCALL_MCP_PARALLEL:assign_task:${argsB}`,
  });
  assert.equal(sent.status, 200);
  const cid = sent.data.conversationId as string;

  const thread = await waitForThread(
    cid,
    (data) =>
      Array.isArray(data?.entries) &&
      data.entries.filter((e: any) => e.role === 'tool' && e.toolName === 'assign_task').length === 2 &&
      data.entries.some(
        (e: any) =>
          e.role === 'assistant' &&
          e.text.split('MCP_RESULT[assign_task]').length - 1 >= 2,
      ) &&
      !data.live?.running,
  );

  const tools = thread.entries.filter((e: any) => e.role === 'tool' && e.toolName === 'assign_task');
  assert.equal(tools.length, 2);
  const taskIds = tools.map((e: any) => e.taskId);
  assert.ok(taskIds.every((id: unknown) => typeof id === 'string' && id.length > 0));
  assert.equal(new Set(taskIds).size, 2, '并行派单必须得到两个不同的 taskId');

  for (const tool of tools) {
    const task = platform.db.getTask(tool.taskId);
    assert.ok(task, `工具记录的 taskId 对应真实任务：${tool.taskId}`);
    assert.equal(tool.toolArgs?.to, task.toBotId, '工具入参的接收方与 taskId 对应任务一致');
    assert.ok(tool.text.includes(task.title), '工具输出与 taskId 对应任务一致');
  }
  const tasksByWorker = new Map(
    tools.map((tool: any) => [platform.db.getTask(tool.taskId).toBotId, platform.db.getTask(tool.taskId).title]),
  );
  assert.equal(tasksByWorker.get(workerA.id), '并行派单 A');
  assert.equal(tasksByWorker.get(workerB.id), '并行派单 B');

  const layout = buildWorkCardLayout(thread.entries, []);
  assert.deepEqual(
    layout.cards.map((card: any) => card.taskId).sort(),
    [...taskIds].sort(),
    '两张工作卡的编号与两个派单记录一一对应',
  );
  for (const tool of tools) {
    assert.equal(layout.hidden.has(thread.entries.indexOf(tool)), true);
    assert.ok(layout.byTaskId.get(tool.taskId)?.stages.some((stage: any) => stage.kind === 'dispatch'));
  }
});

test('ACP 派单失败：工具记录保持 failed 且不伪造 taskId', async () => {
  await setupFakeAgent('fake-dispatch-fail');
  const delegator = await createAcpBot('ACP 失败派单方', 'fake-dispatch-fail');
  const args = JSON.stringify({ to: 'bot-missing-xyz', title: '失败派单', spec: 'x' });
  const sent = await apiJson('POST', `/api/bots/${encodeURIComponent(delegator.id)}/messages`, {
    text: `CALL_MCP:assign_task:${args}`,
  });
  assert.equal(sent.status, 200);
  const cid = sent.data.conversationId as string;

  const thread = await waitForThread(
    cid,
    (data) =>
      Array.isArray(data?.entries) &&
      data.entries.some((e: any) => e.role === 'tool' && e.toolName === 'assign_task' && e.failed === true) &&
      data.entries.some((e: any) => e.role === 'assistant' && e.text.includes('MCP_RESULT[assign_task]')) &&
      !data.live?.running,
  );

  const failed = thread.entries.find((e: any) => e.role === 'tool' && e.toolName === 'assign_task');
  assert.equal(failed.failed, true);
  assert.equal(failed.isDispatch, true);
  assert.equal(failed.taskId, undefined);
});

test('原生 Bot 的 assign_task 工具结果仍从 details.taskId 带出任务编号', async () => {
  const bot = platform.store.createBot({ name: '原生派单方' });
  const dm = await platform.ensureDmThread(bot.id);
  const record = await platform.harnessInstance.commit(
    async (tx) =>
      tx.appendEntry(dm.id, {
        kind: 'pi.tool-result',
        model: [
          {
            role: 'toolResult',
            toolCallId: 'call-native-1',
            toolName: 'assign_task',
            content: [{ type: 'text', text: '[任务 #t-native 已派给 dev] 等待接单' }],
            details: { taskId: 't-native', to: 'dev', title: '原生派单' },
            isError: false,
            timestamp: Date.now(),
          },
        ],
      } as never),
    BACKGROUND_CONTEXT,
  );
  const entries = await platform.transcript(String(dm.id), 500);
  const entry = entries.find((candidate: any) => candidate.id === String(record.id));
  assert.ok(entry, 'native tool-result 在 transcript 中');
  assert.equal(entry.role, 'tool');
  assert.equal(entry.toolName, 'assign_task');
  assert.equal(entry.taskId, 't-native');
  assert.equal(entry.isDispatch, true);
  assert.equal(entry.failed, false);
});

test('派单结果对不上或有歧义时不猜 taskId', () => {
  const bridge = new AcpPlatformBridge(() => undefined) as any;
  const args = { to: 'dev', title: '同名任务', spec: 'x' };
  bridge.recordDispatchOutcome('c1', args, 't-1', '任务 #t-1 已派出');
  bridge.recordDispatchOutcome('c1', args, 't-2', '任务 #t-2 已派出');

  assert.equal(bridge.consumeDispatchTaskId('c1', 'assign_task', '改写过的输出'), undefined);
  assert.equal(bridge.consumeDispatchTaskId('c1', 'assign_task', '改写过的输出', args), undefined, '入参相同的两条分不清');
  assert.equal(bridge.consumeDispatchTaskId('c1', 'assign_task', '', { ...args, to: 'other' }), undefined);
  assert.equal(bridge.consumeDispatchTaskId('c2', 'assign_task', '任务 #t-1 已派出', args), undefined, '不跨会话');

  assert.equal(bridge.consumeDispatchTaskId('c1', 'assign_task', '任务 #t-2 已派出', args), 't-2', '输出精确匹配优先');
  assert.equal(bridge.consumeDispatchTaskId('c1', 'assign_task', '', args), 't-1', '只剩一条时可按入参匹配');
  assert.equal(bridge.consumeDispatchTaskId('c1', 'assign_task', '任务 #t-1 已派出', args), undefined, '每条只用一次');
});
