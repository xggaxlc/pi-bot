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
  /** The executor's **dm** — the conversation the UI opens its main window with (D1). Never point this elsewhere. */
  conversationId: string | null;
  /**
   * The task's own worker conversation, written only when the executor moves its remaining work into the background
   * (D54, `continue_in_background`). Everything that needs "where does this task actually run" must go through
   * `executionConversationId()`.
   */
  workerConversationId?: string;
  /**
   * Set only when the executor announced a finished background task (D54). Until it appears the assignment task stays
   * live (suspended, board `running`): an assignment that ended while its row is still `running` is exactly what the
   * startup reconciliation reads as a crash.
   */
  announcedAnswer?: string;
  announcedStatus?: TaskStatus;
  /** pi-durable task id of the worker state machine. */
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
 * The conversation a task actually **runs in**: its worker thread once P1 writes one, else the executor's dm.
 *
 * Two different questions share this row (D53): `conversationId` answers "which chat does the user see for this
 * bot" (the UI opens it, D1 — never repurpose it), `workerConversationId` answers "where did the work happen".
 * Read paths ask the second question, so they go through here.
 */
export function executionConversationId(task: {
  workerConversationId?: string;
  conversationId?: string | null;
}): string | null {
  // `||`, not `??`: an empty string is not an id (they start at 1), and it must fall through to the dm instead of
  // being handed to `conversationIdOf('')` → NaN.
  return task.workerConversationId || task.conversationId || null;
}

/**
 * Who a task follow-up is addressed to (D125).
 *
 * - `bot` — the executor's **dm** (D58): a message to a bot, which decides itself what its own background work does.
 *   This is the historical behaviour and the default for every caller that does not say otherwise.
 * - `worker` — the task's own worker conversation (D53): the human operator typing into the task console is not a
 *   delegator, so an instruction they send belongs in the thread they are looking at.
 */
export type TaskAudience = 'worker' | 'bot';

/**
 * Read an untrusted `audience` value: **only** the exact string `'worker'` selects the worker, everything else
 * (missing, `null`, a typo, an old client) means `'bot'`.
 *
 * It is deliberately a literal comparison and not a heuristic: the identity of the caller cannot stand in for it
 * (`messageTask`'s `fromBotId` defaults to `task.fromBotId`, so a human operator and the delegator look identical), and
 * defaulting to the worker would break every caller that has not been updated — `message_task`, scripts, an old web
 * bundle — with an error about a worker conversation that does not exist.
 */
export function taskAudience(value: unknown): TaskAudience {
  return value === 'worker' ? 'worker' : 'bot';
}

export type ScheduleKind = 'cron' | 'every' | 'at';

export type ScheduledRunStatus = 'running' | 'completed' | 'failed' | 'timeout' | 'cancelled';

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
}
