import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory';
import type { LiveStateView } from '../src/contracts/thread.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-interleaved-data-'));
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-interleaved-ws-'));
process.env.PI_BOT_DATA = data;

const { AppThread } = await import('../src/domain/docs.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { AcpDirectChatRunner } = await import('../src/runtime/acp/direct-chat/runner.js');
const { AcpClientError } = await import('../src/runtime/acp-manager.js');
const { countsAsUnread, createAttachmentTombstoneCache, formatThreadEntry, lastAcpReplyUsage } = await import('../src/runtime/live-view/entries.js');
const { createToolCallArgsCache } = await import('../src/runtime/live-view/entry-helpers.js');
const { createProjection } = await import('../src/runtime/live-view/projection.js');
const { createIndexQueue } = await import('../src/runtime/live-view/index-queue.js');
const { projectClientThreadEntry } = await import('../src/runtime/client-entry.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
});

type Entry = { kind: string; data: Record<string, unknown> };

function fakeConversation(
  delayFor?: (entry: Entry, index: number) => number,
  failFor?: (entry: Entry, index: number) => Error | undefined,
) {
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
          const err = failFor ? failFor(entry, idx) : undefined;
          if (err) throw err;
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
    threadTaskId?: string;
    bot?: Record<string, unknown>;
  } = {},
) {
  const bot = options.bot ?? { id: 'bot-a', name: 'A', acpAgentId: 'agent-x', acpModel: 'model-1' };
  const threadDoc: Record<string, unknown> = options.storedSessionId
    ? { acpSessionId: options.storedSessionId }
    : {};
  if (options.threadTaskId) threadDoc.taskId = options.threadTaskId;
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
  assert.equal(viewEntries[1]?.failed, undefined);
  assert.equal(viewEntries[1]?.durationMs, tool!.data.durationMs);
  assert.equal('isError' in (viewEntries[1] as object), false);
  assert.equal(viewEntries[1]?.telemetry, undefined);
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
    // 协议前提（P2-4）：completed/failed 即输出终态，迟到重复 tool_call_update 不得拆段、重加 live tool 或覆盖已落盘输出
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
  // 末条仅承载元数据：保留 telemetry 供 index-queue 落库与前端纯 footer 展示，不重复正文、不计未读
  assert.equal(entries[4]?.data.text, '');
  assert.equal(entries[4]?.data.toolCallCount, 2);
  assert.equal(entries[4]?.data.contextTokens, 500);
  assert.equal(entries[4]?.data.contextWindow, 100000);
  const metaRecord = (asRecords(entries) as never[])[4]!;
  const metaView = formatThreadEntry(metaRecord, liveEntryDeps);
  assert.ok(metaView);
  assert.equal(metaView.role, 'assistant');
  assert.equal(metaView.text, '');
  assert.equal(metaView.replyable, undefined);
  assert.equal(metaView.telemetry?.toolCallCount, 2);
  assert.equal(typeof metaView.telemetry?.durationMs, 'number');
  assert.equal(typeof metaView.telemetry?.ttftMs, 'number');
  assert.equal(countsAsUnread(metaView), false);

  // index-queue 仍会记录 telemetry，且因正文为空不入检索索引
  const recordedTelemetry: Array<Record<string, unknown>> = [];
  const queue = createIndexQueue(
    { recordEntryTelemetry: (row: Record<string, unknown>) => recordedTelemetry.push(row) } as never,
    { toThreadEntry: (rec: never) => formatThreadEntry(rec, liveEntryDeps) } as never,
  );
  assert.equal(queue.indexEntry('c-direct-terminal', metaRecord), 'skipped');
  assert.equal(recordedTelemetry.length, 1);
  assert.equal(recordedTelemetry[0]?.toolCallCount, 2);
  assert.equal(typeof recordedTelemetry[0]?.durationMs, 'number');

  // 无 telemetry 的空 app.acp-reply 仍会被 formatThreadEntry 丢弃
  assert.equal(
    formatThreadEntry(
      { id: 99, conversationId: 1, kind: 'app.acp-reply', data: { text: '' }, model: [] } as never,
      liveEntryDeps,
    ),
    undefined,
  );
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
    assert.equal(entries[1]?.data.isError, true, '取消时仍处于 running 的工具必须落盘为失败');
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
    assert.equal(entries[1]?.data.isError, true, '取消（仅 partial thinking）时未终结工具必须落盘为失败');
    assert.equal(entries[2]?.data.text, '');
    assert.equal(entries[2]?.data.thinking, '想一半');
    assert.equal(entries[2]?.data.stopReason, 'cancelled');
    runner.dispose();
  }

  // 6c: 无尾部 partial 但已有 flush 输出与 usage -> 补写带 cancelled 与 usage 的元数据尾条，避免上下文环命中上一轮旧值
  {
    const { conversation, entries } = fakeConversation((entry) =>
      entry.kind === 'app.acp-reply' ? 25 : 0,
    );
    // 预置上一轮的用量记录
    entries.push({
      kind: 'app.acp-reply',
      data: { text: '上一轮', contextTokens: 100, contextWindow: 10000, at: 1 },
    });
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'text', text: '已输出' });
      options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'Step', status: 'in_progress' });
      options.onUpdate?.({ type: 'tool_call_update', callId: 'A', status: 'completed', output: 'ok' });
      options.onUpdate?.({ type: 'usage', used: 420, size: 50000 });
      throw new AcpClientError('cancelled', 'cancelled');
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-cancel-empty'));
    assert.equal(outcome.status, 'cancelled');
    assert.equal(outcome.text, '已输出');
    assert.deepEqual(
      entries.map((e) => e.kind),
      ['app.acp-reply', 'app.acp-reply', 'app.acp-tool', 'app.acp-reply'],
    );
    const tail = entries[3]!;
    assert.equal(tail.data.text, '');
    assert.equal(tail.data.stopReason, 'cancelled');
    assert.equal(tail.data.contextTokens, 420);
    assert.equal(tail.data.contextWindow, 50000);
    assert.deepEqual(lastAcpReplyUsage(asRecords(entries)), { used: 420, size: 50000 });
    runner.dispose();
  }

  // 6d: 无文字/工具但已有 usage -> 仍补写 cancelled 元数据尾条
  {
    const { conversation, entries } = fakeConversation();
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'usage', used: 222, size: 40000 });
      throw new AcpClientError('cancelled', 'cancelled');
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-cancel-usage-only'));
    assert.equal(outcome.status, 'cancelled');
    assert.equal(outcome.text, '');
    assert.deepEqual(entries.map((e) => e.kind), ['app.acp-reply']);
    assert.equal(entries[0]?.data.text, '');
    assert.equal(entries[0]?.data.stopReason, 'cancelled');
    assert.equal(entries[0]?.data.contextTokens, 222);
    assert.equal(entries[0]?.data.contextWindow, 40000);
    runner.dispose();
  }

  // 6e: 完全没有产出也没有 usage -> 仍只写 app.note
  {
    const { conversation, entries } = fakeConversation();
    const runner = makeRunner(async () => {
      throw new AcpClientError('cancelled', 'cancelled');
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-cancel-zero'));
    assert.equal(outcome.status, 'cancelled');
    assert.equal(outcome.text, '');
    assert.deepEqual(entries.map((e) => e.kind), ['app.note']);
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
  assert.equal(entries[1]?.data.isError, true, '报错/超时时仍处于 running 的工具必须落盘为失败');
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

test('beforeToolEvent 仅在新 callId、无前置 tool_call 的 update 或终态边界 flush，in-progress 更新不切碎正文', async () => {
  const { conversation, entries } = fakeConversation();
  const runner = makeRunner(async (options) => {
    options.onUpdate?.({ type: 'text', text: '准备执行' });
    options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'Run A', status: 'in_progress' });
    options.onUpdate?.({ type: 'text', text: '第一句' });
    // 同 callId 的 in_progress 更新 / 重复 tool_call 不得切碎正文
    options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'Run A updated', status: 'in_progress' });
    options.onUpdate?.({ type: 'tool_call_update', callId: 'A', status: 'in_progress', output: 'chunk-1' });
    options.onUpdate?.({ type: 'text', text: '第二句' });
    options.onUpdate?.({ type: 'tool_call_update', callId: 'A', status: 'in_progress', output: 'chunk-2' });
    options.onUpdate?.({ type: 'text', text: '第三句' });
    // 进入终态前必须先 flush 累积的正文段
    options.onUpdate?.({ type: 'tool_call_update', callId: 'A', status: 'completed', output: 'done-a' });
    // 无前置 tool_call 的 update（新 callId）是实质性边界，也应先 flush
    options.onUpdate?.({ type: 'text', text: '收尾前' });
    options.onUpdate?.({ type: 'tool_call_update', callId: 'B', title: 'Late B', status: 'in_progress' });
    options.onUpdate?.({ type: 'text', text: '完毕' });
    return { text: '', sessionId: 's-boundary', stopReason: 'end_turn' };
  });
  const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-boundary'));
  assert.equal(outcome.status, 'completed');
  // P2-9: result.text 为空时应兜底返回已累积的全文
  assert.equal(outcome.text, '准备执行第一句第二句第三句收尾前完毕');
  assert.deepEqual(
    entries.map((e) => `${e.kind}:${String(e.data.callId ?? e.data.text)}`),
    [
      'app.acp-reply:准备执行',
      'app.acp-reply:第一句第二句第三句',
      'app.acp-tool:A',
      'app.acp-reply:收尾前',
      'app.acp-tool:B',
      'app.acp-reply:完毕',
    ],
  );
  runner.dispose();
});

