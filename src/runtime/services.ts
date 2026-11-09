import type { Context } from '@earendil-works/chord';
import type { Conversation, ConversationId, TaskId, Tx } from '@earendil-works/pi-durable';
import type { BotConfig, TaskStatus, BoardTask, ThreadKind, ScheduledTask, ScheduledTaskRun, ModelInfo, ModelRef, TaskAudience } from '../domain/types.js';
import type { CreateScheduledTaskInput, UpdateScheduledTaskPatch } from './scheduler.js';
import type { ContinueDriver, UnannouncedRound } from './work.js';
import type { MemoryScope, MemoryStore, MemoryView } from '../memory/store.js';
import type { MemoryConfig } from '../memory/config.js';
import type { Decision } from '../domain/security.js';
import type { Skill, SkillReadResult } from '../domain/skills.js';
import type { BotDb } from '../db.js';
import type { DomainStore } from '../domain/store.js';
import type { EventBus } from './events.js';
import type { OutboundCode } from '../outbound-files.js';
import type { EnvironmentsPool } from './environments-pool.js';

/** What a plugin needs from the platform. Implemented by `Platform`; plugins never import it. */
export interface PluginServices {
  readonly store: DomainStore;
  readonly db: BotDb;
  readonly memory: MemoryStore;
  readonly events: EventBus;
  readonly environmentsPool: EnvironmentsPool;

