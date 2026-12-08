import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { AcpPermissionMode } from '../src/contracts/acp.js';
import type { CodeBuddyPlatformPermissionMode } from '../src/runtime/acp/bundled-command.js';

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-codebuddy-'));
const dataDir = path.join(testRoot, 'data');
const workspaceDir = path.join(testRoot, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });
process.env.PI_BOT_DATA = process.env.PI_BOT_DATA || dataDir;

const {
  CODEBUDDY_PERMISSION_MODES,
  applyCodeBuddyAcpArgDefaults,
  isCodeBuddyAcpCommand,
  isCodeBuddyPermissionMode,
  resolveAcpSpawnSpec,
  resolveCodeBuddyPermissionMode,
} = await import('../src/runtime/acp/bundled-command.js');
const {
  extractAcpToolMetaName,
  extractAcpUsageUpdateTokenUsage,
  extractToolUpdateOutput,
  parseConfigOptions,
  supportsAcpUsageCli,
} = await import('../src/runtime/acp/protocol-options.js');
const { AcpStatusCache, buildStatusView, flushAcpProbeCache, readProbeCache, resolveProbeCachePath } = await import(
  '../src/runtime/acp/probe-cache.js'
);
const { AcpAuthFlow } = await import('../src/runtime/acp-auth.js');
const { mapAcpToolKindToRegisteredName } = await import('../src/runtime/acp/tool-mapping.js');
const { createAcpPermissionHandler } = await import('../src/runtime/acp/permission-gate.js');
const { PATHS } = await import('../src/config.js');
const { saveAcpConfig } = await import('../src/domain/acp-config.js');
const { AcpClientManager } = await import('../src/runtime/acp-manager.js');
const { AcpStreamProjector } = await import('../src/runtime/acp/stream-projector.js');

after(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

const CONTRACT_SOURCE = fs.readFileSync(
  new URL('../src/contracts/acp.ts', import.meta.url),
  'utf8',
);
const DECLARED_ACP_PERMISSION_MODES = [
  ...(CONTRACT_SOURCE.match(/export type AcpPermissionMode =([\s\S]*?);/)?.[1] ?? '').matchAll(
    /'([^']+)'/g,
  ),
].map((match) => match[1]!);

const ALL_ACP_PERMISSION_MODES = [
  'read_only',
  'deny_all',
  'follow_policy',
  'ask',
  'auto_allow',
] as const satisfies readonly AcpPermissionMode[];

const EXPECTED_CODEBUDDY_MODE: Record<AcpPermissionMode, CodeBuddyPlatformPermissionMode> = {
  read_only: 'plan',
  deny_all: 'plan',
  follow_policy: 'default',
  ask: 'default',
  auto_allow: 'bypassPermissions',
};

test('AcpPermissionMode 到 CodeBuddy --permission-mode 映射穷尽且与契约同步', () => {
  assert.deepEqual(
    [...DECLARED_ACP_PERMISSION_MODES].sort(),
    [...ALL_ACP_PERMISSION_MODES].sort(),
  );
  for (const mode of ALL_ACP_PERMISSION_MODES) {
    assert.equal(resolveCodeBuddyPermissionMode(mode), EXPECTED_CODEBUDDY_MODE[mode]);
  }
  for (const mode of CODEBUDDY_PERMISSION_MODES) {
    assert.equal(isCodeBuddyPermissionMode(mode), true);
  }
  assert.equal(isCodeBuddyPermissionMode('invalid_mode'), false);
});

