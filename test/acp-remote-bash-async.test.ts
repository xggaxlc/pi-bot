import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-remote-async-'));
const dataDir = path.join(testDir, 'data');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { AcpPlatformBridge } = await import('../src/runtime/acp-platform-bridge.js');
const { saveEnvironments } = await import('../src/domain/environments.js');

const stdioPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../src/runtime/acp-mcp-stdio.mjs',
);

await platform.ready;

const services = (platform as unknown as {
  services: {
    db: typeof platform.db;
    environmentsPool: { getRemoteExecutionEnv: (cfg: unknown) => unknown };
  };
}).services;
const origGetRemote = services.environmentsPool.getRemoteExecutionEnv.bind(services.environmentsPool);

after(async () => {
  services.environmentsPool.getRemoteExecutionEnv = origGetRemote;
  saveEnvironments({});
  await platform.stop();
  fs.rmSync(testDir, { recursive: true, force: true });
});

function writeSecurityPolicy(preset: 'strict' | 'standard' | 'open'): void {
  fs.writeFileSync(path.join(dataDir, 'security.yaml'), `preset: ${preset}\n`);
}

function useMockEnv(): void {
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
  });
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

async function createBot(name: string): Promise<{ id: string }> {
  const res = await apiJson('POST', '/api/bots', { name });
  assert.equal(res.status, 200);
  return { id: res.data.id as string };
}

function bridgeEndpoint(spec: { env: Array<{ name: string; value: string }> }): { url: string; token: string } {
  const url = spec.env.find((e) => e.name === 'PI_BOT_ACP_MCP_URL')?.value ?? '';
  const token = spec.env.find((e) => e.name === 'PI_BOT_ACP_MCP_TOKEN')?.value ?? '';
  assert.ok(url && token);
  return { url, token };
}

async function callTool(
  endpoint: { url: string; token: string },
  name: string,
  args: Record<string, unknown>,
): Promise<{ status: number; text: string; isError: boolean }> {
  const res = await fetch(`${endpoint.url}/tools/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${endpoint.token}` },
    body: JSON.stringify({ name, arguments: args }),
  });
  const body = (await res.json()) as { text?: string; isError?: boolean };
  return { status: res.status, text: body.text ?? '', isError: body.isError === true };
}

async function waitFor<T>(check: () => T | Promise<T>, label: string, timeoutMs = 10_000): Promise<Exclude<T, false | undefined>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val as Exclude<T, false | undefined>;
    await delay(25);
  }
  throw new Error(`waitFor timed out: ${label}`);
}

function pendingApprovalOf(conversationId: string) {
  return services.db
    .listApprovals('pending')
    .find((row) => row.conversationId === conversationId);
}

function extractJobId(text: string): string {
  const match = text.match(/\bjobId:\s*(rj_[0-9a-f]+)/);
  assert.ok(match?.[1], `期望输出包含 jobId，实际为:\n${text}`);
  return match[1];
}

test('1. 短耗时 remote_bash 在同步窗口内直接返回完整结果，不产生额外接力轮次', async () => {
  writeSecurityPolicy('open');
  useMockEnv();
  services.environmentsPool.getRemoteExecutionEnv = () => ({
    exec: async (_cmd: string, opts: { onOutput?: (s: string) => void }) => {
      await delay(20);
      opts?.onOutput?.('FAST_DONE\n');
      return { ok: true, value: { exitCode: 0 } };
    },
  });

  const bot = await createBot('快命令-直返');
  const dm = await platform.ensureDmThread(bot.id);
  const bridge = new AcpPlatformBridge(() => services as never, { remoteSyncWaitMs: 400 });
  try {
    const endpoint = bridgeEndpoint(
      await bridge.getOrCreateSessionServer({ botId: bot.id, conversationId: String(dm.id), sessionKind: 'dm' }),
    );
    const res = await callTool(endpoint, 'remote_bash', { machine: 'mock-prod', command: 'echo hi' });
    assert.equal(res.status, 200);
    assert.equal(res.isError, false, res.text);
    assert.ok(res.text.includes('FAST_DONE'));
    assert.ok(res.text.includes('source="remote_bash"'));
    assert.ok(!res.text.includes('jobId:'));
  } finally {
    await bridge.dispose();
  }
});

