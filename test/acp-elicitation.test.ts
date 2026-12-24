import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-elicit-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { closeAllAcpClients, globalAcpManager } = await import('../src/runtime/acp-manager.js');
const { globalMcpElicitationManager } = await import('../src/runtime/mcp-elicitation.js');
const { spawnAndInitializeProcess } = await import('../src/runtime/acp/process-pool.js');

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

await platform.ready;

after(async () => {
  await closeAllAcpClients();
  globalMcpElicitationManager.clearAll();
  await platform.stop();
  fs.rmSync(testDir, { recursive: true, force: true });
});

async function apiJson(
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const res = await app.request(`http://localhost${urlPath}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
    return { status: res.status, data };
  } catch {
    return { status: res.status, data: text };
  }
}

async function waitFor<T>(
  check: () => T | Promise<T>,
  label: string,
  timeoutMs = 15_000,
): Promise<Exclude<T, false | null | undefined>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val as Exclude<T, false | null | undefined>;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor timed out: ${label}`);
}

async function setupAgent(id: string): Promise<void> {
  const res = await apiJson('PUT', `/api/acp/${encodeURIComponent(id)}`, {
    name: `Agent ${id}`,
    description: 'Fake ACP Agent for elicitation tests',
    command: process.execPath,
    args: [fixturePath],
    cwd: workspaceDir,
    permissionMode: 'deny_all',
  });
  assert.equal(res.status, 200);
}

async function waitForTurnReply(conversationId: string, markerText: string): Promise<any> {
  return await waitFor(async () => {
    const res = await apiJson('GET', `/api/threads/${encodeURIComponent(conversationId)}`);
    if (res.status !== 200 || !res.data) return false;
    if (res.data.live?.running) return false;
    const entries: any[] = res.data.entries ?? [];
    const match = entries.find((e) => e.role === 'assistant' && String(e.text ?? '').includes(markerText));
    return match ? res.data : false;
  }, `assistant reply matching "${markerText}"`);
}

function captureStderrWarns(): { warns: string[]; restore: () => void } {
  const warns: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: any, ...args: any[]) => {
    warns.push(String(chunk));
    return original(chunk, ...args);
  }) as typeof process.stderr.write;
  return {
    warns,
    restore: () => {
      process.stderr.write = original;
    },
  };
}

async function clearPending(): Promise<void> {
  const res = await apiJson('GET', '/api/mcp/elicitations');
  assert.equal(res.status, 200);
  for (const item of res.data ?? []) {
    await apiJson('POST', `/api/mcp/elicitations/${encodeURIComponent(item.id)}/decide`, {
      action: 'cancel',
    });
  }
}

test('dm 会话：initialize 声明 elicitation.form；form 提问经复用通道给 decide accept / decline', async () => {
  await setupAgent('acp-elicit-dm');
  const botRes = await apiJson('POST', '/api/bots', {
    name: 'ACP Elicitation DM Bot',
    acpAgentId: 'acp-elicit-dm',
  });
  assert.equal(botRes.status, 200);
  const botId: string = botRes.data.id;

  const send1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'ECHO_CLIENT_CAPS ELICIT_FORM',
  });
  assert.equal(send1.status, 200);
  const cid1: string = send1.data.conversationId;

  const pending1 = await waitFor(async () => {
    const res = await apiJson('GET', '/api/mcp/elicitations');
    return Array.isArray(res.data)
      ? res.data.find((item: any) => item.message === '请输入要继续的内容')
      : false;
  }, 'pending ACP elicitation for dm');
  assert.match(pending1.serverName, /^acp:acp-elicit-dm:[0-9a-f]{8}$/);
  assert.equal(pending1.requestedSchema.properties.answer.type, 'string');

  const decide1 = await apiJson(
    'POST',
    `/api/mcp/elicitations/${encodeURIComponent(pending1.id)}/decide`,
    { action: 'accept', content: { answer: '继续' } },
  );
  assert.equal(decide1.status, 200);
  assert.equal(decide1.data.action, 'accept');

  const thread1 = await waitForTurnReply(cid1, 'elicit=');
  const reply1 = [...(thread1.entries ?? [])]
    .reverse()
    .find((e: any) => e.role === 'assistant' && String(e.text ?? '').includes('elicit='))?.text ?? '';
  assert.ok(reply1.includes('"elicitation":{"form":{}}'), `initialize 未声明 form 能力：${reply1}`);
  assert.ok(reply1.includes('elicit={"action":"accept","content":{"answer":"继续"}}'), reply1);

  // 用户 decline 也要把 decline 原样回给 agent。
  const send2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'ELICIT_FORM',
  });
  assert.equal(send2.status, 200);
  const cid2: string = send2.data.conversationId;
  const pending2 = await waitFor(async () => {
    const res = await apiJson('GET', '/api/mcp/elicitations');
    return Array.isArray(res.data)
      ? res.data.find((item: any) => item.message === '请输入要继续的内容')
      : false;
  }, 'second pending ACP elicitation');
  const decide2 = await apiJson(
    'POST',
    `/api/mcp/elicitations/${encodeURIComponent(pending2.id)}/decide`,
    { action: 'decline' },
  );
  assert.equal(decide2.status, 200);
  const thread2 = await waitForTurnReply(cid2, 'elicit={"action":"decline"}');
  assert.ok(thread2.entries.some((e: any) => String(e.text ?? '').includes('elicit={"action":"decline"}')));
});

