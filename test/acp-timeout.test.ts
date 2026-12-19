import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-timeout-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { ACP_DEFAULT_TIMEOUT_SEC, ACP_MAX_TURN_WALL_CLOCK_SEC } = await import('../src/domain/acp-config.js');
const { AcpClientError, AcpClientManager, resolvePromptIdleTimeoutMs } = await import(
  '../src/runtime/acp-manager.js'
);
const { resolveTurnWatchdogBounds } = await import('../src/runtime/acp/turn-watchdog.js');
const { AcpDirectChatRunner } = await import('../src/runtime/acp/direct-chat/runner.js');
const { AcpPlatformBridge } = await import('../src/runtime/acp-platform-bridge.js');

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

after(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

function writeAgentConfig(cfgPath: string, agentId = 'timeout-agent', timeoutSec = ACP_DEFAULT_TIMEOUT_SEC): void {
  const manager = new AcpClientManager({ probeTimeoutMs: 5000 });
  manager.upsertAgent(
    agentId,
    {
      name: 'Timeout Agent',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
      permissionMode: 'auto_allow',
      timeoutSec,
    },
    cfgPath,
  );
}

test('ACP_MAX_TURN_WALL_CLOCK_SEC 默认给出 4 小时硬兜底上限', () => {
  assert.equal(ACP_DEFAULT_TIMEOUT_SEC, 600);
  assert.equal(ACP_MAX_TURN_WALL_CLOCK_SEC, 4 * 3600);
});

test('resolvePromptIdleTimeoutMs：显式 idleTimeoutMs 优先于 agent timeoutSec，且不被 1h 上限截断', () => {
  assert.equal(resolvePromptIdleTimeoutMs(undefined, undefined, 600), 600_000);
  // Swarm 默认 30 分钟 + 余量：不被 agent 配置的默认 600s 看门狗截断
  assert.equal(resolvePromptIdleTimeoutMs(undefined, 30 * 60_000 + 10_000, 600), 1_810_000);
  // 设置上限 1440 分钟 + 余量：不被 ACP_MAX_TIMEOUT_SEC（1h）截断
  assert.ok(resolvePromptIdleTimeoutMs(undefined, 1440 * 60_000 + 10_000, 600) > 3600 * 1000);
  // manager 级测试覆写的优先级最高
  assert.equal(resolvePromptIdleTimeoutMs(120, 30 * 60_000, 600), 120);
  // 非法值回退到 agent timeoutSec
  assert.equal(resolvePromptIdleTimeoutMs(undefined, 0, 600), 600_000);
  assert.equal(resolvePromptIdleTimeoutMs(undefined, Number.NaN, 600), 600_000);
});

test('runPrompt 的 idleTimeoutMs 覆盖 agent 配置的默认 600s 看门狗', async () => {
  const cfgPath = path.join(testDir, 'acp-per-turn-idle.json');
  writeAgentConfig(cfgPath); // timeoutSec = 600
  const manager = new AcpClientManager({ probeTimeoutMs: 5000, maxTurnWallClockMs: 5000 });

  try {
    const warm = await manager.runPrompt({
      agentId: 'timeout-agent',
      prompt: 'warm-up',
      cwd: workspaceDir,
      customPath: cfgPath,
    });
    assert.ok(warm.text.includes('turn=1'));

    await assert.rejects(
      () =>
        manager.runPrompt({
          agentId: 'timeout-agent',
          prompt: 'DELAY_MS:1500',
          cwd: workspaceDir,
          sessionId: warm.sessionId,
          idleTimeoutMs: 150,
          customPath: cfgPath,
        }),
      (err: unknown) =>
        err instanceof AcpClientError &&
        err.code === 'timeout' &&
        err.message.includes('连续 150 毫秒无响应') &&
        err.partial?.reason === 'idle',
    );
  } finally {
    await manager.closeAll();
  }
});

test('持续流式输出自动续期空闲超时，不中断长轮次且保留热会话', async () => {
  const cfgPath = path.join(testDir, 'acp-stream-renew.json');
  writeAgentConfig(cfgPath);
  // 800ms 空闲窗口，每 60ms 发一块共 18 块（~1080ms+ > 800ms，步进余量 >13:1 防并发 flake）
  const manager = new AcpClientManager({
    probeTimeoutMs: 15_000,
    promptIdleTimeoutMs: 800,
    maxTurnWallClockMs: 10_000,
  });

  try {
    const first = await manager.runPrompt({
      agentId: 'timeout-agent',
      prompt: 'STREAM_STEPS:18:60',
      cwd: workspaceDir,
      customPath: cfgPath,
    });
    assert.ok(first.text.includes('step-1;step-2;step-3;step-4;step-5;step-6;') && first.text.includes('step-18;'));
    assert.ok(first.text.includes('turn=1'));

    const second = await manager.runPrompt({
      agentId: 'timeout-agent',
      prompt: 'follow-up',
      cwd: workspaceDir,
      sessionId: first.sessionId,
      customPath: cfgPath,
    });
    assert.ok(second.text.includes('turn=2'), '续期完成后的热会话应被保留而非驱逐');
  } finally {
    await manager.closeAll();
  }
});

test('真正静默卡死仍按空闲窗口超时，并驱逐失效热会话', async () => {
  const cfgPath = path.join(testDir, 'acp-silent-hang.json');
  writeAgentConfig(cfgPath);
  const manager = new AcpClientManager({
    probeTimeoutMs: 15_000,
    promptIdleTimeoutMs: 250,
    maxTurnWallClockMs: 10_000,
  });

  try {
    const warm = await manager.runPrompt({
      agentId: 'timeout-agent',
      prompt: 'warm-up',
      cwd: workspaceDir,
      customPath: cfgPath,
    });
    assert.ok(warm.text.includes('turn=1'));

    await assert.rejects(
      () =>
        manager.runPrompt({
          agentId: 'timeout-agent',
          prompt: 'DELAY_MS:2000',
          cwd: workspaceDir,
          sessionId: warm.sessionId,
          customPath: cfgPath,
        }),
      (err: unknown) =>
        err instanceof AcpClientError &&
        err.code === 'timeout' &&
        err.message.includes('连续 250 毫秒无响应') &&
        err.partial?.sessionId === warm.sessionId &&
        err.partial?.reason === 'idle' &&
        err.partial?.resumable === true,
    );

    const recovered = await manager.runPrompt({
      agentId: 'timeout-agent',
      prompt: 'after-timeout',
      cwd: workspaceDir,
      sessionId: warm.sessionId,
      customPath: cfgPath,
    });
    assert.ok(recovered.text.includes('turn=1'), '超时后应驱逐并重建子进程');
  } finally {
    await manager.closeAll();
  }
});

test('即使持续有输出，超过单轮总耗时硬上限仍强制中止', async () => {
  const cfgPath = path.join(testDir, 'acp-wall-clock-cap.json');
  writeAgentConfig(cfgPath);
  // 空闲窗口 600ms（每 60ms 一块不会触发空闲，10:1 余量），硬上限 800ms 会截断 25 块（~1500ms）输出
  const manager = new AcpClientManager({
    probeTimeoutMs: 15_000,
    promptIdleTimeoutMs: 600,
    maxTurnWallClockMs: 800,
  });

  try {
    await assert.rejects(
      () =>
        manager.runPrompt({
          agentId: 'timeout-agent',
          prompt: 'STREAM_STEPS:25:60',
          cwd: workspaceDir,
          customPath: cfgPath,
        }),
      (err: unknown) =>
        err instanceof AcpClientError &&
        err.code === 'timeout' &&
        err.message.includes('单轮总耗时超过上限') &&
        typeof err.partial?.sessionId === 'string' &&
        err.partial.sessionId.length > 0 &&
        err.partial.reason === 'wall_clock' &&
        err.partial.resumable === true &&
        err.partial.text.includes('step-1;'),
    );
  } finally {
    await manager.closeAll();
  }
});

test('AcpPlatformBridge 执行工具等待期间暂停空闲计时，结束后恢复重计', async () => {
  const cfgPath = path.join(testDir, 'acp-bridge-hold.json');
  writeAgentConfig(cfgPath);
  const manager = new AcpClientManager({
    probeTimeoutMs: 15_000,
    promptIdleTimeoutMs: 500,
    maxTurnWallClockMs: 10_000,
  });

  const fakeServices = {
    store: {
      getBot: (id: string) =>
        id === 'bot-timeout'
          ? { id, name: 'Bot Timeout', acpAgentId: 'timeout-agent', model: 'mock' }
          : undefined,
    },
    searchMemory: async () => {
      // 3 倍空闲阈值（1500ms > 500ms）：全靠 bridge beginHold/endHold 护航不误超时
      await delay(1500);
      return 'slow-memory-ok';
    },
  };

  const bridge = new AcpPlatformBridge(() => fakeServices as never);
  const conversationId = 'conv-bridge-hold';

  try {
    const server = await bridge.getOrCreateSessionServer({
      botId: 'bot-timeout',
      conversationId,
      sessionKind: 'dm',
    });

    const ok = await manager.runPrompt({
      agentId: 'timeout-agent',
      prompt: 'CALL_MCP:memory_search:{"query":"check"}',
      cwd: workspaceDir,
      mcpServers: [server],
      bindActivity: (control) => bridge.trackTurnActivity(conversationId, control),
      customPath: cfgPath,
    });
    assert.ok(ok.text.includes('slow-memory-ok'));

    // 确认桥接返回后空闲计时已恢复重计：之后若静默卡死应在 ~500ms 内超时
    await assert.rejects(
      () =>
        manager.runPrompt({
          agentId: 'timeout-agent',
          prompt: 'DELAY_MS:3000',
          cwd: workspaceDir,
          sessionId: ok.sessionId,
          mcpServers: [server],
          bindActivity: (control) => bridge.trackTurnActivity(conversationId, control),
          customPath: cfgPath,
        }),
      (err: unknown) =>
        err instanceof AcpClientError &&
        err.code === 'timeout' &&
        err.message.includes('连续 500 毫秒无响应'),
    );
  } finally {
    await bridge.dispose();
    await manager.closeAll();
  }
});

test('bindActivity 嵌套 beginHold/endHold 引用计数正确，且轮次结束后解绑', async () => {
  const cfgPath = path.join(testDir, 'acp-nested-hold.json');
  writeAgentConfig(cfgPath);
  const manager = new AcpClientManager({
    probeTimeoutMs: 15_000,
    promptIdleTimeoutMs: 400,
    maxTurnWallClockMs: 10_000,
  });

  let captured:
    | { touch(): void; beginHold(): void; endHold(): void }
    | undefined;
  let cleanedUp = false;
  let resolveBound!: () => void;
  const boundPromise = new Promise<void>((resolve) => {
    resolveBound = resolve;
  });
  const abortController = new AbortController();
  let runPromise: Promise<unknown> | undefined;

  try {
    runPromise = manager.runPrompt({
      agentId: 'timeout-agent',
      prompt: 'DELAY_MS:1000',
      cwd: workspaceDir,
      signal: abortController.signal,
      bindActivity: (control) => {
        captured = control;
        control.beginHold();
        control.beginHold();
        resolveBound();
        return () => {
          cleanedUp = true;
        };
      },
      customPath: cfgPath,
    });

    await boundPromise;
    // 错开两层 endHold：释放第一层后经过 600ms（> 400ms 空闲窗口）仍因第二层 hold 保持不超时
    await delay(150);
    assert.ok(captured, '应收到活动控制器');
    captured.endHold();
    await delay(600);
    captured.endHold();

    const result = (await runPromise) as { text: string };
    assert.ok(result.text.includes('turn=1'));
    assert.equal(cleanedUp, true);
  } finally {
    abortController.abort();
    await runPromise?.catch(() => {});
    await manager.closeAll();
  }
});

test('调用方传入 maxWallClockSec 会覆盖默认 4 小时硬兜底（等价于旧的 timeout 秒硬掐）', async () => {
  const cfgPath = path.join(testDir, 'acp-caller-wall-clock.json');
  writeAgentConfig(cfgPath);
  // 空闲窗口 600ms（每 60ms 一块，10:1 余量不会触发空闲超时），只有调用方给的墙钟预算能截断这条持续输出的流
  const manager = new AcpClientManager({
    probeTimeoutMs: 15_000,
    promptIdleTimeoutMs: 600,
    maxTurnWallClockMs: 60_000,
  });

  try {
    // 1 秒墙钟 + 30 块 × 60ms（约 1.8s）：截断点只能来自 maxWallClockSec，而不是 60s 兜底
    await assert.rejects(
      () =>
        manager.runPrompt({
          agentId: 'timeout-agent',
          prompt: 'STREAM_STEPS:30:60',
          cwd: workspaceDir,
          maxWallClockSec: 1,
          customPath: cfgPath,
        }),
      (err: unknown) =>
        err instanceof AcpClientError &&
        err.code === 'timeout' &&
        err.message.includes('单轮总耗时超过上限') &&
        err.message.includes('1 秒'),
    );

    // 负对照：同一条流给足预算就正常跑完，证明上面的截断确实来自调用方预算
    const ok = await manager.runPrompt({
      agentId: 'timeout-agent',
      prompt: 'STREAM_STEPS:15:60',
      cwd: workspaceDir,
      maxWallClockSec: 5,
      customPath: cfgPath,
    });
    assert.ok(ok.text.includes('step-15'), `应跑完全部 15 块，实际：${ok.text}`);
  } finally {
    await manager.closeAll();
  }
});


test('per-turn idleTimeoutMs 不施加默认 maxTurnWallClockMs 硬上限，且支持 240/1440 分钟', async () => {
  const b240 = resolveTurnWatchdogBounds({
    promptIdleTimeoutMs: undefined,
    inputIdleTimeoutMs: 240 * 60_000 + 10_000,
    timeoutSec: 600,
    maxWallClockSec: undefined,
    disableIdleWatchdog: undefined,
    maxTurnWallClockMs: 4 * 3600_000,
  });
  assert.equal(b240.maxWallClockMs, undefined);
  assert.equal(b240.effectiveIdleTimeoutMs, 240 * 60_000 + 10_000);

  const b1440 = resolveTurnWatchdogBounds({
    promptIdleTimeoutMs: undefined,
    inputIdleTimeoutMs: 1440 * 60_000 + 10_000,
    timeoutSec: 600,
    maxWallClockSec: undefined,
    disableIdleWatchdog: undefined,
    maxTurnWallClockMs: 4 * 3600_000,
  });
  assert.equal(b1440.maxWallClockMs, undefined);
  assert.equal(b1440.effectiveIdleTimeoutMs, 1440 * 60_000 + 10_000);

  const explicit = resolveTurnWatchdogBounds({
    promptIdleTimeoutMs: undefined,
    inputIdleTimeoutMs: 240 * 60_000,
    timeoutSec: 600,
    maxWallClockSec: 30,
    disableIdleWatchdog: undefined,
    maxTurnWallClockMs: 4 * 3600_000,
  });
  assert.equal(explicit.maxWallClockMs, 30_000);
  assert.equal(explicit.effectiveIdleTimeoutMs, 30_000);

  const disabled = resolveTurnWatchdogBounds({
    promptIdleTimeoutMs: 100,
    inputIdleTimeoutMs: 200,
    timeoutSec: 600,
    maxWallClockSec: undefined,
    disableIdleWatchdog: true,
    maxTurnWallClockMs: 100,
  });
  assert.equal(disabled.effectiveIdleTimeoutMs, undefined);
  assert.equal(disabled.maxWallClockMs, undefined);

  // 真 manager：maxTurnWallClockMs 很小（200ms），传 per-turn idleTimeoutMs 并持续流式输出 > 200ms 仍正常完成
  const cfgPath = path.join(testDir, 'acp-per-turn-no-wall.json');
  writeAgentConfig(cfgPath);
  const manager = new AcpClientManager({ probeTimeoutMs: 15_000, maxTurnWallClockMs: 200 });
  try {
    const res = await manager.runPrompt({
      agentId: 'timeout-agent',
      prompt: 'STREAM_STEPS:10:60',
      cwd: workspaceDir,
      idleTimeoutMs: 1000,
      customPath: cfgPath,
    });
    assert.ok(res.text.includes('step-10;'));
  } finally {
    await manager.closeAll();
  }
});

test('冷启动阶段在入口、spawn/initialize、session/new 与 enqueue 前均触发 onActivity', async () => {
  const cfgPath = path.join(testDir, 'acp-cold-activity.json');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000 });
  manager.upsertAgent(
    'cold-agent',
    {
      name: 'Cold Agent',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
      permissionMode: 'follow_policy',
      timeoutSec: 60,
    },
    cfgPath,
  );
  const events: string[] = [];
  try {
    const res = await manager.runPrompt({
      agentId: 'cold-agent',
      prompt: 'ECHO:ok',
      cwd: workspaceDir,
      customPath: cfgPath,
      onActivity: () => events.push('activity'),
      onSessionId: () => events.push('session'),
      onUpdate: (ev) => {
        if (ev.type === 'text') events.push('text');
      },
    });
    assert.ok(res.text.includes('ok'));
    const sessionIdx = events.indexOf('session');
    const firstTextIdx = events.indexOf('text');
    assert.ok(sessionIdx >= 2, `spawn/initialize 前后应已触发至少 2 次 onActivity，实际: ${JSON.stringify(events)}`);
    assert.ok(firstTextIdx > sessionIdx, `应先完成建会话再产出正文，实际: ${JSON.stringify(events)}`);
    const beforeTextActivities = events.slice(0, firstTextIdx).filter((e) => e === 'activity').length;
    assert.ok(beforeTextActivities >= 4, `冷启动至下发 prompt 应至少触发 4 次 onActivity，实际 ${beforeTextActivities}: ${JSON.stringify(events)}`);
  } finally {
    await manager.closeAll();
  }
});

