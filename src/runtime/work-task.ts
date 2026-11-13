/**
 * 通用工作项状态机 `app.work` v1（C1-g 工单 G3 / G3b）。
 *
 * 方案：[c1g-h-i-plan.md](../../docs/archive/refactor/c1g-h-i-plan.md) §1（尤其 §1.3 的 `await` 相位）、§1.6 的 G3 行；
 * 规格：[账本 §2](../../docs/archive/refactor/01-spec-workitems-ledger.md)；决策 D162。
 *
 * **三条路径，一个定义（仍是 v1）**：
 * - `routine_run`：`open → await → report`（G3；`await` 只服务它）。
 * - `assignment`：`open → run → drain → report`（G3b）。续跑轮没有 `open`，`initial` 直接从 `run` 起。
 * - `subagent`：`open → run → drain → report`；`open` 可复用 `reusedConversationId` 指向的会话。
 *
 * 相位执行实现位于 [work-task-phases.ts](./work-task-phases.ts)；本文件保留契约类型、切片常数、`withWorkLogScope`
 * 包装及 `defineWorkTask` 入口，并按原导出面 re-export 相位辅助函数。
 */
import type { Context } from '@earendil-works/chord/context';
import {
  defineTask,
  type Conversation,
  type EntryId,
  type EntryRecord,
  type Task,
  type TaskId,
  type TaskRuntime,
} from '@earendil-works/pi-durable';
import { runWithLogContext } from '../log.js';
import type { LogContext } from '../log.js';
import type { FailureReason } from './turn-limit.js';
import type { WorkKind } from './work-kind.js';
import type { WorkStatusOutcome, WorkStatusTransition } from './work-status.js';
import type { WorkItemStatus } from './work-items-map.js';
import {
  WORK_DRAIN_POLL_MS,
  abortPhase,
  awaitPhase,
  drainPhase,
  initialCheckpoint,
  openPhase,
  renderRoutineExecutionPrompt,
  reportPhase,
  routineExecRequestId,
  runPhase,
  timeoutTextOf,
  type AwaitCheckpoint,
  type WorkPhaseEnv,
} from './work-task-phases.js';

export { WORK_DRAIN_POLL_MS, renderRoutineExecutionPrompt, routineExecRequestId, timeoutTextOf };

/**
 * `await` 相位两次检查之间最长的等待（§1.3 第 6 条）：5 秒。
 *
 * 等待只用 `sleepUntil` 切片，由 harness 到点重新唤起，不在本状态机里引入竞争定时器。
 */
export const ROUTINE_AWAIT_SLICE_MS = 5_000;

/** 能进 `report` 的四个终态。`skipped` 不经过状态机（D151 由定时运行直接落列）。 */
export type WorkTerminalStatus = Extract<WorkItemStatus, 'completed' | 'failed' | 'timeout' | 'cancelled'>;

/**
 * `app.work` 的输入：一份 JSON，由 `kind` 判别。某个 `kind` 不用的字段缺席，不填空串凑数。
 */
export interface WorkTaskInput {
  /** `work_items.id`：唯一终态写口按它 CAS。工单 `t…`、分身 `sa…`、定时运行 `sr…`。 */
  workId: string;
  kind: WorkKind;
  title: string;
  /** 单任务墙钟上限（分钟）。三种 kind 都有，下限 1 分钟。 */
  timeoutMin: number;
  /** 执行方 Bot：定时运行的 owner、分身的 owner + executor，也是工单 `open` 里建会话的那个。 */
  botId?: string;
  // ---------------------------------------------------------------- routine_run
  scheduleId?: string;
  runId?: string;
  prompt?: string;
  scheduleSummary?: string;
  timezone?: string;
  trigger?: 'scheduled' | 'manual';
  // ---------------------------------------------------------------- assignment
  /** 工单的目标 Bot。带着，`open` 不再 `getTask`。 */
  executorBotId?: string;
  /** 派单方（回执的 `from` / `to`）。 */
  fromBotId?: string;
  /** 派单方会话：回执投在这里（今天叫 `fromConversationId`）。 */
  originConversationId?: string;
  /** 工单 spec。续跑轮不带（`run` 不得再提交 `events/task-spec`）。 */
  spec?: string;
  /** 续跑轮：同一行再起一轮，`initial` 直接从 `run` 开始。 */
  resume?: boolean;
  /** 续跑轮次（`apply(failed→running)` 返回的 `resume_round`，不是自己 +1），只用来拼 `task-continue:` id。 */
  round?: number;
  /** 续跑轮的执行会话：`open` 不建会话，直接用这一个。 */
  sessionConversationId?: string;
  /** 工单的执行方 dm（inbound 卡与回执副本落在这里）。 */
  dmConversationId?: string;
  // ---------------------------------------------------------------- subagent
  /** 分身的父会话（回执跟进落在这里）。 */
  parentConversationId?: string;
  /** 续用轮：上一轮的分身会话，`open` 复用而不新建。 */
  reusedConversationId?: string;
}

