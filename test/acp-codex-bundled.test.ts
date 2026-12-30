import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { AcpPermissionMode } from '../src/contracts/acp.js';
import type { CodexInitialAgentMode } from '../src/runtime/acp/bundled-command.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-codex-'));
process.env.PI_BOT_DATA = process.env.PI_BOT_DATA || dataDir;

const {
  applyBundledAcpEnvDefaults,
  isBundledCodexCommand,
  isCodexAcpCommand,
  resolveAcpSpawnSpec,
  resolveCodexInitialAgentMode,
} = await import('../src/runtime/acp/bundled-command.js');
const { extractAcpToolMetaName, supportsAcpUsageCli } = await import('../src/runtime/acp/protocol-options.js');
const { buildStatusView } = await import('../src/runtime/acp/probe-cache.js');
const { mapAcpToolKindToRegisteredName } = await import('../src/runtime/acp/tool-mapping.js');
const { createAcpPermissionHandler } = await import('../src/runtime/acp/permission-gate.js');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('resolveAcpSpawnSpec 将 codex-acp 解析到内置 @agentclientprotocol/codex-acp 入口并原样透传其他命令', () => {
  assert.equal(isBundledCodexCommand('codex-acp'), true);
  assert.equal(isBundledCodexCommand(' codex-acp '), true);
  assert.equal(isBundledCodexCommand('agy'), false);
  assert.equal(isBundledCodexCommand('/usr/local/bin/codex-acp'), false);

  const codexSpec = resolveAcpSpawnSpec('codex-acp', ['-c', 'model="gpt-5"']);
  assert.equal(codexSpec.bundled, true);
  assert.equal(codexSpec.command, process.execPath);
  assert.equal(codexSpec.args.length, 3);
  assert.ok(fs.existsSync(codexSpec.args[0]!), `内置入口不存在: ${codexSpec.args[0]}`);
  assert.ok(codexSpec.args[0]!.includes('codex-acp'));
  assert.deepEqual(codexSpec.args.slice(1), ['-c', 'model="gpt-5"']);

  const agySpec = resolveAcpSpawnSpec('agy', ['acp']);
  assert.equal(agySpec.bundled, undefined);
  assert.equal(agySpec.command, 'agy');
  assert.deepEqual(agySpec.args, ['acp']);

  const absSpec = resolveAcpSpawnSpec('/custom/bin/codex-acp', ['--foo']);
  assert.equal(absSpec.bundled, undefined);
  assert.equal(absSpec.command, '/custom/bin/codex-acp');
  assert.deepEqual(absSpec.args, ['--foo']);
});

test('supportsAcpUsageCli 与 buildStatusView 仅对 Antigravity / agy 启用订阅额度查询', () => {
  assert.equal(supportsAcpUsageCli({ command: 'agy' }), true);
  assert.equal(supportsAcpUsageCli({ command: '/usr/local/bin/agy' }), true);
  assert.equal(supportsAcpUsageCli({ command: 'agy.exe' }), true);
  assert.equal(
    supportsAcpUsageCli({ command: 'custom-wrapper' }, { name: 'Antigravity ACP Server' }),
    true,
  );

  assert.equal(supportsAcpUsageCli({ command: 'codex-acp' }), false);
  assert.equal(
    supportsAcpUsageCli(
      { command: 'codex-acp' },
      { name: '@agentclientprotocol/codex-acp', title: 'Codex', version: '2.13.0' },
    ),
    false,
  );
  assert.equal(supportsAcpUsageCli({ command: '/usr/local/bin/other-acp' }), false);

  const codexView = buildStatusView('codex', { command: 'codex-acp' });
  assert.equal(codexView.supportsUsage, false);

  const agyView = buildStatusView('antigravity', { command: 'agy', args: ['acp'] });
  assert.equal(agyView.supportsUsage, true);
});

test('mapAcpToolKindToRegisteredName 正确映射 Codex 内置工具别名', () => {
  assert.equal(mapAcpToolKindToRegisteredName('edit', 'apply_patch'), 'edit');
  assert.equal(mapAcpToolKindToRegisteredName('execute', 'exec_command'), 'bash');
  assert.equal(mapAcpToolKindToRegisteredName('execute', 'write_stdin'), 'bash');
  assert.equal(mapAcpToolKindToRegisteredName('execute', 'local_shell'), 'bash');
  assert.equal(mapAcpToolKindToRegisteredName('execute', 'shell_command'), 'bash');
  assert.equal(mapAcpToolKindToRegisteredName('read', 'view_image'), 'read');
});

