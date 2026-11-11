/**
 * 通用工作项状态机 `app.work` v1（C1-g 工单 G3）。
 *
 * 方案：[c1g-h-i-plan.md](../../docs/refactor/c1g-h-i-plan.md) §1（尤其 §1.3 的 `await` 相位）、§1.6 的 G3 行；
 * 规格：[账本 §2](../../docs/refactor/01-spec-workitems-ledger.md)；决策 D162。
 *
 * **本文件只落 `routine_run` 这一条路径**：`open → await → report`，外加 `abort`。工单 / 分身的
 * `run` / `drain` 是**同一个定义**的下一刀（同 v1，不升版本、不写 `migrate`），这一段还没搬过来，所以 `open`
 * 对别的 `kind` 直接抛错——宁可让一个不存在调用方炸掉，也不让半成品跑起来。
 *
 * 三条写歪了就要返工的口径：
 *
 * 1. **墙钟只用注入的 `clock`**（G2 的 `routineClock()`，转调 `scheduledRunClock()`）。本文件里没有一行
 *    「剩余 = deadline − now」的算术：重启后按**真实起始时刻**算剩余、旧 checkpoint 只补写一次、过点不补跑，
 *    这三条全在那一份实现里，`test/routine-timeout-restart.test.ts` 的断言锁着。
 * 2. **等待只用 `sleepUntil` 切片**（{@link ROUTINE_AWAIT_SLICE_MS}）：提交、检查、睡一片、相位返回，harness
 *    到点再调一次。本文件**不出现** `setTimer`：`defineRunTask` 里那段「`setTimer` 与 `submission.wait()` 赛跑」
 *    是「重启续满一个窗」的唯一来源（#180 修掉的那个 bug），抄进来就是返工；也不先发一版 `setTimer` 再升 v2。
 * 3. **终态只有一条出路**：注入的 `ledger.apply`（G1 的 `applyWorkStatus`）。本文件不拼 `report:` /
 *    `report-cancel:` 这类 request id、不投卡片、不写回执正文——回执与叫醒走注入的 `delivery.*`（H4 接线）。
 *
 * 本文件**不注册**（注册在 G4 的 `platform.ts`）。不注册等于没人跑，这是对的：G3 落地时行为为零。
 */
import type { JsonValue } from '@earendil-works/chord';
import type { Context } from '@earendil-works/chord/context';
import {
  defineTask,
  type EntryId,
  type EntryRecord,
  type SubmissionRecord,
  type Task,
  type TaskId,
  type TaskRuntime,
} from '@earendil-works/pi-durable';
import { createLogger } from '../log.js';
import { renderPrompt } from '../prompts/render.js';
import { lastAssistantText } from './assignment.js';
import { conversationIdOf } from './ids.js';
import type { FailureReason } from './turn-limit.js';
import type { WorkItemStatus } from './work-items-map.js';

const log = createLogger('work');

/**
 * `await` 相位两次检查之间最长的等待（§1.3 第 6 条）：5 秒。
 *
 * 切片越短，通知越及时、进度提交越频繁；越长，重启/崩溃后浪费的时间越多。要改只改这一个常量，
 * **不要**改回 `setTimer` 赛跑。
 */
export const ROUTINE_AWAIT_SLICE_MS = 5_000;

/** 三种工作项（`work_items.kind`）。v1 只接第三种，见文件头。 */
export type WorkKind = 'assignment' | 'subagent' | 'routine_run';

/** 能进 `report` 的四个终态。`skipped` 不经过状态机（D151 由定时运行直接落列）。 */
export type WorkTerminalStatus = Extract<WorkItemStatus, 'completed' | 'failed' | 'timeout' | 'cancelled'>;

/**
 * `app.work` 的输入。前十二个字段与 `ScheduledRunInput` 一一对应（`open` 只多用一个 `workId` / `kind`），
 * G4 换 `createTask` 时不用改调度器攒参数的那一段。
 */
export interface WorkTaskInput {
  /** `work_items.id`（`sr…`）：唯一终态写口按它 CAS。 */
  workId: string;
  kind: WorkKind;
  botId: string;
  scheduleId: string;
  runId: string;
  title: string;
  prompt: string;
  scheduleSummary: string;
  timezone: string;
  trigger: 'scheduled' | 'manual';
  timeoutMin: number;
  [key: string]: JsonValue;
}

