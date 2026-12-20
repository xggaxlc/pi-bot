import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BotDb } from '../src/db.js';
import {
  appendSwarmMessageTx,
  enqueueOrCoalesceSwarmWakeTx,
  getSwarmMemberRow,
  getSwarmRow,
  getSwarmWakeRow,
  insertSwarm,
  insertSwarmMemberRow,
  listQueuedSwarmWakes,
  listRunningSwarmWakes,
  markSwarmWakeRunning,
  setSwarmCoordinatorWorkConversation,
  setSwarmWakeRuntimeTaskId,
  updateSwarmMemberStateRow,
} from '../src/db/swarms.js';
import { EventBus } from '../src/runtime/events.js';
import { SwarmRouter } from '../src/runtime/swarm/router.js';
import { closeSwarmControl } from '../src/runtime/swarm/service-controls.js';
import { createSwarmTurnTask, type SwarmAcpTurnInput, type SwarmAcpTurnOutcome } from '../src/runtime/swarm/turn-task.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-swarm-acp-turn-'));
const botDb = new BotDb(path.join(dir, 'bot.db'));
const sql = botDb.db;

after(() => {
  botDb.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

let nextConversationId = 5000;

interface SeedOptions {
  botId?: string;
  acpAgentId?: string;
  maxConcurrent?: number;
}

function seedSwarm(
  id: string,
  memberNames: string[],
  options: SeedOptions = {},
  now = 1_700_100_000_000,
): { coordinatorConversationId: string; memberConversations: Record<string, string> } {
  const botId = options.botId ?? 'bot-native';
  const coordinatorConversationId = String(nextConversationId++);
  insertSwarm(sql, {
    id,
    botId,
    coordinatorConversationId,
    title: id,
    goal: `Goal for ${id}`,
    maxMembers: 6,
    maxConcurrent: options.maxConcurrent ?? 2,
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
      ...(options.acpAgentId ? { acpAgentId: options.acpAgentId } : {}),
      now,
    });
  }
  return { coordinatorConversationId, memberConversations };
}

function makeConversationRecorder() {
  const writes: Array<{ conversationId: string; input: Record<string, unknown> }> = [];
  const aborts: string[] = [];
  const fakeHarness = {
    async conversation(cid: unknown) {
      const id = String(cid);
      return {
        async submit(input: Record<string, unknown>) {
          writes.push({ conversationId: id, input });
          return {};
        },
        async abort() {
          aborts.push(id);
        },
        async entries() {
          return { items: [] };
        },
      };
    },
  };
  return {
    harness: fakeHarness as unknown as import('@earendil-works/pi-durable').Harness,
    writes,
    aborts,
  };
}

function fakeStore(bots: Record<string, { id: string; name: string; acpAgentId?: string }>) {
  return {
    getBot: (id: string) => bots[id],
  } as unknown as import('../src/domain/store.js').DomainStore;
}

const baseCallbacks = {
  onWakeSettled: async () => {},
  autoPostFallbackReply: async () => {},
  publishEvent: () => {},
};

async function runTurnTask(
  task: ReturnType<typeof createSwarmTurnTask>,
  input: { swarmId: string; wakeId: string; memberName: string },
  startedAt: number,
  signal: AbortSignal = new AbortController().signal,
): Promise<any> {
  let terminal: any;
  await task.definition.phases.run(
    { input, state: { checkpoint: { phase: 'run', startedAt } } } as any,
    {
      commit: async (fn: any) => {
        terminal = fn();
      },
      setTimer: () => () => {},
    } as any,
    { abortSignal: signal } as any,
  );
  return terminal;
}

function seedWake(
  swarmId: string,
  memberName: string,
  wakeId: string,
  now: number,
): { fromSeq: number; toSeq: number; messageSeq: number } {
  const message = appendSwarmMessageTx(sql, {
    swarmId,
    author: memberName === 'coordinator' ? 'dev' : 'coordinator',
    kind: memberName === 'coordinator' ? 'update' : 'brief',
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
  if (memberName !== 'coordinator') {
    updateSwarmMemberStateRow(sql, swarmId, memberName, {
      state: 'working',
      activeWakeId: wake.id,
      now,
    });
  }
  return { fromSeq: message.seq, toSeq: message.seq, messageSeq: message.seq };
}

test('ACP 协调者：走 ACP 回合（sessionKind dm / cancelOnTimeout:false / 不透传 signal），完成后结算 wake 并推进已读水位', async () => {
  const now = 1_700_100_100_000;
  const { coordinatorConversationId } = seedSwarm('sw_acp_coord', ['dev'], { botId: 'bot-acp' }, now);
  const { messageSeq } = seedWake('sw_acp_coord', 'coordinator', 'wk_acp_coord_1', now);
  const { harness, writes, aborts } = makeConversationRecorder();
  const calls: SwarmAcpTurnInput[] = [];
  const task = createSwarmTurnTask({
    db: botDb,
    store: fakeStore({ 'bot-acp': { id: 'bot-acp', name: 'ACP 协调', acpAgentId: 'fake-acp' } }),
    harness: () => harness,
    threads: () => ({ ensureAgentChange: async () => false, refreshMemory: async () => {} }) as any,
    callbacks: baseCallbacks,
    runAcpTurn: async (input) => {
      calls.push(input);
      return { status: 'completed', text: 'coordinator done' };
    },
    now: () => now + 1,
  });
  const terminal = await runTurnTask(
    task,
    { swarmId: 'sw_acp_coord', wakeId: 'wk_acp_coord_1', memberName: 'coordinator' },
    now,
  );

  assert.equal(terminal.outcome.result.status, 'done');
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.conversationId, coordinatorConversationId);
  assert.equal(call.botId, 'bot-acp');
  assert.equal(call.acpAgentId, 'fake-acp');
  assert.equal(call.sessionKind, 'dm');
  assert.equal(call.cancelOnTimeout, false);
  assert.equal(call.signal, undefined, '协调者回合不能把 abort signal 透传给 ACP（不能停用户 DM）');
  assert.equal(call.taskId, undefined);
  assert.ok(call.modelPrompt.includes('board message for coordinator'));
  assert.ok(call.timeoutMs > 0);
  // 本轮板面增量以 app.swarm-wake 落进协调者会话
  assert.equal(writes.length, 1);
  assert.equal(writes[0]!.conversationId, coordinatorConversationId);
  assert.equal((writes[0]!.input.entry as { kind: string }).kind, 'app.swarm-wake');
  assert.equal(getSwarmWakeRow(sql, 'wk_acp_coord_1')?.status, 'done');
  assert.equal(getSwarmRow(sql, 'sw_acp_coord')?.boardSeq >= messageSeq, true);
  assert.equal(aborts.length, 0);
});

test('ACP 协调者：超时只结算 wake failed，不中止会话（不调 conv.abort）', async () => {
  const now = 1_700_100_200_000;
  seedSwarm('sw_acp_coord_to', ['dev'], { botId: 'bot-acp' }, now);
  seedWake('sw_acp_coord_to', 'coordinator', 'wk_acp_coord_to', now);
  const { harness, aborts } = makeConversationRecorder();
  const calls: SwarmAcpTurnInput[] = [];
  const task = createSwarmTurnTask({
    db: botDb,
    store: fakeStore({ 'bot-acp': { id: 'bot-acp', name: 'ACP 协调', acpAgentId: 'fake-acp' } }),
    harness: () => harness,
    threads: () => ({ ensureAgentChange: async () => false, refreshMemory: async () => {} }) as any,
    callbacks: baseCallbacks,
    runAcpTurn: async (input) => {
      calls.push(input);
      return { status: 'timeout', text: '', error: '任务超时。' };
    },
    now: () => now + 1,
  });
  const terminal = await runTurnTask(
    task,
    { swarmId: 'sw_acp_coord_to', wakeId: 'wk_acp_coord_to', memberName: 'coordinator' },
    now,
  );

  assert.equal(terminal.outcome.result.status, 'failed');
  assert.equal(calls[0]!.cancelOnTimeout, false);
  assert.equal(getSwarmWakeRow(sql, 'wk_acp_coord_to')?.status, 'failed');
  assert.match(getSwarmWakeRow(sql, 'wk_acp_coord_to')?.error ?? '', /超时/);
  assert.doesNotMatch(
    getSwarmWakeRow(sql, 'wk_acp_coord_to')?.error ?? '',
    /已停止/,
    '协调者超时只结束等待，不中断 DM 会话，文案不得说已停止',
  );
  assert.deepEqual(aborts, [], '协调者超时不得 abort 主对话');
});

test('ACP 协调者：任务被 abort 时立即结束等待（不打断在跑的 ACP 回合）', async () => {
  const now = 1_700_100_300_000;
  seedSwarm('sw_acp_coord_abort', ['dev'], { botId: 'bot-acp' }, now);
  seedWake('sw_acp_coord_abort', 'coordinator', 'wk_acp_coord_abort', now);
  const { harness, aborts } = makeConversationRecorder();
  const controller = new AbortController();
  let hookSignal: AbortSignal | undefined;
  let releaseHook!: (outcome: SwarmAcpTurnOutcome) => void;
  const task = createSwarmTurnTask({
    db: botDb,
    store: fakeStore({ 'bot-acp': { id: 'bot-acp', name: 'ACP 协调', acpAgentId: 'fake-acp' } }),
    harness: () => harness,
    threads: () => ({ ensureAgentChange: async () => false, refreshMemory: async () => {} }) as any,
    callbacks: baseCallbacks,
    runAcpTurn: (input) => {
      hookSignal = input.signal;
      return new Promise<SwarmAcpTurnOutcome>((resolve) => {
        releaseHook = resolve;
      });
    },
    now: () => now + 1,
  });
  const pending = runTurnTask(
    task,
    { swarmId: 'sw_acp_coord_abort', wakeId: 'wk_acp_coord_abort', memberName: 'coordinator' },
    now,
    controller.signal,
  );
  await new Promise((r) => setTimeout(r, 10));
  controller.abort();
  const terminal = await pending;

  assert.equal(terminal.outcome.status, 'aborted');
  assert.equal(hookSignal, undefined, '不向 ACP 回合透传 signal');
  assert.equal(getSwarmWakeRow(sql, 'wk_acp_coord_abort')?.status, 'cancelled');
  assert.deepEqual(aborts, []);
  // 之后 ACP 回合自己跑完也不应炸（内部已 settle 的 promise 不会再被读）。
  releaseHook({ status: 'completed', text: 'late' });
});

test('ACP 成员：走 ACP 回合（sessionKind swarm / taskId sw:… / signal 透传），已发帖时不做零发帖兜底', async () => {
  const now = 1_700_100_400_000;
  const { memberConversations } = seedSwarm('sw_acp_mem', ['dev'], {
    botId: 'bot-native',
    acpAgentId: 'fake-acp',
  }, now);
  seedWake('sw_acp_mem', 'dev', 'wk_acp_mem_1', now);
  const { harness, writes, aborts } = makeConversationRecorder();
  const calls: SwarmAcpTurnInput[] = [];
  const fallbacks: Array<{ swarmId: string; memberName: string; text: string }> = [];
  const controller = new AbortController();
  const task = createSwarmTurnTask({
    db: botDb,
    // 宿主 Bot 是原生 Bot（没有 acpAgentId）：成员行的 acpAgentId 决定这一轮走 ACP。
    store: fakeStore({ 'bot-native': { id: 'bot-native', name: 'Native' } }),
    harness: () => harness,
    threads: () => ({ ensureAgentChange: async () => false, refreshMemory: async () => {} }) as any,
    callbacks: {
      ...baseCallbacks,
      autoPostFallbackReply: async (swarmId, memberName, text) => {
        fallbacks.push({ swarmId, memberName, text });
      },
    },
    runAcpTurn: async (input) => {
      calls.push(input);
      // 模拟成员在 ACP 回合里已经调过 swarm_post。
      appendSwarmMessageTx(sql, {
        swarmId: 'sw_acp_mem',
        author: 'dev',
        kind: 'update',
        mentions: ['coordinator'],
        body: '@coordinator 已有发帖',
        now: now + 2,
      });
      return { status: 'completed', text: 'member final text' };
    },
    now: () => now + 3,
  });
  const terminal = await runTurnTask(
    task,
    { swarmId: 'sw_acp_mem', wakeId: 'wk_acp_mem_1', memberName: 'dev' },
    now,
    controller.signal,
  );

  assert.equal(terminal.outcome.result.status, 'done');
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.conversationId, memberConversations.dev);
  assert.equal(call.botId, 'bot-native');
  assert.equal(call.acpAgentId, 'fake-acp');
  assert.equal(call.sessionKind, 'swarm');
  assert.equal(call.taskId, 'sw:sw_acp_mem:dev');
  assert.equal(call.cancelOnTimeout, true);
  assert.equal(call.signal, controller.signal);
  assert.ok(call.modelPrompt.includes('board message for dev'));
  assert.equal(writes.length, 1);
  assert.equal(writes[0]!.conversationId, memberConversations.dev);
  assert.equal((writes[0]!.input.entry as { kind: string }).kind, 'app.swarm-wake');
  assert.equal(fallbacks.length, 0, '已发帖不应触发零发帖兜底');
  assert.equal(getSwarmWakeRow(sql, 'wk_acp_mem_1')?.status, 'done');
  assert.equal(getSwarmMemberRow(sql, 'sw_acp_mem', 'dev')?.state, 'waiting');
  assert.equal(getSwarmMemberRow(sql, 'sw_acp_mem', 'dev')?.lastDeliveredSeq, 1);
  assert.deepEqual(aborts, []);
});

test('ACP 成员：零发帖时用 ACP 回合最终文本走自动代发', async () => {
  const now = 1_700_100_500_000;
  seedSwarm('sw_acp_mem_fb', ['dev'], { acpAgentId: 'fake-acp' }, now);
  seedWake('sw_acp_mem_fb', 'dev', 'wk_acp_mem_fb', now);
  const { harness } = makeConversationRecorder();
  const fallbacks: Array<{ swarmId: string; memberName: string; text: string }> = [];
  const task = createSwarmTurnTask({
    db: botDb,
    store: fakeStore({ 'bot-native': { id: 'bot-native', name: 'Native' } }),
    harness: () => harness,
    threads: () => ({ ensureAgentChange: async () => false, refreshMemory: async () => {} }) as any,
    callbacks: {
      ...baseCallbacks,
      autoPostFallbackReply: async (swarmId, memberName, text) => {
        fallbacks.push({ swarmId, memberName, text });
      },
    },
    runAcpTurn: async () => ({ status: 'completed', text: 'ACP member 最终回复摘要' }),
    now: () => now + 1,
  });
  const terminal = await runTurnTask(
    task,
    { swarmId: 'sw_acp_mem_fb', wakeId: 'wk_acp_mem_fb', memberName: 'dev' },
    now,
  );

  assert.equal(terminal.outcome.result.status, 'done');
  assert.deepEqual(fallbacks, [
    { swarmId: 'sw_acp_mem_fb', memberName: 'dev', text: 'ACP member 最终回复摘要' },
  ]);
  assert.equal(getSwarmWakeRow(sql, 'wk_acp_mem_fb')?.status, 'done');
  assert.equal(getSwarmMemberRow(sql, 'sw_acp_mem_fb', 'dev')?.state, 'waiting');
  assert.equal(getSwarmMemberRow(sql, 'sw_acp_mem_fb', 'dev')?.lastDeliveredSeq, 1);
});

test('ACP 成员：timeout 走失败路径（wake failed / 状态 stopped / 水位不推进 / 不兜底）', async () => {
  const now = 1_700_100_600_000;
  seedSwarm('sw_acp_mem_to', ['dev'], { acpAgentId: 'fake-acp' }, now);
  seedWake('sw_acp_mem_to', 'dev', 'wk_acp_mem_to', now);
  const { harness } = makeConversationRecorder();
  let fallbackCalled = false;
  const task = createSwarmTurnTask({
    db: botDb,
    store: fakeStore({ 'bot-native': { id: 'bot-native', name: 'Native' } }),
    harness: () => harness,
    threads: () => ({ ensureAgentChange: async () => false, refreshMemory: async () => {} }) as any,
    callbacks: {
      ...baseCallbacks,
      autoPostFallbackReply: async () => {
        fallbackCalled = true;
      },
    },
    runAcpTurn: async () => ({ status: 'timeout', text: '', error: '任务超时，已停止。' }),
    now: () => now + 1,
  });
  const terminal = await runTurnTask(
    task,
    { swarmId: 'sw_acp_mem_to', wakeId: 'wk_acp_mem_to', memberName: 'dev' },
    now,
  );

  assert.equal(terminal.outcome.result.status, 'failed');
  const wake = getSwarmWakeRow(sql, 'wk_acp_mem_to');
  assert.equal(wake?.status, 'failed');
  assert.match(wake?.error ?? '', /超时/);
  const member = getSwarmMemberRow(sql, 'sw_acp_mem_to', 'dev');
  assert.equal(member?.state, 'stopped');
  assert.match(member?.error ?? '', /超时/);
  assert.equal(member?.lastDeliveredSeq, 0);
  assert.equal(fallbackCalled, false);
});

test('ACP 成员：任务 abort 时把 signal 传给 ACP 回合并走 cancelled/aborted 收尾', async () => {
  const now = 1_700_100_700_000;
  seedSwarm('sw_acp_mem_cancel', ['dev'], { acpAgentId: 'fake-acp' }, now);
  seedWake('sw_acp_mem_cancel', 'dev', 'wk_acp_mem_cancel', now);
  const { harness } = makeConversationRecorder();
  const controller = new AbortController();
  let sawSignal: AbortSignal | undefined;
  let fallbackCalled = false;
  const task = createSwarmTurnTask({
    db: botDb,
    store: fakeStore({ 'bot-native': { id: 'bot-native', name: 'Native' } }),
    harness: () => harness,
    threads: () => ({ ensureAgentChange: async () => false, refreshMemory: async () => {} }) as any,
    callbacks: {
      ...baseCallbacks,
      autoPostFallbackReply: async () => {
        fallbackCalled = true;
      },
    },
    runAcpTurn: (input) => {
      sawSignal = input.signal;
      return new Promise<SwarmAcpTurnOutcome>((resolve) => {
        input.signal?.addEventListener('abort', () => resolve({ status: 'cancelled', text: '' }), { once: true });
      });
    },
    now: () => now + 1,
  });
  const pending = runTurnTask(
    task,
    { swarmId: 'sw_acp_mem_cancel', wakeId: 'wk_acp_mem_cancel', memberName: 'dev' },
    now,
    controller.signal,
  );
  await new Promise((r) => setTimeout(r, 10));
  controller.abort();
  const terminal = await pending;

  assert.equal(terminal.outcome.status, 'aborted');
  assert.equal(sawSignal?.aborted, true, 'abort 必须传到 ACP 回合');
  assert.equal(getSwarmWakeRow(sql, 'wk_acp_mem_cancel')?.status, 'cancelled');
  assert.equal(getSwarmMemberRow(sql, 'sw_acp_mem_cancel', 'dev')?.lastDeliveredSeq, 0);
  assert.equal(fallbackCalled, false);
  // abort hook 负责把 working 成员置 stopped。
  await task.definition.abort!(
    {
      input: { swarmId: 'sw_acp_mem_cancel', wakeId: 'wk_acp_mem_cancel', memberName: 'dev' },
      state: { checkpoint: { phase: 'run', startedAt: now } },
    } as any,
    { commit: async () => {}, setTimer: () => () => {} } as any,
    { abortSignal: controller.signal } as any,
  );
  assert.equal(getSwarmMemberRow(sql, 'sw_acp_mem_cancel', 'dev')?.state, 'stopped');
});

test('abortActiveWork / pause 会调用 abortAcpConversation 中断 ACP 成员回合', async () => {
  const now = 1_700_100_800_000;
  const { memberConversations } = seedSwarm('sw_acp_abort_hook', ['dev'], { acpAgentId: 'fake-acp' }, now);
  const { wake } = enqueueOrCoalesceSwarmWakeTx(sql, {
    id: 'wk_acp_abort_hook',
    swarmId: 'sw_acp_abort_hook',
    memberName: 'dev',
    fromSeq: 1,
    toSeq: 1,
    now,
  });
  markSwarmWakeRunning(sql, wake.id, now);
  setSwarmWakeRuntimeTaskId(sql, wake.id, '77');
  updateSwarmMemberStateRow(sql, 'sw_acp_abort_hook', 'dev', {
    state: 'working',
    activeWakeId: wake.id,
    now,
  });
  const { harness, aborts } = makeConversationRecorder();
  const abortedAcp: string[] = [];
  const router = new SwarmRouter(
    {
      db: botDb,
      events: new EventBus(),
      harness: () => harness,
      now: () => now + 2,
      abortAcpConversation: async (conversationId: string) => {
        abortedAcp.push(conversationId);
      },
    },
    async () => '77',
  );
  await router.abortActiveWork('sw_acp_abort_hook', now + 2);
  assert.deepEqual(abortedAcp, [memberConversations.dev]);
  assert.deepEqual(aborts, [memberConversations.dev]);
  assert.equal(getSwarmMemberRow(sql, 'sw_acp_abort_hook', 'dev')?.state, 'stopped');
});

test('urgent 消息对 working 的 ACP 成员不退化为原生 steer（不往会话 submit input），改为排队唤醒', async () => {
  const now = 1_700_100_900_000;
  seedSwarm('sw_acp_urgent', ['dev'], { acpAgentId: 'fake-acp' }, now);
  updateSwarmMemberStateRow(sql, 'sw_acp_urgent', 'dev', { state: 'working', now });
  const { harness, writes } = makeConversationRecorder();
  const dispatched: string[] = [];
  const router = new SwarmRouter(
    { db: botDb, events: new EventBus(), harness: () => harness, now: () => now },
    async (_owner, input) => {
      dispatched.push(input.memberName);
      return '901';
    },
  );
  const res = await router.postMessage({
    swarmId: 'sw_acp_urgent',
    author: 'coordinator',
    body: '@dev urgent ping',
    urgent: true,
    skipAutoWakeBudget: true,
  });
  assert.equal(res.ok, true);
  assert.equal(writes.length, 0, 'ACP 成员会话不能走原生 conversation.submit steer');
  assert.equal(dispatched.length, 0, 'working 成员不重复派发');
  const queued = listQueuedSwarmWakes(sql, 'sw_acp_urgent');
  assert.equal(queued.length, 1);
  assert.equal(queued[0]!.urgent, true);
  assert.equal(listRunningSwarmWakes(sql, 'sw_acp_urgent').length, 0);
});

test('ACP 成员：回合返回 cancelled（wake 未被取消）时结算为 cancelled 而不是 failed', async () => {
  const now = 1_700_101_000_000;
  seedSwarm('sw_acp_mem_cancelled', ['dev'], { acpAgentId: 'fake-acp' }, now);
  seedWake('sw_acp_mem_cancelled', 'dev', 'wk_acp_mem_cancelled', now);
  const { harness } = makeConversationRecorder();
  let fallbackCalled = false;
  const task = createSwarmTurnTask({
    db: botDb,
    store: fakeStore({ 'bot-native': { id: 'bot-native', name: 'Native' } }),
    harness: () => harness,
    threads: () => ({ ensureAgentChange: async () => false, refreshMemory: async () => {} }) as any,
    callbacks: {
      ...baseCallbacks,
      autoPostFallbackReply: async () => {
        fallbackCalled = true;
      },
    },
    runAcpTurn: async () => ({ status: 'cancelled', text: '' }),
    now: () => now + 1,
  });
  const terminal = await runTurnTask(
    task,
    { swarmId: 'sw_acp_mem_cancelled', wakeId: 'wk_acp_mem_cancelled', memberName: 'dev' },
    now,
  );

  assert.equal(terminal.outcome.result.status, 'cancelled');
  assert.equal(getSwarmWakeRow(sql, 'wk_acp_mem_cancelled')?.status, 'cancelled');
  assert.equal(getSwarmMemberRow(sql, 'sw_acp_mem_cancelled', 'dev')?.state, 'stopped');
  assert.equal(getSwarmMemberRow(sql, 'sw_acp_mem_cancelled', 'dev')?.lastDeliveredSeq, 0);
  assert.equal(fallbackCalled, false);
});


test('abortActiveWork / closeSwarmControl 对非 working 成员也无条件调 abortAcpRun（不碰协调者 DM）', async () => {
  const now = 1_700_100_950_000;
  const { coordinatorConversationId, memberConversations } = seedSwarm(
    'sw_acp_abort_idle_member',
    ['dev'],
    { acpAgentId: 'fake-acp' },
    now,
  );
  // 确保成员状态是 waiting（非 working），模拟状态与队列短暂不一致。
  assert.notEqual(getSwarmMemberRow(sql, 'sw_acp_abort_idle_member', 'dev')?.state, 'working');

  const { harness } = makeConversationRecorder();
  const abortedAcp: string[] = [];
  const router = new SwarmRouter(
    {
      db: botDb,
      events: new EventBus(),
      harness: () => harness,
      now: () => now + 5,
      abortAcpConversation: async (conversationId: string) => {
        abortedAcp.push(conversationId);
      },
    },
    async () => '88',
  );

  await router.abortActiveWork('sw_acp_abort_idle_member', now + 5);
  assert.deepEqual(abortedAcp, [memberConversations.dev]);
  assert.equal(abortedAcp.includes(coordinatorConversationId), false);

  abortedAcp.length = 0;
  const closed = await closeSwarmControl(
    {
      deps: { db: botDb, harness: () => harness } as any,
      router: router as any,
      monitor: { clearSwarm: () => {} } as any,
      now: () => now + 6,
    },
    { swarmId: 'sw_acp_abort_idle_member', outcome: 'cancelled' },
  );
  assert.equal(closed.ok, true);
  assert.deepEqual(abortedAcp, [memberConversations.dev]);
  assert.equal(abortedAcp.includes(coordinatorConversationId), false);
});


test('ACP 独立协调者工作会话：传 sessionKind swarm_coordinator / taskId swc: / cancelOnTimeout:true / signal，不走零发帖兜底', async () => {
  const now = 1_700_101_000_000;
  const { coordinatorConversationId } = seedSwarm('sw_acp_coord_work', ['dev'], { botId: 'bot-acp' }, now);
  const workCid = '9901';
  setSwarmCoordinatorWorkConversation(sql, 'sw_acp_coord_work', workCid, now);
  seedWake('sw_acp_coord_work', 'coordinator', 'wk_acp_coord_work_1', now);
  const { harness, writes, aborts } = makeConversationRecorder();
  const calls: SwarmAcpTurnInput[] = [];
  const fallbacks: unknown[] = [];
  const controller = new AbortController();
  const task = createSwarmTurnTask({
    db: botDb,
    store: fakeStore({ 'bot-acp': { id: 'bot-acp', name: 'ACP 协调', acpAgentId: 'fake-acp' } }),
    harness: () => harness,
    threads: () => ({ ensureAgentChange: async () => false, refreshMemory: async () => {} }) as any,
    callbacks: {
      ...baseCallbacks,
      autoPostFallbackReply: async (...args) => {
        fallbacks.push(args);
      },
    },
    runAcpTurn: async (input) => {
      calls.push(input);
      return { status: 'completed', text: 'internal coordinator reply' };
    },
    now: () => now + 1,
  });
  const terminal = await runTurnTask(
    task,
    { swarmId: 'sw_acp_coord_work', wakeId: 'wk_acp_coord_work_1', memberName: 'coordinator' },
    now,
    controller.signal,
  );
  assert.equal(terminal.outcome.result.status, 'done');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.conversationId, workCid);
  assert.notEqual(calls[0]!.conversationId, coordinatorConversationId);
  assert.equal(calls[0]!.sessionKind, 'swarm_coordinator');
  assert.equal(calls[0]!.taskId, 'swc:sw_acp_coord_work');
  assert.equal(calls[0]!.cancelOnTimeout, true);
  assert.equal(calls[0]!.signal, controller.signal);
  assert.equal(writes.length, 1);
  assert.equal(writes[0]!.conversationId, workCid);
  assert.equal((writes[0]!.input.entry as { kind: string }).kind, 'app.swarm-wake');
  assert.equal(fallbacks.length, 0, '协调者不走成员零发帖兜底');
  assert.deepEqual(aborts, []);
});