test('applyCodeBuddyAcpArgDefaults 与 resolveAcpSpawnSpec 按权限档位注入 --permission-mode 并保留合法覆盖', () => {
  assert.equal(isCodeBuddyAcpCommand('codebuddy'), true);
  assert.equal(isCodeBuddyAcpCommand('/usr/local/bin/codebuddy'), true);
  assert.equal(isCodeBuddyAcpCommand('codebuddy.exe'), true);
  assert.equal(isCodeBuddyAcpCommand('agy'), false);
  assert.equal(isCodeBuddyAcpCommand('codex-acp'), false);

  const original = ['--acp'] as const;
  for (const mode of ALL_ACP_PERMISSION_MODES) {
    const spec = resolveAcpSpawnSpec('codebuddy', original, mode);
    assert.equal(spec.command, 'codebuddy');
    assert.deepEqual(spec.args, ['--acp', '--permission-mode', EXPECTED_CODEBUDDY_MODE[mode]]);
  }
  assert.deepEqual(original, ['--acp'], '不得修改传入 args');

  // permissionMode 省略时保持原样（如 auth 探测）
  const authSpec = resolveAcpSpawnSpec('codebuddy', ['--acp']);
  assert.deepEqual(authSpec.args, ['--acp']);

  // 非 codebuddy 命令不受影响
  assert.deepEqual(applyCodeBuddyAcpArgDefaults('agy', ['acp'], 'auto_allow'), ['acp']);

  // 保留合法显式 --permission-mode（两种写法 + trim）以及 -y / --dangerously-skip-permissions
  assert.deepEqual(
    applyCodeBuddyAcpArgDefaults('codebuddy', ['--acp', '--permission-mode', ' acceptEdits '], 'follow_policy'),
    ['--acp', '--permission-mode', 'acceptEdits'],
  );
  assert.deepEqual(
    applyCodeBuddyAcpArgDefaults('codebuddy', ['--acp', '--permission-mode=dontAsk'], 'follow_policy'),
    ['--acp', '--permission-mode=dontAsk'],
  );
  assert.deepEqual(
    applyCodeBuddyAcpArgDefaults('codebuddy', ['--acp', '-y'], 'follow_policy'),
    ['--acp', '-y'],
  );
  assert.deepEqual(
    applyCodeBuddyAcpArgDefaults('codebuddy', ['--acp', '--dangerously-skip-permissions'], 'follow_policy'),
    ['--acp', '--dangerously-skip-permissions'],
  );

  // 非法 --permission-mode 被替换为平台映射
  assert.deepEqual(
    applyCodeBuddyAcpArgDefaults('codebuddy', ['--acp', '--permission-mode', 'bogus'], 'read_only'),
    ['--acp', '--permission-mode', 'plan'],
  );
  assert.deepEqual(
    applyCodeBuddyAcpArgDefaults('codebuddy', ['--acp', '--permission-mode=bogus'], 'auto_allow'),
    ['--acp', '--permission-mode=bypassPermissions'],
  );
});

test('supportsAcpUsageCli 与 buildStatusView 不对 CodeBuddy 启用订阅额度查询', () => {
  assert.equal(supportsAcpUsageCli({ command: 'codebuddy' }), false);
  assert.equal(supportsAcpUsageCli({ command: '/usr/local/bin/codebuddy' }), false);
  const view = buildStatusView('codebuddy', { command: 'codebuddy', args: ['--acp'] });
  assert.equal(view.supportsUsage, false);
});

test('mapAcpToolKindToRegisteredName 与 extractAcpToolMetaName 正确识别 CodeBuddy 内置工具', () => {
  assert.equal(extractAcpToolMetaName({ 'codebuddy.ai/toolName': 'Write' }), 'Write');
  assert.equal(extractAcpToolMetaName({ toolName: 'Bash' }), 'Bash');
  assert.equal(extractAcpToolMetaName(null), undefined);

  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'Bash'), 'bash');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'Read'), 'read');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'Write'), 'write');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'Edit'), 'edit');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'MultiEdit'), 'edit');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'Glob'), 'glob');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'Grep'), 'grep');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'LS'), 'list_dir');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'WebFetch'), 'web_fetch');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'WebSearch'), 'web_search');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'TodoWrite'), 'acp_plan');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'TodoRead'), 'todo_read');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'NotebookEdit'), 'edit');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'NotebookRead'), 'read');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'ToolSearch'), 'tool_search');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'AskUserQuestion'), 'acp_ask');
});

