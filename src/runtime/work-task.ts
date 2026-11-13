/**
 * 通用工作项状态机 `app.work` v1（C1-g 工单 G3 / G3b）。
 *
 * 方案：[c1g-h-i-plan.md](../../docs/archive/refactor/c1g-h-i-plan.md) §1（尤其 §1.3 的 `await` 相位）、§1.6 的 G3 行；
 * 规格：[账本 §2](../../docs/archive/refactor/01-spec-workitems-ledger.md)；决策 D162。
 *
 * **三条路径，一个定义（仍是 v1）**：
 *
 * - `routine_run`：`open → await → report`（G3；本文件的 `await` 只服务它）。
 * - `assignment`：`open → run → drain → report`（G3b）。续跑轮**没有** `open`：同一行再起一轮，`initial` 直接
 *   从 `run` 起（撞 `turn_limit` 是 `message_task` → `continueTask`，不是 `assign_task(continueId)`）。
 * - `subagent`：同上；`open` 可以复用 `reusedConversationId` 指向的会话（续用轮是**新行** + 新 runId）。
 *
 * **本文件不注册、也不换任何 `createTask`**：`app.work` 由 G4 追加进注册表，四个旧定义原样跑，所以加相位不改变
 * 任何线上行为（切 `createTask` 是 G4b-wire）。`continueId` 的**第二种**语义（对在跑的会话插话）**不在**本文件：
 * `app.work` 只承接「input 带 `reusedConversationId`」那一种，第二种继续留在 `WorkService.spawnSubagent`（D149）。
 *
 * 三条写歪了就要返工的口径：
 *
 * 1. **墙钟只走 G2 的 `routineClock()`**（转调 `scheduledRunClock()`）。本文件里没有一行
 *    「剩余 = deadline − now」的算术：重启后按**真实起始时刻**算剩余、旧 checkpoint 只补写一次、过点不补跑，
 *    这三条全在那一份实现里，`test/routine-timeout-restart.test.ts` 的断言锁着。
 * 2. **等待只用 `sleepUntil` 切片**（{@link ROUTINE_AWAIT_SLICE_MS}）：提交、检查、睡一片、相位返回，harness
 *    到点再调一次。本文件**不出现** `setTimer`：`defineRunTask` 里那段「`setTimer` 与 `submission.wait()` 赛跑」
 *    是「重启续满一个窗」的唯一来源（#180 修掉的那个 bug），抄进来就是返工；也不先发一版 `setTimer` 再升 v2。
 *    工单 / 分身的等待**不切片**：G3b 通过注入端口调 `assignment.ts` / `subagent.ts` 已有的 `waitBounded`
 *    （函数体不改、也不搬过来），赛跑只发生在那个文件里。
 * 3. **终态只有一条出路**：注入的 `ledger.apply`（G1 的 `applyWorkStatus`）。本文件不拼回执的 `report:` /
 *    `report-cancel:` 这类 request id、不写回执正文——回执与叫醒走注入的 `delivery.*`（H4 接线）。相位自己发的
 *    只有执行提示与它那两条 display-only 卡片（`task-card:<id>:open`），request id 逐字沿用今天那两个旧定义。
 * 4. **kind 差异只查 G2 的策略表**（`workKindPolicy()`）：执行会话身份、回执目标从那四行里读，不在相位里写
 *    `kind === 'routine_run'` 的分支。
 *
 * 本文件**不注册**（注册在 G4 的 `platform.ts`）。不注册等于没人跑，这是对的：G3 落地时行为为零。
 */
import type { JsonValue } from '@earendil-works/chord';
import type { Context } from '@earendil-works/chord/context';
import {
  defineTask,
  type Conversation,
  type EntryId,
  type EntryRecord,
  type SettledSubmissionRecord,
  type SubmissionRecord,
  type Task,
  type TaskId,
  type TaskRuntime,
} from '@earendil-works/pi-durable';
import { createLogger, runWithLogContext } from '../log.js';
import type { LogContext } from '../log.js';
import { renderPrompt } from '../prompts/render.js';
import {
  ENTRY_PAGE,
  lastAssistantText,
  readSessionAnswer,
  sessionBusy as sessionBusyOfWorkOrder,
  sessionProviderError,
  waitBounded as waitBoundedOfWorkOrder,
} from './assignment.js';
import {
  readAnswer as readSubagentAnswer,
  sessionBusy as sessionBusyOfSubagent,
  waitBounded as waitBoundedOfSubagent,
} from './subagent.js';
import { conversationIdOf } from './ids.js';
import {
  MODEL_ERROR_REASON,
  PROVIDER_ERROR_REASON,
  TURN_LIMIT_REASON,
  UNKNOWN_REASON,
  failureCopy,
  parseTurnLimitTurns,
  type FailureReason,
} from './turn-limit.js';
import { assignRequestId, subagentSpecRequestId, taskContinueRequestId } from './work-ids.js';
import { routineClock, workKindPolicy, type WorkKind } from './work-kind.js';
import { readRoutineCompletion, type RoutineCompletion } from './routine-outcome.js';
import type { WorkStatusOutcome, WorkStatusTransition } from './work-status.js';
import type { WorkItemStatus } from './work-items-map.js';

const log = createLogger('work');

/**
 * `await` 相位两次检查之间最长的等待（§1.3 第 6 条）：5 秒。
 *
 * 切片越短，通知越及时、进度提交越频繁；越长，重启/崩溃后浪费的时间越多。要改只改这一个常量，
 * **不要**改回 `setTimer` 赛跑。
 */
export const ROUTINE_AWAIT_SLICE_MS = 5_000;

/**
 * `drain` 相位两次检查之间最长的等待：2 秒，与 `assignment.ts` / `subagent.ts` 各写一份的 `DRAIN_POLL_MS` 同一个数。
 *
 * 这里只用来排空**已经落进同一会话**的插话（`run` 的提交已经结算），不是墙钟；墙钟仍由 `startedAt` + `timeoutMin`
 * 那对字段算，超时在 `drain` 入口先判。
 */
export const WORK_DRAIN_POLL_MS = 2_000;

/** 能进 `report` 的四个终态。`skipped` 不经过状态机（D151 由定时运行直接落列）。 */
export type WorkTerminalStatus = Extract<WorkItemStatus, 'completed' | 'failed' | 'timeout' | 'cancelled'>;

/**
 * `app.work` 的输入：**一份 JSON**，`kind` 判别（pi-durable 的 input 不是三条 class）。
 *
 * 某个 `kind` 不用的字段**缺席**，不填空串凑数；相位入口用 {@link requireText} / {@link routineFieldsOf} 验
 * 本 kind 的必填字段（缺了就在 `open` / `run` 入口抛错，与今天「非 self-scheduled 直接抛」同一个位置）。
 *
 * 字段来源是 [c1g-g4b-plan.md](../../docs/archive/refactor/c1g-g4b-plan.md) §1.5 的三张对照表：工单 / 续跑 / 分身。
 */