test('ACP 独立协调者工作会话：超时文案标记已停止；abort 时信号真正传到 ACP 回合', async () => {
  const now = 1_700_101_100_000;
  seedSwarm('sw_acp_coord_work_to', ['dev'], { botId: 'bot-acp' }, now);
  setSwarmCoordinatorWorkConversation(sql, 'sw_acp_coord_work_to', '9902', now);
  seedWake('sw_acp_coord_work_to', 'coordinator', 'wk_acp_coord_work_to', now);
  const { harness } = makeConversationRecorder();
  const toTask = createSwarmTurnTask({
    db: botDb,
    store: fakeStore({ 'bot-acp': { id: 'bot-acp', name: 'ACP 协调', acpAgentId: 'fake-acp' } }),
    harness: () => harness,
    threads: () => ({ ensureAgentChange: async () => false, refreshMemory: async () => {} }) as any,
    callbacks: baseCallbacks,
    runAcpTurn: async () => ({ status: 'timeout', text: '', error: '超时' }),
    now: () => now + 1,
  });
  const toTerminal = await runTurnTask(
    toTask,
    { swarmId: 'sw_acp_coord_work_to', wakeId: 'wk_acp_coord_work_to', memberName: 'coordinator' },
    now,
  );
  assert.equal(toTerminal.outcome.result.status, 'failed');
  assert.equal(getSwarmWakeRow(sql, 'wk_acp_coord_work_to')?.error, '本轮执行超时，已停止。');

  seedSwarm('sw_acp_coord_work_ab', ['dev'], { botId: 'bot-acp' }, now);
  setSwarmCoordinatorWorkConversation(sql, 'sw_acp_coord_work_ab', '9903', now);
  seedWake('sw_acp_coord_work_ab', 'coordinator', 'wk_acp_coord_work_ab', now);
  const controller = new AbortController();
  let seenSignalAborted = false;
  const abortTask = createSwarmTurnTask({
    db: botDb,
    store: fakeStore({ 'bot-acp': { id: 'bot-acp', name: 'ACP 协调', acpAgentId: 'fake-acp' } }),
    harness: () => harness,
    threads: () => ({ ensureAgentChange: async () => false, refreshMemory: async () => {} }) as any,
    callbacks: baseCallbacks,
    runAcpTurn: (input) =>
      new Promise<SwarmAcpTurnOutcome>((resolve) => {
        assert.ok(input.signal, '独立协调者工作会话必须收到 abort signal');
        input.signal.addEventListener('abort', () => {
          seenSignalAborted = true;
          resolve({ status: 'cancelled', text: '' });
        }, { once: true });
      }),
    now: () => now + 1,
  });
  const pending = runTurnTask(
    abortTask,
    { swarmId: 'sw_acp_coord_work_ab', wakeId: 'wk_acp_coord_work_ab', memberName: 'coordinator' },
    now,
    controller.signal,
  );
  await new Promise((r) => setTimeout(r, 10));
  controller.abort();
  const abTerminal = await pending;
  assert.equal(abTerminal.outcome.status, 'aborted');
  assert.equal(seenSignalAborted, true);
  assert.equal(getSwarmWakeRow(sql, 'wk_acp_coord_work_ab')?.status, 'cancelled');
});

