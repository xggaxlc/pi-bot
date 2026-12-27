import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-cancel-order-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { AcpClientError, AcpClientManager } = await import('../src/runtime/acp-manager.js');
const { executePromptTurn } = await import('../src/runtime/acp/manager/prompt.js');
const { waitForOrTimeout, createCancelDispatcher } = await import(
  '../src/runtime/acp/cancel-dispatch.js'
);

const sdkUrl = import.meta.resolve('@agentclientprotocol/sdk/unstable');
const mockScript = path.join(testDir, 'mock-cancel-order-acp.mjs');
const orderLog = path.join(testDir, 'order.log');
const gateReadyFile = path.join(testDir, 'gate.ready');
const gateReleaseFile = path.join(testDir, 'gate.release');

fs.writeFileSync(
  mockScript,
  `
import fs from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { AGENT_METHODS, CLIENT_METHODS, PROTOCOL_VERSION, agent, ndJsonStream } from ${JSON.stringify(sdkUrl)};

const LOG = ${JSON.stringify(orderLog)};
const GATE_READY = ${JSON.stringify(gateReadyFile)};
const GATE_RELEASE = ${JSON.stringify(gateReleaseFile)};
const log = (line) => fs.appendFileSync(LOG, line + '\\n');

// 让 agent 在收到 prompt 后「很慢」才回：模拟 cancel 必须等 prompt 入队的真实场景。
const app = agent({ name: 'mock-cancel-order-acp' })
  .onRequest(AGENT_METHODS.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: {},
  }))
  .onRequest(AGENT_METHODS.session_new, async () => ({
    sessionId: 'sess-cancel',
    configOptions: [
      {
        id: 'model',
        category: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'model-a',
        options: [
          { value: 'model-a', name: 'Model A' },
          { value: 'model-b', name: 'Model B' },
        ],
      },
    ],
  }))
  .onRequest(AGENT_METHODS.session_set_config_option, async () => {
    log('set_config_option');
    return { configOptions: [] };
  })
  .onNotification(AGENT_METHODS.session_cancel, async () => {
    log('cancel');
  })
  .onRequest(AGENT_METHODS.session_prompt, async (ctx) => {
    const text = ctx.params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('');
    log('prompt');
    if (text.includes('HOLD_GATE')) {
      fs.writeFileSync(GATE_READY, '1');
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !fs.existsSync(GATE_RELEASE)) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } else if (text.includes('HOLD_LONG')) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    } else {
      const deadline = Date.now() + 400;
      while (Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return { stopReason: 'end_turn' };
  });

// 驱逐会先 SIGTERM：忽略它，才来得及把已经写进 stdin 的 session/cancel 记下来（1s 后 SIGKILL）。
process.on('SIGTERM', () => {});

app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`,
  'utf8',
);

const cfgPath = path.join(testDir, 'acp-cancel-order.json');
const manager = new AcpClientManager({ probeTimeoutMs: 5000, sessionCreateTimeoutMs: 5000 });
manager.upsertAgent(
  'cancel-order-agent',
  {
    name: 'Cancel Order Agent',
    command: process.execPath,
    args: [mockScript],
    cwd: workspaceDir,
    permissionMode: 'auto_allow',
  },
  cfgPath,
);

after(async () => {
  await manager.closeAll();
  fs.rmSync(testDir, { recursive: true, force: true });
});

function readOrder(): string[] {
  if (!fs.existsSync(orderLog)) return [];
  return fs
    .readFileSync(orderLog, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitUntil 超时');
    await delay(20);
  }
}

test('waitForOrTimeout：已入队立即返回 true，未入队超时返回 false 且不卡住', async () => {
  let release!: () => void;
  const sent = new Promise<void>((resolve) => {
    release = resolve;
  });
  release();
  assert.equal(await waitForOrTimeout(sent, 1000), true);

  const never = new Promise<void>(() => {});
  const startedAt = Date.now();
  assert.equal(await waitForOrTimeout(never, 120), false);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 100 && elapsed < 2000, `应在 ~120ms 后超时返回，实际 ${elapsed}ms`);

  // timeoutMs 非法时立刻返回 false，绝不挂死 abort 路径
  assert.equal(await waitForOrTimeout(never, 0), false);
  assert.equal(await waitForOrTimeout(never, Number.NaN), false);
});