test('中间段写入失败不静默吞掉：success/cancelled 均暴露写失败，error 路径保留写失败信息', async () => {
  // 1) 中间段 app.acp-reply 写入失败，runPrompt 正常返回 -> 走 error 路径并返回 failed
  {
    const { conversation, entries } = fakeConversation(undefined, (entry) =>
      entry.kind === 'app.acp-reply' && entry.data.text === '段1' ? new Error('db write boom') : undefined,
    );
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'text', text: '段1' });
      options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'Step A', status: 'in_progress' });
      options.onUpdate?.({ type: 'tool_call_update', callId: 'A', status: 'completed', output: 'ok' });
      options.onUpdate?.({ type: 'text', text: '段2' });
      return { text: '段1段2', sessionId: 's-fail-mid', stopReason: 'end_turn' };
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-write-fail-mid'));
    assert.equal(outcome.status, 'failed');
    assert.match(outcome.error ?? '', /db write boom/);
    const last = entries[entries.length - 1];
    assert.equal(last?.kind, 'app.acp-reply');
    assert.match(String(last?.data.error ?? ''), /db write boom/);
    runner.dispose();
  }

  // 2) flushRemainingTools 写入失败，runPrompt 正常返回 -> 仍暴露写失败并返回 failed
  {
    const { conversation, entries } = fakeConversation(undefined, (entry) =>
      entry.kind === 'app.acp-tool' && entry.data.callId === 'A' ? new Error('tool write boom') : undefined,
    );
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'Inflight', status: 'in_progress' });
      return { text: '完成', sessionId: 's-fail-tool', stopReason: 'end_turn' };
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-write-fail-tool'));
    assert.equal(outcome.status, 'failed');
    assert.match(outcome.error ?? '', /tool write boom/);
    assert.equal(entries[entries.length - 1]?.kind, 'app.acp-reply');
    assert.match(String(entries[entries.length - 1]?.data.error ?? ''), /tool write boom/);
    runner.dispose();
  }

  // 3) cancel 期间已有中间段写失败 -> 抛出写失败（返回 failed），且仍尝试落盘 cancelled 元数据尾条
  {
    const { conversation, entries } = fakeConversation(undefined, (entry) =>
      entry.kind === 'app.acp-reply' && entry.data.text === '半段' ? new Error('cancel write boom') : undefined,
    );
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'text', text: '半段' });
      options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'A', status: 'in_progress' });
      options.onUpdate?.({ type: 'usage', used: 333, size: 50000 });
      throw new AcpClientError('cancelled', 'cancelled');
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-write-fail-cancel'));
    assert.equal(outcome.status, 'failed');
    assert.match(outcome.error ?? '', /cancel write boom/);
    assert.ok(entries.some((e) => e.kind === 'app.acp-reply' && e.data.stopReason === 'cancelled' && e.data.contextTokens === 333));
    runner.dispose();
  }

  // 4) runPrompt 自身失败且此前中间段写也失败 -> error 文案同时包含两条错误
  {
    const { conversation, entries } = fakeConversation(undefined, (entry) =>
      entry.kind === 'app.acp-reply' && entry.data.text === '前置' ? new Error('disk full') : undefined,
    );
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'text', text: '前置' });
      options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'A', status: 'in_progress' });
      throw new AcpClientError('runtime', 'agent died');
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-write-fail-both'));
    assert.equal(outcome.status, 'failed');
    assert.match(outcome.error ?? '', /agent died/);
    assert.match(outcome.error ?? '', /disk full/);
    assert.match(String(entries[entries.length - 1]?.data.error ?? ''), /disk full/);
    runner.dispose();
  }
});

test('智能体自行 stopReason:cancelled（平台没收到停止请求）：任务会话记失败并保留已有正文，定时任务仍按取消', async () => {
  const selfCancel = async (options: { onUpdate?: (ev: unknown) => void }) => {
    options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'Step', status: 'in_progress' });
    options.onUpdate?.({ type: 'text', text: '做到一半' });
    return { sessionId: 'sess-self-cancel', text: '做到一半', stopReason: 'cancelled', toolCalls: ['Step'] };
  };
  {
    const { conversation, entries } = fakeConversation();
    const runner = makeRunner(selfCancel, { threadTaskId: 'tself1' });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-self-cancel-task'));
    assert.equal(outcome.status, 'failed');
    assert.match(outcome.error ?? '', /智能体自行中止.*不是用户取消/);
    assert.ok(entries.some((e) => e.kind === 'app.acp-reply' && e.data.text === '做到一半'), '已有正文不能丢');
    assert.ok(entries.some((e) => e.kind === 'app.acp-tool' && e.data.isError === true));
    const tail = entries[entries.length - 1]!;
    assert.match(String(tail.data.error), /不是用户取消/);
    assert.equal(entries.some((e) => e.data.stopReason === 'cancelled'), false);
    runner.dispose();
  }
  {
    const { conversation } = fakeConversation();
    const runner = makeRunner(selfCancel, { threadTaskId: 'sched:self1' });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-self-cancel-routine'));
    assert.equal(outcome.status, 'cancelled');
    runner.dispose();
  }
});

