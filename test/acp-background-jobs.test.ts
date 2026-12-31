/**
 * ACP 平台 MCP 桥后台命令（`bg_job_start` / `bg_job_list` / `bg_job_logs` / `bg_job_stop`）与持久化唤醒回归测试：
 * 1. 工具定义追加在末尾且不重排既有 64 个工具；Schema 对齐与 45s 封顶说明。
 * 2. 会话可见性与拒绝文案：仅 `dm` / `assignment` 开放，其余 4 类拒绝并给中文说明；`resolveBackgroundSessionPolicy` 含 `bg_job_start`。
 * 3. 安全审批：`SHELL_TOOLS` / `secrets`（command 与 cwd）/ `risk-classifier` / `approvals` 远端默认环境按本机判 /
 *    `permission-gate` + `bridge` 一次性票据只弹一次审批卡。
 * 4. `waitSec` 封顶 45s、相对 `cwd` 解析、转后台后中止轮次或驱逐 ACP 会话仍继续运行。
 * 5. 完成唤醒：走 ACP 持久化唤醒且不触发原生生成；失败/超时唤醒、手动终止不唤醒；任务会话非常驻不唤醒；
 *    忙碌时排队且 pending 存在期间不提前标 `notified_at`；重启恢复与 interrupted 仅唤醒一次；
 *    运行期间原生切 ACP 按投递时引擎选通道；`acp-pending-wakes` 原子 complete/settle 与 `BUILTIN_WAKE_SOURCE_KINDS`。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import './helpers/hermetic-models.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-bg-jobs-'));
const home = path.join(root, 'home');
const data = path.join(root, 'data');
const secretsDir = path.join(data, 'secrets');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
fs.writeFileSync(path.join(home, '.pi', 'agent', 'models.json'), JSON.stringify({ providers: {} }));

process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
delete process.env.PI_BOT_PASSWORD;

const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { saveAcpConfig } = await import('../src/domain/acp-config.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { saveSecurityPolicy } = await import('../src/domain/security.js');
const { createBackgroundJobsPlugin } = await import('../src/plugins/background-jobs.js');
const { resolveBackgroundSessionPolicy } = await import('../src/plugins/background-session.js');
const { AcpPlatformBridge } = await import('../src/runtime/acp-platform-bridge.js');
const { allowedToolsForKind } = await import('../src/runtime/acp-platform-bridge/formatting.js');
const { buildToolDefinitions } = await import('../src/runtime/acp-platform-bridge/tool-definitions/index.js');
const { runBackgroundJobBridgeTool } = await import('../src/runtime/acp-platform-bridge/tool-dispatch/background-jobs.js');
const { globalAcpManager } = await import('../src/runtime/acp-manager.js');
const { createAcpPermissionHandler } = await import('../src/runtime/acp/permission-gate.js');
const { extractTrustedPlatformToolName, isOneShotApprovalPlatformTool } = await import('../src/runtime/acp/tool-mapping.js');
const { hasUnexpectedPlatformShellField, scanShellFields } = await import('../src/runtime/acp/tool-paths.js');
const { SHELL_TOOLS } = await import('../src/runtime/approval-helpers.js');
const { deliverBackgroundJobCompletion } = await import('../src/runtime/background-jobs/delivery.js');
const { Platform } = await import('../src/runtime/platform.js');
const { analyzeToolCallRisk } = await import('../src/runtime/risk-classifier.js');
const { bgJobDoneRequestId } = await import('../src/runtime/work-ids.js');

const AGENT_ID = 'mock-bg-acp';
const origRunPrompt = globalAcpManager.runPrompt.bind(globalAcpManager);
const origEvictSession = globalAcpManager.evictSession.bind(globalAcpManager);

let acpConfigPath = path.join(data, 'acp.json');
process.env.PI_ACP_CONFIG_PATH = acpConfigPath;
saveAcpConfig(
  {
    acpAgents: {
      [AGENT_ID]: {
        name: 'Mock BG ACP',
        command: 'node',
        args: ['-e', 'process.exit(0)'],
        permissionMode: 'follow_policy',
      },
    },
  },
  acpConfigPath,
);

const platform = new Platform();
await platform.start();

const acpBot = platform.store.createBot({ id: 'acp-bg-bot', name: 'ACP BG Bot', acpAgentId: AGENT_ID });
const nativeBot = platform.store.createBot({ id: 'native-bg-bot', name: 'Native BG Bot' });
const acpDmCid = String((await platform.ensureDmThread(acpBot.id)).id);
const nativeDmCid = String((await platform.ensureDmThread(nativeBot.id)).id);
const assignConv = await platform.harness.createConversation(
  {
    ownership: { kind: 'standalone' },
    init: async (tx, id) => {
      await (platform as any).threads.applyThread(tx, id, {
        botId: acpBot.id,
        kind: 'task',
        title: 'BG Assignment',
        taskId: 'task-bg-assign-1',
      });
    },
  },
  BACKGROUND_CONTEXT,
);
const assignCid = String(assignConv.id);

const bridge = new AcpPlatformBridge(() => (platform as any).services, {
  approvalWaitMs: 15_000,
  acpConfigPath,
});

beforeEach(() => {
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
});

after(async () => {
  globalAcpManager.runPrompt = origRunPrompt;
  globalAcpManager.evictSession = origEvictSession;
  await bridge.dispose();
  await platform.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function rpc(
  method: string,
  params: Record<string, unknown>,
  ctx: { cid?: string; sessionKind?: 'dm' | 'assignment' | 'subagent' | 'routine' | 'swarm' | 'swarm_coordinator'; botId?: string } = {},
): Promise<any> {
  const { http } = await bridge.getOrCreateSessionServers({
    botId: ctx.botId ?? acpBot.id,
    conversationId: ctx.cid ?? acpDmCid,
    sessionKind: ctx.sessionKind ?? 'dm',
    agentId: AGENT_ID,
  });
  const res = await fetch(http.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...Object.fromEntries(http.headers.map((h) => [h.name, h.value])) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(res.status, 200);
  return await res.json();
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  ctx: Parameters<typeof rpc>[2] = {},
): Promise<{ text: string; isError: boolean }> {
  const body = await rpc('tools/call', { name, arguments: args }, ctx);
  assert.ok(body.result, JSON.stringify(body));
  const text = (body.result.content ?? []).map((b: { text?: string }) => b.text ?? '').join('\n');
  return { text, isError: Boolean(body.result.isError) };
}

test('1. 工具定义追加在末尾不重排，可见性与拒绝文案按会话种类区分', async () => {
  const defs = buildToolDefinitions('dm');
  const names = defs.map((d) => d.name);
  assert.deepEqual(names.slice(64, 68), ['bg_job_start', 'bg_job_list', 'bg_job_logs', 'bg_job_stop']);
  assert.equal(new Set(names).size, names.length);

  const startDef = defs.find((d) => d.name === 'bg_job_start')!;
  assert.match(startDef.description, /45/);
  assert.deepEqual((startDef.inputSchema as any).required, ['command']);
  assert.deepEqual(Object.keys((startDef.inputSchema as any).properties).sort(), [
    'command',
    'cwd',
    'daemon',
    'label',
    'timeout',
    'waitSec',
  ]);

  const nativeTools = createBackgroundJobsPlugin({} as any).tools ?? [];
  for (const t of nativeTools) {
    const bridgeDef = defs.find((d) => d.name === t.name)!;
    assert.equal(bridgeDef.description, t.description.trim());
  }

  for (const kind of ['dm', 'assignment'] as const) {
    const allowed = allowedToolsForKind(kind);
    for (const tool of ['bg_job_start', 'bg_job_list', 'bg_job_logs', 'bg_job_stop']) {
      assert.equal(allowed.has(tool), true, `${kind} should allow ${tool}`);
    }
    const listBody = await rpc('tools/list', {}, { sessionKind: kind, cid: kind === 'dm' ? acpDmCid : assignCid });
    const listed = listBody.result.tools.map((t: { name: string }) => t.name);
    assert.ok(listed.includes('bg_job_start'), `${kind} tools/list missing bg_job_start`);
  }

  for (const kind of ['subagent', 'routine', 'swarm', 'swarm_coordinator'] as const) {
    const allowed = allowedToolsForKind(kind);
    for (const tool of ['bg_job_start', 'bg_job_list', 'bg_job_logs', 'bg_job_stop']) {
      assert.equal(allowed.has(tool), false, `${kind} must not allow ${tool}`);
      const res = await callTool(tool, { command: 'echo hi', jobId: 'bg_1' }, { sessionKind: kind });
      assert.equal(res.isError, true);
      assert.match(res.text, /后台命令/);
    }
  }

  const policyRefusal = await resolveBackgroundSessionPolicy(
    {
      conversationId: conversationIdOf(acpDmCid),
      snapshot: async () => ({ kind: 'task', botId: acpBot.id, taskId: 'sa-123' }),
    } as any,
    BACKGROUND_CONTEXT,
    false,
    'bg_job_start',
  );
  assert.equal(policyRefusal.ok, false);
  if (!policyRefusal.ok) assert.match(policyRefusal.message, /bg_job_start/);
});

test('2. 审批/secrets/风险分类与原生 bash 一致，且 ask 经 permission-gate 只弹一次审批卡', async () => {
  assert.equal(SHELL_TOOLS.has('bg_job_start'), true);
  assert.equal(isOneShotApprovalPlatformTool('bg_job_start'), true);
  assert.equal(extractTrustedPlatformToolName('mcp__pibot-platform__bg_job_start'), 'bg_job_start');
  assert.equal(extractTrustedPlatformToolName('pibot-platform/bg_job_start'), 'bg_job_start');

  const normalShellScan = scanShellFields({ command: 'echo hello' });
  assert.equal(hasUnexpectedPlatformShellField('bg_job_start', normalShellScan, undefined, { command: 'echo hello' }), false);
  const badCmdScan = scanShellFields({ cmd: 'echo hello' });
  assert.equal(hasUnexpectedPlatformShellField('bg_job_start', badCmdScan, undefined, { cmd: 'echo hello' }), true);

  const dangerousRisk = analyzeToolCallRisk({ tool: 'bg_job_start', args: { command: 'rm -rf /' } });
  const bashDangerousRisk = analyzeToolCallRisk({ tool: 'bash', args: { command: 'rm -rf /' } });
  assert.deepEqual(dangerousRisk, bashDangerousRisk);

  const sensitiveRisk = analyzeToolCallRisk({ tool: 'bg_job_start', args: { command: 'cat ~/.ssh/id_rsa' } });
  assert.equal(sensitiveRisk.sensitiveTarget, true);

  // Even under open preset, touching secrets via command or cwd is hard-denied.
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  const secretCmd = await platform.evaluateCall({
    conversationId: acpDmCid,
    taskId: '',
    tool: 'bg_job_start',
    args: { command: `cat ${path.join(secretsDir, 'token.txt')}` },
  });
  assert.equal(secretCmd.decision, 'deny');

  const secretCwd = await platform.evaluateCall({
    conversationId: acpDmCid,
    taskId: '',
    tool: 'bg_job_start',
    args: { command: 'cat token.txt', cwd: secretsDir },
  });
  assert.equal(secretCwd.decision, 'deny');

  // Strict preset denies dangerous command (same as bash).
  saveSecurityPolicy({ preset: 'strict', backgroundApproval: 'auto_allow' });
  const strictDanger = await platform.evaluateCall({
    conversationId: acpDmCid,
    taskId: '',
    tool: 'bg_job_start',
    args: { command: 'rm -rf /tmp/some-dir' },
  });
  assert.equal(strictDanger.decision, 'deny');

  // Standard preset + bot with remote defaultEnv still treats bg_job_start as host shell.
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
  const remoteDefaultBot = platform.store.createBot({ id: 'acp-remote-default', name: 'Remote Default', acpAgentId: AGENT_ID, defaultEnv: 'fake-remote' });
  const remoteBotCid = String((await platform.ensureDmThread(remoteDefaultBot.id)).id);
  const remoteDefaultVerdict = await platform.evaluateCall({
    conversationId: remoteBotCid,
    taskId: '',
    tool: 'bg_job_start',
    args: { command: `cat ${path.join(secretsDir, 'token.txt')}` },
  });
  assert.equal(remoteDefaultVerdict.decision, 'deny');

  // allow mode runs directly without card.
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
  platform.store.saveBot({ ...acpBot, security: { rules: { shell: 'allow' } } });
  const allowRes = await callTool('bg_job_start', { command: 'echo bg-allow-ok', waitSec: 5 });
  assert.equal(allowRes.isError, false, allowRes.text);
  assert.match(allowRes.text, /bg-allow-ok/);

  // ask mode via permission-gate + bridge pops exactly ONE approval card.
  platform.store.saveBot({ ...acpBot, security: { rules: { shell: 'ask' } } });
  const markerFile = path.join(root, 'approved-once.txt');
  const args = { command: `printf approved > ${JSON.stringify(markerFile)}`, waitSec: 5 };
  let approvalCards = 0;
  const unsub = platform.events.subscribe((ev) => {
    if (ev.type === 'approval' && ev.data?.conversationId === acpDmCid && ev.data?.tool === 'bg_job_start') {
      approvalCards += 1;
    }
  });
  try {
    const turnAbort = new AbortController();
    bridge.trackTurnAbort(acpDmCid, turnAbort.signal);
    const handler = createAcpPermissionHandler({
      services: (platform as any).services,
      botId: acpBot.id,
      agentId: AGENT_ID,
      conversationId: acpDmCid,
      cwd: root,
      sessionKind: 'dm',
      customAcpPath: acpConfigPath,
      onPlatformToolApproved: (tool, toolArgs, meta) =>
        bridge.recordOneShotApproval({ conversationId: acpDmCid, botId: acpBot.id, agentId: AGENT_ID, approvalId: meta?.approvalId }, tool, toolArgs),
    });
    const permPromise = handler({
      sessionId: 's-1',
      toolCall: {
        toolCallId: 'tc-bg-1',
        name: 'mcp__pibot-platform__bg_job_start',
        rawInput: args,
      } as any,
      options: [
        { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    });
    await waitFor(() => approvalCards === 1, 'one approval card');
    const pending = platform.listApprovals('pending').find((a) => a.conversationId === acpDmCid && a.tool === 'bg_job_start');
    assert.ok(pending);
    await platform.decideApproval(pending.id, 'allow');
    const permOutcome = await permPromise;
    assert.equal(permOutcome.outcome.outcome, 'selected');
    assert.equal((permOutcome.outcome as any).optionId, 'allow_once');

    const callRes = await callTool('bg_job_start', args);
    assert.equal(callRes.isError, false, callRes.text);
    assert.equal(approvalCards, 1, 'one-shot ticket must prevent a second approval card');
    assert.equal(fs.readFileSync(markerFile, 'utf8'), 'approved');

    // Deny mode refuses without running.
    platform.store.saveBot({ ...acpBot, security: { rules: { shell: 'deny' } } });
    const deniedFile = path.join(root, 'denied.txt');
    const deniedRes = await callTool('bg_job_start', { command: `touch ${JSON.stringify(deniedFile)}` });
    assert.equal(deniedRes.isError, true);
    assert.equal(fs.existsSync(deniedFile), false);
    bridge.clearTurnAbort(acpDmCid);
  } finally {
    platform.store.saveBot({ ...acpBot, security: undefined });
    unsub();
  }
});

test('3. waitSec 封顶 45 秒、相对 cwd 解析、中止轮次或驱逐会话后后台任务继续跑', async () => {
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
  platform.store.saveBot({ ...acpBot, security: { rules: { shell: 'allow' } } });
  let capturedInput: any;
  const spyRes = await runBackgroundJobBridgeTool(
    { getServices: () => (platform as any).services, options: { acpConfigPath } },
    {
      ...(platform as any).services,
      startBackgroundJob: async (input: any) => {
        capturedInput = input;
        return {
          ok: true,
          mode: 'backgrounded',
          job: {
            id: 'bg_captest',
            botId: acpBot.id,
            conversationId: acpDmCid,
            kind: 'shell',
            acpAgent: '',
            acpSessionId: '',
            label: 'cap test',
            command: input.command,
            envId: 'local',
            cwd: input.cwd,
            daemon: false,
            notifyOnExit: true,
            timeoutSec: 60,
            status: 'running',
            pid: null,
            pidIdentity: null,
            exitCode: null,
            logPath: '/tmp/bg_captest.log',
            outputBytes: 0,
            tailPreview: '',
            error: '',
            createdAt: Date.now(),
            startedAt: Date.now(),
            finishedAt: null,
            notifiedAt: null,
          },
        };
      },
    } as any,
    { botId: acpBot.id, conversationId: acpDmCid, sessionKind: 'dm', agentId: AGENT_ID },
    acpBot,
    'bg_job_start',
    { command: 'sleep 10', cwd: 'sub/dir', waitSec: 120 },
  );
  assert.equal(spyRes.isError, undefined);
  assert.equal(capturedInput.envId, 'local');
  assert.equal(capturedInput.waitSec, 45);
  assert.ok(capturedInput.cwd.endsWith(path.join('sub', 'dir')));
  assert.match(spyRes.text, /45 秒/);

  // Real background job with short waitSec survives turn abort & ACP session eviction.
  const outFile = path.join(root, 'survived.txt');
  const startRes = await callTool('bg_job_start', {
    command: `sleep 0.6 && printf alive > ${JSON.stringify(outFile)} && echo DONE_MARKER`,
    label: 'survive-test',
    waitSec: 0.15,
  });
  assert.equal(startRes.isError, false, startRes.text);
  const jobIdMatch = /`(bg_[0-9a-f]+)`/.exec(startRes.text);
  assert.ok(jobIdMatch, startRes.text);
  const jobId = jobIdMatch[1]!;

  // Abort turn signal and evict ACP session while job is running.
  const turnAbort = new AbortController();
  bridge.trackTurnAbort(acpDmCid, turnAbort.signal);
  turnAbort.abort();
  bridge.clearTurnAbort(acpDmCid, turnAbort.signal);
  await globalAcpManager.evictSession(AGENT_ID, 'nonexistent-session');

  await waitFor(() => platform.db.getBackgroundJob(jobId)?.status === 'completed', 'job completed after abort/evict');
  // Register a fresh non-aborted turn signal for subsequent tests on acpDmCid.
  const freshAbort = new AbortController();
  bridge.trackTurnAbort(acpDmCid, freshAbort.signal);
  assert.equal(fs.readFileSync(outFile, 'utf8'), 'alive');

  const listRes = await callTool('bg_job_list', { status: 'all' });
  assert.equal(listRes.isError, false);
  assert.match(listRes.text, new RegExp(jobId));

  const logsRes = await callTool('bg_job_logs', { jobId });
  assert.equal(logsRes.isError, false);
  assert.match(logsRes.text, /DONE_MARKER/);
});

test('4. ACP 完成/失败/超时唤醒恰好一次且不触发原生生成；手动终止与任务会话不唤醒；忙碌时排队', async () => {
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
  platform.store.saveBot({ ...acpBot, security: { rules: { shell: 'allow' } } });
  const acpPrompts: string[] = [];
  let nativeCalls = 0;
  const origGenerate = (platform as any).models;
  void origGenerate;

  // Track native generation via harness conversation submit spy on acpDmCid.
  const acpConv = await platform.harness.conversation(conversationIdOf(acpDmCid), BACKGROUND_CONTEXT);
  assert.ok(acpConv);
  const origSubmit = acpConv.submit.bind(acpConv);
  acpConv.submit = async (draft: any, c: any) => {
    if (draft?.type === 'input') nativeCalls += 1;
    return await origSubmit(draft, c);
  };

  let holdGate: Promise<void> | undefined;
  let releaseHold: (() => void) | undefined;
  let holdStartedResolve: (() => void) | undefined;
  let holdStarted: Promise<void> | undefined;

  globalAcpManager.runPrompt = async (input) => {
    acpPrompts.push(input.prompt);
    if (input.prompt.includes('HOLD_TURN')) {
      holdStartedResolve?.();
      await holdGate;
      return { text: 'hold done', stopReason: 'end_turn', sessionId: 's-bg-1' };
    }
    return { text: 'wake handled', stopReason: 'end_turn', sessionId: 's-bg-1' };
  };

  try {
    // 4a. Completed job wakes ACP exactly once, zero native submit('input').
    const okRes = await callTool('bg_job_start', { command: 'sleep 0.1 && echo OK_WAKE', label: 'wake-ok' });
    assert.equal(okRes.isError, false, okRes.text);
    const okJobId = /`(bg_[0-9a-f]+)`/.exec(okRes.text)![1]!;
    await waitFor(
      () => platform.db.getBackgroundJob(okJobId)?.notifiedAt !== null,
      'ok job notified',
    );
    await waitFor(() => acpPrompts.some((p) => p.includes(okJobId)), 'ok job ACP wake prompt');
    assert.equal(nativeCalls, 0, 'ACP wake must never call native conversation.submit(input)');
    assert.equal(platform.db.hasAcpPendingWake('bg_job', okJobId), false);
    assert.equal(acpPrompts.filter((p) => p.includes(okJobId)).length, 1);

    // Duplicate delivery call does not wake a second time.
    await platform.backgroundJobs.deliverCompletion(platform.db.getBackgroundJob(okJobId)!);
    assert.equal(acpPrompts.filter((p) => p.includes(okJobId)).length, 1);

    // 4b. Failed and timeout jobs wake once each.
    const failRes = await callTool('bg_job_start', { command: 'exit 7', label: 'wake-fail' });
    const failJobId = /`(bg_[0-9a-f]+)`/.exec(failRes.text)![1]!;
    await waitFor(() => acpPrompts.some((p) => p.includes(failJobId)), 'fail job ACP wake');
    assert.equal(acpPrompts.filter((p) => p.includes(failJobId)).length, 1);

    const timeoutRes = await callTool('bg_job_start', { command: 'sleep 5', timeout: 1, label: 'wake-timeout' });
    const timeoutJobId = /`(bg_[0-9a-f]+)`/.exec(timeoutRes.text)![1]!;
    await waitFor(() => acpPrompts.some((p) => p.includes(timeoutJobId)), 'timeout job ACP wake');
    assert.equal(acpPrompts.filter((p) => p.includes(timeoutJobId)).length, 1);

    // 4c. Manual stop does NOT wake.
    const stopStart = await callTool('bg_job_start', { command: 'sleep 30', label: 'wake-stop' });
    const stopJobId = /`(bg_[0-9a-f]+)`/.exec(stopStart.text)![1]!;
    const stopRes = await callTool('bg_job_stop', { jobId: stopJobId });
    assert.equal(stopRes.isError, false);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(acpPrompts.some((p) => p.includes(stopJobId)), false);
    assert.equal(platform.db.hasAcpPendingWake('bg_job', stopJobId), false);

    // 4d. Assignment non-daemon job does NOT wake (notifyOnExit=false).
    const assignStart = await callTool(
      'bg_job_start',
      { command: 'echo ASSIGN_BG', label: 'assign-bg' },
      { cid: assignCid, sessionKind: 'assignment' },
    );
    const assignJobId = /`(bg_[0-9a-f]+)`/.exec(assignStart.text)![1]!;
    await waitFor(() => platform.db.getBackgroundJob(assignJobId)?.status === 'completed', 'assign job finished');
    assert.equal(platform.db.getBackgroundJob(assignJobId)?.notifyOnExit, false);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(acpPrompts.some((p) => p.includes(assignJobId)), false);

    // 4e. Busy ACP DM queues completion wake without interrupting active turn; notified_at stays NULL while pending.
    holdGate = new Promise<void>((resolve) => { releaseHold = resolve; });
    holdStarted = new Promise<void>((resolve) => { holdStartedResolve = resolve; });
    await platform.sendUserMessage({ botId: acpBot.id, threadId: acpDmCid, text: 'HOLD_TURN' });
    await holdStarted;

    const busyStart = await callTool('bg_job_start', { command: 'echo BUSY_WAKE', label: 'busy-wake' });
    const busyJobId = /`(bg_[0-9a-f]+)`/.exec(busyStart.text)![1]!;
    await waitFor(() => platform.db.hasAcpPendingWake('bg_job', busyJobId), 'pending wake inserted while busy');
    assert.equal(platform.db.getBackgroundJob(busyJobId)?.notifiedAt, null, 'must not mark notified while pending row exists');
    assert.equal(acpPrompts.some((p) => p.includes(busyJobId)), false, 'must wait for active turn to finish');

    releaseHold!();
    await waitFor(() => platform.db.getBackgroundJob(busyJobId)?.notifiedAt !== null, 'busy wake completed after turn');
    assert.equal(platform.db.hasAcpPendingWake('bg_job', busyJobId), false);
    assert.equal(acpPrompts.filter((p) => p.includes(busyJobId)).length, 1);
    assert.equal(nativeCalls, 0);
  } finally {
    acpConv.submit = origSubmit;
  }
});

test('5. 重启恢复与 interrupted 仅唤醒一次；原生切 ACP 走新通道；BUILTIN_WAKE_SOURCE_KINDS 含 bg_job；原生回归', async () => {
  const acpPrompts: string[] = [];
  globalAcpManager.runPrompt = async (input) => {
    acpPrompts.push(input.prompt);
    return { text: 'recovered', stopReason: 'end_turn', sessionId: 's-bg-rec' };
  };

  // 5a. Kernel rejects registering builtin wake source 'bg_job'.
  assert.throws(
    () =>
      platform.kernel.channels.registerWakeSource('test-plugin', 'bg_job', {
        isActionable: () => true,
        onComplete: () => {},
        onSettle: () => {},
      }),
    /bg_job|reserved|builtin/i,
  );

  // 5b. DB actionability / atomic complete / atomic settle for bg_job.
  const now = Date.now();
  const runningJob = platform.db.insertBackgroundJob({
    id: 'bg_db_run',
    botId: acpBot.id,
    conversationId: acpDmCid,
    label: 'run',
    command: 'sleep 99',
    envId: 'local',
    cwd: root,
    daemon: false,
    notifyOnExit: true,
    timeoutSec: 60,
    logPath: path.join(root, 'bg_db_run.log'),
    createdAt: now,
    startedAt: now,
  });
  assert.equal(platform.db.isAcpPendingWakeSourceActionable('bg_job', runningJob.id), false);

  const daemonOkJob = platform.db.insertBackgroundJob({
    id: 'bg_db_daemon',
    botId: acpBot.id,
    conversationId: acpDmCid,
    label: 'daemon',
    command: 'echo ok',
    envId: 'local',
    cwd: root,
    daemon: true,
    notifyOnExit: true,
    timeoutSec: 60,
    logPath: path.join(root, 'bg_db_daemon.log'),
    createdAt: now,
    startedAt: now,
  });
  platform.db.finishBackgroundJob(daemonOkJob.id, { status: 'completed', exitCode: 0, outputBytes: 0, tailPreview: '', error: '', finishedAt: now + 10 });
  assert.equal(platform.db.isAcpPendingWakeSourceActionable('bg_job', daemonOkJob.id), false);

  const settleJob = platform.db.insertBackgroundJob({
    id: 'bg_db_settle',
    botId: acpBot.id,
    conversationId: acpDmCid,
    label: 'settle',
    command: 'echo settle',
    envId: 'local',
    cwd: root,
    daemon: false,
    notifyOnExit: true,
    timeoutSec: 60,
    logPath: path.join(root, 'bg_db_settle.log'),
    createdAt: now,
    startedAt: now,
  });
  platform.db.finishBackgroundJob(settleJob.id, { status: 'failed', exitCode: 1, outputBytes: 0, tailPreview: '', error: 'boom', finishedAt: now + 10 });
  assert.equal(platform.db.isAcpPendingWakeSourceActionable('bg_job', settleJob.id), true);
  platform.db.insertAcpPendingWake({
    botId: acpBot.id,
    conversationId: acpDmCid,
    requestId: bgJobDoneRequestId(settleJob.id),
    sourceKind: 'bg_job',
    sourceId: settleJob.id,
    sessionKind: 'dm',
    modelPrompt: 'p',
    displayText: 'd',
    entryKind: 'app.bg-job-done',
    entryDataJson: JSON.stringify({ jobId: settleJob.id, summary: 'd' }),
    createdAt: now + 10,
  });
  platform.db.settleCancelledOrFailedAcpPendingWake({
    conversationId: acpDmCid,
    requestId: bgJobDoneRequestId(settleJob.id),
    sourceKind: 'bg_job',
    sourceId: settleJob.id,
    reason: 'discarded',
    at: now + 20,
    disposition: 'cancel',
  });
  assert.equal(platform.db.hasAcpPendingWake('bg_job', settleJob.id), false);
  assert.equal(platform.db.getBackgroundJob(settleJob.id)?.notifiedAt, now + 20);
  assert.equal(platform.db.isAcpPendingWakeSourceActionable('bg_job', settleJob.id), false);

  // 5c. Pending wake recovery + boot interruption dedup.
  const recJob = platform.db.insertBackgroundJob({
    id: 'bg_rec_1',
    botId: acpBot.id,
    conversationId: acpDmCid,
    label: 'recover-me',
    command: 'echo rec',
    envId: 'local',
    cwd: root,
    daemon: false,
    notifyOnExit: true,
    timeoutSec: 60,
    logPath: path.join(root, 'bg_rec_1.log'),
    createdAt: now,
    startedAt: now,
  });
  platform.db.finishBackgroundJob(recJob.id, { status: 'completed', exitCode: 0, outputBytes: 0, tailPreview: 'rec', error: '', finishedAt: now + 10 });
  platform.db.insertAcpPendingWake({
    botId: acpBot.id,
    conversationId: acpDmCid,
    requestId: bgJobDoneRequestId(recJob.id),
    sourceKind: 'bg_job',
    sourceId: recJob.id,
    sessionKind: 'dm',
    modelPrompt: `recovered job ${recJob.id}`,
    displayText: `recovered ${recJob.id}`,
    entryKind: 'app.bg-job-done',
    entryDataJson: JSON.stringify({ jobId: recJob.id, summary: `recovered ${recJob.id}` }),
    createdAt: now + 10,
  });

  // Also seed an interrupted job (running in DB before reconcileStaleOnBoot).
  const intJob = platform.db.insertBackgroundJob({
    id: 'bg_int_1',
    botId: acpBot.id,
    conversationId: acpDmCid,
    label: 'interrupted-me',
    command: 'sleep 999',
    envId: 'local',
    cwd: root,
    daemon: false,
    notifyOnExit: true,
    timeoutSec: 60,
    logPath: path.join(root, 'bg_int_1.log'),
    createdAt: now,
    startedAt: now,
  });

  await platform.backgroundJobs.reconcileStaleOnBoot();
  const r1 = await platform.conversations.recoverAcpPendingWakes();
  assert.equal(r1.recovered, 1);
  await platform.backgroundJobs.deliverBootInterruptions();
  await waitFor(() => platform.db.getBackgroundJob(recJob.id)?.notifiedAt !== null, 'recovered job notified');
  await waitFor(() => platform.db.getBackgroundJob(intJob.id)?.notifiedAt !== null, 'interrupted job notified');
  assert.equal(acpPrompts.filter((p) => p.includes(recJob.id)).length, 1);
  assert.equal(acpPrompts.filter((p) => p.includes(intJob.id)).length, 1);
  const r2 = await platform.conversations.recoverAcpPendingWakes();
  assert.equal(r2.recovered, 0);
  await platform.backgroundJobs.deliverBootInterruptions();
  assert.equal(acpPrompts.filter((p) => p.includes(intJob.id)).length, 1);

  // 5d. Channel chosen at delivery time (native -> ACP switch while job running).
  const switchBot = platform.store.createBot({ id: 'switch-bg-bot', name: 'Switch Bot' });
  const switchCid = String((await platform.ensureDmThread(switchBot.id)).id);
  const switchJob = platform.db.insertBackgroundJob({
    id: 'bg_switch_1',
    botId: switchBot.id,
    conversationId: switchCid,
    label: 'switch-test',
    command: 'echo switch',
    envId: 'local',
    cwd: root,
    daemon: false,
    notifyOnExit: true,
    timeoutSec: 60,
    logPath: path.join(root, 'bg_switch_1.log'),
    createdAt: now,
    startedAt: now,
  });
  platform.db.finishBackgroundJob(switchJob.id, { status: 'completed', exitCode: 0, outputBytes: 0, tailPreview: 'switched', error: '', finishedAt: now + 10 });
  platform.store.saveBot({ ...switchBot, acpAgentId: AGENT_ID });
  await platform.backgroundJobs.deliverCompletion(platform.db.getBackgroundJob(switchJob.id)!);
  await waitFor(() => acpPrompts.some((p) => p.includes(switchJob.id)), 'switched bot wakes via ACP');

  // 5e. Native bot regression: still submits app.bg-job-done directly via conversation.submit.
  const nativeConv = await platform.harness.conversation(conversationIdOf(nativeDmCid), BACKGROUND_CONTEXT);
  assert.ok(nativeConv);
  const submittedDrafts: any[] = [];
  const origNativeSubmit = nativeConv.submit.bind(nativeConv);
  nativeConv.submit = async (draft: any, _c: any) => {
    submittedDrafts.push(draft);
    return { id: 'mock' } as any;
  };
  try {
    const natJob = platform.db.insertBackgroundJob({
      id: 'bg_native_1',
      botId: nativeBot.id,
      conversationId: nativeDmCid,
      label: 'native-job',
      command: 'echo nat',
      envId: 'local',
      cwd: root,
      daemon: false,
      notifyOnExit: true,
      timeoutSec: 60,
      logPath: path.join(root, 'bg_native_1.log'),
      createdAt: now,
      startedAt: now,
    });
    platform.db.finishBackgroundJob(natJob.id, { status: 'completed', exitCode: 0, outputBytes: 0, tailPreview: 'nat', error: '', finishedAt: now + 10 });
    await deliverBackgroundJobCompletion(
      {
        db: platform.db,
        store: platform.store,
        conversationById: async () => nativeConv,
        subscribe: () => () => {},
        refreshBeforeDispatch: async () => {},
        now: () => now + 20,
        isStopping: () => false,
        deliverAcpBgJobDone: async () => {
          throw new Error('must not route native bot to ACP');
        },
      },
      platform.db.getBackgroundJob(natJob.id)!,
    );
    assert.equal(submittedDrafts.length, 1);
    assert.equal(submittedDrafts[0].type, 'input');
    assert.equal(submittedDrafts[0].entry.kind, 'app.bg-job-done');
    assert.equal(submittedDrafts[0].requestId, bgJobDoneRequestId(natJob.id));
  } finally {
    nativeConv.submit = origNativeSubmit;
  }
});
