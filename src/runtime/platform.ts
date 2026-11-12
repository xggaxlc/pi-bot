import os from 'node:os';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context, JsonValue } from '@earendil-works/chord';
import { Harness, createRegistry, InboxDoc, LiveDoc } from '@earendil-works/pi-durable';
import type { Conversation, ConversationId, Cursor, EntryId, EntryRecord, EnvTarget, Extension, SubmissionDraft, SubmissionId, TaskId, Tx } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { PATHS, ensureDir } from '../config.js';
import type { IncomingFile } from '../attachments.js';
import type { OutboundCode, OutboundSourceBytes } from '../outbound-files.js';
import type { UploadsGcResult, UploadsUsage } from '../uploads-gc.js';
import { BotDb } from '../db.js';
import type { ApprovalRequest } from '../db.js';
import { bootWorkItems } from './work-items-boot.js';
import { backupDatabases } from '../cli/upgrade-guard.js';
import {
  LIVE_HARNESS_STATES,
  WORK_ITEM_TRASH_RETENTION_DAYS,
  moveWorkItemsToTrash,
  pruneWorkItemTrash,
  selectWorkItemTrashCandidates,
} from './retention-trash.js';
import type { WorkItemRetentionResult } from './retention-trash.js';
import { DomainStore } from '../domain/store.js';
import {
  collapseWhitespace,
  findSkill,
  readSkill as readSkillBody,
  readSkillHelper,
  skillFileListing,
  skillRootPaths,
} from '../domain/skills.js';
import type { Skill, SkillCatalog, SkillFileListing, SkillFileReadResult, SkillReadResult } from '../domain/skills.js';
import { skillIndexCache } from '../domain/skills-cache.js';
import { savePrivateSkill } from '../domain/skill-save.js';
import type { SkillSaveInput, SkillSaveResult } from '../domain/skill-save.js';
import { loadCompactionSettings, reserveFromTrigger, saveCompactionSettings } from '../domain/compaction.js';
import type { CompactionPolicy } from '../domain/compaction.js';
import { getSpec, triggerTokensForModel, writeBotOverrides, writeGlobalSettings, writeModelCompaction } from '../domain/settings.js';
import { savePluginsFile, resolvePluginIds } from '../domain/plugins.js';
import type { PluginsFile } from '../domain/plugins.js';
import { saveSecurityPolicy } from '../domain/security.js';
import type { SecurityPolicy } from '../domain/security.js';
import { getEnvironment, type EnvironmentHostKeyRecord } from '../domain/environments.js';
import type { BotConfig, BoardTask, GlobalChange, ScheduledTask, ScheduledTaskRun, SubagentRun, TaskStatus } from '../domain/types.js';
import type {
  WorkDecision,
  WorkDecisionAnswer,
  WorkDecisionClosedReason,
  WorkDecisionOption,
  WorkProgressKind,
} from '../domain/types.js';
import { describeSchedule } from '../domain/cron.js';
import { executionConversationId, WORK_PROGRESS_KINDS } from '../domain/types.js';
import { PLUGIN_META, buildExtensions } from '../plugins/index.js';
import { closeAllMcpClients, initMcp } from '../plugins/mcp.js';
import { MemoryService } from '../memory/service.js';
import { MemoryStore } from '../memory/store.js';
import { resolveMemoryConfig } from '../memory/config.js';
import { createDmDistillTask, createMemoryDistillTask, dmDistillStateKey } from '../memory/distill.js';
import { MemoryDb } from '../memory/db.js';
import { appendJournalLine } from '../memory/journal.js';
import type { MemoryScope } from '../memory/store.js';
import { createLogger } from '../log.js';
import { createApprovals } from './approvals.js';
import type { ApprovalInput, Decision, EvaluationInput } from './approvals.js';
import { createMigrations } from './migrations.js';
import { AppThread } from './docs.js';
import { threadIndexBotId, threadIndexRows } from './thread-index.js';
import { botConversationIds, markWorkItemsPurged, purgeRuntimeConversations } from './delete-cascade.js';
import type { BotPurgeResult } from './delete-cascade.js';
import type { TrashEntry } from '../domain/trash.js';
import type { ThreadDoc } from './docs.js';
import { buildConversationEnv, resolveConversationEnvId } from './conversation-env.js';
import { EventBus } from './events.js';
import type { ActivityReason, DmActivity } from './events.js';
import { SchedulerService, shouldDeliverRunResult, type CreateScheduledTaskInput, type ScheduledRunDelivery, type UpdateScheduledTaskPatch } from './scheduler.js';
import { EnvironmentsPool } from './environments-pool.js';
import { ConversationService } from './conversation-service.js';
import type { QueuedInput } from './conversation-service.js';
import { UploadsService } from './uploads-service.js';
import type { DeleteAttachmentResult, UploadsRetentionResult } from './uploads-service.js';
export type { DeleteAttachmentResult, UploadsRetentionResult } from './uploads-service.js';
import { CollabService, codePoints } from './collab-service.js';
import type { ReportToUserInput, ReportToUserResult } from './collab-service.js';
import { WorkService, stopAllMessage, toStopAllSubagent, toStopAllTask } from './work.js';
import type { StopAllFailure, StopAllLeft, StopAllPreview, StopAllResult } from './work.js';
import type { StaleRunningReport } from './stale-work.js';
import { createSubagentTask } from './subagent.js';
import { conversationIdOf, conversationKey, entryIdOf } from './ids.js';
import { ModelManager } from './models.js';
import type { PluginServices } from './services.js';
import { ThreadService } from './threads.js';
import { createUsagePost, type UsagePost } from './usage-post.js';
import { createAssignmentResumeTask, createAssignmentTask } from './assignment.js';
import { assignRequestId, reportExhaustedRequestId, scheduledReportRequestId } from './work-ids.js';
import { stampOpenColumns } from './work-status.js';
import { SCHED_NOTIFY_PREFIX, SCHED_REPORT_PREFIX } from './work-ids.js';
import {
  batchFlushCandidates,
  claimFirstDelivery,
  createDeliveryLedger,
  createReceiptRecordLookup,
  exhaustReceiptsByRequestId,
  flushRowsByReceiptId,
  markReceiptExhausted,
  readReceiptState,
  receiptForMerge,
  retryBaseOf,
  setNextReceiptCheck,
  stampDelivered,
  toReceiptRecord,
  waiveReceipts,
  type DeliveryLedger,
} from './delivery-ledger.js';
import { batchFlushAt, isMergeable } from './delivery-batch.js';
import {
  batchReceiptInput,
  createBatchFlusher,
  singleReceiptInput,
  type BatchFlushRow,
  type BatchFlusher,
  type BatchSubmitRequest,
  type BatchTextResult,
} from './delivery-batch-flush.js';
import { createReceiptSweep, nextReceiptCheckAt, type ReceiptSweep, type SweepOutcome } from './delivery-sweep.js';
import { setWorkItemProgress } from './work-items-mutate.js';
import { receiptCopyOf, createWorkDeliveryPorts, type WorkDeliveryShapes } from './work-delivery.js';
import { parentWorkOrderIsTerminal } from './parent-terminal.js';
import { defineWorkTask, type WorkDelivery, type WorkDeliveryPorts, type WorkTask } from './work-task.js';
import { acquireRuntimeLock, isStorageFailure, markSelfRestart, recentSelfRestart } from './runtime-lock.js';
import type { RuntimeLock } from './runtime-lock.js';

const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

/** 一轮提示词的翻页：一页 50 条、最多 20 页（R-18）。工具输出能把一条输入压得很深，但不必读完整份会话。 */
const PROMPT_PREVIEW_PAGE = 50;
const PROMPT_PREVIEW_SCAN_PAGES = 20;

/** Pid file for the single owner of `runtime.db` (see `runtime-lock.ts`). */
const RUNTIME_LOCK = path.join(PATHS.data, '.runtime.lock');
/** Timestamp of the last self-restart, so a permanently failing storage does not become a restart storm. */
const RESTART_GUARD = path.join(PATHS.data, '.runtime-restart');

import type { LiveStateView, PromptPreviewView, ThreadAttachment, ThreadEntry, ThreadListener } from './live-view.js';
import { contextTokensOfEntries, createLiveView, promptPreviewOf } from './live-view.js';


export type {
  CompactionFailureView,
  CompactionView,
  LiveStateView,
  PromptPreviewView,
  QueuedSubmission,
  ThreadAttachment,
  ThreadEntry,
  ThreadListener,
} from './live-view.js';

import { ThreadQuery, TOPIC_MAX_RECORDS, TRANSCRIPT_LIMIT, TRANSCRIPT_MAX_PAGES, TRANSCRIPT_PAGE } from './thread-query.js';
import type { HistoryPage, TopicsResult } from './thread-query.js';
export { HISTORY_PAGE_DEFAULT, HISTORY_PAGE_MAX, TOPIC_PAGE, TOPIC_MAX_RECORDS, TRANSCRIPT_LIMIT } from './thread-query.js';
export type { HistoryPage, Topic, TopicsResult } from './thread-query.js';
// `report_to_user` / 决定卡的契约（含校验器）随实现搬进 `collab-service.ts`（C1-i 第三刀），这里保持原来的导出面。
export { PROGRESS_WINDOW_MS } from './collab-service.js';
export type { ReportToUserCode, ReportToUserInput, ReportToUserResult } from './collab-service.js';


/** Board rows in these states are history: they must never set a dispatch depth (same four as assignment.ts). */


/**
 * Everything the app needs on top of the Harness: the domain model, the task board, approvals,
 * memory, and the event stream the UI subscribes to.
 */
export class Platform {
  readonly store: DomainStore;
  readonly db: BotDb;
  readonly memory: MemoryStore;
  readonly memoryDb: MemoryDb;
  readonly events = new EventBus();
  readonly models = new ModelManager();

  private harness!: Harness;
  private registry!: ReturnType<typeof createRegistry>;
  private extensions!: Map<string, Extension>;
  private threads!: ThreadService;
  private assignmentTask!: ReturnType<typeof createAssignmentTask>;
  /** The v1 continuation of a round-capped assignment (D146). */
  private assignmentResumeTask!: ReturnType<typeof createAssignmentResumeTask>;
  private subagentTask!: ReturnType<typeof createSubagentTask>;
  /**
   * `app.work` v1（C1-g G3 的定义，G4 追加进注册表）。本单**只注册、不创建**：四个 `createTask` 仍然用上面
   * 那四个旧定义（[方案 §1.6 的「G4 范围裁定」](../../docs/archive/refactor/c1g-h-i-plan.md)）。
   */
  private workTask!: WorkTask;
  /**
   * H4 的送达账本：`app.work` 的 `apply`（终态写 + `receipt` 键同一次写）与交付三件套的确认，
   * 以及回执巡检的库端口。`buildWorkTask()` 里建一次。
   */
  private workLedger!: DeliveryLedger;
  /** 回执巡检（H3 的 `createReceiptSweep`）：`start()` 起、`stop()` 停。 */
  private receiptSweep!: ReceiptSweep;
  /** H4b 的刷桶器：可合并的工单 / 分身回执按「来源会话 + 窗口」合成一条（D172）。 */
  private batchFlush!: BatchFlusher;
  /** G-7 用量采集（R-01 段 2）：按会话串行的「读 `pi.usage` 差量 → 写 `usage_daily`」，`usage-post.ts` 建一次。 */
  private readonly usagePost: UsagePost;
  private memoryDistillTask!: ReturnType<typeof createMemoryDistillTask>;
  private dmDistillTask!: ReturnType<typeof createDmDistillTask>;
  private storage!: Awaited<ReturnType<typeof openNodeSqliteStorage>>;
  /** Pid file guarding `runtime.db` against a second owner still draining a shutdown (see `runtime-lock.ts`). */
  private runtimeLock?: RuntimeLock;
  private readonly subscriptions = new Map<string, { listeners: Set<ThreadListener>; seen: Set<string>; stop: () => void }>();
  /**
   * The conversation view (entries, live state, recall index). Built in the constructor because it reads the
   * stores created there; the few points where `Platform` feeds or clears its caches stay explicit.
   */
  private readonly live: ReturnType<typeof createLiveView>;
  /** Read-only thread views: current-topic window, history paging, topics (`thread-query.ts`, D127). */
  private readonly threadQuery: ThreadQuery;
  /** Board + harness-task domain (D48, step 1): the logic lives in `work.ts`, `Platform` only delegates. */
  private readonly work: WorkService;
  /** Per-bot scheduled tasks & durable worker runner (`scheduler.ts`). */
  readonly scheduler: SchedulerService;
  readonly environmentsPool = new EnvironmentsPool(PATHS.data);
  private readonly migrations: ReturnType<typeof createMigrations>;
  private readonly approvals: ReturnType<typeof createApprovals>;
  private services!: PluginServices;
  /** `send_file` / 删附件 / 上传目录 GC：实现全在 `uploads-service.ts`（C1-i 第一刀），`Platform` 只转发。 */
  private readonly uploads: UploadsService;
  /** 会话侧的一切（归属 / 建会话 / 发消息 / 队列 / transcript / 订阅）：实现在 `conversation-service.ts`（C1-i 第二刀），`Platform` 只转发。 */
  private readonly conversations: ConversationService;
  /** 协作侧的一切（派单 / 插话 / 续跑 / 取消 / 分身 / 发消息 / 报进展 / 对账）：实现在 `collab-service.ts`（C1-i 第三刀），`Platform` 只转发。 */
  private readonly collab: CollabService;
  /** 记忆的写路径 / 检索 / 展开：实现在 `memory/service.ts`（M-g），`Platform` 只转发。 */
  private readonly memoryService: MemoryService;

  async scanEnvironmentHostKey(envId: string): Promise<{ lines: string[]; fingerprints: string[] }> {
    const env = getEnvironment(envId);
    if (!env) throw new Error(`运行环境不存在: ${envId}`);
    return await this.environmentsPool.scanHostKey(env);
  }

  async acceptEnvironmentHostKey(envId: string, lines: readonly string[]): Promise<EnvironmentHostKeyRecord | undefined> {
    const env = getEnvironment(envId);
    if (!env) throw new Error(`运行环境不存在: ${envId}`);
    await this.environmentsPool.acceptHostKey(env, lines);
    // 指纹与接受时间由池在写 known_hosts 后落地（D138），这里读回给路由展示。
    return getEnvironment(envId)?.hostKey;
  }

  async forgetEnvironmentHostKey(envId: string): Promise<void> {
    const env = getEnvironment(envId);
    if (!env) throw new Error(`运行环境不存在: ${envId}`);
    await this.environmentsPool.forgetHostKey(env);
  }

  async probeEnvironment(
    envId: string,
    options?: { autoAccept?: boolean },
  ): Promise<{
    platform: string;
    arch: string;
    home: string;
    warnings: string[];
    daemonInfo?: {
      version: string;
      pid: number;
      cwd: string;
    };
  }> {
    const env = getEnvironment(envId);
    if (!env) throw new Error(`运行环境不存在: ${envId}`);
    return await this.environmentsPool.probe(env, options);
  }

  closeEnvironmentConnection(envId: string): void {
    this.environmentsPool.closeConnection(envId);
  }

