import { EventEmitter } from 'node:events';
import type { ApprovalRequest } from '../db.js';
import type { McpElicitationAction, McpElicitationRequest } from '../contracts/mcp.js';
import type { BackgroundJobEventPayload } from '../contracts/background-jobs.js';
import type { ExtensionCardEventPayload, ExtensionStateEventPayload } from '../contracts/extensions.js';
import type { FollowUpEventPayload } from '../contracts/followup.js';
import type { MemoryWriteNotice } from '../contracts/memory.js';
import type { SecretRequestStatus } from '../contracts/secrets.js';
import type { SwarmEventPayload } from '../contracts/swarm.js';
import type {
  BoardTask,
  GlobalChange,
  ScheduledTask,
  SubagentRun,
  WorkDecisionAnswer,
  WorkDecisionClosedReason,
} from '../domain/types.js';

/**
 * Sidebar unread for one bot: the newest entries a reader would actually see as a reply (newest first). This is
 * the row `/api/unread` returns and the row an `activity` event carries — one shape, two delivery paths (R-07).
 */
export interface DmActivity {
  botId: string;
  conversationId: string;
  latestSeq: number;
  recentSeqs: number[];
  /** Server-stored read watermark from `bot_read_watermarks`, omitted when never recorded. */
  readSeq?: number;
}

/** Cross-device read watermark update broadcast when a client advances a bot's `read_seq`. */
export interface ReadWatermarkEvent {
  botId: string;
  readSeq: number;
  updatedAt: number;
}

/** Why an `activity` fired: an unread-worthy entry landed, or a work order changed status. */
export type ActivityReason = 'entry' | 'task';

/**
 * 侧栏可能变了。`bots` 是**受影响** Bot 的未读行（与 `/api/unread` 的行同形，直接拿来更新本地数字），
 * `total` 是行数。若服务端已存水线，每行带上 `readSeq`。
 */
export interface ActivityEvent {
  bots: DmActivity[];
  total: number;
  reason: ActivityReason;
}

/**
 * The bus carries **global** facts only. Per-conversation entries / live state do not ride here: they go through
 * `Platform.subscribe(conversationId)` and reach the client on the same SSE stream (D45).
 *
 * Every member must have a publisher — a variant nobody publishes is a promise nobody keeps, so dead ones
 * (`thread`, `entry`, `live`) stay excluded.
 */
export type PlatformEvent =
  | { type: 'task'; data: BoardTask }
  | { type: 'subagent'; data: SubagentRun }
  | { type: 'schedule'; data: { botId: string; schedule?: ScheduledTask; deletedId?: string } }
  | { type: 'approval'; data: ApprovalRequest }
  | { type: 'approval_resolved'; data: { id: string; status: string } }
  | { type: 'mcp_elicitation'; data: McpElicitationRequest }
  | { type: 'mcp_elicitation_resolved'; data: { id: string; action: McpElicitationAction } }
  | {
      type: 'secret_request_resolved';
      data: { id: string; botId: string; conversationId: string; keyName: string; status: SecretRequestStatus; resolvedAt: number };
    }
  /**
   * 一张决定卡的关闭态变了，别的标签页 / 设备要跟着收起。
   *
   * 两种来源：点选回答（带 `answer`）与「用户在对话框里直接用文字回复了」（带 `closedReason: 'answered_by_text'`，
   * 不带 `answer` —— 文字回答没有结构化答案，D239）。两者至少有一个。
   */
  | {
      type: 'decision_resolved';
      data: {
        conversationId: string;
        workId: string;
        progressId: string;
        answer?: WorkDecisionAnswer;
        closedReason?: WorkDecisionClosedReason;
      };
    }
  | { type: 'notice'; data: { level: 'info' | 'warn' | 'error'; message: string } }
  /** Something a *different* window must refresh; `revision` is monotonic so a client can order/ignore dupes. */
  | { type: 'global'; data: { what: GlobalChange; revision: number } }
  /** R-07（D198）：一个 Bot 的侧栏未读行变了，省掉前端每 60 秒一次 `/api/unread`。 */
  | { type: 'activity'; data: ActivityEvent }
  /** 跨端已读水线推进：别的标签页/设备读到最新 seq，通知其余客户端实时清零徽标。 */
  | { type: 'read'; data: ReadWatermarkEvent }
  /** 某个 Bot 在全局视角下进入/离开工作态（覆盖 DM 对话、工单、分身与定时运行），用于切换 Bot 后保持侧栏状态同步。 */
  | { type: 'bot_status'; data: { botId: string; status: 'idle' | 'busy' | 'waiting' } }
  /** Feature extension controlled state update pushed to clients. */
  | { type: 'ext_state'; data: ExtensionStateEventPayload }
  /** Feature extension interactive card projection update pushed to clients. */
  | { type: 'ext_card'; data: ExtensionCardEventPayload }
  /** Pending follow-up timers changed for a conversation (set, cancelled, fired, or failed). */
  | { type: 'followup'; data: FollowUpEventPayload }
  /** Managed background shell jobs changed for a conversation. */
  | { type: 'bg_job'; data: BackgroundJobEventPayload }
  /** Bounded Swarm collaboration room, member, or message updates. */
  | { type: 'swarm'; data: SwarmEventPayload }
  /**
   * 记忆落盘成功（L1 条目 add/replace/remove/edit、主题文件增删、撤销各发一次；被拒绝的写不发）。
   *
   * `bot` scope 带 `botId`（声明了 `?botId=` 的连接会按它过滤），`user` scope 不带 —— 共享记忆影响所有 Bot，
   * 不带 `botId` 的事件不会被 `server.ts` 的过滤规则丢掉。
   */
  | { type: 'memory'; data: MemoryWriteNotice };

/** Fan-out for SSE. Nothing here is durable: the transcript is, events are just the fast path. */
export class EventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  publish(event: PlatformEvent): void {
    this.emitter.emit('event', event);
  }

  subscribe(listener: (event: PlatformEvent) => void): () => void {
    this.emitter.on('event', listener);
    return () => this.emitter.off('event', listener);
  }
}
