import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// 1. Physical test isolation
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-mcp-test-'));
const data = path.join(testDir, 'data');
fs.mkdirSync(data, { recursive: true, mode: 0o700 });

process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

// 2. Create a minimal standalone Node.js stdio MCP Server script for testing
const mockServerScriptPath = path.join(testDir, 'mock-mcp-server.mjs');
const mockServerCode = `
import readline from 'node:readline';

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: false,
});

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-calc-server', version: '1.0.0' }
      }
    }) + '\\n');
  } else if (msg.method === 'notifications/initialized') {
    // Notification, no reply
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'add_numbers',
            description: 'Adds two numbers together',
            inputSchema: {
              type: 'object',
              properties: {
                a: { type: 'number', description: 'First number' },
                b: { type: 'number', description: 'Second number' }
              },
              required: ['a', 'b']
            }
          },
          {
            name: 'get_sample_image',
            description: 'Returns a sample PNG image',
            inputSchema: { type: 'object', properties: {} }
          },
          {
            name: 'trigger_error',
            description: 'Triggers an intentional tool error',
            inputSchema: { type: 'object', properties: {} }
          }
        ]
      }
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params;
    if (name === 'add_numbers') {
      const sum = (args?.a ?? 0) + (args?.b ?? 0);
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: 'Sum is: ' + sum }]
        }
      }) + '\\n');
    } else if (name === 'get_sample_image') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', mimeType: 'image/png' }]
        }
      }) + '\\n');
    } else if (name === 'trigger_error') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: 'Calculation overflow failure' }],
          isError: true
        }
      }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'Tool not found: ' + name }
      }) + '\\n');
    }
  }
});
`;
fs.writeFileSync(mockServerScriptPath, mockServerCode);

// 2b. Second mock MCP Server script for dynamic upsert testing
const mockServer2ScriptPath = path.join(testDir, 'mock-mcp-server-2.mjs');
const mockServer2Code = `
import readline from 'node:readline';

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: false,
});

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-db-server', version: '1.0.0' }
      }
    }) + '\\n');
  } else if (msg.method === 'notifications/initialized') {
    // Notification
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'query_db',
            description: 'Executes a database query',
            inputSchema: {
              type: 'object',
              properties: {
                query: { type: 'string' }
              },
              required: ['query']
            }
          }
        ]
      }
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: 'Result rows: []' }]
      }
    }) + '\\n');
  }
});
`;
fs.writeFileSync(mockServer2ScriptPath, mockServer2Code);

// Seed mcp.json in the test directory
const mcpJsonPath = path.join(data, 'mcp.json');
const initialMcpConfig = {
  mcpServers: {
    calc: {
      command: 'node',
      args: [mockServerScriptPath],
    },
  },
};
fs.writeFileSync(mcpJsonPath, JSON.stringify(initialMcpConfig, null, 2), { mode: 0o600 });

const {
  loadMcpConfig,
  saveMcpConfig,
  sanitizeMcpToolName,
  mcpToolToDurableTool,
  McpClientManager,
  initMcp,
  createMcpPluginAsync,
  closeAllMcpClients,
  listMcpServersStatus,
  upsertMcpServer,
  setMcpServerEnabled,
  removeMcpServer,
  testMcpServer,
  mcpTools,
  withMcpServerLock,
} = await import('../src/plugins/mcp.js');

const { EXTERNAL_NOTICE } = await import('../src/security/external-content.js');
const { app, platform } = await import('../src/server.js');

after(async () => {
  await closeAllMcpClients();
  fs.rmSync(testDir, { recursive: true, force: true });
});

test('loadMcpConfig handles missing, empty, and invalid files safely', () => {
  const missingPath = path.join(testDir, 'non-existent-mcp.json');
  const configMissing = loadMcpConfig(missingPath);
  assert.deepEqual(configMissing, { mcpServers: {} });

  const emptyPath = path.join(testDir, 'empty-mcp.json');
  fs.writeFileSync(emptyPath, '   \n  ');
  const configEmpty = loadMcpConfig(emptyPath);
  assert.deepEqual(configEmpty, { mcpServers: {} });

  const corruptPath = path.join(testDir, 'corrupt-mcp.json');
  fs.writeFileSync(corruptPath, '{ malformed json: true');
  const configCorrupt = loadMcpConfig(corruptPath);
  assert.deepEqual(configCorrupt, { mcpServers: {} });

  const validPath = path.join(testDir, 'valid-mcp.json');
  const validData = {
    mcpServers: {
      fs: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem'],
      },
      remote: {
        url: 'https://mcp.example.com/sse',
        headers: { Authorization: 'Bearer token123' },
      },
    },
  };
  saveMcpConfig(validData, validPath);
  const reloaded = loadMcpConfig(validPath);
  assert.deepEqual(reloaded, validData);

  // Verify file permissions 0o600
  const stat = fs.statSync(validPath);
  assert.equal(stat.mode & 0o777, 0o600);
});

