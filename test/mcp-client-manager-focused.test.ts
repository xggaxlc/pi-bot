import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-mcp-client-focused-'));
process.env.PI_BOT_DATA = data;

const { McpClientManager, mcpToolToDurableTool } = await import('../src/runtime/mcp-manager/client.js');

after(() => fs.rmSync(data, { recursive: true, force: true }));

type JsonRpcMessage = Record<string, any>;

function createMockTransport(
  onSend: (msg: JsonRpcMessage, emit: (m: JsonRpcMessage) => void) => void,
  hooks: { onClose?: () => void } = {},
) {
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
      hooks.onClose?.();
      for (const cb of closeHandlers) cb();
    },
  };
  return transport as never;
}

const initResult = {
  protocolVersion: '2025-06-18',
  capabilities: { tools: {} },
  serverInfo: { name: 'mock', version: '1' },
};

function respondInitialize(msg: JsonRpcMessage, emit: (m: JsonRpcMessage) => void): boolean {
  if (msg.method === 'initialize') {
    emit({ jsonrpc: '2.0', id: msg.id, result: initResult });
    return true;
  }
  return msg.id === undefined;
}

test('connectServer: 非法 callTimeoutMs 在连接前失败并记录服务错误', async () => {
  const manager = new McpClientManager();
  await assert.rejects(() => manager.connectServer('empty', { command: 'x', callTimeoutMs: -1 } as never), /./);
  assert.match(manager.getServerError('empty') ?? '', /callTimeoutMs 必须在/);
  assert.equal(manager.getClient('empty'), undefined);
  await manager.closeAll();
});

test('connectServer: 传输层启动失败时抛错、记录错误且不留下已连接客户端', async () => {
  const manager = new McpClientManager();
  const transport = {
    onMessage() { return () => {}; },
    onClose() { return () => {}; },
    onError() { return () => {}; },
    async start() { throw new Error('spawn failed: ENOENT');
    },
    async send() {},
    async close() {},
  } as never;
  await assert.rejects(() => manager.connectServer('broken', { command: 'nope' }, { transport: () => transport }), /ENOENT/);
  assert.match(manager.getServerError('broken') ?? '', /ENOENT/);
  assert.equal(manager.getClient('broken'), undefined);
  await manager.closeAll();
});

test('connectServer: 连接进行中被 disconnectServer 取消时返回 aborted，不登记客户端', async () => {
  const manager = new McpClientManager();
  let closed = 0;
  // 永不回应 initialize：连接一直挂在 pending。
  const transport = createMockTransport(() => {}, { onClose: () => { closed += 1; } });
  const pending = manager.connectServer('slow', { command: 'mock' }, { transport: () => transport });
  await new Promise((r) => setTimeout(r, 20));
  await manager.disconnectServer('slow');
  await assert.rejects(() => pending);
  assert.ok(closed >= 1, '挂起的传输应被关闭');
  assert.equal(manager.getClient('slow'), undefined);
  await manager.closeAll();
});

test('connectServer: 并发重连同一服务，最终只保留一个已连接客户端', async () => {
  const manager = new McpClientManager();
  let closes = 0;
  const make = () => createMockTransport((msg, emit) => { respondInitialize(msg, emit); }, { onClose: () => { closes += 1; } });
  const [a, b] = await Promise.allSettled([
    manager.connectServer('dup', { command: 'mock' }, { transport: make }),
    manager.connectServer('dup', { command: 'mock' }, { transport: make }),
  ]);
  const fulfilled = [a, b].filter((r) => r.status === 'fulfilled');
  assert.ok(fulfilled.length >= 1);
  const current = manager.getClient('dup');
  assert.ok(current, '并发连接后应有一个客户端');
  assert.equal(current.connectionState, 'connected');
  assert.equal(manager.listClients().filter((c) => c.name === 'dup').length, 1);
  await manager.closeAll();
  assert.equal(manager.getClient('dup'), undefined);
});

test('mcpToolToDurableTool: 调用失败时返回 isError 结果而不是抛出', async () => {
  const client = {
    callTool: async () => { throw new Error('remote exploded'); },
  } as never;
  const tool = mcpToolToDurableTool('srv', { name: 'boom', inputSchema: { type: 'object' } } as never, client);
  const result = (await tool.execute({}, {} as never, {} as never)) as { isError?: boolean; output: Array<{ text: string }> };
  assert.equal(result.isError, true);
  assert.match(result.output.map((o) => o.text).join(''), /MCP tool error: .*remote exploded/);
});

test('mcpToolToDurableTool: 服务器标记 isError 的结果透传为错误，并按配置传超时', async () => {
  const seen: unknown[] = [];
  const client = {
    callTool: async (_name: string, _args: unknown, options: unknown) => {
      seen.push(options);
      return { isError: true, content: [{ type: 'text', text: 'bad input' }] };
    },
  } as never;
  const tool = mcpToolToDurableTool('srv', { name: 'bad' } as never, client, undefined, { callTimeoutMs: 1234 });
  const result = (await tool.execute({ x: 1 }, {} as never, {} as never)) as { isError?: boolean };
  assert.equal(result.isError, true);
  assert.deepEqual(seen, [{ timeoutMs: 1234 }]);
});

test('mcpToolToDurableTool: 有 manager 时使用最新登记的客户端（重连后不打到旧连接）', async () => {
  const manager = new McpClientManager();
  let oldCalls = 0;
  let newCalls = 0;
  const oldClient = { callTool: async () => { oldCalls += 1; return { content: [{ type: 'text', text: 'old' }] }; } } as never;
  const newClient = { callTool: async () => { newCalls += 1; return { content: [{ type: 'text', text: 'new' }] }; } } as never;
  manager.register('srv', newClient);
  const tool = mcpToolToDurableTool('srv', { name: 'echo' } as never, oldClient, manager);
  const result = (await tool.execute({}, {} as never, {} as never)) as { output: Array<{ text: string }> };
  assert.equal(oldCalls, 0);
  assert.equal(newCalls, 1);
  assert.match(result.output.map((o) => o.text).join(''), /new/);
});
