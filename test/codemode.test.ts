import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-codemode-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-codemode-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
// 有些 Linux 开发机（缺 zh_CN.UTF-8 locale）每启动一个 bash 都会往 stderr 打 setlocale 警告，
// 而 `tools.bash()` 的 output 会把 stderr 合并进来，导致下面按 stdout 精确断言的用例变红。
// 固定成 C locale，让脚本输出只包含命令本身的内容。
process.env.LC_ALL ??= 'C';
process.env.LANG ??= 'C';
process.env.PI_MODELS_PATH = path.join(home, 'models.json');

interface CapturedModelRequest {
  systemText: string;
  toolNames: string[];
  messages: Array<{ role?: string; content?: unknown; tool_calls?: unknown[] }>;
}

const capturedRequests: CapturedModelRequest[] = [];
const capturedToolOutputs: string[] = [];

type ProviderResponder = (reqBody: CapturedModelRequest) => {
  text?: string;
  toolCall?: { id: string; name: string; args: Record<string, unknown> };
};

let activeResponder: ProviderResponder = () => ({ text: 'ok' });

const writeSseText = (res: http.ServerResponse, text: string): void => {
  const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
    id: 'chatcmpl-cm',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'fake-1',
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  res.write(`data: ${JSON.stringify(chunk({ role: 'assistant', content: text }, null))}\n\n`);
  res.write(`data: ${JSON.stringify(chunk({}, 'stop'))}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
};

const writeSseToolCall = (
  res: http.ServerResponse,
  toolCall: { id: string; name: string; args: Record<string, unknown> },
): void => {
  const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
    id: 'chatcmpl-cm',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'fake-1',
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  res.write(
    `data: ${JSON.stringify(
      chunk(
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ index: 0, id: toolCall.id, type: 'function', function: { name: toolCall.name, arguments: '' } }],
        },
        null,
      ),
    )}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify(
      chunk(
        {
          tool_calls: [{ index: 0, function: { arguments: JSON.stringify(toolCall.args) } }],
        },
        null,
      ),
    )}\n\n`,
  );
  res.write(`data: ${JSON.stringify(chunk({}, 'tool_calls'))}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
};

const extractMessageText = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text?: unknown }).text ?? '') : ''))
    .join('\n');
};

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const raw = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages?: Array<{ role?: string; content?: unknown; tool_calls?: unknown[] }>;
      tools?: Array<{ type?: string; function?: { name?: string } }>;
    };
    const messages = Array.isArray(raw.messages) ? raw.messages : [];
    const systemText = messages
      .filter((m) => m.role === 'system')
      .map((m) => extractMessageText(m.content))
      .join('\n');
    const toolNames = (raw.tools ?? [])
      .map((t) => t.function?.name)
      .filter((name): name is string => typeof name === 'string');

    const captured: CapturedModelRequest = { systemText, toolNames, messages };
    capturedRequests.push(captured);

    const lastMsg = messages[messages.length - 1];
    if (lastMsg?.role === 'tool') {
      capturedToolOutputs.push(extractMessageText(lastMsg.content));
    }

    const reply = activeResponder(captured);
    if (reply.toolCall) {
      writeSseToolCall(res, reply.toolCall);
      return;
    }
    writeSseText(res, reply.text ?? 'done');
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const providerPort = (provider.address() as { port: number }).port;

fs.writeFileSync(
  process.env.PI_MODELS_PATH,
  JSON.stringify({
    providers: {
      fake: {
        name: 'Fake',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        api: 'openai-completions',
        apiKey: 'test-key',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 1024 }],
      },
    },
  }),
  { encoding: 'utf8', mode: 0o600 },
);

const { app, platform } = await import('../src/server.js');
const { PLUGIN_META } = await import('../src/plugins/index.js');
const { resolvePluginIds } = await import('../src/domain/plugins.js');
const { codemodeMcpNamespaces, removeMcpServer, upsertMcpServer, closeAllMcpClients } = await import(
  '../src/plugins/mcp.js'
);
const { createCodemodePlugin, closeCodemodeSandbox } = await import('../src/plugins/codemode.js');
const { createApprovals } = await import('../src/runtime/approvals.js');
const { createLiveView } = await import('../src/runtime/live-view.js');
const { formatThreadEntry } = await import('../src/runtime/live-view-entries.js');

