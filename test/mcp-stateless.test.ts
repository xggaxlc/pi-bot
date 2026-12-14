import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import './helpers/hermetic-models.js';
import { McpClient, McpError, type McpTransport } from '@earendil-works/pi-mcp';
import { McpOAuthAuthorizationRequiredError } from '@earendil-works/pi-mcp/oauth';
import type { PlatformEvent } from '../src/runtime/events.js';
import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();

// Isolated data dir must be configured before importing server / config / runtime modules.
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-mcp-stateless-'));
const dataDir = path.join(testDir, 'data');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

// Real stdio stateless server script:
// - If it sees `initialize`, responds -32601 and immediately exits (so same-connection discover fails with connection closed,
//   producing McpInitializeRejectedError whose rejection is McpError(-32601)).
// - If `server/discover` comes first (protocol: '2026-07-28'), responds with stateless discovery & tools.
const statelessStdioScriptPath = path.join(testDir, 'mock-stateless-stdio.mjs');
fs.writeFileSync(
  statelessStdioScriptPath,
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
      error: { code: -32601, message: 'Method not supported: initialize' },
    }) + '\\n', () => {
      process.exit(0);
    });
    return;
  }

  if (msg.method === 'server/discover') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: {} },
        _meta: {
          'io.modelcontextprotocol/serverInfo': { name: 'mock-stateless-stdio', version: '1.0.0' },
        },
      },
    }) + '\\n');
    return;
  }

  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'stateless_ping',
            description: 'Ping via stateless stdio',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
    }) + '\\n');
  }
});
`,
);

const {
  DEFAULT_MCP_PROTOCOL,
  VALID_MCP_PROTOCOLS,
  loadMcpConfig,
  OAUTH_REQUIRED_MESSAGE,
  normalizeMcpProtocol,
} = await import('../src/domain/mcp-config.js');
const {
  McpClientManager,
  closeAllMcpClients,
  mcpToolToDurableTool,
  removeMcpServer,
} = await import('../src/runtime/mcp-manager.js');
const { EventBus } = await import('../src/runtime/events.js');
const { globalMcpElicitationManager } = await import('../src/runtime/mcp-elicitation.js');
const { app } = await import('../src/server.js');

const mcpFormHelpers = await importWeb<{
  buildInitialMcpJson: (server: any) => string;
  buildMcpFormFieldsFromServer: (server?: any) => Record<string, unknown>;
  buildMcpPayloadFromForm: (fields: Record<string, unknown>) => Record<string, unknown>;
  parseMcpJsonPaste: (val: string) => Record<string, unknown>;
}>('features/settings/mcp/mcpFormHelpers');
const { EditMcpModal } = await importWeb<{ EditMcpModal: any }>('features/settings/EditMcpModal');
const { McpServerCard } = await importWeb<{ McpServerCard: any }>('features/settings/mcp/McpServerCard');
const i18n = await importWeb<{ setLocalePreference: (pref: string) => string }>('lib/i18n');

type JsonRpcMessage = Record<string, unknown>;

function createMockTransport(
  onSend: (msg: JsonRpcMessage, emit: (m: JsonRpcMessage) => void) => void | Promise<void>,
): McpTransport & { closed: boolean; sent: JsonRpcMessage[] } {
  const msgHandlers = new Set<(msg: JsonRpcMessage) => void>();
  const closeHandlers = new Set<() => void>();
  const sent: JsonRpcMessage[] = [];
  const emit = (msg: JsonRpcMessage) => {
    queueMicrotask(() => {
      for (const cb of msgHandlers) cb(msg);
    });
  };
  const transport = {
    sendsHeaders: true,
    closed: false,
    sent,
    onMessage(cb: (msg: JsonRpcMessage) => void) {
      msgHandlers.add(cb);
      return () => {
        msgHandlers.delete(cb);
      };
    },
    onClose(cb: () => void) {
      closeHandlers.add(cb);
      return () => {
        closeHandlers.delete(cb);
      };
    },
    onError() {
      return () => {};
    },
    async start() {
      if (transport.closed) throw new Error('transport closed');
    },
    async send(msg: JsonRpcMessage) {
      sent.push(msg);
      await onSend(msg, emit);
    },
    async close() {
      if (transport.closed) return;
      transport.closed = true;
      for (const cb of closeHandlers) cb();
    },
  };
  return transport as unknown as McpTransport & { closed: boolean; sent: JsonRpcMessage[] };
}

async function startLocalStatelessHttpServer(options: {
  mode:
    | 'stateless-strict'
    | 'reject-discover-too'
    | 'reject-32602'
    | 'oauth-on-stateless'
    | 'http200-32601-same-conn'
    | 'http200-32601-fallback';
  seenHeaders?: Array<http.IncomingHttpHeaders>;
  seenMethods?: string[];
}): Promise<{ url: string; close: () => Promise<void> }> {
  let sawInitialize = false;
  let boundPort = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      options.seenHeaders?.push(req.headers);
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = JSON.parse(raw) as { id?: unknown; method?: string };
      if (body.method) options.seenMethods?.push(body.method);

      if (body.method === 'initialize') {
        sawInitialize = true;
        const code = options.mode === 'reject-32602' ? -32602 : -32601;
        const status =
          options.mode === 'http200-32601-same-conn' || options.mode === 'http200-32601-fallback' ? 200 : 400;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            error: {
              code,
              message: code === -32601 ? 'Method not supported: initialize' : 'Invalid params in initialize',
            },
          }),
        );
        return;
      }

      if (body.method === 'server/discover') {
        const rejectSameSession =
          (options.mode === 'stateless-strict' ||
            options.mode === 'oauth-on-stateless' ||
            options.mode === 'http200-32601-fallback') &&
          sawInitialize;
        if (options.mode === 'reject-discover-too' || rejectSameSession) {
          if (rejectSameSession) {
            sawInitialize = false;
            res.writeHead(500, { 'content-type': 'text/plain' });
            res.end('discover rejected after initialize on same session');
            return;
          }
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end('discover always failed');
          return;
        }
        if (options.mode === 'oauth-on-stateless') {
          res.writeHead(401, {
            'content-type': 'application/json',
            'www-authenticate': `Bearer resource_metadata="http://127.0.0.1:${boundPort}/.well-known/oauth-protected-resource"`,
          });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              supportedVersions: ['2026-07-28'],
              capabilities: { tools: {} },
              _meta: {
                'io.modelcontextprotocol/serverInfo': { name: 'local-stateless-http', version: '1.0.0' },
              },
            },
          }),
        );
        return;
      }

      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'drive_probe',
                  description: 'Mock drive tool',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('failed to bind local http server');
  boundPort = addr.port;
  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

after(async () => {
  globalMcpElicitationManager.clearAll();
  globalMcpElicitationManager.setEventBus(undefined);
  await closeAllMcpClients();
  fs.rmSync(testDir, { recursive: true, force: true });
});

test('normalizeMcpProtocol accepts auto/2026-07-28/nullish and rejects invalid values with human-readable error', () => {
  assert.equal(DEFAULT_MCP_PROTOCOL, 'auto');
  assert.deepEqual(VALID_MCP_PROTOCOLS, ['auto', '2026-07-28']);

  assert.equal(normalizeMcpProtocol(undefined), 'auto');
  assert.equal(normalizeMcpProtocol(null), 'auto');
  assert.equal(normalizeMcpProtocol('auto'), 'auto');
  assert.equal(normalizeMcpProtocol('2026-07-28'), '2026-07-28');

  for (const invalid of ['', 'legacy', '2025-11-25', 'stateless', 123, true, {}]) {
    assert.throws(
      () => normalizeMcpProtocol(invalid),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes('auto') &&
        err.message.includes('2026-07-28'),
      `expected normalizeMcpProtocol(${String(invalid)}) to throw`,
    );
  }
});

test('PUT /api/mcp/:id validates protocol and round-trips through GET /api/mcp and mcp.json', async () => {
  const id = 'stateless_http_srv';

  for (const badProtocol of ['', '2025-11-25', 'stateless', 42]) {
    const badRes = await app.request(`/api/mcp/${id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        command: process.execPath,
        args: [statelessStdioScriptPath],
        protocol: badProtocol,
      }),
    });
    assert.equal(badRes.status, 400, `expected 400 for protocol=${String(badProtocol)}`);
    const errBody = (await badRes.json()) as { error?: string };
    assert.ok(errBody.error && errBody.error.length > 0);
  }
  assert.equal(loadMcpConfig().mcpServers?.[id], undefined);

  // Explicit 2026-07-28 connects to stateless stdio server, persists in mcp.json, and returns in GET /api/mcp
  const putRes = await app.request(`/api/mcp/${id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      command: process.execPath,
      args: [statelessStdioScriptPath],
      protocol: '2026-07-28',
    }),
  });
  assert.equal(putRes.status, 200);
  const putBody = (await putRes.json()) as {
    protocol?: string;
    connected?: boolean;
    tools?: Array<{ name: string }>;
  };
  assert.equal(putBody.protocol, '2026-07-28');
  assert.equal(putBody.connected, true);
  assert.deepEqual(putBody.tools?.map((t) => t.name), ['stateless_ping']);

  const listRes = await app.request('/api/mcp');
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as Array<{ name: string; protocol?: string }>;
  assert.equal(listBody.find((s) => s.name === id)?.protocol, '2026-07-28');
  assert.equal(loadMcpConfig().mcpServers?.[id]?.protocol, '2026-07-28');

  // Setting protocol back to 'auto' omits protocol from mcp.json and GET /api/mcp (auto fallback still connects!)
  const autoRes = await app.request(`/api/mcp/${id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      command: process.execPath,
      args: [statelessStdioScriptPath],
      protocol: 'auto',
    }),
  });
  assert.equal(autoRes.status, 200);
  const autoBody = (await autoRes.json()) as Record<string, unknown>;
  assert.equal('protocol' in autoBody, false);
  assert.equal(autoBody.connected, true);

  const rawDisk = loadMcpConfig().mcpServers?.[id] as Record<string, unknown>;
  assert.equal('protocol' in rawDisk, false, 'mcp.json should omit protocol when auto');

  await removeMcpServer(id);
});

