/**
 * Swarm 成员回合「空闲超时（idle）」：设置项、每轮按 Bot 解析、原生 turn-task 的续期/超时/中止，
 * 以及 platform-wiring 的活动订阅适配器。不引用 `src/server`（只需要最小数据目录）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { ThreadListener } from '../src/runtime/live-view/types.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-swarm-idle-'));
process.env.PI_BOT_DATA = data;

const { BotDb } = await import('../src/db.js');
const {
  appendSwarmMessageTx,
  enqueueOrCoalesceSwarmWakeTx,
  getSwarmMemberRow,
  getSwarmWakeRow,
  insertSwarm,
  insertSwarmMemberRow,
  markSwarmWakeRunning,
  updateSwarmMemberStateRow,
} = await import('../src/db/swarms.js');
const { botDir } = await import('../src/config.js');
const {
  getSpec,
  resolveSettings,
  SWARM_IDLE_TIMEOUT_DEFAULT_MIN,
  SWARM_MAX_IDLE_TIMEOUT_MIN,
  writeBotOverrides,
  writeGlobalSettings,
} = await import('../src/domain/settings.js');
const { SWARM_MAX_IDLE_TIMEOUT_MIN: SWARM_TYPES_MAX_IDLE_MIN } = await import('../src/runtime/swarm/types.js');
const { resolveSwarmIdleTimeoutMs } = await import('../src/runtime/swarm/member-spawn.js');
const { createSwarmTurnTask } = await import('../src/runtime/swarm/turn-task.js');
const { createSwarmActivitySubscriber } = await import('../src/runtime/swarm/activity.js');

const botDb = new BotDb(path.join(data, 'bot.db'));
const sql = botDb.db;

after(() => {
  botDb.close();
  fs.rmSync(data, { recursive: true, force: true });
});

const baseCallbacks = {
  onWakeSettled: async () => {},
  autoPostFallbackReply: async () => {},
  publishEvent: () => {},
};

const threadsStub = () => ({ ensureAgentChange: async () => false, refreshMemory: async () => {} });

function seedBotFile(botId: string): void {
  const dir = botDir(botId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bot.yaml'), `name: ${botId}\n`, 'utf-8');
}

let nextConversationId = 9000;

function seedSwarm(
  id: string,
  memberNames: string[],
  botId: string,
  now = 1_700_200_000_000,
): { coordinatorConversationId: string; memberConversations: Record<string, string> } {
  const coordinatorConversationId = String(nextConversationId++);
  insertSwarm(sql, {
    id,
    botId,
    coordinatorConversationId,
    title: id,
    goal: `Goal for ${id}`,
    maxMembers: 6,
    maxConcurrent: 2,
    maxBoardMessages: 80,
    maxAutoWakes: 24,
    now,
  });
  const memberConversations: Record<string, string> = {};
  for (const name of memberNames) {
    const conversationId = String(nextConversationId++);
    memberConversations[name] = conversationId;
    insertSwarmMemberRow(sql, {
      swarmId: id,
      name,
      botId,
      conversationId,
      role: 'worker',
      workspaceMode: 'inherit',
      now,
    });
  }
  return { coordinatorConversationId, memberConversations };
}

function seedWake(swarmId: string, memberName: string, wakeId: string, now: number): void {
  const message = appendSwarmMessageTx(sql, {
    swarmId,
    author: 'coordinator',
    kind: 'brief',
    mentions: [memberName],
    body: `board message for ${memberName}`,
    now,
  }).message;
  const { wake } = enqueueOrCoalesceSwarmWakeTx(sql, {
    id: wakeId,
    swarmId,
    memberName,
    fromSeq: message.seq,
    toSeq: message.seq,
    now,
  });
  markSwarmWakeRunning(sql, wake.id, now);
  updateSwarmMemberStateRow(sql, swarmId, memberName, { state: 'working', activeWakeId: wake.id, now });
}

/** 可控虚拟时钟：`setTimer` 记下延迟，`advance` 按时间顺序触发到期定时器（时间随之前进）。 */
function createVirtualClock(start: number) {
  let current = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const delays: number[] = [];
  const flush = async () => {
    await new Promise((r) => setImmediate(r));
  };
  return {
    now: () => current,
    delays,
    setTimer: (fn: () => void, ms: number) => {
      delays.push(ms);
      const id = nextId++;
      timers.set(id, { at: current + Math.max(0, ms), fn });
      return () => {
        timers.delete(id);
      };
    },
    pending: () => timers.size,
    flush,
    async advance(ms: number) {
      const target = current + ms;
      await flush();
      for (;;) {
        let due: { id: number; at: number; fn: () => void } | undefined;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (!due || timer.at < due.at)) due = { id, at: timer.at, fn: timer.fn };
        }
        if (!due) break;
        timers.delete(due.id);
        current = Math.max(current, due.at);
        due.fn();
        await flush();
      }
      current = target;
      await flush();
    },
  };
}

