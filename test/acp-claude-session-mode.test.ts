import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { AcpPermissionMode } from '../src/contracts/acp.js';
import type { SecurityPreset } from '../src/contracts/settings.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-claude-mode-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { AcpClientManager, AcpClientError, isClaudeAcpCommand } = await import(
  '../src/runtime/acp-manager.js'
);
const { isClaudeAcpInit } = await import('../src/runtime/acp/protocol-options.js');
const {
  isClaudeAcpEngine,
  parseSessionModeState,
  resolveClaudeTargetSessionMode,
} = await import('../src/runtime/acp/manager/session-mode.js');

const sdkUrl = import.meta.resolve('@agentclientprotocol/sdk/unstable');
const fakeScript = path.join(testDir, 'fake-claude-acp.mjs');

fs.writeFileSync(
  fakeScript,
  `
import fs from 'node:fs';
import { Readable, Writable } from 'node:stream';
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  agent,
  ndJsonStream,
} from ${JSON.stringify(sdkUrl)};

const logFile = process.env.FAKE_LOG_FILE;
const rejectFile = process.env.FAKE_REJECT_MODE_FILE;
const omitModes = process.env.FAKE_OMIT_MODES === '1';
const loadOmitModes = process.env.FAKE_LOAD_OMIT_MODES === '1';
const loadOmitConfig = process.env.FAKE_LOAD_OMIT_CONFIG === '1';
const initialMode = process.env.FAKE_INITIAL_MODE || 'auto';
const availableModeIds = (process.env.FAKE_AVAILABLE_MODES || 'default,acceptEdits,plan,auto,bypassPermissions')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const agentName = process.env.FAKE_AGENT_NAME || '@agentclientprotocol/claude-agent-acp';

let currentMode = initialMode;
const record = (entry) => {
  if (logFile) {
    fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + '\\n', 'utf8');
  }
};
const buildModes = () =>
  omitModes
    ? undefined
    : {
        currentModeId: currentMode,
        availableModes: availableModeIds.map((id) => ({ id, name: id })),
      };
const defaultConfigOptions = [
  {
    id: 'model',
    name: 'Model',
    type: 'select',
    currentValue: 'claude-sonnet',
    options: [{ value: 'claude-sonnet', name: 'Claude Sonnet' }],
  },
];

const app = agent({ name: agentName })
  .onRequest(AGENT_METHODS.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: agentName, version: '0.117.1' },
    agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
  }))
  .onRequest(AGENT_METHODS.session_new, async () => {
    const modes = buildModes();
    record({ op: 'session/new', currentMode, hasModes: Boolean(modes) });
    return {
      sessionId: 'sess-new-' + process.pid,
      configOptions: defaultConfigOptions,
      ...(modes ? { modes } : {}),
    };
  })
  .onRequest(AGENT_METHODS.session_load, async (ctx) => {
    const modes = loadOmitModes ? undefined : buildModes();
    const configOptions = loadOmitConfig ? undefined : defaultConfigOptions;
    record({ op: 'session/load', sessionId: ctx.params.sessionId, currentMode, hasModes: Boolean(modes) });
    return {
      ...(configOptions ? { configOptions } : {}),
      ...(modes ? { modes } : {}),
    };
  })
  .onRequest(AGENT_METHODS.session_close, async () => ({}))
  .onRequest(AGENT_METHODS.session_set_mode, async (ctx) => {
    const target = ctx.params.modeId;
    record({ op: 'session/set_mode', modeId: target, prevMode: currentMode });
    if (rejectFile && fs.existsSync(rejectFile)) {
      const denyMode = fs.readFileSync(rejectFile, 'utf8').trim();
      if (denyMode === '*' || denyMode === target) {
        throw new Error('set_mode rejected for ' + target);
      }
    }
    currentMode = target;
    await ctx.client.notify(CLIENT_METHODS.session_update, {
      sessionId: ctx.params.sessionId,
      update: { sessionUpdate: 'current_mode_update', currentModeId: target },
    });
    return {};
  })
  .onNotification(AGENT_METHODS.session_cancel, async () => {})
  .onRequest(AGENT_METHODS.session_prompt, async (ctx) => {
    const text = ctx.params.prompt
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\\n');
    let permissionOutcome = 'skipped';
    if (currentMode === 'default' && text.includes('TRY_WRITE')) {
      const perm = await ctx.client.request(CLIENT_METHODS.session_request_permission, {
        sessionId: ctx.params.sessionId,
        toolCall: {
          toolCallId: 'tc-1',
          kind: 'execute',
          title: 'Write file via bash',
          rawInput: { command: 'echo hi > out.txt' },
        },
        options: [
          { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
          { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
        ],
      });
      permissionOutcome = perm?.outcome?.outcome === 'selected' ? perm.outcome.optionId : 'cancelled';
    }
    record({ op: 'session/prompt', text, mode: currentMode, permissionOutcome });

    if (text.includes('DRIFT_TO_ACCEPT_EDITS')) {
      currentMode = 'acceptEdits';
      await ctx.client.notify(CLIENT_METHODS.session_update, {
        sessionId: ctx.params.sessionId,
        update: { sessionUpdate: 'current_mode_update', currentModeId: 'acceptEdits' },
      });
    }

    await ctx.client.notify(CLIENT_METHODS.session_update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: \`mode=\${currentMode};perm=\${permissionOutcome}\` },
      },
    });
    return { stopReason: 'end_turn' };
  });

app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`,
  'utf8',
);