export interface WorkTaskInput {
  /** `work_items.id`：唯一终态写口按它 CAS。工单 `t…`、分身 `sa…`、定时运行 `sr…`。 */
  workId: string;
  kind: WorkKind;
  title: string;
  /** 单任务墙钟上限（分钟）。三种 kind 都有，下限 1 分钟。 */
  timeoutMin: number;
  /**
   * 执行方 Bot：定时运行的 owner、分身的 owner + executor，也是工单 `open` 里建会话的那个。
   * 工单带的是 {@link WorkTaskInput.executorBotId}（避免 `open` 再读一行已经被取消的目标）。
   */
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
  /** 工单 spec。续跑轮**不带**（`run` 不得再提交 `events/task-spec`）。 */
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
  [key: string]: JsonValue;
}

/**
 * `run` / `drain` / `report` 带过去的一轮失败（D146）：`failureReason` 三值加空串，其余是回执文案的材料。
 *
 * 只有工单会写 `failureReason` / `turns` / `maxTurns` / `errorText`；分身**不发明** `failureReason`（排空后只看文本），
 * 定时运行不经过 `run`。空串 / 缺席 = 没有命名失败。
 */
export interface WorkSettleCarry {
  failureReason?: FailureReason;
  /** `tool rounds`（从 `settled.detail` 的 `"3 turns"` 解析）。没有对应列，只活在 checkpoint / delivery 里。 */
  turns?: number;
  /** 会话的 `pi.agent.maxTurns`：轮次文案的分母。 */
  maxTurns?: number;
  /** 供应商原文（`model_error` 的 `detail`，否则会话里最后一条 `errorMessage`）。 */
  errorText?: string;
}

/**
 * checkpoint。三种 kind 共用一份，相位名区分形状：
 *
 * - `await`：**只有** `routine_run` 走（墙钟的两个绝对时刻 + `submitted`），形状与 G3 逐字相同（S-c 锁着）。
 * - `run` / `drain`：工单 / 分身。`startedAt` 是**这一轮**的起点（续跑轮重新算）；`dmConversationId` 只有工单有。
 * - `report`：终态与回执正文，`workerConversationId` 与 routine 同名（不要三套字段名）。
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
 * 一次交付的全部数据（H4 用同一份决定投卡片 / 写 markdown / 静默）。四种 kind 共用一份，kind 不用的字段**缺席**
 * （不填 `undefined`：`deepEqual` 与落盘都干净）。字段与 `ScheduledRunDelivery` 对齐，多一个 `workId` / `kind`：
 * 账本回的收执行方要按工作项记 `delivered_at`。
 */
export interface WorkDelivery {
  workId: string;
  kind: WorkKind;
  /** 执行方 / 分身所有者 / 定时运行的 Bot。 */
  botId: string;
  title: string;
  /** 定时运行：计划 / 运行 / 摘要 / 触发方式。工单 / 分身那一行缺席。 */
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
  /** 工单：回执的收件人（派单方）与它的会话。轮次由适配器从行上读。 */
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

/**
 * G1 `applyWorkStatus` 的入参 / 返回。接线方把第一个参数（`DatabaseSync`）绑掉再传进来；
 * 本文件不碰库，也不在这里重列字段表。
 */
export type WorkLedgerWrite = WorkStatusTransition;
export type WorkLedgerOutcome = WorkStatusOutcome;

/**
 * `open` 的非状态落列：`session_conversation_id` / `runtime_task_id` / `started_at` / `deadline_at`。
 *
 * 只给「行生下来就是 `running`」的 routine `open` 用（`ScheduledRunStatus` 没有 `queued`，账本 §2.1）：claim 插行时
 * 已经是 `running`，`apply(queued→running)` 走不到。**只填还是 NULL 的列**，不改 `status`，不写事件。
 * `started_at` / `deadline_at` 必须与 checkpoint 里那两个是**同一绝对时刻**（§1.3）。
 *
 * 工单 / 分身**不**用它：那两行的 `queued→running` 由 `apply` 写同样的列（`work-status.ts` 的字段表允许），
 * 写两次就是两个写口。`deadline_at` 留给 routine（工单 / 分身这套钟不读它，写了就是假的截止时间）。
 *
 * **注入口叫 `stampOpenColumns`，不是 `markStarted`**：`work-status.ts` 的 `markStarted`（G4 的窄函数）只写
 * 续跑轮的 `runtime_task_id`，两者不得绑到同一个函数上（方案 §1.4 第 2 条）。
 */
export interface WorkOpenColumns {
  workId: string;
  sessionConversationId: string;
  runtimeTaskId: string;
  startedAt: number;
  /** 只有 routine 写（工单 / 分身不写：它们没有 `deadline_at` 的读者）。 */
  deadlineAt?: number;
  now: number;
}

/**
 * 工单 / 分身相位要的两条会话读口。形状与 `PluginServices` 的同名成员一致，所以接线方直接把 `services` 传进来即可
 * （`assignment.ts` / `subagent.ts` 那两个边界函数的入参已被收窄成同一形状，**函数体没动**）。
 */
export interface WorkSessionProbe {
  readonly conversationBusy?: (conversationId: string) => Promise<boolean>;
  readonly conversationById: (conversationId: string) => Promise<Conversation | undefined>;
}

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
  apply(change: WorkLedgerWrite): WorkLedgerOutcome;
  /** routine `open` 的非状态落列，见 {@link WorkOpenColumns}。 */
  stampOpenColumns(columns: WorkOpenColumns): void;
  /** 建 / 复用执行会话（`Platform.createTaskWorkerConversation`；工单 `boardTaskId` = `workId`，depth 从行上读）。 */
  createWorker(input: {
    botId: string;
    workId: string;
    title: string;
    runtimeTaskId: TaskId<WorkTaskResult>;
  }): Promise<{ conversationId: string }>;
  /**
   * 工单 `open` 的执行方 dm（今天 `services.ensureDmThread` + `conversationKey`）：inbound 卡投在这里，
   * checkpoint 也存它。分身 / routine 不调。
   */
  ensureDm?(botId: string): Promise<{ conversationId: string }>;
  /** 中止执行会话（`Platform.abortConversation`：先放审批，再 abort）。 */
  abortWorker(conversationId: string, ctx: Context): Promise<void>;
  /**
   * 读执行会话的转录：`entryId` 给了就读那一条；`range` 给了就读这一段（含两端，D220 读这一次执行的
   * `routine_complete`）；否则升序前 `limit` 条（结果抽取用，与 `defineRunTask` 里那两个闭包同一个读法）。
   */
  transcript(
    conversationId: string,
    query: { entryId?: EntryId; range?: { min: EntryId; max: EntryId }; limit?: number },
    ctx: Context,
  ): Promise<readonly EntryRecord[]>;
  /** 执行会话里的实时失败（`Platform.liveState(id).failure`）。不给 = 不看（不会因此判成功）。 */
  liveFailure?(conversationId: string): Promise<string | undefined>;
  /** 定时运行行上的 `startedAt`：旧 checkpoint 的兜底起点（S-c 的 `fallbackStartedAt`）。 */
  runStartedAt?(runId: string): number | undefined;
  /** 工单 / 分身的会话读口（`assignment.ts` / `subagent.ts` 的边界函数直接用这一份）。 */
  session?: WorkSessionProbe;
  /**
   * 会话的 `pi.agent.maxTurns`：只有工单撞 `turn_limit` 时才问（轮次文案的分母）。
   * 不给就写「上限」缺失的那句（`turnLimitCopy` 的已有分支）。
   */
  maxTurnsOf?(conversationId: string): Promise<number | undefined>;
  /**
   * 工单会话的 driver 注册（`message_task` 靠它把插话递进会话）：`run` 提交前 `true`，`finally` 里 `false`。
   * 分身**不**注册 driver（它的会话不接受 `message_task`）。
   */
  driver?(conversationId: string, workId: string, registered: boolean): void;
  /**
   * 工单行刚翻成 `running`（`queued→running` 落库之后）。
   *
   * **为什么需要它**：那条迁移按账本 §2.2 不写 `work_item_events`，接线方（`platform.ts`）也没有别的地方会
   * 推送它——所以不在这里喊一声，已经连着的窗口就一直显示派发时那一刻的行（`status='queued'`），直到整页刷新
   * （D187）。`applyWorkStatus` 只写库、不发通知（写口第 4 条），通知归调用方：就是这里。
   *
   * 只给工单调：`/api/tasks` 只列 `kind='assignment'` 的行，分身 / 定时运行的行没有这个读者。
   */
  boardStarted?(workId: string): void;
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
type ReportCheckpoint = Omit<Extract<WorkTaskCheckpoint, { phase: 'report' }>, 'phase'>;

/** `run` / `drain` 的 checkpoint：两者的字段完全一样（`drain` 只是同一份 carry 再往前走一格）。 */
type RunCheckpoint = Extract<WorkTaskCheckpoint, { phase: 'run' | 'drain' }>;

/**
 * 本 kind 的必填字段：缺席就在相位入口抛错（§1.5：不填空串凑数，也不静默用默认值）。
 * 与今天「非 self-scheduled 直接抛」同一个位置——宁可让一个不存在调用方炸掉，也不让半成品跑起来。
 */
function requireText(input: WorkTaskInput, key: keyof WorkTaskInput): string {
  const value = input[key];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`app.work：${String(input.kind)} 的 input 缺少 ${String(key)}`);
  }
  return value;
}