/**
 * checkpoint。`await` 的形状就是 phase2 规格 §1 + §1.3 的那五个字段，**不再留一个 `run`**：
 *
 * - `startedAt` / `deadlineAt`：墙钟的绝对时刻。写一次，之后只读（S-c）。
 * - `submitted`：执行提示已经提交过。重放看到 `true` 不再 `submit`。
 */
export type WorkTaskCheckpoint =
  | { phase: 'open' }
  | {
      phase: 'await';
      workerConversationId: string;
      startedAt?: number;
      deadlineAt?: number;
      submitted?: boolean;
    }
  | {
      phase: 'report';
      workerConversationId: string;
      status: WorkTerminalStatus;
      result: string;
      error: string;
    };

/** 任务终态的回执（harness 侧；台账侧的终态在 `work_items`）。 */
export interface WorkTaskResult {
  status: WorkTerminalStatus;
}

/**
 * 一次交付的全部数据（H4 用同一份决定投卡片 / 写 markdown / 静默）。字段与 `ScheduledRunDelivery` 对齐，
 * 多一个 `workId` / `kind`：账本回的收执行方要按工作项记 `delivered_at`。
 */
export interface WorkDelivery {
  workId: string;
  kind: WorkKind;
  botId: string;
  scheduleId: string;
  runId: string;
  title: string;
  scheduleSummary: string;
  trigger: 'scheduled' | 'manual';
  workerConversationId: string;
  status: WorkTerminalStatus;
  result: string;
  error: string;
}

/**
 * G1 `applyWorkStatus` 的入参：本文件只用到这几个字段，字段名与 `WorkStatusTransition`（`work-status.ts`）
 * 逐字对齐——G4 接线时直接把 `applyWorkStatus.bind(null, db)` 传进来，不用适配。
 */
export interface WorkTerminalWrite {
  workId: string;
  from: WorkItemStatus;
  to: WorkItemStatus;
  now: number;
  result?: string;
  error?: string;
  failureReason?: FailureReason;
}

/** G1 `WorkStatusOutcome` 里本文件要读的两项（其余字段不关心）。 */
export interface WorkLedgerOutcome {
  /** 行真的被改了。`false` 时 `rejection` 一定有。 */
  applied: boolean;
  rejection?: { code?: string; status?: WorkItemStatus };
}

/**
 * `open` 的非状态落列：`session_conversation_id` / `runtime_task_id` / `started_at` / `deadline_at`。
 *
 * 定时运行的行**建出来就是 `running`**（`ScheduledRunStatus` 没有 `queued`，账本 §2.1），所以这一步不是状态
 * 迁移，G1 的写口也不接「同态更新」——它是接线方（G4）对自己那张表的 open 落列。`started_at` / `deadline_at`
 * 必须与 checkpoint 里那两个是**同一绝对时刻**（§1.3）。
 */
export interface WorkStarted {
  workId: string;
  sessionConversationId: string;
  runtimeTaskId: string;
  startedAt: number;
  deadlineAt: number;
  now: number;
}

/**
 * 定时运行的墙钟（G2 `routineClock()` 的形状，与 `scheduledRunClock()` 逐字一致）。
 *
 * G3 不实现它、也不在本文件里补算：接线方传 G2 那一个，测试传真的 `scheduledRunClock`。
 */
export type WorkClock = (
  checkpoint: { startedAt?: number; deadlineAt?: number },
  timeoutMs: number,
  now: number,
  fallbackStartedAt?: number,
) => { startedAt: number; deadlineAt: number; remainingMs: number; stamped: boolean };

/** 交付三件套（H4 接线；测试用假实现）。三个都**不**写库、不改状态。 */
export interface WorkDeliveryPorts {
  /** 终态回执：工单 / 分身投父会话（C1-h 的合并与送达账本在这里面）。 */
  terminal(delivery: WorkDelivery): Promise<void>;
  /** 取消回执：display-only 的 note，不叫醒模型。 */
  cancel(delivery: WorkDelivery): Promise<void>;
  /** 定时运行的直投 / 叫醒（S-a、D122 的静默规则在 H4 里判）。 */
  routine(delivery: WorkDelivery): Promise<void>;
}

/**
 * `app.work` 需要的外部能力。每一个都是一行绑定（G4 / H4 接线表见 PR 说明），本文件不 import
 * `platform.ts` / `db.ts`：定义要能独立合并，也要能在假实现上跑完整个相位。
 */