const cfgPath = path.join(testDir, 'acp-claude.json');
const manager = new AcpClientManager({ probeTimeoutMs: 5000, sessionCreateTimeoutMs: 5000 });

after(async () => {
  await manager.closeAll();
  fs.rmSync(testDir, { recursive: true, force: true });
});

type LoggedEvent = {
  pid: number;
  op: string;
  modeId?: string;
  prevMode?: string;
  mode?: string;
  text?: string;
  permissionOutcome?: string;
};

function readLog(file: string): LoggedEvent[] {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').map((line) => JSON.parse(line) as LoggedEvent);
}

function makeDenyPermissionHandler() {
  let requests = 0;
  return {
    count: () => requests,
    handler: async (params: { options?: Array<{ optionId: string; kind: string }> }) => {
      requests += 1;
      const reject = params.options?.find((opt) => opt.kind === 'reject_once') ?? params.options?.[0];
      return {
        outcome: reject
          ? { outcome: 'selected' as const, optionId: reject.optionId }
          : { outcome: 'cancelled' as const },
      };
    },
  };
}

function registerAgent(
  id: string,
  env: Record<string, string>,
  permissionMode: AcpPermissionMode = 'follow_policy',
) {
  manager.upsertAgent(
    id,
    {
      name: id,
      command: process.execPath,
      args: [fakeScript],
      env,
      cwd: workspaceDir,
      permissionMode,
    },
    cfgPath,
  );
}

