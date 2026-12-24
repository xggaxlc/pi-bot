import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-empty-final-'));
process.env.PI_BOT_DATA = data;

const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { Harness, createRegistry } = await import('@earendil-works/pi-durable');
const { MemoryStorage } = await import('@earendil-works/pi-durable/storage/memory');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const {
  inspectSessionTail,
  lastAssistantText,
  sessionAnswer,
  sessionProgressText,
} = await import('../src/runtime/session-probe.js');
const { EMPTY_FINAL_ERROR } = await import('../src/runtime/turn-limit.js');
const {
  createWorkDeliveryPorts,
  receiptCopyOf,
} = await import('../src/runtime/work-delivery.js');
const {
  subagentEmptyContinueRequestId,
  subagentSpecRequestId,
  taskEmptyContinueRequestId,
} = await import('../src/runtime/work-ids.js');
const { createWorkItemsSchema } = await import('../src/runtime/work-items-write.js');
const { applyWorkStatus, createWorkItemEventsSchema } = await import('../src/runtime/work-status.js');
const { WORK_DRAIN_POLL_MS, defineWorkTask } = await import('../src/runtime/work-task.js');
const { EMPTY_FINAL_CONTINUE_PROMPT } = await import('../src/runtime/work-task-phases/shared.js');

type WorkTaskDeps = import('../src/runtime/work-task.js').WorkTaskDeps;
type WorkTaskInput = import('../src/runtime/work-task.js').WorkTaskInput;

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

const ctx = BACKGROUND_CONTEXT;
const T0 = 1_700_000_000_000;
const SUBAGENT_CID = 'sa-empty-conv';
const TASK_CID = 'task-empty-conv';

let dbSeq = 0;
function freshLedger() {
  dbSeq += 1;
  const db = new DatabaseSync(path.join(data, `empty-${dbSeq}.db`));
  createWorkItemsSchema(db);
  createWorkItemEventsSchema(db);
  return db;
}

function seedRow(db: DatabaseSync, id: string, kind: 'subagent' | 'assignment', status = 'queued'): void {
  db.prepare(
    `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, status, title, created_at, updated_at)
     VALUES (?, ?, 'pm', 'dev', ?, '空收尾测试', ?, ?)`,
  ).run(id, kind, status, T0, T0);
}

function entriesReader(entries: ReadonlyArray<Record<string, unknown>>) {
  return async () => ({ items: entries as never, next: undefined });
}

function subagentInput(overrides: Partial<WorkTaskInput> = {}): WorkTaskInput {
  return {
    workId: 'sa-empty-1',
    kind: 'subagent',
    title: '修两个 issue',
    timeoutMin: 15,
    botId: 'dev',
    parentConversationId: 'dm-parent',
    spec: '请修两个 issue',
    ...overrides,
  };
}

function assignmentInput(overrides: Partial<WorkTaskInput> = {}): WorkTaskInput {
  return {
    workId: 't-empty-1',
    kind: 'assignment',
    title: '排查故障',
    timeoutMin: 15,
    executorBotId: 'dev',
    fromBotId: 'pm',
    originConversationId: 'dm-pm',
    spec: '请排查故障',
    ...overrides,
  };
}

