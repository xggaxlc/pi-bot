import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { AcpPermissionMode } from '../src/contracts/acp.js';
import type { SecurityPreset } from '../src/contracts/settings.js';

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-sec-align-'));
const dataDir = path.join(testRoot, 'data');
const workspaceDir = path.join(testRoot, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });
process.env.PI_BOT_DATA = dataDir;

const {
  computeAcpLaunchPermissionKey,
  resolveEffectiveAcpLaunchPermissionMode,
} = await import('../src/runtime/acp/bundled-command.js');
const { WarmSessionPool } = await import('../src/runtime/acp/process-pool.js');
const { createAcpPermissionHandler } = await import('../src/runtime/acp/permission-gate.js');
const { saveAcpConfig } = await import('../src/domain/acp-config.js');
const { SECURITY_PRESETS } = await import('../src/domain/security.js');
const { PATHS } = await import('../src/config.js');

after(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

test('resolveEffectiveAcpLaunchPermissionMode aligns only follow_policy to Bot effective preset', () => {
  assert.equal(resolveEffectiveAcpLaunchPermissionMode('follow_policy', 'readonly'), 'read_only');
  assert.equal(resolveEffectiveAcpLaunchPermissionMode('follow_policy', 'strict'), 'follow_policy');
  assert.equal(resolveEffectiveAcpLaunchPermissionMode('follow_policy', 'standard'), 'follow_policy');
  assert.equal(resolveEffectiveAcpLaunchPermissionMode('follow_policy', 'open'), 'auto_allow');
  assert.equal(
    resolveEffectiveAcpLaunchPermissionMode('follow_policy', 'open', { hasTightenedRules: true }),
    'follow_policy',
  );
  assert.equal(
    resolveEffectiveAcpLaunchPermissionMode('follow_policy', 'readonly', { hasTightenedRules: true }),
    'read_only',
  );
  assert.equal(resolveEffectiveAcpLaunchPermissionMode('follow_policy', undefined), 'follow_policy');

  // Engine ceilings and legacy overrides ALWAYS win over Bot preset (including YOLO/`open`).
  const nonFollow: AcpPermissionMode[] = ['read_only', 'deny_all', 'ask', 'auto_allow', 'workspace_edits'];
  const presets: SecurityPreset[] = ['readonly', 'strict', 'standard', 'open'];
  for (const engineMode of nonFollow) {
    for (const botPreset of presets) {
      assert.equal(resolveEffectiveAcpLaunchPermissionMode(engineMode, botPreset), engineMode);
    }
  }
});

test('computeAcpLaunchPermissionKey isolates Codex/CodeBuddy drift and stays empty for generic CLIs', () => {
  assert.equal(computeAcpLaunchPermissionKey({ command: 'cc-remote', args: ['acp'] }, 'follow_policy'), '');
  assert.equal(computeAcpLaunchPermissionKey({ command: 'cc-remote', args: ['acp'] }, 'auto_allow'), '');
  assert.equal(computeAcpLaunchPermissionKey({ command: 'agy', args: ['acp'] }, 'read_only'), '');

  assert.equal(computeAcpLaunchPermissionKey({ command: 'codex-acp' }, 'read_only'), 'codex:read-only');
  assert.equal(computeAcpLaunchPermissionKey({ command: 'codex-acp' }, 'follow_policy'), 'codex:workspace-write');
  assert.equal(computeAcpLaunchPermissionKey({ command: 'codex-acp' }, 'auto_allow'), 'codex:agent-full-access');
  assert.equal(
    computeAcpLaunchPermissionKey({ command: 'codex-acp', env: { INITIAL_AGENT_MODE: 'agent' } }, 'auto_allow'),
    'codex:agent',
  );
  assert.equal(
    computeAcpLaunchPermissionKey({ command: 'codex-acp', env: { INITIAL_AGENT_MODE: '  permission-profile:my-prof  ' } }, 'auto_allow'),
    'codex:permission-profile:my-prof',
  );
  assert.equal(
    computeAcpLaunchPermissionKey({ command: 'codex-acp', env: { INITIAL_AGENT_MODE: 'invalid_mode' } }, 'read_only'),
    'codex:read-only',
  );

  assert.equal(computeAcpLaunchPermissionKey({ command: 'codebuddy', args: ['--acp'] }, 'read_only'), 'codebuddy:plan');
  assert.equal(computeAcpLaunchPermissionKey({ command: 'codebuddy', args: ['--acp'] }, 'follow_policy'), 'codebuddy:default');
  assert.equal(computeAcpLaunchPermissionKey({ command: 'codebuddy', args: ['--acp'] }, 'auto_allow'), 'codebuddy:bypassPermissions');
  assert.equal(
    computeAcpLaunchPermissionKey({ command: 'codebuddy', args: ['--acp', '-y'] }, 'read_only'),
    'codebuddy:skip-permissions',
  );
  assert.equal(
    computeAcpLaunchPermissionKey({ command: 'codebuddy', args: ['--acp', '--permission-mode', 'acceptEdits'] }, 'auto_allow'),
    'codebuddy:acceptEdits',
  );
  assert.equal(
    computeAcpLaunchPermissionKey({ command: 'codebuddy', args: ['--acp', '--permission-mode', 'bogus'] }, 'read_only'),
    'codebuddy:plan',
  );
});

test('WarmSessionPool.isReusable detects launchPermissionKey drift only when key changes', () => {
  const pool = new WarmSessionPool(60_000, 4, () => 0);
  const fakeEntry = (launchPermissionKey: string) =>
    ({
      key: 'k',
      agentId: 'codex',
      sessionId: 's',
      cwd: workspaceDir,
      connection: { signal: new AbortController().signal },
      child: { exitCode: null },
      launchPermissionKey,
    }) as never;

  assert.equal(pool.isReusable(fakeEntry('codex:workspace-write'), workspaceDir, 'codex:workspace-write'), true);
  assert.equal(pool.isReusable(fakeEntry('codex:workspace-write'), workspaceDir, 'codex:agent-full-access'), false);
  assert.equal(pool.isReusable(fakeEntry('codex:workspace-write'), workspaceDir, 'codex:read-only'), false);
  assert.equal(pool.isReusable(fakeEntry(''), workspaceDir, ''), true);
  // Caller omitting key keeps legacy behavior.
  assert.equal(pool.isReusable(fakeEntry('codex:read-only'), workspaceDir), true);
});

test('createAcpPermissionHandler under follow_policy + readonly allows inside read and denies write/execute', async () => {
  saveAcpConfig({ acpAgents: { 'ro-agent': { command: 'cc-remote', permissionMode: 'follow_policy' } } }, PATHS.acp);
  const audited: Array<{ tool: string; decision: string }> = [];
  const rules = SECURITY_PRESETS.readonly;
  const handler = createAcpPermissionHandler({
    services: {
      db: { audit: (entry: { tool: string; decision: string }) => audited.push(entry) },
      evaluateCall: async ({ tool }: { tool: string }) => {
        if (tool === 'read') return { decision: rules['fs.read.inside'], capability: 'fs.read.inside', reason: 'read' };
        if (tool === 'write') return { decision: rules['fs.write.inside'], capability: 'fs.write.inside', reason: 'write' };
        return { decision: rules.shell, capability: 'shell', reason: 'shell' };
      },
    } as never,
    botId: 'b1',
    agentId: 'ro-agent',
    conversationId: 'c1',
    cwd: workspaceDir,
    sessionKind: 'dm',
    customAcpPath: PATHS.acp,
  });

  const options = [
    { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
    { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
  ];

  const readRes = await handler({
    sessionId: 's1',
    toolCall: { toolCallId: '1', kind: 'read', rawInput: { path: path.join(workspaceDir, 'a.ts') } },
    options,
  });
  assert.deepEqual(readRes, { outcome: { outcome: 'selected', optionId: 'allow' } });

  const writeRes = await handler({
    sessionId: 's1',
    toolCall: { toolCallId: '2', kind: 'edit', rawInput: { path: path.join(workspaceDir, 'a.ts') } },
    options,
  });
  assert.deepEqual(writeRes, { outcome: { outcome: 'selected', optionId: 'reject' } });

  const execRes = await handler({
    sessionId: 's1',
    toolCall: { toolCallId: '3', kind: 'execute', rawInput: { command: 'echo hi' } },
    options,
  });
  assert.deepEqual(execRes, { outcome: { outcome: 'selected', optionId: 'reject' } });
});