test('runner 级回归（真 manager）：bridge hold 与审批等待超过空闲窗口仍完成，静默仍超时', async () => {
  const cfgPath = path.join(testDir, 'acp-runner-hold.json');
  const idleWindowMs = 2000;
  const holdMs = 5500; // 2.75x idleWindowMs
  const hangDelayMs = 6000; // 3x idleWindowMs
  const manager = new AcpClientManager({ probeTimeoutMs: 15_000, maxTurnWallClockMs: 30_000 });
  manager.upsertAgent(
    'hold-agent',
    {
      name: 'Hold Agent',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
      permissionMode: 'follow_policy',
      timeoutSec: 600,
    },
    cfgPath,
  );
  const bot = { id: 'bot-hold', name: 'Bot Hold', acpAgentId: 'hold-agent', model: 'mock' } as any;
  const fakeServices = {
    store: { getBot: (id: string) => (id === 'bot-hold' ? bot : undefined) },
    db: { audit: () => {}, getApproval: () => undefined, createApproval: () => { throw new Error('unexpected'); } },
    searchMemory: async () => {
      await delay(holdMs);
      return 'runner-bridge-hold-ok';
    },
    evaluateCall: async () => ({ decision: 'ask' as const, capability: 'fs.write.workspace' }),
    deferApproval: async () => {
      await delay(holdMs);
      return { status: 'approved' as const };
    },
    broadcastEvent: () => {},
  };
  const store = {
    getBot: (id: string) => (id === 'bot-hold' ? bot : undefined),
    resolveCwd: () => workspaceDir,
    listBots: () => [bot],
    readSoul: () => '',
    readMemory: () => '',
  } as any;
  const harness = (() => ({ snapshot: async () => ({}), commit: async () => undefined })) as any;
  const makeConv = () => {
    const entries: Array<{ kind: string; data: Record<string, unknown> }> = [];
    return {
      entries,
      conversation: {
        submit: async (op: { entry?: { kind: string; data: Record<string, unknown> } }) => {
          if (op.entry) entries.push(op.entry);
          return {};
        },
      } as any,
    };
  };
  const runner = new AcpDirectChatRunner({
    harness,
    store,
    services: () => fakeServices as any,
    manager,
    customAcpPath: cfgPath,
    onLiveUpdate: () => {},
  });

  const warmUp = async (conversationId: string, conversation: ReturnType<typeof makeConv>['conversation']) => {
    // 先预热消除 CI 上 spawn/initialize/MCP stdio 建连的冷启动抖动；runner.sessionIds 会复用该热会话。
    const warm = await runner.runWorkerTurn({
      conversation,
      conversationId,
      bot,
      modelPrompt: 'ECHO:warm',
      displayText: 'warm',
      sessionKind: 'swarm',
      timeoutMs: 15_000,
      idleTimeout: true,
    });
    assert.equal(warm.status, 'completed', warm.error);
    assert.ok(warm.text.includes('turn=1'), `expected warm turn=1, got: ${warm.text}`);
  };

  try {
    // 1. bridge MCP tool hold (5500ms = 2.75x 2000ms idle timeout)
    const c1 = makeConv();
    await warmUp('conv-runner-bridge-hold', c1.conversation);
    const bridgeOut = await runner.runWorkerTurn({
      conversation: c1.conversation,
      conversationId: 'conv-runner-bridge-hold',
      bot,
      modelPrompt: 'CALL_MCP:memory_search:{"query":"hold"}',
      displayText: 'bridge',
      sessionKind: 'swarm',
      timeoutMs: idleWindowMs,
      idleTimeout: true,
    });
    assert.equal(bridgeOut.status, 'completed', bridgeOut.error);
    assert.ok(bridgeOut.text.includes('turn=2'), `expected reused warm session turn=2, got: ${bridgeOut.text}`);
    assert.ok(bridgeOut.text.includes('runner-bridge-hold-ok'));

    // 2. permission approval wait hold (5500ms = 2.75x 2000ms idle timeout)
    const c2 = makeConv();
    await warmUp('conv-runner-perm-hold', c2.conversation);
    const permOut = await runner.runWorkerTurn({
      conversation: c2.conversation,
      conversationId: 'conv-runner-perm-hold',
      bot,
      modelPrompt: 'ASK_PERMISSION_WRITE',
      displayText: 'perm',
      sessionKind: 'swarm',
      timeoutMs: idleWindowMs,
      idleTimeout: true,
    });
    assert.equal(permOut.status, 'completed', permOut.error);
    assert.ok(permOut.text.includes('turn=2'), `expected reused warm session turn=2, got: ${permOut.text}`);
    assert.ok(permOut.text.includes('perm=allow-1'));

    // 3. silent hang still times out in runner (6000ms = 3x 2000ms idle timeout)
    const c3 = makeConv();
    await warmUp('conv-runner-hang', c3.conversation);
    const hangOut = await runner.runWorkerTurn({
      conversation: c3.conversation,
      conversationId: 'conv-runner-hang',
      bot,
      modelPrompt: `DELAY_MS:${hangDelayMs}`,
      displayText: 'hang',
      sessionKind: 'swarm',
      timeoutMs: idleWindowMs,
      idleTimeout: true,
    });
    assert.equal(hangOut.status, 'timeout');
  } finally {
    runner.dispose();
    await manager.closeAll();
  }
});

