import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-turns-data-'));
process.env.PI_BOT_DATA = data;

const { AcpDirectChatRunner } = await import('../src/runtime/acp/direct-chat/runner.js');
const { AcpClientError } = await import('../src/runtime/acp-manager.js');

after(() => fs.rmSync(data, { recursive: true, force: true }));

type Entry = { kind: string; data: Record<string, unknown> };

function fakeConversation() {
  const entries: Entry[] = [];
  return {
    entries,
    conversation: {
      submit: async (op: { entry?: Entry }) => {
        if (op.entry) entries.push(op.entry);
        return {};
      },
    } as never,
  };
}

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-turns-ws-'));
after(() => fs.rmSync(workspace, { recursive: true, force: true }));

function makeRunner(
  runPrompt: (options: {
    signal?: AbortSignal;
    prompt: string;
    agentId?: string;
    cwd?: string;
    model?: string;
    thinkingLevel?: string;
    maxWallClockSec?: number;
    idleTimeoutMs?: number;
    onUpdate?: (ev: unknown) => void;
  }) => Promise<unknown>,
  bot: Record<string, unknown> | undefined = { id: 'bot-a', name: 'A', acpAgentId: 'agent-x' },
  threadDoc: Record<string, unknown> = {},
  extraDeps: Record<string, unknown> = {},
) {
  const manager = { runPrompt } as never;
  const store = {
    getBot: (id: string) => (bot && id === bot.id ? bot : undefined),
    resolveCwd: () => workspace,
    listBots: () => (bot ? [bot] : []), readSoul: () => "", readMemory: () => "",
  } as never;
  const harness = (() => ({ snapshot: async () => threadDoc, commit: async () => undefined })) as never;
  return new AcpDirectChatRunner({ harness, store, manager, onLiveUpdate: () => {}, ...extraDeps } as never);
}

const botCfg = { id: 'bot-a', name: 'A', acpAgentId: 'agent-x' } as never;

function workerInput(conversation: never, conversationId: string, extra: Record<string, unknown> = {}) {
  return {
    conversation,
    conversationId,
    bot: botCfg,
    modelPrompt: 'do it',
    displayText: 'do it',
    fromBotId: 'bot-b',
    sessionKind: 'task',
    timeoutMs: 10_000,
    ...extra,
  } as never;
}

test('runWorkerTurn: 成功时返回 completed 与文本，并写入 app.acp-reply', async () => {
  const { conversation, entries } = fakeConversation();
  const runner = makeRunner(async () => ({ text: 'done', sessionId: 's1', stopReason: 'end_turn' }));
  const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-ok'));
  assert.deepEqual(outcome, { status: 'completed', text: 'done' });
  const reply = entries.find((e) => e.kind === 'app.acp-reply');
  assert.equal(reply?.data.text, 'done');
  assert.equal(runner.hasActiveRun('c-ok'), false, '收尾后不再占用运行位');
  runner.dispose();
});

test('runWorkerTurn: ACP 报错时返回 failed，错误写入会话', async () => {
  const { conversation, entries } = fakeConversation();
  const runner = makeRunner(async () => {
    throw new AcpClientError('runtime', 'agent crashed');
  });
  const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-fail'));
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error ?? '', /agent crashed/);
  assert.ok(entries.some((e) => e.kind === 'app.acp-reply' && e.data.error === 'agent crashed'));
  assert.equal(runner.hasActiveRun('c-fail'), false);
  runner.dispose();
});

test('runWorkerTurn: 未绑定 ACP 智能体时失败而不是挂起', async () => {
  const { conversation, entries } = fakeConversation();
  let called = 0;
  const runner = makeRunner(async () => {
    called += 1;
    return { text: 'x' };
  }, { id: 'bot-a', name: 'A' });
  // 两者都没绑定 ACP 智能体（调用方可传带 acpAgentId 的 bot 副本；store 与副本都没有才失败）。
  const outcome = await runner.runWorkerTurn(
    workerInput(conversation, 'c-nobind', { bot: { id: 'bot-a', name: 'A' } as never }),
  );
  assert.equal(called, 0);
  assert.equal(outcome.status, 'failed');
  assert.ok(entries.some((e) => e.kind === 'app.acp-reply' && /未绑定/.test(String(e.data.error))));
  runner.dispose();
});

test('runWorkerTurn: 外部 signal 取消会中止在跑的 ACP 调用并返回 cancelled', async () => {
  const { conversation, entries } = fakeConversation();
  let sawAbort = false;
  const runner = makeRunner(
    (options) =>
      new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => {
          sawAbort = true;
          reject(new AcpClientError('cancelled', 'cancelled'));
        });
      }),
  );
  const controller = new AbortController();
  const pending = runner.runWorkerTurn(workerInput(conversation, 'c-cancel', { signal: controller.signal }));
  await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  const outcome = await pending;
  assert.equal(sawAbort, true, '取消必须传到 ACP 调用');
  assert.equal(outcome.status, 'cancelled');
  assert.ok(entries.some((e) => e.kind === 'app.note' && /已停止/.test(String(e.data.text))));
  assert.equal(runner.hasActiveRun('c-cancel'), false);
  runner.dispose();
});

test('runWorkerTurn: 调用前已取消的 signal 直接返回 cancelled', async () => {
  const { conversation } = fakeConversation();
  const runner = makeRunner(
    (options) =>
      new Promise((_resolve, reject) => {
        if (options.signal?.aborted) reject(new AcpClientError('cancelled', 'cancelled'));
        else options.signal?.addEventListener('abort', () => reject(new AcpClientError('cancelled', 'cancelled')));
      }),
  );
  const controller = new AbortController();
  controller.abort();
  const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-pre', { signal: controller.signal }));
  assert.equal(outcome.status, 'cancelled');
  runner.dispose();
});

test('runWorkerTurn: 超时会中止 ACP 调用并返回 timeout', async () => {
  const { conversation } = fakeConversation();
  let sawAbort = false;
  const runner = makeRunner(
    (options) =>
      new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => {
          sawAbort = true;
          reject(new AcpClientError('cancelled', 'cancelled'));
        });
      }),
  );
  const started = Date.now();
  const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-timeout', { timeoutMs: 1000 }));
  assert.equal(outcome.status, 'timeout');
  assert.equal(sawAbort, true);
  assert.ok(Date.now() - started < 5000);
  runner.dispose();
});

