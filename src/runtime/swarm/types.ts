import { SWARM_IDLE_TIMEOUT_DEFAULT_MIN, SWARM_MAX_IDLE_TIMEOUT_MIN } from '../../domain/settings.js';
import type { Conversation, Harness } from '@earendil-works/pi-durable';
import type { ApprovalRequest } from '../../contracts/work.js';
import type { BotDb } from '../../db.js';
import type { BotConfig } from '../../domain/types.js';
import type { DomainStore } from '../../domain/store.js';
import type {
  SwarmMemberRole,
  SwarmMemberView,
  SwarmMessageKind,
  SwarmMessageView,
  SwarmOverview,
  SwarmStatus,
  SwarmView,
} from '../../contracts/swarm.js';
import type { LiveStateView, ThreadEntry } from '../../contracts/thread.js';
import type { EventBus } from '../events.js';
import type { ModelManager } from '../models.js';
import type { ThreadService } from '../threads.js';

export const SWARM_TURN_TASK_NAME = 'app.swarm_turn';

export const DEFAULT_MAX_MEMBERS = 48;
export const DEFAULT_MAX_CONCURRENT = 8;
export const DEFAULT_MAX_BOARD_MESSAGES = 400;
export const DEFAULT_MAX_AUTO_WAKES = 160;
export const DEFAULT_MAX_DEPTH = 2;
export const DEFAULT_MAX_CHILDREN_PER_MEMBER = 6;
export const DEFAULT_DEADLINE_MIN = 180;
export const DEFAULT_DEADLINE_MS = DEFAULT_DEADLINE_MIN * 60_000;
export const SWARM_MAX_MEMBERS_CAP = 100;
export const SWARM_MAX_CONCURRENT_CAP = 24;
export const SWARM_MAX_BOARD_MESSAGES_CAP = 2000;
export const SWARM_MAX_AUTO_WAKES_CAP = 500;
export const SWARM_MAX_DEPTH_CAP = 4;
export const SWARM_MAX_CHILDREN_PER_MEMBER_CAP = 32;
export const SWARM_MAX_DEADLINE_MIN = 1440;
export const PAIR_PING_PONG_LIMIT = 6;
export const PARENT_CHILD_PING_PONG_LIMIT = 10;
export const PEER_CYCLE_LIMIT = 8;
export const MAX_BOARD_BODY_CHARS = 8192;
export const MAX_FALLBACK_BODY_CHARS = 2000;
/** Upper bound of unread rows scanned per turn (matches SWARM_MAX_BOARD_MESSAGES_CAP; falls back to newest tail if exceeded). */
export const MAX_DELIVERY_SCAN_MESSAGES = 2000;
/** Delivery budget per wake turn: CJK UTF-8 is 3 bytes/char so 16KB only fit 3-5 Chinese posts; 48KB matches swarm_read cap. */
export const MAX_DELIVERY_BYTES = 48 * 1024;
export { SWARM_IDLE_TIMEOUT_DEFAULT_MIN, SWARM_MAX_IDLE_TIMEOUT_MIN };
export const SWARM_TURN_IDLE_TIMEOUT_MS = SWARM_IDLE_TIMEOUT_DEFAULT_MIN * 60_000;
export const MEMBER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const RESERVED_MEMBER_NAMES = new Set(['all', 'coordinator', 'user', 'system']);

export const ALL_WORKERS_IDLE_TEXT = '所有分身已进入待命态，请检查消息板进展并决定下一步或收口。';
export const ALL_WORKERS_IDLE_PREFIX = '所有分身已进入待命态';

/** 全员待命通知；有 stopped / 失败成员时附上名单与错误摘要。 */
export function allWorkersIdleText(stopped: ReadonlyArray<{ name: string; error: string }>): string {
  if (stopped.length === 0) return ALL_WORKERS_IDLE_TEXT;
  const summary = stopped
    .map((m) => {
      const chars = Array.from(m.error.trim());
      const clipped = chars.length > 120 ? `${chars.slice(0, 120).join('')}…` : chars.join('');
      return `${m.name}${clipped ? `（${clipped}）` : ''}`;
    })
    .join('；');
  return `${ALL_WORKERS_IDLE_PREFIX}（注意：有成员未正常完成或已停止：${summary}），请检查消息板进展并决定下一步或收口。`;
}

