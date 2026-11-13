/** Domain model: Bot, Workspace, Thread, Task. Nothing here is a "project". */
import type { SecurityOverride } from './security.js';

/** `default` follows the security policy. `off` turns `ask` into `allow`; `deny` still blocks. */
export type ApprovalMode = 'default' | 'off';

export type BotShape = 'squircle' | 'hexagon' | 'circle' | 'cloud' | 'triangle' | 'star';

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface BotAvatar {
  shape?: BotShape;
  icon?: string;
  color: string;
}

export interface ModelRef {
  provider: string;
  modelId: string;
}

/** Per-bot plugin override, applied on top of `data/plugins.json`. */
export interface PluginOverride {
  /** Plugin ids forced on for this bot, whatever the global scope says. */
  add?: string[];
  /** Plugin ids switched off for this bot. */
  remove?: string[];
  /** Per-plugin config overrides, merged over the global plugin config. */
  config?: Record<string, Record<string, unknown>>;
}

export interface BotConfig {
  id: string;
  name: string;
  title: string;
  avatar: BotAvatar;
  model?: ModelRef;
  /**
   * 备用模型（R-14 / G-8 第 1 段）：主模型不可用时（重试耗尽的 503 一类错误）新会话改用它。存的是模型引用
   * 字符串 —— `<provider>/<modelId>`，或目录里的裸 id，解析交给 `ModelManager.resolve()`。
   * 不配 = 不启用备用模型；`bot.yaml` 里没有这个键时**不要凭空写一个默认值**。
   */
  fallbackModel?: string;
  thinkingLevel?: ThinkingLevel;
  /**
   * Sidebar folder. A group is only a name: it does not share memory or assign tasks.
   * `null` means the bot sits in no group.
   */
  group?: string | null;
  /** Default mount; when absent the bot's own `home/` is the cwd. */
  workspace?: string | null;
  plugins?: PluginOverride;
  security?: SecurityOverride;
  /**
   * `default` (or unset): ask when the security policy says ask.
   * `off`: do not ask; calls that would have asked are allowed. `deny` is unchanged.
   */
  approvalMode?: ApprovalMode;
  /**
   * Bot-level settings overrides, layered over `<data>/settings.yaml` by `domain/settings.ts`.
   * Stored as written (nested groups or flat dotted keys), so no shape is lost on a round trip.
   */
  overrides?: Record<string, unknown>;
  /**
   * The machine this bot's conversations run in when the conversation itself does not name one (R-d, D169):
   * a remote environment id from `environments.yaml`, or `local`. Absent = `local`, so an old `bot.yaml` is
   * unchanged. Whether the tool call reaches that machine is the *conversation's* `app.thread.env` decision, not
   * this one's: the order is 会话 env ?? defaultEnv ?? local.
   */
  defaultEnv?: string;
  // 并发上限已经收进设置层（`runtime.concurrency`，Bot 可覆盖）；老 bot.yaml 里的 `concurrency:` 读到即忽略（D24）。
  maxDepth?: number;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
}

/** A named folder in the bot list. Membership lives on the bot (`BotConfig.group`). */
/** What may have changed for **other** windows (D45). Coarse on purpose: the client just refetches bootstrap. */
export type GlobalChange = 'bots' | 'groups' | 'settings';