test('createCancelDispatcher：等 prompt 入队后才 notify，且多次触发只发一次', async () => {
  let release!: () => void;
  const dispatched = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  const events: string[] = [];
  const dispatcher = createCancelDispatcher({
    waitForPromptDispatch: () => dispatched,
    onLateDispatch: () => events.push('late'),
    notify: async () => {
      events.push('notify');
    },
  });
  const trigger = () => dispatcher.trigger();

  trigger();
  trigger();
  trigger();
  await delay(60);
  assert.deepEqual(events, [], 'prompt 未入队时不应发 cancel');

  release(true);
  await waitUntil(() => events.includes('notify'));
  assert.deepEqual(events, ['notify']);

  // 已发过一次后再触发也不重复发
  trigger();
  await delay(40);
  assert.deepEqual(events, ['notify']);
});

test('createCancelDispatcher：入队超时也要发 cancel，且留痕 late', async () => {
  const events: string[] = [];
  const dispatcher = createCancelDispatcher({
    waitForPromptDispatch: async () => false,
    onLateDispatch: () => events.push('late'),
    notify: async () => {
      events.push('notify');
    },
  });

  dispatcher.trigger();
  await waitUntil(() => events.includes('notify'));
  assert.deepEqual(events, ['late', 'notify']);
});

test('createCancelDispatcher：等待入队时抛错也不冒泡（abort 路径不能把进程带崩）', async () => {
  const events: string[] = [];
  const dispatcher = createCancelDispatcher({
    waitForPromptDispatch: async () => {
      throw new Error('boom');
    },
    onLateDispatch: () => events.push('late'),
    notify: async () => {
      events.push('notify');
    },
  });
  dispatcher.trigger();
  await waitUntil(() => events.includes('notify'));
  // 等不到入队 = 等同于 late：留痕后仍然把 cancel 尽力发出去。
  assert.deepEqual(events, ['late', 'notify']);
});

test('createCancelDispatcher：notify 抛错不冒泡（abort 路径不能因 cancel 失败而崩）', async () => {
  const dispatcher = createCancelDispatcher({
    waitForPromptDispatch: async () => true,
    onLateDispatch: () => {},
    notify: async () => {
      throw new Error('boom');
    },
  });
  dispatcher.trigger();
  await delay(50);
});

test('createCancelDispatcher：onLateDispatch 抛错也不阻断 notify，且 settled() 正常 resolve', async () => {
  const events: string[] = [];
  const dispatcher = createCancelDispatcher({
    waitForPromptDispatch: async () => false,
    onLateDispatch: () => {
      events.push('late-throw');
      throw new Error('onLateDispatch boom');
    },
    notify: async () => {
      events.push('notify');
    },
  });
  dispatcher.trigger();
  await dispatcher.settled();
  assert.deepEqual(events, ['late-throw', 'notify']);
});

test('runPrompt：真正排在活跃轮次后被 abort，cancel 排在第二轮 prompt 之后且不发多余 set_config_option', async () => {
  fs.rmSync(orderLog, { force: true });
  fs.rmSync(gateReadyFile, { force: true });
  fs.rmSync(gateReleaseFile, { force: true });

  // 第一轮仍在执行（由 gateReleaseFile 控制结束），拿到 sessionId 后再把第二轮真正排到后面。
  let sessionId = '';
  const firstTurn = manager.runPrompt({
    agentId: 'cancel-order-agent',
    prompt: 'HOLD_GATE active turn',
    cwd: workspaceDir,
    customPath: cfgPath,
    onSessionId: (sid) => {
      sessionId = sid;
    },
  });
  await waitUntil(() => sessionId !== '' && fs.existsSync(gateReadyFile));

  // 第二轮带着不同 model 真正排在第一轮后面（entry.tail），且在第一轮结束前被 abort。
  const controller = new AbortController();
  const secondTurn = manager.runPrompt({
    agentId: 'cancel-order-agent',
    prompt: 'HOLD_LONG queued turn',
    cwd: workspaceDir,
    customPath: cfgPath,
    sessionId,
    model: 'model-b',
    signal: controller.signal,
  });
  secondTurn.catch(() => {});
  await delay(40);
  controller.abort();
  await delay(40);
  assert.deepEqual(readOrder(), ['prompt'], '第一轮还在跑时，第二轮的 cancel 不得提前发出');

  // 放行第一轮：第一轮正常结束，第二轮进入 executePromptTurn 时已 abort。
  fs.writeFileSync(gateReleaseFile, '1');
  const firstRes = await firstTurn;
  assert.equal(firstRes.stopReason, 'end_turn');

  await assert.rejects(
    () => secondTurn,
    (err: unknown) => err instanceof AcpClientError && err.code === 'cancelled',
  );
  await waitUntil(() => readOrder().includes('cancel'));
  await delay(50);

  const order = readOrder();
  assert.equal(order.includes('set_config_option'), false, `已 abort 的排队轮次不得再发 set_config_option: ${JSON.stringify(order)}`);
  assert.deepEqual(order, ['prompt', 'prompt', 'cancel'], `实际顺序 ${JSON.stringify(order)}`);
});