test('2. 长命令超出同步窗口后转后台托管并返 jobId + 尾部预览，wait 接力拿到完整结果与审计', async () => {
  writeSecurityPolicy('open');
  useMockEnv();
  let finishExec!: (res: { ok: true; value: { exitCode: number } }) => void;
  services.environmentsPool.getRemoteExecutionEnv = () => ({
    exec: async (_cmd: string, opts: { onOutput?: (s: string) => void }) => {
      opts?.onOutput?.('PARTIAL_HEAD_OUTPUT\n');
      const outcome = await new Promise<{ ok: true; value: { exitCode: number } }>((resolve) => {
        finishExec = resolve;
      });
      opts?.onOutput?.('FINAL_TAIL_OUTPUT\n');
      return outcome;
    },
  });

  const bot = await createBot('长命令-接力');
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);
  const bridge = new AcpPlatformBridge(() => services as never, { remoteSyncWaitMs: 90 });
  try {
    const endpoint = bridgeEndpoint(
      await bridge.getOrCreateSessionServer({ botId: bot.id, conversationId: cid, sessionKind: 'dm' }),
    );
    const first = await callTool(endpoint, 'remote_bash', {
      machine: 'mock-prod',
      command: 'npm test --very-slow',
    });
    assert.equal(first.status, 200);
    assert.equal(first.isError, false, first.text);
    assert.ok(first.text.includes('状态: running'));
    assert.ok(first.text.includes('PARTIAL_HEAD_OUTPUT'));
    assert.ok(first.text.includes('source="remote_bash"'));
    const jobId = extractJobId(first.text);

    // status 立刻返回当前进度，不阻塞一个新窗口
    const statusRes = await callTool(endpoint, 'remote_bash', { jobId, action: 'status' });
    assert.equal(statusRes.status, 200);
    assert.ok(statusRes.text.includes('状态: running'));

    // 开始 wait 接力窗口，并在途中让后台远端命令结束
    const waiting = callTool(endpoint, 'remote_bash', { jobId, action: 'wait' });
    await delay(30);
    finishExec({ ok: true, value: { exitCode: 0 } });
    const doneRes = await waiting;
    assert.equal(doneRes.status, 200);
    assert.equal(doneRes.isError, false, doneRes.text);
    assert.ok(doneRes.text.includes('PARTIAL_HEAD_OUTPUT'));
    assert.ok(doneRes.text.includes('FINAL_TAIL_OUTPUT'));
    assert.ok(!doneRes.text.includes('状态: running'));

    const audit = services.db
      .listAudit(50)
      .find((row) => row.conversationId === cid && row.tool === 'remote_bash' && row.detail.includes('npm test --very-slow'));
    assert.ok(audit, '托管完成后应正常写审计记录');
  } finally {
    await bridge.dispose();
  }
});

test('3. strict 下用户慢点审批超出同步窗口先返回 waiting_approval，批准后后台续跑并用 wait 拿结果', async () => {
  writeSecurityPolicy('strict');
  useMockEnv();
  const execCalls: string[] = [];
  services.environmentsPool.getRemoteExecutionEnv = () => ({
    exec: async (cmd: string, opts: { onOutput?: (s: string) => void }) => {
      execCalls.push(cmd);
      opts?.onOutput?.('AFTER_DELAYED_APPROVAL_OK\n');
      return { ok: true, value: { exitCode: 0 } };
    },
  });

  const bot = await createBot('慢审批-接力');
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);
  const bridge = new AcpPlatformBridge(() => services as never, {
    remoteSyncWaitMs: 500,
    approvalWaitMs: 5_000,
  });
  try {
    const endpoint = bridgeEndpoint(
      await bridge.getOrCreateSessionServer({ botId: bot.id, conversationId: cid, sessionKind: 'dm' }),
    );
    const first = await callTool(endpoint, 'remote_bash', { machine: 'mock-prod', command: 'uptime' });
    assert.equal(first.status, 200);
    assert.equal(first.isError, false, first.text);
    assert.ok(first.text.includes('状态: waiting_approval'));
    const jobId = extractJobId(first.text);

    // 超过同步窗口后审批卡仍保留在待批状态，命令尚未执行
    const card = await waitFor(() => pendingApprovalOf(cid), 'pending approval preserved');
    assert.deepEqual(execCalls, []);

    const decRes = await apiJson('POST', `/api/approvals/${card.id}`, { decision: 'allow' });
    assert.equal(decRes.status, 200);

    const finalRes = await callTool(endpoint, 'remote_bash', { jobId, action: 'wait' });
    assert.equal(finalRes.status, 200);
    assert.equal(finalRes.isError, false, finalRes.text);
    assert.ok(finalRes.text.includes('AFTER_DELAYED_APPROVAL_OK'), finalRes.text);
    assert.deepEqual(execCalls, ['uptime']);
  } finally {
    await bridge.dispose();
  }
});

