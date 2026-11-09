import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// In-process server + throwaway data dir; no listener, no network (same harness as `topics.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-work-transitions-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { createAssignmentTask } = await import('../src/runtime/assignment.js');
const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');

const ctx = BACKGROUND_CONTEXT;

/** Real bots, so the phases can resolve a target dm the way production does (they are never modelled here). */
const noModel = { provider: 'nope', modelId: 'nope' };
const delegatorBot = platform.store.createBot({ name: 'TRANS-PM', model: noModel });
const executorBot = platform.store.createBot({ name: 'TRANS-DEV', model: noModel });
const delegatorDm = String((await platform.ensureDmThread(delegatorBot.id)).id);
const executorDm = String((await platform.ensureDmThread(executorBot.id)).id);

/** The real `PluginServices` and the real phases: these tests exercise the production write path, not a stub of it. */
const services = (platform as unknown as { services: never }).services;
const definition = createAssignmentTask(services).definition;
const phases = definition.phases;

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (relative: string): string => fs.readFileSync(path.join(ROOT, relative), 'utf8');

/** The text of every call to `name(` in `source`, with its parentheses balanced. */
function calls(source: string, name: string): string[] {
  const found: string[] = [];
  let from = 0;
  for (;;) {
    const at = source.indexOf(name, from);
    if (at < 0) return found;
    let depth = 0;
    let end = at + name.length - 1; // on the '('
    for (; end < source.length; end += 1) {
      if (source[end] === '(') depth += 1;
      else if (source[end] === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    found.push(source.slice(at, end + 1));
    from = end + 1;
  }
}

/** The body of one method of `WorkService`: from its signature to the brace that closes it. */
function methodBody(source: string, name: string): string {
  const at = source.search(new RegExp(`\\n  (?:async )?${name}\\(`));
  if (at < 0) return '';
  const open = source.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(at, i + 1);
    }
  }
  return '';
}

type Row = Parameters<typeof platform.db.upsertTask>[0];

const boardRow = (overrides: Partial<Row> = {}): Row => ({
  id: `ttransition-${Math.random().toString(36).slice(2, 8)}`,
  title: 'transition',
  spec: 'spec',
  priority: 'normal',
  status: 'running',
  fromBotId: 'boss',
  fromConversationId: '1',
  toBotId: 'worker',
  conversationId: null,
  runtimeTaskId: null,
  depth: 1,
  progress: '已派发，等待接单',
  result: '',
  error: '',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  completedAt: null,
  ...overrides,
});

/**
 * A `TaskRuntime` stand-in. The phases only ever use it to commit a checkpoint and to reach a conversation, so the
 * stub records the first and scripts the second — the row writes themselves go through the **real** `PluginServices`.
 */
function fakeRuntime(options: {
  runtimeTaskId?: number;
  missingConversations?: boolean;
  submitted?: Array<{ conversationId: number; draft: Record<string, unknown> }>;
}) {
  const submitted = options.submitted ?? [];
  const commits: unknown[] = [];
  return {
    commits,
    submitted,
    runtime: {
      taskId: options.runtimeTaskId ?? 424242,
      now: () => Date.now(),
      signal: new AbortController().signal,
      commit: async (change: () => unknown) => {
        commits.push(await change());
      },
      sleepUntil: async (until: number, checkpoint: unknown) => {
        commits.push({ status: 'sleeping', until, checkpoint });
      },
      setTimer: () => () => undefined,
      conversation: async (id: number) => {
        if (options.missingConversations) return undefined;
        return {
          submit: async (draft: Record<string, unknown>) => {
            submitted.push({ conversationId: id, draft });
            return {};
          },
        };
      },
    },
  };
}

const assignmentInput = (taskId: string) => ({
  taskId,
  title: '迁移用例',
  spec: 'spec',
  fromBotId: delegatorBot.id,
  fromConversationId: delegatorDm,
  timeoutMin: 180,
});

