import type { ModelRef, ThinkingLevel } from './bot.js';
import type { EntryTelemetry, ExtCardView } from './extensions.js';
import type { FollowUpView } from './followup.js';
import type { ScheduledDelivery } from './schedule.js';
import type { SecretRequestView } from './secrets.js';
import type {
  WorkDecisionAnswer,
  WorkDecisionClosedReason,
  WorkDecisionOption,
  WorkDecisionQuestion,
  WorkProgressKind,
} from './work.js';

export type ThreadKind = 'dm' | 'task' | 'group';

export type SendMode = 'steer' | 'followUp' | 'interrupt';

export interface ThreadAttachment {
  name: string;
  kind: 'image' | 'video' | 'text' | 'file';
  url: string;
  /** Size in bytes when the writer recorded one (`send_file` does; user uploads predate it). Display only. */
  bytes?: number;
}

export interface ThreadNestedCall {
  id: number;
  name: string;
  args: string;
  status: 'running' | 'ok' | 'error' | 'cancelled';
  durationMs?: number;
  error?: string;
}

export interface LiveNestedToolProgress {
  callId: string;
  parentCallId: string;
  name: string;
  status: string;
  args?: string;
  output?: string;
  isError?: boolean;
  durationMs?: number;
  error?: string;
}

export interface MessageReply {
  entryId: string;
  preview: string;
}

/**
 * Transcript entry kinds this build writes, projects, or must still recognize.
 *
 * This union is the authority. Hidden kinds (`app.work-answer`, `app.secret-answer`,
 * `app.ext-action-reply`, `app.approval-resume`, wake-style `app.scheduled-report`,
 * and the `app.bot-file-removed` tombstone) stay in the union even when
 * `formatThreadEntry` returns `undefined`. `app.compaction` is the projected kind
 * for a raw `pi.compaction` record. Durable-native kinds (`pi.user` / `pi.assistant` /
 * `pi.tool` / `pi.tool-result` / `pi.system`) are included because they appear as
 * `ThreadEntry.kind` (or may already exist in historical transcripts).
 *
 * Unknown runtime strings must be degraded in the projection layer without throwing;
 * do not widen this field back to `string`.
 */
export type ThreadEntryKind =
  | 'app.chat'
  | 'app.note'
  | 'app.work-progress'
  | 'app.work-answer'
  | 'app.approval-resume'
  | 'app.bot-message'
  | 'app.task-card'
  | 'app.scheduled-report'
  | 'app.bot-file'
  | 'app.bot-file-removed'
  | 'app.secret-request'
  | 'app.secret-answer'
  | 'app.ext-card'
  | 'app.ext-action-reply'
  | 'app.followup-wake'
  | 'app.webhook-event'
  | 'app.compaction'
  | 'pi.reset'
  | 'pi.compaction'
  | 'pi.assistant'
  | 'pi.user'
  | 'pi.tool'
  | 'pi.tool-result'
  | 'pi.system';

/**
 * Derived from {@link ThreadEntryKind}. Adding a union member without a key here fails `tsc`.
 * This is not a second authority.
 */
export const THREAD_ENTRY_KIND_FLAGS = {
  'app.chat': true,
  'app.note': true,
  'app.work-progress': true,
  'app.work-answer': true,
  'app.approval-resume': true,
  'app.bot-message': true,
  'app.task-card': true,
  'app.scheduled-report': true,
  'app.bot-file': true,
  'app.bot-file-removed': true,
  'app.secret-request': true,
  'app.secret-answer': true,
  'app.ext-card': true,
  'app.ext-action-reply': true,
  'app.followup-wake': true,
  'app.webhook-event': true,
  'app.compaction': true,
  'pi.reset': true,
  'pi.compaction': true,
  'pi.assistant': true,
  'pi.user': true,
  'pi.tool': true,
  'pi.tool-result': true,
  'pi.system': true,
} as const satisfies Record<ThreadEntryKind, true>;

export const THREAD_ENTRY_KINDS = Object.keys(THREAD_ENTRY_KIND_FLAGS) as ThreadEntryKind[];

export function isThreadEntryKind(value: string): value is ThreadEntryKind {
  return Object.prototype.hasOwnProperty.call(THREAD_ENTRY_KIND_FLAGS, value);
}

