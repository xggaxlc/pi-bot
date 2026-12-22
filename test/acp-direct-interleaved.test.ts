import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { LiveStateView } from '../src/contracts/thread.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-interleaved-data-'));
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-interleaved-ws-'));
process.env.PI_BOT_DATA = data;

const { AcpDirectChatRunner } = await import('../src/runtime/acp/direct-chat/runner.js');
const { AcpClientError } = await import('../src/runtime/acp-manager.js');
const { formatThreadEntry, lastAcpReplyUsage } = await import('../src/runtime/live-view-entries.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
});

type Entry = { kind: string; data: Record<string, unknown> };

function fakeConversation(delayFor?: (entry: Entry, index: number) => number) {
  const entries: Entry[] = [];
  let submitSeq = 0;
  return {
    entries,
    conversation: {
      submit: async (op: { entry?: Entry }) => {
        const entry = op.entry;
        if (entry) {
          const idx = submitSeq;
          submitSeq += 1;
          const ms = delayFor ? delayFor(entry, idx) : 0;
          if (ms > 0) await new Promise((r) => setTimeout(r, ms));
          entries.push(entry);
        }
        return {};
      },
    } as never,
  };
}

function makeRunner(
  runPrompt: (options: {
    signal?: AbortSignal;
    prompt: string;
    sessionId?: string;
    onUpdate?: (ev: unknown) => void;
  }) => Promise<unknown>,
  options: {
    onLiveUpdate?: (conversationId: string, botId: string, live: LiveStateView) => void;
    storedSessionId?: string;
    bot?: Record<string, unknown>;
  } = {},
) {
  const bot = options.bot ?? { id: 'bot-a', name: 'A', acpAgentId: 'agent-x', acpModel: 'model-1' };
  const threadDoc: Record<string, unknown> = options.storedSessionId
    ? { acpSessionId: options.storedSessionId }
    : {};
  const manager = { runPrompt } as never;
  const store = {
    getBot: (id: string) => (id === bot.id ? bot : undefined),
    resolveCwd: () => workspace,
    listBots: () => [bot],
    readSoul: () => '',
    readMemory: () => '',
  } as never;
  const harness = (() => ({
    snapshot: async () => threadDoc,
    commit: async (fn: (tx: { doc: () => Promise<Record<string, unknown>> }) => Promise<void>) => {
      await fn({ doc: async () => threadDoc });
    },
  })) as never;
  return new AcpDirectChatRunner({
    harness,
    store,
    manager,
    onLiveUpdate: options.onLiveUpdate ?? (() => {}),
  });
}

function workerInput(conversation: never, conversationId: string, extra: Record<string, unknown> = {}) {
  return {
    conversation,
    conversationId,
    bot: { id: 'bot-a', name: 'A', acpAgentId: 'agent-x', acpModel: 'model-1' },
    modelPrompt: 'do it',
    displayText: 'do it',
    fromBotId: 'bot-b',
    sessionKind: 'task',
    timeoutMs: 10_000,
    ...extra,
  } as never;
}

function asRecords(entries: Entry[]) {
  return entries.map((e, idx) => ({
    id: idx + 1,
    conversationId: 1,
    kind: e.kind,
    data: e.data,
    model: [],
  })) as never;
}

const liveEntryDeps = {
  attachmentsFor: () => undefined,
  markAttachmentHidden: () => {},
  decisionOf: () => undefined,
  dispatchToolName: 'assign_task',
};

