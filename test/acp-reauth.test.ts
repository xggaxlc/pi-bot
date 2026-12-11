/**
 * #817 回归：ACP 已登录时点「重新授权」，不得在换号完成前显示成功。
 *
 * 用假 manager + 可控时序（不依赖真实账号、外部 CLI 或端口），复现 issue 的隔离对照：
 * 重新授权开始后旧登录一直可用、本次 authenticate 尚未完成时，attempt 必须保持 pending，
 * 且本次授权流程（spawned 连接）不得被主动关闭。
 * 同时守护 #816：首次登录（开始时未就绪）在网页登录完成、authenticate 不返回时仍要凭探测就绪收口。
 * #818：登录状态判定改为读取缓存（listStatuses，不 spawn），不得再为判定并发探测而与 authenticate 抢连接。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { AGENT_METHODS } from '@agentclientprotocol/sdk/unstable';
import type { AcpAgentStatus } from '../src/contracts/acp.js';

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-reauth-'));
const dataDir = path.join(testRoot, 'data');
const workspaceDir = path.join(testRoot, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });
process.env.PI_BOT_DATA = process.env.PI_BOT_DATA || dataDir;

const { AcpAuthFlow } = await import('../src/runtime/acp-auth.js');
const { saveAcpConfig } = await import('../src/domain/acp-config.js');

const ACP_PATH = path.join(testRoot, 'acp.json');
saveAcpConfig(
  {
    acpAgents: {
      codebuddy: {
        name: 'CodeBuddy Code',
        command: 'codebuddy',
        args: ['--acp'],
        cwd: workspaceDir,
      },
    },
  },
  ACP_PATH,
);

after(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

const AUTH_METHODS = [{ id: 'internal', name: 'Login with WeChat', type: 'agent' as const }];

interface FakeScenario {
  /** 授权开始时该智能体是否已有可用登录（旧账号仍可用 = 重新授权场景）。 */
  readyFromStart: boolean;
  /** 第 N 次 probeAgent 调用（从 1 数）之后探测结果变为就绪，模拟网页登录完成；undefined 表示始终按 readyFromStart。 */
  readyAfterProbes?: number;
  /** authenticate RPC 的行为：hang = 网页完成后永不返回（#816/#817 的真实形态）。 */
  authenticate: 'hang' | 'resolve';
  /** 是否像 CodeBuddy 那样在 authenticate 期间推送授权链接通知。 */
  notifyAuthUrl: boolean;
  /** probeAgent 单次耗时（ms），模拟慢机器上探测进程初始化缓慢。 */
  probeDelayMs?: number;
  /** 前 N 次 probeAgent 调用抛错，模拟探测偶发失败（窗口内应能重试到就绪）。 */
  failFirstProbes?: number;
  /** authenticate RPC 返回前的耗时（ms）。 */
  authDelayMs?: number;
  /**
   * 模拟 #818 的真实竞争：authenticate 的 spawn 与在途探测争抢同一个 agent/CLI 时直接失败。
   * 旧实现会在判定登录状态时并发探测，从而在 authenticate spawn 时命中这里。
   */
  raceWithProbe?: boolean;
}