export interface ThreadEntry {
  reply?: MessageReply;
  replyable?: true;
  id: string;
  conversationId: string;
  /** 原始或投影后的 entry kind：`app.chat` / `app.bot-message` / `pi.reset` …；压缩摘要折行记为 `app.compaction`。 */
  kind: ThreadEntryKind;
  /**
   * Structured entries: bot-to-bot messages, task cards, context resets and compaction summaries come with
   * their own role instead of being re-parsed from text. `divider` + `kind === 'app.compaction'` is the
   * collapsible compaction summary line.
   */
  role:
    | 'user'
    | 'assistant'
    | 'tool'
    | 'note'
    | 'system'
    | 'bot-message'
    | 'task-card'
    | 'scheduled-report'
    | 'divider'
    | 'bot-file'
    | 'work-progress'
    | 'secret-request'
    | 'ext-card';
  text: string;
  toolName?: string;
  /**
   * `tool` only: this tool result is a hand-off between bots (`assign_task`).
   *
   * The verdict is decided **here and only here** — the server compares the tool name (a protocol field it already
   * has) and the UI reads this boolean. Absent = false (old fixtures, old payloads).
   */
  isDispatch?: boolean;
  /**
   * Wall-clock time in ms, or **0 when unknown**. Read from the entry's own `data.at` (what this app writes);
   * entries written before that field existed, and entries the harness writes itself (`pi.reset`,
   * `pi.compaction`, assistant output), have no time — it is never invented. Display only: order by `seq`.
   */
  ts: number;
  /**
   * `Number(record.id)`. Entry ids are allocated from a strictly increasing counter, so this is the
   * durable ordering key: chronological across restarts, unlike `ts`.
   */
  seq: number;
  taskId?: string;
  /**
   * `tool` only: the tool result's own verdict (`isError`). This is the **only** failure signal the UI may use —
   * "no matching board row yet" is a race, not a failure (D44). Absent on every other role.
   */
  failed?: boolean;
  /** `tool` / `app.scheduled-report`: dispatched task or schedule title, from structured fields (never parsed from text). */
  title?: string;
  /**
   * `tool` only: nested tool calls executed inside this call (`codemode`).
   */
  nestedCalls?: ThreadNestedCall[];
  /**
   * `tool` only: tool execution duration in ms from `ToolResultMessage.durationMs`.
   */
  durationMs?: number;
  /**
   * `assistant` / `tool` only: execution start wall-clock timestamp in ms (from `AssistantMessage.timestamp`
   * or `ToolResultMessage.timestamp - durationMs`). Used strictly to deduplicate overlapping parallel intervals
   * in process summaries; display timestamps still use `ts` (`data.at`, D28).
   */
  startedAt?: number;
  /**
   * `app.compaction` only: the `seq` of the first entry the compaction **kept** (`record.head`). A compaction
   * summary is appended at the tail but describes a boundary further up, so the UI sorts it by this key to draw
   * the hairline where the context was actually cut (D39). Absent when the head is unknown or outside the window
   * (old data, truncated topic): the divider then keeps its own place, which is the tail.
   */
  anchorSeq?: number;
  /** `app.bot-message`: sending and receiving bot of the message. */
  from?: string;
  to?: string;
  /**
   * `app.bot-message`: which way the message goes. `'reply'` = the executor's result coming back; `'request'` = a
   * message *to* this bot — a hand-off **or** a plain `send_message`. Whether it creates work is `handoff` (D189).
   */
  direction?: 'request' | 'reply';
  /**
   * `app.bot-message` only: this request is a **hand-off** — it names the work it creates (`data.taskId`).
   * A plain `send_message` is also `direction: 'request'`; it names no work and sets no flag (D189).
   */
  handoff?: boolean;
  /**
   * `app.bot-message` only: what kind of message this is, when it is not an ordinary bot-to-bot message.
   *
   * `'worker-round'` = a historical self-addressed wake-up「后台回合结束」kept so old transcripts still render.
   * `'subagent-done'` = a private subagent posting its result back to the parent (D131). `'work-batch'` = several
   * receipts merged into one self-addressed delivery「[本窗口 N 项回执]」(D172 / D222). None of them is a hand-off,
   * so the UI branches on this field instead of matching a text prefix (D123).
   */
  notice?: 'worker-round' | 'subagent-done' | 'work-batch';
  /** `app.bot-message` + `notice: 'worker-round'`: how that round ended. */
  roundStatus?: 'done' | 'unanswered' | 'cancelled';
  /** `app.task-card` / `app.scheduled-report`: task status at write time or run outcome. */
  status?: string;
  /** `app.task-card`: who the card is for. `outbound` is the delegator, `inbound` is the executor. */
  cardDirection?: 'inbound' | 'outbound';
  /** `app.task-card`: `delivered` marks the executor's completion card. */
  phase?: string;
  /** `app.task-card`: short conclusion on a delivery card. */
  summary?: string;
  /** `app.scheduled-report`: structured metadata for scheduled task completion notifications. */
  scheduleId?: string;
  runId?: string;
  scheduleSummary?: string;
  trigger?: 'scheduled' | 'manual';
  workerConversationId?: string;
  /**
   * `app.scheduled-report` only: how this run actually reached the chat (S-a / D151, D220).
   * `card` = 直投、不叫醒；`wake` = 卡片 + 叫醒；`if_needed` = 有问题才通知且已送达并叫醒。
   * **缺省 = 写入于该字段之前**：UI 不渲染送达行，也不渲染跟进按钮。
   */
  deliver?: ScheduledDelivery;
  /** `app.scheduled-report` only: 计划触发时间（被认领的 `next_run_at`；手动触发是开始时间）。缺省用 `ts`。 */
  runAt?: number;
  error?: string;
  attachments?: ThreadAttachment[];
  /**
   * `work-progress` only: the work this entry belongs to — a work order id, a private subagent id, a scheduled run
   * id, or `dm:<conversationId>` for a decision asked in the bot's main chat (D148).
   */
  workId?: string;
  /**
   * `work-progress` only: what kind of report this is. Empty when the writer stored a kind this build does not know
   * — the entry is still projected (never dropped), it just draws as a plain progress line.
   */
  progressKind?: WorkProgressKind;
  /** `work-progress` + `progressKind: 'decision'`: the 2–4 buttons the platform accepted (ids filled in). */
  options?: WorkDecisionOption[];
  /** `work-progress` + `progressKind: 'decision'`: always true — the platform adds「其他…」itself (D148). */
  allowCustom?: boolean;
  /** `work-progress` + `progressKind: 'decision'`: true when multiple options may be picked (`optionIds`). */
  multiSelect?: boolean;
  /** `work-progress` + `progressKind: 'decision'`: 1–4 structured questions when asking multiple questions together. */
  questions?: WorkDecisionQuestion[];
  /**
   * `work-progress` + `progressKind: 'decision'`: the answer, looked up from `work_decisions` at projection time.
   * It is **not** in the entry: an entry cannot be edited, so the card's own state lives in its own row (D148).
   */
  answeredWith?: WorkDecisionAnswer;
  /** `work-progress` + `progressKind: 'decision'`: why the card can no longer be answered (absent = answerable). */
  closedReason?: WorkDecisionClosedReason;
  /** `secret-request` only: projected non-plaintext metadata + resolution status from `secret_requests`. */
  secretRequest?: SecretRequestView;
  /** `ext-card` only: projected interactive card state from `extensions.db` (`ext_cards`). */
  extCard?: ExtCardView;
  /** `assistant` only: read-only per-message runtime telemetry for declarative footer extensions. */
  telemetry?: EntryTelemetry;
  /**
   * `assistant` only: the model's structured reasoning, taken from the response's `type: 'thinking'` blocks
   * (pi-ai `ThinkingContent`) in the order the model produced them. Never mixed into `text`, never indexed
   * into memory (`indexEntry`) — the UI renders it as a collapsible card of its own.
   *
   * Redacted blocks (`redacted === true`) are skipped, and `thinkingSignature` is never forwarded: it is an
   * opaque provider payload, and for a redacted block it *is* the encrypted reasoning. Absent when the
   * response reasoned about nothing.
   */
  thinking?: string;
  /**
   * `assistant` only, list/window/SSE projections (D264): the character length of `thinking` when the
   * body itself is omitted. The client shows the thinking card from this marker and fetches the body
   * from `GET /api/threads/:cid/entries/:entryId/thinking` when the user expands it. Absent when the
   * turn had no reasoning, or when this payload already includes `thinking`.
   */
  thinkingChars?: number;
  /**
   * `tool` (non-dispatch) and `app.compaction` only, list/window/SSE projections: the character length
   * of `text` when the body itself is omitted. The client shows the expand affordance from this marker
   * and fetches the body from `GET /api/threads/:cid/entries/:entryId/content` on expand.
   */
  textChars?: number;
}

