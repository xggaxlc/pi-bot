import type { JsonValue } from '@earendil-works/chord/json';
import type {
  Conversation,
  Harness,
} from '@earendil-works/pi-durable';
import type {
  LiveStateView,
  MessageReply,
  ThreadAttachment,
} from '../../../contracts/thread.js';
import type { DomainStore } from '../../../domain/store.js';
import type { BotConfig, ModelRef, ThinkingLevel } from '../../../domain/types.js';
import type { MemoryStore } from '../../../memory/store.js';
import type { AcpBridgeSessionKind } from '../../acp-platform-bridge.js';
import type { RoutineCompletion } from '../../routines/outcome.js';
import type { AcpClientManager, AcpTokenUsageSource, AcpTurnTokenUsage } from '../../acp-manager.js';
import type { AcpUsageStatus } from '../usage-normalize.js';
import type { AcpPendingWakeRecord, AcpWakeSourceKind, InsertAcpPendingWakeInput } from '../../../db/acp-pending-wakes.js';
import type { PluginServices } from '../../services.js';
import type { TrackedDirectTool } from '../stream-projector.js';

export type { AcpTokenUsageSource };

export interface AcpTurnUsageReport {
  botId: string;
  conversationId: string;
  agentId: string;
  /** External ACP session id (`result.sessionId`), used as baseline key for `prompt_response` cumulative usage. */
  sessionId?: string;
  model?: string;
  tokenUsage?: AcpTurnTokenUsage;
  /** Source of `tokenUsage`: `prompt_response` (session-cumulative) vs `usage_update` (per-turn aggregated). */
  tokenUsageSource?: AcpTokenUsageSource;
  /**
   * 这一轮用量的完整度（`usage-normalize.ts` 的三态）。由 `turns.ts` 优先沿用上游 `result.tokenUsageStatus`
   * （缺失时按 `tokenUsage` + `tokenUsageIssues` 回退）；缺省时落账口自己再判一次。
   * `unavailable` / `partial` 会被 `usage-post.ts` 告警一次（按 agent + conversation 去重），不再静默。
   */
  tokenUsageStatus?: AcpUsageStatus;
  /** 上游提取/归一化留下的修复记录（`clamp:` / `raised:` / `unfolded:` 前缀），透传给落账口合并判定。 */
  tokenUsageIssues?: string[];
  stopReason?: string;
}

export type { AcpPendingWakeRecord, AcpWakeSourceKind, InsertAcpPendingWakeInput };

export interface AcpPendingWakeRef {
  conversationId: string;
  requestId: string;
  sourceKind: AcpWakeSourceKind;
  sourceId: string;
  botId: string;
}

export interface AcpPendingWakeHooks {
  persist(input: InsertAcpPendingWakeInput): void;
  listPending(): AcpPendingWakeRecord[];
  complete(input: AcpPendingWakeRef & { at: number }): void;
  failOrCancel(input: AcpPendingWakeRef & { reason: string; at: number; disposition: 'cancel' | 'fail' }): void;
  recordError(conversationId: string, requestId: string, error: string): void;
  isSourceStillActionable(record: AcpPendingWakeRecord): boolean;
  defaultDiscardDisposition?(sourceKind: AcpWakeSourceKind): 'cancel' | 'fail' | undefined;
  subscribe?(conversationId: string): void;
  refreshBeforeDispatch?(conversationId: string): Promise<void>;
}

export interface AcpSavedAttachment {
  name: string;
  kind: 'image' | 'text' | 'file';
  path: string;
  storedName: string;
  url: string;
  inlineImage?: { data: string; mimeType: string };
}

export interface AcpDeferredEntry {
  kind: string;
  data: JsonValue;
  requestId?: string;
}

/** 单条排队消息跑完（成功 / 失败 / 取消 / 被清掉）后的结算结果。 */
export interface DirectTurnResult {
  ok: boolean;
  text: string;
  error?: string;
  cancelled?: boolean;
  routineCompletion?: RoutineCompletion;
}

/** 每条排队消息自己的一份结算，并发入队时各等各的，不再读共享的「最后一轮结果」。 */
export interface DirectTurnSettlement {
  readonly promise: Promise<DirectTurnResult>;
  settled: boolean;
  resolve(result: DirectTurnResult): void;
}

