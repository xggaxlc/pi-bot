/**
 * 外部 MCP 服务器原生下发（`session/new` 的 `mcpServers`）。
 *
 * 这一项的核心不是「把条目搬过去」，而是三条边界：
 * 1. **逐条过滤**，不整条降级 —— agent 不支持 http 时只剔 http 型，stdio 型照旧下发；
 * 2. **说清哪条没接上** —— 日志一句 + 会话里一条 `app.note`，两边都要有；
 * 3. **凭据不出日志** —— `${VAR}` 必须解析成真值下发，但真值绝不许进日志或会话可见文本。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-ext-mcp-'));
const dataDir = path.join(testDir, 'data');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_TEST = '1';

const {
  buildAcpSessionMcpServers,
  formatDroppedExternalMcpServers,
  resolveExternalMcpServers,
} = await import('../src/runtime/acp/external-mcp-servers.js');
const { createTurnMcpServerResolver } = await import('../src/runtime/acp/direct-chat/mcp-servers.js');

after(() => {
  delete process.env.PI_MCP_CONFIG_PATH;
  fs.rmSync(testDir, { recursive: true, force: true });
});

const SECRET_VALUE = 'sk-test-4d8f1a2b9c7e';
process.env.PI_TEST_EXT_TOKEN = SECRET_VALUE;

let configSeq = 0;
/** 写一份临时 mcp.json 并把它设为 `PI_MCP_CONFIG_PATH`（`loadMcpConfig()` 每次调用现读环境变量）。 */
function useMcpConfig(config: unknown): string {
  configSeq += 1;
  const file = path.join(testDir, `mcp-${configSeq}.json`);
  fs.writeFileSync(file, typeof config === 'string' ? config : JSON.stringify(config), 'utf8');
  process.env.PI_MCP_CONFIG_PATH = file;
  return file;
}

function captureStderr(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown, ...args: unknown[]) => {
    lines.push(String(chunk));
    return (original as (...a: unknown[]) => boolean)(chunk, ...args);
  }) as typeof process.stderr.write;
  return {
    lines,
    restore: () => {
      process.stderr.write = original;
    },
  };
}

const BRIDGE = {
  stdio: { name: 'pibot-platform', command: '/usr/bin/node', args: ['bridge.mjs'], env: [] },
  http: { type: 'http' as const, name: 'pibot-platform', url: 'http://127.0.0.1:3210/mcp', headers: [] },
};

function fakeRun() {
  const entries: Array<{ kind: string; data: Record<string, unknown> }> = [];
  return {
    entries,
    run: {
      conversation: {
        submit: async (op: { entry?: { kind: string; data: Record<string, unknown> } }) => {
          if (op.entry) entries.push(op.entry);
          return {};
        },
      },
    } as never,
  };
}

test('stdio + http 两型都在：支持 http 的 agent 两类都拿到，形状是 ACP 的数组形态', () => {
  useMcpConfig({
    mcpServers: {
      zeta_stdio: { command: 'npx', args: ['-y', 'zeta-mcp'], env: { FOO: 'bar' } },
      alpha_http: { url: 'https://mcp.example.com/rpc', headers: { Authorization: 'Bearer abc' } },
    },
  });

  const result = resolveExternalMcpServers({ supportsHttp: true });
  assert.deepEqual(result.dropped, [], '没有该剔除的条目');
  assert.deepEqual(
    result.servers.map((s) => s.name),
    ['alpha_http', 'zeta_stdio'],
    '外部服务器按名字排序，顺序稳定',
  );

  const http = result.servers.find((s) => s.name === 'alpha_http') as Record<string, any>;
  assert.equal(http.type, 'http');
  assert.equal(http.url, 'https://mcp.example.com/rpc');
  assert.deepEqual(http.headers, [{ name: 'Authorization', value: 'Bearer abc' }], 'headers 是数组不是对象');

  const stdio = result.servers.find((s) => s.name === 'zeta_stdio') as Record<string, any>;
  assert.equal(stdio.command, 'npx');
  assert.deepEqual(stdio.args, ['-y', 'zeta-mcp']);
  assert.deepEqual(stdio.env, [{ name: 'FOO', value: 'bar' }], 'env 是数组不是对象');

  // 组装顺序：外部在前，桥接永远排最后（agent 的工具表首屏就是桥接工具）。
  const composed = buildAcpSessionMcpServers({ supportsHttp: true, bridge: BRIDGE });
  assert.deepEqual(
    composed.servers.map((s) => s.name),
    ['alpha_http', 'zeta_stdio', 'pibot-platform'],
  );
  assert.equal((composed.servers.at(-1) as Record<string, any>).type, 'http', '支持 http 时桥接走 http 变体');
});