test('sanitizeMcpToolName normalizes special characters correctly', () => {
  assert.equal(sanitizeMcpToolName('calc', 'add'), 'mcp_calc_add');
  assert.equal(sanitizeMcpToolName('my-service', 'read_file'), 'mcp_my-service_read_file');
  assert.equal(sanitizeMcpToolName('service.v1', 'tool.exec!'), 'mcp_service_v1_tool_exec_');
});

test('mcpToolToDurableTool bridges tool calls, parses results and handles errors', async () => {
  const manager = new McpClientManager();
  const client = await manager.connectServer('calc', {
    command: 'node',
    args: [mockServerScriptPath],
  });

  const tools = await client.listTools();
  assert.equal(tools.length, 3);

  // 1. Test add_numbers tool
  const addToolDef = tools.find((t) => t.name === 'add_numbers')!;
  assert.ok(addToolDef);
  const durableAdd = mcpToolToDurableTool('calc', addToolDef, client);

  assert.equal(durableAdd.name, 'mcp_calc_add_numbers');
  assert.equal(durableAdd.description, 'Adds two numbers together');
  assert.deepEqual(durableAdd.parameters, addToolDef.inputSchema);

  // Execute add_numbers
  const addResult = await durableAdd.execute({ a: 15, b: 27 }, {} as any, {} as any);
  assert.equal(addResult.isError, false);
  // G-4：MCP 服务器返回的文本是第三方字节，包进 <untrusted_data source="mcp">。
  assert.equal(addResult.output?.length, 1);
  assert.equal(addResult.output?.[0]?.type, 'text');
  assert.ok(String(addResult.output?.[0]?.text).startsWith('<untrusted_data source="mcp" server="calc" tool="add_numbers">'));
  assert.ok(String(addResult.output?.[0]?.text).endsWith(`${EXTERNAL_NOTICE}\nSum is: 42\n</untrusted_data>`));
  assert.equal((addResult.details as any)?.server, 'calc');

  // 2. Test get_sample_image tool
  const imageToolDef = tools.find((t) => t.name === 'get_sample_image')!;
  const durableImage = mcpToolToDurableTool('calc', imageToolDef, client);
  const imageResult = await durableImage.execute({}, {} as any, {} as any);
  assert.equal(imageResult.isError, false);
  // 图片块包不进标签：前面补一条声明，图片本身保持原样且在它后面。
  assert.equal(imageResult.output?.[0]?.type, 'text');
  assert.ok(String(imageResult.output?.[0]?.text).startsWith(EXTERNAL_NOTICE));
  assert.equal(imageResult.output?.[1]?.type, 'image');
  assert.equal((imageResult.output?.[1] as any)?.mimeType, 'image/png');

  // 3. Test trigger_error tool (MCP server returns isError: true)
  const errToolDef = tools.find((t) => t.name === 'trigger_error')!;
  const durableErr = mcpToolToDurableTool('calc', errToolDef, client);
  const errResult = await durableErr.execute({}, {} as any, {} as any);
  assert.equal(errResult.isError, true);
  assert.equal(errResult.output?.length, 1);
  assert.ok(String(errResult.output?.[0]?.text).includes('Calculation overflow failure'));
  assert.ok(String(errResult.output?.[0]?.text).startsWith('<untrusted_data source="mcp"'));

  // 4. Test client call exception handling (simulate tool call throwing)
  const durableMissing = mcpToolToDurableTool(
    'calc',
    {
      name: 'non_existent_tool',
      inputSchema: {},
    },
    client,
  );
  const thrownResult = await durableMissing.execute({}, {} as any, {} as any);
  assert.equal(thrownResult.isError, true);
  assert.match((thrownResult.output?.[0] as any)?.text, /MCP tool error/);

  await manager.closeAll();
});

