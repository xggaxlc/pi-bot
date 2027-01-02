import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Conversation, EntryRecord, Harness, SubmissionDraft, TaskId } from '@earendil-works/pi-durable';
import type { EntryTelemetry } from '../contracts/thread.js';
import type { BotDb } from '../db.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import type { ThreadDoc } from '../domain/docs.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig, ModelRef, ThinkingLevel, WorkDecisionAnswer, WorkDecisionClosedReason } from '../domain/types.js';
import type { MemoryDb } from '../memory/db.js';
import type { MemoryStore } from '../memory/store.js';
import type { createMemoryDistillTask } from '../memory/distill.js';
import type { createMemoryConsolidateTask } from '../memory/consolidate.js';
import type { ConversationService, ThreadSubscription } from './conversation-service.js';
import type { EnvironmentsPool } from './environments-pool.js';
import type { EventBus } from './events.js';
import type { LiveStateView, ThreadEntry } from './live-view.js';
import type { ModelManager } from './models.js';
import type { PluginServices } from './services.js';
import type { DecodeTimingStore } from './stream-timing.js';
import type { SwarmAcpTurnInput, SwarmAcpTurnOutcome } from './swarm/turn-task.js';
import type { ThreadService } from './threads.js';
import type { UploadsRetentionResult } from './uploads-service.js';
import { patchWorkRuntimeMeta, type WorkRuntimeMetaPatch } from './work-items-mutate.js';
import { workRuntimeMetaOf } from './work-items-read.js';
import type { WorkTask } from './work-task.js';

const ctx: Context = BACKGROUND_CONTEXT;

/**
 * Late-bound runtime references shared between `Platform` and `createPlatformCollaborators`.
 * Populated during `startPlatform()`; keeps collaborator wiring from passing five separate thunks.
 */
export interface PlatformRuntimeRefs {
  harness: Harness;
  threads: ThreadService;
  workTask: WorkTask;
  services: PluginServices;
  memoryDistillTask: ReturnType<typeof createMemoryDistillTask>;
  memoryConsolidateTask: ReturnType<typeof createMemoryConsolidateTask>;
}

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
  readonly refs: PlatformRuntimeRefs;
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
  kernel?: import('../kernel/host/host.js').PluginKernel;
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

export function createWorkSessionMetaSyncer(deps: {
  db: BotDb;
  store: DomainStore;
  models: ModelManager;
  events: EventBus;
}): (
  conversationId: string,
  next: { model?: ModelRef; thinkingLevel?: ThinkingLevel; contextTokens?: number },
) => void {
  let workItemBySessionStmt: ReturnType<typeof deps.db.db.prepare> | undefined;
  return (conversationId, next) => {
    workItemBySessionStmt ??= deps.db.db.prepare(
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
    const isAcp = Boolean(botId && deps.store.getBot(botId)?.acpAgentId?.trim());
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
      const rawWindow = deps.models.contextWindow(nextModel);
      if (typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow > 0) {
        const roundedWindow = Math.round(rawWindow);
        if (roundedWindow !== existing.contextWindow) {
          patch.contextWindow = roundedWindow;
        }
      }
    }

    if (Object.keys(patch).length === 0) return;
    if (!patchWorkRuntimeMeta(deps.db.db, workId, patch, Date.now())) return;
    if (kind === 'assignment') {
      const task = deps.db.getTask(workId);
      if (task) deps.events.publish({ type: 'task', data: task });
    } else if (kind === 'subagent') {
      const subagent = deps.db.getSubagent(workId);
      if (subagent) deps.events.publish({ type: 'subagent', data: subagent });
    }
  };
}

export function createAcpDeliveryAdapter(conversations: () => ConversationService) {
  return {
    workAnswer: (input: Parameters<ConversationService['deliverAcpWorkAnswer']>[0]) =>
      conversations().deliverAcpWorkAnswer(input),
    botMessage: (input: Parameters<ConversationService['deliverAcpBotMessage']>[0]) =>
      conversations().deliverAcpBotMessage(input),
    receipt: (input: Parameters<ConversationService['deliverAcpReceipt']>[0]) =>
      conversations().deliverAcpReceipt(input),
    taskMessage: (input: Parameters<ConversationService['deliverAcpTaskMessage']>[0]) =>
      conversations().deliverAcpTaskMessage(input),
    subagentMessage: (input: Parameters<ConversationService['deliverAcpSubagentMessage']>[0]) =>
      conversations().deliverAcpSubagentMessage(input),
    routineWake: (input: Parameters<ConversationService['deliverAcpRoutineWake']>[0]) =>
      conversations().deliverAcpRoutineWake(input),
    secretAnswer: (input: Parameters<ConversationService['deliverAcpSecretAnswer']>[0]) =>
      conversations().deliverAcpSecretAnswer(input),
    followUpWake: (input: Parameters<ConversationService['deliverAcpFollowUpWake']>[0]) =>
      conversations().deliverAcpFollowUpWake(input),
    bgJobDone: (input: Parameters<ConversationService['deliverAcpBgJobDone']>[0]) =>
      conversations().deliverAcpBgJobDone(input),
  };
}

export function createAcpWorkerRunner(deps: {
  store: DomainStore;
  refs: PlatformRuntimeRefs;
  conversations: () => ConversationService;
}) {
  return async (input: {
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
    const bot = deps.store.getBot(input.botId);
    if (!bot?.acpAgentId?.trim()) {
      return { status: 'failed' as const, text: '', error: `Bot ${input.botId} 未绑定 ACP 智能体` };
    }
    const conversation = await deps.refs.harness.conversation(conversationIdOf(input.conversationId), ctx);
    if (!conversation) {
      return { status: 'failed' as const, text: '', error: `${input.missingConversationLabel}: ${input.conversationId}` };
    }
    return await deps.conversations().runAcpWorkerTurn({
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
}

export function createSwarmAcpTurnRunner(deps: {
  store: DomainStore;
  refs: PlatformRuntimeRefs;
  conversations: () => ConversationService;
}): (input: SwarmAcpTurnInput) => Promise<SwarmAcpTurnOutcome> {
  return async (input) => {
    const bot = deps.store.getBot(input.botId);
    if (!bot) return { status: 'failed', text: '', error: `Bot ${input.botId} 不存在` };
    const acpAgentId = input.acpAgentId.trim();
    if (!acpAgentId) return { status: 'failed', text: '', error: `Bot ${input.botId} 未绑定 ACP 智能体` };
    const conversation = await deps.refs.harness.conversation(conversationIdOf(input.conversationId), ctx);
    if (!conversation) {
      return { status: 'failed', text: '', error: `Swarm 会话丢失: ${input.conversationId}` };
    }
    return await deps.conversations().runAcpWorkerTurn({
      conversation,
      conversationId: input.conversationId,
      bot: { ...bot, acpAgentId },
      modelPrompt: input.modelPrompt,
      displayText: input.displayText,
      sessionKind: input.sessionKind,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.fromBotId ? { fromBotId: input.fromBotId } : {}),
      timeoutMs: input.timeoutMs,
      idleTimeout: true,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.cancelOnTimeout !== undefined ? { cancelOnTimeout: input.cancelOnTimeout } : {}),
    });
  };
}
