import assert from 'node:assert/strict';
import test from 'node:test';
import { McpClient } from '@earendil-works/pi-mcp';
import type { McpTransport } from '@earendil-works/pi-mcp/dist/transports/transport.js';
import type { JsonRpcMessage } from '@earendil-works/pi-mcp/dist/protocol/jsonrpc.js';
import { EventBus, type PlatformEvent } from '../src/runtime/events.js';
import {
  McpElicitationManager,
  globalMcpElicitationManager,
  validateAndSanitizeElicitationContent,
} from '../src/runtime/mcp-elicitation.js';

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

  // Missing required field -> null
  assert.equal(validateAndSanitizeElicitationContent(schema, { confirm: true }), null);

  // Invalid integer -> null
  assert.equal(
    validateAndSanitizeElicitationContent(schema, { confirm: true, reason: 'ok', count: 1.5 }),
    null,
  );

  // Invalid enum -> null
  assert.equal(
    validateAndSanitizeElicitationContent(schema, { confirm: true, reason: 'ok', mode: 'other' }),
    null,
  );

  // Valid with default + extra unknown field stripped
  const sanitized = validateAndSanitizeElicitationContent(schema, {
    reason: 'cleanup',
    count: '3',
    mode: 'soft',
    extraUnknown: 'should-be-stripped',
  });
  assert.deepEqual(sanitized, {
    confirm: true,
    reason: 'cleanup',
    count: 3,
    mode: 'soft',
  });
});

test('McpElicitationManager handles accept, decline, cancel, timeout, and concurrent isolation', async () => {
  const bus = new EventBus();
  const events: PlatformEvent[] = [];
  const unsub = bus.subscribe((e) => events.push(e));
  const manager = new McpElicitationManager(80);
  manager.setEventBus(bus);

  // Concurrent requests on the same server
  const p1 = manager.handleCreate('gdrive', {
    message: 'Trash file A?',
    requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean' } }, required: ['confirm'] },
  });
  const p2 = manager.handleCreate('gdrive', {
    message: 'Share file B?',
  });

  const pending = manager.listPending();
  assert.equal(pending.length, 2);
  const [req1, req2] = pending;
  assert.notEqual(req1.id, req2.id);

  // Decide req2 as decline, req1 as accept
  assert.deepEqual(manager.decide(req2.id, { action: 'decline' }), { ok: true, action: 'decline' });
  assert.deepEqual(manager.decide(req1.id, { action: 'accept', content: { confirm: true } }), {
    ok: true,
    action: 'accept',
  });

  const [res1, res2] = await Promise.all([p1, p2]);
  assert.deepEqual(res1, { action: 'accept', content: { confirm: true } });
  assert.deepEqual(res2, { action: 'decline' });
  assert.equal(manager.listPending().length, 0);

  // Timeout -> cancel
  const pTimeout = manager.handleCreate('gdrive', { message: 'Timeout test' });
  const resTimeout = await pTimeout;
  assert.deepEqual(resTimeout, { action: 'cancel' });
  assert.equal(manager.listPending().length, 0);

  // Verify events published
  assert.ok(events.some((e) => e.type === 'mcp_elicitation' && e.data.id === req1.id));
  assert.ok(events.some((e) => e.type === 'mcp_elicitation_resolved' && e.data.id === req1.id && e.data.action === 'accept'));

  unsub();
});

test('Mock MCP server: -32021 without capability vs elicitation/create roundtrip with capability', async () => {
  function createMockTransport(requireElicitation: boolean): McpTransport {
    let onMessage: ((msg: JsonRpcMessage) => void) | undefined;
    let clientHasElicitation = false;

    const transport: McpTransport = {
      onMessage(handler) {
        onMessage = handler;
        return () => { onMessage = undefined; };
      },
      onError() { return () => {}; },
      onClose() { return () => {}; },
      async start() {},
      async send(msg) {
        if (!('method' in msg)) return;
        const req = msg as { id?: string | number; method: string; params?: Record<string, unknown> };

        if (req.method === 'initialize' && req.id !== undefined) {
          const caps = (req.params?.capabilities ?? {}) as Record<string, unknown>;
          clientHasElicitation = Boolean(caps.elicitation);
          onMessage?.({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-gdrive', version: '1.0.0' },
            },
          });
          return;
        }

        if (req.method === 'tools/call' && req.id !== undefined) {
          if (requireElicitation && !clientHasElicitation) {
            onMessage?.({
              jsonrpc: '2.0',
              id: req.id,
              error: {
                code: -32021,
                message: 'Client lacks elicitation capability',
                data: { requiredCapabilities: { elicitation: { form: {} } } },
              },
            });
            return;
          }

          // Trigger elicitation/create from server to client
          const elicitId = 'elicit-1';
          const originalSend = transport.send;
          transport.send = async (replyMsg) => {
            if ('id' in replyMsg && replyMsg.id === elicitId) {
              transport.send = originalSend;
              const result = (replyMsg as { result?: { action?: string; content?: Record<string, unknown> } }).result;
              onMessage?.({
                jsonrpc: '2.0',
                id: req.id!,
                result: {
                  content: [{ type: 'text', text: `trashed:${result?.action}:${String(result?.content?.confirm)}` }],
                },
              });
              return;
            }
            return originalSend(replyMsg);
          };

          onMessage?.({
            jsonrpc: '2.0',
            id: elicitId,
            method: 'elicitation/create',
            params: {
              message: 'Confirm trashing file?',
              requestedSchema: {
                type: 'object',
                properties: { confirm: { type: 'boolean', default: true } },
                required: ['confirm'],
              },
            },
          });
        }
      },
      async close() {},
    };
    return transport;
  }

  // 1) Without capability -> -32021
  const clientWithout = new McpClient({ name: 'test-no-cap', version: '1.0.0' });
  await clientWithout.connect(createMockTransport(true));
  await assert.rejects(
    () => clientWithout.request('tools/call', { name: 'trash_file', arguments: { fileId: '123' } }),
    (err: unknown) => err instanceof Error && (err as { code?: number }).code === -32021,
  );
  await clientWithout.close();

  // 2) With capability + handler -> elicitation/create -> accept -> tool succeeds
  const clientWith = new McpClient({
    name: 'test-with-cap',
    version: '1.0.0',
    capabilities: { elicitation: { form: {} } },
  });
  clientWith.setRequestHandler('elicitation/create', (params, context) =>
    globalMcpElicitationManager.handleCreate('mock-gdrive', params, context.signal),
  );
  await clientWith.connect(createMockTransport(true));

  const callPromise = clientWith.request<{ content: Array<{ type: string; text: string }> }>('tools/call', {
    name: 'trash_file',
    arguments: { fileId: '123' },
  });

  // Wait a tick for elicitation to be registered
  await new Promise((r) => setTimeout(r, 10));
  const pending = globalMcpElicitationManager.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].serverName, 'mock-gdrive');

  globalMcpElicitationManager.decide(pending[0].id, { action: 'accept', content: { confirm: true } });
  const toolResult = await callPromise;
  assert.equal(toolResult.content[0]?.text, 'trashed:accept:true');

  await clientWith.close();
});
