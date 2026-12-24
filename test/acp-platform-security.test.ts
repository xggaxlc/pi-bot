/**
 * ACP 平台桥的安全边界（P0）：`remote_bash` 的审批/审计链、输出截断、桥 token 生命周期、会话种类。
 *
 * 这些用例只在**桥这一层**下断言，不走真模型：远端执行被 `environmentsPool` 的假实现替掉，审批走真路由
 * （`POST /api/approvals/:id`），所以「建卡 → 用户点批准 → 命令才跑」是一条真的端到端路径。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-platform-security-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { closeAllAcpClients } = await import('../src/runtime/acp-manager.js');
const { AcpPlatformBridge } = await import('../src/runtime/acp-platform-bridge.js');
const { dispatchBridgeTool } = await import('../src/runtime/acp-platform-bridge/tool-dispatch/index.js');
const {
  SWARM_CANCEL_REFUSAL,
  SWARM_EXT_REFUSAL,
  SWARM_FOLLOWUP_REFUSAL,
  SWARM_PLATFORM_REFUSAL,
  SWARM_REPORT_TO_USER_REFUSAL,
} = await import('../src/runtime/session-kind.js');
const { saveEnvironments } = await import('../src/domain/environments.js');
const { executeRemoteBash, createRemoteOutputCapture, REMOTE_OUTPUT_MAX_BYTES } = await import(
  '../src/plugins/remote-tools.js'
);
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');

const fixturePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-acp-agent.mjs');

await platform.ready;

after(async () => {
  await closeAllAcpClients();
  await platform.stop();
  fs.rmSync(testDir, { recursive: true, force: true });
});

type Services = {
  db: typeof platform.db;
  environmentsPool: { getRemoteExecutionEnv: (cfg: unknown) => unknown };
};

const services = (platform as any).services as Services;

interface McpServerSpec {
  env: Array<{ name: string; value: string }>;
}

function bridgeEndpoint(spec: McpServerSpec): { url: string; token: string } {
  const url = spec.env.find((item) => item.name === 'PI_BOT_ACP_MCP_URL')?.value ?? '';
  const token = spec.env.find((item) => item.name === 'PI_BOT_ACP_MCP_TOKEN')?.value ?? '';
  assert.ok(url && token, 'bridge env must carry url + token');
  return { url, token };
}

async function callTool(
  endpoint: { url: string; token: string },
  name: string,
  args: Record<string, unknown>,
  tokenOverride?: string,
): Promise<{ status: number; text: string; isError: boolean }> {
  const res = await fetch(`${endpoint.url}/tools/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenOverride ?? endpoint.token}` },
    body: JSON.stringify({ name, arguments: args }),
  });
  if (!res.ok) return { status: res.status, text: await res.text(), isError: true };
  const body = (await res.json()) as { text?: string; isError?: boolean };
  return { status: res.status, text: body.text ?? '', isError: body.isError === true };
}

async function listTools(
  endpoint: { url: string; token: string },
  tokenOverride?: string,
): Promise<{ status: number; names: string[] }> {
  const res = await fetch(`${endpoint.url}/tools/list`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenOverride ?? endpoint.token}` },
    body: '{}',
  });
  if (!res.ok) return { status: res.status, names: [] };
  const body = (await res.json()) as { tools?: Array<{ name: string }> };
  return { status: res.status, names: (body.tools ?? []).map((tool) => tool.name) };
}

async function apiJson(method: string, urlPath: string, body?: unknown): Promise<{ status: number; data: any }> {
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

async function waitFor<T>(check: () => T | Promise<T>, label: string, timeoutMs = 15_000): Promise<Exclude<T, false | undefined>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value as Exclude<T, false | undefined>;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`waitFor timed out: ${label}`);
}

function writeSecurityPolicy(preset: 'strict' | 'standard' | 'open'): void {
  fs.writeFileSync(path.join(dataDir, 'security.yaml'), `preset: ${preset}\n`);
}

async function createAcpBot(name: string, agentId?: string): Promise<{ id: string }> {
  const res = await apiJson('POST', '/api/bots', {
    name,
    ...(agentId ? { acpAgentId: agentId } : {}),
  });
  assert.equal(res.status, 200);
  return { id: res.data.id as string };
}

interface FakeRemote {
  calls: string[];
  outputs: string[];
}

function installFakeRemote(outputs: string[] = ['MOCK_REMOTE_OK\n']): FakeRemote {
  const fake: FakeRemote = { calls: [], outputs };
  const pool = services.environmentsPool as unknown as {
    getRemoteExecutionEnv: (cfg: unknown) => unknown;
  };
  (pool as any).__original ??= pool.getRemoteExecutionEnv.bind(pool);
  pool.getRemoteExecutionEnv = () => ({
    exec: async (command: string, opts: any) => {
      fake.calls.push(command);
      for (const chunk of fake.outputs) opts?.onOutput?.(chunk);
      return { ok: true, value: { exitCode: 0 } };
    },
  });
  return fake;
}

function restoreFakeRemote(): void {
  const pool = services.environmentsPool as unknown as {
    getRemoteExecutionEnv: (cfg: unknown) => unknown;
    __original?: (cfg: unknown) => unknown;
  };
  if (pool.__original) pool.getRemoteExecutionEnv = pool.__original;
}

function useMockEnvironments(): void {
  saveEnvironments({
    'mock-prod': {
      id: 'mock-prod',
      name: '模拟部署机',
      host: '127.0.0.1',
      port: 2222,
      user: 'tester',
      cwd: '/srv/app',
      description: 'Mock SSH host',
      enabled: true,
    },
    'mock-disabled': {
      id: 'mock-disabled',
      name: '已停用机器',
      host: '127.0.0.1',
      port: 2223,
      user: 'tester',
      cwd: '/srv/disabled',
      enabled: false,
    },
  });
}

async function pendingApprovalOf(conversationId: string): Promise<any | undefined> {
  const res = await apiJson('GET', '/api/approvals?status=pending');
  assert.equal(res.status, 200);
  return (res.data as any[]).find((row) => row.conversationId === conversationId);
}

async function decideApproval(id: string, decision: 'allow' | 'deny'): Promise<void> {
  const res = await apiJson('POST', `/api/approvals/${encodeURIComponent(id)}`, { decision });
  assert.equal(res.status, 200, `approval decision failed: ${JSON.stringify(res.data)}`);
}

async function setupFakeAgent(id: string): Promise<void> {
  const res = await apiJson('PUT', `/api/acp/${encodeURIComponent(id)}`, {
    name: `Agent ${id}`,
    description: 'Fake ACP Agent',
    command: process.execPath,
    args: [fixturePath],
    cwd: workspaceDir,
  });
  assert.equal(res.status, 200);
}

/** 一个带 `taskId` 的真会话（工单 / 分身 / 定时执行会话都这么来）。 */
async function createSessionThread(botId: string, taskId: string, kind: 'task' | 'dm' = 'task'): Promise<string> {
  const conversation = await platform.harnessInstance.createConversation(
    { ownership: { kind: 'ownerless' } },
    BACKGROUND_CONTEXT,
  );
  const cid = String(conversation.id);
  // 与生产同序（P-b / D178）：先写文档，提交落地之后再把派生读模型 `thread_index` 补上。
  const row = await platform.harnessInstance.commit(
    async (tx) =>
      await threadsOf().applyThread(tx, conversationIdOf(cid), { botId, kind, title: '会话种类', taskId }),
    BACKGROUND_CONTEXT,
  );
  threadsOf().recordThread(row);
  return cid;
}

