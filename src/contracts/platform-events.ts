/**
 * 全局 SSE 事件（`GET /api/events`）的共享契约。
 *
 * `PlatformEvent['type']` 是全局事件名的唯一源。需要运行时数组时，必须从该联合派生
 *（{@link PLATFORM_EVENT_TYPE_FLAGS} 使用 `satisfies Record<PlatformEvent['type'], true>`）。
 * 会话流 typenames（{@link SessionStreamEventType}）单独建模，不进入 `PlatformEvent`。
 *
 * 本模块只含类型与从联合派生的标志对象，不引入 `EventBus` 或 `node:*`。
 */
import type { ExtensionCardEventPayload, ExtensionStateEventPayload } from './extensions.js';
import type { FollowUpEventPayload } from './followup.js';
import type { SecretRequestStatus } from './secrets.js';
import type { GlobalChange } from './bot.js';
import type { ScheduledTask } from './schedule.js';
import type {
  ApprovalRequest,
  BoardTask,
  SubagentRun,
  WorkDecisionAnswer,
  WorkDecisionClosedReason,
} from './work.js';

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
  | { type: 'followup'; data: FollowUpEventPayload };

export type PlatformEventType = PlatformEvent['type'];

/**
 * 从 {@link PlatformEvent} 联合派生的穷举标志。新增变体未列入此处则 `tsc` 红；多写一个不在联合里的键同样红。
 * 这不是第二份权威源。
 */
export const PLATFORM_EVENT_TYPE_FLAGS = {
  task: true,
  subagent: true,
  schedule: true,
  approval: true,
  approval_resolved: true,
  secret_request_resolved: true,
  decision_resolved: true,
  notice: true,
  global: true,
  activity: true,
  read: true,
  bot_status: true,
  ext_state: true,
  ext_card: true,
  followup: true,
} as const satisfies Record<PlatformEventType, true>;

export const PLATFORM_EVENT_TYPES = Object.keys(PLATFORM_EVENT_TYPE_FLAGS) as PlatformEventType[];

/**
 * 会话流 typenames（同一条 `EventSource` 上的会话级帧）。不是 `PlatformEvent`，不要并进该联合。
 */
export type SessionStreamEventType = 'connected' | 'snapshot' | 'entries' | 'live' | 'ping';

export const SESSION_STREAM_EVENT_TYPE_FLAGS = {
  connected: true,
  snapshot: true,
  entries: true,
  live: true,
  ping: true,
} as const satisfies Record<SessionStreamEventType, true>;

export const SESSION_STREAM_EVENT_TYPES = Object.keys(SESSION_STREAM_EVENT_TYPE_FLAGS) as SessionStreamEventType[];
