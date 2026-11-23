import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Conversation, EntryRecord, Harness, TaskId } from '@earendil-works/pi-durable';
import type { EntryTelemetry, ExtCardView } from '../contracts/extensions.js';
import type { BotDb } from '../db.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig, ModelRef, ThinkingLevel, WorkDecisionAnswer, WorkDecisionClosedReason } from '../domain/types.js';
import type { createMemoryDistillTask } from '../memory/distill.js';
import type { MemoryDb } from '../memory/db.js';
import type { MemoryService } from '../memory/service.js';
import { MemoryService as MemoryServiceImpl } from '../memory/service.js';
import type { MemoryStore } from '../memory/store.js';
import { ActivityFeed } from './activity-feed.js';
import { createApprovals, type ApprovalsController } from './approvals.js';
import { CollabService } from './collab-service.js';
import { CompactionGate } from './compaction-gate.js';
import { ConversationService, type ThreadSubscription } from './conversation-service.js';
import type { ThreadDoc } from './docs.js';
import type { EnvironmentsPool } from './environments-pool.js';
import type { EventBus } from './events.js';
import { FollowUpService, toFollowUpView } from './followups.js';
import { conversationIdOf } from './ids.js';
import { createLiveView, type LiveStateView, type ThreadEntry } from './live-view.js';
import { createMigrations } from './migrations.js';
import type { ModelManager } from './models.js';
import { RetentionService } from './retention-service.js';
import { RiskClassifier, createModelRiskClassifier } from './risk-classifier.js';
import { SchedulerService } from './scheduler.js';
import { SecretRequests } from './secret-requests.js';
import type { PluginServices } from './services.js';
import { StopAll } from './stop-all.js';
import type { DecodeTimingStore } from './stream-timing.js';
import { ThreadQuery } from './thread-query.js';
import type { ThreadService } from './threads.js';
import { UploadsService, type UploadsRetentionResult } from './uploads-service.js';
import { createUsagePost, type UsagePost } from './usage-post.js';
import { WebhookInboxService } from './webhooks.js';
import { WorkService } from './work.js';
import { WorkDecisions } from './work-decisions.js';
import { WorkRuntime } from './work-runtime.js';
import type { WorkTask } from './work-task.js';

const ctx: Context = BACKGROUND_CONTEXT;

export interface PlatformWiringHost {
  readonly store: DomainStore;
  readonly db: BotDb;
  readonly memory: MemoryStore;
  readonly memoryDb: MemoryDb;
  readonly events: EventBus;
  readonly models: ModelManager;
  readonly environmentsPool: EnvironmentsPool;
  readonly subscriptions: Map<string, ThreadSubscription>;
  readonly decodeTiming: DecodeTimingStore;
  harness(): Harness;
  threads(): ThreadService;
  workTask(): WorkTask;
  services(): PluginServices;
  memoryDistillTask(): ReturnType<typeof createMemoryDistillTask>;
  workClock(): number;
  whoIs(conversationId: string): Promise<{ bot: BotConfig; thread: ThreadDoc | undefined }>;
  decisionOf(progressId: string): { answeredWith?: WorkDecisionAnswer; closedReason?: WorkDecisionClosedReason } | undefined;
  entryOf(conversation: Conversation, entryId: string): Promise<EntryRecord | undefined>;
  ensureDmThread(botId: string): Promise<Conversation>;
  ensureHome(botId: string): string;
  enqueueDmDistill(conversationId: string, reason: 'compact' | 'reset'): Promise<void>;
  releaseApprovals(conversationId: string): void;
  handleLiveRunningChange(conversationId: string, botId: string | undefined, running: boolean): void;
  refreshMemory(conversationId: string): Promise<void>;
  toThreadEntry(record: EntryRecord): ThreadEntry | undefined;
  subscribe(conversationId: string): () => void;
  unsubscribe(conversationId: string): void;
  archiveThread(conversationId: string, archived: boolean): Promise<void>;
  liveState(conversationId: string): Promise<LiveStateView>;
  createTaskWorkerConversation(input: {
    botId: string;
    boardTaskId: string;
    title: string;
    depth: number;
    runtimeTaskId: TaskId;
    fresh?: boolean;
    model?: ModelRef;
    thinkingLevel?: ThinkingLevel;
  }): Promise<{ conversationId: string; created: boolean }>;
  scheduleTaskMemoryDistill(taskId: string): Promise<void>;
  appendJournal(input: { botId: string; text: string; src: string; onceKey?: string }): boolean;
  handleWorkStatusChange(workId: string): void;
  applyUploadsRetention(options?: { now?: number; purge?: boolean; backup?: () => Promise<void> | void }): Promise<UploadsRetentionResult>;
  extensionToolRisk?: (tool: string) => 'read' | 'write' | undefined;
  onConversationReset?: (conversationId: string) => void;
  clearExtensionConversation?: (conversationId: string) => void;
  purgeExtensionBot?: (botId: string, conversationIds: readonly string[], options?: { purgeBotScope?: boolean }) => void;
  extCardOf?: (cardId: string) => ExtCardView | undefined;
  entryTelemetryOf?: (
    entryId: string,
  ) => Pick<EntryTelemetry, 'ttftMs' | 'tokensPerSecond' | 'durationMs' | 'thinkingDurationMs' | 'toolCallCount'> | undefined;
  recordEntryTelemetry?: (input: {
    entryId: string;
    conversationId: string;
    ttftMs?: number;
    tokensPerSecond?: number;
    durationMs?: number;
    thinkingDurationMs?: number;
    toolCallCount?: number;
  }) => void;
}

