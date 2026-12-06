import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
const sdkEntryUrl = pathToFileURL(createRequire(import.meta.url).resolve('@agentclientprotocol/sdk')).href;

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-manager-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const {
  AcpConfigValidationError,
  filterSafeTerminalAuthEnv,
  isValidAcpAgentId,
  loadAcpConfig,
  normalizeAcpAgentInput,
  saveAcpConfig,
} = await import('../src/domain/acp-config.js');
const { AcpClientError, AcpClientManager } = await import('../src/runtime/acp-manager.js');
const { AcpAuthFlow, AcpAuthHttpError } = await import('../src/runtime/acp-auth.js');

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

after(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

test('acp-config: 校验、原子保存 0o600 权限、环境变量合并与 terminal auth 安全过滤', () => {
  assert.equal(isValidAcpAgentId('antigravity'), true);
  assert.equal(isValidAcpAgentId('agent_1.test-ok'), true);
  assert.equal(isValidAcpAgentId('bad id'), false);
  assert.equal(isValidAcpAgentId('../escape'), false);

  assert.throws(
    () => normalizeAcpAgentInput({ command: '   ' }),
    AcpConfigValidationError,
  );
  assert.throws(
    () => normalizeAcpAgentInput({ command: 'agy\nrm -rf /' }),
    AcpConfigValidationError,
  );

  const created = normalizeAcpAgentInput({
    name: 'Antigravity',
    command: 'agy',
    args: ['acp'],
    env: { GEMINI_API_KEY: 'secret-1', KEEP: 'yes' },
    timeoutSec: 99999,
    permissionMode: 'read_only',
  });
  assert.equal(created.timeoutSec, 3600);
  assert.equal(created.permissionMode, 'read_only');
  assert.deepEqual(created.env, { GEMINI_API_KEY: 'secret-1', KEEP: 'yes' });

  const updated = normalizeAcpAgentInput(
    {
      command: 'agy',
      args: ['acp'],
      unsetEnvKeys: ['KEEP'],
      env: { NEW_VAR: 'v2' },
    },
    created,
  );
  assert.deepEqual(updated.env, { GEMINI_API_KEY: 'secret-1', NEW_VAR: 'v2' });

  const cfgPath = path.join(testDir, 'acp.json');
  saveAcpConfig({ acpAgents: { antigravity: updated } }, cfgPath);
  const stat = fs.statSync(cfgPath);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(loadAcpConfig(cfgPath).acpAgents?.antigravity?.command, 'agy');

  const safeEnv = filterSafeTerminalAuthEnv({
    ACP_INTERACTIVE_LOGIN: '1',
    PATH: '/evil',
    LD_PRELOAD: '/evil.so',
    DYLD_INSERT_LIBRARIES: '/evil.dylib',
    HTTPS_PROXY: 'http://evil',
    NODE_OPTIONS: '--require /evil.js',
  });
  assert.deepEqual(safeEnv, { ACP_INTERACTIVE_LOGIN: '1' });
});

test('AcpClientManager: probeAgent 支持就绪、需授权 (-32000) 与命令缺失', async () => {
  const cfgPath = path.join(testDir, 'acp-probe.json');
  const marker = path.join(testDir, 'auth-probe.marker');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000 });

  manager.upsertAgent(
    'fake-ready',
    {
      name: 'Fake Ready',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
    },
    cfgPath,
  );
  manager.upsertAgent(
    'fake-auth',
    {
      name: 'Fake Auth',
      command: process.execPath,
      args: [fixturePath, '--require-auth', marker],
      cwd: workspaceDir,
    },
    cfgPath,
  );
  manager.upsertAgent(
    'fake-missing',
    {
      name: 'Fake Missing',
      command: 'definitely-not-installed-acp-binary-xyz',
    },
    cfgPath,
  );

  try {
    const ready = await manager.probeAgent('fake-ready', cfgPath);
    assert.equal(ready.connected, true);
    assert.equal(ready.authenticated, true);
    assert.equal(ready.needsAuth, false);
    assert.equal(ready.supportsLogout, true);
    assert.equal(ready.supportsLoadSession, true);
    assert.equal(ready.initialModel, 'gemini-4-neon');
    assert.deepEqual(
      ready.models.map((m) => m.id),
      ['gemini-4-neon', 'gemini-4-hydrogen', 'no-think-model'],
    );
    assert.deepEqual(
      ready.thinkingLevels.map((t) => t.id),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      ready.models.find((m) => m.id === 'gemini-4-neon')?.thinkingLevels?.map((t) => t.id),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      ready.models.find((m) => m.id === 'gemini-4-hydrogen')?.thinkingLevels?.map((t) => t.id),
      ['low', 'medium', 'high'],
    );
    assert.deepEqual(
      ready.models.find((m) => m.id === 'no-think-model')?.thinkingLevels,
      [],
    );

    // Concurrent probes on the same agent deduplicate cleanly
    const [concurrent1, concurrent2] = await Promise.all([
      manager.probeAgent('fake-ready', cfgPath),
      manager.probeAgent('fake-ready', cfgPath),
    ]);
    assert.equal(concurrent1.connected, true);
    assert.equal(concurrent2.connected, true);
    assert.equal(concurrent1.lastCheckedAt, concurrent2.lastCheckedAt);

    const needsAuth = await manager.probeAgent('fake-auth', cfgPath);
    assert.equal(needsAuth.connected, true);
    assert.equal(needsAuth.authenticated, false);
    assert.equal(needsAuth.needsAuth, true);
    assert.equal(needsAuth.authMethods.length, 2);
    assert.equal(needsAuth.authMethods[1]?.type, 'terminal');

    const missing = await manager.probeAgent('fake-missing', cfgPath);
    assert.equal(missing.connected, false);
    assert.equal(missing.authenticated, 'unknown');
    assert.ok(missing.error && missing.error.includes('找不到命令'));
  } finally {
    await manager.closeAll();
  }
});

