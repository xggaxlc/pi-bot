import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { McpClient, McpError } from '@earendil-works/pi-mcp';
import { registerMcp } from '../src/routes/mcp.js';
import { EventBus, type PlatformEvent } from '../src/runtime/events.js';
import {
  MAX_PENDING_ELICITATIONS_PER_SERVER,
  McpElicitationManager,
  globalMcpElicitationManager,
  validateAndSanitizeElicitationContent,
} from '../src/runtime/mcp-elicitation.js';
import { McpClientManager } from '../src/runtime/mcp-manager/client.js';
import type { Platform } from '../src/runtime/platform.js';
import module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { h, importWeb, preloadMarkdownRuntime, renderUi } from './helpers/web.js';

const dialogStubUrl = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers', 'renderer-dialog-stub.mjs'),
).href;
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@radix-ui/react-dialog') return { url: dialogStubUrl, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

await preloadMarkdownRuntime();
import { installMinimalDom, renderer } from './helpers/web-render.js';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const { McpElicitationModal } = await importWeb<{ McpElicitationModal: any }>('components/McpElicitationModal');
const {
  beginMcpElicitationSnapshot,
  discardMcpElicitationSnapshot,
  mergeMcpElicitationSnapshot,
  removeMcpElicitation,
  setMcpElicitations,
  upsertMcpElicitation,
  useMcpElicitations,
} = await importWeb<{
  beginMcpElicitationSnapshot: () => number;
  discardMcpElicitationSnapshot: (snapshotId: number) => void;
  mergeMcpElicitationSnapshot: (snapshot: Array<Record<string, unknown>>, snapshotId: number) => void;
  removeMcpElicitation: (id: string) => void;
  setMcpElicitations: (next: Array<Record<string, unknown>>) => void;
  upsertMcpElicitation: (item: Record<string, unknown>) => void;
  useMcpElicitations: () => Array<Record<string, unknown>>;
}>('app/mcpElicitationStore');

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

  await manager.connectServer('prod-srv', { command: 'echo' }, { transport: () => transport });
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
    (err: unknown) => err instanceof McpError && err.code === -32602,
  );
});

test('URL mode sends JSON-RPC error code -32602 over the wire via connectServer + mock transport', async () => {
  globalMcpElicitationManager.clearAll();
  const manager = new McpClientManager();
  const responses: JsonRpcMessage[] = [];

  const transport = createMockTransport((msg, emit) => {
    if ('method' in msg && msg.method === 'initialize') {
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

  await manager.connectServer('wire-url-srv', { command: 'echo' }, { transport: () => transport });
  try {
    (transport as unknown as { __emit: (m: JsonRpcMessage) => void }).__emit({
      jsonrpc: '2.0',
      id: 202,
      method: 'elicitation/create',
      params: {
        mode: 'url',
        message: 'Open URL',
        url: 'https://example.com',
      },
    } as JsonRpcMessage);

    await new Promise((r) => setTimeout(r, 20));
    const errResp = responses.find((r) => r.id === 202) as
      | { id: number; error?: { code?: number; message?: string } }
      | undefined;
    assert.ok(errResp, 'expected JSON-RPC error response for id 202');
    assert.equal(errResp.error?.code, -32602);
    assert.equal(globalMcpElicitationManager.listPending().length, 0);
  } finally {
    await manager.disconnectServer('wire-url-srv');
  }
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
    (err: unknown) => err instanceof McpError && err.code === -32600,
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
  const listBody = (await listRes.json()) as Array<{ id: string; serverName: string; serverNow?: number }>;
  assert.equal(listBody.length, 1);
  assert.equal(listBody[0].serverName, 'http-srv');
  assert.equal(typeof listBody[0].serverNow, 'number');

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

test('validateAndSanitizeElicitationContent supports numeric and boolean enums', () => {
  const schema = {
    type: 'object' as const,
    properties: {
      level: { type: 'number' as const, enum: [1, 2] },
      count: { type: 'integer' as const, enum: [10, 20] },
      flag: { type: 'boolean' as const, enum: [true, false] },
      onlyTrue: { type: 'boolean' as const, enum: [true] },
    },
    required: ['level', 'flag'],
  };

  assert.deepEqual(
    validateAndSanitizeElicitationContent(schema, { level: 2, count: '10', flag: false, onlyTrue: true }),
    { level: 2, count: 10, flag: false, onlyTrue: true },
  );
  assert.equal(validateAndSanitizeElicitationContent(schema, { level: 3, flag: true }), null);
  assert.equal(validateAndSanitizeElicitationContent(schema, { level: 1, flag: true, onlyTrue: false }), null);
});

test('McpClientManager.setCallTimeoutMs does not clear pending elicitations', async () => {
  globalMcpElicitationManager.clearAll();
  const manager = new McpClientManager();
  const pendingPromise = globalMcpElicitationManager.handleCreate('srv', {
    message: 'Pending across setCallTimeoutMs',
  });

  const before = globalMcpElicitationManager.listPending();
  assert.equal(before.length, 1);
  const pendingId = before[0].id;

  manager.setCallTimeoutMs('srv', 5000);
  assert.equal(manager.getCallTimeoutMs('srv'), 5000);
  assert.equal(globalMcpElicitationManager.listPending().length, 1);
  assert.equal(globalMcpElicitationManager.listPending()[0].id, pendingId);

  manager.setCallTimeoutMs('srv', undefined);
  assert.equal(manager.getCallTimeoutMs('srv'), undefined);
  assert.equal(globalMcpElicitationManager.listPending().length, 1);
  assert.equal(globalMcpElicitationManager.listPending()[0].id, pendingId);

  globalMcpElicitationManager.decide(pendingId, { action: 'cancel' });
  assert.deepEqual(await pendingPromise, { action: 'cancel' });
});

async function withMountedElicitationModal(
  request: Record<string, unknown>,
  run: (ctx: {
    root: any;
    calls: Array<{ url: string; method: string; body: any }>;
    clickConfirm: () => Promise<void>;
    textOf: (node: any) => string;
  }) => Promise<void>,
): Promise<void> {
  const restoreDom = installMinimalDom();
  const originalFetch = (globalThis as unknown as Record<string, unknown>).fetch;
  const calls: Array<{ url: string; method: string; body: any }> = [];
  (globalThis as unknown as Record<string, unknown>).fetch = async (input: unknown, init?: any) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
    calls.push({ url: String(input), method: init?.method ?? 'GET', body });
    const payload = { ok: true, id: request.id, action: body?.action ?? 'accept' };
    const text = JSON.stringify(payload);
    return { ok: true, status: 200, json: async () => payload, text: async () => text };
  };

  const textOf = (node: any): string => {
    const walk = (child: any): string => {
      if (child === null || child === undefined || typeof child === 'boolean') return '';
      if (typeof child === 'string' || typeof child === 'number') return String(child);
      if (Array.isArray(child)) return child.map(walk).join('');
      if (typeof child === 'object' && child.props) return walk(child.props.children);
      return '';
    };
    return walk(node?.props?.children).replace(/\s+/g, ' ').trim();
  };

  let tree: any;
  try {
    setMcpElicitations([request]);
    await renderer.act(async () => {
      tree = renderer.create(h(McpElicitationModal));
    });
    const clickConfirm = async () => {
      const buttons = tree.root.findAllByType('button');
      const confirmBtn = buttons.find((btn: any) => {
        const label = textOf(btn);
        return label === '确定' || label === '確定' || label === 'Confirm';
      });
      assert.ok(confirmBtn, 'Confirm button should exist');
      await renderer.act(async () => {
        await confirmBtn.props.onClick();
      });
    };
    await run({ root: tree.root, calls, clickConfirm, textOf });
  } finally {
    if (tree) {
      await renderer.act(async () => {
        tree.unmount();
      });
    }
    setMcpElicitations([]);
    (globalThis as unknown as Record<string, unknown>).fetch = originalFetch;
    restoreDom();
  }
}

test('McpElicitationModal accepts numeric enum options via radio button group', async () => {
  await withMountedElicitationModal(
    {
      id: 'elicit-num-enum',
      serverName: 'srv',
      message: 'Pick a number',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: {
        type: 'object',
        properties: {
          level: { type: 'number', title: 'Level', enum: [1, 2, 3, 4, 5] },
        },
        required: ['level'],
      },
    },
    async ({ root, calls, clickConfirm, textOf }) => {
      const group = root.find((node: any) => node.props?.role === 'radiogroup');
      assert.ok(group, 'radiogroup should exist for >4 numeric enum');
      const radios = root.findAll((node: any) => node.type === 'button' && node.props?.role === 'radio');
      assert.deepEqual(radios.map(textOf), ['1', '2', '3', '4', '5']);
      assert.deepEqual(radios.map((r: any) => r.props['aria-checked']), [false, false, false, false, false]);

      await renderer.act(async () => {
        radios[1].props.onClick();
      });
      const updatedRadios = root.findAll((node: any) => node.type === 'button' && node.props?.role === 'radio');
      assert.deepEqual(updatedRadios.map((r: any) => r.props['aria-checked']), [false, true, false, false, false]);
      assert.ok(String(updatedRadios[1].props.className).includes('border-[var(--accent-brand)]'));

      await clickConfirm();
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, { action: 'accept', content: { level: 2 } });
    },
  );
});

test('McpElicitationModal accepts boolean enum options via radio button group', async () => {
  for (const targetBool of [false, true] as const) {
    await withMountedElicitationModal(
      {
        id: `elicit-bool-enum-${String(targetBool)}`,
        serverName: 'srv',
        message: 'Pick a boolean',
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        requestedSchema: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean', title: 'Enabled', enum: [true, false] },
            note: { type: 'string', title: 'Note' },
          },
          required: ['enabled'],
        },
      },
      async ({ root, calls, clickConfirm, textOf }) => {
        const radios = root.findAll((node: any) => node.type === 'button' && node.props?.role === 'radio');
        assert.deepEqual(radios.map(textOf), ['true', 'false']);
        assert.deepEqual(radios.map((r: any) => r.props['aria-checked']), [false, false]);

        const targetBtn = radios.find((r: any) => textOf(r) === String(targetBool));
        assert.ok(targetBtn);
        await renderer.act(async () => {
          targetBtn.props.onClick();
        });
        const updatedRadios = root.findAll((node: any) => node.type === 'button' && node.props?.role === 'radio');
        assert.equal(
          updatedRadios.find((r: any) => textOf(r) === String(targetBool))?.props['aria-checked'],
          true,
        );

        await clickConfirm();
        assert.equal(calls.length, 1);
        assert.deepEqual(calls[0].body, { action: 'accept', content: { enabled: targetBool } });
      },
    );
  }
});

test('McpElicitationModal omits untouched optional boolean without default, preserves default, sends touched, and requires required boolean', async () => {
  // 1. Optional without default untouched -> omitted; optional with default -> included; optional touched on->off -> false included
  await withMountedElicitationModal(
    {
      id: 'elicit-bool-semantics-1',
      serverName: 'srv',
      message: 'Boolean semantics',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: {
        type: 'object',
        properties: {
          untouchedOpt: { type: 'boolean', title: 'Untouched Opt' },
          withDefaultTrue: { type: 'boolean', title: 'Default True', default: true },
          toggledOpt: { type: 'boolean', title: 'Toggled Opt' },
        },
      },
    },
    async ({ root, calls, clickConfirm }) => {
      const inputs = root.findAllByType('input');
      assert.equal(inputs.length, 3);
      assert.equal(inputs[0].props.checked, false);
      assert.equal(inputs[1].props.checked, true);
      assert.equal(inputs[2].props.checked, false);

      // Toggle toggledOpt on then back off so it is touched with value false
      await renderer.act(async () => {
        inputs[2].props.onChange({ target: { checked: true } });
      });
      await renderer.act(async () => {
        root.findAllByType('input')[2].props.onChange({ target: { checked: false } });
      });

      await clickConfirm();
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, {
        action: 'accept',
        content: {
          withDefaultTrue: true,
          toggledOpt: false,
        },
      });
      assert.equal('untouchedOpt' in calls[0].body.content, false);
    },
  );

  // 2. Required boolean without default: untouched is rejected with validation error; once touched it submits
  await withMountedElicitationModal(
    {
      id: 'elicit-bool-semantics-2',
      serverName: 'srv',
      message: 'Required boolean',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: {
        type: 'object',
        properties: {
          mustConfirm: { type: 'boolean', title: 'Must Confirm' },
        },
        required: ['mustConfirm'],
      },
    },
    async ({ root, calls, clickConfirm, textOf }) => {
      await clickConfirm();
      assert.equal(calls.length, 0, 'untouched required boolean should fail validation');
      const alerts = root.findAll((node: any) => node.type === 'p' && node.props?.role === 'alert');
      assert.equal(alerts.length, 1, 'expected validation alert paragraph');
      assert.ok(textOf(alerts[0]).length > 0, 'expected validation error message');

      const checkbox = root.findByType('input');
      await renderer.act(async () => {
        checkbox.props.onChange({ target: { checked: true } });
      });
      await clickConfirm();
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, {
        action: 'accept',
        content: { mustConfirm: true },
      });
    },
  );
});

