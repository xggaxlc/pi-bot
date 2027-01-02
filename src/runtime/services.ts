import type { Conversation, ConversationId, TaskId, Tx } from '@earendil-works/pi-durable';
import type {
  BackgroundJobLogsResponse,
  BackgroundJobRecord,
  BackgroundJobStatus,
} from '../contracts/background-jobs.js';
import type {
  StartBackgroundJobInput,
  StartBackgroundJobResult,
} from './background-jobs.js';
import type { BotConfig, TaskStatus, BoardTask, ThreadKind, ScheduledTask, ScheduledTaskRun, ModelInfo, ModelRef, ThinkingLevel, WorkProgressKind, FollowUpRecord, FollowUpStatus } from '../domain/types.js';
import type { ReportToUserResult } from './platform.js';
import type { CreateScheduledTaskInput, UpdateScheduledTaskPatch } from './scheduler.js';
import type { MemoryScope, MemoryStore, MemoryView } from '../memory/store.js';
import type { MemoryConfig } from '../memory/config.js';
import type { ConsolidateBriefing } from '../memory/consolidate-state.js';
import type { Decision } from '../domain/security.js';
import type { TodosDoc } from '../domain/docs.js';
import type { Skill, SkillFileListing, SkillFileReadResult, SkillReadResult } from '../domain/skills.js';
import type { SkillSaveInput, SkillSaveResult } from '../domain/skill-save.js';
import type { SkillPromoteInput, SkillPromoteResult } from '../domain/skill-promote.js';
import type { PluginMeta } from '../domain/plugins.js';
import type { BotDb } from '../db.js';
import type { DomainStore } from '../domain/store.js';
import type { EventBus } from './events.js';
import type { OutboundCode, OutboundSourceBytes } from '../media/outbound-files.js';
import type { EnvironmentsPool } from './environments-pool.js';
import type { StopAllResult } from './work.js';
import type { ApprovalInput, ApprovalWaitResult, DeferApprovalResult } from './approvals.js';
import type { BrowserExtCallResult } from './browser-ext/relay.js';

/** Conversation lifecycle, messaging, transcript, and thread state capabilities. */
export interface ConversationPort {
  /** Resolve who is speaking for a conversation. */
  whoIs(conversationId: string): Promise<{ bot: BotConfig; thread?: { env?: string; taskId?: string } | undefined }>;
  /**
   * The owning bot of a conversation, from the synchronous cache `ThreadService.threads()` fills. `undefined` when
   * that cache does not know the conversation — callers must treat it as "unknown", never as "no bot". Used where a
   * tool needs a bot-scoped setting without paying for a document read (`tools.bashTimeoutSec`).
   */
  botIdOf(conversationId: string): string | undefined;

  initThread(
    tx: Tx,
    conversationId: ConversationId,
    init: { botId: string; kind: ThreadKind; title: string; taskId?: string; depth?: number },
  ): Promise<void>;

  /** The bot's chat conversation: reuse its non-archived dm, create one when missing. */
  ensureDmThread(botId: string): Promise<Conversation>;
  /**
   * Read one conversation by id. The assignment reads a finished task's answer from the conversation it actually
   * ran in (P1: the worker thread, else the dm — D53). Undefined when the conversation is gone.
   */
  conversationById(conversationId: string): Promise<Conversation | undefined>;
  /**
   * Create — or, on a replay after a crash, **find** — the task's own worker conversation (P1/D53).
   *
   * `runtimeTaskId` must be the harness task id (`runtime.taskId`), never the board id: it becomes the conversation's
   * owner edge, which is what `abortTask()` and subtree idle waits walk. A board id would create a conversation whose
   * owner does not exist.
   */
  createTaskWorkerConversation(input: {
    botId: string;
    /** Board id, used for the AppThread doc and the "任务 #" line in the prompt. */
    boardTaskId: string;
    title: string;
    depth: number;
    runtimeTaskId: TaskId;
    /** Open a new conversation even if this task already owns one (`fresh: true`). */
    fresh?: boolean;
    model?: ModelRef;
    thinkingLevel?: ThinkingLevel;
  }): Promise<{ conversationId: string; created: boolean }>;

  /**
   * Whether `conversationId` is this bot's **dm**. `stop_all_work` needs it to refuse a work-order, subagent or
   * `sched:` session: there is no "all of this bot's work" to stop from there (C1-c).
   */
  isBotDm(botId: string, conversationId: string): Promise<boolean>;