  /** Resolve who is speaking for a conversation. */
  whoIs(conversationId: string): Promise<{ bot: BotConfig }>;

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
  }): Promise<{ conversationId: string; created: boolean }>;

  assignTask(input: {
    fromConversationId: string;
    toBotId: string;
    title: string;
    spec: string;
    priority?: BoardTask['priority'];
  }): Promise<{ ok: boolean; message: string; task?: BoardTask }>;
  messageTask(input: {
    taskId: string;
    text: string;
    mode: 'steer' | 'followUp' | 'interrupt';
    fromBotId: string;
    /**
     * Which conversation the follow-up goes to (D125). Omitted means `'bot'` — the executor's dm — which is the only
     * thing a bot's `message_task` may ever reach (D58).
     */
    audience?: TaskAudience;
  }): Promise<{ ok: boolean; message: string }>;
  cancelTask(input: { taskId: string; reason: string; fromBotId: string }): Promise<{ ok: boolean; message: string }>;
  getTask(taskId: string): BoardTask | undefined;
  listTasks(filter: { botId?: string; status?: TaskStatus | TaskStatus[] }): BoardTask[];
  updateTaskProgress(taskId: string, progress: string): void;
  /**
   * Board-row transitions (D48 step 2). The assignment phases call these instead of writing the row: the row is
   * the product state's authority and its writes live in one place. None of them touches the harness.
   */
  markTaskRunning(taskId: string, input: { conversationId: string }): void;
  /** Record the task's own background worker on its row (D54). Never creates a second board row or task. */
  attachTaskWorker(taskId: string, workerConversationId: string): void;
  /**
   * The executor declares its own background task finished (D57). The only completion entry for a task that moved into
   * the background; the suspended assignment turns it into the delegator's `report`.
   */
  finishTask(input: {
    conversationId: string;
    taskId?: string;
    summary: string;
    status: 'completed' | 'failed';
  }): { ok: boolean; message: string; taskId?: string };
  /**
   * The executor sends a message to **its own** task's worker (D58). No other bot has a route to a worker: `messageTask`
   * always addresses the executor's dm, and this tool matches only tasks whose dm *is* this conversation.
   */
  messageWorker(input: { conversationId: string; taskId?: string; text: string; worker?: string }): Promise<{
    ok: boolean;
    message: string;
    taskId?: string;
  }>;
  /**
   * The executor stops the background execution of **its own** task (D59): the worker's current round ends and the row
   * is left alone. Same ownership gate as `messageWorker`; delegators cannot reach it.
   */
  cancelWorker(input: { conversationId: string; taskId?: string; worker?: string; reason?: string }): Promise<{
    ok: boolean;
    message: string;
    taskId?: string;
  }>;
  /**
   * Claim the next background round number in one atomic statement (D112), `undefined` at the cap. Two parallel
   * `continue_in_background` calls must never share a number, and the number is the request id's suffix.
   */
  claimWorkerRound(taskId: string, max: number): number | undefined;
  /** Give back a claimed round number whose spec was never admitted. */
  releaseWorkerRound(taskId: string, round: number): void;
  /**
   * Every background round of this task that ended and was never announced (D112): the audit that makes a lost
   * `workerdone:` receipt repairable instead of permanent.
   */
  unannouncedWorkerRounds(input: {
    taskId: string;
    runtimeTaskId: number;
    extraWorkerConversationIds?: readonly (string | undefined)[];
  }): Promise<UnannouncedRound[]>;
  /** Remember which submission starts the task's current background round (D57). Internal plumbing. */
  setWorkerRound(taskId: string, submissionId: string): void;
  /** The submission of the task's current background round, if it has one. */
  workerRound(taskId: string): string | undefined;
  /** How one submission ended: `undefined` while it is still queued or placed. */
  taskRoundOutcome(submissionId: string): Promise<{ status: 'done' | 'unanswered'; reason?: string } | undefined>;
  /**
   * Tell the executor one background round ended (D57). **Not** the task's receipt: `report:<id>` stays the only
   * "finished" message. `followUp` on purpose — it never cuts into the executor's current turn.
   */
  postWorkerDone(input: {
    taskId: string;
    workerConversationId: string;
    round: string;
    outcome: { status: 'done' | 'unanswered'; reason?: string } | 'cancelled';
    /** The wake-up repairs a receipt that was never written (D112), and says so in its body. */
    backfill?: boolean;
  }): Promise<boolean>;
  /** The live task registered against this conversation. Not the identity of a model tool call (D115). */
  driverTask(conversationId: string): BoardTask | undefined;
  isTerminalDriver(conversationId: string): boolean;
  /**
   * Board task a `continue_in_background` call belongs to. `harnessTaskId` is `ToolExecutionApi.taskId`;
   * omit it only when the invocation is not a harness tool call.
   */
  resolveContinueDriver(
    conversationId: string,
    harnessTaskId: number | undefined,
    context: Context,
  ): Promise<ContinueDriver>;
  /**
   * Record the executor's announcement of a finished background task (D54). The suspended assignment task polls this
   * row field; false for an unknown or terminal row.
   */
  announceTask(taskId: string, input: { answer: string; status: TaskStatus }): boolean;
  markTaskSettled(taskId: string, input: { status: TaskStatus; answer: string; runtimeTaskId: string; error?: string }): void;
  markTaskCancelled(taskId: string): void;
  markTaskFailed(taskId: string, phase: 'open' | 'run' | 'awaiting', error: unknown): void;

  /** Autonomous sub-agent creation in bot's DM conversation (without an active delegating task). */
  startDmSelfRun(input: {
    conversationId: string;
    spec: string;
    title?: string;
    done?: string;
  }): Promise<{ ok: boolean; message: string; taskId?: string }>;

  sendBotMessage(input: {
    fromBotId: string;
    toBotId: string;
    text: string;
    mode: 'steer' | 'followUp';
  }): Promise<{ ok: boolean; message: string }>;
  reportToUser(input: { fromBotId: string; conversationId: string; text: string }): Promise<void>;
  /**
   * Deliver one file into a conversation (`send_file`): display-only entry, bytes on disk, nothing in the model
   * context. Failures happen before the entry is written and come back as a code + a Chinese reason.
   */
  sendFile(input: {
    botId: string;
    conversationId: string;
    rawPath: string;
    caption?: string;
  }): Promise<{ ok: boolean; code: OutboundCode; message: string }>;

  /** Security: decide a call, asking the user when the policy says `ask`. */
  evaluateCall(input: {
    conversationId: string;
    taskId: string;
    tool: string;
    args: Record<string, unknown>;
  }): Promise<{ decision: Decision; capability: string; reason: string }>;
  requestApproval(input: {
    conversationId: string;
    taskId: string;
    tool: string;
    capability: string;
    args: Record<string, unknown>;
    reason: string;
  }): Promise<boolean>;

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

  /** Skills this bot can see, resolved once in `domain/skills.ts` and shared by the tools and the prompt index. */
  listSkills(botId: string): Skill[];
  /** A skill's body; `invalid` means the name was path-like and never touched the filesystem. */
  readSkill(botId: string, name: string): SkillReadResult;

  /** Expand a memory_search hit: a window of a conversation around one entry. */
  sessionRead(input: {
    conversationId: string;
    targetConversationId: string;
    aroundEntryId?: string;
    window: number;
  }): Promise<string>;
  /** Re-freeze the memory snapshot: after a compaction or a reset, where the prompt changes anyway. */
  refreshThreadMemory(conversationId: string): Promise<void>;
  /** Register / clear the board task driving a conversation's current run (depth accounting, D36). */
  markTaskDriver(conversationId: string, taskId: string): void;
  clearTaskDriver(conversationId: string, taskId: string): void;
  /**
   * Whether this bot's own compaction line has been crossed. The harness fires at the earliest
   * line of any bot; a bot under its own line declines so the others are not pulled along.
   */
  allowThresholdCompaction(conversationId: string): Promise<boolean>;
  /** One bot's memory plugin config (limits / injection / autoReview / reviewModel). */
  memoryConfig(bot: BotConfig): MemoryConfig;
  /**
   * Schedule post-task memory distillation (`app.memory.distill`) after a completed task reports (D61).
   * Optional so unit-test stubs of `PluginServices` that exercise unrelated phases need not implement it.
   */
  scheduleTaskMemoryDistill?(taskId: string): Promise<void>;

  // --------------------------------------------------------- scheduled tasks
  listScheduledTasks(botId: string): ScheduledTask[];
  listScheduledTaskRuns(scheduleId: string, limit?: number): ScheduledTaskRun[];
  createScheduledTask(
    input: CreateScheduledTaskInput,
  ): { ok: true; schedule: ScheduledTask } | { ok: false; message: string };
  updateScheduledTask(
    id: string,
    patch: UpdateScheduledTaskPatch,
    actorBotId: string,
  ): { ok: true; schedule: ScheduledTask } | { ok: false; message: string };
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

  // ----------------------------------------------------------------- models & bots
  listModels(): ModelInfo[];
  defaultModelRef(): ModelRef | undefined;
  refreshBotThreads(botId: string): Promise<void>;
}

/** Everything a thread needs at creation time. */
export interface ThreadInit {
  botId: string;
  kind: ThreadKind;
  title: string;
  taskId?: string;
  depth?: number;
}
