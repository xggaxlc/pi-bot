/**
 * `app.work` v1 的契约类型：输入、checkpoint、结果、回执、注入依赖。
 *
 * 从 [work-task.ts](./work-task.ts) 拆出、只放类型：相位文件（`work-task-phases.ts` / `work-phase-routine.ts` /
 * `work-phase-common.ts`）从这里取类型，就不必反过来 import 状态机入口，`work-task.ts` 与相位文件之间不成环。
 * `work-task.ts` 原样 re-export 这些名字，外部调用方不用改。
 */
import type { Context } from '@earendil-works/chord/context';
import type { Conversation, EntryId, EntryRecord, Task, TaskId, TaskRuntime } from '@earendil-works/pi-durable';
import type { ModelRef, ThinkingLevel } from '../domain/types.js';
import type { RoutineCompletion } from './routines/outcome.js';
import type { FailureReason } from './turn-limit.js';
import type { WorkKind } from './work-kind.js';
import type { WorkStatusOutcome, WorkStatusTransition } from './work-status.js';
import type { WorkItemStatus } from '../db/work-items-map.js';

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
  /** 分身或定时任务指定模型（缺席继承 Bot 默认模型）。 */
  model?: ModelRef;
  /** ACP 模型选定时的显示名（与 `model` 一起写入会话覆写）。 */
  modelName?: string;
  /** 定时任务 `continue` 复用会话切回「跟随 Bot 默认」时，显式清除 `app.thread.model` 并同步回 Bot 模型。 */
  clearModel?: boolean;
  /** 分身或定时任务指定思考等级（缺席继承 Bot 默认思考等级，按目标模型钳位）。 */
  thinkingLevel?: ThinkingLevel;
  /** 分身或 ACP 定时任务切换到不支持思考等级的模型时，显式清除 `app.thread.thinkingLevel` 与 `pi.agent.thinkingLevel`。 */
  clearThinkingLevel?: boolean;
  /** 定时任务 `continue` 复用会话切回「跟随 Bot 默认思考等级」时，清除 `app.thread.thinkingLevel` 并同步 Bot 当前思考等级。 */
  inheritBotThinking?: boolean;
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
 *
 * `afterEntryId` 只在续跑轮（`resume`）的 `drain` checkpoint 里出现：提交 `continue` 前会话的最后一条 entry，
 * 也就是本轮的会话下界。entry id 单调递增，`drain` 读「本轮供应商错误」时用它把上一轮留在会话里的
 * `stopReason:'error'` 挡在外面（#543 P1-2 / #897）。首轮会话是新的，不需要下界（字段缺席）。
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
  | ({
      phase: 'run';
      sessionConversationId: string;
      dmConversationId?: string;
      startedAt: number;
      afterEntryId?: EntryId;
      /** 本轮是否已因空收尾（无正文且无工具调用）自动续过一次（持久化在 checkpoint，重启不重复续）。 */
      emptyAutoContinued?: boolean;
      /** 自动续跑轮提交前的最后一条 entry，用于隔开续跑前后的答复判定。 */
      emptyContinueAfterEntryId?: EntryId;
    } & WorkSettleCarry)
  | ({
      phase: 'drain';
      sessionConversationId: string;
      dmConversationId?: string;
      startedAt: number;
      afterEntryId?: EntryId;
      emptyAutoContinued?: boolean;
      emptyContinueAfterEntryId?: EntryId;
    } & WorkSettleCarry)
  | ({
      phase: 'report';
      workerConversationId: string;
      dmConversationId?: string;
      status: WorkTerminalStatus;
      result: string;
      error: string;
      /** 空收尾失败时另附的本轮进度文本（非最终结论；`result` 保持空串）。 */
      progressText?: string;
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
  /** 空收尾失败时另附的本轮进度文本（非最终结论；`result` 保持空串）。 */
  progressText?: string;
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
    model?: ModelRef;
    modelName?: string;
    clearModel?: boolean;
    thinkingLevel?: ThinkingLevel;
    clearThinkingLevel?: boolean;
    inheritBotThinking?: boolean;
  }): Promise<{ conversationId: string }>;
  /** 分身 `continueId` 或定时任务 `continue` 续用已有会话且需同步模型 / 思考等级时，写回 `app.thread` 与 `pi.agent`。 */
  reconfigureWorker?(input: {
    conversationId: string;
    model?: ModelRef;
    modelName?: string;
    clearModel?: boolean;
    thinkingLevel?: ThinkingLevel;
    clearThinkingLevel?: boolean;
    inheritBotThinking?: boolean;
  }): Promise<void>;
  /** 工单 `open` 的执行方 dm：inbound 卡投在这里，checkpoint 也存它。 */
  ensureDm?(botId: string): Promise<{ conversationId: string }>;
  /** 按 Bot id 查询展示名（`app.task-card` 被动上下文标注用）。 */
  botNameOf?(botId: string): string | undefined;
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
  /** 会话是否仍有未处理的延迟审批（挂起期间不进入结算）。 */
  hasPendingApprovals?(conversationId: string): boolean;
  /** 超时等中止路径释放该会话上挂起的延迟审批。 */
  releaseApprovals?(conversationId: string): void;
  /** 会话的 `pi.agent.maxTurns`：只有工单撞 `turn_limit` 时才问。 */
  maxTurnsOf?(conversationId: string): Promise<number | undefined>;
  /** 工单会话的 driver 注册（`message_task` 靠它把插话递进会话）。 */
  driver?(conversationId: string, workId: string, registered: boolean): void;
  /** 工单行刚翻成 `running` 后的看板推送通知。 */
  boardStarted?(workId: string): void;
  /** 分身开始执行 / 重启恢复 / drain 时校正状态为 running 与进度为「执行中」（D243 / #365 / #370）。 */
  ensureSubagentRunning?(runId: string, runtimeTaskId?: string | number, subagentConversationId?: string): void;
  /** 注入的墙钟。默认 `Date.now()`；测试给假时钟，不真等。 */
  now?(): number;
  /** 判断执行方是否为外部 ACP 直连 Bot。 */
  isAcpBot?(botId: string): boolean;
  /** 在工单专属会话里执行外部 ACP 任务并流式写回转录。 */
  runAcpAssignment?(input: {
    conversationId: string;
    botId: string;
    workId: string;
    fromBotId: string;
    spec: string;
    title: string;
    timeoutMs: number;
    startedAt: number;
    resume?: boolean;
    signal?: AbortSignal;
  }): Promise<{ status: 'completed' | 'failed' | 'timeout' | 'cancelled'; text: string; error?: string }>;
  /** 在私有分身会话里执行外部 ACP 任务并流式写回转录。 */
  runAcpSubagent?(input: {
    conversationId: string;
    botId: string;
    workId: string;
    spec: string;
    title: string;
    timeoutMs: number;
    startedAt: number;
    signal?: AbortSignal;
  }): Promise<{ status: 'completed' | 'failed' | 'timeout' | 'cancelled'; text: string; error?: string }>;
  /** 在定时任务执行会话里运行外部 ACP 引擎并捕获结构化 routine_complete 收尾。 */
  runAcpRoutine?(input: {
    conversationId: string;
    botId: string;
    workId: string;
    scheduleId: string;
    runId: string;
    title: string;
    prompt: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<{
    status: 'completed' | 'failed' | 'timeout' | 'cancelled';
    text: string;
    error?: string;
    routineCompletion?: RoutineCompletion;
  }>;
  delivery: WorkDeliveryPorts;
}

export type WorkTask = Task<WorkTaskInput, WorkTaskCheckpoint, WorkTaskResult, object>;
export type WorkRuntime = TaskRuntime<WorkTaskInput, WorkTaskCheckpoint, WorkTaskResult, object>;
