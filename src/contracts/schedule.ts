import type { ModelRef, ThinkingLevel } from './bot.js';

/**
 * `watch`（S-f / D182）：时钟与 `every` 同形（`everyMs` = 每 N 分钟一次），语义不同——到点先跑一次**检查**，
 * 检查没内容就把这一档吞掉、不创建主运行。N 就存在这一行上，不进全局 `settings.yaml`。
 */
export type ScheduleKind = 'cron' | 'every' | 'at' | 'watch';

/** Minimum interval for recurring `every` schedules (1 minute) to prevent runaway tight loops. */
export const MIN_EVERY_MS = 60_000;
/** Maximum interval (365 days). */
export const MAX_EVERY_MS = 365 * 24 * 60 * 60 * 1000;

export interface ScheduleSpec {
  kind: ScheduleKind;
  cronExpr: string;
  everyMs: number | null;
  atMs: number | null;
  timezone: string;
}

export interface ScheduleDraft {
  kind?: string;
  cronExpr?: string;
  /** Optional shorthand such as `"30m"`, `"2h"`, `"1d"`, or raw milliseconds. */
  every?: string | number;
  everyMs?: number | null;
  /** Optional ISO-8601 timestamp, relative `"in 30m"`, or epoch milliseconds. */
  at?: string | number;
  atMs?: number | null;
  timezone?: string;
}

/**
 * `skipped` is a run that never started: the previous run of the same schedule was still going (`overlap`), or the
 * process was down for longer than `RESTART_CATCHUP_GRACE_MS` (`restart-miss`). It has no worker session, no card and
 * does not touch `last_status` / `run_count` (S-b / D151).
 */
export type ScheduledRunStatus = 'running' | 'completed' | 'failed' | 'timeout' | 'cancelled' | 'skipped';

/** Why a `skipped` run was skipped. Empty/unknown reads as a generic 「这次跳过」 in the UI. */
export type ScheduledRunSkipReason = 'overlap' | 'restart-miss';

/**
 * How a finished run reaches the owning Bot's DM (S-a / D151, D220).
 *
 * All three are gated by the same delivery predicate (`shouldDeliverRunResult`): a run that says `notify: false`, or
 * succeeds with an empty answer, puts **nothing** in the DM whatever the mode.
 *
 * - `card`: one display-only card, no wake-up round (not in the model's context).
 * - `wake`: the same card, then an `input` that makes the Bot read it and follow up — the pre-S-a behaviour, kept as
 *   the default for every row that existed before the column did.
 * - `if_needed`（D220，「有问题才通知」）: new schedules are created this way. Same two steps as `wake` when there is
 *   something to deliver (card + wake, so the result enters context and the main Bot can repair); nothing at all when
 *   there is not. Existing rows are **not** migrated: they keep `card` / `wake`.
 */
export type ScheduledDelivery = 'card' | 'wake' | 'if_needed';

/** Alias kept for web callers (`web/src/lib/scheduleDeliver.ts`). */
export type ScheduleDeliver = ScheduledDelivery;

/** 三档的字面量（读库 / 路由 / 工具参数校验共用一份）。 */
export const SCHEDULED_DELIVERIES: readonly ScheduledDelivery[] = ['card', 'wake', 'if_needed'];

/** 库里 / 请求体里的值 → 送达方式；不认识的值返回 `undefined`（调用方决定缺省）。 */
export function scheduledDeliveryOf(value: unknown): ScheduledDelivery | undefined {
  return value === 'card' || value === 'wake' || value === 'if_needed' ? value : undefined;
}

/**
 * 定时运行的上下文（S-e / D181）：下一次到点是**新开一个会话**，还是接着上一次那个往下跑。
 *
 * - `fresh`（默认，也就是这一列不存在时每一行的行为）：每次运行一个新建即归档的 worker 会话。
 * - `continue`：复用同一只计划上一次的 routine 会话，跨次累积；压缩只动那个会话，摘要不进 DM。
 *
 * **只有创建时能选。** `update` / `resume` / `PATCH /api/schedules/:id` 都改不动它
 * （守卫在 `SchedulerService.update()`，一条注释说明了去掉它哪条用例会挂）。
 */
export type ScheduledContext = 'fresh' | 'continue';

