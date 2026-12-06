import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-codex-'));
process.env.PI_BOT_DATA = process.env.PI_BOT_DATA || dataDir;

const { isBundledCodexCommand, resolveAcpSpawnSpec } = await import(
  '../src/runtime/acp/bundled-command.js'
);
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