/** Record every row write plus everything the platform publishes while `body` runs. */
async function withSpies(
  body: () => Promise<void>,
): Promise<{ writes: Row[]; events: Array<{ type: string; data?: { id?: string; status?: string } }> }> {
  const writes: Row[] = [];
  const events: Array<{ type: string; data?: { id?: string; status?: string } }> = [];
  const original = platform.db.upsertTask.bind(platform.db);
  // SAFETY: the transitions go through `this.deps.db`, which is this very object, so the spy sees every write.
  (platform.db as unknown as { upsertTask: (next: Row) => Row }).upsertTask = (next: Row) => {
    writes.push(next);
    return original(next);
  };
  const stop = platform.events.subscribe((event) => events.push(event as never));
  try {
    await body();
  } finally {
    (platform.db as unknown as { upsertTask: typeof original }).upsertTask = original;
    stop();
  }
  return { writes, events };
}

/** Timestamps are the only volatile fields; everything else must match field for field. */
function normalize(row: Row): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries({ ...row, updatedAt: '<t>' })) {
    // Rows read back from the db carry optional columns as explicit `undefined`; a `null` in one place and a missing
    // key in the other is not a behaviour difference.
    if (value === undefined) continue;
    out[key] = key === 'completedAt' && typeof value === 'number' ? '<t>' : value;
  }
  return out;
}

/** Comments mention the harness; only code references matter. */
const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

/** Run one transition and return the row it left behind (and how many times it wrote). */
function transition(call: (services: unknown) => void, row: Row, expectWrites = 1): Row {
  platform.db.upsertTask(row);
  const writes: Row[] = [];
  const original = platform.db.upsertTask.bind(platform.db);
  // SAFETY: the transitions go through `this.deps.db`, which is this very object, so the spy sees every write.
  (platform.db as unknown as { upsertTask: (next: Row) => Row }).upsertTask = (next: Row) => {
    writes.push(next);
    return original(next);
  };
  try {
    call((platform as unknown as { services: unknown }).services);
  } finally {
    (platform.db as unknown as { upsertTask: typeof original }).upsertTask = original;
  }
  assert.equal(writes.length, expectWrites, 'a transition writes the row exactly once — or not at all');
  return writes[0] ?? row;
}

test('assignment.ts no longer writes the board row itself (D48 step 2)', () => {
  const assignment = read('src/runtime/assignment.ts');
  // Shape guard only (`work-transitions` behaviour tests below are what pin the consequences): the convergence this
  // step is about is that the phases call transitions and never touch the row directly.
  assert.doesNotMatch(assignment, /upsertTask/, 'no direct row write is left in assignment.ts');
  assert.doesNotMatch(assignment, /services\.db\b/, 'and no raw db handle either');
  // ...but they must still go through the transitions, one per phase.
  for (const call of ['markTaskRunning(', 'markTaskSettled(', 'markTaskCancelled(', 'markTaskFailed(']) {
    assert.ok(assignment.includes(`services.${call}`), `assignment.ts calls services.${call}…)`);
  }
});

// ---------------------------------------------------------------- the behaviour behind D48 step 2
// The source-text checks above only say "the code looks like this". These three drive the **real** phases against the
// real `PluginServices` and assert what the convergence actually buys: a row write the board hears about, and the
// transitions' own guards applying to a phase's write.

