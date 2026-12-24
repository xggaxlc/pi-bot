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
  'workspace_edits',
] as const satisfies readonly AcpPermissionMode[];

const EXPECTED_CODEBUDDY_MODE: Record<AcpPermissionMode, CodeBuddyPlatformPermissionMode> = {
  read_only: 'plan',
  deny_all: 'plan',
  follow_policy: 'default',
  ask: 'default',
  auto_allow: 'bypassPermissions',
  workspace_edits: 'default',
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
    // A7：提取层带出三态与修复账（判断「这个 agent 的用量为什么是 0」要看它）
    status: 'complete',
    issues: [],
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

async function waitForPidExit(pid: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return true;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

function captureAcpAuthLogs(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    for (const line of text.split(/\r?\n/)) {
      if (line.includes('acp-auth:')) lines.push(line);
    }
    return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  return {
    lines,
    restore: () => {
      process.stdout.write = originalWrite;
    },
  };
}

test('AcpAuthFlow: authenticate 发出 authUrl 后永不返回但延迟写 marker 时，probeAgent 竞速收口 authorized 且不重复关会话', async () => {
  const sdkUrl = import.meta.resolve('@agentclientprotocol/sdk/unstable');
  const mockScript = path.join(testRoot, 'mock-codebuddy-hang-auth.mjs');
  const markerFile = path.join(testRoot, 'cb-hang-auth.marker');
  const pidFile = path.join(testRoot, 'cb-hang-auth.pid');
  fs.writeFileSync(
    mockScript,
    `
import fs from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { AGENT_METHODS, PROTOCOL_VERSION, RequestError, agent, ndJsonStream } from ${JSON.stringify(sdkUrl)};

const marker = process.argv[2];
const pidFile = process.argv[3];
const app = agent({ name: 'mock-codebuddy-hang-auth' })
  .onRequest(AGENT_METHODS.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true },
    authMethods: [
      { id: 'internal', name: 'Login with WeChat', description: null },
    ],
  }))
  .onRequest(AGENT_METHODS.authenticate, async (ctx) => {
    fs.writeFileSync(pidFile, String(process.pid), 'utf8');
    await ctx.client.notify('_codebuddy.ai/authUrl', {
      authUrl: 'https://copilot.tencent.com/login?platform=CLI&state=secret-state-xyz',
      provider: ctx.params.methodId,
    });
    const timer = setTimeout(() => {
      fs.writeFileSync(marker, 'ok', 'utf8');
    }, 150);
    timer.unref?.();
    await new Promise(() => {});
  })
  .onRequest(AGENT_METHODS.session_new, async () => {
    if (!fs.existsSync(marker)) throw RequestError.authRequired();
    return {
      sessionId: 'cb-hang-s1',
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

  const acpPath = path.join(testRoot, 'hang-auth-acp.json');
  saveAcpConfig(
    {
      acpAgents: {
        codebuddy: {
          name: 'CodeBuddy Code',
          command: process.execPath,
          args: [mockScript, markerFile, pidFile],
          cwd: workspaceDir,
        },
      },
    },
    acpPath,
  );

  const manager = new AcpClientManager({ probeTimeoutMs: 5000, sessionCreateTimeoutMs: 5000 });
  let closeCalls = 0;
  let probeCalls = 0;
  const origClose = manager.closeSessionsForAgent.bind(manager);
  const origProbe = manager.probeAgent.bind(manager);
  manager.closeSessionsForAgent = async (agentId: string) => {
    closeCalls += 1;
    return await origClose(agentId);
  };
  manager.probeAgent = async (id: string, customPath?: string) => {
    probeCalls += 1;
    return await origProbe(id, customPath);
  };

  const flow = new AcpAuthFlow({
    manager,
    agentProbeInitialDelayMs: 60,
    agentProbeMaxDelayMs: 120,
    authenticateTimeoutMs: 5_000,
  });
  const logs = captureAcpAuthLogs();
  try {
    const started = await flow.startAuth('codebuddy', 'internal', acpPath);
    assert.equal(started.status, 'pending');

    let sawAuthUrl = false;
    let finalView = started;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const current = flow.getAttempt('codebuddy', started.attemptId);
      assert.ok(current);
      if (
        current.status === 'pending' &&
        current.authorizationUrl === 'https://copilot.tencent.com/login?platform=CLI&state=secret-state-xyz'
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
    assert.equal(finalView.agentStatus?.authenticated, true);
    assert.equal(finalView.agentStatus?.models[0]?.description, 'x0.29 credits');
    assert.equal(closeCalls, 1, '探测收口只应清理一次旧热会话');
    assert.ok(probeCalls >= 2, `至少应包含探测轮询与收口复核两次 probeAgent，实际 ${probeCalls}`);

    const spawnedPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isFinite(spawnedPid) && spawnedPid > 0);
    assert.equal(await waitForPidExit(spawnedPid), true, '收口后应关闭 spawned authenticate 进程');

    const joined = logs.lines.join('\n');
    const prefix = started.attemptId.slice(0, 8);
    assert.ok(joined.includes('authUrl 已捕获') && joined.includes(prefix), joined);
    assert.ok(joined.includes('authenticate 开始') && joined.includes(prefix), joined);
    assert.ok(joined.includes('探测收口成功') && joined.includes(prefix), joined);
    assert.equal(joined.includes('secret-state-xyz'), false, '日志不得打印 authUrl 的 state/query');
    assert.equal(joined.includes('platform=CLI'), false, '日志不得打印 authUrl 的 query');
  } finally {
    logs.restore();
    flow.cancelAllAttempts();
    await manager.closeAll();
  }
});

test('AcpAuthFlow: probe 失败/抛错不误判成功；cancel/覆盖/TTL/无 authUrl 超时均停止探测并清理进程', async () => {
  const sdkUrl = import.meta.resolve('@agentclientprotocol/sdk/unstable');
  const mockScript = path.join(testRoot, 'mock-codebuddy-edge.mjs');
  const markerFile = path.join(testRoot, 'cb-edge.marker');
  const failFile = path.join(testRoot, 'cb-edge.fail');
  const silentModeFile = path.join(testRoot, 'cb-edge.silent');
  const pidSeqFile = path.join(testRoot, 'cb-edge.pids');

  fs.writeFileSync(
    mockScript,
    `
import fs from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { AGENT_METHODS, PROTOCOL_VERSION, RequestError, agent, ndJsonStream } from ${JSON.stringify(sdkUrl)};

const [, , marker, failFlag, silentFlag, pidSeq] = process.argv;
const app = agent({ name: 'mock-codebuddy-edge' })
  .onRequest(AGENT_METHODS.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true },
    authMethods: [{ id: 'internal', name: 'Login with WeChat', description: null }],
  }))
  .onRequest(AGENT_METHODS.authenticate, async (ctx) => {
    fs.appendFileSync(pidSeq, String(process.pid) + '\\n', 'utf8');
    if (!fs.existsSync(silentFlag)) {
      await ctx.client.notify('_codebuddy.ai/authUrl', {
        authUrl: 'https://copilot.tencent.com/login?platform=CLI&state=edge-secret',
        provider: ctx.params.methodId,
      });
    }
    await new Promise(() => {});
  })
  .onRequest(AGENT_METHODS.session_new, async () => {
    if (fs.existsSync(failFlag)) {
      throw new Error('transient probe upstream failure');
    }
    if (!fs.existsSync(marker)) throw RequestError.authRequired();
    return { sessionId: 'cb-edge-s1', configOptions: [] };
  });

app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`,
    'utf8',
  );

  const acpPath = path.join(testRoot, 'edge-auth-acp.json');
  saveAcpConfig(
    {
      acpAgents: {
        codebuddy: {
          name: 'CodeBuddy Code',
          command: process.execPath,
          args: [mockScript, markerFile, failFile, silentModeFile, pidSeqFile],
          cwd: workspaceDir,
        },
      },
    },
    acpPath,
  );

  const readPids = () =>
    fs.existsSync(pidSeqFile)
      ? fs
          .readFileSync(pidSeqFile, 'utf8')
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map(Number)
      : [];

  const manager = new AcpClientManager({ probeTimeoutMs: 5000, sessionCreateTimeoutMs: 5000 });
  const origProbe = manager.probeAgent.bind(manager);
  let throwNextProbe = false;
  let probeCalls = 0;
  let probeCompleted = 0;
  manager.probeAgent = async (id: string, customPath?: string) => {
    probeCalls += 1;
    try {
      if (throwNextProbe) {
        throwNextProbe = false;
        throw new Error('simulated probe exception');
      }
      return await origProbe(id, customPath);
    } finally {
      probeCompleted += 1;
    }
  };

  try {
    // 1. probe 失败（connected=false, needsAuth=false）或抛错时绝不误判为 authorized
    fs.writeFileSync(failFile, '1', 'utf8');
    throwNextProbe = true;
    const flow1 = new AcpAuthFlow({
      manager,
      agentProbeInitialDelayMs: 50,
      agentProbeMaxDelayMs: 80,
      authenticateTimeoutMs: 5_000,
    });
    try {
      const started = await flow1.startAuth('codebuddy', 'internal', acpPath);
      const probeDeadline = Date.now() + 20_000;
      while (Date.now() < probeDeadline && probeCompleted < 2) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const midView = flow1.getAttempt('codebuddy', started.attemptId);
      assert.equal(midView?.status, 'pending', 'probe 抛错或返回 connected=false 时必须保持 pending');
      assert.ok(probeCompleted >= 2, `应经过抛错与失败探测重试（实际完成 ${probeCompleted}）`);

      // 恢复正常并写入 marker 后成功收口
      fs.unlinkSync(failFile);
      fs.writeFileSync(markerFile, 'ok', 'utf8');
      const deadline = Date.now() + 20_000;
      let done = flow1.getAttempt('codebuddy', started.attemptId);
      while (Date.now() < deadline && done?.status === 'pending') {
        await new Promise((r) => setTimeout(r, 25));
        done = flow1.getAttempt('codebuddy', started.attemptId);
      }
      assert.equal(done?.status, 'authorized', done?.error);
    } finally {
      flow1.cancelAllAttempts();
    }

    // 2. cancel 后立即停探测并关闭 spawned 进程
    fs.rmSync(markerFile, { force: true });
    fs.rmSync(pidSeqFile, { force: true });
    const flow2 = new AcpAuthFlow({
      manager,
      agentProbeInitialDelayMs: 40,
      agentProbeMaxDelayMs: 60,
      authenticateTimeoutMs: 5_000,
    });
    try {
      const sCancel = await flow2.startAuth('codebuddy', 'internal', acpPath);
      const waitPidDeadline = Date.now() + 10_000;
      while (Date.now() < waitPidDeadline && readPids().length < 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const pidCancel = readPids()[0]!;
      assert.ok(pidCancel > 0);
      assert.equal(flow2.cancelAttempt('codebuddy', sCancel.attemptId), true);
      assert.equal(await waitForPidExit(pidCancel), true, 'cancel 后应立即终止 spawned 进程');
      const callsAfterCancel = probeCalls;
      await new Promise((r) => setTimeout(r, 200));
      assert.ok(
        probeCalls <= callsAfterCancel + 1,
        `cancel 后不应继续循环探测（cancel=${callsAfterCancel}, later=${probeCalls}）`,
      );

      // 3. 被新 startAuth 覆盖（replaced）后，旧进程立即退出
      const sFirst = await flow2.startAuth('codebuddy', 'internal', acpPath);
      const waitFirstDeadline = Date.now() + 10_000;
      while (Date.now() < waitFirstDeadline && readPids().length < 2) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const pidFirst = readPids()[1]!;
      assert.ok(pidFirst > 0);
      const sSecond = await flow2.startAuth('codebuddy', 'internal', acpPath);
      assert.notEqual(sFirst.attemptId, sSecond.attemptId);
      assert.equal(await waitForPidExit(pidFirst), true, '新尝试覆盖旧尝试后应立即关闭旧 spawned 进程');
      const waitSecondDeadline = Date.now() + 10_000;
      while (Date.now() < waitSecondDeadline && readPids().length < 3) {
        await new Promise((r) => setTimeout(r, 20));
      }
      flow2.cancelAllAttempts();
      for (const pid of readPids()) {
        assert.equal(await waitForPidExit(pid), true);
      }
    } finally {
      flow2.cancelAllAttempts();
    }

    // 4. TTL 过期后停探测并关闭进程
    fs.rmSync(pidSeqFile, { force: true });
    const flowTtl = new AcpAuthFlow({
      manager,
      // Spawning the mock ACP process takes seconds on a loaded CI runner, so a sub-second TTL
      // expires before any pid is recorded and the scenario never gets to assert process cleanup.
      attemptTtlMs: 8_000,
      agentProbeInitialDelayMs: 50,
      agentProbeMaxDelayMs: 80,
      authenticateTimeoutMs: 5_000,
    });
    try {
      const sTtl = await flowTtl.startAuth('codebuddy', 'internal', acpPath);
      const waitPidDeadline = Date.now() + 20_000;
      while (Date.now() < waitPidDeadline && readPids().length < 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const pidTtl = readPids()[0]!;
      assert.ok(pidTtl > 0);
      const ttlDeadline = Date.now() + 20_000;
      while (Date.now() < ttlDeadline && flowTtl.getAttempt('codebuddy', sTtl.attemptId) !== undefined) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(flowTtl.getAttempt('codebuddy', sTtl.attemptId), undefined);
      assert.equal(await waitForPidExit(pidTtl), true, 'TTL 过期后应关闭 spawned 进程');
      const callsAfterTtl = probeCalls;
      await new Promise((r) => setTimeout(r, 150));
      assert.ok(probeCalls <= callsAfterTtl + 1, 'TTL 过期后应停止周期探测');
    } finally {
      flowTtl.cancelAllAttempts();
    }

    // 5. 无 authUrl 且 authenticate 超时时收口 error 并记录超时日志
    fs.writeFileSync(silentModeFile, '1', 'utf8');
    fs.rmSync(pidSeqFile, { force: true });
    const flowTimeout = new AcpAuthFlow({
      manager,
      agentProbeInitialDelayMs: 50,
      agentProbeMaxDelayMs: 80,
      authenticateTimeoutMs: 220,
    });
    const logs = captureAcpAuthLogs();
    try {
      const sTimeout = await flowTimeout.startAuth('codebuddy', 'internal', acpPath);
      let view = flowTimeout.getAttempt('codebuddy', sTimeout.attemptId);
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && view?.status === 'pending') {
        await new Promise((r) => setTimeout(r, 25));
        view = flowTimeout.getAttempt('codebuddy', sTimeout.attemptId);
      }
      assert.equal(view?.status, 'error');
      const pidTimeout = readPids()[0]!;
      assert.equal(await waitForPidExit(pidTimeout), true, 'authenticate 超时收口 error 后应关闭进程');
      assert.ok(logs.lines.join('\n').includes('authenticate 超时'), '应输出 authenticate 超时日志');
    } finally {
      logs.restore();
      flowTimeout.cancelAllAttempts();
    }
  } finally {
    await manager.closeAll();
  }
});


test('mapAcpToolKindToRegisteredName 与 AcpStreamProjector 解包 CodeBuddy DeferExecuteTool', () => {
  assert.equal(
    mapAcpToolKindToRegisteredName('other', 'DeferExecuteTool', 'DeferExecuteTool', {
      toolName: 'mcp__pibot-platform__swarm_post',
      params: { kind: 'brief', body: 'hi' },
    }),
    'swarm_post',
  );
  assert.equal(
    mapAcpToolKindToRegisteredName('other', 'DeferExecuteTool', undefined, {
      toolName: 'call_mcp_tool',
      params: { ServerName: 'pibot-platform', ToolName: 'swarm_read', Arguments: { limit: 3 } },
    }),
    'swarm_read',
  );
  assert.equal(
    mapAcpToolKindToRegisteredName('other', 'DeferExecuteTool', undefined, {
      toolName: 'Bash',
      params: { command: 'echo ok' },
    }),
    'bash',
  );
  assert.equal(
    mapAcpToolKindToRegisteredName('other', 'DeferExecuteTool', undefined, {
      toolName: 'mcp__playwright__browser_click',
      params: { selector: '#ok' },
    }),
    'mcp_playwright__browser_click',
  );
  // 非法包装 / 嵌套 DeferExecuteTool 即使带 kind=read 也返回 acp_step
  assert.equal(mapAcpToolKindToRegisteredName('read', 'DeferExecuteTool', undefined, { bad: true }), 'acp_step');
  assert.equal(
    mapAcpToolKindToRegisteredName('read', 'DeferExecuteTool', undefined, {
      toolName: 'DeferExecuteTool',
      params: { toolName: 'mcp__pibot-platform__swarm_post', params: {} },
    }),
    'acp_step',
  );

  // AcpStreamProjector：完整 tool_call 与分片 tool_call_update 都展示真实内层工具名与参数
  const views: any[] = [];
  const run = {
    botId: 'bot-cb',
    queue: [],
    partial: '',
    partialThinking: '',
    toolOrder: [] as string[],
    toolsById: new Map(),
  };
  const projector = new AcpStreamProjector({
    onLiveUpdate: (_cid, _botId, live) => views.push(live),
    isCurrentRun: () => true,
  });

  projector.applyUpdate('conv-cb-def', run, {
    type: 'tool_call',
    callId: 'c1',
    name: 'DeferExecuteTool',
    title: 'DeferExecuteTool',
    kind: 'other',
    status: 'in_progress',
    rawInput: { toolName: 'mcp__pibot-platform__swarm_post', params: { kind: 'brief', body: 'hi' } },
  });
  assert.equal(views.at(-1)?.tools?.[0]?.name, 'swarm_post');
  assert.deepEqual(views.at(-1)?.tools?.[0]?.args, { kind: 'brief', body: 'hi' });

  projector.applyUpdate('conv-cb-def', run, {
    type: 'tool_call_update',
    callId: 'c1',
    kind: 'other',
    status: 'completed',
    output: 'posted',
  });
  assert.equal(views.at(-1)?.tools?.[0]?.name, 'swarm_post');
  assert.deepEqual(views.at(-1)?.tools?.[0]?.args, { kind: 'brief', body: 'hi' });

  // 分片到达：先有空的 DeferExecuteTool，再补 toolName + params
  projector.applyUpdate('conv-cb-def', run, {
    type: 'tool_call',
    callId: 'c2',
    name: 'DeferExecuteTool',
    title: 'DeferExecuteTool',
    kind: 'other',
    status: 'in_progress',
  });
  assert.equal(views.at(-1)?.tools?.[1]?.name, 'acp_step');

  projector.applyUpdate('conv-cb-def', run, {
    type: 'tool_call_update',
    callId: 'c2',
    rawInput: { toolName: 'mcp__pibot-platform__swarm_status', params: {} },
  });
  assert.equal(views.at(-1)?.tools?.[1]?.name, 'swarm_status');
  assert.equal(views.at(-1)?.tools?.[1]?.args, undefined);

  // 多分片 params 嵌套合并：后片补字段时保留前片字段，且顶层 toolName 覆写行为不变
  projector.applyUpdate('conv-cb-def', run, {
    type: 'tool_call',
    callId: 'c3',
    name: 'DeferExecuteTool',
    title: 'DeferExecuteTool',
    kind: 'other',
    status: 'in_progress',
    rawInput: { toolName: 'mcp__pibot-platform__swarm_post', params: { kind: 'brief' } },
  });
  assert.equal(views.at(-1)?.tools?.[2]?.name, 'swarm_post');
  assert.deepEqual(views.at(-1)?.tools?.[2]?.args, { kind: 'brief' });

  projector.applyUpdate('conv-cb-def', run, {
    type: 'tool_call_update',
    callId: 'c3',
    rawInput: { params: { body: 'hi' } },
  });
  assert.equal(views.at(-1)?.tools?.[2]?.name, 'swarm_post');
  assert.deepEqual(views.at(-1)?.tools?.[2]?.args, { kind: 'brief', body: 'hi' });

  projector.applyUpdate('conv-cb-def', run, {
    type: 'tool_call_update',
    callId: 'c3',
    rawInput: { toolName: 'mcp__pibot-platform__swarm_status', params: { detail: 'full' } },
  });
  assert.equal(views.at(-1)?.tools?.[2]?.name, 'swarm_status');
  assert.deepEqual(views.at(-1)?.tools?.[2]?.args, { kind: 'brief', body: 'hi', detail: 'full' });
});