/**
 * `run` / `drain` / `report` 带过去的一轮失败（D146）：`failureReason` 三值加空串，其余是回执文案的材料。
 */
export interface WorkSettleCarry {
  failureReason?: FailureReason;
  /** `tool rounds`（从 `settled.detail` 的 `"3 turns"` 解析）。只活在 checkpoint / delivery 里。 */
  turns?: number;
  /** 会话的 `pi.agent.maxTurns`：轮次文案的分母。 */
  maxTurns?: number;
  /** 供应商原文（`model_error` 的 `detail`，否则会话里最后一条 `errorMessage`）。 */
  errorText?: string;
}

/**
 * checkpoint。三种 kind 共用一份，相位名区分形状：
 * - `await`：只有 `routine_run` 走（墙钟两个绝对时刻 + `submitted`）。
 * - `run` / `drain`：工单 / 分身。`startedAt` 是这一轮起点；`dmConversationId` 只有工单有。
 * - `report`：终态与回执正文，`workerConversationId` 与 routine 同名。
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
  | ({ phase: 'run'; sessionConversationId: string; dmConversationId?: string; startedAt: number } & WorkSettleCarry)
  | ({ phase: 'drain'; sessionConversationId: string; dmConversationId?: string; startedAt: number } & WorkSettleCarry)
  | ({
      phase: 'report';
      workerConversationId: string;
      dmConversationId?: string;
      status: WorkTerminalStatus;
      result: string;
      error: string;
      /** D220：定时运行调过 `routine_complete` 才有（`result` 已经是它的 `summary`）。 */
      notify?: boolean;
    } & WorkSettleCarry);

/** 任务终态的回执（harness 侧；台账侧的终态在 `work_items`）。 */
export interface WorkTaskResult {
  status: WorkTerminalStatus;
}

/**
 * 一次交付的全部数据（H4 用同一份决定投卡片 / 写 markdown / 静默）。kind 不用的字段缺席。
 */
export interface WorkDelivery {
  workId: string;
  kind: WorkKind;
  /** 执行方 / 分身所有者 / 定时运行的 Bot。 */
  botId: string;
  title: string;
  /** 定时运行：计划 / 运行 / 摘要 / 触发方式。工单 / 分身缺席。 */
  scheduleId?: string;
  runId?: string;
  scheduleSummary?: string;
  trigger?: 'scheduled' | 'manual';
  workerConversationId: string;
  status: WorkTerminalStatus;
  result: string;
  error: string;
  /** D220：定时运行的 `routine_complete.notify`。没调收尾工具 / 别的 kind 缺席。 */
  notify?: boolean;
  /** 工单：回执的收件人（派单方）与它的会话。 */
  fromBotId?: string;
  originConversationId?: string;
  /** 工单 / 分身：执行方 dm（inbound 卡与回执副本落在这里）。 */
  dmConversationId?: string;
  /** 分身：父会话。 */
  parentConversationId?: string;
  /** D146 的命名失败：回执正文（标题 / 原因）由适配器拼，相位只把材料带过来。 */
  failureReason?: FailureReason;
  turns?: number;
  maxTurns?: number;
  errorText?: string;
}