export interface AcpAbortOptions {
  /**
   * 为 true 时连排队中的消息一起清掉并结算为 cancelled（Swarm 成员中止：暂停 / 收口 / 终止成员后不应再跑队列里
   * 残留的唤醒）。默认 false 保持 DM 现有语义：只中止当前回合，队列照旧。
   */
  clearQueue?: boolean;
}

export interface PendingDirectMessage {
  id: string;
  clientSubmissionId?: string;
  modelPrompt: string;
  /** Queued items remain `'followUp'` while waiting; mid-turn steer is attempted via `_session/steering` before queueing. */
  mode: 'followUp';
  displayText: string;
  origin: 'user' | 'bot' | 'system';
  fromBotId?: string;
  deferredEntry?: AcpDeferredEntry;
  persistedWake?: AcpPendingWakeRef;
  reply?: MessageReply;
  savedAttachments?: AcpSavedAttachment[];
  attachments?: ThreadAttachment[];
  images?: Array<{ data: string; mimeType: string }>;
  maxWallClockSec?: number;
  /**
   * 空闲超时模式下的空闲窗口（ms）：由 `runWorkerTurn({ idleTimeout: true })` 写入，`executeOneTurn` 透传给
   * manager 作为兜底阈值（比 runner 看门狗大一个余量，保证超时结算走 runner 的 timeout 语义）。
   */
  idleTimeoutMs?: number;
  /**
   * 空闲模式 + `cancelOnTimeout:false`（协调者唤醒）：禁用 manager 的空闲兜底看门狗，避免 runner 返回
   * 超时后 10 秒又被 manager 中止 DM 回合。
   */
  disableIdleWatchdog?: boolean;
  /**
   * Per-turn ACP agent override（Swarm ACP 成员）：平台侧仍按 Bot 归属，但这一轮用成员行上的
   * `acpAgentId` 选外部智能体。不设时沿用 Bot 自身的 `acpAgentId`。
   */
  agentIdOverride?: string;
  /** 每条消息独立的结算（`drainLoop` 处理完这一条时立即 settle；不传由 enqueueTurn 补一份）。 */
  settlement?: DirectTurnSettlement;
}

export interface ActiveDirectConversation {
  botId: string;
  conversation: Conversation;
  sessionKind: AcpBridgeSessionKind;
  taskId?: string;
  queue: PendingDirectMessage[];
  /** 当前正在执行的那一条（队列操作定位用）。 */
  currentItem?: PendingDirectMessage;
  /** 当前活跃轮次关联的外部 ACP 智能体 id 与会话 id（供 `_session/steering` 与状态查询使用）。 */
  activeAgentId?: string;
  activeSessionId?: string;
  /**
   * 任务 / 分身 / 定时执行会话里「一轮」的等待方结算：旧行为是一轮等整条队列跑完、以最后一条的结果收尾
   * （插话 / 追加 / interrupt 都属于同一轮）；队列排空时由 drainLoop 结算。DM / Swarm 会话不设，每条消息各自结算。
   */
  roundSettlements: DirectTurnSettlement[];
  currentAbort?: AbortController;
  cancelRequested: boolean;
  clearQueueRequested?: boolean;
  /** 单调递增的清队列代次：abort(clearQueue)/reset/abortAll/stopRun 时 +1，防止新一轮清零 clearQueueRequested 后迟到的旧 steer 把条目插回队列。 */
  clearEpoch: number;
  /** 为 true 时 drainLoop 退出或写 entry 前会清掉待执行唤醒记录；abortAll 显式设为 false 以保留重启恢复。 */
  discardPersistedOnExit?: boolean;
  /**
   * 最近一次会话活动的时刻（ms）：每条 item 开始执行、每次 ACP 流事件（text / thinking / usage / tool_call /
   * tool_call_update）都会刷新。调度看门狗据此把「墙钟超时」换成「空闲超时」：有活动就续期。
   */
  lastActivityAt?: number;
  /** runner 层 hold 计数（bridge MCP 工具调用 / 权限审批等待期间 >0，暂停 runner 空闲计时器）。 */
  holdCount: number;
  /** hold 状态变化或 manager 回调活动时唤醒当前挂起的空闲看门狗。 */
  idleWatchdogWakers: Set<() => void>;
  partial: string;
  partialThinking: string;
  statusHint?: string;
  toolOrder: string[];
  toolsById: Map<string, TrackedDirectTool>;
  contextTokens?: number;
  contextWindow?: number;
  model?: ModelRef;
  thinkingLevel?: ThinkingLevel;
  routineCompletion?: RoutineCompletion;
  flushTimer?: ReturnType<typeof setTimeout>;
  loopPromise?: Promise<void>;
  turnSettledResolvers: Array<() => void>;
}

