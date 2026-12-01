import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

/**
 * Worker-perspective task console (D111), now rendered as a **timeline** (see `lib/taskExecutionView`).
 *
 * Two things this pins, unchanged by the timeline rewrite:
 * 1. the Spec is what the **worker** was told — never the board row's `spec`. The old code deduped the worker's first
 *    instruction by exact text equality against that spec; the pair below is the real one from task `#tmw8n5wxtq3x`
 *    (executor self-made spec 2038 chars, board `spec` 1377 chars), so the equality test provably never fired;
 * 2. which instruction opens the round is decided **by id** (the backend's `specEntry`, keyed by task id), not by
 *    position in the window and not by text — the round's opener is marked「本轮开始」and every other instruction is
 *    a delegator message like any other.
 */
const {
  resolveExecutionTarget,
  isInstructionEntry,
  isTraceEntry,
  describeTraceKind,
  selectExecutionTimeline,
  describeSpecPanel,
  reconcileOptimistic,
} = await importWeb('lib/taskExecutionView');

type Entry = {
  id: string;
  role: string;
  text: string;
  direction?: 'request' | 'reply';
  ts?: number;
  thinking?: string;
  toolName?: string;
  failed?: boolean;
  error?: string;
  attachments?: unknown[];
};

const entry = (patch: Partial<Entry> & { id: string; role: Entry['role'] }): Entry => ({
  text: '',
  ts: 1700000000000,
  ...patch,
});

/** The delegator's original work order — must never be rendered by the worker console. */
const UPSTREAM_SPEC = '【工单 · UI bug 修复】admin 后台「接入应用密钥已生成」弹窗横向溢出\n\n## 现象\n用……';

/** The instruction the worker actually received (self-contained: the executor rewrote it). */
const WORKER_SPEC = '## 我的任务\n修掉 BotHandoffDialog 的 worker 视角问题：Spec 卡片要显示我自己收到的首条指令。';

const traceOf = (view: { rows: Array<{ entry: Entry }> }): Entry[] => view.rows.map((row) => row.entry);

const transcript = (): Entry[] => [
  entry({ id: '8306-1', role: 'bot-message', direction: 'request', text: WORKER_SPEC }),
  entry({ id: '8306-2', role: 'assistant', text: '先读组件，再抽纯函数。' }),
  entry({ id: '8306-3', role: 'tool', toolName: 'read', text: 'BotHandoffDialog.tsx 1-640' }),
  entry({ id: '8306-4', role: 'user', text: '顺带把测试补上。' }),
  entry({ id: '8306-5', role: 'assistant', text: '已完成。' }),
];

test('instruction entries: user input and bot requests only', () => {
  assert.equal(isInstructionEntry(entry({ id: 'a', role: 'user', text: 'x' })), true);
  assert.equal(isInstructionEntry(entry({ id: 'b', role: 'bot-message', direction: 'request', text: 'x' })), true);
  // A reply is the worker's own result coming back up the chain — it is not an instruction.
  assert.equal(isInstructionEntry(entry({ id: 'c', role: 'bot-message', direction: 'reply', text: 'x' })), false);
  assert.equal(isInstructionEntry(entry({ id: 'd', role: 'assistant', text: 'x' })), false);
});

test('spec comes from the transcript, never from the board row', () => {
  // The two texts really do differ by construction (this is why the old text comparison never matched).
  assert.notEqual(WORKER_SPEC, UPSTREAM_SPEC);

  const view = selectExecutionTimeline(transcript());
  assert.equal(view.spec, WORKER_SPEC, 'Spec = first instruction the worker received');
  assert.equal(view.roundStartId, '8306-1');
  assert.deepEqual(
    view.rows.filter((row) => row.roundStart).map((row) => row.entry.id),
    ['8306-1'],
    'the opener is the row carrying the 本轮开始 marker',
  );

  // A transcript that happens to echo the delegator's own spec still opens on that entry, once.
  const echoed = selectExecutionTimeline([
    entry({ id: 'echo-1', role: 'bot-message', direction: 'request', text: UPSTREAM_SPEC }),
    entry({ id: 'echo-2', role: 'assistant', text: 'ok' }),
  ]);
  assert.equal(echoed.spec, UPSTREAM_SPEC);
  assert.deepEqual(
    traceOf(echoed).map((e) => e.id),
    ['echo-1', 'echo-2'],
    'the opener stays in the timeline (it is the first thing the worker was told, in order)',
  );
});

test('both instructions are delegator messages; only the opener is marked as this round', () => {
  const view = selectExecutionTimeline(transcript());

  const delegators = view.rows.filter((row) => describeTraceKind(row.entry) === 'delegator');
  assert.deepEqual(
    delegators.map((row) => row.entry.id),
    ['8306-1', '8306-4'],
    'the spec and the later correction are the same kind of message: the delegator talking',
  );
  assert.deepEqual(
    delegators.filter((row) => row.roundStart).map((row) => row.entry.id),
    ['8306-1'],
    'only the round opener carries the marker; a later correction is an ordinary delegator message',
  );
  assert.equal(delegators[1]?.entry.text, '顺带把测试补上。');

  // Full shape with tool steps on (the prop is `ui.showTools`): every entry, in transcript order.
  assert.deepEqual(
    selectExecutionTimeline(transcript(), { showTools: true }).rows.map((row) => [row.entry.id, describeTraceKind(row.entry)]),
    [
      ['8306-1', 'delegator'],
      ['8306-2', 'message'],
      ['8306-3', 'tool'],
      ['8306-4', 'delegator'],
      ['8306-5', 'message'],
    ],
  );
});

