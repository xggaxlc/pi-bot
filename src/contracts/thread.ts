import type { ModelRef, ThinkingLevel } from './bot.js';
import type { BackgroundJobView } from './background-jobs.js';
/**
 * Read-only per-message runtime telemetry projected onto assistant `ThreadEntry` objects.
 * Persisted in `entry-telemetry.db` (`entry_telemetry`) so metrics survive restarts and LRU eviction.
 */
export interface EntryTelemetry {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheHitRatio?: number;
  ttftMs?: number;
  tokensPerSecond?: number;
  model?: string;
  provider?: string;
  durationMs?: number;
  thinkingDurationMs?: number;
  toolCallCount?: number;
}
import type { FollowUpView } from './followup.js';
import type { ScheduledDelivery } from './schedule.js';
import type { SecretRequestView } from './secrets.js';
import type { SwarmCardEntryData, SwarmNoticeEntryData, SwarmWakeEntryData } from './swarm.js';
import type { WorkspaceShareView } from './workspace-share.js';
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

/** `app.feishu-message`（投影为 `role: 'note'`）的结构化字段，供主对话按飞书消息气泡渲染。 */
export interface FeishuMessageEntryData {
  sender: string;
  /** `'owner'` = 主人，`'member'` = 群成员；旧数据或未知值缺省。 */
  role?: 'owner' | 'member';
  /** 飞书消息纯文本正文（不含 `飞书 · 发送人：` 前缀）；仅图片时为 `''`。 */
  text: string;
}

/** 结构化的用户斜杠指令元信息（技能调用 `/skill:<name>` 或外部 ACP `/acp:<id>` / `/<id>`）。 */
export interface UserSlashCommand {
  kind: 'skill' | 'acp';
  name: string;
  label?: string;
  raw: string;
}

export interface ProcessGroupToolSample {
  toolName: string;
  toolArgsPreview?: Record<string, unknown>;
}

export interface ProcessGroupSummary {
  /** Inclusive seq range of all process entries folded into this summary. */
  startSeq: number;
  endSeq: number;
  /** Count of thinking-only assistant entries folded. */
  thinkingCount: number;
  /** Count of non-dispatch tool entries folded. */
  toolCount: number;
  /** Count of failed tool entries folded. */
  failedCount: number;
  /** Merged execution duration in ms (parallel overlapping intervals deduplicated). */
  durationMs?: number;
  /** First-seen distinct tool samples (capped at 16) for localized UI label derivation. */
  toolSamples: ProcessGroupToolSample[];
}