test('isClaudeAcpCommand / isClaudeAcpInit / isClaudeAcpEngine match Claude ACP only', () => {
  assert.equal(isClaudeAcpCommand('cc-remote'), true);
  assert.equal(isClaudeAcpCommand('/opt/plugin-data/cc-remote/bin/v0.2.1/cc-remote'), true);
  assert.equal(isClaudeAcpCommand('cc-remote.exe'), true);
  assert.equal(isClaudeAcpCommand('claude-agent-acp'), true);
  assert.equal(isClaudeAcpCommand('/opt/homebrew/bin/claude-agent-acp.cmd'), true);
  assert.equal(isClaudeAcpCommand('codex-acp'), false);
  assert.equal(isClaudeAcpCommand('codebuddy'), false);
  assert.equal(isClaudeAcpCommand('agy'), false);

  assert.equal(isClaudeAcpInit({ protocolVersion: 1, agentInfo: { name: '@agentclientprotocol/claude-agent-acp', version: '0.117.1' } }), true);
  assert.equal(isClaudeAcpInit({ protocolVersion: 1, agentInfo: { name: 'cc-remote', version: '0.2.1' } }), true);
  assert.equal(isClaudeAcpInit({ protocolVersion: 1, agentInfo: { name: 'bridge', title: 'CC-Remote', version: '1' } }), true);
  assert.equal(isClaudeAcpInit({ protocolVersion: 1, agentInfo: { name: 'codex-acp', version: '2.13' } }), false);
  assert.equal(isClaudeAcpInit({ protocolVersion: 1, agentInfo: { name: 'other-agent', version: '1' } }), false);

  assert.equal(
    isClaudeAcpEngine(process.execPath, {
      protocolVersion: 1,
      agentInfo: { name: '@agentclientprotocol/claude-agent-acp', version: '0.117.1' },
    }),
    true,
  );
  assert.equal(
    isClaudeAcpEngine('cc-remote', { protocolVersion: 1, agentInfo: { name: 'custom', version: '1' } }),
    true,
  );
  assert.equal(
    isClaudeAcpEngine(process.execPath, { protocolVersion: 1, agentInfo: { name: 'custom', version: '1' } }),
    false,
  );
});

test('resolveClaudeTargetSessionMode covers full permission × preset matrix without mapping readonly to plan or escalating to bypassPermissions', () => {
  const autoModes = parseSessionModeState({
    currentModeId: 'auto',
    availableModes: [
      { id: 'default', name: 'Manual' },
      { id: 'acceptEdits', name: 'Accept Edits' },
      { id: 'plan', name: 'Plan' },
      { id: 'auto', name: 'Auto' },
      { id: 'bypassPermissions', name: 'Bypass' },
    ],
  });
  const presets: Array<SecurityPreset | undefined> = [
    undefined,
    'readonly',
    'strict',
    'standard',
    'open',
  ];

  // follow_policy
  assert.equal(resolveClaudeTargetSessionMode('follow_policy', undefined, autoModes), 'default');
  assert.equal(resolveClaudeTargetSessionMode('follow_policy', 'readonly', autoModes), 'default');
  assert.equal(resolveClaudeTargetSessionMode('follow_policy', 'strict', autoModes), 'default');
  assert.equal(resolveClaudeTargetSessionMode('follow_policy', 'standard', autoModes), 'default');
  assert.equal(
    resolveClaudeTargetSessionMode('follow_policy', 'open', autoModes, { hasTightenedRules: true }),
    'default',
  );
  assert.equal(
    resolveClaudeTargetSessionMode('follow_policy', 'open', autoModes, { hasTightenedRules: false }),
    'auto',
  );

  // Engine modes depending on permission requests always map to default
  for (const engineMode of ['read_only', 'deny_all', 'ask', 'workspace_edits'] as AcpPermissionMode[]) {
    for (const preset of presets) {
      assert.equal(
        resolveClaudeTargetSessionMode(engineMode, preset, autoModes),
        'default',
        `${engineMode} + ${String(preset)} must map to default`,
      );
    }
  }

  // auto_allow preserves initial mode (never proactively bypassPermissions)
  for (const preset of presets) {
    assert.equal(resolveClaudeTargetSessionMode('auto_allow', preset, autoModes), 'auto');
  }

  // Missing default mode or absent modes skips switching
  const noDefault = parseSessionModeState({
    currentModeId: 'auto',
    availableModes: [
      { id: 'auto', name: 'Auto' },
      { id: 'bypassPermissions', name: 'Bypass' },
    ],
  });
  assert.equal(resolveClaudeTargetSessionMode('follow_policy', 'readonly', noDefault), undefined);
  assert.equal(resolveClaudeTargetSessionMode('follow_policy', 'readonly', undefined), undefined);
});