test('runWorkerTurn: cancelOnTimeout:false 超时只结束等待，不中止 ACP 回合、不清队列', async () => {
  const { conversation, entries } = fakeConversation();
  let releaseFirst!: () => void;
  const gate = new Promise<void>((r) => (releaseFirst = r));
  const prompts: string[] = [];
  let firstSignalAborted = false;
  const runner = makeRunner(async (options) => {
    prompts.push(options.prompt);
    if (options.prompt === 'slow') {
      await gate;
      if (options.signal?.aborted) firstSignalAborted = true;
      return { text: 'slow-done', sessionId: 's1', stopReason: 'end_turn' };
    }
    return { text: `done:${options.prompt}`, sessionId: 's1', stopReason: 'end_turn' };
  });
  const pending = runner.runWorkerTurn(
    workerInput(conversation, 'c-no-cancel', { modelPrompt: 'slow', timeoutMs: 1000, cancelOnTimeout: false }),
  );
  await new Promise((r) => setTimeout(r, 20));
  // 用户排队消息：超时也不能被 stopRun 清掉。
  runner.enqueueSystemInput({
    conversation,
    conversationId: 'c-no-cancel',
    bot: botCfg,
    modelPrompt: 'queued-next',
    displayText: 'queued-next',
    origin: 'bot',
    fromBotId: 'bot-b',
  } as never);

  const outcome = await pending;
  assert.equal(outcome.status, 'timeout');
  assert.equal(firstSignalAborted, false, '超时不得 abort 正在跑的 ACP 回合');
  assert.equal(runner.hasActiveRun('c-no-cancel'), true, 'ACP 回合应继续跑');

  releaseFirst();
  for (let i = 0; i < 200 && runner.hasActiveRun('c-no-cancel'); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(firstSignalAborted, false);
  assert.deepEqual(prompts, ['slow', 'queued-next'], '排队消息未被丢弃，顺序执行');
  assert.ok(entries.some((e) => e.kind === 'app.acp-reply' && e.data.text === 'slow-done'));
  assert.ok(entries.some((e) => e.kind === 'app.acp-reply' && e.data.text === 'done:queued-next'));
  runner.dispose();
});

test('runWorkerTurn: bot 副本上的 acpAgentId 决定本轮外部智能体（store 里的 Bot 没绑定也可跑）', async () => {
  const { conversation } = fakeConversation();
  let seenAgent = '';
  const runner = makeRunner(
    async (options) => {
      seenAgent = String(options.agentId ?? '');
      return { text: 'member-done', sessionId: 's', stopReason: 'end_turn' };
    },
    { id: 'bot-a', name: 'A' },
  );
  const outcome = await runner.runWorkerTurn(
    workerInput(conversation, 'c-agent-override', { bot: { id: 'bot-a', name: 'A', acpAgentId: 'agent-member' } }),
  );
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.text, 'member-done');
  assert.equal(seenAgent, 'agent-member');
  runner.dispose();
});

test('runWorkerTurn: Swarm ACP 成员同引擎继承 owner Bot 的 acpModel/acpThinkingLevel，跨引擎清空', async () => {
  const ownerBot = {
    id: 'bot-a',
    name: 'A',
    acpAgentId: 'agent-owner',
    acpModel: 'owner-model',
    acpThinkingLevel: 'high',
  };
  const memberBotCopy = { ...ownerBot, acpAgentId: 'agent-member' };
  const seen: Array<{ agentId?: string; model?: string; thinkingLevel?: string }> = [];
  const runPrompt = async (options: {
    signal?: AbortSignal;
    prompt: string;
    agentId?: string;
    cwd?: string;
    model?: string;
    thinkingLevel?: string;
  }) => {
    seen.push({ agentId: options.agentId, model: options.model, thinkingLevel: options.thinkingLevel });
    return { text: 'ok', sessionId: 's', stopReason: 'end_turn' };
  };
  // 每轮按线程文档重新定 sessionKind：Swarm 成员线程的 taskId 是 sw:（入参的 swarm 只是缓存）。
  const swarmRunner = makeRunner(runPrompt, ownerBot, { taskId: 'sw:sw_1:dev' });
  const dmRunner = makeRunner(runPrompt, ownerBot);

  // 不同 agent 的成员：用成员行的 acpAgentId，且不带 owner 的模型/思考档。
  const member = await swarmRunner.runWorkerTurn(
    workerInput(fakeConversation().conversation, 'c-acp-member', { bot: memberBotCopy, sessionKind: 'swarm' }),
  );
  assert.equal(member.status, 'completed');
  assert.deepEqual(seen[0], { agentId: 'agent-member', model: undefined, thinkingLevel: undefined });

  // 同引擎 Swarm 成员默认继承 owner 的 acpModel/acpThinkingLevel。
  const sameAgent = await swarmRunner.runWorkerTurn(
    workerInput(fakeConversation().conversation, 'c-acp-member-same', { bot: ownerBot, sessionKind: 'swarm' }),
  );
  assert.equal(sameAgent.status, 'completed');
  assert.deepEqual(seen[1], { agentId: 'agent-owner', model: 'owner-model', thinkingLevel: 'high' });

  // DM 会话（同一 owner Bot 自己说话）保持现行为：仍用 owner 的 acpModel/acpThinkingLevel。
  const dm = await dmRunner.runWorkerTurn(
    workerInput(fakeConversation().conversation, 'c-acp-dm', { bot: ownerBot, sessionKind: 'dm' }),
  );
  assert.equal(dm.status, 'completed');
  assert.deepEqual(seen[2], { agentId: 'agent-owner', model: 'owner-model', thinkingLevel: 'high' });

  // 入队缓存是 dm、线程已经是 sw: → 仍按 swarm 处理；跨引擎仍清空 owner 配置，同引擎保留。
  const staleCache = await swarmRunner.runWorkerTurn(
    workerInput(fakeConversation().conversation, 'c-acp-stale-cache', { bot: memberBotCopy, sessionKind: 'dm' }),
  );
  assert.equal(staleCache.status, 'completed');
  assert.deepEqual(seen[3], { agentId: 'agent-member', model: undefined, thinkingLevel: undefined });

  // Swarm 成员线程上的显式模型/思考等级覆写优先于主 Bot 配置。
  const overrideSwarmRunner = makeRunner(runPrompt, ownerBot, {
    taskId: 'sw:sw_1:override',
    model: { provider: 'acp:agent-owner', modelId: 'override-model' },
    thinkingLevel: 'low',
  });
  const overridden = await overrideSwarmRunner.runWorkerTurn(
    workerInput(fakeConversation().conversation, 'c-acp-member-override', { bot: ownerBot, sessionKind: 'swarm' }),
  );
  assert.equal(overridden.status, 'completed');
  assert.deepEqual(seen[4], { agentId: 'agent-owner', model: 'override-model', thinkingLevel: 'low' });
  overrideSwarmRunner.dispose();

  // swarm_coordinator 协调者工作会话继承 Bot 自身的 acpModel/acpThinkingLevel（不落入 dropOwnerAcpPrefs）。
  const coordRunner = makeRunner(runPrompt, ownerBot, { taskId: 'swc:sw_1', title: 'Swarm 协调者：Alpha' });
  const coord = await coordRunner.runWorkerTurn(
    workerInput(fakeConversation().conversation, 'c-acp-coord', { bot: ownerBot, sessionKind: 'swarm_coordinator' }),
  );
  assert.equal(coord.status, 'completed');
  assert.deepEqual(seen[5], { agentId: 'agent-owner', model: 'owner-model', thinkingLevel: 'high' });
  // 跨引擎切换后残留的旧 threadDoc.thinkingLevel 不得串台（仅 provider 缺省或等于 acp:<agentId> 时生效）。
  const crossStaleRunner = makeRunner(runPrompt, ownerBot, {
    taskId: 'sw:sw_1:cross-stale',
    model: { provider: 'acp:other-agent', modelId: 'other-model' },
    thinkingLevel: 'xhigh',
  });
  const crossStale = await crossStaleRunner.runWorkerTurn(
    workerInput(fakeConversation().conversation, 'c-acp-cross-stale', { bot: ownerBot, sessionKind: 'swarm' }),
  );
  assert.equal(crossStale.status, 'completed');
  assert.deepEqual(seen[6], { agentId: 'agent-owner', model: 'owner-model', thinkingLevel: 'high' });

  const { resolveTurnAcpModelAndThinking } = await import('../src/runtime/acp/direct-chat/shared.js');
  assert.deepEqual(
    resolveTurnAcpModelAndThinking({
      sessionKind: 'swarm',
      agentId: 'agent-owner',
      bot: { acpModel: 'owner-model', acpThinkingLevel: 'high' },
      threadDoc: { model: { provider: 'acp:other-agent', modelId: 'other-model' }, thinkingLevel: 'xhigh' },
    }),
    { acpModel: 'owner-model', acpThinkingLevel: 'high', noThinkingSupported: false },
  );
  assert.deepEqual(
    resolveTurnAcpModelAndThinking({
      sessionKind: 'swarm',
      agentId: 'agent-owner',
      bot: { acpModel: 'owner-model', acpThinkingLevel: 'high' },
      threadDoc: { thinkingLevel: 'low' },
    }),
    { acpModel: 'owner-model', acpThinkingLevel: 'low', noThinkingSupported: false },
  );

  crossStaleRunner.dispose();
  coordRunner.dispose();
  swarmRunner.dispose();
  dmRunner.dispose();
});