test('AcpClientManager: runPrompt 流式回调、热会话复用、session/load、权限策略与 AbortSignal 取消', async () => {
  const cfgPath = path.join(testDir, 'acp-run.json');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000 });

  manager.upsertAgent(
    'runner',
    {
      name: 'Runner',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
      env: { ACP_TEST_SECRET: 'tok-ok' },
      permissionMode: 'read_only',
    },
    cfgPath,
  );

  try {
    const streamed: string[] = [];
    const r1 = await manager.runPrompt({
      agentId: 'runner',
      prompt: 'hello ASK_PERMISSION_READ CHECK_ENV',
      cwd: workspaceDir,
      model: 'gemini-4-hydrogen',
      thinkingLevel: 'high',
      customPath: cfgPath,
      onProgress: (chunk) => streamed.push(chunk),
    });
    assert.ok(r1.sessionId.startsWith('sess-'));
    assert.equal(r1.stopReason, 'end_turn');
    assert.ok(r1.text.includes('turn=1'));
    assert.ok(r1.text.includes('model=gemini-4-hydrogen'));
    assert.ok(r1.text.includes('thinking=high'));
    assert.ok(r1.text.includes('perm=allow-1'));
    assert.ok(r1.text.includes('env=tok-ok'));
    assert.ok(streamed.join('').includes('[ACP 工具] Inspecting project'));

    // Warm session reuse increments turn on same process
    const r2 = await manager.runPrompt({
      agentId: 'runner',
      prompt: 'follow-up ASK_PERMISSION_WRITE',
      cwd: workspaceDir,
      sessionId: r1.sessionId,
      customPath: cfgPath,
    });
    assert.equal(r2.sessionId, r1.sessionId);
    assert.ok(r2.text.includes('turn=2'));
    assert.ok(r2.text.includes('perm=reject-1'), 'read_only 模式应拒绝 edit 权限');

    // Evict warm sessions and verify session/load works on fresh process
    await manager.closeSessionsForAgent('runner');
    const r3 = await manager.runPrompt({
      agentId: 'runner',
      prompt: 'after-restart',
      cwd: workspaceDir,
      sessionId: r1.sessionId,
      customPath: cfgPath,
    });
    assert.equal(r3.sessionId, r1.sessionId);
    assert.ok(r3.text.includes('after-restart'));

    // AbortSignal cancels active prompt
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 120);
    await assert.rejects(
      () =>
        manager.runPrompt({
          agentId: 'runner',
          prompt: 'SLEEP_FOR_CANCEL',
          cwd: workspaceDir,
          signal: controller.signal,
          customPath: cfgPath,
        }),
      (err: unknown) => err instanceof AcpClientError && err.code === 'cancelled',
    );
  } finally {
    await manager.closeAll();
  }
});