test('runPrompt：轮次进行中 abort，cancel 只发一次且在 prompt 之后', async () => {
  fs.rmSync(orderLog, { force: true });
  const controller = new AbortController();

  const run = manager.runPrompt({
    agentId: 'cancel-order-agent',
    prompt: 'HOLD_LONG running turn',
    cwd: workspaceDir,
    customPath: cfgPath,
    signal: controller.signal,
  });
  run.catch(() => {});

  // 等 agent 真的收到 prompt，再 abort。
  await waitUntil(() => readOrder().includes('prompt'));
  controller.abort();

  await assert.rejects(() => run, (err: unknown) => err instanceof AcpClientError);
  await waitUntil(() => readOrder().includes('cancel'));

  // watchdog 等其它路径可能再触发一次，但幂等保证只有一条 cancel 落到 agent。
  await delay(200);
  const order = readOrder();
  assert.deepEqual(order, ['prompt', 'cancel'], `实际顺序 ${JSON.stringify(order)}`);
});

test('Slice B1: agent.request 同步抛错时不白等 1s、不补发 cancel，且仍驱逐会话', async () => {
  const events: string[] = [];
  let evictedKey = '';
  const fakeEntry = {
    key: 'sync-throw-key',
    agentId: 'cancel-order-agent',
    sessionId: 'sess-sync-throw',
    cwd: workspaceDir,
    init: { protocolVersion: 1, agentCapabilities: {} },
    models: [],
    thinkingLevels: [],
    pendingSystemPromptFallback: 'SYS_KEEP',
    supportsCloseSession: false,
    lastUsedAt: Date.now(),
    tail: Promise.resolve(),
    permissionMode: 'follow_policy',
    connection: {
      agent: {
        request: () => {
          events.push('request-sync-throw');
          throw new Error('connection closed');
        },
        notify: async () => {
          events.push('cancel-sent');
        },
      },
    },
  };
  const fakeState = {
    probeTimeoutMs: 5000,
    promptIdleTimeoutMs: 5000,
    maxTurnWallClockMs: 5000,
    pool: {
      evictWarmSession: async (key: string) => {
        evictedKey = key;
      },
      armIdleTimer: () => {},
    },
    statusCache: { syncFromSession: () => {} },
  };
  const controller = new AbortController();
  controller.abort();
  const started = Date.now();
  await assert.rejects(
    () =>
      executePromptTurn(
        fakeState as never,
        fakeEntry as never,
        { name: 'Cancel Order Agent', command: process.execPath, args: [], cwd: workspaceDir } as never,
        { agentId: 'cancel-order-agent', prompt: 'hi', cwd: workspaceDir, signal: controller.signal } as never,
        30,
      ),
    (err: unknown) => err instanceof AcpClientError && err.code === 'cancelled',
  );
  const elapsedMs = Date.now() - started;
  assert.ok(elapsedMs < 500, `同步抛错不应白等 1s CANCEL_SETTLE_WAIT_MS，实际 ${elapsedMs}ms`);
  assert.deepEqual(events, ['request-sync-throw'], '同步抛错后绝不能补发 session/cancel');
  assert.equal(evictedKey, 'sync-throw-key');
  assert.equal(fakeEntry.pendingSystemPromptFallback, 'SYS_KEEP', '已 abort 轮次不得错误消费 pendingSystemPromptFallback');
});
