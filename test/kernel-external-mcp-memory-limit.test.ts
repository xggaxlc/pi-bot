import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-mcp-mem-')));
const homeDir = path.join(testRoot, 'home');
const dataDir = path.join(testRoot, 'data');
fs.mkdirSync(homeDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });

const prevEnv = {
  HOME: process.env.HOME,
  PI_BOT_DATA: process.env.PI_BOT_DATA,
  PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR: process.env.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR,
};
process.env.HOME = homeDir;
process.env.PI_BOT_DATA = dataDir;
delete process.env.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR;

const { PluginKernel, builtinKernelPluginsDir } = await import('../src/kernel/index.js');
const { MemoryDb } = await import('../src/memory/db.js');
const { MemoryService } = await import('../src/memory/service.js');
const { ExternalMcpService } = await import('../src/runtime/external-mcp/service.js');

interface McpCallResponse {
  result?: {
    tools?: Array<{
      name: string;
      inputSchema?: {
        properties?: Record<string, Record<string, unknown>>;
      };
    }>;
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

async function callMcp(
  service: InstanceType<typeof ExternalMcpService>,
  method: string,
  params: Record<string, unknown> = {},
): Promise<McpCallResponse> {
  const res = await service.handlePayload(
    { jsonrpc: '2.0', id: 1, method, params },
    undefined,
    { clientId: 'test-client' },
  );
  assert.equal(res.status, 200);
  return res.body as McpCallResponse;
}

function countHits(text: string): { docs: number; chunks: number; total: number } {
  const docs = (text.match(/^· \[bot\] /gm) ?? []).length;
  const chunks = (text.match(/^· \[会话 /gm) ?? []).length;
  return { docs, chunks, total: docs + chunks };
}

test('external-mcp memory_search: integer limit schema, per-source contract on 35+35 SQLite hits, and non-integer rejection', async (t) => {
  const pluginsDir = path.join(testRoot, 'kernel-plugins');
  fs.mkdirSync(pluginsDir, { recursive: true });

  const memoryDb = new MemoryDb(':memory:');
  const fakeBot = { id: 'bot-1', name: 'MemoryBot', title: 'Bot' };
  const query = 'needlelimit1165';

  // Seed 35 matching memory docs and 35 matching conversation chunks in real in-memory SQLite.
  for (let i = 1; i <= 35; i += 1) {
    memoryDb.upsertMemoryDoc({
      scope: 'bot',
      owner: fakeBot.id,
      path: `topics/doc-${String(i).padStart(2, '0')}.md`,
      text: `${query} synthetic doc ${i}`,
    });
  }
  memoryDb.indexChunksBatch(
    Array.from({ length: 35 }, (_, idx) => {
      const n = idx + 1;
      return {
        conversationId: 'conv-1',
        entryId: String(n),
        botId: fakeBot.id,
        kind: 'user',
        ts: 1_700_000_000_000 + n * 1000,
        text: `${query} synthetic chunk ${n}`,
      };
    }),
  );

  const memoryService = new MemoryService({
    memory: {} as never,
    memoryDb,
    db: {} as never,
    harness: () => {
      throw new Error('unused');
    },
    memoryDistillTask: () => {
      throw new Error('unused');
    },
    whoIs: async () => ({ bot: fakeBot as never, thread: undefined }),
    thread: async () => undefined,
    toThreadEntry: () => undefined,
  });

  const audits: Array<Record<string, unknown>> = [];
  const kernel = new PluginKernel({
    builtinPluginsDir: builtinKernelPluginsDir(),
    pluginsDir,
    dbFile: path.join(testRoot, 'kernel-plugins.db'),
    dataDir: path.join(testRoot, 'plugin-data'),
    safeMode: false,
  });

  kernel.bindCoreServices({
    store: {
      listBots: () => [fakeBot],
      getBot: (id: string) => (id === fakeBot.id ? fakeBot : undefined),
      listGroups: () => [],
    } as never,
    db: {
      getTask: () => undefined,
      audit: (entry: Record<string, unknown>) => audits.push(entry),
    } as never,
    events: { subscribe: () => () => {} } as never,
    models: {} as never,
    memory: {
      store: {} as never,
      service: memoryService,
    } as never,
    approvals: { registerRequesterResolver: () => () => {} } as never,
    conversations: {
      ensureDmThread: () => {
        throw new Error('memory_search must not create a DM thread');
      },
    } as never,
    work: {} as never,
    collab: {} as never,
    scheduler: {} as never,
    followUps: {} as never,
    swarms: {} as never,
    webhooks: {} as never,
    browserExt: {} as never,
  });
  kernel.bindPluginServices({} as never);
  await kernel.start();
  await kernel.updatePluginState('external-mcp-tools', { enabled: true });

  const mcpService = new ExternalMcpService(
    {
      store: {
        listBots: () => [fakeBot] as never,
        getBot: (id: string) => (id === fakeBot.id ? (fakeBot as never) : undefined),
      },
      db: {
        getTask: () => undefined,
        audit: (entry: Record<string, unknown>) => audits.push(entry),
      } as never,
      kernel: { externalMcp: kernel.externalMcp },
      events: { subscribe: () => () => {} },
      sendExternalBotMessage: async () => ({ ok: true, message: 'ok' }),
      assignExternalTask: async () => ({ ok: false, message: 'unused' }),
      messageTask: async () => ({ ok: false, message: 'unused' }),
      cancelTask: async () => ({ ok: true, message: 'ok' }),
    },
    { rateLimitBurst: 0 },
  );

  t.after(async () => {
    await kernel.stop();
    memoryDb.close();
    if (prevEnv.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = prevEnv.HOME;
    if (prevEnv.PI_BOT_DATA === undefined) delete process.env.PI_BOT_DATA;
    else process.env.PI_BOT_DATA = prevEnv.PI_BOT_DATA;
    if (prevEnv.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR === undefined) delete process.env.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR;
    else process.env.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR = prevEnv.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR;
    fs.rmSync(testRoot, { recursive: true, force: true });
  });

  // 1. Schema matches per-source integer contract.
  const listRes = await callMcp(mcpService, 'tools/list');
  const memTool = listRes.result?.tools?.find((tool) => tool.name === 'memory_search');
  assert.ok(memTool, 'memory_search should be exposed');
  const limitSchema = memTool.inputSchema?.properties?.limit;
  assert.deepEqual(
    {
      type: limitSchema?.type,
      minimum: limitSchema?.minimum,
      maximum: limitSchema?.maximum,
      default: limitSchema?.default,
    },
    { type: 'integer', minimum: 1, maximum: 30, default: 8 },
  );
  assert.match(String(limitSchema?.description ?? ''), /每类来源/);
  assert.match(String(limitSchema?.description ?? ''), /2×limit/);

  // 2. Per-source hit counts match real SQLite data (35 docs + 35 chunks).
  const cases: Array<{ args: Record<string, unknown>; docs: number; chunks: number }> = [
    { args: { botId: 'bot-1', query, scope: 'all', limit: 1 }, docs: 1, chunks: 1 },
    { args: { botId: 'bot-1', query, scope: 'all' }, docs: 8, chunks: 8 },
    { args: { botId: 'bot-1', query, scope: 'all', limit: 30 }, docs: 30, chunks: 30 },
    { args: { botId: 'bot-1', query, scope: 'memory', limit: 5 }, docs: 5, chunks: 0 },
    { args: { botId: 'bot-1', query, scope: 'conversations', limit: 5 }, docs: 0, chunks: 5 },
  ];
  for (const tc of cases) {
    const res = await callMcp(mcpService, 'tools/call', { name: 'memory_search', arguments: tc.args });
    assert.equal(res.result?.isError, false, `unexpected error for ${JSON.stringify(tc.args)}`);
    const counts = countHits(res.result?.content?.[0]?.text ?? '');
    assert.deepEqual(
      counts,
      { docs: tc.docs, chunks: tc.chunks, total: tc.docs + tc.chunks },
      `mismatch for ${JSON.stringify(tc.args)}`,
    );
  }

  // 3. Fractional and invalid limits are rejected cleanly with parameter error (no SQLite datatype mismatch).
  const invalidLimits: Array<{ scope: 'all' | 'memory' | 'conversations'; limit: unknown }> = [
    { scope: 'all', limit: 1.5 },
    { scope: 'memory', limit: 1.5 },
    { scope: 'conversations', limit: 1.5 },
    { scope: 'all', limit: 0 },
    { scope: 'all', limit: -2 },
    { scope: 'all', limit: 31 },
    { scope: 'all', limit: '8' },
    { scope: 'all', limit: null },
  ];
  for (const tc of invalidLimits) {
    const before = audits.length;
    const res = await callMcp(mcpService, 'tools/call', {
      name: 'memory_search',
      arguments: { botId: 'bot-1', query, scope: tc.scope, limit: tc.limit },
    });
    assert.equal(res.result?.isError, true, `expected error for ${JSON.stringify(tc)}`);
    const text = res.result?.content?.[0]?.text ?? '';
    assert.doesNotMatch(text, /datatype mismatch/i);
    assert.match(text, /1–30.*整数/);
    const audit = audits.slice(before).find((entry) => entry.tool === 'memory_search');
    assert.ok(audit, `expected audit row for ${JSON.stringify(tc)}`);
    assert.equal(audit.decision, 'deny');
    assert.ok(!String(audit.detail).includes(query), 'audit must not leak query text');
  }

  // 4. Direct MemoryService defense-in-depth: non-integer / non-finite limits never hit SQLite with floats.
  for (const scope of ['all', 'memory', 'conversations'] as const) {
    const text = await memoryService.searchMemory({
      bot: fakeBot as never,
      query,
      scope,
      limit: 1.5,
      via: 'tool',
    });
    const counts = countHits(text);
    assert.deepEqual(
      counts,
      {
        docs: scope === 'conversations' ? 0 : 1,
        chunks: scope === 'memory' ? 0 : 1,
        total: scope === 'all' ? 2 : 1,
      },
      `service float normalization mismatch for scope=${scope}`,
    );
  }
  const nanCounts = countHits(
    await memoryService.searchMemory({ bot: fakeBot as never, query, scope: 'all', limit: Number.NaN, via: 'tool' }),
  );
  assert.deepEqual(nanCounts, { docs: 8, chunks: 8, total: 16 });
  const infCounts = countHits(
    await memoryService.searchMemory({ bot: fakeBot as never, query, scope: 'all', limit: Number.POSITIVE_INFINITY, via: 'tool' }),
  );
  assert.deepEqual(infCounts, { docs: 8, chunks: 8, total: 16 });
});