test('createMcpPlugin loads mcp.json and builds Extension with tools', async () => {
  const manager = new McpClientManager();
  const extension = await createMcpPluginAsync({
    configPath: mcpJsonPath,
    manager,
  });

  assert.equal(extension.name, 'mcp');
  assert.ok(extension.tools && extension.tools.length >= 3);

  const toolNames = extension.tools.map((t) => t.name);
  assert.ok(toolNames.includes('mcp_calc_add_numbers'));
  assert.ok(toolNames.includes('mcp_calc_get_sample_image'));
  assert.ok(toolNames.includes('mcp_calc_trigger_error'));

  await manager.closeAll();
});

test('Platform initializes MCP plugin and registers MCP tools for Bots end-to-end', async () => {
  const bot = platform.store.createBot({ name: 'CalcBot' });
  const dm = await platform.ensureDmThread(bot.id);
  assert.ok(dm);

  // P-d（D174）：MCP 工具一律 deferred —— 不进当轮请求，也不再写进能力清单（名字写着、当轮又不提供，模型只会去调一个
  // 它没有的工具）。服务器列表那一整块提示词同时删了，MCP 的发现入口只剩 `tool_search`（上游描述里就写着这一句）。
  const threadService = (platform as any).threads;
  const instructions = threadService.instructionsFor(bot, {
    kind: 'dm',
    title: 'CalcBot Chat',
    depth: 0,
  });

  assert.ok(!instructions.includes('mcp_calc_add_numbers'), '延迟的 MCP 工具不该出现在能力清单里');
  assert.ok(!instructions.includes('<mcp-environments>'), 'MCP 提示词块已删');

  const mcpExtension = (platform as any).extensions.get('mcp');
  const mcpToolNames = ((mcpExtension?.tools ?? []) as { name: string }[]).map((tool) => tool.name);
  assert.ok(mcpToolNames.includes('mcp_calc_add_numbers'), 'MCP 工具仍然注册，只是延迟到 tool_search 之后');
  for (const tool of (mcpExtension?.tools ?? []) as { name: string; deferred?: boolean }[]) {
    assert.equal(tool.deferred, true, `${tool.name} 必须 deferred`);
  }
});

test('MCP server management: listMcpServersStatus, upsertMcpServer, testMcpServer, removeMcpServer', async () => {
  // 1. Initial list should show calc
  const initialList = listMcpServersStatus(mcpJsonPath);
  assert.equal(initialList.length, 1);
  assert.equal(initialList[0].name, 'calc');
  assert.equal(initialList[0].type, 'stdio');

  // 2. Test server
  const testRes = await testMcpServer('calc', mcpJsonPath);
  assert.equal(testRes.ok, true);
  assert.equal(testRes.status.connected, true);
  assert.equal(testRes.status.tools.length, 3);

  // 3. Upsert a new db server
  const dbStatus = await upsertMcpServer(
    'db',
    {
      command: 'node',
      args: [mockServer2ScriptPath],
    },
    mcpJsonPath,
  );
  assert.equal(dbStatus.name, 'db');
  assert.equal(dbStatus.connected, true);
  assert.equal(dbStatus.tools.length, 1);
  assert.equal(dbStatus.tools[0].name, 'query_db');

  // Verify mcpTools dynamically contains query_db
  assert.ok(mcpTools.some((t) => t.name === 'mcp_db_query_db'));

  // List should now have 2 servers
  const listAfterUpsert = listMcpServersStatus(mcpJsonPath);
  assert.equal(listAfterUpsert.length, 2);

  // 4. Remove db server
  const removed = await removeMcpServer('db', mcpJsonPath);
  assert.equal(removed, true);
  assert.ok(!mcpTools.some((t) => t.name === 'mcp_db_query_db'));

  const listAfterRemove = listMcpServersStatus(mcpJsonPath);
  assert.equal(listAfterRemove.length, 1);

  // Non-existent remove returns false
  const notFoundRemove = await removeMcpServer('ghost', mcpJsonPath);
  assert.equal(notFoundRemove, false);
});

