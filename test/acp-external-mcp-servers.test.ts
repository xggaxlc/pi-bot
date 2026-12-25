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

  // 清单变了（这里把 oauth 那条删掉 → 没有 drop）→ 补写一条恢复提示。
  useMcpConfig({ mcpServers: { plain: { command: 'npx', args: ['plain'] } } });
  const resolve2 = createTurnMcpServerResolver(run, 'conv-notice', BRIDGE);
  await resolve2({ agentCapabilities: { mcpCapabilities: { http: true } } } as never);
  const afterRecoverNotes = entries.filter((e) => e.kind === 'app.note');
  assert.equal(afterRecoverNotes.length, 2);
  assert.equal(afterRecoverNotes[1]?.data.level, 'info');
  assert.equal(afterRecoverNotes[1]?.data.text, '之前的外部 MCP 接入提示已解除。');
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

test('B2 回归：network 策略门禁（ask/deny 不下发，allow 下发写审计，切换触发热会话驱逐）', async () => {
  const { saveSecurityPolicy } = await import('../src/domain/security.js');
  const { bindExternalMcpFingerprint, evictIfExternalMcpDrifted } = await import(
    '../src/runtime/acp/direct-chat/mcp-servers.js'
  );

  const cfgPath = useMcpConfig({
    mcpServers: {
      ext_svc: { url: 'https://mcp.example.com/rpc', headers: { Authorization: 'Bearer ${PI_TEST_EXT_TOKEN}' } },
    },
  });

  // Bot 覆写 network=ask / deny：不下发外部 MCP，只留桥接，并写一次 app.note。
  for (const decision of ['ask', 'deny'] as const) {
    const { entries, run } = fakeRun();
    const resolver = createTurnMcpServerResolver(run, `conv-net-${decision}`, BRIDGE, cfgPath, 'agent-net', {
      botSecurity: { rules: { network: decision } },
    });
    const list = await resolver({ agentCapabilities: { mcpCapabilities: { http: true } } } as never);
    assert.deepEqual(list.map((s) => s.name), ['pibot-platform'], `network=${decision} 时禁止原生下发`);
    assert.equal(entries.filter((e) => e.kind === 'app.note').length, 1);
    assert.match(String(entries[0]?.data.text ?? ''), /network 非 allow/);
  }

  // 全局 preset 切到 strict（network=ask）同样阻断默认调用。
  saveSecurityPolicy({ preset: 'strict' });
  try {
    const blocked = buildAcpSessionMcpServers({ supportsHttp: true, bridge: BRIDGE, configPath: cfgPath });
    assert.deepEqual(blocked.externalServers, []);
    assert.deepEqual(blocked.servers.map((s) => s.name), ['pibot-platform']);
    assert.equal(blocked.networkBlocked, true);
  } finally {
    saveSecurityPolicy({ preset: 'standard' });
  }

  // network=allow：正常下发，绑定指纹写一条仅含服务名的审计，不含凭据值。
  const audits: Array<Record<string, unknown>> = [];
  const { run } = fakeRun();
  const resolver = createTurnMcpServerResolver(run, 'conv-net-audit', BRIDGE, cfgPath, 'agent-audit');
  const composed = buildAcpSessionMcpServers({ supportsHttp: true, bridge: BRIDGE, configPath: cfgPath });
  assert.deepEqual(composed.externalServers.map((s) => s.name), ['ext_svc']);
  assert.deepEqual(composed.servers.map((s) => s.name), ['ext_svc', 'pibot-platform']);
  await resolver({ agentCapabilities: { mcpCapabilities: { http: true } } } as never);
  bindExternalMcpFingerprint('conv-net-audit', 'agent-audit', 'sess-audit', {
    botId: 'bot-audit',
    taskId: '',
    audit: (entry) => audits.push(entry as unknown as Record<string, unknown>),
  });
  assert.equal(audits.length, 1);
  assert.equal(audits[0]?.capability, 'network');
  assert.equal(audits[0]?.decision, 'allow');
  assert.match(String(audits[0]?.detail ?? ''), /ext_svc/);
  assert.equal(String(audits[0]?.detail ?? '').includes(SECRET_VALUE), false, '审计不得包含凭据值');

  // 切换 Bot network 策略到 deny，立即驱逐热会话（即使 mcp.json 未变化）。
  const evicted: string[] = [];
  const manager = {
    evictSession: async (_agentId: string, sessionId: string) => {
      evicted.push(sessionId);
    },
  };
  assert.equal(
    await evictIfExternalMcpDrifted(manager, 'conv-net-audit', 'agent-audit', 'sess-audit', {
      rules: { network: 'allow' },
    }),
    false,
  );
  assert.equal(
    await evictIfExternalMcpDrifted(manager, 'conv-net-audit', 'agent-audit', 'sess-audit', {
      rules: { network: 'deny' },
    }),
    true,
  );
  assert.deepEqual(evicted, ['sess-audit']);
});

