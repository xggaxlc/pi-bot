import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';

// `src/config.ts` 在测试态下拒绝指向生产数据目录；本用例不落盘，只是让 import 有个干净的家。
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-work-task-'));
process.env.PI_BOT_DATA = data;

const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { Harness, createRegistry } = await import('@earendil-works/pi-durable');
const { MemoryStorage } = await import('@earendil-works/pi-durable/storage/memory');
const { createWorkItemsSchema } = await import('../src/runtime/work-items-write.js');
const { applyWorkStatus, createWorkItemEventsSchema } = await import('../src/runtime/work-status.js');
const { ROUTINE_AWAIT_SLICE_MS, defineWorkTask, routineExecRequestId, timeoutTextOf } = await import(
  '../src/runtime/work-task.js'
);
// 真的那两个：G3 不重写算术，测试也就拿它们当参考实现（时钟是注入的 `now`）。
const { runTimeoutMs, scheduledRunClock } = await import('../src/runtime/scheduler.js');
type WorkTaskDeps = import('../src/runtime/work-task.js').WorkTaskDeps;
type WorkDelivery = import('../src/runtime/work-task.js').WorkDelivery;
type WorkLedgerWrite = import('../src/runtime/work-task.js').WorkLedgerWrite;
type WorkLedgerOutcome = import('../src/runtime/work-task.js').WorkLedgerOutcome;
type WorkStatusTransition = import('../src/runtime/work-status.js').WorkStatusTransition;

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

/**
 * `app.work` v1 的 `routine_run` 路径（C1-g G3）：真定义、假 runtime、假 deps、注入时钟，不真等。
 *
 * 这里钉的是**相位里的行为**：墙钟只问注入的 `clock`（G2 → `scheduledRunClock`）、等待只用 `sleepUntil`
 * 切片、`submit` 只一次、过点不补跑、终态只经 `ledger.apply` 且交付与它配对。`applyWorkStatus` 自己的
 * CAS / 事件在 `test/work-status.test.ts`（G1），`routineClock` 的算术在 `test/routine-timeout-restart.test.ts`
 * （#180），两边都不在这里重复。
 */

const ctx = BACKGROUND_CONTEXT;
const T0 = 1_700_000_000_000;
const WORKER_CID = '424242';
const WORK_ID = 'sr_abc';
const RUN_ID = 'rt1';
const TIMEOUT_MIN = 15;
const TIMEOUT_MS = runTimeoutMs(TIMEOUT_MIN);

const baseInput = {
  workId: WORK_ID,
  kind: 'routine_run' as const,
  botId: 'pi-bot-2',
  scheduleId: 'sc1',
  runId: RUN_ID,
  title: '早报',
  prompt: '写三条',
  scheduleSummary: '每天 09:00',
  timezone: 'Asia/Shanghai',
  trigger: 'scheduled' as const,
  timeoutMin: TIMEOUT_MIN,
};

type Commit = { status?: string; checkpoint?: Record<string, unknown>; outcome?: unknown };
type Submission = { status: 'queued' | 'placed' | 'done' | 'unanswered'; answer?: number; reason?: string };

interface HarnessOptions {
  /** 时钟的「现在」。用例只在需要时推它。 */
  now?: number;
  /** 定时运行行上的 `startedAt`（旧 checkpoint 的兜底起点）。 */
  runRowStartedAt?: number;
  /** `runtime.conversation(worker)` 返回 `undefined`（执行会话没了）。 */
  workerMissing?: boolean;
  /** `tx.submissionByRequest` 看到的东西；`undefined` = 记录不存在。 */
  submission?: Submission;
  liveFailure?: string;
  /** 覆盖 `ledger.apply` 的返回（默认永远命中）。 */
  applyImpl?: (change: WorkStatusTransition) => WorkLedgerOutcome;
  /** 让某个交付口抛错。 */
  deliveryThrows?: 'routine' | 'terminal' | 'cancel';
}