test('协调者 cancelOnTimeout:false：runner 超时后 manager 不会中止 DM 会话，agent 稍后完成仍正常写入回复', async () => {
  const cfgPath = path.join(testDir, 'acp-coord-no-kill.json');
  writeAgentConfig(cfgPath);
  // 故意把 manager 测试覆写和墙钟设得很小（120ms / 200ms）：disableIdleWatchdog 必须压过它们
  const manager = new AcpClientManager({
    probeTimeoutMs: 5000,
    promptIdleTimeoutMs: 120,
    maxTurnWallClockMs: 200,
  });
  const bot = { id: 'bot-coord', name: 'Bot Coord', acpAgentId: 'timeout-agent', model: 'mock' } as any;
  const store = {
    getBot: (id: string) => (id === 'bot-coord' ? bot : undefined),
    resolveCwd: () => workspaceDir,
    listBots: () => [bot],
    readSoul: () => '',
    readMemory: () => '',
  } as any;
  const harness = (() => ({ snapshot: async () => ({}), commit: async () => undefined })) as any;
  const entries: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const conversation = {
    submit: async (op: { entry?: { kind: string; data: Record<string, unknown> } }) => {
      if (op.entry) entries.push(op.entry);
      return {};
    },
  } as any;
  const runner = new AcpDirectChatRunner({
    harness,
    store,
    manager,
    customAcpPath: cfgPath,
    onLiveUpdate: () => {},
  });

  try {
    const out = await runner.runWorkerTurn({
      conversation,
      conversationId: 'conv-coord-no-kill',
      bot,
      modelPrompt: 'DELAY_MS:1200',
      displayText: 'coord',
      sessionKind: 'dm',
      timeoutMs: 400,
      idleTimeout: true,
      cancelOnTimeout: false,
    });
    assert.equal(out.status, 'timeout');
    // 等 agent 自然跑完（远超 manager 原 120ms idle / 200ms wall 窗口）
    for (let i = 0; i < 200 && runner.hasActiveRun('conv-coord-no-kill'); i += 1) {
      await delay(25);
    }
    assert.equal(runner.hasActiveRun('conv-coord-no-kill'), false);
    const reply = entries.find((e) => e.kind === 'app.acp-reply');
    assert.ok(reply, 'DM 会话应收到后续正常完成的回复');
    assert.equal(reply!.data.error, undefined, 'manager 不应中止 DM 并写错误');
    assert.ok(String(reply!.data.text ?? '').includes('turn=1'));
  } finally {
    runner.dispose();
    await manager.closeAll();
  }
});