test('AcpAuthFlow: terminal-login 授权码流程、无效码报错、agent 流程、logout 与注入时钟 TTL 过期', async () => {
  const cfgPath = path.join(testDir, 'acp-auth-flow.json');
  const marker = path.join(testDir, 'auth-flow.marker');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000 });
  let fakeNow = 1_000_000;
  const scheduledCallbacks: Array<() => void> = [];
  const flow = new AcpAuthFlow({
    manager,
    now: () => fakeNow,
    attemptTtlMs: 60_000,
    initialUrlWaitMs: 3000,
    setTimer: ((fn: () => void) => {
      scheduledCallbacks.push(fn);
      return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout,
    clearTimer: (() => {}) as unknown as typeof clearTimeout,
  });

  manager.upsertAgent(
    'agy-fake',
    {
      name: 'Fake AGY',
      command: process.execPath,
      args: [fixturePath, '--require-auth', marker],
      cwd: workspaceDir,
    },
    cfgPath,
  );

  try {
    // 1. Terminal-login flow: extracts URL, submits valid code, transitions to authorized
    const started = await flow.startAuth('agy-fake', 'terminal-login', cfgPath);
    assert.equal(started.status, 'waiting_code');
    assert.equal(started.methodType, 'terminal');
    assert.ok(started.authorizationUrl?.startsWith('https://accounts.google.com/'));

    const submitted = flow.submitCode('agy-fake', started.attemptId, 'VALID-CODE-123');
    assert.equal(submitted.status, 'pending');

    let finalView = flow.getAttempt('agy-fake', started.attemptId);
    for (let i = 0; i < 40 && finalView?.status === 'pending'; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      finalView = flow.getAttempt('agy-fake', started.attemptId);
    }
    assert.equal(finalView?.status, 'authorized');
    assert.equal(finalView?.agentStatus?.authenticated, true);

    // 2. Logout reverts authentication
    const loggedOut = await manager.logoutAgent('agy-fake', cfgPath);
    assert.equal(loggedOut.needsAuth, true);
    assert.equal(loggedOut.authenticated, false);

    // 3. Invalid code yields error state
    const badStart = await flow.startAuth('agy-fake', 'terminal-login', cfgPath);
    assert.equal(badStart.status, 'waiting_code');
    assert.throws(
      () => flow.submitCode('agy-fake', badStart.attemptId, 'line1\nline2'),
      AcpAuthHttpError,
    );
    flow.submitCode('agy-fake', badStart.attemptId, 'WRONG-CODE');
    let badView = flow.getAttempt('agy-fake', badStart.attemptId);
    for (let i = 0; i < 40 && badView?.status === 'pending'; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      badView = flow.getAttempt('agy-fake', badStart.attemptId);
    }
    assert.equal(badView?.status, 'error');

    // 4. Agent-driven auth flow succeeds
    const agentStart = await flow.startAuth('agy-fake', 'oauth-personal', cfgPath);
    let agentView = flow.getAttempt('agy-fake', agentStart.attemptId);
    for (let i = 0; i < 40 && agentView?.status === 'pending'; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      agentView = flow.getAttempt('agy-fake', agentStart.attemptId);
    }
    assert.equal(agentView?.status, 'authorized');

    // 5. Injected clock TTL expiry cleans up pending attempt
    await manager.logoutAgent('agy-fake', cfgPath);
    const expiring = await flow.startAuth('agy-fake', 'terminal-login', cfgPath);
    assert.equal(expiring.status, 'waiting_code');
    fakeNow += 61_000;
    assert.equal(flow.getAttempt('agy-fake', expiring.attemptId), undefined);
  } finally {
    flow.cancelAllAttempts();
    await manager.closeAll();
  }
});