function threadsOf(): import('../src/runtime/threads.js').ThreadService {
  return (platform as unknown as { threads: import('../src/runtime/threads.js').ThreadService }).threads;
}

async function sendMessage(botId: string, text: string, threadId?: string): Promise<{ status: number; data: any }> {
  return await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text,
    ...(threadId ? { threadId } : {}),
  });
}

async function waitForReply(cid: string, ...markers: string[]): Promise<any> {
  return await waitFor(async () => {
    const res = await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`);
    const entries = Array.isArray(res.data?.entries) ? res.data.entries : [];
    const hit = entries.find(
      (entry: any) =>
        entry.role === 'assistant' && markers.every((marker) => String(entry.text).includes(marker)),
    );
    if (!hit) return undefined;
    return res.data?.live?.running ? undefined : hit;
  }, `reply containing ${markers.join(' + ')} in ${cid}`);
}

test('1. strict 下 remote_bash 先弹审批卡：批准之后才执行，输出进边界，审计落库', async () => {
  writeSecurityPolicy('strict');
  useMockEnvironments();
  const fake = installFakeRemote(['MOCK_REMOTE_OK\n']);
  const bot = await createAcpBot('安全-审批');
  const dm = await platform.ensureDmThread(bot.id);
  const conversationId = String(dm.id);
  const bridge = new AcpPlatformBridge(() => (platform as any).services, { approvalWaitMs: 15_000 });
  try {
    const endpoint = bridgeEndpoint(await bridge.getOrCreateSessionServer({ botId: bot.id, conversationId, sessionKind: 'dm' }));
    const pending = callTool(endpoint, 'remote_bash', { machine: 'mock-prod', command: 'uptime' });
    const approval = await waitFor(() => pendingApprovalOf(conversationId), 'approval card for remote_bash');
    assert.equal(approval.tool, 'remote_bash');
    assert.equal(approval.capability, 'shell');
    assert.equal(approval.args.command, 'uptime');
    assert.deepEqual(fake.calls, [], '批准之前一条命令都不能跑');

    await decideApproval(approval.id, 'allow');
    const result = await pending;
    assert.equal(result.status, 200);
    assert.equal(result.isError, false);
    assert.ok(result.text.includes('MOCK_REMOTE_OK'), result.text);
    assert.ok(result.text.includes('source="remote_bash"'), result.text);
    assert.deepEqual(fake.calls, ['uptime']);

    const audit = services.db
      .listAudit(200)
      .find((row) => row.tool === 'remote_bash' && row.decision === 'allow' && row.detail.includes('审批后执行'));
    assert.ok(audit, '执行之后应有一行审计');
    assert.equal(audit.capability, 'shell');
    assert.equal(audit.conversationId, conversationId);
  } finally {
    await bridge.dispose();
    restoreFakeRemote();
  }
});

test('2. 用户拒绝：命令不执行，模型拿到明确的拒绝文本', async () => {
  writeSecurityPolicy('strict');
  useMockEnvironments();
  const fake = installFakeRemote();
  const bot = await createAcpBot('安全-拒绝');
  const dm = await platform.ensureDmThread(bot.id);
  const conversationId = String(dm.id);
  const bridge = new AcpPlatformBridge(() => (platform as any).services, { approvalWaitMs: 15_000 });
  try {
    const endpoint = bridgeEndpoint(await bridge.getOrCreateSessionServer({ botId: bot.id, conversationId, sessionKind: 'dm' }));
    // 危险命令在 strict 下会被规则直接 deny（不弹卡），所以这里用一条普通命令验证“人拒绝”这条分支。
    const pending = callTool(endpoint, 'remote_bash', { machine: 'mock-prod', command: 'uptime' });
    const approval = await waitFor(() => pendingApprovalOf(conversationId), 'approval card');
    await decideApproval(approval.id, 'deny');
    const result = await pending;
    assert.equal(result.isError, true);
    assert.ok(result.text.includes('用户拒绝了这次远程命令'), result.text);
    assert.deepEqual(fake.calls, [], '拒绝之后命令不能执行');
  } finally {
    await bridge.dispose();
    restoreFakeRemote();
  }
});

test('3. 审批等不到人：超时按拒绝处理、卡片撤回，命令不执行', async () => {
  writeSecurityPolicy('strict');
  useMockEnvironments();
  const fake = installFakeRemote();
  const bot = await createAcpBot('安全-超时');
  const dm = await platform.ensureDmThread(bot.id);
  const conversationId = String(dm.id);
  const bridge = new AcpPlatformBridge(() => (platform as any).services, { approvalWaitMs: 300 });
  try {
    const endpoint = bridgeEndpoint(await bridge.getOrCreateSessionServer({ botId: bot.id, conversationId, sessionKind: 'dm' }));
    const started = Date.now();
    const result = await callTool(endpoint, 'remote_bash', { machine: 'mock-prod', command: 'uptime' });
    assert.ok(Date.now() - started >= 250, '确实等过审批窗口');
    assert.equal(result.isError, true);
    assert.ok(result.text.includes('等待用户审批超过'), result.text);
    assert.deepEqual(fake.calls, []);
    assert.equal(await pendingApprovalOf(conversationId), undefined, '超时后不能留一张还挂着的卡');
    const rows = services.db.listApprovals().filter((row) => row.conversationId === conversationId);
    assert.ok(rows.length >= 1);
    assert.ok(rows.every((row) => row.status !== 'pending'));
  } finally {
    await bridge.dispose();
    restoreFakeRemote();
  }
});

test('4. 未知机器 / 已停用机器：不弹卡，直接报错', async () => {
  writeSecurityPolicy('strict');
  useMockEnvironments();
  const fake = installFakeRemote();
  const bot = await createAcpBot('安全-机器');
  const dm = await platform.ensureDmThread(bot.id);
  const conversationId = String(dm.id);
  const bridge = new AcpPlatformBridge(() => (platform as any).services, { approvalWaitMs: 5_000 });
  try {
    const endpoint = bridgeEndpoint(await bridge.getOrCreateSessionServer({ botId: bot.id, conversationId, sessionKind: 'dm' }));
    const unknown = await callTool(endpoint, 'remote_bash', { machine: 'no-such-machine', command: 'uptime' });
    assert.equal(unknown.isError, true);
    assert.ok(unknown.text.includes('未找到远程机器环境'), unknown.text);

    const disabled = await callTool(endpoint, 'remote_bash', { machine: 'mock-disabled', command: 'uptime' });
    assert.equal(disabled.isError, true);
    assert.ok(disabled.text.includes('已停用'), disabled.text);

    assert.equal(await pendingApprovalOf(conversationId), undefined, '注定失败的调用不该弹卡');
    assert.deepEqual(fake.calls, []);
  } finally {
    await bridge.dispose();
    restoreFakeRemote();
  }
});

test('5. 远端输出按 32–64KB 截断，并明写总量与被省掉的字节数', async () => {
  useMockEnvironments();
  const huge = `${'a'.repeat(3_000)}\n`;
  const outputs = Array.from({ length: 120 }, () => huge); // 360,000 字节
  const total = outputs.reduce((sum, chunk) => sum + Buffer.byteLength(chunk), 0);
  const fake = installFakeRemote(outputs);

  const captured = createRemoteOutputCapture(4096);
  for (const chunk of outputs) captured.push(chunk);
  const bounded = captured.result();
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.totalBytes, total);
  assert.ok(bounded.text.includes('中间省略'), bounded.text.slice(0, 120));
  assert.ok(Buffer.byteLength(bounded.text) <= 4096 + 64, '正文不超过窗口');

  let streamed = 0;
  const res = await executeRemoteBash({
    services: services as never,
    conversationId: 'output-check',
    machine: 'mock-prod',
    command: 'yes',
    maxOutputBytes: 8 * 1024,
    onOutput: (chunk) => {
      streamed += Buffer.byteLength(chunk);
    },
  });
  assert.equal(streamed, total, '流式回调仍然收到全部字节（窗口只裁进模型的那份）');
  assert.ok(res.text.includes('远端输出已截断'), res.text.slice(0, 200));
  assert.ok(res.text.includes(`共 ${total} 字节`), res.text.slice(0, 200));
  assert.ok(Buffer.byteLength(res.text) < total, '截断后的正文必须比原始输出小');
  assert.equal(res.isError, undefined);
  assert.equal(REMOTE_OUTPUT_MAX_BYTES, 20 * 1024);
  assert.deepEqual(fake.calls, ['yes']);
  restoreFakeRemote();
});

test('6. 桥 token：坏 token 401、撤销后 401、到期轮换后旧 token 失效', async () => {
  writeSecurityPolicy('standard');
  const bot = await createAcpBot('安全-token');
  const dm = await platform.ensureDmThread(bot.id);
  const conversationId = String(dm.id);
  // `tokenTtlMs` 不是随便写的小数：热会话的**复用窗口**是 `tokenTtlMs / 2`（`tokenRotateAfterMs`），
  // 原值 120ms 把这个窗口压到了 60ms——两边的断言中间夹着 HTTP 往返，在慢机器上（dev-vps 4 vCPU +
  // 8 路并发）会跨过轮换点，于是「不该换 token 却换了」红掉。取 800ms 后窗口 400ms、有效期 800ms，
  // 仍然远短于真实 TTL（`BRIDGE_TOKEN_TTL_MS`），断言本身一条没放松。
  const bridge = new AcpPlatformBridge(() => (platform as any).services, { tokenTtlMs: 800 });
  try {
    const first = bridgeEndpoint(await bridge.getOrCreateSessionServer({ botId: bot.id, conversationId, sessionKind: 'dm' }));
    assert.equal((await listTools(first)).status, 200);
    assert.equal((await listTools(first, 'not-a-real-token')).status, 401);

    // 没到轮换点：热会话复用同一枚 token（MCP 子进程的 env 不会被换掉）。
    // 紧挨着取第二次、中间不插 HTTP：这一对调用是进程内操作，不能拿网络往返去赌时间窗。
    const second = bridgeEndpoint(await bridge.getOrCreateSessionServer({ botId: bot.id, conversationId, sessionKind: 'dm' }));
    assert.equal(second.token, first.token, '还没到轮换点却换了 token');

    // 过了轮换点：发新 token，旧 token 到期即失效。等待时间明显长于轮换点（400ms），不靠「前面几个请求足够慢」。
    await new Promise((resolve) => setTimeout(resolve, 500));
    const rotated = bridgeEndpoint(await bridge.getOrCreateSessionServer({ botId: bot.id, conversationId, sessionKind: 'dm' }));
    assert.notEqual(rotated.token, first.token, '到期后应换一枚');
    assert.equal((await listTools(rotated)).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal((await listTools(rotated)).status, 401, '到期即失效');
    assert.equal((await listTools(first)).status, 401);

    // 撤销（reset 会话走的就是这条路）立刻失效。
    const fresh = bridgeEndpoint(await bridge.getOrCreateSessionServer({ botId: bot.id, conversationId, sessionKind: 'dm' }));
    assert.equal((await listTools(fresh)).status, 200);
    bridge.revokeConversation(conversationId);
    assert.equal((await listTools(fresh)).status, 401);
  } finally {
    await bridge.dispose();
  }
});

test('7. 工单会话里插话（含同轮并发）：模型拿不到 DM 工具', async () => {
  writeSecurityPolicy('open');
  await setupFakeAgent('fake-security');
  const bot = await createAcpBot('安全-工单会话', 'fake-security');
  const threadId = await createSessionThread(bot.id, '9001');

  const first = await sendMessage(bot.id, 'LIST_MCP_TOOLS 第一条', threadId);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  // 第二句在第一轮还没跑完时就发：它进的是同一个 run 的队列（并发插话），身份不能因此变成 dm。
  const second = await sendMessage(bot.id, 'LIST_MCP_TOOLS 第二条', threadId);
  assert.equal(second.status, 200);

  const reply1 = await waitForReply(threadId, 'MCP_TOOLS=[', '第一条');
  const tools1 = /MCP_TOOLS=\[([^\]]*)\]/.exec(String(reply1.text))?.[1]?.split(',') ?? [];
  assert.ok(tools1.includes('report_to_user'), `工单会话保留 report_to_user：${tools1.join(',')}`);
  for (const forbidden of [
    'assign_task',
    'spawn_subagent',
    'send_message',
    'message_task',
    'cancel_task',
    'routine_create',
    'swarm',
    'swarm_post',
    'swarm_read',
    'swarm_status',
  ]) {
    assert.equal(tools1.includes(forbidden), false, `${forbidden} 不该出现在工单会话里`);
  }

  // 第二条是新的一轮（run 已经结束）：种类按会话文档重新算，同样不能退回 dm。
  const reply2 = await waitForReply(threadId, 'MCP_TOOLS=[', '第二条');
  const tools2 = /MCP_TOOLS=\[([^\]]*)\]/.exec(String(reply2.text))?.[1]?.split(',') ?? [];
  assert.equal(tools2.includes('spawn_subagent'), false);
  assert.equal(tools2.includes('assign_task'), false);
});

test('8. 分身会话里 CALL spawn_subagent 被拒（分身不能再开分身）', async () => {
  writeSecurityPolicy('open');
  await setupFakeAgent('fake-security-2');
  const bot = await createAcpBot('安全-分身会话', 'fake-security-2');
  const threadId = await createSessionThread(bot.id, 'sa-stale-1');

  const res = await sendMessage(bot.id, 'CALL_MCP:spawn_subagent:{"spec":"x"}', threadId);
  assert.equal(res.status, 200);
  const reply = await waitForReply(threadId, 'MCP_RESULT[spawn_subagent]');
  assert.ok(String(reply.text).includes('分身会话里不能再开分身'), String(reply.text).slice(0, 400));
});

test('9. 别的 Bot 的 threadId 不能借道发消息：400 + thread_bot_mismatch', async () => {
  await setupFakeAgent('fake-security-3');
  const owner = await createAcpBot('安全-会话主人', 'fake-security-3');
  const intruder = await createAcpBot('安全-借道者', 'fake-security-3');
  const dm = await platform.ensureDmThread(owner.id);

  const res = await sendMessage(intruder.id, 'hello', String(dm.id));
  assert.equal(res.status, 400, JSON.stringify(res.data));
  assert.equal(res.data.code, 'thread_bot_mismatch');

  const own = await sendMessage(intruder.id, 'LIST_MCP_TOOLS', undefined);
  assert.equal(own.status, 200, JSON.stringify(own.data));
});

test('10. 重置会话：桥 token 立刻失效（reset 走的就是 revokeConversation）', async () => {
  writeSecurityPolicy('open');
  await setupFakeAgent('fake-security-4');
  const bot = await createAcpBot('安全-重置', 'fake-security-4');
  const dm = await platform.ensureDmThread(bot.id);
  const conversationId = String(dm.id);
  const bridge = (platform as any).conversations.acpDirect.bridge as InstanceType<typeof AcpPlatformBridge>;
  assert.ok(bridge, 'ACP runner 应该带着桥');
  const endpoint = bridgeEndpoint(
    await bridge.getOrCreateSessionServer({ botId: bot.id, conversationId, sessionKind: 'dm' }),
  );
  assert.equal((await listTools(endpoint)).status, 200);

  const reset = await apiJson('POST', `/api/threads/${encodeURIComponent(conversationId)}/reset`, {});
  assert.equal(reset.status, 200, JSON.stringify(reset.data));
  assert.equal((await listTools(endpoint)).status, 401, '重置之后旧 token 不能再用来调工具');
});

test('11. Swarm 成员会话调 followup / platform / ext 工具：用对应的 Swarm 拒绝文案；其它会话种类不回归', async () => {
  // 桥不向任何会话暴露这三类原生工具（不在 allowedToolsForKind 里），但 /tools/call 能直接点名——
  // 拒绝文案必须落到 session-kind 里与原生会话一致的那三条具体文案，而不是泛化的「不支持调用工具」。
  const bot = { id: 'bot-1', name: '安全-文案' };
  const stubServices = { store: { getBot: (id: string) => (id === bot.id ? bot : undefined) } };
  const deps = {
    getServices: () => stubServices as never,
    options: {},
    remoteBash: {} as never,
  };
  const swarmCtx = { botId: bot.id, conversationId: 'cid-copy', sessionKind: 'swarm' as const };

  for (const name of ['followup_set', 'followup_cancel', 'followup_list']) {
    const res = await dispatchBridgeTool(deps, swarmCtx, name, {});
    assert.equal(res.isError, true, `${name} 应被拒`);
    assert.equal(res.text, SWARM_FOLLOWUP_REFUSAL, `${name} 应拿到跟进提醒的 Swarm 拒绝文案`);
    assert.ok(res.text.includes('@coordinator'), `${name}: ${res.text}`);
  }
  const platformRes = await dispatchBridgeTool(deps, swarmCtx, 'platform', { action: 'bots.list' });
  assert.equal(platformRes.isError, true);
  assert.equal(platformRes.text, SWARM_PLATFORM_REFUSAL, 'platform 应拿到平台管理接口的 Swarm 拒绝文案');
  for (const name of ['ext_inspect', 'ext_save', 'ext_test', 'ext_apply', 'ext_manage']) {
    const res = await dispatchBridgeTool(deps, swarmCtx, name, {});
    assert.equal(res.isError, true, `${name} 应被拒`);
    assert.equal(res.text, SWARM_EXT_REFUSAL, `${name} 应拿到功能扩展的 Swarm 拒绝文案`);
    assert.ok(res.text.includes('@coordinator'), `${name}: ${res.text}`);
  }

  // 既有的 Swarm 文案不受影响（防止新分支把旧分支遮掉）。
  assert.equal(
    (await dispatchBridgeTool(deps, swarmCtx, 'report_to_user', { text: 'x' })).text,
    SWARM_REPORT_TO_USER_REFUSAL,
  );
  assert.equal((await dispatchBridgeTool(deps, swarmCtx, 'cancel_task', { id: 't1' })).text, SWARM_CANCEL_REFUSAL);

  // 其它会话种类不回归：ext_* 仍是泛化拒绝文本（platform 已开放，见 acp-platform-admin.test.ts）；subagent/routine 的 followup 写入用对应提示。
  const managedTools = [
    'ext_inspect',
    'ext_save',
    'ext_test',
    'ext_apply',
    'ext_manage',
  ];
  for (const sessionKind of ['dm', 'assignment', 'subagent', 'routine'] as const) {
    for (const name of managedTools) {
      const res = await dispatchBridgeTool(
        deps,
        { botId: bot.id, conversationId: 'cid-copy', sessionKind },
        name,
        {},
      );
      assert.equal(res.isError, true, `${sessionKind}/${name} 应被拒`);
      assert.equal(res.text, `Error: 当前会话（${sessionKind}）不支持调用工具 ${name}`);
    }
  }
  for (const sessionKind of ['subagent', 'routine'] as const) {
    for (const name of ['followup_set', 'followup_cancel'] as const) {
      const res = await dispatchBridgeTool(
        deps,
        { botId: bot.id, conversationId: 'cid-copy', sessionKind },
        name,
        {},
      );
      assert.equal(res.isError, true, `${sessionKind}/${name} 应被拒`);
      assert.equal(res.text, '分身或定时任务会话不支持设置跟进提醒，请在主对话或任务会话中使用。');
    }
  }
});
