import type { ModelRef, ThinkingLevel } from './bot.js';

export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout';

/** `failure_reason` 的 turn_limit 字面量（D146）。 */
export const TURN_LIMIT_REASON = 'turn_limit';

/** `failure_reason` 的 provider_error 字面量（供应商配额 / 限流 / 配置错，D146）。 */
export const PROVIDER_ERROR_REASON = 'provider_error';

/**
 * `work_items.failure_reason` 的**全部合法取值**（D146）：三类 + 空串（已完成 / 超时 / 取消）。
 *
 * 这是**列约束**，不是「能不能续跑」——后者是 {@link RESUMABLE_FAILURE_REASONS}。两个概念必须分开：
 * 回滚只需把可续跑集合收回 `['turn_limit']`，而 `running→failed` 写一个 `provider_error` 终态永远合法。
 */
export const FAILURE_REASONS = ['turn_limit', 'provider_error', 'unknown', ''] as const;

/**
 * 可以在**原任务会话**里接着跑的 `failure_reason`（D263）。
 *
 * 这是「能不能续跑」的唯一来源：后端闸门（`continueTask`）、`failed→running` 的 CAS、启动对账和前端按钮
 * （`continueState`）都读它，不各自抄字面量。`message_task` / 回执标题 / `turn_limit` 的进度文案**不**接这条判据。
 */
export const RESUMABLE_FAILURE_REASONS = ['turn_limit', 'provider_error'] as const;

/** {@link RESUMABLE_FAILURE_REASONS} 的元素类型。 */
export type ResumableFailureReason = (typeof RESUMABLE_FAILURE_REASONS)[number];

/**
 * 这个 `failure_reason` 属于可续跑集合吗。
 *
 * 只读 {@link RESUMABLE_FAILURE_REASONS}（`includes` 需要一个窄的 `readonly string[]` 视图才能当 type guard 用；
 * 这是本文件唯一的一处 `as`，写在这里是为了加值时不漏改第二份字面量列表）。
 */
export function isResumableFailureReason(
  reason: string | null | undefined,
): reason is ResumableFailureReason {
  return typeof reason === 'string' && (RESUMABLE_FAILURE_REASONS as readonly string[]).includes(reason);
}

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
  /** 列表 / SSE 投影省去大段 `spec` / `result` 正文时附带的字符数（详情仍由单条接口返回完整正文）。 */
  specChars?: number;
  resultChars?: number;
  error: string;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  /**
   * 本轮实际开始跑的墙钟起点（`work_items.started_at`）。
   * `queued→running` / `failed→running`（继续一轮）时写入；旧行可能为空，展示耗时再退 `createdAt`。
   */
  startedAt?: number | null;
  /** Turns used and spend reported by the runtime, when known. */
  turns?: number;
  cost?: number;
  /**
   * Why this round delivered nothing, when the runtime named a reason (D146).
   *
   * `'turn_limit'` — the run hit the conversation's tool-round cap, so the row is `failed` but **can be continued in
   * the same work-order session** (`WorkService.continueTask`). `'provider_error'` — the provider refused the request
   * (quota / rate limit / config) and its own words are in `error`; readable, and after the quota / credentials recover
   * it can be retried **in the same work-order session** (D263). `'unknown'` — settled unanswered for any other reason,
   * never resumable. Empty string (and an absent field, for rows written before the column existed) means: not a settled
   * failure at all (completed / timeout / cancelled).
   *
   * Whether a value is resumable is decided by {@link isResumableFailureReason}, nowhere else.
   */
  failureReason?: string;
  /**
   * How many times this work order has been resumed after a resumable failure (`turn_limit` / `provider_error`, D146 /
   * D263).
   *
   * 0 for a task that was never resumed. The claim that resumes a round increments it, and its value keys that
   * round's `task-continue:` / `report:` / `report-copy:` request ids.
   */
  resumeRound?: number;
  /** Resolved model ref used by this task's execution session, when recorded. */
  model?: ModelRef;
  /** Clamped thinking level used by this task's execution session, when recorded. */
  thinkingLevel?: ThinkingLevel;
  /** Prompt tokens of the last model response in this execution session ≈ context in use. */
  contextTokens?: number;
  /** Context window of the model used by this execution session, when known. */
  contextWindow?: number;
}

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
  return task.taskConversationId || task.conversationId || null;
}

/**
 * One private subagent (`spawn_subagent`). Not a board task: other bots cannot address it, and it never shares
 * the `tasks` table with cross-bot work orders (D131).
 */
