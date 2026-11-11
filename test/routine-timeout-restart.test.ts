import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// `src/config.ts` 在测试态下拒绝指向生产数据目录；本用例不落盘，只是让 import 有个干净的家。
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-routine-timeout-'));
process.env.PI_BOT_DATA = data;

const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { SchedulerService, runTimeoutMs, scheduledRunClock } = await import('../src/runtime/scheduler.js');
type SchedulerDeps = import('../src/runtime/scheduler.js').SchedulerDeps;

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

/**
 * S-c：定时执行的墙钟按**落盘的起始时刻**算。
 *
 * 这里直接跑 `app.scheduled_run` 的 `run` 相位（真定义、假 runtime、注入时钟），不等真时间：假 `setTimer`
 * 把「要等多久」记下来就立刻当作到点。到点之后走的仍是生产那段收尾，所以「超时怎么收尾」这句也一起钉住了。
 */

const ctx = BACKGROUND_CONTEXT;
const TIMEOUT_MIN = 15;
const TIMEOUT_MS = runTimeoutMs(TIMEOUT_MIN);
/** 一个固定的「现在」：用例只在需要时往前推它，不读真时钟。 */
const T0 = 1_700_000_000_000;
const WORKER_CID = '424242';

type Commit = { status?: string; checkpoint?: Record<string, unknown>; outcome?: unknown };

/**
 * 一个只有 `run` 相位用得上的 `SchedulerDeps`：`db.getScheduledTaskRun`（旧 checkpoint 的兜底起点）、
 * `abortConversation`（超时收尾）、`now`（比真实时间好断言）。其它方法这个相位走不到。
 */
function harness(options: { runRowStartedAt?: number } = {}) {
  const clock = { now: T0 };
  const commits: Commit[] = [];
  /** 每次 `setTimer` 被要求等多久。就是「墙钟还剩多少」的可观测形式。 */
  const waits: number[] = [];
  const aborted: string[] = [];
  const submitted: Array<{ requestId?: string }> = [];
  const runRow = options.runRowStartedAt === undefined ? undefined : { id: 'rt1', startedAt: options.runRowStartedAt };

  const deps = {
    now: () => clock.now,
    db: { getScheduledTaskRun: () => runRow },
    abortConversation: async (conversationId: string) => {
      aborted.push(conversationId);
    },
    harness: () => ({ conversation: async () => undefined }),
    liveFailure: async () => undefined,
  } as unknown as SchedulerDeps;
  const scheduler = new SchedulerService(deps);

  const runtime = {
    taskId: 7001,
    now: () => clock.now,
    signal: new AbortController().signal,
    commit: async (change: () => unknown) => {
      commits.push((await change()) as Commit);
    },
    // 真等会跑满 15 分钟；这里记下时长，然后立刻当作「到点」。
    setTimer: (fire: () => void, ms: number) => {
      waits.push(ms);
      const handle = setImmediate(fire);
      return () => clearImmediate(handle);
    },
    sleepUntil: async () => undefined,
    conversation: async () => ({
      submit: async (draft: { requestId?: string }) => {
        submitted.push(draft);
        // 模型永远不说结束：这个用例只关心墙钟那一侧。
        return { id: 'sub-1', wait: () => new Promise<never>(() => undefined) };
      },
    }),
  };

  const run = async (checkpoint: Record<string, unknown>): Promise<void> => {
    await scheduler.runTask.definition.phases.run(
      {
        input: {
          scheduleId: 'sc1',
          runId: 'rt1',
          botId: 'pi-bot-2',
          title: '早报',
          prompt: '写三条',
          scheduleSummary: '每天 09:00',
          timezone: 'Asia/Shanghai',
          trigger: 'scheduled' as const,
          timeoutMin: TIMEOUT_MIN,
        },
        state: { phase: 'run', checkpoint },
      } as never,
      runtime as never,
      ctx,
    );
  };

  const reportOf = (commit: Commit | undefined): unknown => commit?.checkpoint;

  return { clock, commits, waits, aborted, submitted, scheduler, run, reportOf };
}

const runningCheckpoint = (extra: Record<string, unknown> = {}) => ({
  phase: 'run',
  workerConversationId: WORKER_CID,
  ...extra,
});

/** 超时收尾的 checkpoint：S-c 之前逐字就是这个形状。 */
const timeoutReport = () => ({
  phase: 'report',
  workerConversationId: WORKER_CID,
  status: 'timeout',
  result: '',
  error: `超过单任务墙钟上限（${TIMEOUT_MIN} 分钟）`,
});