  /**
   * Whether a conversation still has a model run, or a steer/followUp waiting in its inbox (D131). Display-only
   * writes do not count. Optional: a unit-test stub that omits it is treated as idle, so a drain reports at once.
   */
  conversationBusy?(conversationId: string): Promise<boolean>;

  sendBotMessage(input: {
    fromBotId: string;
    toBotId: string;
    text: string;
    mode: 'steer' | 'followUp';
    fromConversationId?: string;
  }): Promise<{ ok: boolean; message: string }>;
  /**
   * `report_to_user` (C1-d / D148): one display-only `app.work-progress` entry, written where the user can see it.
   * The platform decides the conversation, applies the progress rate limit, and keeps the decision card's row.
   */
  reportToUser(
    input: {
      fromBotId: string;
      conversationId: string;
      text: string;
      kind?: WorkProgressKind;
      options?: Array<{ id?: string; label: string; description?: string; recommended?: boolean }>;
      multiSelect?: boolean;
      questions?: Array<{
        id?: string;
        prompt: string;
        options: Array<{ id?: string; label: string; description?: string; recommended?: boolean }>;
        multiSelect?: boolean;
      }>;
    },
    options?: { now?: number },
  ): Promise<ReportToUserResult>;
  /**
   * Share a working directory into the bot's main conversation (`share_workspace`): a display-only
   * `app.workspace-share` entry carrying a machine + an absolute path + an optional note. Refused outside the main
   * conversation; local paths are checked on this machine, remote paths never are.
   */
  shareWorkspace(
    input: { fromBotId: string; conversationId: string; path: string; note?: string },
    options?: { now?: number },
  ): Promise<import('./workspace-share.js').WorkspaceShareResult>;
  /**
   * Deliver one file into a conversation (`send_file`): display-only entry, bytes on disk, nothing in the model
   * context. Failures happen before the entry is written and come back as a code + a Chinese reason.
   */
  sendFile(input: {
    botId: string;
    conversationId: string;
    rawPath: string;
    caption?: string;
    /** Remote execution environment to stream from directly (R-f), after archived & round quota checks. */
    remote?: { env: import('@earendil-works/pi-durable/env').ExecutionEnv; root: string; context: import('@earendil-works/chord/context').Context };
    /** Pre-read bytes (kept for direct programmatic callers/tests). */
    source?: OutboundSourceBytes;
  }): Promise<{ ok: boolean; code: OutboundCode; message: string }>;

  /**
   * The newest user message of a conversation. `memory add`/`replace` consults it to decide whether the entry the
   * model just wrote is one the user explicitly asked to remember (M-c: the only tool path that earns a `pin`).
   */
  lastUserMessage(conversationId: string): Promise<string>;
  /** Re-freeze the memory snapshot: after a compaction or a reset, where the prompt changes anyway. */
  refreshThreadMemory(conversationId: string): Promise<void>;
  /**
   * 压缩落地后的第一次请求前：从该会话 `modelTools.add` 里删掉指定名字（压缩开始前已载入的
   * 延迟工具），常驻工具不在名单里、不受影响。只由 tool-search 扩展在压缩真正提交后调用；
   * 压缩被拒绝/失败根本不会走到。Optional：单元测试桩可不实现，钩子按「已清」处理。
   */
  clearLoadedDeferredTools?(conversationId: string, names: readonly string[]): Promise<void>;
  /**
   * Whether this bot's own compaction line has been crossed. The harness fires at the earliest
   * line of any bot; a bot under its own line declines so the others are not pulled along.
   */
  allowThresholdCompaction(conversationId: string): Promise<boolean>;
  /**
   * The conversation's own tool-round cap (`pi.agent.maxTurns`), which is what the harness compares
   * `pi.live.run.turns` against. Read when a run settles, so the round-cap copy quotes the cap the run actually hit
   * rather than today's settings. Optional: a unit-test stub without it writes the copy's denominator-free form.
   */
  maxTurnsOf?(conversationId: string): Promise<number | undefined>;
  snapshotTodos?(conversationId: string): Promise<TodosDoc | undefined>;
  refreshBotThreads(botId: string): Promise<void>;
}