test('extractToolUpdateOutput 抽取 CodeBuddy 结构化文本并过滤参数流式分片', () => {
  // 参数流式阶段：status/rawOutput 均为 undefined，content 是半截 JSON
  assert.equal(
    extractToolUpdateOutput({
      rawInput: { command: 'echo hi' },
      content: [{ type: 'content', content: { type: 'text', text: '{"command": "echo hi' } }],
    }),
    undefined,
  );

  // 完成阶段：rawOutput 是 { type: 'text', text: ... }
  assert.equal(
    extractToolUpdateOutput({
      status: 'completed',
      rawOutput: { type: 'text', text: 'Stdout: hello_codebuddy_acp\nExit Code: 0' },
    }),
    'Stdout: hello_codebuddy_acp\nExit Code: 0',
  );

  // 完成阶段：rawOutput 是文本块数组
  assert.equal(
    extractToolUpdateOutput({
      status: 'completed',
      rawOutput: [
        { type: 'text', text: 'line 1' },
        { type: 'text', text: 'line 2' },
      ],
    }),
    'line 1\nline 2',
  );

  // 常规 content + status（无 rawOutput）照常抽取
  assert.equal(
    extractToolUpdateOutput({
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'done' } }],
    }),
    'done',
  );
});

test('extractAcpUsageUpdateTokenUsage 解析 CodeBuddy usage_update._meta.usage', () => {
  const parsed = extractAcpUsageUpdateTokenUsage({
    _meta: {
      'codebuddy.ai/messageId': 'msg-1',
      usage: {
        prompt_tokens: 25891,
        completion_tokens: 68,
        total_tokens: 25959,
        prompt_cache_hit_tokens: 25664,
        prompt_cache_miss_tokens: 227,
        completion_thinking_tokens: 39,
      },
    },
  });
  assert.deepEqual(parsed, {
    messageId: 'msg-1',
    usage: {
      inputTokens: 227,
      outputTokens: 68,
      cachedReadTokens: 25664,
      cachedWriteTokens: 0,
      thoughtTokens: 39,
      totalTokens: 25959,
    },
  });
  assert.equal(extractAcpUsageUpdateTokenUsage({ _meta: {} }), undefined);
});

test('createAcpPermissionHandler 从 _meta["codebuddy.ai/toolName"] 识别工具类型并正确鉴权', async () => {
  const acpPath = path.join(testRoot, 'perm-acp.json');
  saveAcpConfig(
    {
      acpAgents: {
        'cb-readonly': { command: 'codebuddy', args: ['--acp'], permissionMode: 'read_only' },
        'cb-follow': { command: 'codebuddy', args: ['--acp'], permissionMode: 'follow_policy' },
      },
    },
    acpPath,
  );

  const audited: unknown[] = [];
  const evaluated: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const fakeServices = {
    db: {
      audit: (entry: unknown) => audited.push(entry),
      getApproval: () => undefined,
      createApproval: () => {
        throw new Error('unexpected createApproval');
      },
    },
    evaluateCall: async (req: { tool: string; args: Record<string, unknown> }) => {
      evaluated.push({ tool: req.tool, args: req.args });
      return { decision: 'allow' as const, capability: 'fs.write.workspace' };
    },
    broadcastEvent: () => {},
  } as unknown as Parameters<typeof createAcpPermissionHandler>[0]['services'];

  const options = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' as const },
  ];

  const readOnlyHandler = createAcpPermissionHandler({
    services: fakeServices,
    botId: 'bot-1',
    agentId: 'cb-readonly',
    conversationId: 'conv-1',
    cwd: workspaceDir,
    sessionKind: 'dm',
    customAcpPath: acpPath,
  });

  // CodeBuddy 不带 kind/name/title，只带 _meta['codebuddy.ai/toolName']
  const readRes = await readOnlyHandler({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'c1',
      rawInput: { file_path: path.join(workspaceDir, 'a.txt') },
      _meta: { 'codebuddy.ai/toolName': 'Read' },
    },
  });
  assert.deepEqual(readRes, { outcome: { outcome: 'selected', optionId: 'allow' } });

  const writeRes = await readOnlyHandler({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'c2',
      rawInput: { file_path: path.join(workspaceDir, 'a.txt'), content: 'x' },
      _meta: { 'codebuddy.ai/toolName': 'Write' },
    },
  });
  assert.deepEqual(writeRes, { outcome: { outcome: 'selected', optionId: 'reject' } });

  const followHandler = createAcpPermissionHandler({
    services: fakeServices,
    botId: 'bot-1',
    agentId: 'cb-follow',
    conversationId: 'conv-1',
    cwd: workspaceDir,
    sessionKind: 'dm',
    customAcpPath: acpPath,
  });

  const followWrite = await followHandler({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'c3',
      rawInput: { file_path: path.join(workspaceDir, 'out.txt'), content: 'x' },
      _meta: { 'codebuddy.ai/toolName': 'Write' },
    },
  });
  assert.deepEqual(followWrite, { outcome: { outcome: 'selected', optionId: 'allow' } });
  assert.equal(evaluated.length, 1);
  assert.equal(evaluated[0]!.tool, 'write');
  assert.equal(evaluated[0]!.args.path, path.join(workspaceDir, 'out.txt'));
  assert.equal(audited.length, 0);
});