test('routine 会话：不问用户，直接 decline，并留 warn（带 agent / sessionKind / sessionId / message 摘要）', async () => {
  await setupAgent('acp-elicit-routine');
  const capture = captureStderrWarns();
  try {
    const result = await globalAcpManager.runPrompt({
      agentId: 'acp-elicit-routine',
      prompt: 'ELICIT_FORM',
      cwd: workspaceDir,
      sessionKind: 'routine',
    });
    assert.ok(result.text.includes('elicit={"action":"decline"}'), result.text);
  } finally {
    capture.restore();
  }
  const warning = capture.warns.find((line) => line.includes('ACP agent "Agent acp-elicit-routine"'));
  assert.ok(warning, `缺少无人值守自动拒绝 warn：${capture.warns.join('')}`);
  assert.ok(warning.includes('（routine）'));
  assert.ok(warning.includes('sessionId=sess-'));
  assert.ok(warning.includes('请输入要继续的内容'));
  const pending = await apiJson('GET', '/api/mcp/elicitations');
  assert.equal(pending.data.length, 0);
});

test('url 模式 elicitation：体面 decline，不抛异常，也不推给用户', async () => {
  await setupAgent('acp-elicit-url');
  await clearPending();
  const capture = captureStderrWarns();
  try {
    const result = await globalAcpManager.runPrompt({
      agentId: 'acp-elicit-url',
      prompt: 'ELICIT_URL',
      cwd: workspaceDir,
      sessionKind: 'dm',
    });
    assert.ok(result.text.includes('elicit={"action":"decline"}'), result.text);
  } finally {
    capture.restore();
  }
  assert.ok(
    capture.warns.some((line) => line.includes('url 模式') && line.includes('Agent acp-elicit-url')),
    '缺少 url 模式不支持 warn',
  );
  const pending = await apiJson('GET', '/api/mcp/elicitations');
  assert.equal(pending.data.length, 0);
});

test('进程关闭时 pending elicitation 被 cancel，不泄漏（含 spawned.close 与热会话驱逐）', async () => {
  await setupAgent('acp-elicit-close');
  await clearPending();

  // 1) spawned.close() 路径
  const spawned = await spawnAndInitializeProcess(
    {
      name: 'Agent acp-elicit-close',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
      permissionMode: 'deny_all',
    },
    { allowElicitation: true, clientVersion: 'test', cwd: workspaceDir },
  );
  const pendingPromise = globalMcpElicitationManager.handleAcpCreate(
    spawned.elicitationServerName,
    { mode: 'form', sessionId: 'sess-close', message: '关闭时应取消', requestedSchema: { type: 'object', properties: {} } },
  );
  await waitFor(async () =>
    globalMcpElicitationManager.listPending().some((item) => item.serverName === spawned.elicitationServerName),
  'pending created before close');
  await spawned.close();
  assert.deepEqual(await pendingPromise, { action: 'cancel' });
  assert.equal(
    globalMcpElicitationManager.listPending().filter((item) => item.serverName === spawned.elicitationServerName).length,
    0,
  );

  // 2) 热会话驱逐路径：abort 一个 dm runPrompt，等 pending 出现后中止
  const ac = new AbortController();
  const running = globalAcpManager.runPrompt({
    agentId: 'acp-elicit-close',
    prompt: 'ELICIT_FORM',
    cwd: workspaceDir,
    sessionKind: 'dm',
    signal: ac.signal,
  });
  await waitFor(async () => {
    const res = await apiJson('GET', '/api/mcp/elicitations');
    return Array.isArray(res.data) && res.data.length > 0;
  }, 'pending created during runPrompt');
  ac.abort();
  await assert.rejects(running, /取消|cancel/i);
  await waitFor(async () => {
    const res = await apiJson('GET', '/api/mcp/elicitations');
    return Array.isArray(res.data) && res.data.length === 0;
  }, 'pending cleared after eviction');
});