/** Board tasks, subagents, work-order transitions, driver tracking, and swarm collaboration capabilities. */
export interface WorkPort {
  assignTask(input: {
    fromConversationId: string;
    toBotId: string;
    title: string;
    spec: string;
    priority?: BoardTask['priority'];
    fromTool?: boolean;
  }): Promise<{ ok: boolean; message: string; task?: BoardTask }>;
  messageTask(input: {
    taskId: string;
    text: string;
    mode?: 'steer' | 'followUp' | 'interrupt';
    fromBotId: string;
    fromConversationId?: string;
    source?: 'bot' | 'user';
  }): Promise<{ ok: boolean; message: string }>;
  /**
   * Resume a work order that stopped at its tool-round cap, in the same session (D146).
   *
   * The one continuation path: `message_task` on such a row calls it, and so does `POST /api/tasks/:id/continue`.
   * `already: true` means the row was already `running` — a second click of the same button opens no second round.
   */
  continueTask(input: { taskId: string; fromBotId?: string }): Promise<{
    ok: boolean;
    message: string;
    already?: boolean;
    round?: number;
  }>;
  cancelTask(input: { taskId: string; reason: string; fromBotId: string }): Promise<{ ok: boolean; message: string }>;
  /**
   * 「全部停止」(C1-c): the same orchestration the UI button runs (`Platform.stopAllWork`), never a second
   * implementation. The tool refuses any conversation that is not the bot's own dm.
   */
  stopAllWork(input: {
    botId: string;
    conversationId: string;
    reason?: string;
    /** The caller is a tool inside that conversation's own round: the platform must not abort it (G-60). */
    fromOwnRun?: boolean;
  }): Promise<StopAllResult>;
  getTask(taskId: string): BoardTask | undefined;
  listTasks(filter: { botId?: string; status?: TaskStatus | TaskStatus[] }): BoardTask[];
  updateTaskProgress(taskId: string, progress: string): void;
  /**
   * Board-row transitions (D48 step 2). The assignment phases call these instead of writing the row: the row is
   * the product state's authority and its writes live in one place. None of them touches the harness.
   *
   * `conversationId` is the executor's dm. `taskConversationId` is the work-order session `open` just created (D131).
   */
  markTaskRunning(taskId: string, input: { conversationId: string; taskConversationId?: string }): void;
  markTaskSettled(
    taskId: string,
    input: {
      status: TaskStatus;
      answer: string;
      runtimeTaskId: string;
      error?: string;
      /** `'turn_limit'` / `'provider_error'` / `'unknown'` (D146); timeout / cancel leave the column empty. */
      failureReason?: string;
      /** Tool rounds the run took, from `settled.detail` (`"3 turns"`). */
      turns?: number;
      /** The conversation's `pi.agent.maxTurns` — the denominator of the round-cap copy. */
      maxTurns?: number;
      /** Provider error text, kept verbatim (truncated) in `tasks.error`. */
      errorText?: string;
    },
  ): void;
  markTaskCancelled(taskId: string): void;
  markTaskFailed(taskId: string, phase: 'open' | 'run' | 'drain', error: unknown): void;

  /**
   * Open a private subagent of the bot that owns `conversationId` (D131). Refused from a work-order session (D260),
   * a subagent session, and a cron worker. The run is not a board task. With `continueId`, continue (or steer) the
   * run this conversation already opened (D149).
   */
  spawnSubagent(input: {
    conversationId: string;
    spec: string;
    title?: string;
    done?: string;
    continueId?: string;
    mode?: 'steer' | 'followUp' | 'interrupt';
    model?: string;
    thinkingLevel?: string;
  }): Promise<{ ok: boolean; message: string; runId?: string }>;
  /** Stop one private subagent. `fromBotId`, when set, must be the owner. */
  cancelSubagent(input: { runId: string; reason?: string; fromBotId?: string }): Promise<{ ok: boolean; message: string }>;

  /** Register / clear the board task driving a conversation's current run (depth accounting, D36). */
  markTaskDriver(conversationId: string, taskId: string): void;
  clearTaskDriver(conversationId: string, taskId: string): void;

  // ------------------------------------------------------- swarm collaboration rooms
  readonly swarms?: import('./swarm/service.js').SwarmService;
}

/** Security policy evaluation, approval flow, and secret request capabilities. */
export interface ApprovalSecurityPort {
  /** Security: decide a call, asking the user when the policy says `ask`. */
  evaluateCall(input: {
    conversationId: string;
    taskId: string;
    tool: string;
    args: Record<string, unknown>;
  }): Promise<{ decision: Decision; capability: string; reason: string; refused?: string }>;
  requestApproval(input: {
    conversationId: string;
    taskId: string;
    callId?: string;
    tool: string;
    capability: string;
    args: Record<string, unknown>;
    reason: string;
  }): Promise<boolean>;
  deferApproval?(input: ApprovalInput): Promise<DeferApprovalResult>;
  waitForApprovalDecision?(
    approvalId: string,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<ApprovalWaitResult>;
  releaseApprovals?(conversationId: string): void;

  // ----------------------------------------------------------------- secrets
  requestSecret?(input: {
    botId: string;
    conversationId: string;
    name: string;
    label: string;
    reason: string;
    envId: string;
    threadKind?: ThreadKind;
    taskId?: string;
  }): Promise<{ ok: true; id: string; message: string } | { ok: false; error: string }>;
}

/** Memory store, recall, distillation, journal, and skill management capabilities. */
export interface MemorySkillPort {
  readonly memory: MemoryStore;