export interface BotGroup {
  id: string;
  name: string;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceConfig {
  id: string;
  name: string;
  path: string;
  description: string;
  createdAt: number;
}

export type ThreadKind = 'dm' | 'task' | 'group';

export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout';

/** One unit of work a bot hands to another bot. */
export interface BoardTask {
  id: string;
  title: string;
  spec: string;
  priority: 'low' | 'normal' | 'high';
  status: TaskStatus;
  fromBotId: string;
  fromConversationId: string;
  toBotId: string;
  /**
   * The executor's **dm** — the conversation the UI opens as this bot's main window (D1).
   * Status cards and the recent-work digest land here. The work itself runs in `taskConversationId`.
   */
  conversationId: string | null;
  /**
   * The work order's own session (v2). Created when the assignment opens, owned by that harness task.
   * Empty only until `open` finishes. Reads that ask "where did this task run" go through
   * `executionConversationId()`.
   */
  taskConversationId?: string;
  /** pi-durable task id of `app.assignment`. */
  runtimeTaskId: string | null;
  depth: number;
  progress: string;
  result: string;
  error: string;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  /** Turns used and spend reported by the runtime, when known. */
  turns?: number;
  cost?: number;
  /**
   * Why this round delivered nothing, when the runtime named a reason (D146).
   *
   * `'turn_limit'` — the run hit the conversation's tool-round cap, so the row is `failed` but **can be continued in
   * the same work-order session** (`WorkService.continueTask`). `'provider_error'` — the provider refused the request
   * (quota / rate limit / config) and its own words are in `error`; readable, not continuable. `'unknown'` — settled
   * unanswered for any other reason. Empty string (and an absent field, for rows written before the column existed)
   * means: not a settled failure at all (completed / timeout / cancelled).
   */
  failureReason?: string;
  /**
   * How many times this work order has been resumed after `turn_limit` (D146).
   *
   * 0 for a task that never hit the cap. The claim that resumes a round increments it, and its value keys that
   * round's `task-continue:` / `report:` / `report-copy:` request ids.
   */
  resumeRound?: number;
}

/**
 * `report_to_user` 的进展种类（C1-d / D148）。省略即 `progress`。
 *
 * `progress` / `plan_change` 按工作限频（60 秒），`result` / `decision` / `blocked` 永不进窗口。
 */
export type WorkProgressKind = 'progress' | 'result' | 'decision' | 'blocked' | 'plan_change';

export const WORK_PROGRESS_KINDS: readonly WorkProgressKind[] = ['progress', 'result', 'decision', 'blocked', 'plan_change'];

/** 决定卡上的一个选项。`id` 由平台补齐（`o1`…`o4`），`recommended` 最多一个。 */
export interface WorkDecisionOption {
  id: string;
  label: string;
  recommended?: true;
}

/** 用户对某张决定卡的回答。只有一种形态：选了某一项，或者写了一句（1–200 字）。 */
export interface WorkDecisionAnswer {
  optionId?: string;
  text?: string;
  at: number;
}

/**
 * 决定卡为什么不能再答。
 *
 * `superseded` 是行上的持久字段（同一项工作又挂了一张新卡）；其余三种按工作当前状态**现算**，
 * 所以工作后来变回可答时不用回写数据库。已回答的卡永远不关闭（留痕优先）。
 */
export type WorkDecisionClosedReason = 'stopped' | 'failed' | 'timeout' | 'superseded';

/** `work_decisions` 一行：一张决定卡 + 它的答案（未回答时 `answer` 为空）。 */
export interface WorkDecision {
  /** 决定卡所在的 entry id（`app.work-progress` 的主键，不带任何前缀）。 */
  progressId: string;
  /** 这项工作：工单 id / 分身 id / 定时运行 id / 主会话决定是 `dm:<会话 id>`。 */
  workId: string;
  /** 卡片画在哪个会话。 */
  parentConversationId: string;
  /** 提问的会话：回答送到这里（`submit` 一条 input）。 */
  askerConversationId: string;
  /** 只有 `superseded` 会落库，其余关闭原因现算（见 `WorkDecisionClosedReason`）。 */
  superseded: boolean;
  answer?: WorkDecisionAnswer;
  createdAt: number;
}

export interface ModelInfo {
  id: string;
  name: string;
  provider: string;
  reasoning?: boolean;
  contextWindow?: number;
  /**
   * Thinking levels this model really accepts, in pi-ai's order (`getSupportedThinkingLevels`).
   * A model without `reasoning` supports exactly `['off']`; `xhigh` / `max` only exist when the model
   * maps them in `thinkingLevelMap`. The UI must render this list, not a fixed one.
   */
  thinkingLevels: ThinkingLevel[];
}

export const THINKING_LEVELS: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * The conversation a task actually **runs in**: its work-order session once `open` has created one, else the
 * executor's dm (a historical row, or a row that has not started).
 *
 * Two different questions share this row (D53, narrowed by D131): `conversationId` answers "which chat does the
 * user see for this bot" (the UI opens it, D1 — never repurpose it), `taskConversationId` answers "where did the
 * work happen". Read paths ask the second question, so they go through here.
 */
export function executionConversationId(task: {
  taskConversationId?: string;
  conversationId?: string | null;
}): string | null {
  // `||`, not `??`: an empty string is not an id (they start at 1), and it must fall through to the dm instead of
  // being handed to `conversationIdOf('')` → NaN.
  return task.taskConversationId || task.conversationId || null;
}

/**
 * One private subagent (`spawn_subagent`). Not a board task: other bots cannot address it, and it never shares
 * the `tasks` table with cross-bot work orders (D131).
 */
export interface SubagentRun {
  id: string;
  botId: string;
  /** The conversation that called `spawn_subagent` — a dm or a work-order session. */
  parentConversationId: string;
  /** The subagent's own session. Empty until `open` creates it. */
  subagentConversationId: string | null;
  runtimeTaskId: string | null;
  /**
   * The run this row continues (D149): `continueId` of the round before it, `null` for a first round. Rows are
   * chained, never forked, so the tip is the only one `spawn_subagent` accepts.
   */
  continueOf: string | null;
  /** 1 for a first round, then the previous round + 1. A continuation never reuses a number. */
  round: number;
  title: string;
  spec: string;
  status: TaskStatus;
  progress: string;
  result: string;
  error: string;
  turns?: number;
  cost?: number;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

/**
 * `watch`（S-f / D182）：时钟与 `every` 同形（`everyMs` = 每 N 分钟一次），到点先跑检查、有内容才开主运行。
 * 与 `domain/cron.ts` 的同名类型是**同一套取值**（历来是两份声明，两边都得改）。
 */
export type ScheduleKind = 'cron' | 'every' | 'at' | 'watch';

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
  /** Result delivery mode (S-a / D151). Every row written before the column existed reads as `wake`. */
  deliver: ScheduledDelivery;
  /** Run context (S-e / D181). Every row written before the column existed reads as `fresh`. */
  context: ScheduledContext;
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