export interface SubagentRun {
  id: string;
  botId: string;
  /** The conversation that called `spawn_subagent` — a dm (D260); historical rows may still point at a work-order session. */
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
  /** 列表 / SSE 投影省去大段 `spec` / `result` 正文时附带的字符数（详情仍由单条接口返回完整正文）。 */
  specChars?: number;
  resultChars?: number;
  error: string;
  turns?: number;
  cost?: number;
  /** Resolved model ref used by this subagent run, when recorded. */
  model?: ModelRef;
  /** Display name of the selected ACP model, when recorded (used to find it again if ids drift). */
  modelName?: string;
  /** Clamped thinking level used by this subagent run, when recorded. */
  thinkingLevel?: ThinkingLevel;
  /** Prompt tokens of the last model response in this subagent session ≈ context in use. */
  contextTokens?: number;
  /** Context window of the model used by this subagent session, when known. */
  contextWindow?: number;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  /** 本轮实际开始跑的墙钟起点（`work_items.started_at`）；旧行可能为空。 */
  startedAt?: number | null;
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
  /** 可选的简短补充说明（最多 120 字）。 */
  description?: string;
  recommended?: true;
}

/** 多题决定卡里的单个问题（1–4 题，每题 2–4 个选项）。 */
export interface WorkDecisionQuestion {
  id: string;
  prompt: string;
  options: WorkDecisionOption[];
  multiSelect?: boolean;
  allowCustom?: boolean;
}

/** 多题决定卡里用户对单题的回答。 */
export interface WorkDecisionQuestionAnswer {
  questionId: string;
  optionId?: string;
  optionIds?: string[];
  text?: string;
}

/** 用户对某张决定卡的回答：单选 `optionId`、多选 `optionIds`、自由输入 `text`（1–200 字），或多题 `answers`。 */
export interface WorkDecisionAnswer {
  optionId?: string;
  optionIds?: string[];
  text?: string;
  answers?: WorkDecisionQuestionAnswer[];
  at: number;
}

/**
 * 决定卡为什么不能再答。
 *
 * `superseded` 与 `answered_by_text` 是行上的持久字段（前者：同一项工作又挂了一张新卡；后者：用户在卡片所在
 * 会话里直接用文字回复了，D239）；其余四种按工作当前状态**现算**，所以工作后来变回可答时不用回写数据库。
 * 已回答的卡永远不关闭（留痕优先）。
 */
export type WorkDecisionClosedReason =
  | 'stopped'
  | 'failed'
  | 'timeout'
  | 'superseded'
  | 'completed'
  | 'answered_by_text';

/**
 * 会真的写进 `work_decisions.closed_reason` 的两种原因（其余四种读时现算，见 `WorkDecisionClosedReason`）。
 *
 * `superseded` 与 `answered_by_text` 不能合并成一种：前者说「这张卡被同一项工作的新卡顶掉了」，后者说
 * 「这张卡还算数，只是用户换了种回答方式」。前端文案、排查口径和「谁该被提醒」都不一样（D239）。
 */
export type StoredWorkDecisionClosedReason = 'superseded' | 'answered_by_text';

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
  /** 落库的关闭原因（见 `StoredWorkDecisionClosedReason`）；空 = 没被这两件事关掉，关闭态按工作状态现算。 */
  storedClosedReason?: StoredWorkDecisionClosedReason;
  answer?: WorkDecisionAnswer;
  createdAt: number;
}

export interface ApprovalSource {
  kind: 'dm' | 'subagent' | 'assignment' | 'routine' | 'swarm';
  id?: string;
  title?: string;
}

/** Whose message caused the turn that asks for approval. Display only; never part of a decision. */
export interface ApprovalRequester {
  source: string;
  sourceLabel?: string;
  name: string;
  role: 'owner' | 'member' | 'external';
}

export interface ApprovalRequest {
  id: string;
  botId: string;
  conversationId: string;
  taskId: string | null;
  callId?: string | null;
  tool: string;
  capability: string;
  args: Record<string, unknown>;
  reason: string;
  status: 'pending' | 'allowed' | 'denied' | 'expired';
  remember?: boolean;
  source?: ApprovalSource;
  createdAt: number;
  decidedAt?: number | null;
  decidedBy?: string | null;
  resolvedAt?: number | null;
  consumedAt?: number | null;
  /** Missing when it was the web, or when it is not certain. */
  requestedBy?: ApprovalRequester | null;
}

/** Default page size for paged collaboration tasks and subagent runs in the inspector workbench. */
export const WORK_HISTORY_PAGE_SIZE = 50;

/** Database-backed counts for a bot's collaboration tasks or subagent runs. */
export interface WorkListCounts {
  total: number;
  active: number;
  archived: number;
}

/** Paged payload returned by `GET /api/tasks?paged=1` and `GET /api/subagents?paged=1`. */
export interface PagedWorkList<T> {
  active: T[];
  items: T[];
  nextCursor: string | null;
  counts: WorkListCounts;
}