/** `routine_run` 的七个必填字段（其它 kind 缺它们不是错，本 kind 缺就是）。 */
interface RoutineFields {
  botId: string;
  scheduleId: string;
  runId: string;
  prompt: string;
  scheduleSummary: string;
  timezone: string;
  trigger: 'scheduled' | 'manual';
}

function routineFieldsOf(input: WorkTaskInput): RoutineFields {
  const trigger = input.trigger;
  if (trigger !== 'scheduled' && trigger !== 'manual') {
    throw new Error(`app.work：routine_run 的 input 缺少 trigger（scheduled / manual）`);
  }
  return {
    botId: requireText(input, 'botId'),
    scheduleId: requireText(input, 'scheduleId'),
    runId: requireText(input, 'runId'),
    prompt: requireText(input, 'prompt'),
    scheduleSummary: requireText(input, 'scheduleSummary'),
    timezone: requireText(input, 'timezone'),
    trigger,
  };
}

/** 只把真有的字段写进去：checkpoint / delivery 里不出现 `undefined`（落盘与 `deepEqual` 都干净）。 */
function carryInto(target: WorkSettleCarry, source: WorkSettleCarry): void {
  if (source.failureReason !== undefined) target.failureReason = source.failureReason;
  if (source.turns !== undefined) target.turns = source.turns;
  if (source.maxTurns !== undefined) target.maxTurns = source.maxTurns;
  if (source.errorText !== undefined) target.errorText = source.errorText;
}

/**
 * `run` / `drain` → `report`。会话字段在这里改名：`run` 那一份叫 `sessionConversationId`（与 `AppThread` 同名），
 * `report` 与 routine 一样叫 `workerConversationId`（不要三套字段名）。`carry` 传进来的新值盖过 checkpoint 里的。
 */
function reportFromRun(checkpoint: RunCheckpoint, report: { status: WorkTerminalStatus; result: string; error: string }, carry: WorkSettleCarry = {}): ReportCheckpoint {
  const target: ReportCheckpoint = {
    workerConversationId: checkpoint.sessionConversationId,
    status: report.status,
    result: report.result,
    error: report.error,
  };
  if (checkpoint.dmConversationId !== undefined) target.dmConversationId = checkpoint.dmConversationId;
  carryInto(target, checkpoint);
  carryInto(target, carry);
  return target;
}

/** 工单 / 分身相位的读口。没注入就是接线 bug：不静默当成「会话不忙 / 答案为空」。 */
function sessionProbeOf(deps: WorkTaskDeps): WorkSessionProbe {
  const session = deps.session;
  if (!session?.conversationById) {
    throw new Error('app.work：工单 / 分身相位需要注入 session（conversationById 必填）');
  }
  return session;
}

/** 中止一个会话：失败只记日志（超时 / 取消不能因为一个坏 handle 卡住整个相位）。 */
async function stopSession(
  handle: { abort: (ctx: Context) => Promise<unknown> },
  ctx: Context,
  workId: string,
): Promise<void> {
  try {
    await handle.abort(ctx);
  } catch (error) {
    log.warn(`app.work: 中止 ${workId} 的执行会话失败`, error);
  }
}

/**
 * 会话里最后一条供应商错误（`sessionProviderError` 是 `assignment.ts` 已导出的那一份）。
 * 读不到就算了：文案是加分项，不能因此把命名失败变成 fault。
 */
async function providerErrorOf(deps: WorkTaskDeps, conversationId: string, ctx: Context): Promise<string> {
  const conversationById = deps.session?.conversationById;
  if (!conversationById) return '';
  try {
    const conversation = await conversationById(conversationId);
    if (!conversation) return '';
    return await sessionProviderError((query, cursor) => conversation.entries(query, ENTRY_PAGE, cursor, ctx));
  } catch (error) {
    log.warn(`app.work: 读 ${conversationId} 的供应商错误失败`, error);
    return '';
  }
}