function harness(options: HarnessOptions = {}) {
  const clock = { now: options.now ?? T0 };
  const commits: Commit[] = [];
  const slept: number[] = [];
  const submitted: Array<{ requestId?: string; content?: string }> = [];
  const applied: WorkLedgerWrite[] = [];
  const delivered: Array<{ port: 'routine' | 'terminal' | 'cancel'; delivery: WorkDelivery }> = [];
  const aborted: string[] = [];
  const started: unknown[] = [];
  const createdWorkers: Array<{ botId: string; workId: string; kind: string; title: string; runtimeTaskId: unknown }> = [];

  const deps: WorkTaskDeps = {
    now: () => clock.now,
    apply: (change) => {
      applied.push(change);
      return options.applyImpl ? options.applyImpl(change) : { applied: true };
    },
    stampOpenColumns: (columns) => {
      started.push(columns);
    },
    createWorker: async (input) => {
      createdWorkers.push(input);
      return { conversationId: WORKER_CID };
    },
    abortWorker: async (conversationId) => {
      aborted.push(conversationId);
    },
    transcript: async (_conversationId, query) => {
      if (query.entryId !== undefined) {
        return [{ id: query.entryId, model: [{ role: 'assistant', content: '三条：一、二、三' }] }] as never;
      }
      return [{ id: 1, model: [{ role: 'assistant', content: '兜底正文' }] }] as never;
    },
    liveFailure: async () => options.liveFailure,
    runStartedAt: () => options.runRowStartedAt,
    delivery: {
      routine: async (delivery) => {
        if (options.deliveryThrows === 'routine') throw new Error('routine 交付炸了');
        delivered.push({ port: 'routine', delivery });
      },
      terminal: async (delivery) => {
        if (options.deliveryThrows === 'terminal') throw new Error('terminal 交付炸了');
        delivered.push({ port: 'terminal', delivery });
      },
      cancel: async (delivery) => {
        if (options.deliveryThrows === 'cancel') throw new Error('cancel 交付炸了');
        delivered.push({ port: 'cancel', delivery });
      },
    },
  };

  const task = defineWorkTask(deps);

  const runtime = {
    taskId: 7001,
    now: () => clock.now,
    signal: new AbortController().signal,
    commit: async (change: (tx: unknown) => unknown) => {
      const next = await change({
        submissionByRequest: async () => options.submission,
      });
      // `undefined` = 只读（`readSubmission` 那一支）：不改任务状态，也不该被记成一次提交。
      if (next !== undefined) commits.push(next as Commit);
    },
    sleepUntil: async (until: number) => {
      slept.push(until);
    },
    conversation: async () =>
      options.workerMissing
        ? undefined
        : {
            submit: async (draft: { requestId?: string; content?: string }) => {
              submitted.push(draft);
              return { id: 'sub-1', wait: () => new Promise<never>(() => undefined) };
            },
          },
  };

  const runPhase = async (phase: 'open' | 'await' | 'report' | 'abort', checkpoint?: Record<string, unknown>) => {
    const runner =
      phase === 'abort' ? task.definition.abort : (task.definition.phases as Record<string, unknown>)[phase];
    assert.equal(typeof runner, 'function', `${phase} 相位在定义里`);
    await (runner as (task: unknown, runtime: unknown, ctx: unknown) => Promise<void>)(
      { input: baseInput, state: { phase, checkpoint } },
      runtime,
      ctx,
    );
  };

  return {
    clock,
    commits,
    slept,
    submitted,
    applied,
    delivered,
    aborted,
    started,
    createdWorkers,
    task,
    deps,
    runtime,
    runPhase,
    /** 进 `await` 时最常用的那份 checkpoint。 */
    awaitCheckpoint: (extra: Record<string, unknown> = {}) => ({
      phase: 'await',
      workerConversationId: WORKER_CID,
      startedAt: T0,
      deadlineAt: T0 + TIMEOUT_MS,
      submitted: true,
      ...extra,
    }),
  };
}

const timeoutReport = () => ({
  phase: 'report',
  workerConversationId: WORKER_CID,
  status: 'timeout',
  result: '',
  error: timeoutTextOf(TIMEOUT_MIN),
});

// ------------------------------------------------------------------ 定义本身

test('定义：app.work v1，没有 migrate，初值是 open', () => {
  const h = harness();

  assert.equal(h.task.definition.name, 'app.work');
  assert.equal(h.task.definition.version, 1, 'v1 直接带 await：没有旧的 app.work 要迁，也不升 v2');
  assert.equal(h.task.definition.migrate, undefined, '没有旧的 app.work，不写 migrate（方案 §1.6）');
  assert.deepEqual(h.task.definition.initial(baseInput), { phase: 'open' });
  assert.deepEqual(Object.keys(h.task.definition.phases).sort(), ['await', 'drain', 'open', 'report', 'run']);
  assert.equal(typeof h.task.definition.abort, 'function');
});