test('mapAcpToolKindToRegisteredName 识别上下文压缩且防 title 伪造与误命中', async () => {
  // Claude 形态：_meta.claudeCode.toolName = "compact"
  const claudeMetaName = extractAcpToolMetaName({
    claudeCode: { toolName: 'compact' },
    contextCompaction: { version: 1 },
  });
  assert.equal(claudeMetaName, 'compact');
  assert.equal(mapAcpToolKindToRegisteredName('think', claudeMetaName, 'Compact conversation'), 'acp_compact');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'compact', undefined), 'acp_compact');
  assert.equal(mapAcpToolKindToRegisteredName('other', 'Compact', 'anything'), 'acp_compact');

  // Codex 形态：name 为空、kind=think、title 去首尾空白后完全等于 Compact conversation
  assert.equal(mapAcpToolKindToRegisteredName('think', undefined, 'Compact conversation'), 'acp_compact');
  assert.equal(mapAcpToolKindToRegisteredName('think', '   ', '  Compact conversation  '), 'acp_compact');

  // 普通 think 仍映射为 acp_plan
  assert.equal(mapAcpToolKindToRegisteredName('think', undefined, '规划步骤'), 'acp_plan');
  assert.equal(mapAcpToolKindToRegisteredName('think', 'thinking', 'Thinking', {}), 'acp_plan');

  // 工具名非空时不得看 title
  assert.equal(mapAcpToolKindToRegisteredName('think', 'custom_tool', 'Compact conversation'), 'acp_plan');
  assert.equal(mapAcpToolKindToRegisteredName('think', 'bash', 'Compact conversation'), 'bash');

  // 普通标题含 compact、大小写不符、非 think 或工具名仅包含 compact 片段均不得命中
  assert.equal(mapAcpToolKindToRegisteredName('think', undefined, 'Compact conversation summary'), 'acp_plan');
  assert.equal(mapAcpToolKindToRegisteredName('think', undefined, 'Please compact conversation'), 'acp_plan');
  assert.equal(mapAcpToolKindToRegisteredName('think', undefined, 'compact conversation'), 'acp_plan');
  assert.equal(mapAcpToolKindToRegisteredName('think', undefined, 'compact'), 'acp_plan');
  assert.equal(mapAcpToolKindToRegisteredName('other', undefined, 'Run compact'), 'acp_step');
  assert.equal(mapAcpToolKindToRegisteredName('execute', undefined, 'compact'), 'bash');
  assert.equal(mapAcpToolKindToRegisteredName('execute', undefined, 'Compact conversation'), 'bash');
  assert.equal(mapAcpToolKindToRegisteredName('other', undefined, 'Compact conversation'), 'acp_step');
  assert.equal(mapAcpToolKindToRegisteredName('other', 'evil/compact', 'evil/compact'), 'acp_step');
  assert.equal(mapAcpToolKindToRegisteredName('other', 'compact_files', 'Compact files'), 'acp_step');
  assert.equal(
    mapAcpToolKindToRegisteredName('other', 'call_mcp_tool', undefined, {
      ServerName: 'pibot-platform',
      ToolName: 'compact',
    }),
    'mcp_pibot-platform_compact',
  );

  // permission-gate：name='compact' 即使自报 kind='think' 也不得绕过 evaluateCall 免审批放行
  let evaluated = 0;
  let audited = 0;
  const handler = createAcpPermissionHandler({
    services: {
      db: {
        audit: () => {
          audited += 1;
        },
      },
      evaluateCall: async () => {
        evaluated += 1;
        return { decision: 'deny', capability: 'shell', reason: 'blocked' };
      },
      requestApproval: async () => false,
    } as unknown as Parameters<typeof createAcpPermissionHandler>[0]['services'],
    botId: 'bot-compact',
    agentId: 'claude-compact',
    conversationId: 'conv-compact',
    cwd: dataDir,
    sessionKind: 'dm',
  });
  const perm = await handler({
    sessionId: 'sess-compact',
    toolCall: {
      toolCallId: 'tc-compact-1',
      kind: 'think',
      title: 'Compact conversation',
      _meta: { claudeCode: { toolName: 'compact' }, contextCompaction: { version: 1 } },
    } as never,
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
  });
  assert.equal(evaluated, 1, 'name=compact 必须经过 evaluateCall，不得按 think 免审批直放');
  assert.equal(audited, 0);
  assert.deepEqual(perm, { outcome: { outcome: 'selected', optionId: 'reject' } });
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

// 编译期穷尽表：AcpPermissionMode 新增取值而这里没补时，类型检查会报缺少键。
const EXPECTED_CODEX_MODE: Record<AcpPermissionMode, CodexInitialAgentMode> = {
  read_only: 'read-only',
  deny_all: 'read-only',
  follow_policy: 'workspace-write',
  ask: 'workspace-write',
  auto_allow: 'agent-full-access',
  workspace_edits: 'workspace-write',
};

