import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import type { Conversation, ConversationId, Cursor, EntryRecord, Extension, Tx } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { PATHS, ensureDir } from '../config.js';
import type { BotDb, TaskQuery } from '../db.js';
import { BotDb as BotDbImpl } from '../db.js';
import { saveCompactionSettings, type CompactionPolicy } from '../domain/compaction.js';
import { builtinExtensionsDir } from '../domain/extensions-manifest.js';
import { savePluginsFile, type PluginsFile } from '../domain/plugins.js';
import { saveSecurityPolicy, type SecurityPolicy } from '../domain/security.js';
import { writeBotOverrides, writeGlobalSettings, writeModelCompaction } from '../domain/settings.js';
import type { SkillSaveInput } from '../domain/skill-save.js';
import type { SkillPromoteInput } from '../domain/skill-promote.js';
import { DomainStore } from '../domain/store.js';
import type { TrashEntry } from '../domain/trash.js';
import type { BoardTask, GlobalChange, ScheduledTask, ScheduledTaskRun } from '../domain/types.js';
import { createLogger } from '../log.js';
import { MemoryDb } from '../memory/db.js';
import type { createDmDistillTask, createMemoryDistillTask } from '../memory/distill.js';
import type { MemoryService } from '../memory/service.js';
import { MemoryStore } from '../memory/store.js';
import { resolveMemoryConfig } from '../memory/config.js';
import { closeCodemodeSandbox } from '../plugins/codemode.js';
import { PLUGIN_META, buildExtensions, refreshBrowserExtToolsIfStale } from '../plugins/index.js';
import { closeAllAcpClients } from './acp-manager.js';
import { closeAllMcpClients, initMcp } from './mcp-manager.js';
import type { ActivityFeed } from './activity-feed.js';
import type { ApprovalInput, ApprovalsController, Decision, EvaluationInput } from './approvals.js';
import type { CollabService, ReportToUserInput } from './collab-service.js';
import { shareWorkspace as shareWorkspaceImpl, type WorkspaceShareInput, type WorkspaceShareResult } from './workspace-share.js';
import type { CompactionGate } from './compaction-gate.js';
import type { ConversationService, ThreadSubscription } from './conversation-service.js';
import { EnvironmentsPool as EnvironmentsPoolImpl, type EnvironmentsPool } from './environments-pool.js';
import { EventBus, type DmActivity } from './events.js';
import { ExtensionHostService } from './extension-host.js';
import { ExtensionAuthoringService } from './extension-authoring.js';
import type { BackgroundJobService } from './background-jobs.js';
import type { BrowserExtRelay } from './browser-ext-relay.js';
import type { FollowUpService } from './followups.js';
import { CardHoldService } from './card-hold.js';
import { conversationIdOf, entryIdOf } from '../domain/conversation-id.js';
import type { LiveStateView, PromptPreviewView, ThreadEntry, ThreadListener, createLiveView } from './live-view.js';
import type { createMigrations } from './migrations.js';
import { ModelManager } from './models.js';
import {
  acquirePlatformLock,
  buildExtensionConversationContext,
  createPlatformThreads,
  createPluginRegistry,
  createTaskDefinitions,
  installFollowUpTask,
  installTaskDefinitions,
  openPlatformHarness,
  recoverFromStorageFailure,
  runBootRepairs,
} from './platform-boot.js';
import {
  acceptEnvironmentHostKey as acceptEnvironmentHostKeyImpl,
  appendJournal as appendJournalImpl,
  closeEnvironmentConnection as closeEnvironmentConnectionImpl,
  enqueueDmDistill as enqueueDmDistillImpl,
  evaluatePlatformCall as evaluatePlatformCallImpl,
  forgetEnvironmentHostKey as forgetEnvironmentHostKeyImpl,
  lastUserMessage as lastUserMessageImpl,
  listSkillFiles as listSkillFilesImpl,
  listSkills as listSkillsImpl,
  probeEnvironment as probeEnvironmentImpl,
  promoteSkill as promoteSkillImpl,
  promptPreview as promptPreviewImpl,
  readSkill as readSkillImpl,
  readSkillFile as readSkillFileImpl,
  saveSkill as saveSkillImpl,
  scanEnvironmentHostKey as scanEnvironmentHostKeyImpl,
  skillCatalog as skillCatalogImpl,
} from './platform-facets.js';
import { buildPluginServices } from './platform-services.js';
import { createPlatformCollaborators } from './platform-wiring.js';
import type { RetentionService } from './retention-service.js';
import type { RiskClassifier } from './risk-classifier.js';
import type { RuntimeLock } from './runtime-lock.js';
import type { CreateScheduledTaskInput, SchedulerService, UpdateScheduledTaskPatch } from './scheduler.js';
import type { SecretRequests } from './secret-requests.js';
import type { PluginServices } from './services.js';
import type { StopAll } from './stop-all.js';
import { DecodeTimingStore } from './stream-timing.js';
import { TOPIC_MAX_RECORDS, TRANSCRIPT_LIMIT, type ThreadQuery } from './thread-query.js';
import type { ThreadService } from './threads.js';
import type { UploadsRetentionResult, UploadsService } from './uploads-service.js';
import type { UsagePost } from './usage-post.js';
import type { WebhookInboxService } from './webhooks.js';
import type { WorkService } from './work.js';
import type { WorkDecisions } from './work-decisions.js';
import { bootWorkItems } from './work-items-boot.js';
import type { WorkRuntime } from './work-runtime.js';
import type { WorkTask } from './work-task.js';
import { INDEX_QUEUE_BACKPRESSURE } from './live-view.js';