function createMockHarness(options: {
  input: WorkTaskInput;
  entries?: () => ReadonlyArray<Record<string, unknown>>;
  busy?: boolean;
  settled?: { status: 'done' | 'unanswered'; reason?: string; detail?: string };
  isAcp?: boolean;
  runAcpSubagent?: WorkTaskDeps['runAcpSubagent'];
  runAcpAssignment?: WorkTaskDeps['runAcpAssignment'];
  now?: () => number;
}) {
  const db = freshLedger();
  seedRow(db, options.input.workId, options.input.kind === 'subagent' ? 'subagent' : 'assignment', 'running');
  const commits: Array<{ status?: string; checkpoint?: Record<string, unknown>; outcome?: unknown }> = [];
  const slept: Array<{ until: number; checkpoint: Record<string, unknown> }> = [];
  const submissions: Array<Record<string, unknown>> = [];
  const delivered: Array<{ port: string; delivery: Record<string, unknown> }> = [];
  const now = options.now ?? (() => T0);

  const entriesFn = async () => ({ items: (options.entries ? options.entries() : []) as never, next: undefined });
  const conv = {
    entries: entriesFn,
    abort: async () => undefined,
    submit: async (draft: Record<string, unknown>) => {
      submissions.push(draft);
      return {
        id: `sub-${submissions.length}`,
        wait: async () => options.settled ?? { status: 'done' as const },
        abort: async () => 'aborted' as const,
      };
    },
  };

  const deps: WorkTaskDeps = {
    now,
    apply: (change) => applyWorkStatus(db, change),
    stampOpenColumns: () => undefined,
    createWorker: async () => ({ conversationId: options.input.kind === 'subagent' ? SUBAGENT_CID : TASK_CID }),
    abortWorker: async () => undefined,
    transcript: async () => [],
    session: {
      conversationBusy: async () => options.busy === true,
      conversationById: async () => conv as never,
    },
    ...(options.isAcp ? { isAcpBot: () => true } : {}),
    ...(options.runAcpSubagent ? { runAcpSubagent: options.runAcpSubagent } : {}),
    ...(options.runAcpAssignment ? { runAcpAssignment: options.runAcpAssignment } : {}),
    delivery: {
      routine: async (d) => { delivered.push({ port: 'routine', delivery: d as never }); },
      terminal: async (d) => { delivered.push({ port: 'terminal', delivery: d as never }); },
      cancel: async (d) => { delivered.push({ port: 'cancel', delivery: d as never }); },
    },
  };

  const task = defineWorkTask(deps);
  const runtime = {
    taskId: 42 as never,
    now,
    setTimer: () => () => undefined,
    conversation: async () => conv as never,
    commit: async (fn: () => { status?: string; checkpoint?: Record<string, unknown>; outcome?: unknown }) => {
      commits.push(fn());
    },
    sleepUntil: async (until: number, checkpoint: Record<string, unknown>) => {
      slept.push({ until, checkpoint });
    },
  };

  return {
    db,
    commits,
    slept,
    submissions,
    delivered,
    async run(phase: 'open' | 'run' | 'drain' | 'report', checkpoint: Record<string, unknown>) {
      const handler = (task.definition.phases as Record<string, (s: unknown, r: unknown, c: unknown) => Promise<void>>)[phase];
      await handler({ input: options.input, state: { phase, checkpoint } }, runtime, ctx);
    },
  };
}