test('McpClientManager.connectServer forwards protocol=2026-07-28 to McpClient (skips initialize, sends server/discover)', async () => {
  const manager = new McpClientManager();
  try {
    for (const serverCfg of [
      { command: 'echo', protocol: '2026-07-28' as const },
      { url: 'https://drivemcp.googleapis.com/mcp/v1', protocol: '2026-07-28' as const },
    ]) {
      const sentMethods: string[] = [];
      const transport = createMockTransport((msg, emit) => {
        if (typeof msg.method === 'string') sentMethods.push(msg.method);
        if (msg.method === 'server/discover') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              supportedVersions: ['2026-07-28'],
              capabilities: { tools: {} },
              _meta: {
                'io.modelcontextprotocol/serverInfo': { name: 'drivemcp', version: 'ESF' },
              },
            },
          });
        }
      });

      const name = 'command' in serverCfg ? 'stdio_stateless' : 'http_stateless';
      const client = await manager.connectServer(name, serverCfg, { transport: () => transport });
      assert.equal(client.options.protocol, '2026-07-28');
      assert.equal(client.protocolVersion, '2026-07-28');
      assert.deepEqual(sentMethods, ['server/discover']);
      assert.equal(sentMethods.includes('initialize'), false);
    }

    // Default / auto does NOT set protocol on McpClient and calls initialize first
    const autoMethods: string[] = [];
    const autoTransport = createMockTransport((msg, emit) => {
      if (typeof msg.method === 'string') autoMethods.push(msg.method);
      if (msg.method === 'initialize') {
        emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            serverInfo: { name: 'legacy', version: '1.0.0' },
          },
        });
      }
    });
    const autoClient = await manager.connectServer('auto_legacy', { command: 'echo' }, { transport: () => autoTransport });
    assert.equal(autoClient.options.protocol, undefined);
    assert.equal(autoMethods[0], 'initialize');
  } finally {
    await manager.closeAll();
  }
});