test('interleaved turn: 文本段与工具按序串行落盘，末条携带元数据，live view 同步归零并移除已落工具，返回值拼接全文', async () => {
  const { conversation, entries } = fakeConversation((entry) => {
    // 故意让第一段 app.acp-reply 写入更慢，验证串行队列严格保序
    if (entry.kind === 'app.acp-reply' && entry.data.text === '先看看') return 40;
    return 0;
  });
  const liveSnapshots: LiveStateView[] = [];
  let runner!: InstanceType<typeof AcpDirectChatRunner>;
  const liveChecks: Array<{ stage: string; live: LiveStateView | undefined }> = [];

  runner = makeRunner(
    async (options) => {
      options.onUpdate?.({ type: 'text', text: '先' });
      options.onUpdate?.({ type: 'text', text: '看看' });
      liveChecks.push({ stage: 'after-text-1', live: runner.getLiveState('c-interleave') });

      options.onUpdate?.({
        type: 'tool_call',
        callId: 'A',
        title: 'Read file',
        name: 'read',
        kind: 'read',
        status: 'in_progress',
        rawInput: { path: 'src/a.ts' },
      });
      liveChecks.push({ stage: 'after-tool-start', live: runner.getLiveState('c-interleave') });

      options.onUpdate?.({
        type: 'tool_call_update',
        callId: 'A',
        status: 'completed',
        output: 'file contents',
      });
      liveChecks.push({ stage: 'after-tool-done', live: runner.getLiveState('c-interleave') });

      options.onUpdate?.({ type: 'text', text: '改' });
      options.onUpdate?.({ type: 'text', text: '完了' });
      liveChecks.push({ stage: 'after-text-2', live: runner.getLiveState('c-interleave') });

      options.onUpdate?.({ type: 'usage', used: 1200, size: 200000 });
      return {
        text: '先看看改完了',
        sessionId: 's-interleave',
        stopReason: 'end_turn',
        usage: { used: 1200, size: 200000 },
      };
    },
    { onLiveUpdate: (_cid, _botId, live) => liveSnapshots.push(live) },
  );

  const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-interleave'));
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.text, '先看看改完了', '返回给上游的 text 必须是整轮拼接全文');

  // 落盘顺序严格为：文本段1 → 工具A → 文本段2
  assert.deepEqual(
    entries.map((e) => e.kind),
    ['app.acp-reply', 'app.acp-tool', 'app.acp-reply'],
  );

  const [first, tool, last] = entries;
  assert.equal(first!.data.text, '先看看');
  assert.equal(first!.data.agentId, 'agent-x');
  assert.equal(typeof first!.data.at, 'number');
  for (const field of ['durationMs', 'ttftMs', 'toolCallCount', 'stopReason', 'sessionId', 'model', 'contextTokens', 'contextWindow']) {
    assert.equal(field in first!.data, false, `中间段不应带 ${field}`);
  }

  assert.equal(tool!.data.callId, 'A');
  assert.equal(tool!.data.title, 'Read file');
  assert.equal(tool!.data.output, 'file contents');
  assert.equal(typeof tool!.data.durationMs, 'number');
  assert.deepEqual(tool!.data.input, { title: 'Read file', path: 'src/a.ts' });

  assert.equal(last!.data.text, '改完了');
  assert.equal(last!.data.agentId, 'agent-x');
  assert.equal(last!.data.sessionId, 's-interleave');
  assert.equal(last!.data.model, 'model-1');
  assert.equal(last!.data.stopReason, 'end_turn');
  assert.equal(typeof last!.data.durationMs, 'number');
  assert.equal(typeof last!.data.ttftMs, 'number');
  assert.equal(last!.data.toolCallCount, 1);
  assert.equal(last!.data.contextTokens, 1200);
  assert.equal(last!.data.contextWindow, 200000);

  // lastAcpReplyUsage 仍可从末条读到用量
  assert.deepEqual(lastAcpReplyUsage(asRecords(entries)), { used: 1200, size: 200000 });

  // live-view 转换：中间段无 telemetry，末条有 telemetry
  const viewEntries = (asRecords(entries) as never[]).map((rec) => formatThreadEntry(rec, liveEntryDeps));
  assert.equal(viewEntries[0]?.role, 'assistant');
  assert.equal(viewEntries[0]?.telemetry, undefined);
  assert.equal(viewEntries[1]?.role, 'tool');
  assert.equal(viewEntries[2]?.role, 'assistant');
  assert.equal(viewEntries[2]?.telemetry?.toolCallCount, 1);

  // live view 状态机校验
  const byStage = new Map(liveChecks.map((c) => [c.stage, c.live]));
  assert.equal(byStage.get('after-text-1')?.partial, '先看看');
  assert.equal(byStage.get('after-text-1')?.tools.length, 0);

  assert.equal(byStage.get('after-tool-start')?.partial, '', 'tool_call 后 partial 应归零');
  assert.equal(byStage.get('after-tool-start')?.partialThinking, '');
  assert.deepEqual(
    byStage.get('after-tool-start')?.tools.map((t) => t.callId),
    ['A'],
  );

  assert.equal(byStage.get('after-tool-done')?.tools.length, 0, '终态工具应从 live tools 移除');
  assert.equal(byStage.get('after-tool-done')?.partial, '');

  assert.equal(byStage.get('after-text-2')?.partial, '改完了', '下一段文字应从空重新累计');
  assert.equal(byStage.get('after-text-2')?.tools.length, 0);

  assert.ok(liveSnapshots.some((s) => s.tools.length === 1 && s.tools[0]?.callId === 'A'));
  runner.dispose();
});