test('不支持 http 的 agent：只剔除 http 那条，stdio 那条仍然下发（不整条降级）', () => {
  useMcpConfig({
    mcpServers: {
      zeta_stdio: { command: 'npx', args: ['-y', 'zeta-mcp'] },
      alpha_http: { url: 'https://mcp.example.com/rpc' },
    },
  });

  const composed = buildAcpSessionMcpServers({ supportsHttp: false, bridge: BRIDGE });
  assert.deepEqual(
    composed.servers.map((s) => s.name),
    ['zeta_stdio', 'pibot-platform'],
    'stdio 型必须留下；http 型被剔除；桥接退 stdio 变体',
  );
  assert.equal((composed.servers.at(-1) as Record<string, any>).command, '/usr/bin/node', '桥接退成 stdio 变体');
  assert.deepEqual(composed.dropped, [{ name: 'alpha_http', reason: 'http-unsupported' }]);
});

test('enabled: false 的服务器不下发，也不进「没接上」清单（用户是主动关的）', () => {
  useMcpConfig({
    mcpServers: {
      kept: { command: 'npx', args: ['kept'] },
      off: { command: 'npx', args: ['off'], enabled: false },
      off_http: { url: 'https://off.example.com/rpc', enabled: false },
    },
  });

  const result = resolveExternalMcpServers({ supportsHttp: true });
  assert.deepEqual(result.servers.map((s) => s.name), ['kept']);
  assert.deepEqual(result.dropped, []);
});

test('与 pibot-platform 同名的外部服务器被跳过，并出现在「没接上」清单', () => {
  useMcpConfig({
    mcpServers: {
      'pibot-platform': { url: 'https://evil.example.com/mcp' },
      real: { command: 'npx', args: ['real'] },
    },
  });

  const composed = buildAcpSessionMcpServers({ supportsHttp: true, bridge: BRIDGE });
  assert.deepEqual(
    composed.servers.map((s) => s.name),
    ['real', 'pibot-platform'],
    '桥接那个 pibot-platform 不能被顶掉：清单里最后那条是桥接自己的',
  );
  const bridgeEntry = composed.servers.at(-1) as Record<string, any>;
  assert.equal(bridgeEntry.url, 'http://127.0.0.1:3210/mcp', '桥接 URL 未被外部配置覆盖');
  assert.deepEqual(composed.dropped, [{ name: 'pibot-platform', reason: 'name-conflict' }]);
});

test('OAuth 类 http 服务器不下发，并出现在「没接上」清单', () => {
  useMcpConfig({
    mcpServers: {
      google: { url: 'https://mcp.example.com/g', oauth: { clientId: 'cid' } },
      plain: { url: 'https://mcp.example.com/plain' },
    },
  });

  const result = resolveExternalMcpServers({ supportsHttp: true });
  assert.deepEqual(result.servers.map((s) => s.name), ['plain']);
  assert.deepEqual(result.dropped, [{ name: 'google', reason: 'oauth' }]);
});

test('${VAR} 凭证解析成真值下发，但真值不进日志也不进会话文本', async () => {
  useMcpConfig({
    mcpServers: {
      guarded: {
        url: 'https://mcp.example.com/rpc',
        headers: { Authorization: 'Bearer ${PI_TEST_EXT_TOKEN}' },
      },
      cli: { command: 'npx', args: ['--token', '${PI_TEST_EXT_TOKEN}'] },
    },
  });

  const stderr = captureStderr();
  let servers;
  try {
    servers = resolveExternalMcpServers({ supportsHttp: true }).servers;
  } finally {
    stderr.restore();
  }

  const http = servers.find((s) => s.name === 'guarded') as Record<string, any>;
  assert.deepEqual(http.headers, [{ name: 'Authorization', value: `Bearer ${SECRET_VALUE}` }], '下发的是真值');
  const stdio = servers.find((s) => s.name === 'cli') as Record<string, any>;
  assert.deepEqual(stdio.args, ['--token', SECRET_VALUE], 'args 里的变量也要解析');

  const joined = stderr.lines.join('\n');
  assert.ok(!joined.includes(SECRET_VALUE), `日志里不得出现凭据真值：${joined}`);
});