/**
 * 这一轮的命名失败（D146），随 checkpoint 从 `run` 走到 `report`。
 *
 * 三支判定与文案逐字来自 `assignment.ts` 的 `settleCarry`（那个函数是私有的、入参是整份 `PluginServices`）：
 * 本文件不改规则，只读同一份结算记录（供应商原文改用已导出的 `sessionProviderError`）。**分身不走这里**：
 * 排空后只看文本，不给分身发明 `failureReason`。
 */
async function settleCarryOf(
  deps: WorkTaskDeps,
  conversationId: string,
  settled: SettledSubmissionRecord | undefined,
  ctx: Context,
): Promise<WorkSettleCarry> {
  if (!settled || settled.status === 'done' || !('reason' in settled)) return { failureReason: '' };
  const detail = 'detail' in settled && typeof settled.detail === 'string' ? settled.detail.trim() : '';
  const carry: WorkSettleCarry = {};
  if (settled.reason === TURN_LIMIT_REASON) {
    carryInto(carry, { failureReason: TURN_LIMIT_REASON, turns: parseTurnLimitTurns(detail) });
    return carry;
  }
  const text =
    (settled.reason === MODEL_ERROR_REASON && detail ? detail : '') ||
    (await providerErrorOf(deps, conversationId, ctx)) ||
    '';
  if (settled.reason === MODEL_ERROR_REASON || text) {
    carryInto(carry, { failureReason: PROVIDER_ERROR_REASON, errorText: text || undefined });
    return carry;
  }
  return { failureReason: UNKNOWN_REASON };
}

/** `report` 里「没有正文 / 没有原因」的两句兑底：与今天 `markSettled` / `upsertSubagent` 的文案逐字一致。 */
const TASK_FAILED_NO_RESULT = '运行未产出结果';
const TASK_TIMEOUT_TEXT = '任务执行超时';
const SUBAGENT_TIMEOUT_TEXT = '分身执行超时';
/** 行上的 inbound 卡（display-only）：requestId 与 `assignment.ts` 那个逐字一致，重放不插第二条。 */
function taskCardOpenRequestId(workId: string): string {
  return `task-card:${workId}:open`;
}

/**
 * 执行提示。**逐字搬自 `defineRunTask` 的 `run` 相位**（三行 `renderPrompt` + 时区格式化）：提示词本体在 md 里，
 * 本文件不写句子。为什么搬而不是复用：老定义本版只剩「收尾在途」，下一版删；现在去抽它会同时改到 `setTimer` 那段，
 * 而方案 §1.1 明确禁止改 `defineRunTask` 的函数体。
 */
/**
 * 定时运行 / 检查执行提示（`prompts/events/routine.md`）。
 *
 * 导出的那半（S-f / D182）：`watch` 的检查与主运行必须是**同一条 prompt**，否则“检查说什么都不算数，得让主运行再说一遍”
 * 的语意就不成立。两个调用方共用一个渲染函数，不各写一份。
 */