test('源码里没有 setTimer，切片是 5 秒：等待只有 sleepUntil', () => {
  const source = fs.readFileSync(new URL('../src/runtime/work-task.ts', import.meta.url), 'utf8');

  assert.equal(ROUTINE_AWAIT_SLICE_MS, 5_000);
  assert.equal(/\.setTimer\s*\(/.test(source), false, 'setTimer 赛跑不进新任务（返工点 #1）');
  assert.equal(/setTimer\s*:/.test(source), false);
  assert.match(source, /sleepUntil\(/);
});

test('timeoutMsOf 与 scheduler.runTimeoutMs 同一个式子', async () => {
  const h = harness({ now: T0 });

  await h.runPhase('open');

  const started = h.started[0] as { startedAt: number; deadlineAt: number };
  assert.equal(started.deadlineAt - started.startedAt, TIMEOUT_MS);
  assert.equal(TIMEOUT_MS, Math.max(1, TIMEOUT_MIN) * 60_000);
});

// ------------------------------------------------------------------ open

test('open：建执行会话、落 started_at/deadline_at、进 await（submitted=false）', async () => {
  const h = harness({ now: T0 });

  await h.runPhase('open');

  assert.deepEqual(h.createdWorkers, [
    { botId: 'pi-bot-2', workId: WORK_ID, kind: 'routine_run', title: '[定时] 早报', runtimeTaskId: 7001 },
  ]);
  assert.deepEqual(h.started, [
    {
      workId: WORK_ID,
      sessionConversationId: WORKER_CID,
      runtimeTaskId: '7001',
      startedAt: T0,
      deadlineAt: T0 + TIMEOUT_MS,
      now: T0,
    },
  ]);
  assert.deepEqual(
    h.commits,
    [
      {
        status: 'running',
        checkpoint: {
          phase: 'await',
          workerConversationId: WORKER_CID,
          startedAt: T0,
          deadlineAt: T0 + TIMEOUT_MS,
          submitted: false,
        },
      },
    ],
    'deadline_at 与 checkpoint 的 deadlineAt 是同一绝对时刻',
  );
  assert.deepEqual(h.applied, [], 'open 不写终态');
});

test('open：起始时刻取 run 行上的（真实起始，不是这次进程启动的时刻）', async () => {
  const startedAt = T0 - 10 * 60_000;
  const h = harness({ now: T0, runRowStartedAt: startedAt });

  await h.runPhase('open');

  const commit = h.commits[0].checkpoint as Record<string, unknown>;
  assert.equal(commit.startedAt, startedAt);
  assert.equal(commit.deadlineAt, startedAt + TIMEOUT_MS, '只剩 5 分钟，不是又给 15');
});

test('open：未知 kind 直接抛错（策略表不兜底，也不静默用默认值）', async () => {
  const h = harness();

  await assert.rejects(
    () =>
      (h.task.definition.phases.open as unknown as (task: unknown, runtime: unknown, ctx: unknown) => Promise<void>)(
        { input: { ...baseInput, kind: 'not-a-kind' }, state: { phase: 'open' } },
        h.runtime,
        ctx,
      ),
    /未知的 kind/,
  );
  assert.deepEqual(h.createdWorkers, [], '没有调用方就没有会话');
});

// ------------------------------------------------------------------ await：提交一次

test('await：执行提示只提交一次，requestId 是 sched-exec:<runId>，然后睡一片', async () => {
  const h = harness({ now: T0 });

  await h.runPhase('await', h.awaitCheckpoint({ submitted: false }));

  assert.equal(h.submitted.length, 1);
  assert.equal(h.submitted[0].requestId, routineExecRequestId(RUN_ID));
  assert.equal(routineExecRequestId(RUN_ID), `sched-exec:${RUN_ID}`, '与 defineRunTask 里那个逐字一致');
  assert.match(String(h.submitted[0].content), /写三条/, '执行提示就是渲染出来的 routine 提示（正文来自 md）');
  assert.deepEqual(
    h.commits.map((commit) => (commit.checkpoint as Record<string, unknown>).submitted),
    [true],
    '提交之后才写 submitted:true',
  );
  assert.deepEqual(h.slept, [T0 + ROUTINE_AWAIT_SLICE_MS]);
});

test('await：submitted:true 的重放不再提交（D42 的确定性 id 只是第二道保险）', async () => {
  const h = harness({ now: T0, submission: { status: 'placed' } });

  await h.runPhase('await', h.awaitCheckpoint());

  assert.deepEqual(h.submitted, []);
  assert.deepEqual(h.slept, [T0 + ROUTINE_AWAIT_SLICE_MS], '还在跑就继续睡切片');
  assert.deepEqual(h.commits, [], '没有新东西可写');
});

// ------------------------------------------------------------------ await：墙钟（S-c）

test('await：重启后按真实起始算——10 分钟前的运行只剩 5 分钟，不是又给 15', async () => {
  const startedAt = T0 - 10 * 60_000;
  const h = harness({ now: T0, submission: { status: 'placed' } });

  await h.runPhase('await', h.awaitCheckpoint({ startedAt, deadlineAt: startedAt + TIMEOUT_MS }));

  assert.deepEqual(h.slept, [T0 + ROUTINE_AWAIT_SLICE_MS], '下一次检查仍在 5 秒后');
  assert.deepEqual(h.commits, [], '时间戳已经在 checkpoint 里，不补写（补写 = 续期）');
});

test('await：剩余不足一个切片时只睡到 deadline', async () => {
  const startedAt = T0 - (TIMEOUT_MS - 2_000);
  const h = harness({ now: T0, submission: { status: 'placed' } });

  await h.runPhase('await', h.awaitCheckpoint({ startedAt, deadlineAt: startedAt + TIMEOUT_MS }));

  assert.deepEqual(h.slept, [startedAt + TIMEOUT_MS], '剩 2 秒就睡 2 秒，不越过 deadline');
});

test('await：剩余时间就是 routineClock 那一份（G3 不重写算术）', async () => {
  const startedAt = T0 - 10 * 60_000;
  const checkpoint = { phase: 'await', workerConversationId: WORKER_CID, startedAt, deadlineAt: startedAt + TIMEOUT_MS, submitted: true };
  const reference = scheduledRunClock(checkpoint, TIMEOUT_MS, T0);
  const h = harness({ now: T0, submission: { status: 'placed' } });

  await h.runPhase('await', checkpoint);

  assert.equal(reference.remainingMs, 5 * 60_000, '10 分钟前开始的 15 分钟窗口只剩 5 分钟');
  assert.deepEqual(h.slept, [Math.min(T0 + ROUTINE_AWAIT_SLICE_MS, reference.deadlineAt)]);
});

test('await：旧 checkpoint 没有时间戳时只补写一次，第二次不续期', async () => {
  const h = harness({ now: T0, runRowStartedAt: T0 - 10 * 60_000, submission: { status: 'placed' } });

  // 旧形状：只有 phase + 会话（S-c 之前落盘的那一份）。
  await h.runPhase('await', { phase: 'await', workerConversationId: WORKER_CID, submitted: true });
  const stamped = h.commits[0]?.checkpoint as Record<string, unknown>;
  assert.deepEqual(stamped, {
    phase: 'await',
    workerConversationId: WORKER_CID,
    submitted: true,
    startedAt: T0 - 10 * 60_000,
    deadlineAt: T0 + 5 * 60_000,
  });

  // 两分钟后又重启：读回落盘的那一份，剩余 3 分钟，起点没有被重写。
  h.clock.now += 2 * 60_000;
  await h.runPhase('await', stamped);
  assert.equal(h.commits.filter((commit) => (commit.checkpoint as Record<string, unknown>).startedAt !== undefined).length, 1);
});

test('await：时钟回拨（起点在未来）也只等一个窗口，不拉长', async () => {
  const future = T0 + 2 * 60 * 60_000;
  const h = harness({ now: T0, submission: { status: 'placed' } });

  await h.runPhase('await', h.awaitCheckpoint({ startedAt: future, deadlineAt: future + TIMEOUT_MS }));

  assert.deepEqual(h.slept, [T0 + ROUTINE_AWAIT_SLICE_MS], '不到 2 小时');
});

test('await：过点不补跑、不重新 submit，abort 执行会话并按 timeout 收尾', async () => {
  const startedAt = T0 - 20 * 60_000;
  const h = harness({ now: T0, submission: { status: 'queued' } });

  await h.runPhase('await', h.awaitCheckpoint({ startedAt, deadlineAt: startedAt + TIMEOUT_MS }));

  assert.deepEqual(h.submitted, [], '过点了就不再往执行会话里塞提示');
  assert.deepEqual(h.slept, [], '也不进入等待');
  assert.deepEqual(h.aborted, [WORKER_CID]);
  assert.deepEqual(h.applied, [
    {
      workId: WORK_ID,
      from: 'running',
      to: 'timeout',
      now: T0,
      result: '',
      error: timeoutTextOf(TIMEOUT_MIN),
      // 没有 failure_reason：timeout 一律空串（账本 §2.1）
    },
  ]);
  assert.deepEqual(h.commits, [{ status: 'running', checkpoint: timeoutReport() }]);
});

// ------------------------------------------------------------------ await：结算

test('await：模型在切片中间结束 → 直接进 report，completed，不等到 deadline', async () => {
  const h = harness({ now: T0, submission: { status: 'done', answer: 42 } });

  await h.runPhase('await', h.awaitCheckpoint());

  assert.deepEqual(h.slept, [], '已经结束了，不再睡');
  assert.deepEqual(h.submitted, []);
  assert.deepEqual(h.commits, [
    {
      status: 'running',
      checkpoint: {
        phase: 'report',
        workerConversationId: WORKER_CID,
        status: 'completed',
        result: '三条：一、二、三',
        error: '',
      },
    },
  ]);
});

test('await：unanswered 按 failed 收尾，错误文案带原因', async () => {
  const h = harness({ now: T0, submission: { status: 'unanswered', reason: 'aborted' } });

  await h.runPhase('await', h.awaitCheckpoint());

  const checkpoint = h.commits[0].checkpoint as Record<string, unknown>;
  assert.equal(checkpoint.status, 'failed');
  assert.match(String(checkpoint.error), /aborted/);
  assert.deepEqual(h.slept, []);
});

test('await：执行会话没了 / 提交记录没了，都按 failed 进 report，不睡一片把 timeout 拖过', async () => {
  const missingWorker = harness({ now: T0, workerMissing: true });
  await missingWorker.runPhase('await', missingWorker.awaitCheckpoint());
  assert.equal((missingWorker.commits[0].checkpoint as Record<string, unknown>).status, 'failed');
  assert.deepEqual(missingWorker.slept, []);

  const missingRecord = harness({ now: T0, submission: undefined });
  await missingRecord.runPhase('await', missingRecord.awaitCheckpoint());
  assert.equal((missingRecord.commits[0].checkpoint as Record<string, unknown>).status, 'failed');
  assert.deepEqual(missingRecord.slept, []);
});

// ------------------------------------------------------------------ report：终态 + 交付

test('report：终态只经 ledger.apply，本轮写进去了才交付（routine 直投口）', async () => {
  const h = harness({ now: T0 });

  await h.runPhase('report', {
    phase: 'report',
    workerConversationId: WORKER_CID,
    status: 'completed',
    result: '三条',
    error: '',
  });

  assert.deepEqual(h.applied, [
    { workId: WORK_ID, from: 'running', to: 'completed', now: T0, result: '三条' },
  ]);
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0].port, 'routine', 'routine_run 走 S-a 的直投 / 叫醒，不走父会话回执');
  assert.deepEqual(h.delivered[0].delivery, {
    workId: WORK_ID,
    kind: 'routine_run',
    botId: 'pi-bot-2',
    scheduleId: 'sc1',
    runId: RUN_ID,
    title: '早报',
    scheduleSummary: '每天 09:00',
    trigger: 'scheduled',
    workerConversationId: WORKER_CID,
    status: 'completed',
    result: '三条',
    error: '',
  });
  assert.deepEqual(h.commits, [
    { status: 'terminal', outcome: { status: 'completed', result: { status: 'completed' } } },
  ]);
});