/** Per-bot scheduled task persisted in `bot.db` (`scheduled_tasks`). */
export interface ScheduledTask {
  id: string;
  botId: string;
  title: string;
  prompt: string;
  kind: ScheduleKind;
  cronExpr: string;
  everyMs: number | null;
  atMs: number | null;
  timezone: string;
  /** Human-readable schedule description derived from `kind/cronExpr/everyMs/atMs/timezone`. */
  scheduleSummary: string;
  enabled: boolean;
  deleteAfterRun: boolean;
  /** Active `scheduled_task_runs.id` while a run is executing; `null` when idle. */
  runningRunId: string | null;
  /** Active `pi-durable` task id while executing; `null` when idle. */
  runtimeTaskId: string | null;
  /**
   * 这只计划的 `app.routine`（S-d 的闹钟）；`null` = 还没闹钟。
   *
   * **和 `runtimeTaskId` 不是一回事**：那一列指「这一次 `routine_run`」，跑完就清掉；这一列指「长期睡着的闹钟」，
   * 只在计划停用 / 删除 / 换上下次时间时被 abort 并重写。把两列当一个用，删一次计划就再也叫不醒它。
   */
  routineTaskId: string | null;
  /**
   * 正在跑的那一次**检查**（S-f / D182）；`null` = 没有检查在飞。
   *
   * **和 `runningRunId` 不是一回事**：检查不占主运行的槽位（主运行跑着的时候检查照跑），但**占一个并发名额**
   * （`countRunningScheduledTasks()` 把两列一起数）。所以两列可以同时非空。
   */
  checkRunId?: string | null;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: ScheduledRunStatus | null;
  lastResult: string;
  lastError: string;
  runCount: number;
  consecutiveFailures: number;
  createdBy: 'user' | 'bot';
  createdAt: number;
  updatedAt: number;
  /** Result delivery mode (S-a / D151, D220). Every row written before the column existed reads as `wake`. */
  deliver: ScheduledDelivery;
  /** Run context (S-e / D181). Every row written before the column existed reads as `fresh`. */
  context: ScheduledContext;
  /** 可选的模型覆写（缺席 = 跟随所属 Bot 当前模型）。 */
  model?: ModelRef;
  /** ACP 模型选中时的显示名（仅与 `model` 一起使用）。 */
  modelName?: string;
  /** 可选的思考等级覆写（缺席 = 跟随所属 Bot 当前思考等级）。 */
  thinkingLevel?: ThinkingLevel;
}

/** Execution history row for one trigger of a `ScheduledTask` (`scheduled_task_runs`). */
export interface ScheduledTaskRun {
  id: string;
  scheduleId: string;
  botId: string;
  trigger: 'scheduled' | 'manual';
  status: ScheduledRunStatus;
  workerConversationId: string | null;
  runtimeTaskId: string | null;
  startedAt: number;
  completedAt: number | null;
  turns?: number;
  cost?: number;
  result: string;
  error: string;
  /** Timestamp when the mandatory completion notification was delivered to the owning bot's DM. */
  notifiedAt: number | null;
  /**
   * The slot this run claims: the `next_run_at` it was launched for. `null` for manual triggers (each manual run is a
   * new row and never enters the unique slot index). Idempotency lives in `(schedule_id, scheduled_at)`, not in a
   * `requestId` (S-b / D151).
   */
  scheduledAt?: number | null;
  /** `skipped` only: why this slot was not run. `null` on every other status. */
  skipReason?: ScheduledRunSkipReason | null;
  /** Set once the wake-up `input` was accepted by the DM (only ever on a `wake` delivery, or via the follow endpoint). */
  wokenAt?: number | null;
  /** 本次运行实际使用的模型（或失败时计划指定的模型）。 */
  model?: ModelRef;
  /** 本次运行对应的 ACP 模型显示名。 */
  modelName?: string;
  /** 本次运行实际使用的思考等级。 */
  thinkingLevel?: ThinkingLevel;
  /**
   * D220：`routine_complete` 的 `notify`（`meta.notify`）。只在模型调过收尾工具时出现；缺席 = 没调，投递按正文空不空。
   */
  notify?: boolean;
  /** D220：叫醒 input 第一次交出去的时刻（`meta.wake_requested_at`）。排队中的叫醒还没有 `wokenAt`，靠它找。 */
  wakeRequestedAt?: number;
  /**
   * D220：这一轮本该投递，但同一计划上一次叫醒的跟进（`followUpSuppressedBy` 那一轮）还在进行，所以只记执行记录、
   * 不发卡片、不叫醒（`meta.followup_suppressed_by`）。
   */
  followUpSuppressedBy?: string;
}