export interface WorkTaskDeps {
  /** G1 的唯一终态写口（`applyWorkStatus`，第一个参数由接线方绑定）。 */
  apply(change: WorkTerminalWrite): WorkLedgerOutcome;
  /** `open` 的非状态落列，见 {@link WorkStarted}。 */
  markStarted(started: WorkStarted): void;
  /** G2 的 `routineClock()`。 */
  clock: WorkClock;
  /** 建 / 复用执行会话（`Platform.createTaskWorkerConversation`）。 */
  createWorker(input: {
    botId: string;
    workId: string;
    title: string;
    runtimeTaskId: TaskId<WorkTaskResult>;
  }): Promise<{ conversationId: string }>;
  /** 中止执行会话（`Platform.abortConversation`：先放审批，再 abort）。 */
  abortWorker(conversationId: string, ctx: Context): Promise<void>;
  /**
   * 读执行会话的转录：`entryId` 给了就读那一条，否则升序前 `limit` 条（结果抽取用，与
   * `defineRunTask` 里那两个闭包同一个读法）。
   */
  transcript(
    conversationId: string,
    query: { entryId?: EntryId; limit?: number },
    ctx: Context,
  ): Promise<readonly EntryRecord[]>;
  /** 执行会话里的实时失败（`Platform.liveState(id).failure`）。不给 = 不看（不会因此判成功）。 */
  liveFailure?(conversationId: string): Promise<string | undefined>;
  /** 定时运行行上的 `startedAt`：旧 checkpoint 的兜底起点（S-c 的 `fallbackStartedAt`）。 */
  runStartedAt?(runId: string): number | undefined;
  /** 注入的墙钟。默认 `Date.now()`；测试给假时钟，不真等。 */
  now?(): number;
  delivery: WorkDeliveryPorts;
}

export type WorkTask = Task<WorkTaskInput, WorkTaskCheckpoint, WorkTaskResult, object>;
type WorkRuntime = TaskRuntime<WorkTaskInput, WorkTaskCheckpoint, WorkTaskResult, object>;

/** `timeoutMin` 的毫秒版，与 `scheduler.runTimeoutMs()` 同一个式子（下限 1 分钟）。 */
function timeoutMsOf(timeoutMin: number): number {
  return Math.max(1, timeoutMin) * 60_000;
}

/** 超时收尾的错误文案：与 `defineRunTask` 的收尾逐字一致（用户看得出是同一件事）。 */
export function timeoutTextOf(timeoutMin: number): string {
  return `超过单任务墙钟上限（${timeoutMin} 分钟）`;
}

/** 执行提示的 requestId：与 `defineRunTask` 里那个逐字一致，重放不产生第二条。 */
export function routineExecRequestId(runId: string): string {
  return `sched-exec:${runId}`;
}

/** `report` 相位的 checkpoint（不带 `phase`，由 {@link toReport} 补）。 */
type ReportCheckpoint = {
  workerConversationId: string;
  status: WorkTerminalStatus;
  result: string;
  error: string;
};

/**
 * 执行提示。**逐字搬自 `defineRunTask` 的 `run` 相位**（三行 `renderPrompt` + 时区格式化）：提示词本体在 md 里，
 * 本文件不写句子。为什么搬而不是复用：老定义本版只剩「收尾在途」，下一版删；现在去抽它会同时改到 `setTimer` 那段，
 * 而方案 §1.1 明确禁止改 `defineRunTask` 的函数体。
 */
function executionPromptOf(input: WorkTaskInput, at: number): string {
  const triggerLabel =
    input.trigger === 'manual'
      ? renderPrompt('events/routine-trigger-manual')
      : renderPrompt('events/routine-trigger-scheduled', { routine: { schedule: input.scheduleSummary } });
  let formattedNow = new Date(at).toISOString();
  try {
    formattedNow = new Date(at).toLocaleString('zh-CN', { timeZone: input.timezone, hour12: false });
  } catch {
    // keep ISO fallback（时区字符串坏了不能让一次定时运行直接失败）
  }
  return renderPrompt('events/routine', {
    routine: {
      title: input.title,
      trigger: triggerLabel,
      now: formattedNow,
      timezone: input.timezone,
      prompt: input.prompt,
    },
  });
}

/** 进 `report` 相位。终态写库与交付都在 `report`，一个地方算一次幂等。 */
async function toReport(runtime: WorkRuntime, ctx: Context, checkpoint: ReportCheckpoint): Promise<void> {
  await runtime.commit(
    () => ({ status: 'running' as const, checkpoint: { phase: 'report' as const, ...checkpoint } }),
    ctx,
  );
}

