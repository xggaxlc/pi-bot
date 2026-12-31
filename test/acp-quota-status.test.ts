import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-quota-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const {
  AcpClientError,
  AcpClientManager,
  mapQuotaStatusResponse,
  mapQuotaWindow,
  redactQuotaText,
  supportsAcpUsageCli,
  supportsQuotaStatus,
} = await import('../src/runtime/acp-manager.js');
const { buildStatusView } = await import('../src/runtime/acp/probe-cache.js');

const {
  AcpUsageQuota,
  formatQuotaWindowLabel,
} = await importWeb<{
  AcpUsageQuota: any;
  formatQuotaWindowLabel: (bucket: { window?: string; name: string }) => string;
}>('components/AcpUsageQuota');
const { enDialogs } = await importWeb<{ enDialogs: Record<string, string> }>('lib/i18n/locales/en/dialogs');
const { zhHansDialogs } = await importWeb<{ zhHansDialogs: Record<string, string> }>('lib/i18n/locales/zh-Hans/dialogs');
const { zhHantDialogs } = await importWeb<{ zhHantDialogs: Record<string, string> }>('lib/i18n/locales/zh-Hant/dialogs');

const fixturesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const claudeQuotaFixture = path.join(fixturesDir, 'fake-claude-quota-agent.mjs');
const agyFixture = path.join(fixturesDir, 'fake-acp-agent.mjs');