/** 假的原生会话：记录 submit/abort，submit 返回可手动结算的 submission。 */
function makeNativeHarness() {
  const writes: Array<{ conversationId: string; input: Record<string, unknown> }> = [];
  const abortedConversations: string[] = [];
  const abortedSubmissions: string[] = [];
  let pending: { resolve: (value: unknown) => void; reject: (error: Error) => void } | undefined;
  const harness = {
    async conversation(cid: unknown) {
      const id = String(cid);
      return {
        async submit(input: Record<string, unknown>) {
          writes.push({ conversationId: id, input });
          if (input.type === 'write') return {};
          let resolve!: (value: unknown) => void;
          let reject!: (error: Error) => void;
          const promise = new Promise((res, rej) => {
            resolve = res;
            reject = rej;
          });
          pending = { resolve, reject };
          return {
            wait: () => promise,
            abort: async () => {
              abortedSubmissions.push(id);
              reject(new Error('aborted'));
              return 'aborted';
            },
          };
        },
        async abort() {
          abortedConversations.push(id);
        },
        async entries() {
          return { items: [] };
        },
      };
    },
  };
  return {
    harness: harness as never,
    writes,
    abortedConversations,
    abortedSubmissions,
    pending: () => pending,
  };
}

interface TurnHandle {
  pending: Promise<void>;
  terminal: () => { outcome: { status: string; result?: { status: string } } } | undefined;
}

function startTurn(
  task: ReturnType<typeof createSwarmTurnTask>,
  input: { swarmId: string; wakeId: string; memberName: string },
  startedAt: number,
  clock: ReturnType<typeof createVirtualClock>,
  signal: AbortSignal = new AbortController().signal,
): TurnHandle {
  let terminal: { outcome: { status: string; result?: { status: string } } } | undefined;
  const pending = task.definition.phases.run(
    { input, state: { checkpoint: { phase: 'run', startedAt } } } as never,
    {
      commit: async (fn: () => unknown) => {
        terminal = fn() as typeof terminal;
      },
      setTimer: clock.setTimer,
    } as never,
    { abortSignal: signal } as never,
  );
  return { pending, terminal: () => terminal };
}

