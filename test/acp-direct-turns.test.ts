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
) {
  const manager = { runPrompt } as never;
  const store = {
    getBot: (id: string) => (bot && id === bot.id ? bot : undefined),
    resolveCwd: () => workspace,
    listBots: () => (bot ? [bot] : []), readSoul: () => "", readMemory: () => "",
  } as never;
  const harness = (() => ({ snapshot: async () => threadDoc, commit: async () => undefined })) as never;
  return new AcpDirectChatRunner({ harness, store, manager, onLiveUpdate: () => {} });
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

test('runWorkerTurn: Swarm ACP 成员不继承 owner Bot 的 acpModel/acpThinkingLevel', async () => {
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

  // 同 agent 的 Swarm 成员会话同样不继承（模型由外部智能体自己决定）。
  const sameAgent = await swarmRunner.runWorkerTurn(
    workerInput(fakeConversation().conversation, 'c-acp-member-same', { bot: ownerBot, sessionKind: 'swarm' }),
  );
  assert.equal(sameAgent.status, 'completed');
  assert.deepEqual(seen[1], { agentId: 'agent-owner', model: undefined, thinkingLevel: undefined });

  // DM 会话（同一 owner Bot 自己说话）保持现行为：仍用 owner 的 acpModel/acpThinkingLevel。
  const dm = await dmRunner.runWorkerTurn(
    workerInput(fakeConversation().conversation, 'c-acp-dm', { bot: ownerBot, sessionKind: 'dm' }),
  );
  assert.equal(dm.status, 'completed');
  assert.deepEqual(seen[2], { agentId: 'agent-owner', model: 'owner-model', thinkingLevel: 'high' });

  // 入队缓存是 dm、线程已经是 sw: → 仍按 swarm 处理，不继承 owner 的模型/思考档。
  const staleCache = await swarmRunner.runWorkerTurn(
    workerInput(fakeConversation().conversation, 'c-acp-stale-cache', { bot: ownerBot, sessionKind: 'dm' }),
  );
  assert.equal(staleCache.status, 'completed');
  assert.deepEqual(seen[3], { agentId: 'agent-owner', model: undefined, thinkingLevel: undefined });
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
    new Promise<{ status: string }>((r) => setTimeout(() => r({ status: '__hung__' }), 1000)),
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
  await abortAcpIfActive.call({ acpDirect: runner } as never, cid, { clearQueue: true });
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
  const timeoutMs = 200;
  const runner = makeRunner(async (options) => {
    seenMaxWallClockSec = options.maxWallClockSec;
    seenIdleTimeoutMs = options.idleTimeoutMs;
    // 每 60ms 一条流事件，共 8 条（~480ms）；空闲窗口 200ms：不续期的话 ~200ms 就超时了。
    for (let i = 0; i < 8; i += 1) {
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
  assert.equal(updates, 8);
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
  assert.ok(elapsed >= 800 && elapsed < 2500, `应在 ~1000ms 墙钟超时（实际 ${elapsed}ms）`);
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
  const timeoutMs = 250;
  const runner = makeRunner(
    (options) =>
      new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => {
          sawAbort = true;
          reject(new AcpClientError('cancelled', 'cancelled'));
        });
        // 70ms 时来一条活动，之后保持静默。
        setTimeout(() => {
          eventAt = Date.now() - started;
          options.onUpdate?.({ type: 'thinking', text: 'still here' });
        }, 70);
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
  assert.ok(total < 2000, `不应被拖得太久（总耗时 ${total}ms）`);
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
    workerInput(conversation, cid, { modelPrompt: 'hung', timeoutMs: 200, idleTimeout: true }),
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