test('report 阶段的行写入走 Work 迁移：字段、板子事件、派单方回执三处一致', async () => {
  const row = boardRow({
    id: 'ttransition-report-1',
    status: 'running',
    progress: '执行中',
    fromBotId: delegatorBot.id,
    fromConversationId: delegatorDm,
    toBotId: executorBot.id,
    conversationId: executorDm,
  });
  platform.db.upsertTask(row);
  const submitted: Array<{ conversationId: number; draft: Record<string, unknown> }> = [];

  const { writes, events } = await withSpies(async () => {
    await phases.report(
      {
        input: assignmentInput(row.id),
        state: {
          phase: 'report',
          checkpoint: { phase: 'report', conversationId: executorDm, answer: '', status: 'failed' },
        },
      } as never,
      fakeRuntime({ submitted }).runtime as never,
      ctx,
    );
  });

  assert.equal(writes.length, 1, 'report writes the row exactly once — through the transition, not around it');
  const saved = platform.db.getTask(row.id)!;
  assert.equal(saved.status, 'failed');
  assert.equal(saved.progress, '执行中断或失败');
  assert.equal(saved.error, '运行未产出结果');
  assert.equal(typeof saved.completedAt, 'number');
  assert.equal(saved.runtimeTaskId, '424242', 'the settle carries the harness task id');

  // The board only learns about a row write through the bus. A `db.upsertTask` straight from the phase would be silent,
  // so the UI would keep showing 执行中 until someone reloaded — that is the regression this pins.
  const mine = events.filter((event) => event.type === 'task' && event.data?.id === row.id);
  assert.equal(mine.length, 1, 'the board hears about the write exactly once');
  assert.equal(mine[0]!.data?.status, 'failed');

  // The delegator's receipt is written from the same transition: one input into its own dm...
  const receipt = submitted.find((item) => item.conversationId === Number(delegatorDm));
  assert.ok(receipt, 'the delegator was woken up');
  assert.equal(receipt!.draft.type, 'input');
  const entry = receipt!.draft.entry as { kind: string; data: Record<string, unknown> };
  assert.equal(entry.kind, 'app.bot-message');
  assert.equal(entry.data.direction, 'reply', 'the answer comes back as a reply, not as another request');
  assert.equal(entry.data.taskId, row.id);
  assert.equal(entry.data.from, executorBot.id, 'attributed to the executor, structurally');
  assert.equal(entry.data.to, delegatorBot.id);
  assert.match(String(entry.data.text), /未完成/, 'a failed task is reported as unfinished, not as a result');

  // ...plus a display-only copy in the task's own conversation, so its dm shows where the answer went.
  const copy = submitted.find((item) => item.conversationId === Number(executorDm));
  assert.ok(copy, 'the task’s own conversation keeps a copy');
  assert.equal(copy!.draft.type, 'write', 'and it never wakes anybody');
});

test('abort 阶段保留 cancelTask 写下的具体进度，并广播已取消', async () => {
  // `cancelTask` annotates the row after `abortTask` returns, and the harness may invoke this phase after that write.
  const row = boardRow({
    id: 'ttransition-abort-1',
    status: 'cancelled',
    progress: '已取消（排队中的派发已撤回）',
    fromBotId: delegatorBot.id,
    fromConversationId: delegatorDm,
    toBotId: executorBot.id,
    conversationId: executorDm,
  });
  platform.db.upsertTask(row);
  const submitted: Array<{ conversationId: number; draft: Record<string, unknown> }> = [];

  const { writes, events } = await withSpies(async () => {
    await definition.abort(
      { input: assignmentInput(row.id), state: { phase: 'abort' } } as never,
      fakeRuntime({ submitted }).runtime as never,
      ctx,
    );
  });

  assert.equal(writes.length, 1);
  const saved = platform.db.getTask(row.id)!;
  assert.equal(saved.status, 'cancelled');
  assert.equal(
    saved.progress,
    '已取消（排队中的派发已撤回）',
    'the specific line cancelTask wrote survives — flattening it would lose whether the hand-off was withdrawn',
  );
  assert.equal(typeof saved.completedAt, 'number');
  assert.equal(events.filter((event) => event.type === 'task' && event.data?.id === row.id && event.data?.status === 'cancelled').length, 1);

  // A note, not an input: the delegator must be able to read it without being woken for work that will never happen.
  const note = submitted.find((item) => item.conversationId === Number(delegatorDm));
  assert.ok(note, 'the delegator is told about the cancellation');
  assert.equal(note!.draft.type, 'write');
  const entry = note!.draft.entry as { kind: string; data: { text: string } };
  assert.equal(entry.kind, 'app.note');
  assert.match(entry.data.text, /已取消/);
});