test('设置项 swarm.idleTimeoutMin：默认 30 分钟、范围 1–1440、可按 Bot 覆写，非法值回退', () => {
  const spec = getSpec('swarm.idleTimeoutMin');
  assert.ok(spec, 'swarm.idleTimeoutMin 必须注册');
  assert.equal(spec!.group, 'swarm');
  assert.equal(spec!.label, '成员与协调者空闲超时');
  assert.equal(spec!.type, 'int');
  assert.equal(spec!.unit, 'min');
  assert.equal(spec!.default, SWARM_IDLE_TIMEOUT_DEFAULT_MIN);
  assert.equal(spec!.min, 1);
  assert.equal(spec!.max, SWARM_MAX_IDLE_TIMEOUT_MIN);
  assert.equal(SWARM_TYPES_MAX_IDLE_MIN, SWARM_MAX_IDLE_TIMEOUT_MIN);
  assert.match(spec!.hint ?? '', /协调者/);
  assert.equal(spec!.overridable, true);

  seedBotFile('bot-idle-settings');
  const initial = resolveSettings('bot-idle-settings');
  assert.equal(initial.values['swarm.idleTimeoutMin'], 30);
  assert.equal(initial.sources['swarm.idleTimeoutMin'], 'default');
  assert.equal(resolveSwarmIdleTimeoutMs('bot-idle-settings'), 30 * 60_000);

  // 全局层：越界值被 clamp 到上限 1440。
  writeGlobalSettings({ 'swarm.idleTimeoutMin': 99999 });
  assert.equal(resolveSettings().values['swarm.idleTimeoutMin'], 1440);
  assert.equal(resolveSwarmIdleTimeoutMs('bot-idle-settings'), 1440 * 60_000);

  // 单 Bot 覆写盖过全局。
  writeBotOverrides('bot-idle-settings', { 'swarm.idleTimeoutMin': 5 });
  const overridden = resolveSettings('bot-idle-settings');
  assert.equal(overridden.values['swarm.idleTimeoutMin'], 5);
  assert.equal(overridden.sources['swarm.idleTimeoutMin'], 'bot');
  assert.equal(resolveSwarmIdleTimeoutMs('bot-idle-settings'), 5 * 60_000);
  // 测试覆盖参数优先，且按毫秒解释（空闲超时 ms）。
  assert.equal(resolveSwarmIdleTimeoutMs('bot-idle-settings', 12_345), 12_345);

  // 清掉两层写入，避免影响其他用例。
  writeBotOverrides('bot-idle-settings', { 'swarm.idleTimeoutMin': null });
  writeGlobalSettings({ 'swarm.idleTimeoutMin': null });
  assert.equal(resolveSettings('bot-idle-settings').values['swarm.idleTimeoutMin'], 30);
});

test('platform-wiring 活动订阅适配器：onLive 与 onEntries 都触发 onActivity，取消订阅透传', () => {
  const listeners: ThreadListener[] = [];
  let disposed = 0;
  const subscribeActivity = createSwarmActivitySubscriber((conversationId, listener) => {
    assert.equal(conversationId, '777');
    listeners.push(listener);
    return () => {
      disposed += 1;
    };
  });
  let activity = 0;
  const off = subscribeActivity('777', () => {
    activity += 1;
  });
  assert.equal(listeners.length, 1);
  listeners[0]!.onLive({} as never);
  listeners[0]!.onEntries([]);
  listeners[0]!.onLive({} as never);
  assert.equal(activity, 3);
  off();
  assert.equal(disposed, 1);
});

test('原生回合空闲超时 (a)：全程无活动 → 空闲满窗判超时并 abort 会话', async () => {
  const start = 1_700_200_100_000;
  const clock = createVirtualClock(start);
  const { memberConversations } = seedSwarm('sw_idle_a', ['dev'], 'bot-idle-a', start);
  seedWake('sw_idle_a', 'dev', 'wk_idle_a', start);
  const h = makeNativeHarness();
  const task = createSwarmTurnTask({
    db: botDb,
    harness: () => h.harness,
    threads: () => threadsStub() as never,
    callbacks: baseCallbacks,
    now: clock.now,
    turnTimeoutMs: 10_000,
  });
  const run = startTurn(task, { swarmId: 'sw_idle_a', wakeId: 'wk_idle_a', memberName: 'dev' }, start, clock);
  await clock.flush();
  assert.deepEqual(clock.delays, [10_000]);

  await clock.advance(9_999);
  assert.equal(getSwarmWakeRow(sql, 'wk_idle_a')?.status, 'running', '空闲窗口还差 1ms 不应超时');
  await clock.advance(1);
  await run.pending;

  assert.equal(run.terminal()?.outcome.result?.status, 'failed');
  const wake = getSwarmWakeRow(sql, 'wk_idle_a');
  assert.equal(wake?.status, 'failed');
  assert.match(wake?.error ?? '', /超时/);
  assert.match(wake?.error ?? '', /已停止/);
  assert.deepEqual(h.abortedConversations, [memberConversations.dev], '成员超时要 abort 会话');
  assert.equal(getSwarmMemberRow(sql, 'sw_idle_a', 'dev')?.state, 'stopped');
});