test('E2E initial auto: tightened presets and omitted preset switch to default before prompt and trigger permission requests', async () => {
  const cases: Array<{
    name: string;
    permissionMode: AcpPermissionMode;
    preset?: SecurityPreset;
    hasTightened?: boolean;
    expectedMode: 'default' | 'auto';
    expectedSetModes: string[];
    expectedPermCount: number;
  }> = [
    {
      name: 'follow_readonly',
      permissionMode: 'follow_policy',
      preset: 'readonly',
      expectedMode: 'default',
      expectedSetModes: ['default'],
      expectedPermCount: 1,
    },
    {
      name: 'follow_strict',
      permissionMode: 'follow_policy',
      preset: 'strict',
      expectedMode: 'default',
      expectedSetModes: ['default'],
      expectedPermCount: 1,
    },
    {
      name: 'follow_standard',
      permissionMode: 'follow_policy',
      preset: 'standard',
      expectedMode: 'default',
      expectedSetModes: ['default'],
      expectedPermCount: 1,
    },
    {
      name: 'follow_open_tightened',
      permissionMode: 'follow_policy',
      preset: 'open',
      hasTightened: true,
      expectedMode: 'default',
      expectedSetModes: ['default'],
      expectedPermCount: 1,
    },
    {
      name: 'follow_omitted_preset',
      permissionMode: 'follow_policy',
      expectedMode: 'default',
      expectedSetModes: ['default'],
      expectedPermCount: 1,
    },
    {
      name: 'follow_open',
      permissionMode: 'follow_policy',
      preset: 'open',
      hasTightened: false,
      expectedMode: 'auto',
      expectedSetModes: [],
      expectedPermCount: 0,
    },
    {
      name: 'engine_auto_allow',
      permissionMode: 'auto_allow',
      preset: 'readonly',
      expectedMode: 'auto',
      expectedSetModes: [],
      expectedPermCount: 0,
    },
    {
      name: 'engine_workspace_edits',
      permissionMode: 'workspace_edits',
      preset: 'open',
      expectedMode: 'default',
      expectedSetModes: ['default'],
      expectedPermCount: 1,
    },
  ];

  for (const item of cases) {
    const logFile = path.join(testDir, `matrix-${item.name}.jsonl`);
    const agentId = `claude-${item.name}`;
    registerAgent(agentId, { FAKE_LOG_FILE: logFile, FAKE_INITIAL_MODE: 'auto' }, item.permissionMode);
    const perm = makeDenyPermissionHandler();
    const res = await manager.runPrompt({
      agentId,
      prompt: 'TRY_WRITE',
      cwd: workspaceDir,
      customPath: cfgPath,
      sessionScope: item.name,
      ...(item.preset ? { effectiveSecurityPreset: item.preset } : {}),
      ...(item.hasTightened !== undefined ? { hasTightenedSecurityRules: item.hasTightened } : {}),
      onPermissionRequest: perm.handler,
    });
    const events = readLog(logFile);
    const setModes = events.filter((e) => e.op === 'session/set_mode').map((e) => e.modeId);
    const prompts = events.filter((e) => e.op === 'session/prompt');
    assert.deepEqual(setModes, item.expectedSetModes, `${item.name} set_mode mismatch`);
    assert.equal(prompts.length, 1, `${item.name} should run exactly one prompt`);
    assert.equal(prompts[0]?.mode, item.expectedMode, `${item.name} prompt mode mismatch`);
    assert.equal(perm.count(), item.expectedPermCount, `${item.name} permission request count mismatch`);
    if (item.expectedPermCount === 1) {
      assert.equal(res.text, 'mode=default;perm=reject');
    } else {
      assert.equal(res.text, 'mode=auto;perm=skipped');
    }
  }
});

