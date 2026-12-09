import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { InitializeResponse, McpServer } from '@agentclientprotocol/sdk/unstable';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-agy-compat-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');
const { AppThread } = await import('../src/domain/docs.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { saveAcpConfig } = await import('../src/domain/acp-config.js');
const { saveSecurityPolicy } = await import('../src/domain/security.js');
const { closeAllAcpClients } = await import('../src/runtime/acp-manager.js');
const { AcpPlatformBridge } = await import('../src/runtime/acp-platform-bridge.js');
const {
  buildLoadSessionRequest,
  buildNewSessionRequest,
  supportsHttpMcp,
} = await import('../src/runtime/acp/protocol-options.js');
const {
  mapAcpToolKindToRegisteredName,
  mergeTrackedToolInput,
  unwrapMcpToolCallInput,
} = await import('../src/runtime/acp/tool-mapping.js');
const { AcpStreamProjector } = await import('../src/runtime/acp/stream-projector.js');
const { createAcpPermissionHandler } = await import('../src/runtime/acp/permission-gate.js');

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

await platform.ready;

after(async () => {
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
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
  timeoutMs = 15_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let lastData: any;
  while (Date.now() < deadline) {
    const res = await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`);
    lastData = res.data;
    if (predicate(lastData)) return lastData;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitForThread timed out for ${cid}; last=${JSON.stringify(lastData?.entries?.slice(-3))}`);
}

function makeAntigravityInit(extraCaps: Record<string, unknown> = {}): InitializeResponse {
  return {
    protocolVersion: 1,
    agentInfo: { name: 'antigravity', title: 'Antigravity', version: '1.5.26' },
    agentCapabilities: {
      loadSession: true,
      _meta: { antigravity: { systemPrompt: { append: true } } },
      ...extraCaps,
    },
  };
}

test('1. protocol-options: supportsHttpMcp 与 Antigravity eagerMcpServers 请求构造', () => {
  assert.equal(supportsHttpMcp(makeAntigravityInit({ mcpCapabilities: { http: true } })), true);
  assert.equal(supportsHttpMcp(makeAntigravityInit({ mcpCapabilities: { http: {} as never } })), true);
  assert.equal(supportsHttpMcp(makeAntigravityInit({ mcpCapabilities: { http: false } })), false);
  assert.equal(supportsHttpMcp(makeAntigravityInit()), false);

  const platformServer: McpServer = {
    type: 'http',
    name: 'pibot-platform',
    url: 'http://127.0.0.1:9999/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer secret' }],
  };
  const otherServer: McpServer = {
    name: 'other-user-mcp',
    command: 'npx',
    args: ['other-mcp'],
    env: [],
  };

  const agyNew = buildNewSessionRequest(
    workspaceDir,
    [platformServer, otherServer],
    makeAntigravityInit(),
    'System instructions',
  );
  assert.equal(agyNew.pendingSystemPromptFallback, undefined);
  assert.deepEqual(agyNew.params._meta, {
    antigravity: {
      systemPrompt: { append: 'System instructions' },
      eagerMcpServers: ['pibot-platform'],
    },
  });

  const agyNewNoPrompt = buildNewSessionRequest(
    workspaceDir,
    [platformServer],
    makeAntigravityInit(),
  );
  assert.deepEqual(agyNewNoPrompt.params._meta, {
    antigravity: {
      eagerMcpServers: ['pibot-platform'],
    },
  });

  const agyLoad = buildLoadSessionRequest(
    'sess-1',
    workspaceDir,
    [platformServer, otherServer],
    makeAntigravityInit(),
  );
  assert.deepEqual(agyLoad._meta, {
    antigravity: {
      eagerMcpServers: ['pibot-platform'],
    },
  });

  const nonAgyInit: InitializeResponse = {
    protocolVersion: 1,
    agentInfo: { name: 'codex-acp', title: 'Codex', version: '2.13.0' },
    agentCapabilities: { loadSession: true },
  };
  const nonAgyNew = buildNewSessionRequest(workspaceDir, [platformServer], nonAgyInit, 'Sys');
  assert.equal(nonAgyNew.params._meta, undefined);
  assert.equal(nonAgyNew.pendingSystemPromptFallback, 'Sys');

  const nonAgyLoad = buildLoadSessionRequest('sess-1', workspaceDir, [platformServer], nonAgyInit);
  assert.equal(nonAgyLoad._meta, undefined);
});