test('auto mode retries with protocol 2026-07-28 on -32601 (McpInitializeRejectedError & HTTP transport rebuild with headers)', async () => {
  const manager = new McpClientManager();

  // 1. Mock transport factory: attempt 1 rejects initialize with -32601 AND rejects discover -> McpInitializeRejectedError;
  //    attempt 2 rebuilds transport & client with protocol '2026-07-28' and succeeds.
  const transports: Array<ReturnType<typeof createMockTransport>> = [];
  try {
    const client = await manager.connectServer(
      'mock_fallback',
      { command: 'echo' },
      {
        transport: () => {
          const attemptIdx = transports.length;
          const t = createMockTransport((msg, emit) => {
            if (msg.method === 'initialize') {
              emit({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32601, message: 'Method not found' },
              });
              return;
            }
            if (msg.method === 'server/discover') {
              if (attemptIdx === 0) {
                emit({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32000, message: 'Session terminated after initialize' },
                });
                return;
              }
              emit({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  supportedVersions: ['2026-07-28'],
                  capabilities: { tools: {} },
                  _meta: {
                    'io.modelcontextprotocol/serverInfo': { name: 'fallback-ok', version: '1.0.0' },
                  },
                },
              });
            }
          });
          transports.push(t);
          return t;
        },
      },
    );

    assert.equal(transports.length, 2, 'must rebuild transport once on -32601');
    assert.equal(transports[0].closed, true, 'first transport must be closed before retry');
    assert.equal(transports[0].sent.map((m) => m.method)[0], 'initialize');
    assert.deepEqual(transports[1].sent.map((m) => m.method), ['server/discover']);
    assert.equal(client.options.protocol, '2026-07-28');
    assert.equal((manager as any).pendingClients.size, 0, 'pendingClients must not leak');

    // 2. Real StreamableHttpTransport against local HTTP server: verifies transport rebuild + custom headers preserved
    const seenHeaders: Array<http.IncomingHttpHeaders> = [];
    const seenMethods: string[] = [];
    const srv = await startLocalStatelessHttpServer({
      mode: 'stateless-strict',
      seenHeaders,
      seenMethods,
    });
    try {
      const httpClient = await manager.connectServer('http_fallback', {
        url: srv.url,
        headers: { Authorization: 'Bearer test-token-123', 'X-Custom': 'val' },
      });
      assert.equal(httpClient.options.protocol, '2026-07-28');
      assert.equal(httpClient.protocolVersion, '2026-07-28');
      assert.deepEqual(seenMethods, ['initialize', 'server/discover', 'server/discover']);
      const lastHeaders = seenHeaders[seenHeaders.length - 1]!;
      assert.equal(lastHeaders['authorization'], 'Bearer test-token-123');
      assert.equal(lastHeaders['x-custom'], 'val');
      assert.equal(lastHeaders['mcp-protocol-version'], '2026-07-28');
      assert.equal(lastHeaders['mcp-method'], 'server/discover');
      assert.equal((manager as any).authProviders.has('http_fallback'), false);
    } finally {
      await srv.close();
    }

    // 3. Direct McpError(-32601) from transport/client connect also triggers retry
    let directCalls = 0;
    const directClient = await manager.connectServer(
      'direct_32601',
      { command: 'echo' },
      {
        transport: () => {
          directCalls += 1;
          const callNum = directCalls;
          return createMockTransport((msg, emit) => {
            if (callNum === 1) {
              throw new McpError(-32601, 'Direct -32601 from transport');
            }
            if (msg.method === 'server/discover') {
              emit({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  supportedVersions: ['2026-07-28'],
                  capabilities: {},
                },
              });
            }
          });
        },
      },
    );
    assert.equal(directCalls, 2);
    assert.equal(directClient.options.protocol, '2026-07-28');
  } finally {
    await manager.closeAll();
  }
});