test('原生回合空闲超时 (b)：期间周期性活动不断续期，总耗时超过空闲窗口仍成功', async () => {
  const start = 1_700_200_200_000;
  const clock = createVirtualClock(start);
  const { memberConversations } = seedSwarm('sw_idle_b', ['dev'], 'bot-idle-b', start);
  seedWake('sw_idle_b', 'dev', 'wk_idle_b', start);
  const h = makeNativeHarness();
  let activity: (() => void) | undefined;
  let unsubscribed = 0;
  const task = createSwarmTurnTask({
    db: botDb,
    harness: () => h.harness,
    threads: () => threadsStub() as never,
    callbacks: baseCallbacks,
    subscribeActivity: (conversationId, onActivity) => {
      assert.equal(conversationId, memberConversations.dev, '订阅的是本轮目标会话');
      activity = onActivity;
      return () => {
        unsubscribed += 1;
      };
    },
    now: clock.now,
    turnTimeoutMs: 10_000,
  });
  const run = startTurn(task, { swarmId: 'sw_idle_b', wakeId: 'wk_idle_b', memberName: 'dev' }, start, clock);
  await clock.flush();
  assert.ok(activity, '提交后应订阅会话活动');
  assert.deepEqual(clock.delays, [10_000]);

  // 每 6 秒一次活动，共 4 次 → 总耗时 24 秒（> 10 秒空闲窗口），每次都按期续期。
  for (let i = 0; i < 4; i += 1) {
    await clock.advance(6_000);
    activity!();
  }
  assert.equal(getSwarmWakeRow(sql, 'wk_idle_b')?.status, 'running', '有活动就不应超时');

  h.pending()!.resolve({ status: 'answered', entry: 1 });
  await run.pending;

  assert.equal(run.terminal()?.outcome.result?.status, 'done');
  assert.equal(getSwarmWakeRow(sql, 'wk_idle_b')?.status, 'done');
  assert.equal(getSwarmMemberRow(sql, 'sw_idle_b', 'dev')?.state, 'waiting');
  assert.equal(unsubscribed, 1, '轮次结束必须取消活动订阅');
  assert.equal(clock.pending(), 0, '轮次结束必须清理定时器');
  assert.deepEqual(h.abortedConversations, []);
  // 每次重新武装的等待都不超过空闲窗口本身。
  assert.ok(clock.delays.every((ms) => ms <= 10_000), `重武装延迟应 ≤ 空闲窗口：${clock.delays.join(',')}`);
});

test('原生回合空闲超时 (c)：活动停止后从最后一次活动起算超时', async () => {
  const start = 1_700_200_300_000;
  const clock = createVirtualClock(start);
  seedSwarm('sw_idle_c', ['dev'], 'bot-idle-c', start);
  seedWake('sw_idle_c', 'dev', 'wk_idle_c', start);
  const h = makeNativeHarness();
  let activity: (() => void) | undefined;
  const task = createSwarmTurnTask({
    db: botDb,
    harness: () => h.harness,
    threads: () => threadsStub() as never,
    callbacks: baseCallbacks,
    subscribeActivity: (_conversationId, onActivity) => {
      activity = onActivity;
      return () => {};
    },
    now: clock.now,
    turnTimeoutMs: 10_000,
  });
  const run = startTurn(task, { swarmId: 'sw_idle_c', wakeId: 'wk_idle_c', memberName: 'dev' }, start, clock);
  await clock.flush();

  await clock.advance(4_000);
  activity!(); // 最后一次活动在 +4s
  await clock.advance(6_000); // 到 +10s：定时器醒来发现才空闲 6s，重新武装 4s
  assert.equal(getSwarmWakeRow(sql, 'wk_idle_c')?.status, 'running');
  await clock.advance(3_999); // +13.999s：距离最后一次活动 9.999s，还不该超时
  assert.equal(getSwarmWakeRow(sql, 'wk_idle_c')?.status, 'running');
  await clock.advance(1); // +14s：连续空闲满 10s → 超时
  await run.pending;

  assert.equal(run.terminal()?.outcome.result?.status, 'failed');
  assert.equal(getSwarmWakeRow(sql, 'wk_idle_c')?.status, 'failed');
  assert.match(getSwarmWakeRow(sql, 'wk_idle_c')?.error ?? '', /超时/);
  assert.equal(clock.pending(), 0, '超时后定时器已清理');
});