test('runWorkerTurn: 会话线程 cwd（Swarm worktree）优先于 Bot 工作区', async () => {
  const { conversation } = fakeConversation();
  const altCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-turns-alt-'));
  const seen: string[] = [];
  const runner = makeRunner(
    async (options) => {
      seen.push(String(options.cwd ?? ''));
      return { text: 'ok', sessionId: 's', stopReason: 'end_turn' };
    },
    undefined,
    { cwd: altCwd },
  );
  try {
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-thread-cwd'));
    assert.equal(outcome.status, 'completed');
    assert.equal(fs.realpathSync(seen[0]!), fs.realpathSync(altCwd));
  } finally {
    fs.rmSync(altCwd, { recursive: true, force: true });
    runner.dispose();
  }
});

test('drainLoop: 同一会话的并发输入按入队顺序串行执行，不重叠', async () => {
  const { conversation } = fakeConversation();
  const order: string[] = [];
  let inflight = 0;
  let maxInflight = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const runner = makeRunner(async (options) => {
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    order.push('start:' + options.prompt);
    if (options.prompt === 'first') await gate;
    order.push('end:' + options.prompt);
    inflight -= 1;
    return { text: options.prompt, sessionId: 's', stopReason: 'end_turn' };
  });
  const a = runner.enqueueSystemInput({ conversation, conversationId: 'c-serial', bot: botCfg, modelPrompt: 'first', displayText: 'first', origin: 'bot', fromBotId: 'bot-b' } as never);
  const b = runner.enqueueSystemInput({ conversation, conversationId: 'c-serial', bot: botCfg, modelPrompt: 'second', displayText: 'second', origin: 'bot', fromBotId: 'bot-b' } as never);
  assert.notEqual(a.submissionId, b.submissionId);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(runner.hasQueueItem('c-serial', b.submissionId), true, '第二条应排队等待');
  release();
  for (let i = 0; i < 200 && runner.hasActiveRun('c-serial'); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(order, ['start:first', 'end:first', 'start:second', 'end:second']);
  assert.equal(maxInflight, 1);
  runner.dispose();
});

test('drainLoop: 不同会话并发互不阻塞', async () => {
  const a = fakeConversation();
  const b = fakeConversation();
  let releaseA!: () => void;
  const gateA = new Promise<void>((r) => (releaseA = r));
  const finished: string[] = [];
  const runner = makeRunner(async (options) => {
    if (options.prompt === 'slow') await gateA;
    finished.push(options.prompt);
    return { text: options.prompt, sessionId: 's', stopReason: 'end_turn' };
  });
  runner.enqueueSystemInput({ conversation: a.conversation, conversationId: 'c-a', bot: botCfg, modelPrompt: 'slow', displayText: 'slow', origin: 'bot', fromBotId: 'bot-b' } as never);
  runner.enqueueSystemInput({ conversation: b.conversation, conversationId: 'c-b', bot: botCfg, modelPrompt: 'fast', displayText: 'fast', origin: 'bot', fromBotId: 'bot-b' } as never);
  for (let i = 0; i < 200 && !finished.includes('fast'); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(finished, ['fast'], '另一个会话不应等 slow');
  releaseA();
  for (let i = 0; i < 200 && runner.hasActiveRun('c-a'); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(finished, ['fast', 'slow']);
  runner.dispose();
});

test('并发入队：阻塞用户回合 + 失败 wake + 成功 user → wake 拿自己那条的 failed 结果', async () => {
  const { conversation } = fakeConversation();
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => (releaseFirst = r));
  const prompts: string[] = [];
  const runner = makeRunner(async (options) => {
    prompts.push(options.prompt);
    if (options.prompt === 'blocking-user') {
      await firstGate;
      return { text: 'blocking-user-done', sessionId: 's', stopReason: 'end_turn' };
    }
    if (options.prompt === 'failing-wake') {
      // 用非 runtime 错误：runtime 失败会触发「换新会话重试」，与并发结算验证无关。
      throw new Error('wake boom');
    }
    return { text: `done:${options.prompt}`, sessionId: 's', stopReason: 'end_turn' };
  });
  const cid = 'c-concurrent-fail';
  runner.enqueueSystemInput({ conversation, conversationId: cid, bot: botCfg, modelPrompt: 'blocking-user', displayText: 'blocking-user', origin: 'user' } as never);
  await new Promise((r) => setTimeout(r, 20));
  const wake = runner.runWorkerTurn(workerInput(conversation, cid, { modelPrompt: 'failing-wake', timeoutMs: 10_000 }));
  await new Promise((r) => setTimeout(r, 10));
  runner.enqueueSystemInput({ conversation, conversationId: cid, bot: botCfg, modelPrompt: 'after-wake-user', displayText: 'after-wake-user', origin: 'user' } as never);
  await new Promise((r) => setTimeout(r, 10));
  releaseFirst();
  const outcome = await wake;
  assert.equal(outcome.status, 'failed', 'wake 必须拿到自己那条的 failed，不能拿后面 user 的 completed 结果');
  assert.match(outcome.error ?? '', /wake boom/);
  for (let i = 0; i < 200 && runner.hasActiveRun(cid); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(prompts, ['blocking-user', 'failing-wake', 'after-wake-user']);
  runner.dispose();
});

test('并发入队：wake 先完成、后面排着长跑用户回合 → worker 返回自己的结果不被拖住', async () => {
  const { conversation } = fakeConversation();
  let releaseWake!: () => void;
  const wakeGate = new Promise<void>((r) => (releaseWake = r));
  let releaseLong!: () => void;
  const longGate = new Promise<void>((r) => (releaseLong = r));
  const runner = makeRunner(async (options) => {
    if (options.prompt === 'wake-first') {
      await wakeGate;
      return { text: 'wake-done', sessionId: 's', stopReason: 'end_turn' };
    }
    await longGate;
    return { text: 'long-done', sessionId: 's', stopReason: 'end_turn' };
  });
  const cid = 'c-wake-first';
  const wake = runner.runWorkerTurn(workerInput(conversation, cid, { modelPrompt: 'wake-first', timeoutMs: 10_000 }));
  await new Promise((r) => setTimeout(r, 20));
  runner.enqueueSystemInput({ conversation, conversationId: cid, bot: botCfg, modelPrompt: 'long-user', displayText: 'long-user', origin: 'user' } as never);
  await new Promise((r) => setTimeout(r, 10));
  releaseWake();
  const outcome = await Promise.race([
    wake,
    new Promise<{ status: string }>((r) => setTimeout(() => r({ status: '__hung__' }), 3000)),
  ]);
  try {
    assert.equal(outcome.status, 'completed');
    assert.equal((outcome as { text?: string }).text, 'wake-done');
    assert.equal(runner.hasActiveRun(cid), true, '长跑用户回合还在跑，worker 不应等它');
  } finally {
    releaseLong();
    for (let i = 0; i < 200 && runner.hasActiveRun(cid); i += 1) await new Promise((r) => setTimeout(r, 10));
    runner.dispose();
  }
});

test('runWorkerTurn: cancelOnTimeout:false 超时且仍在排队 → 只摘掉这条陈旧 wake，不执行也不影响正在跑的回合', async () => {
  const { conversation } = fakeConversation();
  const ran: string[] = [];
  let releaseLong!: () => void;
  const longGate = new Promise<void>((r) => (releaseLong = r));
  const runner = makeRunner(async (options) => {
    ran.push(options.prompt);
    if (options.prompt === 'long-user-turn') await longGate;
    return { text: `done:${options.prompt}`, sessionId: 's', stopReason: 'end_turn' };
  });
  const cid = 'c-stale-wake';
  runner.enqueueSystemInput({ conversation, conversationId: cid, bot: botCfg, modelPrompt: 'long-user-turn', displayText: 'long-user-turn', origin: 'user' } as never);
  await new Promise((r) => setTimeout(r, 20));
  const wake = runner.runWorkerTurn(workerInput(conversation, cid, { modelPrompt: 'stale-wake', timeoutMs: 1000, cancelOnTimeout: false }));
  const outcome = await wake;
  assert.equal(outcome.status, 'timeout');
  assert.equal(runner.hasActiveRun(cid), true, '长用户回合不被打断');
  releaseLong();
  for (let i = 0; i < 200 && runner.hasActiveRun(cid); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(ran, ['long-user-turn'], '超时的陈旧 wake 已摘除，释放后不得再跑');
  assert.equal(runner.hasActiveRun(cid), false);
  runner.dispose();
});

test('abortAcpIfActive(clearQueue:true)：清空排队项并结算 cancelled，后续消息不再执行', async () => {
  const { abortAcpIfActive } = await import('../src/runtime/conversation-service/acp-delivery.js');
  const { conversation } = fakeConversation();
  const prompts: string[] = [];
  let sawAbort = false;
  const runner = makeRunner((options) => {
    prompts.push(options.prompt);
    if (options.prompt === 'first') {
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => {
          sawAbort = true;
          reject(new AcpClientError('cancelled', 'cancelled'));
        });
      });
    }
    return Promise.resolve({ text: options.prompt, sessionId: 's', stopReason: 'end_turn' });
  });
  const cid = 'c-abort-clear-queue';
  const first = runner.runWorkerTurn(workerInput(conversation, cid, { modelPrompt: 'first', timeoutMs: 10_000 }));
  await new Promise((r) => setTimeout(r, 20));
  const second = runner.runWorkerTurn(workerInput(conversation, cid, { modelPrompt: 'second', timeoutMs: 10_000 }));
  await new Promise((r) => setTimeout(r, 10));
  await abortAcpIfActive({ acpDirect: runner } as never, cid, { clearQueue: true });
  const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
  assert.equal(sawAbort, true);
  assert.equal(firstOutcome.status, 'cancelled');
  assert.equal(secondOutcome.status, 'cancelled', '排队的第二条应结算为 cancelled');
  assert.deepEqual(prompts, ['first'], '队列里的 second 不得再执行');
  assert.equal(runner.hasActiveRun(cid), false);
  runner.dispose();
});

test('abort() 默认不清队列：当前回合中止后，排队消息仍继续执行（DM 现有语义）', async () => {
  const { conversation } = fakeConversation();
  const prompts: string[] = [];
  const runner = makeRunner((options) => {
    prompts.push(options.prompt);
    if (options.prompt === 'first') {
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(new AcpClientError('cancelled', 'cancelled')));
      });
    }
    return Promise.resolve({ text: options.prompt, sessionId: 's', stopReason: 'end_turn' });
  });
  const cid = 'c-abort-keep-queue';
  runner.enqueueSystemInput({ conversation, conversationId: cid, bot: botCfg, modelPrompt: 'first', displayText: 'first', origin: 'user' } as never);
  await new Promise((r) => setTimeout(r, 20));
  runner.enqueueSystemInput({ conversation, conversationId: cid, bot: botCfg, modelPrompt: 'second', displayText: 'second', origin: 'user' } as never);
  await new Promise((r) => setTimeout(r, 10));
  await runner.abort(cid);
  for (let i = 0; i < 200 && runner.hasActiveRun(cid); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(prompts, ['first', 'second'], '默认 abort 不动队列，第二条继续跑');
  runner.dispose();
});