test('auto fallback throws ORIGINAL error when retry fails, and does not retry other codes or explicit 2026-07-28', async () => {
  const manager = new McpClientManager();

  // 1. Retry fails -> throws ORIGINAL error, cleans up pendingClients & authProviders
  let attemptCount = 0;
  const srvAlwaysFail = await startLocalStatelessHttpServer({ mode: 'reject-discover-too' });
  try {
    await assert.rejects(
      () =>
        manager.connectServer('retry_fails_http', {
          url: srvAlwaysFail.url,
          oauth: { clientId: 'cid' },
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes('Method not supported: initialize') &&
        !err.message.includes('discover always failed'),
    );
    assert.equal(manager.getClient('retry_fails_http'), undefined);
    assert.equal((manager as any).pendingClients.size, 0);
    assert.equal((manager as any).authProviders.size, 0);
    assert.ok(manager.getServerError('retry_fails_http')?.includes('Method not supported: initialize'));

    // Also via mock transport factory to verify exact attempt count = 2 and original error message
    await assert.rejects(
      () =>
        manager.connectServer(
          'retry_fails_mock',
          { command: 'echo' },
          {
            transport: () => {
              attemptCount += 1;
              const current = attemptCount;
              return createMockTransport((msg, emit) => {
                if (msg.method === 'initialize') {
                  emit({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: { code: -32601, message: 'Original -32601 error' },
                  });
                  return;
                }
                if (msg.method === 'server/discover') {
                  emit({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: {
                      code: -32603,
                      message: current === 1 ? 'First discover error' : 'Retry discover error',
                    },
                  });
                }
              });
            },
          },
        ),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes('Original -32601 error') &&
        !err.message.includes('Retry discover error'),
    );
    assert.equal(attemptCount, 2);
    assert.equal((manager as any).pendingClients.size, 0);

    // 2. Non--32601 code (-32602) MUST NOT retry
    let non32601Attempts = 0;
    await assert.rejects(
      () =>
        manager.connectServer(
          'no_retry_32602',
          { command: 'echo' },
          {
            transport: () => {
              non32601Attempts += 1;
              return createMockTransport((msg, emit) => {
                if (msg.method === 'initialize') {
                  emit({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: { code: -32602, message: 'Invalid params' },
                  });
                  return;
                }
                if (msg.method === 'server/discover') {
                  emit({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: { code: -32600, message: 'No discover' },
                  });
                }
              });
            },
          },
        ),
      (err: unknown) => err instanceof Error && err.message.includes('Invalid params'),
    );
    assert.equal(non32601Attempts, 1, 'non--32601 rejection must not retry');

    // 3. Explicit protocol: '2026-07-28' getting -32601 MUST NOT retry
    let explicitAttempts = 0;
    await assert.rejects(
      () =>
        manager.connectServer(
          'no_retry_explicit',
          { command: 'echo', protocol: '2026-07-28' },
          {
            transport: () => {
              explicitAttempts += 1;
              return createMockTransport((msg, emit) => {
                if (msg.method === 'server/discover') {
                  emit({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: { code: -32601, message: 'server/discover unsupported' },
                  });
                }
              });
            },
          },
        ),
      (err: unknown) => err instanceof Error && err.message.includes('server/discover unsupported'),
    );
    assert.equal(explicitAttempts, 1, 'explicit 2026-07-28 must not retry');
  } finally {
    await srvAlwaysFail.close();
    await manager.closeAll();
  }
});

test('stateless MRTR: tools/call receives input_required -> triggers elicitation handler -> resends requestState + inputResponses -> completes', async () => {
  globalMcpElicitationManager.clearAll();
  const bus = new EventBus();
  const events: PlatformEvent[] = [];
  const unsubscribe = bus.subscribe((event) => {
    events.push(event);
    if (event.type === 'mcp_elicitation') {
      const req = event.data as { id: string };
      queueMicrotask(() => {
        globalMcpElicitationManager.decide(req.id, {
          action: 'accept',
          content: { confirm: true },
        });
      });
    }
  });
  globalMcpElicitationManager.setEventBus(bus);

  const manager = new McpClientManager();
  const toolCallRequests: Array<Record<string, unknown>> = [];
  let toolCallRound = 0;

  const transport = createMockTransport((msg, emit) => {
    if (msg.method === 'server/discover') {
      emit({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          supportedVersions: ['2026-07-28'],
          capabilities: { tools: {} },
          _meta: {
            'io.modelcontextprotocol/serverInfo': { name: 'drivemcp', version: 'ESF' },
          },
        },
      });
      return;
    }

    if (msg.method === 'tools/list') {
      emit({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [
            {
              name: 'trash_file',
              description: 'Move file to trash',
              inputSchema: {
                type: 'object',
                properties: { fileId: { type: 'string' } },
                required: ['fileId'],
              },
            },
          ],
        },
      });
      return;
    }

    if (msg.method === 'tools/call') {
      toolCallRound += 1;
      toolCallRequests.push((msg.params ?? {}) as Record<string, unknown>);
      if (toolCallRound === 1) {
        emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            resultType: 'input_required',
            requestState: 'drive-state-token-xyz',
            inputRequests: {
              elicitation: {
                method: 'elicitation/create',
                params: {
                  mode: 'form',
                  message: 'Confirm moving file_123 to trash?',
                  requestedSchema: {
                    type: 'object',
                    properties: {
                      confirm: { type: 'boolean', title: 'Confirm' },
                    },
                    required: ['confirm'],
                  },
                },
              },
            },
          },
        });
        return;
      }

      emit({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          resultType: 'complete',
          content: [{ type: 'text', text: 'File moved to trash' }],
        },
      });
    }
  });

  try {
    const client = await manager.connectServer(
      'drive_mock',
      { url: 'https://drivemcp.googleapis.com/mcp/v1', protocol: '2026-07-28' },
      { transport: () => transport },
    );
    const tools = await client.listTools();
    assert.equal(tools.length, 1);

    const durableTool = mcpToolToDurableTool('drive_mock', tools[0]!, client, manager);
    const result = await (durableTool as any).execute({ fileId: 'file_123' }, undefined, undefined);

    assert.equal(toolCallRequests.length, 2, 'tools/call should execute twice across MRTR');
    assert.equal(toolCallRequests[0]!.name, 'trash_file');
    assert.equal(
      (toolCallRequests[0]!._meta as Record<string, unknown>)['io.modelcontextprotocol/protocolVersion'],
      '2026-07-28',
    );

    // Second request carries requestState + inputResponses from elicitation/create handler
    assert.equal(toolCallRequests[1]!.requestState, 'drive-state-token-xyz');
    assert.deepEqual(toolCallRequests[1]!.inputResponses, {
      elicitation: {
        action: 'accept',
        content: { confirm: true },
      },
    });

    assert.equal(
      events.some((e) => e.type === 'mcp_elicitation'),
      true,
      'elicitation/create handler must be invoked',
    );
    assert.equal(result.isError, false);
    assert.ok(JSON.stringify(result.output).includes('File moved to trash'));
  } finally {
    unsubscribe();
    globalMcpElicitationManager.clearAll();
    globalMcpElicitationManager.setEventBus(undefined);
    await manager.closeAll();
  }
});