test('issue #1203: 两轮会话第二轮自行中止/失败后，经真实 Harness 落库与全新 createProjection().liveFrom() 重读仍保留 326/2048', async () => {
  const bot = { id: 'bot-a', name: 'A', acpAgentId: 'agent-x', acpModel: 'model-1' };
  const store = {
    getBot: (id: string) => (id === bot.id ? bot : undefined),
    resolveCwd: () => workspace,
    listBots: () => [bot],
    readSoul: () => '',
    readMemory: () => '',
  } as never;

  const harness = await Harness.open(
    new MemoryStorage(),
    { models: () => ({}) as never, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );

  const openSession = async (taskId: string) => {
    const conv = await harness.createConversation({ ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
    const conversationId = String(conv.id);
    const cid = conversationIdOf(conversationId);
    await harness.commit(async (tx) => {
      const doc = await tx.doc(AppThread, cid);
      doc.botId = bot.id;
      doc.taskId = taskId;
      doc.kind = taskId ? 'task' : 'dm';
    }, BACKGROUND_CONTEXT);
    return { conv, conversationId };
  };

  const reloadLive = async (conv: Awaited<ReturnType<typeof harness.createConversation>>) => {
    const watch = await conv.watch(BACKGROUND_CONTEXT);
    try {
      const threadDoc = await harness.snapshot(AppThread, conversationIdOf(String(conv.id)), BACKGROUND_CONTEXT);
      const projection = createProjection(
        {
          store,
          models: { contextWindow: () => undefined, defaultModelRef: () => 'none/none' },
          threads: { botIdOf: () => undefined },
          memoryDb: { indexChunk: () => {}, indexChunksBatch: () => {} },
        } as never,
        createAttachmentTombstoneCache(),
        createToolCallArgsCache(),
      );
      return {
        entries: watch.value.entries.map((e) => ({ kind: e.kind, data: (e.data ?? {}) as Record<string, unknown> })),
        live: projection.liveFrom({
          ...watch.value,
          docs: { ...watch.value.docs, ...(threadDoc ? { 'app.thread': threadDoc } : {}) },
        }),
      };
    } finally {
      await watch.stop();
    }
  };

  const makeHarnessRunner = (
    runPrompt: (options: {
      signal?: AbortSignal;
      prompt: string;
      sessionId?: string;
      onUpdate?: (ev: unknown) => void;
    }) => Promise<unknown>,
  ) =>
    new AcpDirectChatRunner({
      harness: () => harness,
      store,
      manager: { runPrompt } as never,
      onLiveUpdate: () => {},
    });

  try {
    // 1) assignment 会话：第 1 轮 100/2048 正常结束；第 2 轮输出正文并上报 326/2048 后无原因自行中止
    {
      let turn = 0;
      const { conv, conversationId } = await openSession('tabort1');
      const runner = makeHarnessRunner(async (options) => {
        turn += 1;
        if (turn === 1) {
          options.onUpdate?.({ type: 'usage', used: 100, size: 2048 });
          options.onUpdate?.({ type: 'text', text: '第一轮完成' });
          return { sessionId: 'sess-1203-a', text: '第一轮完成', stopReason: 'end_turn', usage: { used: 100, size: 2048 } };
        }
        options.onUpdate?.({ type: 'text', text: '第二轮做到一半' });
        options.onUpdate?.({ type: 'usage', used: 326, size: 2048 });
        return { sessionId: 'sess-1203-a', text: '第二轮做到一半', stopReason: 'cancelled', usage: { used: 326, size: 2048 } };
      });
      try {
        const first = await runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 'tabort1' }));
        assert.equal(first.status, 'completed');
        assert.equal((await reloadLive(conv)).live.contextTokens, 100);
        assert.equal((await reloadLive(conv)).live.contextWindow, 2048);

        const second = await runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 'tabort1' }));
        assert.equal(second.status, 'failed');
        assert.match(second.error ?? '', /智能体自行中止.*不是用户取消/);

        const reloaded = await reloadLive(conv);
        assert.ok(reloaded.entries.some((e) => e.kind === 'app.acp-reply' && e.data.text === '第二轮做到一半'));
        const tail = reloaded.entries[reloaded.entries.length - 1]!;
        assert.equal(tail.kind, 'app.acp-reply');
        assert.match(String(tail.data.error), /不是用户取消/);
        assert.equal(reloaded.live.contextTokens, 326);
        assert.equal(reloaded.live.contextWindow, 2048);
        assert.equal(tail.data.contextTokens, 326);
        assert.equal(tail.data.contextWindow, 2048);
      } finally {
        runner.dispose();
      }
    }

    // 2) subagent 会话：第 2 轮仅流式上报 326/2048（result 不带 usage，走 fallbackUsage）后无原因自行中止
    {
      let turn = 0;
      const { conv, conversationId } = await openSession('saabort1');
      const runner = makeHarnessRunner(async (options) => {
        turn += 1;
        if (turn === 1) {
          options.onUpdate?.({ type: 'text', text: '分身第一轮' });
          return { sessionId: 'sess-1203-sa', text: '分身第一轮', stopReason: 'end_turn', usage: { used: 100, size: 2048 } };
        }
        options.onUpdate?.({ type: 'text', text: '分身第二轮做到一半' });
        options.onUpdate?.({ type: 'usage', used: 326, size: 2048 });
        return { sessionId: 'sess-1203-sa', text: '分身第二轮做到一半', stopReason: 'cancelled' };
      });
      try {
        const first = await runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'subagent', taskId: 'saabort1' }));
        assert.equal(first.status, 'completed');
        const second = await runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'subagent', taskId: 'saabort1' }));
        assert.equal(second.status, 'failed');
        assert.match(second.error ?? '', /智能体自行中止.*不是用户取消/);

        const reloaded = await reloadLive(conv);
        assert.equal(reloaded.live.contextTokens, 326);
        assert.equal(reloaded.live.contextWindow, 2048);
      } finally {
        runner.dispose();
      }
    }

    // 3) 对照：定时任务与 DM 无原因自行中止仍按 cancelled 结算并保留 326/2048
    for (const [taskId, sessionKind] of [['sched:self1203', 'routine'], ['', 'dm']] as const) {
      let turn = 0;
      const { conv, conversationId } = await openSession(taskId);
      const runner = makeHarnessRunner(async (options) => {
        turn += 1;
        if (turn === 1) {
          return { sessionId: `sess-1203-${sessionKind}`, text: 't1', stopReason: 'end_turn', usage: { used: 100, size: 2048 } };
        }
        options.onUpdate?.({ type: 'text', text: 't2-cancel' });
        options.onUpdate?.({ type: 'usage', used: 326, size: 2048 });
        return { sessionId: `sess-1203-${sessionKind}`, text: 't2-cancel', stopReason: 'cancelled', usage: { used: 326, size: 2048 } };
      });
      try {
        const first = await runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind, ...(taskId ? { taskId } : {}) }));
        assert.equal(first.status, 'completed');
        const second = await runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind, ...(taskId ? { taskId } : {}) }));
        assert.equal(second.status, 'cancelled');
        const reloaded = await reloadLive(conv);
        assert.equal(reloaded.live.contextTokens, 326);
        assert.equal(reloaded.live.contextWindow, 2048);
      } finally {
        runner.dispose();
      }
    }

    // 4) 对照：assignment 上用户主动停止与插话打断仍按 cancelled 结算并保留 326/2048
    {
      let turn = 0;
      const { conv, conversationId } = await openSession('tstop1203');
      const ac = new AbortController();
      const runner = makeHarnessRunner(async (options) => {
        turn += 1;
        if (turn === 1) {
          return { sessionId: 'sess-1203-stop', text: 't1', stopReason: 'end_turn', usage: { used: 100, size: 2048 } };
        }
        options.onUpdate?.({ type: 'text', text: '停止前' });
        options.onUpdate?.({ type: 'usage', used: 326, size: 2048 });
        ac.abort();
        return { sessionId: 'sess-1203-stop', text: '停止前', stopReason: 'cancelled', usage: { used: 326, size: 2048 } };
      });
      try {
        const first = await runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 'tstop1203' }));
        assert.equal(first.status, 'completed');
        const second = await runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 'tstop1203', signal: ac.signal }));
        assert.equal(second.status, 'cancelled');
        const reloaded = await reloadLive(conv);
        assert.equal(reloaded.live.contextTokens, 326);
        assert.equal(reloaded.live.contextWindow, 2048);
      } finally {
        runner.dispose();
      }
    }
    {
      let turn = 0;
      let turn2Started!: () => void;
      const turn2Ready = new Promise<void>((resolve) => {
        turn2Started = resolve;
      });
      const { conv, conversationId } = await openSession('tintr1203');
      const runner = makeHarnessRunner(async (options) => {
        turn += 1;
        if (turn === 1) {
          return { sessionId: 'sess-1203-intr', text: 't1', stopReason: 'end_turn', usage: { used: 100, size: 2048 } };
        }
        if (turn === 2) {
          options.onUpdate?.({ type: 'text', text: '插话前' });
          options.onUpdate?.({ type: 'usage', used: 326, size: 2048 });
          turn2Started();
          await new Promise<void>((resolve) => {
            if (options.signal?.aborted) resolve();
            else options.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { sessionId: 'sess-1203-intr', text: '插话前', stopReason: 'cancelled', usage: { used: 326, size: 2048 } };
        }
        return { sessionId: 'sess-1203-intr', text: '插话后完成', stopReason: 'end_turn', usage: { used: 400, size: 2048 } };
      });
      try {
        const first = await runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 'tintr1203' }));
        assert.equal(first.status, 'completed');
        const turn2Promise = runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 'tintr1203' }));
        await turn2Ready;
        await runner.deliverSystemInput({
          conversation: conv as never,
          conversationId,
          bot: bot as never,
          modelPrompt: '插话',
          displayText: '插话',
          origin: 'user',
          mode: 'interrupt',
          sessionKind: 'assignment',
        });
        const settled = await turn2Promise;
        assert.equal(settled.status, 'completed');
        assert.equal(settled.text, '插话后完成');
        const reloaded = await reloadLive(conv);
        const turn2Reply = reloaded.entries.find((e) => e.kind === 'app.acp-reply' && e.data.stopReason === 'cancelled');
        assert.ok(turn2Reply, '被插话打断的回合仍应记 stopReason:cancelled 而不是失败');
        assert.equal(turn2Reply.data.error, undefined);
        assert.equal(turn2Reply.data.contextTokens, 326);
        assert.equal(turn2Reply.data.contextWindow, 2048);
        assert.equal(reloaded.live.contextTokens, 400);
        assert.equal(reloaded.live.contextWindow, 2048);
      } finally {
        runner.dispose();
      }
    }

    // 5) 其余 finalizeError 路径：最后工具失败直接结束、runPrompt 抛错，也保留本轮已上报的 326/2048
    {
      let turn = 0;
      const { conv, conversationId } = await openSession('ttoolfail1203');
      const runner = makeHarnessRunner(async (options) => {
        turn += 1;
        if (turn === 1) {
          return { sessionId: 'sess-1203-tf', text: 't1', stopReason: 'end_turn', usage: { used: 100, size: 2048 } };
        }
        options.onUpdate?.({ type: 'tool_call', callId: 'F', title: 'Run', status: 'in_progress' });
        options.onUpdate?.({ type: 'tool_call_update', callId: 'F', status: 'failed', output: 'boom' });
        return { sessionId: 'sess-1203-tf', text: '', stopReason: 'end_turn', usage: { used: 326, size: 2048 } };
      });
      try {
        assert.equal((await runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 'ttoolfail1203' }))).status, 'completed');
        assert.equal((await runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 'ttoolfail1203' }))).status, 'failed');
        const reloaded = await reloadLive(conv);
        assert.equal(reloaded.live.contextTokens, 326);
        assert.equal(reloaded.live.contextWindow, 2048);
      } finally {
        runner.dispose();
      }
    }
    {
      let turn = 0;
      const { conv, conversationId } = await openSession('tthrow1203');
      const runner = makeHarnessRunner(async (options) => {
        turn += 1;
        if (turn === 1) {
          return { sessionId: 'sess-1203-throw', text: 't1', stopReason: 'end_turn', usage: { used: 100, size: 2048 } };
        }
        options.onUpdate?.({ type: 'text', text: '报错前' });
        options.onUpdate?.({ type: 'usage', used: 326, size: 2048 });
        throw new AcpClientError('runtime', 'agent died');
      });
      try {
        assert.equal((await runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 'tthrow1203' }))).status, 'completed');
        assert.equal((await runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 'tthrow1203' }))).status, 'failed');
        const reloaded = await reloadLive(conv);
        assert.equal(reloaded.live.contextTokens, 326);
        assert.equal(reloaded.live.contextWindow, 2048);
      } finally {
        runner.dispose();
      }
    }
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test('issue #1214: 同一工单会话连续排队回合未上报用量时，失败/取消/成功尾条不沿用上一轮上下文用量且实时视图不闪空', async () => {
  const bot = { id: 'bot-a', name: 'A', acpAgentId: 'agent-x', acpModel: 'model-1' };
  const store = {
    getBot: (id: string) => (id === bot.id ? bot : undefined),
    resolveCwd: () => workspace,
    listBots: () => [bot],
    readSoul: () => '',
    readMemory: () => '',
  } as never;

  const harness = await Harness.open(
    new MemoryStorage(),
    { models: () => ({}) as never, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );

  const openSession = async (taskId: string) => {
    const conv = await harness.createConversation({ ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
    const conversationId = String(conv.id);
    const cid = conversationIdOf(conversationId);
    await harness.commit(async (tx) => {
      const doc = await tx.doc(AppThread, cid);
      doc.botId = bot.id;
      doc.taskId = taskId;
      doc.kind = 'task';
    }, BACKGROUND_CONTEXT);
    return { conv, conversationId };
  };

  const reloadLive = async (conv: Awaited<ReturnType<typeof harness.createConversation>>) => {
    const watch = await conv.watch(BACKGROUND_CONTEXT);
    try {
      const threadDoc = await harness.snapshot(AppThread, conversationIdOf(String(conv.id)), BACKGROUND_CONTEXT);
      const projection = createProjection(
        {
          store,
          models: { contextWindow: () => undefined, defaultModelRef: () => 'none/none' },
          threads: { botIdOf: () => undefined },
          memoryDb: { indexChunk: () => {}, indexChunksBatch: () => {} },
        } as never,
        createAttachmentTombstoneCache(),
        createToolCallArgsCache(),
      );
      return {
        entries: watch.value.entries.map((e) => ({ kind: e.kind, data: (e.data ?? {}) as Record<string, unknown> })),
        live: projection.liveFrom({
          ...watch.value,
          docs: { ...watch.value.docs, ...(threadDoc ? { 'app.thread': threadDoc } : {}) },
        }),
      };
    } finally {
      await watch.stop();
    }
  };

  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  const waitAbort = (signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) resolve();
      else signal?.addEventListener('abort', () => resolve(), { once: true });
    });

  const makeHarnessRunner = (
    runPrompt: (options: {
      signal?: AbortSignal;
      prompt: string;
      sessionId?: string;
      onUpdate?: (ev: unknown) => void;
    }) => Promise<unknown>,
    liveEvents: LiveStateView[],
    contextTokenUpdates: number[] = [],
  ) =>
    new AcpDirectChatRunner({
      harness: () => harness,
      store,
      manager: { runPrompt } as never,
      onLiveUpdate: (_cid, _botId, live) => {
        liveEvents.push(live);
      },
      onConversationContextTokens: (_cid, tokens) => {
        contextTokenUpdates.push(tokens);
      },
    });

  try {
    // 1) 主复现：第 1 轮流式上报 140/2048 正常完成；第 2 轮排队后未上报任何用量即抛错
    {
      let turn = 0;
      const liveEvents: LiveStateView[] = [];
      const turn1Started = deferred();
      const releaseTurn1 = deferred();
      let liveDuringTurn2: LiveStateView | undefined;
      let turn2LiveStartIdx = 0;
      const { conv, conversationId } = await openSession('t1214-err-no-usage');
      const runner = makeHarnessRunner(async (options) => {
        turn += 1;
        if (turn === 1) {
          options.onUpdate?.({ type: 'usage', used: 140, size: 2048 });
          options.onUpdate?.({ type: 'text', text: 'first ok' });
          turn1Started.resolve();
          await releaseTurn1.promise;
          return { sessionId: 'sess-1214-err', text: 'first ok', stopReason: 'end_turn' };
        }
        liveDuringTurn2 = runner.getLiveState(conversationId);
        throw new AcpClientError('runtime', 'turn 2 failed');
      }, liveEvents);
      try {
        const p1 = runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 't1214-err-no-usage', modelPrompt: 'turn 1' }));
        await turn1Started.promise;
        const p2 = runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 't1214-err-no-usage', modelPrompt: 'turn 2' }));
        assert.equal(runner.getLiveState(conversationId)?.queue?.length, 1);
        turn2LiveStartIdx = liveEvents.length;
        releaseTurn1.resolve();
        const [r1, r2] = await Promise.all([p1, p2]);
        assert.equal(r1.status, 'failed');
        assert.equal(r2.status, 'failed');
        assert.match(r2.error ?? '', /turn 2 failed/);

        assert.equal(liveDuringTurn2?.contextTokens, 140, '第 2 轮运行时实时视图仍保留缓存用量');
        assert.equal(liveDuringTurn2?.contextWindow, 2048);
        assert.ok(
          liveEvents.slice(turn2LiveStartIdx).every((lv) => lv.contextTokens === 140 && lv.contextWindow === 2048),
          '清空 run 字段后，第 2 轮开始及结束的实时推送都不应闪空',
        );

        const reloaded = await reloadLive(conv);
        const replies = reloaded.entries.filter((e) => e.kind === 'app.acp-reply');
        assert.equal(replies.length, 2);
        assert.equal(replies[0]!.data.contextTokens, 140);
        assert.equal(replies[0]!.data.contextWindow, 2048);
        assert.equal(replies[1]!.data.text, '');
        assert.equal(replies[1]!.data.error, 'turn 2 failed');
        assert.equal(replies[1]!.data.agentId, 'agent-x');
        assert.equal(typeof replies[1]!.data.at, 'number');
        assert.equal('contextTokens' in replies[1]!.data, false, '未上报用量的失败尾条不得写入上一轮 contextTokens');
        assert.equal('contextWindow' in replies[1]!.data, false, '未上报用量的失败尾条不得写入上一轮 contextWindow');
        assert.equal(reloaded.live.contextTokens, 140, '重读应跳过无用量的失败尾条回到第 1 轮 140');
        assert.equal(reloaded.live.contextWindow, 2048);
      } finally {
        runner.dispose();
      }
    }

    // 2) 对照：第 2 轮上报 351/2048 再抛错 → 仍持久化本轮 351/2048
    {
      let turn = 0;
      const liveEvents: LiveStateView[] = [];
      const turn1Started = deferred();
      const releaseTurn1 = deferred();
      const { conv, conversationId } = await openSession('t1214-err-with-usage');
      const runner = makeHarnessRunner(async (options) => {
        turn += 1;
        if (turn === 1) {
          options.onUpdate?.({ type: 'usage', used: 140, size: 2048 });
          options.onUpdate?.({ type: 'text', text: 'first ok' });
          turn1Started.resolve();
          await releaseTurn1.promise;
          return { sessionId: 'sess-1214-err-u', text: 'first ok', stopReason: 'end_turn' };
        }
        options.onUpdate?.({ type: 'usage', used: 351, size: 2048 });
        throw new AcpClientError('runtime', 'turn 2 boom');
      }, liveEvents);
      try {
        const p1 = runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 't1214-err-with-usage', modelPrompt: 'turn 1' }));
        await turn1Started.promise;
        const p2 = runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 't1214-err-with-usage', modelPrompt: 'turn 2' }));
        assert.equal(runner.getLiveState(conversationId)?.queue?.length, 1);
        releaseTurn1.resolve();
        const [, r2] = await Promise.all([p1, p2]);
        assert.equal(r2.status, 'failed');

        const reloaded = await reloadLive(conv);
        const replies = reloaded.entries.filter((e) => e.kind === 'app.acp-reply');
        assert.equal(replies.length, 2);
        assert.equal(replies[1]!.data.contextTokens, 351);
        assert.equal(replies[1]!.data.contextWindow, 2048);
        assert.equal(reloaded.live.contextTokens, 351);
        assert.equal(reloaded.live.contextWindow, 2048);
      } finally {
        runner.dispose();
      }
    }

    // 3a) 对照：第 2 轮有部分输出但未上报用量，被用户停止 → 取消尾条不含上一轮用量，实时视图不闪空
    {
      let turn = 0;
      const liveEvents: LiveStateView[] = [];
      const turn1Started = deferred();
      const releaseTurn1 = deferred();
      const turn2Started = deferred();
      let turn2LiveStartIdx = 0;
      const { conv, conversationId } = await openSession('t1214-cancel-partial-no-usage');
      const runner = makeHarnessRunner(async (options) => {
        turn += 1;
        if (turn === 1) {
          options.onUpdate?.({ type: 'usage', used: 140, size: 2048 });
          options.onUpdate?.({ type: 'text', text: 'first ok' });
          turn1Started.resolve();
          await releaseTurn1.promise;
          return { sessionId: 'sess-1214-cp', text: 'first ok', stopReason: 'end_turn' };
        }
        options.onUpdate?.({ type: 'text', text: '停止前' });
        turn2Started.resolve();
        await waitAbort(options.signal);
        throw new AcpClientError('cancelled', 'cancelled');
      }, liveEvents);
      try {
        const p1 = runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 't1214-cancel-partial-no-usage', modelPrompt: 'turn 1' }));
        await turn1Started.promise;
        const p2 = runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 't1214-cancel-partial-no-usage', modelPrompt: 'turn 2' }));
        assert.equal(runner.getLiveState(conversationId)?.queue?.length, 1);
        turn2LiveStartIdx = liveEvents.length;
        releaseTurn1.resolve();
        await turn2Started.promise;
        await runner.abort(conversationId);
        const [, r2] = await Promise.all([p1, p2]);
        assert.equal(r2.status, 'cancelled');
        assert.ok(liveEvents.slice(turn2LiveStartIdx).every((lv) => lv.contextTokens === 140 && lv.contextWindow === 2048));

        const reloaded = await reloadLive(conv);
        const replies = reloaded.entries.filter((e) => e.kind === 'app.acp-reply');
        assert.equal(replies.length, 2);
        assert.equal(replies[1]!.data.stopReason, 'cancelled');
        assert.equal(replies[1]!.data.text, '停止前');
        assert.equal('contextTokens' in replies[1]!.data, false);
        assert.equal('contextWindow' in replies[1]!.data, false);
        assert.equal(reloaded.live.contextTokens, 140);
        assert.equal(reloaded.live.contextWindow, 2048);
      } finally {
        runner.dispose();
      }
    }

    // 3b) 对照：第 2 轮无产出也未上报用量，被用户停止 → 不补写带上一轮用量的空 cancelled reply，仅写 app.note
    {
      let turn = 0;
      const liveEvents: LiveStateView[] = [];
      const turn1Started = deferred();
      const releaseTurn1 = deferred();
      const turn2Started = deferred();
      const { conv, conversationId } = await openSession('t1214-cancel-empty-no-usage');
      const runner = makeHarnessRunner(async (options) => {
        turn += 1;
        if (turn === 1) {
          options.onUpdate?.({ type: 'usage', used: 140, size: 2048 });
          options.onUpdate?.({ type: 'text', text: 'first ok' });
          turn1Started.resolve();
          await releaseTurn1.promise;
          return { sessionId: 'sess-1214-ce', text: 'first ok', stopReason: 'end_turn' };
        }
        turn2Started.resolve();
        await waitAbort(options.signal);
        throw new AcpClientError('cancelled', 'cancelled');
      }, liveEvents);
      try {
        const p1 = runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 't1214-cancel-empty-no-usage', modelPrompt: 'turn 1' }));
        await turn1Started.promise;
        const p2 = runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 't1214-cancel-empty-no-usage', modelPrompt: 'turn 2' }));
        assert.equal(runner.getLiveState(conversationId)?.queue?.length, 1);
        releaseTurn1.resolve();
        await turn2Started.promise;
        await runner.abort(conversationId);
        const [, r2] = await Promise.all([p1, p2]);
        assert.equal(r2.status, 'cancelled');

        const reloaded = await reloadLive(conv);
        const replies = reloaded.entries.filter((e) => e.kind === 'app.acp-reply');
        assert.equal(replies.length, 1, '无产出且无本轮用量的取消不应凭上一轮用量补写 app.acp-reply');
        assert.ok(reloaded.entries.some((e) => e.kind === 'app.note' && e.data.turnCancelled === true));
        assert.equal(reloaded.live.contextTokens, 140);
        assert.equal(reloaded.live.contextWindow, 2048);
      } finally {
        runner.dispose();
      }
    }

    // 3c) 对照：第 2 轮未上报用量被 interrupt 打断 → 取消尾条不含上一轮用量；第 3 轮上报 400/2048 正常落盘
    {
      let turn = 0;
      const liveEvents: LiveStateView[] = [];
      const turn1Started = deferred();
      const releaseTurn1 = deferred();
      const turn2Started = deferred();
      const { conv, conversationId } = await openSession('t1214-interrupt-no-usage');
      const runner = makeHarnessRunner(async (options) => {
        turn += 1;
        if (turn === 1) {
          options.onUpdate?.({ type: 'usage', used: 140, size: 2048 });
          options.onUpdate?.({ type: 'text', text: 'first ok' });
          turn1Started.resolve();
          await releaseTurn1.promise;
          return { sessionId: 'sess-1214-int', text: 'first ok', stopReason: 'end_turn' };
        }
        if (turn === 2) {
          options.onUpdate?.({ type: 'text', text: '被打断' });
          turn2Started.resolve();
          await waitAbort(options.signal);
          return { sessionId: 'sess-1214-int', text: '被打断', stopReason: 'cancelled' };
        }
        return { sessionId: 'sess-1214-int', text: '插话完成', stopReason: 'end_turn', usage: { used: 400, size: 2048 } };
      }, liveEvents);
      try {
        const p1 = runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 't1214-interrupt-no-usage', modelPrompt: 'turn 1' }));
        await turn1Started.promise;
        const p2 = runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 't1214-interrupt-no-usage', modelPrompt: 'turn 2' }));
        assert.equal(runner.getLiveState(conversationId)?.queue?.length, 1);
        releaseTurn1.resolve();
        await turn2Started.promise;
        await runner.deliverSystemInput({
          conversation: conv as never,
          conversationId,
          bot: bot as never,
          modelPrompt: '插话',
          displayText: '插话',
          origin: 'user',
          mode: 'interrupt',
          sessionKind: 'assignment',
        });
        const [, r2] = await Promise.all([p1, p2]);
        assert.equal(r2.status, 'completed');
        assert.equal(r2.text, '插话完成');

        const reloaded = await reloadLive(conv);
        const turn2Reply = reloaded.entries.find((e) => e.kind === 'app.acp-reply' && e.data.stopReason === 'cancelled');
        assert.ok(turn2Reply);
        assert.equal('contextTokens' in turn2Reply.data, false);
        assert.equal('contextWindow' in turn2Reply.data, false);
        assert.equal(reloaded.live.contextTokens, 400);
        assert.equal(reloaded.live.contextWindow, 2048);
      } finally {
        runner.dispose();
      }
    }

    // 4) 对照：第 2 轮上报 351/2048 后被用户停止 → 取消尾条持久化本轮 351/2048
    {
      let turn = 0;
      const liveEvents: LiveStateView[] = [];
      const turn1Started = deferred();
      const releaseTurn1 = deferred();
      const turn2Started = deferred();
      const { conv, conversationId } = await openSession('t1214-cancel-with-usage');
      const runner = makeHarnessRunner(async (options) => {
        turn += 1;
        if (turn === 1) {
          options.onUpdate?.({ type: 'usage', used: 140, size: 2048 });
          options.onUpdate?.({ type: 'text', text: 'first ok' });
          turn1Started.resolve();
          await releaseTurn1.promise;
          return { sessionId: 'sess-1214-cu', text: 'first ok', stopReason: 'end_turn' };
        }
        options.onUpdate?.({ type: 'text', text: '停止前' });
        options.onUpdate?.({ type: 'usage', used: 351, size: 2048 });
        turn2Started.resolve();
        await waitAbort(options.signal);
        throw new AcpClientError('cancelled', 'cancelled');
      }, liveEvents);
      try {
        const p1 = runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 't1214-cancel-with-usage', modelPrompt: 'turn 1' }));
        await turn1Started.promise;
        const p2 = runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 't1214-cancel-with-usage', modelPrompt: 'turn 2' }));
        assert.equal(runner.getLiveState(conversationId)?.queue?.length, 1);
        releaseTurn1.resolve();
        await turn2Started.promise;
        await runner.abort(conversationId);
        const [, r2] = await Promise.all([p1, p2]);
        assert.equal(r2.status, 'cancelled');

        const reloaded = await reloadLive(conv);
        const replies = reloaded.entries.filter((e) => e.kind === 'app.acp-reply');
        assert.equal(replies.length, 2);
        assert.equal(replies[1]!.data.stopReason, 'cancelled');
        assert.equal(replies[1]!.data.contextTokens, 351);
        assert.equal(replies[1]!.data.contextWindow, 2048);
        assert.equal(reloaded.live.contextTokens, 351);
        assert.equal(reloaded.live.contextWindow, 2048);
      } finally {
        runner.dispose();
      }
    }

    // 5) 对照：第 2 轮成功但未上报流式用量且 result.usage 为空 → 成功尾条不沿用上一轮用量，重读回退第 1 轮，实时视图不闪空
    {
      let turn = 0;
      const liveEvents: LiveStateView[] = [];
      const contextTokenUpdates: number[] = [];
      const turn1Started = deferred();
      const releaseTurn1 = deferred();
      let turn2LiveStartIdx = 0;
      let turn2UsageStartIdx = 0;
      const { conv, conversationId } = await openSession('t1214-success-no-usage');
      const runner = makeHarnessRunner(async (options) => {
        turn += 1;
        if (turn === 1) {
          options.onUpdate?.({ type: 'usage', used: 140, size: 2048 });
          options.onUpdate?.({ type: 'text', text: 'first ok' });
          turn1Started.resolve();
          await releaseTurn1.promise;
          return { sessionId: 'sess-1214-ok', text: 'first ok', stopReason: 'end_turn' };
        }
        turn2UsageStartIdx = contextTokenUpdates.length;
        options.onUpdate?.({ type: 'text', text: 'second ok' });
        return { sessionId: 'sess-1214-ok', text: 'second ok', stopReason: 'end_turn' };
      }, liveEvents, contextTokenUpdates);
      try {
        const p1 = runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 't1214-success-no-usage', modelPrompt: 'turn 1' }));
        await turn1Started.promise;
        const p2 = runner.runWorkerTurn(workerInput(conv as never, conversationId, { sessionKind: 'assignment', taskId: 't1214-success-no-usage', modelPrompt: 'turn 2' }));
        assert.equal(runner.getLiveState(conversationId)?.queue?.length, 1);
        turn2LiveStartIdx = liveEvents.length;
        releaseTurn1.resolve();
        const [, r2] = await Promise.all([p1, p2]);
        assert.equal(r2.status, 'completed');
        assert.equal(r2.text, 'second ok');
        assert.deepEqual(contextTokenUpdates.slice(turn2UsageStartIdx), [], '第 2 轮无新用量时不应再次回写上一轮 140');
        assert.ok(liveEvents.slice(turn2LiveStartIdx).every((lv) => lv.contextTokens === 140 && lv.contextWindow === 2048));

        const reloaded = await reloadLive(conv);
        const replies = reloaded.entries.filter((e) => e.kind === 'app.acp-reply');
        assert.equal(replies.length, 2);
        assert.equal(replies[1]!.data.text, 'second ok');
        assert.equal('contextTokens' in replies[1]!.data, false);
        assert.equal('contextWindow' in replies[1]!.data, false);
        assert.equal(reloaded.live.contextTokens, 140);
        assert.equal(reloaded.live.contextWindow, 2048);
      } finally {
        runner.dispose();
      }
    }
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test('runPrompt resolve stopReason:cancelled（非抛错）仍走 finalizeCancelled，不误判 completed，并保留 #967 尾条语义', async () => {
  // a) 多段已 flush + 工具终态 + 无尾部 partial + result.usage -> cancelled + 空正文 stopReason:cancelled 尾条
  {
    const { conversation, entries } = fakeConversation((entry) =>
      entry.kind === 'app.acp-reply' ? 25 : 0,
    );
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'text', text: '先看仓库现状。' });
      options.onUpdate?.({ type: 'tool_call', callId: 't1', title: 'Read', status: 'in_progress' });
      options.onUpdate?.({ type: 'tool_call_update', callId: 't1', status: 'completed', output: 'ok' });
      options.onUpdate?.({ type: 'text', text: '服务端主体已写完。' });
      options.onUpdate?.({ type: 'tool_call', callId: 't2', title: 'Edit', status: 'in_progress' });
      options.onUpdate?.({ type: 'tool_call_update', callId: 't2', status: 'completed', output: 'ok' });
      return {
        sessionId: 'sess-cancel-resolved',
        text: '先看仓库现状。服务端主体已写完。',
        stopReason: 'cancelled',
        usage: { used: 512, size: 64000 },
        toolCalls: ['Read', 'Edit'],
      };
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-resolved-cancel-empty-tail'));
    assert.equal(outcome.status, 'cancelled');
    assert.equal(outcome.text, '先看仓库现状。服务端主体已写完。');
    assert.deepEqual(
      entries.map((e) => e.kind),
      ['app.acp-reply', 'app.acp-tool', 'app.acp-reply', 'app.acp-tool', 'app.acp-reply'],
    );
    const tail = entries[entries.length - 1]!;
    assert.equal(tail.data.text, '');
    assert.equal(tail.data.stopReason, 'cancelled');
    assert.equal(tail.data.contextTokens, 512);
    assert.equal(tail.data.contextWindow, 64000);
    assert.deepEqual(lastAcpReplyUsage(asRecords(entries)), { used: 512, size: 64000 });
    runner.dispose();
  }

  // b) 已 flush 段 + 未终结工具 + 尾部 partial 文本 -> 补写未终结工具 + partial 尾条
  {
    const { conversation, entries } = fakeConversation();
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'text', text: '已输出' });
      options.onUpdate?.({ type: 'tool_call', callId: 'A', title: 'Step', status: 'in_progress' });
      options.onUpdate?.({ type: 'text', text: '未完成' });
      return {
        sessionId: 'sess-cancel-partial',
        text: '已输出未完成',
        stopReason: 'cancelled',
        toolCalls: ['Step'],
      };
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-resolved-cancel-partial'));
    assert.equal(outcome.status, 'cancelled');
    assert.equal(outcome.text, '已输出未完成');
    assert.deepEqual(entries.map((e) => e.kind), ['app.acp-reply', 'app.acp-tool', 'app.acp-reply']);
    assert.equal(entries[2]?.data.text, '未完成');
    assert.equal(entries[2]?.data.stopReason, 'cancelled');
    runner.dispose();
  }

  // c) 零产出且无 usage -> 写 app.note 并返回 cancelled
  {
    const { conversation, entries } = fakeConversation();
    const runner = makeRunner(async () => ({
      sessionId: 'sess-cancel-zero',
      text: '',
      stopReason: 'cancelled',
      toolCalls: [],
    }));
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-resolved-cancel-zero'));
    assert.equal(outcome.status, 'cancelled');
    assert.equal(outcome.text, '');
    assert.deepEqual(entries.map((e) => e.kind), ['app.note']);
    runner.dispose();
  }

  // d) 竞态：abort 已触发但 runPrompt 恰在同 tick resolve end_turn -> 仍按 cancelled 结算
  {
    const { conversation, entries } = fakeConversation();
    let resolvePrompt!: (value: unknown) => void;
    let entered!: () => void;
    const started = new Promise<void>((r) => {
      entered = r;
    });
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'text', text: '中断前输出' });
      entered();
      return await new Promise((resolve) => {
        resolvePrompt = resolve;
      });
    });
    const turnPromise = runner.runWorkerTurn(workerInput(conversation, 'c-resolved-after-abort'));
    await started;
    const abortPromise = runner.abort('c-resolved-after-abort');
    resolvePrompt({
      sessionId: 'sess-race-end-turn',
      text: '中断前输出',
      stopReason: 'end_turn',
      toolCalls: [],
    });
    await abortPromise;
    const outcome = await turnPromise;
    assert.equal(outcome.status, 'cancelled');
    assert.equal(outcome.text, '中断前输出');
    assert.equal(entries[entries.length - 1]?.kind, 'app.acp-reply');
    assert.equal(entries[entries.length - 1]?.data.stopReason, 'cancelled');
    runner.dispose();
  }
});

