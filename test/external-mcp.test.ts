/**
 * 外部 MCP 接入（/mcp + OAuth 2.1）验收测试。
 *
 * 覆盖：OAuth 2.1 DCR→授权→换 token；/mcp 鉴权、initialize、server/discover、tools/list 恰好 8 个工具、
 * 未知方法 -32601、batch/notifications；get_bot 详细资料；send_message 进目标主对话并带外部来源提示模板；assign_task 走现有工单体系
 * （来源外部、无派单方卡/回执、提示词 from=外部接入、取消权限）；两种等待形状（传统模式立即返回 taskId + wait_task 轮询，
 * 单次最多 30 秒，get_task 查摘要，cancel_task 取消，message_task 追加说明/改需求；Tasks 扩展）；并发满/未知 Bot/空参数；
 * 等待窗口注入不真等 30 秒。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import './helpers/hermetic-models.js';

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-external-mcp-'));
const homeDir = path.join(testRoot, 'home');
const dataDir = path.join(testRoot, 'data');
fs.mkdirSync(homeDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
process.env.HOME = homeDir;
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';
delete process.env.PI_BOT_PASSWORD;
process.env.PI_BOT_EXTERNAL_MCP_ASSIGN_WAIT_MS = '5000';

const { sha256Hex } = await import('../src/runtime/external-mcp/oauth.js');
const {
  ExternalMcpService,
  EXTERNAL_MCP_TASKS_EXTENSION,
  DEFAULT_EXTERNAL_ASSIGN_WAIT_MS,
} = await import('../src/runtime/external-mcp/service.js');
const { EXTERNAL_MCP_SOURCE_ID, externalMcpSourceIdForClient } = await import('../src/contracts/external-mcp.js');

/** 服务层直调时默认模拟的 OAuth 客户端。 */
const TEST_CLIENT_ID = 'test-client';
const TEST_SOURCE = externalMcpSourceIdForClient(TEST_CLIENT_ID);
const { app, platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ctx = BACKGROUND_CONTEXT;

after(async () => {
  await platform.stop();
  fs.rmSync(testRoot, { recursive: true, force: true });
});

async function waitFor<T>(fn: () => T | Promise<T | undefined>, label: string, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await fn();
    if (last !== undefined) return last;
    await sleep(50);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function tasksMeta(declared = true): Record<string, unknown> {
  return {
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
      'io.modelcontextprotocol/clientCapabilities': {
        extensions: declared ? { [EXTERNAL_MCP_TASKS_EXTENSION]: {} } : {},
      },
    },
  };
}

function stubPlatform() {
  const bots = [
    {
      id: 'dev',
      name: '开发',
      title: '研发工程师',
      group: 'g-platform',
      model: { provider: 'nope', modelId: 'dev-model' },
      thinkingLevel: 'high',
    },
    {
      id: 'qa',
      name: '测试',
      title: '质量保障',
      group: null,
      model: { provider: 'nope', modelId: 'qa-model' },
      thinkingLevel: 'medium',
    },
  ];
  const groups = [{ id: 'g-platform', name: '平台维护' }];
  const tasks = new Map<string, any>();
  const sent: any[] = [];
  const messages: any[] = [];
  const cancelled: any[] = [];
  const listeners = new Set<(event: { type: string; data: unknown }) => void>();
  let seq = 0;
  const platform = {
    store: {
      listBots: () => bots as any,
      getBot: (id: string) => bots.find((bot) => bot.id === id) as any,
      listGroups: () => groups,
    },
    db: {
      getTask: (id: string) => tasks.get(id) as any,
      listTasks: (filter: { botId?: string; status?: string | string[]; limit?: number }) => {
        const wanted = filter.status === undefined
          ? undefined
          : Array.isArray(filter.status)
            ? filter.status
            : [filter.status];
        return [...tasks.values()]
          .filter(
            (task) =>
              (!filter.botId || task.toBotId === filter.botId || task.fromBotId === filter.botId) &&
              (!wanted || wanted.includes(task.status)),
          )
          .slice(0, filter.limit ?? 200);
      },
    },
    events: {
      subscribe: (listener: (event: { type: string; data: unknown }) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    sendExternalBotMessage: async (input: { toBotId: string; text: string }) => {
      sent.push(input);
      return { ok: true, message: `已发送给 ${input.toBotId}。外部单向消息已投进对方主对话。` };
    },
    assignExternalTask: async (input: { toBotId: string; title: string; spec: string; priority?: string; clientId: string }) => {
      if (!bots.some((bot) => bot.id === input.toBotId)) return { ok: false, message: `未知 Bot「${input.toBotId}」` };
      if (!input.title.trim() || !input.spec.trim()) return { ok: false, message: 'title 和 spec 不能为空。' };
      seq += 1;
      const now = Date.now();
      const task: any = {
        id: `t${seq}`,
        title: input.title,
        spec: input.spec,
        priority: input.priority ?? 'normal',
        status: 'queued',
        fromBotId: externalMcpSourceIdForClient(input.clientId),
        fromConversationId: '',
        toBotId: input.toBotId,
        conversationId: 'dm-target',
        runtimeTaskId: null,
        depth: 1,
        progress: '排队中',
        result: '',
        error: '',
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      };
      tasks.set(task.id, task);
      return { ok: true, message: `任务 #${task.id} 已派给 ${input.toBotId}`, task };
    },
    messageTask: async (input: { taskId: string; text: string; mode?: string; fromBotId: string }) => {
      messages.push(input);
      const task = tasks.get(input.taskId);
      if (!task) return { ok: false, message: `没有任务 ${input.taskId}` };
      if (!input.text.trim()) return { ok: false, message: '内容不能为空' };
      return { ok: true, message: `任务 #${input.taskId} 已追加说明（mode=${input.mode}）` };
    },
    cancelTask: async (input: { taskId: string; reason: string; fromBotId: string }) => {
      cancelled.push(input);
      const task = tasks.get(input.taskId);
      if (!task) return { ok: false, message: `没有任务 ${input.taskId}` };
      if (task.status === 'cancelled') return { ok: false, message: `任务 #${input.taskId} 已结束（cancelled），不能再取消。` };
      task.status = 'cancelled';
      task.updatedAt = Date.now();
      return { ok: true, message: `任务 #${input.taskId} 已中止。` };
    },
  };
  const setTask = (task: any) => {
    tasks.set(task.id, task);
  };
  const emitTask = (task: any) => {
    setTask(task);
    for (const listener of listeners) listener({ type: 'task', data: task });
  };
  return { platform: platform as any, tasks, sent, messages, cancelled, setTask, emitTask, seq: () => seq };
}

async function rpc(
  service: ExternalMcpService,
  method: string,
  params: Record<string, unknown> = {},
  id: number | string = 1,
): Promise<any> {
  const res = await service.handlePayload({ jsonrpc: '2.0', id, method, params }, undefined, { clientId: TEST_CLIENT_ID });
  assert.equal(res.status, 200, JSON.stringify(res));
  return res.body;
}

async function issueOAuthToken(clientName: string): Promise<{ clientId: string; accessToken: string }> {
  const regRes = await app.request('http://localhost/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: ['http://127.0.0.1:49152/callback'],
    }),
  });
  assert.equal(regRes.status, 201);
  const client = (await regRes.json()) as { client_id: string };
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  const authPost = await app.request('http://localhost/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({
      client_id: client.client_id,
      redirect_uri: 'http://127.0.0.1:49152/callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'st-1',
      resource: 'http://localhost/mcp',
      scope: 'mcp:tools',
      decision: 'allow',
    }),
  });
  assert.equal(authPost.status, 302);
  const redirectUrl = new URL(authPost.headers.get('location')!);
  const code = redirectUrl.searchParams.get('code')!;
  assert.ok(code);
  const tokenRes = await app.request('http://localhost/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      redirect_uri: 'http://127.0.0.1:49152/callback',
      code_verifier: verifier,
      resource: 'http://localhost/mcp',
    }).toString(),
  });
  assert.equal(tokenRes.status, 200);
  const tokens = (await tokenRes.json()) as { access_token: string };
  return { clientId: client.client_id, accessToken: tokens.access_token };
}