test('Web UI helpers, EditMcpModal, and McpServerCard support protocol across en/zh-Hans/zh-Hant', async () => {
  const statelessHttpServer = {
    name: 'drive',
    type: 'sse' as const,
    url: 'https://drivemcp.googleapis.com/mcp/v1',
    protocol: '2026-07-28' as const,
    connected: true,
    tools: [],
  };

  // Round-trip helpers
  const fields = mcpFormHelpers.buildMcpFormFieldsFromServer(statelessHttpServer);
  assert.equal(fields.protocol, '2026-07-28');
  const payload = mcpFormHelpers.buildMcpPayloadFromForm(fields);
  assert.equal(payload.protocol, '2026-07-28');

  const autoFields = mcpFormHelpers.buildMcpFormFieldsFromServer({
    name: 'plain',
    type: 'stdio',
    command: 'node',
    args: [],
    connected: false,
    tools: [],
  });
  assert.equal(autoFields.protocol, 'auto');
  const autoPayload = mcpFormHelpers.buildMcpPayloadFromForm(autoFields);
  assert.equal('protocol' in autoPayload, false);

  // JSON export & paste round-trip + invalid protocol check
  const exported = mcpFormHelpers.buildInitialMcpJson(statelessHttpServer);
  const parsed = mcpFormHelpers.parseMcpJsonPaste(exported);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.protocol, '2026-07-28');

  const nullProtocolParsed = mcpFormHelpers.parseMcpJsonPaste(
    JSON.stringify({ drive: { url: 'https://example.com/mcp', protocol: null } }),
  );
  assert.equal(nullProtocolParsed.ok, true);
  assert.equal(nullProtocolParsed.protocol, 'auto');

  const badParsed = mcpFormHelpers.parseMcpJsonPaste(
    JSON.stringify({ drive: { url: 'https://example.com/mcp', protocol: 'invalid' } }),
  );
  assert.equal(badParsed.ok, false);

  const noop = () => {};
  const expectedTexts: Record<string, [string, string, string]> = {
    'zh-Hans': ['协议', '自动（默认）', '2026-07-28（Stateless）'],
    'zh-Hant': ['協定', '自動（預設）', '2026-07-28（Stateless）'],
    en: ['Protocol', 'Auto (default)', '2026-07-28 (Stateless)'],
  };

  try {
    for (const [locale, [label, optAuto, optStateless]] of Object.entries(expectedTexts)) {
      i18n.setLocalePreference(locale);
      const modalHtml = await renderUi(
        h(EditMcpModal, {
          open: true,
          onOpenChange: noop,
          server: statelessHttpServer,
          onSaved: noop,
        }),
      );
      assert.match(modalHtml, /name="mcp-protocol"/);
      assert.ok(modalHtml.includes(label), `missing ${locale} label`);
      assert.ok(modalHtml.includes(optAuto), `missing ${locale} auto option`);
      assert.ok(modalHtml.includes(optStateless), `missing ${locale} 2026-07-28 option`);
    }
  } finally {
    i18n.setLocalePreference('zh-Hans');
  }

  const cardHtml = await renderUi(
    h(McpServerCard, {
      server: statelessHttpServer,
      isToolsExpanded: false,
      isTesting: false,
      onEdit: noop,
      onDelete: noop,
      onTest: noop,
      onToggleTools: noop,
    }),
  );
  assert.ok(cardHtml.includes('2026-07-28'));
});

