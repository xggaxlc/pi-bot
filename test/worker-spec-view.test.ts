import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

/**
 * Worker-perspective task console (D111).
 *
 * The dialog used to fill its Spec card with the board row's `spec` (the delegator's work order) and dedupe the
 * worker's own first instruction by exact text equality. The pair below is the real one from task `#tmw8n5wxtq3x`
 * (executor self-made spec 2038 chars, board `spec` 1377 chars), so the equality test provably never fired and the
 * first instruction showed up as a "mid-run addendum".
 */
const {
  resolveExecutionTarget,
  isInstructionEntry,
  isTraceEntry,
  describeTraceKind,
  selectExecutionView,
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

  const view = selectExecutionView(transcript());
  assert.equal(view.spec, WORKER_SPEC, 'Spec card = first instruction the worker received');
  assert.equal(view.handoffId, '8306-1');

  // Even if the text equality *would* have matched, the hand-off is still taken out exactly once.
  const echoed = selectExecutionView([
    entry({ id: 'echo-1', role: 'bot-message', direction: 'request', text: UPSTREAM_SPEC }),
    entry({ id: 'echo-2', role: 'assistant', text: 'ok' }),
  ]);
  assert.equal(echoed.spec, UPSTREAM_SPEC);
  assert.deepEqual(
    echoed.trace.map((e) => e.id),
    ['echo-2'],
  );
});

test('the first instruction is not an addendum; the second one still is', () => {
  const view = selectExecutionView(transcript());

  assert.equal(
    view.trace.some((e) => e.id === '8306-1'),
    false,
    'the hand-off entry must not render in the trace',
  );

  // Everything left that is an instruction is a genuine mid-run addendum.
  const addenda = view.trace.filter((e) => describeTraceKind(e) === 'addendum');
  assert.deepEqual(
    addenda.map((e) => e.id),
    ['8306-4'],
    'only the second request / user instruction is a 中途追加',
  );
  assert.equal(addenda[0]?.text, '顺带把测试补上。');

  // Full shape with tool steps on (the prop is `ui.showTools`): the only instruction left is the addendum.
  assert.deepEqual(
    selectExecutionView(transcript(), { showTools: true }).trace.map((e) => [e.id, describeTraceKind(e)]),
    [
      ['8306-2', 'message'],
      ['8306-3', 'tool'],
      ['8306-4', 'addendum'],
      ['8306-5', 'message'],
    ],
  );
});

test('hand-off is excluded by position, not by text', () => {
  // A worker whose first instruction is a single character long and whose later addendum repeats it verbatim:
  // text-based dedupe would keep both or drop both, position-based keeps the addendum.
  const view = selectExecutionView([
    entry({ id: 'p1', role: 'bot-message', direction: 'request', text: '继续' }),
    entry({ id: 'p2', role: 'assistant', text: '好的' }),
    entry({ id: 'p3', role: 'user', text: '继续' }),
  ]);
  assert.equal(view.spec, '继续');
  assert.deepEqual(
    view.trace.map((e) => e.id),
    ['p2', 'p3'],
    'the later identical instruction survives: it was sent twice',
  );
});

test('a historical row with only the executor dm still reads that dm', () => {
  // `assign_task` now opens a work-order session (`taskConversationId`). A row from before that, or one whose
  // session has not been created yet, still has only `conversationId`. Every read carries `?taskId=`.
  const task = { conversationId: '2448', taskConversationId: null, spec: UPSTREAM_SPEC };
  const target = resolveExecutionTarget(task);
  assert.deepEqual(target, { conversationId: '2448', source: 'executor-dm' });

  // The interval's first entry is the dispatch message, so the Spec card shows what the executor was told and the
  // trace starts after it — same shape a worker conversation produces.
  const view = selectExecutionView(transcript());
  assert.equal(view.spec, WORKER_SPEC);
  assert.equal(view.handoffId, '8306-1');
  assert.equal(view.trace[0].id, '8306-2');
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
  assert.deepEqual(
    selectExecutionView(entries).trace.map((e) => e.id),
    ['t3'],
  );
  assert.deepEqual(
    selectExecutionView(entries, { showTools: true, showThinking: true }).trace.map((e) => e.id),
    ['t1', 't2', 't3'],
  );
  assert.equal(isTraceEntry(entry({ id: 'x', role: 'note', text: 'n' })), false);
});

test('optimistic addendum cards disappear once the real entry arrives', () => {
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

test('spec panel: load error is not the missing-trace empty state', () => {
  assert.equal(
    describeSpecPanel({ source: 'task-session', loading: false, spec: '', error: true }),
    'error',
    'error beats missing',
  );
  assert.equal(
    describeSpecPanel({ source: 'task-session', loading: false, spec: WORKER_SPEC, error: true }),
    'error',
    'error also beats a leftover spec string',
  );
  assert.equal(
    describeSpecPanel({ source: 'task-session', loading: true, spec: '', error: true }),
    'loading',
    'retrying (loading) beats a previous error',
  );
  assert.equal(
    describeSpecPanel({ source: 'not-started', loading: false, spec: '', error: true }),
    'waiting',
    'not-started still wins',
  );
});