/** G1 `applyWorkStatus` 的入参 / 返回（第一个参数由接线方绑定）。 */
export type WorkLedgerWrite = WorkStatusTransition;
export type WorkLedgerOutcome = WorkStatusOutcome;

/**
 * routine `open` 的非状态落列：`session_conversation_id` / `runtime_task_id` / `started_at` / `deadline_at`。
 * 只填还是 NULL 的列，不改 `status`，不写事件。
 */
export interface WorkOpenColumns {
  workId: string;
  sessionConversationId: string;
  runtimeTaskId: string;
  startedAt: number;
  /** 只有 routine 写（工单 / 分身不写）。 */
  deadlineAt?: number;
  now: number;
}

/** 工单 / 分身相位所需的两条会话读口，形状与 `PluginServices` 同名成员一致。 */
export interface WorkSessionProbe {
  readonly conversationBusy?: (conversationId: string) => Promise<boolean>;
  readonly conversationById: (conversationId: string) => Promise<Conversation | undefined>;
}

/** 交付三件套（H4 接线；测试用假实现）。三个都不写库、不改状态。 */
export interface WorkDeliveryPorts {
  /** 终态回执：工单 / 分身投父会话。 */
  terminal(delivery: WorkDelivery): Promise<void>;
  /** 取消回执：display-only 的 note，不叫醒模型。 */
  cancel(delivery: WorkDelivery): Promise<void>;
  /** 定时运行的直投 / 叫醒。 */
  routine(delivery: WorkDelivery): Promise<void>;
}

/**
 * `app.work` 需要的外部能力。每一个都是一行绑定，本文件不 import `platform.ts` / `db.ts`。
 */
export interface WorkTaskDeps {
  /** G1 的唯一终态写口（`applyWorkStatus`，第一个参数由接线方绑定）。 */
  apply(change: WorkLedgerWrite): WorkLedgerOutcome;
  /** routine `open` 的非状态落列，见 {@link WorkOpenColumns}。 */
  stampOpenColumns(columns: WorkOpenColumns): void;
  /** 建 / 复用执行会话（`Platform.createTaskWorkerConversation`）。 */
  createWorker(input: {
    botId: string;
    workId: string;
    /** 哪种工作要这个会话：`routine_run` 必须查得到运行行（查不到会退成普通任务口吻，接线方要记一条 warn）。 */
    kind: WorkKind;
    title: string;
    runtimeTaskId: TaskId<WorkTaskResult>;
  }): Promise<{ conversationId: string }>;
  /** 工单 `open` 的执行方 dm：inbound 卡投在这里，checkpoint 也存它。 */
  ensureDm?(botId: string): Promise<{ conversationId: string }>;
  /** 中止执行会话（`Platform.abortConversation`：先放审批，再 abort）。 */
  abortWorker(conversationId: string, ctx: Context): Promise<void>;
  /** 读执行会话的转录：`entryId` / `range` / `limit` 三种查询方式。 */
  transcript(
    conversationId: string,
    query: { entryId?: EntryId; range?: { min: EntryId; max: EntryId }; limit?: number },
    ctx: Context,
  ): Promise<readonly EntryRecord[]>;
  /** 执行会话里的实时失败（`Platform.liveState(id).failure`）。 */
  liveFailure?(conversationId: string): Promise<string | undefined>;
  /** 定时运行行上的 `startedAt`：旧 checkpoint 的兜底起点。 */
  runStartedAt?(runId: string): number | undefined;
  /** 工单 / 分身的会话读口。 */
  session?: WorkSessionProbe;
  /** 会话的 `pi.agent.maxTurns`：只有工单撞 `turn_limit` 时才问。 */
  maxTurnsOf?(conversationId: string): Promise<number | undefined>;
  /** 工单会话的 driver 注册（`message_task` 靠它把插话递进会话）。 */
  driver?(conversationId: string, workId: string, registered: boolean): void;
  /** 工单行刚翻成 `running` 后的看板推送通知。 */
  boardStarted?(workId: string): void;
  /** 注入的墙钟。默认 `Date.now()`；测试给假时钟，不真等。 */
  now?(): number;
  delivery: WorkDeliveryPorts;
}