test('session-probe：thinking-only / 空收尾 / tool-only 不再回翻旧进度文本；保留 ACP 多段交错元数据尾条', async () => {
  // 生产实例形状：opening text + toolCall -> toolResult -> thinking-only(stop)
  const thinkingOnlyEntries = [
    {
      id: 893953,
      kind: 'pi.assistant',
      model: [{ role: 'assistant', stopReason: 'stop', rawStopReason: 'completed', content: [{ type: 'thinking', thinking: 'internal thoughts' }] }],
    },
    { id: 893951, kind: 'pi.tool-result', model: [{ role: 'toolResult', content: [{ type: 'text', text: 'ok' }] }] },
    {
      id: 893900,
      kind: 'pi.assistant',
      model: [
        {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [
            { type: 'text', text: '我先读两个 issue，并检查运行环境。' },
            { type: 'toolCall', id: 'tc1', name: 'bash', arguments: {} },
          ],
        },
      ],
    },
  ];
  assert.deepEqual(await inspectSessionTail(entriesReader(thinkingOnlyEntries)), { kind: 'empty', thinkingOnly: true });
  assert.equal(await sessionAnswer(entriesReader(thinkingOnlyEntries)), '');
  assert.equal(await sessionProgressText(entriesReader(thinkingOnlyEntries)), '我先读两个 issue，并检查运行环境。');
  assert.equal(await sessionProgressText(entriesReader(thinkingOnlyEntries), 893900 as never), '');

  // 同条 message 数组里最后一条是 thinking-only 也不得回翻
  assert.equal(
    lastAssistantText([
      { role: 'assistant', content: [{ type: 'text', text: '开场白' }], stopReason: 'stop' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '想完就停了' }], stopReason: 'stop' },
    ]),
    '',
  );

  // 空 content 数组
  const blankEntries = [
    { id: 5, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [] }] },
    { id: 1, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: '旧进度' }] },
  ];
  assert.deepEqual(await inspectSessionTail(entriesReader(blankEntries)), { kind: 'empty', thinkingOnly: false });
  assert.equal(await sessionAnswer(entriesReader(blankEntries)), '');

  // toolCall-only（无正文有工具调用）：不是 empty-final，也不得回翻旧进度
  const toolOnlyEntries = [
    {
      id: 5,
      kind: 'pi.assistant',
      model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] }],
    },
    { id: 1, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: '旧进度' }] },
  ];
  assert.deepEqual(await inspectSessionTail(entriesReader(toolOnlyEntries)), { kind: 'tool_only' });
  assert.equal(await sessionAnswer(entriesReader(toolOnlyEntries)), '');

  // ACP：纯 thinking-only 且无工具调用 → empty；多段交错（toolCallCount > 0）→ 继续回看已 flush 正文
  const acpThinkingOnly = [
    { id: 2, kind: 'app.acp-reply', data: { text: '', thinking: '只思考了', stopReason: 'end_turn' } },
    { id: 1, kind: 'app.acp-reply', data: { text: '旧开场白' } },
  ];
  assert.deepEqual(await inspectSessionTail(entriesReader(acpThinkingOnly)), { kind: 'empty', thinkingOnly: true });
  assert.equal(await sessionAnswer(entriesReader(acpThinkingOnly)), '');

  const acpInterleaved = [
    { id: 3, kind: 'app.acp-reply', data: { text: '', stopReason: 'end_turn', toolCallCount: 12 } },
    { id: 2, kind: 'app.acp-tool', data: {} },
    { id: 1, kind: 'app.acp-reply', data: { text: '最终汇报正文' } },
  ];
  assert.deepEqual(await inspectSessionTail(entriesReader(acpInterleaved)), { kind: 'text', text: '最终汇报正文' });
  assert.equal(await sessionAnswer(entriesReader(acpInterleaved)), '最终汇报正文');
});