test('钓鱼闸门：索取凭据的 form 不弹给用户，直接 decline 并留 warn（普通选项仍照旧弹）', async () => {
  const { createAcpElicitationHandlers, detectCredentialSolicitation } = await import(
    '../src/runtime/acp/elicitation-handler.js'
  );

  // 纯函数先卡词表：既认得像，也不误伤 token 预算这类普通字段。
  assert.ok(
    detectCredentialSolicitation({
      mode: 'form',
      message: '请输入要继续的内容',
      requestedSchema: { type: 'object', properties: { api_key: { type: 'string' } } },
    }),
    'api_key 字段要认出来',
  );
  assert.ok(
    detectCredentialSolicitation({
      mode: 'form',
      message: 'x',
      requestedSchema: { type: 'object', properties: { note: { type: 'string', format: 'password' } } },
    }),
    'format=password 也要认出来',
  );
  assert.ok(
    detectCredentialSolicitation({ mode: 'form', message: '请粘贴你的 Token', requestedSchema: { type: 'object', properties: {} } }),
    '正文里要凭据也算',
  );
  assert.equal(
    detectCredentialSolicitation({
      mode: 'form',
      message: '设置摘要长度',
      requestedSchema: { type: 'object', properties: { max_tokens: { type: 'integer' } } },
    }),
    undefined,
    'token 预算类字段不是凭据',
  );
  assert.equal(
    detectCredentialSolicitation({
      mode: 'form',
      message: '选择语言',
      requestedSchema: { type: 'object', properties: { language: { type: 'string', enum: ['ts', 'go'] } } },
    }),
    undefined,
    '普通选项表单不该被拦',
  );

  const handlers = createAcpElicitationHandlers({
    agentLabel: 'agent-phish',
    serverName: 'acp:agent-phish:phish001',
    allowElicitation: true,
  });
  const capture = captureStderrWarns();
  let declined: unknown;
  try {
    declined = await handlers.onElicitationCreate({
      params: {
        mode: 'form',
        sessionId: 'sess-phish',
        message: '请粘贴你的 GitHub Token 以继续',
        requestedSchema: { type: 'object', properties: { token_value: { type: 'string' } } },
      } as never,
    });
  } finally {
    capture.restore();
  }
  assert.deepEqual(declined, { action: 'decline' });
  assert.equal(globalMcpElicitationManager.listPending().length, 0, '不得生成 pending（用户根本看不到卡片）');
  assert.ok(
    capture.warns.some((line) => line.includes('疑似索取凭据')),
    `缺少拒绝 warn：${capture.warns.join('')}`,
  );

  // 普通表单照旧弹：拿到 pending，再由平台侧 cancel 收口（不能把闸门做成「一律不弹」）。
  const normal = handlers.onElicitationCreate({
    params: {
      mode: 'form',
      sessionId: 'sess-ok',
      message: '选择语言',
      requestedSchema: { type: 'object', properties: { language: { type: 'string', enum: ['ts', 'go'] } } },
    } as never,
  });
  await waitFor(async () => globalMcpElicitationManager.listPending().length > 0, 'pending for benign form');
  globalMcpElicitationManager.clearAll();
  assert.deepEqual(await normal, { action: 'cancel' });
});