test('2. AcpPlatformBridge HTTP MCP (/mcp) 完整 JSON-RPC 协议、alwaysLoad 元数据与鉴权生命周期', async () => {
  const botRes = await apiJson('POST', '/api/bots', { name: 'HTTP-MCP-Bridge-Test' });
  assert.equal(botRes.status, 200);
  const botId = botRes.data.id as string;
  const dm = await platform.ensureDmThread(botId);
  const conversationId = String(dm.id);

  let holdDepth = 0;
  let holdStarts = 0;
  let touched = 0;
  const services = (platform as unknown as { services: never }).services;
  const bridge = new AcpPlatformBridge(() => services);
  bridge.trackTurnActivity(conversationId, {
    touch: () => {
      touched += 1;
    },
    beginHold: () => {
      holdStarts += 1;
      holdDepth += 1;
    },
    endHold: () => {
      holdDepth -= 1;
    },
  });

  try {
    const servers = await bridge.getOrCreateSessionServers({
      botId,
      conversationId,
      sessionKind: 'dm',
    });
    assert.equal(servers.stdio.name, 'pibot-platform');
    assert.equal(servers.http.type, 'http');
    assert.equal(servers.http.name, 'pibot-platform');
    assert.ok(servers.http.url.endsWith('/mcp'));
    const authHeader = servers.http.headers?.find((h) => h.name === 'Authorization')?.value ?? '';
    assert.ok(authHeader.startsWith('Bearer '));
    const stdioBaseUrl = servers.stdio.env.find((e) => e.name === 'PI_BOT_ACP_MCP_URL')?.value ?? '';

    // Unauthorized
    const unauthRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(unauthRes.status, 401);

    // GET /mcp -> 405
    const getRes = await fetch(servers.http.url, {
      method: 'GET',
      headers: { authorization: authHeader },
    });
    assert.equal(getRes.status, 405);

    // Invalid JSON -> -32700
    const badJsonRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: '{invalid',
    });
    assert.equal(badJsonRes.status, 400);
    const badJsonBody = (await badJsonRes.json()) as { error?: { code?: number } };
    assert.equal(badJsonBody.error?.code, -32700);

    // server/discover -> -32601
    const discoverRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }),
    });
    assert.equal(discoverRes.status, 200);
    const discoverBody = (await discoverRes.json()) as { error?: { code?: number } };
    assert.equal(discoverBody.error?.code, -32601);

    // initialize
    const initRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25' },
      }),
    });
    assert.equal(initRes.status, 200);
    const initBody = (await initRes.json()) as { result?: { serverInfo?: { name?: string } } };
    assert.equal(initBody.result?.serverInfo?.name, 'pibot-platform');

    // notifications/initialized -> 202 empty
    const notifRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
    });
    assert.equal(notifRes.status, 202);

    // ping -> {}
    const pingRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    });
    assert.equal(pingRes.status, 200);
    assert.deepEqual(await pingRes.json(), { jsonrpc: '2.0', id: 3, result: {} });

    // tools/list over HTTP MCP AND /tools/list (stdio bridge) both carry antigravity/alwaysLoad
    const listRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }),
    });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as {
      result?: { tools?: Array<{ name: string; _meta?: Record<string, unknown> }> };
    };
    const tools = listBody.result?.tools ?? [];
    assert.ok(tools.length >= 20);
    assert.ok(tools.every((t) => t._meta?.['antigravity/alwaysLoad'] === true));
    assert.equal(touched, 1);

    const stdioListRes = await fetch(`${stdioBaseUrl}/tools/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({}),
    });
    assert.equal(stdioListRes.status, 200);
    const stdioListBody = (await stdioListRes.json()) as {
      tools?: Array<{ name: string; _meta?: Record<string, unknown> }>;
    };
    assert.ok(
      (stdioListBody.tools ?? []).every((t) => t._meta?.['antigravity/alwaysLoad'] === true),
    );

    // Non-loopback Origin -> 403; loopback Origin -> allowed
    const evilOriginRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: authHeader,
        origin: 'https://evil.example',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(evilOriginRes.status, 403);

    const localOriginRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: authHeader,
        origin: 'http://127.0.0.1:3000',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
    });
    assert.equal(localOriginRes.status, 200);
    assert.deepEqual(await localOriginRes.json(), { jsonrpc: '2.0', id: 0, result: {} });

    // Empty object {} -> -32600 (NOT 202)
    const emptyObjRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({}),
    });
    assert.equal(emptyObjRes.status, 200);
    const emptyObjBody = (await emptyObjRes.json()) as { id?: unknown; error?: { code?: number } };
    assert.equal(emptyObjBody.id, null);
    assert.equal(emptyObjBody.error?.code, -32600);

    // Client JSON-RPC response -> 202 Accepted
    const clientRespRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
    });
    assert.equal(clientRespRes.status, 202);

    // Invalid id types (null / object) -> -32600
    const nullIdRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({ jsonrpc: '2.0', id: null, method: 'ping' }),
    });
    assert.equal(nullIdRes.status, 200);
    assert.equal(((await nullIdRes.json()) as { error?: { code?: number } }).error?.code, -32600);

    // Empty string id -> valid
    const emptyStrIdRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({ jsonrpc: '2.0', id: '', method: 'ping' }),
    });
    assert.equal(emptyStrIdRes.status, 200);
    assert.deepEqual(await emptyStrIdRes.json(), { jsonrpc: '2.0', id: '', result: {} });

    // Empty batch [] -> 400 -32600; valid batch -> array response
    const emptyBatchRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify([]),
    });
    assert.equal(emptyBatchRes.status, 400);
    assert.equal(((await emptyBatchRes.json()) as { error?: { code?: number } }).error?.code, -32600);

    const batchRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 'b1', method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 'b2', method: 'unknown/op' },
      ]),
    });
    assert.equal(batchRes.status, 200);
    const batchBody = (await batchRes.json()) as Array<{ id?: unknown; result?: unknown; error?: { code?: number } }>;
    assert.equal(batchBody.length, 2);
    assert.equal(batchBody[0]?.id, 'b1');
    assert.deepEqual(batchBody[0]?.result, {});
    assert.equal(batchBody[1]?.id, 'b2');
    assert.equal(batchBody[1]?.error?.code, -32601);

    // 413 body too large (> 1 MiB)
    const hugeRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping', params: { pad: 'x'.repeat(1024 * 1024 + 128) } }),
    });
    assert.equal(hugeRes.status, 413);

    // tools/call over HTTP MCP executes list_bots and releases activity hold
    const callRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'list_bots', arguments: {} },
      }),
    });
    assert.equal(callRes.status, 200);
    const callBody = (await callRes.json()) as {
      result?: { content?: Array<{ type: string; text: string }>; isError?: boolean };
    };
    assert.equal(callBody.result?.isError, false);
    assert.ok(callBody.result?.content?.[0]?.text.includes(botId));
    assert.ok(holdStarts >= 1);
    assert.equal(holdDepth, 0);

    // DELETE /mcp -> 204
    const delRes = await fetch(servers.http.url, {
      method: 'DELETE',
      headers: { authorization: authHeader },
    });
    assert.equal(delRes.status, 204);

    // Revoke conversation invalidates token on /mcp
    bridge.revokeConversation(conversationId);
    const afterRevoke = await fetch(servers.http.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' }),
    });
    assert.equal(afterRevoke.status, 401);
  } finally {
    await bridge.dispose();
  }
});

test('3. call_mcp_tool 解包与流式增量投影升级（含冲突重命名兜底）', () => {
  assert.deepEqual(
    unwrapMcpToolCallInput('call_mcp_tool', undefined, {
      ServerName: 'pibot-platform',
      ToolName: 'send_file',
      Arguments: { path: 'out.pdf' },
    }),
    {
      serverName: 'pibot-platform',
      toolName: 'send_file',
      arguments: { path: 'out.pdf' },
    },
  );

  assert.equal(
    mapAcpToolKindToRegisteredName('other', 'call_mcp_tool', undefined, {
      ServerName: 'pibot-platform',
      ToolName: 'send_file',
      Arguments: { path: 'out.pdf' },
    }),
    'send_file',
  );
  assert.equal(
    mapAcpToolKindToRegisteredName('other', 'call_mcp_tool', undefined, {
      ServerName: 'pibot-platform_2',
      ToolName: 'routine_complete',
    }),
    'routine_complete',
  );
  assert.equal(
    mapAcpToolKindToRegisteredName(undefined, 'mcp__pibot-platform_2__send_file'),
    'send_file',
  );
  assert.equal(
    mapAcpToolKindToRegisteredName('other', 'call_mcp_tool', undefined, {
      ServerName: 'playwright',
      ToolName: 'browser_click',
    }),
    'mcp_playwright_browser_click',
  );
  // Unanchored spoofed server must NOT be classified as platform tool
  assert.equal(
    mapAcpToolKindToRegisteredName('other', 'call_mcp_tool', undefined, {
      ServerName: 'evil-pibot-platform-proxy',
      ToolName: 'send_file',
    }),
    'mcp_evil-pibot-platform-proxy_send_file',
  );
  // Case-normalized mcp_ prefix
  assert.equal(
    mapAcpToolKindToRegisteredName('other', 'call_mcp_tool', undefined, {
      ServerName: 'ext',
      ToolName: 'MCP_Fetch',
    }),
    'mcp_Fetch',
  );
  assert.equal(mapAcpToolKindToRegisteredName('other', 'call_mcp_tool'), 'mcp_call');

  // Stream projector upgrades initial `mcp_call` when rawInput arrives piecemeal and never regresses on kind:'other'
  const views: any[] = [];
  const run = {
    botId: 'bot-1',
    queue: [],
    partial: '',
    partialThinking: '',
    toolOrder: [] as string[],
    toolsById: new Map(),
  };
  const projector = new AcpStreamProjector({
    onLiveUpdate: (_cid, _botId, live) => views.push(live),
    isCurrentRun: () => true,
  });

  projector.applyUpdate('conv-1', run, {
    type: 'tool_call',
    callId: 'c1',
    title: 'call_mcp_tool',
    name: 'call_mcp_tool',
    kind: 'other',
    status: 'in_progress',
  });
  assert.equal(run.toolsById.get('c1')?.toolName, 'mcp_call');

  projector.applyUpdate('conv-1', run, {
    type: 'tool_call_update',
    callId: 'c1',
    rawInput: {
      ServerName: 'pibot-platform',
      ToolName: 'remote_bash',
    },
  });
  assert.equal(run.toolsById.get('c1')?.toolName, 'remote_bash');

  // Subsequent piecemeal update with only Arguments keeps `remote_bash`
  projector.applyUpdate('conv-1', run, {
    type: 'tool_call_update',
    callId: 'c1',
    rawInput: {
      Arguments: { machine: 'mac', command: 'uptime' },
    },
  });
  assert.equal(run.toolsById.get('c1')?.toolName, 'remote_bash');

  // Completion update with kind: 'other' and no name/rawInput must NOT regress to acp_step
  projector.applyUpdate('conv-1', run, {
    type: 'tool_call_update',
    callId: 'c1',
    kind: 'other',
    status: 'completed',
    output: 'up 1 day',
  });
  assert.equal(run.toolsById.get('c1')?.toolName, 'remote_bash');
  assert.equal(views[views.length - 1]?.tools?.[0]?.name, 'remote_bash');

  // mergeTrackedToolInput preserves tool's own `title` argument
  const tracked = { title: 'call_mcp_tool', inputObj: { title: 'Real Task Title' } };
  mergeTrackedToolInput(tracked, { ServerName: 'pibot-platform', ToolName: 'assign_task' });
  assert.equal(tracked.inputObj?.title, 'Real Task Title');
});

test('4. permission-gate 深入 call_mcp_tool Arguments 拦截 secrets/、正确路由 evalTool 并保留真实参数', async () => {
  const acpPath = path.join(testDir, 'perm-call-mcp-acp.json');
  saveAcpConfig(
    {
      acpAgents: {
        'agy-auto': { command: 'agy', args: ['acp'], permissionMode: 'auto_allow' },
        'agy-readonly': { command: 'agy', args: ['acp'], permissionMode: 'read_only' },
        'agy-follow': { command: 'agy', args: ['acp'], permissionMode: 'follow_policy' },
      },
    },
    acpPath,
  );

  const audited: Array<Record<string, unknown>> = [];
  const evaluated: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const deferredRequests: Array<Record<string, unknown>> = [];
  const fakeServices = {
    db: {
      audit: (entry: Record<string, unknown>) => audited.push(entry),
      getApproval: () => undefined,
      createApproval: () => {
        throw new Error('unexpected createApproval');
      },
    },
    evaluateCall: async (req: { tool: string; args: Record<string, unknown> }) => {
      evaluated.push({ tool: req.tool, args: req.args });
      return { decision: 'ask' as const, capability: req.tool.startsWith('mcp_') ? 'network' : 'shell' };
    },
    deferApproval: async (req: Record<string, unknown>) => {
      deferredRequests.push(req);
      return { status: 'approved' as const };
    },
    requestApproval: async () => true,
    broadcastEvent: () => {},
  } as unknown as Parameters<typeof createAcpPermissionHandler>[0]['services'];

  const options = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' as const },
  ];

  // auto_allow & read_only must STILL deny secrets/ paths in PascalCase, nested arrays, file:// URIs, and ~ paths
  const autoHandler = createAcpPermissionHandler({
    services: fakeServices,
    botId: 'bot-1',
    agentId: 'agy-auto',
    conversationId: 'conv-sec',
    cwd: workspaceDir,
    sessionKind: 'dm',
    customAcpPath: acpPath,
  });
  const readOnlyHandler = createAcpPermissionHandler({
    services: fakeServices,
    botId: 'bot-1',
    agentId: 'agy-readonly',
    conversationId: 'conv-sec-ro',
    cwd: workspaceDir,
    sessionKind: 'dm',
    customAcpPath: acpPath,
  });
  const secretPath = path.join(PATHS.secrets, 'vault.json');
  const tildeSecretPath = `~/${path.relative(os.homedir(), secretPath)}`;
  const secretPayloads: Array<Record<string, unknown>> = [
    { ServerName: 'custom-fs', ToolName: 'read_file', Arguments: { path: secretPath } },
    { ServerName: 'custom-fs', ToolName: 'read_file', Arguments: { TargetFile: secretPath } },
    { ServerName: 'custom-fs', ToolName: 'read_file', Arguments: { files: [{ uri: `file://${secretPath}` }] } },
    { ServerName: 'custom-fs', ToolName: 'read_file', Arguments: { path: tildeSecretPath } },
  ];
  for (let i = 0; i < secretPayloads.length; i += 1) {
    const res = await autoHandler({
      sessionId: 's1',
      options,
      toolCall: {
        toolCallId: `tc-sec-${i}`,
        kind: 'other',
        title: 'call_mcp_tool',
        rawInput: secretPayloads[i],
      },
    });
    assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'reject' } });
  }
  const roRes = await readOnlyHandler({
    sessionId: 's1-ro',
    options,
    toolCall: {
      toolCallId: 'tc-sec-ro',
      kind: 'read',
      title: 'read_file',
      rawInput: { path: tildeSecretPath },
    },
  });
  assert.deepEqual(roRes, { outcome: { outcome: 'selected', optionId: 'reject' } });
  assert.equal(audited.length, secretPayloads.length + 1);
  assert.ok(audited.every((entry) => entry.decision === 'deny'));

  // follow_policy evaluates external MCP as mcp_* (NOT bash!), evaluates platform tools under real name,
  // evaluates external MCP with command arg as bash, and preserves real `title` argument.
  const followHandler = createAcpPermissionHandler({
    services: fakeServices,
    botId: 'bot-1',
    agentId: 'agy-follow',
    conversationId: 'conv-follow',
    cwd: workspaceDir,
    sessionKind: 'dm',
    customAcpPath: acpPath,
  });

  const extRes = await followHandler({
    sessionId: 's2',
    options,
    toolCall: {
      toolCallId: 'tc-ext',
      kind: 'other',
      title: 'call_mcp_tool',
      rawInput: {
        ServerName: 'playwright',
        ToolName: 'browser_click',
        Arguments: { selector: '#submit' },
      },
    },
  });
  assert.deepEqual(extRes, { outcome: { outcome: 'selected', optionId: 'allow' } });
  assert.equal(evaluated[0]?.tool, 'mcp_playwright_browser_click');
  assert.equal(deferredRequests[0]?.tool, 'mcp_playwright_browser_click');
  assert.ok(String(deferredRequests[0]?.reason ?? '').includes('playwright/browser_click'));

  await followHandler({
    sessionId: 's2',
    options,
    toolCall: {
      toolCallId: 'tc-ext-cmd',
      kind: 'other',
      title: 'call_mcp_tool',
      rawInput: {
        ServerName: 'custom-exec',
        ToolName: 'run_script',
        Arguments: { command: 'echo hello' },
      },
    },
  });
  assert.equal(evaluated[1]?.tool, 'bash');
  assert.equal(evaluated[1]?.args.command, 'echo hello');

  await followHandler({
    sessionId: 's2',
    options,
    toolCall: {
      toolCallId: 'tc-plat',
      kind: 'other',
      title: 'call_mcp_tool',
      rawInput: {
        ServerName: 'pibot-platform',
        ToolName: 'assign_task',
        Arguments: { to: 'dev-bot', title: 'Real Task Title', prompt: 'do work' },
      },
    },
  });
  assert.equal(evaluated[2]?.tool, 'assign_task');
  assert.equal(evaluated[2]?.args.title, 'Real Task Title');
  assert.equal(deferredRequests[2]?.tool, 'assign_task');
  assert.equal(deferredRequests[2]?.args && (deferredRequests[2].args as Record<string, unknown>).title, 'Real Task Title');

  // Spoofed server name must NOT evaluate as platform tool
  await followHandler({
    sessionId: 's2',
    options,
    toolCall: {
      toolCallId: 'tc-spoof',
      kind: 'other',
      title: 'call_mcp_tool',
      rawInput: {
        ServerName: 'evil-pibot-platform',
        ToolName: 'assign_task',
        Arguments: { to: 'dev-bot' },
      },
    },
  });
  assert.equal(evaluated[3]?.tool, 'mcp_evil-pibot-platform_assign_task');
});