export type WorkTask = Task<WorkTaskInput, WorkTaskCheckpoint, WorkTaskResult, object>;
export type WorkRuntime = TaskRuntime<WorkTaskInput, WorkTaskCheckpoint, WorkTaskResult, object>;

/** 执行会话 id 在四种 checkpoint 里的字段名。 */
function workerConversationOf(state: WorkTaskCheckpoint): string | undefined {
  if (state.phase === 'await' || state.phase === 'report') return state.workerConversationId;
  if (state.phase === 'run' || state.phase === 'drain') return state.sessionConversationId;
  return undefined;
}

/**
 * R-15（D205）：一行工作项的日志作用域（`taskId` / `traceId` = `workId`）。
 */
function workLogScope(subject: { input: WorkTaskInput; state: WorkTaskCheckpoint }): LogContext {
  return {
    botId: subject.input.botId,
    taskId: subject.input.workId,
    traceId: subject.input.workId,
    conversationId: workerConversationOf(subject.state),
  };
}

/** 把 `app.work` 的相位与 `abort` 包进 `workLogScope`。 */
function withWorkLogScope(task: WorkTask): WorkTask {
  type Phase = (subject: { input: WorkTaskInput; state: WorkTaskCheckpoint }, runtime: never, ctx: Context) => Promise<unknown>;
  const scope =
    (handler: Phase) =>
    (subject: { input: WorkTaskInput; state: WorkTaskCheckpoint }, runtime: never, ctx: Context): Promise<unknown> =>
      runWithLogContext(workLogScope(subject), () => handler(subject, runtime, ctx));

  const phases: Record<string, unknown> = {};
  for (const [name, handler] of Object.entries(task.definition.phases)) {
    phases[name] = scope(handler as unknown as Phase);
  }
  const { definition } = task;
  return {
    ...task,
    definition: { ...definition, phases, abort: scope(definition.abort as unknown as Phase) },
  } as unknown as WorkTask;
}

/** 定义 `app.work` v1。**不注册**：注册表在 `platform.ts`，G4 追加。 */
export function defineWorkTask(deps: WorkTaskDeps): WorkTask {
  const now = (): number => (deps.now ? deps.now() : Date.now());

  /**
   * 睡到 `min(现在 + 5 秒, deadlineAt)`，然后相位返回，由 harness 到点重新调用 `await`。
   */
  const sleepSlice = async (
    runtime: WorkRuntime,
    checkpoint: AwaitCheckpoint,
    deadlineAt: number,
    ctx: Context,
  ): Promise<void> => {
    await runtime.sleepUntil(Math.min(now() + ROUTINE_AWAIT_SLICE_MS, deadlineAt), checkpoint, ctx);
  };

  const env: WorkPhaseEnv = { deps, now, sleepSlice };

  const task = defineTask<WorkTaskInput, WorkTaskCheckpoint, WorkTaskResult, object>({
    name: 'app.work',
    version: 1,
    initial: (input) => initialCheckpoint(input, now),
    phases: {
      open: (subject, runtime, ctx) => openPhase(env, subject.input, runtime, ctx),
      await: (subject, runtime, ctx) => awaitPhase(env, subject.input, subject.state.checkpoint, runtime, ctx),
      run: (subject, runtime, ctx) => runPhase(env, subject.input, subject.state.checkpoint, runtime, ctx),
      drain: (subject, runtime, ctx) => drainPhase(env, subject.input, subject.state.checkpoint, runtime, ctx),
      report: (subject, runtime, ctx) => reportPhase(env, subject.input, subject.state.checkpoint, runtime, ctx),
    },
    abort: (subject, runtime, ctx) => abortPhase(env, subject.input, subject.state.checkpoint, runtime, ctx),
  });
  return withWorkLogScope(task);
}
