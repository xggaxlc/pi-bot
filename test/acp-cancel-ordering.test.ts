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
const { waitForOrTimeout, createCancelDispatcher } = await import(
  '../src/runtime/acp/cancel-dispatch.js'
);

const sdkUrl = import.meta.resolve('@agentclientprotocol/sdk/unstable');
const mockScript = path.join(testDir, 'mock-cancel-order-acp.mjs');
const orderLog = path.join(testDir, 'order.log');

fs.writeFileSync(
  mockScript,
  `
import fs from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { AGENT_METHODS, CLIENT_METHODS, PROTOCOL_VERSION, agent, ndJsonStream } from ${JSON.stringify(sdkUrl)};

const LOG = ${JSON.stringify(orderLog)};
const log = (line) => fs.appendFileSync(LOG, line + '\\n');

// 让 agent 在收到 prompt 后「很慢」才回：模拟 cancel 必须等 prompt 入队的真实场景。
const app = agent({ name: 'mock-cancel-order-acp' })
  .onRequest(AGENT_METHODS.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: {},
  }))
  .onRequest(AGENT_METHODS.session_new, async () => ({ sessionId: 'sess-cancel', configOptions: [] }))
  .onNotification(AGENT_METHODS.session_cancel, async () => {
    log('cancel');
  })
  .onRequest(AGENT_METHODS.session_prompt, async (ctx) => {
    const text = ctx.params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('');
    log('prompt');
    // 短轮次用来占住会话队列；长轮次一直挂着等 cancel。
    if (text.includes('HOLD_LONG')) {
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

test('runPrompt：排队中被 abort 的轮次，cancel 不会抢在它的 session/prompt 之前', async () => {
  fs.rmSync(orderLog, { force: true });

  // 第一轮占住会话（同会话串行）：短轮次，正常结束。
  let sessionId = '';
  await manager.runPrompt({
    agentId: 'cancel-order-agent',
    prompt: 'HOLD_SHORT warm-up',
    cwd: workspaceDir,
    customPath: cfgPath,
    onSessionId: (sid) => {
      sessionId = sid;
    },
  });

  // 第二轮排在第一轮后面时就被 abort：进 executePromptTurn 时 signal 已 abort。
  // 修复前 cancel 会在 prompt 之前（甚至根本不）发出，agent 于是忽略它继续跑。
  const controller = new AbortController();
  const holding = manager.runPrompt({
    agentId: 'cancel-order-agent',
    prompt: 'HOLD_LONG queued turn',
    cwd: workspaceDir,
    customPath: cfgPath,
    sessionId,
    signal: controller.signal,
  });
  holding.catch(() => {});
  controller.abort();

  await assert.rejects(() => holding, (err: unknown) => err instanceof AcpClientError);
  await waitUntil(() => readOrder().includes('cancel'));

  const order = readOrder();
  const lastPrompt = order.lastIndexOf('prompt');
  const cancelIdx = order.indexOf('cancel');
  assert.ok(lastPrompt >= 0, `应收到 session/prompt，实际 ${JSON.stringify(order)}`);
  assert.ok(cancelIdx > lastPrompt, `cancel 必须排在 prompt 之后，实际 ${JSON.stringify(order)}`);
  assert.equal(order.filter((x) => x === 'cancel').length, 1, `cancel 只应发一次，实际 ${JSON.stringify(order)}`);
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