/**
 * 开发者视图（T-i / R-18）要的那一轮提示词：**最近一条发给模型的用户消息**，以及它属于哪一轮。
 */
export interface PromptPreviewView {
  conversationId: string;
  /**
   * 空态。`no-round` = 这个会话还没有任何一轮（新建的 DM）；`unavailable` = 会话不存在或读不出来。
   */
  empty?: 'no-round' | 'unavailable';
  /** 那一轮发给模型的正文（`model[0].content` 的文本部分），原样，不裁切。 */
  text?: string;
  /** 当前会话发给模型的完整系统提示词（重放 `pi.system` 后的有效系统提示词），原样，不裁切。 */
  systemPrompt?: string;
  /** 那一轮的时间（ms，与 `ThreadEntry.ts` 同一份 `data.at` 口径）；`0` = 记录里没有时间。 */
  at: number;
  /** 那一轮在会话里的 entry 序号（严格递增）—— 与 `at` 一起说明「这是哪一轮」。 */
  seq?: number;
  /** 谁发起的：`user` = 用户在输入框写的，`bot` = Bot 之间发来的，`system` = 平台注入（定时叫醒等）。 */
  origin?: 'user' | 'bot' | 'system';
}

export interface QueuedSubmission {
  id: string;
  text: string;
  mode: 'steer' | 'followUp';
  /**
   * Who wrote it: `user` typed it in the composer, `bot` is a bot-to-bot message (request or reply) admitted
   * as an input, `system` is anything else. Optional to tolerate legacy snapshots; defaults to `'user'` in UI.
   */
  origin?: 'user' | 'bot' | 'system';
  /** Sender bot id when `origin === 'bot'`. */
  from?: string;
  /** Recipient bot id when `origin === 'bot'` (a platform notice is self-addressed: `from === to`). */
  to?: string;
  /**
   * `app.bot-message` only, and only the kinds this build knows: what the row **is** while it still waits in the
   * queue. Without it a queued subagent receipt renders as an ordinary message (「收到 <这只 Bot> 的消息」) — the
   * bot talking to itself. Same whitelist as the landed entry (`live-view-entries.ts`), same reason (D123: classify
   * on structured fields, never on copy).
   */
  notice?: 'worker-round' | 'subagent-done' | 'work-batch';
  /** Image attachments of a queued input, so the UI can show thumbnails before it is placed. */
  attachments?: ThreadAttachment[];
}