test('AcpClientManager: 切模型动态同步思考等级、降级容错、恢复默认选项与状态回填', async () => {
  const cfgPath = path.join(testDir, 'acp-model-thinking.json');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000 });

  manager.upsertAgent(
    'dynamic-agent',
    {
      name: 'Dynamic Agent',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
    },
    cfgPath,
  );

  try {
    // 1. Run prompt BEFORE probeAgent -> backfills status cache with models and thinkingLevels
    const t1 = await manager.runPrompt({
      agentId: 'dynamic-agent',
      prompt: 'turn one with xhigh',
      cwd: workspaceDir,
      model: 'gemini-4-neon',
      thinkingLevel: 'xhigh',
      customPath: cfgPath,
    });
    assert.ok(t1.text.includes('model=gemini-4-neon'));
    assert.ok(t1.text.includes('thinking=xhigh'));

    const cachedAfterRun = manager.listStatuses(cfgPath).find((a) => a.id === 'dynamic-agent');
    assert.ok(cachedAfterRun);
    assert.equal(cachedAfterRun.authenticated, true);
    assert.deepEqual(
      cachedAfterRun.models.map((m) => m.id),
      ['gemini-4-neon', 'gemini-4-hydrogen', 'no-think-model'],
    );
    assert.deepEqual(
      cachedAfterRun.thinkingLevels.map((t) => t.id),
      ['low', 'medium', 'high', 'xhigh'],
    );

    // 2. Switch to gemini-4-hydrogen (only supports up to high) while requesting xhigh -> downgrades to high cleanly
    const t2 = await manager.runPrompt({
      agentId: 'dynamic-agent',
      prompt: 'turn two downgrade',
      cwd: workspaceDir,
      sessionId: t1.sessionId,
      model: 'gemini-4-hydrogen',
      thinkingLevel: 'xhigh',
      customPath: cfgPath,
    });
    assert.ok(t2.text.includes('model=gemini-4-hydrogen'));
    assert.ok(t2.text.includes('thinking=high'));

    // 3. Switch to no-think-model (no thought_level option) -> succeeds without error, and preserves non-empty cached thinkingLevels
    const t3 = await manager.runPrompt({
      agentId: 'dynamic-agent',
      prompt: 'turn three no-think',
      cwd: workspaceDir,
      sessionId: t1.sessionId,
      model: 'no-think-model',
      thinkingLevel: 'xhigh',
      customPath: cfgPath,
    });
    assert.ok(t3.text.includes('model=no-think-model'));
    const cachedAfterNoThink = manager.listStatuses(cfgPath).find((a) => a.id === 'dynamic-agent');
    assert.deepEqual(
      cachedAfterNoThink?.thinkingLevels.map((t) => t.id),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      cachedAfterNoThink?.models.find((m) => m.id === 'gemini-4-hydrogen')?.thinkingLevels?.map((t) => t.id),
      ['low', 'medium', 'high'],
    );
    assert.deepEqual(
      cachedAfterNoThink?.models.find((m) => m.id === 'no-think-model')?.thinkingLevels,
      [],
    );

    // 4. Clearing model & thinkingLevel back to undefined on warm session restores initial defaults (gemini-4-neon / medium)
    const t4 = await manager.runPrompt({
      agentId: 'dynamic-agent',
      prompt: 'turn four reset to defaults',
      cwd: workspaceDir,
      sessionId: t1.sessionId,
      customPath: cfgPath,
    });
    assert.ok(t4.text.includes('model=gemini-4-neon'));
    assert.ok(t4.text.includes('thinking=medium'));
  } finally {
    await manager.closeAll();
  }
});