test('report：await 已经写过 timeout → CAS 0 行但行是目标终态，仍然交付（回执不丢）', async () => {
  const h = harness({
    now: T0,
    applyImpl: () => ({ applied: false, rejection: { code: 'no-match', status: 'timeout' } }),
  });

  await h.runPhase('report', timeoutReport());

  assert.equal(h.delivered.length, 1, '重放 / await 已写的情况下，交付交给 requestId 去重（D42）');
  assert.equal(h.delivered[0].delivery.status, 'timeout');
  assert.equal(h.commits.at(-1)?.status, 'terminal');
});

test('report：别的终态抢先（取消）→ 这次不交付，但任务仍收尾', async () => {
  const h = harness({
    now: T0,
    applyImpl: () => ({ applied: false, rejection: { code: 'no-match', status: 'cancelled' } }),
  });

  await h.runPhase('report', {
    phase: 'report',
    workerConversationId: WORKER_CID,
    status: 'completed',
    result: '三条',
    error: '',
  });

  assert.deepEqual(h.delivered, [], '状态是取消的，完成回执不发');
  assert.deepEqual(h.commits, [
    { status: 'terminal', outcome: { status: 'completed', result: { status: 'completed' } } },
  ]);
});

test('report：终态写两次幂等——第二次不写事件、不改行，状态仍是那一个', async () => {
  // G1 的写口在第二次调用时 CAS 命中 0 行、行已是目标状态：这里只关心 G3 没在它之外再写一遍库。
  let calls = 0;
  const h = harness({
    now: T0,
    applyImpl: () => {
      calls += 1;
      return calls === 1 ? { applied: true } : { applied: false, rejection: { code: 'no-match', status: 'completed' } };
    },
  });

  const checkpoint = {
    phase: 'report',
    workerConversationId: WORKER_CID,
    status: 'completed',
    result: '三条',
    error: '',
  };
  await h.runPhase('report', checkpoint);
  const afterFirst = h.applied.length;
  await h.runPhase('report', checkpoint);

  assert.equal(afterFirst, 1);
  assert.equal(h.applied.length, 2, '第二次仍然问写口要一次 CAS，由写口决定命中不命中');
  assert.deepEqual(
    h.applied.map((change) => [change.from, change.to]),
    [
      ['running', 'completed'],
      ['running', 'completed'],
    ],
    'G3 不会自己把行改成别的状态',
  );
});