export type { DeleteAttachmentResult, UploadsRetentionResult } from './uploads-service.js';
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
export { HISTORY_PAGE_DEFAULT, HISTORY_PAGE_MAX, PROCESS_RANGE_DEFAULT, PROCESS_RANGE_MAX, TOPIC_PAGE, TOPIC_MAX_RECORDS, TOPIC_LIST_DEFAULT, TOPIC_LIST_MAX, TRANSCRIPT_LIMIT, TRANSCRIPT_WINDOW_DEFAULT, TRANSCRIPT_PAGE_MAX } from './thread-query.js';
export type { HistoryPage, Topic, TopicsPage, TopicsPageResult, TopicsResult, TranscriptPage } from './thread-query.js';
export { PROGRESS_WINDOW_MS } from './collab-service.js';
export type { ReportToUserCode, ReportToUserInput, ReportToUserResult } from './collab-service.js';
export type { WorkspaceShareCode, WorkspaceShareInput, WorkspaceShareResult } from './workspace-share.js';

const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

// Background recall seeding yields across macrotasks because NodeSqliteStorage settles reads synchronously.
const REINDEX_INITIAL_DELAY_MS = 50;
const REINDEX_THREAD_PAUSE_MS = 10;
const REINDEX_SKIP_YIELD_COUNT = 16;
const REINDEX_SKIP_BUDGET_MS = 15;
const REINDEX_QUEUE_DRAIN_TIMEOUT_MS = 5_000;
const REINDEX_QUEUE_DRAIN_POLL_MS = 20;

/** Everything the app needs on top of the Harness: domain model, task board, approvals, memory, and event stream. */
export class Platform {
  readonly store: DomainStore;
  readonly db: BotDb;
  readonly memory: MemoryStore;
  readonly memoryDb: MemoryDb;
  readonly events = new EventBus();
  readonly models = new ModelManager();
  readonly environmentsPool: EnvironmentsPool = new EnvironmentsPoolImpl(PATHS.data);
  readonly scheduler: SchedulerService;
  readonly approvals: ApprovalsController;
  readonly webhooks: WebhookInboxService;
  readonly followUps: FollowUpService;
  readonly backgroundJobs: BackgroundJobService;
  readonly browserExt: BrowserExtRelay;
  private readonly cardHold: CardHoldService;
  readonly extensionHost: ExtensionHostService;
  readonly extensionAuthoring: ExtensionAuthoringService;

  private harness!: Harness;
  private registry!: ReturnType<typeof createRegistry>;
  private extensions!: Map<string, Extension>;
  private threads!: ThreadService;
  private workTask!: WorkTask;
  private readonly workRuntime: WorkRuntime;
  /** Test-only wall clock override for `app.work` timeout checks; defaults to `Date.now()`. */
  private workClock: () => number = () => Date.now();
  private readonly stopAll: StopAll;
  private readonly compaction: CompactionGate;
  private readonly retention: RetentionService;
  private readonly usagePost: UsagePost;
  private memoryDistillTask!: ReturnType<typeof createMemoryDistillTask>;
  private dmDistillTask!: ReturnType<typeof createDmDistillTask>;
  private readonly riskClassifier: RiskClassifier;
  private storage!: Awaited<ReturnType<typeof openNodeSqliteStorage>>;
  private runtimeLock?: RuntimeLock;
  private readonly subscriptions = new Map<string, ThreadSubscription>();
  private readonly decodeTiming = new DecodeTimingStore();
  private readonly live: ReturnType<typeof createLiveView>;
  private readonly threadQuery: ThreadQuery;
  private readonly work: WorkService;
  private readonly migrations: ReturnType<typeof createMigrations>;
  private services!: PluginServices;
  private readonly uploads: UploadsService;
  private readonly conversations: ConversationService;
  private readonly collab: CollabService;
  private readonly memoryService: MemoryService;
  private readonly activityFeed: ActivityFeed;
  private readonly decisions: WorkDecisions;
  private readonly secretRequests: SecretRequests;
  private readonly runningConversations = new Map<string, string>();
  private readonly waitingConversations = new Set<string>();
  private readonly publishedBotStatuses = new Map<string, 'idle' | 'busy' | 'waiting'>();
  private stopping = false;
  private reindexCancel?: () => void;
  private eventsUnsub?: () => void;
  private globalRevision = 0;