test('auto fallback preserves McpOAuthAuthorizationRequiredError and lastChallenge when 2026-07-28 requires OAuth (N1)', async () => {
  const manager = new McpClientManager();
  const seenMethods: string[] = [];
  const srv = await startLocalStatelessHttpServer({
    mode: 'oauth-on-stateless',
    seenMethods,
  });

  try {
    await assert.rejects(
      () =>
        manager.connectServer('stateless_oauth_srv', {
          url: srv.url,
          oauth: { clientId: 'cid' },
        }),
      (err: unknown) => err instanceof McpOAuthAuthorizationRequiredError,
    );
    assert.deepEqual(seenMethods, ['initialize', 'server/discover', 'server/discover']);
    assert.equal(manager.needsSignIn('stateless_oauth_srv'), true);
    const challenge = manager.getLastChallenge('stateless_oauth_srv');
    assert.ok(challenge, 'lastChallenge from 2026-07-28 attempt must be preserved');
    assert.ok(
      challenge.resourceMetadataUrl?.href.includes('/.well-known/oauth-protected-resource'),
      `expected resourceMetadataUrl in challenge, got ${challenge.resourceMetadataUrl}`,
    );
    assert.equal(manager.getServerError('stateless_oauth_srv'), OAUTH_REQUIRED_MESSAGE);
    assert.equal(manager.getClient('stateless_oauth_srv'), undefined);
    assert.equal((manager as any).pendingClients.size, 0);
    assert.equal((manager as any).authProviders.size, 0);
  } finally {
    await srv.close();
    await manager.closeAll();
  }
});

test('HTTP 200 + JSON-RPC -32601 on initialize connects once directly or falls back once without duplicate connections (N5)', async () => {
  const manager = new McpClientManager();

  // Case A: HTTP 200 + -32601 on initialize, server/discover succeeds on the same connection -> 1 attempt only
  const directMethods: string[] = [];
  const srvDirect = await startLocalStatelessHttpServer({
    mode: 'http200-32601-same-conn',
    seenMethods: directMethods,
  });
  try {
    const client = await manager.connectServer('http200_direct', { url: srvDirect.url });
    assert.equal(client.protocolVersion, '2026-07-28');
    assert.equal(client.options.protocol, undefined, 'succeeded in auto mode without fallback');
    assert.deepEqual(directMethods, ['initialize', 'server/discover']);
  } finally {
    await srvDirect.close();
  }

  // Case B: HTTP 200 + -32601 on initialize, same-session discover fails -> falls back to 2026-07-28 exactly once
  const fallbackMethods: string[] = [];
  const srvFallback = await startLocalStatelessHttpServer({
    mode: 'http200-32601-fallback',
    seenMethods: fallbackMethods,
  });
  try {
    const client = await manager.connectServer('http200_fallback', { url: srvFallback.url });
    assert.equal(client.protocolVersion, '2026-07-28');
    assert.equal(client.options.protocol, '2026-07-28');
    assert.deepEqual(fallbackMethods, ['initialize', 'server/discover', 'server/discover']);
  } finally {
    await srvFallback.close();
    await manager.closeAll();
  }
});