test('P1-1: formatThreadEntry 与 projectClientThreadEntry 将 app.acp-tool 的 failed 与 durationMs 投影在顶层', () => {
  const errRecord = {
    id: 1,
    conversationId: 1,
    kind: 'app.acp-tool',
    data: {
      callId: 't-err',
      toolName: 'bash',
      title: 'run test',
      output: 'exit 1',
      isError: true,
      durationMs: 420,
      at: 1000,
    },
    model: [],
  } as never;
  const errEntry = formatThreadEntry(errRecord, liveEntryDeps);
  assert.ok(errEntry);
  assert.equal(errEntry.role, 'tool');
  assert.equal(errEntry.failed, true);
  assert.equal(errEntry.durationMs, 420);
  assert.equal('isError' in errEntry, false);
  assert.equal(errEntry.telemetry, undefined);

  const clientErr = projectClientThreadEntry(errEntry);
  assert.equal(clientErr.failed, true);
  assert.equal(clientErr.durationMs, 420);
  assert.equal('isError' in clientErr, false);
  assert.equal(clientErr.telemetry, undefined);

  const okRecord = {
    id: 2,
    conversationId: 1,
    kind: 'app.acp-tool',
    data: {
      callId: 't-ok',
      toolName: 'read',
      title: 'read file',
      output: 'ok',
      durationMs: 12,
      at: 1001,
    },
    model: [],
  } as never;
  const okEntry = formatThreadEntry(okRecord, liveEntryDeps);
  assert.ok(okEntry);
  assert.equal(okEntry.failed, undefined);
  assert.equal(okEntry.durationMs, 12);
  assert.equal('isError' in okEntry, false);
  assert.equal(okEntry.telemetry, undefined);
});