test('report：交付抛错不吞——这一次失败（可重试），回执由巡检兜底', async () => {
  const h = harness({ now: T0, deliveryThrows: 'routine' });

  await assert.rejects(() => h.runPhase('report', timeoutReport()), /routine 交付炸了/);
  assert.deepEqual(h.commits, [], '没交付成功就不写 terminal：让 harness 重来');
});

// ------------------------------------------------------------------ abort

test('abort：中止执行会话 + running→cancelled + 取消回执 + terminal', async () => {
  const h = harness({ now: T0 });

  await h.runPhase('abort', h.awaitCheckpoint());

  assert.deepEqual(h.aborted, [WORKER_CID]);
  assert.deepEqual(h.applied, [{ workId: WORK_ID, from: 'running', to: 'cancelled', now: T0 }]);
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0].port, 'cancel');
  assert.equal(h.delivered[0].delivery.status, 'cancelled');
  assert.deepEqual(h.commits, [
    { status: 'terminal', outcome: { status: 'aborted', reason: 'cancelled', result: { status: 'cancelled' } } },
  ]);
});

test('abort：行还在 queued（还没 running）时用 queued→cancelled 收尾', async () => {
  let calls = 0;
  const h = harness({
    now: T0,
    applyImpl: () => {
      calls += 1;
      return calls === 1 ? { applied: false, rejection: { code: 'no-match', status: 'queued' } } : { applied: true };
    },
  });

  await h.runPhase('abort', { phase: 'open' });

  assert.deepEqual(
    h.applied.map((change) => [change.from, change.to]),
    [
      ['running', 'cancelled'],
      ['queued', 'cancelled'],
    ],
  );
  assert.equal(h.delivered[0].port, 'cancel');
});