  constructor() {
    this.store = new DomainStore();
    // Injected here rather than called from the routes: the store is the one place every writer goes through
    // (routes, `Approvals.rememberAllow`, `deleteGroup`'s member rewrite), so nothing can silently skip it (D45).
    this.store.setChangeListener((what) => this.markGlobal(what));
    this.db = new BotDb();
    // G-7 用量采集（R-01 段 2）：`harness` 要等 `start()`，所以走取值函数；`bot.db` 在构造函数里就有了。
    this.usagePost = createUsagePost({ db: this.db, harness: () => this.harness });
    this.memoryDb = new MemoryDb();
    this.memory = new MemoryStore(this.memoryDb, null, (bot) => resolveMemoryConfig(bot).limits);
    this.migrations = createMigrations({ store: this.store });
    this.approvals = createApprovals({
      db: this.db,
      events: this.events,
      store: this.store,
      whoIs: (conversationId) => this.whoIs(conversationId),
    });
    this.live = createLiveView({
      store: this.store,
      models: this.models,
      memoryDb: this.memoryDb,
      threads: { botIdOf: (conversationId) => this.threads.botIdOf(conversationId) },
      decisionOf: (progressId) => this.decisionOf(progressId),
    });
    // `harness` only exists once `start()` has run, so the read models reach it through a getter.
    this.threadQuery = new ThreadQuery({ harness: () => this.harness, live: this.live });
    const self = this;
    this.work = new WorkService({
      db: this.db,
      store: this.store,
      events: this.events,
      // `threads`, the harness and the assignment task only exist once `start()` has run, so both are reached
      // through getters rather than captured here.
      get threads() {
        return self.threads;
      },
      harness: () => this.harness,
      assignmentTask: () => this.assignmentTask,
      assignmentResumeTask: () => this.assignmentResumeTask,
      subagentTask: () => this.subagentTask,
      workTask: () => this.workTask,
      whoIs: (conversationId) => this.whoIs(conversationId),
      ensureDmThread: (botId) => this.ensureDmThread(botId),
      refreshBeforeDispatch: (conversationId) => this.collab.refreshBeforeDispatch(conversationId),
      noteActivity: (botIds) => this.noteActivity(botIds, 'task'),
    });
    this.uploads = new UploadsService({
      db: this.db,
      store: this.store,
      harness: () => this.harness,
      // `threads` is only assigned by `start()`, so it is reached through a getter (same shape as `WorkService`).
      get threads() {
        return self.threads;
      },
      live: this.live,
      // `entryOf` is shared with `answerWorkDecision` (decision cards), so the single implementation stays on
      // `Platform` and is injected here.
      entryOf: (conversation, entryId) => this.entryOf(conversation, entryId),
    });
    this.conversations = new ConversationService({
      db: this.db,
      store: this.store,
      models: this.models,
      harness: () => this.harness,
      // `threads` is only assigned by `start()`, so it is reached through a getter (same shape as `WorkService`).
      get threads() {
        return self.threads;
      },
      live: this.live,
      threadQuery: this.threadQuery,
      // 订阅表仍归 `Platform`：`stop()` 按原顺序扫一遍把它关掉，`test/subscribe.test.ts` 也直接摸它，本服务只往里写
      // （同一个 Map 实例）。
      subscriptions: this.subscriptions,
      // 记忆蒸馏那半边：`resetThread` 只是它的一个调用方。
      enqueueDmDistill: (conversationId, reason) => this.enqueueDmDistill(conversationId, reason),
      // 审批留在 `Platform`（规格 §5）：`abort` 时要把等审批的提示拒掉。
      releaseApprovals: (conversationId) => this.releaseApprovals(conversationId),
      // 协作那半边（第三刀）：`abort` 前后要认出「只是排队中的派发」（D42 / D118）。
      queuedHandoffs: (conversationId) => this.collab.queuedHandoffs(conversationId),
      markInterruptedHandoffs: (pending) => this.collab.markInterruptedHandoffs(pending),
      onUnreadAppended: (conversationId) => this.noteEntryActivity(conversationId),
    });
    this.collab = new CollabService({
      db: this.db,
      store: this.store,
      // `work` 在构造函数里已经建好（上面）；`harness` / `threads` 要等 `start()`，走取值函数。
      work: this.work,
      harness: () => this.harness,
      get threads() {
        return self.threads;
      },
      // 会话侧的两个读法：规格 §5 禁止本服务 import `ConversationService`，所以以函数字段注入。
      whoIs: (conversationId) => this.conversations.whoIs(conversationId),
      listThreads: (botId) => this.conversations.listThreads(botId),
      // 审批留在 `Platform`（规格 §5）。
      releaseApprovals: (conversationId) => this.releaseApprovals(conversationId),
    });
    this.memoryService = new MemoryService({
      store: this.store,
      memory: this.memory,
      memoryDb: this.memoryDb,
      db: this.db,
      // `harness` / `threads` / 蒸馏任务定义都由 `start()` 装上，走取值函数（同 `WorkService`）。
      harness: () => this.harness,
      memoryDistillTask: () => this.memoryDistillTask,
      // 会话侧的两个读法（规格 §3：本文件不 import 会话服务）：`whoIs` 判归属，`listThreads` 扫 DM。
      whoIs: (conversationId) => this.conversations.whoIs(conversationId),
      listThreads: (botId) => this.conversations.listThreads(botId),
      thread: (conversationId) => self.threads.thread(conversationId),
      refreshMemory: (conversationId) => this.refreshMemory(conversationId),
      toThreadEntry: (record) => this.toThreadEntry(record),
    });
    this.scheduler = new SchedulerService({
      db: this.db,
      store: this.store,
      events: this.events,
      harness: () => this.harness,
      ensureDmThread: (botId) => this.ensureDmThread(botId),
      ensureHome: (botId) => this.ensureHome(botId),
      subscribe: (conversationId) => this.subscribe(conversationId),
      unsubscribe: (conversationId) => this.unsubscribe(conversationId),
      archiveThread: (conversationId, archived) => this.archiveThread(conversationId, archived),
      refreshBeforeDispatch: (conversationId) => this.collab.refreshBeforeDispatch(conversationId),
      liveFailure: async (conversationId) => (await this.liveState(conversationId)).failure,
      createTaskWorkerConversation: (input) => this.createTaskWorkerConversation(input),
      workTask: () => this.workTask,
      abortConversation: async (conversationId) => {
        const conv = await this.harness.conversation(conversationIdOf(conversationId), ctx);
        if (conv) {
          this.releaseApprovals(conversationId);
          await conv.abort(ctx, { background: true });
        }
      },
    });
  }

  // -------------------------------------------------------------- global events
  /**
   * Monotonic counter for `global` events (D45). It only exists so a client can tell two identical-looking
   * refreshes apart; nothing on the server compares revisions.
   */
  private globalRevision = 0;

  /**
   * Tell every connected window that something **app-wide** changed. The payload is deliberately coarse: the
   * client just refetches `/api/bootstrap`, so a fine-grained diff would only add a schema to maintain.
   *
   * Per-conversation facts do not come through here — see the note in `events.ts`.
   */
  markGlobal(what: GlobalChange): void {
    this.globalRevision += 1;
    this.events.publish({ type: 'global', data: { what, revision: this.globalRevision } });
  }

  // ------------------------------------------------------------------ activity
  /**
   * R-07（D198）：侧栏未读从「前端每 60 秒拉一次 `/api/unread`」改成「后端在写路径上推 `activity`」。
   *
   * 事件体是**受影响 Bot 的未读行**（与 `/api/unread` 的行同形）+ 行数 + 为什么发。已读水线只在浏览器里，
   * 服务端没有它，所以不可能推出「真正未读几条」——推的是「按它自己重算」的那一份行，与轮询等价。
   *
   * 三条口径：
   * 1. **只推 dm。** 工作会话 / 定时 worker 没有侧栏行（D53），它们的 entry 变化推了也是假的。
   * 2. **不查全表。** 一行就是一行（`ConversationService.dmActivity`），不为一条事件快照整份索引。
   * 3. **失败只 warn。** 这是提示通道，不是账本：事件丢了，下一次写路径或（段 1 还在的）轮询会补上。
   */
  private noteEntryActivity(conversationId: string): void {
    void (async () => {
      try {
        const thread = await this.threads.thread(conversationId);
        if (!thread || thread.kind !== 'dm' || thread.archived) return;
        const row = await this.conversations.dmActivity(thread.conversationId, thread.botId);
        this.publishActivity([row], 'entry');
      } catch (error) {
        log.warn(`publishing the activity of ${conversationId} failed`, error);
      }
    })();
  }

  /**
   * 工单状态变了（`queued→running` / 终态）：侧栏那一行可能要变，推一条 `activity`。
   *
   * 同步入口（`WorkService` 的状态写手不能 await），所以这里是 fire-and-forget；`botIds` 去重、去掉没 dm 的。
   */
  private noteActivity(botIds: string[], reason: ActivityReason): void {
    void (async () => {
      try {
        const rows = await Promise.all(
          [...new Set(botIds.filter(Boolean))].map(async (botId) => {
            const thread = await this.threads.dmThread(botId);
            if (!thread) return undefined;
            return await this.conversations.dmActivity(thread.conversationId, thread.botId);
          }),
        );
        const bots = rows.filter((row): row is DmActivity => row !== undefined);
        if (bots.length > 0) this.publishActivity(bots, reason);
      } catch (error) {
        log.warn(`publishing the activity of ${botIds.join(', ')} failed`, error);
      }
    })();
  }

  /** 一次工单状态变化：受影响的两行 = 执行方（那一行在跑）+ 派单方（它等回执 / 等你处理）。 */
  private noteWorkActivity(workId: string): void {
    const task = this.db.getTask(workId);
    if (task) this.noteActivity([task.toBotId, task.fromBotId], 'task');
  }

  private publishActivity(bots: DmActivity[], reason: ActivityReason): void {
    this.events.publish({ type: 'activity', data: { bots, total: bots.length, reason } });
  }

  /**
   * Global settings live in yaml files written by free functions, so — unlike bots and groups — the store
   * cannot announce them. These wrappers are the write path the API uses, which keeps the notification at the
   * boundary instead of sprinkling `markGlobal` over the routes (D45).
   */
  saveGlobalSettings(values: Record<string, unknown>): void {
    writeGlobalSettings(values);
    this.markGlobal('settings');
  }

  saveCompactionSettings(policy: CompactionPolicy): CompactionPolicy {
    const saved = saveCompactionSettings(policy);
    this.markGlobal('settings');
    return saved;
  }

  saveModelCompaction(patch: Record<string, number | null>): Record<string, number> {
    const saved = writeModelCompaction(patch);
    this.markGlobal('settings');
    return saved;
  }

  savePlugins(file: PluginsFile): PluginsFile {
    savePluginsFile(file);
    this.markGlobal('settings');
    return file;
  }

  saveSecurity(policy: SecurityPolicy): void {
    saveSecurityPolicy(policy);
    this.markGlobal('settings');
  }

  async saveUserProfile(text: string): Promise<void> {
    // 实现搬进 `memory/service.ts`（M-g）：写 profile，再对每个 Bot 的 DM 重冻一次。
    return await this.memoryService.saveUserProfile(text);
  }

  saveBotOverrides(botId: string, patch: Record<string, unknown>): Record<string, unknown> {
    const saved = writeBotOverrides(botId, patch);
    // Overrides ride on the bot, so other windows see them as a bot change.
    this.markGlobal('bots');
    return saved;
  }

  /**
   * `app.work`（C1-g G3 的定义）的依赖表。
   *
   * **G4b-wire 起五个 `createTask` 都指向它**：工单首轮 / 工单续跑 / 分身 / 定时运行（三处 `work.ts` +
   * `scheduler.ts`）。方案：[c1g-g4b-plan.md](../../docs/archive/refactor/c1g-g4b-plan.md) §1.5 的三张对照表、§2 的
   * settle 口。四个旧定义仍在注册表里，只服务在途旧任务（删定义不在 0.5.0）。
   *
   * 这张表里**没有一行是新逻辑**，全部是现有方法的转调：
   *
   * - `apply` / `stampOpenColumns`：G1 的 CAS 写口与 `open` 的四列落列（都不写事件）。
   * - `createWorker` / `ensureDm` / `abortWorker` / `transcript` / `liveFailure` / `runStartedAt` / `session` /
   *   `maxTurnsOf` / `driver`：`Platform` 与 `WorkService` 已有能力的直连。
   * - `delivery.*`：`work-delivery.ts` 的薄适配器（工单 / 分身沿用旧回执形状）+ 定时运行的 settle / 现有通知。
   *   三条口外面包了一层 H4 的送达账本（`createDeliveryLedger`）：形状不变，交付之后按 H1 确认一次。
   */
  private buildWorkTask(): WorkTask {
    const shape = createWorkDeliveryPorts({
      db: this.db,
      harness: () => this.harness,
      scheduleTaskMemoryDistill: (taskId) => this.scheduleTaskMemoryDistill(taskId),
      appendJournal: (input) => this.appendJournal(input),
      setProgress: (workId, progress, now) => this.noteWorkProgress(workId, progress, now),
      routine: (work) => this.deliverRoutineWork(work),
    });
    const ledger = (this.workLedger = createDeliveryLedger({
      db: this.db.db,
      now: () => Date.now(),
      shape,
      // 工单 / 分身的可合并终态与 `routine_run` 的 D122 规则在这里合流（H4b）：前者写 `required` 等刷桶器，
      // 后者仍由终态那一刻发（定时卡片 / 叫醒，一个字不改）。
      receiptOf: (change, kind) => receiptForMerge(change, kind, shouldDeliverRunResult),
      ticketOf: (delivery) => this.receiptTicketOf(delivery),
      record: ({ conversationId, requestId }) => this.submissionRecordOf(conversationId, requestId),
      recordById: createReceiptRecordLookup({
        conversationFor: (requestId) => this.receiptConversationOf(requestId),
        submission: (conversationId, requestId) => this.submissionRecordOf(conversationId, requestId),
      }),
      resubmit: ({ workId, requestId }) => this.resubmitReceipt(workId, requestId),
      exhaust: ({ workId, requestId }) => this.exhaustReceipt(workId, requestId),
    }));
    // 交付三件套：形状不变（`work-delivery.ts`），外面包一层账本的确认（`delivery-ledger.ts`）。
    //
    // H4b：可合并的工单 / 分身走 `hold`——父会话那条 input 改由刷桶器交（D172 §2.2），DM 卡 / `progress` /
    // 蒸馏 / journal 仍当场做；其余（`turn_limit` / 取消 / 定时）走今天的 `ledger.ports.terminal`。
    const delivery: WorkDeliveryPorts = {
      terminal: (work) => this.deliverTerminalWork(work, ledger, shape),
      // G-7：取消也是这一轮的终态（`afterRun` 在 abort 时不跑），花费照记；游标保证不重复。
      cancel: async (work) => {
        await this.usagePost(work.workerConversationId);
        await ledger.ports.cancel(work);
      },
      routine: (work) => ledger.ports.routine(work),
    };
    this.receiptSweep = createReceiptSweep({
      ...ledger.sweep,
      now: () => Date.now(),
      setTimer: (callback, delayMs) => {
        const timer = setTimeout(() => void callback(), delayMs);
        // “定时器不会被这一个人拖住服务退出”：与 `scheduler` 的 timer 同一条（进程退出时由 `stop()` 清）。
        timer.unref?.();
        return timer;
      },
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      log: (message, error) => log.warn(message, error),
    });
    this.batchFlush = createBatchFlusher({
      now: () => Date.now(),
      candidates: async () => batchFlushCandidates(this.db.db),
      textOf: (row) => this.batchReceiptTextOf(row),
      claim: ({ workIds, requestId }) => claimFirstDelivery(this.db.db, { workIds, requestId }),
      submit: (request) => this.submitWorkReceipt(request),
      record: (requestId) => this.receiptRecordOf(requestId),
      stamp: (workIds, at) => {
        for (const workId of workIds) stampDelivered(this.db.db, workId, at);
      },
      nextCheck: (rows, now) => {
        for (const row of rows) {
          setNextReceiptCheck(this.db.db, row.workId, nextReceiptCheckAt({ completedAt: row.completedAt, now }));
        }
      },
      waive: (workIds) => {
        waiveReceipts(this.db.db, workIds);
      },
      setTimer: (callback, delayMs) => {
        const timer = setTimeout(() => void callback(), delayMs);
        timer.unref?.();
        return timer;
      },
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      log: (message, error) => log.warn(message, error),
      info: (message) => log.info(message),
    });
    return defineWorkTask({
      apply: (change) => {
        const outcome = ledger.apply(change);
        // R-07（D198）：CAS 真的命中了才算一次状态变化（`queued→running` / 终态 / 续跑的 `failed→running`）。
        // D187 那条 `boardStarted` 只负责把行推给窗口，这条管的是「侧栏那一行可能要变」。
        if (outcome.applied) this.noteWorkActivity(change.workId);
        return outcome;
      },
      stampOpenColumns: (columns) => stampOpenColumns(this.db.db, columns),
      createWorker: async ({ botId, workId, title, runtimeTaskId }) => {
        // 工单的 depth 从行上读（`assignment.ts` 的 `boardTask?.depth ?? 1`）；定时运行 / 分身的行不在
        // `getTask` 的 kind 里，拿不到就是 1（与 `subagent.ts` 的 `depth: 1`、`sched:` 的 `depth: 1` 同值）。
        // 定时运行沿用旧形状：`taskId` 是 `sched:<scheduleId>`（`app.work` 的 routine `open` 已把标题渲染成
        // `[定时] …`）——提示词按 `taskId` 前缀选 `thread/routine`（`threads.ts` 的 `startsWith('sched:')`），
        // 写成 runId 会渲染成工单口吻。
        const run = this.db.getScheduledTaskRun(workId);
        // S-e（D181）：**只有显式 `context = 'continue'`** 才把上一轮的 routine 会话接下去。
        // `fresh` 走下面原样不动的那一行（新会话），所以两条路只有一个分叉、在同一个地方。
        const schedule = run ? this.db.getScheduledTask(run.scheduleId) : undefined;
        if (schedule && schedule.context === 'continue') {
          const reused = await this.reuseRoutineConversation(schedule.id);
          if (reused !== undefined) return { conversationId: reused };
        }
        const created = await this.createTaskWorkerConversation({
          botId,
          boardTaskId: run ? `sched:${run.scheduleId}` : workId,
          title,
          depth: this.db.getTask(workId)?.depth ?? 1,
          runtimeTaskId,
        });
        return { conversationId: created.conversationId };
      },
      ensureDm: async (botId) => {
        const dm = await this.ensureDmThread(botId);
        return { conversationId: String(dm.id) };
      },
      abortWorker: async (conversationId, abortCtx) => {
        const conversation = await this.harness.conversation(conversationIdOf(conversationId), abortCtx);
        if (!conversation) return;
        this.releaseApprovals(conversationId);
        // 不跨 `background`：工单 / 分身的会话是这一轮任务自己的（§1.3）。
        await conversation.abort(abortCtx);
      },
      transcript: async (conversationId, query, entryCtx) => {
        const conversation = await this.harness.conversation(conversationIdOf(conversationId), entryCtx);
        if (!conversation) return [];
        if (query.entryId !== undefined) {
          // 精确那一条：与 `defineRunTask` 的 `readExact` 同一个读法（`scheduler.ts` 的 `extractRunStats` 闭包）。
          const page = await conversation.entries(
            { minEntryId: query.entryId, maxEntryId: query.entryId },
            1,
            undefined,
            entryCtx,
          );
          return page.items;
        }
        const page = await conversation.entries({ order: 'ascending' }, query.limit ?? 200, undefined, entryCtx);
        return page.items;
      },
      liveFailure: async (conversationId) => (await this.liveState(conversationId)).failure,
      runStartedAt: (runId) => this.db.getScheduledTaskRun(runId)?.startedAt,
      session: this.services,
      maxTurnsOf: async (conversationId) => (await this.liveState(conversationId)).maxTurns,
      boardStarted: (workId) => {
        // D187：`queued→running` 不写事件（账本 §2.2），所以由这里把它推给已连接的窗口——否则工单卡片的徽标
        // 一直停在派发那一刻的「排队中」，直到整页刷新（`/api/tasks` 早就已经是 running 了，只是没人问它）。
        const board = this.db.getTask(workId);
        if (board) this.events.publish({ type: 'task', data: board });
      },
      driver: (conversationId, workId, registered) => {
        // `message_task` 靠它把插话递进工单会话（分身不注册 driver，相位不会调到这里）。
        if (registered) this.work.markTaskDriver(conversationId, workId);
        else this.work.clearTaskDriver(conversationId, workId);
      },
      delivery,
    });
  }