test('P2-4: 正常成功路径下未发 completed 的在途工具不被误标为失败', async () => {
  const { conversation, entries } = fakeConversation();
  const runner = makeRunner(async (options) => {
    options.onUpdate?.({ type: 'tool_call', callId: 'no-complete', title: 'Read without terminal', status: 'in_progress' });
    options.onUpdate?.({ type: 'text', text: '完成' });
    return { sessionId: 's-no-complete', text: '完成', stopReason: 'end_turn' };
  });
  const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-success-no-complete'));
  assert.equal(outcome.status, 'completed');
  const toolEntry = entries.find((e) => e.kind === 'app.acp-tool');
  assert.ok(toolEntry);
  assert.equal(toolEntry.data.callId, 'no-complete');
  assert.equal(toolEntry.data.isError, undefined, '成功路径不得把未发 completed 的工具误标为 isError');
  runner.dispose();
});

test('最后一个工具失败且没有任何回复：记为 failed 而不是「已完成外部操作」', async () => {
  const longOutput = `boom-${'x'.repeat(260)}`;
  const { conversation, entries } = fakeConversation();
  let calls = 0;
  const runner = makeRunner(
    async (options) => {
      calls += 1;
      options.onUpdate?.({ type: 'tool_call', callId: 'F', title: 'Run tests', name: 'bash', kind: 'execute', status: 'in_progress' });
      options.onUpdate?.({ type: 'tool_call_update', callId: 'F', status: 'failed', output: longOutput });
      return { text: '', sessionId: 's-failed-tool', stopReason: 'end_turn' };
    },
    { storedSessionId: 'stale-s' },
  );
  const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-last-tool-failed'));
  assert.equal(outcome.status, 'failed');
  assert.equal(calls, 1, 'failed outcome must not trigger an automatic rerun');
  const expected = `智能体在「Run tests」失败后直接结束，没有给出结果：${longOutput.slice(0, 200)}`;
  assert.equal(outcome.error, expected);
  const last = entries[entries.length - 1];
  assert.equal(last?.kind, 'app.acp-reply');
  assert.equal(last?.data.error, expected);
  assert.equal(String(last?.data.error).includes('x'.repeat(201)), false, 'output preview must stop at 200 chars');
  runner.dispose();
});