export interface SwarmTurnTaskInput {
  swarmId: string;
  wakeId: string;
  memberName: string;
}

export interface SwarmTurnTaskCheckpoint {
  phase: 'run';
  startedAt: number;
}

/** 订阅一个会话的活动信号（流式输出 / 工具调用 / 用量更新 / 新条目）：每次活动调 `onActivity`，返回取消订阅函数。 */
export interface SwarmActivitySignal {
  readonly live?: LiveStateView;
  readonly entries?: readonly ThreadEntry[];
}

export type SwarmActivitySubscriber = (
  conversationId: string,
  onActivity: (signal?: SwarmActivitySignal) => void,
) => () => void;

/**
 * ACP 回合钩子（由 platform-wiring 注入；形状与 turn-task.ts 的 `SwarmAcpTurnInput` / `SwarmAcpTurnOutcome` 一致）。
 * `sessionKind: 'swarm_coordinator'` 用于 ACP 协调者独立工作会话，`'dm'` 用于回退主对话的旧 Swarm 协调者（`cancelOnTimeout: false`，不得打断用户 DM），`'swarm'` 用于 ACP 成员回合。
 * `timeoutMs` 是空闲超时：连续无活动（无流式输出 / 工具调用 / 用量更新）达到该时长才判超时。
 */
export interface SwarmAcpTurnHookInput {
  conversationId: string;
  botId: string;
  acpAgentId: string;
  modelPrompt: string;
  displayText: string;
  sessionKind: 'dm' | 'swarm' | 'swarm_coordinator';
  taskId?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  cancelOnTimeout?: boolean;
  fromBotId?: string;
}

export interface SwarmAcpTurnHookOutcome {
  status: 'completed' | 'failed' | 'timeout' | 'cancelled';
  text: string;
  error?: string;
}

export type SwarmAcpTurnHook = (input: SwarmAcpTurnHookInput) => Promise<SwarmAcpTurnHookOutcome>;

export interface SwarmServiceDeps {
  readonly db: BotDb;
  readonly store: DomainStore;
  readonly events: EventBus;
  readonly models?: ModelManager;
  harness(): Harness;
  threads(): ThreadService;
  /** ACP 协调者 / ACP 成员回合（platform-wiring 注入）。 */
  runAcpTurn?: SwarmAcpTurnHook;
  /** 原生回合的活动订阅（platform-wiring 注入；缺省时退化为无活动的墙钟超时）。 */
  subscribeActivity?: SwarmActivitySubscriber;
  /** 中止正在运行的 ACP 回合（kill / close / pause / stop_all 用）。 */
  abortAcpConversation?: (conversationId: string) => void | Promise<void>;
  /** ACP Bot 主对话回执投递（收口 / 二级停滞升级唤醒主对话用）。 */
  deliverAcpReceipt?: (input: {
    conversation: Conversation;
    conversationId: string;
    bot: BotConfig;
    modelPrompt: string;
    displayText: string;
  }) => void | Promise<void>;
  subscribe?(conversationId: string): unknown;
  releaseApprovals?(conversationId: string): void;
  /** 收口完成时的一句话 journal（platform-wiring 注入；走 Platform.appendJournal，顺带推动记忆整合）。 */
  appendJournal?(input: { botId: string; text: string; src: string; onceKey?: string }): boolean;
  cancelFollowUpsForConversation?(conversationId: string): Promise<number>;
  stopBackgroundJobsForConversation?(conversationId: string, reason?: string): Promise<unknown>;
  isBotDm?(botId: string, conversationId: string): Promise<boolean>;
  listPendingApprovals?(conversationIds: readonly string[]): ApprovalRequest[];
  now?(): number;
  turnTimeoutMs?: number;
  stallTimeoutMs?: number;
  stallCheckIntervalMs?: number;
  disableStallMonitor?: boolean;
  activityCategoryOf?: (toolName: string) => 'messaging' | 'file' | 'command' | undefined;
}

export interface CreateSwarmInput {
  botId: string;
  conversationId: string;
  goal: string;
  title?: string;
  /** 可选的工作目录锚点（省略时在本地环境默认取所属 Bot 的工作目录）。 */
  workDir?: string;
  maxMembers?: number;
  maxConcurrent?: number;
  maxBoardMessages?: number;
  maxAutoWakes?: number;
  maxDepth?: number;
  maxChildrenPerMember?: number;
  deadlineMin?: number;
  /** 为 true 时只写主对话锚点卡、不提交 kickoff 输入（工具 create 在模型当前回合执行，避免重复起协调者回合）。 */
  skipKickoff?: boolean;
}