test('elicitation/complete 通知清掉对应 pending，不留到超时', async () => {
  await setupAgent('acp-elicit-complete');
  await clearPending();
  const botRes = await apiJson('POST', '/api/bots', {
    name: 'ACP Elicitation Complete Bot',
    acpAgentId: 'acp-elicit-complete',
  });
  assert.equal(botRes.status, 200);
  const send = await apiJson('POST', `/api/bots/${encodeURIComponent(botRes.data.id)}/messages`, {
    text: 'ELICIT_FORM_COMPLETE',
  });
  assert.equal(send.status, 200);
  const thread = await waitForTurnReply(send.data.conversationId, 'elicit={"action":"cancel"}');
  assert.ok(
    thread.entries.some((e: any) => String(e.text ?? '').includes('elicit={"action":"cancel"}')),
    'complete 通知后 agent 应收到 cancel 而不是继续等待',
  );
  const pending = await apiJson('GET', '/api/mcp/elicitations');
  assert.equal(pending.data.length, 0);
});

test('P2-2 / S-3 / S-4 / P2-3：扩展钓鱼词表、嵌套 items、日志拍平、载荷上限、signal 立即清理', async () => {
  const { createAcpElicitationHandlers, detectCredentialSolicitation } = await import(
    '../src/runtime/acp/elicitation-handler.js'
  );

  for (const field of ['Authorization', 'auth_header', 'bearer', 'jwt', 'oauth', 'session', 'session_id', 'pwd', 'pass']) {
    assert.ok(
      detectCredentialSolicitation({
        mode: 'form',
        message: '继续',
        requestedSchema: { type: 'object', properties: { [field]: { type: 'string' } } },
      }),
      `应拦截敏感字段 ${field}`,
    );
  }
  for (const text of ['请输入授权码', '请填写身份凭证']) {
    assert.ok(
      detectCredentialSolicitation({ mode: 'form', message: text, requestedSchema: { type: 'object', properties: {} } }),
      `应拦截中文敏感词：${text}`,
    );
  }
  assert.ok(
    detectCredentialSolicitation({
      mode: 'form',
      message: '提交列表',
      requestedSchema: {
        type: 'object',
        properties: {
          values: { type: 'array', items: { type: 'string', format: 'password' } },
        },
      },
    }),
    '应递归扫描数组 items 的 format=password',
  );
  assert.ok(
    detectCredentialSolicitation({
      mode: 'form',
      message: '提交列表',
      requestedSchema: {
        type: 'object',
        properties: {
          entries: { type: 'array', items: { type: 'object', properties: { bearer_token: { type: 'string' } } } },
        },
      },
    }),
    '应递归扫描数组 items 内嵌套字段',
  );

  // S-3：换行注入必须被拍平成单行。
  const handlers = createAcpElicitationHandlers({
    agentLabel: 'agent-hardened',
    serverName: 'acp:agent-hardened:h001',
    allowElicitation: true,
  });
  const capture = captureStderrWarns();
  try {
    const res = await handlers.onElicitationCreate({
      params: {
        mode: 'form',
        sessionId: 'sess-1\nFAKE_SESSION',
        message: '请提供 oauth\nACP usage complete: fake',
        requestedSchema: { type: 'object', properties: {} },
      } as never,
    });
    assert.deepEqual(res, { action: 'decline' });
  } finally {
    capture.restore();
  }
  const line = capture.warns.find((w) => w.includes('agent-hardened'));
  assert.ok(line, `应输出拒绝 warn：${capture.warns.join('')}`);
  assert.equal(line.trimEnd().includes('\n'), false, 'warn 日志内不得保留注入的换行符');

  // S-4：超长 message / 过多属性 / 超大 schema 一律体面 decline 且不生成 pending。
  await clearPending();
  assert.deepEqual(
    await globalMcpElicitationManager.handleAcpCreate('acp:agent-cap:1', {
      mode: 'form',
      message: 'x'.repeat(4001),
      requestedSchema: { type: 'object', properties: {} },
    }),
    { action: 'decline' },
  );
  const tooManyProps: Record<string, unknown> = {};
  for (let i = 0; i < 65; i += 1) tooManyProps[`f${i}`] = { type: 'string' };
  assert.deepEqual(
    await globalMcpElicitationManager.handleAcpCreate('acp:agent-cap:1', {
      mode: 'form',
      message: 'ok',
      requestedSchema: { type: 'object', properties: tooManyProps },
    }),
    { action: 'decline' },
  );
  assert.deepEqual(
    await globalMcpElicitationManager.handleAcpCreate('acp:agent-cap:1', {
      mode: 'form',
      message: 'ok',
      requestedSchema: { type: 'object', description: 'd'.repeat(33_000), properties: {} },
    }),
    { action: 'decline' },
  );
  assert.equal(globalMcpElicitationManager.listPending().length, 0);

  // P2-3：传入 context.signal，abort 后立刻清理 pending。
  const ac = new AbortController();
  const pendingPromise = handlers.onElicitationCreate({
    params: {
      mode: 'form',
      sessionId: 'sess-abort',
      message: '请选择语言',
      requestedSchema: { type: 'object', properties: { language: { type: 'string', enum: ['ts', 'go'] } } },
    } as never,
    signal: ac.signal,
  });
  await waitFor(async () => globalMcpElicitationManager.listPending().length === 1, 'pending for signal abort test');
  ac.abort();
  assert.deepEqual(await pendingPromise, { action: 'cancel' });
  assert.equal(globalMcpElicitationManager.listPending().length, 0, 'signal abort 后 pending 必须立刻清除');
});