  /**
   * 一条回执落在哪个会话、用哪个 id（H4）。只认 `routine_run`：工单 / 分身的行不带 `receipt` 键，从来走不到这里。
   *
   * 回执 id 是卡片那个（`sched-report:<runId>`）：它比叫醒先交，也是 `delivered_at` 记账的那一条。
   */
  private async receiptTicketOf(
    delivery: WorkDelivery,
  ): Promise<{ requestId: string; conversationId: string } | undefined> {
    if (delivery.kind !== 'routine_run' || delivery.runId === undefined) return undefined;
    const bot = this.store.getBot(delivery.botId);
    if (!bot) return undefined;
    const dm = await this.ensureDmThread(bot.id);
    return { requestId: scheduledReportRequestId(delivery.runId), conversationId: String(dm.id) };
  }

  /**
   * 回执 id → 它落在哪个会话（巡检的 `record` 端口只拿得到 id）。
   *
   * 两种 id：定时卡片的 `sched-report:<runId>`（今天的那一条），与 H4b 的工单 / 分身回执（`report:` /
   * `subagent-report:` / `report-batch:`，可能带一次 `:re`）。后者的会话就是行上的**来源会话列**（工单的
   * `fromConversationId`、分身的 `parentConversationId`）。
   */
  private async receiptConversationOf(requestId: string): Promise<string | undefined> {
    const base = retryBaseOf(requestId);
    if (base.startsWith(SCHED_REPORT_PREFIX)) {
      const run = this.db.getScheduledTaskRun(base.slice(SCHED_REPORT_PREFIX.length));
      const bot = run ? this.store.getBot(run.botId) : undefined;
      if (!bot) return undefined;
      return String((await this.ensureDmThread(bot.id)).id);
    }
    const rows = flushRowsByReceiptId(this.db.db, base);
    return rows.find((row) => row.originConversationId !== undefined)?.originConversationId;
  }

  /** 一条工单 / 分身回执的正文（标题句 + 正文，不含页脚）：刷桶器的 `textOf` 与重交共用。 */
  private receiptCopyOfRow(row: BatchFlushRow): string {
    return receiptCopyOf({
      kind: row.kind,
      workId: row.workId,
      status: row.status as WorkDelivery['status'],
      title: row.title,
      result: row.result,
      error: row.error,
      // 行上只留了一个错误列（`tasks.error` 的那一份）：`provider_error` 的原文也从它拿。
      errorText: row.error,
      ...(row.failureReason === undefined ? {} : { failureReason: row.failureReason }),
      ...(row.turns === undefined ? {} : { turns: row.turns }),
    });
  }

  /**
   * 刷桶器的 `textOf`：能交给来源会话吗。
   *
   * 两个 `waive` 理由（不等于「这次失败」——那是永久放弃）：来源会话拿不到（`no-origin`），或分身的父工单
   * 已经终态（`parent-terminal`，今天 `deliverSubagent` 也是整段丢掉）。
   */
  private async batchReceiptTextOf(row: BatchFlushRow): Promise<BatchTextResult> {
    const origin = row.originConversationId;
    if (origin === undefined || origin === '') return { action: 'waive', reason: 'no-origin' };
    const parent = await this.harness.conversation(conversationIdOf(origin), ctx);
    if (!parent) return { action: 'waive', reason: 'no-origin' };
    if (row.kind === 'subagent' && parentWorkOrderIsTerminal(this.services, origin)) {
      return { action: 'waive', reason: 'parent-terminal' };
    }
    return { action: 'text', text: this.receiptCopyOfRow(row) };
  }

  /**
   * 一次回执交付（刷桶器与巡检重交共用）：长度 1 用原 id + 原形状，≥2 用 `report-batch:` 一个 input。
   *
   * 幂等不在这一层：id 是确定的（批的 `openedAt` 来自 `completed_at`），底座对同一个 id 交回第一条（D42）。
   */
  private async submitWorkReceipt(request: BatchSubmitRequest): Promise<void> {
    const conversation = await this.harness.conversation(conversationIdOf(request.originConversationId), ctx);
    if (!conversation) throw new Error(`回执交付：来源会话 ${request.originConversationId} 不在，发不了 ${request.requestId}`);
    const input =
      request.rows.length >= 2
        ? batchReceiptInput({
            rows: request.rows,
            texts: request.texts,
            requestId: request.requestId,
            flushAt: request.flushAt,
          })
        : singleReceiptInput({
            row: request.rows[0]!,
            text: request.texts[0] ?? '',
            requestId: request.requestId,
            now: request.now,
          });
    await conversation.submit(input as unknown as SubmissionDraft, ctx);
  }

  /**
   * 现在就把到点的合并桶刷掉（测试与「停机前把窗口结掉」用）。
   *
   * `now` 只给测试：e2e 用例不能真等一个 60 秒窗口；`start()` 之后正常路径由 timer 自己刷，不需要调这里。
   */
  async flushReceiptBatches(options?: { readonly now?: number }): Promise<void> {
    await this.batchFlush.scanOnce(options);
  }

  /**
   * 现在就把回执巡检跑一次（与 `flushReceiptBatches` 对称：测试与「启动后立刻对账」用）。
   *
   * 收口逻辑挂在巡检的 `resubmit` / `exhaust` 两条口上，所以没有这个钩子就只能干等 30 秒首扫。
   * 重叠的那一次就地返回（`skipped`），与 timer 那一次是同一条路径。
   */
  async sweepReceiptsOnce(): Promise<SweepOutcome> {
    return this.receiptSweep.scanOnce();
  }

  /** 底座里一条回执记录（刷桶器提交之后的确认用它）。 */
  private async receiptRecordOf(requestId: string): Promise<ReturnType<typeof toReceiptRecord>> {
    const conversationId = await this.receiptConversationOf(requestId);
    if (conversationId === undefined || conversationId === '') return undefined;
    return this.submissionRecordOf(conversationId, requestId);
  }

  /**
   * `app.work` 的终态交付（H4b 的分叉口）。
   *
   * 可合并的工单 / 分身：只做旧形状里**父会话 input 以外**的那几步（`shape.hold`），那条 input 等刷桶器。其余
   * （`turn_limit` / 取消 / 模型错误 / 定时）走今天的 `ledger.ports.terminal`（形状与确认一个字不改）。
   */
  private async deliverTerminalWork(
    delivery: WorkDelivery,
    ledger: DeliveryLedger,
    shape: WorkDeliveryShapes,
  ): Promise<void> {
    // G-7 的工单 / 分身挂点：`afterRun` 只覆盖「正常答完」的一轮，失败 / 撞轮次上限 / 模型报错的那一轮靠这里补记
    // （否则会话不再跑，那段花费就永远不入账）。重放安全：游标是幂等键。
    await this.usagePost(delivery.workerConversationId);
    if (delivery.kind !== 'routine_run' && this.holdsReceipt(delivery)) {
      const row = this.db.db.prepare('SELECT completed_at FROM work_items WHERE id = ?').get(delivery.workId) as
        | { completed_at?: unknown }
        | undefined;
      const completed = row?.completed_at;
      log.info(
        `hold work=${delivery.workId} origin=${delivery.originConversationId ?? delivery.parentConversationId ?? ''} ` +
          `completedAt=${typeof completed === 'number' ? completed : 'unknown'}`,
      );
      await shape.hold(delivery);
      return;
    }
    await ledger.ports.terminal(delivery);
  }

  /**
   * 这条终态回执进不进桶：行上有 `receipt` 键（H4b 起工单 / 分身的可合并终态也有），且这一条可合并。
   *
   * 判据**不看** `receipt_id` 有没有写：`report` 相位失败会再进一次交付（`work-task.ts`），重入时必须仍走 hold，
   * 否则刷桶器交出批之后这里会再补一条单条 `report:`（方案 §2.2 / §4 的「禁止的双交」）。
   */
  private holdsReceipt(delivery: WorkDelivery): boolean {
    const state = readReceiptState(this.db.db, delivery.workId);
    if (state?.receipt === undefined) return false;
    return isMergeable({
      kind: delivery.kind,
      status: delivery.status,
      ...(delivery.failureReason === undefined ? {} : { failureReason: delivery.failureReason }),
    });
  }

  /** 底座的提交记录（不存在的 id → `undefined`，不抛）。 */
  private async submissionRecordOf(
    conversationId: string,
    requestId: string,
  ): Promise<ReturnType<typeof toReceiptRecord>> {
    const record = await this.harness.commit(
      async (tx) => await tx.submissionByRequest(conversationIdOf(conversationId), requestId),
      ctx,
    );
    return toReceiptRecord(record);
  }

  /**
   * 回执巡检的重交：定时卡片走今天的函数，工单 / 分身按 `receipt_id` 把**同一个** id 再交一次。
   *
   * 这个分支是本单最容易写错的一处：把一个 `report:` / `report-batch:` 的 id 送进 `resubmitRoutineReceipt`，
   * 日志会是每 60 秒一条「运行行 … 不在」，而父会话的批既不盖章也不补投（方案 §7）。
   */
  private async resubmitReceipt(workId: string, requestId: string): Promise<void> {
    const base = retryBaseOf(requestId);
    if (base.startsWith(SCHED_REPORT_PREFIX) || base.startsWith(SCHED_NOTIFY_PREFIX)) {
      await this.resubmitRoutineReceipt(workId);
      return;
    }
    const rows = flushRowsByReceiptId(this.db.db, base);
    if (rows.length === 0) {
      // 行都不在：这条 id 根本不属于工单 / 分身（部署不一致）。照旧抛，那不是「收不了口」而是要看人。
      throw new Error(`回执巡检：${requestId} 找不到对应的工单 / 分身行，重交不了`);
    }
    const origin = rows.find((row) => row.originConversationId !== undefined)?.originConversationId;
    const parent = origin === undefined ? undefined : await this.harness.conversation(conversationIdOf(origin), ctx);
    if (parent === undefined) {
      // 来源会话不在了（两种面：迁移遗留的空列，或批交出去之后来源会话被删）——这条回执**不可能**再送达。
      // 就地收口成 `exhausted` + 一条 display-only 的「没送到」，**不抛**：抛出去只会让巡检每分钟记一条同样的错，
      // 行还停在 `required`（既到不了 15 分钟那一档，也不留任何用户可见的痕迹，H4b 收尾）。
      await this.exhaustReceipt(workId, requestId, '送不出去（来源会话不在了）');
      return;
    }
    // 形状按**整批**重算（不是按被捞起来的这一行）：底座里只有一条记录，交的形状必须和原来那个一样。
    await this.submitWorkReceipt({
      requestId,
      originConversationId: origin,
      rows,
      texts: rows.map((row) => this.receiptCopyOfRow(row)),
      flushAt: batchFlushAt(
        rows.map((row) => ({
          workId: row.workId,
          kind: row.kind,
          status: row.status,
          ...(row.failureReason === undefined ? {} : { failureReason: row.failureReason }),
          completedAt: row.completedAt,
        })),
      ),
      now: Date.now(),
    });
  }

  /**
   * 巡检的重交（H4）：拿运行行把 **同一条** 卡片 / 叫醒再交一次。
   *
   * 幂等不在这一层：`writeReportCard` / `submitWake` 的 requestId 是确定的（`sched-report:` / `sched-notify:`），
   * 底座对同一个 id 交回第一条（D42），所以重跑 `deliverRunResult` 不会多一张卡片、多一次叫醒。
   */
  private async resubmitRoutineReceipt(workId: string): Promise<void> {
    const run = this.db.getScheduledTaskRun(workId);
    if (!run) throw new Error(`回执巡检：运行行 ${workId} 不在，重交不了`);
    const schedule = this.db.getScheduledTask(run.scheduleId);
    await this.scheduler.deliverRunResult({
      scheduleId: run.scheduleId,
      runId: run.id,
      botId: run.botId,
      // 运行行上没有标题（`scheduled_tasks` 才是标题的家）；计划行已删也不影响正文。
      title: schedule?.title ?? run.scheduleId,
      scheduleSummary: schedule ? describeSchedule(schedule) : '',
      trigger: run.trigger,
      workerConversationId: run.workerConversationId ?? '',
      status: run.status,
      result: run.result,
      error: run.error,
    });
  }