test('连续文本/思考 chunk 中间无工具时只落 1 条 app.acp-reply', async () => {
  const { conversation, entries } = fakeConversation();
  const runner = makeRunner(async (options) => {
    options.onUpdate?.({ type: 'thinking', text: 't1' });
    options.onUpdate?.({ type: 'thinking', text: 't2' });
    options.onUpdate?.({ type: 'text', text: 'a' });
    options.onUpdate?.({ type: 'text', text: 'b' });
    options.onUpdate?.({ type: 'text', text: 'c' });
    return { text: 'abc', thinking: 't1t2', sessionId: 's', stopReason: 'end_turn' };
  });
  const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-single-seg'));
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.text, 'abc');
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.kind, 'app.acp-reply');
  assert.equal(entries[0]?.data.text, 'abc');
  assert.equal(entries[0]?.data.thinking, 't1t2');
  runner.dispose();
});

test('thinking-only 段在工具前独立落盘，且忽略已落盘工具的迟到重复 update', async () => {
  const { conversation, entries } = fakeConversation();
  let runner!: InstanceType<typeof AcpDirectChatRunner>;
  let liveAfterDup: LiveStateView | undefined;
  runner = makeRunner(async (options) => {
    options.onUpdate?.({ type: 'thinking', text: '分析一下' });
    options.onUpdate?.({
      type: 'tool_call',
      callId: 'A',
      title: 'Step A',
      status: 'in_progress',
    });
    options.onUpdate?.({
      type: 'tool_call_update',
      callId: 'A',
      status: 'completed',
      output: 'ok-a',
    });
    options.onUpdate?.({ type: 'text', text: '结论' });
    // 迟到的重复 tool_call_update 不得拆段、不得重加 live tool、不得重复写 app.acp-tool
    options.onUpdate?.({
      type: 'tool_call_update',
      callId: 'A',
      status: 'completed',
      output: 'dup-a',
    });
    liveAfterDup = runner.getLiveState('c-think-dup');
    return { text: '结论', thinking: '分析一下', sessionId: 's', stopReason: 'end_turn' };
  });
  const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-think-dup'));
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.text, '结论');
  assert.deepEqual(
    entries.map((e) => e.kind),
    ['app.acp-reply', 'app.acp-tool', 'app.acp-reply'],
  );
  assert.equal(entries[0]?.data.text, '');
  assert.equal(entries[0]?.data.thinking, '分析一下');
  assert.equal(entries[1]?.data.output, 'ok-a');
  assert.equal(entries[2]?.data.text, '结论');
  assert.equal(entries[2]?.data.thinking, undefined, '已 flush 的 thinking 不应重复写在末条');
  assert.equal(entries[2]?.data.toolCallCount, 1);
  assert.equal(liveAfterDup?.partial, '结论');
  assert.equal(liveAfterDup?.tools.length, 0);
  runner.dispose();
});