test('createAcpPermissionHandler 凭据目录检查先于按模式放行（#764）', async () => {
  const acpPath = path.join(testRoot, 'perm-secrets-acp.json');
  saveAcpConfig(
    {
      acpAgents: {
        'cb-readonly': { command: 'codebuddy', args: ['--acp'], permissionMode: 'read_only' },
        'cb-auto': { command: 'codebuddy', args: ['--acp'], permissionMode: 'auto_allow' },
        'cb-follow': { command: 'codebuddy', args: ['--acp'], permissionMode: 'follow_policy' },
      },
    },
    acpPath,
  );

  const audited: Array<Record<string, unknown>> = [];
  const evaluated: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const fakeServices = {
    db: {
      audit: (entry: Record<string, unknown>) => audited.push(entry),
      getApproval: () => undefined,
      createApproval: () => {
        throw new Error('unexpected createApproval');
      },
    },
    evaluateCall: async (req: { tool: string; args: Record<string, unknown> }) => {
      evaluated.push({ tool: req.tool, args: req.args });
      return { decision: 'allow' as const, capability: 'fs.write.workspace' };
    },
    broadcastEvent: () => {},
  } as unknown as Parameters<typeof createAcpPermissionHandler>[0]['services'];

  const options = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' as const },
  ];
  const handlerFor = (agentId: string) =>
    createAcpPermissionHandler({
      services: fakeServices,
      botId: 'bot-1',
      agentId,
      conversationId: 'conv-1',
      cwd: workspaceDir,
      sessionKind: 'dm',
      customAcpPath: acpPath,
    });

  // 只读工具指向隔离凭据目录；read_only / auto_allow 都必须拒绝并审计，与档位无关。
  // 用 PATHS.secrets 而不是本文件的 dataDir：门禁钩子会注入自己的 PI_BOT_DATA。
  const secretsFile = path.join(PATHS.secrets, 'vault.json');
  for (const agentId of ['cb-readonly', 'cb-auto']) {
    const res = await handlerFor(agentId)({
      sessionId: 's1',
      options,
      toolCall: {
        toolCallId: `secrets-${agentId}`,
        rawInput: { file_path: secretsFile },
        _meta: { 'codebuddy.ai/toolName': 'Read' },
      },
    });
    assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'reject' } });
    const entry = audited.at(-1);
    assert.equal(entry?.tool, `acp:${agentId}`);
    assert.equal(entry?.capability, 'fs.read.outside');
    assert.equal(entry?.decision, 'deny');
    assert.equal(String(entry?.detail).includes('vault.json'), false);
  }
  assert.equal(audited.length, 2);

  // 普通工作区文件的只读调用仍然放行，且不产生审计。
  const workspaceRead = await handlerFor('cb-readonly')({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'workspace-read',
      rawInput: { file_path: path.join(workspaceDir, 'note.txt') },
      _meta: { 'codebuddy.ai/toolName': 'Read' },
    },
  });
  assert.deepEqual(workspaceRead, { outcome: { outcome: 'selected', optionId: 'allow' } });
  assert.equal(audited.length, 2);

  // follow_policy 命中凭据目录时同样直接拒绝，不进入 evaluateCall。
  const followSecrets = await handlerFor('cb-follow')({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'follow-secrets',
      rawInput: { file_path: secretsFile, content: 'x' },
      _meta: { 'codebuddy.ai/toolName': 'Write' },
    },
  });
  assert.deepEqual(followSecrets, { outcome: { outcome: 'selected', optionId: 'reject' } });
  assert.equal(evaluated.length, 0);
  assert.equal(audited.length, 3);
  assert.equal(audited.at(-1)?.capability, 'fs.read.outside');
});