export interface AcpDirectChatRunnerDeps {
  harness: () => Harness;
  store: DomainStore;
  memory?: MemoryStore;
  services?: () => PluginServices | undefined;
  manager?: AcpClientManager;
  customAcpPath?: string;
  onLiveUpdate: (conversationId: string, botId: string, live: LiveStateView) => void;
  onConversationContextTokens?: (conversationId: string, contextTokens: number) => void;
  onAcpTurnUsage?: (report: AcpTurnUsageReport) => void;
  pendingWakes?: AcpPendingWakeHooks;
  pendingWakeRetry?: { maxRetries?: number; baseDelayMs?: number };
  isImmutableEntryKind?: (kind: string) => boolean;
  isImmutableWakeSource?: (sourceKind: string) => boolean;
  listPromptSections?: (
    context: import('../../acp-platform-bridge.js').AcpBridgeSessionContext,
  ) => import('../../../kernel/services/acp-registry.js').KernelAcpPromptSectionDescriptor[];
}

export interface AcpDirectSendInput {
  conversation: Conversation;
  clientSubmissionId?: string;
  conversationId: string;
  bot: BotConfig;
  displayEntry: JsonValue;
  modelPrompt: string;
  displayText: string;
  reply?: MessageReply;
  savedAttachments?: AcpSavedAttachment[];
  attachments?: ThreadAttachment[];
  images?: Array<{ data: string; mimeType: string }>;
  mode?: 'steer' | 'followUp' | 'interrupt';
}

export interface AcpSystemInput {
  conversation: Conversation;
  conversationId: string;
  bot: BotConfig;
  modelPrompt: string;
  displayText: string;
  mode: 'steer' | 'followUp' | 'interrupt';
  origin: 'user' | 'bot' | 'system';
  fromBotId?: string;
  sessionKind?: AcpBridgeSessionKind;
  deferredEntry?: AcpDeferredEntry;
}

export interface AcpPersistedWakeInput extends AcpSystemInput {
  sourceKind: AcpWakeSourceKind;
  sourceId: string;
}

export interface AcpWorkerTurnInput {
  conversation: Conversation;
  conversationId: string;
  bot: BotConfig;
  modelPrompt: string;
  displayText: string;
  sessionKind: AcpBridgeSessionKind;
  taskId?: string;
  fromBotId?: string;
  /** 空闲超时（ms）：连续无任何流活动 / 新条目达到该时长才判超时（有活动自动续期）。 */
  timeoutMs: number;
  /**
   * 为 true 时 `timeoutMs` 是**空闲超时**（有活动就续期，Swarm 成员/协调者用）：看门狗循环按 `lastActivityAt`
   * 重武装，且把空闲窗口同步给 manager 作为兜底。缺省 `false` 保持原墙钟语义（assignment / subagent / routine
   * 的 worker turn 传的是剩余墙钟预算，不能被活动续期）。
   */
  idleTimeout?: boolean;
  signal?: AbortSignal;
  /**
   * 空闲超时到达时是否中断正在跑的 ACP 回合并清空排队（默认 `true`，保持既有行为）。
   * `false`：只结束本次等待并返回 `{ status: 'timeout' }`——不 `stopRun()`、不 abort 当前 ACP 回合、
   * 不清队列，用于「协调者会话即用户主对话」的场景。
   */
  cancelOnTimeout?: boolean;
}

export interface AcpWorkerTurnOutcome {
  status: 'completed' | 'failed' | 'timeout' | 'cancelled';
  text: string;
  error?: string;
  routineCompletion?: RoutineCompletion;
}