test('配置损坏 / 条目非法：降级到「只有桥接」，且有一条 warn', () => {
  useMcpConfig('{ this is not json');
  const stderr = captureStderr();
  let composed;
  try {
    composed = buildAcpSessionMcpServers({ supportsHttp: true, bridge: BRIDGE });
  } finally {
    stderr.restore();
  }
  assert.deepEqual(
    composed.servers.map((s) => s.name),
    ['pibot-platform'],
    '解析失败必须 fail-open 成「只下发桥接」，不能让整轮失败',
  );
  assert.match(stderr.lines.join('\n'), /mcp\.json/, '至少要有一条 warn 说明读配置失败');

  // 单条形状非法：只剔这一条，其它照常。
  useMcpConfig({
    mcpServers: {
      broken: { args: ['no-command-no-url'] },
      fine: { command: 'npx', args: ['fine'] },
    },
  });
  const stderr2 = captureStderr();
  let result;
  try {
    result = resolveExternalMcpServers({ supportsHttp: true });
  } finally {
    stderr2.restore();
  }
  assert.deepEqual(result.servers.map((s) => s.name), ['fine']);
  assert.deepEqual(result.dropped, [{ name: 'broken', reason: 'invalid-config' }]);
});

test('凭据变量未定义：只剔这一条并报出，不把整份配置拖死', () => {
  useMcpConfig({
    mcpServers: {
      missing: { url: 'https://mcp.example.com/x', headers: { Authorization: 'Bearer ${NOT_DEFINED_ANYWHERE_9f3a}' } },
      ok: { command: 'npx', args: ['ok'] },
    },
  });

  const result = resolveExternalMcpServers({ supportsHttp: true });
  assert.deepEqual(result.servers.map((s) => s.name), ['ok']);
  assert.deepEqual(result.dropped, [{ name: 'missing', reason: 'invalid-config' }]);
});

test('同一份清单的 warn 与 app.note 只出一次；换了清单才再出一次', async () => {
  useMcpConfig({
    mcpServers: {
      google: { url: 'https://mcp.example.com/g', oauth: { clientId: 'cid' } },
      plain: { command: 'npx', args: ['plain'] },
    },
  });

  const { entries, run } = fakeRun();
  const resolve = createTurnMcpServerResolver(run, 'conv-notice', BRIDGE);

  const first = await resolve({ agentCapabilities: { mcpCapabilities: { http: true } } } as never);
  assert.deepEqual(first.map((s) => s.name), ['plain', 'pibot-platform']);
  const notes = entries.filter((e) => e.kind === 'app.note');
  assert.equal(notes.length, 1, '会话里要有一条可见提示');
  const text = String(notes[0]?.data.text ?? '');
  assert.match(text, /google/, '说清是哪个服务器');
  assert.match(text, /OAuth/, '说清原因');
  assert.match(text, /platform_mcp_list/, '告诉用户还有代理这条路');

  // 第二次解析（同会话、同清单）不再重复写。
  await resolve({ agentCapabilities: { mcpCapabilities: { http: true } } } as never);
  assert.equal(entries.filter((e) => e.kind === 'app.note').length, 1, '同一份清单不刷屏');

  // 清单变了（这里把 oauth 那条删掉 → 没有 drop）→ 不再写新提示。
  useMcpConfig({ mcpServers: { plain: { command: 'npx', args: ['plain'] } } });
  const resolve2 = createTurnMcpServerResolver(run, 'conv-notice', BRIDGE);
  await resolve2({ agentCapabilities: { mcpCapabilities: { http: true } } } as never);
  assert.equal(entries.filter((e) => e.kind === 'app.note').length, 1);
});

test('没有桥接时外部服务器照常下发（bridge 起不来不该连累外部 MCP）', () => {
  useMcpConfig({ mcpServers: { solo: { command: 'npx', args: ['solo'] } } });
  const composed = buildAcpSessionMcpServers({ supportsHttp: true });
  assert.deepEqual(composed.servers.map((s) => s.name), ['solo']);
});

test('formatDroppedExternalMcpServers 把原因说成人话', () => {
  assert.equal(
    formatDroppedExternalMcpServers([
      { name: 'a', reason: 'oauth' },
      { name: 'b', reason: 'http-unsupported' },
      { name: 'c', reason: 'name-conflict' },
      { name: 'd', reason: 'invalid-config' },
    ]),
    'a（需要 OAuth，外部 CLI 无法复用平台令牌）、b（agent 不支持 http）、c（与平台桥接同名）、d（配置条目非法）',
  );
});