test('E2E warm session hot-switch open -> readonly -> strict -> open -> open(tightened) -> open reuses process and restores initial mode', async () => {
  const logFile = path.join(testDir, 'warm-switch.jsonl');
  registerAgent('claude-warm', { FAKE_LOG_FILE: logFile, FAKE_INITIAL_MODE: 'auto' });
  const perm = makeDenyPermissionHandler();

  const t1 = await manager.runPrompt({
    agentId: 'claude-warm',
    prompt: 'TRY_WRITE #1',
    cwd: workspaceDir,
    customPath: cfgPath,
    sessionScope: 'warm-scope',
    effectiveSecurityPreset: 'open',
    hasTightenedSecurityRules: false,
    onPermissionRequest: perm.handler,
  });
  assert.equal(t1.text, 'mode=auto;perm=skipped');

  const t2 = await manager.runPrompt({
    agentId: 'claude-warm',
    sessionId: t1.sessionId,
    prompt: 'TRY_WRITE #2',
    cwd: workspaceDir,
    customPath: cfgPath,
    sessionScope: 'warm-scope',
    effectiveSecurityPreset: 'readonly',
    hasTightenedSecurityRules: true,
    onPermissionRequest: perm.handler,
  });
  assert.equal(t2.text, 'mode=default;perm=reject');

  const t3 = await manager.runPrompt({
    agentId: 'claude-warm',
    sessionId: t1.sessionId,
    prompt: 'TRY_WRITE #3',
    cwd: workspaceDir,
    customPath: cfgPath,
    sessionScope: 'warm-scope',
    effectiveSecurityPreset: 'strict',
    hasTightenedSecurityRules: true,
    onPermissionRequest: perm.handler,
  });
  assert.equal(t3.text, 'mode=default;perm=reject');

  const t4 = await manager.runPrompt({
    agentId: 'claude-warm',
    sessionId: t1.sessionId,
    prompt: 'TRY_WRITE #4',
    cwd: workspaceDir,
    customPath: cfgPath,
    sessionScope: 'warm-scope',
    effectiveSecurityPreset: 'open',
    hasTightenedSecurityRules: false,
    onPermissionRequest: perm.handler,
  });
  assert.equal(t4.text, 'mode=auto;perm=skipped');

  const t5 = await manager.runPrompt({
    agentId: 'claude-warm',
    sessionId: t1.sessionId,
    prompt: 'TRY_WRITE #5',
    cwd: workspaceDir,
    customPath: cfgPath,
    sessionScope: 'warm-scope',
    effectiveSecurityPreset: 'open',
    hasTightenedSecurityRules: true,
    onPermissionRequest: perm.handler,
  });
  assert.equal(t5.text, 'mode=default;perm=reject');

  const t6 = await manager.runPrompt({
    agentId: 'claude-warm',
    sessionId: t1.sessionId,
    prompt: 'TRY_WRITE #6',
    cwd: workspaceDir,
    customPath: cfgPath,
    sessionScope: 'warm-scope',
    effectiveSecurityPreset: 'open',
    hasTightenedSecurityRules: false,
    onPermissionRequest: perm.handler,
  });
  assert.equal(t6.text, 'mode=auto;perm=skipped');

  const events = readLog(logFile);
  const pids = new Set(events.map((e) => e.pid));
  assert.equal(pids.size, 1, 'warm session must not restart process when switching presets');
  assert.deepEqual(
    events.filter((e) => e.op === 'session/set_mode').map((e) => e.modeId),
    ['default', 'auto', 'default', 'auto'],
  );
  assert.equal(perm.count(), 3);
});

test('E2E session/load (direct and learnSessionConfig fallback) syncs mode to default before prompt', async () => {
  for (const variant of ['direct', 'learn-fallback'] as const) {
    const logFile = path.join(testDir, `load-${variant}.jsonl`);
    const agentId = `claude-load-${variant}`;
    registerAgent(agentId, {
      FAKE_LOG_FILE: logFile,
      FAKE_INITIAL_MODE: 'auto',
      ...(variant === 'learn-fallback' ? { FAKE_LOAD_OMIT_MODES: '1', FAKE_LOAD_OMIT_CONFIG: '1' } : {}),
    });
    const perm = makeDenyPermissionHandler();
    const res = await manager.runPrompt({
      agentId,
      sessionId: `stored-${variant}`,
      prompt: 'TRY_WRITE',
      cwd: workspaceDir,
      customPath: cfgPath,
      sessionScope: `scope-${variant}`,
      effectiveSecurityPreset: 'readonly',
      onPermissionRequest: perm.handler,
    });
    assert.equal(res.text, 'mode=default;perm=reject');
    const events = readLog(logFile);
    assert.ok(events.some((e) => e.op === 'session/load'));
    assert.deepEqual(
      events.filter((e) => e.op === 'session/set_mode').map((e) => e.modeId),
      ['default'],
    );
    assert.equal(perm.count(), 1);
  }
});