  searchMemory(input: {
    conversationId: string;
    query: string;
    scope: 'all' | 'memory' | 'conversations';
    limit?: number;
    /** Lower bound on hit time (epoch ms), from `memory_search`'s `since`. */
    since?: number;
    /** Audit provenance: the tool or the UI route (D47). */
    via: 'tool' | 'http';
  }): Promise<string>;
  memoryView(input: { conversationId: string; scope: MemoryScope }): Promise<MemoryView>;

  /** Skills this bot can see, resolved once in `domain/skills.ts` and shared by the tools and the prompt index; the scans are cached per root in `domain/skills-cache.ts` (K-a). */
  listSkills(botId: string): Skill[];
  /** A skill's body; `invalid` means the name was path-like and never touched the filesystem. */
  readSkill(botId: string, name: string): SkillReadResult;
  /** Files next to a `SKILL.md`, for the listing `skill_read` appends (K-b). Not cached, never in the prompt. */
  listSkillFiles(botId: string, name: string): SkillFileListing;
  /** One helper file from a skill directory (K-b), with the same path rules `skill_save` will use (`files`). */
  readSkillFile(botId: string, name: string, file: string): SkillFileReadResult;
  /**
   * Write one skill into this bot's private root (K-d) and log one `skill_events` row. Never touches the
   * shared root, never deletes a file it was not given; returns the reason instead of throwing.
   */
  saveSkill(input: SkillSaveInput & { botId: string; conversationId?: string }): SkillSaveResult;
  /**
   * Copy one of this bot's private skills into the instance-shared root (D219) and log one `skill_events` row
   * (op `promote`). Authorized via the `skill.promote` security policy; the private copy is never touched.
   */
  promoteSkill(input: SkillPromoteInput & { botId: string; conversationId?: string }): SkillPromoteResult;

  /** Expand a memory_search hit: a window of a conversation around one entry. */
  sessionRead(input: {
    conversationId: string;
    targetConversationId: string;
    aroundEntryId?: string;
    window: number;
  }): Promise<string>;
  /** One bot's memory plugin config (limits / injection / autoReview / reviewModel). */
  memoryConfig(bot: BotConfig): MemoryConfig;
  /**
   * The latest structured auto-consolidation briefing for this bot (including `pendingConflicts` and
   * `skillSuggestions` details); `undefined` when the bot has never been consolidated.
   */
  lastConsolidateBriefing?(botId: string): ConsolidateBriefing | undefined;
  /**
   * Schedule post-task memory distillation (`app.memory.distill`) after a completed task reports (D61).
   * Optional so unit-test stubs of `PluginServices` that exercise unrelated phases need not implement it.
   */
  scheduleTaskMemoryDistill?(taskId: string): Promise<void>;
  /**
   * Append one line to a Bot's daily journal (M-d, `bots/<id>/memory/journal/YYYY-MM-DD.md`). Best-effort by
   * contract: `false` means it logged and moved on — the caller's work must not fail because a journal did.
   * `onceKey` makes it idempotent through `index_state`, so a task/subagent replay writes one line, not two.
   */
  appendJournal?(input: { botId: string; text: string; src: string; onceKey?: string }): boolean;
  /**
   * Enqueue DM distillation before a re-freeze (M-e): the compaction hook and the reset path call this, then refresh.
   * Optional so unit-test stubs need not implement it.
   */
  enqueueDmDistill?(conversationId: string, reason: 'compact' | 'reset'): Promise<void>;
}

/** Scheduled tasks and delayed follow-up reminder capabilities. */
export interface SchedulePort {
  // --------------------------------------------------------- scheduled tasks
  listScheduledTasks(botId: string): ScheduledTask[];
  listScheduledTaskRuns(scheduleId: string, limit?: number): ScheduledTaskRun[];
  createScheduledTask(
    input: CreateScheduledTaskInput,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }>;
  updateScheduledTask(
    id: string,
    patch: UpdateScheduledTaskPatch,
    actorBotId: string,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }>;
  pauseScheduledTask(
    id: string,
    actorBotId: string,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }>;
  resumeScheduledTask(
    id: string,
    actorBotId: string,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }>;
  triggerScheduledTaskNow(
    id: string,
    actorBotId: string,
  ): Promise<{ ok: true; schedule: ScheduledTask; run: ScheduledTaskRun } | { ok: false; message: string }>;
  cancelScheduledTaskRun(
    id: string,
    actorBotId: string,
  ): Promise<{ ok: true; schedule: ScheduledTask; message: string } | { ok: false; message: string }>;
  deleteScheduledTask(
    id: string,
    actorBotId: string,
  ): Promise<{ ok: true; message: string } | { ok: false; message: string }>;