test('McpElicitationModal renders DialogShell layout, enum option button group, 2 footer buttons (Cancel/Confirm), inline bold markdown, and zero legacy broken classes', async () => {
  setMcpElicitations([
    {
      id: 'elicit-ssr-1',
      serverName: 'drive',
      message: 'Delete file? **This will be recoverable for 30 days.**',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            title: 'Deletion mode',
            description: 'Choose how the target file should be removed.',
            enum: ['trash', 'purge'],
            enumNames: ['Move to Trash', 'Permanent Delete'],
          },
          reason: {
            type: 'string',
            title: 'Reason',
          },
          confirm: {
            type: 'boolean',
            title: 'Confirm action',
          },
        },
        required: ['mode', 'confirm'],
      },
    },
    {
      id: 'elicit-ssr-2',
      serverName: 'drive',
      message: 'Second item',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    },
  ]);

  try {
    const html = await renderUi(h(McpElicitationModal));
    assert.ok(html.includes('MCP 操作确认') || html.includes('MCP Confirmation'), 'expected elicitation title');
    assert.ok(html.includes('服务：drive') || html.includes('Server: drive'), 'expected server description');
    assert.ok(html.includes('1 / 2'), 'expected queue badge');
    assert.match(html, /<strong[^>]*class="font-semibold"[^>]*>This will be recoverable for 30 days\.<\/strong>/, 'InlineMarkdown must render **...** as bold');
    assert.ok(html.includes('bg-[var(--bg-elevated)]'), 'DialogShell elevated bg token');
    assert.ok(html.includes('data-mobile-sheet="true"'), 'MCP 征询弹窗保留移动端底部 sheet 外观');
    assert.ok(html.includes('bg-[var(--bg-surface)]'), 'surface token for message card / controls');
    assert.ok(html.includes('rounded-[var(--radius-md)]'), 'radius-md token');
    assert.ok(html.includes('p-3'), 'message card p-3');
    assert.ok(html.includes('space-y-3'), 'fields space-y-3');
    assert.ok(html.includes('h-9'), 'h-9 control height');
    assert.equal(html.includes('<select'), false, 'enum must not render <select>');
    assert.ok(html.includes('role="radiogroup"'), 'enum field must use role="radiogroup"');
    assert.ok(html.includes('role="radio"'), 'enum options must use role="radio"');
    assert.ok(html.includes('aria-checked="false"'), 'enum options must default to unselected');
    assert.ok(html.includes('Deletion mode'), 'field title preserved');
    assert.ok(html.includes('Choose how the target file should be removed.'), 'field description preserved');
    assert.ok(html.includes('Move to Trash') && html.includes('Permanent Delete'), 'enum option labels rendered directly');
    assert.ok(html.includes('取消') || html.includes('Cancel'), 'cancel button');
    assert.ok(html.includes('确定') || html.includes('Confirm'), 'confirm button');
    assert.equal(html.includes('拒绝') || html.includes('Decline'), false, 'decline button must not render');
    assert.equal(html.includes('>允许<') || html.includes('>Allow<'), false, 'allow button must not render');

    for (const invalidClass of ['bg-panel', 'bg-surface', 'text-ink', 'text-muted', 'border-border', 'text-danger', 'accent-accent', 'ring-accent', 'bg-accent']) {
      assert.equal(new RegExp('(?:^|[\\"\\s])' + invalidClass + '(?:$|[\\"\\s/])').test(html), false, `must not contain legacy class: ${invalidClass}`);
    }
  } finally {
    setMcpElicitations([]);
  }
});

test('McpElicitationModal SSR renders numeric enum radio buttons and wraps >6 / long-text options without truncation', async () => {
  const longLabel = 'Allow temporary read-only access for workspace inspection without modifying any files';
  setMcpElicitations([
    {
      id: 'elicit-ssr-num-and-wrap',
      serverName: 'drive',
      message: 'Configure options',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: {
        type: 'object',
        properties: {
          retries: {
            type: 'number',
            title: 'Retry count',
            description: 'Number of attempts',
            enum: [1, 3, 5],
          },
          scope: {
            type: 'string',
            title: 'Access scope',
            enum: ['r', 'w', 'l', 's', 'sh', 'ex', 'au', 'long'],
            enumNames: ['Read', 'Write', 'List', 'Search', 'Share', 'Export', 'Audit', longLabel],
          },
        },
        required: ['retries', 'scope'],
      },
    },
  ]);

  try {
    const html = await renderUi(h(McpElicitationModal));
    const radioMatches = html.match(/role="radio"/g) ?? [];
    assert.equal(radioMatches.length, 11, 'expected 3 numeric + 8 scope radio buttons');
    assert.ok(html.includes('Retry count') && html.includes('Number of attempts'));
    for (const numText of ['>1</button>', '>3</button>', '>5</button>']) {
      assert.ok(html.includes(numText), `numeric option missing: ${numText}`);
    }
    assert.ok(html.includes('flex-wrap'), 'option button group must wrap when >6 options');
    for (const label of ['Read', 'Write', 'List', 'Search', 'Share', 'Export', 'Audit', longLabel]) {
      assert.ok(html.includes(label), `option label missing in SSR: ${label}`);
    }
    const radioButtonHtmls = html.match(/<button[^>]*role="radio"[^>]*>/g) ?? [];
    assert.equal(radioButtonHtmls.length, 11);
    for (const tag of radioButtonHtmls) {
      assert.ok(tag.includes('whitespace-normal') && tag.includes('break-words'), `radio button must allow wrapping: ${tag}`);
      assert.equal(tag.includes('truncate') || tag.includes('text-ellipsis') || tag.includes('whitespace-nowrap'), false, `radio button must not truncate text: ${tag}`);
    }
  } finally {
    setMcpElicitations([]);
  }
});