test('E2E current_mode_update notification updates tracked mode and suppresses bogus unconsumed notice', async () => {
  const logFile = path.join(testDir, 'mode-update.jsonl');
  registerAgent('claude-mode-update', { FAKE_LOG_FILE: logFile, FAKE_INITIAL_MODE: 'auto' });
  const notices: string[] = [];

  const t1 = await manager.runPrompt({
    agentId: 'claude-mode-update',
    prompt: 'DRIFT_TO_ACCEPT_EDITS',
    cwd: workspaceDir,
    customPath: cfgPath,
    sessionScope: 'drift-scope',
    effectiveSecurityPreset: 'readonly',
    onUpdate: (ev) => {
      if (ev.type === 'notice') notices.push(ev.variant);
    },
  });
  assert.equal(t1.text, 'mode=acceptEdits;perm=skipped');
  assert.equal(notices.includes('current_mode_update'), false);

  await manager.runPrompt({
    agentId: 'claude-mode-update',
    sessionId: t1.sessionId,
    prompt: 'TRY_WRITE',
    cwd: workspaceDir,
    customPath: cfgPath,
    sessionScope: 'drift-scope',
    effectiveSecurityPreset: 'readonly',
    onPermissionRequest: makeDenyPermissionHandler().handler,
  });

  const events = readLog(logFile);
  assert.deepEqual(
    events.filter((e) => e.op === 'session/set_mode').map((e) => e.modeId),
    ['default', 'default'],
  );
  assert.deepEqual(
    events.filter((e) => e.op === 'session/prompt').map((e) => e.mode),
    ['default', 'default'],
  );
});