test('abort：取消回执抛错不挡 terminal（行已经取消，回执由巡检补）', async () => {
  const h = harness({ now: T0, deliveryThrows: 'cancel' });

  await h.runPhase('abort', h.awaitCheckpoint());

  assert.equal(h.commits.at(-1)?.status, 'terminal');
});

// ------------------------------------------------------------------ ACP await 取消（#973 跟进）

let routineDbSeq = 0;

function freshRoutineDb(): DatabaseSync {
  routineDbSeq += 1;
  const db = new DatabaseSync(path.join(data, `routine-${routineDbSeq}.db`));
  createWorkItemsSchema(db);
  createWorkItemEventsSchema(db);
  db.prepare(
    'INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, status, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(WORK_ID, 'routine_run', 'pi-bot-2', 'pi-bot-2', 'running', '早报', T0, T0);
  return db;
}

function routineRowOf(db: DatabaseSync): Record<string, unknown> {
  return db.prepare('SELECT * FROM work_items WHERE id = ?').get(WORK_ID) as unknown as Record<string, unknown>;
}

function routineEventKeys(db: DatabaseSync): string[] {
  const rows = db.prepare('SELECT event_key FROM work_item_events ORDER BY id').all() as { event_key: unknown }[];
  return rows.map((row) => String(row.event_key));
}

test('await（ACP）：runAcpRoutine 返回 cancelled 且 ctx.abortSignal 未中止 → 进 report(cancelled)，不直接 return', async () => {
  const h = harness({ now: T0 });
  h.deps.isAcpBot = () => true;
  h.deps.runAcpRoutine = async () => ({ status: 'cancelled', text: '中途定时输出' });

  await h.runPhase('await', h.awaitCheckpoint({ submitted: false }));

  assert.deepEqual(h.commits, [
    {
      status: 'running',
      checkpoint: {
        phase: 'await',
        workerConversationId: WORKER_CID,
        startedAt: T0,
        deadlineAt: T0 + TIMEOUT_MS,
        submitted: true,
      },
    },
    {
      status: 'running',
      checkpoint: {
        phase: 'report',
        workerConversationId: WORKER_CID,
        status: 'cancelled',
        result: '',
        error: '',
      },
    },
  ]);
  assert.deepEqual(h.slept, []);
});

test('await（ACP）：ctx.abortSignal 已中止时仍直接 return，交由 abortPhase 收尾', async () => {
  const h = harness({ now: T0 });
  h.deps.isAcpBot = () => true;
  const controller = new AbortController();
  h.deps.runAcpRoutine = async () => {
    controller.abort();
    return { status: 'cancelled', text: '中途定时输出' };
  };
  const abortedCtx = { ...ctx, abortSignal: controller.signal };
  const runner = (h.task.definition.phases as Record<string, unknown>).await as (
    subject: unknown,
    runtime: unknown,
    context: unknown,
  ) => Promise<void>;
  await runner(
    { input: baseInput, state: { phase: 'await', checkpoint: h.awaitCheckpoint({ submitted: false }) } },
    h.runtime,
    abortedCtx,
  );

  // 只允许提交前落盘 submitted:true，不允许进 report
  assert.deepEqual(h.commits, [
    {
      status: 'running',
      checkpoint: {
        phase: 'await',
        workerConversationId: WORKER_CID,
        startedAt: T0,
        deadlineAt: T0 + TIMEOUT_MS,
        submitted: true,
      },
    },
  ]);
  assert.deepEqual(h.slept, []);
});

test('await（ACP）：submitted:true 重启重放仍按 failed（服务重启中断）收尾，不重跑 runAcpRoutine', async () => {
  const h = harness({ now: T0 });
  let calls = 0;
  h.deps.isAcpBot = () => true;
  h.deps.runAcpRoutine = async () => {
    calls += 1;
    return { status: 'completed', text: '不应执行' };
  };

  await h.runPhase('await', h.awaitCheckpoint({ submitted: true }));

  assert.equal(calls, 0);
  assert.deepEqual(h.commits, [
    {
      status: 'running',
      checkpoint: {
        phase: 'report',
        workerConversationId: WORKER_CID,
        status: 'failed',
        result: '',
        error: '定时任务执行因服务重启中断',
      },
    },
  ]);
});

test('report（cancelled）：apply(running→cancelled) 且走 delivery.cancel，不走 delivery.routine', async () => {
  const h = harness({ now: T0 });

  await h.runPhase('report', {
    phase: 'report',
    workerConversationId: WORKER_CID,
    status: 'cancelled',
    result: '',
    error: '',
  });

  assert.deepEqual(h.applied, [{ workId: WORK_ID, from: 'running', to: 'cancelled', now: T0 }]);
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0].port, 'cancel');
  assert.equal(h.delivered[0].delivery.status, 'cancelled');
  assert.equal(h.delivered[0].delivery.result, '');
  assert.deepEqual(h.commits, [
    { status: 'terminal', outcome: { status: 'completed', result: { status: 'cancelled' } } },
  ]);
});