test('REST API: /api/mcp routes perform query, upsert, test, and delete', async () => {
  // 1. GET /api/mcp
  const listRes = await app.request('/api/mcp');
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as any[];
  assert.ok(Array.isArray(listBody));
  assert.ok(listBody.some((s) => s.name === 'calc'));

  // 2. PUT /api/mcp/:id invalid cases
  const badIdRes = await app.request('/api/mcp/invalid%20name!', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ command: 'node' }),
  });
  assert.equal(badIdRes.status, 400);

  const missingConfigRes = await app.request('/api/mcp/bad_server', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(missingConfigRes.status, 400);

  // 3. PUT /api/mcp/api_test_server
  const createRes = await app.request('/api/mcp/api_test_server', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      command: 'node',
      args: [mockServer2ScriptPath],
    }),
  });
  assert.equal(createRes.status, 200);
  const createdBody = (await createRes.json()) as any;
  assert.equal(createdBody.name, 'api_test_server');
  assert.equal(createdBody.connected, true);
  assert.equal(createdBody.tools.length, 1);

  // 4. POST /api/mcp/api_test_server/test
  const testRes = await app.request('/api/mcp/api_test_server/test', {
    method: 'POST',
  });
  assert.equal(testRes.status, 200);
  const testBody = (await testRes.json()) as any;
  assert.equal(testBody.ok, true);
  assert.equal(testBody.status.connected, true);

  // 5. DELETE /api/mcp/api_test_server
  const deleteRes = await app.request('/api/mcp/api_test_server', {
    method: 'DELETE',
  });
  assert.equal(deleteRes.status, 200);
  const deleteBody = (await deleteRes.json()) as any;
  assert.equal(deleteBody.ok, true);
  assert.equal(deleteBody.id, 'api_test_server');

  // Repeat delete gives 404
  const repeatDelete = await app.request('/api/mcp/api_test_server', {
    method: 'DELETE',
  });
  assert.equal(repeatDelete.status, 404);
});

test('MCP resilience: handles large payloads, process crash/SIGKILL, and clean recovery', async () => {
  // 1. Create a specialized mock MCP server for resilience & edge testing
  const crashServerPath = path.join(testDir, 'mock-mcp-server-crash.mjs');
  const crashServerCode = `
import readline from "node:readline";

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: false,
});

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-resilience-server", version: "1.0.0" }
      }
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "echo_large",
            description: "Returns large text payload",
            inputSchema: {
              type: "object",
              properties: {
                kb: { type: "number", description: "Payload size in KB" }
              }
            }
          },
          {
            name: "self_crash",
            description: "Intentionally exits process with code 42",
            inputSchema: { type: "object", properties: {} }
          }
        ]
      }
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params;
    if (name === "echo_large") {
      const kb = Number(args?.kb) || 512;
      const bigText = "X".repeat(kb * 1024);
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: bigText }]
        }
      }) + "\\n");
    } else if (name === "self_crash") {
      // Intentionally terminate the process mid-call
      process.exit(42);
    }
  }
});
`;
  fs.writeFileSync(crashServerPath, crashServerCode);

  // 2. Upsert the resilience server
  const upsertStatus = await upsertMcpServer('resilience_srv', {
    command: 'node',
    args: [crashServerPath],
  });
  assert.equal(upsertStatus.connected, true);
  assert.equal(upsertStatus.tools.length, 2);

  // 3. Test 1MB large payload transfer
  const largeTool = mcpTools.find((t) => t.name === 'mcp_resilience_srv_echo_large');
  assert.ok(largeTool);
  const largeRes = await (largeTool as any).execute({ kb: 1024 });
  assert.equal(largeRes.isError, false);
  assert.ok(largeRes.output && largeRes.output[0].text);
  // 包裹后长度 = 正文 + 标签与提示行；正文本身仍然是完整的 1MB。
  const largeText = String(largeRes.output[0].text);
  const largeHead = largeText.slice(0, largeText.indexOf('\n') + 1);
  const largeInner = largeText.slice(largeHead.length + EXTERNAL_NOTICE.length + 1, -('</untrusted_data>'.length + 1));
  assert.ok(largeHead.startsWith('<untrusted_data source="mcp"'));
  assert.equal(largeInner.length, 1024 * 1024);

  // 4. Test intentional process crash mid-tool execution
  const crashTool = mcpTools.find((t) => t.name === 'mcp_resilience_srv_self_crash');
  assert.ok(crashTool);
  const crashRes = await (crashTool as any).execute({});
  assert.equal(crashRes.isError, true);
  assert.ok(crashRes.output[0].text.includes('MCP tool error'));

  // 5. Recovery test: testMcpServer reconnects and restarts the process automatically
  const recoveryRes = await testMcpServer('resilience_srv');
  assert.equal(recoveryRes.ok, true);
  assert.equal(recoveryRes.status.connected, true);
  assert.equal(recoveryRes.status.tools.length, 2);

  // 6. Test invalid crashing command does not cause uncaught crash
  const failingCmdStatus = await upsertMcpServer('failing_srv', {
    command: 'node',
    args: ['-e', 'process.exit(1)'],
  });
  assert.equal(failingCmdStatus.connected, false);
  assert.ok(failingCmdStatus.error);

  // 7. Cleanup both test servers cleanly
  await removeMcpServer('resilience_srv');
  await removeMcpServer('failing_srv');
  assert.equal(mcpTools.some((t) => t.name.startsWith('mcp_resilience_srv_')), false);
  assert.equal(mcpTools.some((t) => t.name.startsWith('mcp_failing_srv_')), false);
});