test('AcpClientManager: probe 磁盘缓存跨实例持久化，upsert/remove 时自动清理且不落盘 terminalEnv', async () => {
  const cacheSubDir = fs.mkdtempSync(path.join(testDir, 'probe-disk-cache-'));
  const cfgPath = path.join(cacheSubDir, 'acp.yaml');
  const expectedCachePath = path.join(cacheSubDir, 'acp-probe-cache.json');
  const manager1 = new AcpClientManager({ probeTimeoutMs: 5000 });
  const manager2 = new AcpClientManager({ probeTimeoutMs: 5000 });

  manager1.upsertAgent(
    'cached-agent',
    {
      name: 'Cached Agent',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
    },
    cfgPath,
  );

  try {
    const probed = await manager1.probeAgent('cached-agent', cfgPath);
    assert.equal(probed.connected, true);
    assert.ok(probed.models.length >= 2);
    assert.ok(probed.thinkingLevels.length >= 2);
    assert.ok(typeof probed.lastCheckedAt === 'number');
    assert.ok(fs.existsSync(expectedCachePath), '应在配置目录旁生成 acp-probe-cache.json');

    const rawCacheText = fs.readFileSync(expectedCachePath, 'utf8');
    assert.equal(rawCacheText.includes('terminalEnvByMethod'), false, '磁盘缓存不得包含 terminalEnvByMethod');

    // Brand-new AcpClientManager instance (simulating server restart) immediately hydrates cached models!
    const statuses2 = manager2.listStatuses(cfgPath);
    const hydrated = statuses2.find((s) => s.id === 'cached-agent');
    assert.ok(hydrated);
    assert.equal(hydrated.connected, true);
    assert.equal(hydrated.authenticated, true);
    assert.deepEqual(hydrated.models, probed.models);
    assert.deepEqual(hydrated.thinkingLevels, probed.thinkingLevels);
    assert.equal(hydrated.initialModel, probed.initialModel);
    assert.equal(hydrated.lastCheckedAt, probed.lastCheckedAt);

    // Updating agent config invalidates disk cache
    manager2.upsertAgent(
      'cached-agent',
      {
        name: 'Cached Agent v2',
        command: process.execPath,
        args: [fixturePath],
        cwd: workspaceDir,
      },
      cfgPath,
    );
    const manager3 = new AcpClientManager({ probeTimeoutMs: 5000 });
    const afterUpsert = manager3.listStatuses(cfgPath).find((s) => s.id === 'cached-agent');
    assert.equal(afterUpsert?.models.length, 0);
    assert.equal(afterUpsert?.lastCheckedAt, undefined);
  } finally {
    await manager1.closeAll();
    await manager2.closeAll();
  }
});