/**
 * 读这一次提交的记录。`submitted: true` 之后，它是唯一能回答「结算了没有」的地方：
 * `queued` / `placed` = 还没完，`done` / `unanswered` = 终态。
 */
async function readSubmission(
  runtime: WorkRuntime,
  workerCid: string,
  runId: string,
  ctx: Context,
): Promise<SubmissionRecord | undefined> {
  let record: SubmissionRecord | undefined;
  // 只读的 commit：回调里只能走 `tx`（`TaskRuntime.commit` 的约定），返回 `undefined` = 不改任务状态。
  await runtime.commit(async (tx) => {
    record = await tx.submissionByRequest(conversationIdOf(workerCid), routineExecRequestId(runId));
    return undefined;
  }, ctx);
  return record;
}

/**
 * 结果正文：先读结算记录指向的那一条（最准），读不到再按相位排前 200 条找**第一条**带助手文本的
 * （与 `defineRunTask` 的 `extractRunStatsAndAnswer` 同一个读法；`turns` / `cost` 不在 G1 的写口字段里，不取）。
 */
async function readAnswer(
  deps: WorkTaskDeps,
  workerCid: string,
  answerId: EntryId | undefined,
  ctx: Context,
): Promise<string> {
  if (answerId !== undefined) {
    const exact = await deps.transcript(workerCid, { entryId: answerId }, ctx);
    const exactText = lastAssistantText(exact[0]?.model ?? []);
    if (exactText.trim()) return exactText.trim();
  }
  const all = await deps.transcript(workerCid, { limit: 200 }, ctx);
  for (const record of all) {
    const candidate = lastAssistantText(record.model ?? []);
    if (candidate.trim()) return candidate.trim();
  }
  return '';
}

/**
 * 终态写入的字段按账本 §2.2 的「副作用」列逐个给：写口对不在该迁移字段表里的参数直接拒（`unused-field`），
 * 所以 `completed` 不带 `error`、`failed` 不带 `result`。`failed` 的原因今天只有 `unknown`（定时运行不分类模型错误）。
 */
function terminalWriteOf(workId: string, checkpoint: ReportCheckpoint, at: number): WorkTerminalWrite {
  const base: WorkTerminalWrite = { workId, from: 'running', to: checkpoint.status, now: at };
  switch (checkpoint.status) {
    case 'completed':
      return { ...base, result: checkpoint.result };
    case 'timeout':
      return { ...base, result: checkpoint.result, error: checkpoint.error };
    case 'cancelled':
      return base;
    case 'failed':
    default:
      return { ...base, error: checkpoint.error, failureReason: 'unknown' };
  }
}

/** 收尾：写 harness 终态。
 */
async function finish(runtime: WorkRuntime, ctx: Context, status: WorkTerminalStatus): Promise<void> {
  await runtime.commit(
    () => ({
      status: 'terminal' as const,
      outcome: { status: 'completed' as const, result: { status } },
    }),
    ctx,
  );
}

/** `WorkDelivery` 的唯一构造处：交付三件套拿到的字段完全一致。 */
function deliveryOf(
  input: WorkTaskInput,
  workerConversationId: string,
  checkpoint: ReportCheckpoint,
): WorkDelivery {
  return {
    workId: input.workId,
    kind: input.kind,
    botId: input.botId,
    scheduleId: input.scheduleId,
    runId: input.runId,
    title: input.title,
    scheduleSummary: input.scheduleSummary,
    trigger: input.trigger,
    workerConversationId,
    status: checkpoint.status,
    result: checkpoint.result,
    error: checkpoint.error,
  };
}