test('runWorkerTurn 空闲超时：流事件持续续期，总耗时超过空闲窗口仍完成且不传 maxWallClockSec 硬上限', async () => {
  const { conversation, entries } = fakeConversation();
  let seenMaxWallClockSec: number | undefined;
  let seenIdleTimeoutMs: number | undefined;
  let updates = 0;
  const timeoutMs = 500;
  const runner = makeRunner(async (options) => {
    seenMaxWallClockSec = options.maxWallClockSec;
    seenIdleTimeoutMs = options.idleTimeoutMs;
    // 每 60ms 一条流事件，共 14 条（~840ms）；空闲窗口 500ms（步进余量 >8:1）。
    for (let i = 0; i < 14; i += 1) {
      await new Promise((r) => setTimeout(r, 60));
      options.onUpdate?.({ type: 'text', text: `chunk-${i}` });
      updates += 1;
    }
    return { text: 'streamed-done', sessionId: 's', stopReason: 'end_turn' };
  });
  const started = Date.now();
  const outcome = await runner.runWorkerTurn(
    workerInput(conversation, 'c-idle-renew', { timeoutMs, idleTimeout: true }),
  );
  const elapsed = Date.now() - started;
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.text, 'streamed-done');
  assert.equal(updates, 14);
  assert.ok(elapsed > timeoutMs, `总耗时 ${elapsed}ms 应超过空闲窗口（活动持续续期）`);
  assert.equal(seenMaxWallClockSec, undefined, '不再传 maxWallClockSec 硬上限（会截断活动续期）');
  assert.ok(
    typeof seenIdleTimeoutMs === 'number' && seenIdleTimeoutMs > timeoutMs && seenIdleTimeoutMs <= timeoutMs + 60_000,
    `空闲窗口（+余量）应透传给 manager 做兜底（实际 ${seenIdleTimeoutMs}）`,
  );
  assert.ok(entries.some((e) => e.kind === 'app.acp-reply' && e.data.text === 'streamed-done'));
  assert.equal(runner.hasActiveRun('c-idle-renew'), false);
  runner.dispose();
});