test('不重启：等满 timeoutMin，起始时刻与 deadline 先落盘', async () => {
  const h = harness({ runRowStartedAt: T0 });

  await h.run(runningCheckpoint());

  assert.deepEqual(h.waits, [TIMEOUT_MS], '没有任何时间戳时等满一整个窗口');
  assert.deepEqual(
    h.commits[0],
    {
      status: 'running',
      checkpoint: { phase: 'run', workerConversationId: WORKER_CID, startedAt: T0, deadlineAt: T0 + TIMEOUT_MS },
    },
    '进等待之前先把起点写进 checkpoint',
  );
  assert.deepEqual(
    h.reportOf(h.commits[1]),
    timeoutReport(),
    '到点之后的收尾与 S-c 之前完全一样：abort 执行会话、status=timeout、原样的错误文案',
  );
  assert.deepEqual(h.aborted, [WORKER_CID]);
});

test('重启：10 分钟前开始的运行只剩 5 分钟，不是又给 15', async () => {
  const startedAt = T0 - 10 * 60_000;
  const h = harness({ runRowStartedAt: startedAt });

  await h.run(runningCheckpoint());

  assert.deepEqual(h.waits, [5 * 60_000], '剩余 = 真实起始 + 15 分钟 - 现在');
  assert.deepEqual(h.commits[0]?.checkpoint, {
    phase: 'run',
    workerConversationId: WORKER_CID,
    startedAt,
    deadlineAt: startedAt + TIMEOUT_MS,
  });
});

test('再重启一次也不续期：12 分钟时只剩 3 分钟，起点没有被重写', async () => {
  const startedAt = T0 - 10 * 60_000;
  const h = harness({ runRowStartedAt: startedAt });

  await h.run(runningCheckpoint());
  const stamped = h.commits[0]!.checkpoint!;

  // 两分钟后又崩了一次：这一轮的 checkpoint 已经是落盘过的那份（带 startedAt）。
  h.clock.now += 2 * 60_000;
  await h.run(stamped);

  assert.deepEqual(h.waits, [5 * 60_000, 3 * 60_000], '第二次重启读回的是真实起始时刻');
  assert.equal(
    h.commits.filter((commit) => commit.checkpoint?.status === undefined).length,
    1,
    '起始时刻只写这一次：再补写就等于又续了一轮',
  );
});

test('停摆跨过 deadline：不补跑、不重新 submit，直接按超时收尾', async () => {
  const h = harness({ runRowStartedAt: T0 - 20 * 60_000 });

  await h.run(runningCheckpoint());

  assert.deepEqual(h.submitted, [], '过点了就不再往执行会话里塞提示');
  assert.deepEqual(h.waits, [], '也不进入等待');
  assert.deepEqual(h.commits, [{ status: 'running', checkpoint: timeoutReport() }]);
  assert.deepEqual(h.aborted, [WORKER_CID]);
});

test('旧 checkpoint 且 run 行也没了：按现在补一个满窗，第二次不翻倍', async () => {
  const h = harness();

  await h.run(runningCheckpoint());
  assert.deepEqual(h.waits, [TIMEOUT_MS], '拿不到任何旧起点时只能从此刻起算');
  assert.deepEqual(h.commits[0]?.checkpoint, {
    phase: 'run',
    workerConversationId: WORKER_CID,
    startedAt: T0,
    deadlineAt: T0 + TIMEOUT_MS,
  });

  h.clock.now += 60_000;
  await h.run(h.commits[0]!.checkpoint!);
  assert.deepEqual(h.waits, [TIMEOUT_MS, TIMEOUT_MS - 60_000], '补写的那一次就是起点，之后按它算');
});

test('时钟回拨：startedAt 落在未来也只等一个窗口', async () => {
  const future = T0 + 2 * 60 * 60_000;
  const h = harness({ runRowStartedAt: future });

  await h.run(runningCheckpoint());

  assert.deepEqual(h.waits, [TIMEOUT_MS], '时钟倒退被算成「已用 0」，不是「还欠 2 小时」');
});

test('scheduledRunClock：deadlineAt 比 startedAt + timeoutMs 还远时按上限算', () => {
  const clock = scheduledRunClock({ startedAt: T0, deadlineAt: T0 + 10 * TIMEOUT_MS }, TIMEOUT_MS, T0);

  assert.equal(clock.deadlineAt, T0 + TIMEOUT_MS);
  assert.equal(clock.remainingMs, TIMEOUT_MS);
  assert.equal(clock.stamped, false, '两个字段都在，不需要再写一次');
});

test('版本仍是 v1：不为本项升版、不写 migrate', () => {
  const h = harness();

  assert.equal(h.scheduler.runTask.definition.version, 1);
  assert.equal(h.scheduler.runTask.definition.name, 'app.scheduled_run');
});