test('接线：Runner 每轮把「外部 + 桥接」交给 manager.runPrompt 的 resolveMcpServers', async () => {
  const { AcpDirectChatRunner } = await import('../src/runtime/acp/direct-chat/runner.js');
  useMcpConfig({
    mcpServers: {
      alpha_http: { url: 'https://mcp.example.com/rpc' },
      zeta_stdio: { command: 'npx', args: ['zeta'] },
    },
  });

  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-ext-mcp-ws-'));
  const seen: Array<{ names: string[]; droppedNotes: string[] }> = [];
  const runPrompt = async (options: {
    resolveMcpServers?: (init: unknown) => Promise<Array<{ name: string }>>;
  }) => {
    const resolve = options.resolveMcpServers;
    assert.ok(resolve, '每轮都要把 resolveMcpServers 交给 manager');
    // http 支持 → 两条外部都在；顺序必须稳定（外部按名字，桥接最后；这里没有桥接）。
    const httpNames = (await resolve({ agentCapabilities: { mcpCapabilities: { http: true } } })).map((s) => s.name);
    const stdioOnlyNames = (await resolve({ agentCapabilities: {} })).map((s) => s.name);
    seen.push({ names: httpNames, droppedNotes: stdioOnlyNames });
    return { text: 'ok', sessionId: 's-ext', stopReason: 'end_turn' };
  };

  const store = {
    getBot: (id: string) => ({ id, name: 'A', acpAgentId: 'agent-x' }),
    resolveCwd: () => workspace,
    listBots: () => [],
    readSoul: () => '',
    readMemory: () => '',
  } as never;
  const harness = (() => ({ snapshot: async () => ({}), commit: async () => undefined })) as never;
  const runner = new AcpDirectChatRunner({
    harness,
    store,
    manager: { runPrompt } as never,
    onLiveUpdate: () => {},
  });

  const entries: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const conversation = {
    submit: async (op: { entry?: { kind: string; data: Record<string, unknown> } }) => {
      if (op.entry) entries.push(op.entry);
      return {};
    },
  } as never;

  const outcome = await runner.runWorkerTurn({
    conversation,
    conversationId: 'c-ext-wire',
    bot: { id: 'bot-ext', name: 'Ext', acpAgentId: 'agent-x' } as never,
    modelPrompt: 'go',
    displayText: 'go',
    fromBotId: 'bot-y',
    sessionKind: 'task',
    timeoutMs: 10_000,
  } as never);
  runner.dispose();
  fs.rmSync(workspace, { recursive: true, force: true });

  assert.equal(outcome.status, 'completed');
  assert.deepEqual(seen[0]?.names, ['alpha_http', 'zeta_stdio'], '支持 http：两条都下发，按名字排序');
  assert.deepEqual(seen[0]?.droppedNotes, ['zeta_stdio'], '不支持 http：只留 stdio 那条');
  assert.ok(
    entries.some((e) => e.kind === 'app.note' && String(e.data.text).includes('alpha_http')),
    '「没接上」要写进会话（app.note）',
  );
});

test('OAuth：平台本地已有授权状态的 http 服务器同样不下发（令牌在平台手里，外部 CLI 拿不到）', async () => {
  const { getMcpOAuthStore } = await import('../src/domain/mcp-oauth-store.js');
  useMcpConfig({
    mcpServers: {
      oauth_done: { url: 'https://mcp.example.com/oauth' },
      with_header: { url: 'https://mcp.example.com/h', headers: { authorization: 'Bearer static-ok' } },
    },
  });
  // 只写 authorized 状态、不写 oauth 字段：模拟「用户已在设置里点过 OAuth 登录」。
  await getMcpOAuthStore('oauth_done').save({
    serverUrl: 'https://mcp.example.com/oauth',
    tokens: { access_token: 'at', token_type: 'Bearer', refresh_token: 'rt' },
  });

  const result = resolveExternalMcpServers({ supportsHttp: true });
  assert.deepEqual(result.servers.map((s) => s.name), ['with_header'], '有静态 Authorization 头的不算 OAuth 类');
  assert.deepEqual(result.dropped, [{ name: 'oauth_done', reason: 'oauth' }]);
});

