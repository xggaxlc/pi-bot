import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { McpClient } from '@earendil-works/pi-mcp';
import { registerMcp } from '../src/routes/mcp.js';
import { EventBus, type PlatformEvent } from '../src/runtime/events.js';
import {
  MAX_PENDING_ELICITATIONS_PER_SERVER,
  McpElicitationManager,
  McpElicitationProtocolError,
  globalMcpElicitationManager,
  validateAndSanitizeElicitationContent,
} from '../src/runtime/mcp-elicitation.js';
import { McpClientManager } from '../src/runtime/mcp-manager/client.js';
import type { Platform } from '../src/runtime/platform.js';

type Transport = Parameters<McpClient['connect']>[0];
type JsonRpcMessage = Record<string, unknown>;

function createMockTransport(onSend: (msg: JsonRpcMessage, emit: (m: JsonRpcMessage) => void) => void): Transport {
  const msgHandlers = new Set<(msg: JsonRpcMessage) => void>();
  const closeHandlers = new Set<() => void>();
  const emit = (msg: JsonRpcMessage) => {
    queueMicrotask(() => {
      for (const cb of msgHandlers) cb(msg);
    });
  };
  const transport = {
    onMessage(cb: (msg: JsonRpcMessage) => void) {
      msgHandlers.add(cb);
      return () => { msgHandlers.delete(cb); };
    },
    onClose(cb: () => void) {
      closeHandlers.add(cb);
      return () => { closeHandlers.delete(cb); };
    },
    onError() { return () => {}; },
    async start() {},
    async send(msg: JsonRpcMessage) {
      onSend(msg, emit);
    },
    async close() {
      for (const cb of closeHandlers) cb();
    },
  };
  (transport as unknown as { __emit: typeof emit }).__emit = emit;
  return transport as unknown as Transport;
}

test('validateAndSanitizeElicitationContent validates types, defaults, enums, and strips unknown fields', () => {
  const schema = {
    type: 'object' as const,
    properties: {
      confirm: { type: 'boolean' as const, default: true },
      reason: { type: 'string' as const },
      count: { type: 'integer' as const },
      mode: { type: 'string' as const, enum: ['soft', 'hard'] },
    },
    required: ['confirm', 'reason'],
  };

  assert.equal(validateAndSanitizeElicitationContent(schema, { confirm: true }), null);
  assert.equal(
    validateAndSanitizeElicitationContent(schema, { confirm: true, reason: 'ok', count: 1.5 }),
    null,
  );
  assert.equal(
    validateAndSanitizeElicitationContent(schema, { confirm: true, reason: 'ok', mode: 'invalid' }),
    null,
  );

  const valid = validateAndSanitizeElicitationContent(schema, {
    reason: 'approved',
    count: 3,
    mode: 'hard',
    extraField: 'should-be-stripped',
  });
  assert.deepEqual(valid, {
    confirm: true,
    reason: 'approved',
    count: 3,
    mode: 'hard',
  });
});

test('McpElicitationManager handles accept, decline, cancel, timeout, and concurrent isolation', async () => {
  const manager = new McpElicitationManager(80);
  const events: PlatformEvent[] = [];
  const bus = new EventBus();
  bus.subscribe((event) => events.push(event));
  manager.setEventBus(bus);

  const p1 = manager.handleCreate('srv-a', {
    message: 'Confirm A',
    requestedSchema: {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
    },
  });
  const p2 = manager.handleCreate('srv-b', {
    message: 'Confirm B',
    requestedSchema: {
      type: 'object',
      properties: { note: { type: 'string' } },
    },
  });

  const pending = manager.listPending();
  assert.equal(pending.length, 2);

  const reqA = pending.find((r) => r.serverName === 'srv-a')!;
  const reqB = pending.find((r) => r.serverName === 'srv-b')!;

  const resA = manager.decide(reqA.id, { action: 'accept', content: { ok: true } });
  assert.deepEqual(resA, { ok: true, action: 'accept' });
  assert.deepEqual(await p1, { action: 'accept', content: { ok: true } });

  // Duplicate decide returns error
  const dupA = manager.decide(reqA.id, { action: 'cancel' });
  assert.equal(dupA.ok, false);

  const resB = manager.decide(reqB.id, { action: 'decline' });
  assert.deepEqual(resB, { ok: true, action: 'decline' });
  assert.deepEqual(await p2, { action: 'decline' });

  const p3 = manager.handleCreate('srv-c', { message: 'Timeout C' });
  assert.deepEqual(await p3, { action: 'cancel' });

  assert.equal(manager.listPending().length, 0);
  assert.equal(events.filter((e) => e.type === 'mcp_elicitation').length, 3);
  assert.equal(events.filter((e) => e.type === 'mcp_elicitation_resolved').length, 3);
});