  constructor() {
    this.store = new DomainStore();
    this.store.setChangeListener((what) => this.markGlobal(what));
    this.db = new BotDbImpl();
    this.memoryDb = new MemoryDb();
    this.memory = new MemoryStore(this.memoryDb, null, (bot) => resolveMemoryConfig(bot).limits);
    // 记忆只有一个写路径（`MemoryStore`），所以事件也只有一个发布点：谁写到盘上，谁就在这里被看见。
    // 前端据此重取用量（工作台「记忆与能力」卡片），不需要关掉侧栏再打开，也不需要轮询。
    this.memory.setWriteListener((notice) => this.events.publish({ type: 'memory', data: notice }));
    this.extensionHost = new ExtensionHostService({
      builtinExtensionsDir: builtinExtensionsDir(),
      events: this.events,
      onGlobalChange: () => this.markGlobal('extensions'),
    });
    this.extensionAuthoring = new ExtensionAuthoringService({
      host: this.extensionHost,
    });

    const c = createPlatformCollaborators({
      store: this.store,
      db: this.db,
      memory: this.memory,
      memoryDb: this.memoryDb,
      events: this.events,
      models: this.models,
      environmentsPool: this.environmentsPool,
      subscriptions: this.subscriptions,
      decodeTiming: this.decodeTiming,
      harness: () => this.harness,
      threads: () => this.threads,
      workTask: () => this.workTask,
      services: () => this.services,
      memoryDistillTask: () => this.memoryDistillTask,
      workClock: () => this.workClock(),
      whoIs: (conversationId) => this.whoIs(conversationId),
      decisionOf: (progressId) => this.decisionOf(progressId),
      entryOf: (conversation, entryId) => this.entryOf(conversation, entryId),
      ensureDmThread: (botId) => this.ensureDmThread(botId),
      enqueueDmDistill: (conversationId, reason) => this.enqueueDmDistill(conversationId, reason),
      releaseApprovals: (conversationId) => this.releaseApprovals(conversationId),
      handleLiveRunningChange: (conversationId, botId, running, waitingForUser) =>
        this.handleLiveRunningChange(conversationId, botId, running, waitingForUser),
      toThreadEntry: (record) => this.toThreadEntry(record),
      subscribe: () => { this.conversations.startCommitObserver(); return () => {}; },
      unsubscribe: (conversationId) => this.unsubscribe(conversationId),
      archiveThread: (conversationId, archived) => this.archiveThread(conversationId, archived),
      liveState: (conversationId) => this.liveState(conversationId),
      createTaskWorkerConversation: (input) => this.createTaskWorkerConversation(input),
      scheduleTaskMemoryDistill: (taskId) => this.scheduleTaskMemoryDistill(taskId),
      appendJournal: (input) => this.appendJournal(input),
      handleWorkStatusChange: (workId) => this.handleWorkStatusChange(workId),
      applyUploadsRetention: (options) => this.applyUploadsRetention(options),
      ensureHome: (botId) => this.ensureHome(botId),
      extensionToolRisk: (tool) => this.extensionHost.toolRiskOf(tool),
      onConversationReset: (conversationId) => this.extensionHost.onConversationReset(conversationId),
      clearExtensionConversation: (conversationId) => this.extensionHost.clearConversation(conversationId),
      purgeExtensionBot: (botId, conversationIds, options) =>
        this.extensionHost.purgeBotData(botId, conversationIds, options),
      extCardOf: (cardId) => this.extensionHost.db.getCard(cardId),
      entryTelemetryOf: (entryId) => this.extensionHost.db.getEntryTelemetry(entryId),
      recordEntryTelemetry: (input) => this.extensionHost.db.recordEntryTelemetry(input),
      withCardHoldDelivery: (conversationId, fn) => this.cardHold.withDelivery(conversationId, fn),
      submitPriorityInput: (conversation, draft) => this.cardHold.submitPriorityInput(conversation, draft),
    });

    this.usagePost = c.usagePost;
    this.migrations = c.migrations;
    this.approvals = c.approvals;
    this.riskClassifier = c.riskClassifier;
    this.live = c.live;
    this.threadQuery = c.threadQuery;
    this.work = c.work;
    this.uploads = c.uploads;
    this.conversations = c.conversations;
    this.cardHold = new CardHoldService({
      db: this.db,
      conversations: () => this.conversations,
      harness: () => this.harness,
      onWarning: async (conversationId, message) => {
        const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
        if (conversation) await this.conversations.writeSystemNote(conversation, message);
      },
    });
    this.activityFeed = c.activityFeed;
    this.decisions = c.decisions;
    this.secretRequests = c.secretRequests;
    this.followUps = c.followUps;
    this.backgroundJobs = c.backgroundJobs;
    this.browserExt = c.browserExt;
    this.webhooks = c.webhooks;
    this.collab = c.collab;
    this.memoryService = c.memoryService;
    this.scheduler = c.scheduler;
    this.workRuntime = c.workRuntime;
    this.stopAll = c.stopAll;
    this.compaction = c.compaction;
    this.retention = c.retention;

    this.eventsUnsub = this.events.subscribe((event) => {
      if (event.type === 'task') this.emitBotStatusIfChanged(event.data.toBotId);
      else if (event.type === 'schedule') this.emitBotStatusIfChanged(event.data.botId);
    });
  }

  // -------------------------------------------------------------- environments
  async scanEnvironmentHostKey(envId: string) { return await scanEnvironmentHostKeyImpl(this.environmentsPool, envId); }
  async acceptEnvironmentHostKey(envId: string, lines: readonly string[]) { return await acceptEnvironmentHostKeyImpl(this.environmentsPool, envId, lines); }
  async forgetEnvironmentHostKey(envId: string): Promise<void> { await forgetEnvironmentHostKeyImpl(this.environmentsPool, envId); }
  async probeEnvironment(envId: string) { return await probeEnvironmentImpl(this.environmentsPool, envId); }
  closeEnvironmentConnection(envId: string): void { closeEnvironmentConnectionImpl(this.environmentsPool, envId); }

  // -------------------------------------------------------------- global events & settings
  markGlobal(what: GlobalChange): void {
    this.globalRevision += 1;
    this.events.publish({ type: 'global', data: { what, revision: this.globalRevision } });
  }
  saveGlobalSettings(values: Record<string, unknown>): void { writeGlobalSettings(values); refreshBrowserExtToolsIfStale({ extensions: this.extensions, registry: this.registry, services: this.services }); this.markGlobal('settings'); }
  saveCompactionSettings(policy: CompactionPolicy): CompactionPolicy { const s = saveCompactionSettings(policy); this.markGlobal('settings'); return s; }
  saveModelCompaction(patch: Record<string, number | null>): Record<string, number> { const s = writeModelCompaction(patch); this.markGlobal('settings'); return s; }
  savePlugins(file: PluginsFile): PluginsFile { savePluginsFile(file); this.markGlobal('settings'); return file; }
  saveSecurity(policy: SecurityPolicy): void { saveSecurityPolicy(policy); this.markGlobal('settings'); }
  saveBotOverrides(botId: string, patch: Record<string, unknown>): Record<string, unknown> { const s = writeBotOverrides(botId, patch); this.markGlobal('bots'); return s; }
  async flushReceiptBatches(options?: { readonly now?: number }): Promise<void> { await this.workRuntime.flushReceiptBatches(options); }
  async sweepReceiptsOnce() { return this.workRuntime.sweepReceiptsOnce(); }