test('最后工具失败但之后成功、有回复文字或 routine 摘要：仍算 completed', async () => {
  // failed then a successful tool clears the failure
  {
    const { conversation, entries } = fakeConversation();
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'tool_call', callId: 'F', title: 'Fails', status: 'in_progress' });
      options.onUpdate?.({ type: 'tool_call_update', callId: 'F', status: 'failed', output: 'nope' });
      options.onUpdate?.({ type: 'tool_call', callId: 'O', title: 'Works', status: 'in_progress' });
      options.onUpdate?.({ type: 'tool_call_update', callId: 'O', status: 'completed', output: 'ok' });
      return { text: '', sessionId: 's', stopReason: 'end_turn' };
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-failed-then-ok'));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.text, '已完成外部操作。');
    assert.equal(entries[entries.length - 1]?.data.error, undefined);
    runner.dispose();
  }

  // failed final tool but the agent already wrote text
  {
    const { conversation, entries } = fakeConversation();
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'text', text: '已经说明情况' });
      options.onUpdate?.({ type: 'tool_call', callId: 'F', title: 'Fails', status: 'in_progress' });
      options.onUpdate?.({ type: 'tool_call_update', callId: 'F', status: 'failed', output: 'nope' });
      return { text: '已经说明情况', sessionId: 's', stopReason: 'end_turn' };
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-failed-with-text'));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.text, '已经说明情况');
    assert.equal(entries.some((e) => e.kind === 'app.acp-reply' && e.data.text === '已经说明情况'), true);
    runner.dispose();
  }

  // failed final tool but result.text carries the explanation
  {
    const { conversation } = fakeConversation();
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'tool_call', callId: 'F', title: 'Fails', status: 'in_progress' });
      options.onUpdate?.({ type: 'tool_call_update', callId: 'F', status: 'failed', output: 'nope' });
      return { text: '结果文字', sessionId: 's', stopReason: 'end_turn' };
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-failed-result-text'));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.text, '结果文字');
    runner.dispose();
  }

  // acp_plan failures are ignored for the final-tool judgement
  {
    const { conversation } = fakeConversation();
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'tool_call', callId: 'O', title: 'Works', status: 'in_progress' });
      options.onUpdate?.({ type: 'tool_call_update', callId: 'O', status: 'completed', output: 'ok' });
      options.onUpdate?.({ type: 'tool_call', callId: 'P', title: 'Update plan', name: 'update_plan', kind: 'think', status: 'in_progress' });
      options.onUpdate?.({ type: 'tool_call_update', callId: 'P', status: 'failed', output: 'plan boom' });
      return { text: '', sessionId: 's', stopReason: 'end_turn' };
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-plan-failed-ignored'));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.text, '已完成外部操作。');
    runner.dispose();
  }

  // acp_compact keeps its mapped name across partial updates and its failure does not trigger lastFailedTool
  {
    const cases: Array<{
      label: string;
      start: Parameters<NonNullable<Parameters<Parameters<typeof makeRunner>[0]>[0]['onUpdate']>>[0];
      update: Parameters<NonNullable<Parameters<Parameters<typeof makeRunner>[0]>[0]['onUpdate']>>[0];
    }> = [
      {
        label: 'claude-missing-fields',
        start: { type: 'tool_call', callId: 'C1', title: 'Compact conversation', name: 'compact', kind: 'think', status: 'in_progress' },
        update: { type: 'tool_call_update', callId: 'C1', status: 'completed', output: 'done' },
      },
      {
        label: 'codex-title-only-update',
        start: { type: 'tool_call', callId: 'C2', title: 'Compact conversation', kind: 'think', status: 'in_progress' },
        update: { type: 'tool_call_update', callId: 'C2', title: 'Compact conversation', status: 'completed' },
      },
      {
        label: 'codex-changed-title-with-think',
        start: { type: 'tool_call', callId: 'C3', title: 'Compact conversation', kind: 'think', status: 'in_progress' },
        update: { type: 'tool_call_update', callId: 'C3', title: 'Compacted', kind: 'think', status: 'completed' },
      },
      {
        label: 'codex-other-kind-update',
        start: { type: 'tool_call', callId: 'C4', title: 'Compact conversation', kind: 'think', status: 'in_progress' },
        update: { type: 'tool_call_update', callId: 'C4', kind: 'other', status: 'completed' },
      },
    ];
    for (const tc of cases) {
      const { conversation, entries } = fakeConversation();
      const runner = makeRunner(async (options) => {
        options.onUpdate?.(tc.start);
        options.onUpdate?.(tc.update);
        return { text: '', sessionId: 's', stopReason: 'end_turn' };
      });
      const outcome = await runner.runWorkerTurn(workerInput(conversation, `c-compact-${tc.label}`));
      assert.equal(outcome.status, 'completed', tc.label);
      const toolEntry = entries.find((e) => e.kind === 'app.acp-tool');
      assert.equal(toolEntry?.data.toolName, 'acp_compact', `${tc.label}: toolName must stay acp_compact`);
      runner.dispose();
    }

    const { conversation, entries } = fakeConversation();
    const runner = makeRunner(async (options) => {
      options.onUpdate?.({ type: 'tool_call', callId: 'O', title: 'Works', status: 'in_progress' });
      options.onUpdate?.({ type: 'tool_call_update', callId: 'O', status: 'completed', output: 'ok' });
      options.onUpdate?.({ type: 'tool_call', callId: 'CF', title: 'Compact conversation', kind: 'think', status: 'in_progress' });
      options.onUpdate?.({ type: 'tool_call_update', callId: 'CF', title: 'Compact conversation', status: 'failed', output: 'compact boom' });
      return { text: '', sessionId: 's', stopReason: 'end_turn' };
    });
    const outcome = await runner.runWorkerTurn(workerInput(conversation, 'c-compact-failed-ignored'));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.text, '已完成外部操作。');
    const compactEntry = entries.find((e) => e.kind === 'app.acp-tool' && e.data.callId === 'CF');
    assert.equal(compactEntry?.data.toolName, 'acp_compact');
    assert.equal(compactEntry?.data.isError, true);
    runner.dispose();
  }
});