test('report（cancelled）：delivery.cancel 抛错仍会 finish，不让 durable 任务 fault', async () => {
  const h = harness({ now: T0, deliveryThrows: 'cancel' });

  await h.runPhase('report', {
    phase: 'report',
    workerConversationId: WORKER_CID,
    status: 'cancelled',
    result: '',
    error: '',
  });

  assert.deepEqual(h.applied, [{ workId: WORK_ID, from: 'running', to: 'cancelled', now: T0 }]);
  assert.deepEqual(h.commits, [
    { status: 'terminal', outcome: { status: 'completed', result: { status: 'cancelled' } } },
  ]);
});

test('真实 Harness：ACP 定时任务 await 遇外部 cancel 不 fault 且收尾 cancelled；任务级 abort 仍走 abortPhase', async () => {
  // 1) 外部 cancel（ctx.abortSignal 未中止，runAcpRoutine 返回 cancelled）
  {
    const db = freshRoutineDb();
    const delivered: Array<{ port: string; status: string; result: string }> = [];
    const registry = createRegistry();
    const storage = new MemoryStorage();
    const durable = await Harness.open(
      storage,
      { models: () => ({}) as never, registry },
      ctx,
    );
    try {
      const owner = await durable.createConversation({ ownership: { kind: 'ownerless' } }, ctx);
      const task = defineWorkTask({
        now: () => T0,
        apply: (change) => applyWorkStatus(db, change),
        stampOpenColumns: () => undefined,
        createWorker: async () => {
          const worker = await durable.createConversation({ ownership: { kind: 'ownerless' } }, ctx);
          return { conversationId: String(worker.id) };
        },
        abortWorker: async () => undefined,
        transcript: async () => [],
        isAcpBot: () => true,
        runAcpRoutine: async () => ({ status: 'cancelled', text: '中途定时输出' }),
        delivery: {
          routine: async (d) => {
            delivered.push({ port: 'routine', status: d.status, result: d.result });
          },
          terminal: async (d) => {
            delivered.push({ port: 'terminal', status: d.status, result: d.result });
          },
          cancel: async (d) => {
            delivered.push({ port: 'cancel', status: d.status, result: d.result });
          },
        },
      });
      registry.install({ name: 'test-routine-cancel', tasks: [task] } as never);
      const taskId = await durable.commit(
        async (tx) =>
          await tx.createTask(
            task,
            baseInput as never,
            { ownership: { kind: 'conversation' }, conversationId: owner.id, background: true },
          ),
        ctx,
      );
      const settled = await durable.waitForTask(taskId, ctx);
      assert.equal(settled.state.outcome.status, 'completed');
      if (settled.state.outcome.status !== 'completed') throw new Error('unreachable');
      assert.deepEqual(settled.state.outcome.result, { status: 'cancelled' });
      assert.equal(routineRowOf(db).status, 'cancelled');
      assert.equal(routineRowOf(db).result, '');
      assert.deepEqual(delivered, [{ port: 'cancel', status: 'cancelled', result: '' }]);
      assert.deepEqual(routineEventKeys(db), ['cancel']);
    } finally {
      await durable.close(ctx);
      db.close();
    }
  }

  // 2) 任务级 abort（abortTask → ctx.abortSignal 中止）仍走 abortPhase
  {
    const db = freshRoutineDb();
    const delivered: Array<{ port: string; status: string; result: string }> = [];
    let abortWorkerCalls = 0;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });
    const registry = createRegistry();
    const storage = new MemoryStorage();
    const durable = await Harness.open(
      storage,
      { models: () => ({}) as never, registry },
      ctx,
    );
    try {
      const owner = await durable.createConversation({ ownership: { kind: 'ownerless' } }, ctx);
      const task = defineWorkTask({
        now: () => T0,
        apply: (change) => applyWorkStatus(db, change),
        stampOpenColumns: () => undefined,
        createWorker: async () => {
          const worker = await durable.createConversation({ ownership: { kind: 'ownerless' } }, ctx);
          return { conversationId: String(worker.id) };
        },
        abortWorker: async () => {
          abortWorkerCalls += 1;
        },
        transcript: async () => [],
        isAcpBot: () => true,
        runAcpRoutine: async ({ signal }) => {
          markStarted();
          return await new Promise((resolve) => {
            signal?.addEventListener(
              'abort',
              () => resolve({ status: 'cancelled', text: '被任务级中止' }),
              { once: true },
            );
          });
        },
        delivery: {
          routine: async (d) => {
            delivered.push({ port: 'routine', status: d.status, result: d.result });
          },
          terminal: async (d) => {
            delivered.push({ port: 'terminal', status: d.status, result: d.result });
          },
          cancel: async (d) => {
            delivered.push({ port: 'cancel', status: d.status, result: d.result });
          },
        },
      });
      registry.install({ name: 'test-routine-abort', tasks: [task] } as never);
      const taskId = await durable.commit(
        async (tx) =>
          await tx.createTask(
            task,
            baseInput as never,
            { ownership: { kind: 'conversation' }, conversationId: owner.id, background: true },
          ),
        ctx,
      );
      durable.resume();
      await started;
      await durable.abortTask(taskId, ctx);
      const settled = await durable.waitForTask(taskId, ctx);
      assert.equal(settled.state.outcome.status, 'aborted');
      assert.equal(abortWorkerCalls, 1);
      assert.equal(routineRowOf(db).status, 'cancelled');
      assert.equal(routineRowOf(db).result, '');
      assert.deepEqual(delivered, [{ port: 'cancel', status: 'cancelled', result: '' }]);
      assert.deepEqual(routineEventKeys(db), ['cancel']);
    } finally {
      await durable.close(ctx);
      db.close();
    }
  }
});