test('aborted and concurrent connectServer calls do not retry or overwrite established connections (N5)', async () => {
  const manager = new McpClientManager();

  try {
    // 1. disconnectServer during attempt 1 does NOT trigger 2026-07-28 retry even if attempt 1 rejects with -32601
    let attempt1Count = 0;
    let initSentResolve: (() => void) | undefined;
    const initSent = new Promise<void>((r) => {
      initSentResolve = r;
    });
    let lateEmit: ((msg: JsonRpcMessage) => void) | undefined;
    let lateInitId: unknown;

    const pAbortFirst = manager.connectServer(
      'abort_first',
      { command: 'echo' },
      {
        transport: () => {
          attempt1Count += 1;
          return createMockTransport((msg, emit) => {
            if (msg.method === 'initialize') {
              lateInitId = msg.id;
              lateEmit = emit;
              initSentResolve?.();
            }
          });
        },
      },
    );

    await initSent;
    await manager.disconnectServer('abort_first');
    lateEmit?.({
      jsonrpc: '2.0',
      id: lateInitId,
      error: { code: -32601, message: 'Late -32601 after disconnect' },
    });

    await assert.rejects(() => pAbortFirst);
    assert.equal(attempt1Count, 1, 'aborted first attempt must not trigger 2026-07-28 fallback');
    assert.equal(manager.getClient('abort_first'), undefined);
    assert.equal((manager as any).pendingClients.size, 0);

    // 2. closeAll during fallback attempt 2 aborts cleanly without leaving client or stale serverInfo
    let fallbackReachedResolve: (() => void) | undefined;
    const fallbackReached = new Promise<void>((r) => {
      fallbackReachedResolve = r;
    });
    let fallbackAttempts = 0;
    const pAbortFallback = manager.connectServer(
      'abort_fallback',
      { command: 'echo' },
      {
        transport: () => {
          fallbackAttempts += 1;
          const idx = fallbackAttempts;
          return createMockTransport((msg, emit) => {
            if (idx === 1 && msg.method === 'initialize') {
              emit({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32601, message: 'Method not found' },
              });
              return;
            }
            if (idx === 1 && msg.method === 'server/discover') {
              emit({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32000, message: 'Reject discover on attempt 1' },
              });
              return;
            }
            if (idx === 2 && msg.method === 'server/discover') {
              fallbackReachedResolve?.();
              // Hold until closeAll() closes transport
            }
          });
        },
      },
    );

    await fallbackReached;
    await manager.closeAll();
    await assert.rejects(() => pAbortFallback);
    assert.equal(fallbackAttempts, 2);
    assert.equal(manager.getClient('abort_fallback'), undefined);
    assert.equal(manager.getServerError('abort_fallback'), undefined);
    assert.equal((manager as any).pendingClients.size, 0);

    // 3. Concurrent connectServer while earlier call is mid-fallback must not overwrite the newer connection
    let slowAttempts = 0;
    let slowDiscoverReadyResolve: (() => void) | undefined;
    const slowDiscoverReady = new Promise<void>((r) => {
      slowDiscoverReadyResolve = r;
    });
    let finishSlowDiscover: (() => void) | undefined;

    const pSlow = manager.connectServer(
      'race_srv',
      { command: 'echo' },
      {
        transport: () => {
          slowAttempts += 1;
          const idx = slowAttempts;
          return createMockTransport((msg, emit) => {
            if (idx === 1 && msg.method === 'initialize') {
              emit({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
              return;
            }
            if (idx === 1 && msg.method === 'server/discover') {
              emit({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Reject discover' } });
              return;
            }
            if (idx === 2 && msg.method === 'server/discover') {
              finishSlowDiscover = () => {
                emit({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    supportedVersions: ['2026-07-28'],
                    capabilities: {},
                    _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'stale-slow', version: '0.1' } },
                  },
                });
              };
              slowDiscoverReadyResolve?.();
            }
          });
        },
      },
    );

    await slowDiscoverReady;

    const fastClient = await manager.connectServer(
      'race_srv',
      { command: 'echo' },
      {
        transport: () =>
          createMockTransport((msg, emit) => {
            if (msg.method === 'initialize') {
              emit({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: '2025-11-25',
                  capabilities: {},
                  serverInfo: { name: 'winner-fast', version: '1.0' },
                },
              });
            }
          }),
      },
    );
    manager.setServerInfo('race_srv', { tools: [{ name: 'fast_tool' }], error: undefined });

    finishSlowDiscover?.();
    await assert.rejects(() => pSlow, /aborted/);

    assert.equal(manager.getClient('race_srv'), fastClient);
    assert.equal(fastClient.connectionState, 'connected');
    assert.equal(fastClient.serverInfo?.name, 'winner-fast');
    assert.deepEqual(manager.getServerTools('race_srv'), [{ name: 'fast_tool' }]);
    assert.equal(manager.getServerError('race_srv'), undefined);
    assert.equal((manager as any).pendingClients.size, 0);
  } finally {
    await manager.closeAll();
  }
});