test('续聊轮下界：openSubagent 持久化 afterEntryId；runSubagent 与 drainSubagent 不跨轮读旧正文或旧错误', async () => {
  // 1) openSubagent 续用旧会话时把尾条 id 写入 run checkpoint
  const openH = createMockHarness({
    input: subagentInput({ reusedConversationId: SUBAGENT_CID }),
    entries: () => [
      { id: 10, kind: 'pi.assistant', model: [{ role: 'assistant', content: '第1轮结果', stopReason: 'stop' }] },
    ],
  });
  openH.db.prepare("UPDATE work_items SET status = 'queued' WHERE id = ?").run('sa-empty-1');
  await openH.run('open', { phase: 'open' });
  assert.deepEqual(openH.commits[0]?.checkpoint, {
    phase: 'run',
    sessionConversationId: SUBAGENT_CID,
    startedAt: T0,
    afterEntryId: 10,
  });

  // 2) runSubagent 第 2 轮只有第 1 轮旧条目（id=10 <= afterEntryId=10）→ 判失败且不回翻、不触发空收尾续跑
  const runH = createMockHarness({
    input: subagentInput({ reusedConversationId: SUBAGENT_CID }),
    entries: () => [
      { id: 11, kind: 'app.bot-message', data: { text: '继续' } },
      { id: 10, kind: 'pi.assistant', model: [{ role: 'assistant', content: '第1轮结果', stopReason: 'stop' }] },
    ],
  });
  await runH.run('run', {
    phase: 'run',
    sessionConversationId: SUBAGENT_CID,
    startedAt: T0,
    afterEntryId: 10,
  });
  assert.equal(runH.commits[0]?.checkpoint?.phase, 'report');
  assert.equal(runH.commits[0]?.checkpoint?.status, 'failed');
  assert.equal(runH.commits[0]?.checkpoint?.result, '');

  // 3) runSubagent 第 2 轮被打断进 drain：checkpoint 保留 afterEntryId
  const interruptH = createMockHarness({
    input: subagentInput({ reusedConversationId: SUBAGENT_CID }),
    settled: { status: 'unanswered', reason: 'aborted' },
    entries: () => [{ id: 10, kind: 'pi.assistant', model: [{ role: 'assistant', content: '第1轮结果', stopReason: 'stop' }] }],
  });
  await interruptH.run('run', { phase: 'run', sessionConversationId: SUBAGENT_CID, startedAt: T0 });
  assert.equal(interruptH.slept.length, 1);
  assert.equal(interruptH.slept[0]?.until, T0 + WORK_DRAIN_POLL_MS);
  assert.equal(interruptH.slept[0]?.checkpoint.afterEntryId, 10);

  // 4) drainSubagent 带 afterEntryId：挡住第 1 轮正文与第 1 轮 stopReason:error
  const drainH = createMockHarness({
    input: subagentInput({ reusedConversationId: SUBAGENT_CID }),
    entries: () => [
      { id: 11, kind: 'app.bot-message', data: { text: '第2轮插话' } },
      { id: 10, kind: 'pi.assistant', model: [{ role: 'assistant', content: '第1轮旧结果', stopReason: 'stop' }] },
      { id: 9, kind: 'pi.assistant', model: [{ role: 'assistant', content: '', stopReason: 'error', errorMessage: '429 old' }] },
    ],
  });
  await drainH.run('drain', {
    phase: 'drain',
    sessionConversationId: SUBAGENT_CID,
    startedAt: T0,
    afterEntryId: 10,
  });
  assert.equal(drainH.commits[0]?.checkpoint?.phase, 'report');
  assert.equal(drainH.commits[0]?.checkpoint?.status, 'failed');
  assert.equal(drainH.commits[0]?.checkpoint?.result, '');

  // 若第 2 轮空收尾，而第 1 轮有 error（id=9 <= afterEntryId=10），不得被第 1 轮 error 拦住自动续跑
  const drainEmptyAfterOldErr = createMockHarness({
    input: subagentInput({ reusedConversationId: SUBAGENT_CID }),
    entries: () => [
      { id: 12, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'hmm' }] }] },
      { id: 9, kind: 'pi.assistant', model: [{ role: 'assistant', content: '', stopReason: 'error', errorMessage: '429 old' }] },
    ],
  });
  await drainEmptyAfterOldErr.run('drain', {
    phase: 'drain',
    sessionConversationId: SUBAGENT_CID,
    startedAt: T0,
    afterEntryId: 10,
  });
  assert.equal(drainEmptyAfterOldErr.commits[0]?.checkpoint?.phase, 'run');
  assert.equal(drainEmptyAfterOldErr.commits[0]?.checkpoint?.emptyAutoContinued, true);
  assert.equal(drainEmptyAfterOldErr.commits[0]?.checkpoint?.emptyContinueAfterEntryId, 12);
});