after(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

function readTrace(tracePath: string): Array<Record<string, any>> {
  if (!fs.existsSync(tracePath)) return [];
  return fs
    .readFileSync(tracePath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code !== 'ESRCH';
  }
}

async function waitForPidExit(pid: number, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isPidAlive(pid);
}

test('mapQuotaStatusResponse: 映射 weekly-only、Fable 分组、越界值裁剪、未知时长兜底与跳过缺失/不可用', () => {
  assert.equal(mapQuotaWindow('PT5H'), '5h');
  assert.equal(mapQuotaWindow('pt5h'), '5h');
  assert.equal(mapQuotaWindow('P7D'), 'weekly');
  assert.equal(mapQuotaWindow('p7d'), 'weekly');
  assert.equal(mapQuotaWindow('P1M'), 'P1M');
  assert.equal(mapQuotaWindow('  PT30M  '), 'PT30M');
  assert.equal(mapQuotaWindow(''), undefined);
  assert.equal(mapQuotaWindow(null), undefined);

  const claudeInfo = { name: '@agentclientprotocol/claude-agent-acp', title: 'Claude Agent', version: '0.117.1' };
  const resetIso = '2026-12-31T20:00:00.000Z';

  // Real beansmile.3 shape: weekly-only (no 5h window), Fable weekly, extra_usage unavailable.
  const realLike = mapQuotaStatusResponse(
    'claude-custom',
    {
      pools: [
        {
          poolId: 'plan',
          label: 'Plan usage',
          state: 'available',
          meters: [
            { meterId: 'seven_day', label: 'Weekly limit', usedPercent: 59.9, window: 'P7D', resetsAt: resetIso, status: 'ok' },
          ],
        },
        {
          poolId: 'seven_day_fable',
          label: 'Fable weekly',
          state: 'available',
          meters: [
            { meterId: 'seven_day', label: 'Weekly limit', usedPercent: 1.8, window: 'P7D', resetsAt: resetIso },
          ],
        },
        {
          poolId: 'extra_usage',
          label: 'Extra usage',
          description: 'Extra usage is not set up',
          state: 'unavailable',
          meters: [],
        },
      ],
    },
    1_700_000_000_000,
    { agentInfo: claudeInfo },
  );

  assert.equal(realLike.agentId, 'claude-custom');
  assert.equal(realLike.checkedAt, 1_700_000_000_000);
  assert.deepEqual(
    realLike.groups.map((g) => g.name),
    ['Claude', 'Fable'],
  );
  assert.equal(realLike.groups[0]?.buckets.length, 1);
  assert.equal(realLike.groups[0]?.buckets[0]?.window, 'weekly');
  assert.ok(Math.abs((realLike.groups[0]?.buckets[0]?.remainingFraction ?? 0) - 0.401) < 1e-6);
  assert.equal(realLike.groups[0]?.buckets[0]?.resetTime, resetIso);
  assert.equal(realLike.groups[1]?.buckets[0]?.window, 'weekly');
  assert.ok(Math.abs((realLike.groups[1]?.buckets[0]?.remainingFraction ?? 0) - 0.982) < 1e-6);

  // Edge cases: out-of-bounds clamp, missing/null/NaN/Infinity, unavailable state/meter, exhausted, unknown duration.
  const edged = mapQuotaStatusResponse(
    'generic-agent',
    {
      pools: [
        {
          poolId: 'plan',
          label: 'Team Plan',
          state: 'exhausted',
          meters: [
            { meterId: 'over', label: 'Over limit', usedPercent: 135, window: 'PT5H' },
            { meterId: 'neg', label: 'Negative', usedPercent: -20, window: 'P7D' },
            { meterId: 'missing', label: 'Missing', window: 'P7D' },
            { meterId: 'null_val', label: 'Null', usedPercent: null, window: 'P7D' },
            { meterId: 'nan_val', label: 'NaN', usedPercent: Number.NaN, window: 'P7D' },
            { meterId: 'inf_val', label: 'Inf', usedPercent: Number.POSITIVE_INFINITY, window: 'P7D' },
            { meterId: 'meter_unavail', label: 'Off', usedPercent: 10, window: 'P7D', status: 'unavailable' },
            { meterId: 'custom_dur', usedPercent: 25, window: 'P1M', resetsAt: 'not-a-date' },
          ],
        },
        {
          poolId: 'unavail_pool',
          label: 'Unavailable Pool',
          state: 'unavailable',
          meters: [{ meterId: 'm1', usedPercent: 0, window: 'P7D' }],
        },
        {
          poolId: 'unknown_state_pool',
          label: 'Unknown State',
          state: 'mystery_state',
          meters: [{ meterId: 'm2', usedPercent: 10, window: 'P7D' }],
        },
        {
          poolId: 'exhausted_empty',
          label: 'Exhausted Without Percent',
          state: 'exhausted',
          meters: [{ meterId: 'm3', window: 'P7D' }],
        },
      ],
    },
    123,
    { agentInfo: { name: 'custom-agent', title: 'Custom Agent', version: '1.0.0' } },
  );

  assert.equal(edged.groups.length, 1);
  assert.equal(edged.groups[0]?.name, 'Team Plan');
  assert.deepEqual(
    edged.groups[0]?.buckets.map((b) => [b.window, b.name, b.remainingFraction, b.resetTime]),
    [
      ['5h', 'Over limit', 0, undefined],
      ['weekly', 'Negative', 1, undefined],
      ['P1M', 'P1M', 0.75, undefined],
    ],
  );

  // Invalid shape must throw instead of silently returning empty groups.
  assert.throws(
    () => mapQuotaStatusResponse('x', { nope: true }, 0),
    (err: unknown) => err instanceof AcpClientError && err.code === 'runtime',
  );
  assert.throws(
    () => mapQuotaStatusResponse('x', 'bad', 0),
    (err: unknown) => err instanceof AcpClientError && err.code === 'runtime',
  );
});

test('AcpClientManager: 临时进程成功/失败/超时/不支持均完整清理（不发 prompt、不带 MCP、session/delete 与进程退出）', async () => {
  const subDir = fs.mkdtempSync(path.join(testDir, 'temp-lifecycle-'));
  const cfgPath = path.join(subDir, 'acp.json');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000, now: () => 1_700_000_000_123 });
  const timeoutManager = new AcpClientManager({ probeTimeoutMs: 1500, now: () => 1_700_000_000_123 });

  const cases = [
    { id: 'quota-ok', mode: 'weekly-only', tracePath: path.join(subDir, 'ok.jsonl') },
    { id: 'quota-err', mode: 'error', tracePath: path.join(subDir, 'err.jsonl') },
    { id: 'quota-hang', mode: 'hang', tracePath: path.join(subDir, 'hang.jsonl') },
    { id: 'quota-mnf', mode: 'method-not-found', tracePath: path.join(subDir, 'mnf.jsonl') },
  ];

  for (const c of cases) {
    manager.upsertAgent(
      c.id,
      {
        name: c.id,
        command: process.execPath,
        args: [claudeQuotaFixture, `--quota-mode=${c.mode}`, `--trace-file=${c.tracePath}`],
        cwd: workspaceDir,
      },
      cfgPath,
    );
  }

  try {
    // 1. Success + concurrent dedupe
    const p1 = manager.fetchUsage('quota-ok', cfgPath);
    const p2 = manager.fetchUsage('quota-ok', cfgPath);
    assert.equal(p1, p2);
    const usage = await p1;
    assert.equal(usage.groups.length, 2);
    assert.deepEqual(usage.groups.map((g) => g.name), ['Claude', 'Fable']);

    const okTrace = readTrace(cases[0]!.tracePath);
    assert.deepEqual(
      okTrace.filter((e) => e.event === 'rpc').map((e) => e.method),
      ['initialize', 'session/new', 'quota/status', 'session/delete'],
    );
    const sessionNewEvent = okTrace.find((e) => e.event === 'rpc' && e.method === 'session/new');
    assert.equal(sessionNewEvent?.mcpCount, 0);
    assert.equal(okTrace.some((e) => e.method === 'session/prompt'), false);
    const okPid = okTrace[0]?.pid as number;
    assert.equal(await waitForPidExit(okPid), true, '成功路径临时进程应已退出');
    assert.equal(okTrace.at(-1)?.remainingSessions, 0, '成功路径临时会话应已删除');

    // 2. Error from quota/status
    await assert.rejects(
      () => manager.fetchUsage('quota-err', cfgPath),
      (err: unknown) => err instanceof AcpClientError && err.code === 'runtime',
    );
    const errTrace = readTrace(cases[1]!.tracePath);
    assert.deepEqual(
      errTrace.filter((e) => e.event === 'rpc').map((e) => e.method),
      ['initialize', 'session/new', 'quota/status', 'session/delete'],
    );
    assert.equal(await waitForPidExit(errTrace[0]?.pid as number), true, '失败路径临时进程应已退出');
    assert.equal(errTrace.at(-1)?.remainingSessions, 0, '失败路径临时会话应已删除');

    // 3. Timeout on quota/status
    await assert.rejects(
      () => timeoutManager.fetchUsage('quota-hang', cfgPath),
      (err: unknown) => err instanceof AcpClientError && err.code === 'timeout',
    );
    const hangTrace = readTrace(cases[2]!.tracePath);
    assert.ok(hangTrace.some((e) => e.event === 'rpc' && e.method === 'quota/status'));
    assert.equal(await waitForPidExit(hangTrace[0]?.pid as number), true, '超时路径临时进程应已退出');

    // 4. Method not found (-32601) -> unsupported
    await assert.rejects(
      () => manager.fetchUsage('quota-mnf', cfgPath),
      (err: unknown) => err instanceof AcpClientError && err.code === 'unsupported',
    );
    const mnfTrace = readTrace(cases[3]!.tracePath);
    assert.deepEqual(
      mnfTrace.filter((e) => e.event === 'rpc').map((e) => e.method),
      ['initialize', 'session/new', 'quota/status', 'session/delete'],
    );
    assert.equal(await waitForPidExit(mnfTrace[0]?.pid as number), true, '不支持路径临时进程应已退出');
  } finally {
    await Promise.all([manager.closeAll(), timeoutManager.closeAll()]);
  }
});

