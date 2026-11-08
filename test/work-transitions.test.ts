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
  // The convergence this step is about: the phases call transitions, they never touch the row directly.
  assert.doesNotMatch(assignment, /upsertTask/, 'no direct row write is left in assignment.ts');
  assert.doesNotMatch(assignment, /services\.db\b/, 'and no raw db handle either');
  // ...but they must still go through the transitions, one per phase.
  for (const call of ['markTaskRunning(', 'markTaskSettled(', 'markTaskCancelled(', 'markTaskFailed(']) {
    assert.ok(assignment.includes(`services.${call}`), `assignment.ts calls services.${call}…)`);
  }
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