test('ACP cancelled → 取消（状态与 progress 一致，不误记 completed 也不自动续跑）', async () => {
  const subH = createMockHarness({
    input: subagentInput(),
    isAcp: true,
    runAcpSubagent: async () => ({ status: 'cancelled', text: '被中断前的进度文本' }),
  });
  await subH.run('run', { phase: 'run', sessionConversationId: SUBAGENT_CID, startedAt: T0 });
  assert.deepEqual(subH.commits, [
    {
      status: 'running',
      checkpoint: {
        phase: 'report',
        workerConversationId: SUBAGENT_CID,
        status: 'cancelled',
        result: '',
        error: '',
      },
    },
  ]);

  const taskH = createMockHarness({
    input: assignmentInput(),
    isAcp: true,
    runAcpAssignment: async () => ({ status: 'cancelled', text: '被中断前的进度文本' }),
  });
  await taskH.run('run', { phase: 'run', sessionConversationId: TASK_CID, dmConversationId: 'dm-dev', startedAt: T0 });
  assert.deepEqual(taskH.commits, [
    {
      status: 'running',
      checkpoint: {
        phase: 'report',
        workerConversationId: TASK_CID,
        dmConversationId: 'dm-dev',
        status: 'cancelled',
        result: '',
        error: '',
      },
    },
  ]);

  // deliverCancel 对 subagent 也同步更新 progress = '已取消'
  const progressCalls: Array<[string, string]> = [];
  const ports = createWorkDeliveryPorts({
    db: subH.db as never,
    harness: () => { throw new Error('unused'); },
    setProgress: (workId, progress) => { progressCalls.push([workId, progress]); },
    routine: async () => undefined,
  });
  await ports.cancel({
    workId: 'sa-empty-1',
    kind: 'subagent',
    botId: 'dev',
    title: '修两个 issue',
    workerConversationId: SUBAGENT_CID,
    status: 'cancelled',
    result: '',
    error: '',
    parentConversationId: 'dm-parent',
  });
  assert.deepEqual(progressCalls, [['sa-empty-1', '已取消']]);
});