test('boot-wiring: registerMcp wires platform.events to globalMcpElicitationManager', async () => {
  globalMcpElicitationManager.clearAll();
  globalMcpElicitationManager.setEventBus(undefined);

  const bus = new EventBus();
  const events: PlatformEvent[] = [];
  bus.subscribe((e) => events.push(e));

  const app = new Hono();
  registerMcp(app, { events: bus } as unknown as Platform);

  const p = globalMcpElicitationManager.handleCreate('boot-srv', { message: 'Boot check' });
  const pending = globalMcpElicitationManager.listPending();
  assert.equal(pending.length, 1);
  assert.equal(events.some((e) => e.type === 'mcp_elicitation' && e.data.id === pending[0].id), true);

  globalMcpElicitationManager.decide(pending[0].id, { action: 'cancel' });
  assert.deepEqual(await p, { action: 'cancel' });
  assert.equal(
    events.some((e) => e.type === 'mcp_elicitation_resolved' && e.data.id === pending[0].id),
    true,
  );
  globalMcpElicitationManager.setEventBus(undefined);
});

test('McpClientManager.connectServer registers elicitation capability/handler and disconnectServer/closeAll clear pending', async () => {
  globalMcpElicitationManager.clearAll();
  const bus = new EventBus();
  const events: PlatformEvent[] = [];
  bus.subscribe((e) => events.push(e));
  globalMcpElicitationManager.setEventBus(bus);

  const manager = new McpClientManager();
  let seenCapabilities: unknown;
  const responses: JsonRpcMessage[] = [];

  const transport = createMockTransport((msg, emit) => {
    if ('method' in msg && msg.method === 'initialize') {
      seenCapabilities = (msg.params as { capabilities?: unknown })?.capabilities;
      emit({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: ((msg.params as { protocolVersion?: string })?.protocolVersion ?? '2025-11-25'),
          capabilities: {},
          serverInfo: { name: 'mock-server', version: '1.0.0' },
        },
      });
      return;
    }
    if ('method' in msg && msg.method === 'tools/list') {
      emit({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: [] },
      });
      return;
    }
    if ('id' in msg && !('method' in msg)) {
      responses.push(msg);
    }
  });

  await manager.connectServer('prod-srv', { command: 'echo' }, { transport });
  assert.deepEqual((seenCapabilities as { elicitation?: unknown })?.elicitation, { form: {} });

  // Server sends elicitation/create over production transport
  (transport as unknown as { __emit: (m: JsonRpcMessage) => void }).__emit({
    jsonrpc: '2.0',
    id: 101,
    method: 'elicitation/create',
    params: {
      message: 'Approve production action?',
      requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    },
  } as JsonRpcMessage);

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(globalMcpElicitationManager.listPending().length, 1);

  // disconnectServer must clear pending with cancel and publish resolved event
  await manager.disconnectServer('prod-srv');
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(globalMcpElicitationManager.listPending().length, 0);
  assert.equal(
    events.some((e) => e.type === 'mcp_elicitation_resolved' && e.data.action === 'cancel'),
    true,
  );
  assert.deepEqual((responses[0] as { result?: unknown })?.result, { action: 'cancel' });

  // Also verify closeAll clears pending
  const p = globalMcpElicitationManager.handleCreate('other-srv', { message: 'Pending before closeAll' });
  await manager.closeAll();
  assert.deepEqual(await p, { action: 'cancel' });
  assert.equal(globalMcpElicitationManager.listPending().length, 0);
  globalMcpElicitationManager.setEventBus(undefined);
});

