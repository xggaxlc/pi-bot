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
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
type WorkTask = import('../src/runtime/work-task.js').WorkTask;

const ctx = BACKGROUND_CONTEXT;

/** Real bots, so the phases can resolve a target dm the way production does (they are never modelled here). */
const noModel = { provider: 'nope', modelId: 'nope' };
const delegatorBot = platform.store.createBot({ name: 'TRANS-PM', model: noModel });
const executorBot = platform.store.createBot({ name: 'TRANS-DEV', model: noModel });
const delegatorDm = String((await platform.ensureDmThread(delegatorBot.id)).id);
const executorDm = String((await platform.ensureDmThread(executorBot.id)).id);

/** The real `PluginServices` and the real `app.work` phases: these tests exercise the production write path, not a stub of it. */
const services = (platform as unknown as { services: never }).services;
const definition = (platform as unknown as { workTask: WorkTask }).workTask.definition;
const phases = definition.phases;

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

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
  startedAt: null,
  // The two continuation columns (D146). `toTask()` always returns them, so the expected literals carry them too.
  failureReason: '',
  resumeRound: 0,
  ...overrides,
});

/**
 * A `TaskRuntime` stand-in. The phases only ever use it to commit a checkpoint and to reach a conversation, so the
 * stub records the first and scripts the second — the row writes themselves go through the **real** `PluginServices`.
 */
function fakeRuntime(
  options: {
    runtimeTaskId?: number;
    missingConversations?: boolean;
    submitted?: Array<{ conversationId: number; draft: Record<string, unknown> }>;
  } = {},
) {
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
  workId: taskId,
  kind: 'assignment' as const,
  title: '迁移用例',
  spec: 'spec',
  fromBotId: delegatorBot.id,
  originConversationId: delegatorDm,
  executorBotId: executorBot.id,
  timeoutMin: 180,
});

async function conversationEntries(conversationId: string) {
  const conv = await platform.harnessInstance.conversation(conversationIdOf(conversationId), ctx);
  if (!conv) return [];
  const page = await conv.entries({ order: 'ascending' }, 200, undefined, ctx);
  return page.items;
}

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

// ---------------------------------------------------------------- 真实的行写入计数

/** 一条真的被送到 SQLite 的 `work_items` 写语句（`SET` 子句拆成列名）。 */
type RowWrite = { kind: 'update' | 'insert'; columns: string[]; sql: string };

/** 行身份列：轮内被写一次就说明有人把整行写回去了（重建一行 / 整行 upsert）。 */
const IDENTITY_COLUMNS = new Set([
  'id',
  'kind',
  'title',
  'spec',
  'created_at',
  'owner_bot_id',
  'executor_bot_id',
  'origin_conversation_id',
  'priority',
]);

/**
 * 数一条相位到底写了几次看板行 —— 在**驱动层**数，不在 API 层数。
 *
 * 重构后相位不再走 `db.upsertTask`：终态是 `applyWorkStatus` 的一条 CAS UPDATE，板面文案是
 * `setWorkItemProgress` 的一条单列 UPDATE，回执记账又是几条 `meta` / `delivered_at`。只盯 `upsertTask`
 * 这个函数会读到 0（旧断言就是这么静默失效的），所以把真的送到 SQLite 的 `work_items` 写语句截下来分类。
 */
async function captureRowWrites(sink: RowWrite[], body: () => Promise<void>): Promise<void> {
  const raw = (platform.db as unknown as { db: { prepare: (sql: string) => unknown } }).db;
  const original = raw.prepare.bind(raw);
  raw.prepare = ((sql: string) => {
    const write = rowWriteOf(sql);
    if (write) sink.push(write);
    return original(sql);
  }) as typeof raw.prepare;
  try {
    await body();
  } finally {
    raw.prepare = original as typeof raw.prepare;
  }
}