test('AcpClientManager: 优先复用空闲会话；对话运行中时跳过忙碌会话起临时进程且不影响运行中的对话', async () => {
  const subDir = fs.mkdtempSync(path.join(testDir, 'reuse-session-'));
  const cfgPath = path.join(subDir, 'acp.json');
  const tracePath = path.join(subDir, 'reuse.jsonl');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000, now: () => 1_700_000_000_456 });

  manager.upsertAgent(
    'arbitrary-id',
    {
      name: 'Arbitrary Quota Agent',
      command: process.execPath,
      args: [
        claudeQuotaFixture,
        '--quota-mode=weekly-only',
        '--prompt-delay-ms=1000',
        `--trace-file=${tracePath}`,
      ],
      cwd: workspaceDir,
    },
    cfgPath,
  );

  try {
    // Run one turn to create a warm idle session.
    const firstTurn = await manager.runPrompt({
      agentId: 'arbitrary-id',
      prompt: 'hi',
      cwd: workspaceDir,
      customPath: cfgPath,
    });
    const traceAfterTurn = readTrace(tracePath);
    const warmPid = traceAfterTurn.find((e) => e.event === 'rpc' && e.method === 'session/new')?.pid as number;
    assert.ok(warmPid > 0);

    // Idle reuse: must hit warmPid directly, no second process, no session/delete.
    const idleUsage = await manager.fetchUsage('arbitrary-id', cfgPath);
    assert.deepEqual(idleUsage.groups.map((g) => g.name), ['Claude', 'Fable']);
    const traceAfterIdleUsage = readTrace(tracePath);
    const pidsAfterIdle = new Set(traceAfterIdleUsage.map((e) => e.pid));
    assert.equal(pidsAfterIdle.size, 1, '空闲会话存在时应直接复用，不起临时进程');
    assert.equal(
      traceAfterIdleUsage.some((e) => e.event === 'rpc' && e.method === 'session/delete'),
      false,
      '复用热会话时不得删除热会话',
    );

    // Busy session: start a slow turn on warmPid and immediately call fetchUsage.
    const busyTurnPromise = manager.runPrompt({
      agentId: 'arbitrary-id',
      sessionId: firstTurn.sessionId,
      prompt: 'slow',
      cwd: workspaceDir,
      customPath: cfgPath,
    });
    const promptSeenDeadline = Date.now() + 3000;
    while (
      Date.now() < promptSeenDeadline &&
      readTrace(tracePath).filter((e) => e.event === 'rpc' && e.method === 'session/prompt').length < 2
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(
      readTrace(tracePath).filter((e) => e.event === 'rpc' && e.method === 'session/prompt').length,
      2,
      '测试前提：第二轮 session/prompt 应已在运行中',
    );

    const usageWhileBusy = await manager.fetchUsage('arbitrary-id', cfgPath);
    assert.deepEqual(usageWhileBusy.groups.map((g) => g.name), ['Claude', 'Fable']);
    const traceAfterBusy = readTrace(tracePath);
    const tempPids = [...new Set(traceAfterBusy.map((e) => e.pid))].filter((pid) => pid !== warmPid);
    assert.equal(tempPids.length, 1, '唯一热会话忙碌时应起临时进程查询，不能排队阻塞对话');
    const tempPid = tempPids[0]!;
    assert.equal(await waitForPidExit(tempPid), true, '忙碌回退的临时进程完成后应立即退出');
    assert.ok(
      traceAfterBusy.some((e) => e.pid === tempPid && e.event === 'rpc' && e.method === 'session/delete'),
      '临时进程的会话应被删除',
    );

    // Running turn must still succeed completely untouched.
    const busyTurnResult = await busyTurnPromise;
    assert.equal(busyTurnResult.stopReason, 'end_turn');
    assert.equal(busyTurnResult.text, 'turn-complete');
    assert.equal(isPidAlive(warmPid), true, '运行中的热会话进程不应被影响');
  } finally {
    await manager.closeAll();
  }
});

