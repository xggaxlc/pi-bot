import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import './helpers/hermetic-models.js';
import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();

// Isolated data dir must be configured before importing server / config / runtime modules.
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-mcp-timeout-'));
const dataDir = path.join(testDir, 'data');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const mockServerScriptPath = path.join(testDir, 'mock-mcp-timeout-server.mjs');
fs.writeFileSync(
  mockServerScriptPath,
  `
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
        serverInfo: { name: 'mock-timeout-server', version: '1.0.0' },
      },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'slow_op',
            description: 'Simulates a tool operation',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: 'ok' }] },
    }) + '\\n');
  }
});
`,
);

const {
  DEFAULT_MCP_CALL_TIMEOUT_MS,
  MIN_MCP_CALL_TIMEOUT_MS,
  MAX_MCP_CALL_TIMEOUT_MS,
  normalizeMcpCallTimeoutMs,
  loadMcpConfig,
} = await import('../src/domain/mcp-config.js');
const {
  McpClientManager,
  closeAllMcpClients,
  mcpToolToDurableTool,
  removeMcpServer,
} = await import('../src/runtime/mcp-manager.js');
const { app } = await import('../src/server.js');

const mcpFormHelpers = await importWeb<{
  buildInitialMcpJson: (server: any) => string;
  buildMcpFormFieldsFromServer: (server?: any) => Record<string, unknown>;
  buildMcpPayloadFromForm: (fields: Record<string, unknown>) => Record<string, unknown>;
  parseMcpJsonPaste: (val: string) => Record<string, unknown>;
}>('features/settings/mcp/mcpFormHelpers');
const { EditMcpModal } = await importWeb<{ EditMcpModal: any }>('features/settings/EditMcpModal');
const { McpServerCard } = await importWeb<{ McpServerCard: any }>('features/settings/mcp/McpServerCard');

after(async () => {
  await closeAllMcpClients();
  fs.rmSync(testDir, { recursive: true, force: true });
});

test('normalizeMcpCallTimeoutMs validates bounds, integers, and nullish values', () => {
  assert.equal(DEFAULT_MCP_CALL_TIMEOUT_MS, 30_000);
  assert.equal(MIN_MCP_CALL_TIMEOUT_MS, 1_000);
  assert.equal(MAX_MCP_CALL_TIMEOUT_MS, 600_000);

  assert.equal(normalizeMcpCallTimeoutMs(undefined), undefined);
  assert.equal(normalizeMcpCallTimeoutMs(null), undefined);

  assert.equal(normalizeMcpCallTimeoutMs(1_000), 1_000);
  assert.equal(normalizeMcpCallTimeoutMs(30_000), 30_000);
  assert.equal(normalizeMcpCallTimeoutMs(600_000), 600_000);

  for (const invalid of [
    0,
    -1,
    -5_000,
    999,
    600_001,
    12_345.6,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    '30000',
    true,
    {},
  ]) {
    assert.throws(
      () => normalizeMcpCallTimeoutMs(invalid),
      /callTimeoutMs/,
      `expected invalid value ${String(invalid)} to throw`,
    );
  }
});