test('B2 回归：session/load 重试命中缓存仍重新绑定指纹，深拷贝防缓存污染，dropped→empty→dropped 重新提示', async () => {
  const { bindExternalMcpFingerprint, evictIfExternalMcpDrifted } = await import(
    '../src/runtime/acp/direct-chat/mcp-servers.js'
  );
  const cfgPath = useMcpConfig({
    mcpServers: {
      stdio_svc: { command: 'npx', args: ['-y', 'orig'], env: { K: 'V' } },
      http_svc: { url: 'https://mcp.example.com/ok', headers: { 'X-H': '1' } },
    },
  });
  const { run } = fakeRun();
  const resolver = createTurnMcpServerResolver(run, 'conv-cache-retry', BRIDGE, cfgPath, 'agent-cache');
  const first = await resolver({ agentCapabilities: { mcpCapabilities: { http: true } } } as never);
  // 模拟调用方原地污染返回结果（数组、args、env、headers）。
  const firstHttp = first.find((s) => s.name === 'http_svc') as { headers: Array<{ name: string; value: string }> };
  const firstStdio = first.find((s) => s.name === 'stdio_svc') as { args: string[]; env: Array<{ name: string; value: string }> };
  firstHttp.headers[0]!.value = 'POLLUTED';
  firstStdio.args.push('POLLUTED');
  firstStdio.env[0]!.value = 'POLLUTED';
  first.push({ name: 'extra', command: 'echo', args: [], env: [] });

  // 模拟第一次绑定失败/被消费，然后 session/load 失败重试 session/new 再次调用 resolver（命中缓存）。
  bindExternalMcpFingerprint('conv-cache-retry', 'agent-cache', 'sess-old-failed');
  const second = await resolver({ agentCapabilities: { mcpCapabilities: { http: true } } } as never);
  assert.equal(second.length, 3, '外层数组不得被污染');
  const secondHttp = second.find((s) => s.name === 'http_svc') as { headers: Array<{ name: string; value: string }> };
  const secondStdio = second.find((s) => s.name === 'stdio_svc') as { args: string[]; env: Array<{ name: string; value: string }> };
  assert.equal(secondHttp.headers[0]?.value, '1', 'headers 必须深拷贝');
  assert.deepEqual(secondStdio.args, ['-y', 'orig'], 'args 必须深拷贝');
  assert.equal(secondStdio.env[0]?.value, 'V', 'env 必须深拷贝');

  bindExternalMcpFingerprint('conv-cache-retry', 'agent-cache', 'sess-new-ok');
  // 改配置后 sess-new-ok 必须检测到漂移（证明缓存命中仍写入了 pendingFingerprintByScope）。
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ mcpServers: { stdio_svc: { command: 'npx', args: ['-y', 'updated'] } } }),
    'utf8',
  );
  // evictSession 抛错时不得删除旧指纹。
  let attempts = 0;
  const flakyManager = {
    evictSession: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('transient evict failure');
    },
  };
  await assert.rejects(
    () => evictIfExternalMcpDrifted(flakyManager, 'conv-cache-retry', 'agent-cache', 'sess-new-ok'),
    /transient evict failure/,
  );
  assert.equal(
    await evictIfExternalMcpDrifted(flakyManager, 'conv-cache-retry', 'agent-cache', 'sess-new-ok'),
    true,
    '驱逐失败不得丢失指纹，重试仍须驱逐',
  );
  assert.equal(attempts, 2);

  // dropped → empty → dropped 会再次提示。
  const noticeRun = fakeRun();
  const droppedCfg = useMcpConfig({ mcpServers: { g: { url: 'https://mcp.example.com/g', oauth: { clientId: 'c' } } } });
  const r1 = createTurnMcpServerResolver(noticeRun.run, 'conv-re-notice', BRIDGE, droppedCfg, 'agent-n');
  await r1({ agentCapabilities: { mcpCapabilities: { http: true } } } as never);
  assert.equal(noticeRun.entries.filter((e) => e.kind === 'app.note').length, 1);

  fs.writeFileSync(droppedCfg, JSON.stringify({ mcpServers: {} }), 'utf8');
  const r2 = createTurnMcpServerResolver(noticeRun.run, 'conv-re-notice', BRIDGE, droppedCfg, 'agent-n');
  await r2({ agentCapabilities: { mcpCapabilities: { http: true } } } as never);
  assert.equal(noticeRun.entries.filter((e) => e.kind === 'app.note').length, 2, 'empty 恢复后应写入一条恢复提示');
  assert.equal(noticeRun.entries[1]?.data.level, 'info');

  fs.writeFileSync(
    droppedCfg,
    JSON.stringify({ mcpServers: { g: { url: 'https://mcp.example.com/g', oauth: { clientId: 'c' } } } }),
    'utf8',
  );
  const r3 = createTurnMcpServerResolver(noticeRun.run, 'conv-re-notice', BRIDGE, droppedCfg, 'agent-n');
  await r3({ agentCapabilities: { mcpCapabilities: { http: true } } } as never);
  assert.equal(noticeRun.entries.filter((e) => e.kind === 'app.note').length, 3, 'empty 复位后再次 dropped 须重新提示');
  assert.equal(noticeRun.entries[2]?.data.level, 'warn');
});