test('runWorkerTurn 墙钟模式（默认，非 idle）：持续流式输出仍在 timeoutMs 超时，不被活动续期', async () => {
  const { conversation } = fakeConversation();
  let sawAbort = false;
  let seenMaxWallClockSec: number | undefined;
  let seenIdleTimeoutMs: number | undefined;
  let updates = 0;
  const runner = makeRunner((options) => {
    seenMaxWallClockSec = options.maxWallClockSec;
    seenIdleTimeoutMs = options.idleTimeoutMs;
    return new Promise((_resolve, reject) => {
      const stream = setInterval(() => {
        options.onUpdate?.({ type: 'text', text: 'still streaming' });
        updates += 1;
      }, 60);
      options.signal?.addEventListener('abort', () => {
        clearInterval(stream);
        sawAbort = true;
        reject(new AcpClientError('cancelled', 'cancelled'));
      });
    });
  });
  const started = Date.now();
  const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-wall-stream', { timeoutMs: 1000 }));
  const elapsed = Date.now() - started;
  assert.equal(outcome.status, 'timeout');
  assert.equal(sawAbort, true, '墙钟到点必须中止调用');
  assert.ok(updates > 5, `流式输出确实在持续发生（${updates} 条）`);
  assert.ok(elapsed >= 800 && elapsed < 3500, `应在 ~1000ms 墙钟超时（实际 ${elapsed}ms）`);
  assert.equal(seenIdleTimeoutMs, undefined, '非 idle 模式不得传 idleTimeoutMs（否则 manager 空闲阈值会被改掉）');
  assert.equal(seenMaxWallClockSec, 2, '墙钟模式保持原行为：maxWallClockSec = ceil(timeoutMs/1000) + 1');
  for (let i = 0; i < 100 && runner.hasActiveRun('c-wall-stream'); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(runner.hasActiveRun('c-wall-stream'), false);
  runner.dispose();
});

test('runWorkerTurn 空闲超时：活动停止后从最后一次活动起算超时', async () => {
  const { conversation } = fakeConversation();
  let sawAbort = false;
  let eventAt = 0;
  const started = Date.now();
  const timeoutMs = 800;
  const runner = makeRunner(
    (options) =>
      new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => {
          sawAbort = true;
          reject(new AcpClientError('cancelled', 'cancelled'));
        });
        // 150ms 时来一条活动，之后保持静默（5.3:1 余量防止活动还没发出就超时）。
        setTimeout(() => {
          eventAt = Date.now() - started;
          options.onUpdate?.({ type: 'thinking', text: 'still here' });
        }, 150);
      }),
  );
  const outcome = await runner.runWorkerTurn(
    workerInput(conversation, 'c-idle-quiet', { timeoutMs, idleTimeout: true }),
  );
  const total = Date.now() - started;
  assert.equal(outcome.status, 'timeout');
  assert.equal(sawAbort, true);
  assert.ok(eventAt >= 40, `应收到活动事件（${eventAt}ms）`);
  assert.ok(
    total - eventAt >= timeoutMs - 30,
    `超时应从最后一次活动起算（总耗时 ${total}ms，活动在 ${eventAt}ms）`,
  );
  assert.ok(total < 4000, `不应被拖得太久（总耗时 ${total}ms）`);
  runner.dispose();
});

test('runWorkerTurn 空闲超时：cancelOnTimeout:true 超时中止当前回合并清空排队项', async () => {
  const { conversation } = fakeConversation();
  const prompts: string[] = [];
  let sawAbort = false;
  const runner = makeRunner((options) => {
    prompts.push(options.prompt);
    if (options.prompt === 'hung') {
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => {
          sawAbort = true;
          reject(new AcpClientError('cancelled', 'cancelled'));
        });
      });
    }
    return Promise.resolve({ text: options.prompt, sessionId: 's', stopReason: 'end_turn' });
  });
  const cid = 'c-idle-clear-queue';
  const first = runner.runWorkerTurn(
    workerInput(conversation, cid, { modelPrompt: 'hung', timeoutMs: 800, idleTimeout: true }),
  );
  await new Promise((r) => setTimeout(r, 50));
  const second = runner.runWorkerTurn(
    workerInput(conversation, cid, { modelPrompt: 'queued-wake', timeoutMs: 5000, idleTimeout: true }),
  );
  const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
  assert.equal(firstOutcome.status, 'timeout');
  assert.equal(sawAbort, true, '超时必须中止当前 ACP 回合');
  assert.equal(secondOutcome.status, 'cancelled', '排队中的第二条被 stopRun 清掉并结算 cancelled');
  assert.deepEqual(prompts, ['hung'], '排队的第二条不得执行');
  for (let i = 0; i < 100 && runner.hasActiveRun(cid); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(runner.hasActiveRun(cid), false);
  runner.dispose();
});