test('AcpClientManager: fetchUsage 通过 CLI --print /usage 解析 5h/weekly 额度、支持并发去重与 auth_required 识别', async () => {
  const { buildUsageCommandArgs, parseAcpUsageJson } = await import('../src/runtime/acp-manager.js');
  assert.deepEqual(buildUsageCommandArgs(['acp', '--stdio', '--worker', '--sandbox']), [
    '--sandbox',
    '--print',
    '/usage',
    '--output-format',
    'json',
  ]);

  const usageSubDir = fs.mkdtempSync(path.join(testDir, 'usage-fetch-'));
  const cfgPath = path.join(usageSubDir, 'acp.json');
  const unauthMarker = path.join(usageSubDir, 'unauth.marker');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000, now: () => 1_700_000_000_000 });

  manager.upsertAgent(
    'ready-usage',
    {
      name: 'Ready Usage',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
    },
    cfgPath,
  );
  manager.upsertAgent(
    'unauth-usage',
    {
      name: 'Unauth Usage',
      command: process.execPath,
      args: [fixturePath, '--require-auth', unauthMarker],
      cwd: workspaceDir,
    },
    cfgPath,
  );

  try {
    // 并发点击走 in-flight 去重并拿到同一个结果对象
    const p1 = manager.fetchUsage('ready-usage', cfgPath);
    const p2 = manager.fetchUsage('ready-usage', cfgPath);
    assert.equal(p1, p2, '并发 fetchUsage 应复用同一 in-flight Promise');

    const [usage, usage2] = await Promise.all([p1, p2]);
    assert.equal(usage, usage2, '并发调用返回同一份 AcpUsageView 对象');
    assert.equal(usage.agentId, 'ready-usage');
    assert.equal(usage.checkedAt, 1_700_000_000_000);
    assert.equal(usage.groups.length, 1);
    assert.equal(usage.groups[0]?.name, 'Gemini Models');
    // 5h 应排在 weekly 之前
    assert.deepEqual(
      usage.groups[0]?.buckets.map((b) => b.window),
      ['5h', 'weekly'],
    );
    assert.ok(Math.abs((usage.groups[0]?.buckets[0]?.remainingFraction ?? 0) - 0.955166) < 0.001);
    assert.ok(Math.abs((usage.groups[0]?.buckets[1]?.remainingFraction ?? 0) - 0.988791) < 0.001);

    await assert.rejects(
      () => manager.fetchUsage('unauth-usage', cfgPath),
      (err: any) => err instanceof AcpClientError && err.code === 'auth_required',
    );

    assert.throws(
      () => parseAcpUsageJson('ready-usage', 'not-json', 123),
      (err: any) => err instanceof AcpClientError && err.code === 'runtime',
    );
  } finally {
    await manager.closeAll();
  }
});