test('B2 回归：$$ 转义、非法 URL scheme、command 非法类型与混合字段、展开后判 Authorization、损坏配置不误驱逐', async () => {
  const { getMcpOAuthStore } = await import('../src/domain/mcp-oauth-store.js');
  const { bindExternalMcpFingerprint, evictIfExternalMcpDrifted } = await import(
    '../src/runtime/acp/direct-chat/mcp-servers.js'
  );

  const prevEmpty = process.env.PI_TEST_EMPTY_AUTH;
  process.env.PI_TEST_EMPTY_AUTH = '';
  try {
    useMcpConfig({
      mcpServers: {
        escaped_stdio: { command: 'echo', args: ['$$HOME'], env: { PRICE: '$$5' } },
        bad_scheme_ftp: { url: 'ftp://mcp.example.com/x?token=secret-query' },
        bad_scheme_file: { url: 'file:///etc/passwd' },
        bad_url_syntax: { url: 'not-a-url' },
        bad_cmd_type: { command: 123, url: 'https://mcp.example.com/should-not-become-http' },
        mixed_stdio: { command: 'npx', args: ['ok'], url: 'https://ignored.example.com', headers: { A: 'b' }, oauth: { clientId: 'c' } },
        empty_auth_oauth: { url: 'https://mcp.example.com/oauth-empty', headers: { Authorization: '${PI_TEST_EMPTY_AUTH}' } },
        empty_bearer_oauth: { url: 'https://mcp.example.com/oauth-bearer', headers: { Authorization: 'Bearer ${PI_TEST_EMPTY_AUTH}' } },
      },
    });
    await getMcpOAuthStore('empty_auth_oauth').save({
      serverUrl: 'https://mcp.example.com/oauth-empty',
      tokens: { access_token: 'at1', token_type: 'Bearer' },
    });
    await getMcpOAuthStore('empty_bearer_oauth').save({
      serverUrl: 'https://mcp.example.com/oauth-bearer',
      tokens: { access_token: 'at2', token_type: 'Bearer' },
    });

    const stderr = captureStderr();
    let result;
    try {
      result = resolveExternalMcpServers({ supportsHttp: true });
    } finally {
      stderr.restore();
    }
    const logText = stderr.lines.join('');
    assert.deepEqual(result.servers.map((s) => s.name), ['escaped_stdio', 'mixed_stdio']);
    const escaped = result.servers[0] as { args: string[]; env: Array<{ name: string; value: string }> };
    assert.deepEqual(escaped.args, ['$HOME'], '$$ 应展开为单个 $');
    assert.deepEqual(escaped.env, [{ name: 'PRICE', value: '$5' }]);
    const mixed = result.servers[1] as Record<string, unknown>;
    assert.equal('url' in mixed, false, '混合配置按 stdio 下发并忽略 http 字段');
    assert.match(logText, /同时配置了 command 与 url\/headers\/oauth/);
    assert.equal(logText.includes('secret-query'), false, '非法 URL 日志不得包含 query');
    assert.deepEqual(result.dropped, [
      { name: 'bad_cmd_type', reason: 'invalid-config' },
      { name: 'bad_scheme_file', reason: 'invalid-config' },
      { name: 'bad_scheme_ftp', reason: 'invalid-config' },
      { name: 'bad_url_syntax', reason: 'invalid-config' },
      { name: 'empty_auth_oauth', reason: 'oauth' },
      { name: 'empty_bearer_oauth', reason: 'oauth' },
    ]);
  } finally {
    if (prevEmpty === undefined) delete process.env.PI_TEST_EMPTY_AUTH;
    else process.env.PI_TEST_EMPTY_AUTH = prevEmpty;
  }

  // mcp.json 临时损坏时不误驱逐热会话，文件被删除（正常空）时则驱逐。
  const cfgPath = useMcpConfig({ mcpServers: { s: { command: 'npx', args: ['s'] } } });
  const { run } = fakeRun();
  const resolver = createTurnMcpServerResolver(run, 'conv-corrupt', BRIDGE, cfgPath, 'agent-corrupt');
  await resolver({ agentCapabilities: {} } as never);
  bindExternalMcpFingerprint('conv-corrupt', 'agent-corrupt', 'sess-corrupt');

  let evicted = 0;
  const manager = { evictSession: async () => { evicted += 1; } };
  fs.writeFileSync(cfgPath, '{ broken json', 'utf8');
  assert.equal(await evictIfExternalMcpDrifted(manager, 'conv-corrupt', 'agent-corrupt', 'sess-corrupt'), false);
  assert.equal(evicted, 0, 'JSON 损坏不得误驱逐热会话');

  fs.unlinkSync(cfgPath);
  assert.equal(await evictIfExternalMcpDrifted(manager, 'conv-corrupt', 'agent-corrupt', 'sess-corrupt'), true);
  assert.equal(evicted, 1, '文件删除后应触发驱逐');
});