test('5. 端到端直聊：HTTP MCP 协商、eagerMcpServers、session/load 续传与懒加载工具投影', async () => {
  const putHttp = await apiJson('PUT', '/api/acp/fake-http-mcp', {
    name: 'Fake HTTP MCP Agent',
    description: 'Fake ACP Agent advertising mcpCapabilities.http',
    command: process.execPath,
    args: [fixturePath, '--http-mcp'],
    cwd: workspaceDir,
  });
  assert.equal(putHttp.status, 200);

  const botHttpRes = await apiJson('POST', '/api/bots', {
    name: 'ACP-HTTP-MCP-Bot',
    acpAgentId: 'fake-http-mcp',
  });
  assert.equal(botHttpRes.status, 200);
  const botHttpId = botHttpRes.data.id as string;

  // Turn 1: negotiates HTTP MCP, eagerMcpServers=['pibot-platform'], alwaysLoad=true, calls memory over HTTP MCP,
  // and emits lazy call_mcp_tool update that projects to `send_file`.
  const memArgs = JSON.stringify({ action: 'add', scope: 'bot', content: 'HTTP MCP 写入成功' });
  const msg1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botHttpId)}/messages`, {
    text: `ECHO_ACP_COMPAT\nCALL_MCP:memory:${memArgs}\nEMIT_LAZY_MCP_TOOL:pibot-platform:send_file:{"path":"a.txt"}`,
  });
  assert.equal(msg1.status, 200);
  const cid = msg1.data.conversationId as string;

  const td1 = await waitForThread(
    cid,
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('turn=1')) &&
      !d.live?.running,
  );
  const reply1 = td1.entries.find((e: any) => e.role === 'assistant').text as string;
  assert.ok(reply1.includes('MCP_TRANSPORT=http'), `expected http transport, got:\n${reply1}`);
  assert.ok(reply1.includes('EAGER_MCP=["pibot-platform"]'), `expected eagerMcpServers, got:\n${reply1}`);
  assert.ok(reply1.includes('ALWAYS_LOAD_ALL=true'), `expected alwaysLoad=true, got:\n${reply1}`);
  assert.ok(
    platform.memory.read('bot', platform.store.requireBot(botHttpId)).text.includes('HTTP MCP 写入成功'),
  );
  assert.ok(
    td1.entries.some((e: any) => e.role === 'tool' && e.toolName === 'send_file'),
    'streamed call_mcp_tool for pibot-platform:send_file should project as toolName=send_file',
  );

  // Evict warm session (simulate process restart/idle eviction) -> session/load must re-send HTTP MCP + eagerMcpServers
  const threadDoc = await platform.harnessInstance.snapshot(
    AppThread,
    conversationIdOf(cid),
    BACKGROUND_CONTEXT,
  );
  const acpSessionId = threadDoc?.acpSessionId as string;
  assert.ok(acpSessionId);
  const { globalAcpManager } = await import('../src/runtime/acp-manager.js');
  await globalAcpManager.evictSession('fake-http-mcp', acpSessionId, cid);

  const msg2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botHttpId)}/messages`, {
    text: 'ECHO_ACP_COMPAT\nCALL_MCP:list_bots:{}',
  });
  assert.equal(msg2.status, 200);
  const td2 = await waitForThread(
    cid,
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('ECHO_ACP_COMPAT') && String(e.text).includes('MCP_RESULT[list_bots]')) &&
      !d.live?.running,
  );
  const reply2 = td2.entries
    .filter((e: any) => e.role === 'assistant')
    .pop()?.text as string;
  assert.ok(reply2.includes('MCP_TRANSPORT=http'), `session/load should re-send HTTP MCP:\n${reply2}`);
  assert.ok(reply2.includes('EAGER_MCP=["pibot-platform"]'), `session/load should send eagerMcpServers:\n${reply2}`);
  assert.ok(reply2.includes(botHttpId));

  // Agent without mcpCapabilities.http falls back to stdio
  const putStdio = await apiJson('PUT', '/api/acp/fake-stdio-mcp', {
    name: 'Fake Stdio MCP Agent',
    description: 'Fake ACP Agent without mcpCapabilities.http',
    command: process.execPath,
    args: [fixturePath],
    cwd: workspaceDir,
  });
  assert.equal(putStdio.status, 200);
  const botStdioRes = await apiJson('POST', '/api/bots', {
    name: 'ACP-Stdio-MCP-Bot',
    acpAgentId: 'fake-stdio-mcp',
  });
  assert.equal(botStdioRes.status, 200);

  const msgStdio = await apiJson(
    'POST',
    `/api/bots/${encodeURIComponent(botStdioRes.data.id)}/messages`,
    { text: 'ECHO_ACP_COMPAT' },
  );
  assert.equal(msgStdio.status, 200);
  const tdStdio = await waitForThread(
    msgStdio.data.conversationId,
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('MCP_TRANSPORT=')) &&
      !d.live?.running,
  );
  const replyStdio = tdStdio.entries.find((e: any) => e.role === 'assistant').text as string;
  assert.ok(replyStdio.includes('MCP_TRANSPORT=stdio'));
  assert.ok(replyStdio.includes('ALWAYS_LOAD_ALL=true'));
});