export interface ThreadEntry {
  reply?: MessageReply;
  replyable?: true;
  id: string;
  conversationId: string;
  /** 原始 entry kind：`app.chat` / `app.bot-message` / `pi.reset` …；压缩摘要折行记为 `app.compaction`。 */
  kind: string;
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
    | 'workspace-card'
    | 'swarm-card'
    | 'swarm-wake'
    | 'process-summary';
  text: string;
  /** `user` 气泡：从消息开头剥离的斜杠快捷指令，UI 渲染为独立徽章、不再把原始命令露在气泡正文里。 */
  slashCommand?: UserSlashCommand;
  toolName?: string;
  /** `tool` only: input arguments from the matching assistant `toolCall` block (`ToolCall.arguments`). */
  toolArgs?: Record<string, unknown>;
  /** `tool` only: serialized length when `toolArgs` is omitted from compact payloads (D264); loaded via `/content`. */
  toolArgsChars?: number;
  /**
   * `tool` only: `toolArgs` is **not** the full input — it is a clipped preview (live view) or could not be
   * serialized. The UI must never present/copy it as the real arguments; it has to load the full value from
   * `/content` (D264 / #567 P2). Absent = `toolArgs` is complete.
   */
  toolArgsTruncated?: boolean;
  /**
   * `tool` only: compact scalar preview extracted from oversized `toolArgs` when `toolArgs` itself is
   * omitted from compact payloads (D264). Used only for row labels and one-line summaries — never
   * shown or copied as complete parameters (`/content` still loads the real `toolArgs`).
   */
  toolArgsPreview?: Record<string, unknown>;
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
  /**
   * `work-progress` only: true when the writer had to clip `text` to its own length cap — the trailing `…` in such
   * a text is the platform's, not the model's. Absent = nothing was clipped: entries written before this field
   * existed, and any non-boolean junk, must keep reading as "not truncated" (never as unknown).
   */
  truncated?: boolean;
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
  /**
   * `workspace-card` only: the directory `share_workspace` shared (machine + absolute path + optional note).
   * Display-only — the entry carries no `model`, so nothing here ever reaches the model context. The link is *not*
   * part of it: the frontend asks `GET /api/editor/target?path=…&envId=…` for it.
   */
  workspace?: WorkspaceShareView;
  /** `swarm-card` only: anchor card rendered in the coordinator DM when a Swarm room is created. */
  swarmCard?: SwarmCardEntryData;
  /** `swarm-wake` only: compact collapsible summary of incremental Swarm board messages delivered to a session. */
  swarmWake?: SwarmWakeEntryData;
  /** `note` only: structured Swarm notice payload (close / coordinator pause / coordinator failure). */
  swarmNotice?: SwarmNoticeEntryData;
  /** `note` only (`app.feishu-message`): structured Feishu group message payload for bubble rendering. */
  feishu?: FeishuMessageEntryData;
  /** `assistant` only: read-only per-message runtime telemetry for message footer plugins. */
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
  /**
   * `process-summary` only (client-projected, never stored in SQLite, D281): lightweight summary of a
   * contiguous run of intermediate process entries whose individual steps load lazily on expand.
   */
  processSummary?: ProcessGroupSummary;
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
  /**
   * 客户端提交时附带的本次提交唯一标识：用于 SSE 队列快照与本地乐观项按提交身份配对，
   * 避免仅靠文本前缀匹配把前一条消息误认成新消息。
   */
  clientSubmissionId?: string;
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
  /** `user` 排队项：对应条目的结构化斜杠指令，队列行渲染为紧凑徽章（保留 `text` 原文用于编辑）。 */
  slashCommand?: UserSlashCommand;
}

/** 排队消息撤回编辑前在原队列中的前后邻居 ID（用于编辑完插回原位）。 */
export interface QueuedEditAnchor {
  leadingIds: string[];
  trailingIds: string[];
}

/** 从队列撤回主输入框编辑的完整消息载荷。 */
export interface EditableQueuedMessage {
  submissionId: string;
  conversationId: string;
  text: string;
  mode: 'steer' | 'followUp';
  attachments?: ThreadAttachment[];
  reply?: MessageReply;
  anchor: QueuedEditAnchor;
}

export type BeginEditQueueItemResult =
  | { ok: true; item: EditableQueuedMessage }
  | { ok: false; reason: 'not_found' | 'already_placed' | 'not_editable' };

/**
 * 服务端留底的「正在编辑」状态（N1）：`begin-edit` 撤出消息后写进 `app.queue-edit`，保存 / 取消时清掉。
 *
 * 前端拿它做**重开恢复**：响应丢失、编辑中关页面、换设备之后，消息已经不在队列里，只有这份留底能把文本与
 * 附件引用回填输入框，并提示「上次编辑未保存，已恢复」。
 */
export interface PendingQueueEditView {
  submissionId: string;
  text: string;
  mode: 'steer' | 'followUp';
  attachments?: ThreadAttachment[];
  reply?: MessageReply;
  anchor: QueuedEditAnchor;
  /** 撤出时间：同一条消息的两次编辑靠它区分，也是留底多久没动的唯一线索。 */
  startedAt: number;
}