const fakeModel = { provider: 'fake', modelId: 'fake-1' };
const alpha = platform.store.createBot({ name: 'Alpha', model: fakeModel });
const beta = platform.store.createBot({ name: 'Beta', model: fakeModel });
const alphaDm = String((await platform.ensureDmThread(alpha.id)).id);
const betaDm = String((await platform.ensureDmThread(beta.id)).id);

after(async () => {
  await closeAllMcpClients().catch(() => {});
  await platform.stop();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

async function waitForEntries(
  cid: string,
  predicate: (entries: Array<{ id: string; role: string; text: string; toolName?: string; nestedCalls?: unknown[] }>) => boolean,
): Promise<Array<{ id: string; role: string; text: string; toolName?: string; nestedCalls?: unknown[] }>> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const res = await app.request(`/api/threads/${encodeURIComponent(cid)}`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      entries: Array<{ id: string; role: string; text: string; toolName?: string; nestedCalls?: unknown[] }>;
    };
    if (predicate(body.entries)) return body.entries;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for expected thread entries in ${cid}`);
}

test('PLUGIN_META 中 codemode 默认关闭且非 alwaysOn，支持全局与单 Bot 开关解析', () => {
  const meta = PLUGIN_META.find((p) => p.id === 'codemode');
  assert.ok(meta, 'PLUGIN_META 应注册 codemode');
  assert.notEqual(meta.alwaysOn, true);

  assert.equal(
    resolvePluginIds({ bot: alpha, known: PLUGIN_META, file: {} }).includes('codemode'),
    false,
    '默认 plugins.json 为空时应关闭 codemode',
  );
  assert.equal(
    resolvePluginIds({
      bot: { ...alpha, plugins: { add: ['codemode'] } },
      known: PLUGIN_META,
      file: {},
    }).includes('codemode'),
    true,
    '单 Bot plugins.add 应能开启 codemode',
  );
  assert.equal(
    resolvePluginIds({
      bot: { ...alpha, plugins: { remove: ['codemode'] } },
      known: PLUGIN_META,
      file: { codemode: { scope: 'global' } },
    }).includes('codemode'),
    false,
    '单 Bot plugins.remove 应能覆盖全局开启',
  );
});

test('默认关闭时不注入 codemode；按 Bot 开启后既暴露 codemode+直调工具，也能真实执行 QuickJS 脚本、bash 结构化输出、跨轮 store/load 与嵌套调用落库', async () => {
  // 1. 默认关闭状态：确认模型请求中不含 codemode 工具与 section
  capturedRequests.length = 0;
  activeResponder = () => ({ text: 'off-reply' });

  const sendOff = await app.request(`/api/bots/${encodeURIComponent(beta.id)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'check-default-off' }),
  });
  assert.equal(sendOff.status, 200);
  await waitForEntries(betaDm, (entries) => entries.some((e) => e.role === 'assistant' && e.text === 'off-reply'));

  assert.ok(capturedRequests.length >= 1);
  const offReq = capturedRequests[capturedRequests.length - 1]!;
  assert.equal(offReq.toolNames.includes('codemode'), false);
  assert.equal(offReq.systemText.includes('describeNamespace'), false);
  assert.ok(offReq.toolNames.includes('bash'));
  assert.ok(offReq.toolNames.includes('read'));
  assert.ok(offReq.toolNames.includes('tool_search'));

  // 2. 通过 PATCH /api/bots/:id 为 alpha 单独开启 codemode
  const patchRes = await app.request(`/api/bots/${encodeURIComponent(alpha.id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ plugins: { add: ['codemode'] }, approvalMode: 'off' }),
  });
  assert.equal(patchRes.status, 200);

  const detailRes = await app.request(`/api/bots/${encodeURIComponent(alpha.id)}`);
  assert.equal(detailRes.status, 200);
  const detail = (await detailRes.json()) as { cwd: string };
  fs.mkdirSync(detail.cwd, { recursive: true });
  fs.writeFileSync(path.join(detail.cwd, 'a.txt'), 'ALPHA-FILE', 'utf8');
  fs.writeFileSync(path.join(detail.cwd, 'b.txt'), 'BETA-FILE', 'utf8');

  // 第 1 轮：在 QuickJS 沙盒内并发 read + bash 结构化输出 + store('memo', ...)
  capturedRequests.length = 0;
  capturedToolOutputs.length = 0;
  const scriptTurn1 = `
    const files = await Promise.all([
      tools.read({ path: 'a.txt' }),
      tools.read({ path: 'b.txt' }),
    ]);
    const cmd = await tools.bash({ command: 'echo hello-codemode' });
    await store('memo', { sum: 42, label: 'persisted' });
    return {
      files,
      exitCode: cmd.exitCode,
      stdout: String(cmd.output).trim(),
      truncated: cmd.truncated,
    };
  `;

  let calledTurn1 = false;
  activeResponder = (reqBody) => {
    if (!calledTurn1 && !reqBody.messages.some((m) => m.role === 'tool')) {
      calledTurn1 = true;
      return {
        toolCall: {
          id: 'call_cm_1',
          name: 'codemode',
          args: { code: scriptTurn1 },
        },
      };
    }
    return { text: 'TURN1-COMPLETE' };
  };

  const sendTurn1 = await app.request(`/api/bots/${encodeURIComponent(alpha.id)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'run-codemode-turn-1' }),
  });
  assert.equal(sendTurn1.status, 200);

  const turn1Entries = await waitForEntries(alphaDm, (entries) =>
    entries.some((e) => e.role === 'assistant' && e.text === 'TURN1-COMPLETE'),
  );

  // 验证模型同时看到了 codemode（含 models.* 描述）与现有直调工具
  const turn1Req = capturedRequests[0]!;
  assert.ok(turn1Req.toolNames.includes('codemode'));
  assert.ok(turn1Req.toolNames.includes('read'));
  assert.ok(turn1Req.toolNames.includes('bash'));
  assert.ok(turn1Req.toolNames.includes('tool_search'));
  assert.ok(turn1Req.systemText.includes('<codemode>'));
  assert.ok(
    turn1Req.systemText.includes('已提供的常驻工具可直接用 `await tools.<name>(args)` 调用'),
    '<codemode> 应折叠常驻工具声明，避免重复展开完整参数注释',
  );
  assert.ok(
    turn1Req.systemText.includes('结构化返回值的常驻工具（解析为对象或联合类型而非纯字符串）：'),
    '<codemode> 应保留 bash/read 在沙盒内的结构化返回类型说明',
  );
  assert.equal(
    turn1Req.systemText.includes('pi.codemode.models.classify'),
    false,
    '<capabilities> 不应泄漏仅限沙盒内部调用的 pi.codemode.models.*',
  );
  assert.ok(turn1Req.toolNames.includes('pi.codemode.models.classify') === false, 'callers:["tools"] 不应暴露给模型');

  // 验证 QuickJS 返回给了模型真实聚合结果与结构化 bash 输出
  assert.ok(capturedToolOutputs.length >= 1);
  const rawTurn1 = capturedToolOutputs[0]!;
  assert.ok(rawTurn1.startsWith('Script completed'), `期望 Script completed 开头，实际: ${rawTurn1}`);
  const parsedTurn1 = JSON.parse(rawTurn1.slice(rawTurn1.indexOf('{'))) as {
    files: string[];
    exitCode: number;
    stdout: string;
    truncated: boolean;
  };
  assert.equal(parsedTurn1.exitCode, 0);
  // `tools.bash()` 把 stderr 合并进 output；缺 locale 的开发机上 bash 启动会打 setlocale 警告，
  // 那是环境噪音不是脚本输出，断言只看命令自己产生的内容。
  const stdoutLines = parsedTurn1.stdout
    .split('\n')
    .filter((line) => !line.includes('setlocale'))
    .join('\n')
    .trim();
  assert.equal(stdoutLines, 'hello-codemode');
  assert.equal(parsedTurn1.truncated, false);
  assert.equal(parsedTurn1.files.length, 2);
  assert.ok(parsedTurn1.files[0]!.includes('ALPHA-FILE'));
  assert.ok(parsedTurn1.files[1]!.includes('BETA-FILE'));

  // 验证落库 ThreadEntry 包含 nestedCalls
  const cmToolEntry = turn1Entries.find((e) => e.role === 'tool' && e.toolName === 'codemode');
  assert.ok(cmToolEntry, '应落库 toolName === codemode 的条目');
  assert.ok(Array.isArray(cmToolEntry.nestedCalls) && cmToolEntry.nestedCalls.length === 3);
  const nestedNames = (cmToolEntry.nestedCalls as Array<{ name: string }>).map((c) => c.name);
  assert.deepEqual(nestedNames, ['read', 'read', 'bash']);

  // 第 2 轮：验证 load('memo') 跨调用持久化，且 security 拦截在沙盒内同样生效
  capturedToolOutputs.length = 0;
  let calledTurn2 = false;
  const scriptTurn2 = `
    const loaded = await load('memo');
    let blockedError = null;
    try {
      await tools.read({ path: '/etc/shadow' });
    } catch (err) {
      blockedError = String(err && err.message ? err.message : err);
    }
    return { loaded, blockedError };
  `;
  activeResponder = (reqBody) => {
    const toolMsgs = reqBody.messages.filter((m) => m.role === 'tool');
    if (!calledTurn2 && toolMsgs.length < 2) {
      calledTurn2 = true;
      return {
        toolCall: {
          id: 'call_cm_2',
          name: 'codemode',
          args: { code: scriptTurn2 },
        },
      };
    }
    return { text: 'TURN2-COMPLETE' };
  };

  // 先收紧 security 规则，验证沙盒内 nested tool 也走 security.beforeTool
  await app.request('/api/security', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ preset: 'strict', rules: [{ tool: 'read', pattern: '**/shadow*', action: 'deny' }] }),
  });

  const sendTurn2 = await app.request(`/api/bots/${encodeURIComponent(alpha.id)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'run-codemode-turn-2' }),
  });
  assert.equal(sendTurn2.status, 200);

  await waitForEntries(alphaDm, (entries) =>
    entries.some((e) => e.role === 'assistant' && e.text === 'TURN2-COMPLETE'),
  );
  assert.ok(capturedToolOutputs.length >= 1);
  const rawTurn2 = capturedToolOutputs[0]!;
  assert.ok(rawTurn2.startsWith('Script completed'), `期望 Script completed 开头，实际: ${rawTurn2}`);
  const parsedTurn2 = JSON.parse(rawTurn2.slice(rawTurn2.indexOf('{'))) as {
    loaded: { sum: number; label: string } | null;
    blockedError: string | null;
  };
  assert.deepEqual(parsedTurn2.loaded, { sum: 42, label: 'persisted' });
  assert.ok(parsedTurn2.blockedError, 'strict + deny 规则应阻止沙盒内 read /etc/shadow');
});

test('PUT /api/plugins 全局开启 codemode 后无覆盖 Bot 自动启用，有 remove 的 Bot 不启用', async () => {
  await app.request(`/api/bots/${encodeURIComponent(alpha.id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ plugins: { remove: ['codemode'] } }),
  });

  const currentPlugins = (await (await app.request('/api/plugins')).json()) as Record<string, unknown>;
  const putRes = await app.request('/api/plugins', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...currentPlugins, codemode: { scope: 'global' } }),
  });
  assert.equal(putRes.status, 200);
  const savedPlugins = (await putRes.json()) as { codemode?: { scope: string } };
  assert.equal(savedPlugins.codemode?.scope, 'global');

  capturedRequests.length = 0;
  activeResponder = () => ({ text: 'global-check-ok' });

  // beta 无覆盖 → 应继承 global 启用 codemode
  await app.request(`/api/bots/${encodeURIComponent(beta.id)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'global-on-beta' }),
  });
  await waitForEntries(betaDm, (entries) => entries.some((e) => e.role === 'assistant' && e.text === 'global-check-ok'));
  assert.equal(capturedRequests[capturedRequests.length - 1]!.toolNames.includes('codemode'), true);

  // alpha 有 remove → 应禁用 codemode
  capturedRequests.length = 0;
  await app.request(`/api/bots/${encodeURIComponent(alpha.id)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'remove-on-alpha' }),
  });
  await waitForEntries(alphaDm, (entries) => {
    const idx = entries.findIndex((e) => e.role === 'user' && e.text.includes('remove-on-alpha'));
    return idx >= 0 && entries.slice(idx + 1).some((e) => e.role === 'assistant');
  });
  assert.equal(capturedRequests[capturedRequests.length - 1]!.toolNames.includes('codemode'), false);

  // 恢复默认 off（保留已有插件）
  await app.request('/api/plugins', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...currentPlugins, codemode: { scope: 'off' } }),
  });
});

