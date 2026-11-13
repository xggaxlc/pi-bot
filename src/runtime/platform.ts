import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import type {
  Conversation,
  ConversationId,
  Cursor,
  EntryRecord,
  Extension,
  TaskId,
  Tx,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { PATHS, ensureDir } from '../config.js';
import type { IncomingFile } from '../attachments.js';
import type { OutboundCode, OutboundSourceBytes } from '../outbound-files.js';
import type { UploadsGcResult, UploadsUsage } from '../uploads-gc.js';
import { BotDb } from '../db.js';
import type { ApprovalRequest } from '../db.js';
import { bootWorkItems } from './work-items-boot.js';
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
import { promoteAuditSummary, promotePrivateSkill } from '../domain/skill-promote.js';
import type { SkillPromoteInput, SkillPromoteResult } from '../domain/skill-promote.js';
import { saveCompactionSettings } from '../domain/compaction.js';
import type { CompactionPolicy } from '../domain/compaction.js';
import { writeBotOverrides, writeGlobalSettings, writeModelCompaction } from '../domain/settings.js';
import { savePluginsFile, resolvePluginIds } from '../domain/plugins.js';
import type { PluginsFile } from '../domain/plugins.js';
import { saveSecurityPolicy } from '../domain/security.js';
import type { SecurityPolicy } from '../domain/security.js';
import { getEnvironment, type EnvironmentHostKeyRecord } from '../domain/environments.js';
import type {
  BotConfig,
  BoardTask,
  GlobalChange,
  ScheduledTask,
  ScheduledTaskRun,
  TaskStatus,
} from '../domain/types.js';
import type { WorkDecision, WorkDecisionAnswer, WorkDecisionClosedReason } from '../domain/types.js';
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
import type { BotPurgeResult } from './delete-cascade.js';
import type { TrashEntry } from '../domain/trash.js';
import type { ThreadDoc } from './docs.js';
import { EventBus } from './events.js';
import type { ActivityReason, DmActivity } from './events.js';
import { SchedulerService, type CreateScheduledTaskInput, type UpdateScheduledTaskPatch } from './scheduler.js';
import { EnvironmentsPool } from './environments-pool.js';
import { ConversationService } from './conversation-service.js';
import { UploadsService } from './uploads-service.js';
import type { DeleteAttachmentResult, UploadsRetentionResult } from './uploads-service.js';
export type { DeleteAttachmentResult, UploadsRetentionResult } from './uploads-service.js';
import { CollabService, codePoints } from './collab-service.js';
import type { ReportToUserInput, ReportToUserResult } from './collab-service.js';
import { WorkService } from './work.js';
import type { StopAllPreview, StopAllResult } from './work.js';
import type { StaleRunningReport } from './stale-work.js';
import { createSubagentTask } from './subagent.js';
import { conversationIdOf, entryIdOf } from './ids.js';
import { ModelManager } from './models.js';
import type { PluginServices } from './services.js';
import { ThreadService } from './threads.js';
import { createUsagePost, type UsagePost } from './usage-post.js';
import { createAssignmentResumeTask, createAssignmentTask } from './assignment.js';
import type { SweepOutcome } from './delivery-sweep.js';
import type { WorkTask } from './work-task.js';
import type { RuntimeLock } from './runtime-lock.js';
import { WorkRuntime } from './work-runtime.js';
import { StopAll } from './stop-all.js';
import { CompactionGate } from './compaction-gate.js';
import { RetentionService } from './retention-service.js';
import {
  acquirePlatformLock,
  createPlatformThreads,
  createPluginRegistry,
  createTaskDefinitions,
  installTaskDefinitions,
  openPlatformHarness,
  recoverFromStorageFailure,
  runBootRepairs,
} from './platform-boot.js';

const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

/** 一轮提示词的翻页：一页 50 条、最多 20 页（R-18）。工具输出能把一条输入压得很深，但不必读完整份会话。 */
const PROMPT_PREVIEW_PAGE = 50;
const PROMPT_PREVIEW_SCAN_PAGES = 20;

import type { LiveStateView, PromptPreviewView, ThreadAttachment, ThreadEntry, ThreadListener } from './live-view.js';
import { createLiveView, promptPreviewOf } from './live-view.js';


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

import { ThreadQuery, TOPIC_MAX_RECORDS, TRANSCRIPT_LIMIT } from './thread-query.js';
import type { HistoryPage, TopicsResult } from './thread-query.js';
export { HISTORY_PAGE_DEFAULT, HISTORY_PAGE_MAX, TOPIC_PAGE, TOPIC_MAX_RECORDS, TRANSCRIPT_LIMIT } from './thread-query.js';
export type { HistoryPage, Topic, TopicsResult } from './thread-query.js';
// `report_to_user` / 决定卡的契约（含校验器）随实现搬进 `collab-service.ts`（C1-i 第三刀），这里保持原来的导出面。
export { PROGRESS_WINDOW_MS } from './collab-service.js';
export type { ReportToUserCode, ReportToUserInput, ReportToUserResult } from './collab-service.js';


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
  /** `app.work` v1：工单首轮 / 续跑 / 分身 / 定时运行的唯一任务定义（G4b-wire）。`start()` 里由 `workRuntime` 建。 */
  private workTask!: WorkTask;
  /** `app.work` 的接线、送达账本、回执巡检与刷桶器：实现在 `work-runtime.ts`，`Platform` 只在启停时碰它。 */
  private readonly workRuntime: WorkRuntime;
  /** 「全部停止」的预览与执行：实现在 `stop-all.ts`。 */
  private readonly stopAll: StopAll;
  /** 压缩策略与阈值闸：实现在 `compaction-gate.ts`。 */
  private readonly compaction: CompactionGate;
  /** 删 Bot 级联 / 回收站 / 启动保留：实现在 `retention-service.ts`。 */
  private readonly retention: RetentionService;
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
    // 下面四个都是「从 Platform 原样搬出去的编排」：依赖指回 Platform 的同名方法，调用时才取（`harness` /
    // `services` / `threads` 要等 `start()`）。
    this.workRuntime = new WorkRuntime({
      db: this.db,
      store: this.store,
      events: this.events,
      scheduler: this.scheduler,
      work: this.work,
      usagePost: this.usagePost,
      harness: () => this.harness,
      services: () => this.services,
      ensureDmThread: (botId) => this.ensureDmThread(botId),
      subscribe: (conversationId) => this.subscribe(conversationId),
      createTaskWorkerConversation: (input) => this.createTaskWorkerConversation(input),
      archiveThread: (conversationId, archived) => this.archiveThread(conversationId, archived),
      releaseApprovals: (conversationId) => this.releaseApprovals(conversationId),
      liveState: (conversationId) => this.liveState(conversationId),
      scheduleTaskMemoryDistill: (taskId) => this.scheduleTaskMemoryDistill(taskId),
      appendJournal: (input) => this.appendJournal(input),
      noteWorkActivity: (workId) => this.noteWorkActivity(workId),
    });
    this.stopAll = new StopAll({
      db: this.db,
      work: this.work,
      conversations: this.conversations,
      harness: () => this.harness,
      liveState: (conversationId) => this.liveState(conversationId),
      releaseApprovals: (conversationId) => this.releaseApprovals(conversationId),
    });
    this.compaction = new CompactionGate({
      store: this.store,
      models: this.models,
      harness: () => this.harness,
      whoIs: (conversationId) => this.whoIs(conversationId),
    });
    this.retention = new RetentionService({
      db: this.db,
      memoryDb: this.memoryDb,
      harness: () => this.harness,
      threads: () => this.threads,
      unsubscribe: (conversationId) => this.conversations.unsubscribe(conversationId),
      applyUploadsRetention: (options) => this.applyUploadsRetention(options),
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
   * 现在就把到点的合并桶刷掉（测试与「停机前把窗口结掉」用）。实现在 `work-runtime.ts`。
   *
   * `now` 只给测试：e2e 用例不能真等一个 60 秒窗口；`start()` 之后正常路径由 timer 自己刷，不需要调这里。
   */
  async flushReceiptBatches(options?: { readonly now?: number }): Promise<void> {
    await this.workRuntime.flushReceiptBatches(options);
  }

  /** 现在就把回执巡检跑一次（与 `flushReceiptBatches` 对称）。实现在 `work-runtime.ts`。 */
  async sweepReceiptsOnce(): Promise<SweepOutcome> {
    return this.workRuntime.sweepReceiptsOnce();
  }

  // ------------------------------------------------------------------ boot

  /**
   * Boot order is a hard constraint, so it stays readable here; each step's body lives in `platform-boot.ts`.
   */
  async start(): Promise<void> {
    this.runtimeLock = await acquirePlatformLock();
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

    this.registry = createPluginRegistry(this.extensions);
    const tasks = createTaskDefinitions({
      services: this.services,
      db: this.db,
      store: this.store,
      memory: this.memory,
      memoryDb: this.memoryDb,
      models: this.models,
      harness: () => this.harness,
    });
    this.assignmentTask = tasks.assignmentTask;
    this.assignmentResumeTask = tasks.assignmentResumeTask;
    this.subagentTask = tasks.subagentTask;
    this.memoryDistillTask = tasks.memoryDistillTask;
    this.dmDistillTask = tasks.dmDistillTask;
    this.workTask = this.workRuntime.buildWorkTask();
    installTaskDefinitions(this.registry, [
      this.assignmentTask,
      this.assignmentResumeTask,
      this.subagentTask,
      this.memoryDistillTask,
      this.dmDistillTask,
      this.scheduler.runTask,
      this.workTask,
      this.scheduler.routineTask,
    ]);

    this.storage = await openNodeSqliteStorage(PATHS.runtimeDb);
    this.harness = await openPlatformHarness(
      this.storage,
      {
        models: this.models,
        registry: this.registry,
        store: this.store,
        events: this.events,
        environmentsPool: this.environmentsPool,
        threads: () => this.threads,
        compactionSettings: () => this.compaction.compactionSettings(),
      },
      ctx,
    );
    this.harness.resume();

    this.threads = createPlatformThreads({
      harness: this.harness,
      store: this.store,
      memory: this.memory,
      extensions: this.extensions,
      models: this.models,
      db: this.db,
    });
    await runBootRepairs({
      threads: this.threads,
      db: this.db,
      memory: this.memory,
      memoryDb: this.memoryDb,
      migrateLegacyConfig: () => this.migrations.migrateLegacyConfig(),
      migrateLegacyTeamsDir: () => this.migrations.migrateLegacyTeamsDir(),
      reindexThreads: () => this.reindexThreads(),
    });
    // A board row must never outlive the harness task behind it: two stale `running` rows already fill
    // `runtime.concurrency` and lock the bot out of new work. Idempotent; a failure here only warns.
    await this.collab.reconcileBoardTasks();
    await this.collab.reconcileSubagentRuns();
    await this.scheduler.reconcileScheduledTasks();
    // Housekeeping, not readiness: `applyRetention` never throws (it warns per step), so a full disk or a
    // locked table cannot keep the platform from starting — the same rule the reconciliation above follows.
    await this.applyRetention();
    this.scheduler.start();
    // H4 回执巡检 + H4b 刷桶器：与 `scheduler.start()` 同一段，都是「启动之后才有的钟」。
    this.workRuntime.startClocks();
    // Housekeeping again, but on a clock instead of once per boot: a long-running server would otherwise
    // never expire anything. `UploadsGc.runOnce` never throws, so this cannot take the service down.
    this.startUploadsGc();

    this.harness.closed.then((end) => {
      if (end.kind !== 'failed') return;
      log.error('harness failed', end.error);
      recoverFromStorageFailure(end.error);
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
    this.workRuntime.stopClocks();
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
      promoteSkill: (input) => platform.promoteSkill(input),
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

  /** What 「全部停止」 would stop, without touching anything. Implementation: `stop-all.ts`. */
  async previewStopAll(botId: string, conversationId: string): Promise<StopAllPreview> {
    return await this.stopAll.previewStopAll(botId, conversationId);
  }

  /** 「全部停止」(C1-c). Implementation and the full contract (G-60 `fromOwnRun` included): `stop-all.ts`. */
  async stopAllWork(botId: string, options: Parameters<StopAll['stopAllWork']>[1]): Promise<StopAllResult> {
    return await this.stopAll.stopAllWork(botId, options);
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

  /** Gate a threshold compaction for this bot. Implementation: `compaction-gate.ts`. */
  async allowThresholdCompaction(conversationId: string): Promise<boolean> {
    return await this.compaction.allowThresholdCompaction(conversationId);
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

  /** `listSkills` plus the shadowing between the three roots (D219), for the settings panel (`GET /api/skills/:botId`). */
  skillCatalog(botId: string): SkillCatalog & { roots: { private: string; shared: string; agents: string } } {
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

  /**
   * `skill_promote` (D219): copy a private skill into the instance-shared root, then one `skill_events` row
   * (op `promote`). Symmetric to `saveSkill`: every check, the backup and the write live in
   * `domain/skill-promote.ts`; only the audit row is here. Runs after the `skill.promote` approval.
   */
  promoteSkill(input: SkillPromoteInput & { botId: string; conversationId?: string }): SkillPromoteResult {
    const { botId, conversationId, ...rest } = input;
    const result = promotePrivateSkill({ botId, ...rest });
    if (result.ok === false) return result;
    this.db.recordSkillEvent({
      botId,
      name: result.name,
      // `recordSkillEvent` still types `op` as `'save'` (db.ts is out of this PR's reach); the column is TEXT.
      op: 'promote' as 'save',
      overwrite: result.replaced,
      conversationId: conversationId ?? null,
      summary: promoteAuditSummary(result),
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

  // 保留与清理（删 Bot 级联 / 回收站清库 / 工单回收站 / 启动保留）：实现在 `retention-service.ts`。
  async purgeBotConversations(
    botId: string,
    options: { at?: number; createdBefore?: number } = {},
  ): Promise<BotPurgeResult> {
    return await this.retention.purgeBotConversations(botId, options);
  }

  async applyTrashRetention(entries: readonly TrashEntry[]): Promise<Awaited<ReturnType<RetentionService['applyTrashRetention']>>> {
    return await this.retention.applyTrashRetention(entries);
  }

  async applyWorkItemRetention(
    options: Parameters<RetentionService['applyWorkItemRetention']>[0] = {},
  ): Promise<WorkItemRetentionResult> {
    return await this.retention.applyWorkItemRetention(options);
  }

  async applyRetention(): Promise<Awaited<ReturnType<RetentionService['applyRetention']>>> {
    return await this.retention.applyRetention();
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