test('空收尾自动续一次且只续一次：续跑成功完成 / 再空标 failed + 另附进度；不套用 tool_only / error / aborted', async () => {
  let entries: Array<Record<string, unknown>> = [
    {
      id: 3,
      kind: 'pi.assistant',
      model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'done thinking' }] }],
    },
    { id: 2, kind: 'pi.tool-result', model: [{ role: 'toolResult', content: [{ type: 'text', text: 'ok' }] }] },
    {
      id: 1,
      kind: 'pi.assistant',
      model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: '我先读两个 issue。' }, { type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] }],
    },
  ];

  // 第 1 次 thinking-only → 持久化 emptyAutoContinued: true 并切回 run
  const first = createMockHarness({ input: subagentInput(), entries: () => entries });
  await first.run('run', { phase: 'run', sessionConversationId: SUBAGENT_CID, startedAt: T0 });
  assert.equal(first.submissions[0]?.requestId, subagentSpecRequestId('sa-empty-1'));
  const retryCp = first.commits[0]?.checkpoint as Record<string, unknown>;
  assert.equal(retryCp.phase, 'run');
  assert.equal(retryCp.emptyAutoContinued, true);
  assert.equal(retryCp.emptyContinueAfterEntryId, 3);

  // 第 2 次（模拟重启重放）仍 thinking-only → 只发续跑短句，不再发 spec，不再续第二次，failed + 空 result + progressText
  entries = [
    {
      id: 5,
      kind: 'pi.assistant',
      model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'still only thinking' }] }],
    },
    ...entries,
  ];
  const second = createMockHarness({ input: subagentInput(), entries: () => entries });
  await second.run('run', retryCp);
  assert.equal(second.submissions.length, 1);
  assert.equal(second.submissions[0]?.requestId, subagentEmptyContinueRequestId('sa-empty-1'));
  assert.equal(second.submissions[0]?.content, EMPTY_FINAL_CONTINUE_PROMPT);
  const failedCp = second.commits[0]?.checkpoint as Record<string, unknown>;
  assert.equal(failedCp.phase, 'report');
  assert.equal(failedCp.status, 'failed');
  assert.equal(failedCp.result, '');
  assert.equal(failedCp.error, EMPTY_FINAL_ERROR);
  assert.equal(failedCp.progressText, '我先读两个 issue。');

  // 回执文案：明确显示原因，并把进度另附标明非最终结论
  const receipt = receiptCopyOf({
    kind: 'subagent',
    workId: 'sa-empty-1',
    status: 'failed',
    title: '修两个 issue',
    result: '',
    error: EMPTY_FINAL_ERROR,
    progressText: '我先读两个 issue。',
  });
  assert.ok(receipt.includes(EMPTY_FINAL_ERROR));
  assert.ok(receipt.includes('执行过程进度（非最终结论）：'));
  assert.ok(receipt.includes('我先读两个 issue。'));

  const taskReceipt = receiptCopyOf({
    kind: 'assignment',
    workId: 't-empty-1',
    status: 'failed',
    title: '排查故障',
    result: '',
    error: EMPTY_FINAL_ERROR,
    progressText: '已检查日志。',
  });
  assert.ok(taskReceipt.includes(EMPTY_FINAL_ERROR));
  assert.ok(taskReceipt.includes('执行过程进度（非最终结论）：'));
  assert.ok(taskReceipt.includes('已检查日志。'));

  // tool_only / aborted / error 不触发自动续跑
  for (const tailEntry of [
    { id: 4, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c2', name: 'bash', arguments: {} }] }] },
    { id: 4, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'aborted', content: [{ type: 'text', text: '半截' }] }] },
    { id: 4, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'error', errorMessage: '500', content: [] }] },
  ]) {
    const h = createMockHarness({ input: subagentInput(), entries: () => [tailEntry] });
    await h.run('run', { phase: 'run', sessionConversationId: SUBAGENT_CID, startedAt: T0 });
    assert.equal(h.commits[0]?.checkpoint?.phase, 'report');
    assert.equal(h.commits[0]?.checkpoint?.status, 'failed');
    assert.equal(h.commits[0]?.checkpoint?.emptyAutoContinued, undefined);
  }

  // assignment（原生）空收尾也自动续一次，续跑成功则返回正文
  const taskFirst = createMockHarness({ input: assignmentInput(), entries: () => entries });
  await taskFirst.run('run', { phase: 'run', sessionConversationId: TASK_CID, dmConversationId: 'dm-dev', startedAt: T0 });
  const taskRetryCp = taskFirst.commits[0]?.checkpoint as Record<string, unknown>;
  assert.equal(taskRetryCp.phase, 'run');
  assert.equal(taskRetryCp.emptyAutoContinued, true);
  assert.equal(taskRetryCp.emptyContinueAfterEntryId, 5);

  const taskSecond = createMockHarness({
    input: assignmentInput({ round: 0 }),
    entries: () => [
      { id: 7, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: '已修复完成。' }] },
      ...entries,
    ],
  });
  await taskSecond.run('run', taskRetryCp);
  assert.equal(taskSecond.submissions[0]?.requestId, taskEmptyContinueRequestId('t-empty-1', 0));
  assert.equal(taskSecond.commits[0]?.checkpoint?.phase, 'report');
  assert.equal(taskSecond.commits[0]?.checkpoint?.status, 'completed');
  assert.equal(taskSecond.commits[0]?.checkpoint?.result, '已修复完成。');

  // ACP 分身空收尾（completed + 空文本 + 无 error）也只续一次
  const acpCalls: string[] = [];
  const acpFirst = createMockHarness({
    input: subagentInput(),
    isAcp: true,
    runAcpSubagent: async (req) => {
      acpCalls.push(req.spec);
      return { status: 'completed', text: '' };
    },
  });
  await acpFirst.run('run', { phase: 'run', sessionConversationId: SUBAGENT_CID, startedAt: T0 });
  assert.equal(acpFirst.commits[0]?.checkpoint?.phase, 'run');
  assert.equal(acpFirst.commits[0]?.checkpoint?.emptyAutoContinued, true);

  const acpSecond = createMockHarness({
    input: subagentInput(),
    isAcp: true,
    runAcpSubagent: async (req) => {
      acpCalls.push(req.spec);
      return { status: 'completed', text: '' };
    },
  });
  await acpSecond.run('run', acpFirst.commits[0]?.checkpoint as Record<string, unknown>);
  assert.equal(acpCalls[1], EMPTY_FINAL_CONTINUE_PROMPT);
  assert.equal(acpSecond.commits[0]?.checkpoint?.phase, 'report');
  assert.equal(acpSecond.commits[0]?.checkpoint?.status, 'failed');
  assert.equal(acpSecond.commits[0]?.checkpoint?.error, EMPTY_FINAL_ERROR);

  // ACP failed（报错）不触发自动续跑
  const acpErr = createMockHarness({
    input: subagentInput(),
    isAcp: true,
    runAcpSubagent: async () => ({ status: 'failed', text: '', error: 'boom' }),
  });
  await acpErr.run('run', { phase: 'run', sessionConversationId: SUBAGENT_CID, startedAt: T0 });
  assert.equal(acpErr.commits[0]?.checkpoint?.phase, 'report');
  assert.equal(acpErr.commits[0]?.checkpoint?.status, 'failed');
  assert.equal(acpErr.commits[0]?.checkpoint?.error, 'boom');
});