test('AcpClientManager + AcpStreamProjector 端到端兼容 CodeBuddy 协议流与多轮 usage 聚合', async () => {
  const sdkUrl = import.meta.resolve('@agentclientprotocol/sdk/unstable');
  const mockScript = path.join(testRoot, 'mock-codebuddy-acp.mjs');
  fs.writeFileSync(
    mockScript,
    `
import { Readable, Writable } from 'node:stream';
import { AGENT_METHODS, CLIENT_METHODS, PROTOCOL_VERSION, agent, ndJsonStream } from ${JSON.stringify(sdkUrl)};

const app = agent({ name: 'mock-codebuddy-acp' })
  .onRequest(AGENT_METHODS.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
    authMethods: [
      { id: 'internal', name: 'Login with WeChat', description: null },
      { id: 'external', name: 'Login with Google/Github', description: null },
    ],
  }))
  .onRequest(AGENT_METHODS.authenticate, async () => ({}))
  .onRequest(AGENT_METHODS.session_new, async () => ({
    sessionId: 'cb-sess-1',
    configOptions: [
      {
        type: 'select',
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: 'hy4flash-free',
        options: [{ value: 'hy4flash-free', name: 'Hy4 flash' }],
      },
      {
        type: 'select',
        id: 'thought_level',
        name: 'Deep Thinking',
        category: 'thought_level',
        currentValue: 'enabled',
        options: [
          { value: 'enabled', name: 'On (default)' },
          { value: 'high', name: 'High' },
        ],
      },
    ],
  }))
  .onRequest(AGENT_METHODS.session_load, async () => ({}))
  .onRequest(AGENT_METHODS.session_set_config_option, async () => ({}))
  .onNotification(AGENT_METHODS.session_cancel, async () => {})
  .onRequest(AGENT_METHODS.session_prompt, async (ctx) => {
    const { params } = ctx;
    const sendUpdate = (update) =>
      ctx.client.notify(CLIENT_METHODS.session_update, { sessionId: params.sessionId, update });

    // 1. 初始 tool_call（kind='other', rawInput={}）
    await sendUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      title: 'Write',
      kind: 'other',
      status: 'in_progress',
      rawInput: {},
      _meta: { 'codebuddy.ai/toolName': 'Write' },
    });
    // 2. 参数流式分片（status/rawOutput 均缺省，不应被当成输出）
    await sendUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      rawInput: { file_path: '/tmp/demo.txt' },
      content: [{ type: 'content', content: { type: 'text', text: '{"file_path": "/tmp/demo.txt' } }],
      _meta: { 'codebuddy.ai/toolName': 'Write' },
    });
    // 3. 参数完备后的第二个 tool_call（kind='edit'）
    await sendUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      title: 'Write /tmp/demo.txt',
      kind: 'edit',
      status: 'pending',
      rawInput: { file_path: '/tmp/demo.txt', content: 'hi' },
      _meta: { 'codebuddy.ai/toolName': 'Write' },
    });
    // 4. request_permission（仅 _meta['codebuddy.ai/toolName']，无 kind/name/title）
    const perm = await ctx.client.request(CLIENT_METHODS.session_request_permission, {
      sessionId: params.sessionId,
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
      toolCall: {
        toolCallId: 'call-1',
        rawInput: { file_path: '/tmp/demo.txt', content: 'hi' },
        _meta: { 'codebuddy.ai/toolName': 'Write' },
      },
    });
    // 5. 第一次 LLM 调用 usage（含同一 messageId 去重测试）
    await sendUpdate({
      sessionUpdate: 'usage_update',
      used: 1000,
      size: 960000,
      _meta: {
        'codebuddy.ai/messageId': 'm1',
        usage: {
          prompt_tokens: 1000,
          prompt_cache_hit_tokens: 400,
          prompt_cache_miss_tokens: 600,
          completion_tokens: 50,
          completion_thinking_tokens: 10,
          total_tokens: 1050,
        },
      },
    });
    await sendUpdate({
      sessionUpdate: 'usage_update',
      used: 1000,
      size: 960000,
      _meta: {
        'codebuddy.ai/messageId': 'm1',
        usage: {
          prompt_tokens: 1000,
          prompt_cache_hit_tokens: 400,
          prompt_cache_miss_tokens: 600,
          completion_tokens: 50,
          completion_thinking_tokens: 10,
          total_tokens: 1050,
        },
      },
    });
    // 6. 工具完成（结构化 rawOutput: { type: 'text', text }）
    await sendUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
      rawOutput: { type: 'text', text: 'Wrote /tmp/demo.txt' },
      _meta: { 'codebuddy.ai/toolName': 'Write' },
    });
    // 7. 第二次 LLM 调用 usage + 最终文本
    await sendUpdate({
      sessionUpdate: 'usage_update',
      used: 1200,
      size: 960000,
      _meta: {
        'codebuddy.ai/messageId': 'm2',
        usage: {
          prompt_tokens: 1200,
          prompt_cache_hit_tokens: 900,
          prompt_cache_miss_tokens: 300,
          completion_tokens: 20,
          total_tokens: 1220,
        },
      },
    });
    const allowed = perm.outcome?.outcome === 'selected' && perm.outcome.optionId === 'allow';
    await sendUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: allowed ? 'done_cb' : 'denied_cb' },
    });
    return { stopReason: 'end_turn' };
  });

app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`,
    'utf8',
  );

  const acpPath = path.join(testRoot, 'e2e-acp.json');
  saveAcpConfig(
    {
      acpAgents: {
        codebuddy: {
          name: 'CodeBuddy Code',
          command: process.execPath,
          args: [mockScript],
          cwd: workspaceDir,
          permissionMode: 'follow_policy',
        },
      },
    },
    acpPath,
  );

  const manager = new AcpClientManager({ probeTimeoutMs: 5000, sessionCreateTimeoutMs: 5000 });
  try {
    const status = await manager.probeAgent('codebuddy', acpPath);
    assert.equal(status.connected, true, status.error ?? 'probeAgent not connected');
    assert.equal(status.authenticated, true);
    assert.equal(status.supportsLoadSession, true);
    assert.equal(status.initialModel, 'hy4flash-free');
    assert.equal(status.models.length, 1);

    const run = {
      botId: 'bot-cb',
      queue: [],
      partial: '',
      partialThinking: '',
      toolOrder: [] as string[],
      toolsById: new Map(),
    };
    const projector = new AcpStreamProjector({
      onLiveUpdate: () => {},
      isCurrentRun: () => true,
    });

    const permSeen: string[] = [];
    const result = await manager.runPrompt({
      agentId: 'codebuddy',
      prompt: 'write demo',
      cwd: workspaceDir,
      customPath: acpPath,
      onUpdate: (ev) => projector.applyUpdate('conv-cb', run, ev),
      onPermissionRequest: async (params) => {
        permSeen.push(extractAcpToolMetaName(params.toolCall?._meta) ?? '');
        return { outcome: { outcome: 'selected', optionId: 'allow' } };
      },
    });

    assert.equal(result.text, 'done_cb');
    assert.deepEqual(permSeen, ['Write']);
    assert.deepEqual(result.usage, { used: 1200, size: 960000 });
    assert.deepEqual(result.tokenUsage, {
      inputTokens: 900,
      outputTokens: 70,
      cachedReadTokens: 1300,
      cachedWriteTokens: 0,
      thoughtTokens: 10,
      totalTokens: 2270,
    });

    const tracked = run.toolsById.get('call-1');
    assert.ok(tracked);
    assert.equal(tracked.toolName, 'write');
    assert.equal(tracked.title, 'Write /tmp/demo.txt');
    assert.equal(tracked.status, 'done');
    assert.equal(tracked.output, 'Wrote /tmp/demo.txt');
  } finally {
    await manager.closeAll();
  }
});

