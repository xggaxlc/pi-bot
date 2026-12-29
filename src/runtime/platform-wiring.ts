import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Conversation, EntryRecord, Harness, SubmissionDraft, TaskId } from '@earendil-works/pi-durable';
import type { EntryTelemetry } from '../contracts/thread.js';
import type { BotDb } from '../db.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig, ModelRef, ThinkingLevel, WorkDecisionAnswer, WorkDecisionClosedReason } from '../domain/types.js';
import type { createMemoryDistillTask } from '../memory/distill.js';
import type { MemoryDb } from '../memory/db.js';
import type { MemoryService } from '../memory/service.js';
import { MemoryService as MemoryServiceImpl } from '../memory/service.js';
import type { MemoryStore } from '../memory/store.js';
import { ActivityFeed } from './activity-feed.js';
import { enrichApproval } from './approval-helpers.js';
import { createApprovals, type ApprovalsController } from './approvals.js';
import { createKernelToolSecurityLookups } from './approval-requester-chain.js';
import { CollabService } from './collab-service.js';
import { CompactionGate } from './compaction-gate.js';
import { ConversationService, type ThreadSubscription } from './conversation-service.js';
import { AppThread, type ThreadDoc } from '../domain/docs.js';
import type { EnvironmentsPool } from './environments-pool.js';
import type { EventBus } from './events.js';
import { BackgroundJobService } from './background-jobs.js';
import { PATHS } from '../config.js';
import { BrowserExtRelay } from './browser-ext-relay.js';
import { FollowUpService, toFollowUpView } from './followups.js';
import { SwarmService } from './swarm/index.js';
import { createSwarmActivitySubscriber } from './swarm/activity.js';
import type { SwarmAcpTurnInput, SwarmAcpTurnOutcome } from './swarm/turn-task.js';
import { conversationIdOf } from '../domain/conversation-id.js';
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
import {
  createUsagePost,
  recordAcpTurnUsage,
  recordDirectModelCallUsage,
  type UsagePost,
} from './usage-post.js';
import { WebhookInboxService } from './webhooks.js';
import { WorkService } from './work.js';
import { WorkDecisions } from './work-decisions.js';
import { patchWorkRuntimeMeta, type WorkRuntimeMetaPatch } from './work-items-mutate.js';
import { workRuntimeMetaOf } from './work-items-read.js';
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
  /** `Platform.resetThread`: a new topic, with swarms stopped first. */
  resetThread(conversationId: string): Promise<void>;
  ensureHome(botId: string): string;
  enqueueDmDistill(conversationId: string, reason: 'compact' | 'reset'): Promise<void>;
  releaseApprovals(conversationId: string): void;
  handleLiveRunningChange(conversationId: string, botId: string | undefined, running: boolean, waitingForUser?: boolean): void;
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
    modelName?: string;
    thinkingLevel?: ThinkingLevel;
  }): Promise<{ conversationId: string; created: boolean }>;
  scheduleTaskMemoryDistill(taskId: string): Promise<void>;
  appendJournal(input: { botId: string; text: string; src: string; onceKey?: string }): boolean;
  handleWorkStatusChange(workId: string): void;
  applyUploadsRetention(options?: { now?: number; purge?: boolean; backup?: () => Promise<void> | void }): Promise<UploadsRetentionResult>;
  extensionToolRisk?: (tool: string) => 'read' | 'write' | undefined;
  isKernelTool?: (tool: string) => boolean;
  kernel?: import('../kernel/host.js').PluginKernel;
  onConversationReset?: (conversationId: string) => void;
  clearTelemetryConversation?: (conversationId: string) => void;
  purgeBotPluginData?: (botId: string, conversationIds: readonly string[], options?: { purgeBotScope?: boolean }) => void;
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
  withCardHoldDelivery?(conversationId: string, fn: () => Promise<void>): Promise<void>;
  submitPriorityInput?(conversation: Conversation, draft: SubmissionDraft): Promise<void>;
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
  readonly swarms: SwarmService;
  readonly backgroundJobs: BackgroundJobService;
  readonly browserExt: BrowserExtRelay;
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
  const { toolPathArgs, isBuiltinKernelTool, kernelToolMeta, kernelToolCapability } = createKernelToolSecurityLookups(host.kernel);
  const usagePost = createUsagePost({ db: host.db, harness: host.harness });
  const migrations = createMigrations({ store: host.store });
  const approvals = createApprovals({
    db: host.db,
    events: host.events,
    store: host.store,
    harness: host.harness,
    whoIs: host.whoIs,
    extensionToolRisk: host.extensionToolRisk,
    isKernelTool: host.isKernelTool,
    kernelToolMeta,
    isBuiltinKernelTool,
    kernelToolPathArgs: (tool) => {
      const pathArgs = toolPathArgs(tool);
      if (!pathArgs) return undefined;
      const capability = kernelToolCapability(tool);
      return { pathArgs, ...(capability ? { capability } : {}) };
    },
    withCardHoldDelivery: host.withCardHoldDelivery,
    submitPriorityInput: host.submitPriorityInput,
  });
  const riskClassifier = new RiskClassifier({
    autoClassifier: createModelRiskClassifier(host.models, host.store, (report) =>
      recordDirectModelCallUsage({ db: host.db }, report),
    ),
    isKernelTool: host.isKernelTool,
    toolPathArgs,
    isBuiltinKernelTool,
  });
  let secretRequests!: SecretRequests;
  let followUps!: FollowUpService;
  const live = createLiveView({
    store: host.store,
    models: host.models,
    memoryDb: host.memoryDb,
    threads: { botIdOf: (conversationId) => host.threads().botIdOf(conversationId) },
    decisionOf: host.decisionOf,
    secretRequestOf: (requestId) => secretRequests.secretRequestOf(requestId),
    entryTelemetryOf: host.entryTelemetryOf,
    recordEntryTelemetry: host.recordEntryTelemetry,
    decodeTiming: (message) => host.decodeTiming.getTiming(message),
    pendingFollowUpsOf: (conversationId) =>
      host.db.listFollowUps({ conversationId, status: 'pending', limit: 50 }).map(toFollowUpView),
    backgroundJobsOf: (conversationId) => backgroundJobs.listVisibleJobsForConversation(conversationId),
    getEntryKindSpec: (kind) => host.kernel?.channels.getEntryKindSpec(kind),
  });
  const threadQuery = new ThreadQuery({ harness: host.harness, live, db: host.db.db });

  let collab!: CollabService;
  let activityFeed!: ActivityFeed;
  // 先声明后构造（P2）：下面的 `work` 闭包里就用到它，声明留在构造点之前不会造成 TDZ（构造期同步回调也不会炸）。
  let conversations!: ConversationService;
  let backgroundJobs!: BackgroundJobService;
  const toRunningStopAllBgJob = (job: { id: string; label: string; command: string; envId: string }) => ({
    id: job.id,
    label: job.label,
    command: job.command,
    envId: job.envId,
    status: 'running' as const,
  });
  const toCancelledStopAllBgJob = (job: { id: string; label: string; command: string; envId: string }) => ({
    id: job.id,
    label: job.label,
    command: job.command,
    envId: job.envId,
    status: 'cancelled' as const,
  });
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
    interruptQueueItem: (conversationId, submissionId) => conversations.interruptQueueItem(conversationId, submissionId),
    noteActivity: (botIds) => activityFeed.noteActivity(botIds, 'task'),
    deliverAcpTaskMessage: (input) => conversations.deliverAcpTaskMessage(input),
    abortAcpConversation: (conversationId) => conversations.abortAcpIfActive(conversationId),
    hasActiveAcpRun: (conversationId) => conversations.hasActiveAcpRun(conversationId),
    deliverAcpSubagentMessage: (input) => conversations.deliverAcpSubagentMessage(input),
    stopBackgroundJobsForConversation: async (conversationId, reason) =>
      (await backgroundJobs.stopForConversation(conversationId, reason)).map(toCancelledStopAllBgJob),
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
  let workItemBySessionStmt: ReturnType<typeof host.db.db.prepare> | undefined;
  const syncWorkSessionMeta = (
    conversationId: string,
    next: { model?: ModelRef; thinkingLevel?: ThinkingLevel; contextTokens?: number },
  ): void => {
    workItemBySessionStmt ??= host.db.db.prepare(
      `SELECT id, kind, meta, owner_bot_id, executor_bot_id FROM work_items
        WHERE session_conversation_id = ? AND kind IN ('assignment', 'subagent')
        ORDER BY created_at DESC, COALESCE(round, 1) DESC, rowid DESC
        LIMIT 1`,
    );
    const row = workItemBySessionStmt.get(conversationId) as
      | { id: unknown; kind: unknown; meta: unknown; owner_bot_id: unknown; executor_bot_id: unknown }
      | undefined;
    if (!row) return;
    const workId = String(row.id);
    const kind = String(row.kind);
    const botId = kind === 'assignment' ? String(row.executor_bot_id ?? '') : String(row.owner_bot_id ?? '');
    const isAcp = Boolean(botId && host.store.getBot(botId)?.acpAgentId?.trim());
    const existing = workRuntimeMetaOf(row.meta);
    const patch: WorkRuntimeMetaPatch = {};

    const nextModel = isAcp ? undefined : (next.model ?? existing.model);
    if (
      !isAcp &&
      next.model &&
      (next.model.provider !== existing.model?.provider || next.model.modelId !== existing.model?.modelId)
    ) {
      patch.model = next.model;
    }
    if (!isAcp && next.thinkingLevel && next.thinkingLevel !== existing.thinkingLevel) {
      patch.thinkingLevel = next.thinkingLevel;
    }
    if (next.contextTokens !== undefined) {
      const roundedTokens = Math.round(next.contextTokens);
      if (Number.isFinite(roundedTokens) && roundedTokens >= 0 && roundedTokens !== existing.contextTokens) {
        patch.contextTokens = roundedTokens;
      }
    }
    const modelChanged = patch.model !== undefined;
    if (!isAcp && nextModel && (modelChanged || existing.contextWindow === undefined)) {
      const rawWindow = host.models.contextWindow(nextModel);
      if (typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow > 0) {
        const roundedWindow = Math.round(rawWindow);
        if (roundedWindow !== existing.contextWindow) {
          patch.contextWindow = roundedWindow;
        }
      }
    }

    if (Object.keys(patch).length === 0) return;
    if (!patchWorkRuntimeMeta(host.db.db, workId, patch, Date.now())) return;
    if (kind === 'assignment') {
      const task = host.db.getTask(workId);
      if (task) host.events.publish({ type: 'task', data: task });
    } else if (kind === 'subagent') {
      const subagent = host.db.getSubagent(workId);
      if (subagent) host.events.publish({ type: 'subagent', data: subagent });
    }
  };

  conversations = new ConversationService({
    db: host.db,
    store: host.store,
    models: host.models,
    memory: host.memory,
    services: host.services,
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
    // Route receipt withdrawal/recovery through kernel plugin handlers first, then work runtime.
    recoverWithdrawnReceipt: async (requestId) => {
      const handled = await host.kernel?.channels.recoverWithdrawnReceipt(requestId);
      if (handled === 'handled') return 'handled';
      return workRuntime.recoverWithdrawnReceipt(requestId);
    },
    markWithdrawnReceipt: (requestId) => {
      if (host.kernel?.channels.markWithdrawnReceipt(requestId)) return;
      workRuntime.markWithdrawnReceipt(requestId);
    },
    clearWithdrawnReceipt: (requestId) => {
      if (host.kernel?.channels.clearWithdrawnReceipt(requestId)) return;
      workRuntime.clearWithdrawnReceipt(requestId);
    },
    onUnreadAppended: (conversationId) => activityFeed.noteEntryActivity(conversationId),
    onLiveRunningChange: (conversationId, botId, running, waitingForUser) => {
      host.handleLiveRunningChange(conversationId, botId, running, waitingForUser);
      if (!running) {
        const info = { conversationId, ...(botId ? { botId } : {}) };
        host.kernel?.lifecycle.notifyConversationRunEnded(info);
        host.kernel?.channels.handleConversationRunEnded(info);
      }
    },
    getWakeSourceHandler: (sourceKind) => host.kernel?.channels.getWakeSourceHandler(sourceKind),
    isImmutableEntryKind: (kind) => host.kernel?.channels.isImmutableEntryKind(kind) ?? false,
    isImmutableWakeSource: (sourceKind) => host.kernel?.channels.isImmutableWakeSource(sourceKind) ?? false,
    listPromptSections: (context) => host.kernel?.acp.listPromptSectionsForContext(context) ?? [],
    onConversationReset: (conversationId) => {
      swarms?.clearDmProgressNoteCache(conversationId);
      host.onConversationReset?.(conversationId);
    },
    onConversationContextTokens: (conversationId, contextTokens) =>
      syncWorkSessionMeta(conversationId, { contextTokens }),
    onConversationAgentConfig: (conversationId, config) => syncWorkSessionMeta(conversationId, config),
    onAcpTurnUsage: (report) => recordAcpTurnUsage({ db: host.db }, report),
    onFollowUpChanged: (botId, conversationId) => followUps?.notifyChanged(botId, conversationId),
    subscribe: host.subscribe,
    refreshBeforeDispatch: (conversationId) => collab.refreshBeforeDispatch(conversationId),
    activeSwarmDmNote: (conversationId) => swarms?.activeDmAntiSplitBrainNote(conversationId) ?? '',
    onConversationCompacted: (conversationId) => swarms?.clearDmProgressNoteCache(conversationId),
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
    withCardHoldDelivery: host.withCardHoldDelivery,
    submitPriorityInput: host.submitPriorityInput,
    whoIs: host.whoIs,
    deliverAcpWorkAnswer: (input) => conversations.deliverAcpWorkAnswer(input),
    // `swarm:<id>`（自动暂停卡）与 `swcoord:<id>`（协调者决定卡）共用同一 Swarm 状态投影。
    swarmStatusOf: (swarmId) => {
      const s = swarms.getSwarm(swarmId);
      if (!s) return undefined;
      if (s.status === 'completed') return 'completed';
      if (s.status === 'cancelled' || s.status === 'closing') return 'cancelled';
      return 'running';
    },
    onSwarmDecision: (swarmId, answer) => swarms.handleDecisionAnswer(swarmId, answer),
    onSwarmDecisionChanged: (swarmId) => swarms.publishUpdated(swarmId),
  });
  secretRequests = new SecretRequests({
    db: host.db,
    store: host.store,
    events: host.events,
    harness: host.harness,
    withCardHoldDelivery: host.withCardHoldDelivery,
    submitPriorityInput: host.submitPriorityInput,
    deliverAcpSecretAnswer: (input) => conversations.deliverAcpSecretAnswer(input),
  });
  followUps = new FollowUpService({
    db: host.db,
    store: host.store,
    harness: host.harness,
    conversationById: async (conversationId) => await host.harness().conversation(conversationIdOf(conversationId), ctx),
    subscribe: host.subscribe,
    refreshBeforeDispatch: (conversationId) => collab.refreshBeforeDispatch(conversationId),
    onChanged: (payload) => host.events.publish({ type: 'followup', data: payload }),
    deliverAcpFollowUpWake: (input) => conversations.deliverAcpFollowUpWake(input),
  });
  const runSwarmAcpTurn = async (input: SwarmAcpTurnInput): Promise<SwarmAcpTurnOutcome> => {
    const bot = host.store.getBot(input.botId);
    if (!bot) return { status: 'failed', text: '', error: `Bot ${input.botId} 不存在` };
    const acpAgentId = input.acpAgentId.trim();
    if (!acpAgentId) return { status: 'failed', text: '', error: `Bot ${input.botId} 未绑定 ACP 智能体` };
    const conversation = await host.harness().conversation(conversationIdOf(input.conversationId), ctx);
    if (!conversation) {
      return { status: 'failed', text: '', error: `Swarm 会话丢失: ${input.conversationId}` };
    }
    return await conversations.runAcpWorkerTurn({
      conversation,
      conversationId: input.conversationId,
      // 平台侧仍是原 Bot（botId/记忆/会话归属不变），只有外部智能体按成员的 acpAgentId 选。
      bot: { ...bot, acpAgentId },
      modelPrompt: input.modelPrompt,
      displayText: input.displayText,
      sessionKind: input.sessionKind,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.fromBotId ? { fromBotId: input.fromBotId } : {}),
      timeoutMs: input.timeoutMs,
      // Swarm 回合的 timeoutMs 是空闲超时（成员与 ACP 协调者都算，按场景而非 sessionKind 判）：有活动就续期。
      // 其它 runAcpWorker 调用（assignment / subagent / routine）传的是剩余墙钟预算，保持默认墙钟语义。
      idleTimeout: true,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.cancelOnTimeout !== undefined ? { cancelOnTimeout: input.cancelOnTimeout } : {}),
    });
  };
  const swarms = new SwarmService({
    db: host.db,
    store: host.store,
    events: host.events,
    models: host.models,
    harness: host.harness,
    threads: host.threads,
    runAcpTurn: runSwarmAcpTurn,
    // 原生回合的空闲超时续期：会话有实时输出 / 工具调用 / 用量更新 / 新条目都算一次活动。
    subscribeActivity: createSwarmActivitySubscriber((conversationId, listener) =>
      conversations.subscribe(conversationId, listener),
    ),
    // Swarm 成员中止（暂停 / 收口 / 终止成员 / stop_all）：连队列里尚未开跑的旧唤醒一起清掉，避免中止后又跑残留 wake。
    abortAcpConversation: (conversationId) => conversations.abortAcpIfActive(conversationId, { clearQueue: true }),
    deliverAcpReceipt: (input) => conversations.deliverAcpReceipt(input),
    subscribe: host.subscribe,
    releaseApprovals: host.releaseApprovals,
    cancelFollowUpsForConversation: (conversationId) => followUps.cancelForConversation(conversationId),
    stopBackgroundJobsForConversation: (conversationId, reason) =>
      backgroundJobs.stopForConversation(conversationId, reason),
    listPendingApprovals: (conversationIds) => {
      if (conversationIds.length === 0) return [];
      const idSet = new Set(conversationIds);
      return host.db
        .listApprovals('pending')
        .filter((req) => idSet.has(req.conversationId))
        .map((req) => enrichApproval(host.db, req));
    },
    isBotDm: (botId, conversationId) => conversations.isBotDm(botId, conversationId),
    now: host.workClock,
    activityCategoryOf: (tool) => host.kernel?.harness.toolActivityCategoryOf(tool) ?? host.kernel?.acp.toolActivityCategoryOf(tool),
  });
  backgroundJobs = new BackgroundJobService({
    db: host.db,
    store: host.store,
    environmentsPool: host.environmentsPool,
    conversationById: async (conversationId) => await host.harness().conversation(conversationIdOf(conversationId), ctx),
    snapshotThread: async (conversationId) => await host.harness().snapshot(AppThread, conversationIdOf(conversationId), ctx),
    subscribe: host.subscribe,
    refreshBeforeDispatch: (conversationId) => collab.refreshBeforeDispatch(conversationId),
    onChanged: (payload) => host.events.publish({ type: 'bg_job', data: payload }),
    // 外部智能体任务重启后没有可接管的进程，只有可能残留的热会话：按行里的 agent/session 驱逐掉。
    // 延迟 import：只有启动对账碰到 acp 行才会拉入整个 ACP 运行时。
    evictAcpSession: async (agentId, sessionId) => {
      const { globalAcpManager } = await import('./acp-manager.js');
      await globalAcpManager.evictSession(agentId, sessionId);
    },
  });
  const browserExt = new BrowserExtRelay({ tokensFile: PATHS.browserExtTokens });
  const webhooks = new WebhookInboxService({
    db: host.db,
    store: host.store,
    ensureDmThread: host.ensureDmThread,
    subscribe: host.subscribe,
    refreshBeforeDispatch: (conversationId) => collab.refreshBeforeDispatch(conversationId),
    deliverAcpWebhookBatch: (input) => conversations.deliverAcpWebhookBatch(input),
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
    swarmByWorkConversation: (conversationId) => {
      const row = host.db.swarmByWorkConversation(conversationId);
      return row
        ? { id: row.id, coordinatorConversationId: row.coordinatorConversationId, status: row.status }
        : undefined;
    },
    onSwarmDecisionChanged: (swarmId) => swarms.publishUpdated(swarmId),
    releaseApprovals: host.releaseApprovals,
    isInterruptingQueue: (conversationId) => conversations.isInterruptingQueue(conversationId),
    hasActiveAcpRun: (conversationId) => conversations.hasActiveAcpRun(conversationId),
    deliverAcpBotMessage: (input) => conversations.deliverAcpBotMessage(input),
  });
  const memoryService = new MemoryServiceImpl({
    memory: host.memory,
    memoryDb: host.memoryDb,
    db: host.db,
    harness: host.harness,
    memoryDistillTask: host.memoryDistillTask,
    whoIs: (conversationId) => conversations.whoIs(conversationId),
    thread: (conversationId) => host.threads().thread(conversationId),
    toThreadEntry: host.toThreadEntry,
  });
  const isAcpBot = (botId: string) => Boolean(host.store.getBot(botId)?.acpAgentId?.trim());
  const runAcpWorker = async (input: {
    conversationId: string;
    botId: string;
    modelPrompt: string;
    displayText: string;
    sessionKind: 'assignment' | 'subagent' | 'routine';
    taskId: string;
    fromBotId?: string;
    timeoutMs: number;
    signal?: AbortSignal;
    missingConversationLabel: string;
  }) => {
    const bot = host.store.getBot(input.botId);
    if (!bot?.acpAgentId?.trim()) {
      return { status: 'failed' as const, text: '', error: `Bot ${input.botId} 未绑定 ACP 智能体` };
    }
    const conversation = await host.harness().conversation(conversationIdOf(input.conversationId), ctx);
    if (!conversation) {
      return { status: 'failed' as const, text: '', error: `${input.missingConversationLabel}: ${input.conversationId}` };
    }
    return await conversations.runAcpWorkerTurn({
      conversation,
      conversationId: input.conversationId,
      bot,
      modelPrompt: input.modelPrompt,
      displayText: input.displayText,
      sessionKind: input.sessionKind,
      taskId: input.taskId,
      ...(input.fromBotId ? { fromBotId: input.fromBotId } : {}),
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    });
  };
  const scheduler = new SchedulerService({
    db: host.db,
    store: host.store,
    events: host.events,
    models: host.models,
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
      await conversations.abortAcpIfActive(conversationId);
      const conv = await host.harness().conversation(conversationIdOf(conversationId), ctx);
      if (conv) {
        host.releaseApprovals(conversationId);
        await conv.abort(ctx, { background: true });
      }
    },
    isAcpBot,
    deliverAcpRoutineWake: (input) => conversations.deliverAcpRoutineWake(input),
    runAcpWatchCheck: (input) =>
      runAcpWorker({
        conversationId: input.conversationId,
        botId: input.botId,
        modelPrompt: input.prompt,
        displayText: input.title,
        sessionKind: 'routine',
        taskId: `sched:check:${input.scheduleId}`,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        missingConversationLabel: '检查会话丢失',
      }),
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
    // `setThreadAgentOverrides` 现在回执实际写入的模型 / 档位（聊天窗口的切模用得上）；这条路径只要写进去，回执丢掉。
    reconfigureWorker: async ({ conversationId, model, modelName, clearModel, thinkingLevel, clearThinkingLevel, inheritBotThinking }) => {
      await host.threads().setThreadAgentOverrides(conversationId, {
        model,
        modelName,
        clearModel,
        thinkingLevel,
        clearThinkingLevel,
        inheritBotThinking,
      });
    },
    scheduleTaskMemoryDistill: host.scheduleTaskMemoryDistill,
    appendJournal: host.appendJournal,
    noteWorkActivity: (workId) => activityFeed.noteWorkActivity(workId),
    onWorkStatusChange: host.handleWorkStatusChange,
    isConversationRecovering: (conversationId) => conversations.isRecovering(conversationId),
    abortAcpConversation: (conversationId) => conversations.abortAcpIfActive(conversationId),
    isAcpBot,
    runAcpAssignment: (input) =>
      runAcpWorker({
        conversationId: input.conversationId,
        botId: input.botId,
        modelPrompt: input.spec,
        displayText: input.title,
        sessionKind: 'assignment',
        taskId: input.workId,
        fromBotId: input.fromBotId,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        missingConversationLabel: '任务会话丢失',
      }),
    runAcpSubagent: (input) =>
      runAcpWorker({
        conversationId: input.conversationId,
        botId: input.botId,
        modelPrompt: input.spec,
        displayText: input.title,
        sessionKind: 'subagent',
        taskId: input.workId,
        fromBotId: input.botId,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        missingConversationLabel: '分身会话丢失',
      }),
    runAcpRoutine: (input) =>
      runAcpWorker({
        conversationId: input.conversationId,
        botId: input.botId,
        modelPrompt: input.prompt,
        displayText: input.title,
        sessionKind: 'routine',
        taskId: `sched:${input.scheduleId}`,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        missingConversationLabel: '定时任务工作会话丢失',
      }),
    deliverAcpReceipt: (input) => conversations.deliverAcpReceipt(input),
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
    listRunningBackgroundJobsForConversation: (conversationId) =>
      backgroundJobs.listJobs({ conversationId, status: 'running', limit: 100 }).map(toRunningStopAllBgJob),
    listRunningBackgroundJobsForBot: (botId) => {
      // Every running job of this bot, paged to the end (#799): the reverse scope is only complete if this is.
      const jobs: { conversationId: string }[] = [];
      for (let offset = 0; ; offset += 500) {
        const page = backgroundJobs.listJobs({ botId, status: 'running', limit: 500, offset });
        jobs.push(...page);
        if (page.length < 500) break;
      }
      return jobs;
    },
    stopBackgroundJobsForConversation: async (conversationId, reason) =>
      (await backgroundJobs.stopForConversation(conversationId, reason)).map(toCancelledStopAllBgJob),
    previewSwarmForConversation: (conversationId) => swarms.previewStopAllForConversation(conversationId),
    stopSwarmsForConversation: (conversationId, reason) => swarms.stopSwarmsForConversation(conversationId, reason),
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
    deleteBackgroundJobsForBot: (botId, createdBefore) => backgroundJobs.deleteForBot(botId, createdBefore),
    pruneBackgroundJobs: () => backgroundJobs.pruneFinished(),
    clearTelemetryConversation: host.clearTelemetryConversation,
    purgeBotPluginData: host.purgeBotPluginData,
    onBotPurged: (botId, reason) =>
      reason === 'trash_expired' && host.store.getBot(botId) ? undefined : host.kernel?.lifecycle.notifyBotPurged(botId, reason),
    runPluginRetention: () => host.kernel?.lifecycle.runRetention() ?? Promise.resolve({ pruned: 0, failures: [] }),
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
    swarms,
    backgroundJobs,
    browserExt,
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