test('AcpAuthFlow: 重新授权成功后立即驱逐热会话，原会话下次请求重起进程并切换新账号凭据', async () => {
  const cfgPath = path.join(testDir, 'acp-reauth-evict.json');
  const marker = path.join(testDir, 'reauth-evict.marker');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000 });
  const flow = new AcpAuthFlow({ manager, initialUrlWaitMs: 3000 });

  manager.upsertAgent(
    'agy-reauth',
    {
      name: 'Reauth AGY',
      command: process.execPath,
      args: [fixturePath, '--require-auth', marker],
      cwd: workspaceDir,
    },
    cfgPath,
  );

  const waitAttempt = async (attemptId: string) => {
    let view = flow.getAttempt('agy-reauth', attemptId);
    for (let i = 0; i < 100 && view?.status === 'pending'; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      view = flow.getAttempt('agy-reauth', attemptId);
    }
    return view;
  };

  const extractPid = (text: string) => {
    const match = /pid=(\d+)/.exec(text);
    assert.ok(match, `expected pid in reply: ${text}`);
    return match[1];
  };

  try {
    // 1. 初始账号 A 登录
    const initStart = await flow.startAuth('agy-reauth', 'terminal-login', cfgPath);
    assert.equal(initStart.status, 'waiting_code');
    flow.submitCode('agy-reauth', initStart.attemptId, 'VALID-CODE-ACCT1');
    const initDone = await waitAttempt(initStart.attemptId);
    assert.equal(initDone?.status, 'authorized');

    // 2. 在原会话连续跑两轮，确认热会话正常复用
    const r1 = await manager.runPrompt({
      agentId: 'agy-reauth',
      prompt: 'CHECK_AUTH turn-one',
      cwd: workspaceDir,
      customPath: cfgPath,
    });
    assert.ok(r1.text.includes('turn=1'));
    assert.ok(r1.text.includes('auth=VALID-CODE-ACCT1'));
    const pid1 = extractPid(r1.text);

    const r2 = await manager.runPrompt({
      agentId: 'agy-reauth',
      sessionId: r1.sessionId,
      prompt: 'CHECK_AUTH turn-two-warm',
      cwd: workspaceDir,
      customPath: cfgPath,
    });
    assert.ok(r2.text.includes('turn=2'));
    assert.ok(r2.text.includes('auth=VALID-CODE-ACCT1'));
    assert.equal(extractPid(r2.text), pid1);

    // 3. 不点 logout，直接走 terminal-login 重新授权切到账号 B
    const reauthTerm = await flow.startAuth('agy-reauth', 'terminal-login', cfgPath);
    assert.equal(reauthTerm.status, 'waiting_code');
    flow.submitCode('agy-reauth', reauthTerm.attemptId, 'VALID-CODE-ACCT2');
    const reauthTermDone = await waitAttempt(reauthTerm.attemptId);
    assert.equal(reauthTermDone?.status, 'authorized');

    // 继续沿用同一 sessionId：必须重起子进程并通过 session/load 读到账号 B
    const r3 = await manager.runPrompt({
      agentId: 'agy-reauth',
      sessionId: r1.sessionId,
      prompt: 'CHECK_AUTH after-terminal-reauth',
      cwd: workspaceDir,
      customPath: cfgPath,
    });
    assert.equal(r3.sessionId, r1.sessionId);
    assert.ok(r3.text.includes('turn=1'), `expected respawned process after terminal reauth: ${r3.text}`);
    assert.ok(r3.text.includes('auth=VALID-CODE-ACCT2'), `expected new credentials: ${r3.text}`);
    const pid3 = extractPid(r3.text);
    assert.notEqual(pid3, pid1);

    // 4. 再走 agent-driven (oauth-personal) 重新授权
    const reauthAgent = await flow.startAuth('agy-reauth', 'oauth-personal', cfgPath);
    const reauthAgentDone = await waitAttempt(reauthAgent.attemptId);
    assert.equal(reauthAgentDone?.status, 'authorized');

    const r4 = await manager.runPrompt({
      agentId: 'agy-reauth',
      sessionId: r1.sessionId,
      prompt: 'CHECK_AUTH after-agent-reauth',
      cwd: workspaceDir,
      customPath: cfgPath,
    });
    assert.equal(r4.sessionId, r1.sessionId);
    assert.ok(r4.text.includes('turn=1'), `expected respawned process after agent reauth: ${r4.text}`);
    assert.ok(r4.text.includes('auth=oauth-'), `expected new oauth credentials: ${r4.text}`);
    const pid4 = extractPid(r4.text);
    assert.notEqual(pid4, pid3);

    // 5. 负控：失败的重新授权不应驱逐当前健康的热会话
    const badStart = await flow.startAuth('agy-reauth', 'terminal-login', cfgPath);
    assert.equal(badStart.status, 'waiting_code');
    flow.submitCode('agy-reauth', badStart.attemptId, 'WRONG-CODE');
    const badDone = await waitAttempt(badStart.attemptId);
    assert.equal(badDone?.status, 'error');

    const r5 = await manager.runPrompt({
      agentId: 'agy-reauth',
      sessionId: r1.sessionId,
      prompt: 'CHECK_AUTH after-failed-reauth',
      cwd: workspaceDir,
      customPath: cfgPath,
    });
    assert.ok(r5.text.includes('turn=2'), `failed reauth should keep warm session: ${r5.text}`);
    assert.equal(extractPid(r5.text), pid4);
  } finally {
    flow.cancelAllAttempts();
    await manager.closeAll();
  }
});