test('McpElicitationModal keeps Confirm clickable when required enum is unselected, shows prompt on click, supports keyboard navigation, and handles 2 footer buttons + DialogShell cancel', async () => {
  await withMountedElicitationModal(
    {
      id: 'elicit-enum-prompt',
      serverName: 'drive',
      message: 'Pick option',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            title: 'Deletion mode',
            enum: ['trash', 'purge'],
          },
          reason: {
            type: 'string',
            title: 'Reason',
          },
        },
        required: ['mode'],
      },
    },
    async ({ root, calls, clickConfirm, textOf }) => {
      const buttons = root.findAllByType('button');
      const confirmBtn = buttons.find((b: any) => ['确定', '確定', 'Confirm'].includes(textOf(b)));
      const declineBtn = buttons.find((b: any) => ['拒绝', '拒絕', 'Decline'].includes(textOf(b)));
      const allowBtn = buttons.find((b: any) => ['允许', '允許', 'Allow'].includes(textOf(b)));
      const cancelBtn = buttons.find((b: any) => ['取消', 'Cancel'].includes(textOf(b)));
      assert.ok(confirmBtn && cancelBtn, 'Cancel and Confirm footer buttons should exist');
      assert.equal(declineBtn, undefined, 'Decline footer button must be removed');
      assert.equal(allowBtn, undefined, 'Allow footer button must be removed');
      assert.equal(Boolean(confirmBtn.props.disabled), false, 'Confirm must remain clickable when enum is unselected');

      const radiogroup = root.find((node: any) => node.props?.role === 'radiogroup');
      assert.ok(radiogroup, 'radiogroup should exist');
      const radios = root.findAll((node: any) => node.type === 'button' && node.props?.role === 'radio');
      assert.deepEqual(radios.map(textOf), ['trash', 'purge']);
      assert.deepEqual(radios.map((r: any) => r.props['aria-checked']), [false, false]);

      await clickConfirm();
      assert.equal(calls.length, 0, 'unselected required enum should not submit');
      const alerts = root.findAll((node: any) => node.type === 'p' && node.props?.role === 'alert');
      assert.equal(alerts.length, 1);
      assert.ok(textOf(alerts[0]).includes('请先选择') || textOf(alerts[0]).includes('Please select'), `unexpected prompt: ${textOf(alerts[0])}`);

      await renderer.act(async () => {
        radios[0].props.onClick();
      });
      const afterClick = root.findAll((node: any) => node.type === 'button' && node.props?.role === 'radio');
      assert.deepEqual(afterClick.map((r: any) => r.props['aria-checked']), [true, false]);
      assert.ok(String(afterClick[0].props.className).includes('border-[var(--accent-brand)]'), 'selected option must apply brand border');
      assert.ok(String(afterClick[0].props.className).includes('bg-[var(--accent-brand-soft)]'), 'selected option must apply brand soft background');

      await renderer.act(async () => {
        afterClick[0].props.onKeyDown({ key: 'ArrowRight', preventDefault() {} });
      });
      const afterArrowRight = root.findAll((node: any) => node.type === 'button' && node.props?.role === 'radio');
      assert.deepEqual(afterArrowRight.map((r: any) => r.props['aria-checked']), [false, true]);

      await renderer.act(async () => {
        afterArrowRight[1].props.onKeyDown({ key: 'ArrowLeft', preventDefault() {} });
      });
      const afterArrowLeft = root.findAll((node: any) => node.type === 'button' && node.props?.role === 'radio');
      assert.deepEqual(afterArrowLeft.map((r: any) => r.props['aria-checked']), [true, false]);

      await clickConfirm();
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, { action: 'accept', content: { mode: 'trash' } });
    },
  );

  // Test Cancel button and DialogShell onOpenChange(false) -> cancel
  await withMountedElicitationModal(
    {
      id: 'elicit-btn-cancel',
      serverName: 'drive',
      message: 'Confirm',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    },
    async ({ root, calls, textOf }) => {
      const buttons = root.findAllByType('button');
      const cancelBtn = buttons.find((b: any) => ['取消', 'Cancel'].includes(textOf(b)));
      const confirmBtn = buttons.find((b: any) => ['确定', '確定', 'Confirm'].includes(textOf(b)));
      assert.ok(cancelBtn && confirmBtn, 'Cancel and Confirm buttons should exist');
      assert.equal(
        buttons.some((b: any) => ['拒绝', '拒絕', 'Decline', '允许', '允許', 'Allow'].includes(textOf(b))),
        false,
        'Decline/Allow buttons must not exist',
      );
      await renderer.act(async () => {
        await cancelBtn.props.onClick();
      });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, { action: 'cancel' });
    },
  );

  await withMountedElicitationModal(
    {
      id: 'elicit-dialog-close',
      serverName: 'drive',
      message: 'Close via DialogShell',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    },
    async ({ root, calls }) => {
      const dialogShell = root.find((node: any) => typeof node.props?.onOpenChange === 'function' && node.props?.open === true);
      await renderer.act(async () => {
        dialogShell.props.onOpenChange(false);
      });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, { action: 'cancel' });
    },
  );
});

test('McpElicitationModal 禁用移动端下滑关闭（避免误滑直接向服务端提交 cancel）', async () => {
  await withMountedElicitationModal(
    {
      id: 'elicit-no-swipe',
      serverName: 'drive',
      message: 'Confirm without swipe dismiss',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    },
    async ({ root, calls }) => {
      const shell = root.find((node: any) => typeof node.props?.onOpenChange === 'function' && node.props?.open === true);
      assert.equal(shell.props.swipeDismiss, false, 'DialogShell 显式 swipeDismiss={false}');
      const sheets = root.findAll((node: any) => node.type === 'div' && node.props?.['data-mobile-sheet'] === 'true');
      assert.equal(sheets.length, 1, '保留 data-mobile-sheet 样式钩子');
      assert.equal(sheets[0].props.onTouchStart, undefined, '不挂载下滑手势 onTouchStart');
      assert.equal(sheets[0].props.onTouchEnd, undefined, '不挂载下滑手势 onTouchEnd');
      assert.equal(sheets[0].props.onTouchCancel, undefined, '不挂载下滑手势 onTouchCancel');
      assert.equal(calls.length, 0, '不会误发 cancel 请求');
    },
  );
});

test('McpElicitationModal disables buttons/inputs and ignores DialogShell onOpenChange(false) while submitting', async () => {
  const restoreDom = installMinimalDom();
  const originalFetch = (globalThis as unknown as Record<string, unknown>).fetch;
  let resolveFetch: ((val: any) => void) | null = null;
  const calls: Array<{ body: any }> = [];
  (globalThis as unknown as Record<string, unknown>).fetch = async (_input: unknown, init?: any) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
    calls.push({ body });
    return await new Promise((resolve) => {
      resolveFetch = resolve;
    });
  };

  let tree: any;
  try {
    setMcpElicitations([
      {
        id: 'elicit-submitting',
        serverName: 'drive',
        message: 'Wait for submit',
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        requestedSchema: {
          type: 'object',
          properties: { reason: { type: 'string', title: 'Reason' } },
        },
      },
    ]);
    await renderer.act(async () => {
      tree = renderer.create(h(McpElicitationModal));
    });

    const textOf = (node: any): string => {
      const walk = (child: any): string => {
        if (child === null || child === undefined || typeof child === 'boolean') return '';
        if (typeof child === 'string' || typeof child === 'number') return String(child);
        if (Array.isArray(child)) return child.map(walk).join('');
        if (typeof child === 'object' && child.props) return walk(child.props.children);
        return '';
      };
      return walk(node?.props?.children).replace(/\s+/g, ' ').trim();
    };
    const buttonsBefore = tree.root.findAllByType('button');
    const confirmBtn = buttonsBefore.find((b: any) => ['确定', '確定', 'Confirm'].includes(textOf(b)));
    assert.ok(confirmBtn);

    let clickPromise: Promise<void> | undefined;
    await renderer.act(async () => {
      clickPromise = confirmBtn.props.onClick();
    });

    // While fetch is pending, both footer buttons and input should be disabled, and onOpenChange(false) ignored
    const buttonsDuring = tree.root.findAllByType('button');
    const footerBtns = buttonsDuring.filter((b: any) => ['取消', 'Cancel', '提交中...', 'Submitting...', '确定', '確定', 'Confirm'].includes(textOf(b)));
    assert.equal(footerBtns.length, 2, 'both footer buttons present');
    for (const btn of footerBtns) {
      assert.equal(btn.props.disabled, true, `footer button ${textOf(btn)} disabled while submitting`);
    }
    const input = tree.root.findByType('input');
    assert.equal(input.props.disabled, true, 'input disabled while submitting');
    const dialogShell = tree.root.find((node: any) => typeof node.props?.onOpenChange === 'function' && node.props?.open === true);
    await renderer.act(async () => {
      dialogShell.props.onOpenChange(false);
    });
    assert.equal(calls.length, 1, 'should not fire cancel while submitting');

    const payload = { ok: true, id: 'elicit-submitting', action: 'accept' };
    await renderer.act(async () => {
      resolveFetch?.({ ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) });
      await clickPromise;
    });
  } finally {
    if (tree) {
      await renderer.act(async () => {
        tree.unmount();
      });
    }
    setMcpElicitations([]);
    (globalThis as unknown as Record<string, unknown>).fetch = originalFetch;
    restoreDom();
  }
});

