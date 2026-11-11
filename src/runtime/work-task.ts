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
  type Task,
  type TaskId,
  type TaskRuntime,
} from '@earendil-works/pi-durable';
import { createLogger } from '../log.js';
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

/** 定义 `app.work` v1。**不注册**：注册表在 `platform.ts`，G4 追加。 */
export function defineWorkTask(deps: WorkTaskDeps): WorkTask {
  const now = (): number => (deps.now ? deps.now() : Date.now());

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
      await: async () => {
        throw new Error('app.work: await 相位还没实现');
      },
      report: async () => {
        throw new Error('app.work: report 相位还没实现');
      },
    },
    abort: async () => {
      throw new Error('app.work: abort 还没实现');
    },
  });
}

export type { WorkRuntime };