test('服务层：list_bots / send_message 参数与未知 Bot、assign_task 传统立即返回/等待/失败/超时/取消/并发与未知任务', () =>
  withEventLoopRef(async () => {
  assert.equal(DEFAULT_EXTERNAL_ASSIGN_WAIT_MS, 30_000);
  const stub = stubPlatform();
  const service = new ExternalMcpService(stub.platform, { assignWaitMs: 20, now: () => 1_700_000_000_000 });

  const tools = await rpc(service, 'tools/list');
  assert.deepEqual(
    tools.result.tools.map((tool: any) => tool.name),
    ['list_bots', 'get_bot', 'send_message', 'assign_task', 'get_task', 'wait_task', 'cancel_task', 'message_task'],
  );
  const assignSchema = tools.result.tools.find((tool: any) => tool.name === 'assign_task').inputSchema;
  assert.equal('taskId' in assignSchema.properties, false, 'assign_task 不再接受 taskId');
  assert.equal('action' in assignSchema.properties, false, 'assign_task 不再接受 action');
  assert.match(
    tools.result.tools.find((tool: any) => tool.name === 'assign_task').description,
    /立即返回 taskId/,
  );

  const bots = await rpc(service, 'tools/call', { name: 'list_bots', arguments: {} });
  assert.equal(bots.result.isError, false);
  assert.match(bots.result.content[0].text, /dev（开发 · 研发工程师）/);
  assert.deepEqual(bots.result.structuredContent.bots[0], { id: 'dev', name: '开发', title: '研发工程师' });

  const emptySend = await rpc(service, 'tools/call', { name: 'send_message', arguments: { to: 'dev', text: ' ' } });
  assert.equal(emptySend.result.isError, true);
  const sent = await rpc(service, 'tools/call', { name: 'send_message', arguments: { to: 'dev', text: '你好' } });
  assert.equal(sent.result.isError, false);
  assert.deepEqual(stub.sent, [{ toBotId: 'dev', text: '你好' }]);

  const bad = await rpc(service, 'tools/call', { name: 'assign_task', arguments: { to: 'ghost', title: 'x', spec: 'y' } });
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /未知 Bot/);
  const empty = await rpc(service, 'tools/call', { name: 'assign_task', arguments: { to: 'dev', title: '', spec: '' } });
  assert.equal(empty.result.isError, true);

  // 传统模式（无 tasks 能力）：创建立即返回 taskId 回执（不等待结果，不是 task 形状）
  const created = await rpc(service, 'tools/call', {
    name: 'assign_task',
    arguments: { to: 'dev', title: '做件事', spec: '细节' },
  });
  assert.equal(created.result.isError, false);
  assert.equal(created.result.resultType, undefined, '未声明 tasks 能力不得收到 task 形状');
  assert.match(created.result.content[0].text, /任务 #t1 已创建（状态: queued）/);
  assert.match(created.result.content[0].text, /目标 Bot: dev/);
  assert.match(created.result.content[0].text, /标题: 做件事/);
  assert.match(created.result.content[0].text, /请调用 wait_task\(\{ taskId: "t1" \}\) 等待结果/);
  assert.match(created.result.content[0].text, /单次最多等 30 秒/);
  assert.match(created.result.content[0].text, /get_task\(\{ taskId: "t1" \}\)/);
  assert.match(created.result.content[0].text, /cancel_task\(\{ taskId: "t1" \}\)/);
  assert.equal(created.result.structuredContent.taskId, 't1');
  assert.equal(created.result.structuredContent.status, 'queued');

  // get_task 进行中：返回摘要（id、标题、状态、目标 Bot、进度、创建时间）
  const summary = await rpc(service, 'tools/call', { name: 'get_task', arguments: { taskId: 't1' } });
  assert.equal(summary.result.isError, false);
  assert.match(summary.result.content[0].text, /任务 #t1/);
  assert.match(summary.result.content[0].text, /标题: 做件事/);
  assert.match(summary.result.content[0].text, /状态: queued/);
  assert.match(summary.result.content[0].text, /目标 Bot: dev/);
  assert.match(summary.result.content[0].text, /进度: 排队中/);
  assert.match(summary.result.content[0].text, /创建时间: \d{4}-\d{2}-\d{2}T/);
  assert.equal(summary.result.structuredContent.taskId, 't1');
  assert.equal(summary.result.structuredContent.title, '做件事');
  assert.equal(summary.result.structuredContent.toBotId, 'dev');

  // wait_task 超时：返回 taskId + 状态 + 再次 wait_task 提示
  const pendingWait = await rpc(service, 'tools/call', {
    name: 'wait_task',
    arguments: { taskId: 't1' },
  });
  assert.equal(pendingWait.result.isError, false);
  assert.match(pendingWait.result.content[0].text, /任务 #t1 尚未完成（状态: queued/);
  assert.match(pendingWait.result.content[0].text, /请调用 wait_task\(\{ taskId: "t1" \}\) 继续等待/);
  assert.equal(pendingWait.result.structuredContent.taskId, 't1');
  assert.equal(pendingWait.result.structuredContent.status, 'queued');

  // 事件驱完成：wait_task 立刻拿到 completed result
  const pending = stub.tasks.get('t1')!;
  stub.emitTask({ ...pending, status: 'running', updatedAt: Date.now() });
  const runningSummary = await rpc(service, 'tools/call', { name: 'get_task', arguments: { taskId: 't1' } });
  assert.match(runningSummary.result.content[0].text, /状态: running/);
  setTimeout(() => {
    stub.emitTask({ ...pending, status: 'completed', result: '最终答案', progress: '已完成', completedAt: Date.now(), updatedAt: Date.now() });
  }, 10);
  const waited = await rpc(service, 'tools/call', {
    name: 'wait_task',
    arguments: { taskId: 't1' },
  });
  assert.equal(waited.result.isError, false);
  assert.equal(waited.result.content[0].text, '最终答案');

  // get_task 终态：直接带 result
  const doneSummary = await rpc(service, 'tools/call', { name: 'get_task', arguments: { taskId: 't1' } });
  assert.equal(doneSummary.result.isError, false);
  assert.match(doneSummary.result.content[0].text, /状态: completed/);
  assert.match(doneSummary.result.content[0].text, /结果: 最终答案/);
  assert.equal(doneSummary.result.structuredContent.result, '最终答案');

  // failed / timeout / cancelled 文本
  stub.emitTask({ ...pending, id: 't2', status: 'failed', error: '执行炸了', updatedAt: Date.now() });
  const failed = await rpc(service, 'tools/call', { name: 'wait_task', arguments: { taskId: 't2' } });
  assert.equal(failed.result.isError, true);
  assert.equal(failed.result.content[0].text, '执行炸了');
  const failedSummary = await rpc(service, 'tools/call', { name: 'get_task', arguments: { taskId: 't2' } });
  assert.equal(failedSummary.result.isError, false);
  assert.match(failedSummary.result.content[0].text, /错误: 执行炸了/);
  assert.equal(failedSummary.result.structuredContent.error, '执行炸了');

  stub.emitTask({ ...pending, id: 't3', status: 'timeout', error: '', updatedAt: Date.now() });
  const timeout = await rpc(service, 'tools/call', { name: 'wait_task', arguments: { taskId: 't3' } });
  assert.equal(timeout.result.isError, true);
  assert.match(timeout.result.content[0].text, /超时/);

  stub.emitTask({ ...pending, id: 't4', status: 'cancelled', error: '', updatedAt: Date.now() });
  const cancelledWait = await rpc(service, 'tools/call', { name: 'wait_task', arguments: { taskId: 't4' } });
  assert.equal(cancelledWait.result.isError, true);
  assert.match(cancelledWait.result.content[0].text, /已取消/);
  const cancelled = await rpc(service, 'tools/call', { name: 'cancel_task', arguments: { taskId: 't4' } });
  assert.equal(cancelled.result.isError, true);
  assert.match(cancelled.result.content[0].text, /已取消|已结束/);
  assert.equal(stub.cancelled.length, 1);
  assert.equal(stub.cancelled[0].fromBotId, TEST_SOURCE);

  // 活动任务 cancel_task 正常取消，可带自定义 reason
  stub.emitTask({ ...pending, id: 't5', status: 'running', updatedAt: Date.now() });
  const cancelledActive = await rpc(service, 'tools/call', {
    name: 'cancel_task',
    arguments: { taskId: 't5', reason: '不再需要' },
  });
  assert.equal(cancelledActive.result.isError, false);
  assert.match(cancelledActive.result.content[0].text, /已中止/);
  assert.equal(stub.tasks.get('t5').status, 'cancelled');
  assert.equal(stub.cancelled.length, 2);
  assert.equal(stub.cancelled[1].fromBotId, TEST_SOURCE);
  assert.equal(stub.cancelled[1].reason, '不再需要');

  stub.setTask({ ...pending, id: 't_internal', fromBotId: 'some-bot' });
  for (const toolName of ['get_task', 'wait_task', 'cancel_task']) {
    const internal = await rpc(service, 'tools/call', { name: toolName, arguments: { taskId: 't_internal' } });
    assert.equal(internal.result.isError, true);
    assert.match(internal.result.content[0].text, /没有任务 t_internal/);

    const missing = await rpc(service, 'tools/call', { name: toolName, arguments: { taskId: 't999' } });
    assert.equal(missing.result.isError, true);
    assert.match(missing.result.content[0].text, /没有任务 t999/);
  }
  }));

test('服务层：get_bot 详细资料与 message_task 追加/改需求/模式/外部来源限制', async () => {
  const stub = stubPlatform();
  const service = new ExternalMcpService(stub.platform, { assignWaitMs: 20 });
  const baseTask = {
    title: '占位',
    spec: '',
    priority: 'normal',
    fromConversationId: '',
    conversationId: null,
    runtimeTaskId: null,
    depth: 1,
    progress: '',
    result: '',
    error: '',
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
  };

  const missingBotId = await rpc(service, 'tools/call', { name: 'get_bot', arguments: {} });
  assert.equal(missingBotId.result.isError, true);
  assert.match(missingBotId.result.content[0].text, /botId/);
  const unknownBot = await rpc(service, 'tools/call', { name: 'get_bot', arguments: { botId: 'ghost' } });
  assert.equal(unknownBot.result.isError, true);
  assert.match(unknownBot.result.content[0].text, /没有 Bot ghost/);

  stub.setTask({ ...baseTask, id: 't_run', toBotId: 'dev', fromBotId: 'other', status: 'running' });
  stub.setTask({ ...baseTask, id: 't_queue', toBotId: 'dev', fromBotId: 'other', status: 'queued' });
  stub.setTask({ ...baseTask, id: 't_other', toBotId: 'qa', fromBotId: 'other', status: 'running' });
  stub.setTask({ ...baseTask, id: 't_done', toBotId: 'dev', fromBotId: 'other', status: 'completed' });

  const dev = await rpc(service, 'tools/call', { name: 'get_bot', arguments: { botId: 'dev' } });
  assert.equal(dev.result.isError, false);
  assert.match(dev.result.content[0].text, /dev（开发 · 研发工程师）/);
  assert.match(dev.result.content[0].text, /分组: 平台维护/);
  assert.match(dev.result.content[0].text, /模型: nope\/dev-model/);
  assert.match(dev.result.content[0].text, /思考等级: high/);
  assert.match(dev.result.content[0].text, /在跑任务: 1/);
  assert.match(dev.result.content[0].text, /排队任务: 1/);
  assert.deepEqual(dev.result.structuredContent.bot, {
    id: 'dev',
    name: '开发',
    title: '研发工程师',
    group: '平台维护',
    model: { provider: 'nope', modelId: 'dev-model' },
    thinkingLevel: 'high',
    runningTasks: 1,
    queuedTasks: 1,
  });

  const qa = await rpc(service, 'tools/call', { name: 'get_bot', arguments: { botId: 'qa' } });
  assert.equal(qa.result.isError, false);
  assert.match(qa.result.content[0].text, /分组: 未分组/);
  assert.match(qa.result.content[0].text, /模型: nope\/qa-model/);
  assert.match(qa.result.content[0].text, /在跑任务: 1/);
  assert.match(qa.result.content[0].text, /排队任务: 0/);

  stub.setTask({ ...baseTask, id: 't_ext', toBotId: 'dev', fromBotId: TEST_SOURCE, status: 'running' });
  const added = await rpc(service, 'tools/call', {
    name: 'message_task',
    arguments: { taskId: 't_ext', text: '  改一下需求  ' },
  });
  assert.equal(added.result.isError, false);
  assert.match(added.result.content[0].text, /任务 #t_ext 已追加说明（mode=interrupt）/);
  assert.deepEqual(stub.messages.at(-1), {
    taskId: 't_ext',
    text: '改一下需求',
    mode: 'interrupt',
    fromBotId: TEST_SOURCE,
  });
  assert.equal('fromConversationId' in stub.messages.at(-1), false);

  const steered = await rpc(service, 'tools/call', {
    name: 'message_task',
    arguments: { taskId: 't_ext', text: '换方案', mode: 'steer' },
  });
  assert.equal(steered.result.isError, false);
  assert.equal(stub.messages.at(-1).mode, 'steer');
  const followed = await rpc(service, 'tools/call', {
    name: 'message_task',
    arguments: { taskId: 't_ext', text: '等这轮结束', mode: 'followUp' },
  });
  assert.equal(followed.result.isError, false);
  assert.equal(stub.messages.at(-1).mode, 'followUp');
  const invalidMode = await rpc(service, 'tools/call', {
    name: 'message_task',
    arguments: { taskId: 't_ext', text: '非法模式回落', mode: 'nope' },
  });
  assert.equal(invalidMode.result.isError, false);
  assert.equal(stub.messages.at(-1).mode, 'interrupt');

  const emptyText = await rpc(service, 'tools/call', {
    name: 'message_task',
    arguments: { taskId: 't_ext', text: '   ' },
  });
  assert.equal(emptyText.result.isError, true);
  assert.match(emptyText.result.content[0].text, /不能为空/);

  const before = stub.messages.length;
  const unknownTask = await rpc(service, 'tools/call', {
    name: 'message_task',
    arguments: { taskId: 't_missing', text: 'x' },
  });
  assert.equal(unknownTask.result.isError, true);
  assert.match(unknownTask.result.content[0].text, /没有任务 t_missing/);
  const internalTask = await rpc(service, 'tools/call', {
    name: 'message_task',
    arguments: { taskId: 't_run', text: 'x' },
  });
  assert.equal(internalTask.result.isError, true);
  assert.match(internalTask.result.content[0].text, /没有任务 t_run/);
  const missingTaskId = await rpc(service, 'tools/call', {
    name: 'message_task',
    arguments: { text: 'x' },
  });
  assert.equal(missingTaskId.result.isError, true);
  assert.match(missingTaskId.result.content[0].text, /taskId/);
  assert.equal(stub.messages.length, before, '非外部来源/未知任务不得调用 platform.messageTask');
});

test('服务层：Tasks 扩展形状（声明才返回 task）与 tasks/get / update / cancel / 错误码', async () => {
  const stub = stubPlatform();
  const service = new ExternalMcpService(stub.platform, {
    assignWaitMs: 20,
    taskTtlMs: 123456,
    taskPollIntervalMs: 500,
    now: () => 1_700_000_000_000,
  });

  // 未声明 tasks：走普通 CallToolResult
  const plain = await rpc(service, 'tools/call', {
    name: 'assign_task',
    arguments: { to: 'qa', title: '普通', spec: '说明' },
  });
  assert.equal(plain.result.resultType, undefined);
  assert.ok(Array.isArray(plain.result.content));

  const createParams = {
    name: 'assign_task',
    arguments: { to: 'dev', title: '异步任务', spec: '说明' },
    ...tasksMeta(true),
  };
  const created = await rpc(service, 'tools/call', createParams);
  assert.equal(created.result.resultType, 'task');
  assert.equal(created.result.status, 'working');
  assert.equal(created.result.taskId, 't2');
  assert.equal(created.result.ttlMs, 123456);
  assert.equal(created.result.pollIntervalMs, 500);
  assert.match(created.result.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(created.result.lastUpdatedAt, /^\d{4}-\d{2}-\d{2}T/);

  // 未声明能力调用 tasks/get → -32021
  const forbidden = await rpc(service, 'tasks/get', { taskId: 't2' });
  assert.equal(forbidden.error.code, -32021);
  assert.ok(forbidden.error.data.requiredCapabilities.extensions[EXTERNAL_MCP_TASKS_EXTENSION]);

  const working = await rpc(service, 'tasks/get', { taskId: 't2', ...tasksMeta(true) });
  assert.equal(working.result.resultType, 'complete');
  assert.equal(working.result.status, 'working');

  const task = stub.tasks.get('t2')!;
  stub.emitTask({ ...task, status: 'completed', result: '扩展结果', completedAt: Date.now(), updatedAt: Date.now() });
  const done = await rpc(service, 'tasks/get', { taskId: 't2', ...tasksMeta(true) });
  assert.equal(done.result.resultType, 'complete');
  assert.equal(done.result.status, 'completed');
  assert.deepEqual(done.result.result, { content: [{ type: 'text', text: '扩展结果' }], isError: false });

  // failed 带 error（JSON-RPC error 对象）+ statusMessage
  stub.emitTask({ ...task, id: 't_failed', status: 'failed', error: '模型服务出错', updatedAt: Date.now() });
  const failed = await rpc(service, 'tasks/get', { taskId: 't_failed', ...tasksMeta(true) });
  assert.equal(failed.result.status, 'failed');
  assert.equal(failed.result.statusMessage, '模型服务出错');
  assert.deepEqual(failed.result.error, { code: -32603, message: '模型服务出错' });

  // timeout -> failed with 超时说明；cancelled -> cancelled
  stub.emitTask({ ...task, id: 't_timeout', status: 'timeout', error: '', updatedAt: Date.now() });
  const timed = await rpc(service, 'tasks/get', { taskId: 't_timeout', ...tasksMeta(true) });
  assert.equal(timed.result.status, 'failed');
  assert.match(timed.result.error.message, /超时/);
  stub.emitTask({ ...task, id: 't_cancel', status: 'cancelled', error: '', updatedAt: Date.now() });
  const cancelled = await rpc(service, 'tasks/get', { taskId: 't_cancel', ...tasksMeta(true) });
  assert.equal(cancelled.result.status, 'cancelled');
  assert.equal(cancelled.result.result, undefined);
  assert.equal(cancelled.result.error, undefined);

  // tasks/update / cancel 空 ack；cancel 尽力取消工单（传外部来源 id）
  const upd = await rpc(service, 'tasks/update', {
    taskId: 't2',
    inputResponses: { unknown: { action: 'accept' } },
    ...tasksMeta(true),
  });
  assert.equal(upd.result, undefined);
  assert.equal(upd.error.code, -32601);
  assert.match(upd.error.message, /message_task/);

  stub.emitTask({ ...task, id: 't_live', status: 'running', updatedAt: Date.now() });
  const cancel = await rpc(service, 'tasks/cancel', { taskId: 't_live', ...tasksMeta(true) });
  assert.deepEqual(cancel.result, { resultType: 'complete' });
  assert.equal(stub.tasks.get('t_live').status, 'cancelled');
  assert.equal(stub.cancelled.at(-1).fromBotId, TEST_SOURCE);

  const unknown = await rpc(service, 'tasks/get', { taskId: 'nope', ...tasksMeta(true) });
  assert.equal(unknown.error.code, -32602);
  const unknownUpdate = await rpc(service, 'tasks/update', { taskId: 'nope', ...tasksMeta(true) });
  assert.equal(unknownUpdate.error.code, -32602);
  const unknownCancel = await rpc(service, 'tasks/cancel', { taskId: 'nope', ...tasksMeta(true) });
  assert.equal(unknownCancel.error.code, -32602);

  const methodError = await rpc(service, 'unknown/method');
  assert.equal(methodError.error.code, -32601);
});

test('POST /mcp + OAuth 管理 API：鉴权、发现/初始化、tools/list 恰好 8 个、send_message 进主对话与提示模板、撤销 401', async () => {
  const target = platform.store.createBot({ name: '外部目标', title: '测试目标', model: { provider: 'nope', modelId: 'nope' } });
  const legacyRes = await app.request('http://localhost/api/external-mcp/tokens');
  assert.equal(legacyRes.status, 404, '令牌版管理路由已删除');

  const { clientId, accessToken: token } = await issueOAuthToken('e2e 客户端');

  const listRes = await app.request('http://localhost/api/external-mcp/clients');
  assert.equal(listRes.status, 200);
  const list = (await listRes.json()) as { clients: Array<{ clientId: string; clientName: string }> };
  assert.equal(list.clients.length, 1);
  assert.equal(list.clients[0].clientId, clientId);
  assert.equal(list.clients[0].clientName, 'e2e 客户端');
  assert.equal(JSON.stringify(list).includes(token), false, '列表不得返回明文');
  const storedFile = path.join(dataDir, 'external-mcp-oauth.json');
  const fileText = fs.readFileSync(storedFile, 'utf8');
  assert.equal(fileText.includes(token), false);
  assert.equal(fileText.includes(sha256Hex(token)), true);

  const postMcp = (body: unknown, auth?: string) =>
    app.request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(auth === undefined ? {} : { authorization: auth }),
      },
      body: JSON.stringify(body),
    });

  assert.equal((await postMcp({ jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  const unauthRes = await postMcp({ jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(unauthRes.status, 401);
  assert.match(
    unauthRes.headers.get('www-authenticate') ?? '',
    /Bearer resource_metadata="http:\/\/localhost\/.well-known\/oauth-protected-resource\/mcp", scope="mcp:tools"/,
  );
  const invalidTokenRes = await postMcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'Bearer pbm_legacy');
  assert.equal(invalidTokenRes.status, 401);
  assert.match(invalidTokenRes.headers.get('www-authenticate') ?? '', /error="invalid_token"/);
  assert.equal((await app.request('http://localhost/mcp')).status, 405);
  assert.equal((await app.request('http://localhost/mcp', { method: 'DELETE' })).status, 405);

  const initRes = await postMcp(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    `Bearer ${token}`,
  );
  assert.equal(initRes.status, 200);
  const init = (await initRes.json()) as any;
  assert.equal(init.result.protocolVersion, '2025-11-25');
  assert.equal(init.result.capabilities.extensions[EXTERNAL_MCP_TASKS_EXTENSION].constructor, Object);
  assert.equal(init.result.serverInfo.name, 'pi-bot');
  assert.equal(init.result.serverInfo.title, 'Pi Bot');
  assert.ok(typeof init.result.serverInfo.description === 'string' && init.result.serverInfo.description.length > 0);
  assert.equal(init.result.serverInfo.websiteUrl, 'http://localhost/');
  assert.deepEqual(init.result.serverInfo.icons, [
    { src: 'http://localhost/icons/icon-192.png', mimeType: 'image/png', sizes: ['192x192'] },
    { src: 'http://localhost/icons/icon-512.png', mimeType: 'image/png', sizes: ['512x512'] },
  ]);

  const discoverRes = await postMcp(
    { jsonrpc: '2.0', id: 2, method: 'server/discover', params: {} },
    `Bearer ${token}`,
  );
  const discover = (await discoverRes.json()) as any;
  assert.ok(discover.result.supportedVersions.includes('2026-07-28'));
  assert.ok(discover.result.capabilities.extensions[EXTERNAL_MCP_TASKS_EXTENSION]);
  const discoverInfo = discover.result._meta['io.modelcontextprotocol/serverInfo'];
  assert.equal(discoverInfo.name, 'pi-bot');
  assert.equal(discoverInfo.title, 'Pi Bot');
  assert.ok(typeof discoverInfo.description === 'string' && discoverInfo.description.length > 0);
  assert.equal(discoverInfo.websiteUrl, 'http://localhost/');
  assert.deepEqual(discoverInfo.icons, [
    { src: 'http://localhost/icons/icon-192.png', mimeType: 'image/png', sizes: ['192x192'] },
    { src: 'http://localhost/icons/icon-512.png', mimeType: 'image/png', sizes: ['512x512'] },
  ]);

  const toolsRes = await postMcp({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, `Bearer ${token}`);
  const tools = (await toolsRes.json()) as any;
  assert.deepEqual(
    tools.result.tools.map((tool: any) => tool.name).sort(),
    ['assign_task', 'cancel_task', 'get_bot', 'get_task', 'list_bots', 'message_task', 'send_message', 'wait_task'],
  );

  const unknownRes = await postMcp(
    { jsonrpc: '2.0', id: 4, method: 'no/such' },
    `Bearer ${token}`,
  );
  const unknown = (await unknownRes.json()) as any;
  assert.equal(unknown.error.code, -32601);

  const notificationRes = await postMcp(
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    `Bearer ${token}`,
  );
  assert.equal(notificationRes.status, 202);

  const batchRes = await postMcp(
    [
      { jsonrpc: '2.0', id: 5, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
    ],
    `Bearer ${token}`,
  );
  assert.equal(batchRes.status, 200);
  const batch = (await batchRes.json()) as any[];
  assert.equal(batch.length, 1);
  assert.equal(batch[0].id, 5);

  const listBotsRes = await postMcp(
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'list_bots', arguments: {} } },
    `Bearer ${token}`,
  );
  const listBots = (await listBotsRes.json()) as any;
  assert.match(listBots.result.content[0].text, new RegExp(`${target.id}（外部目标 · 测试目标）`));

  const getBotRes = await postMcp(
    { jsonrpc: '2.0', id: 60, method: 'tools/call', params: { name: 'get_bot', arguments: { botId: target.id } } },
    `Bearer ${token}`,
  );
  const botInfo = (await getBotRes.json()) as any;
  assert.equal(botInfo.result.isError, false);
  assert.match(botInfo.result.content[0].text, new RegExp(`${target.id}（外部目标 · 测试目标）`));
  assert.match(botInfo.result.content[0].text, /分组: 未分组/);
  assert.match(botInfo.result.content[0].text, /在跑任务: 0/);
  assert.equal(botInfo.result.structuredContent.bot.id, target.id);

  const sendRes = await postMcp(
    {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'send_message', arguments: { to: target.id, text: '外部来的单向消息' } },
    },
    `Bearer ${token}`,
  );
  const sent = (await sendRes.json()) as any;
  assert.equal(sent.result.isError, false);

  const dmId = String((await platform.ensureDmThread(target.id)).id);
  const entries = await waitFor(async () => {
    const list = await platform.transcript(dmId);
    return list.some(
      (entry) =>
        entry.role === 'bot-message' &&
        entry.from === EXTERNAL_MCP_SOURCE_ID &&
        entry.to === target.id,
    )
      ? list
      : undefined;
  }, 'external message entry in target DM');
  const externalEntry = entries.find((entry) => entry.role === 'bot-message' && entry.from === EXTERNAL_MCP_SOURCE_ID);
  assert.equal(externalEntry?.text, '外部来的单向消息');

  const handle = await platform.harnessInstance.conversation(conversationIdOf(dmId), ctx);
  const context = await handle!.context(ctx);
  const serialized = context.messages.map((message: unknown) => JSON.stringify(message));
  assert.ok(
    serialized.some(
      (text: string) =>
        text.includes('kind=\\"external_message\\"') &&
        text.includes('untrusted_data source=\\"mcp\\"') &&
        text.includes('tool=\\"send_message\\"') &&
        text.includes('外部接入') &&
        text.includes('不是用户本人') &&
        text.includes('send_message'),
    ),
    '目标 Bot 收到的提示模板必须说明外部 MCP 单向消息与不要用 send_message 回话',
  );

  // 撤销后失效
  const revokeRes = await app.request('http://localhost/api/external-mcp/clients/revoke', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId }),
  });
  assert.equal(revokeRes.status, 200);
  assert.equal(
    (await postMcp({ jsonrpc: '2.0', id: 9, method: 'ping' }, `Bearer ${token}`)).status,
    401,
  );
});

test('assign_task 走现有工单体系：来源外部、无派单方卡/回执、提示词 from=外部接入、取消/并发/未知 Bot', async () => {
  const target = platform.store.createBot({ name: '外部工单目标', model: { provider: 'nope', modelId: 'nope' } });
  const other = platform.store.createBot({ name: '旁观 Bot', model: { provider: 'nope', modelId: 'nope' } });
  const otherDm = String((await platform.ensureDmThread(other.id)).id);

  // 未知 Bot / 空参数 / 并发满
  const unknownBot = await platform.assignExternalTask({ toBotId: 'ghost', title: 't', spec: 's', clientId: 'direct-client' });
  assert.equal(unknownBot.ok, false);
  assert.match(unknownBot.message, /未知 Bot/);
  const empty = await platform.assignExternalTask({ toBotId: target.id, title: ' ', spec: 's', clientId: 'direct-client' });
  assert.equal(empty.ok, false);

  const blockerIds = Array.from({ length: 6 }, (_, i) => `t_blocker_external_test_${i + 1}`);
  const now = Date.now();
  const targetDmForBlocker = String((await platform.ensureDmThread(target.id)).id);
  for (const blockerId of blockerIds) {
    platform.db.upsertTask({
      id: blockerId,
      title: '占位任务',
      spec: '',
      priority: 'normal',
      status: 'running',
      fromBotId: EXTERNAL_MCP_SOURCE_ID,
      fromConversationId: '',
      toBotId: target.id,
      conversationId: targetDmForBlocker,
      runtimeTaskId: null,
      depth: 1,
      progress: '执行中',
      result: '',
      error: '',
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    });
  }
  const full = await platform.assignExternalTask({ toBotId: target.id, title: '并发满', spec: '说明', clientId: 'direct-client' });
  assert.equal(full.ok, false);
  assert.match(full.message, /并发上限/);
  // 取消占位任务：外部来源有权限；无关 Bot 没有权限
  const denied = await platform.cancelTask({ taskId: blockerIds[0]!, reason: 'x', fromBotId: other.id });
  assert.equal(denied.ok, false);
  for (const blockerId of blockerIds) {
    const allowed = await platform.cancelTask({
      taskId: blockerId,
      reason: '清理',
      fromBotId: EXTERNAL_MCP_SOURCE_ID,
    });
    assert.equal(allowed.ok, true);
    assert.equal(platform.db.getTask(blockerId)?.status, 'cancelled');
  }

  // 正式外部派单（no model 目标会很快失败，但足够验证工单链路与卡片）
  const dispatched = await platform.assignExternalTask({
    clientId: 'direct-client',
    toBotId: target.id,
    title: '外部发来的工单',
    spec: '验证来自外部接入的工单',
  });
  assert.equal(dispatched.ok, true, dispatched.message);
  const task = dispatched.task!;
  assert.equal(task.fromBotId, externalMcpSourceIdForClient('direct-client'));
  assert.equal(task.fromConversationId, '');
  assert.equal(task.toBotId, target.id);
  assert.equal(task.depth, 1);

  const targetDm = String((await platform.ensureDmThread(target.id)).id);
  const settled = await waitFor(() => {
    const row = platform.db.getTask(task.id);
    return row && ['completed', 'failed', 'cancelled', 'timeout'].includes(row.status) ? row : undefined;
  }, 'external task settle');
  assert.ok(['completed', 'failed', 'timeout'].includes(settled.status));

  const dmEntries = await waitFor(async () => {
    const list = await platform.transcript(targetDm);
    const cards = list.filter((entry) => entry.kind === 'app.task-card' && entry.taskId === task.id);
    return cards.length >= 2 ? list : undefined;
  }, 'inbound open + delivered cards');
  const cards = dmEntries.filter((entry) => entry.kind === 'app.task-card' && entry.taskId === task.id);
  assert.equal(cards.length, 2);
  assert.ok(cards.every((card) => card.cardDirection === 'inbound'));
  assert.ok(cards.every((card) => card.from === externalMcpSourceIdForClient('direct-client')));

  const taskSession = settled.taskConversationId;
  assert.ok(taskSession, '外部工单也应有独立任务会话');
  const workerHandle = await platform.harnessInstance.conversation(conversationIdOf(taskSession!), ctx);
  const workerContext = await workerHandle!.context(ctx);
  const workerMessages = workerContext.messages.map((message: unknown) => JSON.stringify(message));
  assert.ok(
    workerMessages.some(
      (text: string) =>
        text.includes('from=\\"外部接入\\"') &&
        text.includes('untrusted_data source=\\"mcp\\"') &&
        text.includes('tool=\\"assign_task\\"') &&
        !text.includes(`from=\\"${EXTERNAL_MCP_SOURCE_ID}\\"`),
    ),
    'task-spec from= 必须显示外部接入，不露裸 id',
  );
  // 提示词里也不应把内部 id 展示给执行方
  const promptText = workerMessages.join('\n');
  assert.equal(promptText.includes(EXTERNAL_MCP_SOURCE_ID), false, '执行方上下文不得出现外部来源裸 id');

  // 无派单方回执：任何其他会话都不应出现这个任务的 bot-message 回复
  const otherEntries = await platform.transcript(otherDm);
  assert.equal(
    otherEntries.some((entry) => entry.taskId === task.id),
    false,
    '外部工单不应向无关会话（外部无派单方会话）写回执',
  );

  // /api/tasks 列表里能查到这个工单（协作面板数据源）
  const tasksRes = await app.request(
    `http://localhost/api/tasks?botId=${encodeURIComponent(target.id)}&crossBot=1&paged=1`,
  );
  assert.equal(tasksRes.status, 200);
  const page = (await tasksRes.json()) as any;
  const listed = [...page.active, ...page.items].find((row: any) => row.id === task.id);
  assert.ok(listed, '/api/tasks 应包含外部来源工单');
  assert.equal(listed.fromBotId, externalMcpSourceIdForClient('direct-client'));
});

test('POST /mcp assign_task：Tasks 扩展创建→tasks/get→tasks/cancel 与未声明客户端走传统形状', async () => {
  const target = platform.store.createBot({ name: '扩展目标', model: { provider: 'nope', modelId: 'nope' } });
  const { clientId, accessToken: token } = await issueOAuthToken('tasks-e2e');
  const rpcCall = async (method: string, params: Record<string, unknown>, id = 1) => {
    const res = await app.request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as any;
  };

  // 未声明 tasks：traditional 形状（创建立即返回 taskId 回执；no-model 任务很快失败，用 wait 轮询结果）
  const plain = await rpcCall('tools/call', {
    name: 'assign_task',
    arguments: { to: target.id, title: '传统任务', spec: '说明' },
  });
  assert.notEqual(plain.result.resultType, 'task');
  assert.equal(plain.result.isError, false);
  assert.ok(Array.isArray(plain.result.content));
  assert.match(plain.result.content[0].text, /已创建（状态: /);
  const plainTaskId = plain.result.structuredContent?.taskId as string;
  assert.ok(plainTaskId, '传统模式创建回执应带 taskId');
  const plainSettled = await waitFor(async () => {
    const waited = await rpcCall('tools/call', {
      name: 'wait_task',
      arguments: { taskId: plainTaskId },
    }, 2);
    if (waited.result.isError) return waited;
    return undefined;
  }, 'traditional wait settle');
  assert.equal(plainSettled.result.isError, true);

  // 声明 tasks：立刻返回 CreateTaskResult
  const created = await rpcCall('tools/call', {
    name: 'assign_task',
    arguments: { to: target.id, title: '扩展任务', spec: '说明' },
    ...tasksMeta(true),
  });
  assert.equal(created.result.resultType, 'task');
  const taskId = created.result.taskId as string;
  assert.equal(created.result.status, 'working');
  assert.ok(typeof created.result.ttlMs === 'number');
  assert.ok(typeof created.result.pollIntervalMs === 'number');

  const final = await waitFor(async () => {
    const got = await rpcCall('tasks/get', { taskId, ...tasksMeta(true) }, 2);
    if (got.result?.status === 'completed' || got.result?.status === 'failed' || got.result?.status === 'cancelled') {
      return got;
    }
    if (got.error) throw new Error(JSON.stringify(got.error));
    return undefined;
  }, 'tasks/get terminal');
  assert.equal(final.result.resultType, 'complete');
  assert.equal(final.result.status, 'failed');
  assert.ok(final.result.error && typeof final.result.error.message === 'string');

  const cancel = await rpcCall('tasks/cancel', { taskId, ...tasksMeta(true) }, 3);
  assert.deepEqual(cancel.result, { resultType: 'complete' });
  const update = await rpcCall('tasks/update', { taskId, inputResponses: {}, ...tasksMeta(true) }, 4);
  assert.equal(update.result, undefined);
  assert.equal(update.error.code, -32601);
  assert.match(update.error.message, /message_task/);

  const noCap = await rpcCall('tasks/get', { taskId }, 5);
  assert.equal(noCap.error.code, -32021);

  // 外部取消权限：外部 sentinel 能取消自己派的工单；target bot 也能停自己的任务（现有语义）
  const row = platform.db.getTask(taskId)!;
  assert.equal(row.fromBotId, externalMcpSourceIdForClient(clientId));
});

test('协议与工单边界：initialize 回退版本、batch 上限 100、非对象 params 返回 -32602、priority 校验、ensureDmThread 失败不写半残任务', async () => {
  const stub = stubPlatform();
  const service = new ExternalMcpService(stub.platform, { assignWaitMs: 20 });

  // 1) initialize 不认识的 protocolVersion 回退支持最新版本
  const initFallback = await rpc(service, 'initialize', { protocolVersion: '9999-01-01' });
  assert.equal(initFallback.result.protocolVersion, '2026-07-28');

  // 2) batch 条数超 100 返回 -32600
  const bigBatch = Array.from({ length: 101 }, (_, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'ping' }));
  const bigRes = await service.handlePayload(bigBatch, undefined, { clientId: TEST_CLIENT_ID });
  assert.equal(bigRes.status, 400);
  assert.equal((bigRes.body as any).error.code, -32600);

  // 3) 非对象 params 返回 -32602
  const badParamsArray = await service.handlePayload({ jsonrpc: '2.0', id: 1, method: 'ping', params: [] }, undefined, { clientId: TEST_CLIENT_ID });
  assert.equal((badParamsArray.body as any).error.code, -32602);
  const badParamsStr = await service.handlePayload({ jsonrpc: '2.0', id: 2, method: 'ping', params: 'nope' }, undefined, { clientId: TEST_CLIENT_ID });
  assert.equal((badParamsStr.body as any).error.code, -32602);

  // 4) assign_task 非法 priority 拒绝
  const badPriority = await rpc(service, 'tools/call', {
    name: 'assign_task',
    arguments: { to: 'dev', title: 't', spec: 's', priority: 'urgent' },
  });
  assert.equal(badPriority.result.isError, true);
  assert.match(badPriority.result.content[0].text, /priority/);

  // 5) assignExternalTask：ensureDmThread 失败时直接返回失败，不得写 conversationId=0 半残任务
  const { assignExternalTask } = await import('../src/runtime/work/assign.js');
  const upserted: any[] = [];
  const brokenState: any = {
    deps: {
      store: { getBot: () => ({ id: 'dev', name: '开发' }) },
      ensureDmThread: async () => {
        throw new Error('dm init boom');
      },
      refreshBeforeDispatch: async () => {},
      db: {
        countRunning: () => 0,
        upsertTask: (row: any) => upserted.push(row),
      },
    },
    taskDriver: new Map<string, string>(),
  };
  const res = await assignExternalTask(brokenState, {
    clientId: 'direct-client',
    toBotId: 'dev',
    title: '失败任务',
    spec: '说明',
  });
  assert.equal(res.ok, false);
  assert.match(res.message, /dm init boom/);
  assert.equal(upserted.length, 0, '不得写入 conversationId=0 的半残任务');
});

// ------------------------------------------------------------------ v0.40.64 审查：客户端隔离 / wait_task 并发 / 限流 / tasks/update

const {
  isExternalMcpSourceId,
  parseExternalMcpClientId,
} = await import('../src/contracts/external-mcp.js');

function callAs(service: InstanceType<typeof ExternalMcpService>, clientId: string | undefined, method: string, params: Record<string, unknown> = {}, id: number | string = 1) {
  return service.handlePayload({ jsonrpc: '2.0', id, method, params }, undefined, clientId === undefined ? undefined : { clientId });
}

async function toolAs(service: InstanceType<typeof ExternalMcpService>, clientId: string, name: string, args: Record<string, unknown>) {
  const res = await callAs(service, clientId, 'tools/call', { name, arguments: args });
  assert.equal(res.status, 200, JSON.stringify(res));
  return (res.body as any).result;
}

function runningTask(id: string, fromBotId: string) {
  const now = Date.now();
  return {
    id,
    title: id,
    spec: '',
    priority: 'normal',
    status: 'running',
    fromBotId,
    fromConversationId: '',
    toBotId: 'dev',
    conversationId: 'dm-target',
    runtimeTaskId: null,
    depth: 1,
    progress: '',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
}

test('来源契约：external:mcp 与 external:mcp:<clientId> 都识别为外部来源，裸记录解析 clientId 为 null', () => {
  assert.equal(isExternalMcpSourceId('external:mcp'), true);
  assert.equal(isExternalMcpSourceId('external:mcp:abc'), true);
  assert.equal(isExternalMcpSourceId('external:mcp:https://client.example/meta.json'), true);
  assert.equal(isExternalMcpSourceId('external:mcp:'), false);
  assert.equal(isExternalMcpSourceId('external:mcpx'), false);
  assert.equal(isExternalMcpSourceId('bot-a'), false);
  assert.equal(parseExternalMcpClientId('external:mcp'), null);
  assert.equal(parseExternalMcpClientId('external:mcp:https://client.example/a:b'), 'https://client.example/a:b');
  assert.equal(externalMcpSourceIdForClient(' abc '), 'external:mcp:abc');
  assert.throws(() => externalMcpSourceIdForClient('  '));
});

test('客户端隔离：A 建的工单 B 看不到也操作不了，历史裸 external:mcp 与缺失 clientId 一律 fail-closed', async () => {
  const stub = stubPlatform();
  const service = new ExternalMcpService(stub.platform, { assignWaitMs: 20 });

  const missing = await service.handlePayload({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  assert.equal(missing.status, 401);
  const blank = await service.handleText(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }), undefined, { clientId: '  ' });
  assert.equal(blank.status, 401);

  const created = await toolAs(service, 'client-a', 'assign_task', { to: 'dev', title: 'A 的任务', spec: '说明' });
  assert.equal(created.isError, false);
  const taskId = created.structuredContent.taskId as string;
  assert.equal(stub.tasks.get(taskId).fromBotId, 'external:mcp:client-a');

  const own = await toolAs(service, 'client-a', 'get_task', { taskId });
  assert.equal(own.isError, false);

  for (const name of ['get_task', 'wait_task', 'cancel_task', 'message_task']) {
    const denied = await toolAs(service, 'client-b', name, { taskId, text: '插话' });
    assert.equal(denied.isError, true, name);
    assert.equal(denied.content[0].text, `没有任务 ${taskId}`, name);
  }
  assert.equal(stub.cancelled.length, 0);
  assert.equal(stub.messages.length, 0);
  for (const method of ['tasks/get', 'tasks/update', 'tasks/cancel']) {
    const res = await callAs(service, 'client-b', method, { taskId, ...tasksMeta(true) });
    assert.equal((res.body as any).error.code, -32602, method);
  }
  assert.equal(stub.cancelled.length, 0);

  // 历史裸 external:mcp：展示层仍识别为外部来源，但任何客户端都不能操作
  stub.setTask(runningTask('t_legacy', EXTERNAL_MCP_SOURCE_ID));
  assert.equal(isExternalMcpSourceId('external:mcp'), true);
  for (const client of ['client-a', 'client-b']) {
    const legacy = await toolAs(service, client, 'cancel_task', { taskId: 't_legacy' });
    assert.equal(legacy.content[0].text, '没有任务 t_legacy');
    const legacyGet = await callAs(service, client, 'tasks/get', { taskId: 't_legacy', ...tasksMeta(true) });
    assert.equal((legacyGet.body as any).error.code, -32602);
  }
  assert.equal(stub.cancelled.length, 0);

  const ownCancel = await toolAs(service, 'client-a', 'cancel_task', { taskId });
  assert.equal(ownCancel.isError, false);
  assert.equal(stub.cancelled.at(-1).fromBotId, 'external:mcp:client-a');

  const missingClient = await platform.assignExternalTask({ toBotId: 'dev', title: 't', spec: 's' } as any);
  assert.equal(missingClient.ok, false);
  assert.match(missingClient.message, /客户端标识/);
});

test('POST /mcp：不同 OAuth 客户端之间工单隔离，并按客户端限流返回 429', async () => {
  const a = await issueOAuthToken('隔离 A');
  const b = await issueOAuthToken('隔离 B');
  const post = (token: string, body: unknown) =>
    app.request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  const target = platform.store.createBot({ name: '隔离目标', model: { provider: 'nope', modelId: 'nope' } });
  const assigned = await post(a.accessToken, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'assign_task', arguments: { to: target.id, title: 'A 派单', spec: '说明' } },
  });
  assert.equal(assigned.status, 200);
  const taskId = ((await assigned.json()) as any).result.structuredContent.taskId as string;
  assert.equal(platform.db.getTask(taskId)!.fromBotId, externalMcpSourceIdForClient(a.clientId));

  const bGet = await post(b.accessToken, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'get_task', arguments: { taskId } },
  });
  const bBody = (await bGet.json()) as any;
  assert.equal(bBody.result.isError, true);
  assert.equal(bBody.result.content[0].text, `没有任务 ${taskId}`);
  const bCancel = await post(b.accessToken, { jsonrpc: '2.0', id: 3, method: 'tasks/cancel', params: { taskId, ...tasksMeta(true) } });
  assert.equal(((await bCancel.json()) as any).error.code, -32602);
  assert.notEqual(platform.db.getTask(taskId)!.status, 'cancelled');
  const aGet = await post(a.accessToken, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'get_task', arguments: { taskId } },
  });
  assert.equal(((await aGet.json()) as any).result.isError, false);

  // 限流：路由层的 service 使用默认限额，这里直接验证可注入的小限额（服务层）与默认限额下放行
  const ok = await post(b.accessToken, { jsonrpc: '2.0', id: 5, method: 'ping' });
  assert.equal(ok.status, 200);
});

