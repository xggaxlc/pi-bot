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
  const runner = makeRunner(async (options) => {
    seen.push({ agentId: options.agentId, model: options.model, thinkingLevel: options.thinkingLevel });
    return { text: 'ok', sessionId: 's', stopReason: 'end_turn' };
  }, ownerBot);

  // 不同 agent 的成员：用成员行的 acpAgentId，且不带 owner 的模型/思考档。
  const member = await runner.runWorkerTurn(
    workerInput(fakeConversation().conversation, 'c-acp-member', { bot: memberBotCopy, sessionKind: 'swarm' }),
  );
  assert.equal(member.status, 'completed');
  assert.deepEqual(seen[0], { agentId: 'agent-member', model: undefined, thinkingLevel: undefined });

  // 同 agent 的 Swarm 成员会话同样不继承（模型由外部智能体自己决定）。
  const sameAgent = await runner.runWorkerTurn(
    workerInput(fakeConversation().conversation, 'c-acp-member-same', { bot: ownerBot, sessionKind: 'swarm' }),
  );
  assert.equal(sameAgent.status, 'completed');
  assert.deepEqual(seen[1], { agentId: 'agent-owner', model: undefined, thinkingLevel: undefined });

  // DM 会话（同一 owner Bot 自己说话）保持现行为：仍用 owner 的 acpModel/acpThinkingLevel。
  const dm = await runner.runWorkerTurn(
    workerInput(fakeConversation().conversation, 'c-acp-dm', { bot: ownerBot, sessionKind: 'dm' }),
  );
  assert.equal(dm.status, 'completed');
  assert.deepEqual(seen[2], { agentId: 'agent-owner', model: 'owner-model', thinkingLevel: 'high' });
  runner.dispose();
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