test('parseConfigOptions 与 probe-cache 保留模型积分倍率 description', () => {
  const parsed = parseConfigOptions([
    {
      type: 'select',
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: 'hy4std',
      options: [
        { value: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
        { value: 'hy4flash-free', name: 'Hy4 flash', _meta: { credits: 'x0.00 credits' } },
      ],
    },
  ]);
  assert.deepEqual(parsed.models, [
    { id: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
    { id: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits' },
  ]);

  const acpPath = path.join(testRoot, 'desc-acp.json');
  saveAcpConfig({ acpAgents: { codebuddy: { command: 'codebuddy', args: ['--acp'] } } }, acpPath);
  const cache = new AcpStatusCache(Date.now);
  cache.setAndPersist(
    'codebuddy',
    {
      connected: true,
      authenticated: true,
      needsAuth: false,
      authMethods: [],
      supportsLogout: false,
      supportsLoadSession: true,
      supportsCloseSession: false,
      initialModel: 'hy4std',
      models: parsed.models,
      thinkingLevels: [],
      lastCheckedAt: Date.now(),
    },
    acpPath,
  );
  flushAcpProbeCache();
  const disk = readProbeCache(resolveProbeCachePath(acpPath));
  assert.equal(disk.codebuddy?.models[0]?.description, 'x0.29 credits');
  assert.equal(disk.codebuddy?.models[1]?.description, 'x0.00 credits');

  cache.syncFromSession(
    'codebuddy',
    { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    {
      modelConfigId: 'model',
      currentModel: 'hy4std',
      models: [{ id: 'hy4std', name: 'Hy4' }],
      thinkingLevels: [],
    },
    true,
    false,
    acpPath,
  );
  assert.equal(cache.get('codebuddy')?.models[0]?.description, 'x0.29 credits');
});

test('AcpAuthFlow 捕获 _codebuddy.ai/authUrl 并在 pending 态下暴露 HTTPS 授权链接直至登录完成', async () => {
  const sdkUrl = import.meta.resolve('@agentclientprotocol/sdk/unstable');
  const authMockScript = path.join(testRoot, 'mock-codebuddy-auth.mjs');
  const markerFile = path.join(testRoot, 'cb-auth.marker');
  fs.writeFileSync(
    authMockScript,
    `
import fs from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { AGENT_METHODS, PROTOCOL_VERSION, RequestError, agent, ndJsonStream } from ${JSON.stringify(sdkUrl)};

const marker = process.argv[2];
const app = agent({ name: 'mock-codebuddy-auth' })
  .onRequest(AGENT_METHODS.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true },
    authMethods: [
      { id: 'internal', name: 'Login with WeChat', description: null },
      { id: 'external', name: 'Login with Google/Github', description: null },
    ],
  }))
  .onRequest(AGENT_METHODS.authenticate, async (ctx) => {
    await ctx.client.notify('_codebuddy.ai/authUrl', {
      authUrl: 'https://copilot.tencent.com/login?platform=CLI&state=abc-123',
      provider: ctx.params.methodId,
    });
    await new Promise((r) => setTimeout(r, 120));
    fs.writeFileSync(marker, 'ok', 'utf8');
    return {};
  })
  .onRequest(AGENT_METHODS.session_new, async () => {
    if (!fs.existsSync(marker)) throw RequestError.authRequired();
    return {
      sessionId: 'cb-auth-s1',
      configOptions: [
        {
          type: 'select',
          id: 'model',
          name: 'Model',
          category: 'model',
          currentValue: 'hy4std',
          options: [{ value: 'hy4std', name: 'Hy4', description: 'x0.29 credits' }],
        },
      ],
    };
  });

app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`,
    'utf8',
  );

  const acpPath = path.join(testRoot, 'auth-acp.json');
  saveAcpConfig(
    {
      acpAgents: {
        codebuddy: {
          name: 'CodeBuddy Code',
          command: process.execPath,
          args: [authMockScript, markerFile],
          cwd: workspaceDir,
        },
      },
    },
    acpPath,
  );

  const manager = new AcpClientManager({ probeTimeoutMs: 5000, sessionCreateTimeoutMs: 5000 });
  const flow = new AcpAuthFlow({ manager });
  try {
    const started = await flow.startAuth('codebuddy', 'internal', acpPath);
    assert.equal(started.status, 'pending');

    let sawAuthUrl = false;
    let finalView = started;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const current = flow.getAttempt('codebuddy', started.attemptId);
      assert.ok(current);
      if (
        current.status === 'pending' &&
        current.authorizationUrl === 'https://copilot.tencent.com/login?platform=CLI&state=abc-123'
      ) {
        sawAuthUrl = true;
      }
      if (current.status === 'authorized' || current.status === 'error') {
        finalView = current;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(sawAuthUrl, true, 'pending 期间应捕获 _codebuddy.ai/authUrl');
    assert.equal(finalView.status, 'authorized', finalView.error);
    assert.equal(finalView.agentStatus?.models[0]?.description, 'x0.29 credits');
  } finally {
    await manager.closeAll();
  }
});