test('initMcp connects servers in parallel with per-server timeout, deterministic tool order, and live manager client lookup', async () => {
  const savedTools = [...mcpTools];
  const manager = new McpClientManager();

  // Barrier proves serverA and serverB connect concurrently (sequential would deadlock).
  let markBStarted!: () => void;
  const bStarted = new Promise<void>((resolve) => {
    markBStarted = resolve;
  });

  const makeFakeClient = (tag: string, toolName: string) =>
    ({
      connectionState: 'connected',
      listTools: async () => [{ name: toolName, description: `${tag} tool`, inputSchema: { type: 'object', properties: {} } }],
      callTool: async (name: string) => ({ content: [{ type: 'text', text: `${tag}:${name}` }], isError: false }),
      close: async () => {},
    }) as any;

  const clientA = makeFakeClient('A1', 'alpha');
  const clientB = makeFakeClient('B1', 'beta');
  const clientA2 = makeFakeClient('A2', 'alpha');

  let hangTimer: ReturnType<typeof setTimeout> | undefined;
  let disconnectCalledFor: string[] = [];

  const fakeManager = Object.assign(manager, {
    connectServer: async (name: string) => {
      if (name === 'alpha') {
        await bStarted;
        manager.register(name, clientA);
        return clientA;
      }
      if (name === 'beta') {
        markBStarted();
        manager.register(name, clientB);
        return clientB;
      }
      if (name === 'slow') {
        return await new Promise<any>((resolve) => {
          hangTimer = setTimeout(() => resolve(makeFakeClient('SLOW', 'never')), 10_000);
          hangTimer.unref?.();
        });
      }
      throw new Error(`unexpected server ${name}`);
    },
    disconnectServer: async (name: string) => {
      disconnectCalledFor.push(name);
    },
  });

  try {
    const tools = await initMcp({
      manager: fakeManager,
      timeoutMs: 80,
      config: {
        mcpServers: {
          alpha: { command: 'node', args: [] },
          slow: { command: 'node', args: [] },
          beta: { command: 'node', args: [] },
        },
      },
    });

    // Deterministic config order: alpha tools come before beta tools; slow timed out and was skipped.
    assert.deepEqual(
      tools.map((t) => t.name),
      ['mcp_alpha_alpha', 'mcp_beta_beta'],
    );
    assert.ok(disconnectCalledFor.includes('slow'), 'timed out server should be disconnected');
    assert.match(fakeManager.getServerError('slow') ?? '', /timed out/);
    assert.equal(fakeManager.getServerTools('alpha').length, 1);
    assert.equal(fakeManager.getServerTools('beta').length, 1);

    // Live client lookup: replacing alpha's client in manager makes the existing tool execute against clientA2.
    fakeManager.register('alpha', clientA2);
    const alphaTool = tools.find((t) => t.name === 'mcp_alpha_alpha')!;
    const res = await (alphaTool as any).execute({}, {} as any, {} as any);
    assert.equal(res.isError, false);
    assert.ok(String(res.output?.[0]?.text).includes('A2:alpha'), 'must use updated client from manager.getClient()');
  } finally {
    if (hangTimer !== undefined) clearTimeout(hangTimer);
    mcpTools.length = 0;
    mcpTools.push(...savedTools);
  }
});

