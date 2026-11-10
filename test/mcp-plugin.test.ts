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
  createMcpPlugin,
  createMcpPluginAsync,
  closeAllMcpClients,
  listMcpServersStatus,
  upsertMcpServer,
  removeMcpServer,
  testMcpServer,
  mcpTools,
} = await import('../src/plugins/mcp.js');

const { renderMcpEnvironmentsPrompt } = await import('../src/runtime/threads.js');
const { EXTERNAL_NOTICE } = await import('../src/plugins/external-content.js');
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
  // G-4：MCP 服务器返回的文本是第三方字节，包进 <external source="mcp">。
  assert.equal(addResult.output?.length, 1);
  assert.equal(addResult.output?.[0]?.type, 'text');
  assert.ok(String(addResult.output?.[0]?.text).startsWith('<external source="mcp" server="calc" tool="add_numbers">'));
  assert.ok(String(addResult.output?.[0]?.text).endsWith(`${EXTERNAL_NOTICE}\nSum is: 42\n</external>`));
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
  assert.ok(String(errResult.output?.[0]?.text).startsWith('<external source="mcp"'));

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

  // Verify capability prompt includes MCP tools
  const threadService = (platform as any).threads;
  const instructions = threadService.instructionsFor(bot, {
    kind: 'dm',
    title: 'CalcBot Chat',
    depth: 0,
  });

  assert.ok(
    instructions.includes('mcp_calc_add_numbers'),
    'Bot capability prompt should dynamically include MCP tools',
  );
  assert.ok(
    instructions.includes('<mcp-environments>'),
    'Bot system prompt should inject <mcp-environments> block',
  );
  assert.ok(
    instructions.includes('calc (stdio, 已连接)'),
    'MCP prompt should state calc connection status',
  );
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

test('renderMcpEnvironmentsPrompt renders structured markdown and respects empty state', () => {
  const emptyPrompt = renderMcpEnvironmentsPrompt([]);
  assert.equal(emptyPrompt, '');

  const rendered = renderMcpEnvironmentsPrompt([
    {
      name: 'calc',
      type: 'stdio',
      connected: true,
      tools: [{ name: 'add_numbers' }, { name: 'get_sample_image' }],
    },
    {
      name: 'remote_api',
      type: 'sse',
      connected: false,
      error: 'Connection refused',
      tools: [],
    },
  ]);

  assert.ok(rendered.includes('<mcp-environments>'));
  assert.ok(rendered.includes('calc (stdio, 已连接): 包含工具 mcp_calc_add_numbers, mcp_calc_get_sample_image'));
  assert.ok(rendered.includes('remote_api (sse, 连接失败: Connection refused): 包含工具 无可用工具'));
  assert.ok(rendered.includes('</mcp-environments>'));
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
  const largeInner = largeText.slice(largeHead.length + EXTERNAL_NOTICE.length + 1, -('</external>'.length + 1));
  assert.ok(largeHead.startsWith('<external source="mcp"'));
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