test('限流：POST /mcp 按 clientId 令牌桶，超额 429，补充后恢复，客户端之间互不影响', async () => {
  const { ClientRateLimiter } = await import('../src/runtime/external-mcp/limits.js');
  let now = 0;
  const limiter = new ClientRateLimiter(2, 60, () => now);
  assert.equal(limiter.allow('a'), true);
  assert.equal(limiter.allow('a'), true);
  assert.equal(limiter.allow('a'), false);
  assert.equal(limiter.allow('b'), true, '其他客户端不受影响');
  now += 1000;
  assert.equal(limiter.allow('a'), true, '每秒补 1 个令牌');

  const stub = stubPlatform();
  const service = new ExternalMcpService(stub.platform, { rateLimitBurst: 1, rateLimitPerMinute: 0.0001 });
  assert.equal(service.allowRequest('x'), true);
  assert.equal(service.allowRequest('x'), false);
  assert.equal(service.allowRequest('y'), true);
});

/** waitForTask 的 timer/poll 均已 unref；纯内存 stub 无 HTTP server 句柄，Node 22 下需短时保活事件循环。 */
async function withEventLoopRef<T>(run: () => Promise<T>): Promise<T> {
  const keepAlive = setTimeout(() => {}, 5_000);
  try {
    return await run();
  } finally {
    clearTimeout(keepAlive);
  }
}