test('mcpToolToDurableTool forwards { timeoutMs } when configured and omits it when unset', async () => {
  const recordedCalls: Array<{ name: string; args: unknown; options: unknown }> = [];
  const fakeClient = {
    callTool: async (name: string, args?: Record<string, unknown>, options?: unknown) => {
      recordedCalls.push({ name, args, options });
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  } as any;

  const toolDef = {
    name: 'slow_op',
    description: 'Slow operation',
    inputSchema: { type: 'object', properties: {} },
  } as any;

  // 1. Via McpClientManager
  const manager = new McpClientManager();
  manager.register('srv_a', fakeClient, 120_000);
  const managedTool = mcpToolToDurableTool('srv_a', toolDef, fakeClient, manager);
  await (managedTool as any).execute({ x: 1 }, undefined, undefined);
  assert.deepEqual(recordedCalls[0], {
    name: 'slow_op',
    args: { x: 1 },
    options: { timeoutMs: 120_000 },
  });

  // Clearing timeout on manager omits options on subsequent call
  manager.setCallTimeoutMs('srv_a', undefined);
  await (managedTool as any).execute({ x: 2 }, undefined, undefined);
  assert.deepEqual(recordedCalls[1], {
    name: 'slow_op',
    args: { x: 2 },
    options: undefined,
  });

  // 2. Without manager, falling back to registration config
  const fallbackWithTimeout = mcpToolToDurableTool('srv_b', toolDef, fakeClient, undefined, {
    callTimeoutMs: 45_000,
  });
  await (fallbackWithTimeout as any).execute({ y: 1 }, undefined, undefined);
  assert.deepEqual(recordedCalls[2], {
    name: 'slow_op',
    args: { y: 1 },
    options: { timeoutMs: 45_000 },
  });

  // 3. Without manager and unset timeout -> passes undefined
  const fallbackUnset = mcpToolToDurableTool('srv_c', toolDef, fakeClient, undefined, {});
  await (fallbackUnset as any).execute({ y: 2 }, undefined, undefined);
  assert.deepEqual(recordedCalls[3], {
    name: 'slow_op',
    args: { y: 2 },
    options: undefined,
  });
});

test('PUT /api/mcp/:id validates callTimeoutMs and round-trips through GET /api/mcp and mcp.json', async () => {
  const id = 'timeout_http_srv';

  for (const badTimeout of [0, -100, 999, 600_001, 1500.5, '60000']) {
    const badRes = await app.request(`/api/mcp/${id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        command: process.execPath,
        args: [mockServerScriptPath],
        callTimeoutMs: badTimeout,
      }),
    });
    assert.equal(badRes.status, 400, `expected 400 for callTimeoutMs=${String(badTimeout)}`);
    const errBody = (await badRes.json()) as { error?: string };
    assert.ok(errBody.error && errBody.error.length > 0);
  }

  // Nothing persisted after failed validations
  assert.equal(loadMcpConfig().mcpServers?.[id], undefined);

  // Valid callTimeoutMs
  const putRes = await app.request(`/api/mcp/${id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      command: process.execPath,
      args: [mockServerScriptPath],
      callTimeoutMs: 90_000,
    }),
  });
  assert.equal(putRes.status, 200);
  const putBody = (await putRes.json()) as { callTimeoutMs?: number; connected?: boolean };
  assert.equal(putBody.callTimeoutMs, 90_000);
  assert.equal(putBody.connected, true);

  // Round-trip via GET /api/mcp
  const listRes = await app.request('/api/mcp');
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as Array<{ name: string; callTimeoutMs?: number }>;
  const item = listBody.find((s) => s.name === id);
  assert.ok(item);
  assert.equal(item.callTimeoutMs, 90_000);

  // Persisted in mcp.json
  assert.equal(loadMcpConfig().mcpServers?.[id]?.callTimeoutMs, 90_000);

  // Clearing callTimeoutMs omits the key from both mcp.json and GET /api/mcp
  const clearRes = await app.request(`/api/mcp/${id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      command: process.execPath,
      args: [mockServerScriptPath],
    }),
  });
  assert.equal(clearRes.status, 200);
  const clearedStatus = (await clearRes.json()) as Record<string, unknown>;
  assert.equal('callTimeoutMs' in clearedStatus, false);

  const listAfterClear = (await (await app.request('/api/mcp')).json()) as Array<Record<string, unknown>>;
  const itemAfterClear = listAfterClear.find((s) => s.name === id);
  assert.ok(itemAfterClear);
  assert.equal('callTimeoutMs' in itemAfterClear, false);

  const rawDisk = loadMcpConfig().mcpServers?.[id] as Record<string, unknown>;
  assert.equal('callTimeoutMs' in rawDisk, false, 'mcp.json should omit callTimeoutMs when unset');

  await removeMcpServer(id);
});

test('mcpFormHelpers edit-and-save round-trip and JSON paste preserve callTimeoutMs', async () => {
  const stdioServer = {
    name: 'slow_stdio',
    type: 'stdio' as const,
    command: 'npx',
    args: ['-y', 'slow-mcp'],
    callTimeoutMs: 120_000,
    connected: true,
    tools: [],
  };

  const sseServer = {
    name: 'slow_sse',
    type: 'sse' as const,
    url: 'https://mcp.example.com/mcp',
    callTimeoutMs: 45_000,
    connected: true,
    tools: [],
  };

  // Edit-and-save preserves callTimeoutMs for both stdio and sse
  const stdioFields = mcpFormHelpers.buildMcpFormFieldsFromServer(stdioServer);
  assert.equal(stdioFields.callTimeoutMs, '120000');
  const stdioPayload = mcpFormHelpers.buildMcpPayloadFromForm(stdioFields);
  assert.equal(stdioPayload.callTimeoutMs, 120_000);

  const sseFields = mcpFormHelpers.buildMcpFormFieldsFromServer(sseServer);
  assert.equal(sseFields.callTimeoutMs, '45000');
  const ssePayload = mcpFormHelpers.buildMcpPayloadFromForm(sseFields);
  assert.equal(ssePayload.callTimeoutMs, 45_000);

  // Unset callTimeoutMs stays omitted
  const unsetFields = mcpFormHelpers.buildMcpFormFieldsFromServer({
    name: 'plain_stdio',
    type: 'stdio',
    command: 'node',
    args: [],
    connected: false,
    tools: [],
  });
  assert.equal(unsetFields.callTimeoutMs, '');
  const unsetPayload = mcpFormHelpers.buildMcpPayloadFromForm(unsetFields);
  assert.equal('callTimeoutMs' in unsetPayload, false);

  // JSON export & paste round-trip
  const exportedJson = mcpFormHelpers.buildInitialMcpJson(stdioServer);
  const parsed = mcpFormHelpers.parseMcpJsonPaste(exportedJson);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.callTimeoutMs, 120_000);

  // EditMcpModal & McpServerCard render callTimeoutMs cleanly
  const noop = () => {};
  const modalHtml = await renderUi(
    h(EditMcpModal, {
      open: true,
      onOpenChange: noop,
      server: stdioServer,
      onSaved: noop,
    }),
  );
  assert.match(modalHtml, /name="mcp-call-timeout-ms"[^>]*value="120000"/);

  const cardHtml = await renderUi(
    h(McpServerCard, {
      server: stdioServer,
      isToolsExpanded: false,
      isTesting: false,
      onEdit: noop,
      onDelete: noop,
      onTest: noop,
      onToggleTools: noop,
    }),
  );
  assert.ok(cardHtml.includes('超时 120s'));
});