test('E2E set_mode failure to default aborts turn without running prompt; restore failure stays safely in default', async () => {
  const logFailNew = path.join(testDir, 'fail-new.jsonl');
  const rejectNewFile = path.join(testDir, 'reject-new.txt');
  fs.writeFileSync(rejectNewFile, 'default', 'utf8');
  registerAgent('claude-fail-new', {
    FAKE_LOG_FILE: logFailNew,
    FAKE_REJECT_MODE_FILE: rejectNewFile,
    FAKE_INITIAL_MODE: 'auto',
  });

  await assert.rejects(
    () =>
      manager.runPrompt({
        agentId: 'claude-fail-new',
        prompt: 'TRY_WRITE',
        cwd: workspaceDir,
        customPath: cfgPath,
        sessionScope: 'fail-new',
        effectiveSecurityPreset: 'readonly',
      }),
    (err: unknown) =>
      err instanceof AcpClientError &&
      err.code === 'permission_mode' &&
      err.message.includes('default'),
  );
  assert.equal(
    readLog(logFailNew).filter((e) => e.op === 'session/prompt').length,
    0,
    'prompt must not execute when switching to default failed',
  );

  const logFailWarm = path.join(testDir, 'fail-warm.jsonl');
  const rejectWarmFile = path.join(testDir, 'reject-warm.txt');
  registerAgent('claude-fail-warm', {
    FAKE_LOG_FILE: logFailWarm,
    FAKE_REJECT_MODE_FILE: rejectWarmFile,
    FAKE_INITIAL_MODE: 'auto',
  });

  const t1 = await manager.runPrompt({
    agentId: 'claude-fail-warm',
    prompt: 'INIT_OPEN',
    cwd: workspaceDir,
    customPath: cfgPath,
    sessionScope: 'fail-warm',
    effectiveSecurityPreset: 'open',
    hasTightenedSecurityRules: false,
  });
  fs.writeFileSync(rejectWarmFile, 'default', 'utf8');

  for (let i = 0; i < 2; i += 1) {
    await assert.rejects(
      () =>
        manager.runPrompt({
          agentId: 'claude-fail-warm',
          sessionId: t1.sessionId,
          prompt: 'MUST_NOT_RUN',
          cwd: workspaceDir,
          customPath: cfgPath,
          sessionScope: 'fail-warm',
          effectiveSecurityPreset: 'readonly',
        }),
      (err: unknown) => err instanceof AcpClientError && err.code === 'permission_mode',
    );
  }
  assert.equal(
    readLog(logFailWarm).filter((e) => e.op === 'session/prompt').length,
    1,
    'warm session must keep refusing readonly turns while stuck in auto',
  );

  // Restore-to-auto failure should NOT fail the turn; it stays safely on default.
  fs.unlinkSync(rejectWarmFile);
  const tOk = await manager.runPrompt({
    agentId: 'claude-fail-warm',
    sessionId: t1.sessionId,
    prompt: 'SWITCH_TO_DEFAULT_OK',
    cwd: workspaceDir,
    customPath: cfgPath,
    sessionScope: 'fail-warm',
    effectiveSecurityPreset: 'readonly',
  });
  assert.equal(tOk.text, 'mode=default;perm=skipped');

  fs.writeFileSync(rejectWarmFile, 'auto', 'utf8');
  const tRestoreFail = await manager.runPrompt({
    agentId: 'claude-fail-warm',
    sessionId: t1.sessionId,
    prompt: 'TRY_WRITE',
    cwd: workspaceDir,
    customPath: cfgPath,
    sessionScope: 'fail-warm',
    effectiveSecurityPreset: 'open',
    hasTightenedSecurityRules: false,
    onPermissionRequest: makeDenyPermissionHandler().handler,
  });
  assert.equal(tRestoreFail.text, 'mode=default;perm=reject');
});

test('E2E non-Claude engine, Claude without modes, Claude without default mode, and legacy default Claude send no extra set_mode', async () => {
  const scenarios = [
    {
      id: 'non-claude-auto',
      env: { FAKE_AGENT_NAME: 'some-other-acp', FAKE_INITIAL_MODE: 'auto' },
      presets: ['readonly' as SecurityPreset],
    },
    {
      id: 'claude-no-modes',
      env: { FAKE_OMIT_MODES: '1', FAKE_INITIAL_MODE: 'auto' },
      presets: ['readonly' as SecurityPreset],
    },
    {
      id: 'claude-no-default',
      env: { FAKE_AVAILABLE_MODES: 'auto,bypassPermissions', FAKE_INITIAL_MODE: 'auto' },
      presets: ['readonly' as SecurityPreset],
    },
    {
      id: 'claude-legacy-default',
      env: { FAKE_INITIAL_MODE: 'default' },
      presets: ['readonly', 'strict', 'standard', 'open'] as SecurityPreset[],
    },
  ];

  for (const s of scenarios) {
    const logFile = path.join(testDir, `noop-${s.id}.jsonl`);
    registerAgent(s.id, { FAKE_LOG_FILE: logFile, ...s.env });
    let sessionId: string | undefined;
    for (const preset of s.presets) {
      const res = await manager.runPrompt({
        agentId: s.id,
        ...(sessionId ? { sessionId } : {}),
        prompt: 'HELLO',
        cwd: workspaceDir,
        customPath: cfgPath,
        sessionScope: s.id,
        effectiveSecurityPreset: preset,
      });
      sessionId = res.sessionId;
    }
    const setModes = readLog(logFile).filter((e) => e.op === 'session/set_mode');
    assert.equal(setModes.length, 0, `${s.id} must not send any session/set_mode requests`);
  }
});