test('AcpClientManager: Codex 风格自定义模型各自保留独立思考档位，且显式 max 不被降级', async () => {
  const codexSubDir = fs.mkdtempSync(path.join(testDir, 'codex-per-model-'));
  const cfgPath = path.join(codexSubDir, 'acp.json');
  const scriptPath = path.join(codexSubDir, 'codex-like-acp.mjs');
  fs.writeFileSync(
    scriptPath,
    [
      "import { Readable, Writable } from 'node:stream';",
      `import { AGENT_METHODS, PROTOCOL_VERSION, agent, ndJsonStream } from ${JSON.stringify(sdkEntryUrl)};`,
      'const EFFORTS = {',
      "  'opencode-go/deepseek-v4.1-flash': [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'max', name: 'Max' }, { value: 'ultra', name: 'Ultra' }],",
      "  'grok/grok-4.7': [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Xhigh' }, { value: 'ultra', name: 'Ultra' }],",
      '};',
      'const sessions = new Map();',
      'let seq = 0;',
      'function optionsOf(s) {',
      '  return [',
      "    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: s.model, options: [{ value: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek' }, { value: 'grok/grok-4.7', name: 'Grok 4.7' }] },",
      "    { id: 'reasoning_effort', name: 'Reasoning effort', category: 'thought_level', type: 'select', currentValue: s.effort, options: EFFORTS[s.model] },",
      '  ];',
      '}',
      "const app = agent({ name: 'codex-like' })",
      "  .onRequest(AGENT_METHODS.initialize, async () => ({ protocolVersion: PROTOCOL_VERSION, agentInfo: { name: 'codex-like', version: '1.0.0' }, agentCapabilities: { sessionCapabilities: { close: {} } } }))",
      '  .onRequest(AGENT_METHODS.session_new, async () => {',
      '    seq += 1;',
      "    const id = 's-' + seq;",
      "    const state = { model: 'opencode-go/deepseek-v4.1-flash', effort: 'max' };",
      '    sessions.set(id, state);',
      '    return { sessionId: id, configOptions: optionsOf(state) };',
      '  })',
      '  .onRequest(AGENT_METHODS.session_close, async (ctx) => { sessions.delete(ctx.params.sessionId); return {}; })',
      '  .onRequest(AGENT_METHODS.session_set_config_option, async (ctx) => {',
      '    const state = sessions.get(ctx.params.sessionId);',
      "    if (ctx.params.configId === 'model') {",
      '      state.model = ctx.params.value;',
      "      if (!EFFORTS[state.model].some((e) => e.value === state.effort)) state.effort = EFFORTS[state.model].at(-1).value;",
      "    } else if (ctx.params.configId === 'reasoning_effort') {",
      '      state.effort = ctx.params.value;',
      '    }',
      '    return { configOptions: optionsOf(state) };',
      '  })',
      '  .onRequest(AGENT_METHODS.session_prompt, async (ctx) => {',
      '    const state = sessions.get(ctx.params.sessionId);',
      "    await ctx.client.notify('session/update', { sessionId: ctx.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: state.model + '@' + state.effort } } });",
      "    return { stopReason: 'end_turn' };",
      '  });',
      'app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));',
    ].join('\n'),
  );

  const manager = new AcpClientManager({ probeTimeoutMs: 5000 });
  manager.upsertAgent(
    'codex-like',
    { name: 'OpenAI Codex', command: process.execPath, args: [scriptPath], cwd: workspaceDir },
    cfgPath,
  );
  try {
    const probed = await manager.probeAgent('codex-like', cfgPath);
    assert.equal(probed.connected, true, probed.error);
    assert.deepEqual(
      probed.models.find((m) => m.id === 'opencode-go/deepseek-v4.1-flash')?.thinkingLevels?.map((t) => t.id),
      ['low', 'high', 'max', 'ultra'],
    );
    assert.deepEqual(
      probed.models.find((m) => m.id === 'grok/grok-4.7')?.thinkingLevels?.map((t) => t.id),
      ['low', 'medium', 'high', 'xhigh', 'ultra'],
    );

    const dsRun = await manager.runPrompt({
      agentId: 'codex-like',
      prompt: 'hi',
      cwd: workspaceDir,
      model: 'opencode-go/deepseek-v4.1-flash',
      thinkingLevel: 'max',
      customPath: cfgPath,
    });
    assert.equal(dsRun.text, 'opencode-go/deepseek-v4.1-flash@max');

    const grokRun = await manager.runPrompt({
      agentId: 'codex-like',
      prompt: 'hi',
      cwd: workspaceDir,
      sessionId: dsRun.sessionId,
      model: 'grok/grok-4.7',
      thinkingLevel: 'xhigh',
      customPath: cfgPath,
    });
    assert.equal(grokRun.text, 'grok/grok-4.7@xhigh');
  } finally {
    await manager.closeAll();
  }
});