test('stateless MRTR negative controls: decline and cancel send inputResponses without executing completion (N5)', async () => {
  for (const decision of ['decline', 'cancel'] as const) {
    globalMcpElicitationManager.clearAll();
    const bus = new EventBus();
    const events: PlatformEvent[] = [];
    const unsubscribe = bus.subscribe((event) => {
      events.push(event);
      if (event.type === 'mcp_elicitation') {
        const req = event.data as { id: string };
        queueMicrotask(() => {
          globalMcpElicitationManager.decide(req.id, { action: decision });
        });
      }
    });
    globalMcpElicitationManager.setEventBus(bus);

    const manager = new McpClientManager();
    const toolCallRequests: Array<Record<string, unknown>> = [];
    let round = 0;

    const transport = createMockTransport((msg, emit) => {
      if (msg.method === 'server/discover') {
        emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            supportedVersions: ['2026-07-28'],
            capabilities: { tools: {} },
            _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'drivemcp', version: 'ESF' } },
          },
        });
        return;
      }
      if (msg.method === 'tools/list') {
        emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'trash_file',
                description: 'Move file to trash',
                inputSchema: { type: 'object', properties: { fileId: { type: 'string' } }, required: ['fileId'] },
              },
            ],
          },
        });
        return;
      }
      if (msg.method === 'tools/call') {
        round += 1;
        const params = (msg.params ?? {}) as Record<string, unknown>;
        toolCallRequests.push(params);
        if (round === 1) {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              resultType: 'input_required',
              requestState: `state-${decision}`,
              inputRequests: {
                elicitation: {
                  method: 'elicitation/create',
                  params: {
                    mode: 'form',
                    message: 'Confirm moving file_123 to trash?',
                    requestedSchema: {
                      type: 'object',
                      properties: { confirm: { type: 'boolean' } },
                      required: ['confirm'],
                    },
                  },
                },
              },
            },
          });
          return;
        }
        const action = ((params.inputResponses as Record<string, { action?: string }> | undefined)?.elicitation)?.action;
        emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            resultType: 'complete',
            isError: action !== 'accept',
            content: [{ type: 'text', text: `Action aborted by user: ${action}` }],
          },
        });
      }
    });

    try {
      const client = await manager.connectServer(
        `drive_mock_${decision}`,
        { url: 'https://drivemcp.googleapis.com/mcp/v1', protocol: '2026-07-28' },
        { transport: () => transport },
      );
      const tools = await client.listTools();
      const durableTool = mcpToolToDurableTool(`drive_mock_${decision}`, tools[0]!, client, manager);
      const result = await (durableTool as any).execute({ fileId: 'file_123' }, undefined, undefined);

      assert.equal(toolCallRequests.length, 2);
      assert.equal(toolCallRequests[1]!.requestState, `state-${decision}`);
      assert.deepEqual(toolCallRequests[1]!.inputResponses, {
        elicitation: { action: decision },
      });
      assert.equal(
        events.some((e) => e.type === 'mcp_elicitation_resolved' && e.data.action === decision),
        true,
        `expected mcp_elicitation_resolved for ${decision}`,
      );
      assert.equal(result.isError, true);
      assert.ok(JSON.stringify(result.output).includes(`Action aborted by user: ${decision}`));
      assert.equal(JSON.stringify(result.output).includes('File moved to trash'), false);
    } finally {
      unsubscribe();
      globalMcpElicitationManager.clearAll();
      globalMcpElicitationManager.setEventBus(undefined);
      await manager.closeAll();
    }
  }
});

test(
  'live Google Drive MCP endpoint connects without auth under protocol 2026-07-28 (opt-in)',
  { skip: process.env.PI_BOT_LIVE_DRIVE_MCP !== '1' },
  async () => {
    const manager = new McpClientManager();
    try {
      const client = await manager.connectServer('drive_live', {
        url: 'https://drivemcp.googleapis.com/mcp/v1',
        protocol: '2026-07-28',
      });
      assert.equal(client.protocolVersion, '2026-07-28');
      assert.equal(client.serverInfo?.name, 'drivemcp');
      const tools = await client.listTools();
      assert.ok(tools.some((t) => t.name === 'trash_file'));
    } finally {
      await manager.closeAll();
    }
  },
);