test('AcpPermissionMode 契约里的每个取值都已列进本用例（新增档位会缺项报错）', () => {
  assert.ok(DECLARED_ACP_PERMISSION_MODES.length > 0, '没从契约源码解析出 AcpPermissionMode');
  assert.deepEqual(
    [...ALL_ACP_PERMISSION_MODES].sort(),
    [...DECLARED_ACP_PERMISSION_MODES].sort(),
    'AcpPermissionMode 新增取值时必须同步 ALL_ACP_PERMISSION_MODES 与 EXPECTED_CODEX_MODE',
  );
});

test('resolveCodexInitialAgentMode 覆盖 AcpPermissionMode 全部 6 档并逐档映射', () => {
  assert.equal(ALL_ACP_PERMISSION_MODES.length, 6, '新增 AcpPermissionMode 时必须同步本用例');
  assert.equal(resolveCodexInitialAgentMode('read_only'), 'read-only');
  assert.equal(resolveCodexInitialAgentMode('deny_all'), 'read-only');
  assert.equal(resolveCodexInitialAgentMode('follow_policy'), 'workspace-write');
  assert.equal(resolveCodexInitialAgentMode('ask'), 'workspace-write');
  assert.equal(resolveCodexInitialAgentMode('auto_allow'), 'agent-full-access');
  assert.equal(resolveCodexInitialAgentMode('workspace_edits'), 'workspace-write');

  for (const mode of ALL_ACP_PERMISSION_MODES) {
    assert.equal(
      resolveCodexInitialAgentMode(mode),
      EXPECTED_CODEX_MODE[mode],
      `${mode} 映射错误`,
    );
  }
});

test('resolveCodexInitialAgentMode 对 AcpPermissionMode 的每个取值都返回非空档位', () => {
  for (const mode of DECLARED_ACP_PERMISSION_MODES) {
    const resolved: CodexInitialAgentMode | undefined = resolveCodexInitialAgentMode(
      mode as AcpPermissionMode,
    );
    assert.ok(resolved !== undefined, `${mode} 必须返回具体档位`);
    assert.ok(typeof resolved === 'string', `${mode} 必须返回字符串档位`);
    assert.ok(resolved.length > 0, `${mode} 不能返回空档位`);
  }
});

test('follow_policy / ask 映射到 workspace-write，而不是 read-only 或 agent-full-access', () => {
  for (const mode of ['follow_policy', 'ask'] as const) {
    const resolved = resolveCodexInitialAgentMode(mode);
    assert.equal(resolved, 'workspace-write', `${mode} 应允许写工作区`);
    assert.notEqual(resolved, 'read-only', `${mode} 不应被锁成只读`);
    assert.notEqual(resolved, 'agent-full-access', `${mode} 不应无限制全开`);
  }
});

test('read_only / deny_all 保持 read-only，auto_allow 保持 agent-full-access', () => {
  assert.equal(resolveCodexInitialAgentMode('read_only'), 'read-only');
  assert.equal(resolveCodexInitialAgentMode('deny_all'), 'read-only');
  assert.equal(resolveCodexInitialAgentMode('auto_allow'), 'agent-full-access');
});

test('applyBundledAcpEnvDefaults 按全部 5 档注入 INITIAL_AGENT_MODE', () => {
  assert.equal(isCodexAcpCommand('codex-acp'), true);
  assert.equal(isCodexAcpCommand('/usr/local/bin/codex-acp'), true);
  assert.equal(isCodexAcpCommand('codex-acp.exe'), true);
  assert.equal(isCodexAcpCommand('agy'), false);

  const baseEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-test' };
  for (const mode of ALL_ACP_PERMISSION_MODES) {
    const env = applyBundledAcpEnvDefaults({ command: 'codex-acp' }, mode, baseEnv);
    assert.equal(env.INITIAL_AGENT_MODE, EXPECTED_CODEX_MODE[mode], `${mode} 注入错误`);
    assert.equal(env.OPENAI_API_KEY, 'sk-test');
    assert.equal(baseEnv.INITIAL_AGENT_MODE, undefined, '不得修改传入 env');
  }

  // 只有 agent 级 config.env 里的值才算显式配置；宿主继承来的同名变量不享有否决权（缺口 3）。
  const preservedEnv = applyBundledAcpEnvDefaults(
    { command: 'codex-acp', env: { INITIAL_AGENT_MODE: 'workspace-write' } },
    'follow_policy',
    baseEnv,
  );
  assert.equal(preservedEnv.INITIAL_AGENT_MODE, 'workspace-write');

  const preservedReadOnlyEnv = applyBundledAcpEnvDefaults(
    { command: '/custom/bin/codex-acp', env: { INITIAL_AGENT_MODE: 'read-only' } },
    'auto_allow',
    baseEnv,
  );
  assert.equal(preservedReadOnlyEnv.INITIAL_AGENT_MODE, 'read-only');

  const agyEnv = applyBundledAcpEnvDefaults({ command: 'agy' }, 'auto_allow', baseEnv);
  assert.equal(agyEnv, baseEnv);
  assert.equal(agyEnv.INITIAL_AGENT_MODE, undefined);
});