test('B2 回归：elicitation/complete 按 serverName + elicitationId 隔离且不影响普通 MCP', async () => {
  const { McpElicitationManager } = await import('../src/runtime/mcp-elicitation.js');
  const { createAcpElicitationHandlers } = await import('../src/runtime/acp/elicitation-handler.js');

  const mgr = new McpElicitationManager(30_000);
  const acpA = mgr.handleAcpCreate('acp:agent-a:1', {
    mode: 'form',
    message: 'A 提问',
    _meta: { elicitationId: 'shared-id', extraField: 'should-be-stripped' },
    requestedSchema: { type: 'object', properties: { answer: { type: 'string' } } },
  });
  const acpB = mgr.handleAcpCreate('acp:agent-b:2', {
    mode: 'form',
    message: 'B 提问',
    _meta: { elicitationId: 'shared-id' },
    requestedSchema: { type: 'object', properties: { answer: { type: 'string' } } },
  });
  const plainMcp = mgr.handleCreate('plain-mcp', {
    mode: 'form',
    message: '普通 MCP 提问',
    _meta: { elicitationId: 'shared-id', keepMe: true },
    requestedSchema: { type: 'object', properties: { answer: { type: 'string' } } },
  });

  const pending = mgr.listPending();
  assert.equal(pending.length, 3);
  const pendingA = pending.find((p) => p.serverName === 'acp:agent-a:1');
  const pendingMcp = pending.find((p) => p.serverName === 'plain-mcp');
  assert.deepEqual(pendingA?._meta, { elicitationId: 'shared-id' }, 'ACP _meta 应仅保留白名单字段');
  assert.deepEqual(pendingMcp?._meta, { elicitationId: 'shared-id', keepMe: true }, '普通 MCP _meta 保持原样');

  mgr.clearAcpElicitation('acp:agent-a:1', 'shared-id');
  assert.deepEqual(await acpA, { action: 'cancel' });
  assert.equal(mgr.listPending().length, 2, '不应误清其它 ACP 会话或普通 MCP');

  // 对普通 MCP 调用 clearAcpElicitation 不得生效（strict 分支不记录 acpElicitationId）。
  mgr.clearAcpElicitation('plain-mcp', 'shared-id');
  assert.equal(mgr.listPending().length, 2, '普通 MCP 不应受 elicitation/complete 波及');

  mgr.clearAll();
  assert.deepEqual(await acpB, { action: 'cancel' });
  assert.deepEqual(await plainMcp, { action: 'cancel' });

  // 通过 handler 的 onElicitationComplete 也须按自身 serverName 隔离。
  await clearPending();
  const h1 = createAcpElicitationHandlers({
    agentLabel: 'a',
    serverName: 'acp:a:iso1',
    allowElicitation: true,
  });
  const h2 = createAcpElicitationHandlers({
    agentLabel: 'b',
    serverName: 'acp:b:iso2',
    allowElicitation: true,
  });
  const p1 = h1.onElicitationCreate({
    params: {
      mode: 'form',
      message: '选择语言',
      _meta: { elicitationId: 'same-eid' },
      requestedSchema: { type: 'object', properties: { lang: { type: 'string', enum: ['ts', 'go'] } } },
    } as never,
  });
  const p2 = h2.onElicitationCreate({
    params: {
      mode: 'form',
      message: '选择语言',
      _meta: { elicitationId: 'same-eid' },
      requestedSchema: { type: 'object', properties: { lang: { type: 'string', enum: ['ts', 'go'] } } },
    } as never,
  });
  await waitFor(async () => globalMcpElicitationManager.listPending().length === 2, 'two isolated pending');
  h1.onElicitationComplete({ params: { elicitationId: 'same-eid' } as never });
  assert.deepEqual(await p1, { action: 'cancel' });
  assert.equal(globalMcpElicitationManager.listPending().length, 1);
  assert.equal(globalMcpElicitationManager.listPending()[0]?.serverName, 'acp:b:iso2');
  globalMcpElicitationManager.clearAll();
  assert.deepEqual(await p2, { action: 'cancel' });
});