test('run 阶段抛错：迁移的终态守卫让已完成的行不被改写', async () => {
  const row = boardRow({
    id: 'ttransition-run-1',
    status: 'completed',
    progress: '已完成',
    result: '上一步的结论',
    fromBotId: delegatorBot.id,
    fromConversationId: delegatorDm,
    toBotId: executorBot.id,
    conversationId: executorDm,
    completedAt: Date.now(),
  });
  platform.db.upsertTask(row);

  const { writes } = await withSpies(async () => {
    await assert.rejects(
      () =>
        phases.run(
          {
            input: assignmentInput(row.id),
            state: { phase: 'run', checkpoint: { phase: 'run', conversationId: executorDm, startedAt: Date.now() } },
          } as never,
          // The conversation is gone: the phase throws, which is what `failBoard` handles for the row.
          fakeRuntime({ missingConversations: true }).runtime as never,
          ctx,
        ),
      /任务会话丢失/,
    );
  });

  assert.equal(writes.length, 0, 'a terminal row is left alone — the transition’s guard is what makes that true');
  const saved = platform.db.getTask(row.id)!;
  assert.equal(saved.status, 'completed', 'a late failure does not resurrect a finished task as failed');
  assert.equal(saved.progress, '已完成');
  assert.equal(saved.error, '');
  assert.equal(saved.result, '上一步的结论');
});

test('each transition writes exactly its own fields — nothing more, nothing less', () => {
  const pending = boardRow({ status: 'queued', progress: '已派发，等待接单' });
  type Services = {
    markTaskRunning: (id: string, i: { conversationId: string }) => void;
    markTaskSettled: (id: string, i: { status: string; answer: string; runtimeTaskId: string; error?: string }) => void;
    markTaskCancelled: (id: string) => void;
    markTaskFailed: (id: string, phase: 'open' | 'run', error: unknown) => void;
  };
  const via = (call: (s: Services) => void, row: Row, expectWrites = 1): Row =>
    transition((s) => call(s as Services), row, expectWrites);

  // open: conversationId + updatedAt. No status, no completedAt.
  const running = via((s) => s.markTaskRunning(pending.id, { conversationId: '99' }), pending);
  assert.deepEqual(normalize(running), normalize({ ...pending, conversationId: '99' }));

  // report: status/result/progress(conditional)/error(conditional)/completedAt/updatedAt/runtimeTaskId.
  const settled = via(
    (s) => s.markTaskSettled(running.id, { status: 'completed', answer: 'the answer', runtimeTaskId: '4242' }),
    { ...running, updatedAt: 1_700_000_000_000 },
  );
  assert.deepEqual(
    normalize(settled),
    normalize({
      ...running,
      status: 'completed',
      result: 'the answer',
      progress: '已完成',
      error: '',
      completedAt: Date.now(),
      runtimeTaskId: '4242',
    }),
  );

  // A failed settle updates progress to error/default message and fills default error, never leaving running progress.
  const failedSettle = via(
    (s) => s.markTaskSettled(running.id, { status: 'failed', answer: '', runtimeTaskId: '4243' }),
    { ...running, status: 'running', progress: '后台执行中', error: '' },
  );
  assert.deepEqual(
    normalize(failedSettle),
    normalize({
      ...running,
      status: 'failed',
      result: '',
      progress: '执行中断或失败',
      error: '运行未产出结果',
      completedAt: Date.now(),
      runtimeTaskId: '4243',
    }),
  );

  // A failed settle with existing error uses that error for progress.
  const failedSettleWithExistingError = via(
    (s) => s.markTaskSettled(running.id, { status: 'failed', answer: '', runtimeTaskId: '4244' }),
    { ...running, status: 'running', progress: '后台执行中', error: '模型调用超限' },
  );
  assert.deepEqual(
    normalize(failedSettleWithExistingError),
    normalize({
      ...running,
      status: 'failed',
      result: '',
      progress: '模型调用超限',
      error: '模型调用超限',
      completedAt: Date.now(),
      runtimeTaskId: '4244',
    }),
  );

  // A failed settle with input error uses input.error.
  const failedSettleWithInputError = via(
    (s) => s.markTaskSettled(running.id, { status: 'failed', answer: '', runtimeTaskId: '4245', error: '指定失败原因' }),
    { ...running, status: 'running', progress: '后台执行中', error: '' },
  );
  assert.deepEqual(
    normalize(failedSettleWithInputError),
    normalize({
      ...running,
      status: 'failed',
      result: '',
      progress: '指定失败原因',
      error: '指定失败原因',
      completedAt: Date.now(),
      runtimeTaskId: '4245',
    }),
  );

  // A timeout settle updates progress and fills default error.
  const timeoutSettle = via(
    (s) => s.markTaskSettled(running.id, { status: 'timeout', answer: '', runtimeTaskId: '4246' }),
    { ...running, status: 'running', progress: '后台执行中', error: '' },
  );
  assert.deepEqual(
    normalize(timeoutSettle),
    normalize({
      ...running,
      status: 'timeout',
      result: '',
      progress: '执行超时',
      error: '任务执行超时',
      completedAt: Date.now(),
      runtimeTaskId: '4246',
    }),
  );

  // abort: no result, no error, no runtimeTaskId.
  const cancelled = via((s) => s.markTaskCancelled(running.id), { ...running, status: 'running', result: '' });
  assert.deepEqual(
    normalize(cancelled),
    normalize({ ...running, status: 'cancelled', progress: '已取消', completedAt: Date.now(), result: '' }),
  );

  // ...unless `cancelTask` already wrote a specific line: that one survives.
  const annotated = via((s) => s.markTaskCancelled(running.id), {
    ...running,
    status: 'cancelled',
    progress: '已取消（排队中的派发已撤回）',
  });
  assert.deepEqual(
    normalize(annotated),
    normalize({ ...running, status: 'cancelled', progress: '已取消（排队中的派发已撤回）', completedAt: Date.now() }),
  );

  // A failed phase: no result, no runtimeTaskId.
  const failed = via((s) => s.markTaskFailed(running.id, 'run', new Error('boom')), { ...running, status: 'running' });
  assert.deepEqual(
    normalize(failed),
    normalize({
      ...running,
      status: 'failed',
      progress: '失败（run 阶段）',
      error: 'boom',
      completedAt: Date.now(),
    }),
  );

  // Terminal rows are left alone: not even a rewrite.
  const untouched = via(
    (s) => s.markTaskFailed(running.id, 'run', new Error('late')),
    { ...running, status: 'completed' },
    0,
  );
  assert.deepEqual(untouched, { ...running, status: 'completed' });
});