test('initMcp skips disabled servers (enabled: false)', async () => {
  const savedTools = [...mcpTools];
  const manager = new McpClientManager();
  const connectedNames: string[] = [];
  const fakeManager = Object.assign(manager, {
    connectServer: async (name: string) => {
      connectedNames.push(name);
      const client = {
        connectionState: 'connected',
        listTools: async () => [{ name: 'ping', description: 'ping', inputSchema: { type: 'object' } }],
        callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
        close: async () => {},
      } as any;
      manager.register(name, client);
      return client;
    },
  });

  try {
    const tools = await initMcp({
      manager: fakeManager,
      config: {
        mcpServers: {
          active_srv: { command: 'node', args: [] },
          disabled_srv: { command: 'node', args: [], enabled: false },
        },
      },
    });
    assert.deepEqual(connectedNames, ['active_srv']);
    assert.deepEqual(tools.map((t) => t.name), ['mcp_active_srv_ping']);
  } finally {
    mcpTools.length = 0;
    mcpTools.push(...savedTools);
  }
});

test('setMcpServerEnabled and PATCH /api/mcp/:id/enabled toggle MCP server cleanly without losing config', async () => {
  const { codemodeMcpNamespaces } = await import('../src/plugins/mcp.js');
  const id = 'toggle_srv';
  const created = await upsertMcpServer(id, {
    command: process.execPath,
    args: [mockServerScriptPath],
  });
  assert.equal(created.enabled, true);
  assert.equal(created.connected, true);
  assert.ok(mcpTools.some((t) => t.name === 'mcp_toggle_srv_add_numbers'));
  assert.ok(codemodeMcpNamespaces.some((ns) => ns.name === id));

  // Disable via HTTP PATCH /api/mcp/:id/enabled
  const disableRes = await app.request(`/api/mcp/${id}/enabled`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disableRes.status, 200);
  const disabledStatus = (await disableRes.json()) as any;
  assert.equal(disabledStatus.enabled, false);
  assert.equal(disabledStatus.connected, false);
  assert.deepEqual(disabledStatus.tools, []);
  assert.equal(mcpTools.some((t) => t.name.startsWith('mcp_toggle_srv_')), false);
  assert.equal(codemodeMcpNamespaces.some((ns) => ns.name === id), false);

  // Config remains in mcp.json with enabled: false
  const cfgAfterDisable = loadMcpConfig();
  assert.equal(cfgAfterDisable.mcpServers?.[id]?.enabled, false);

  // Editing while disabled without specifying `enabled` preserves disabled state & stays disconnected
  const editedWhileDisabled = await upsertMcpServer(id, {
    command: process.execPath,
    args: [mockServerScriptPath],
    env: { FOO: 'bar' },
  });
  assert.equal(editedWhileDisabled.enabled, false);
  assert.equal(editedWhileDisabled.connected, false);

  // testMcpServer refuses disabled server without connecting
  const testDisabled = await testMcpServer(id);
  assert.equal(testDisabled.ok, false);
  assert.match(testDisabled.error ?? '', /已禁用/);
  assert.equal(testDisabled.status.connected, false);

  // Re-enable via HTTP PATCH /api/mcp/:id/enabled
  const enableRes = await app.request(`/api/mcp/${id}/enabled`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enableRes.status, 200);
  const enabledStatus = (await enableRes.json()) as any;
  assert.equal(enabledStatus.enabled, true);
  assert.equal(enabledStatus.connected, true);
  assert.ok(enabledStatus.tools.length > 0);
  assert.ok(mcpTools.some((t) => t.name === 'mcp_toggle_srv_add_numbers'));
  assert.ok(codemodeMcpNamespaces.some((ns) => ns.name === id));
  assert.equal(loadMcpConfig().mcpServers?.[id]?.enabled, undefined);

  // Unknown server -> 404
  const missingRes = await app.request('/api/mcp/does_not_exist/enabled', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(missingRes.status, 404);

  // Cleanup
  await setMcpServerEnabled(id, false);
  await removeMcpServer(id);
});

test('withMcpServerLock：同名服务串行、不同名并行、前一个失败不堵后一个', async () => {
  const order: string[] = [];
  await Promise.all([
    withMcpServerLock('lock_srv_a', async () => {
      order.push('a1-start');
      await new Promise((resolve) => setTimeout(resolve, 25));
      order.push('a1-end');
    }),
    withMcpServerLock('lock_srv_a', async () => {
      order.push('a2-start');
      order.push('a2-end');
    }),
  ]);
  assert.deepEqual(order, ['a1-start', 'a1-end', 'a2-start', 'a2-end'], '同名服务必须一个跑完再跑下一个');

  // 不同服务名不共享队列：慢的那条不该把另一条也拦下。
  const parallel: string[] = [];
  await Promise.all([
    withMcpServerLock('lock_srv_b', async () => {
      parallel.push('b-start');
      await new Promise((resolve) => setTimeout(resolve, 30));
      parallel.push('b-end');
    }),
    withMcpServerLock('lock_srv_c', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      parallel.push('c');
    }),
  ]);
  assert.ok(parallel.indexOf('c') < parallel.indexOf('b-end'), '不同服务名的任务要能并行');

  // 前一个抛错不能把队列卡死，也不能把错误吞掉。
  await assert.rejects(() => withMcpServerLock('lock_srv_d', async () => {
    throw new Error('boom');
  }), /boom/);
  assert.equal(await withMcpServerLock('lock_srv_d', async () => 'after-failure'), 'after-failure');
});