test('tool_call 直接带终态 failed 与无前置 tool_call 的终态 update，且无后续文本时不重复写正文', async () => {
  const { conversation, entries } = fakeConversation();
  const runner = makeRunner(async (options) => {
    options.onUpdate?.({ type: 'text', text: 'step1' });
    options.onUpdate?.({
      type: 'tool_call',
      callId: 'A',
      title: 'Direct fail',
      status: 'failed',
    });
    options.onUpdate?.({ type: 'text', text: 'step2' });
    options.onUpdate?.({
      type: 'tool_call_update',
      callId: 'B',
      title: 'Update only',
      status: 'completed',
      output: 'done-b',
    });
    return {
      text: 'step1step2',
      sessionId: 's-term',
      stopReason: 'end_turn',
      usage: { used: 500, size: 100000 },
    };
  });
  const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-direct-terminal'));
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.text, 'step1step2');
  assert.deepEqual(
    entries.map((e) => e.kind),
    ['app.acp-reply', 'app.acp-tool', 'app.acp-reply', 'app.acp-tool', 'app.acp-reply'],
  );
  assert.equal(entries[0]?.data.text, 'step1');
  assert.equal(entries[1]?.data.callId, 'A');
  assert.equal(entries[1]?.data.isError, true);
  assert.equal(entries[2]?.data.text, 'step2');
  assert.equal(entries[3]?.data.callId, 'B');
  assert.equal(entries[3]?.data.output, 'done-b');
  // 末条仅承载元数据：UI 不可见、不重复 step2，但 lastAcpReplyUsage 可读到用量
  assert.equal(entries[4]?.data.text, '');
  assert.equal(entries[4]?.data.toolCallCount, 2);
  assert.equal(entries[4]?.data.contextTokens, 500);
  assert.equal(entries[4]?.data.contextWindow, 100000);
  assert.equal(formatThreadEntry((asRecords(entries) as never[])[4]!, liveEntryDeps), undefined);
  assert.deepEqual(lastAcpReplyUsage(asRecords(entries)), { used: 500, size: 100000 });
  runner.dispose();
});

test('并发工具按终态完成顺序落盘', async () => {
  const { conversation, entries } = fakeConversation();
  const runner = makeRunner(async (options) => {
    options.onUpdate?.({ type: 'text', text: '并发' });
    options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'Tool A', status: 'in_progress' });
    options.onUpdate?.({ type: 'tool_call', callId: 'B', title: 'Tool B', status: 'in_progress' });
    options.onUpdate?.({ type: 'tool_call_update', callId: 'B', status: 'completed', output: 'b' });
    options.onUpdate?.({ type: 'tool_call_update', callId: 'A', status: 'completed', output: 'a' });
    options.onUpdate?.({ type: 'text', text: '完毕' });
    return { text: '并发完毕', sessionId: 's', stopReason: 'end_turn' };
  });
  const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-parallel-tools'));
  assert.equal(outcome.status, 'completed');
  assert.deepEqual(
    entries.map((e) => `${e.kind}:${String(e.data.callId ?? e.data.text)}`),
    ['app.acp-reply:并发', 'app.acp-tool:B', 'app.acp-tool:A', 'app.acp-reply:完毕'],
  );
  assert.equal(entries[3]?.data.toolCallCount, 2);
  runner.dispose();
});

test('cancel 半途：保留已 flush 段、补写未终结工具、未落 partial/thinking 写 cancelled，空余量写 app.note', async () => {
  // 6a: partial text
  {
    const { conversation, entries } = fakeConversation();
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'text', text: '已输出' });
      options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'Long step', status: 'in_progress' });
      options.onUpdate?.({ type: 'text', text: '未完成' });
      options.onUpdate?.({ type: 'usage', used: 300, size: 50000 });
      throw new AcpClientError('cancelled', 'cancelled');
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-cancel-text'));
    assert.equal(outcome.status, 'cancelled');
    assert.equal(outcome.text, '已输出未完成');
    assert.deepEqual(
      entries.map((e) => e.kind),
      ['app.acp-reply', 'app.acp-tool', 'app.acp-reply'],
    );
    assert.equal(entries[0]?.data.text, '已输出');
    assert.equal(entries[1]?.data.callId, 'A');
    assert.equal(entries[2]?.data.text, '未完成');
    assert.equal(entries[2]?.data.stopReason, 'cancelled');
    assert.equal(entries[2]?.data.contextTokens, 300);
    assert.equal(entries[2]?.data.contextWindow, 50000);
    runner.dispose();
  }

  // 6b: partial thinking only
  {
    const { conversation, entries } = fakeConversation();
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'text', text: '已输出' });
      options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'Step', status: 'in_progress' });
      options.onUpdate?.({ type: 'thinking', text: '想一半' });
      throw new AcpClientError('cancelled', 'cancelled');
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-cancel-think'));
    assert.equal(outcome.status, 'cancelled');
    assert.equal(outcome.text, '已输出');
    assert.deepEqual(
      entries.map((e) => e.kind),
      ['app.acp-reply', 'app.acp-tool', 'app.acp-reply'],
    );
    assert.equal(entries[2]?.data.text, '');
    assert.equal(entries[2]?.data.thinking, '想一半');
    assert.equal(entries[2]?.data.stopReason, 'cancelled');
    runner.dispose();
  }

  // 6c: empty remaining partial -> app.note placed after already-flushed entries
  {
    const { conversation, entries } = fakeConversation((entry) =>
      entry.kind === 'app.acp-reply' ? 25 : 0,
    );
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'text', text: '已输出' });
      options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'Step', status: 'in_progress' });
      options.onUpdate?.({ type: 'tool_call_update', callId: 'A', status: 'completed', output: 'ok' });
      throw new AcpClientError('cancelled', 'cancelled');
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-cancel-empty'));
    assert.equal(outcome.status, 'cancelled');
    assert.equal(outcome.text, '已输出');
    assert.deepEqual(
      entries.map((e) => e.kind),
      ['app.acp-reply', 'app.acp-tool', 'app.note'],
    );
    runner.dispose();
  }
});