test('runWorkerTurn 排队中的后续 worker 以更短 timeoutMs 超时时，不得误杀正在跑的前一条或清队列', async () => {
  const { conversation } = fakeConversation();
  const prompts: string[] = [];
  let w1Aborted = false;
  let releaseW1!: () => void;
  const w1Gate = new Promise<void>((r) => { releaseW1 = r; });
  const runner = makeRunner(async (options) => {
    prompts.push(options.prompt);
    if (options.prompt === 'w1') {
      options.signal?.addEventListener('abort', () => { w1Aborted = true; });
      await w1Gate;
      return { text: 'w1-ok', sessionId: 's', stopReason: 'end_turn' };
    }
    return { text: `${options.prompt}-ok`, sessionId: 's', stopReason: 'end_turn' };
  });
  const cid = 'c-queued-shorter-timeout';
  const w1 = runner.runWorkerTurn(workerInput(conversation, cid, { modelPrompt: 'w1', timeoutMs: 5000, idleTimeout: true }));
  await new Promise((r) => setTimeout(r, 40));
  const w2 = runner.runWorkerTurn(workerInput(conversation, cid, { modelPrompt: 'w2-short', timeoutMs: 150, idleTimeout: true }));
  const w3 = runner.runWorkerTurn(workerInput(conversation, cid, { modelPrompt: 'w3-keep', timeoutMs: 5000, idleTimeout: true }));

  const w2Outcome = await w2;
  assert.equal(w2Outcome.status, 'timeout');
  assert.equal(w1Aborted, false, '排队的 w2 超时绝不能 abort 正在跑的 w1');
  releaseW1();
  const [w1Outcome, w3Outcome] = await Promise.all([w1, w3]);
  assert.equal(w1Outcome.status, 'completed');
  assert.equal(w1Outcome.text, 'w1-ok');
  assert.equal(w3Outcome.status, 'completed');
  assert.equal(w3Outcome.text, 'w3-keep-ok');
  assert.deepEqual(prompts, ['w1', 'w3-keep']);
  runner.dispose();
});

test('runWorkerTurn timeoutMs 非法（NaN/Infinity）回退安全默认且不触发 TimeoutNaNWarning', async () => {
  const { conversation } = fakeConversation();
  const warnings: string[] = [];
  const onWarning = (w: Error) => warnings.push(`${w.name}: ${w.message}`);
  process.on('warning', onWarning);
  const runner = makeRunner(async () => {
    await new Promise((r) => setTimeout(r, 40));
    return { text: 'ok', sessionId: 's', stopReason: 'end_turn' };
  });
  try {
    const r1 = await runner.runWorkerTurn(workerInput(conversation, 'c-nan-wall', { timeoutMs: Number.NaN }));
    const r2 = await runner.runWorkerTurn(workerInput(conversation, 'c-nan-idle', { timeoutMs: Number.NaN, idleTimeout: true }));
    const r3 = await runner.runWorkerTurn(workerInput(conversation, 'c-inf-idle', { timeoutMs: Number.POSITIVE_INFINITY, idleTimeout: true }));
    assert.equal(r1.status, 'completed');
    assert.equal(r2.status, 'completed');
    assert.equal(r3.status, 'completed');
    assert.equal(warnings.some((w) => w.includes('TimeoutNaNWarning')), false, warnings.join('\n'));
  } finally {
    process.off('warning', onWarning);
    runner.dispose();
  }
});

test('assignment 会话并发两个 worker：都等整轮排空并统一按 lastItemResult 结算', async () => {
  const { conversation } = fakeConversation();
  let w1FinishedAt = 0;
  let w2FinishedAt = 0;
  let w1SettledAt = 0;
  let w2SettledAt = 0;
  let releaseW1!: () => void;
  const w1Gate = new Promise<void>((r) => { releaseW1 = r; });
  const runner = makeRunner(
    async (options) => {
      if (options.prompt === 'first') {
        await w1Gate;
        w1FinishedAt = Date.now();
        return { text: 'res-first', sessionId: 's', stopReason: 'end_turn' };
      }
      await new Promise((r) => setTimeout(r, 80));
      w2FinishedAt = Date.now();
      return { text: 'res-second', sessionId: 's', stopReason: 'end_turn' };
    },
    undefined,
    { taskId: 'assign-1' },
  );
  const w1 = runner
    .runWorkerTurn(workerInput(conversation, 'c-assign-round', { sessionKind: 'assignment', taskId: 'assign-1', modelPrompt: 'first', timeoutMs: 5000 }))
    .then((r) => { w1SettledAt = Date.now(); return r; });
  await new Promise((r) => setTimeout(r, 30));
  const w2 = runner
    .runWorkerTurn(workerInput(conversation, 'c-assign-round', { sessionKind: 'assignment', taskId: 'assign-1', modelPrompt: 'second', timeoutMs: 5000 }))
    .then((r) => { w2SettledAt = Date.now(); return r; });
  releaseW1();
  const [r1, r2] = await Promise.all([w1, w2]);
  assert.equal(r1.status, 'completed');
  assert.equal(r2.status, 'completed');
  assert.equal(r1.text, 'res-second');
  assert.equal(r2.text, 'res-second');
  assert.ok(w1SettledAt >= w2FinishedAt, `w1 应等到 tail（${w2FinishedAt}）完成才结算（实际 ${w1SettledAt}）`);
  assert.ok(w2SettledAt >= w1FinishedAt);
  runner.dispose();
});