export interface PlatformCollaborators {
  readonly usagePost: UsagePost;
  readonly migrations: ReturnType<typeof createMigrations>;
  readonly approvals: ApprovalsController;
  readonly riskClassifier: RiskClassifier;
  readonly live: ReturnType<typeof createLiveView>;
  readonly threadQuery: ThreadQuery;
  readonly work: WorkService;
  readonly uploads: UploadsService;
  readonly conversations: ConversationService;
  readonly activityFeed: ActivityFeed;
  readonly decisions: WorkDecisions;
  readonly secretRequests: SecretRequests;
  readonly followUps: FollowUpService;
  readonly webhooks: WebhookInboxService;
  readonly collab: CollabService;
  readonly memoryService: MemoryService;
  readonly scheduler: SchedulerService;
  readonly workRuntime: WorkRuntime;
  readonly stopAll: StopAll;
  readonly compaction: CompactionGate;
  readonly retention: RetentionService;
}

/** Instantiate and wire all internal collaborators for `Platform`. */
export function createPlatformCollaborators(host: PlatformWiringHost): PlatformCollaborators {
  const usagePost = createUsagePost({ db: host.db, harness: host.harness });
  const migrations = createMigrations({ store: host.store });
  const approvals = createApprovals({
    db: host.db,
    events: host.events,
    store: host.store,
    harness: host.harness,
    whoIs: host.whoIs,
    extensionToolRisk: host.extensionToolRisk,
  });
  const riskClassifier = new RiskClassifier({
    autoClassifier: createModelRiskClassifier(host.models, host.store),
  });
  let secretRequests!: SecretRequests;
  const live = createLiveView({
    store: host.store,
    models: host.models,
    memoryDb: host.memoryDb,
    threads: { botIdOf: (conversationId) => host.threads().botIdOf(conversationId) },
    decisionOf: host.decisionOf,
    secretRequestOf: (requestId) => secretRequests.secretRequestOf(requestId),
    extCardOf: host.extCardOf,
    entryTelemetryOf: host.entryTelemetryOf,
    recordEntryTelemetry: host.recordEntryTelemetry,
    decodeTiming: (message) => host.decodeTiming.getTiming(message),
    pendingFollowUpsOf: (conversationId) =>
      host.db.listFollowUps({ conversationId, status: 'pending', limit: 50 }).map(toFollowUpView),
  });
  const threadQuery = new ThreadQuery({ harness: host.harness, live });

  let collab!: CollabService;
  let activityFeed!: ActivityFeed;
  const work = new WorkService({
    db: host.db,
    store: host.store,
    events: host.events,
    models: host.models,
    get threads() {
      return host.threads();
    },
    harness: host.harness,
    workTask: host.workTask,
    whoIs: host.whoIs,
    ensureDmThread: host.ensureDmThread,
    refreshBeforeDispatch: (conversationId) => collab.refreshBeforeDispatch(conversationId),
    noteActivity: (botIds) => activityFeed.noteActivity(botIds, 'task'),
  });
  const uploads = new UploadsService({
    db: host.db,
    store: host.store,
    harness: host.harness,
    get threads() {
      return host.threads();
    },
    live,
    entryOf: host.entryOf,
  });
  const conversations = new ConversationService({
    db: host.db,
    store: host.store,
    models: host.models,
    harness: host.harness,
    get threads() {
      return host.threads();
    },
    live,
    threadQuery,
    subscriptions: host.subscriptions,
    enqueueDmDistill: host.enqueueDmDistill,
    releaseApprovals: host.releaseApprovals,
    queuedHandoffs: (conversationId) => collab.queuedHandoffs(conversationId),
    markInterruptedHandoffs: (pending) => collab.markInterruptedHandoffs(pending),
    onUnreadAppended: (conversationId) => activityFeed.noteEntryActivity(conversationId),
    onLiveRunningChange: host.handleLiveRunningChange,
    onConversationReset: host.onConversationReset,
  });
  activityFeed = new ActivityFeed({
    db: host.db,
    events: host.events,
    conversations,
    threads: host.threads,
  });
  const decisions = new WorkDecisions({
    db: host.db,
    events: host.events,
    harness: host.harness,
    entryOf: host.entryOf,
  });
  secretRequests = new SecretRequests({
    db: host.db,
    store: host.store,
    events: host.events,
    harness: host.harness,
  });
  const followUps = new FollowUpService({
    db: host.db,
    store: host.store,
    harness: host.harness,
    conversationById: async (conversationId) => await host.harness().conversation(conversationIdOf(conversationId), ctx),
    subscribe: host.subscribe,
    refreshBeforeDispatch: (conversationId) => collab.refreshBeforeDispatch(conversationId),
    onChanged: (payload) => host.events.publish({ type: 'followup', data: payload }),
  });
  const webhooks = new WebhookInboxService({
    db: host.db,
    store: host.store,
    ensureDmThread: host.ensureDmThread,
    subscribe: host.subscribe,
    refreshBeforeDispatch: (conversationId) => collab.refreshBeforeDispatch(conversationId),
  });
  collab = new CollabService({
    db: host.db,
    store: host.store,
    work,
    harness: host.harness,
    get threads() {
      return host.threads();
    },
    whoIs: (conversationId) => conversations.whoIs(conversationId),
    listThreads: (botId) => conversations.listThreads(botId),
    releaseApprovals: host.releaseApprovals,
    isInterruptingQueue: (conversationId) => conversations.isInterruptingQueue(conversationId),
  });
  const memoryService = new MemoryServiceImpl({
    store: host.store,
    memory: host.memory,
    memoryDb: host.memoryDb,
    db: host.db,
    harness: host.harness,
    memoryDistillTask: host.memoryDistillTask,
    whoIs: (conversationId) => conversations.whoIs(conversationId),
    listThreads: (botId) => conversations.listThreads(botId),
    thread: (conversationId) => host.threads().thread(conversationId),
    refreshMemory: host.refreshMemory,
    toThreadEntry: host.toThreadEntry,
  });
  const scheduler = new SchedulerService({
    db: host.db,
    store: host.store,
    events: host.events,
    harness: host.harness,
    ensureDmThread: host.ensureDmThread,
    ensureHome: host.ensureHome,
    subscribe: host.subscribe,
    unsubscribe: host.unsubscribe,
    archiveThread: host.archiveThread,
    refreshBeforeDispatch: (conversationId) => collab.refreshBeforeDispatch(conversationId),
    liveFailure: async (conversationId) => (await host.liveState(conversationId)).failure,
    createTaskWorkerConversation: host.createTaskWorkerConversation,
    workTask: host.workTask,
    abortConversation: async (conversationId) => {
      const conv = await host.harness().conversation(conversationIdOf(conversationId), ctx);
      if (conv) {
        host.releaseApprovals(conversationId);
        await conv.abort(ctx, { background: true });
      }
    },
  });
  const workRuntime = new WorkRuntime({
    db: host.db,
    store: host.store,
    events: host.events,
    scheduler,
    work,
    usagePost,
    harness: host.harness,
    services: host.services,
    ensureDmThread: host.ensureDmThread,
    subscribe: host.subscribe,
    createTaskWorkerConversation: host.createTaskWorkerConversation,
    archiveThread: host.archiveThread,
    releaseApprovals: host.releaseApprovals,
    liveState: host.liveState,
    reconfigureWorker: ({ conversationId, model, thinkingLevel }) =>
      host.threads().setThreadAgentOverrides(conversationId, { model, thinkingLevel }),
    scheduleTaskMemoryDistill: host.scheduleTaskMemoryDistill,
    appendJournal: host.appendJournal,
    noteWorkActivity: (workId) => activityFeed.noteWorkActivity(workId),
    onWorkStatusChange: host.handleWorkStatusChange,
    now: host.workClock,
  });
  const stopAll = new StopAll({
    db: host.db,
    work,
    conversations,
    harness: host.harness,
    liveState: host.liveState,
    releaseApprovals: host.releaseApprovals,
    cancelFollowUpsForConversation: (conversationId) => followUps.cancelForConversation(conversationId),
  });
  const compaction = new CompactionGate({
    store: host.store,
    models: host.models,
    harness: host.harness,
    whoIs: host.whoIs,
  });
  const retention = new RetentionService({
    db: host.db,
    memoryDb: host.memoryDb,
    harness: host.harness,
    threads: host.threads,
    unsubscribe: (conversationId) => conversations.unsubscribe(conversationId),
    applyUploadsRetention: host.applyUploadsRetention,
    deleteWebhookSecretsForBot: (botId) => webhooks.deleteSecretsForBot(botId),
    clearExtensionConversation: host.clearExtensionConversation,
    purgeExtensionBot: host.purgeExtensionBot,
  });

  return {
    usagePost,
    migrations,
    approvals,
    riskClassifier,
    live,
    threadQuery,
    work,
    uploads,
    conversations,
    activityFeed,
    decisions,
    secretRequests,
    followUps,
    webhooks,
    collab,
    memoryService,
    scheduler,
    workRuntime,
    stopAll,
    compaction,
    retention,
  };
}