/** 定义 `app.work` v1。**不注册**：注册表在 `platform.ts`，G4 追加。 */
export function defineWorkTask(deps: WorkTaskDeps): WorkTask {
  const now = (): number => (deps.now ? deps.now() : Date.now());

  /**
   * 睡到 `min(现在 + 5 秒, deadlineAt)`，然后**相位返回**（§1.3 第 5 条）。到点由 harness 重新调 `await`。
   * 不睡超过 deadline：醒来那一刻正好走进「过点」分支。
   */
  const sleepSlice = async (
    runtime: WorkRuntime,
    checkpoint: Extract<WorkTaskCheckpoint, { phase: 'await' }>,
    deadlineAt: number,
    ctx: Context,
  ): Promise<void> => {
    await runtime.sleepUntil(Math.min(now() + ROUTINE_AWAIT_SLICE_MS, deadlineAt), checkpoint, ctx);
  };

  return defineTask<WorkTaskInput, WorkTaskCheckpoint, WorkTaskResult, object>({
    name: 'app.work',
    version: 1,
    initial: () => ({ phase: 'open' }),
    phases: {
      open: async (task, runtime, ctx) => {
        const input = task.input;
        // v1 只接定时运行（文件头）：工单 / 分身的 run/drain 还没搬过来，不能让它们排队跑起来。
        if (input.kind !== 'routine_run') {
          throw new Error(`app.work v1 只接 routine_run，收到 ${String(input.kind)}`);
        }

        // 起始时刻优先用 run 行上的那一个（`launchRun` 认领槽位的时刻）：这就是 S-c 说的「真实起始」，
        // 重启时窗口不会从重启那一刻重新数。没有行（演练 / 手建）才退到此刻。
        const fallbackStart = deps.runStartedAt?.(input.runId);
        const startedAt = typeof fallbackStart === 'number' && fallbackStart > 0 ? fallbackStart : now();
        const deadlineAt = startedAt + timeoutMsOf(input.timeoutMin);

        const { conversationId } = await deps.createWorker({
          botId: input.botId,
          workId: input.workId,
          title: `[定时] ${input.title}`,
          runtimeTaskId: runtime.taskId,
        });

        // `work_items.deadline_at` 与 checkpoint 的 `deadlineAt` 是**同一绝对时刻**（§1.3）。定时运行的行建出来
        // 就是 `running`，这里只落列、不迁移状态。
        deps.markStarted({
          workId: input.workId,
          sessionConversationId: conversationId,
          runtimeTaskId: String(runtime.taskId),
          startedAt,
          deadlineAt,
          now: now(),
        });

        await runtime.commit(
          () => ({
            status: 'running' as const,
            checkpoint: {
              phase: 'await' as const,
              workerConversationId: conversationId,
              startedAt,
              deadlineAt,
              submitted: false,
            },
          }),
          ctx,
        );
      },
      await: async (task, runtime, ctx) => {
        const input = task.input;
        const cp = task.state.checkpoint;
        const workerCid = cp.workerConversationId;
        const timeoutMs = timeoutMsOf(input.timeoutMin);

        // §1.3 第 1 条：剩余 / 起始 / deadline / stamped 全部来自注入的时钟，本文件不重算。
        const clock = deps.clock(cp, timeoutMs, now(), deps.runStartedAt?.(input.runId));

        const worker = await runtime.conversation(conversationIdOf(workerCid), ctx);
        if (!worker) {
          // 执行会话已经没了：按 failed 进 report，不再睡一片把 timeout 拖过（§1.3 第 4 条）。
          await toReport(runtime, ctx, {
            workerConversationId: workerCid,
            status: 'failed',
            result: '',
            error: `定时任务工作会话 ${workerCid} 不存在`,
          });
          return;
        }

        // §1.3 第 2 条：过点就 abort + timeout，**不补跑、不重新 submit**。
        if (clock.remainingMs <= 0) {
          await deps.abortWorker(workerCid, ctx);
          deps.apply({
            workId: input.workId,
            from: 'running',
            to: 'timeout',
            now: now(),
            result: '',
            error: timeoutTextOf(input.timeoutMin),
          });
          await toReport(runtime, ctx, {
            workerConversationId: workerCid,
            status: 'timeout',
            result: '',
            error: timeoutTextOf(input.timeoutMin),
          });
          return;
        }

        // §1.3 第 3 条：时间戳只补写这一次（旧 checkpoint）。写第二次就等于每次重启都续一轮。
        let checkpoint = cp;
        if (clock.stamped) {
          checkpoint = { ...checkpoint, startedAt: clock.startedAt, deadlineAt: clock.deadlineAt };
          await runtime.commit(() => ({ status: 'running' as const, checkpoint }), ctx);
        }

        // §1.3 第 3 条：执行提示只提交一次，重放看到 `submitted` 不再提交。
        if (!checkpoint.submitted) {
          const executionPrompt = executionPromptOf(input, now());
          await worker.submit(
            {
              type: 'input',
              content: executionPrompt,
              whenBusy: 'followUp',
              requestId: routineExecRequestId(input.runId),
              entry: {
                kind: 'app.chat',
                data: { author: 'system', text: executionPrompt, at: now() },
              },
            },
            ctx,
          );
          checkpoint = { ...checkpoint, submitted: true };
          await runtime.commit(() => ({ status: 'running' as const, checkpoint }), ctx);
          await sleepSlice(runtime, checkpoint, clock.deadlineAt, ctx);
          return;
        }

        // §1.3 第 4 条：已经交过了，看这一刻结算了没有。
        const record = await readSubmission(runtime, workerCid, input.runId, ctx);
        if (record === undefined) {
          // 交过但记录不见了：这一次执行已经丢了，按 failed 收尾，不睡。
          await toReport(runtime, ctx, {
            workerConversationId: workerCid,
            status: 'failed',
            result: '',
            error: `定时任务工作会话 ${workerCid} 里找不到这次执行记录`,
          });
          return;
        }
        if (record.status === 'done' || record.status === 'unanswered') {
          const failure = deps.liveFailure ? await deps.liveFailure(workerCid) : undefined;
          const ok = record.status === 'done' && !failure;
          const result = ok ? await readAnswer(deps, workerCid, record.status === 'done' ? record.answer : undefined, ctx) : '';
          const error = ok
            ? ''
            : record.status === 'unanswered'
              ? `运行未完成：${String(record.reason)}${failure ? `（${failure}）` : ''}`
              : failure || '定时任务执行失败';
          await toReport(runtime, ctx, {
            workerConversationId: workerCid,
            status: ok ? 'completed' : 'failed',
            result,
            error,
          });
          return;
        }

        // 还在排队 / 正在跑：睡一片再看（§1.3 第 5 条）。
        await sleepSlice(runtime, checkpoint, clock.deadlineAt, ctx);
      },
      report: async (task, runtime, ctx) => {
        const input = task.input;
        const cp = task.state.checkpoint;

        // 终态写库只在这一个地方：`apply` 是 G1 的 CAS 写口。
        const outcome = deps.apply(terminalWriteOf(input.workId, cp, now()));
        const alreadyTarget = outcome.rejection?.status === cp.status;
        if (!outcome.applied && !alreadyTarget) {
          // 别的终态抢先（例如取消）：状态是它的，这条回执不发。
          log.warn(
            `work ${input.workId}: 终态 ${cp.status} 没写进去（行的状态是 ${outcome.rejection?.status ?? '未知'}），这次不回执`,
          );
          await finish(runtime, ctx, cp.status);
          return;
        }

        // 交付抛错不吞：这一次调用失败，harness 会重来。重来时 CAS 命中 0 行、但行仍是目标终态，
        // 仍会再交付一次——挡重复的是 H4 里确定的 requestId（D42），不是这里的状态机。
        // `timeout` 是例外：它在 `await` 里已经写过（§1.3 第 2 条），这里 CAS 0 行、靠 alreadyTarget 交付。
        const delivery = deliveryOf(input, cp.workerConversationId, cp);
        if (input.kind === 'routine_run') await deps.delivery.routine(delivery);
        else await deps.delivery.terminal(delivery);

        await finish(runtime, ctx, cp.status);
      },
    },
    abort: async (task, runtime, ctx) => {
      const input = task.input;
      const cp = task.state.checkpoint;
      const at = now();
      const workerCid = 'workerConversationId' in cp ? cp.workerConversationId : undefined;

      if (workerCid !== undefined) {
        try {
          await deps.abortWorker(workerCid, ctx);
        } catch (error) {
          log.warn(`work ${input.workId}: 中止执行会话 ${workerCid} 失败`, error);
        }
      }

      // 定时运行的行建出来就是 `running`；`queued` 这一支现在走不到（留给将来接进来的工单）。
      let outcome = deps.apply({ workId: input.workId, from: 'running', to: 'cancelled', now: at });
      if (!outcome.applied && outcome.rejection?.status === 'queued') {
        outcome = deps.apply({ workId: input.workId, from: 'queued', to: 'cancelled', now: at });
      }

      if (outcome.applied) {
        // 取消回执是 display-only 的 note（账本 §3.1）：不叫醒模型。
        try {
          await deps.delivery.cancel(
            deliveryOf(input, workerCid ?? '', { workerConversationId: workerCid ?? '', status: 'cancelled', result: '', error: '' }),
          );
        } catch (error) {
          // abort 必须走到 terminal：没送出去的取消回执由 H4 的巡检补（`receipt=required` + `delivered_at IS NULL`）。
          log.warn(`work ${input.workId}: 取消回执没送出去`, error);
        }
      }

      await runtime.commit(
        () => ({
          status: 'terminal' as const,
          outcome: { status: 'aborted' as const, reason: 'cancelled', result: { status: 'cancelled' as const } },
        }),
        ctx,
      );
    },
  });
}

export type { WorkRuntime };