  /**
   * 放弃一条回执（§2.3 的 `exhausted`）：写 `receipt=exhausted`，再投一条 display-only 的「没送到」note。
   *
   * 只写一次：note 用 H1 的 `report-exhausted:<workId>`，重放撞同一个 id 不会多一条；此后巡检不再捞它。
   *
   * H4b：工单 / 分身的批共用**一个** `receipt_id`，所以同 id 的行一起放弃、note 只写**一条**（按行各写一条会把
   * 一轮模型叫醒拆回去，方案 §3.2）。批的 note id 用 `report-exhausted:` 加批 id（先剥 `:re`，避免 `:re:re`）。
   *
   * 两条以上的入口共用它：巡检到 15 分钟（`why` 缺省）与**来源会话拿不到**（`resubmitReceipt` 当场收口，
   * `why` 写清原因）。后者父会话不在，note 改投主人 dm（见下面 `parent ?? receiptOwnerDm`）。
   */
  private async exhaustReceipt(workId: string, requestId: string, why = '15 分钟内没有落地'): Promise<void> {
    const base = retryBaseOf(requestId);
    if (base.startsWith(SCHED_REPORT_PREFIX) || base.startsWith(SCHED_NOTIFY_PREFIX)) {
      await this.exhaustRoutineReceipt(workId, requestId);
      return;
    }
    const rows = flushRowsByReceiptId(this.db.db, base);
    const workIds = exhaustReceiptsByRequestId(this.db.db, base);
    log.warn(`工单 / 分身的回执（${requestId}）${why}，已标 exhausted（${workIds.length} 行）`);
    const origin = rows.find((row) => row.originConversationId !== undefined)?.originConversationId;
    const parent = origin === undefined ? undefined : await this.harness.conversation(conversationIdOf(origin), ctx);
    // 父会话拿不到（空列，或那个会话已经不在了）：note 改投这条回执主人的 dm。方案 §2.3 的「不投 owner DM」说的是
    // 父会话还收得到的时候；父会话不在时主人 dm 是「有一条回执没送到」还看得见的唯一地方（`exhaustRoutineReceipt`
    // 的定时 note 也是投 dm）。不这样兜底，这条收口就只剩日志。
    const stray = parent === undefined;
    const conversation = parent ?? (await this.receiptOwnerDm(rows[0]?.ownerBotId));
    if (!conversation) return;
    const batch = rows.length >= 2;
    const text = batch
      ? `本窗口 ${rows.length} 项回执没能送到（${rows.map((row) => `#${row.workId}`).join('、')}）${
          stray ? '：来源会话已不在' : ''
        }`
      : `任务 #${workId} 的回执没能送到${stray ? '：来源会话已不在' : ''}`;
    await conversation.submit(
      {
        type: 'write',
        requestId: batch ? reportExhaustedRequestId(base) : reportExhaustedRequestId(workId),
        entry: { kind: 'app.note', data: { text, level: 'warn', at: Date.now() } },
      },
      ctx,
    );
  }

  /**
   * 一条回执的主人 dm：父会话拿不到时「没送到」note 的兜底落点。
   *
   * 不加表、不加列：note 仍是一条 `app.note`（display-only），落在一个本来就存在的会话里。`subscribe` 与
   * `exhaustRoutineReceipt` 同一条——dm 可能是这一下才建出来的，不订阅就看不到之后的变化。
   */
  private async receiptOwnerDm(ownerBotId: string | undefined): Promise<Conversation | undefined> {
    const bot = ownerBotId === undefined ? undefined : this.store.getBot(ownerBotId);
    if (!bot) return undefined;
    const dm = await this.ensureDmThread(bot.id);
    this.subscribe(String(dm.id));
    return dm;
  }

  /** 定时运行的那一条（H4 的旧实现，一行不改；只换了个名字）。 */
  private async exhaustRoutineReceipt(workId: string, requestId: string): Promise<void> {
    markReceiptExhausted(this.db.db, workId);
    log.warn(`定时运行 ${workId} 的回执（${requestId}）15 分钟内没有落地，已标 exhausted`);
    const run = this.db.getScheduledTaskRun(workId);
    const bot = run ? this.store.getBot(run.botId) : undefined;
    if (!bot) return;
    const dm = await this.ensureDmThread(bot.id);
    this.subscribe(String(dm.id));
    await dm.submit(
      {
        type: 'write',
        requestId: reportExhaustedRequestId(workId),
        entry: {
          kind: 'app.note',
          data: {
            text: `定时任务「${this.db.getScheduledTask(run.scheduleId)?.title ?? run.scheduleId}」的完成通知没能送到`,
            level: 'warn',
            at: Date.now(),
          },
        },
      },
      ctx,
    );
  }

  /** 只改 `progress` 的窄写（终态已经是 `apply` 写的，这里不能再 `upsertTask` 整行写一遍）。 */
  private noteWorkProgress(workId: string, progress: string, now: number): void {
    if (!setWorkItemProgress(this.db.db, workId, progress, now)) return;
    const task = this.db.getTask(workId);
    if (task) this.events.publish({ type: 'task', data: task });
  }

  /**
   * 定时运行的交付（`delivery.routine`）：**先结算，再通知**。
   *
   * 两段都是 `SchedulerService` 的薄口，本方法不实现任何一样：
   * 1. `settleWorkRun(...)` → `settleRoutine`（计划表那几列 + 归档 + `armTimer`）。`apply` 已经在 `report`
   *    里把运行行写成终态，**这一段自带 `BEGIN IMMEDIATE`，不能包在任何事务里**——所以在 `report` 的
   *    `apply` 之后调，而不是嵌进它。`retry`（运行行还是 `running`）往上抛，让 harness 重走 `report`。
   * 2. `deliverRunResult(...)` → 静默判定 + `notifyOwningBot`（卡片 / 叫醒）+ journal 一句。
   */
  private async deliverRoutineWork(work: WorkDelivery): Promise<void> {
    // G-7 的定时运行挂点：completed / failed / cancelled 都经过这里（`afterRun` 不覆盖失败与中止）。
    await this.usagePost(work.workerConversationId);
    const info: ScheduledRunDelivery = {
      scheduleId: work.scheduleId ?? '',
      runId: work.runId ?? work.workId,
      botId: work.botId,
      title: work.title,
      scheduleSummary: work.scheduleSummary ?? '',
      trigger: work.trigger ?? 'scheduled',
      workerConversationId: work.workerConversationId,
      status: work.status,
      result: work.result,
      error: work.error,
    };
    if (work.kind === 'routine_run' && work.status !== 'cancelled') {
      const settled = await this.scheduler.settleWorkRun({
        scheduleId: info.scheduleId,
        runId: info.runId,
        status: work.status,
        trigger: info.trigger,
        result: info.result,
        error: info.error,
        turns: work.turns,
        workerConversationId: info.workerConversationId,
      });
      if (settled.retry) {
        // 坑还握着本 run、运行行却仍是 `running`：账一个数不动，让 harness 重走 `report`（§2.3 第 4 条）。
        throw new Error(`定时运行 ${info.runId} 的运行行还没到终态，结算推迟`);
      }
    } else if (work.kind === 'routine_run') {
      // 取消：清坑不 +1（取消不是「这一格跑完了」）。
      await this.scheduler.settleWorkRun({
        scheduleId: info.scheduleId,
        runId: info.runId,
        status: 'cancelled',
        trigger: info.trigger,
        result: '',
        error: '',
        workerConversationId: info.workerConversationId,
        countRun: false,
      });
    }
    await this.scheduler.deliverRunResult(info);
  }

  // ------------------------------------------------------------------ boot

  /**
   * The conversation's `app.thread` document, or `undefined` when the read itself fails.
   *
   * The `catch` is only about a storage read: it loses the thread's identity and its machine override, and the caller
   * then falls to the bot's `defaultEnv` and then `local` — the documented default. It is **not** a fallback for a
   * machine that cannot be reached: that decision happens in `buildConversationEnv` and has no `catch` above it.
   */
  private async readThreadDocFor(target: EnvTarget, context: Context) {
    try {
      return await target.read.snapshot(AppThread, target.conversationId, context);
    } catch (error) {
      log.warn(`reading app.thread for ${String(target.conversationId)} failed; using the bot default machine`, error);
      return undefined;
    }
  }

  async start(): Promise<void> {
    // Before anything opens `runtime.db`: a SIGTERMed predecessor can still be inside a model call and commit
    // minutes later, and pi-durable would never notice the id space moved under it (D63, D65).
    this.runtimeLock = await acquireRuntimeLock({
      file: RUNTIME_LOCK,
      onWait: (owner, waitedMs) => {
        if (Math.floor(waitedMs / 1000) % 15 === 0) {
          log.warn(`waiting ${Math.round(waitedMs / 1000)}s for pid ${owner} to release runtime.db`);
        }
      },
    });
    // C1-f2 工单 D：启动闸门。位置是硬要求（`docs/archive/refactor/c1f2-plan.md` §1.2）：**runtime 锁之后**
    // （两个进程不能同时迁移），**`models.init()` 之前**（它要读 Bot 配置，迁移失败就不该继续）。
    // 更要紧的是比 `reconcileBoardTasks` / `scheduler.start()` 早——那两段会写看板与运行行，
    // 放在 `listen` 正前方的话它们已经写过旧表了。失败抛 `WorkItemsBootError`，`server.ts` 按 exitCode 退出，
    // 不 listen（不是「尽量补上再起」）。
    bootWorkItems(this.db.db, { dataDir: PATHS.data, log: (line) => log.info(line) });
    await this.models.init();
    this.extensions = buildExtensions(this.buildServices());
    this.services = this.buildServices();
    await initMcp();

    this.registry = createRegistry();
    for (const meta of PLUGIN_META) {
      const extension = this.extensions.get(meta.id);
      if (extension) this.registry.install(extension);
    }

    this.assignmentTask = createAssignmentTask(this.services);
    this.assignmentResumeTask = createAssignmentResumeTask(this.services);
    this.subagentTask = createSubagentTask(this.services);
    this.memoryDistillTask = createMemoryDistillTask({
      db: this.db,
      store: this.store,
      memory: this.memory,
      memoryDb: this.memoryDb,
      models: this.models,
      harness: () => this.harness,
    });
    this.dmDistillTask = createDmDistillTask({
      db: this.db,
      store: this.store,
      memory: this.memory,
      memoryDb: this.memoryDb,
      models: this.models,
      harness: () => this.harness,
    });
    this.workTask = this.buildWorkTask();
    // SAFETY: an extension with only `tasks` is a valid Extension; the cast only satisfies the tool generic.
    const assignmentExtension = {
      name: 'assignments',
      // `this.workTask` 是**追加**（C1-g G4）：四个旧定义仍然在这里、版本不动、没有 `migrate()`。
      // 本单没有一处 `createTask` 指向它，所以这行是零行为变化；真接线在 G4b。
      // `this.scheduler.routineTask` 是 S-d 的 `app.routine`：
      // 每只启用的计划一只、长期 `sleeping`；不注册它，`createTask` 就落到 `blocked`（没有定义能接手）。
      tasks: [this.assignmentTask, this.assignmentResumeTask, this.subagentTask, this.memoryDistillTask, this.dmDistillTask, this.scheduler.runTask, this.workTask, this.scheduler.routineTask],
    } as unknown as Extension;
    this.registry.install(assignmentExtension);

    this.storage = await openNodeSqliteStorage(PATHS.runtimeDb);
    this.harness = await Harness.open(
      this.storage,
      {
        models: () => this.models.models,
        registry: this.registry,
        env: async (target, context) => {
          // One document read answers both questions: whose conversation it is, and which machine it runs on (R-d).
          // The cache above is still the first source for the bot, because it is the one `threads()` keeps warm.
          const threadDoc = await this.readThreadDocFor(target, context);
          let botId = this.threads?.botIdOf(String(target.conversationId));
          if (!botId) botId = typeof threadDoc?.botId === 'string' ? threadDoc.botId : undefined;
          const envId = resolveConversationEnvId(threadDoc?.env, botId ? this.store.getBot(botId)?.defaultEnv : undefined);
          // Deliberately no try/catch from here on: an unknown / disabled machine, an unconfirmed host key or a dropped
          // SSH connection must fail the call where it happens. Wrapping it and answering `NodeExecutionEnv` would run
          // the command on this server while the model believes it ran on the other one (D169).
          return buildConversationEnv(envId, target.cwd ?? process.cwd(), { pool: this.environmentsPool });
        },
        settings: () => ({
          toolExecution: 'parallel' as const,
          afterFailedRun: 'continue' as const,
          // One harness policy plus a per-model entry, so the user-facing `compaction.triggerTokens`
          // (a model's own row beats the global value) decides when each model compacts. Each bot still
          // accepts or declines the attempt in `allowThresholdCompaction`.
          compaction: this.compactionSettings(),
        }),
        conversationCreated: async (tx, conversation) => {
          // Every conversation gets its thread document, so prompt sections never see a missing one.
          await tx.doc(AppThread, conversation.id);
        },
        onReport: (report) => {
          log.warn(`report ${report.kind}`, report.error);
          this.events.publish({
            type: 'notice',
            data: { level: report.kind === 'task_error' ? 'warn' : 'error', message: `${report.kind}: ${String(report.error ?? '')}` },
          });
        },
      },
      ctx,
    );
    this.harness.resume();

    this.threads = new ThreadService(
      this.harness,
      this.store,
      this.memory,
      this.extensions,
      PLUGIN_META,
      () => this.models.defaultModelRef(),
      // Model capabilities come from the catalog, and both lookups are pure: `agentChangeFor` stays sync.
      (ref) => this.models.supportedThinkingLevels(ref),
      (ref, level) => this.models.clampThinkingLevel(ref, level),
      // G-8 备用模型：`fallbackModel` 是一个模型引用字符串，解析成目录里的 `{provider, modelId}`。解析不到（目录里
      // 没有这个模型、或写错了）就按没配处理，绝不把不存在的模型写进 `pi.agent`。
      (ref) => this.models.resolve(ref),
      // Which task threads are still alive: a board row's dm, its work-order session, a private subagent
      // session, or a cron worker (D131). Read at call time — the board changes while the process runs. Two id
      // columns per row, not `SELECT *`: the prune needs the ids and nothing else (D136).
      () => this.db.referencedConversationIds(),
      // P-b（D178）：`thread_index` 表就在 `bot.db`，线程索引的读路径全部走它。
      this.db.db,
    );

    // P-b：先把 `bot.db` 的 `thread_index` 跟文档对齐一次（老库第一次升上来就是在这里灌全量），再跑下面两个
    // 依赖它的清理：`hideLegacyTaskThreads()` 与 `archiveDuplicateDmThreads()` 现在都读表。一次快照 336 行
    // 元数据，不扫 entries；失败不致命——下面的 `threads()` 读不到行只会让侧栏少东西，抛出会连进程都起不来。
    try {
      const { entries, changed } = await this.threads.reconcileThreadIndex();
      log.info(`thread_index reconciled: ${entries} entry(s), ${changed} row(s) written`);
    } catch (error) {
      log.warn('reconciling thread_index from app.thread-index failed', error);
    }

    const expired = this.db.expirePendingApprovals();
    if (expired > 0) log.info(`expired ${expired} approval(s) left over from a previous process`);
    // M1 runs every task in the target bot's own dm, so the legacy `kind: 'task'` threads are dead index
    // entries. Drop them before `reindexThreads()` subscribes to them. Never fatal: a failure here must not
    // keep the platform from starting.
    try {
      const { hidden } = await this.threads.hideLegacyTaskThreads();
      if (hidden > 0) log.info(`hid ${hidden} legacy task thread(s) from the thread index`);
    } catch (error) {
      log.warn('hiding legacy task threads failed', error);
    }
    this.migrateLegacyConfig();
    this.migrateLegacyTeamsDir();
    // A bot may have two dms from the pre-mutex race (B3): keep the oldest live one, archive the rest.
    try {
      const { archived } = await this.threads.archiveDuplicateDmThreads();
      if (archived > 0) log.info(`archived ${archived} duplicate dm thread(s)`);
    } catch (error) {
      log.warn('archiving duplicate dm threads failed', error);
    }
    // Chunks indexed before their conversation's bot was known carry `bot_id = ''` and are invisible to
    // `searchChunks`, which filters by bot. Fill them in once, from the thread index.
    try {
      const { updated, unresolved } = this.memoryDb.backfillMissingBotIds(
        (conversationId) => threadIndexBotId(this.db.db, conversationId) ?? this.threads.botIdOf(conversationId),
      );
      if (updated > 0) log.info(`backfilled chunks.bot_id for ${updated} conversation(s)`);
      if (unresolved > 0) log.warn(`${unresolved} conversation(s) with chunks have no known bot; left without one`);
    } catch (error) {
      log.warn('backfilling chunks.bot_id failed', error);
    }
    // Conversations that predate the `conversationCreated` hook never got an `app.thread` doc, so their
    // context window stayed unknown (no ring in the UI). Write the identity from the thread index once.
    // Best-effort: a failure here must not keep the platform from starting.
    try {
      const { written } = await this.threads.backfillThreadDocs();
      if (written > 0) log.info(`backfilled app.thread for ${written} conversation(s)`);
    } catch (error) {
      log.warn('backfilling thread docs failed', error);
    }
    this.memory.reindex();
    this.memoryDb.rebuildIndexes();
    this.reindexThreads();
    // A board row must never outlive the harness task behind it: two stale `running` rows already fill
    // `runtime.concurrency` and lock the bot out of new work. Idempotent; a failure here only warns.
    await this.collab.reconcileBoardTasks();
    await this.collab.reconcileSubagentRuns();
    await this.scheduler.reconcileScheduledTasks();
    // Housekeeping, not readiness: `applyRetention` never throws (it warns per step), so a full disk or a
    // locked table cannot keep the platform from starting — the same rule the reconciliation above follows.
    await this.applyRetention();
    this.scheduler.start();
    // H4：回执巡检（30 秒首扫，其后 60 秒一次）。与 `scheduler.start()` 同一段：都是「启动之后才有的钟」。
    this.receiptSweep.start();
    // H4b：刷桶器（同样 30 秒首扫）。两个 timer 各管各的：刷桶失败不得停掉巡检，反过来也一样。
    this.batchFlush.start();
    // Housekeeping again, but on a clock instead of once per boot: a long-running server would otherwise
    // never expire anything. `UploadsGc.runOnce` never throws, so this cannot take the service down.
    this.startUploadsGc();

    this.harness.closed.then((end) => {
      if (end.kind !== 'failed') return;
      log.error('harness failed', end.error);
      this.recoverFromStorageFailure(end.error);
    });
    log.info('platform ready');
  }

  /** Reloads the model catalog from models.json in-memory without service restart. */
  async reloadModels(): Promise<void> {
    await this.models.reload();
  }

  async stop(): Promise<void> {
    this.environmentsPool.closeAll();
    this.scheduler.stop();
    this.receiptSweep.stop();
    this.batchFlush.stop();
    this.uploads.stop();
    for (const subscription of this.subscriptions.values()) subscription.stop();
    this.subscriptions.clear();
    this.live.clearContextTokens();
    // Write the pending index batch while the memory database is still open. A throwing flush must not skip
    // the closes below, or the connections leak on a shutdown that is already failing.
    try {
      this.live.flushIndexNow();
    } catch (error) {
      log.warn('flush index on stop failed', error);
    }
    try {
      await this.harness?.close(ctx);
      await this.storage?.close(ctx);
    } catch (error) {
      log.warn('shutdown error', error);
    }
    this.db.close();
    this.memoryDb.close();
    await closeAllMcpClients();
    this.runtimeLock?.release();
  }

  /**
   * A storage failure leaves every session unusable: `snapshot()` throws, so `/api/threads` answers 500 and
   * the whole workspace looks empty until the process restarts. pi-durable has no reopen on a harness, so
   * the restart is the recovery — hand it to launchd's `KeepAlive` instead of waiting for someone to notice.
   *
   * Guarded against a restart storm: a failure that comes back within the window means the data itself is
   * refusing writes, and exiting again would only loop. The second failure is logged and left in place.
   */
  private recoverFromStorageFailure(error: unknown): void {
    if (!isStorageFailure(error)) return;
    if (recentSelfRestart(RESTART_GUARD)) {
      log.error('storage failed again within the restart window; staying up instead of restarting in a loop');
      return;
    }
    markSelfRestart(RESTART_GUARD);
    log.error('storage failed; exiting so launchd restarts the process with a fresh storage handle');
    // Let the log line and the guard file reach disk before the process goes away.
    setTimeout(() => process.exit(1), 50);
  }

  get threadService(): ThreadService {
    return this.threads;
  }

  private buildServices(): PluginServices {
    const platform = this;
    return {
      store: this.store,
      db: this.db,
      memory: this.memory,
      events: this.events,
      environmentsPool: this.environmentsPool,
      whoIs: (conversationId) => platform.whoIs(conversationId),
      botIdOf: (conversationId) => platform.threads.botIdOf(conversationId),
      // 收口返回值不给插件层用（`Promise<void>`）：闹钟 / 工单的收尾只关心「记过了」。
      recordUsage: async (conversationId) => {
        await platform.usagePost(conversationId);
      },
      assignTask: (input) => platform.assignTask(input),
      messageTask: (input) => platform.messageTask(input),
      continueTask: (input) => platform.continueTask(input),
      cancelTask: (input) => platform.cancelTask(input),
      stopAllWork: (input) =>
        platform.stopAllWork(input.botId, {
          conversationId: input.conversationId,
          reason: input.reason,
          fromOwnRun: input.fromOwnRun,
        }),
      isBotDm: (botId, conversationId) => platform.isBotDm(botId, conversationId),
      getTask: (taskId) => platform.db.getTask(taskId),
      listTasks: (filter) => platform.db.listTasks(filter),
      updateTaskProgress: (taskId, progress) => platform.updateTaskProgress(taskId, progress),
      markTaskRunning: (taskId, input) => platform.work.markRunning(taskId, input),
      markTaskSettled: (taskId, input) => platform.work.markSettled(taskId, input),
      markTaskCancelled: (taskId) => platform.work.markCancelled(taskId),
      markTaskFailed: (taskId, phase, error) => platform.work.markFailed(taskId, phase, error),
      conversationBusy: (conversationId) => platform.conversationBusy(conversationId),
      spawnSubagent: (input) => platform.collab.spawnSubagent(input),
      cancelSubagent: (input) => platform.collab.cancelSubagent(input),
      sendBotMessage: (input) => platform.sendBotMessage(input),
      reportToUser: (input) => platform.reportToUser(input),
      sendFile: (input) => platform.sendFile(input),
      evaluateCall: (input) => platform.evaluateCall(input),
      requestApproval: (input) => platform.requestApproval(input),
      searchMemory: (input) => platform.searchMemory(input),
      memoryView: (input) => platform.memoryView(input),
      listSkills: (botId) => platform.listSkills(botId),
      readSkill: (botId, name) => platform.readSkill(botId, name),
      listSkillFiles: (botId, name) => platform.listSkillFiles(botId, name),
      readSkillFile: (botId, name, file) => platform.readSkillFile(botId, name, file),
      saveSkill: (input) => platform.saveSkill(input),
      sessionRead: (input) => platform.sessionRead(input),
      lastUserMessage: (conversationId) => platform.lastUserMessage(conversationId),
      refreshThreadMemory: (conversationId) => platform.refreshMemory(conversationId),
      markTaskDriver: (conversationId, taskId) => platform.markTaskDriver(conversationId, taskId),
      clearTaskDriver: (conversationId, taskId) => platform.clearTaskDriver(conversationId, taskId),
      allowThresholdCompaction: (conversationId) => platform.allowThresholdCompaction(conversationId),
      maxTurnsOf: async (conversationId) => (await platform.liveState(conversationId)).maxTurns,
      memoryConfig: (bot) => resolveMemoryConfig(bot),
      initThread: (tx, conversationId, init) => platform.initThread(tx, conversationId, init),
      ensureDmThread: (botId) => platform.ensureDmThread(botId),
      conversationById: async (conversationId) =>
        platform.harness.conversation(conversationIdOf(conversationId), ctx),
      createTaskWorkerConversation: (input) => platform.createTaskWorkerConversation(input),
      scheduleTaskMemoryDistill: (taskId) => platform.scheduleTaskMemoryDistill(taskId),
      enqueueDmDistill: (conversationId, reason) => platform.enqueueDmDistill(conversationId, reason),
      appendJournal: (input) => platform.appendJournal(input),
      listScheduledTasks: (botId) => platform.listScheduledTasks(botId),
      listScheduledTaskRuns: (scheduleId, limit) => platform.listScheduledTaskRuns(scheduleId, limit),
      createScheduledTask: (input) => platform.createScheduledTask(input),
      updateScheduledTask: (id, patch, actorBotId) => platform.updateScheduledTask(id, patch, actorBotId),
      pauseScheduledTask: (id, actorBotId) => platform.pauseScheduledTask(id, actorBotId),
      resumeScheduledTask: (id, actorBotId) => platform.resumeScheduledTask(id, actorBotId),
      triggerScheduledTaskNow: (id, actorBotId) => platform.triggerScheduledTaskNow(id, actorBotId),
      cancelScheduledTaskRun: (id, actorBotId) => platform.cancelScheduledTaskRun(id, actorBotId),
      deleteScheduledTask: (id, actorBotId) => platform.deleteScheduledTask(id, actorBotId),
      listModels: () => platform.models.list(),
      defaultModelRef: () => platform.models.defaultModelRef(),
      refreshBotThreads: async (botId: string) => {
        const threads = await platform.listThreads(botId);
        for (const thread of threads) {
          try {
            await platform.refreshMemory(thread.conversationId);
          } catch (e) {
            log.warn(`refreshing memory for ${thread.conversationId} failed`, e);
          }
        }
      },
    };
  }

  /**
   * Enqueue background post-task memory distillation (`app.memory.distill`) owned by the executor's DM (D61).
   * Non-blocking (`background: true`) and never marks the DM `running: true`; skipped immediately when already
   * distilled or when the board row did not settle as `completed`.
   */
  async scheduleTaskMemoryDistill(taskId: string): Promise<void> {
    return await this.memoryService.scheduleTaskMemoryDistill(taskId);
  }

  // --------------------------------------------------------------- threads
  /**
   * One line in a Bot's journal (M-d). `onceKey` rides on `index_state` (the same table distillation de-duplicates
   * with): a replay finds the key and writes nothing. Journal failures are logged by the writer and never thrown.
   */
  appendJournal(input: { botId: string; text: string; src: string; onceKey?: string }): boolean {
    if (input.onceKey && this.memoryDb.state(input.onceKey)) return false;
    const written = appendJournalLine({ botId: input.botId, text: input.text, src: input.src });
    if (written && input.onceKey) this.memoryDb.setState(input.onceKey, JSON.stringify({ at: Date.now() }));
    return written;
  }

  /**
   * Enqueue DM distillation (`app.memory.distill-dm`) for a dm that is about to be compacted or reset (M-e).
   *
   * Enqueued **before** the re-freeze; the task is `background: true`, so its writes may land just after this snapshot —
   * that is the same timing the work-order distillation has, and it is why the task never calls `refreshMemory`.
   * Only the Bot's own dm, only when the memory plugin and its `autoReview` allow it, and only once per head entry.
   * A failure here is logged and never blocks the compaction or reset that asked for it.
   */
  async enqueueDmDistill(conversationId: string, reason: 'compact' | 'reset'): Promise<void> {
    try {
      const thread = await this.harness.snapshot(AppThread, conversationIdOf(conversationId), ctx);
      if (!thread || thread.kind !== 'dm') return;
      const bot = this.store.getBot(thread.botId);
      if (!bot) return;
      if (!resolvePluginIds({ bot, known: PLUGIN_META }).includes('memory')) return;
      const config = resolveMemoryConfig(bot);
      if (config.autoReview !== 'review' && config.autoReview !== 'both') return;
      const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) return;
      const newest = await conversation.entries({ order: 'descending' }, 1, undefined, ctx);
      const headEntryId = newest.items[0] ? String(newest.items[0].id) : '';
      if (!headEntryId) return;
      if (this.memoryDb.state(dmDistillStateKey(conversationId, headEntryId))) return;
      await this.harness.commit(async (tx) => {
        await tx.createTask(
          this.dmDistillTask,
          { conversationId, reason, headEntryId },
          { ownership: { kind: 'conversation' }, conversationId: conversationIdOf(conversationId), background: true },
        );
      }, ctx);
    } catch (error) {
      log.warn(`enqueueing dm distillation for ${conversationId} failed`, error);
    }
  }

  // -------------------------------------- 会话（C1-i 第二刀）：实现全在 `conversation-service.ts`
  // 名字 / 参数 / 返回值一字不变，这里只转发；原来的长篇说明随实现搬过去了。
  async whoIs(conversationId: string): Promise<{ bot: BotConfig; thread: ThreadDoc | undefined }> {
    return await this.conversations.whoIs(conversationId);
  }

  async initThread(tx: Tx, conversationId: ConversationId, init: { botId: string; kind: 'dm' | 'task' | 'group'; title: string; taskId?: string; depth?: number }): Promise<void> {
    return await this.conversations.initThread(tx, conversationId, init);
  }

  async ensureDmThread(botId: string): Promise<Conversation> {
    const dm = await this.conversations.ensureDmThread(botId);
    // R-07（D198）：一个**从没被打开过**的 dm 也必须被观察，否则它的第一条回复 / 第一条回执不会推 `activity`。
    // 幂等：已经订阅过就是加一个空监听。与 `reindexThreads()` 对老会话做的事、以及下面两处 `exhaust*` 的写法一致。
    this.subscribe(String(dm.id));
    return dm;
  }

  async createTaskWorkerConversation(input: {
    botId: string;
    boardTaskId: string;
    title: string;
    depth: number;
    runtimeTaskId: TaskId;
    /** Open a new conversation even though this task already owns one (`fresh: true`, D54). */
    fresh?: boolean;
  }): Promise<{ conversationId: string; created: boolean }> {
    return await this.conversations.createTaskWorkerConversation(input);
  }

  /**
   * S-e（D181）：`context = 'continue'` 的那一只 routine 会话——上一轮那个，接着用。
   *
   * **从哪找**：routine 会话的线程文档（`app.thread` 的 `taskId = 'sched:<scheduleId>'`；P-b 之后它的读模型是
   * `thread_index` 的一行）。它建出来的时候就写着自己是哪只计划的会话，所以不需要新表、也不需要在 DM 里留任何
   * 痕迹——`continue` 的会话 id 从来不以消息形式出现在主对话里。
   *
   * **为什么不用运行表**：`scheduled_task_runs` 每只计划只留最近 50 行（G-46 / D157）。停用一年再打开，最后一条
   * 指向那个会话的行早被裁掉了，于是 `continue` 悄悄退回 `fresh`——正是这项功能最不该有的失败模式。文档/索引
   * 没有裁剪路径（`hideLegacyTaskThreads()` 只清**没人指**的旧 task 行，而上一轮运行行一直指着它）。
   *
   * 三道兜底都是「重新开一个」，不静默复用坏指针：文档里没有 → `undefined`；文档有但会话已经不在 → `log.warn`
   * 一句再 `undefined`；会话是上一轮跑完归档掉的那一只 → 先取消归档（这一轮要用它）。
   *
   * 不走 `createTaskWorkerConversation({ fresh })`：那个 `fresh` 说的是「同一个 owner 任务要不要新开一只」，
   * 而 `continue` 跨的是**不同的** run 任务（每一轮一个 `app.work`，ownership 不可改）。
   */
  private async reuseRoutineConversation(scheduleId: string): Promise<string | undefined> {
    const [row] = threadIndexRows(this.db.db, { kind: 'task', taskId: `sched:${scheduleId}` });
    if (!row) return undefined;
    const conversation = await this.harness.conversation(conversationIdOf(row.conversationId), ctx);
    if (!conversation) {
      log.warn(`routine conversation ${row.conversationId} of schedule ${scheduleId} is gone; opening a new one`);
      return undefined;
    }
    if (row.archived) await this.archiveThread(row.conversationId, false);
    return row.conversationId;
  }

  async listThreads(botId?: string) {
    return await this.conversations.listThreads(botId);
  }

  async thread(conversationId: string) {
    return await this.conversations.thread(conversationId);
  }

  async dmActivities(
    limit = 30,
  ): Promise<Array<{ botId: string; conversationId: string; latestSeq: number; recentSeqs: number[] }>> {
    return await this.conversations.dmActivities(limit);
  }

  async archiveThread(conversationId: string, archived: boolean): Promise<void> {
    return await this.conversations.archiveThread(conversationId, archived);
  }

  async refreshMemory(conversationId: string): Promise<void> {
    await this.threads.refreshMemory(conversationId);
  }

  // 会话侧的其余转发（同 `conversation-service.ts`）：重建上下文、发消息、是不是本 Bot 的 dm。
  async resetThread(conversationId: string, handoff?: string): Promise<void> {
    return await this.conversations.resetThread(conversationId, handoff);
  }

  async sendUserMessage(input: {
    botId: string;
    text: string;
    mode?: 'steer' | 'followUp' | 'interrupt';
    threadId?: string;
    files?: IncomingFile[];
  }): Promise<{ conversationId: string; submissionId: string; interruptedTasks: number }> {
    return await this.conversations.sendUserMessage(input);
  }

  async abortThread(conversationId: string): Promise<void> {
    return await this.conversations.abortThread(conversationId);
  }

  async isBotDm(botId: string, conversationId: string): Promise<boolean> {
    return await this.conversations.isBotDm(botId, conversationId);
  }

  /** What 「全部停止」 would stop, without touching anything. The confirm dialog lists exactly this (§1). */
  async previewStopAll(botId: string, conversationId: string): Promise<StopAllPreview> {
    const initiated = this.work.listInitiated(botId, conversationId);
    return {
      botId,
      conversationId,
      turn: (await this.liveState(conversationId)).running,
      willStop: {
        tasks: initiated.tasks.map(toStopAllTask),
        subagents: initiated.subagents.map(toStopAllSubagent),
      },
      kept: initiated.kept,
      queuedUserMessages: await this.conversations.queuedUserMessageCount(conversationId),
      truncated: initiated.truncated,
    };
  }

  /**
   * 「全部停止」(C1-c): stop this bot's current round, then every work order it started (downstream included) and
   * its own private subagents, then scan once more for work created while the stop was running.
   *
   * Deliberately **not** `abort(ctx, { background: true })`: that walks the whole ownership tree, which also kills
   * the scheduled run hanging on the same dm (`scheduler.ts` creates runs with `background: true`), and it neither
   * closes board rows nor subagent rows (§3). Every item goes through the existing `cancelTask` / `cancelSubagent`
   * so the rows say `cancelled` and the children keep the same recursive rules.
   *
   * Nothing throws for a single item: it lands in `failed` and the rest continues (§4). `options.beforeRescan` is a
   * test-only seam for the "work created during the stop" race — the HTTP route never passes it.
   *
   * `options.fromOwnRun` says the caller **is** the conversation's own round — `stop_all_work` called by the model
   * (G-60). Step 1 then must not abort: `Conversation.abort()` only resolves once the scope is idle, and the tool task
   * running this call is part of that scope, so the two wait for each other and the round never returns (measured:
   * 4 minutes, one provider request). `{ background: true }` does not rescue it either — this file aborts through
   * `BACKGROUND_CONTEXT`, so `abortConversation` would `waitForTask()` our own task too. The queue is therefore left
   * where it is (nothing withdrawn, so there is nothing to lose: D118 holds by construction) and the round is ended
   * at its own boundary by the tool result's `control.terminate` — no second model request. Approval prompts are still
   * declined, or a sibling tool blocked on one would keep the round from ever reaching that boundary.
   */
  async stopAllWork(
    botId: string,
    options: {
      conversationId: string;
      reason?: string;
      beforeRescan?: () => void | Promise<void>;
      /** The tool is running inside this conversation's own round: skip the self-abort (G-60). */
      fromOwnRun?: boolean;
    },
  ): Promise<StopAllResult> {
    const conversationId = options.conversationId;
    const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) throw new Error(`会话不存在: ${conversationId}`);
    const reason = (options.reason ?? '').trim() || '全部停止';
    const turn = (await this.liveState(conversationId)).running;

    // 1. The current round. From the round's own tool (G-60) this cannot be an abort — see the doc comment; the round
    // ends through the tool result's `control.terminate` instead, and the queue is never touched.
    let interrupted: BoardTask[] = [];
    let withdrawn: QueuedInput[] = [];
    if (options.fromOwnRun) {
      if (turn) this.releaseApprovals(conversationId);
    } else {
      // The ordinary abort (never `background`), keeping the withdrawn queue in hand: it is replayed at the end, in
      // the original order (D118), so a stop still never eats a message.
      ({ interrupted, withdrawn } = await this.conversations.abortWithQueueRecovery(conversation, conversationId));
    }

    const seen = new Set<string>();
    const seenSubagents = new Set<string>();
    const failed: StopAllFailure[] = [];
    let truncated = false;

    // 2+3. The roots dispatched straight from an origin, and the subagents spawned on one. Downstream work is
    // cancelled by `cancelTask` itself (same `seen`, so nothing is attempted twice); a subagent hanging on the dm
    // is **not** in `cancelOwnedWork`'s reach (it sweeps work-order sessions), which is why step 3 exists.
    const first = this.work.listInitiated(botId, conversationId);
    truncated = truncated || first.truncated;
    failed.push(
      ...(
        await this.work.stopInitiated({
          botId,
          reason,
          tasks: first.roots,
          subagents: first.subagents,
          seen,
          seenSubagents,
        })
      ).failed,
    );

    // 4. One more scan: anything created while the stop was running is cancelled too. Work that appears *during*
    // this pass is reported in `left` instead of triggering a third round.
    await options.beforeRescan?.();
    const second = this.work.listInitiated(botId, conversationId);
    truncated = truncated || second.truncated;
    failed.push(
      ...(
        await this.work.stopInitiated({
          botId,
          reason,
          tasks: second.roots.filter((task) => !seen.has(task.id)),
          subagents: second.subagents.filter((run) => !seenSubagents.has(run.id)),
          seen,
          seenSubagents,
        })
      ).failed,
    );
    const final = this.work.listInitiated(botId, conversationId);
    const left: StopAllLeft[] = [
      ...final.tasks.map((task) => ({ id: task.id, kind: 'task' as const, title: task.title })),
      ...final.subagents.map((run) => ({ id: run.id, kind: 'subagent' as const, title: run.title })),
    ];

    // What actually ended up terminal, read back from the rows rather than guessed from the calls: a downstream
    // work order is cancelled inside `cancelTask`'s recursion and never appears in a pass's own return value, yet
    // the note and the counters must include it. D42's `failed` verdict on a withdrawn hand-off is kept as-is.
    const stoppedTasks = new Map<string, BoardTask>();
    const stoppedSubagents = new Map<string, SubagentRun>();
    for (const row of interrupted) stoppedTasks.set(row.id, row);
    for (const initiated of [first, second]) {
      for (const task of initiated.tasks) {
        if (stoppedTasks.has(task.id)) continue;
        const fresh = this.db.getTask(task.id);
        if (fresh?.status === 'cancelled') stoppedTasks.set(fresh.id, fresh);
      }
      for (const run of initiated.subagents) {
        if (stoppedSubagents.has(run.id)) continue;
        const fresh = this.db.getSubagent(run.id);
        if (fresh?.status === 'cancelled') stoppedSubagents.set(fresh.id, fresh);
      }
    }

    // 5. Replay the queue and say what happened. A replay that throws halfway keeps what it already put back and
    // reports `requeueFailed` — the withdrawn list lives in memory, so retrying cannot recover the rest (§4).
    const progress = { requeuedUserMessages: 0, requeueFailed: false };
    try {
      await this.conversations.requeueWithdrawn(conversation, withdrawn, ctx, progress);
    } catch (error) {
      progress.requeueFailed = true;
      log.warn(`stop-all could not put every withdrawn input back into ${conversationId}`, error);
    }
    await this.conversations.noteInterruptedHandoffs(conversation, interrupted, ctx);

    const stoppedTaskRows = [...stoppedTasks.values()];
    const stoppedSubagentRows = [...stoppedSubagents.values()];
    const text = stopAllMessage({
      tasks: stoppedTaskRows.length,
      subagents: stoppedSubagentRows.length,
      turn,
      truncated,
    });
    if (text) await this.conversations.writeSystemNote(conversation, text);

    return {
      ok: true,
      // 动过手之前读的 `turn`：它同时决定系统提示和工具输出，别用「停了 0 项」反推（G-25）。
      turn,
      stopped: {
        tasks: stoppedTaskRows.map(toStopAllTask),
        subagents: stoppedSubagentRows.map(toStopAllSubagent),
        routines: [],
      },
      kept: final.kept,
      failed,
      left,
      requeuedUserMessages: progress.requeuedUserMessages,
      requeueFailed: progress.requeueFailed,
      truncated,
    };
  }

  // 队列四操作、transcript / 历史分页 / 主题、live 状态与订阅（同 `conversation-service.ts`）。
  async steerQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return await this.conversations.steerQueueItem(conversationId, submissionId);
  }

  async interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return await this.conversations.interruptQueueItem(conversationId, submissionId);
  }

  async editQueueItem(
    conversationId: string,
    submissionId: string,
    text: string,
    options?: { removeImageNames?: string[]; removeImageUrls?: string[]; keepImageUrls?: string[] },
  ): Promise<boolean> {
    return await this.conversations.editQueueItem(conversationId, submissionId, text, options);
  }

  async cancelQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return await this.conversations.cancelQueueItem(conversationId, submissionId);
  }

  async transcript(conversationId: string, limit = TRANSCRIPT_LIMIT): Promise<ThreadEntry[]> {
    return await this.conversations.transcript(conversationId, limit);
  }

  async transcriptWindow(
    conversationId: string,
    limit = TRANSCRIPT_LIMIT,
  ): Promise<{ entries: ThreadEntry[]; truncated: boolean }> {
    return await this.conversations.transcriptWindow(conversationId, limit);
  }

  async transcriptForTask(conversationId: string, boardTaskId: string, limit = 200): Promise<ThreadEntry[]> {
    return await this.conversations.transcriptForTask(conversationId, boardTaskId, limit);
  }

  async historyPage(
    conversationId: string,
    options: { limit: number; cursor?: Cursor; around?: string },
  ): Promise<{ ok: true; page: HistoryPage } | { ok: false; reason: 'conversation' | 'entry' }> {
    return await this.conversations.historyPage(conversationId, options);
  }

  async topics(conversationId: string, maxRecords = TOPIC_MAX_RECORDS): Promise<TopicsResult> {
    return await this.conversations.topics(conversationId, maxRecords);
  }

  async liveState(conversationId: string): Promise<LiveStateView> {
    return await this.conversations.liveState(conversationId);
  }

  unsubscribe(conversationId: string): void {
    this.conversations.unsubscribe(conversationId);
  }

  subscribe(conversationId: string, listener?: ThreadListener): () => void {
    return this.conversations.subscribe(conversationId, listener);
  }

  private toThreadEntry(record: EntryRecord): ThreadEntry | undefined {
    return this.live.toThreadEntry(record);
  }


  private migrateLegacyConfig(): void {
    this.migrations.migrateLegacyConfig();
  }

  private migrateLegacyTeamsDir(): void {
    this.migrations.migrateLegacyTeamsDir();
  }

  private async reindexThreads(): Promise<void> {
    const threads = await this.threads.threads();
    for (const thread of threads) {
      this.live.rememberBot(thread.conversationId, thread.botId);
      this.subscribe(thread.conversationId);
    }
    log.info(`observing ${threads.length} thread(s)`);
  }

  // ------------------------- 协作（C1-i 第三刀）：实现全在 `collab-service.ts`
  // 派单 / 插话 / 续跑 / 取消 / 分身 / `send_bot_message` / `report_to_user` / 对账：名字、参数、返回值一字不变，
  // 这里只转发；原来的长篇说明随实现搬过去了。
  markTaskDriver(conversationId: string, taskId: string): void {
    this.collab.markTaskDriver(conversationId, taskId);
  }

  clearTaskDriver(conversationId: string, taskId: string): void {
    this.collab.clearTaskDriver(conversationId, taskId);
  }

  dispatchDepth(fromConversationId: string): number {
    return this.collab.dispatchDepth(fromConversationId);
  }

  async assignTask(input: {
    fromConversationId: string;
    toBotId: string;
    title: string;
    spec: string;
    priority?: BoardTask['priority'];
  }): Promise<{ ok: boolean; message: string; task?: BoardTask }> {
    return await this.collab.assignTask(input);
  }

  async messageTask(input: {
    taskId: string;
    text: string;
    mode: 'steer' | 'followUp' | 'interrupt';
    fromBotId: string;
  }): Promise<{ ok: boolean; message: string }> {
    return await this.collab.messageTask(input);
  }

  /** Resume a work order stopped at its tool-round cap, in the same session (D146). */
  async continueTask(input: { taskId: string; fromBotId?: string }): Promise<{
    ok: boolean;
    message: string;
    already?: boolean;
    round?: number;
  }> {
    return await this.collab.continueTask(input);
  }

  /** A model run, or a steer/followUp still queued. Display-only writes do not keep a work order in `drain`. */
  async conversationBusy(conversationId: string): Promise<boolean> {
    return await this.collab.conversationBusy(conversationId);
  }

  async cancelTask(input: { taskId: string; reason: string; fromBotId: string }): Promise<{ ok: boolean; message: string }> {
    return await this.collab.cancelTask(input);
  }

  cancelSubagent(input: { runId: string; reason?: string; fromBotId?: string }): Promise<{ ok: boolean; message: string }> {
    return this.collab.cancelSubagent(input);
  }

  /**
   * Settle the unfinished tasks of a bot that is about to be deleted (D119). Called by `DELETE /api/bots/:id`
   * **before** the bot is removed: the notice names it, and the rows must stop holding the concurrency quota the
   * moment the executor no longer exists.
   */
  async settleTasksOfDeletedBot(input: { botId: string; botName: string }): Promise<{ settled: number }> {
    return await this.collab.settleTasksOfDeletedBot(input);
  }

  updateTaskProgress(taskId: string, progress: string): void {
    this.collab.updateTaskProgress(taskId, progress);
  }

  async sendBotMessage(input: { fromBotId: string; toBotId: string; text: string; mode: 'steer' | 'followUp' }): Promise<{ ok: boolean; message: string }> {
    return await this.collab.sendBotMessage(input);
  }

  async reportToUser(input: ReportToUserInput, options: { now?: number } = {}): Promise<ReportToUserResult> {
    return await this.collab.reportToUser(input, options);
  }

  /** The work's board status: a work order id or a private subagent id. `dm:<id>` has no row. */
  private workStatusOf(workId: string): TaskStatus | undefined {
    if (!workId || workId.startsWith('dm:')) return undefined;
    return this.db.getTask(workId)?.status ?? this.db.getSubagent(workId)?.status;
  }

  /**
   * Why a decision card can no longer be answered (`undefined` = still answerable).
   *
   * `superseded` is stored; the other three are read off the work's status at call time, so a card does not need
   * a write when its work ends. An answered card is never closed — the answer is the record (§4).
   */
  private decisionClosedReason(row: WorkDecision): WorkDecisionClosedReason | undefined {
    if (row.superseded) return 'superseded';
    if (row.workId.startsWith('dm:')) return undefined;
    const status = this.workStatusOf(row.workId);
    // The work row is gone and nobody answered: treat it as stopped (nothing can be delivered any more).
    if (!status) return 'stopped';
    if (status === 'cancelled') return 'stopped';
    if (status === 'failed') return 'failed';
    if (status === 'timeout') return 'timeout';
    return undefined;
  }

  /** Projection for `toThreadEntry` (`LiveViewDeps.decisionOf`): a decision card's answer / closed state. */
  decisionOf(progressId: string): { answeredWith?: WorkDecisionAnswer; closedReason?: WorkDecisionClosedReason } | undefined {
    const row = this.db.getWorkDecision(progressId);
    if (!row) return undefined;
    if (row.answer) return { answeredWith: row.answer };
    const closed = this.decisionClosedReason(row);
    return closed ? { closedReason: closed } : undefined;
  }

  /**
   * `POST /api/work/:id/decisions/:progressId` (D148): record the user's answer and, while the work is still live,
   * deliver it into the asking conversation as one structured input.
   *
   * Both the first write and an identical replay return 200; a different answer on an already answered card is
   * 409 with the stored one. The answer never becomes a bubble in the parent timeline — the card itself changes.
   */
  async answerWorkDecision(input: {
    workId: string;
    progressId: string;
    optionId?: string;
    text?: string;
    now?: number;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const now = input.now ?? Date.now();
    const row = this.db.getWorkDecision(input.progressId);
    if (!row) return { status: 404, body: { error: '决定卡不存在' } };
    if (row.workId !== input.workId) return { status: 404, body: { error: '这张决定卡不属于这项工作' } };

    const optionId = (input.optionId ?? '').trim();
    const text = (input.text ?? '').trim();
    if (optionId && text) return { status: 400, body: { error: '选项和自由输入只能有一个' } };
    if (!optionId && !text) return { status: 400, body: { error: '要选择一项或写一句' } };
    if (text && codePoints(text) > 200) return { status: 400, body: { error: '自由输入最长 200 字' } };

    // The options live on the entry itself, so validating one means reading that entry (never a cached copy).
    const parentConversation = await this.harness.conversation(conversationIdOf(row.parentConversationId), ctx);
    const entry = parentConversation ? await this.entryOf(parentConversation, row.progressId) : undefined;
    const options = Array.isArray((entry?.data as { options?: unknown } | undefined)?.options)
      ? ((entry?.data as { options: Array<{ id?: unknown; label?: unknown }> }).options ?? [])
      : [];
    const chosen = optionId ? options.find((option) => String(option.id ?? '') === optionId) : undefined;
    if (optionId && !chosen) return { status: 400, body: { error: '没有这个选项' } };

    if (row.answer) {
      const same = (row.answer.optionId ?? '') === optionId && (row.answer.text ?? '') === text;
      return same
        ? { status: 200, body: { answer: row.answer } }
        : { status: 409, body: { error: '已经回答过', answer: row.answer } };
    }
    const closed = this.decisionClosedReason(row);
    if (closed) return { status: 409, body: { error: '已关闭', closedReason: closed } };

    const answer: WorkDecisionAnswer = { ...(optionId ? { optionId } : {}), ...(text ? { text } : {}), at: now };
    const claimed = this.db.answerWorkDecision(input.progressId, answer);
    if (!claimed) return { status: 404, body: { error: '决定卡不存在' } };
    if (claimed.status === 'other') return { status: 409, body: { error: '已经回答过', answer: claimed.answer } };

    const status = this.workStatusOf(row.workId);
    if (claimed.status === 'inserted' && (status === 'queued' || status === 'running')) {
      const content = optionId
        ? `用户选择了「${String(chosen?.label ?? optionId)}」。按这个继续，不要再问一遍。`
        : `用户写了「${text}」。按这个继续，不要再问一遍。`;
      try {
        const asker = await this.harness.conversation(conversationIdOf(row.askerConversationId), ctx);
        if (!asker) throw new Error(`asker conversation ${row.askerConversationId} is gone`);
        await asker.submit(
          {
            type: 'input',
            requestId: `decision:${input.progressId}`,
            whenBusy: 'followUp',
            content,
            entry: {
              kind: 'app.work-answer',
              data: {
                progressId: input.progressId,
                workId: row.workId,
                ...(optionId ? { optionId } : {}),
                ...(text ? { text } : {}),
                at: now,
              },
            },
          },
          ctx,
        );
      } catch (error) {
        // Nothing was delivered, so the card goes back to answerable. A retry reuses the same request id, so it
        // cannot deliver twice; sqlite and pi-durable are deliberately not in one transaction.
        log.warn(`decision ${input.progressId} could not be delivered`, error);
        try {
          this.db.deleteWorkDecision(input.progressId);
        } catch (rollbackError) {
          log.warn(`decision ${input.progressId} could not be rolled back`, rollbackError);
        }
        return { status: 500, body: { error: '没送出' } };
      }
    }
    return { status: 200, body: { answer: claimed.answer } };
  }

  /**
   * Deliver one file into the conversation the tool is running in (`send_file`).
   *
   * C1-i 第一刀：实现搬到 `uploads-service.ts`（`UploadsService.sendFile`），这里只转发；签名、返回值与行为
   * 一字不变，原来的长篇说明见那边。
   */
  async sendFile(input: {
    botId: string;
    conversationId: string;
    rawPath: string;
    caption?: string;
    /**
     * Bytes already read **from the conversation's machine** (R-f). Present only when the conversation runs on a
     * remote environment: `send_file` then never resolves the path here, so a file of the same name on this server
     * cannot be delivered by mistake. What follows (type / magic / quota / copy) is the same code either way.
     */
    source?: OutboundSourceBytes;
  }): Promise<{ ok: boolean; code: OutboundCode; message: string }> {
    return await this.uploads.sendFile(input);
  }

  /**
   * Delete one attachment of one `send_file` delivery (D115).
   *
   * C1-i 第一刀：实现搬到 `uploads-service.ts`（`UploadsService.deleteAttachment`），这里只转发。校验顺序、
   * 墓碑写入与引用扫描都在那边，见那边的文档注释。
   */
  async deleteAttachment(input: {
    conversationId: string;
    entryId: string;
    index: number;
  }): Promise<DeleteAttachmentResult> {
    return await this.uploads.deleteAttachment(input);
  }

  /** One entry of one conversation, or `undefined` when that id is not an entry of it. */
  private async entryOf(conversation: Conversation, entryId: string): Promise<EntryRecord | undefined> {
    const numeric = Number(entryId);
    if (!Number.isSafeInteger(numeric) || numeric <= 0) return undefined;
    const page = await conversation.entries({ order: 'ascending', minEntryId: entryIdOf(entryId) }, 1, undefined, ctx);
    const first = page.items[0];
    return first && String(first.id) === String(entryId) ? first : undefined;
  }

  /** Read-only view of `bots/<id>/uploads` for the settings screen (D116). 实现见 `uploads-service.ts`。 */
  uploadsUsage(): UploadsUsage {
    return this.uploads.uploadsUsage();
  }

  /** Start the uploads sweep: first run after a short delay, then once a day (`uploads-gc.ts`). */
  startUploadsGc(firstDelayMs?: number, intervalMs?: number): void {
    this.uploads.startUploadsGc(firstDelayMs, intervalMs);
  }

  /** Run one sweep now (the scheduled one, or a test driving it directly). Never throws. */
  runUploadsGcNow(): UploadsGcResult {
    return this.uploads.runUploadsGcNow();
  }

  /**
   * P-e 后半（D180）：uploads 的保留策略一轮——先把过期 / 超配额的文件移进回收站，再物理删满 7 天的。
   *
   * 启动剪枝（`applyRetention`）只搬不删（`purge: false`）；物理删在 `MaintenanceService.runOnce` 里、
   * 当轮备份**成功之后**才跑（备份失败就跳过物理删，与 `work_items_trash` 同一条口径）。不另起定时器。
   */
  async applyUploadsRetention(
    options: { now?: number; purge?: boolean; backup?: () => Promise<void> | void } = {},
  ): Promise<UploadsRetentionResult> {
    return this.uploads.applyRetention(options);
  }


  // -------------------------------------------------------------- security
  async evaluateCall(input: EvaluationInput): Promise<Decision> {
    return this.approvals.evaluateCall(input);
  }

  async requestApproval(input: ApprovalInput): Promise<boolean> {
    return this.approvals.requestApproval(input);
  }

  decideApproval(id: string, decision: 'allow' | 'deny' | 'always'): ApprovalRequest | undefined {
    return this.approvals.decideApproval(id, decision);
  }

  listApprovals(status?: string): ApprovalRequest[] {
    return this.approvals.listApprovals(status);
  }

  /** Decline prompts that are holding a run open, so abort can reach idle. */
  private releaseApprovals(conversationId: string): void {
    this.approvals.releaseApprovals(conversationId);
  }

  private compactionTriggerDefault(): number {
    const fallback = Number(getSpec('compaction.triggerTokens')?.default ?? 400_000);
    return Number.isFinite(fallback) && fallback > 0 ? fallback : 400_000;
  }

  /**
   * The harness' single compaction policy.
   *
   * `reserveTokens` is "how much room the context must leave", so the user-facing trigger ("compact once
   * this many tokens accumulate") is its complement: `reserve = window - trigger`. The base library keys
   * `modelOverrides` by the exact `"<provider>/<modelId>"` of the agent's model ref, so each model a bot names gets
   * its own entry, built from that model's own threshold (`triggerTokensForModel`: the per-model table, else
   * the global value — never a bot-level setting, since a bot's model can change). A model no bot names
   * falls back to the most conservative entry we know, or to the legacy reserve when nothing is known.
   */
  private compactionSettings(): {
    enabled: boolean;
    reserveTokens: number;
    keepRecentTokens: number;
    backgroundTokens: number;
    modelOverrides: Record<string, { reserveTokens: number }>;
  } {
    const bots = this.store.listBots();
    // One policy for the harness: the global block as stored. Per-model thresholds below turn the
    // user-facing `triggerTokens` into the reserve the base library wants; there is no bot level any more.
    const global = loadCompactionSettings();

    const perModel = new Map<string, { window: number; trigger: number }>();
    for (const bot of bots) {
      const ref = bot.model ?? this.models.defaultModelRef();
      if (!ref) continue;
      const window = this.models.contextWindow(ref);
      // Unknown window: no guess, the global fallback covers it.
      if (!window || window <= 0) continue;
      const key = `${ref.provider}/${ref.modelId}`;
      if (perModel.has(key)) continue; // already seen: the trigger belongs to the model, not the bot
      perModel.set(key, { window, trigger: triggerTokensForModel(key) });
    }

    const modelOverrides: Record<string, { reserveTokens: number }> = {};
    for (const [key, entry] of perModel) {
      modelOverrides[key] = { reserveTokens: reserveFromTrigger(entry.trigger, entry.window) };
    }

    const known = [...perModel.values()];
    const reserveTokens =
      known.length > 0
        ? reserveFromTrigger(
            Math.min(...known.map((entry) => entry.trigger)),
            Math.min(...known.map((entry) => entry.window)),
          )
        : global.reserveTokens;

    return { ...global, reserveTokens, modelOverrides };
  }

  /**
   * Gate a threshold compaction for this bot. Overflow and manual compaction do not come here:
   * a full window still has to compact, and a hand compact is explicit.
   * Unknown window or a failed read fails open, so a gate bug cannot trap a conversation.
   */
  async allowThresholdCompaction(conversationId: string): Promise<boolean> {
    try {
      const { bot } = await this.whoIs(conversationId);
      const policy = loadCompactionSettings();
      if (!policy.enabled) return false;
      const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) return true;
      const view = await conversation.context(ctx);
      const modelRef = bot.model ?? this.models.defaultModelRef();
      const window = this.models.contextWindow(modelRef);
      if (!window) return true;
      // The real number, not an estimate: the same provider-reported prompt tokens (input + cacheRead + cacheWrite)
      // the UI's context ring shows, read from the newest assistant entry. That includes the system prompt and the
      // tool schemas, which `JSON.stringify(messages).length / 4` never saw — the panel could show 414k against a
      // 400k trigger while this gate still believed it was below the line. Anything unreadable fails open.
      const tokens = contextTokensOfEntries(view.entries);
      if (tokens === undefined) return true;
      // Same line the harness used to decide: the current model's own threshold, capped at 90% of its window.
      const trigger = modelRef ? triggerTokensForModel(`${modelRef.provider}/${modelRef.modelId}`) : this.compactionTriggerDefault();
      const capped = Math.min(trigger, Math.floor(window * 0.9));
      if (tokens > capped) return true;
      // Below the line by `backgroundTokens`: let a background compaction start early.
      if (policy.backgroundTokens > 0 && tokens > capped - policy.backgroundTokens) return true;
      return false;
    } catch (error) {
      log.warn('compaction gate failed open', error);
      return true;
    }
  }

  // ---------------------------------------------------------------- memory
  async memoryView(input: { conversationId: string; scope: MemoryScope }) {
    return await this.memoryService.memoryView(input);
  }

  async searchMemory(input: {
    conversationId: string;
    query: string;
    scope: 'all' | 'memory' | 'conversations';
    limit?: number;
    /** Only hits newer than this (epoch ms), from `memory_search`'s `since`. */
    since?: number;
    /**
     * Who asked: the `memory_search` tool or the UI's `/api/memory-search`. Recorded in the audit row, because
     * "did the bot check memory before dispatching" is only answerable if a bot's own search is distinguishable
     * from a user poking the search box (D47). Required — a default would mislabel one of the two callers.
     */
    via: 'tool' | 'http';
  }): Promise<string> {
    return await this.memoryService.searchMemory(input);
  }

  /**
   * Expand a search hit: a window of another conversation's transcript around one entry (M-b).
   *
   * 实现搬进 `memory/service.ts`（M-g）；按 entry 范围读的做法一字未改。
   */
  async sessionRead(input: {
    conversationId: string;
    targetConversationId: string;
    aroundEntryId?: string;
    window: number;
  }): Promise<string> {
    return await this.memoryService.sessionRead(input);
  }

  /**
   * The newest user message of a conversation, read through the same `toThreadEntry` mapping the transcript uses so
   * "user" means exactly what the UI shows. A read failure is logged and treated as "no user words": the only cost of
   * an empty answer is a missing `pin`, never a failed write (M-c).
   */
  /**
   * 开发者视图的「本轮提示词」（T-i / R-18）：最近一条发给模型的用户消息正文，逐字取自转录
   * （`promptPreviewOf`，读的是 `model[0].content` —— provider 收到的那一份）。
   *
   * 三条约束：**只读**（不拼、不存、不进日志，正文本来就在转录里，每轮都要重放给模型）；拿不到就是明确空态
   * （`empty`），绝不 500；翻页有上限 —— 一条长长的工具输出后面可能压着几十条 entry，这里翻到底也只是
   * 「没有」而不是把整个会话读完。
   */
  async promptPreview(conversationId: string): Promise<PromptPreviewView> {
    const empty = (reason: 'no-round' | 'unavailable'): PromptPreviewView => ({ conversationId, at: 0, empty: reason });
    try {
      const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) return empty('unavailable');
      let cursor: Cursor | undefined;
      for (let page = 0; page < PROMPT_PREVIEW_SCAN_PAGES; page += 1) {
        const chunk = await conversation.entries({ order: 'descending' }, PROMPT_PREVIEW_PAGE, cursor, ctx);
        for (const record of chunk.items) {
          const found = promptPreviewOf(record);
          if (found) return { conversationId, ...found };
        }
        cursor = chunk.next;
        if (!cursor) break;
      }
      return empty('no-round');
    } catch (error) {
      log.warn(`reading the prompt preview of ${conversationId} failed`, error);
      return empty('unavailable');
    }
  }

  async lastUserMessage(conversationId: string): Promise<string> {
    try {
      const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) return '';
      const page = await conversation.entries({ order: 'descending' }, 20, undefined, ctx);
      for (const record of page.items) {
        const entry = this.toThreadEntry(record);
        if (entry?.role === 'user' && entry.text.trim()) return entry.text;
      }
    } catch (error) {
      log.warn(`reading the last user message of ${conversationId} failed`, error);
    }
    return '';
  }

  /**
   * Skills this bot can see: its own directory, then the user-level `~/.agents/skills`. One resolver
   * (`domain/skills.ts`) feeds the tools and the prompt index, so they cannot disagree; the scans are
   * cached per root in `domain/skills-cache.ts` (K-a), keyed by mtime, so a prompt render costs
   * `readdir + stat` instead of a `readFile` + YAML parse per skill.
   */
  listSkills(botId: string): Skill[] {
    return skillIndexCache.indexFor(botId);
  }

  /** `listSkills` plus the shadowing between the two roots, for the settings panel (`GET /api/skills/:botId`). */
  skillCatalog(botId: string): SkillCatalog & { roots: { private: string; shared: string } } {
    return { ...skillIndexCache.catalogFor(botId), roots: skillRootPaths(botId) };
  }

  readSkill(botId: string, name: string): SkillReadResult {
    return readSkillBody(this.listSkills(botId), name);
  }

  /** Files next to a `SKILL.md` (K-b). Resolved from the cached index, listed from disk on every call. */
  listSkillFiles(botId: string, name: string): SkillFileListing {
    const found = findSkill(this.listSkills(botId), name);
    if (found.ok === false) return found;
    return { ok: true, ...skillFileListing(found.skill) };
  }

  /** One helper file of a skill (K-b): same path rules as `skill_save`'s `files`, resolved before any read. */
  readSkillFile(botId: string, name: string, file: string): SkillFileReadResult {
    const found = findSkill(this.listSkills(botId), name);
    if (found.ok === false) return { ok: false, reason: found.reason, path: file };
    return readSkillHelper(found.skill, file);
  }

  /**
   * `skill_save` (K-d): write into this bot's private root only, then one `skill_events` row. Every check and
   * the disk write live in `domain/skill-save.ts`; the audit row is here because the DB is the platform's.
   * No cache call afterwards: the new `SKILL.md` moves its own mtime/size, so the index key self-heals.
   */
  saveSkill(input: SkillSaveInput & { botId: string; conversationId?: string }): SkillSaveResult {
    const { botId, conversationId, ...rest } = input;
    const result = savePrivateSkill({ botId, ...rest });
    if (result.ok === false) return result;
    const description = collapseWhitespace(rest.description ?? '').slice(0, 60);
    this.db.recordSkillEvent({
      botId,
      name: result.name,
      op: 'save',
      overwrite: !result.created,
      conversationId: conversationId ?? null,
      summary: `${result.created ? '新建' : '覆盖'}技能 ${result.name}（私有）：写入 ${result.written.join('、')}；描述「${description}」${result.overridesShared ? '；共享目录有同名技能，本 Bot 改用私有这份' : ''}`,
    });
    return result;
  }

  // ---------------------------------------------------------------- status
  botStatuses(): Record<string, 'idle' | 'busy'> {
    const statuses: Record<string, 'idle' | 'busy'> = {};
    for (const bot of this.store.listBots()) {
      statuses[bot.id] =
        this.db.countRunning(bot.id) > 0 || this.db.countRunningSchedules(bot.id) > 0 ? 'busy' : 'idle';
    }
    return statuses;
  }

  // --------------------------------------------------------- scheduled tasks
  listScheduledTasks(botId?: string): ScheduledTask[] {
    return this.scheduler.list(botId);
  }

  getScheduledTask(id: string): ScheduledTask | undefined {
    return this.scheduler.get(id);
  }

  listScheduledTaskRuns(scheduleId: string, limit = 30): ScheduledTaskRun[] {
    return this.scheduler.listRuns(scheduleId, limit);
  }

  getScheduledTaskRun(runId: string): ScheduledTaskRun | undefined {
    return this.scheduler.getRun(runId);
  }

  async createScheduledTask(
    input: CreateScheduledTaskInput,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }> {
    return this.scheduler.create(input);
  }

  async updateScheduledTask(
    id: string,
    patch: UpdateScheduledTaskPatch,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }> {
    return this.scheduler.update(id, patch, actorBotId);
  }

  pauseScheduledTask(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }> {
    return this.scheduler.pause(id, actorBotId);
  }

  resumeScheduledTask(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }> {
    return this.scheduler.resume(id, actorBotId);
  }

  triggerScheduledTaskNow(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask; run: ScheduledTaskRun } | { ok: false; message: string }> {
    return this.scheduler.triggerNow(id, actorBotId);
  }

  cancelScheduledTaskRun(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask; message: string } | { ok: false; message: string }> {
    return this.scheduler.cancelCurrentRun(id, actorBotId);
  }

  /**
   * 「让它跟进」（S-a / D151）：把一条已经直投的运行变成一次叫醒。幂等靠 `sched-notify:<runId>` 这个 requestId。
   * 卡片没写上（`notified_at` 为 null）的返回 409：没东西可跟进。
   */
  followScheduledRun(
    scheduleId: string,
    runId: string,
  ): Promise<{ ok: true } | { ok: false; status: 404 | 409 | 500; message: string }> {
    return this.scheduler.followScheduledRun(scheduleId, runId);
  }

  deleteScheduledTask(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; message: string } | { ok: false; message: string }> {
    return this.scheduler.delete(id, actorBotId);
  }

  deleteScheduledTasksForBot(botId: string): Promise<number> {
    return this.scheduler.deleteForBot(botId);
  }

  get harnessInstance(): Harness {
    return this.harness;
  }

  /**
   * R-17 段 2（D204）：删 Bot 时勾了「连同对话一起删」的级联。口径与理由见 `delete-cascade.ts` 的头注。
   *
   * 四步，顺序有意义，每一步都可重试（全部幂等）：
   *
   * 1. **算会话集**：`thread_index.bot_id` ∪ `work_items`（它执行过的会话）—— 不能在 `conversations` 上找
   *    `bot_id`，那张表没有这一列（§10.2）。
   * 2. **先标记**（`bot.db`）：标记是「同 id 重建不复活」的唯一依据，必须写在正文消失之前。
   * 3. **再摘线程索引文档**（`app.thread-index`）：权威在文档那边，走 harness 的 commit。
   * 4. **最后删正文**（`runtime.db`）：一个事务；有轮次在跑的会话进 `deferred`，这一轮不动它们。
   *    `beforeDelete` 里摘订阅与召回索引——`watch.stop()` 会读会话，不能等它没了再停。
   *
   * `createdBefore` 只给回收站过期清理用（见 {@link applyTrashRetention}）。
   */
  async purgeBotConversations(
    botId: string,
    options: { at?: number; createdBefore?: number } = {},
  ): Promise<BotPurgeResult> {
    const at = options.at ?? Date.now();
    const set = botConversationIds(this.db.db, botId, { createdBefore: options.createdBefore });
    const workItems = markWorkItemsPurged(this.db.db, {
      botId,
      conversationIds: set.conversationIds,
      at,
      createdBefore: options.createdBefore,
    });
    const threads = await this.threads.forgetThreads(set.conversationIds, at);
    const runtime = purgeRuntimeConversations({
      file: PATHS.runtimeDb,
      conversationIds: set.conversationIds,
      beforeDelete: (victims) => {
        for (const conversationId of victims) {
          this.conversations.unsubscribe(conversationId);
          this.memoryDb.forgetConversation(conversationId);
        }
      },
    });
    if (runtime.conversationIds.length > 0 || threads.rows > 0) {
      log.info(
        `删 Bot 级联 ${botId}：thread_index 标记 ${threads.rows} 行 / 文档摘掉 ${threads.entries} 条 / ` +
          `work_items 标记 ${workItems} 行 / runtime.db 删 ${runtime.conversationIds.length} 个会话`,
      );
    }
    return {
      botId,
      at,
      conversationIds: set.conversationIds,
      fromThreadIndex: set.fromThreadIndex,
      fromWorkItems: set.fromWorkItems,
      threadIndexRows: threads.rows,
      threadIndexEntries: threads.entries,
      workItems,
      runtime,
    };
  }

  /**
   * R-17 段 2（D204）：回收站过期清理时把库行一并处理（D195 第 4 条「过期随 `MaintenanceService` 清库」）。
   *
   * **按 `created_at < 条目的删除时间` 收**，不按「这个 id 现在有没有 Bot」。理由两个方向都对：
   * 同 id 重建出来的新 Bot，它的行都晚于删除时间，跟着旧条目一起清就会把**活 Bot 的对话**删掉；反过来，
   * 早于删除时间的行只可能属于被删的那一个，所以「这个 id 重建过」也不用整只跳过——跳过就等于把这批行
   * 永远留成孤儿（§10.1 的按 Bot 聚合污染就是这么来的）。
   *
   * 一条失败不影响其他条目；有会话还带着未终态的轮次时，那一条进 `blocked`，调用方（`MaintenanceService`）
   * 会把它的目录留着当重试的令牌。
   */
  async applyTrashRetention(entries: readonly TrashEntry[]): Promise<{
    ok: boolean;
    purged: number;
    blocked: string[];
    failures: string[];
  }> {
    const result: { ok: boolean; purged: number; blocked: string[]; failures: string[] } = {
      ok: true,
      purged: 0,
      blocked: [],
      failures: [],
    };
    for (const entry of entries) {
      try {
        const purge = await this.purgeBotConversations(entry.botId, {
          at: Date.now(),
          createdBefore: entry.deletedAt,
        });
        if (purge.runtime.deferred.length > 0) {
          result.blocked.push(entry.dirname);
          result.failures.push(`${entry.dirname}: ${purge.runtime.deferred.length} 个会话还有轮次在跑`);
          continue;
        }
        result.purged += 1;
      } catch (error) {
        result.ok = false;
        const message = error instanceof Error ? error.message : String(error);
        result.failures.push(`${entry.dirname}: ${message}`);
        result.blocked.push(entry.dirname);
        log.warn(`回收站：${entry.dirname} 的库行清理失败，这一轮先不删目录`, error);
      }
    }
    return result;
  }

  /**
   * P-e 前半（D176）：终态工单 / 分身的回收站。规格 `docs/archive/refactor/10-spec-phase3.md` §4。
   *
   * 两步，各自独立（一步失败不跳过另一步，也不会让 `start()` / 24 小时扫因为一行数据停住）：
   *
   * 1. **物理删**：trash 里 `trashed_at` 满 7 天的行。删之前 `VACUUM INTO` 一份 `bot.db`（留 2 份）；
   *    备份失败这一轮一条都不删（`deferred`），下一轮再试。
   * 2. **搬进 trash**：每 Bot 终态行超过 500 的溢出部分，且 `completed_at` 早于 90 天，且 harness 里不活着。
   *    harness 读不到 = 这一轮不搬（`liveHarnessTaskIds()` 抛错 → 整个 step 记失败），绝不「读不到就当没有」。
   *
   * 不碰 `routine_run`（定时运行有自己的每计划 50 条窗口），不删会话正文（`runtime.db` 没有 GC 合同）。
   */
  async applyWorkItemRetention(
    options: {
      now?: number;
      /** 注入点：harness 里还活着的任务 id。缺省读 `inspect()`；测试与 24 小时扫可以显式给。 */
      liveHarnessTaskIds?: ReadonlySet<string>;
      /** 注入点：物理删除之前的备份。缺省 `VACUUM INTO` 到 `<data>/backups/retention/`。 */
      backup?: () => Promise<void> | void;
    } = {},
  ): Promise<WorkItemRetentionResult> {
    const now = options.now ?? Date.now();
    const result: WorkItemRetentionResult = {
      ok: true,
      trashed: 0,
      purged: 0,
      deferred: 0,
      candidates: 0,
      failures: [],
    };
    const step = async (label: string, run: () => Promise<void> | void): Promise<void> => {
      try {
        await run();
      } catch (error) {
        result.ok = false;
        const message = error instanceof Error ? error.message : String(error);
        result.failures.push(`${label}: ${message}`);
        log.warn(`retention: ${label} failed`, error);
      }
    };
    // 1）物理删：只读 trash 表，不需要 harness。
    await step('workItemsTrash', async () => {
      const pruned = await pruneWorkItemTrash(this.db.db, {
        now,
        backup: options.backup ?? (() => this.backupBeforeWorkItemPurge(now)),
      });
      result.purged = pruned.removed.length;
      result.deferred = pruned.deferred;
      // 备份失败不是抛错（行还在，什么都没丢），但它是**要报出来的失败**：否则「备份一直失败、一条都没删」
      // 会在 `/health` 与日志里静静躺着。
      if (pruned.deferred > 0) {
        result.ok = false;
        result.failures.push(`workItemsTrash: 备份失败，${pruned.deferred} 条过期行这一轮没有物理删：${pruned.error ?? 'unknown'}`);
      }
    });
    // 2）搬进 trash：先按年龄 + 条数选，再按 harness 状态排。
    await step('workItemsRetention', async () => {
      const picked = selectWorkItemTrashCandidates(this.db.db, { now });
      result.candidates = picked.candidates.length;
      if (picked.candidates.length === 0) return;
      const live = options.liveHarnessTaskIds ?? (await this.liveHarnessTaskIds());
      const movable = picked.candidates.filter((row) => row.runtimeTaskId === null || !live.has(row.runtimeTaskId));
      if (movable.length === 0) return;
      const moved = moveWorkItemsToTrash(
        this.db.db,
        movable.map((row) => row.id),
        { now },
      );
      result.trashed = moved.moved.length;
      log.info(
        `retention: ${moved.moved.length} 条终态工单 / 分身移进回收站（保留 ${WORK_ITEM_TRASH_RETENTION_DAYS} 天），` +
          `涉及 ${picked.perBot.length} 个 Bot，跳过 ${picked.candidates.length - movable.length} 条 harness 仍在推进的`,
      );
    });
    return result;
  }

  /**
   * harness 里还能推进的任务 id（`LIVE_HARNESS_STATES`）。读失败就抛：调用方把整步记为失败、这一轮一条都不搬。
   *
   * 只取 id + `state.kind`，与 `staleRunningWork()` 同一份判据来源（`inspect()`），不另开一条读法。
   */
  private async liveHarnessTaskIds(): Promise<Set<string>> {
    const inspection = await this.harness.inspect(ctx);
    const live = new Set<string>();
    for (const task of inspection.tasks) {
      if ((LIVE_HARNESS_STATES as readonly string[]).includes(task.state.kind)) live.add(String(task.record.id));
    }
    return live;
  }

  /**
   * 物理删回收站行之前的那一份 `bot.db`（规格 §4：「第一次物理删除之前 `VACUUM INTO`，留最近 2 份；备份失败就跳过物理删除」）。
   *
   * 目录是 `<data>/backups/retention`：**不能**和升级备份（`backups/`，按份数留 5）或每日备份（`backups/daily`，
   * 按天数留 7）混放——`pruneBackups` 扫它拿到的整个目录，三种保留策略混在一起会互相删对方的文件。
   * 走 `backupDatabases`（`VACUUM INTO` + 子进程 `integrity_check`），与升级 / 每日备份同一条路径。
   */
  private async backupBeforeWorkItemPurge(now: number): Promise<void> {
    const report = await backupDatabases({
      dataDir: PATHS.data,
      dir: path.join(PATHS.data, 'backups', 'retention'),
      targets: ['bot.db'],
      keep: 2,
      cleanupOnFailure: true,
      now: () => now,
    });
    if (report.files.length === 0) throw new Error('bot.db 的备份文件为空，这一轮不物理删');
  }

  /**
   * Retention (D43). Three tables grow without bound and none of them is a source of truth: `memory.db`'s
   * `chunks` (a derived search index — rebuildable from the transcript), `bot.db`'s `audit` (a log) and its
   * answered `approvals` (history). Trim them once per start.
   *
   * Each step is isolated: a failing prune only warns and never aborts the start, and one bad table does not
   * skip the others. `runtime.db` is deliberately absent — it belongs to the harness, which has no GC contract.
   */
  async applyRetention(): Promise<{
    ok: boolean;
    chunks: number;
    audit: number;
    approvals: number;
    /** P-e：这一轮搬进回收站的工单 / 分身行数（`retention-trash.ts`）。 */
    workItemsTrashed: number;
    /** P-e：这一轮从回收站里物理删掉的行数。 */
    workItemsPurged: number;
    /** P-e 后半：这一轮从 `uploads/` 移进回收站的文件数。 */
    uploadsTrashed: number;
    failures: string[];
  }> {
    const result = {
      ok: true,
      chunks: 0,
      audit: 0,
      approvals: 0,
      workItemsTrashed: 0,
      workItemsPurged: 0,
      uploadsTrashed: 0,
      failures: [] as string[],
    };
    const step = (label: string, run: () => void) => {
      try {
        run();
      } catch (error) {
        result.ok = false;
        const message = error instanceof Error ? error.message : String(error);
        result.failures.push(`${label}: ${message}`);
        log.warn(`retention: pruning ${label} failed`, error);
      }
    };
    let conversations = 0;
    step('chunks', () => {
      const pruned = this.memoryDb.pruneChunks();
      result.chunks = pruned.removed;
      conversations = pruned.conversations;
    });
    step('audit', () => {
      result.audit = this.db.pruneAudit();
    });
    step('approvals', () => {
      result.approvals = this.db.pruneTerminalApprovals();
    });
    let scheduleRuns = 0;
    step('scheduleRuns', () => {
      scheduleRuns = this.db.pruneScheduledTaskRuns();
    });
    // P-e（D176）：工单 / 分身的回收站。异步（要先问 harness 哪些行还活着），所以不走上面的同步 `step`；
    // 它自己内部逐步隔离（备份失败不删、harness 读不到不搬），返回的失败并进同一份 `failures`。
    const workItems = await this.applyWorkItemRetention();
    result.workItemsTrashed = workItems.trashed;
    result.workItemsPurged = workItems.purged;
    if (workItems.ok !== true) {
      result.ok = false;
      result.failures.push(...workItems.failures);
    }
    // P-e 后半（D180）：uploads 先进回收站。启动这一轮只搬不删（物理删要带当轮备份，见 `applyUploadsRetention`）。
    const uploads = await this.applyUploadsRetention({ purge: false });
    result.uploadsTrashed = uploads.trashed;
    if (uploads.ok !== true) {
      result.ok = false;
      result.failures.push(...uploads.failures);
    }
    if (result.chunks || result.audit || result.approvals || scheduleRuns) {
      log.info(
        `retention: pruned ${result.chunks} chunk(s) across ${conversations} conversation(s), ` +
          `${result.audit} audit row(s), ${result.approvals} approval(s), ${scheduleRuns} scheduled run(s)`,
      );
    }
    return result;
  }

  // 对账与看板读取（实现同 `collab-service.ts`）。
  async reconcileBoardTasks(): Promise<{ failed: number; skipped: number }> {
    return await this.collab.reconcileBoardTasks();
  }

  async reconcileSubagentRuns(): Promise<{ failed: number; skipped: number }> {
    return await this.collab.reconcileSubagentRuns();
  }

  async staleRunningWork(options: { now?: number; minAgeMs?: number; limit?: number } = {}): Promise<StaleRunningReport> {
    return await this.collab.staleRunningWork(options);
  }

  async tasks(): Promise<BoardTask[]> {
    return await this.collab.tasks();
  }


  ensureHome(botId: string): string {
    const dir = this.store.resolveCwd(this.store.requireBot(botId));
    ensureDir(dir);
    return dir;
  }
}