export interface ReinsertQueueItemResult {
  ok: true;
  state: 'queued' | 'started' | 'idle_rejected';
  conversationId: string;
  submissionId?: string;
  mode?: 'steer' | 'followUp';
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
  /** Ephemeral phase hint (e.g. slow ACP `session/load`), not persisted in conversation history. */
  statusHint?: string;
  failure?: string;
  tools: {
    callId: string;
    name: string;
    status: string;
    output?: string;
    args?: Record<string, unknown>;
    /** `args` is a clipped preview: load the full input from `/content` (never copy the preview). */
    argsTruncated?: boolean;
    /** Serialized length of the **full** args, for the「共 N 字符」hint. Only set together with `argsTruncated`. */
    argsChars?: number;
    entryId?: string;
  }[];
  nestedTools?: LiveNestedToolProgress[];
  queue?: QueuedSubmission[];
  /**
   * 一条已从队列撤出、正在输入框里编辑的消息（N1）。重新打开会话时前端据此回填输入框并提示
   * 「上次编辑未保存，已恢复」；保存 / 取消后消失。
   */
  pendingQueueEdit?: PendingQueueEditView;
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
  /** Visible managed background shell jobs (`background_jobs`), ordered running-first then newest-first, absent when empty. */
  backgroundJobs?: BackgroundJobView[];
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
  /** 按时间序紧邻的下一段（更新话题）段首 entry id；当前话题为 null。 */
  nextTopicId?: string | null;
}

export interface TopicsPayload {
  topics: Topic[];
  /** 扫描到上限就停了：更早的话题没列出来。 */
  truncated: boolean;
}

/**
 * `GET /api/threads/:cid/topics?paged=1&limit=&cursor=`：一页话题，**新→旧**。
 *
 * 排序在服务端，因为一页是「已排序序列上的一个窗口」：按升序（老→新）切页再在前端把每页倒过来，第 2 页
 * 仍然比第 1 页更老，整体顺序是乱的。`cursor` 也建在同一套排序上（`index` 比游标小），所以分页之间既不会
 * 漏项也不会重项。
 *
 * `index` 仍然是话题在全会话里的真实序号（1 = 最老），所以「#7」不管怎么分页都指同一个话题。
 */
export interface TopicsPage {
  /** 本页话题，新→旧；`isCurrent` 只可能是本页第一条（且只是第一页时）。 */
  topics: Topic[];
  /** 继续往更老的方向翻（`?cursor=`）；`null` = 已经到最老一页。 */
  nextCursor: string | null;
  /** 服务端扫到的**全部**话题数（不是本页条数），可直接显示成「50 / 137」。 */
  total: number;
  /** 扫描到上限就停了：比本页更老的话题可能缺失。 */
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
 * 有正文的 assistant 输出、跳 Bot 消息、定时任务汇报、Bot 主动投递的文件、密钥请求、扩展交互卡、
 * 工作区卡片。
 *
 * 用户自己发的消息、工具调用/结果、只有思考没有正文的轮次、任务卡、上下文重置与压缩摘要都不算。
 *
 * 工作区卡片（V-1）算未读：它是 Bot 主动推进聊天的一句「入口在这儿」，与 `bot-file` / `secret-request`
 * 同一类只显示交付。不算的话，Bot 发了卡而用户当时在别的会话，侧栏既不亮红点也没有 `unread` 事件 ——
 * 那张卡要等用户自己翻回去才会被发现。
 */
export function countsAsUnread(entry: Pick<ThreadEntry, 'role' | 'text'> | undefined): boolean {
  if (!entry) return false;
  if (entry.role === 'assistant') return entry.text.trim().length > 0;
  return (
    entry.role === 'bot-message' ||
    entry.role === 'scheduled-report' ||
    entry.role === 'bot-file' ||
    entry.role === 'secret-request' ||
    entry.role === 'workspace-card'
  );
}

/**
 * 判断一条 `ThreadEntry` 是否属于可折叠的纯中间过程步骤（非派单工具调用，或只有思考没有正文的 assistant 回合）。
 * 与前端过程组折叠、服务端分页可见消息计数（D281）共用同一口径；`process-summary` 自身已是折叠摘要，返回 `false`。
 */
export function isProcessThreadEntry(
  entry: Pick<ThreadEntry, 'role' | 'isDispatch' | 'error' | 'attachments' | 'text' | 'thinking' | 'thinkingChars'>,
): boolean {
  if (entry.role === 'tool') return entry.isDispatch !== true;
  if (entry.role === 'assistant') {
    if (entry.error) return false;
    if (entry.attachments && entry.attachments.length > 0) return false;
    if ((entry.text ?? '').trim().length > 0) return false;
    return (
      Boolean(entry.thinking?.trim()) ||
      (typeof entry.thinkingChars === 'number' && Number.isFinite(entry.thinkingChars) && entry.thinkingChars > 0)
    );
  }
  return false;
}

/** 条目覆盖的最小真实 seq：`process-summary` 取区间起点 `startSeq`，普通条目取自身 `seq`。 */
export function entryMinSeq(entry: Pick<ThreadEntry, 'seq' | 'processSummary'>): number {
  return entry.processSummary ? entry.processSummary.startSeq : entry.seq;
}

/** 条目覆盖的最大真实 seq：`process-summary` 取区间终点 `endSeq`，普通条目取自身 `seq`。 */
export function entryMaxSeq(entry: Pick<ThreadEntry, 'seq' | 'processSummary'>): number {
  return entry.processSummary ? entry.processSummary.endSeq : entry.seq;
}

const EXPLICIT_SKILL_SLASH_RE = /^(\/skill:([^\s/\\]+))(?:\s+([\s\S]*))?$/i;
const EXPLICIT_ACP_SLASH_RE = /^(\/acp:([a-zA-Z0-9][a-zA-Z0-9._-]{0,63}))\s+([\s\S]+)$/i;

/** 校验并规范化存储层传入的 `UserSlashCommand`。 */
export function normalizeStoredUserSlashCommand(raw: unknown): UserSlashCommand | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as { kind?: unknown; name?: unknown; label?: unknown; raw?: unknown };
  if (obj.kind !== 'skill' && obj.kind !== 'acp') return undefined;
  if (typeof obj.name !== 'string' || !obj.name.trim()) return undefined;
  if (typeof obj.raw !== 'string' || !obj.raw.startsWith('/') || /\s/.test(obj.raw)) return undefined;
  const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : undefined;
  return {
    kind: obj.kind,
    name: obj.name.trim(),
    ...(label ? { label } : {}),
    raw: obj.raw,
  };
}