/** One compaction the runtime is running, shaped from pi-durable's `CompactionStatus`. */
export interface CompactionView {
  /** The compaction task's id. */
  id?: string;
  /** Why it runs: `manual` (`compact()`), a `threshold` in generation preparation, or a context `overflow`. */
  trigger: 'manual' | 'threshold' | 'overflow' | string;
  /** A generation waits for it — the run the user is watching is blocked on this compaction. */
  blocking?: boolean;
  /** Attempt count, so a UI can say it is retrying. */
  attempt?: number;
  /** A scheduled retry's delay end, and why the last attempt failed. */
  retryAt?: number;
  error?: string;
}

/** The newest compaction that failed since one last succeeded (`LiveState.compactionFailure`). */
export interface CompactionFailureView {
  id?: string;
  trigger: 'manual' | 'threshold' | 'overflow' | string;
  error: string;
}

export type TodoItemStatus = 'pending' | 'in_progress' | 'completed';

export interface TodoItemView {
  id: string;
  text: string;
  status: TodoItemStatus;
}

export interface LiveStateView {
  conversationId: string;
  running: boolean;
  /**
   * 主对话弹出决定卡 / 凭据卡 / 审批卡后，本轮已 terminate，但 afterRun hold 还在等用户：
   * 会话仍 busy，`pi.inbox` 里的排队不会被接走。
   */
  waitingForUser?: boolean;
  partial: string;
  /**
   * Reasoning blocks of the in-flight generation, same extraction and same redaction rule as
   * `ThreadEntry.thinking`. Empty when the run is not reasoning (or does not expose it).
   */
  partialThinking?: string;
  failure?: string;
  tools: { callId: string; name: string; status: string; output?: string }[];
  nestedTools?: LiveNestedToolProgress[];
  queue?: QueuedSubmission[];
  /** Tool rounds this run has taken. Resets to 0 on every run. */
  turns?: number;
  /** The conversation's cap, so a UI can show `turns/maxTurns`. */
  maxTurns?: number;
  /** Prompt tokens of the last model response (input + cacheRead + cacheWrite) ≈ the context in use. */
  contextTokens?: number;
  /** The conversation model's context window; absent when the catalog does not know it. */
  contextWindow?: number;
  /** Cache-read tokens of the last model response (`usage.cacheRead`). */
  cacheReadTokens?: number;
  /** Cache hit ratio (`cacheRead / (input + cacheRead + cacheWrite)`) in `[0, 1]` of the last model response. */
  cacheHitRatio?: number;
  /**
   * Time to first token (ms) of the latest streamed assistant response in this conversation:
   * monotonic elapsed time from stream start to the first content event (text, reasoning, or tool call).
   */
  ttftMs?: number;
  /**
   * Output generation speed (tokens/s) of the last measurable model response, timed over the decode window
   * (`DecodeOf`: answer tokens from `firstTextMs` when reasoning is present, else from `ttftMs`, with burst/held filters).
   */
  tokensPerSecond?: number;
  /** Stored `pi.agent.model` for this conversation, when configured on the agent doc. */
  model?: ModelRef;
  /** Stored `pi.agent.thinkingLevel` for this conversation, when configured on the agent doc. */
  thinkingLevel?: ThinkingLevel;
  /** Compactions in flight, in task id order; empty when none. */
  compactions?: CompactionView[];
  /** The newest compaction failure, kept after the task ends so a UI can explain a retry. */
  compactionFailure?: CompactionFailureView | null;
  /** Todo list of this conversation (`app.todos`), absent when empty. */
  todos?: TodoItemView[];
  /** Pending one-shot follow-up timers (`follow_ups`), ordered by `fireAt ASC`, absent when empty. */
  followUps?: FollowUpView[];
}