test('error / timeout 路径保留已 flush 段与未终结工具并写 error reply', async () => {
  const { conversation, entries } = fakeConversation();
  const runner = makeRunner(async (options) => {
    options.onUpdate?.({ type: 'text', text: '先做一半' });
    options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'Inflight', status: 'in_progress' });
    throw new AcpClientError('timeout', 'manager timed out');
  });
  const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-err-timeout'));
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error ?? '', /manager timed out/);
  assert.deepEqual(
    entries.map((e) => e.kind),
    ['app.acp-reply', 'app.acp-tool', 'app.acp-reply'],
  );
  assert.equal(entries[0]?.data.text, '先做一半');
  assert.equal(entries[1]?.data.callId, 'A');
  assert.equal(entries[2]?.data.error, 'manager timed out');
  runner.dispose();
});

test('fresh-retry：flush 后 partial 与 live toolOrder 已空，仍因已产出标记禁止误重试；零产出时照常重试', async () => {
  // 已产出后报错：不重试
  {
    const { conversation } = fakeConversation();
    let calls = 0;
    const runner = makeRunner(
      async (options) => {
        calls += 1;
        options.onUpdate?.({ type: 'text', text: 'hi' });
        options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'A', status: 'in_progress' });
        options.onUpdate?.({ type: 'tool_call_update', callId: 'A', status: 'completed', output: 'ok' });
        throw new AcpClientError('runtime', 'crashed after flush');
      },
      { storedSessionId: 'stale-s1' },
    );
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-no-retry'));
    assert.equal(outcome.status, 'failed');
    assert.equal(calls, 1, '已 flush 产出后绝不能触发 fresh-retry');
    runner.dispose();
  }

  // 零产出时报错：仍应重试
  {
    const { conversation } = fakeConversation();
    const seenSessions: Array<string | undefined> = [];
    const runner = makeRunner(
      async (options) => {
        seenSessions.push(options.sessionId);
        if (seenSessions.length === 1) {
          throw new AcpClientError('runtime', 'stale session');
        }
        return { text: 'recovered', sessionId: 'fresh-s2', stopReason: 'end_turn' };
      },
      { storedSessionId: 'stale-s1' },
    );
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-do-retry'));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.text, 'recovered');
    assert.deepEqual(seenSessions, ['stale-s1', undefined]);
    runner.dispose();
  }
});