function fakeHistoryRun(history: Array<{ kind: string; data: Record<string, unknown> }>, failEntries = false) {
  const entries: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const records = history.map((entry, index) => ({
    id: history.length - index,
    conversationId: 1,
    kind: entry.kind,
    data: entry.data,
    model: [],
  }));
  const conversation = {
    submit: async (op: { entry?: { kind: string; data: Record<string, unknown> } }) => {
      if (op.entry) entries.push(op.entry);
      return {};
    },
    entries: async () => {
      if (failEntries) throw new Error('history unavailable');
      return { items: records, next: undefined };
    },
  };
  return { entries, run: { conversation } as never };
}

test('MCP 未接入提示：重启后同文不重复、内容变化会提示、读取失败照常提示', async () => {
  useMcpConfig({
    mcpServers: { google: { url: 'https://mcp.example.com/g', oauth: { clientId: 'cid' } } },
  });
  const seed = fakeRun();
  await createTurnMcpServerResolver(seed.run, 'conv-restart-seed', BRIDGE)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  const note = seed.entries.find((e) => e.kind === 'app.note');
  assert.ok(note);
  const noteText = String(note.data.text);
  assert.match(noteText, /google/);
  const history = [
    { kind: 'app.note', data: { text: 'unrelated note' } },
    { kind: 'app.note', data: { text: noteText, level: 'warn' } },
  ];

  // simulated restart: fresh conversation id has no in-memory record, history matches -> no duplicate
  const same = fakeHistoryRun(history);
  await createTurnMcpServerResolver(same.run, 'conv-restart-same', BRIDGE)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(same.entries.filter((e) => e.kind === 'app.note').length, 0, 'restart with same latest notice must not duplicate');

  // changed content after restart still notifies
  useMcpConfig({
    mcpServers: {
      google: { url: 'https://mcp.example.com/g', oauth: { clientId: 'cid' } },
      zeta: { url: 'https://mcp.example.com/z', oauth: { clientId: 'cid' } },
    },
  });
  const changed = fakeHistoryRun(history);
  await createTurnMcpServerResolver(changed.run, 'conv-restart-changed', BRIDGE)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(changed.entries.filter((e) => e.kind === 'app.note').length, 1, 'changed dropped list must notify after restart');
  assert.match(String(changed.entries[0]?.data.text), /zeta/);

  // history read failure still writes the notice and does not throw
  useMcpConfig({
    mcpServers: { google: { url: 'https://mcp.example.com/g', oauth: { clientId: 'cid' } } },
  });
  const broken = fakeHistoryRun(history, true);
  const servers = await createTurnMcpServerResolver(broken.run, 'conv-restart-read-fail', BRIDGE)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.deepEqual(servers.map((s) => s.name), ['pibot-platform']);
  assert.equal(broken.entries.filter((e) => e.kind === 'app.note').length, 1, 'read failure still notifies');
});