test('所有改配置 / 连断的入口都排在同一条 per-server 队列里（源码接线）', async () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'src/runtime/mcp-manager/service.ts'), 'utf8');
  for (const fn of ['setMcpServerEnabled', 'upsertMcpServer', 'removeMcpServer', 'testMcpServer']) {
    const start = source.indexOf(`export async function ${fn}(`);
    assert.ok(start > 0, `找不到 ${fn} 的导出`);
    const head = source.slice(start, start + 400);
    assert.ok(
      head.includes('withMcpServerLock('),
      `${fn} 必须包进 withMcpServerLock（否则两个窗口同时点会读到写盘前的配置）`,
    );
  }
  // 服务名级 key：队列不能退化成一把全局锁（那会把无关服务也串起来）。
  assert.match(source, /const serverOpQueue = new Map<string, Promise<unknown>>\(\);/);
  assert.match(source, /if \(serverOpQueue\.get\(serverName\) === tail\) serverOpQueue\.delete\(serverName\);/);
});

test('并发点开关：两个 setMcpServerEnabled 落到同一个服务也不会留下「配置说禁用、工具还挂着」', async () => {
  const id = 'concurrent_toggle_srv';
  await upsertMcpServer(id, { command: process.execPath, args: [mockServerScriptPath] });
  const [disabled, enabled] = await Promise.all([
    setMcpServerEnabled(id, false),
    setMcpServerEnabled(id, true),
  ]);
  assert.equal(disabled?.name, id);
  assert.equal(enabled?.name, id);

  // 队列让「后一个」真的在后：最终状态 = 最后一次调用的意图（启用）。
  const status = listMcpServersStatus().find((s) => s.name === id)!;
  assert.equal(status.enabled, true);
  assert.equal(status.connected, true);
  assert.ok(status.tools.length > 0);
  assert.equal(loadMcpConfig().mcpServers?.[id]?.enabled, undefined);
  assert.ok(mcpTools.some((t) => t.name.startsWith(`mcp_${id}_`)), '工具挂上了，没有孤儿子进程抢跑');

  await setMcpServerEnabled(id, false);
  await removeMcpServer(id);
});

test('testMcpServer 对配置里不存在的服务把 enabled 留成未知（undefined），不冒充「已禁用」', async () => {
  const res = await testMcpServer('ghost_srv_not_configured');
  assert.equal(res.ok, false);
  assert.match(res.error ?? '', /未在配置中找到/);
  assert.equal(res.status.enabled, undefined, '未知 ≠ 禁用：false 会被前端画成「已禁用」');

  // 反向对照：配置里存在但显式禁用，仍然是明确的 false（两种状态不许混）。
  const id = 'explicitly_disabled_srv';
  await upsertMcpServer(id, { command: process.execPath, args: [mockServerScriptPath] });
  await setMcpServerEnabled(id, false);
  const disabled = await testMcpServer(id);
  assert.equal(disabled.ok, false);
  assert.equal(disabled.status.enabled, false);
  assert.match(disabled.error ?? '', /已禁用/);
  await removeMcpServer(id);
});