test('ACP 独立协调者工作会话丢失自愈：清列、结算 failed 并带 dedicatedCoordinator 通知', async () => {
  const now = 1_700_101_200_000;
  seedSwarm('sw_acp_coord_lost', ['dev'], { botId: 'bot-acp' }, now);
  setSwarmCoordinatorWorkConversation(sql, 'sw_acp_coord_lost', '9904', now);
  seedWake('sw_acp_coord_lost', 'coordinator', 'wk_acp_coord_lost', now);
  const failures: Array<{ message: string; options: unknown }> = [];
  const missingHarness = {
    async conversation() {
      return undefined;
    },
  } as unknown as import('@earendil-works/pi-durable').Harness;
  const task = createSwarmTurnTask({
    db: botDb,
    store: fakeStore({ 'bot-acp': { id: 'bot-acp', name: 'ACP 协调', acpAgentId: 'fake-acp' } }),
    harness: () => missingHarness,
    threads: () => ({ ensureAgentChange: async () => false, refreshMemory: async () => {} }) as any,
    callbacks: {
      ...baseCallbacks,
      notifyWakeFailure: async (_swarmId, _member, message, options) => {
        failures.push({ message, options });
      },
    },
    runAcpTurn: async () => {
      throw new Error('should not invoke runAcpTurn when work session missing');
    },
    now: () => now + 1,
  });
  const terminal = await runTurnTask(
    task,
    { swarmId: 'sw_acp_coord_lost', wakeId: 'wk_acp_coord_lost', memberName: 'coordinator' },
    now,
  );
  assert.equal(terminal.outcome.result.status, 'failed');
  assert.equal(getSwarmRow(sql, 'sw_acp_coord_lost')?.coordinatorWorkConversationId, '');
  assert.equal(getSwarmWakeRow(sql, 'wk_acp_coord_lost')?.error, '协调者工作会话丢失');
  assert.deepEqual(failures, [{ message: '协调者工作会话丢失', options: { dedicatedCoordinator: true } }]);
});