test('McpElicitationModal quick confirmation mode auto-submits accept for Allow and Deny options and hides Confirm/Decline/Allow footer buttons', async () => {
  const driveSchema = {
    type: 'object' as const,
    properties: {
      approval_choice: {
        type: 'string' as const,
        enum: ['ALLOW_ONCE', 'DENY_ONCE'],
        enumNames: ['Allow once', "Don't allow"],
      },
    },
    required: ['approval_choice'],
  };

  // 1. Clicking "Allow once" immediately POSTs accept + ALLOW_ONCE, footer has only Cancel
  await withMountedElicitationModal(
    {
      id: 'elicit-quick-allow',
      serverName: 'google-drive',
      message: "Move **Budget.xlsx** to Trash?",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: driveSchema,
    },
    async ({ root, calls, textOf }) => {
      assert.equal(
        root.findAll((node: any) => node.props?.role === 'radiogroup').length,
        0,
        'quick mode must not render radiogroup',
      );
      const buttons = root.findAllByType('button');
      const allowOnceBtn = buttons.find((b: any) => textOf(b) === 'Allow once');
      const dontAllowBtn = buttons.find((b: any) => textOf(b) === "Don't allow");
      const cancelBtn = buttons.find((b: any) => ['取消', 'Cancel'].includes(textOf(b)));
      const confirmBtn = buttons.find((b: any) => ['确定', '確定', 'Confirm'].includes(textOf(b)));
      const legacyDecline = buttons.find((b: any) => ['拒绝', 'Decline'].includes(textOf(b)));
      const legacyAllow = buttons.find((b: any) => ['允许', 'Allow'].includes(textOf(b)));

      assert.ok(allowOnceBtn && dontAllowBtn, 'quick action buttons should exist');
      assert.ok(cancelBtn, 'footer cancel button should exist');
      assert.equal(confirmBtn, undefined, 'quick mode must hide Confirm button');
      assert.equal(legacyDecline, undefined, 'quick mode must hide Decline button');
      assert.equal(legacyAllow, undefined, 'quick mode must hide Allow button');
      assert.ok(String(allowOnceBtn.props.className).includes('bg-[var(--accent-brand-fill,var(--accent-brand))]'), 'first option should be primary');
      assert.ok(String(dontAllowBtn.props.className).includes('bg-[var(--bg-surface-2)]'), 'second option should be secondary');

      await renderer.act(async () => {
        await allowOnceBtn.props.onClick();
      });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, {
        action: 'accept',
        content: { approval_choice: 'ALLOW_ONCE' },
      });
      assert.equal(
        root.findAll((node: any) => node.type === 'p' && node.props?.role === 'alert').length,
        0,
        'quick mode must not show selectRequired alert',
      );
    },
  );

  // 2. Clicking "Don't allow" MUST submit action: 'accept' with DENY_ONCE (not action: 'decline')
  await withMountedElicitationModal(
    {
      id: 'elicit-quick-deny',
      serverName: 'google-drive',
      message: "Move **Budget.xlsx** to Trash?",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: driveSchema,
    },
    async ({ root, calls, textOf }) => {
      const dontAllowBtn = root.findAllByType('button').find((b: any) => textOf(b) === "Don't allow");
      assert.ok(dontAllowBtn);
      await renderer.act(async () => {
        await dontAllowBtn.props.onClick();
      });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, {
        action: 'accept',
        content: { approval_choice: 'DENY_ONCE' },
      });
    },
  );

  // 3. Footer Cancel and DialogShell close both send cancel
  await withMountedElicitationModal(
    {
      id: 'elicit-quick-cancel',
      serverName: 'google-drive',
      message: "Move **Budget.xlsx** to Trash?",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: driveSchema,
    },
    async ({ root, calls, textOf }) => {
      const cancelBtn = root.findAllByType('button').find((b: any) => ['取消', 'Cancel'].includes(textOf(b)));
      assert.ok(cancelBtn);
      await renderer.act(async () => {
        await cancelBtn.props.onClick();
      });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, { action: 'cancel' });
    },
  );

  await withMountedElicitationModal(
    {
      id: 'elicit-quick-shell-close',
      serverName: 'google-drive',
      message: "Move **Budget.xlsx** to Trash?",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: driveSchema,
    },
    async ({ root, calls }) => {
      const dialogShell = root.find((node: any) => typeof node.props?.onOpenChange === 'function' && node.props?.open === true);
      await renderer.act(async () => {
        dialogShell.props.onOpenChange(false);
      });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, { action: 'cancel' });
    },
  );
});

test('McpElicitationModal quick mode supports oneOf, 3+ option variant order, _meta.isConfirmation override, and non-quick fallback', async () => {
  // 1. oneOf with 3 options -> primary / secondary / outline order, label fallback to const when title omitted
  await withMountedElicitationModal(
    {
      id: 'elicit-quick-oneof',
      serverName: 'drive',
      message: 'Choose permission scope',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            title: 'Permission',
            oneOf: [
              { const: 'ALLOW_ONCE', title: 'Allow once' },
              { const: 'ALLOW_SESSION', title: 'Allow for session' },
              { const: 'DENY_ONCE' },
            ],
          },
        },
        required: ['scope'],
      },
    },
    async ({ root, calls, textOf }) => {
      const buttons = root.findAllByType('button');
      const opt1 = buttons.find((b: any) => textOf(b) === 'Allow once');
      const opt2 = buttons.find((b: any) => textOf(b) === 'Allow for session');
      const opt3 = buttons.find((b: any) => textOf(b) === 'DENY_ONCE');
      assert.ok(opt1 && opt2 && opt3, 'all 3 oneOf quick action buttons should render');
      assert.ok(String(opt1.props.className).includes('bg-[var(--accent-brand-fill,var(--accent-brand))]'));
      assert.ok(String(opt2.props.className).includes('bg-[var(--bg-surface-2)]'));
      assert.ok(String(opt3.props.className).includes('border-[var(--border-strong)]'));

      await renderer.act(async () => {
        await opt3.props.onClick();
      });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, { action: 'accept', content: { scope: 'DENY_ONCE' } });
    },
  );

  // 2. 5 options WITHOUT _meta.isConfirmation -> normal mode (radiogroup + 2 footer buttons)
  await withMountedElicitationModal(
    {
      id: 'elicit-5-opt-normal',
      serverName: 'drive',
      message: 'Pick one of five',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: {
        type: 'object',
        properties: {
          choice: {
            type: 'string',
            enum: ['A', 'B', 'C', 'D', 'E'],
          },
        },
        required: ['choice'],
      },
    },
    async ({ root, textOf }) => {
      assert.equal(root.findAll((node: any) => node.props?.role === 'radiogroup').length, 1);
      const buttons = root.findAllByType('button');
      assert.ok(buttons.some((b: any) => ['确定', '確定', 'Confirm'].includes(textOf(b))));
      assert.ok(buttons.some((b: any) => ['取消', 'Cancel'].includes(textOf(b))));
      assert.equal(buttons.some((b: any) => ['拒绝', '拒絕', 'Decline', '允许', '允許', 'Allow'].includes(textOf(b))), false);
    },
  );

  // 3. 5 options WITH _meta.isConfirmation === true -> quick confirmation mode
  await withMountedElicitationModal(
    {
      id: 'elicit-5-opt-meta-quick',
      serverName: 'drive',
      message: 'Confirm one of five',
      _meta: { isConfirmation: true },
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: {
        type: 'object',
        properties: {
          choice: {
            type: 'string',
            enum: ['A', 'B', 'C', 'D', 'E'],
          },
        },
      },
    },
    async ({ root, calls, textOf }) => {
      assert.equal(root.findAll((node: any) => node.props?.role === 'radiogroup').length, 0);
      const buttons = root.findAllByType('button');
      assert.equal(buttons.some((b: any) => ['确定', '確定', 'Confirm', '允许', 'Allow'].includes(textOf(b))), false);
      const btnE = buttons.find((b: any) => textOf(b) === 'E');
      assert.ok(btnE);
      await renderer.act(async () => {
        await btnE.props.onClick();
      });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, { action: 'accept', content: { choice: 'E' } });
    },
  );
});

test('McpElicitationModal quick mode disables all buttons and prevents duplicate submit while submitting', async () => {
  const restoreDom = installMinimalDom();
  const originalFetch = (globalThis as unknown as Record<string, unknown>).fetch;
  let resolveFetch: ((val: any) => void) | null = null;
  const calls: Array<{ body: any }> = [];
  (globalThis as unknown as Record<string, unknown>).fetch = async (_input: unknown, init?: any) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
    calls.push({ body });
    return await new Promise((resolve) => {
      resolveFetch = resolve;
    });
  };

  let tree: any;
  try {
    setMcpElicitations([
      {
        id: 'elicit-quick-submitting',
        serverName: 'drive',
        message: 'Trash file?',
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        requestedSchema: {
          type: 'object',
          properties: {
            approval_choice: {
              type: 'string',
              enum: ['ALLOW_ONCE', 'DENY_ONCE'],
              enumNames: ['Allow once', "Don't allow"],
            },
          },
          required: ['approval_choice'],
        },
      },
    ]);
    await renderer.act(async () => {
      tree = renderer.create(h(McpElicitationModal));
    });

    const textOf = (node: any): string => {
      const walk = (child: any): string => {
        if (child === null || child === undefined || typeof child === 'boolean') return '';
        if (typeof child === 'string' || typeof child === 'number') return String(child);
        if (Array.isArray(child)) return child.map(walk).join('');
        if (typeof child === 'object' && child.props) return walk(child.props.children);
        return '';
      };
      return walk(node?.props?.children).replace(/\s+/g, ' ').trim();
    };

    const allowOnceBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === 'Allow once');
    assert.ok(allowOnceBtn);

    let clickPromise: Promise<void> | undefined;
    await renderer.act(async () => {
      clickPromise = allowOnceBtn.props.onClick();
    });

    const buttonsDuring = tree.root.findAllByType('button');
    const actionAndFooterBtns = buttonsDuring.filter((b: any) =>
      ['Allow once', "Don't allow", '取消', 'Cancel'].includes(textOf(b)),
    );
    assert.equal(actionAndFooterBtns.length, 3);
    for (const btn of actionAndFooterBtns) {
      assert.equal(btn.props.disabled, true, `button ${textOf(btn)} should be disabled while submitting`);
    }

    // Attempt second click on Don't allow while pending -> ignored
    const denyDuring = actionAndFooterBtns.find((b: any) => textOf(b) === "Don't allow");
    await renderer.act(async () => {
      await denyDuring.props.onClick();
    });
    assert.equal(calls.length, 1, 'duplicate submit must be ignored while in flight');

    const payload = { ok: true, id: 'elicit-quick-submitting', action: 'accept' };
    await renderer.act(async () => {
      resolveFetch?.({ ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) });
      await clickPromise;
    });
  } finally {
    if (tree) {
      await renderer.act(async () => {
        tree.unmount();
      });
    }
    setMcpElicitations([]);
    (globalThis as unknown as Record<string, unknown>).fetch = originalFetch;
    restoreDom();
  }
});