interface FakeRecorder {
  probeCalls: number;
  authenticateCalls: number;
  spawnedCloses: number;
  closeSessionsCalls: number;
  inFlightProbes: number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function createFakeManager(scenario: FakeScenario) {
  const recorder: FakeRecorder = {
    probeCalls: 0,
    authenticateCalls: 0,
    spawnedCloses: 0,
    closeSessionsCalls: 0,
    inFlightProbes: 0,
  };

  const isReadyNow = (): boolean => {
    if (scenario.readyAfterProbes !== undefined) {
      return recorder.probeCalls >= scenario.readyAfterProbes;
    }
    return scenario.readyFromStart;
  };

  const buildStatus = (): AcpAgentStatus => {
    const ready = isReadyNow();
    return {
      id: 'codebuddy',
      name: 'CodeBuddy Code',
      command: 'codebuddy',
      args: ['--acp'],
      envKeys: [],
      permissionMode: 'follow_policy',
      timeoutSec: 600,
      enabled: true,
      connected: true,
      authenticated: ready ? true : false,
      needsAuth: !ready,
      authMethods: [...AUTH_METHODS],
      supportsLogout: false,
      supportsLoadSession: true,
      models: [],
      thinkingLevels: [],
      ...(ready ? {} : { error: 'ACP 智能体需要登录' }),
    };
  };

  const manager = {
    getCachedAuthMethods: (agentId: string) => (agentId === 'codebuddy' ? [...AUTH_METHODS] : []),
    // 缓存状态（不 spawn）：startAuth 用它同步判定首次登录 / 重新授权（#818）。
    listStatuses: () => [buildStatus()],
    probeAgent: async () => {
      recorder.probeCalls += 1;
      recorder.inFlightProbes += 1;
      try {
        if (scenario.probeDelayMs) await sleep(scenario.probeDelayMs);
        if (scenario.failFirstProbes !== undefined && recorder.probeCalls <= scenario.failFirstProbes) {
          throw new Error('simulated probe failure');
        }
        return buildStatus();
      } finally {
        recorder.inFlightProbes -= 1;
      }
    },
    spawnAndInitialize: async (
      _config: unknown,
      options?: { onCustomNotification?: (method: string, params: unknown) => void },
    ) => {
      if (scenario.raceWithProbe && recorder.inFlightProbes > 0) {
        throw new Error('simulated ACP CLI spawn race: authenticate started while a probe was in flight');
      }
      return {
        connection: {
          agent: {
            request: async (method: string) => {
              assert.equal(method, AGENT_METHODS.authenticate);
              recorder.authenticateCalls += 1;
              if (scenario.notifyAuthUrl) {
                options?.onCustomNotification?.('_codebuddy.ai/authUrl', {
                  authUrl: 'https://copilot.tencent.com/login?platform=CLI&state=reauth-secret',
                  provider: 'internal',
                });
              }
              if (scenario.authDelayMs) await sleep(scenario.authDelayMs);
              if (scenario.authenticate === 'resolve') return {};
              return await new Promise<never>(() => {});
            },
          },
        },
        close: async () => {
          recorder.spawnedCloses += 1;
        },
      };
    },
    closeSessionsForAgent: async () => {
      recorder.closeSessionsCalls += 1;
    },
  };

  return { manager: manager as never, recorder };
}

function newFlow(manager: unknown, overrides: { authenticateTimeoutMs?: number } = {}) {
  return new AcpAuthFlow({
    manager: manager as never,
    agentProbeInitialDelayMs: 15,
    agentProbeMaxDelayMs: 25,
    authenticateTimeoutMs: overrides.authenticateTimeoutMs ?? 5_000,
  });
}

async function waitForView(
  flow: InstanceType<typeof AcpAuthFlow>,
  attemptId: string,
  predicate: (status: string) => boolean,
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  let view = flow.getAttempt('codebuddy', attemptId);
  while (Date.now() < deadline && view && !predicate(view.status)) {
    await new Promise((r) => setTimeout(r, 10));
    view = flow.getAttempt('codebuddy', attemptId);
  }
  return view;
}

test('#817 回归：重新授权时旧登录一直可用、authenticate 未返回 → 保持 pending 且不关闭本次授权流程', async () => {
  const { manager, recorder } = createFakeManager({
    readyFromStart: true,
    authenticate: 'hang',
    notifyAuthUrl: true,
  });
  const flow = newFlow(manager);
  try {
    const started = await flow.startAuth('codebuddy', 'internal', ACP_PATH);
    assert.equal(started.status, 'pending');

    // 足够跑过多次「首次状态检查」（探测周期 15–25ms）
    await new Promise((r) => setTimeout(r, 400));

    const view = flow.getAttempt('codebuddy', started.attemptId);
    assert.ok(view, '授权会话应仍然存在');
    assert.equal(
      view.status,
      'pending',
      `重新授权时探测到旧登录仍可用不得结算为 authorized（实际 ${view.status}）`,
    );
    assert.equal(recorder.authenticateCalls, 1);
    assert.equal(recorder.spawnedCloses, 0, '本次授权流程不得被提前取消/关闭');
    assert.equal(recorder.closeSessionsCalls, 0, '换号完成前不得清理旧热会话');
  } finally {
    flow.cancelAllAttempts();
  }
});

test('#816 保护：首次登录（开始时未就绪）网页完成后探测就绪、authenticate 不返回 → 仍结算 authorized', async () => {
  const { manager, recorder } = createFakeManager({
    readyFromStart: false,
    readyAfterProbes: 3,
    authenticate: 'hang',
    notifyAuthUrl: true,
  });
  const flow = newFlow(manager);
  try {
    const started = await flow.startAuth('codebuddy', 'internal', ACP_PATH);
    assert.equal(started.status, 'pending');

    const view = await waitForView(flow, started.attemptId, (status) => status !== 'pending');
    assert.ok(view);
    assert.equal(view.status, 'authorized', view.error);
    assert.equal(view.agentStatus?.authenticated, true);
    assert.equal(recorder.closeSessionsCalls, 1);
    assert.equal(recorder.spawnedCloses, 1, '收口后应关闭 spawned authenticate 连接');
  } finally {
    flow.cancelAllAttempts();
  }
});

test('#817 场景 C：重新授权后 authenticate 返回 → 结算 authorized', async () => {
  const { manager, recorder } = createFakeManager({
    readyFromStart: true,
    authenticate: 'resolve',
    notifyAuthUrl: true,
  });
  const flow = newFlow(manager);
  try {
    const started = await flow.startAuth('codebuddy', 'internal', ACP_PATH);
    const view = await waitForView(flow, started.attemptId, (status) => status !== 'pending');
    assert.ok(view);
    assert.equal(view.status, 'authorized', view.error);
    assert.equal(view.agentStatus?.authenticated, true);
    assert.equal(recorder.closeSessionsCalls, 1, '换号完成后应清理旧热会话');
  } finally {
    flow.cancelAllAttempts();
  }
});

test('#817 场景 D：重新授权超时 → error（不得报成功）且关闭本次授权连接', async () => {
  const { manager, recorder } = createFakeManager({
    readyFromStart: true,
    authenticate: 'hang',
    notifyAuthUrl: true,
  });
  const flow = newFlow(manager, { authenticateTimeoutMs: 200 });
  try {
    const started = await flow.startAuth('codebuddy', 'internal', ACP_PATH);
    const view = await waitForView(flow, started.attemptId, (status) => status !== 'pending');
    assert.ok(view);
    assert.equal(view.status, 'error', '重新授权超时必须按失败收口');
    assert.match(view.error ?? '', /重试/);
    assert.equal(recorder.spawnedCloses, 1, '超时收口后应关闭 spawned authenticate 连接');
    assert.equal(recorder.closeSessionsCalls, 0, '未确认换号完成不得清理旧热会话');
  } finally {
    flow.cancelAllAttempts();
  }
});

test('#818 回归：首次登录时 probeAgent 很慢，authenticate 返回 → 不再因并发探测抢连接而 error，仍结算 authorized', async () => {
  const { manager, recorder } = createFakeManager({
    readyFromStart: false,
    readyAfterProbes: 1,
    authenticate: 'resolve',
    notifyAuthUrl: true,
    probeDelayMs: 120,
    authDelayMs: 40,
    raceWithProbe: true,
  });
  const flow = newFlow(manager);
  try {
    const started = await flow.startAuth('codebuddy', 'internal', ACP_PATH);
    assert.equal(started.status, 'pending');
    const view = await waitForView(flow, started.attemptId, (status) => status !== 'pending', 5_000);
    assert.ok(view);
    assert.equal(view.status, 'authorized', view.error);
    assert.equal(view.agentStatus?.authenticated, true);
    assert.equal(recorder.authenticateCalls, 1, '只应有一次 authenticate 请求');
    assert.equal(recorder.closeSessionsCalls, 1, '收口后应清理旧热会话');
  } finally {
    flow.cancelAllAttempts();
  }
});

test('#818 回归：首次登录时 probeAgent 慢并抛错，authenticate 返回 → 仍能在窗口内结算 authorized', async () => {
  const { manager, recorder } = createFakeManager({
    readyFromStart: false,
    readyAfterProbes: 2,
    authenticate: 'resolve',
    notifyAuthUrl: true,
    probeDelayMs: 80,
    failFirstProbes: 1,
    authDelayMs: 40,
    raceWithProbe: true,
  });
  const flow = newFlow(manager);
  try {
    const started = await flow.startAuth('codebuddy', 'internal', ACP_PATH);
    const view = await waitForView(flow, started.attemptId, (status) => status !== 'pending', 5_000);
    assert.ok(view);
    assert.equal(view.status, 'authorized', view.error);
    assert.ok(recorder.probeCalls >= 2, `应经过抛错与重试探测（实际 ${recorder.probeCalls}）`);
  } finally {
    flow.cancelAllAttempts();
  }
});

test('#818 回归：重新授权时 probeAgent 慢/就绪也不凭探测结算，authenticate 返回才 authorized', async () => {
  const { manager, recorder } = createFakeManager({
    readyFromStart: true,
    authenticate: 'resolve',
    notifyAuthUrl: true,
    probeDelayMs: 60,
    authDelayMs: 200,
    raceWithProbe: true,
  });
  const flow = newFlow(manager);
  try {
    const started = await flow.startAuth('codebuddy', 'internal', ACP_PATH);
    assert.equal(started.status, 'pending');

    await sleep(100);
    const mid = flow.getAttempt('codebuddy', started.attemptId);
    assert.ok(mid);
    assert.equal(mid.status, 'pending', `authenticate 返回前必须保持 pending（实际 ${mid.status}）`);
    assert.equal(recorder.probeCalls, 0, '重新授权不应调度探测循环，避免与 authenticate 抢连接');

    const view = await waitForView(flow, started.attemptId, (status) => status !== 'pending', 5_000);
    assert.ok(view);
    assert.equal(view.status, 'authorized', view.error);
    assert.equal(recorder.authenticateCalls, 1);
  } finally {
    flow.cancelAllAttempts();
  }
});