test('Fix 1: 首次对话在 turn 1 结算前被打断时，onSessionId 持久化让 turn 2 复用同一个 sessionId', async () => {
  const { conversation } = fakeConversation();
  const threadDoc: Record<string, unknown> = {};
  const receivedSessionIds: Array<string | undefined> = [];
  let releaseTurn1!: () => void;
  let turn1Started!: () => void;
  const turn1StartedPromise = new Promise<void>((r) => { turn1Started = r; });
  const turn1Gate = new Promise<void>((r) => { releaseTurn1 = r; });
  let calls = 0;

  const manager = {
    evictSession: async () => {},
    runPrompt: async (options: {
      sessionId?: string;
      onSessionId?: (id: string) => void;
      signal?: AbortSignal;
    }) => {
      calls += 1;
      receivedSessionIds.push(options.sessionId);
      if (calls === 1) {
        options.onSessionId?.('sess-early-persist-1');
        turn1Started();
        await turn1Gate;
        if (options.signal?.aborted) {
          throw new AcpClientError('runtime', 'cancelled');
        }
        return { text: 't1', sessionId: 'sess-early-persist-1', stopReason: 'end_turn' };
      }
      return { text: 't2', sessionId: options.sessionId ?? 'sess-new-2', stopReason: 'end_turn' };
    },
  } as never;

  const bot = { id: 'bot-a', name: 'A', acpAgentId: 'agent-x' };
  const store = {
    getBot: (id: string) => (id === bot.id ? bot : undefined),
    resolveCwd: () => workspace,
    listBots: () => [bot],
    readSoul: () => '',
    readMemory: () => '',
  } as never;
  const harness = (() => ({
    snapshot: async () => ({ ...threadDoc }),
    commit: async (fn: (tx: { doc: () => Promise<Record<string, unknown>> }) => Promise<void>) => {
      await fn({ doc: async () => threadDoc });
    },
  })) as never;

  const runner = new AcpDirectChatRunner({ harness, store, manager, onLiveUpdate: () => {} });
  try {
    const p1 = runner.runWorkerTurn(workerInput(conversation, 'c-persist-sid', { modelPrompt: 'turn1', timeoutMs: 5000 }));
    await turn1StartedPromise;
    // 打断 turn 1（此时 turn 1 尚未 resolve，但 onSessionId 已触发）
    const abortP = runner.abort('c-persist-sid');
    releaseTurn1();
    await abortP;
    const o1 = await p1;
    assert.equal(calls, 1, '新会话首轮被打断后不应触发 fresh-session retry');
    assert.ok(o1.status === 'cancelled' || o1.status === 'failed');
    assert.equal(threadDoc.acpSessionId, 'sess-early-persist-1', 'turn 1 结算前应已持久化 sessionId');

    const o2 = await runner.runWorkerTurn(workerInput(conversation, 'c-persist-sid', { modelPrompt: 'turn2', timeoutMs: 5000 }));
    assert.equal(o2.status, 'completed');
    assert.equal(receivedSessionIds[0], undefined);
    assert.equal(receivedSessionIds[1], 'sess-early-persist-1', 'turn 2 应复用 turn 1 的 sessionId');

    // Ordered concurrent onSessionId updates + resetSession clearing stored sessionId
    await runner.persistSessionId('c-persist-sid', 'sid-ordered-1');
    await runner.persistSessionId('c-persist-sid', 'sid-ordered-2');
    assert.equal(threadDoc.acpSessionId, 'sid-ordered-2');
    await runner.resetSession('c-persist-sid', bot as never);
    assert.equal(threadDoc.acpSessionId, undefined);
  } finally {
    runner.dispose();
  }
});

test('Fix 4: sendMessage / deliverSystemInput / steerQueueItem 支持 steer 并回退 followUp', async () => {
  const { conversation, entries } = fakeConversation();
  const threadDoc: Record<string, unknown> = {};
  let steerCalls: Array<{ agentId: string; sessionId: string; prompt: string }> = [];
  let steerShouldSucceed = true;
  let releaseTurn!: () => void;
  let turnStarted!: () => void;
  const turnStartedP = new Promise<void>((r) => { turnStarted = r; });
  const turnGate = new Promise<void>((r) => { releaseTurn = r; });
  const prompts: string[] = [];

  const manager = {
    runPrompt: async (options: {
      prompt: string;
      onSessionId?: (id: string) => void;
    }) => {
      prompts.push(options.prompt);
      options.onSessionId?.('sess-steer-1');
      if (prompts.length === 1) {
        turnStarted();
        await turnGate;
      }
      return { text: `done:${options.prompt}`, sessionId: 'sess-steer-1', stopReason: 'end_turn' };
    },
    steerSession: async (input: { agentId: string; sessionId: string; prompt: string }) => {
      steerCalls.push(input);
      return steerShouldSucceed;
    },
  } as never;

  const bot = { id: 'bot-a', name: 'A', acpAgentId: 'agent-x' };
  const store = {
    getBot: (id: string) => (id === bot.id ? bot : undefined),
    resolveCwd: () => workspace,
    listBots: () => [bot],
    readSoul: () => '',
    readMemory: () => '',
  } as never;
  const harness = (() => ({
    snapshot: async () => ({ ...threadDoc }),
    commit: async (fn: (tx: { doc: () => Promise<Record<string, unknown>> }) => Promise<void>) => {
      await fn({ doc: async () => threadDoc });
    },
  })) as never;

  const runner = new AcpDirectChatRunner({ harness, store, manager, onLiveUpdate: () => {} });
  try {
    const p1 = runner.sendMessage({
      conversation,
      conversationId: 'c-steer-unit',
      bot: bot as never,
      displayEntry: { text: 'first' },
      modelPrompt: 'first',
      displayText: 'first',
    });
    await p1;
    await turnStartedP;

    // 1) deliverSystemInput(steer) 成功时立即写入 deferredEntry，不入队
    const sysOk = await runner.deliverSystemInput({
      conversation,
      conversationId: 'c-steer-unit',
      bot: bot as never,
      modelPrompt: 'steer-sys-ok',
      displayText: 'steer-sys-ok',
      mode: 'steer',
      origin: 'system',
      deferredEntry: { kind: 'app.chat', data: { text: 'steer-sys-ok' } },
    });
    assert.equal(sysOk.delivery, 'steered');
    assert.equal(steerCalls.length, 1);
    assert.equal(steerCalls[0]?.prompt, 'steer-sys-ok');
    assert.equal(runner.queuedUserMessageCount('c-steer-unit'), 0);
    assert.ok(entries.some((e) => e.kind === 'app.chat' && e.data.text === 'steer-sys-ok'));

    // 2) sendMessage(steer) 成功时也不留排队项
    await runner.sendMessage({
      conversation,
      conversationId: 'c-steer-unit',
      bot: bot as never,
      displayEntry: { text: 'steer-user-ok' },
      modelPrompt: 'steer-user-ok',
      displayText: 'steer-user-ok',
      mode: 'steer',
    });
    assert.equal(steerCalls.length, 2);
    assert.equal(runner.queuedUserMessageCount('c-steer-unit'), 0);
    assert.ok(entries.some((e) => e.kind === 'app.chat' && e.data.text === 'steer-user-ok'));

    // 3) steerSession 返回 false 时回退排队；之后 steerQueueItem 成功时再从队列移出
    steerShouldSucceed = false;
    const sysFallback = await runner.deliverSystemInput({
      conversation,
      conversationId: 'c-steer-unit',
      bot: bot as never,
      modelPrompt: 'steer-fallback',
      displayText: 'steer-fallback',
      mode: 'steer',
      origin: 'user',
      deferredEntry: { kind: 'app.chat', data: { text: 'steer-fallback' } },
    });
    assert.equal(sysFallback.delivery, 'queued');
    assert.equal(runner.hasQueueItem('c-steer-unit', sysFallback.submissionId), true);

    steerShouldSucceed = false;
    const retryFail = await runner.steerQueueItem('c-steer-unit', sysFallback.submissionId);
    assert.equal(retryFail, false);
    assert.equal(runner.hasQueueItem('c-steer-unit', sysFallback.submissionId), true);

    steerShouldSucceed = true;
    const retryOk = await runner.steerQueueItem('c-steer-unit', sysFallback.submissionId);
    assert.equal(retryOk, true);
    assert.equal(runner.hasQueueItem('c-steer-unit', sysFallback.submissionId), false);
    assert.ok(entries.some((e) => e.kind === 'app.chat' && e.data.text === 'steer-fallback'));

    // 4) 再塞一条回退项，让它作为下一轮正常执行
    steerShouldSucceed = false;
    const nextTurnItem = await runner.deliverSystemInput({
      conversation,
      conversationId: 'c-steer-unit',
      bot: bot as never,
      modelPrompt: 'queued-next',
      displayText: 'queued-next',
      mode: 'steer',
      origin: 'user',
      deferredEntry: { kind: 'app.chat', data: { text: 'queued-next' } },
    });
    assert.equal(nextTurnItem.delivery, 'queued');
    releaseTurn();
    await new Promise<void>((resolve) => {
      const check = () => {
        if (!runner.hasActiveRun('c-steer-unit')) resolve();
        else setTimeout(check, 20);
      };
      check();
    });
    assert.deepEqual(prompts, ['first', 'queued-next']);
  } finally {
    releaseTurn();
    runner.dispose();
  }
});