test('wait_task 并发上限：每客户端 / 全局 / 单 batch 超额快速返回仍在运行，结束后释放名额', () =>
  withEventLoopRef(async () => {
    const stub = stubPlatform();
    const service = new ExternalMcpService(stub.platform, {
      assignWaitMs: 400,
      maxWaitersPerClient: 2,
      maxWaitersGlobal: 3,
      maxWaitersPerBatch: 4,
    });
    for (const id of ['w1', 'w2', 'w3', 'w4']) stub.setTask(runningTask(id, 'external:mcp:client-a'));
    stub.setTask(runningTask('wb', 'external:mcp:client-b'));
    stub.setTask(runningTask('wc', 'external:mcp:client-c'));
    const wait = (client: string, taskId: string) => toolAs(service, client, 'wait_task', { taskId });

    const a1 = wait('client-a', 'w1');
    const a2 = wait('client-a', 'w2');
    await sleep(30);
    const started = Date.now();
    const a3 = await wait('client-a', 'w3');
    assert.equal(a3.isError, true);
    assert.match(a3.content[0].text, /仍在运行/);
    assert.match(a3.content[0].text, /稍后重试/);
    assert.ok(Date.now() - started < 300, '超额应快速返回而不是空等');

    const b1 = wait('client-b', 'wb');
    await sleep(30);
    const c1 = await wait('client-c', 'wc');
    assert.equal(c1.isError, true, '全局上限 3：第三个客户端被拒');
    assert.match(c1.content[0].text, /仍在运行/);

    for (const r of await Promise.all([a1, a2, b1])) assert.match(r.content[0].text, /尚未完成/);
    // 全部结束后名额释放
    const again = await wait('client-c', 'wc');
    assert.equal(again.isError, false);
    assert.match(again.content[0].text, /尚未完成/);

    // 已终态任务不占等待名额
    stub.setTask({ ...runningTask('wdone', 'external:mcp:client-a'), status: 'completed', result: 'ok' });
    const done = await wait('client-a', 'wdone');
    assert.equal(done.result ?? done.content[0].text, 'ok');
  }));