test('真实 Harness：emptyAutoContinued 持久化后调度器自动重入 run 且只续一次', async () => {
  const db = freshLedger();
  seedRow(db, 'sa-harness-empty', 'subagent', 'queued');
  const calls: string[] = [];
  const delivered: Array<Record<string, unknown>> = [];
  const registry = createRegistry();
  const storage = new MemoryStorage();
  const durable = await Harness.open(
    storage,
    { models: () => ({}) as never, registry },
    ctx,
  );
  try {
    const owner = await durable.createConversation({ ownership: { kind: 'ownerless' } }, ctx);
    const cid = String(owner.id);
    const taskDef = defineWorkTask({
      now: () => T0,
      apply: (change) => applyWorkStatus(db, change),
      stampOpenColumns: () => undefined,
      createWorker: async () => ({ conversationId: cid }),
      abortWorker: async () => undefined,
      transcript: async () => [],
      session: {
        conversationBusy: async () => false,
        conversationById: async (id) => durable.conversation(conversationIdOf(id), ctx),
      },
      isAcpBot: () => true,
      runAcpSubagent: async (req) => {
        calls.push(req.spec);
        return { status: 'completed', text: '' };
      },
      delivery: {
        routine: async () => undefined,
        terminal: async (d) => { delivered.push(d as never); },
        cancel: async () => undefined,
      },
    });
    registry.install({ name: 'test-empty-final', tasks: [taskDef] } as never);
    const taskId = await durable.commit(
      async (tx) =>
        await tx.createTask(
          taskDef,
          {
            workId: 'sa-harness-empty',
            kind: 'subagent',
            title: '真实调度器空收尾',
            timeoutMin: 15,
            botId: 'dev',
            parentConversationId: cid,
            reusedConversationId: cid,
            spec: '原始任务书',
          },
          { ownership: { kind: 'conversation' }, conversationId: owner.id, background: true },
        ),
      ctx,
    );
    const settled = await durable.waitForTask(taskId, ctx);
    assert.equal(settled.state.outcome.status, 'completed');
    assert.equal(calls.length, 2, '原轮 1 次 + 自动续跑 1 次');
    assert.match(calls[0]!, /原始任务书/);
    assert.equal(calls[1], EMPTY_FINAL_CONTINUE_PROMPT);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]?.status, 'failed');
    assert.equal(delivered[0]?.result, '');
    assert.equal(delivered[0]?.error, EMPTY_FINAL_ERROR);
    const row = db.prepare('SELECT status, result, error FROM work_items WHERE id = ?').get('sa-harness-empty') as {
      status: string; result: string; error: string;
    };
    assert.deepEqual({ ...row }, { status: 'failed', result: '', error: EMPTY_FINAL_ERROR });
  } finally {
    await durable.close(ctx);
    db.close();
  }
});
