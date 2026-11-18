import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// `src/config.ts` 在测试态下拒绝指向生产数据目录；本用例不落盘，只是让 import 有个干净的家。
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-routine-timeout-'));
process.env.PI_BOT_DATA = data;

const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { runTimeoutMs, scheduledRunClock } = await import('../src/runtime/scheduler.js');
const { ROUTINE_AWAIT_SLICE_MS, defineWorkTask } = await import('../src/runtime/work-task.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

/**
 * S-c：定时执行的墙钟按**落盘的起始时刻**算。
 *
 * 迁移到 `app.work`（`routine_run` 的 `await` 相位）后直接跑真定义 + 假 runtime + 注入时钟，不等真时间：
 * 检查 `startedAt` / `deadlineAt` 只落盘一次、重启按真实起始时刻算剩余窗口、过点不重新提交直接超时收尾。
 */

const ctx = BACKGROUND_CONTEXT;
const TIMEOUT_MIN = 15;
const TIMEOUT_MS = runTimeoutMs(TIMEOUT_MIN);
/** 一个固定的「现在」：用例只在需要时往前推它，不读真时钟。 */
const T0 = 1_700_000_000_000;
const WORKER_CID = '424242';

type Commit = { status?: string; checkpoint?: Record<string, unknown>; outcome?: unknown };

function harness(options: { runRowStartedAt?: number; submissionStatus?: 'queued' | 'placed' } = {}) {
  const clock = { now: T0 };
  const commits: Commit[] = [];
  const sleeps: number[] = [];
  const aborted: string[] = [];
  const submitted: Array<{ requestId?: string }> = [];
  const applied: unknown[] = [];

  const task = defineWorkTask({
    now: () => clock.now,
    apply: (change) => {
      applied.push(change);
      return { applied: true };
    },
    stampOpenColumns: () => undefined,
    createWorker: async () => ({ conversationId: WORKER_CID }),
    abortWorker: async (conversationId) => {
      aborted.push(conversationId);
    },
    transcript: async () => [],
    runStartedAt: () => options.runRowStartedAt,
    liveFailure: async () => undefined,
    delivery: {
      routine: async () => undefined,
      terminal: async () => undefined,
      cancel: async () => undefined,
    },
  });

  const runtime = {
    taskId: 7001,
    now: () => clock.now,
    signal: new AbortController().signal,
    commit: async (change: (tx: unknown) => unknown) => {
      const res = await change({
        submissionByRequest: async () =>
          options.submissionStatus ? { status: options.submissionStatus } : undefined,
      });
      if (res !== undefined) commits.push(res as Commit);
    },
    sleepUntil: async (until: number, checkpoint: unknown) => {
      sleeps.push(until - clock.now);
      commits.push({ status: 'sleeping', checkpoint: checkpoint as Record<string, unknown> });
    },
    conversation: async () => ({
      submit: async (draft: { requestId?: string }) => {
        submitted.push(draft);
        return { id: 'sub-1', wait: () => new Promise<never>(() => undefined) };
      },
    }),
  };

  const runAwait = async (checkpoint: Record<string, unknown>): Promise<void> => {
    await task.definition.phases.await(
      {
        input: {
          workId: 'rt1',
          kind: 'routine_run',
          botId: 'pi-bot-2',
          scheduleId: 'sc1',
          runId: 'rt1',
          title: '早报',
          prompt: '写三条',
          scheduleSummary: '每天 09:00',
          timezone: 'Asia/Shanghai',
          trigger: 'scheduled' as const,
          timeoutMin: TIMEOUT_MIN,
        },
        state: { phase: 'await', checkpoint },
      } as never,
      runtime as never,
      ctx,
    );
  };

  const reportOf = (commit: Commit | undefined): unknown => commit?.checkpoint;

  return { clock, commits, sleeps, aborted, submitted, applied, task, runAwait, reportOf };
}

const awaitCheckpoint = (extra: Record<string, unknown> = {}) => ({
  phase: 'await',
  workerConversationId: WORKER_CID,
  submitted: false,
  ...extra,
});

/** 超时收尾的 checkpoint：S-c 前后逐字就是这个形状。 */
const timeoutReport = () => ({
  phase: 'report',
  workerConversationId: WORKER_CID,
  status: 'timeout',
  result: '',
  error: `超过单任务墙钟上限（${TIMEOUT_MIN} 分钟）`,
});

test('不重启：等满 timeoutMin，起始时刻与 deadline 先落盘，切片总等待量等于整个窗口', async () => {
  // `submissionStatus: 'placed'`：执行提示提交后这一轮还在跑，所以每重新进一次相位都继续睡一片（真 harness 的形状）。
  const h = harness({ runRowStartedAt: T0, submissionStatus: 'placed' });

  await h.runAwait(awaitCheckpoint());

  assert.deepEqual(
    h.commits[0],
    {
      status: 'running',
      checkpoint: {
        phase: 'await',
        workerConversationId: WORKER_CID,
        submitted: false,
        startedAt: T0,
        deadlineAt: T0 + TIMEOUT_MS,
      },
    },
    '进等待之前先把起点与 deadline 写进 checkpoint',
  );
  assert.equal(h.submitted.length, 1, '执行提示只提交一次');
  assert.equal(h.sleeps.length, 1, '一次进相位只睡一片');

  // 墙钟**不是一次睡满**：`await` 相位每轮只睡一片（`min(now + ROUTINE_AWAIT_SLICE_MS, deadlineAt)`，见
  // `work-task.ts` 的 `sleepSlice`），落盘后由 harness 重新进相位。所以「等满一个窗口」这个语义只能把每一片
  // 加起来看：把时钟推过每一片、拿最新 checkpoint 再进一次，直到到点。
  // 旧断言只钉第一片落在 (0, TIMEOUT_MS] —— 一片睡 1 毫秒也照样通过，等于没钉住窗口。
  const slices = [...h.sleeps];
  let checkpoint = h.commits.filter((commit) => commit.checkpoint?.submitted === true).at(-1)!.checkpoint!;
  for (let guard = 0; h.clock.now < T0 + TIMEOUT_MS; guard += 1) {
    assert.ok(guard < 1_000, '切片没有收敛到 TIMEOUT_MS');
    h.clock.now += slices.at(-1)!;
    if (h.clock.now >= T0 + TIMEOUT_MS) break;
    const before = h.sleeps.length;
    await h.runAwait(checkpoint);
    assert.ok(h.sleeps.length > before, '这一轮又睡了一片：窗口内的相位不会提前收手（不收手才谈得上「等到满」）');
    slices.push(...h.sleeps.slice(before));
    checkpoint = h.commits.filter((commit) => commit.status === 'sleeping').at(-1)!.checkpoint!;
  }
  assert.equal(slices.reduce((sum, ms) => sum + ms, 0), TIMEOUT_MS, '所有切片之和就是这个窗口：不多等也不少等');
  assert.equal(
    slices.length,
    Math.ceil(TIMEOUT_MS / ROUTINE_AWAIT_SLICE_MS),
    '片数 = 窗口 / 5 秒切片常数（最后一片补齐余数，不会少算）',
  );
  for (const ms of slices) {
    assert.ok(ms > 0 && ms <= ROUTINE_AWAIT_SLICE_MS, `每片都在 (0, ${ROUTINE_AWAIT_SLICE_MS}] 里：${ms}`);
  }

  // 到点之后的那一轮不再睡：直接中止执行会话、按超时收尾。
  const sleptEnough = h.sleeps.length;
  await h.runAwait(checkpoint);
  assert.equal(h.sleeps.length, sleptEnough, '等满窗口之后不再睡');
  assert.deepEqual(h.aborted, [WORKER_CID], '过点那一轮中止执行会话');
  assert.deepEqual(h.reportOf(h.commits.at(-1)), timeoutReport(), '收尾仍是那句「超过单任务墙钟上限」');
});

test('重启：10 分钟前开始的运行只剩 5 分钟，不是又给 15', async () => {
  const startedAt = T0 - 10 * 60_000;
  const h = harness({ runRowStartedAt: startedAt });

  await h.runAwait(awaitCheckpoint());

  assert.deepEqual(h.commits[0]?.checkpoint, {
    phase: 'await',
    workerConversationId: WORKER_CID,
    submitted: false,
    startedAt,
    deadlineAt: startedAt + TIMEOUT_MS,
  });
  const clock = scheduledRunClock(h.commits[0]!.checkpoint!, TIMEOUT_MS, h.clock.now);
  assert.equal(clock.remainingMs, 5 * 60_000, '剩余 = 真实起始 + 15 分钟 - 现在');
});

test('再重启一次也不续期：12 分钟时只剩 3 分钟，起点没有被重写', async () => {
  const startedAt = T0 - 10 * 60_000;
  const h = harness({ runRowStartedAt: startedAt, submissionStatus: 'placed' });

  await h.runAwait(awaitCheckpoint());
  // 拿到落盘后的 checkpoint（`submitted: true`）
  const stamped = h.commits.find((c) => c.checkpoint?.submitted === true)!.checkpoint!;

  // 两分钟后又崩了一次：这一轮的 checkpoint 已经是落盘过的那份（带 startedAt / deadlineAt）。
  h.clock.now += 2 * 60_000;
  const before = h.commits.length;
  await h.runAwait(stamped);

  const clock = scheduledRunClock(stamped, TIMEOUT_MS, h.clock.now);
  assert.equal(clock.remainingMs, 3 * 60_000, '第二次重启读回的是真实起始时刻');
  // 第二次不会再补写一次 startedAt/deadlineAt（只进入 sleepUntil）
  const newlyStamped = h.commits
    .slice(before)
    .filter((c) => c.status === 'running' && c.checkpoint?.phase === 'await');
  assert.equal(newlyStamped.length, 0, '起始时刻只写这一次：再补写就等于又续了一轮');
});

test('停摆跨过 deadline：不补跑、不重新 submit，直接按超时收尾', async () => {
  const h = harness({ runRowStartedAt: T0 - 20 * 60_000 });

  await h.runAwait(awaitCheckpoint());

  assert.deepEqual(h.submitted, [], '过点了就不再往执行会话里塞提示');
  assert.deepEqual(h.sleeps, [], '也不进入等待');
  assert.deepEqual(h.commits, [{ status: 'running', checkpoint: timeoutReport() }]);
  assert.deepEqual(h.aborted, [WORKER_CID]);
});

test('旧 checkpoint 且 run 行也没了：按现在补一个满窗，第二次不翻倍', async () => {
  const h = harness({ submissionStatus: 'placed' });

  await h.runAwait(awaitCheckpoint());
  assert.deepEqual(h.commits[0]?.checkpoint, {
    phase: 'await',
    workerConversationId: WORKER_CID,
    submitted: false,
    startedAt: T0,
    deadlineAt: T0 + TIMEOUT_MS,
  });

  const stamped = h.commits.find((c) => c.checkpoint?.submitted === true)!.checkpoint!;
  h.clock.now += 60_000;
  await h.runAwait(stamped);
  const clock = scheduledRunClock(stamped, TIMEOUT_MS, h.clock.now);
  assert.equal(clock.remainingMs, TIMEOUT_MS - 60_000, '补写的那一次就是起点，之后按它算');
});

test('时钟回拨：startedAt 落在未来也只等一个窗口', async () => {
  const future = T0 + 2 * 60 * 60_000;
  const h = harness({ runRowStartedAt: future });

  await h.runAwait(awaitCheckpoint());

  const clock = scheduledRunClock(h.commits[0]!.checkpoint!, TIMEOUT_MS, h.clock.now);
  assert.equal(clock.remainingMs, TIMEOUT_MS, '时钟倒退被算成「已用 0」，不是「还欠 2 小时」');
});

test('scheduledRunClock：deadlineAt 比 startedAt + timeoutMs 还远时按上限算', () => {
  const clock = scheduledRunClock({ startedAt: T0, deadlineAt: T0 + 10 * TIMEOUT_MS }, TIMEOUT_MS, T0);

  assert.equal(clock.deadlineAt, T0 + TIMEOUT_MS);
  assert.equal(clock.remainingMs, TIMEOUT_MS);
  assert.equal(clock.stamped, false, '两个字段都在，不需要再写一次');
});

test('app.work 版本仍是 v1，没有 migrate', () => {
  const h = harness();

  assert.equal(h.task.definition.version, 1);
  assert.equal(h.task.definition.name, 'app.work');
});