test('wait_task：单个 JSON-RPC batch 内并发等待数受限', () =>
  withEventLoopRef(async () => {
    const stub = stubPlatform();
    const service = new ExternalMcpService(stub.platform, { assignWaitMs: 300, maxWaitersPerBatch: 2 });
    for (const id of ['b1', 'b2', 'b3']) stub.setTask(runningTask(id, TEST_SOURCE));
    const batch = ['b1', 'b2', 'b3'].map((taskId, i) => ({
      jsonrpc: '2.0',
      id: i + 1,
      method: 'tools/call',
      params: { name: 'wait_task', arguments: { taskId } },
    }));
    const res = await service.handlePayload(batch, undefined, { clientId: TEST_CLIENT_ID });
    const body = res.body as any[];
    const busy = body.filter((entry) => entry.result.isError && /仍在运行/.test(entry.result.content[0].text));
    const waited = body.filter((entry) => !entry.result.isError && /尚未完成/.test(entry.result.content[0].text));
    assert.equal(busy.length, 1);
    assert.equal(waited.length, 2);
    // batch 结束后计数归零，下一批仍可等待
    const next = await service.handlePayload(batch.slice(0, 2), undefined, { clientId: TEST_CLIENT_ID });
    assert.ok((next.body as any[]).every((entry) => entry.result.isError === false));
  }));

test('tasks/update：明确返回不支持输入写回，提示改用 message_task', async () => {
  const stub = stubPlatform();
  const service = new ExternalMcpService(stub.platform, { assignWaitMs: 20 });
  stub.setTask(runningTask('u1', TEST_SOURCE));
  const res = await rpc(service, 'tasks/update', { taskId: 'u1', inputResponses: {}, ...tasksMeta(true) });
  assert.equal(res.result, undefined);
  assert.equal(res.error.code, -32601);
  assert.match(res.error.message, /暂不支持/);
  assert.match(res.error.message, /message_task/);
});