test('只有工具 / thinking+工具 / 空回复 / 空白段 的兜底行为', async () => {
  // 只有工具没有文字
  {
    const { conversation, entries } = fakeConversation();
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'A', status: 'in_progress' });
      options.onUpdate?.({ type: 'tool_call_update', callId: 'A', status: 'completed', output: 'ok' });
      return { text: '', sessionId: 's', stopReason: 'end_turn' };
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-tool-only'));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.text, '已完成外部操作。');
    assert.deepEqual(
      entries.map((e) => e.kind),
      ['app.acp-tool', 'app.acp-reply'],
    );
    assert.equal(entries[1]?.data.text, '已完成外部操作。');
    assert.equal(entries[1]?.data.toolCallCount, 1);
    runner.dispose();
  }

  // thinking + 工具，没有文字：末条补兜底短句，但不重复 thinking
  {
    const { conversation, entries } = fakeConversation();
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'thinking', text: '嗯' });
      options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'A', status: 'in_progress' });
      options.onUpdate?.({ type: 'tool_call_update', callId: 'A', status: 'completed', output: 'ok' });
      return { text: '', thinking: '嗯', sessionId: 's', stopReason: 'end_turn' };
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-think-tool-only'));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.text, '已完成外部操作。');
    assert.deepEqual(
      entries.map((e) => e.kind),
      ['app.acp-reply', 'app.acp-tool', 'app.acp-reply'],
    );
    assert.equal(entries[0]?.data.thinking, '嗯');
    assert.equal(entries[2]?.data.text, '已完成外部操作。');
    assert.equal(entries[2]?.data.thinking, undefined);
    runner.dispose();
  }

  // 完全空回复
  {
    const { conversation, entries } = fakeConversation();
    const runner = makeRunner(async () => ({ text: '', sessionId: 's', stopReason: 'end_turn' }));
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-empty'));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.text, '');
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.kind, 'app.acp-reply');
    assert.equal(entries[0]?.data.text, '');
    runner.dispose();
  }

  // 中间空白文本段不生成空 app.acp-reply
  {
    const { conversation, entries } = fakeConversation();
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'text', text: '先看看' });
      options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'A', status: 'in_progress' });
      options.onUpdate?.({ type: 'text', text: '\n  ' });
      options.onUpdate?.({ type: 'tool_call', callId: 'B', title: 'B', status: 'in_progress' });
      options.onUpdate?.({ type: 'text', text: '完成' });
      return { text: '先看看\n  完成', sessionId: 's', stopReason: 'end_turn' };
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-ws-seg'));
    assert.equal(outcome.status, 'completed');
    assert.deepEqual(
      entries.map((e) => e.kind),
      ['app.acp-reply', 'app.acp-tool', 'app.acp-tool', 'app.acp-reply'],
    );
    assert.equal(entries[0]?.data.text, '先看看');
    assert.equal(entries[3]?.data.text, '完成');
    runner.dispose();
  }
});

test('routineCompletion summary：与已 flush 末段相同时不重复写入，不同时作为末条文本落盘', async () => {
  // 相同摘要：不重复
  {
    const { conversation, entries } = fakeConversation();
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'text', text: '巡检完成' });
      options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'complete', status: 'in_progress' });
      const active = (runner as unknown as { runs: Map<string, { routineCompletion?: unknown }> }).runs.get('c-routine-dup');
      if (active) active.routineCompletion = { status: 'ok', summary: '巡检完成' };
      options.onUpdate?.({ type: 'tool_call_update', callId: 'A', status: 'completed', output: 'ok' });
      return { text: '巡检完成', sessionId: 's', stopReason: 'end_turn' };
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-routine-dup'));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.text, '巡检完成');
    assert.deepEqual(
      entries.map((e) => e.kind),
      ['app.acp-reply', 'app.acp-tool', 'app.acp-reply'],
    );
    assert.equal(entries[0]?.data.text, '巡检完成');
    assert.equal(entries[2]?.data.text, '');
    runner.dispose();
  }

  // 不同摘要：补写到末条
  {
    const { conversation, entries } = fakeConversation();
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'text', text: '先检查' });
      options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'complete', status: 'in_progress' });
      const active = (runner as unknown as { runs: Map<string, { routineCompletion?: unknown }> }).runs.get('c-routine-new');
      if (active) active.routineCompletion = { status: 'ok', summary: '新摘要' };
      options.onUpdate?.({ type: 'tool_call_update', callId: 'A', status: 'completed', output: 'ok' });
      return { text: '先检查', sessionId: 's', stopReason: 'end_turn' };
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-routine-new'));
    assert.equal(outcome.status, 'completed');
    assert.equal(entries[2]?.data.text, '新摘要');
    runner.dispose();
  }
});