/** `GET /api/threads/:cid/topics` 里的一段（两次 `pi.reset` 之间）。`id` 是段首 entry id。 */
export interface Topic {
  /** 段首 entry id：`pi.reset` 那条，最老一段是它扫到的最旧 entry。可直接当 `?around=` 用。 */
  id: string;
  /** 从 1 开始，按时间正序（1 = 最老）。 */
  index: number;
  /** 段内最早一条的时间；老数据没有时间戳时为 null（不要编造）。 */
  startedAt: number | null;
  entryCount: number;
  /** 段内第一条非空文本（优先用户消息）的摘要。 */
  preview: string;
  isCurrent: boolean;
}

export interface TopicsPayload {
  topics: Topic[];
  /** 扫描到上限就停了：更早的话题没列出来。 */
  truncated: boolean;
}

/** `GET /api/threads/:cid/entries`：`entries` 恒按时间正序；`nextCursor` 往旧，`prevCursor` 往新。 */
export interface HistoryPage<TCursor = string> {
  readonly entries: ThreadEntry[];
  readonly nextCursor: TCursor | null;
  readonly prevCursor: TCursor | null;
}

/**
 * 侧边栏未读、页内未读分割线与底部胶囊共用的单一未读口径：只数「用户真正能看到的 Bot 回复」——
 * 有正文的 assistant 输出、跳 Bot 消息、定时任务汇报、Bot 主动投递的文件、密钥请求、扩展交互卡。
 *
 * 用户自己发的消息、工具调用/结果、只有思考没有正文的轮次、任务卡、上下文重置与压缩摘要都不算。
 */
export function countsAsUnread(entry: Pick<ThreadEntry, 'role' | 'text'> | undefined): boolean {
  if (!entry) return false;
  if (entry.role === 'assistant') return entry.text.trim().length > 0;
  return (
    entry.role === 'bot-message' ||
    entry.role === 'scheduled-report' ||
    entry.role === 'bot-file' ||
    entry.role === 'secret-request' ||
    entry.role === 'ext-card'
  );
}