test('row writes never happen inside a harness commit (the two-connection deadlock rule)', () => {
  const assignment = read('src/runtime/assignment.ts');
  const commits = calls(assignment, 'runtime.commit(');
  assert.ok(commits.length >= 3, `assignment.ts still commits checkpoints (found ${commits.length})`);
  for (const commit of commits) {
    assert.doesNotMatch(commit, /services\.markTask/, 'a transition is never called inside a runtime.commit block');
    assert.doesNotMatch(commit, /services\.updateTaskProgress/, 'and neither is updateTaskProgress');
  }
  // The other half of the rule: a *transition* cannot reach the harness, so even a future call from inside a commit
  // cannot wait on the storage lock the commit holds. Only the row writers are checked — the methods that do talk to
  // the harness (`messageTask`, `messageWorker`, `finishTask`, `postWorkerDone`, `cancelTask`) are not transitions and
  // are never called from inside a commit.
  const work = read('src/runtime/work.ts');
  const transitions = ['updateTaskProgress', 'markInterrupted', 'markRunning', 'attachTaskWorker', 'announceTask', 'markSettled', 'markCancelled', 'markFailed'];
  for (const name of transitions) {
    const body = stripComments(methodBody(work, name));
    assert.ok(body.length > 0, `${name} is where this test expects it`);
    for (const forbidden of ['deps.harness', 'harness(', '.commit(', 'runtime.']) {
      assert.ok(!body.includes(forbidden), `${name} never references ${forbidden}`);
    }
  }
});