test('disconnectServer clears stateless pending without transport abort and calls clearServer', async (t) => {
  globalMcpElicitationManager.clearAll();
  const bus = new EventBus();
  const events: PlatformEvent[] = [];
  bus.subscribe((e) => events.push(e));
  globalMcpElicitationManager.setEventBus(bus);

  const manager = new McpClientManager();
  const clearSpy = t.mock.method(globalMcpElicitationManager, 'clearServer');

  // Directly create a pending elicitation without transport/abort signal (simulating stateless SDK behavior)
  const p = globalMcpElicitationManager.handleCreate('prod-srv', {
    message: 'Stateless pending approval',
  });
  assert.equal(globalMcpElicitationManager.listPending().length, 1);

  await manager.disconnectServer('prod-srv');

  assert.equal(clearSpy.mock.callCount(), 1);
  assert.deepEqual(clearSpy.mock.calls[0]?.arguments, ['prod-srv']);
  assert.equal(globalMcpElicitationManager.listPending().length, 0);
  assert.deepEqual(await p, { action: 'cancel' });
  assert.equal(
    events.some((e) => e.type === 'mcp_elicitation_resolved' && e.data.action === 'cancel'),
    true,
  );
  globalMcpElicitationManager.setEventBus(undefined);
});

test('URL mode is rejected with -32602 McpError', async () => {
  const manager = new McpElicitationManager(500);
  await assert.rejects(
    () => manager.handleCreate('srv-url', { mode: 'url', message: 'Open URL', url: 'https://example.com' }),
    (err: unknown) => err instanceof McpElicitationProtocolError && err.code === -32602,
  );
});

test('abort signal, cross-server clearServer isolation, and per-server pending limit', async () => {
  const manager = new McpElicitationManager(5000);
  const ac = new AbortController();
  const pAbort = manager.handleCreate('srv-abort', { message: 'Abort me' }, ac.signal);
  ac.abort();
  assert.deepEqual(await pAbort, { action: 'cancel' });

  const pA = manager.handleCreate('srv-a', { message: 'A' });
  const pB = manager.handleCreate('srv-b', { message: 'B' });
  manager.clearServer('srv-a');
  assert.deepEqual(await pA, { action: 'cancel' });
  assert.equal(manager.listPending().length, 1);
  assert.equal(manager.listPending()[0].serverName, 'srv-b');
  manager.decide(manager.listPending()[0].id, { action: 'cancel' });
  await pB;

  const limitPromises: Promise<unknown>[] = [];
  for (let i = 0; i < MAX_PENDING_ELICITATIONS_PER_SERVER; i++) {
    limitPromises.push(manager.handleCreate('srv-limit', { message: `req-${i}` }));
  }
  await assert.rejects(
    () => manager.handleCreate('srv-limit', { message: 'overflow' }),
    (err: unknown) => err instanceof McpElicitationProtocolError && err.code === -32600,
  );
  manager.clearServer('srv-limit');
  await Promise.all(limitPromises);
});

test('HTTP routes GET /api/mcp/elicitations and POST /api/mcp/elicitations/:id/decide', async () => {
  globalMcpElicitationManager.clearAll();
  const app = new Hono();
  const bus = new EventBus();
  registerMcp(app, { events: bus } as unknown as Platform);

  const p = globalMcpElicitationManager.handleCreate('http-srv', {
    message: 'Confirm via HTTP',
    requestedSchema: {
      type: 'object',
      properties: { token: { type: 'string' } },
      required: ['token'],
    },
  });

  const listRes = await app.request('/api/mcp/elicitations');
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as Array<{ id: string; serverName: string }>;
  assert.equal(listBody.length, 1);
  assert.equal(listBody[0].serverName, 'http-srv');

  const decideRes = await app.request(`/api/mcp/elicitations/${listBody[0].id}/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'accept', content: { token: 'abc' } }),
  });
  assert.equal(decideRes.status, 200);
  assert.deepEqual(await decideRes.json(), { ok: true, id: listBody[0].id, action: 'accept' });
  assert.deepEqual(await p, { action: 'accept', content: { token: 'abc' } });
  globalMcpElicitationManager.setEventBus(undefined);
});