  // ------------------------------------------------------------- follow-ups
  scheduleFollowUp(input: {
    botId: string;
    conversationId: string;
    reason: string;
    delaySec?: number;
    atIso?: string;
  }): Promise<{ ok: true; followUp: FollowUpRecord } | { ok: false; message: string }>;
  cancelFollowUp(input: {
    id: string;
    conversationId: string;
  }): Promise<{ ok: true; followUp: FollowUpRecord } | { ok: false; message: string }>;
  listFollowUps(input: { conversationId: string; status?: FollowUpStatus }): FollowUpRecord[];
}

/** Platform infrastructure, storage, models, background jobs, browser relay, and kernel plugin capabilities. */
export interface RuntimeInfraPort {
  readonly store: DomainStore;
  readonly db: BotDb;
  readonly events: EventBus;
  readonly environmentsPool: EnvironmentsPool;

  /**
   * G-7 用量采集（R-01 段 2）：把这个会话 `pi.usage` 的**增量**记进 `usage_daily`（游标挡重复）。
   *
   * 幂等、永不抛：同一个会话调几次都只入账一次，失败只 log（记账失败不能拖垮收尾）。`afterRun` 钩子
   * （`plugins/usage.ts`）与工单 / 定时的终态口都调它。可选，单元测试的假 `PluginServices` 不必实现。
   */
  recordUsage?(conversationId: string): Promise<void>;

  // ----------------------------------------------------------------- models & bots
  listModels(): ModelInfo[];
  defaultModelRef(): ModelRef | undefined;
  deleteBot?(botId: string): Promise<{ ok: true; settledTasks: number; deletedSchedules: number } | { ok: false; message: string }>;
  knownPlugins?(): readonly PluginMeta[];

  // ------------------------------------------------------- background jobs
  startBackgroundJob?(input: StartBackgroundJobInput): Promise<StartBackgroundJobResult>;
  listBackgroundJobs?(input: {
    conversationId?: string;
    botId?: string;
    status?: BackgroundJobStatus | 'active' | 'all';
    limit?: number;
  }): BackgroundJobRecord[];
  readBackgroundJobLogs?(input: {
    id: string;
    conversationId: string;
    offsetBytes?: number;
    maxBytes?: number;
    tail?: boolean;
    tailLines?: number;
  }): { ok: true; logs: BackgroundJobLogsResponse } | { ok: false; code: 'not_found'; message: string };
  stopBackgroundJob?(input: {
    id: string;
    conversationId?: string;
    botId?: string;
    reason?: string;
  }): Promise<
    | { ok: true; job: BackgroundJobRecord }
    | { ok: false; code: 'invalid_id' | 'not_found' | 'not_running'; message: string }
  >;

  // ------------------------------------------------------- browser extension
  /** 下发一条浏览器扩展命令（`browser_*` 工具的唯一中继入口；按资产路由，对话 id 作作用域）。 */
  browserExtCall?(input: {
    conversationId: string;
    tool: string;
    params?: Record<string, unknown>;
    /** 可选：等扩展回执的上限（等待/批量操作可能比默认 30s 长）。 */
    timeoutMs?: number;
  }): Promise<BrowserExtCallResult>;
  /** 只读查询指定资产当前连接的扩展上报版本（实时读取；未连接或老扩展未上报返回 undefined）。 */
  browserExtAssetVersion?(assetId: string): string | undefined;

  // ------------------------------------------------------- cordis kernel plugins
  readonly kernelAcpTools?: import('../kernel/services/acp-registry.js').KernelAcpService;
  readonly kernelCreator?: import('../kernel/creator/creator.js').KernelPluginCreatorService;
}

/** What a plugin needs from the platform. Implemented by `Platform`; plugins never import it. */
export interface PluginServices
  extends ConversationPort,
    WorkPort,
    ApprovalSecurityPort,
    MemorySkillPort,
    SchedulePort,
    RuntimeInfraPort {}

/** Everything a thread needs at creation time. */
export interface ThreadInit {
  botId: string;
  kind: ThreadKind;
  title: string;
  taskId?: string;
  depth?: number;
}