test('McpElicitationManager and validateAndSanitizeElicitationContent support oneOf and _meta passthrough', async () => {
  const manager = new McpElicitationManager();
  const pendingPromise = manager.handleCreate('drive', {
    message: 'Confirm action',
    _meta: { isConfirmation: true },
    requestedSchema: {
      type: 'object',
      properties: {
        approval_choice: {
          type: 'string',
          oneOf: [
            { const: 'ALLOW_ONCE', title: 'Allow once' },
            { const: 'DENY_ONCE', title: "Don't allow" },
          ],
        },
      },
      required: ['approval_choice'],
    },
  });

  const pending = manager.listPending();
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0]._meta, { isConfirmation: true });
  assert.deepEqual(pending[0].requestedSchema?.properties.approval_choice.oneOf, [
    { const: 'ALLOW_ONCE', title: 'Allow once' },
    { const: 'DENY_ONCE', title: "Don't allow" },
  ]);

  assert.equal(
    validateAndSanitizeElicitationContent(pending[0].requestedSchema, { approval_choice: 'INVALID' }),
    null,
  );
  assert.deepEqual(
    validateAndSanitizeElicitationContent(pending[0].requestedSchema, { approval_choice: 'DENY_ONCE' }),
    { approval_choice: 'DENY_ONCE' },
  );

  const decided = manager.decide(pending[0].id, {
    action: 'accept',
    content: { approval_choice: 'DENY_ONCE' },
  });
  assert.deepEqual(decided, { ok: true, action: 'accept' });
  assert.deepEqual(await pendingPromise, {
    action: 'accept',
    content: { approval_choice: 'DENY_ONCE' },
  });
});

test('McpElicitationModal quick mode wraps long labels without whitespace-nowrap class conflict', async () => {
  const longLabels = [
    'Allow once for this exact workspace file inspection operation without modifying disk contents',
    'Allow for the entire current session across all read-only repository directories',
    'Deny this single request and prompt again next time the MCP server requests access',
    'Deny permanently for this workspace unless manually re-enabled in MCP settings',
  ];
  const req = {
    id: 'elicit-quick-long-labels',
    serverName: 'drive',
    message: 'Choose an action',
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    requestedSchema: {
      type: 'object' as const,
      properties: {
        decision: {
          type: 'string' as const,
          enum: ['ONCE', 'SESSION', 'DENY_ONCE', 'DENY_ALWAYS'],
          enumNames: longLabels,
        },
      },
      required: ['decision'],
    },
  };

  setMcpElicitations([req]);
  try {
    const html = await renderUi(h(McpElicitationModal));
    for (const label of longLabels) {
      assert.ok(html.includes(label), `quick mode SSR should include long label: ${label}`);
    }
  } finally {
    setMcpElicitations([]);
  }

  await withMountedElicitationModal(req, async ({ root, calls, textOf }) => {
    assert.equal(root.findAll((node: any) => node.props?.role === 'radiogroup').length, 0, '4 options must use quick mode');
    const buttons = root.findAllByType('button');
    const cancelBtn = buttons.find((b: any) => ['取消', 'Cancel'].includes(textOf(b)));
    assert.ok(cancelBtn, 'footer cancel button should exist');
    // Normal footer cancel button keeps whitespace-nowrap
    assert.ok(String(cancelBtn.props.className).split(/\s+/).includes('whitespace-nowrap'));

    for (const label of longLabels) {
      const optBtn = buttons.find((b: any) => textOf(b) === label);
      assert.ok(optBtn, `quick option button should exist: ${label}`);
      const tokens = String(optBtn.props.className).split(/\s+/);
      const hasWrapClass = tokens.includes('!whitespace-normal') || (tokens.includes('whitespace-normal') && !tokens.includes('whitespace-nowrap'));
      assert.ok(hasWrapClass, `quick button must wrap without nowrap conflict: ${optBtn.props.className}`);
      assert.ok(tokens.includes('break-words'), 'quick button should allow break-words');
      assert.ok(tokens.includes('h-auto') && tokens.includes('min-h-9'), 'quick button should grow vertically');
    }

    const fourthBtn = buttons.find((b: any) => textOf(b) === longLabels[3]);
    await renderer.act(async () => {
      await fourthBtn.props.onClick();
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body, { action: 'accept', content: { decision: 'DENY_ALWAYS' } });
  });
});

test('McpElicitationModal handles quick/normal boundaries: 0-option fallback, numeric/boolean oneOf, enum+oneOf precedence, and non-object _meta', async () => {
  // 1a. Single non-enum field (0 options) -> falls back to normal mode (input + Cancel/Confirm)
  await withMountedElicitationModal(
    {
      id: 'elicit-0-opt-text',
      serverName: 'drive',
      message: 'Enter reason',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: {
        type: 'object',
        properties: {
          reason: { type: 'string', title: 'Reason' },
        },
        required: ['reason'],
      },
    },
    async ({ root, calls, clickConfirm, textOf }) => {
      const inputs = root.findAllByType('input');
      assert.equal(inputs.length, 1);
      const buttons = root.findAllByType('button');
      assert.ok(buttons.some((b: any) => ['确定', '確定', 'Confirm'].includes(textOf(b))));
      assert.ok(buttons.some((b: any) => ['取消', 'Cancel'].includes(textOf(b))));
      await clickConfirm();
      assert.equal(calls.length, 0, 'empty required string should fail validation');
    },
  );

  // 1b. Single field with empty enum/oneOf (0 options) -> falls back to normal mode
  await withMountedElicitationModal(
    {
      id: 'elicit-0-opt-empty-enum',
      serverName: 'drive',
      message: 'Empty enum',
      _meta: { isConfirmation: true },
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: {
        type: 'object',
        properties: {
          tag: { type: 'string', title: 'Tag', enum: [], oneOf: [] },
        },
      },
    },
    async ({ root, textOf }) => {
      assert.equal(root.findAllByType('input').length, 1);
      const buttons = root.findAllByType('button');
      assert.ok(buttons.some((b: any) => ['确定', '確定', 'Confirm'].includes(textOf(b))));
    },
  );

  // 2a. Numeric oneOf const in quick mode preserves number type
  await withMountedElicitationModal(
    {
      id: 'elicit-oneof-number',
      serverName: 'drive',
      message: 'Pick numeric level',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: {
        type: 'object',
        properties: {
          level: {
            type: 'number',
            oneOf: [
              { const: 1, title: 'Low (1)' },
              { const: 2, title: 'High (2)' },
            ],
          },
        },
        required: ['level'],
      },
    },
    async ({ root, calls, textOf }) => {
      const highBtn = root.findAllByType('button').find((b: any) => textOf(b) === 'High (2)');
      assert.ok(highBtn);
      await renderer.act(async () => {
        await highBtn.props.onClick();
      });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, { action: 'accept', content: { level: 2 } });
      assert.equal(typeof calls[0].body.content.level, 'number');
    },
  );

  // 2b. Boolean oneOf const in quick mode preserves boolean false
  await withMountedElicitationModal(
    {
      id: 'elicit-oneof-bool',
      serverName: 'drive',
      message: 'Confirm boolean',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: {
        type: 'object',
        properties: {
          proceed: {
            type: 'boolean',
            oneOf: [
              { const: true, title: 'Yes' },
              { const: false, title: 'No' },
            ],
          },
        },
        required: ['proceed'],
      },
    },
    async ({ root, calls, textOf }) => {
      const noBtn = root.findAllByType('button').find((b: any) => textOf(b) === 'No');
      assert.ok(noBtn);
      await renderer.act(async () => {
        await noBtn.props.onClick();
      });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, { action: 'accept', content: { proceed: false } });
      assert.equal(typeof calls[0].body.content.proceed, 'boolean');
    },
  );

  // 3. enum + oneOf mixed -> enum takes precedence (consistent with validateAndSanitizeElicitationContent)
  const mixedSchema = {
    type: 'object' as const,
    properties: {
      mode: {
        type: 'string' as const,
        enum: ['a', 'b'],
        enumNames: ['Alpha', 'Beta'],
        oneOf: [{ const: 'x', title: 'X-Ray' }],
      },
    },
    required: ['mode'],
  };
  assert.deepEqual(validateAndSanitizeElicitationContent(mixedSchema, { mode: 'b' }), { mode: 'b' });
  assert.equal(validateAndSanitizeElicitationContent(mixedSchema, { mode: 'x' }), null);
  await withMountedElicitationModal(
    {
      id: 'elicit-enum-plus-oneof',
      serverName: 'drive',
      message: 'Mixed enum and oneOf',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: mixedSchema,
    },
    async ({ root, calls, textOf }) => {
      const buttons = root.findAllByType('button');
      assert.ok(buttons.some((b: any) => textOf(b) === 'Alpha'));
      const betaBtn = buttons.find((b: any) => textOf(b) === 'Beta');
      assert.ok(betaBtn);
      assert.equal(buttons.some((b: any) => textOf(b) === 'X-Ray'), false, 'enum must take precedence over oneOf');
      await renderer.act(async () => {
        await betaBtn.props.onClick();
      });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, { action: 'accept', content: { mode: 'b' } });
    },
  );

  // 4. Non-object _meta or non-boolean isConfirmation with >4 options -> falls back to normal mode
  for (const [idx, badMeta] of [
    'invalid-string',
    ['isConfirmation'],
    123,
    null,
    { isConfirmation: 'true' },
    { isConfirmation: 1 },
    { isConfirmation: false },
  ].entries()) {
    await withMountedElicitationModal(
      {
        id: `elicit-bad-meta-${idx}`,
        serverName: 'drive',
        message: '5 options with non-confirm meta',
        _meta: badMeta as any,
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        requestedSchema: {
          type: 'object',
          properties: {
            pick: { type: 'string', enum: ['1', '2', '3', '4', '5'] },
          },
          required: ['pick'],
        },
      },
      async ({ root, textOf }) => {
        assert.equal(root.findAll((node: any) => node.props?.role === 'radiogroup').length, 1, `badMeta #${idx} must use normal mode radiogroup`);
        assert.ok(root.findAllByType('button').some((b: any) => ['确定', '確定', 'Confirm'].includes(textOf(b))));
      },
    );
  }
});