export interface AddSwarmMembersInput {
  swarmId: string;
  name: string;
  brief: string;
  /** 成员负责内容的一句短说明（约 40 字内），写入初始 brief 首行供进展快照与成员卡片展示。 */
  title?: string;
  role?: SwarmMemberRole;
  model?: string;
  thinkingLevel?: string;
  /** 外部 ACP 智能体 id（如 antigravity / codex / codebuddy）；与 fork 互斥，可与 model / thinkingLevel 同传覆写；ACP Bot 省略且未指定原生 model 时默认继承主 Bot 的 ACP 引擎。 */
  acpAgentId?: string;
  fork?: string;
  /** 拉起该成员的父成员名（空串 = 协调者直属）。由服务端鉴权填充，不直接信任工具入参。 */
  parentName?: string;
  n?: number;
  tasks?: string[];
}

export interface SwarmPostInput {
  swarmId: string;
  author: string;
  body: string;
  kind?: SwarmMessageKind;
  /** Raw verdict argument from tool/HTTP caller (validated inside router.postMessage). */
  verdict?: unknown;
  /** Raw reviewed member list argument from tool/HTTP caller (validated inside router.postMessage). */
  reviewed?: unknown;
  mentions?: string[];
  replyToSeq?: number;
  urgent?: boolean;
  skipAutoWakeBudget?: boolean;
  chargeAutoWakeBudget?: boolean;
  isAutoFallback?: boolean;
  /** 仅路由 explicit mentions，忽略正文里的 @token（如 addMembers 发布初始 brief）。 */
  ignoreProseMentions?: boolean;
  /** 主对话（DM）代用户向独立协调者 @coordinator 转交时允许自唤醒 coordinator。 */
  allowSelfCoordinatorMention?: boolean;
}

export interface SwarmPostResult {
  ok: boolean;
  message: string;
  entry?: SwarmMessageView;
  paused?: boolean;
  pauseReason?: string;
  blockedPeerWakes?: string[];
}

export interface SwarmSwitchModelInput {
  swarmId: string;
  name: string;
  model?: string;
  thinkingLevel?: string;
  wake?: boolean;
}

export interface SwarmOverviewInput {
  swarmId: string;
  summary?: string;
  groups?: SwarmOverview['groups'];
}

export interface SwarmPreviewStopAll {
  id: string;
  title: string;
  status: SwarmStatus;
  workingMembers: number;
  totalMembers: number;
}

export interface SwarmRouterCallbacks {
  onWakeSettled(swarmId: string, memberName: string): Promise<void>;
  autoPostFallbackReply(swarmId: string, memberName: string, text: string): Promise<void>;
  publishEvent(
    swarmId: string,
    kind: 'updated' | 'member' | 'message',
    extra?: { member?: SwarmMemberView; message?: SwarmMessageView },
  ): void;
  /** 截断投递结算后为同一成员/协调者续排覆盖剩余区间的 wake（不额外扣 autoWake 预算）。 */
  enqueueContinuationWake?(swarmId: string, memberName: string, fromSeq: number, toSeq: number, at: number): void;
  /** 成员/协调者 wake 结算失败或超时时写 system 板面消息并通知上级（不自唤醒循环）。 */
  notifyWakeFailure?(
    swarmId: string,
    memberName: string,
    error: string,
    options?: { dedicatedCoordinator?: boolean },
  ): Promise<void>;
  submitUrgentSteer?(conversation: Conversation, content: string, requestId: string, entryData: Record<string, unknown>): Promise<void>;
}

export function swarmViewEvent(
  kind: 'updated' | 'member' | 'message',
  swarm: SwarmView,
  extra?: { member?: SwarmMemberView; message?: SwarmMessageView; serverNow?: number },
) {
  return {
    type: 'swarm' as const,
    data: {
      botId: swarm.botId,
      conversationId: swarm.coordinatorConversationId,
      swarmId: swarm.id,
      kind,
      swarm,
      ...(extra?.member ? { member: extra.member } : {}),
      ...(extra?.message ? { message: extra.message } : {}),
      ...(extra?.serverNow !== undefined ? { serverNow: extra.serverNow } : {}),
    },
  };
}