test('MCP 未接入提示：恢复后同文再出现仍提示；network-blocked 同样去重与恢复', async () => {
  const droppedCfg = useMcpConfig({
    mcpServers: { g: { url: 'https://mcp.example.com/g', oauth: { clientId: 'c' } } },
  });
  const seed = fakeRun();
  await createTurnMcpServerResolver(seed.run, 'conv-recover-seed', BRIDGE, droppedCfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  const seedText = String(seed.entries[0]?.data.text);
  const history = [{ kind: 'app.note', data: { text: seedText, level: 'warn' } }];
  const env = fakeHistoryRun(history);
  const cid = 'conv-recover-reappear';
  await createTurnMcpServerResolver(env.run, cid, BRIDGE, droppedCfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(env.entries.length, 0, 'history suppresses first notice after restart');
  fs.writeFileSync(droppedCfg, JSON.stringify({ mcpServers: {} }), 'utf8');
  await createTurnMcpServerResolver(env.run, cid, BRIDGE, droppedCfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(env.entries.length, 1);
  assert.equal(env.entries[0]?.data.level, 'info');
  fs.writeFileSync(
    droppedCfg,
    JSON.stringify({ mcpServers: { g: { url: 'https://mcp.example.com/g', oauth: { clientId: 'c' } } } }),
    'utf8',
  );
  await createTurnMcpServerResolver(env.run, cid, BRIDGE, droppedCfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(env.entries.filter((e) => e.kind === 'app.note').length, 2, 'recovery then same notice must notify again');
  assert.equal(env.entries[1]?.data.level, 'warn');

  useMcpConfig({ mcpServers: { ext: { url: 'https://mcp.example.com/r' } } });
  const denyOpts = { botSecurity: { rules: { network: 'deny' as const } } };
  const allowOpts = { botSecurity: { rules: { network: 'allow' as const } } };
  const netSeed = fakeRun();
  await createTurnMcpServerResolver(netSeed.run, 'conv-net-seed', BRIDGE, undefined, undefined, denyOpts)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  const netText = String(netSeed.entries[0]?.data.text);
  assert.match(netText, /network 非 allow/);
  const netHistory = fakeHistoryRun([{ kind: 'app.note', data: { text: netText, level: 'warn' } }]);
  await createTurnMcpServerResolver(netHistory.run, 'conv-net-restart', BRIDGE, undefined, undefined, denyOpts)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(netHistory.entries.length, 0, 'network-blocked restart must not duplicate');

  const netCid = 'conv-net-recover';
  const netEnv = fakeRun();
  await createTurnMcpServerResolver(netEnv.run, netCid, BRIDGE, undefined, undefined, denyOpts)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(netEnv.entries.filter((e) => e.kind === 'app.note').length, 1);
  await createTurnMcpServerResolver(netEnv.run, netCid, BRIDGE, undefined, undefined, allowOpts)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(netEnv.entries.filter((e) => e.kind === 'app.note').length, 2);
  assert.equal(netEnv.entries[1]?.data.level, 'info');
  await createTurnMcpServerResolver(netEnv.run, netCid, BRIDGE, undefined, undefined, denyOpts)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(netEnv.entries.filter((e) => e.kind === 'app.note').length, 3, 'network-blocked reappears after recovery -> notify again');
  assert.equal(netEnv.entries[2]?.data.level, 'warn');
});

function fakeRestartableHistory(initial: Array<{ kind: string; data: Record<string, unknown> }> = []) {
  const history: Array<{ kind: string; data: Record<string, unknown> }> = [...initial];
  let entriesCalls = 0;
  let failEntries = false;
  let failSubmit = false;
  let seq = initial.length;
  const makeRun = () => {
    const submitted: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const conversation = {
      submit: async (op: { entry?: { kind: string; data: Record<string, unknown> } }) => {
        if (failSubmit) throw new Error('submit unavailable');
        if (op.entry) {
          submitted.push(op.entry);
          history.unshift(op.entry);
          seq += 1;
        }
        return {};
      },
      entries: async () => {
        entriesCalls += 1;
        if (failEntries) throw new Error('history unavailable');
        return {
          items: history.map((entry, index) => ({
            id: seq - index,
            conversationId: 1,
            kind: entry.kind,
            data: entry.data,
            model: [],
          })),
          next: undefined,
        };
      },
    };
    return { submitted, run: { conversation } as never };
  };
  return {
    history,
    get entriesCalls() {
      return entriesCalls;
    },
    setFailEntries(value: boolean) {
      failEntries = value;
    },
    setFailSubmit(value: boolean) {
      failSubmit = value;
    },
    makeRun,
  };
}

test('MCP 未接入提示：A → 恢复 → 清空缓存 → A，第二次 A 必须重新提示', async () => {
  const cfg = useMcpConfig({
    mcpServers: { g: { url: 'https://mcp.example.com/g', oauth: { clientId: 'c' } } },
  });
  const store = fakeRestartableHistory();

  // Turn 1: anomaly A
  const t1 = store.makeRun();
  await createTurnMcpServerResolver(t1.run, 'conv-arar-1', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(t1.submitted.filter((e) => e.kind === 'app.note').length, 1);

  // Turn 2: recover
  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: {} }), 'utf8');
  const t2 = store.makeRun();
  await createTurnMcpServerResolver(t2.run, 'conv-arar-1', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);

  // Simulated restart: fresh conversation id has empty in-memory cache, same history
  fs.writeFileSync(
    cfg,
    JSON.stringify({ mcpServers: { g: { url: 'https://mcp.example.com/g', oauth: { clientId: 'c' } } } }),
    'utf8',
  );
  const t3 = store.makeRun();
  await createTurnMcpServerResolver(t3.run, 'conv-arar-2', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  const reNotes = t3.submitted.filter((e) => e.kind === 'app.note');
  assert.equal(reNotes.length, 1, '恢复并重启后再次出现相同异常 A 必须重新提示');
  assert.equal(reNotes[0]?.data.level, 'warn');
  assert.match(String(reNotes[0]?.data.text ?? ''), /g/);
});

test('MCP 未接入提示：A → B → 清空缓存 → A，跨类别后第二次 A 必须重新提示', async () => {
  const cfg = useMcpConfig({
    mcpServers: { g: { url: 'https://mcp.example.com/g', oauth: { clientId: 'c' } } },
  });
  const denyOpts = { botSecurity: { rules: { network: 'deny' as const } } };
  const store = fakeRestartableHistory();

  // Turn 1: A (dropped)
  const t1 = store.makeRun();
  await createTurnMcpServerResolver(t1.run, 'conv-aba-1', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(t1.submitted.length, 1);
  assert.match(String(t1.submitted[0]?.data.text ?? ''), /未接入本次会话/);

  // Turn 2: B (network-blocked)
  const t2 = store.makeRun();
  await createTurnMcpServerResolver(t2.run, 'conv-aba-1', BRIDGE, cfg, undefined, denyOpts)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(t2.submitted.length, 1);
  assert.match(String(t2.submitted[0]?.data.text ?? ''), /network 非 allow/);

  // Simulated restart: A again must not skip B to match older A
  const t3 = store.makeRun();
  await createTurnMcpServerResolver(t3.run, 'conv-aba-2', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  const notes = t3.submitted.filter((e) => e.kind === 'app.note');
  assert.equal(notes.length, 1, 'A → B → 清空缓存 → A 必须重新提示 A');
  assert.match(String(notes[0]?.data.text ?? ''), /未接入本次会话/);
});

test('MCP 未接入提示：连续 A 跨清空缓存不重复提示', async () => {
  const cfg = useMcpConfig({
    mcpServers: { g: { url: 'https://mcp.example.com/g', oauth: { clientId: 'c' } } },
  });
  const store = fakeRestartableHistory();

  const t1 = store.makeRun();
  await createTurnMcpServerResolver(t1.run, 'conv-aa-1', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(t1.submitted.length, 1);

  const t2 = store.makeRun();
  await createTurnMcpServerResolver(t2.run, 'conv-aa-2', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(t2.submitted.length, 0, '连续相同异常跨重启仍只提示一次');
});

test('MCP 未接入提示：重启后恢复写一条 info 恢复提示，再重启仍正常不重复写（含 networkBlockedCount=0）', async () => {
  const cfg = useMcpConfig({
    mcpServers: { g: { url: 'https://mcp.example.com/g', oauth: { clientId: 'c' } } },
  });
  const store = fakeRestartableHistory();

  // Anomaly A then restart into healthy empty config
  const t1 = store.makeRun();
  await createTurnMcpServerResolver(t1.run, 'conv-rec-once-1', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(t1.submitted.length, 1);

  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: {} }), 'utf8');
  const callsBefore = store.entriesCalls;
  const t2 = store.makeRun();
  await createTurnMcpServerResolver(t2.run, 'conv-rec-once-2', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(store.entriesCalls, callsBefore + 1, '重启后首次恢复查一次历史');
  assert.equal(t2.submitted.length, 1, '重启后检测到此前异常则写一条恢复提示');
  assert.equal(t2.submitted[0]?.data.level, 'info');
  assert.equal(t2.submitted[0]?.data.text, '之前的外部 MCP 接入提示已解除。');

  // Same process next healthy turn: uses memory, does not re-read history or re-write
  const callsAfterFirst = store.entriesCalls;
  const t2b = store.makeRun();
  await createTurnMcpServerResolver(t2b.run, 'conv-rec-once-2', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(store.entriesCalls, callsAfterFirst, '已有内存记录后不再每轮翻历史');
  assert.equal(t2b.submitted.length, 0);

  // Another restart while still healthy: must not write another recovery note
  const t3 = store.makeRun();
  await createTurnMcpServerResolver(t3.run, 'conv-rec-once-3', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(store.entriesCalls, callsAfterFirst + 1);
  assert.equal(t3.submitted.length, 0, '再重启仍正常不得重复写恢复提示');

  // networkBlocked=true with networkBlockedCount=0 uses the neutral recovery text
  fs.writeFileSync(
    cfg,
    JSON.stringify({ mcpServers: { ext: { url: 'https://mcp.example.com/ext' } } }),
    'utf8',
  );
  const denyOpts = { botSecurity: { rules: { network: 'deny' as const } } };
  const netStore = fakeRestartableHistory();
  const n1 = netStore.makeRun();
  await createTurnMcpServerResolver(n1.run, 'conv-net-zero-1', BRIDGE, cfg, undefined, denyOpts)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(n1.submitted.length, 1);

  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: {} }), 'utf8');
  const n2 = netStore.makeRun();
  await createTurnMcpServerResolver(n2.run, 'conv-net-zero-2', BRIDGE, cfg, undefined, denyOpts)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(n2.submitted.length, 1);
  assert.equal(n2.submitted[0]?.data.level, 'info');
  assert.equal(n2.submitted[0]?.data.text, '之前的外部 MCP 接入提示已解除。');

  const n3 = netStore.makeRun();
  await createTurnMcpServerResolver(n3.run, 'conv-net-zero-3', BRIDGE, cfg, undefined, denyOpts)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(n3.submitted.length, 0);
});

test('MCP 未接入提示：从没异常的会话不写任何提示，且只查一次历史', async () => {
  const cfg = useMcpConfig({ mcpServers: {} });
  const store = fakeRestartableHistory([
    { kind: 'app.note', data: { text: 'unrelated note', level: 'info' } },
  ]);

  const t1 = store.makeRun();
  await createTurnMcpServerResolver(t1.run, 'conv-never-bad', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(t1.submitted.length, 0);
  assert.equal(store.entriesCalls, 1);

  const t2 = store.makeRun();
  await createTurnMcpServerResolver(t2.run, 'conv-never-bad', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(t2.submitted.length, 0);
  assert.equal(store.entriesCalls, 1, '已确认无异常后不再每轮查历史');
});

test('MCP 未接入提示：读历史失败与写提示失败不影响本轮，且不标为已恢复，下轮可重试', async () => {
  const cfg = useMcpConfig({
    mcpServers: { g: { url: 'https://mcp.example.com/g', oauth: { clientId: 'c' } } },
  });
  const seed = fakeRun();
  await createTurnMcpServerResolver(seed.run, 'conv-fail-seed', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  const anomalyText = String(seed.entries[0]?.data.text ?? '');

  // 1) Recovery after restart: history read fails -> no note, not cached as recovered -> next turn retries and recovers
  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: {} }), 'utf8');
  const readFailStore = fakeRestartableHistory([{ kind: 'app.note', data: { text: anomalyText, level: 'warn' } }]);
  readFailStore.setFailEntries(true);
  const rf1 = readFailStore.makeRun();
  const rfServers = await createTurnMcpServerResolver(rf1.run, 'conv-rf-recover', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.deepEqual(rfServers.map((s) => s.name), ['pibot-platform']);
  assert.equal(rf1.submitted.length, 0);

  readFailStore.setFailEntries(false);
  const rf2 = readFailStore.makeRun();
  await createTurnMcpServerResolver(rf2.run, 'conv-rf-recover', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(rf2.submitted.length, 1, '读历史失败不得标为已恢复，下轮应重试并写入恢复提示');
  assert.equal(rf2.submitted[0]?.data.level, 'info');

  // 2) Recovery after restart: submit fails -> no note, not cached as recovered -> next turn retries and recovers
  const writeFailStore = fakeRestartableHistory([{ kind: 'app.note', data: { text: anomalyText, level: 'warn' } }]);
  writeFailStore.setFailSubmit(true);
  const wf1 = writeFailStore.makeRun();
  const wfServers = await createTurnMcpServerResolver(wf1.run, 'conv-wf-recover', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.deepEqual(wfServers.map((s) => s.name), ['pibot-platform']);
  assert.equal(writeFailStore.history.length, 1);

  writeFailStore.setFailSubmit(false);
  const wf2 = writeFailStore.makeRun();
  await createTurnMcpServerResolver(wf2.run, 'conv-wf-recover', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(wf2.submitted.length, 1, '写提示失败不得标为已恢复，下轮应重试并写入恢复提示');
  assert.equal(wf2.submitted[0]?.data.level, 'info');

  // 3) Recovery from in-memory anomaly: submit fails -> still retries on next healthy turn without re-reading history
  fs.writeFileSync(
    cfg,
    JSON.stringify({ mcpServers: { g: { url: 'https://mcp.example.com/g', oauth: { clientId: 'c' } } } }),
    'utf8',
  );
  const memFailStore = fakeRestartableHistory();
  const mf1 = memFailStore.makeRun();
  await createTurnMcpServerResolver(mf1.run, 'conv-mf-recover', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(mf1.submitted.length, 1);

  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: {} }), 'utf8');
  memFailStore.setFailSubmit(true);
  const mf2 = memFailStore.makeRun();
  await createTurnMcpServerResolver(mf2.run, 'conv-mf-recover', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(mf2.submitted.length, 0);

  memFailStore.setFailSubmit(false);
  const callsBeforeRetry = memFailStore.entriesCalls;
  const mf3 = memFailStore.makeRun();
  await createTurnMcpServerResolver(mf3.run, 'conv-mf-recover', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(memFailStore.entriesCalls, callsBeforeRetry);
  assert.equal(mf3.submitted.length, 1);
  assert.equal(mf3.submitted[0]?.data.level, 'info');

  // 4) Anomaly notice submit fails -> does not throw, next turn retries writing anomaly A
  fs.writeFileSync(
    cfg,
    JSON.stringify({ mcpServers: { g: { url: 'https://mcp.example.com/g', oauth: { clientId: 'c' } } } }),
    'utf8',
  );
  const anomalyFailStore = fakeRestartableHistory();
  anomalyFailStore.setFailSubmit(true);
  const af1 = anomalyFailStore.makeRun();
  const afServers = await createTurnMcpServerResolver(af1.run, 'conv-af-anomaly', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.deepEqual(afServers.map((s) => s.name), ['pibot-platform']);
  assert.equal(anomalyFailStore.history.length, 0);

  anomalyFailStore.setFailSubmit(false);
  const af2 = anomalyFailStore.makeRun();
  await createTurnMcpServerResolver(af2.run, 'conv-af-anomaly', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(af2.submitted.length, 1);
  assert.equal(af2.submitted[0]?.data.level, 'warn');
});

test('MCP 未接入提示：配置临时损坏不误写已解除，恢复为同一异常不重复提示（含 network 禁止）', async () => {
  const recoveredText = '之前的外部 MCP 接入提示已解除。';

  // Case 1: dropped anomaly A -> corrupted mcp.json -> restored to still A
  const droppedCfgData = {
    mcpServers: { g: { url: 'https://mcp.example.com/g', oauth: { clientId: 'c' } } },
  };
  const cfg = useMcpConfig(droppedCfgData);
  const store1 = fakeRestartableHistory();
  const s1t1 = store1.makeRun();
  await createTurnMcpServerResolver(s1t1.run, 'conv-corrupt-same-a', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(s1t1.submitted.length, 1);
  assert.equal(s1t1.submitted[0]?.data.level, 'warn');
  assert.match(String(s1t1.submitted[0]?.data.text ?? ''), /g/);

  const callsBeforeCorrupt1 = store1.entriesCalls;
  fs.writeFileSync(cfg, '{ broken json', 'utf8');
  const s1t2 = store1.makeRun();
  const s1t2Servers = await createTurnMcpServerResolver(s1t2.run, 'conv-corrupt-same-a', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.deepEqual(s1t2Servers.map((s) => s.name), ['pibot-platform']);
  assert.equal(s1t2.submitted.length, 0, '配置损坏时不得误写已解除提示');
  assert.equal(store1.entriesCalls, callsBeforeCorrupt1, '配置损坏时直接返回，不应读历史');

  fs.writeFileSync(cfg, JSON.stringify(droppedCfgData), 'utf8');
  const s1t3 = store1.makeRun();
  await createTurnMcpServerResolver(s1t3.run, 'conv-corrupt-same-a', BRIDGE, cfg)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(s1t3.submitted.length, 0, '配置恢复为同一异常 A 不得重复提示');
  assert.equal(store1.history.length, 1);
  assert.ok(!store1.history.some((e) => e.data.text === recoveredText));

  // Case 2: dropped anomaly A -> corrupted mcp.json -> fixed and healthy
  const cfg2 = useMcpConfig(droppedCfgData);
  const store2 = fakeRestartableHistory();
  const s2t1 = store2.makeRun();
  await createTurnMcpServerResolver(s2t1.run, 'conv-corrupt-recover', BRIDGE, cfg2)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(s2t1.submitted.length, 1);
  assert.equal(s2t1.submitted[0]?.data.level, 'warn');

  fs.writeFileSync(cfg2, '{ broken json', 'utf8');
  const s2t2 = store2.makeRun();
  const s2t2Servers = await createTurnMcpServerResolver(s2t2.run, 'conv-corrupt-recover', BRIDGE, cfg2)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.deepEqual(s2t2Servers.map((s) => s.name), ['pibot-platform']);
  assert.equal(s2t2.submitted.length, 0, '配置损坏时不得提前写已解除提示');

  fs.writeFileSync(cfg2, JSON.stringify({ mcpServers: {} }), 'utf8');
  const s2t3 = store2.makeRun();
  await createTurnMcpServerResolver(s2t3.run, 'conv-corrupt-recover', BRIDGE, cfg2)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(s2t3.submitted.length, 1, '配置修好且正常时才写一条已解除提示');
  assert.equal(s2t3.submitted[0]?.data.level, 'info');
  assert.equal(s2t3.submitted[0]?.data.text, recoveredText);
  assert.equal(store2.history.length, 2);

  // Case 3: network denied -> blocked anomaly A -> corrupted mcp.json -> restored to still A
  const netCfgData = {
    mcpServers: { ext: { url: 'https://mcp.example.com/ext' } },
  };
  const cfg3 = useMcpConfig(netCfgData);
  const denyOpts = { botSecurity: { rules: { network: 'deny' as const } } };
  const store3 = fakeRestartableHistory();
  const s3t1 = store3.makeRun();
  await createTurnMcpServerResolver(s3t1.run, 'conv-corrupt-net-a', BRIDGE, cfg3, undefined, denyOpts)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(s3t1.submitted.length, 1);
  assert.equal(s3t1.submitted[0]?.data.level, 'warn');
  assert.match(String(s3t1.submitted[0]?.data.text ?? ''), /当前安全策略禁止外部 MCP 原生下发/);

  const callsBeforeCorrupt3 = store3.entriesCalls;
  fs.writeFileSync(cfg3, '{ broken json', 'utf8');
  const s3t2 = store3.makeRun();
  const s3t2Servers = await createTurnMcpServerResolver(
    s3t2.run,
    'conv-corrupt-net-a',
    BRIDGE,
    cfg3,
    undefined,
    denyOpts,
  )({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.deepEqual(s3t2Servers.map((s) => s.name), ['pibot-platform']);
  assert.equal(s3t2.submitted.length, 0, 'network 禁止且配置损坏时不得误写已解除提示');
  assert.equal(store3.entriesCalls, callsBeforeCorrupt3, 'network 禁止且配置损坏时直接返回，不应读历史');

  fs.writeFileSync(cfg3, JSON.stringify(netCfgData), 'utf8');
  const s3t3 = store3.makeRun();
  await createTurnMcpServerResolver(s3t3.run, 'conv-corrupt-net-a', BRIDGE, cfg3, undefined, denyOpts)({
    agentCapabilities: { mcpCapabilities: { http: true } },
  } as never);
  assert.equal(s3t3.submitted.length, 0, 'network 禁止下配置恢复为同一异常 A 不得重复提示');
  assert.equal(store3.history.length, 1);
  assert.ok(!store3.history.some((e) => e.data.text === recoveredText));
});