/** `UPDATE work_items SET …` / `INSERT INTO work_items …` 才算是行写入；其它语句（读、事件表）返回 `undefined`。 */
function rowWriteOf(sql: string): RowWrite | undefined {
  const update = /^\s*UPDATE\s+work_items\s+SET\s+([\s\S]*?)\s+WHERE\s/i.exec(sql);
  if (update) {
    const columns = splitTopLevel(update[1]!).map(assignedColumnOf).filter((column) => column !== '');
    return { kind: 'update', columns, sql };
  }
  if (/^\s*INSERT\s+(?:OR\s+(?:IGNORE|REPLACE)\s+)?INTO\s+work_items\b/i.test(sql)) {
    return { kind: 'insert', columns: ['*'], sql };
  }
  return undefined;
}

function assignedColumnOf(assignment: string): string {
  const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(assignment);
  return match ? match[1]!.toLowerCase() : '';
}

/** 按顶层逗号切 `SET` 子句：`json_set(COALESCE(meta, '{}'), '$.receipt', ?)` 里的逗号不算。 */
function splitTopLevel(clause: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let quote: string | undefined;
  for (const char of clause) {
    if (quote !== undefined) {
      current += char;
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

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

// （已删掉一条源码形状守卫：「assignment.ts 里不许出现 upsertTask / services.db，且四个迁移的名字要以
//  `services.markTaskXxx(` 的字样出现」。它只能证明源码长得像这么回事：任何等价写法 —— 解构后改名
//  `const { markTaskSettled } = services`、`services.db['upsertTask']`、把写入抽进一个 helper —— 都能
//  绕过它而行为一点没变。这条规则真正可观测的后果由下面三条真跑 phase 的用例守住：行写入恰好一次、
//  board 通过事件听见、字段 exactly 是那个迁移写的（多一个少一个都红）。留着文本扫描只会让人以为
//  「改名就安全了」，比没有更糟。)

// ---------------------------------------------------------------- the behaviour behind D48 step 2
// These three drive the **real** phases against the real `PluginServices` and assert what the convergence actually
// buys: a row write the board hears about, and the transitions' own guards applying to a phase's write.

test('report 阶段的行写入走 app.work 账本与交付：字段、板子事件、派单方回执三处一致', async () => {
  const row = boardRow({
    id: 'ttransition-report-1',
    status: 'running',
    progress: '执行中',
    fromBotId: delegatorBot.id,
    fromConversationId: delegatorDm,
    toBotId: executorBot.id,
    conversationId: executorDm,
    taskConversationId: executorDm,
    runtimeTaskId: '424242',
  });
  platform.db.upsertTask(row);
  const beforeDelegator = (await conversationEntries(delegatorDm)).length;
  const beforeExecutor = (await conversationEntries(executorDm)).length;

  const rowWrites: RowWrite[] = [];
  const { events } = await withSpies(async () => {
    await captureRowWrites(rowWrites, async () => {
      await phases.report(
        {
          input: assignmentInput(row.id),
          state: {
            phase: 'report',
            checkpoint: {
              phase: 'report',
              workerConversationId: executorDm,
              dmConversationId: executorDm,
              result: '',
              error: '运行未产出结果',
              failureReason: '',
              status: 'failed',
            },
          },
        } as never,
        fakeRuntime().runtime as never,
        ctx,
      );
    });
  });

  // 「一轮只写一次行」的等价断言（原断言 `writes.length === 1` 数的是 `db.upsertTask` 的调用，重构后相位不走
  // 它，读到永远是 0）。一条轮次在账本架构里真的会写几条语句，但**板面状态只能由那条 CAS 迁移进来一次**，
  // 其余只能是单列 progress 与回执记账 —— 这就是「through the transition, not around it」现在的可测形式。
  const statusWrites = rowWrites.filter((write) => write.columns.includes('status'));
  assert.equal(statusWrites.length, 1, '一轮只有一条语句写 status：终态只从 CAS 迁移进来一次');
  assert.match(
    statusWrites[0]!.sql,
    /WHERE[\s\S]*\bstatus\s*=\s*\?/i,
    '写 status 的那条就是 CAS 迁移（from 在 WHERE 里），不是整行覆盖',
  );
  assert.equal(
    rowWrites.filter((write) => write.kind === 'insert').length,
    0,
    '相位不新建行，也不整行 upsert 回看板',
  );
  assert.deepEqual(
    rowWrites.filter((write) => write.columns.some((column) => IDENTITY_COLUMNS.has(column))),
    [],
    '行身份列（id / kind / title / …）在轮内一个字不改',
  );
  assert.equal(
    rowWrites.filter((write) => write.columns.includes('progress')).length,
    1,
    '板面文案是一条单列 progress UPDATE，不跟着 status 一起写回去',
  );

  const saved = platform.db.getTask(row.id)!;
  assert.equal(saved.status, 'failed');
  assert.equal(saved.progress, '运行未产出结果');
  assert.equal(saved.error, '运行未产出结果');
  assert.equal(typeof saved.completedAt, 'number');
  assert.equal(saved.runtimeTaskId, '424242', 'the settle carries the harness task id');

  const mine = events.filter((event) => event.type === 'task' && event.data?.id === row.id);
  assert.equal(mine.length, 1, 'the board hears about the write once');
  assert.equal(mine[0]!.data?.status, 'failed');

  // The delegator's receipt is written from the same transition: one input into its own dm...
  const delegatorAdded = (await conversationEntries(delegatorDm)).slice(beforeDelegator);
  const receipt = delegatorAdded.find((item) => item.kind === 'app.bot-message');
  assert.ok(receipt, 'the delegator was woken up');
  const data = receipt!.data as Record<string, unknown>;
  assert.equal(data.direction, 'reply', 'the answer comes back as a reply, not as another request');
  assert.equal(data.taskId, row.id);
  assert.equal(data.from, executorBot.id, 'attributed to the executor, structurally');
  assert.equal(data.to, delegatorBot.id);
  assert.match(String(data.text), /未完成/, 'a failed task is reported as unfinished, not as a result');

  // ...plus a display-only delivery card in the executor dm. The work itself stays in the work-order session.
  const executorAdded = (await conversationEntries(executorDm)).slice(beforeExecutor);
  const copy = executorAdded.find((item) => item.kind === 'app.task-card');
  assert.ok(copy, 'the executor dm keeps a delivery card');
  const card = copy!.data as { phase?: string; direction?: string };
  assert.equal(card.direction, 'inbound');
  assert.equal(card.phase, 'delivered');
});

test('abort 阶段写入已取消并广播事件，同时向派单方投递 app.note', async () => {
  const row = boardRow({
    id: 'ttransition-abort-1',
    status: 'running',
    progress: '执行中',
    fromBotId: delegatorBot.id,
    fromConversationId: delegatorDm,
    toBotId: executorBot.id,
    conversationId: executorDm,
    taskConversationId: executorDm,
  });
  platform.db.upsertTask(row);
  const beforeDelegator = (await conversationEntries(delegatorDm)).length;

  const { events } = await withSpies(async () => {
    await definition.abort(
      {
        input: assignmentInput(row.id),
        state: {
          phase: 'run',
          checkpoint: {
            phase: 'run',
            sessionConversationId: executorDm,
            dmConversationId: executorDm,
            startedAt: Date.now(),
          },
        },
      } as never,
      fakeRuntime().runtime as never,
      ctx,
    );
  });

  const saved = platform.db.getTask(row.id)!;
  assert.equal(saved.status, 'cancelled');
  assert.equal(saved.progress, '已取消');
  assert.equal(typeof saved.completedAt, 'number');
  assert.equal(events.filter((event) => event.type === 'task' && event.data?.id === row.id && event.data?.status === 'cancelled').length, 1);

  // A note, not an input: the delegator must be able to read it without being woken for work that will never happen.
  const delegatorAdded = (await conversationEntries(delegatorDm)).slice(beforeDelegator);
  const note = delegatorAdded.find((item) => item.kind === 'app.note');
  assert.ok(note, 'the delegator is told about the cancellation');
  assert.match(String((note!.data as { text?: string }).text ?? ''), /已取消/);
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
            state: {
              phase: 'run',
              checkpoint: { phase: 'run', sessionConversationId: executorDm, dmConversationId: executorDm, startedAt: Date.now() },
            },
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
  // It also names the failure `unknown` (D146): a settled failure without a named reason still needs a value, so the
  // UI can tell it apart from a row that was never settled.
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
      failureReason: 'unknown',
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
      failureReason: 'unknown',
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
      failureReason: 'unknown',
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

test('行写入只碰 db：迁移方法不 commit 也不读会话（两连接死锁规则的运行时一半）', () => {
  // 原先是扫 `work.ts` 的源码文本（每条迁移方法里不许出现 `.commit(` / `deps.harness` / `runtime.`）。
  // 这半条能改成行为：把真 harness 的 commit/snapshot 包一层计数器，然后真的调每一个行写入方法。
  // 迁移一旦开始碰 harness（在别人持锁时 commit = 自锁，或者顺手读一下会话），记录就不再为空。
  // 「assignment.ts 的 runtime.commit 块里不许调迁移」那半条仍只是文本扫描，已删（见上一条注释）：
  // 它的后果（真锁冲突）由真跑 phase + 真 harness 的用例（worker-execution / dialog-batch3 系列）覆盖。
  const harness = platform.harnessInstance as unknown as {
    commit: (...args: unknown[]) => unknown;
    snapshot: (...args: unknown[]) => unknown;
  };
  const originalCommit = harness.commit;
  const originalSnapshot = harness.snapshot;
  const harnessCalls: string[] = [];
  harness.commit = (...args: unknown[]) => {
    harnessCalls.push('commit');
    return originalCommit.apply(harness, args);
  };
  harness.snapshot = (...args: unknown[]) => {
    harnessCalls.push('snapshot');
    return originalSnapshot.apply(harness, args);
  };

  const s = services as unknown as Record<string, (...args: never[]) => unknown>;
  const fresh = (overrides: Partial<Row> = {}): Row => {
    const row = boardRow({ status: 'queued', progress: '已派发，等待接单', ...overrides });
    platform.db.upsertTask(row);
    return row;
  };
  try {
    // 每一个行写入方法各跑一次，并且断它真的落到了行上（不是空跑）：
    const running = fresh();
    s.markTaskRunning(running.id as never, { conversationId: '99' } as never);
    assert.equal(platform.db.getTask(running.id)!.conversationId, '99');

    const progressed = fresh();
    s.updateTaskProgress(progressed.id as never, '68%' as never);
    assert.equal(platform.db.getTask(progressed.id)!.progress, '68%');

    const attached = fresh();
    s.markTaskRunning(attached.id as never, { conversationId: '99', taskConversationId: '77' } as never);
    assert.equal(platform.db.getTask(attached.id)!.conversationId, '99', 'the executor dm is recorded');
    assert.equal(platform.db.getTask(attached.id)!.taskConversationId, '77', 'and so is the work-order session');

    const settled = fresh({ status: 'running' });
    s.markTaskSettled(settled.id as never, { status: 'completed', answer: '结论', runtimeTaskId: '1' } as never);
    assert.equal(platform.db.getTask(settled.id)!.status, 'completed');

    const cancelled = fresh({ status: 'running' });
    s.markTaskCancelled(cancelled.id as never);
    assert.equal(platform.db.getTask(cancelled.id)!.status, 'cancelled');

    const failed = fresh({ status: 'running' });
    s.markTaskFailed(failed.id as never, 'run' as never, new Error('boom') as never);
    assert.equal(platform.db.getTask(failed.id)!.status, 'failed');
  } finally {
    harness.commit = originalCommit;
    harness.snapshot = originalSnapshot;
  }
  assert.deepEqual(harnessCalls, [], '迁移只写 db：不 commit（持锁时会自锁），也不读会话');
});