test('#893 reconnect snapshot drops stale MCP elicitations and keeps concurrent arrivals (store + modal)', async () => {
  const expiresAt = Date.now() + 60_000;
  const make = (id: string, createdAt: number) => ({
    id,
    serverName: 'drive',
    message: id,
    createdAt,
    expiresAt,
    requestedSchema: { type: 'object', properties: {} },
  });
  const stale = make('elicit-893-stale', 1_000);
  const concurrent = make('elicit-893-concurrent', 12_000);
  const remote = make('elicit-893-remote', 11_000);

  setMcpElicitations([stale]);
  const firstSnapshot = beginMcpElicitationSnapshot();
  upsertMcpElicitation(concurrent);
  mergeMcpElicitationSnapshot([remote], firstSnapshot);

  const Probe = () => {
    const items = useMcpElicitations();
    return h('div', null, items.map((item) => item.id).join(','));
  };
  const html = await renderUi(h(Probe));
  assert.ok(
    html.includes('elicit-893-remote,elicit-893-concurrent'),
    `snapshot order should contain remote then concurrent, got: ${html}`,
  );
  assert.equal(html.includes('elicit-893-stale'), false, 'stale request missing from snapshot must be dropped');

  const secondSnapshot = beginMcpElicitationSnapshot();
  mergeMcpElicitationSnapshot([], secondSnapshot);
  const emptyHtml = await renderUi(h(Probe));
  assert.equal(emptyHtml.includes('elicit-893-'), false, 'requests not in snapshot nor received during fetch must be dropped');

  const restoreDom = installMinimalDom();
  let tree: any;
  try {
    const oldReq = make('elicit-893-render-old', Date.now() - 5_000);
    setMcpElicitations([oldReq]);
    await renderer.act(async () => {
      tree = renderer.create(h(McpElicitationModal));
    });
    assert.ok(JSON.stringify(tree.toJSON()).includes('elicit-893-render-old'));

    await renderer.act(async () => {
      mergeMcpElicitationSnapshot([], beginMcpElicitationSnapshot());
    });
    assert.equal(tree.toJSON(), null, 'stale modal must disappear after reconnect snapshot');

    const newReq = make('elicit-893-render-new', Date.now() + 5);
    await renderer.act(async () => {
      upsertMcpElicitation(newReq);
    });
    assert.ok(
      JSON.stringify(tree.toJSON()).includes('elicit-893-render-new'),
      'new request received after reconnect should render',
    );
  } finally {
    if (tree) {
      await renderer.act(async () => {
        tree.unmount();
      });
    }
    setMcpElicitations([]);
    restoreDom();
  }
});

test('#904 reconnect snapshot keeps SSE arrivals when the browser clock leads the server', async () => {
  const expiresAt = Date.now() + 60_000;
  const make = (id: string, createdAt: number) => ({
    id,
    serverName: 'drive',
    message: id,
    createdAt,
    expiresAt,
    requestedSchema: { type: 'object', properties: {} },
  });
  // Browser clock is 30s ahead of the server, so this valid new request has createdAt < snapshot start.
  const skewedArrival = make('elicit-904-skewed', Date.now() - 30_000);
  const stale = make('elicit-904-stale', Date.now() - 120_000);

  setMcpElicitations([stale]);
  const snapshotId = beginMcpElicitationSnapshot();
  upsertMcpElicitation(skewedArrival);
  mergeMcpElicitationSnapshot([], snapshotId);

  const Probe = () => {
    const items = useMcpElicitations();
    return h('div', null, items.map((item) => item.id).join(','));
  };
  const html = await renderUi(h(Probe));
  assert.ok(html.includes('elicit-904-skewed'), 'SSE arrival during snapshot must survive regardless of clock skew');
  assert.equal(html.includes('elicit-904-stale'), false, 'old request without an SSE arrival during the fetch must still drop');
  setMcpElicitations([]);
});

test('#904 overlapping snapshots scope arrivals to the fetch that observed them', async () => {
  const expiresAt = Date.now() + 60_000;
  const make = (id: string) => ({
    id,
    serverName: 'drive',
    message: id,
    createdAt: Date.now() - 30_000,
    expiresAt,
    requestedSchema: { type: 'object', properties: {} },
  });
  const Probe = () => {
    const items = useMcpElicitations();
    return h('div', null, items.map((item) => item.id).join(','));
  };

  setMcpElicitations([]);
  const olderSnapshot = beginMcpElicitationSnapshot();
  upsertMcpElicitation(make('elicit-904-overlap'));
  const newerSnapshot = beginMcpElicitationSnapshot();
  // The older fetch keeps the arrival it observed; the newer fetch started afterwards and its
  // empty snapshot drops the request because it was not observed during the newer window.
  mergeMcpElicitationSnapshot([], olderSnapshot);
  const afterOlder = await renderUi(h(Probe));
  assert.ok(afterOlder.includes('elicit-904-overlap'));

  mergeMcpElicitationSnapshot([], newerSnapshot);
  const afterNewer = await renderUi(h(Probe));
  assert.equal(afterNewer.includes('elicit-904-overlap'), false);

  // Discarding a snapshot marker must not keep arrival state alive or affect a later merge.
  const abandoned = beginMcpElicitationSnapshot();
  upsertMcpElicitation(make('elicit-904-abandoned'));
  discardMcpElicitationSnapshot(abandoned);
  const later = beginMcpElicitationSnapshot();
  mergeMcpElicitationSnapshot([], later);
  const afterDiscard = await renderUi(h(Probe));
  assert.equal(afterDiscard.includes('elicit-904-abandoned'), false);
  setMcpElicitations([]);
});

test('#931 reconnect snapshot trusts server clock when browser clock leads and removes resolved requests', async () => {
  const base = 1_700_000_000_000;
  let serverNow = base - 15_000;
  const manager = new McpElicitationManager(30_000, () => serverNow);
  const originalDateNow = Date.now;
  const Probe = () => {
    const items = useMcpElicitations();
    return h('div', null, items.map((item) => item.id).join(','));
  };
  try {
    // Created 15s ago on the server clock, 15s remaining (expiresAt = base + 15s).
    const pendingPromise = manager.handleCreate('drive', { message: 'Confirm on server clock' });
    serverNow = base;
    const pendingSnapshot = manager.listPending();
    assert.equal(pendingSnapshot.length, 1);
    const request = pendingSnapshot[0]!;
    assert.equal(request.expiresAt, base + 15_000);
    assert.equal(request.serverNow, base);

    // Browser clock is 30s ahead: expiresAt <= browser Date.now(), but the server still waits on it.
    Date.now = () => base + 30_000;
    setMcpElicitations([]);
    mergeMcpElicitationSnapshot(pendingSnapshot, beginMcpElicitationSnapshot());
    const shown = await renderUi(h(Probe));
    assert.ok(shown.includes(request.id), 'server-pending request must survive browser clock skew');

    // The server still accepts the answer, and the resolved event removes the modal item.
    assert.deepEqual(manager.decide(request.id, { action: 'accept' }), { ok: true, action: 'accept' });
    assert.deepEqual(await pendingPromise, { action: 'accept', content: {} });
    removeMcpElicitation(request.id);
    const afterAccept = await renderUi(h(Probe));
    assert.equal(afterAccept.includes(request.id), false);

    // Cancelled on the server side is absent from a fresh snapshot and disappears on reconnect.
    serverNow = base + 1_000;
    const cancelledPromise = manager.handleCreate('drive', { message: 'Cancel on server' });
    const cancelledSnapshot = manager.listPending();
    const cancelled = cancelledSnapshot.find((item) => item.message === 'Cancel on server')!;
    mergeMcpElicitationSnapshot(cancelledSnapshot, beginMcpElicitationSnapshot());
    const cancelledShown = await renderUi(h(Probe));
    assert.ok(cancelledShown.includes(cancelled.id));
    assert.deepEqual(manager.decide(cancelled.id, { action: 'cancel' }), { ok: true, action: 'cancel' });
    assert.deepEqual(await cancelledPromise, { action: 'cancel' });
    Date.now = () => base + 30_000;
    mergeMcpElicitationSnapshot(manager.listPending(), beginMcpElicitationSnapshot());
    const afterCancel = await renderUi(h(Probe));
    assert.equal(afterCancel.includes(cancelled.id), false);

    // Restoring normal browser/server clocks keeps snapshot merge and acceptance working.
    serverNow = base + 2_000;
    Date.now = () => serverNow;
    const normalPromise = manager.handleCreate('drive', { message: 'Normal clocks' });
    const normalSnapshot = manager.listPending();
    const normal = normalSnapshot.find((item) => item.message === 'Normal clocks')!;
    mergeMcpElicitationSnapshot(normalSnapshot, beginMcpElicitationSnapshot());
    const normalShown = await renderUi(h(Probe));
    assert.ok(normalShown.includes(normal.id));
    assert.deepEqual(manager.decide(normal.id, { action: 'accept' }), { ok: true, action: 'accept' });
    assert.deepEqual(await normalPromise, { action: 'accept', content: {} });
    removeMcpElicitation(normal.id);
    const afterNormal = await renderUi(h(Probe));
    assert.equal(afterNormal.includes(normal.id), false);
  } finally {
    Date.now = originalDateNow;
    manager.clearAll();
    setMcpElicitations([]);
  }
});

