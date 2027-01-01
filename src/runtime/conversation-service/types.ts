import type { EntryRecord, Harness } from '@earendil-works/pi-durable';
import type { BotDb } from '../../db.js';
import type { DomainStore } from '../../domain/store.js';
import type { BoardTask, ModelRef, ThinkingLevel } from '../../domain/types.js';
import type { MemoryStore } from '../../memory/store.js';
import type { PluginServices } from '../services.js';
import type { TodosDoc } from '../../domain/docs.js';
import type { createLiveView, ThreadListener } from '../live-view.js';
import type { ModelManager } from '../models.js';
import type { ThreadQuery } from '../thread-query.js';
import type { AcpTurnUsageReport } from '../acp-direct-chat.js';
import type { ThreadService } from '../threads.js';

export class InvalidMessageReplyError extends Error {
  constructor() {
    super('只能回复当前会话中已完成的 Bot 消息');
  }
}

/**
 * `threadId` 属于另一只 Bot：会话是 Bot 作用域的，拿 B 的会话给 A 发消息等于让它在那里跑一段（并借用那里的工具身份）。
 * 路由把这一条映射成 400。
 */
export class ThreadBotMismatchError extends Error {
  constructor() {
    super('这个会话不属于该 Bot，不能在这里发消息');
  }
}

/**
 * `conversation-service.ts` 的依赖（C1-i 第二刀）。
 *
 * 只有 `Platform` 会建它：`harness` / `threads` 由 `start()` 装上，所以这两个走取值函数（与 `WorkService` /
 * `UploadsService` 同一种写法）。剩下四个函数字段是**还没搬**（或按规格留在 `Platform`）的协作者：
 *
 * - `enqueueDmDistill`：记忆蒸馏那半边（`Platform` 的 `resetThread` 本来只是它的一个调用方）；
 * - `releaseApprovals`：审批（规格 §5 明确留在 `Platform`），`abort` 时要把等审批的提示拒掉；
 * - `queuedHandoffs` / `markInterruptedHandoffs`：协作那半边（第三刀），`abort` 前后要认出「只是排队中的派发」；
 * - `subscriptions`：订阅表**仍归 `Platform`**（`stop()` 关停时按原顺序扫一遍，`test/subscribe.test.ts` 也直接摸它），
 *   本服务只负责往里写。
 */
export interface ThreadSubscription {
  listeners: Set<ThreadListener>;
  seen: Set<string>;
  pinned: boolean;
  onTodosChanged?: (todosDoc: TodosDoc | undefined) => void;
  onTodosLoaded?: () => void;
  onCommitEntry?: (record: EntryRecord) => void;
  stop: () => void;
}

export interface ConversationServiceDeps {
  db: BotDb;
  store: DomainStore;
  models: ModelManager;
  memory?: MemoryStore;
  services?: () => PluginServices | undefined;
  harness: () => Harness;
  threads: ThreadService;
  live: ReturnType<typeof createLiveView>;
  threadQuery: ThreadQuery;
  subscriptions: Map<string, ThreadSubscription>;
  enqueueDmDistill: (conversationId: string, reason: 'compact' | 'reset') => Promise<void>;
  releaseApprovals: (conversationId: string) => void;
  queuedHandoffs: (conversationId: string) => Promise<Array<{ row: BoardTask; submissionId: number }>>;
  markInterruptedHandoffs: (pending: Array<{ row: BoardTask; submissionId: number }>) => Promise<BoardTask[]>;
  /** 停止 → 恢复被撤回的排队回执（D258）：由 `ReceiptOutbox.recoverWithdrawn` 接管。 */
  recoverWithdrawnReceipt?: (requestId: string) => Promise<'handled' | 'not_receipt'>;
  /** 撤回意图（#512-1）：abort 之前先把「这条排队回执即将被撤回」写进账本。 */
  markWithdrawnReceipt?: (requestId: string) => void;
  /** 主对话存在 active/paused Swarm 时返回防分裂提醒与紧凑进展快照；无则空串。 */
  activeSwarmDmNote?: (conversationId: string) => string;
  /** 原生压缩摘要落地后通知外部缓存清理（如重置 Swarm 进展快照去重）。 */
  onConversationCompacted?: (conversationId: string) => void;
  /** abort 之后把没成真的意图撤掉。 */
  clearWithdrawnReceipt?: (requestId: string) => void;
  /**
   * R-07（D198）：一条**算未读**的 entry 落到了这个会话上。平台据此推 `activity`，前端就不用轮询
   * `/api/unread`。只在追加时叫，回填/续读历史不会（`subscribe` 的 seed 段不经过这里）。
   */
  onUnreadAppended: (conversationId: string) => void;
  /** 会话 `live.running` 发生切换或订阅关闭时通知平台，用于实时同步非当前活跃 Bot 的运行状态。 */
  onLiveRunningChange?: (conversationId: string, botId: string | undefined, running: boolean, waitingForUser?: boolean) => void;
  /** Called after `pi.reset` to clear per-conversation extension reminders & conversation-scoped state. */
  onConversationReset?: (conversationId: string) => void;
  /** Called when an entry commit carries prompt token usage for a conversation. */
  onConversationContextTokens?: (conversationId: string, contextTokens: number) => void;
  /** Called when `pi.agent` changes for a conversation (e.g. fallback model or reconfigure). */
  onConversationAgentConfig?: (
    conversationId: string,
    config: { model?: ModelRef; thinkingLevel?: ThinkingLevel },
  ) => void;
  /** Called when an external ACP turn completes (DM, assignment, subagent, or routine). */
  onAcpTurnUsage?: (report: AcpTurnUsageReport) => void;
  /** Called when persisted ACP wake settlement updates a follow-up row's status. */
  onFollowUpChanged?: (botId: string, conversationId: string) => void;
  subscribe?: (conversationId: string) => () => void;
  refreshBeforeDispatch?: (conversationId: string) => Promise<void>;
  /** Plugin wake source lookup (`KernelChannelService.getWakeSourceHandler`). */
  getWakeSourceHandler?: (sourceKind: string) => {
    isActionable(sourceId: string): boolean;
    onComplete?(sourceId: string, at: number): boolean | void;
    onSettle(sourceId: string, disposition: 'cancel' | 'fail', at: number): boolean | void;
    onSwitchToNative?(sourceId: string): void;
    defaultDiscardDisposition?: 'cancel' | 'fail';
    immutable?: boolean;
  } | undefined;
  /** Returns true when a queued entry kind must reject queue edits. */
  isImmutableEntryKind?: (kind: string) => boolean;
  /** Returns true when a queued ACP wake sourceKind must reject queue edits. */
  isImmutableWakeSource?: (sourceKind: string) => boolean;
  /** Generic ACP prompt section lookup (`KernelAcpService.listPromptSectionsForContext`). */
  listPromptSections?: (context: import('../acp-platform-bridge.js').AcpBridgeSessionContext) => import('../../kernel/services/acp-registry.js').KernelAcpPromptSectionDescriptor[];
}