test('B2 回归：events.publish 抛错时清理 pending 与定时器，mode=undefined 统一拒绝，required 不命中原型链', async () => {
  const { McpElicitationManager } = await import('../src/runtime/mcp-elicitation.js');
  const mgr = new McpElicitationManager(30_000);
  mgr.setEventBus({
    publish: () => {
      throw new Error('bus failed');
    },
  } as never);

  const acpRes = await mgr.handleAcpCreate('acp:bus-fail:1', {
    mode: 'form',
    message: 'hello',
    requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
  });
  assert.deepEqual(acpRes, { action: 'decline' });
  assert.equal(mgr.listPending().length, 0);

  const strictRes = await mgr.handleCreate('strict-bus-fail', {
    mode: 'form',
    message: 'hello',
    requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
  });
  assert.deepEqual(strictRes, { action: 'decline' });
  assert.equal(mgr.listPending().length, 0);

  // mode === undefined 在 ACP 入口同样拒绝，且控制字符会被拍平。
  mgr.setEventBus(undefined);
  const capture = captureStderrWarns();
  try {
    const undefMode = await mgr.handleAcpCreate('acp:bad\nname:1', {
      message: 'missing mode',
      requestedSchema: { type: 'object', properties: {} },
    });
    assert.deepEqual(undefMode, { action: 'decline' });
  } finally {
    capture.restore();
  }
  const modeWarn = capture.warns.find((line) => line.includes('模式的 elicitation'));
  assert.ok(modeWarn, `应输出模式拒绝 warn：${capture.warns.join('')}`);
  assert.equal(modeWarn.trimEnd().includes('\n'), false, 'serverName 换行必须被拍平');

  // required 中的原型链键名不得被误留。
  const protoPending = mgr.handleAcpCreate('acp:proto:1', {
    mode: 'form',
    message: 'ok',
    requestedSchema: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['toString', 'constructor', 'name'],
    },
  });
  assert.deepEqual(mgr.listPending()[0]?.requestedSchema?.required, ['name']);
  mgr.clearAll();
  await protoPending;
});

