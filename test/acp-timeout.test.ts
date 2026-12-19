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
  // 220ms 空闲窗口，但 agent 每 65ms 发一块共 6 块（约 390ms+ > 220ms）
  const manager = new AcpClientManager({
    probeTimeoutMs: 5000,
    promptIdleTimeoutMs: 220,
    maxTurnWallClockMs: 5000,
  });

  try {
    const first = await manager.runPrompt({
      agentId: 'timeout-agent',
      prompt: 'STREAM_STEPS:6:65',
      cwd: workspaceDir,
      customPath: cfgPath,
    });
    assert.ok(first.text.includes('step-1;step-2;step-3;step-4;step-5;step-6;'));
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
    probeTimeoutMs: 5000,
    promptIdleTimeoutMs: 120,
    maxTurnWallClockMs: 5000,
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
          prompt: 'DELAY_MS:1500',
          cwd: workspaceDir,
          sessionId: warm.sessionId,
          customPath: cfgPath,
        }),
      (err: unknown) =>
        err instanceof AcpClientError &&
        err.code === 'timeout' &&
        err.message.includes('连续 120 毫秒无响应') &&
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
  // 空闲窗口 250ms（每 60ms 一块不会触发空闲），但硬上限 450ms 会截断 15 块（~900ms）输出
  const manager = new AcpClientManager({
    probeTimeoutMs: 5000,
    promptIdleTimeoutMs: 250,
    maxTurnWallClockMs: 450,
  });

  try {
    await assert.rejects(
      () =>
        manager.runPrompt({
          agentId: 'timeout-agent',
          prompt: 'STREAM_STEPS:15:60',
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
    probeTimeoutMs: 5000,
    promptIdleTimeoutMs: 140,
    maxTurnWallClockMs: 5000,
  });

  const fakeServices = {
    store: {
      getBot: (id: string) =>
        id === 'bot-timeout'
          ? { id, name: 'Bot Timeout', acpAgentId: 'timeout-agent', model: 'mock' }
          : undefined,
    },
    searchMemory: async () => {
      // 超过 2 倍空闲阈值（320ms > 140ms）：全靠 bridge beginHold/endHold 护航不误超时
      await delay(320);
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

    // 确认桥接返回后空闲计时已恢复重计：之后若静默卡死应在 ~140ms 内超时
    await assert.rejects(
      () =>
        manager.runPrompt({
          agentId: 'timeout-agent',
          prompt: 'DELAY_MS:1500',
          cwd: workspaceDir,
          sessionId: ok.sessionId,
          mcpServers: [server],
          bindActivity: (control) => bridge.trackTurnActivity(conversationId, control),
          customPath: cfgPath,
        }),
      (err: unknown) =>
        err instanceof AcpClientError &&
        err.code === 'timeout' &&
        err.message.includes('连续 140 毫秒无响应'),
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
    probeTimeoutMs: 5000,
    promptIdleTimeoutMs: 120,
    maxTurnWallClockMs: 5000,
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
      prompt: 'DELAY_MS:280',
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
    // 错开两层 endHold：释放第一层后经过 140ms（> 120ms 空闲窗口）仍因第二层 hold 保持不超时
    await delay(80);
    assert.ok(captured, '应收到活动控制器');
    captured.endHold();
    await delay(140);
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
  // 空闲窗口 250ms（每 60ms 一块，不会触发空闲超时），只有调用方给的墙钟预算能截断这条持续输出的流
  const manager = new AcpClientManager({
    probeTimeoutMs: 5000,
    promptIdleTimeoutMs: 250,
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
