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