test('4. 跨会话隔离禁止窥探他人 jobId，action=cancel 终止远端 AbortSignal', async () => {
  writeSecurityPolicy('open');
  useMockEnv();
  let capturedSignal: AbortSignal | undefined;
  services.environmentsPool.getRemoteExecutionEnv = () => ({
    exec: async (_cmd: string, _opts: unknown, ctx?: { abortSignal?: AbortSignal }) => {
      capturedSignal = ctx?.abortSignal;
      await new Promise<void>(() => {});
      return { ok: true, value: { exitCode: 0 } };
    },
  });

  const botA = await createBot('会话隔离-A');
  const botB = await createBot('会话隔离-B');
  const dmA = await platform.ensureDmThread(botA.id);
  const dmB = await platform.ensureDmThread(botB.id);
  const bridge = new AcpPlatformBridge(() => services as never, { remoteSyncWaitMs: 70 });

  try {
    const epA = bridgeEndpoint(
      await bridge.getOrCreateSessionServer({ botId: botA.id, conversationId: String(dmA.id), sessionKind: 'dm' }),
    );
    const epB = bridgeEndpoint(
      await bridge.getOrCreateSessionServer({ botId: botB.id, conversationId: String(dmB.id), sessionKind: 'dm' }),
    );

    const started = await callTool(epA, 'remote_bash', { machine: 'mock-prod', command: 'sleep 999' });
    const jobId = extractJobId(started.text);

    // 另一会话不可查、等或取消
    const foreignStatus = await callTool(epB, 'remote_bash', { jobId, action: 'status' });
    assert.equal(foreignStatus.isError, true);
    assert.ok(foreignStatus.text.includes('未找到属于当前会话的后台远程任务'));

    const cancelled = await callTool(epA, 'remote_bash', { jobId, action: 'cancel' });
    assert.equal(cancelled.isError, false);
    assert.ok(cancelled.text.includes('已取消后台远程任务'));
    assert.equal(capturedSignal?.aborted, true, '取消应把 abortSignal 透传给 remoteEnv.exec');

    const afterCancel = await callTool(epA, 'remote_bash', { jobId, action: 'status' });
    assert.equal(afterCancel.isError, true);
    assert.ok(afterCancel.text.includes('已取消'));
  } finally {
    await bridge.dispose();
  }
});