test('能力探测与隐私防护: 不声明能力的智能体报 unsupported、邮箱绝不外泄、agy 路径不回归', async () => {
  const subDir = fs.mkdtempSync(path.join(testDir, 'cap-privacy-'));
  const cfgPath = path.join(subDir, 'acp.json');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000, now: () => 1_700_000_000_789 });

  manager.upsertAgent(
    'no-quota-agent',
    {
      name: 'Old Agent',
      command: process.execPath,
      args: [claudeQuotaFixture, '--no-quota', '--agent-name=old-acp', '--agent-title=Old Agent'],
      cwd: workspaceDir,
    },
    cfgPath,
  );
  manager.upsertAgent(
    'my-custom-cap-agent',
    {
      name: 'Custom Cap Agent',
      command: process.execPath,
      args: [claudeQuotaFixture, '--quota-mode=leak-email'],
      cwd: workspaceDir,
    },
    cfgPath,
  );
  manager.upsertAgent(
    'err-email-agent',
    {
      name: 'Err Email Agent',
      command: process.execPath,
      args: [claudeQuotaFixture, '--quota-mode=error-email'],
      cwd: workspaceDir,
    },
    cfgPath,
  );
  manager.upsertAgent(
    'agy-compat',
    {
      name: 'Antigravity',
      command: process.execPath,
      args: [agyFixture],
      cwd: workspaceDir,
    },
    cfgPath,
  );

  try {
    // Agent without agentCapabilities.quota
    assert.equal(supportsQuotaStatus({ protocolVersion: 1, agentCapabilities: {} }), false);
    assert.equal(supportsQuotaStatus({ protocolVersion: 1, agentCapabilities: { quota: null } as any }), false);
    assert.equal(supportsQuotaStatus({ protocolVersion: 1, agentCapabilities: { quota: {} } as any }), true);

    const oldStatus = await manager.probeAgent('no-quota-agent', cfgPath);
    assert.equal(oldStatus.supportsUsage, false);
    await assert.rejects(
      () => manager.fetchUsage('no-quota-agent', cfgPath),
      (err: unknown) => err instanceof AcpClientError && err.code === 'unsupported',
    );

    // Arbitrary agent id declaring quota -> supported, and emails stripped/dropped completely.
    const capStatus = await manager.probeAgent('my-custom-cap-agent', cfgPath);
    assert.equal(capStatus.supportsUsage, true);
    const leakedView = await manager.fetchUsage('my-custom-cap-agent', cfgPath);
    const serialized = JSON.stringify(leakedView);
    assert.equal(serialized.includes('@example.com'), false, `返回里不能包含邮箱: ${serialized}`);
    assert.equal(serialized.includes('leak-'), false, `返回里不能透传账号字段: ${serialized}`);

    assert.equal(redactQuotaText('owner alice@example.com').includes('@example.com'), false);

    // Error message containing email must be redacted.
    await assert.rejects(
      () => manager.fetchUsage('err-email-agent', cfgPath),
      (err: unknown) => {
        assert.ok(err instanceof AcpClientError);
        assert.equal(err.message.includes('@example.com'), false, `错误信息不能包含邮箱: ${err.message}`);
        return true;
      },
    );

    // Antigravity path unchanged.
    assert.equal(supportsAcpUsageCli({ command: 'agy', args: ['acp'] }), true);
    assert.equal(buildStatusView('antigravity', { command: 'agy', args: ['acp'] }).supportsUsage, true);
    const agyUsage = await manager.fetchUsage('agy-compat', cfgPath);
    assert.equal(agyUsage.groups[0]?.name, 'Gemini Models');
    assert.deepEqual(
      agyUsage.groups[0]?.buckets.map((b) => b.window),
      ['5h', 'weekly'],
    );
  } finally {
    await manager.closeAll();
  }
});

