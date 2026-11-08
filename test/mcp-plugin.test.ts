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
} = await import('../src/plugins/mcp.js');

const { Platform } = await import('../src/runtime/platform.js');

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
  assert.deepEqual(addResult.output, [{ type: 'text', text: 'Sum is: 42' }]);
  assert.equal((addResult.details as any)?.server, 'calc');

  // 2. Test get_sample_image tool
  const imageToolDef = tools.find((t) => t.name === 'get_sample_image')!;
  const durableImage = mcpToolToDurableTool('calc', imageToolDef, client);
  const imageResult = await durableImage.execute({}, {} as any, {} as any);
  assert.equal(imageResult.isError, false);
  assert.equal(imageResult.output?.[0]?.type, 'image');
  assert.equal((imageResult.output?.[0] as any)?.mimeType, 'image/png');

  // 3. Test trigger_error tool (MCP server returns isError: true)
  const errToolDef = tools.find((t) => t.name === 'trigger_error')!;
  const durableErr = mcpToolToDurableTool('calc', errToolDef, client);
  const errResult = await durableErr.execute({}, {} as any, {} as any);
  assert.equal(errResult.isError, true);
  assert.deepEqual(errResult.output, [{ type: 'text', text: 'Calculation overflow failure' }]);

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
  const platform = new Platform();
  await platform.start();

  try {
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
  } finally {
    await platform.stop();
  }
});