export function renderRoutineExecutionPrompt(
  input: { title: string; prompt: string; timezone: string; scheduleSummary: string; trigger: 'scheduled' | 'manual' },
  at: number,
): string {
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

function executionPromptOf(input: WorkTaskInput, routine: RoutineFields, at: number): string {
  return renderRoutineExecutionPrompt(
    {
      title: input.title,
      prompt: routine.prompt,
      timezone: routine.timezone,
      scheduleSummary: routine.scheduleSummary,
      trigger: routine.trigger,
    },
    at,
  );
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
 * 这一次执行的结构化收尾（D220）：只读这条 input 的 entry 到它的答案之间（`continue` 会话里还有上一轮的收尾）。
 */
async function readCompletion(
  deps: WorkTaskDeps,
  workerCid: string,
  inputEntry: EntryId,
  answer: EntryId,
  ctx: Context,
): Promise<RoutineCompletion | undefined> {
  const records = await deps.transcript(workerCid, { range: { min: inputEntry, max: answer } }, ctx);
  return readRoutineCompletion(records);
}

/**
 * 终态写入的字段按账本 §2.2 的「副作用」列逐个给：写口对不在该迁移字段表里的参数直接拒（`unused-field`），
 * 所以 `completed` 不带 `error`、`failed` 不带 `result`。
 *
 * `failed` 的 `failure_reason` 来自 checkpoint（工单的 D146 三值）；没有就写 `unknown`（routine 今天的行为，
 * 与 `markSettled` 的 `input.failureReason || UNKNOWN_REASON` 同一个意思）。`timeout` 一律空串：那一列不由这里写。
 */
function terminalWriteOf(workId: string, checkpoint: ReportCheckpoint, at: number): WorkLedgerWrite {
  const base: WorkLedgerWrite = { workId, from: 'running', to: checkpoint.status, now: at };
  switch (checkpoint.status) {
    case 'completed':
      // D220：调过 `routine_complete` 才带 `notify`（写 `meta.notify`）；不带 = 没调，写口不动 `meta`。
      return checkpoint.notify === undefined
        ? { ...base, result: checkpoint.result }
        : { ...base, result: checkpoint.result, notify: checkpoint.notify };
    case 'timeout':
      return { ...base, result: checkpoint.result, error: checkpoint.error };
    case 'cancelled':
      return base;
    case 'failed':
    default:
      return { ...base, error: checkpoint.error, failureReason: checkpoint.failureReason || UNKNOWN_REASON };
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

/**
 * `WorkDelivery` 的唯一构造处：交付三件套拿到的字段完全一致。
 *
 * 本 kind 没有的字段**不出现**（不是 `undefined`）：routine 的五个字段与 G3 逐字相同，`deepEqual` 仍能当契约用。
 */
function deliveryOf(input: WorkTaskInput, workerConversationId: string, checkpoint: ReportCheckpoint): WorkDelivery {
  const delivery: WorkDelivery = {
    workId: input.workId,
    kind: input.kind,
    botId: input.botId ?? input.executorBotId ?? '',
    title: input.title,
    workerConversationId,
    status: checkpoint.status,
    result: checkpoint.result,
    error: checkpoint.error,
  };
  if (checkpoint.notify !== undefined) delivery.notify = checkpoint.notify;
  if (input.scheduleId !== undefined) delivery.scheduleId = input.scheduleId;
  if (input.runId !== undefined) delivery.runId = input.runId;
  if (input.scheduleSummary !== undefined) delivery.scheduleSummary = input.scheduleSummary;
  if (input.trigger !== undefined) delivery.trigger = input.trigger;
  if (input.fromBotId !== undefined) delivery.fromBotId = input.fromBotId;
  if (input.originConversationId !== undefined) delivery.originConversationId = input.originConversationId;
  if (input.parentConversationId !== undefined) delivery.parentConversationId = input.parentConversationId;
  if (checkpoint.dmConversationId !== undefined) delivery.dmConversationId = checkpoint.dmConversationId;
  carryInto(delivery, checkpoint);
  return delivery;
}

/** `apply(queued→running)` 的结果：命中，或行已经是 `running`（重放）。其它状态说明行已被先写入的终态拿走。 */
function requireRunning(outcome: WorkLedgerOutcome, workId: string): void {
  if (outcome.applied || outcome.rejection?.status === 'running') return;
  throw new Error(
    `app.work：${workId} 没有从 queued 进 running（行是 ${String(outcome.rejection?.status ?? '未知')}），不跑这一轮`,
  );
}

/**
 * 行还没 `running` 就把 `open` 的失败写成 `failed`（`queued→failed` / `running→failed`，CAS 决定谁赢）。
 * 行已经是别的终态则不动（不把取消改成失败）。
 */
function failOpen(deps: WorkTaskDeps, workId: string, error: string, at: number): void {
  const base: Omit<WorkLedgerWrite, 'from'> = {
    workId,
    to: 'failed',
    now: at,
    // 与旧定义 `WorkService.markFailed` 的文案一致：看板上写的是「哪个阶段」失败的。
    progress: '失败（open 阶段）',
    error,
    failureReason: UNKNOWN_REASON,
  };
  const outcome = deps.apply({ ...base, from: 'queued' });
  if (!outcome.applied && outcome.rejection?.status === 'running') deps.apply({ ...base, from: 'running' });
}

/** 错误文案：`Error.message` 优先，其余原样 `String()`（旧定义 catch 里那句同义）。 */
function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  const text = String(error);
  return text.trim() === '' ? '未知错误' : text;
}

/**
 * 工单的首轮 `open`（方案 §1.2 第二行）：建工单会话、`apply(queued→running)`（带 `runtime_task_id` /
 * `session_conversation_id` / `started_at`，**不写 `deadline_at`**），再写执行方 dm 上那张 display-only 卡，然后进 `run`。
 *
 * 重放：死在 `apply` 之后、commit 之前时，`apply` 命中 0 行但行已是 `running`，当成功；行是别的状态（已被取消 /
 * 已失败）就抛错——不建第二行，也不让一张已取消的工单跑起来。会话创建今天就不是幂等的（没有 requestId），
 * 重放可能多一个会话，`与 `defineRunTask` 的 `open` 同一风险，本刀不新发明幂等键。
 */
async function openAssignment(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  const workId = input.workId;
  const executorBotId = requireText(input, 'executorBotId');
  const fromBotId = requireText(input, 'fromBotId');
  const ensureDm = deps.ensureDm;
  if (!ensureDm) throw new Error('app.work：工单 open 需要注入 ensureDm（执行方 dm）');

  const dmConversationId = (await ensureDm(executorBotId)).conversationId;
  const created = await deps.createWorker({
    botId: executorBotId,
    workId,
    title: input.title,
    runtimeTaskId: runtime.taskId,
  });
  const startedAt = now();
  requireRunning(
    deps.apply({
      workId,
      from: 'queued',
      to: 'running',
      now: startedAt,
      sessionConversationId: created.conversationId,
      runtimeTaskId: String(runtime.taskId),
      startedAt,
    }),
    workId,
  );

  const checkpoint: RunCheckpoint = {
    phase: 'run',
    sessionConversationId: created.conversationId,
    dmConversationId,
    startedAt,
    failureReason: '',
  };
  await runtime.commit(() => ({ status: 'running' as const, checkpoint }), ctx);
  // 行已经是 `running` 了（上面那次 `apply` 自己提交过），但**没有任何事件会把它送出去**：先喊一声，再进 run。
  // 放在 commit 之后：走到这里这一轮确实要跑，推出去的 `running` 不是空话；重放（0 行当成功）也照发，幂等。
  deps.boardStarted?.(workId);

  // Display-only（与 `assignment.ts` 的 open 同一张卡、同一个 requestId）：执行方 dm 保持空闲。
  try {
    const dm = await runtime.conversation(conversationIdOf(dmConversationId), ctx);
    if (dm) {
      await dm.submit(
        {
          type: 'write',
          requestId: taskCardOpenRequestId(workId),
          entry: {
            kind: 'app.task-card',
            data: {
              taskId: workId,
              from: fromBotId,
              to: executorBotId,
              title: input.title,
              status: 'running',
              direction: 'inbound',
              at: now(),
            },
          },
        },
        ctx,
      );
    }
  } catch (error) {
    log.warn(`app.work: 工单 ${workId} 的 inbound 卡没写进去`, error);
  }
}

/**
 * 分身的 `open`（方案 §1.2 第三、四行）。
 *
 * - 续用轮（input 带 `reusedConversationId`）：**不建会话**。会话没了就把行写成 `failed`（文案用今天那句），
 *   再抛错停在 faulted；重放走同一条失败，绝不为了补会话再 `createWorker`。会话还在就补一次 `queued→running`
 *   （方案 §1.2 那一行只写了失败分支；行可能是 `startSubagent` 还没翻成 `running` 时被这一轮读到的，不补就停在
 *   `queued`，`report` 的 CAS 永远命中不了），再进 `run`。
 * - 首轮：建会话，行若仍是 `queued` 就 `apply(queued→running)`（已是 `running` 就是重放，0 行当成功）。
 */
async function openSubagent(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  const workId = input.workId;
  const reused = (input.reusedConversationId ?? '').trim();
  if (reused !== '') {
    const existing = await sessionProbeOf(deps).conversationById(reused);
    if (!existing) {
      failOpen(deps, workId, '会话已经不在了', now());
      throw new Error(`分身会话已经不在了: ${reused}`);
    }
    const startedAt = now();
    requireRunning(
      deps.apply({
        workId,
        from: 'queued',
        to: 'running',
        now: startedAt,
        sessionConversationId: reused,
        runtimeTaskId: String(runtime.taskId),
        startedAt,
      }),
      workId,
    );
    const checkpoint: RunCheckpoint = { phase: 'run', sessionConversationId: reused, startedAt };
    await runtime.commit(() => ({ status: 'running' as const, checkpoint }), ctx);
    return;
  }

  const created = await deps.createWorker({
    botId: requireText(input, 'botId'),
    workId,
    title: input.title,
    runtimeTaskId: runtime.taskId,
  });
  const startedAt = now();
  requireRunning(
    deps.apply({
      workId,
      from: 'queued',
      to: 'running',
      now: startedAt,
      sessionConversationId: created.conversationId,
      runtimeTaskId: String(runtime.taskId),
      startedAt,
    }),
    workId,
  );
  const checkpoint: RunCheckpoint = { phase: 'run', sessionConversationId: created.conversationId, startedAt };
  await runtime.commit(() => ({ status: 'running' as const, checkpoint }), ctx);
}

/**
 * 工单的 `run`（方案 §1.2 `run` 行）：提交 spec（续跑轮是同一个 `task-continue:<id>:<round>` 的 `type:'continue'`）、
 * `waitBounded`、然后交给 `settleAssignmentRun`。`markTaskDriver` / `clearTaskDriver` 用 `finally` 配对。
 */
async function runAssignment(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  const session = sessionProbeOf(deps);
  const conversationId = checkpoint.sessionConversationId;
  let registered = false;
  try {
    const handle = await runtime.conversation(conversationIdOf(conversationId), ctx);
    if (!handle) throw new Error(`工单会话丢失: ${conversationId}`);
    deps.driver?.(conversationId, input.workId, true);
    registered = true;

    const submission =
      input.resume === true
        ? // 与 `continueTask` 交的是同一个 requestId：底座交回那一次提交（D42），不会开第二轮。
          await handle.submit(
            { type: 'continue', requestId: taskContinueRequestId(input.workId, input.round ?? 0) },
            ctx,
          )
        : await handle.submit(
            {
              type: 'input',
              content: renderPrompt('events/task-spec', {
                task: { fromBotId: requireText(input, 'fromBotId'), id: input.workId, spec: requireText(input, 'spec') },
              }),
              whenBusy: 'followUp',
              requestId: assignRequestId(input.workId),
              entry: {
                kind: 'app.bot-message',
                data: {
                  from: requireText(input, 'fromBotId'),
                  to: requireText(input, 'executorBotId'),
                  text: requireText(input, 'spec'),
                  direction: 'request',
                  taskId: input.workId,
                  at: now(),
                },
              },
            },
            ctx,
          );

    const waited = await waitBoundedOfWorkOrder(submission, runtime, ctx, timeoutMsOf(input.timeoutMin));
    await settleAssignmentRun(deps, input, checkpoint, session, handle, waited, runtime, ctx, now);
  } finally {
    if (registered) deps.driver?.(conversationId, input.workId, false);
  }
}

/** 工单这一轮结算之后：墙钟超时 → `drain`（会话还忙）→ `report`（D146 的命名失败优先于「有没有文本」）。 */
async function settleAssignmentRun(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  session: WorkSessionProbe,
  handle: { abort: (ctx: Context) => Promise<unknown> },
  waited: { timedOut: boolean; settled?: SettledSubmissionRecord },
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  const conversationId = checkpoint.sessionConversationId;
  if (waited.timedOut) {
    await stopSession(handle, ctx, input.workId);
    await toReport(
      runtime,
      ctx,
      reportFromRun(checkpoint, { status: 'timeout', result: '', error: TASK_TIMEOUT_TEXT }),
    );
    return;
  }

  const carry = await settleCarryOf(deps, conversationId, waited.settled, ctx);
  const maxTurns = carry.failureReason === TURN_LIMIT_REASON ? await deps.maxTurnsOf?.(conversationId) : undefined;
  const next: WorkSettleCarry = {};
  carryInto(next, carry);
  if (maxTurns !== undefined) next.maxTurns = maxTurns;

  // 提交结算时还有一条 steer / followUp 在这条会话里：先排空，原因随 checkpoint 一起带走（D146）。
  if (await sessionBusyOfWorkOrder(session, conversationId)) {
    await runtime.sleepUntil(now() + WORK_DRAIN_POLL_MS, { ...checkpoint, ...next, phase: 'drain' }, ctx);
    return;
  }

  const result = await readSessionAnswer(session, conversationId, ctx);
  const status: WorkTerminalStatus = waited.settled?.status === 'done' ? 'completed' : 'failed';
  const copy = status === 'failed' ? failureCopy({ ...carry, maxTurns }) : undefined;
  await toReport(
    runtime,
    ctx,
    reportFromRun(
      checkpoint,
      { status, result, error: status === 'failed' ? copy?.error ?? TASK_FAILED_NO_RESULT : '' },
      next,
    ),
  );
}

/**
 * 工单的 `drain`：先判墙钟（超时就停会话进 `report`），再等会话闲，然后**带着原因**定终态。
 *
 * 命名的失败优先于「有没有助手文本」：撞了轮次上限但吐了半句，仍是 `failed` + `turn_limit`（D146 / 规格 §1）。
 * 会话还忙时 `sleepUntil` 用的是**原样的 checkpoint**（`failureReason` / `turns` / `maxTurns` 一个字不改）。
 */
async function drainAssignment(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  const session = sessionProbeOf(deps);
  const conversationId = checkpoint.sessionConversationId;
  if (now() - checkpoint.startedAt >= timeoutMsOf(input.timeoutMin)) {
    const handle = await session.conversationById(conversationId);
    if (handle) await stopSession(handle, ctx, input.workId);
    await toReport(
      runtime,
      ctx,
      reportFromRun(checkpoint, { status: 'timeout', result: '', error: TASK_TIMEOUT_TEXT }),
    );
    return;
  }
  if (await sessionBusyOfWorkOrder(session, conversationId)) {
    await runtime.sleepUntil(now() + WORK_DRAIN_POLL_MS, checkpoint, ctx);
    return;
  }
  const result = await readSessionAnswer(session, conversationId, ctx);
  const copy = failureCopy(checkpoint);
  const status: WorkTerminalStatus = copy ? 'failed' : result.trim() ? 'completed' : 'failed';
  await toReport(
    runtime,
    ctx,
    reportFromRun(checkpoint, {
      status,
      result,
      error: status === 'failed' ? copy?.error ?? TASK_FAILED_NO_RESULT : '',
    }),
  );
}

/**
 * 分身的 `run`：提交 spec、`waitBounded`（墙钟从**这一轮**的 `startedAt` 算，`subagent.ts` 那一份的口径），
 * 忙就进 `drain`。分身**不**注册 driver，也不读转录算 `failureReason`。
 */
async function runSubagent(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  const session = sessionProbeOf(deps);
  const conversationId = checkpoint.sessionConversationId;
  const handle = await runtime.conversation(conversationIdOf(conversationId), ctx);
  if (!handle) throw new Error(`分身会话丢失: ${conversationId}`);

  const botId = requireText(input, 'botId');
  const spec = requireText(input, 'spec');
  const submission = await handle.submit(
    {
      type: 'input',
      content: renderPrompt('events/subagent-spec', { run: { id: input.workId, title: input.title, spec } }),
      whenBusy: 'followUp',
      requestId: subagentSpecRequestId(input.workId),
      entry: {
        kind: 'app.bot-message',
        data: { from: botId, to: botId, text: spec, direction: 'request', taskId: input.workId, at: now() },
      },
    },
    ctx,
  );

  const waited = await waitBoundedOfSubagent(
    submission,
    runtime,
    ctx,
    checkpoint.startedAt,
    timeoutMsOf(input.timeoutMin),
  );
  if (waited.timedOut) {
    await stopSession(handle, ctx, input.workId);
    await toReport(
      runtime,
      ctx,
      reportFromRun(checkpoint, { status: 'timeout', result: '', error: SUBAGENT_TIMEOUT_TEXT }),
    );
    return;
  }
  if (await sessionBusyOfSubagent(session, conversationId)) {
    await runtime.sleepUntil(now() + WORK_DRAIN_POLL_MS, checkpoint, ctx);
    return;
  }
  const result = await readSubagentAnswer(session, conversationId, ctx);
  const status: WorkTerminalStatus = waited.settled?.status === 'done' && result.trim() ? 'completed' : 'failed';
  await toReport(
    runtime,
    ctx,
    reportFromRun(checkpoint, {
      status,
      result,
      error: status === 'failed' ? '分身没有产出文本' : '',
    }),
  );
}

/** 分身的 `drain`：先判墙钟，再等会话闲；排空后**只看文本**（不给分身发明 `failureReason`）。 */
async function drainSubagent(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  const session = sessionProbeOf(deps);
  const conversationId = checkpoint.sessionConversationId;
  if (now() - checkpoint.startedAt >= timeoutMsOf(input.timeoutMin)) {
    const handle = await session.conversationById(conversationId);
    if (handle) await stopSession(handle, ctx, input.workId);
    await toReport(
      runtime,
      ctx,
      reportFromRun(checkpoint, { status: 'timeout', result: '', error: SUBAGENT_TIMEOUT_TEXT }),
    );
    return;
  }
  if (await sessionBusyOfSubagent(session, conversationId)) {
    await runtime.sleepUntil(now() + WORK_DRAIN_POLL_MS, checkpoint, ctx);
    return;
  }
  const result = await readSubagentAnswer(session, conversationId, ctx);
  const status: WorkTerminalStatus = result.trim() ? 'completed' : 'failed';
  await toReport(
    runtime,
    ctx,
    reportFromRun(checkpoint, {
      status,
      result,
      error: status === 'failed' ? '分身没有产出文本' : '',
    }),
  );
}

/**
 * 定时运行的 `open`（方案 §1.2 第五行）：建执行会话、只落四列不迁状态、进 `await`。
 *
 * 行在 `launchRun` 认领槽位时就已经是 `running`（§2.3），所以这里**没有** `apply`——`stampOpenColumns` 是窄写入。
 */
async function openRoutine(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  // 本 kind 的必填字段缺席就在这里抛错（不填空串凑数）。
  const routine = routineFieldsOf(input);

  // 起始时刻优先用 run 行上的那一个（`launchRun` 认领槽位的时刻）：这就是 S-c 说的「真实起始」，
  // 重启时窗口不会从重启那一刻重新数。没有行（演练 / 手建）才退到此刻。
  const fallbackStart = deps.runStartedAt?.(routine.runId);
  const startedAt = typeof fallbackStart === 'number' && fallbackStart > 0 ? fallbackStart : now();
  const deadlineAt = startedAt + timeoutMsOf(input.timeoutMin);

  const { conversationId } = await deps.createWorker({
    botId: routine.botId,
    workId: input.workId,
    title: `[定时] ${input.title}`,
    runtimeTaskId: runtime.taskId,
  });

  // `work_items.deadline_at` 与 checkpoint 的 `deadlineAt` 是**同一绝对时刻**（§1.3）。定时运行的行建出来
  // 就是 `running`，这里只落列、不迁移状态（注入口叫 `stampOpenColumns`，不是 G4 的 `markStarted`）。
  deps.stampOpenColumns({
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
}

/** 执行会话 id 在四种 checkpoint 里的字段名（`wait` / `report` 是 `workerConversationId`，`run` / `drain` 是 `sessionConversationId`）。 */
function workerConversationOf(state: WorkTaskCheckpoint): string | undefined {
  if (state.phase === 'await' || state.phase === 'report') return state.workerConversationId;
  if (state.phase === 'run' || state.phase === 'drain') return state.sessionConversationId;
  return undefined;
}

/**
 * R-15（D205）：一行工作项的日志作用域。
 *
 * `taskId` = 行 id（`workId`），`traceId` 与它同值（规格 §5「有任务 id 时 traceId 就用它」），`botId` = 执行方，
 * `conversationId` = 执行会话 —— `open` 相位里会话还没建，所以那时只有前三个；`await` / `report` 相位补上它。
 */
function workLogScope(subject: { input: WorkTaskInput; state: WorkTaskCheckpoint }): LogContext {
  return {
    botId: subject.input.botId,
    taskId: subject.input.workId,
    traceId: subject.input.workId,
    conversationId: workerConversationOf(subject.state),
  };
}

/**
 * 把 `app.work` 的相位与 `abort` 包进 `workLogScope`。
 *
 * 包在定义**外面**而不是每条相位里各写一次：相位体是从旧任务定义搬过来的逐字代码，多包一层 `runWithLogContext`
 * 就要整体缩进，diff 会变成整段变色（C1-i 的验收就靠逐字比对）。这里对相位体零侵入：判断作用域要的两样东西
 * `task.input` / `task.state.checkpoint` 包装层都拿得到。
 */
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

  const task = defineTask<WorkTaskInput, WorkTaskCheckpoint, WorkTaskResult, object>({
    name: 'app.work',
    version: 1,
    /**
     * 初值：续跑轮**直接从 `run` 起**（同一行再起一轮，不经过 `open`，否则会再 `createWorker` 出一个新会话）。
     * 其余一律 `open`。`startedAt` 用这一次的「现在」：墙钟从这一轮重新算（§1.2）。
     */
    initial: (input) => {
      if (input.resume !== true) return { phase: 'open' };
      if (input.kind !== 'assignment') {
        throw new Error(`app.work：只有工单有续跑轮（收到 resume=true 的 ${String(input.kind)}）`);
      }
      const checkpoint: RunCheckpoint = {
        phase: 'run',
        sessionConversationId: requireText(input, 'sessionConversationId'),
        startedAt: now(),
        failureReason: '',
      };
      if (input.dmConversationId !== undefined) checkpoint.dmConversationId = input.dmConversationId;
      return checkpoint;
    },
    phases: {
      open: async (task, runtime, ctx) => {
        const input = task.input;
        // 三条路径的分叉点就在这张策略表（执行会话身份），不在相位里硬写 kind（G2 §1.1 的四行差异）。
        try {
          const policy = workKindPolicy(input.kind);
          if (policy.session === 'executor-task') await openAssignment(deps, input, runtime, ctx, now);
          else if (policy.session === 'self-subagent') await openSubagent(deps, input, runtime, ctx, now);
          else await openRoutine(deps, input, runtime, ctx, now);
        } catch (error) {
          // 旧定义（`assignment.ts` / `subagent.ts` / `scheduler.ts`）都在 `open` 里 catch 着把看板写成 `failed`；
          // 换到 `app.work` 后这层不能丢，否则行会停在 `queued`（`report` 永远不会来，靠 `reconcile` 也认不出是谁）。
          failOpen(deps, input.workId, errorMessageOf(error), now());
          throw error;
        }
      },
      await: async (task, runtime, ctx) => {
        const input = task.input;
        const routine = routineFieldsOf(input);
        const cp = task.state.checkpoint;
        const workerCid = cp.workerConversationId;
        const timeoutMs = timeoutMsOf(input.timeoutMin);

        // §1.3 第 1 条：剩余 / 起始 / deadline / stamped 全部来自 G2 的时钟，本文件不重算。
        const clock = routineClock(cp, timeoutMs, now(), deps.runStartedAt?.(routine.runId));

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
          const executionPrompt = executionPromptOf(input, routine, now());
          await worker.submit(
            {
              type: 'input',
              content: executionPrompt,
              whenBusy: 'followUp',
              requestId: routineExecRequestId(routine.runId),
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
        const record = await readSubmission(runtime, workerCid, routine.runId, ctx);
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
          // D220：这一次执行（这条 input 到它的答案）里调过 `routine_complete` 就以它为准：结果 = `summary`，
          // 要不要找人 = `notify`。没调 → 照旧读最后一段助手正文（投递按正文空不空判，fail open）。
          const completion =
            ok && record.status === 'done' ? await readCompletion(deps, workerCid, record.entry, record.answer, ctx) : undefined;
          const result = completion
            ? completion.summary
            : ok
              ? await readAnswer(deps, workerCid, record.status === 'done' ? record.answer : undefined, ctx)
              : '';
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
            ...(completion ? { notify: completion.notify } : {}),
          });
          return;
        }

        // 还在排队 / 正在跑：睡一片再看（§1.3 第 5 条）。
        await sleepSlice(runtime, checkpoint, clock.deadlineAt, ctx);
      },
      /**
       * 工单 / 分身的 `run`。定时运行**不**走这里（它没有 `run`：`open → await → report`）。
       *
       * 不切片：等待经注入端口调 `assignment.ts` / `subagent.ts` 已有的 `waitBounded`（函数体不改），
       * 本文件仍不出现 `setTimer`。
       */
      run: async (task, runtime, ctx) => {
        const policy = workKindPolicy(task.input.kind);
        if (policy.session === 'executor-task') {
          await runAssignment(deps, task.input, task.state.checkpoint, runtime, ctx, now);
          return;
        }
        if (policy.session === 'self-subagent') {
          await runSubagent(deps, task.input, task.state.checkpoint, runtime, ctx, now);
          return;
        }
        throw new Error(`app.work：${String(task.input.kind)} 没有 run 相位（定时运行是 open → await → report）`);
      },
      /** 排空这一轮收到的 steer / followUp：工单带着命名失败、分身只看文本（§1.3）。 */
      drain: async (task, runtime, ctx) => {
        const policy = workKindPolicy(task.input.kind);
        if (policy.session === 'executor-task') {
          await drainAssignment(deps, task.input, task.state.checkpoint, runtime, ctx, now);
          return;
        }
        if (policy.session === 'self-subagent') {
          await drainSubagent(deps, task.input, task.state.checkpoint, runtime, ctx, now);
          return;
        }
        throw new Error(`app.work：${String(task.input.kind)} 没有 drain 相位（定时运行没有插话要排空）`);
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
        if (workKindPolicy(input.kind).receipt === 'owner-dm') await deps.delivery.routine(delivery);
        else await deps.delivery.terminal(delivery);

        await finish(runtime, ctx, cp.status);
      },
    },
    abort: async (task, runtime, ctx) => {
      const input = task.input;
      const cp = task.state.checkpoint;
      const at = now();
      // `await` / `report` 叫 `workerConversationId`，`run` / `drain` 叫 `sessionConversationId`（同一个会话）。
      const workerCid =
        'workerConversationId' in cp
          ? cp.workerConversationId
          : 'sessionConversationId' in cp
            ? cp.sessionConversationId
            : undefined;

      if (workerCid !== undefined) {
        try {
          await deps.abortWorker(workerCid, ctx);
        } catch (error) {
          log.warn(`work ${input.workId}: 中止执行会话 ${workerCid} 失败`, error);
        }
      }

      // 会话级 abort（**不带** `{ background: true }`）：工单 / 分身的会话是这一轮任务自己拥有的。
      // 定时运行的行建出来就是 `running`；`queued` 这一支给还没 open 完的工单 / 分身。
      let outcome = deps.apply({ workId: input.workId, from: 'running', to: 'cancelled', now: at });
      if (!outcome.applied && outcome.rejection?.status === 'queued') {
        outcome = deps.apply({ workId: input.workId, from: 'queued', to: 'cancelled', now: at });
      }

      // 与 `report` 同一条：CAS 命中 **或**行已经是目标终态（重放 / 别的取消写口先落）→ 仍交付。
      // `cancelTask` / `cancelCurrentRun` 至今仍会自己先写一次 `cancelled`（旧写口，不在 G4b 范围），
      // 只认 `applied` 会让这条取消 note 看运气；行是**别的**终态（已完成的工单被追取消）则不交付。
      const alreadyCancelled = outcome.rejection?.status === 'cancelled';
      if (outcome.applied || alreadyCancelled) {
        // 取消回执是 display-only 的 note（账本 §3.1）：不叫醒模型。工单 / 分身的收件人 / dm 随 input 带过去。
        try {
          await deps.delivery.cancel(
            deliveryOf(input, workerCid ?? '', {
              workerConversationId: workerCid ?? '',
              status: 'cancelled',
              result: '',
              error: '',
              ...('dmConversationId' in cp && cp.dmConversationId !== undefined
                ? { dmConversationId: cp.dmConversationId }
                : {}),
            }),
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
  return withWorkLogScope(task);
}

export type { WorkRuntime };