test('原生回合空闲超时 (d)：abortSignal 中止立即结束等待并清理订阅/定时器', async () => {
  const start = 1_700_200_400_000;
  const clock = createVirtualClock(start);
  seedSwarm('sw_idle_d', ['dev'], 'bot-idle-d', start);
  seedWake('sw_idle_d', 'dev', 'wk_idle_d', start);
  const h = makeNativeHarness();
  let unsubscribed = 0;
  const controller = new AbortController();
  const task = createSwarmTurnTask({
    db: botDb,
    harness: () => h.harness,
    threads: () => threadsStub() as never,
    callbacks: baseCallbacks,
    subscribeActivity: () => () => {
      unsubscribed += 1;
    },
    now: clock.now,
    turnTimeoutMs: 10_000,
  });
  const run = startTurn(
    task,
    { swarmId: 'sw_idle_d', wakeId: 'wk_idle_d', memberName: 'dev' },
    start,
    clock,
    controller.signal,
  );
  await clock.flush();
  assert.equal(getSwarmWakeRow(sql, 'wk_idle_d')?.status, 'running');

  controller.abort();
  await run.pending;

  assert.equal(run.terminal()?.outcome.status, 'aborted');
  assert.equal(getSwarmWakeRow(sql, 'wk_idle_d')?.status, 'cancelled');
  assert.equal(unsubscribed, 1, '中止后必须取消活动订阅');
  assert.equal(clock.pending(), 0, '中止后必须清理定时器');
  assert.deepEqual(h.abortedConversations, [], '中止路径不额外 abort 会话');
  assert.equal(getSwarmMemberRow(sql, 'sw_idle_d', 'dev')?.state, 'working', '状态由 abort hook 收尾');
});

test('原生回合空闲超时 (e)：每轮按 Bot 实时读设置——默认 30 分钟、改单 Bot 覆写后下一轮即生效', async () => {
  seedBotFile('bot-idle-30');

  // 默认（无覆写）：30 分钟。
  const startDefault = 1_700_200_500_000;
  const clockDefault = createVirtualClock(startDefault);
  seedSwarm('sw_idle_e30', ['dev'], 'bot-idle-30', startDefault);
  seedWake('sw_idle_e30', 'dev', 'wk_idle_e30', startDefault);
  const hDefault = makeNativeHarness();
  const controllerDefault = new AbortController();
  const taskDefault = createSwarmTurnTask({
    db: botDb,
    harness: () => hDefault.harness,
    threads: () => threadsStub() as never,
    callbacks: baseCallbacks,
    now: clockDefault.now,
  });
  const runDefault = startTurn(
    taskDefault,
    { swarmId: 'sw_idle_e30', wakeId: 'wk_idle_e30', memberName: 'dev' },
    startDefault,
    clockDefault,
    controllerDefault.signal,
  );
  await clockDefault.flush();
  assert.deepEqual(clockDefault.delays, [30 * 60_000], '未配置时默认 30 分钟');
  controllerDefault.abort();
  await runDefault.pending;

  // 同一个 Bot：写入 1 分钟覆写后，下一轮唤醒直接按 60s 计时（无需重启）。
  const startShort = 1_700_200_600_000;
  const clockShort = createVirtualClock(startShort);
  seedSwarm('sw_idle_e1', ['dev'], 'bot-idle-30', startShort);
  seedWake('sw_idle_e1', 'dev', 'wk_idle_e1', startShort);
  writeBotOverrides('bot-idle-30', { 'swarm.idleTimeoutMin': 1 });
  const hShort = makeNativeHarness();
  const controllerShort = new AbortController();
  const taskShort = createSwarmTurnTask({
    db: botDb,
    harness: () => hShort.harness,
    threads: () => threadsStub() as never,
    callbacks: baseCallbacks,
    now: clockShort.now,
  });
  const runShort = startTurn(
    taskShort,
    { swarmId: 'sw_idle_e1', wakeId: 'wk_idle_e1', memberName: 'dev' },
    startShort,
    clockShort,
    controllerShort.signal,
  );
  await clockShort.flush();
  assert.deepEqual(clockShort.delays, [60_000], '单 Bot 覆写 1 分钟 = 60000ms');
  controllerShort.abort();
  await runShort.pending;
});
