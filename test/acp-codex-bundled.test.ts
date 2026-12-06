import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-codex-'));
process.env.PI_BOT_DATA = process.env.PI_BOT_DATA || dataDir;

const {
  applyBundledAcpEnvDefaults,
  isBundledCodexCommand,
  isCodexAcpCommand,
  resolveAcpSpawnSpec,
  resolveCodexInitialAgentMode,
} = await import('../src/runtime/acp/bundled-command.js');
const { supportsAcpUsageCli } = await import('../src/runtime/acp/protocol-options.js');
const { buildStatusView } = await import('../src/runtime/acp/probe-cache.js');
const { mapAcpToolKindToRegisteredName } = await import('../src/runtime/acp/tool-mapping.js');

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

test('applyBundledAcpEnvDefaults 按 permissionMode 为 codex-acp 注入 INITIAL_AGENT_MODE 并尊重显式覆盖', () => {
  assert.equal(isCodexAcpCommand('codex-acp'), true);
  assert.equal(isCodexAcpCommand('/usr/local/bin/codex-acp'), true);
  assert.equal(isCodexAcpCommand('codex-acp.exe'), true);
  assert.equal(isCodexAcpCommand('agy'), false);

  assert.equal(resolveCodexInitialAgentMode('auto_allow'), 'agent-full-access');
  assert.equal(resolveCodexInitialAgentMode('read_only'), 'read-only');
  assert.equal(resolveCodexInitialAgentMode('deny_all'), 'read-only');

  const baseEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-test' };

  const autoAllowEnv = applyBundledAcpEnvDefaults({ command: 'codex-acp' }, 'auto_allow', baseEnv);
  assert.equal(autoAllowEnv.INITIAL_AGENT_MODE, 'agent-full-access');
  assert.equal(autoAllowEnv.OPENAI_API_KEY, 'sk-test');
  assert.equal(baseEnv.INITIAL_AGENT_MODE, undefined);

  const readOnlyEnv = applyBundledAcpEnvDefaults(
    { command: '/custom/bin/codex-acp' },
    'read_only',
    baseEnv,
  );
  assert.equal(readOnlyEnv.INITIAL_AGENT_MODE, 'read-only');

  const denyAllEnv = applyBundledAcpEnvDefaults({ command: 'codex-acp' }, 'deny_all', baseEnv);
  assert.equal(denyAllEnv.INITIAL_AGENT_MODE, 'read-only');

  const explicitEnv: NodeJS.ProcessEnv = { ...baseEnv, INITIAL_AGENT_MODE: 'workspace-write' };
  const preservedEnv = applyBundledAcpEnvDefaults(
    { command: 'codex-acp' },
    'auto_allow',
    explicitEnv,
  );
  assert.equal(preservedEnv.INITIAL_AGENT_MODE, 'workspace-write');

  const agyEnv = applyBundledAcpEnvDefaults({ command: 'agy' }, 'auto_allow', baseEnv);
  assert.equal(agyEnv, baseEnv);
  assert.equal(agyEnv.INITIAL_AGENT_MODE, undefined);
});