  // ------------------------------------------------------------------ boot
  /** Boot order is a hard constraint; step bodies live in `platform-boot.ts`. */
  async start(): Promise<void> {
    this.runtimeLock = await acquirePlatformLock();
    bootWorkItems(this.db.db, { dataDir: PATHS.data, log: (line) => log.info(line) });
    await this.models.init();
    this.extensions = buildExtensions(this.buildServices());
    this.services = this.buildServices();
    await initMcp();

    this.registry = createPluginRegistry(this.extensions);
    const tasks = createTaskDefinitions({
      db: this.db,
      store: this.store,
      memory: this.memory,
      memoryDb: this.memoryDb,
      models: this.models,
      harness: () => this.harness,
    });
    this.memoryDistillTask = tasks.memoryDistillTask;
    this.dmDistillTask = tasks.dmDistillTask;
    this.workTask = this.workRuntime.buildWorkTask();
    installTaskDefinitions(this.registry, [
      this.memoryDistillTask,
      this.dmDistillTask,
      this.workTask,
      this.scheduler.routineTask,
      this.cardHold.task,
    ]);
    installFollowUpTask(this.registry, this.followUps.followUpTask);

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
        decodeTiming: this.decodeTiming,
      },
      ctx,
    );
    this.threads = createPlatformThreads({
      harness: this.harness,
      store: this.store,
      memory: this.memory,
      extensions: this.extensions,
      models: this.models,
      db: this.db,
      userExtensions: this.extensionHost,
    });
    // Prime ThreadService.botIds from bot.db before resuming durable tasks so commit observer resolves botId immediately.
    await this.threads.threads();
    await this.extensionHost.start({
      registry: this.registry,
      harness: () => this.harness,
      botIdOf: (conversationId) => this.threads.botIdOf(conversationId),
      botExists: (botId) => Boolean(this.store.getBot(botId)),
      whoIs: (conversationId) => this.whoIs(conversationId),
      conversationContextOf: (conversationId) =>
        buildExtensionConversationContext(
          { harness: this.harness, store: this.store, db: this.db, threads: this.threads },
          conversationId,
          ctx,
        ),
    });
    this.conversations.startCommitObserver();
    // Reconcile pre-boot orphans before harness.resume() so resumed/new jobs aren't marked interrupted.
    await this.backgroundJobs.reconcileStaleOnBoot();
    this.harness.resume();
    await runBootRepairs({
      threads: this.threads,
      db: this.db,
      memory: this.memory,
      memoryDb: this.memoryDb,
      migrateLegacyConfig: () => this.migrations.migrateLegacyConfig(),
      migrateLegacyTeamsDir: () => this.migrations.migrateLegacyTeamsDir(),
      migrateLegacyWorkspaces: () => this.migrations.migrateLegacyWorkspacesToHome(),
      reindexThreads: () => this.reindexThreads(),
    });
    await this.collab.reconcileBoardTasks();
    await this.collab.reconcileSubagentRuns();
    await this.scheduler.reconcileScheduledTasks();
    await this.followUps.reconcileFollowUps();
    await this.backgroundJobs.deliverBootInterruptions();
    await this.applyRetention();
    this.scheduler.start();
    this.webhooks.start();
    // 升级首启的最后一道保险：这里抛出去就是「不 listen、`/health` 挂」。对账内部已逐行兜住，
    // 外面再包一层，保证任何异常都只是日志 + 下次启动重试，绝不影响启动。
    try {
      await this.workRuntime.reconcileLegacyReceipts();
    } catch (error) {
      log.warn('升级遗留回执对账失败，剩余行留待下次启动重试', error);
    }
    this.workRuntime.startClocks();
    this.startUploadsGc();

    this.harness.closed.then((end) => {
      if (end.kind !== 'failed') return;
      log.error('harness failed', end.error);
      recoverFromStorageFailure(end.error);
    });
    log.info('platform ready');
  }

  async reloadModels(): Promise<void> { await this.models.reload(); }

  async stop(): Promise<void> {
    this.stopping = true;
    this.reindexCancel?.();
    this.reindexCancel = undefined;
    this.eventsUnsub?.();
    this.eventsUnsub = undefined;
    this.runningConversations.clear();
    this.waitingConversations.clear();
    this.publishedBotStatuses.clear();
    await this.backgroundJobs.stopAllOnShutdown();
    this.environmentsPool.closeAll();
    this.scheduler.stop();
    this.followUps.stop();
    await this.webhooks.stop();
    this.workRuntime.stopClocks();
    this.uploads.stop();
    this.conversations.stopCommitObserver();
    for (const subscription of this.subscriptions.values()) subscription.stop();
    this.subscriptions.clear();
    this.live.clearContextTokens();
    // Bounded 10s flush (`PI_BOT_INDEX_STOP_FLUSH_MS`): leftovers stay queued & un-watermarked for next boot.
    try { this.live.flushIndexNow(); } catch (error) { log.warn('flush index on stop failed', error); }
    try { await this.extensionHost.stop(); } catch (error) { log.warn('extension host stop failed', error); }
    try { await this.harness?.close(ctx); await this.storage?.close(ctx); } catch (error) { log.warn('shutdown error', error); }
    this.db.close();
    this.memoryDb.close();
    await closeAllMcpClients();
    await closeAllAcpClients();
    await closeCodemodeSandbox(this.extensions?.get('codemode'));
    this.runtimeLock?.release();
  }

  get threadService(): ThreadService { return this.threads; }

  private buildServices(): PluginServices {
    return buildPluginServices({
      platform: this,
      store: this.store,
      db: this.db,
      memory: this.memory,
      events: this.events,
      environmentsPool: this.environmentsPool,
      models: this.models,
      work: this.work,
      collab: this.collab,
      usagePost: this.usagePost,
      secretRequests: this.secretRequests,
      followUps: this.followUps,
      backgroundJobs: this.backgroundJobs,
      browserExt: this.browserExt,
      deferApproval: (input) => this.approvals.deferApproval(input),
      waitForApprovalDecision: (approvalId, opts) => this.approvals.waitForDecision(approvalId, opts),
      releaseApprovals: (conversationId) => this.approvals.releaseApprovals(conversationId),
      knownPlugins: PLUGIN_META,
      extensionAuthoring: this.extensionAuthoring,
      threads: () => this.threads,
      harness: () => this.harness,
    });
  }

  async scheduleTaskMemoryDistill(taskId: string): Promise<void> { return await this.memoryService.scheduleTaskMemoryDistill(taskId); }
  appendJournal(input: { botId: string; text: string; src: string; onceKey?: string }): boolean { return appendJournalImpl(this.memoryDb, input); }
  async enqueueDmDistill(conversationId: string, reason: 'compact' | 'reset'): Promise<void> {
    await enqueueDmDistillImpl(
      { harness: this.harness, store: this.store, memoryDb: this.memoryDb, dmDistillTask: this.dmDistillTask, knownPlugins: PLUGIN_META },
      conversationId,
      reason,
    );
  }

  // -------------------------------------- conversations (`conversation-service.ts`)
  async whoIs(...args: Parameters<ConversationService['whoIs']>) { return await this.conversations.whoIs(...args); }
  async initThread(tx: Tx, conversationId: ConversationId, init: Parameters<ConversationService['initThread']>[2]): Promise<void> { return await this.conversations.initThread(tx, conversationId, init); }
  async ensureDmThread(botId: string): Promise<Conversation> {
    const dm = await this.conversations.ensureDmThread(botId);
    // Remember botId immediately for synchronous recall indexing & bot_status via global commit observer.
    this.live.rememberBot(String(dm.id), botId);
    this.conversations.startCommitObserver();
    return dm;
  }
  async createTaskWorkerConversation(input: Parameters<ConversationService['createTaskWorkerConversation']>[0]) { return await this.conversations.createTaskWorkerConversation(input); }
  async listThreads(botId?: string) { return await this.conversations.listThreads(botId); }
  async thread(conversationId: string) { return await this.conversations.thread(conversationId); }
  async dmActivities(limit = 30): Promise<DmActivity[]> {
    const [rows, marks] = await Promise.all([this.conversations.dmActivities(limit), Promise.resolve(this.db.listReadWatermarks())]);
    return rows.map((row) => { const readSeq = marks[row.botId]; return readSeq === undefined ? row : { ...row, readSeq }; });
  }
  async archiveThread(conversationId: string, archived: boolean): Promise<void> { return await this.conversations.archiveThread(conversationId, archived); }
  async refreshMemory(conversationId: string): Promise<void> { await this.threads.refreshMemory(conversationId); }
  async resetThread(conversationId: string, handoff?: string): Promise<void> {
    const botId = this.threads?.botIdOf(conversationId);
    await this.conversations.resetThread(conversationId, handoff);
    if (botId) this.collab.resetBotMessageStreak(botId);
  }
  async updateTodos(conversationId: string, input: Parameters<ConversationService['updateTodos']>[1]) { return await this.conversations.updateTodos(conversationId, input); }
  async sendUserMessage(input: Parameters<ConversationService['sendUserMessage']>[0]) {
    const res = await this.conversations.sendUserMessage(input);
    this.collab.resetBotMessageStreak(input.botId);
    return res;
  }
  async abortThread(conversationId: string): Promise<void> { return await this.conversations.abortThread(conversationId); }
  async isBotDm(botId: string, conversationId: string): Promise<boolean> { return await this.conversations.isBotDm(botId, conversationId); }
  async previewStopAll(botId: string, conversationId: string) { return await this.stopAll.previewStopAll(botId, conversationId); }
  async stopAllWork(botId: string, options: Parameters<StopAll['stopAllWork']>[1]) { return await this.stopAll.stopAllWork(botId, options); }
  async steerQueueItem(conversationId: string, submissionId: string): Promise<boolean> { return await this.conversations.steerQueueItem(conversationId, submissionId); }
  async interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean> { return await this.conversations.interruptQueueItem(conversationId, submissionId); }
  async beginEditQueueItem(conversationId: string, submissionId: string) { return await this.conversations.beginEditQueueItem(conversationId, submissionId); }
  async reinsertQueueItem(input: Parameters<ConversationService['reinsertQueueItem']>[0]) { return await this.conversations.reinsertQueueItem(input); }
  async editQueueItem(conversationId: string, submissionId: string, text: string, options?: Parameters<ConversationService['editQueueItem']>[3]): Promise<boolean> { return await this.conversations.editQueueItem(conversationId, submissionId, text, options); }
  async cancelQueueItem(conversationId: string, submissionId: string): Promise<boolean> { return await this.conversations.cancelQueueItem(conversationId, submissionId); }
  /** 清掉「编辑中的排队消息」服务端留底（N1）：用户选择保留在输入框 / 放弃时调用。 */
  async clearQueueEditDraft(conversationId: string): Promise<boolean> { return await this.conversations.clearQueueEditDraft(conversationId); }
  async transcript(conversationId: string, limit = TRANSCRIPT_LIMIT): Promise<ThreadEntry[]> { return await this.conversations.transcript(conversationId, limit); }
  async transcriptWindow(conversationId: string, limit = TRANSCRIPT_LIMIT, options?: { sliceBySeq?: boolean; unit?: 'entry' | 'visible' }) { return await this.conversations.transcriptWindow(conversationId, limit, options); }
  async transcriptForTask(conversationId: string, boardTaskId: string, limit = 200): Promise<ThreadEntry[]> { return await this.conversations.transcriptForTask(conversationId, boardTaskId, limit); }
  taskConversationId(conversationId: string, boardTaskId: string): string { return this.conversations.taskConversationId(conversationId, boardTaskId); }
  async transcriptPage(conversationId: string, options: { limit: number; cursor?: Cursor; unit?: 'entry' | 'visible' }) { return await this.conversations.transcriptPage(conversationId, options); }
  async topicStartSeq(conversationId: string): Promise<number | null> { return await this.conversations.topicStartSeq(conversationId); }
  async specEntry(conversationId: string, boardTaskId?: string, requestedConversationId?: string): Promise<ThreadEntry | null> { return await this.conversations.specEntry(conversationId, boardTaskId, requestedConversationId); }
  async cursorBefore(conversationId: string, entryId: string): Promise<Cursor | null> { return await this.conversations.cursorBefore(conversationId, entryId); }
  async historyPage(conversationId: string, options: { limit: number; cursor?: Cursor; around?: string; range?: { fromSeq: number; toSeq: number } }) { return await this.conversations.historyPage(conversationId, options); }
  async topics(conversationId: string, maxRecords?: number) { return await this.conversations.topics(conversationId, maxRecords); }
  async topicsPage(conversationId: string, options: { limit?: number; cursor?: string; maxRecords?: number; q?: string } = {}) { return await this.conversations.topicsPage(conversationId, options); }
  async liveState(conversationId: string): Promise<LiveStateView> { return await this.conversations.liveState(conversationId); }
  unsubscribe(conversationId: string): void { this.conversations.unsubscribe(conversationId); }
  subscribe(conversationId: string, listener?: ThreadListener): () => void { return this.conversations.subscribe(conversationId, listener); }
  private toThreadEntry(record: EntryRecord): ThreadEntry | undefined { return this.live.toThreadEntry(record); }

  private waitForReindexSlot(delayMs: number): Promise<boolean> {
    if (this.stopping) return Promise.resolve(false);
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cancel = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (this.reindexCancel === cancel) this.reindexCancel = undefined;
        resolve(false);
      };
      this.reindexCancel = cancel;
      timer = setTimeout(() => {
        timer = undefined;
        if (this.reindexCancel === cancel) this.reindexCancel = undefined;
        resolve(!this.stopping);
      }, delayMs);
      timer.unref?.();
    });
  }

  /**
   * Keep the chunk queue under its cap while seeding: without this the cold reindex enqueues ~30k entries faster
   * than the 25-chunks-per-tick drain retires them (941MB RSS peak), and `INDEX_QUEUE_MAX` starts dropping.
   */
  private async drainIndexQueueBeforeSeeding(): Promise<void> {
    if (this.live.indexQueueStats().pending <= INDEX_QUEUE_BACKPRESSURE) return;
    const started = Date.now();
    while (
      !this.stopping &&
      this.live.indexQueueStats().pending > INDEX_QUEUE_BACKPRESSURE &&
      Date.now() - started < REINDEX_QUEUE_DRAIN_TIMEOUT_MS
    ) {
      if (!(await this.waitForReindexSlot(REINDEX_QUEUE_DRAIN_POLL_MS))) return;
    }
  }

  private async reindexThreads(): Promise<void> {
    try {
      this.conversations.startCommitObserver();
      const threads = await this.threads.threads();
      for (const thread of threads) {
        this.live.rememberBot(thread.conversationId, thread.botId);
      }
      // Yield via macrotask before scanning threads so httpServer.listen() and /health are never starved.
      if (!(await this.waitForReindexSlot(REINDEX_INITIAL_DELAY_MS))) return;
      let scanned = 0;
      let skipped = 0;
      let skippedSinceYield = 0;
      let sliceStart = performance.now();
      for (let i = 0; i < threads.length && !this.stopping; i += 1) {
        const outcome = await this.conversations.seedThreadIndex(threads[i]!.conversationId, this.memoryDb);
        if (outcome === 'scanned') scanned += 1;
        else skipped += 1;
        if (i + 1 >= threads.length) break;
        if (outcome === 'scanned') {
          await this.drainIndexQueueBeforeSeeding();
          if (!(await this.waitForReindexSlot(REINDEX_THREAD_PAUSE_MS))) return;
          skippedSinceYield = 0;
          sliceStart = performance.now();
        } else {
          skippedSinceYield += 1;
          if (skippedSinceYield >= REINDEX_SKIP_YIELD_COUNT || performance.now() - sliceStart >= REINDEX_SKIP_BUDGET_MS) {
            if (!(await this.waitForReindexSlot(0))) return;
            skippedSinceYield = 0;
            sliceStart = performance.now();
          }
        }
      }
      if (!this.stopping) {
        log.info(
          `seeded recall index for ${threads.length} thread(s) (scanned=${scanned}, unchanged=${skipped}, on-demand subscriptions active)`,
        );
      }
    } catch (error) {
      if (!this.stopping) log.warn('background recall index seeding failed', error);
    }
  }

  // ------------------------- collaboration (`work.ts` & `collab-service.ts`)
  markTaskDriver(conversationId: string, taskId: string): void { this.work.markTaskDriver(conversationId, taskId); }
  clearTaskDriver(conversationId: string, taskId: string): void { this.work.clearTaskDriver(conversationId, taskId); }
  dispatchDepth(fromConversationId: string): number { return this.work.dispatchDepth(fromConversationId); }
  async assignTask(input: Parameters<WorkService['assignTask']>[0]) { return await this.work.assignTask(input); }
  async assignExternalTask(input: Parameters<WorkService['assignExternalTask']>[0]) { return await this.work.assignExternalTask(input); }
  async messageTask(input: Parameters<WorkService['messageTask']>[0]) { return await this.work.messageTask(input); }
  async continueTask(input: Parameters<WorkService['continueTask']>[0]) { return await this.work.continueTask(input); }
  async conversationBusy(conversationId: string): Promise<boolean> { return await this.collab.conversationBusy(conversationId); }
  async cancelTask(input: Parameters<WorkService['cancelTask']>[0]) { return await this.work.cancelTask(input); }
  async cancelSubagent(input: Parameters<CollabService['cancelSubagent']>[0]) {
    const res = await this.collab.cancelSubagent(input);
    const run = this.db.getSubagent(input.runId);
    if (run) this.emitBotStatusIfChanged(run.botId);
    return res;
  }
  async messageSubagent(input: Parameters<CollabService['messageSubagent']>[0]) { return await this.collab.messageSubagent(input); }
  async settleTasksOfDeletedBot(input: { botId: string; botName: string }): Promise<{ settled: number }> { return await this.collab.settleTasksOfDeletedBot(input); }
  updateTaskProgress(taskId: string, progress: string): void { this.work.updateTaskProgress(taskId, progress); }
  async sendBotMessage(...args: Parameters<CollabService['sendBotMessage']>) { return await this.collab.sendBotMessage(...args); }
  async sendExternalBotMessage(...args: Parameters<CollabService['sendExternalBotMessage']>) { return await this.collab.sendExternalBotMessage(...args); }
  async reportToUser(input: ReportToUserInput, options: { now?: number } = {}) { return await this.collab.reportToUser(input, options); }
  /** `share_workspace`（V-1）：一条只显示的 `app.workspace-share` entry，落在 Bot 的主对话里；逻辑在 `workspace-share.ts`。 */
  async shareWorkspace(input: WorkspaceShareInput, options: { now?: number } = {}): Promise<WorkspaceShareResult> { return await shareWorkspaceImpl({ store: this.store, harness: () => this.harness }, input, options); }
  decisionOf(...args: Parameters<WorkDecisions['decisionOf']>) { return this.decisions.decisionOf(...args); }
  async answerWorkDecision(input: Parameters<WorkDecisions['answerWorkDecision']>[0]) { return await this.decisions.answerWorkDecision(input); }
  async submitSecretRequest(input: Parameters<SecretRequests['submitSecretRequest']>[0]) { return await this.secretRequests.submitSecretRequest(input); }
  /**
   * 用户消息已经写入之后（D239）：关卡并（若本轮因此可以结束 hold）把这句新消息提到队列最前。
   * 必须在 `withDelivery` 里关卡，避免 hold 任务在答案入队前把旧队列接走。
   */
  async finalizeUserMessageCards(conversationId: string, submissionId: string): Promise<number> {
    let closed = 0;
    try {
      await this.cardHold.withDelivery(conversationId, async () => {
        closed = this.closeDecisionsAnsweredByText(conversationId);
        this.extensionHost.closeCardsOnUserMessage(conversationId);
        await this.cardHold.afterUserMessage(conversationId, submissionId);
      });
    } catch (error) {
      // 提交已经成功；关卡/排序异常不能让 HTTP 报发送失败。
      await this.cardHold.releaseWithWarning(conversationId, '消息已发送，但关闭等待卡片失败，已恢复处理队列。', error);
    }
    return closed;
  }
  closeDecisionsAnsweredByText(conversationId: string): number { return this.decisions.closeAnsweredByText(conversationId); }

  // -------------------------------------- uploads (`uploads-service.ts`)
  async sendFile(input: Parameters<UploadsService['sendFile']>[0]) { return await this.uploads.sendFile(input); }
  async deleteAttachment(input: Parameters<UploadsService['deleteAttachment']>[0]) { return await this.uploads.deleteAttachment(input); }
  private async entryOf(conversation: Conversation, entryId: string): Promise<EntryRecord | undefined> {
    const numeric = Number(entryId);
    if (!Number.isSafeInteger(numeric) || numeric <= 0) return undefined;
    const page = await conversation.entries({ order: 'ascending', minEntryId: entryIdOf(entryId) }, 1, undefined, ctx);
    const first = page.items[0];
    return first && String(first.id) === String(entryId) ? first : undefined;
  }
  uploadsUsage() { return this.uploads.uploadsUsage(); }
  startUploadsGc(firstDelayMs?: number, intervalMs?: number): void { this.uploads.startUploadsGc(firstDelayMs, intervalMs); }
  runUploadsGcNow() { return this.uploads.runUploadsGcNow(); }
  async applyUploadsRetention(options: Parameters<UploadsService['applyRetention']>[0] = {}): Promise<UploadsRetentionResult> { return this.uploads.applyRetention(options); }

  // -------------------------------------------------------------- security & compaction
  async evaluateCall(input: EvaluationInput): Promise<Decision> {
    return await evaluatePlatformCallImpl(
      { approvals: this.approvals, riskClassifier: this.riskClassifier, store: this.store, db: this.db, whoIs: (cid) => this.whoIs(cid) },
      input,
    );
  }
  async requestApproval(input: ApprovalInput): Promise<boolean> { return this.approvals.requestApproval(input); }
  async decideApproval(id: string, decision: 'allow' | 'deny' | 'always') { return await this.approvals.decideApproval(id, decision); }
  listApprovals(status?: string) { return this.approvals.listApprovals(status); }
  private releaseApprovals(conversationId: string): void { this.approvals.releaseApprovals(conversationId); }
  async allowThresholdCompaction(conversationId: string): Promise<boolean> { return await this.compaction.allowThresholdCompaction(conversationId); }

  // ---------------------------------------------------------------- memory & skills
  async memoryView(input: Parameters<MemoryService['memoryView']>[0]) { return await this.memoryService.memoryView(input); }
  async searchMemory(input: Parameters<MemoryService['searchMemory']>[0]): Promise<string> { return await this.memoryService.searchMemory(input); }
  async sessionRead(input: Parameters<MemoryService['sessionRead']>[0]): Promise<string> { return await this.memoryService.sessionRead(input); }
  async promptPreview(conversationId: string): Promise<PromptPreviewView> { return await promptPreviewImpl(this.harness, conversationId); }
  async lastUserMessage(conversationId: string): Promise<string> { return await lastUserMessageImpl(this.harness, (record) => this.toThreadEntry(record), conversationId); }
  listSkills(botId: string) { return listSkillsImpl(botId); }
  skillCatalog(botId: string) { return skillCatalogImpl(botId); }
  readSkill(botId: string, name: string) { return readSkillImpl(botId, name); }
  listSkillFiles(botId: string, name: string) { return listSkillFilesImpl(botId, name); }
  readSkillFile(botId: string, name: string, file: string) { return readSkillFileImpl(botId, name, file); }
  saveSkill(input: SkillSaveInput & { botId: string; conversationId?: string }) { return saveSkillImpl(this.db, input); }
  promoteSkill(input: SkillPromoteInput & { botId: string; conversationId?: string }) { return promoteSkillImpl(this.db, input); }

  // ---------------------------------------------------------------- status
  private botStatus(botId: string): 'idle' | 'busy' | 'waiting' {
    let waiting = false;
    for (const [conversationId, ownerBotId] of this.runningConversations) {
      if (ownerBotId !== botId) continue;
      if (!this.waitingConversations.has(conversationId)) return 'busy';
      waiting = true;
    }
    if (this.db.countRunning(botId) > 0 || this.db.countRunningSubagents(botId) > 0 || this.db.countRunningSchedules(botId) > 0) return 'busy';
    return waiting ? 'waiting' : 'idle';
  }

  private handleWorkStatusChange(workId: string): void {
    const task = this.db.getTask(workId);
    const subagent = task ? undefined : this.db.getSubagent(workId);
    const botId = task?.toBotId ?? subagent?.botId ?? this.db.getScheduledTaskRun(workId)?.botId;
    if (botId) this.emitBotStatusIfChanged(botId);
    if (subagent) this.events.publish({ type: 'subagent', data: subagent });
  }

  private emitBotStatusIfChanged(botId: string): void {
    if (this.stopping || !botId) return;
    const next = this.botStatus(botId);
    const prev = this.publishedBotStatuses.get(botId) ?? 'idle';
    if (prev === next) return;
    this.publishedBotStatuses.set(botId, next);
    this.events.publish({ type: 'bot_status', data: { botId, status: next } });
  }

  private handleLiveRunningChange(conversationId: string, botId: string | undefined, running: boolean, waitingForUser = false): void {
    if (running && waitingForUser) this.waitingConversations.add(conversationId);
    else this.waitingConversations.delete(conversationId);
    const prevBotId = this.runningConversations.get(conversationId);
    const resolvedBotId = botId || prevBotId || this.threads?.botIdOf(conversationId);
    if (running && resolvedBotId) {
      this.runningConversations.set(conversationId, resolvedBotId);
      this.emitBotStatusIfChanged(resolvedBotId);
      return;
    }
    if (!running && prevBotId !== undefined) {
      this.runningConversations.delete(conversationId);
      this.emitBotStatusIfChanged(prevBotId);
      if (!this.store.getBot(prevBotId)?.acpAgentId?.trim()) void this.usagePost(conversationId);
    } else if (!running && resolvedBotId) {
      this.emitBotStatusIfChanged(resolvedBotId);
    }
  }

  botStatuses(): Record<string, 'idle' | 'busy' | 'waiting'> {
    const statuses: Record<string, 'idle' | 'busy' | 'waiting'> = {};
    for (const bot of this.store.listBots()) statuses[bot.id] = this.botStatus(bot.id);
    return statuses;
  }

  // --------------------------------------------------------- scheduled tasks
  listScheduledTasks(botId?: string): ScheduledTask[] { return this.scheduler.list(botId); }
  getScheduledTask(id: string): ScheduledTask | undefined { return this.scheduler.get(id); }
  listScheduledTaskRuns(scheduleId: string, limit = 30): ScheduledTaskRun[] { return this.scheduler.listRuns(scheduleId, limit); }
  getScheduledTaskRun(runId: string): ScheduledTaskRun | undefined { return this.scheduler.getRun(runId); }
  async createScheduledTask(input: CreateScheduledTaskInput) { return this.scheduler.create(input); }
  async updateScheduledTask(id: string, patch: UpdateScheduledTaskPatch, actorBotId?: string) { return this.scheduler.update(id, patch, actorBotId); }
  pauseScheduledTask(id: string, actorBotId?: string) { return this.scheduler.pause(id, actorBotId); }
  resumeScheduledTask(id: string, actorBotId?: string) { return this.scheduler.resume(id, actorBotId); }
  triggerScheduledTaskNow(id: string, actorBotId?: string) { return this.scheduler.triggerNow(id, actorBotId); }
  cancelScheduledTaskRun(id: string, actorBotId?: string) { return this.scheduler.cancelCurrentRun(id, actorBotId); }
  followScheduledRun(scheduleId: string, runId: string) { return this.scheduler.followScheduledRun(scheduleId, runId); }
  deleteScheduledTask(id: string, actorBotId?: string) { return this.scheduler.delete(id, actorBotId); }
  deleteScheduledTasksForBot(botId: string): Promise<number> { return this.scheduler.deleteForBot(botId); }
  get harnessInstance(): Harness { return this.harness; }

  // --------------------------------------------------------- retention & reconcile
  async purgeBotConversations(...args: Parameters<RetentionService['purgeBotConversations']>) { return await this.retention.purgeBotConversations(...args); }
  async applyTrashRetention(entries: readonly TrashEntry[]) { return await this.retention.applyTrashRetention(entries); }
  async applyWorkItemRetention(options: Parameters<RetentionService['applyWorkItemRetention']>[0] = {}) { return await this.retention.applyWorkItemRetention(options); }
  async applyRetention() { return await this.retention.applyRetention(); }
  async reconcileBoardTasks() { return await this.work.reconcileBoardTasks(); }
  async reconcileSubagentRuns() { return await this.work.reconcileSubagentRuns(); }
  async staleRunningWork(options: { now?: number; minAgeMs?: number; limit?: number } = {}) { return await this.work.staleRunningWork(options); }
  async tasks(filter?: TaskQuery): Promise<BoardTask[]> { return await this.work.tasks(filter); }
  ensureHome(botId: string): string { const dir = this.store.resolveCwd(this.store.requireBot(botId)); ensureDir(dir); return dir; }
}