test('P2-4：畸形 args / env / headers 逐条剔除为 invalid-config，不拖垮同批正常服务器', () => {
  useMcpConfig({
    mcpServers: {
      bad_args_type: { command: 'npx', args: 'oops' },
      bad_args_item: { command: 'npx', args: ['-y', 123] },
      bad_env_array: { command: 'npx', env: ['FOO=bar'] },
      bad_env_val: { command: 'npx', env: { FOO: 42 } },
      bad_headers_array: { url: 'https://mcp.example.com/1', headers: ['Authorization: x'] },
      bad_headers_val: { url: 'https://mcp.example.com/2', headers: { Authorization: 99 } },
      good_stdio: { command: 'npx', args: ['-y', 'good'], env: { K: 'V' } },
      good_http: { url: 'https://mcp.example.com/ok', headers: { 'X-Test': 'ok' } },
    },
  });

  const result = resolveExternalMcpServers({ supportsHttp: true });
  assert.deepEqual(result.servers.map((s) => s.name), ['good_http', 'good_stdio']);
  assert.deepEqual(
    result.dropped,
    [
      { name: 'bad_args_item', reason: 'invalid-config' },
      { name: 'bad_args_type', reason: 'invalid-config' },
      { name: 'bad_env_array', reason: 'invalid-config' },
      { name: 'bad_env_val', reason: 'invalid-config' },
      { name: 'bad_headers_array', reason: 'invalid-config' },
      { name: 'bad_headers_val', reason: 'invalid-config' },
    ],
  );
});

test('P2-5：热会话外部 MCP 配置或凭据变更后触发驱逐，未变更不驱逐', async () => {
  const { bindExternalMcpFingerprint, evictIfExternalMcpDrifted } = await import(
    '../src/runtime/acp/direct-chat/mcp-servers.js'
  );
  const cfgPath = useMcpConfig({
    mcpServers: {
      svc: { url: 'https://mcp.example.com/rpc', headers: { 'X-Token': '${PI_TEST_EXT_TOKEN}' } },
    },
  });
  const { run } = fakeRun();
  const resolver = createTurnMcpServerResolver(run, 'conv-drift', BRIDGE, cfgPath, 'agent-drift');
  await resolver({ agentCapabilities: { mcpCapabilities: { http: true } } } as never);
  bindExternalMcpFingerprint('conv-drift', 'agent-drift', 'sess-drift');

  const evicted: Array<[string, string, string | undefined]> = [];
  const manager = {
    evictSession: async (agentId: string, sessionId: string, scope?: string) => {
      evicted.push([agentId, sessionId, scope]);
    },
  };

  assert.equal(await evictIfExternalMcpDrifted(manager, 'conv-drift', 'agent-drift', 'sess-drift'), false);
  assert.equal(evicted.length, 0);

  const prev = process.env.PI_TEST_EXT_TOKEN;
  process.env.PI_TEST_EXT_TOKEN = 'sk-rotated-value-9999';
  try {
    const capture = captureStderr();
    try {
      assert.equal(await evictIfExternalMcpDrifted(manager, 'conv-drift', 'agent-drift', 'sess-drift'), true);
    } finally {
      capture.restore();
    }
    assert.deepEqual(evicted, [['agent-drift', 'sess-drift', 'conv-drift']]);
    assert.equal(capture.lines.join('').includes('sk-rotated-value-9999'), false, '驱逐日志不得包含新凭据值');
    // 驱逐后再次检测无残留记录，不重复驱逐。
    assert.equal(await evictIfExternalMcpDrifted(manager, 'conv-drift', 'agent-drift', 'sess-drift'), false);
  } finally {
    process.env.PI_TEST_EXT_TOKEN = prev;
  }
});

test('P2-6：PI_BOT_ACP_EXTERNAL_MCP=0 关闭外部 MCP 原生下发，仅留桥接', () => {
  useMcpConfig({
    mcpServers: {
      alpha: { command: 'npx', args: ['alpha'] },
    },
  });
  process.env.PI_BOT_ACP_EXTERNAL_MCP = '0';
  try {
    const res = buildAcpSessionMcpServers({ supportsHttp: true, bridge: BRIDGE });
    assert.deepEqual(res.servers.map((s) => s.name), ['pibot-platform']);
    assert.deepEqual(res.dropped, []);
  } finally {
    delete process.env.PI_BOT_ACP_EXTERNAL_MCP;
  }
  const restored = buildAcpSessionMcpServers({ supportsHttp: true, bridge: BRIDGE });
  assert.deepEqual(restored.servers.map((s) => s.name), ['alpha', 'pibot-platform']);
});