test('MCP 命名空间同步（upsertMcpServer / removeMcpServer / closeAllMcpClients）会反映到 codemodeMcpNamespaces 与 section', async () => {
  const mockMcpPath = path.join(home, 'mock-mcp-cm.mjs');
  fs.writeFileSync(
    mockMcpPath,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'cm-mock', version: '1.0.0' } },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }] },
    }) + '\\n');
  }
});
`,
    'utf8',
  );

  const customMcpJson = path.join(home, 'mcp-cm.json');
  await upsertMcpServer('linear-mock', { command: process.execPath, args: [mockMcpPath] }, customMcpJson);

  assert.ok(
    codemodeMcpNamespaces.some((ns) => ns.name === 'linear-mock' && ns.prefix === 'mcp_linear-mock_'),
    `codemodeMcpNamespaces 应包含 linear-mock，实际为: ${JSON.stringify(codemodeMcpNamespaces)}`,
  );

  const ext = createCodemodePlugin({ namespaces: codemodeMcpNamespaces });
  assert.equal(ext.name, 'codemode');

  await removeMcpServer('linear-mock', customMcpJson);
  assert.equal(codemodeMcpNamespaces.some((ns) => ns.name === 'linear-mock'), false);
});

test('liveFrom 与 formatThreadEntry 准确投影 nestedTools 与 details.calls', () => {
  const liveView = createLiveView({
    store: platform.store,
    models: platform.models,
    threads: { botIdOf: () => alpha.id },
    memoryDb: { indexChunk: () => {}, indexChunksBatch: () => {} },
    decisionOf: () => undefined,
  });
  const live = liveView.liveFrom({
    conversation: { id: alphaDm as never },
    entries: [],
    docs: {
      'pi.live': {
        run: { taskId: '1' as never, model: { provider: 'fake', id: 'fake-1' }, startedAt: 1, generation: 1 },
        tools: [{ callId: 'call_1', name: 'codemode', status: 'running' }],
        nestedTools: [
          {
            callId: 'c1',
            parentCallId: 'call_1',
            name: 'read',
            status: 'done',
            arguments: { path: 'a.txt' },
            summary: { isError: false, durationMs: 12 },
          },
          {
            callId: 'c2',
            parentCallId: 'call_1',
            name: 'bash',
            status: 'running',
            arguments: { command: 'ls' },
          },
        ],
      },
    },
  } as never);

  assert.equal(live.nestedTools?.length, 2);
  assert.deepEqual(live.nestedTools?.[0], {
    callId: 'c1',
    parentCallId: 'call_1',
    name: 'read',
    status: 'ok',
    args: '{"path":"a.txt"}',
    isError: false,
    durationMs: 12,
  });
  assert.equal(live.nestedTools?.[1]?.status, 'running');

  const formatted = formatThreadEntry(
    {
      id: 1 as never,
      conversationId: alphaDm as never,
      kind: 'pi.tool-result',
      data: { at: 1000 },
      model: [
        {
          role: 'toolResult',
          toolName: 'codemode',
          isError: false,
          content: [{ type: 'text', text: '{"ok":true}' }],
          details: {
            calls: [
              { id: 1, name: 'read', args: '{"path":"a.txt"}', status: 'ok', durationMs: 9 },
              { id: 2, name: 'bash', args: '{"command":"bad"}', status: 'error', durationMs: 5, error: 'boom' },
            ],
          },
        },
      ],
    } as never,
    {
      dispatchToolName: 'assign_task',
      attachmentsFor: () => undefined,
      markAttachmentHidden: () => {},
      decisionOf: () => undefined,
    },
  );

  assert.equal(formatted?.role, 'tool');
  assert.equal(formatted?.toolName, 'codemode');
  assert.deepEqual(formatted?.nestedCalls, [
    { id: 1, name: 'read', args: '{"path":"a.txt"}', status: 'ok', durationMs: 9 },
    { id: 2, name: 'bash', args: '{"command":"bad"}', status: 'error', durationMs: 5, error: 'boom' },
  ]);
});

test('沙盒内触发 ask 审批时无论是 bash（有 schema）还是 write（无 schema）都显式 reject 并带审批提示，pi.codemode.models.* 映射为 network', async () => {
  const approvalsCtrl = createApprovals({
    store: platform.store,
    db: platform.db,
    events: { publish: () => {} } as never,
    harness: {} as never,
    models: platform.models,
    rememberAllow: () => {},
  });
  const capClassify = approvalsCtrl.capabilityOf(
    'pi.codemode.models.classify',
    { model: 'fake/fake-1' },
    data,
    data,
    [],
  );
  const capImages = approvalsCtrl.capabilityOf(
    'pi.codemode.models.generateImages',
    { model: { provider: 'fake', modelId: 'fake-1' } },
    data,
    data,
    [],
  );
  assert.equal(capClassify.capability, 'network');
  assert.equal(capImages.capability, 'network');

  // 让 alpha 走严格安全策略并对工作区外写入设成 ask（shell 与 fs.write.outside 均触发 ask 审批）
  await app.request(`/api/bots/${encodeURIComponent(alpha.id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      plugins: { add: ['codemode'] },
      approvalMode: null,
      security: { rules: { 'fs.write.outside': 'ask' } },
    }),
  });
  await app.request('/api/security', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ preset: 'strict' }),
  });

  capturedToolOutputs.length = 0;
  let calledAsk = false;
  const outsidePath = path.join(home, 'outside-ask.txt');
  const scriptAsk = `
    let bashErr = null;
    try {
      await tools.bash({ command: 'echo should-ask' });
    } catch (err) {
      bashErr = String(err && err.message ? err.message : err);
    }
    let writeErr = null;
    try {
      await tools.write({ path: ${JSON.stringify(outsidePath)}, content: 'x' });
    } catch (err) {
      writeErr = String(err && err.message ? err.message : err);
    }
    return { bashErr, writeErr };
  `;
  activeResponder = (reqBody) => {
    const hasRecentAsk = reqBody.messages.some(
      (m) => m.role === 'user' && extractMessageText(m.content).includes('test-nested-ask'),
    );
    const alreadyRanTool =
      reqBody.messages.some((m) => m.role === 'tool' && extractMessageText(m.content).includes('bashErr'));
    if (hasRecentAsk && !calledAsk && !alreadyRanTool) {
      calledAsk = true;
      return { toolCall: { id: 'call_cm_ask', name: 'codemode', args: { code: scriptAsk } } };
    }
    return { text: 'ASK-HANDLED' };
  };

  const sendAsk = await app.request(`/api/bots/${encodeURIComponent(alpha.id)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'test-nested-ask' }),
  });
  assert.equal(sendAsk.status, 200);
  await waitForEntries(alphaDm, (entries) => {
    const idx = entries.findIndex((e) => e.role === 'user' && e.text.includes('test-nested-ask'));
    return idx >= 0 && entries.slice(idx + 1).some((e) => e.role === 'assistant' && e.text === 'ASK-HANDLED');
  });

  const rawAsk = capturedToolOutputs.find((out) => out.includes('bashErr'));
  assert.ok(rawAsk, '应收到 ask 测试的 codemode 返回');
  const parsedAsk = JSON.parse(rawAsk.slice(rawAsk.indexOf('{'))) as {
    bashErr: string | null;
    writeErr: string | null;
  };
  assert.ok(parsedAsk.bashErr?.includes('操作需要用户审批'), `bash ask 应 reject，实际: ${parsedAsk.bashErr}`);
  assert.ok(parsedAsk.writeErr?.includes('操作需要用户审批'), `write ask 应 reject，实际: ${parsedAsk.writeErr}`);
  assert.equal(fs.existsSync(outsidePath), false, '未获批前不应写入工作区外文件');

  // closeCodemodeSandbox 只关对应 extension 的 sandbox，不互相影响
  const extA = createCodemodePlugin();
  const extB = createCodemodePlugin();
  await closeCodemodeSandbox(extA);
  await closeCodemodeSandbox(extB);
});