test('主对话：平台安全规则拒绝 ACP 工具调用时在对话里写提示（是平台规则，不是用户拒绝）', async () => {
  const { conversation, entries } = fakeConversation();
  const secretsFile = path.join(data, 'secrets', 'slack.token');
  fs.mkdirSync(path.dirname(secretsFile), { recursive: true });
  const audits: Array<Record<string, unknown>> = [];
  const services = {
    db: {
      audit: (entry: Record<string, unknown>) => audits.push(entry),
      getApproval: () => undefined,
    },
    evaluateCall: async () => ({ decision: 'allow', capability: 'shell', reason: 'open' }),
    requestApproval: async () => false,
  };
  const permissionResults: unknown[] = [];
  let permissionCalls = 0;
  const runner = makeRunner(
    async (options) => {
      const handler = (options as unknown as {
        onPermissionRequest?: (params: unknown) => Promise<unknown>;
      }).onPermissionRequest;
      assert.ok(handler, 'executeOneTurn 应注册 ACP 权限处理器');
      const params = {
        sessionId: 's1',
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
        toolCall: { toolCallId: 'tc-1', kind: 'execute', rawInput: { command: `cat ${secretsFile}` } },
      };
      permissionCalls += 1;
      permissionResults.push(await handler(params));
      // 同一轮再被拒一次：提示只写一条。
      permissionCalls += 1;
      permissionResults.push(await handler({ ...params, toolCall: { ...params.toolCall, toolCallId: 'tc-2' } }));
      return { text: 'blocked by policy', sessionId: 's1', stopReason: 'end_turn' };
    },
    { id: 'bot-a', name: 'A', acpAgentId: 'agent-x' },
    {},
    { services: () => services },
  );
  // 不真正启动平台 MCP 桥的 HTTP 服务：本轮不消费 resolveMcpServers。
  const bridge = (runner as unknown as { bridge?: { getOrCreateSessionServers: () => Promise<unknown> } }).bridge;
  if (bridge) bridge.getOrCreateSessionServers = async () => undefined as never;
  try {
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-policy-deny'));
    assert.equal(outcome.status, 'completed');
    assert.equal(permissionCalls, 2);
    for (const res of permissionResults) {
      assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'reject' } });
    }
    const notes = entries.filter((entry) => entry.kind === 'app.note');
    assert.equal(notes.length, 1, '同一轮多次被平台规则拒绝只写一条提示');
    const text = String(notes[0]!.data.text);
    assert.match(text, /平台安全规则/);
    assert.match(text, /不是用户拒绝/);
    assert.match(text, /bash/);
    assert.equal(
      audits.some((entry) => entry.decision === 'deny' && entry.capability === 'shell.dangerous'),
      true,
      '平台规则拒绝要留审计',
    );
  } finally {
    runner.dispose();
  }
});

test('工具被平台规则拦截后智能体自行中止：记失败并带原因；用户在审批卡点拒绝后中止仍算取消', async () => {
  const run = async (conversationId: string, verdict: Record<string, unknown>, approvalStatus?: string) => {
    const { conversation, entries } = fakeConversation();
    const services = {
      db: { audit: () => {}, getApproval: () => ({ id: 'ap-1', status: approvalStatus }) },
      evaluateCall: async () => verdict,
      requestApproval: async () => false,
      deferApproval: async () => ({ status: 'pending', approval: { id: 'ap-1' } }),
    };
    const runner = makeRunner(
      async (options) => {
        const handler = (options as unknown as { onPermissionRequest: (params: unknown) => Promise<unknown> }).onPermissionRequest;
        const res = await handler({
          sessionId: 's1',
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
          ],
          toolCall: { toolCallId: 'tc-1', kind: 'execute', rawInput: { command: 'echo hi' } },
        });
        assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'reject' } });
        return { text: '', sessionId: 's1', stopReason: 'cancelled', usage: { used: 326, size: 2048 } };
      },
      { id: 'bot-a', name: 'A', acpAgentId: 'agent-x' },
      {},
      { services: () => services },
    );
    const bridge = (runner as unknown as { bridge?: { getOrCreateSessionServers: () => Promise<unknown> } }).bridge;
    if (bridge) bridge.getOrCreateSessionServers = async () => undefined as never;
    try {
      return { outcome: await runner.runWorkerTurn(workerInput(conversation, conversationId)), entries };
    } finally {
      runner.dispose();
    }
  };

  const denied = await run('c-deny-then-cancel', { decision: 'deny', capability: 'shell', reason: '测试规则不允许。' });
  assert.equal(denied.outcome.status, 'failed');
  assert.match(denied.outcome.error ?? '', /平台安全规则拦截了工具调用（bash）：测试规则不允许。智能体随后中止了本轮，不是用户取消/);
  assert.equal(denied.entries[denied.entries.length - 1]?.data.contextTokens, 326);
  assert.equal(denied.entries[denied.entries.length - 1]?.data.contextWindow, 2048);

  const refused = await run('c-user-deny-then-cancel', { decision: 'ask', capability: 'shell', reason: '要问' }, 'denied');
  assert.equal(refused.outcome.status, 'cancelled');
  assert.equal(refused.entries[refused.entries.length - 1]?.data.contextTokens, 326);
  assert.equal(refused.entries[refused.entries.length - 1]?.data.contextWindow, 2048);
});