/** 按已知 `command.raw` 剥离用户消息开头的斜杠指令；不匹配时返回 `null`（例如编辑后已改掉指令）。 */
export function stripStoredUserSlashCommand(
  text: string,
  command: UserSlashCommand,
): { command: UserSlashCommand; body: string } | null {
  const trimmed = text.trim();
  if (!command.raw || trimmed.length < command.raw.length) return null;
  if (trimmed.slice(0, command.raw.length).toLowerCase() !== command.raw.toLowerCase()) return null;
  if (trimmed.length > command.raw.length && !/\s/.test(trimmed[command.raw.length]!)) return null;
  return {
    command,
    body: trimmed.slice(command.raw.length).trim(),
  };
}

/**
 * 解析显式带命名空间的斜杠指令（`/skill:<name>` 或 `/acp:<id>`），与普通文本（如 `/etc/hosts`、未知裸 `/foo`）隔离。
 */
export function parseExplicitUserSlashCommand(
  text: string,
): { command: UserSlashCommand; body: string } | null {
  const trimmed = text.trim();
  const skillMatch = EXPLICIT_SKILL_SLASH_RE.exec(trimmed);
  if (skillMatch) {
    const raw = skillMatch[1]!;
    const name = skillMatch[2]!;
    if (!name || name === '.' || name === '..' || name.includes('\0')) return null;
    return {
      command: { kind: 'skill', name, raw },
      body: (skillMatch[3] ?? '').trim(),
    };
  }
  const acpMatch = EXPLICIT_ACP_SLASH_RE.exec(trimmed);
  if (acpMatch) {
    const raw = acpMatch[1]!;
    const name = acpMatch[2]!;
    const body = (acpMatch[3] ?? '').trim();
    if (!name || !body) return null;
    return {
      command: { kind: 'acp', name, raw },
      body,
    };
  }
  return null;
}