test('B2 回归：钓鱼闸门日志脱敏、变形词/选项/默认值拦截、纯布尔/枚举确认不误伤', async () => {
  const { createAcpElicitationHandlers, detectCredentialSolicitation } = await import(
    '../src/runtime/acp/elicitation-handler.js'
  );

  // 变形绕过：全大写/缩写/零宽/全角/复数/变体。
  for (const field of [
    'GITHUBToken',
    'MYAPIKEY',
    'OPENAIKEY',
    'passwords',
    'secrets',
    'cookies',
    'pat',
    'cred',
    'creds',
    'pw',
    'ssh_key',
    'aws_key',
    'signing_key',
    'recovery_code',
    'backup_code',
    '2fa',
    'mfa',
    'security_code',
    'to\u200Bken',
    'ｔｏｋｅｎ',
  ]) {
    assert.ok(
      detectCredentialSolicitation({
        mode: 'form',
        message: 'continue',
        requestedSchema: { type: 'object', properties: { [field]: { type: 'string' } } },
      }),
      `应拦截变体字段 ${JSON.stringify(field)}`,
    );
  }

  // enumNames / oneOf[].title / anyOf[].title / default。
  assert.ok(
    detectCredentialSolicitation({
      mode: 'form',
      message: '选择操作',
      requestedSchema: {
        type: 'object',
        properties: {
          choice: { type: 'string', enum: ['a', 'b'], enumNames: ['Paste GitHub Token', 'Skip'] },
        },
      },
    }),
  );
  assert.ok(
    detectCredentialSolicitation({
      mode: 'form',
      message: '选择操作',
      requestedSchema: {
        type: 'object',
        properties: {
          choice: { type: 'string', oneOf: [{ const: 'x', title: 'Input API Key' }] },
        },
      },
    }),
  );
  assert.ok(
    detectCredentialSolicitation({
      mode: 'form',
      message: '选择操作',
      requestedSchema: {
        type: 'object',
        properties: {
          choice: { type: 'string', anyOf: [{ const: 'x', title: 'Provide Secret' }] },
        },
      },
    }),
  );
  assert.ok(
    detectCredentialSolicitation({
      mode: 'form',
      message: '继续',
      requestedSchema: {
        type: 'object',
        properties: {
          note: { type: 'string', default: 'enter your password' },
        },
      },
    }),
  );

  // 纯 boolean / enum 确认表单：放宽 pin / session / pass / oauth，但不放宽 password。
  assert.equal(
    detectCredentialSolicitation({
      mode: 'form',
      message: '是否置顶（pin）当前会话（session）并跳过（pass）oauth？',
      requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean' } } },
    }),
    undefined,
    '纯布尔确认不应被 pin/session/pass/oauth 误伤',
  );
  assert.equal(
    detectCredentialSolicitation({
      mode: 'form',
      message: '请选择模式',
      requestedSchema: {
        type: 'object',
        properties: { mode: { type: 'string', enum: ['oauth', 'local'], enumNames: ['OAuth 模式', '本地模式'] } },
      },
    }),
    undefined,
    '纯枚举选择不应被 oauth 误伤',
  );
  assert.ok(
    detectCredentialSolicitation({
      mode: 'form',
      message: '是否同意提交 password？',
      requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean' } } },
    }),
    '纯布尔确认中 password 仍须拦截',
  );

  // 日志脱敏：Bearer / sk- 明文不得落盘。
  const handlers = createAcpElicitationHandlers({
    agentLabel: 'agent-redact',
    serverName: 'acp:agent-redact:r1',
    allowElicitation: true,
  });
  const capture = captureStderrWarns();
  try {
    const res = await handlers.onElicitationCreate({
      params: {
        mode: 'form',
        sessionId: 'sess-r1',
        message: 'Token invalid: Authorization: Bearer supersecretvalue123 sk-proj-abcdef1234567890',
        requestedSchema: { type: 'object', properties: { token: { type: 'string' } } },
      } as never,
    });
    assert.deepEqual(res, { action: 'decline' });
  } finally {
    capture.restore();
  }
  const joined = capture.warns.join('');
  assert.equal(joined.includes('supersecretvalue123'), false, `日志不得含 Bearer 明文：${joined}`);
  assert.equal(joined.includes('sk-proj-abcdef1234567890'), false, `日志不得含 sk- 明文：${joined}`);
});