test('5. trackTurnAbort 停止与 revokeConversation 自动中止在途后台任务并撤回审批卡', async () => {
  writeSecurityPolicy('strict');
  useMockEnv();
  let execSignal: AbortSignal | undefined;
  services.environmentsPool.getRemoteExecutionEnv = () => ({
    exec: async (_cmd: string, _opts: unknown, ctx?: { abortSignal?: AbortSignal }) => {
      execSignal = ctx?.abortSignal;
      await new Promise<void>(() => {});
      return { ok: true, value: { exitCode: 0 } };
    },
  });

  const bot = await createBot('停止联动');
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);
  const bridge = new AcpPlatformBridge(() => services as never, {
    remoteSyncWaitMs: 70,
    approvalWaitMs: 5_000,
  });

  try {
    const turnAbort = new AbortController();
    bridge.trackTurnAbort(cid, turnAbort.signal);
    const ep = bridgeEndpoint(
      await bridge.getOrCreateSessionServer({ botId: bot.id, conversationId: cid, sessionKind: 'dm' }),
    );

    const pendingApprovalRun = await callTool(ep, 'remote_bash', { machine: 'mock-prod', command: 'uptime' });
    const approvalJobId = extractJobId(pendingApprovalRun.text);
    const card = await waitFor(() => pendingApprovalOf(cid), 'pending approval before abort');
    assert.ok(card);

    // 模拟点击停止按钮触发本轮 abort：立即撤回审批卡并中止后台任务
    turnAbort.abort();
    await delay(40);
    assert.equal(pendingApprovalOf(cid), undefined, '本轮中止应撤回挂着的审批卡');
    const postAbortStatus = await callTool(ep, 'remote_bash', { jobId: approvalJobId, action: 'status' });
    assert.equal(postAbortStatus.isError, true);

    bridge.clearTurnAbort(cid, turnAbort.signal);

    // 再切到 open 策略跑一条长执行任务，验证 revokeConversation 也能终止远端执行
    writeSecurityPolicy('open');
    const runningTurn = await callTool(ep, 'remote_bash', { machine: 'mock-prod', command: 'tail -f log' });
    assert.ok(runningTurn.text.includes('状态: running'));
    assert.equal(execSignal?.aborted, false);

    bridge.revokeConversation(cid);
    await delay(30);
    assert.equal(execSignal?.aborted, true, 'revokeConversation 应终止运行中的远端命令');
  } finally {
    await bridge.dispose();
  }
});

test('6. acp-mcp-stdio 并发派发：慢 remote_bash 不阻塞同会话的 list_bots 响应', async () => {
  writeSecurityPolicy('open');
  useMockEnv();
  let releaseSlowExec!: () => void;
  const slowExecStarted = new Promise<void>((resolveStarted) => {
    services.environmentsPool.getRemoteExecutionEnv = () => ({
      exec: async (_cmd: string, opts: { onOutput?: (s: string) => void }) => {
        resolveStarted();
        await new Promise<void>((resolveDone) => {
          releaseSlowExec = resolveDone;
        });
        opts?.onOutput?.('STDIO_SLOW_DONE\n');
        return { ok: true, value: { exitCode: 0 } };
      },
    });
  });

  const bot = await createBot('MCP并发测试');
  const dm = await platform.ensureDmThread(bot.id);
  const bridge = new AcpPlatformBridge(() => services as never, { remoteSyncWaitMs: 5_000 });
  const spec = await bridge.getOrCreateSessionServer({
    botId: bot.id,
    conversationId: String(dm.id),
    sessionKind: 'dm',
  });
  const endpoint = bridgeEndpoint(spec);

  const child = spawn(process.execPath, [stdioPath], {
    env: {
      ...process.env,
      PI_BOT_ACP_MCP_URL: endpoint.url,
      PI_BOT_ACP_MCP_TOKEN: endpoint.token,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const replies = new Map<number, (msg: any) => void>();
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && replies.has(msg.id)) {
      const fn = replies.get(msg.id)!;
      replies.delete(msg.id);
      fn(msg);
    }
  });

  const sendRpc = (id: number, method: string, params: Record<string, unknown>) =>
    new Promise<any>((resolve) => {
      replies.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const init = await sendRpc(1, 'initialize', { protocolVersion: '2025-11-25' });
    assert.ok(init.result?.serverInfo?.name === 'pibot-platform');

    // 先发一条卡住的慢 remote_bash (id=2)，等它开始执行后再发 list_bots (id=3)
    const slowPromise = sendRpc(2, 'tools/call', {
      name: 'remote_bash',
      arguments: { machine: 'mock-prod', command: 'slow-work' },
    });
    await slowExecStarted;

    let slowFinished = false;
    void slowPromise.then(() => {
      slowFinished = true;
    });

    const listBotsReply = await sendRpc(3, 'tools/call', {
      name: 'list_bots',
      arguments: {},
    });
    assert.equal(slowFinished, false, 'list_bots 必须在慢 remote_bash 结束前先返回');
    assert.ok(String(listBotsReply.result?.content?.[0]?.text ?? '').includes(bot.id));

    releaseSlowExec();
    const slowReply = await slowPromise;
    assert.ok(String(slowReply.result?.content?.[0]?.text ?? '').includes('STDIO_SLOW_DONE'));
  } finally {
    rl.close();
    child.stdin.end();
    child.kill('SIGTERM');
    await bridge.dispose();
  }
});