test('AcpUsageQuota 前端与三语提示: Claude + Fable 仅每周、空态（card & inspector）、unsupported 与 ISO 时长', async () => {
  assert.equal(formatQuotaWindowLabel({ window: 'PT5H', name: '5-hour limit' }), '5 小时剩余');
  assert.equal(formatQuotaWindowLabel({ window: 'P7D', name: 'Weekly limit' }), '每周剩余');
  assert.equal(formatQuotaWindowLabel({ window: 'P1M', name: 'Monthly cap' }), 'Monthly cap');

  // i18n keys present across all three locales
  assert.ok(enDialogs['dialogs.acpQuota.unsupported']?.length);
  assert.ok(zhHansDialogs['dialogs.acpQuota.unsupported']?.length);
  assert.ok(zhHantDialogs['dialogs.acpQuota.unsupported']?.length);

  const now = Date.now();
  const resetTime = new Date(now + 4 * 86_400_000 + 6 * 3_600_000).toISOString();
  const claudeUsage = {
    agentId: 'cc-remote',
    checkedAt: now,
    groups: [
      {
        name: 'Claude',
        buckets: [{ id: 'plan:seven_day', name: 'Weekly limit', window: 'weekly', remainingFraction: 0.401, resetTime }],
      },
      {
        name: 'Fable',
        buckets: [{ id: 'seven_day_fable:seven_day', name: 'Weekly limit', window: 'weekly', remainingFraction: 0.982, resetTime }],
      },
    ],
  };

  const inspectorHtml = await renderUi(
    h(AcpUsageQuota, {
      agentId: 'cc-remote',
      variant: 'inspector',
      initialState: { loading: false, usage: claudeUsage, error: null },
    }),
  );
  assert.ok(inspectorHtml.includes('Claude'));
  assert.ok(inspectorHtml.includes('Fable'));
  assert.ok(inspectorHtml.includes('每周剩余'));
  assert.ok(inspectorHtml.includes('40%'));
  assert.ok(inspectorHtml.includes('98%'));
  assert.equal(inspectorHtml.includes('5 小时剩余'), false);

  const cardEmptyHtml = await renderUi(
    h(AcpUsageQuota, {
      agentId: 'cc-remote',
      variant: 'card',
      initialState: { loading: false, usage: { agentId: 'cc-remote', checkedAt: now, groups: [] }, error: null },
    }),
  );
  assert.ok(cardEmptyHtml.includes(zhHansDialogs['dialogs.acpQuota.empty']!));
  assert.equal(cardEmptyHtml.includes('0%'), false);
  assert.equal(cardEmptyHtml.includes('100%'), false);

  const unsupportedHtml = await renderUi(
    h(AcpUsageQuota, {
      agentId: 'cc-remote',
      variant: 'inspector',
      initialState: { loading: false, usage: null, error: zhHansDialogs['dialogs.acpQuota.unsupported'] },
    }),
  );
  assert.ok(unsupportedHtml.includes(zhHansDialogs['dialogs.acpQuota.unsupported']!));
  assert.equal(unsupportedHtml.includes('0%'), false);
  assert.equal(unsupportedHtml.includes('100%'), false);
});