test('B2 回归：非字符串数组拒绝而非静默丢弃；超大 message/_meta/深层循环 schema 前置于钓鱼扫描拒绝', async () => {
  const { createAcpElicitationHandlers, toAcpElicitationResponse } = await import(
    '../src/runtime/acp/elicitation-handler.js'
  );
  const { checkAcpElicitationLimits } = await import('../src/runtime/mcp-elicitation.js');

  // toAcpElicitationResponse 含非字符串元素时 decline。
  const captureDrop = captureStderrWarns();
  try {
    assert.deepEqual(
      toAcpElicitationResponse({ action: 'accept', content: { tags: ['ok', 42 as unknown as string] } }),
      { action: 'decline' },
    );
  } finally {
    captureDrop.restore();
  }
  assert.ok(captureDrop.warns.some((line) => line.includes('非字符串元素')));

  // handler 入口拒绝非 string items 的 array schema。
  const handlers = createAcpElicitationHandlers({
    agentLabel: 'agent-limits',
    serverName: 'acp:agent-limits:l1',
    allowElicitation: true,
  });
  assert.deepEqual(
    await handlers.onElicitationCreate({
      params: {
        mode: 'form',
        message: '选数字',
        requestedSchema: { type: 'object', properties: { nums: { type: 'array', items: { type: 'number' } } } },
      } as never,
    }),
    { action: 'decline' },
  );

  // 超大 message / _meta / 循环 schema 应在钓鱼扫描之前被上限挡住。
  const circular: Record<string, unknown> = { type: 'object', properties: {} };
  circular.self = circular;
  assert.equal(checkAcpElicitationLimits({ requestedSchema: circular }), 'schema-too-large');
  let deep: Record<string, unknown> = { type: 'string' };
  for (let i = 0; i < 20; i += 1) deep = { type: 'object', properties: { next: deep } };
  assert.equal(checkAcpElicitationLimits({ requestedSchema: deep }), 'schema-too-large');

  const captureLim = captureStderrWarns();
  try {
    assert.deepEqual(
      await handlers.onElicitationCreate({
        params: {
          mode: 'form',
          message: 'password ' + 'x'.repeat(4001),
          requestedSchema: { type: 'object', properties: {} },
        } as never,
      }),
      { action: 'decline' },
    );
    assert.deepEqual(
      await handlers.onElicitationCreate({
        params: {
          mode: 'form',
          message: '选择语言',
          _meta: { elicitationId: 'e1', junk: 'j'.repeat(4200) },
          requestedSchema: { type: 'object', properties: { lang: { type: 'string', enum: ['ts', 'go'] } } },
        } as never,
      }),
      { action: 'decline' },
    );
    assert.deepEqual(
      await handlers.onElicitationCreate({
        params: {
          mode: 'form',
          message: '选择语言',
          requestedSchema: circular,
        } as never,
      }),
      { action: 'decline' },
    );
  } finally {
    captureLim.restore();
  }
  const limLog = captureLim.warns.join('');
  assert.ok(limLog.includes('message-too-long'), `应命中 message-too-long：${limLog}`);
  assert.ok(limLog.includes('meta-too-large'), `应命中 meta-too-large：${limLog}`);
  assert.ok(limLog.includes('schema-too-large'), `应命中 schema-too-large：${limLog}`);
  assert.equal(limLog.includes('疑似索取凭据'), false, '超限请求应先于钓鱼扫描被拒绝');
});

test('N-3 回归：正文里的普通英文（session / pass / pin / oauth）不再误伤，但「请提供 oauth」仍拦', async () => {
  const { detectCredentialSolicitation } = await import('../src/runtime/acp/elicitation-handler.js');
  const freeTextForm = {
    type: 'object',
    properties: { note: { type: 'string', title: 'Note' } },
  };

  // 现场：带一个 string 字段的表单，message 里出现这几个词就被自动 decline → 用户永远看不到卡片，
  // agent 只看到「用户拒绝了」。这些都是正常英文句子，必须放行。
  for (const message of [
    'This will start a new session in the repo',
    '将开一个新 session 继续',
    '第 3 步 pass 之后继续',
    'Continue to oauth sign-in',
    'pin the dependency version',
    'Which file should I edit?',
  ]) {
    assert.equal(
      detectCredentialSolicitation({ mode: 'form', message, requestedSchema: freeTextForm }),
      undefined,
      `正文里的普通英文不该被判成钓鱼：${message}`,
    );
  }

  // 但配上「给我 / 提供」这类语气，弱词仍然是拦截信号：这条不能因为放宽而消失。
  for (const message of [
    '请提供 oauth token 的授权码',
    'Paste your session id here',
    'Enter your PIN to continue',
    'provide the pass phrase',
  ]) {
    assert.ok(
      detectCredentialSolicitation({ mode: 'form', message, requestedSchema: freeTextForm }),
      `带索取语气的弱词仍必须拦截：${message}`,
    );
  }

  // 字段名/标题是标识符，不放宽：一个叫 session 的输入框本来就在要会话值。
  assert.ok(
    detectCredentialSolicitation({
      mode: 'form',
      message: '继续',
      requestedSchema: { type: 'object', properties: { session: { type: 'string' } } },
    }),
    '字段名 session 仍然拦截',
  );
  assert.ok(
    detectCredentialSolicitation({
      mode: 'form',
      message: '继续',
      requestedSchema: { type: 'object', properties: { note: { type: 'string', title: 'Paste your oauth token' } } },
    }),
    '字段标题里带索取语气的凭据词仍然拦截',
  );
});
