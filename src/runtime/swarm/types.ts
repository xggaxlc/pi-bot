import { SWARM_IDLE_TIMEOUT_DEFAULT_MIN, SWARM_MAX_IDLE_TIMEOUT_MIN } from '../../domain/settings.js';
import type { Conversation, Harness } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import type { ApprovalRequest } from '../../contracts/work.js';
import type { EnvironmentsPool } from '../environments-pool.js';
import type { BotDb } from '../../db.js';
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
import type { EventBus } from '../events.js';
import type { ModelManager } from '../models.js';
import type { ThreadService } from '../threads.js';

export const SWARM_TURN_TASK_NAME = 'app.swarm_turn';

export const DEFAULT_MAX_MEMBERS = 32;
export const DEFAULT_MAX_CONCURRENT = 6;
export const DEFAULT_MAX_BOARD_MESSAGES = 240;
export const DEFAULT_MAX_AUTO_WAKES = 80;
export const DEFAULT_DEADLINE_MIN = 180;
export const DEFAULT_DEADLINE_MS = DEFAULT_DEADLINE_MIN * 60_000;
export const SWARM_MAX_MEMBERS_CAP = 100;
export const SWARM_MAX_CONCURRENT_CAP = 24;
export const SWARM_MAX_BOARD_MESSAGES_CAP = 2000;
export const SWARM_MAX_AUTO_WAKES_CAP = 500;
export const SWARM_MAX_DEADLINE_MIN = 1440;
export const PAIR_PING_PONG_LIMIT = 4;
export const MAX_BOARD_BODY_CHARS = 8192;
export const MAX_FALLBACK_BODY_CHARS = 2000;
export const MAX_DELIVERY_MESSAGES = 20;
export const MAX_DELIVERY_BYTES = 16 * 1024;
export { SWARM_IDLE_TIMEOUT_DEFAULT_MIN, SWARM_MAX_IDLE_TIMEOUT_MIN };
export const SWARM_TURN_IDLE_TIMEOUT_MS = SWARM_IDLE_TIMEOUT_DEFAULT_MIN * 60_000;
export const MEMBER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const RESERVED_MEMBER_NAMES = new Set(['all', 'coordinator', 'user', 'system']);

export const ALL_WORKERS_IDLE_TEXT = '所有分身已进入待命态，请检查消息板进展并决定下一步或收口。';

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
export type SwarmActivitySubscriber = (conversationId: string, onActivity: () => void) => () => void;

/**
 * ACP 回合钩子（由 platform-wiring 注入；形状与 turn-task.ts 的 `SwarmAcpTurnInput` / `SwarmAcpTurnOutcome` 一致）。
 * `sessionKind: 'dm'` 用于 ACP Bot 协调者回合（`cancelOnTimeout: false`，不得打断用户 DM）；`'swarm'` 用于 ACP 成员回合。
 * `timeoutMs` 是空闲超时：连续无活动（无流式输出 / 工具调用 / 用量更新）达到该时长才判超时。
 */
export interface SwarmAcpTurnHookInput {
  conversationId: string;
  botId: string;
  acpAgentId: string;
  modelPrompt: string;
  displayText: string;
  sessionKind: 'dm' | 'swarm';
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
  subscribe?(conversationId: string): unknown;
  releaseApprovals?(conversationId: string): void;
  cancelFollowUpsForConversation?(conversationId: string): Promise<number>;
  stopBackgroundJobsForConversation?(conversationId: string, reason?: string): Promise<unknown>;
  isBotDm?(botId: string, conversationId: string): Promise<boolean>;
  environmentsPool?: EnvironmentsPool;
  listPendingApprovals?(conversationIds: readonly string[]): ApprovalRequest[];
  getExecutionEnv?(envId: string, cwd: string, remoteCwd?: string): ExecutionEnv;
  now?(): number;
  turnTimeoutMs?: number;
  stallTimeoutMs?: number;
  stallCheckIntervalMs?: number;
  disableStallMonitor?: boolean;
}

export interface CreateSwarmInput {
  botId: string;
  conversationId: string;
  goal: string;
  title?: string;
  envId?: string;
  repoPath?: string;
  maxMembers?: number;
  maxConcurrent?: number;
  maxBoardMessages?: number;
  maxAutoWakes?: number;
  deadlineMin?: number;
  /** 为 true 时只写主对话锚点卡、不提交 kickoff 输入（工具 create 在模型当前回合执行，避免重复起协调者回合）。 */
  skipKickoff?: boolean;
}

export interface AddSwarmMembersInput {
  swarmId: string;
  name: string;
  brief: string;
  role?: SwarmMemberRole;
  model?: string;
  thinkingLevel?: string;
  /** 外部 ACP 智能体 id（如 antigravity / codex / codebuddy）；与 model / thinkingLevel / fork 互斥。 */
  acpAgentId?: string;
  fork?: string;
  n?: number;
  tasks?: string[];
  workspace?: 'inherit' | 'worktree';
}

export interface SwarmPostInput {
  swarmId: string;
  author: string;
  body: string;
  kind?: SwarmMessageKind;
  mentions?: string[];
  replyToSeq?: number;
  urgent?: boolean;
  skipAutoWakeBudget?: boolean;
  chargeAutoWakeBudget?: boolean;
  isAutoFallback?: boolean;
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
  submitUrgentSteer?(conversation: Conversation, content: string, requestId: string, entryData: Record<string, unknown>): Promise<void>;
}

export function swarmViewEvent(
  kind: 'updated' | 'member' | 'message',
  swarm: SwarmView,
  extra?: { member?: SwarmMemberView; message?: SwarmMessageView },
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
    },
  };
}