test('#894 multi-select enum schema normalization, validation, manager result, and HTTP decide array content', async () => {
  const schema = {
    type: 'object',
    properties: {
      colors: {
        type: 'array',
        title: 'Colors',
        minItems: 1,
        maxItems: 2,
        items: { type: 'string', enum: ['red', 'blue', 'green'] },
      },
      tags: {
        type: 'array',
        items: {
          anyOf: [
            { const: 'a', title: 'Alpha' },
            { const: 'b', title: 'Beta' },
          ],
        },
        default: ['b'],
      },
      priorities: {
        type: 'array',
        items: {
          oneOf: [
            { const: 'low', title: 'Low' },
            { const: 'high', title: 'High' },
          ],
        },
      },
    },
    required: ['colors'],
  };

  const manager = new McpElicitationManager(5_000);
  const pending = manager.handleCreate('array-srv', { message: 'Pick colors', requestedSchema: schema });
  const req = manager.listPending()[0]!;
  assert.equal(req.requestedSchema?.properties.colors.type, 'array');
  assert.deepEqual(req.requestedSchema?.properties.colors.items, { type: 'string', enum: ['red', 'blue', 'green'] });
  assert.equal(req.requestedSchema?.properties.colors.minItems, 1);
  assert.equal(req.requestedSchema?.properties.colors.maxItems, 2);
  assert.deepEqual(req.requestedSchema?.properties.tags.items, {
    anyOf: [
      { const: 'a', title: 'Alpha' },
      { const: 'b', title: 'Beta' },
    ],
  });
  assert.deepEqual(req.requestedSchema?.properties.tags.default, ['b']);
  assert.deepEqual(req.requestedSchema?.properties.priorities.items, {
    oneOf: [
      { const: 'low', title: 'Low' },
      { const: 'high', title: 'High' },
    ],
  });

  const normalized = req.requestedSchema!;
  assert.equal(validateAndSanitizeElicitationContent(normalized, { colors: 'red' }), null);
  assert.equal(validateAndSanitizeElicitationContent(normalized, { colors: [] }), null);
  assert.equal(validateAndSanitizeElicitationContent(normalized, { colors: ['red', 'blue', 'green'] }), null);
  assert.equal(validateAndSanitizeElicitationContent(normalized, { colors: ['purple'] }), null);
  assert.equal(validateAndSanitizeElicitationContent(normalized, { colors: ['red'], tags: ['c'] }), null);
  assert.equal(validateAndSanitizeElicitationContent(normalized, { colors: ['red'], priorities: ['urgent'] }), null);
  assert.deepEqual(validateAndSanitizeElicitationContent(normalized, { colors: ['red', 'blue'] }), {
    colors: ['red', 'blue'],
    tags: ['b'],
  });
  assert.deepEqual(validateAndSanitizeElicitationContent(normalized, { colors: ['red'], tags: ['a'], priorities: ['high'] }), {
    colors: ['red'],
    tags: ['a'],
    priorities: ['high'],
  });

  const decided = manager.decide(req.id, { action: 'accept', content: { colors: ['red', 'blue'] } });
  assert.deepEqual(decided, { ok: true, action: 'accept' });
  assert.deepEqual(await pending, { action: 'accept', content: { colors: ['red', 'blue'], tags: ['b'] } });

  const pInvalid = manager.handleCreate('array-srv', { message: 'Reject scalar', requestedSchema: schema });
  const invalidReq = manager.listPending().find((item) => item.id !== req.id)!;
  assert.deepEqual(manager.decide(invalidReq.id, { action: 'accept', content: { colors: 'red' } }), {
    ok: true,
    action: 'decline',
  });
  assert.deepEqual(await pInvalid, { action: 'decline' });

  const app = new Hono();
  registerMcp(app, { events: new EventBus() } as unknown as Platform);
  const pHttp = globalMcpElicitationManager.handleCreate('http-array-srv', {
    message: 'Pick colors via HTTP',
    requestedSchema: {
      type: 'object',
      properties: {
        colors: {
          type: 'array',
          minItems: 1,
          items: { type: 'string', enum: ['red', 'blue'] },
        },
      },
      required: ['colors'],
    },
  });
  const httpId = globalMcpElicitationManager.listPending()[0]!.id;
  const res = await app.request(`/api/mcp/elicitations/${httpId}/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'accept', content: { colors: ['red', 'blue'] } }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, id: httpId, action: 'accept' });
  assert.deepEqual(await pHttp, { action: 'accept', content: { colors: ['red', 'blue'] } });
  globalMcpElicitationManager.setEventBus(undefined);
});

test('#894 McpElicitationModal renders multi-select checkboxes, defaults, limits, and submits arrays', async () => {
  const inputSchema = {
    type: 'object' as const,
    properties: {
      colors: {
        type: 'array' as const,
        title: 'Colors',
        description: 'Choose up to two colors',
        minItems: 1,
        maxItems: 2,
        items: { type: 'string' as const, enum: ['red', 'blue', 'green'] },
      },
    },
    required: ['colors'],
  };
  await withMountedElicitationModal(
    {
      id: 'elicit-894-enum',
      serverName: 'drive',
      message: 'Pick multiple colors',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: inputSchema,
    },
    async ({ root, calls, clickConfirm, textOf }) => {
      assert.equal(root.findAllByType('input').length, 0, 'multi-select enum must not render text inputs');
      assert.equal(root.findAll((node: any) => node.props?.role === 'group').length, 1);
      const checkboxes = root.findAll((node: any) => node.type === 'button' && node.props?.role === 'checkbox');
      assert.deepEqual(checkboxes.map(textOf), ['red', 'blue', 'green']);
      assert.deepEqual(checkboxes.map((cb: any) => cb.props['aria-checked']), [false, false, false]);

      await clickConfirm();
      assert.equal(calls.length, 0, 'empty required multi-select should not submit');
      const emptyAlerts = root.findAll((node: any) => node.type === 'p' && node.props?.role === 'alert');
      assert.equal(emptyAlerts.length, 1);
      assert.ok(
        textOf(emptyAlerts[0]).includes('至少选择') || textOf(emptyAlerts[0]).includes('at least'),
        `unexpected minItems alert: ${textOf(emptyAlerts[0])}`,
      );

      for (const idx of [0, 1, 2]) {
        await renderer.act(async () => {
          root.findAll((node: any) => node.props?.role === 'checkbox')[idx].props.onClick();
        });
      }
      const allChecked = root.findAll((node: any) => node.props?.role === 'checkbox');
      assert.deepEqual(allChecked.map((cb: any) => cb.props['aria-checked']), [true, true, true]);
      await clickConfirm();
      assert.equal(calls.length, 0, 'selection above maxItems should not submit');
      const maxAlerts = root.findAll((node: any) => node.type === 'p' && node.props?.role === 'alert');
      assert.equal(maxAlerts.length, 1);
      assert.ok(
        textOf(maxAlerts[0]).includes('最多选择') || textOf(maxAlerts[0]).includes('at most'),
        `unexpected maxItems alert: ${textOf(maxAlerts[0])}`,
      );

      await renderer.act(async () => {
        root.findAll((node: any) => node.props?.role === 'checkbox')[2].props.onClick();
      });
      await clickConfirm();
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, { action: 'accept', content: { colors: ['red', 'blue'] } });
    },
  );

  const titledSchema = {
    type: 'object' as const,
    properties: {
      colors: {
        type: 'array' as const,
        title: 'Colors',
        minItems: 1,
        items: {
          anyOf: [
            { const: '#FF0000', title: 'Red' },
            { const: '#00FF00', title: 'Green' },
            { const: '#0000FF', title: 'Blue' },
          ],
        },
        default: ['#00FF00'],
      },
    },
    required: ['colors'],
  };
  setMcpElicitations([
    {
      id: 'elicit-894-titled-ssr',
      serverName: 'drive',
      message: 'Pick titled colors',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: titledSchema,
    },
  ]);
  try {
    const html = await renderUi(h(McpElicitationModal));
    assert.ok(html.includes('role="group"'));
    assert.ok(html.includes('role="checkbox"'));
    assert.ok(html.includes('Red') && html.includes('Green') && html.includes('Blue'));
  } finally {
    setMcpElicitations([]);
  }

  await withMountedElicitationModal(
    {
      id: 'elicit-894-titled',
      serverName: 'drive',
      message: 'Pick titled colors',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: titledSchema,
    },
    async ({ root, calls, clickConfirm, textOf }) => {
      const checkboxes = root.findAll((node: any) => node.type === 'button' && node.props?.role === 'checkbox');
      assert.deepEqual(checkboxes.map(textOf), ['Red', 'Green', 'Blue']);
      assert.deepEqual(checkboxes.map((cb: any) => cb.props['aria-checked']), [false, true, false]);
      await renderer.act(async () => {
        checkboxes[0].props.onClick();
      });
      await clickConfirm();
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, { action: 'accept', content: { colors: ['#00FF00', '#FF0000'] } });
    },
  );
});

test('#903 array required/minItems semantics follow JSON Schema in runtime validation and manager decisions', async () => {
  const optionalSchema = {
    type: 'object' as const,
    properties: {
      colors: {
        type: 'array' as const,
        minItems: 1,
        maxItems: 2,
        items: { type: 'string' as const, enum: ['red', 'blue'] },
      },
    },
  };
  assert.deepEqual(validateAndSanitizeElicitationContent(optionalSchema, {}), {});
  assert.equal(validateAndSanitizeElicitationContent(optionalSchema, { colors: [] }), null, 'provided empty array still violates minItems');
  assert.deepEqual(validateAndSanitizeElicitationContent(optionalSchema, { colors: ['red'] }), { colors: ['red'] });

  const requiredSchema = {
    type: 'object' as const,
    properties: {
      colors: {
        type: 'array' as const,
        items: { type: 'string' as const, enum: ['red', 'blue'] },
      },
    },
    required: ['colors'],
  };
  assert.deepEqual(validateAndSanitizeElicitationContent(requiredSchema, { colors: [] }), { colors: [] });
  assert.equal(validateAndSanitizeElicitationContent(requiredSchema, {}), null, 'required still requires the key to appear');

  const requiredMinSchema = {
    ...requiredSchema,
    properties: {
      colors: { ...requiredSchema.properties.colors, minItems: 1 },
    },
  };
  assert.equal(validateAndSanitizeElicitationContent(requiredMinSchema, { colors: [] }), null, 'minItems >= 1 rejects an empty required array');

  const manager = new McpElicitationManager(5_000);
  const pOptional = manager.handleCreate('array-semantics-srv', { message: 'optional', requestedSchema: optionalSchema });
  const optionalReq = manager.listPending().find((item) => item.message === 'optional')!;
  assert.deepEqual(manager.decide(optionalReq.id, { action: 'accept', content: {} }), { ok: true, action: 'accept' });
  assert.deepEqual(await pOptional, { action: 'accept', content: {} });

  const pRequired = manager.handleCreate('array-semantics-srv', { message: 'required', requestedSchema: requiredSchema });
  const requiredReq = manager.listPending().find((item) => item.message === 'required')!;
  assert.deepEqual(manager.decide(requiredReq.id, { action: 'accept', content: { colors: [] } }), { ok: true, action: 'accept' });
  assert.deepEqual(await pRequired, { action: 'accept', content: { colors: [] } });
});

test('#903 McpElicitationModal omits optional empty multi-select and submits [] for required without minItems', async () => {
  const optionalSchema = {
    type: 'object' as const,
    properties: {
      colors: {
        type: 'array' as const,
        title: 'Colors',
        minItems: 1,
        items: { type: 'string' as const, enum: ['red', 'blue'] },
      },
    },
  };
  await withMountedElicitationModal(
    {
      id: 'elicit-903-optional',
      serverName: 'drive',
      message: 'Pick optional colors',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: optionalSchema,
    },
    async ({ root, calls, clickConfirm }) => {
      assert.equal(root.findAll((node: any) => node.type === 'p' && node.props?.role === 'alert').length, 0);
      await clickConfirm();
      assert.equal(calls.length, 1, 'optional empty multi-select should submit without the key');
      assert.deepEqual(calls[0].body, { action: 'accept', content: {} });
    },
  );

  const requiredSchema = {
    type: 'object' as const,
    properties: {
      colors: {
        type: 'array' as const,
        title: 'Colors',
        items: { type: 'string' as const, enum: ['red', 'blue'] },
      },
    },
    required: ['colors'],
  };
  await withMountedElicitationModal(
    {
      id: 'elicit-903-required',
      serverName: 'drive',
      message: 'Pick required colors',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: requiredSchema,
    },
    async ({ root, calls, clickConfirm }) => {
      assert.equal(root.findAll((node: any) => node.type === 'p' && node.props?.role === 'alert').length, 0);
      await clickConfirm();
      assert.equal(calls.length, 1, 'required empty multi-select without minItems should submit []');
      assert.deepEqual(calls[0].body, { action: 'accept', content: { colors: [] } });
    },
  );
});

test('#895 string minLength/maxLength use Unicode code points in runtime validation and manager decisions', async () => {
  const maxSchema = {
    type: 'object' as const,
    properties: { emoji: { type: 'string' as const, maxLength: 1 } },
    required: ['emoji'],
  };
  assert.deepEqual(validateAndSanitizeElicitationContent(maxSchema, { emoji: '😀' }), { emoji: '😀' });
  assert.equal(validateAndSanitizeElicitationContent(maxSchema, { emoji: '😀a' }), null);

  const minSchema = {
    type: 'object' as const,
    properties: { emoji: { type: 'string' as const, minLength: 2 } },
    required: ['emoji'],
  };
  assert.equal(validateAndSanitizeElicitationContent(minSchema, { emoji: '😀' }), null);
  assert.deepEqual(validateAndSanitizeElicitationContent(minSchema, { emoji: '😀😀' }), { emoji: '😀😀' });

  const manager = new McpElicitationManager(5_000);
  const pAccept = manager.handleCreate('unicode-srv', {
    message: 'emoji max',
    requestedSchema: { type: 'object', properties: { emoji: { type: 'string', maxLength: 1 } }, required: ['emoji'] },
  });
  const reqAccept = manager.listPending()[0]!;
  assert.deepEqual(manager.decide(reqAccept.id, { action: 'accept', content: { emoji: '😀' } }), {
    ok: true,
    action: 'accept',
  });
  assert.deepEqual(await pAccept, { action: 'accept', content: { emoji: '😀' } });

  const pDecline = manager.handleCreate('unicode-srv', {
    message: 'emoji min',
    requestedSchema: { type: 'object', properties: { emoji: { type: 'string', minLength: 2 } }, required: ['emoji'] },
  });
  const reqDecline = manager.listPending().find((item) => item.id !== reqAccept.id)!;
  assert.deepEqual(manager.decide(reqDecline.id, { action: 'accept', content: { emoji: '😀' } }), {
    ok: true,
    action: 'decline',
  });
  assert.deepEqual(await pDecline, { action: 'decline' });
});

test('#895 McpElicitationModal counts string length in Unicode code points (emoji)', async () => {
  const setInputValue = async (root: any, value: string) => {
    const input = root.findByType('input');
    await renderer.act(async () => {
      input.props.onChange({ target: { value } });
    });
  };

  await withMountedElicitationModal(
    {
      id: 'elicit-895-max-ok',
      serverName: 'drive',
      message: 'Single emoji within maxLength',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: {
        type: 'object',
        properties: { emoji: { type: 'string', title: 'Emoji', maxLength: 1 } },
        required: ['emoji'],
      },
    },
    async ({ root, calls, clickConfirm }) => {
      await setInputValue(root, '😀');
      await clickConfirm();
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body, { action: 'accept', content: { emoji: '😀' } });
    },
  );

  await withMountedElicitationModal(
    {
      id: 'elicit-895-min-reject',
      serverName: 'drive',
      message: 'Single emoji below minLength',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: {
        type: 'object',
        properties: { emoji: { type: 'string', title: 'Emoji', minLength: 2 } },
        required: ['emoji'],
      },
    },
    async ({ root, calls, clickConfirm, textOf }) => {
      await setInputValue(root, '😀');
      await clickConfirm();
      assert.equal(calls.length, 0);
      const alerts = root.findAll((node: any) => node.type === 'p' && node.props?.role === 'alert');
      assert.equal(alerts.length, 1);
      assert.ok(
        textOf(alerts[0]).includes('至少需要') || textOf(alerts[0]).includes('at least'),
        `unexpected minLength alert: ${textOf(alerts[0])}`,
      );
    },
  );

  await withMountedElicitationModal(
    {
      id: 'elicit-895-max-reject',
      serverName: 'drive',
      message: 'Two emojis above maxLength',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      requestedSchema: {
        type: 'object',
        properties: { emoji: { type: 'string', title: 'Emoji', maxLength: 1 } },
        required: ['emoji'],
      },
    },
    async ({ root, calls, clickConfirm, textOf }) => {
      await setInputValue(root, '😀😀');
      await clickConfirm();
      assert.equal(calls.length, 0);
      const alerts = root.findAll((node: any) => node.type === 'p' && node.props?.role === 'alert');
      assert.equal(alerts.length, 1);
      assert.ok(
        textOf(alerts[0]).includes('最多允许') || textOf(alerts[0]).includes('at most'),
        `unexpected maxLength alert: ${textOf(alerts[0])}`,
      );
    },
  );
});