test('the round opener is picked by id, not by text', () => {
  // A worker whose first instruction is a single character long and whose later correction repeats it verbatim:
  // a text-based marker would mark both or neither, an id-keyed one marks exactly the opener.
  const view = selectExecutionTimeline([
    entry({ id: 'p1', role: 'bot-message', direction: 'request', text: '继续' }),
    entry({ id: 'p2', role: 'assistant', text: '好的' }),
    entry({ id: 'p3', role: 'user', text: '继续' }),
  ]);
  assert.equal(view.spec, '继续');
  assert.equal(view.roundStartId, 'p1');
  assert.deepEqual(
    view.rows.filter((row) => row.roundStart).map((row) => row.entry.id),
    ['p1'],
    'the later identical instruction is a second message, not a second opener',
  );
  assert.deepEqual(traceOf(view).map((e) => e.id), ['p1', 'p2', 'p3'], 'neither message is dropped');
});

test('a historical row with only the executor dm still reads that dm', () => {
  // `assign_task` now opens a work-order session (`taskConversationId`). A row from before that, or one whose
  // session has not been created yet, still has only `conversationId`. Every read carries `?taskId=`.
  const task = { conversationId: '2448', taskConversationId: null, spec: UPSTREAM_SPEC };
  const target = resolveExecutionTarget(task);
  assert.deepEqual(target, { conversationId: '2448', source: 'executor-dm' });

  // The interval's first entry is the dispatch message, so the timeline opens on what the executor was told.
  const view = selectExecutionTimeline(transcript());
  assert.equal(view.spec, WORKER_SPEC);
  assert.equal(view.roundStartId, '8306-1');
  assert.equal(view.rows[0]?.entry.id, '8306-1');
  assert.equal(view.rows[1]?.entry.id, '8306-2');
  assert.equal(describeSpecPanel({ source: target.source, loading: false, spec: view.spec }), 'spec');
});

test('nothing started: no session and no conversation means the waiting empty state', () => {
  for (const task of [
    { conversationId: '', taskConversationId: '' },
    { conversationId: null, taskConversationId: null },
    {},
    null,
    undefined,
  ]) {
    const target = resolveExecutionTarget(task as never);
    assert.deepEqual(target, { conversationId: null, source: 'not-started' });
    assert.equal(describeSpecPanel({ source: target.source, loading: false, spec: '' }), 'waiting');
    // A transcript cannot smuggle the upstream spec into the card either.
    assert.equal(
      describeSpecPanel({ source: target.source, loading: false, spec: UPSTREAM_SPEC }),
      'waiting',
      'not-started wins over any spec text',
    );
    // Not even while entries load: waiting beats loading.
    assert.equal(describeSpecPanel({ source: target.source, loading: true, spec: WORKER_SPEC }), 'waiting');
  }
});

test('the work-order session wins over conversationId', () => {
  const target = resolveExecutionTarget({ conversationId: '2191', taskConversationId: '8306', spec: UPSTREAM_SPEC });
  assert.deepEqual(target, { conversationId: '8306', source: 'task-session' });
});

test('spec panel: loading is not an empty state', () => {
  assert.equal(describeSpecPanel({ source: 'task-session', loading: true, spec: '' }), 'loading');
  assert.equal(describeSpecPanel({ source: 'task-session', loading: false, spec: WORKER_SPEC }), 'spec');
  // Loaded but the transcript holds no instruction at all (truncated / legacy run).
  assert.equal(describeSpecPanel({ source: 'task-session', loading: false, spec: '   ' }), 'missing');
  // A task thread behaves like a worker once its entries are loaded.
  assert.equal(describeSpecPanel({ source: 'executor-dm', loading: false, spec: WORKER_SPEC }), 'spec');
});

test('trace keeps the existing display filters', () => {
  const entries = [
    entry({ id: 't1', role: 'tool', toolName: 'bash', text: '$ ls' }),
    entry({ id: 't2', role: 'assistant', text: '', thinking: '想一想' }),
    entry({ id: 't3', role: 'assistant', text: '', error: 'boom' }),
    entry({ id: 't4', role: 'note', text: '夹注' }),
  ];
  // Default settings hide tool steps; a thinking-only turn needs showThinking.
  assert.deepEqual(traceOf(selectExecutionTimeline(entries)).map((e) => e.id), ['t3']);
  assert.deepEqual(
    traceOf(selectExecutionTimeline(entries, { showTools: true, showThinking: true })).map((e) => e.id),
    ['t1', 't2', 't3'],
  );
  assert.equal(isTraceEntry(entry({ id: 'x', role: 'note', text: 'n' })), false);
});

test('optimistic delegator cards disappear once the real entry arrives', () => {
  const optimistic = [
    { id: 'local-1', text: '顺带把测试补上。', ts: 1 },
    { id: 'local-2', text: '还没到的一条', ts: 2 },
  ];
  const kept = reconcileOptimistic(optimistic, transcript());
  assert.deepEqual(
    kept.map((o) => o.id),
    ['local-2'],
    'only the delivered instruction is dropped from the optimistic list',
  );
  // Nothing loaded yet: nothing to reconcile.
  assert.deepEqual(reconcileOptimistic(optimistic, []).map((o) => o.id), ['local-1', 'local-2']);
  // A reply with the same text is not a delivery of an instruction.
  assert.deepEqual(
    reconcileOptimistic([{ id: 'local-3', text: '已完成。', ts: 3 }], transcript()).map((o) => o.id),
    ['local-3'],
  );
});
