import path from 'node:path';
import type { ConversationView, EntryRecord } from '@earendil-works/pi-durable';
import { ATTACHMENT_NOTE_MARK } from '../attachments.js';
import { BOT_FILE_REMOVED_KIND, parseBotFileRemoved } from '../outbound-files.js';
import { isAttachmentPresent, visibleAttachments } from '../uploads-gc.js';
import type { DomainStore } from '../domain/store.js';
import type {
  WorkDecisionAnswer,
  WorkDecisionClosedReason,
  WorkDecisionOption,
  WorkProgressKind,
} from '../domain/types.js';
import { WORK_PROGRESS_KINDS } from '../domain/types.js';
import { createLogger } from '../log.js';
import type { ThreadDoc } from './docs.js';
import { conversationKey } from './ids.js';
import type { ModelManager } from './models.js';

const log = createLogger('platform');

/**
 * 派单工具的唯一服务端对照（W-w）：只认 `assign_task`。
 *
 * `delegate_task` 已经不存在（`bot-comm.ts` 的 `assign_task` 取代了它），留着它只会让「工具改名 → 折叠悄悄失效」。
 * 工具名对照**只在服务端这一处**：前端读 `entry.isDispatch`，不再自己比对工具名（07-spec-web-batch2 §3 第 4 条）。
 */
const DISPATCH_TOOL_NAME = 'assign_task';

/**
 * The runtime wraps a compaction summary in an English sentence and `<summary>` tags. Both are noise in the UI:
 * strip them, keep the markdown body. An empty result falls back to the raw text so nothing ever renders blank.
 */
export function cleanCompactionSummary(raw: string): string {
  const cleaned = raw
    .replace(/^\s*the conversation history before this point was compacted into the following summary:?\s*/i, '')
    .replace(/<\/?summary>/gi, '')
    .trim();
  return cleaned || raw.trim();
}

/**
 * Strips internal system prompt prefixes and attachment guide text injected for the LLM
 * from user messages, so UI and indexes only see the clean text the user actually wrote.
 * If the user only sent attachments with no text, returns empty string `""`.
 *
 * **This is the only place user text is cleaned for display** (W-w)：前端不再自己剥一遍前缀 / 引导语。
 * 末尾那几行 `图片：xxx` / `文件：xxx` 是旧版本写进用户消息里的（`displayMessage` 已经不再追加），
 * 但旧记录仍在库里 —— 裁切跟着这一份走，不要挪回前端（07-spec-web-batch2 §3 第 1 条）。
 */
export function cleanUserMessageText(rawText: string): string {
  if (!rawText) return '';
  let text = rawText.replace(/^\[来自系统真实用户本人\](?:（[^）\n]*）)?：\s*/, '');
  const markIdx = text.indexOf(ATTACHMENT_NOTE_MARK);
  if (markIdx !== -1) {
    text = text.slice(0, markIdx);
  } else {
    const rawGuideIdx = text.indexOf('这些文件已经在磁盘上。');
    if (rawGuideIdx !== -1) {
      text = text.slice(0, rawGuideIdx);
    }
  }
  const lines = text.split(/\r?\n/);
  let last = lines.length - 1;
  while (last >= 0) {
    const line = lines[last].trim();
    if (line === '') {
      last -= 1;
      continue;
    }
    if (/^(?:图片|文件)：/.test(line)) {
      last -= 1;
      continue;
    }
    break;
  }
  return lines.slice(0, last + 1).join('\n').trim();
}

export interface ThreadAttachment {
  name: string;
  kind: 'image' | 'text' | 'file';
  url: string;
  /** Size in bytes when the writer recorded one (`send_file` does; user uploads predate it). Display only. */
  bytes?: number;
}

export interface ThreadEntry {
  id: string;
  conversationId: string;
  kind: string;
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
    | 'work-progress';
  text: string;
  toolName?: string;
  /**
   * `tool` only: this tool result is a hand-off between bots (`assign_task`).
   *
   * The verdict is decided **here and only here** — the server compares the tool name (a protocol field it already
   * has) and the UI reads this boolean. Parsing the tool name in the front end meant a rename silently dropped the
   * collapsed card (W-w / 07-spec-web-batch2 §3 第 4 条). Absent = false (old fixtures, old payloads).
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
  /** `tool` only: the dispatched task's title, from the tool's structured `details` (never parsed from text). */
  title?: string;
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
   * `'subagent-done'` = a private subagent posting its result back to the parent (D131). Neither is a hand-off,
   * so the UI branches on this field instead of matching a text prefix (D123).
   */
  notice?: 'worker-round' | 'subagent-done';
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
   * `app.scheduled-report` only: how this run actually reached the chat (S-a / D151). `card` = 直投、不叫醒；
   * `wake` = 卡片 + 叫醒。**缺省 = 写入于该字段之前**：UI 不渲染送达行，也不渲染跟进按钮。
   */
  deliver?: 'card' | 'wake' | 'if_needed';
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
  /**
   * `work-progress` + `progressKind: 'decision'`: the answer, looked up from `work_decisions` at projection time.
   * It is **not** in the entry: an entry cannot be edited, so the card's own state lives in its own row (D148).
   */
  answeredWith?: WorkDecisionAnswer;
  /** `work-progress` + `progressKind: 'decision'`: why the card can no longer be answered (absent = answerable). */
  closedReason?: WorkDecisionClosedReason;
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
}

/**
 * 侧边栏未读只数「用户真正能看到的 Bot 回复」：有正文的 assistant 输出、跳 Bot 消息、定时任务汇报、
 * Bot 主动投递的文件。
 *
 * 用户自己发的消息、工具调用/结果、只有思考没有正文的轮次、任务卡、上下文重置与压缩摘要都不算 ——
 * 按原始 entry 数计数时，一次工具密集的回答会留下几十条 thinking/tool 记录，未读数直接飘到 30+。
 * 判定放在这里而不是 platform：它和 UI 用的是同一份 `ThreadEntry` 口径（`toThreadEntry`）。
 */
export function countsAsUnread(entry: ThreadEntry | undefined): boolean {
  if (!entry) return false;
  // assistant 必须真的有正文：只有思考或只有 toolCall 的中间轮次不是回复。
  if (entry.role === 'assistant') return entry.text.trim().length > 0;
  // `bot-file` 是 Bot 主动发过来的东西（图 / 文件卡），哪怕没有 caption 也是要看的回复。
  return entry.role === 'bot-message' || entry.role === 'scheduled-report' || entry.role === 'bot-file';
}

/**
 * 开发者视图（T-i / R-18）要的那一轮提示词：**最近一条发给模型的用户消息**，以及它属于哪一轮。
 *
 * 正文逐字取自转录里那条 entry 的 `model[0].content` —— pi-durable 每轮都要把它重放给模型，所以它就是
 * provider 真正收到的那一份。前端 / 服务端都**不许**照着拼一遍（两份真相一定会漂）。
 *
 * 这是**查看**，不是留档：这里不写库、不写日志，读的就是转录里本来就有的东西。
 */
export interface PromptPreviewView {
  conversationId: string;
  /**
   * 空态。`no-round` = 这个会话还没有任何一轮（新建的 DM）；`unavailable` = 会话不存在或读不出来。
   * 两种空态都是 200（看图的功能不该把一个正在跑的会话打成 500）。
   */
  empty?: 'no-round' | 'unavailable';
  /** 那一轮发给模型的正文（`model[0].content` 的文本部分），原样，不裁切。 */
  text?: string;
  /** 那一轮的时间（ms，与 `ThreadEntry.ts` 同一份 `data.at` 口径）；`0` = 记录里没有时间。 */
  at: number;
  /** 那一轮在会话里的 entry 序号（严格递增）—— 与 `at` 一起说明「这是哪一轮」。 */
  seq?: number;
  /** 谁发起的：`user` = 用户在输入框写的，`bot` = Bot 之间发来的，`system` = 平台注入（定时叫醒等）。 */
  origin?: 'user' | 'bot' | 'system';
}

/** 一轮提示词的来源，按它落成的 entry kind 判（与 `QueuedSubmission.origin` 同一组三桶）。 */
export function promptOriginOf(kind: string): 'user' | 'bot' | 'system' {
  if (kind === 'app.chat') return 'user';
  if (kind === 'app.bot-message') return 'bot';
  return 'system';
}

/**
 * 一条 entry → 本轮提示词，`undefined` 表示这条不是某一轮的输入。
 *
 * 只认 `app.*`：`pi.reset` / `pi.compaction` 的 `model` 里也有 user 消息，但那是运行时的簿记（交接语 / 摘要），
 * 不是谁「这一轮说的」。
 */
export function promptPreviewOf(
  record: EntryRecord,
): Omit<PromptPreviewView, 'conversationId' | 'empty'> | undefined {
  if (typeof record.kind !== 'string' || !record.kind.startsWith('app.')) return undefined;
  const message = (record.model as ReadonlyArray<{ role?: unknown; content?: unknown }> | undefined)?.[0];
  if (!message || message.role !== 'user') return undefined;
  // 模型正文就是这条 entry 的 `model[0].content`；界面上那份（`record.data.text`）是剥过前缀的另一份真相。
  const promptBody = extractText(message.content);
  if (!promptBody) return undefined;
  return { text: promptBody, at: entryTime(record), seq: Number(record.id), origin: promptOriginOf(record.kind) };
}

export interface QueuedSubmission {
  id: string;
  text: string;
  mode: 'steer' | 'followUp';
  /**
   * Who wrote it: `user` typed it in the composer, `bot` is a bot-to-bot message (request or reply) admitted
   * as an input, `system` is anything else. Only a `user` item may be edited, steered or cancelled in the UI.
   */
  origin: 'user' | 'bot' | 'system';
  /** Sender bot id when `origin === 'bot'`. */
  from?: string;
  /** Image attachments of a queued input, so the UI can show thumbnails before it is placed. */
  attachments?: ThreadAttachment[];
}

/** One compaction the runtime is running, shaped from pi-durable's `CompactionStatus`. */
export interface CompactionView {
  /** The compaction task's id. */
  id?: string;
  /** Why it runs: `manual` (`compact()`), a `threshold` in generation preparation, or a context `overflow`. */
  trigger: 'manual' | 'threshold' | 'overflow';
  /** A generation waits for it — the run the user is watching is blocked on this compaction. */
  blocking: boolean;
  /** Attempt count, so a UI can say it is retrying. */
  attempt?: number;
  /** A scheduled retry's delay end, and why the last attempt failed. */
  retryAt?: number;
  error?: string;
}

/** The newest compaction that failed since one last succeeded (`LiveState.compactionFailure`). */
export interface CompactionFailureView {
  id?: string;
  trigger: 'manual' | 'threshold' | 'overflow';
  error: string;
}

export interface LiveStateView {
  conversationId: string;
  running: boolean;
  partial: string;
  /**
   * Reasoning blocks of the in-flight generation, same extraction and same redaction rule as
   * `ThreadEntry.thinking`. Empty when the run is not reasoning (or does not expose it).
   */
  partialThinking?: string;
  failure?: string;
  tools: { callId: string; name: string; status: string; output?: string }[];
  queue?: QueuedSubmission[];
  /** Tool rounds this run has taken. Resets to 0 on every run. */
  turns?: number;
  /** The conversation's cap, so a UI can show `turns/maxTurns`. */
  maxTurns?: number;
  /** Prompt tokens of the last model response (input + cacheRead + cacheWrite) ≈ the context in use. */
  contextTokens?: number;
  /** The conversation model's context window; absent when the catalog does not know it. */
  contextWindow?: number;
  /** Compactions in flight, in task id order; empty when none. */
  compactions: CompactionView[];
  /** The newest compaction failure, kept after the task ends so a UI can explain a retry. */
  compactionFailure: CompactionFailureView | null;
}

export interface ThreadListener {
  onEntries(entries: ThreadEntry[]): void;
  onLive(state: LiveStateView): void;
}

/** pi-durable's `CompactionReason`; anything unexpected (a newer runtime) reads as `manual`. */
function compactionReason(raw: unknown): 'manual' | 'threshold' | 'overflow' {
  return raw === 'threshold' || raw === 'overflow' ? raw : 'manual';
}

/** The prompt-side fields of pi-ai's `Usage`; anything else is irrelevant for a context reading. */
type UsageLike = { input?: unknown; cacheRead?: unknown; cacheWrite?: unknown };

/** Context actually sent = input + cacheRead + cacheWrite. Missing terms count as 0. */
function promptTokensOf(usage: UsageLike | undefined): number {
  return [usage?.input, usage?.cacheRead, usage?.cacheWrite].reduce<number>(
    (sum, value) => (typeof value === 'number' && Number.isFinite(value) ? sum + value : sum),
    0,
  );
}

/**
 * Usage of the newest assistant message among `entries` (oldest → newest). Order matters, and so does skipping: a
 * reset and a compaction summary carry no assistant message, so they are looked through rather than trusted by kind.
 */
export function lastEntryUsage(entries: readonly EntryRecord[]): UsageLike | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const record = entries[i];
    if (record.kind === 'pi.compaction' || record.kind === 'pi.reset') continue;
    const message = record.model?.[0] as { role?: string; usage?: UsageLike } | undefined;
    if (message?.role !== 'assistant' || !message.usage) continue;
    return message.usage;
  }
  return undefined;
}

/**
 * Prompt tokens of the newest assistant message in `entries` — **the same number the UI's context ring shows**:
 * provider-reported `input + cacheRead + cacheWrite`, i.e. system prompt, tool schemas and every message. `undefined`
 * when the conversation has no assistant response yet (nothing to read, not "zero tokens").
 */
export function contextTokensOfEntries(entries: readonly EntryRecord[]): number | undefined {
  const total = promptTokensOf(lastEntryUsage(entries));
  return total > 0 ? total : undefined;
}

/** `lastContextTokens` cap: conversations are few, this only guards against unbounded growth. */
const CONTEXT_TOKEN_CACHE_MAX = 256;

/** Cap for the per-conversation "attachment was deleted" map: this is a cache, not state. */
const HIDDEN_CACHE_MAX = 512;


/** What the view builder reads from the rest of the app; nothing else is passed in. */
export interface LiveViewDeps {
  store: DomainStore;
  models: ModelManager;
  /** `ThreadService.botIdOf`: the `conversationId → botId` cache the view needs synchronously. */
  threads: { botIdOf(conversationId: string): string | undefined };
  memoryDb: {
    indexChunk(chunk: { conversationId: string; entryId: string; botId: string; kind: string; ts: number; text: string }): void;
  };
  /**
   * A decision card's own state (`work_decisions` + the work's current status), by entry id (D148).
   *
   * Passed in rather than read here: the view must not scan tables, and the closed reason is a mix of a stored
   * column and the live status of the work (see `Platform.decisionOf`).
   */
  decisionOf(progressId: string): { answeredWith?: WorkDecisionAnswer; closedReason?: WorkDecisionClosedReason } | undefined;
}

/**
 * Time of an entry: what the writer put in `data.at`, else unknown (`0`).
 *
 * There is no clock in the storage layer (`entries` has id/head/commit_seq/record), and a process-local
 * map would restamp every old entry on restart. So a missing `at` stays missing: callers show nothing
 * rather than a wrong date, and order by `seq` (the entry id) instead.
 */
function entryTime(record: EntryRecord): number {
  const at = (record.data as { at?: unknown } | undefined)?.at;
  // Reject non-numbers, epochs before 1970 and anything far in the future: a bogus `at` is worse than none.
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return 0;
  if (at > Date.now() + 24 * 60 * 60 * 1000) return 0;
  return at;
}

/**
 * Builds the conversation view: entries, the live state the UI follows, and the recall index behind
 * `memory_search`. A factory rather than a class: the four collaborators above plus its own caches are all it
 * needs. Every method body below is moved verbatim from `Platform`.
 */
export function createLiveView(deps: LiveViewDeps) {
  const view = {
    store: deps.store,
    models: deps.models,
    threads: deps.threads,
    memoryDb: deps.memoryDb,
    /**
     * Last prompt-token count per conversation. `pi.live.generation` is emptied when a run ends, but the
     * context that was just sent is still the context in use, so the last number is kept and reused. Bounded
     * by size rather than dropped on unsubscribe: the client unsubscribes whenever it switches bots, and
     * dropping the value there would blank the indicator until the next reply.
     */
    lastContextTokens: new Map<string, number>(),

    /**
     * `conversationId → entryId → removed attachment indices`, learned from the `app.bot-file-removed` tombstones
     * this view has already read (D115). It is a cache of what the transcript says, never the source of truth: a
     * cold process simply has not seen a tombstone yet, and the file being gone is the other half of the rule.
     */
    hiddenAttachments: new Map<string, Map<string, Set<number>>>(),

    /** Remember one deletion (called when a tombstone is read, and by the delete endpoint itself). */
    markAttachmentHidden(conversationId: string, entryId: string, index: number): void {
      if (!conversationId || !entryId || !Number.isSafeInteger(index) || index < 0) return;
      let entries = this.hiddenAttachments.get(conversationId);
      if (!entries) {
        entries = new Map<string, Set<number>>();
        if (this.hiddenAttachments.size >= HIDDEN_CACHE_MAX) {
          const oldest = this.hiddenAttachments.keys().next().value;
          if (oldest !== undefined) this.hiddenAttachments.delete(oldest);
        }
        this.hiddenAttachments.set(conversationId, entries);
      }
      const indices = entries.get(entryId) ?? new Set<number>();
      indices.add(index);
      entries.set(entryId, indices);
    },

    /** Has this exact attachment been deleted? Used for the delete endpoint's idempotency too. */
    isAttachmentHidden(conversationId: string, entryId: string, index: number): boolean {
      return this.hiddenAttachments.get(conversationId)?.get(entryId)?.has(index) === true;
    },

    /**
     * Learn every deletion a batch carries **before** the batch is mapped (D115).
     *
     * A tombstone is appended after the entry it removes, so a cold process that maps entries in display order
     * filters nothing: the delivery is drawn before its tombstone is read, and only the *next* read hides it —
     * which is exactly what a restart produces (the file is still on disk when another message references it).
     * Reads therefore call this first: same pass, just in the order the facts are needed.
     */
    warmAttachmentTombstones(records: readonly EntryRecord[]): void {
      for (const record of records) {
        if (record.kind !== BOT_FILE_REMOVED_KIND) continue;
        const removed = parseBotFileRemoved(record.data);
        if (removed) {
          this.markAttachmentHidden(conversationKey(record.conversationId), removed.targetEntryId, removed.index);
        }
      }
    },

    /**
     * What a reader is allowed to see of one entry's attachments:
     *
     * 1. indices a tombstone removed are dropped first — by **original** index, so a later attachment never
     *    shifts into the deleted slot;
     * 2. then anything whose file is no longer on disk (expired by the GC, or deleted). A URL this app does not
     *    own is never dropped: unknown is not the same as gone.
     */
    attachmentsFor(
      conversationId: string,
      entryId: string,
      raw: unknown,
    ): ThreadAttachment[] | undefined {
      if (!Array.isArray(raw) || raw.length === 0) return undefined;
      const hidden = this.hiddenAttachments.get(conversationId)?.get(entryId);
      const kept = (raw as ThreadAttachment[]).filter(
        (attachment, index) => !(hidden?.has(index) === true) && isAttachmentPresent(attachment),
      );
      return kept.length > 0 ? kept : undefined;
    },

  liveFrom(view: ConversationView): LiveStateView {
    const live = view.docs['pi.live'] as
      | {
          run?: unknown;
          generation?: { message?: { content?: unknown } };
          tools?: { callId: string; name: string; status: string; output?: string }[];
          compactions?: Array<{
            taskId?: unknown;
            trigger?: unknown;
            blocking?: unknown;
            attempt?: unknown;
            retry?: { at?: unknown; error?: unknown };
          }>;
          compactionFailure?: { taskId?: unknown; trigger?: unknown; error?: unknown };
        }
      | undefined;
    const failure = (live as { runFailure?: { reason: string; detail?: string } } | undefined)?.runFailure;
    const partialContent = live?.generation?.message?.content;
    // `pi.live.run.turns` counts the tool rounds of the run in flight; `pi.agent.maxTurns` is its cap
    // (unset there means no limit). Both are read straight from the docs so no extra bookkeeping is kept.
    const turns = (live?.run as { turns?: unknown } | undefined)?.turns;
    const maxTurns = (view.docs['pi.agent'] as { maxTurns?: unknown } | undefined)?.maxTurns;

    const inbox = view.docs['pi.inbox'] as {
      items?: Array<{
        id: unknown;
        mode?: string;
        content?: unknown;
        entry?: { kind?: unknown; data?: { text?: unknown; from?: unknown } };
      }>;
    } | undefined;
    const threadDoc = view.docs['app.thread'] as ThreadDoc | undefined;
    const threadKey = conversationKey(view.conversation.id);
    // Older conversations have no `app.thread` doc at all (the hook that writes it came later), which used to
    // leave `contextWindow` permanently unknown. Fall back to the thread index's cached `conversationId → botId`.
    const threadBotId =
      (typeof threadDoc?.botId === 'string' ? threadDoc.botId : '') || (this.threads.botIdOf(threadKey) ?? '');
    // `live.generation.message` is a throttled partial that usually has no `usage` yet, and it is removed the
    // moment the run ends — so the durable source is the transcript: the newest assistant entry carries the
    // complete `AssistantMessage`. Order: in-flight partial, newest assistant entry, then the cache.
    const contextTokens = this.rememberContextTokens(threadKey, [
      (live?.generation?.message as { usage?: UsageLike } | undefined)?.usage,
      this.lastEntryUsage(view.entries),
    ]);
    // Window of the model this bot is configured with; unknown stays unfilled so a UI can say "未知".
    const threadBot = threadBotId ? this.store.getBot(threadBotId) : undefined;
    const contextWindow = threadBot
      ? this.models.contextWindow(threadBot.model ?? this.models.defaultModelRef())
      : undefined;
    const queue: QueuedSubmission[] = (inbox?.items ?? [])
      .filter((item) => item && typeof item === 'object' && 'content' in item)
      .map((item) => {
        // The inbox item keeps the entry it will be placed as, so the origin survives queueing: without it
        // the UI cannot tell a bot's receipt from something the user typed.
        const queued: QueuedSubmission = {
          id: String(item.id),
          text: queuedText(item),
          mode: (item.mode === 'steer' ? 'steer' : 'followUp') as 'steer' | 'followUp',
          origin:
            item.entry?.kind === 'app.bot-message'
              ? 'bot'
              : item.entry?.kind === 'app.chat'
                ? 'user'
                : 'system',
        };
        const from = item.entry?.data?.from;
        if (queued.origin === 'bot' && typeof from === 'string' && from) queued.from = from;
        const attachments = queuedAttachments(threadBotId, item);
        if (attachments) queued.attachments = attachments;
        return queued;
      });

    return {
      conversationId: conversationKey(view.conversation.id),
      running: live?.run !== undefined,
      failure: failure ? `${failure.reason}${failure.detail ? `: ${failure.detail}` : ''}` : undefined,
      partial: extractText(partialContent),
      // Reasoning arrives before the body: without this the card has nothing to show while the model thinks.
      partialThinking: extractThinking(partialContent),
      tools: (live?.tools ?? []).map((tool) => ({
        callId: tool.callId,
        name: tool.name,
        status: tool.status,
        output: tool.output,
      })),
      queue,
      compactions: (live?.compactions ?? []).map((item) => {
        const compaction: CompactionView = {
          id: item.taskId === undefined ? undefined : String(item.taskId),
          trigger: compactionReason(item.trigger),
          blocking: item.blocking === true,
        };
        if (typeof item.attempt === 'number' && Number.isFinite(item.attempt)) compaction.attempt = item.attempt;
        if (typeof item.retry?.at === 'number' && Number.isFinite(item.retry.at)) compaction.retryAt = item.retry.at;
        if (typeof item.retry?.error === 'string' && item.retry.error) compaction.error = item.retry.error;
        return compaction;
      }),
      compactionFailure: live?.compactionFailure
        ? {
            id: live.compactionFailure.taskId === undefined ? undefined : String(live.compactionFailure.taskId),
            trigger: compactionReason(live.compactionFailure.trigger),
            error: typeof live.compactionFailure.error === 'string' ? live.compactionFailure.error : '',
          }
        : null,
      turns: typeof turns === 'number' && Number.isFinite(turns) ? turns : undefined,
      maxTurns: typeof maxTurns === 'number' && maxTurns > 0 ? Math.floor(maxTurns) : undefined,
      contextTokens,
      contextWindow,
    };
  },

  /**
   * Prompt tokens of this conversation's last response, remembered so the value survives the run ending.
   * Sources are tried in order; a usage with all terms missing/zero counts as "not read" and the next one
   * is tried. Every hit refreshes the cache, so an idle conversation keeps showing the last number.
   */
  rememberContextTokens(
    conversationId: string,
    sources: ReadonlyArray<UsageLike | undefined>,
  ): number | undefined {
    for (const usage of sources) {
      const total = promptTokensOf(usage);
      if (total <= 0) continue;
      // Re-insert so the oldest key is the first to go when the cap is reached.
      this.lastContextTokens.delete(conversationId);
      this.lastContextTokens.set(conversationId, total);
      if (this.lastContextTokens.size > CONTEXT_TOKEN_CACHE_MAX) {
        const oldest = this.lastContextTokens.keys().next().value;
        if (oldest !== undefined) this.lastContextTokens.delete(oldest);
      }
      return total;
    }
    return this.lastContextTokens.get(conversationId);
  },

  /** Usage of the newest assistant message in a context window (see `lastEntryUsage`). */
  lastEntryUsage(entries: readonly EntryRecord[]): UsageLike | undefined {
    return lastEntryUsage(entries);
  },

  toThreadEntry(record: EntryRecord): ThreadEntry | undefined {
    const id = String(record.id);
    const base = {
      id,
      conversationId: conversationKey(record.conversationId),
      kind: record.kind,
      ts: entryTime(record),
      seq: Number(record.id),
      taskId: record.byTaskId ? String(record.byTaskId) : undefined,
    };

    if (record.kind === 'app.bot-file') {
      // Display-only delivery (`send_file`): no model message, so it must be read from `data` before the
      // "no model → nothing to render" bail-out below. The attachment list is what the UI draws.
      const data = (record.data ?? {}) as { text?: string; attachments?: unknown };
      const conversationId = base.conversationId;
      const attachments = this.attachmentsFor(conversationId, id, data.attachments);
      const text = typeof data.text === 'string' ? data.text : '';
      // Everything it carried is gone (deleted, or expired by the GC) and there is no caption left: the bubble
      // would be empty, so the whole delivery stops showing instead of leaving a blank card behind (D116).
      if (!attachments && !text.trim()) return undefined;
      return { ...base, role: 'bot-file', text, attachments };
    }
    if (record.kind === BOT_FILE_REMOVED_KIND) {
      // Not a message: it records that one attachment of an earlier delivery was deleted by the user. Reading it
      // here (instead of pre-scanning every conversation) is what makes the filter self-warming — every tail read
      // teaches the view which attachments are gone.
      const removed = parseBotFileRemoved(record.data);
      if (removed) this.markAttachmentHidden(base.conversationId, removed.targetEntryId, removed.index);
      return undefined;
    }
    if (record.kind === 'app.note') {
      const data = (record.data ?? {}) as { text?: string };
      return { ...base, role: 'note', text: data.text ?? '' };
    }
    if (record.kind === 'app.work-progress') {
      // `report_to_user` (C1-d / D148): a display-only progress entry, written into the conversation the user is
      // meant to read (their dm, or the delegator's chat for work done elsewhere). It has no `model`, so it must be
      // read here — before the "no model → nothing to render" bail-out further down.
      const data = (record.data ?? {}) as {
        workId?: unknown;
        kind?: unknown;
        text?: unknown;
        options?: unknown;
        allowCustom?: unknown;
      };
      const progressKind = WORK_PROGRESS_KINDS.includes(data.kind as WorkProgressKind)
        ? (data.kind as WorkProgressKind)
        : undefined;
      const options = Array.isArray(data.options)
        ? (data.options as Array<{ id?: unknown; label?: unknown; recommended?: unknown }>)
            .filter((option) => option && typeof option.id === 'string' && typeof option.label === 'string')
            .map((option) => ({
              id: String(option.id),
              label: String(option.label),
              ...(option.recommended === true ? { recommended: true as const } : {}),
            }))
        : undefined;
      // The card's answer / closed state is a projection: the entry itself can never change.
      const decision = progressKind === 'decision' ? deps.decisionOf(id) : undefined;
      return {
        ...base,
        role: 'work-progress',
        text: typeof data.text === 'string' ? data.text : '',
        workId: typeof data.workId === 'string' && data.workId ? data.workId : undefined,
        progressKind,
        options,
        allowCustom: data.allowCustom === true ? true : undefined,
        answeredWith: decision?.answeredWith,
        closedReason: decision?.closedReason,
      };
    }
    if (record.kind === 'app.work-answer') {
      // The user's answer to a decision card is delivered as an input into the *asking* conversation, with this
      // entry so the transcript records it. It is not a bubble in the parent timeline (D140 / D148): the card
      // itself turns into「你选择了…」, and the answer text is already in the model's context.
      return undefined;
    }
    // Structured hand-offs: the model reads the `pi.user` message of the same entry, the UI reads
    // these fields instead of guessing the peer from the text (see toThreadEntry in web).
    if (record.kind === 'app.bot-message') {
      const data = (record.data ?? {}) as {
        from?: string;
        to?: string;
        text?: string;
        direction?: string;
        taskId?: string;
        notice?: string;
        roundStatus?: string;
      };
      // The work a message belongs to is named by **the writer** (`data.taskId`), never by `byTaskId`: the latter
      // is the runtime task that happened to *run* the call, so a plain `send_message` sent from inside a turn
      // inherited it, the timeline grouped the message under an id that names no work, and a phantom card appeared
      // (D189). Every writer of a real bot-message — hand-off request, receipt, subagent notice — sets `data.taskId`.
      const taskId = typeof data.taskId === 'string' && data.taskId ? data.taskId : undefined;
      const direction = data.direction === 'reply' ? 'reply' : data.direction === 'request' ? 'request' : undefined;
      return {
        ...base,
        role: 'bot-message',
        text: data.text ?? '',
        from: data.from,
        to: data.to,
        direction,
        taskId,
        // A hand-off is the only bot-message that *creates* work: a request that names the task it dispatches.
        handoff: direction === 'request' && taskId !== undefined ? true : undefined,
        // Structured classification for the platform's own wake-up notices (D123): the transcript renderer must never
        // have to match 「[任务 #x 后台一轮结束]」 to know what it is looking at.
        notice: data.notice === 'worker-round' || data.notice === 'subagent-done' ? data.notice : undefined,
        roundStatus:
          data.roundStatus === 'done' || data.roundStatus === 'unanswered' || data.roundStatus === 'cancelled'
            ? data.roundStatus
            : undefined,
      };
    }
    if (record.kind === 'app.task-card') {
      const data = (record.data ?? {}) as {
        taskId?: string;
        to?: string;
        from?: string;
        title?: string;
        status?: string;
        direction?: string;
        phase?: string;
        summary?: string;
      };
      return {
        ...base,
        role: 'task-card',
        text: data.title ?? '',
        title: typeof data.title === 'string' ? data.title : '',
        taskId: data.taskId ?? base.taskId,
        to: data.to,
        from: data.from,
        status: data.status,
        cardDirection: data.direction === 'inbound' || data.direction === 'outbound' ? data.direction : undefined,
        phase: typeof data.phase === 'string' ? data.phase : undefined,
        summary: typeof data.summary === 'string' ? data.summary : undefined,
      };
    }
    if (record.kind === 'app.scheduled-report') {
      const data = (record.data ?? {}) as {
        scheduleId?: string;
        runId?: string;
        title?: string;
        scheduleSummary?: string;
        status?: string;
        trigger?: string;
        workerConversationId?: string;
        text?: string;
        error?: string;
        deliver?: string;
        runAt?: unknown;
        wake?: unknown;
      };
      // 叫醒那条 input 的 entry 不是用户可见的东西（S-a / D151）：它只带着 `wake: true`，正文是内部提示词。
      // 赶在下面 `if (!message)` 之前丢掉——否则它会被画成一张空卡片（回滚后的旧前端也只会同样丢一格）。
      if (data.wake === true) return undefined;
      return {
        ...base,
        role: 'scheduled-report',
        text: data.text ?? '',
        title: data.title,
        scheduleId: data.scheduleId,
        runId: data.runId,
        scheduleSummary: data.scheduleSummary,
        status: data.status,
        trigger: data.trigger === 'manual' ? 'manual' : 'scheduled',
        workerConversationId: data.workerConversationId || undefined,
        deliver:
          data.deliver === 'card' || data.deliver === 'wake' || data.deliver === 'if_needed' ? data.deliver : undefined,
        runAt: typeof data.runAt === 'number' && Number.isFinite(data.runAt) ? data.runAt : undefined,
        error: data.error || undefined,
      };
    }
    if (record.kind === 'pi.compaction') {
      // A compaction summary is bookkeeping, not something the user said, so it must not render as a user
      // bubble (it used to, with tens of thousands of characters of raw markdown). The UI shows a hairline
      // that opens the summary on demand; the body stays out of the transcript.
      const summary = cleanCompactionSummary(extractText(record.model?.[0]?.content));
      // `head` is the first entry the compaction kept, and `seq` is the entry id, so the boundary costs no lookup.
      const anchorSeq = record.head !== undefined ? Number(record.head) : undefined;
      return { ...base, role: 'divider', kind: 'app.compaction', text: summary, anchorSeq };
    }
    if (record.kind === 'pi.reset') {
      // A reset starts a new context; the handoff text, when there is one, rides in its user message.
      const handoff = extractText(record.model?.[0]?.content).trim();
      return { ...base, role: 'divider', text: handoff ? `上下文已重置：${handoff}` : '上下文已重置' };
    }
    const message = record.model?.[0] as { role: string; content?: unknown; toolName?: string } | undefined;
    if (!message) return undefined;
    if (message.role === 'user') {
      const data = (record.data ?? {}) as { text?: string; attachments?: unknown };
      // User uploads live in the same directory and expire the same way, so they are filtered by the same rule
      // (the model side is untouched: `data.attachments` is what the UI reads, `model` is what the model saw).
      const attachments = this.attachmentsFor(base.conversationId, id, data.attachments);
      const rawText = typeof data.text === 'string' && data.text.length > 0 ? data.text : extractText(message.content);
      const text = cleanUserMessageText(rawText);
      return { ...base, role: 'user', text, attachments };
    }
    if (message.role === 'assistant') {
      const text = extractText(message.content);
      const thinking = extractThinking(message.content);
      const anyMsg = message as { errorMessage?: unknown; stopReason?: unknown };
      const errorMessage =
        typeof anyMsg.errorMessage === 'string' && anyMsg.errorMessage.trim()
          ? anyMsg.errorMessage.trim()
          : typeof (record.data as any)?.error === 'string' && (record.data as any).error.trim()
          ? (record.data as any).error.trim()
          : undefined;
      const isError = anyMsg.stopReason === 'error' || Boolean(errorMessage);

      if (isError) {
        return {
          ...base,
          role: 'assistant',
          text: text.trim() || `[调用失败: ${errorMessage || '模型调用异常'}]`,
          error: errorMessage || '模型调用异常',
        };
      }

      // A turn that only reasoned and then called a tool still carries that reasoning. Dropping it here used to
      // make the whole entry disappear from the transcript, so the reasoning had nowhere to render.
      if (!text.trim() && !thinking) return undefined;
      // D220：只有空白的正文按「没有正文」交出去（`''`）。否则前端判「有字」就画一个空气泡——定时叫醒之后
      // 主对话什么都没说（只想了一下）时，时间线上留下的就是那个空泡。思考照常带着，由开关决定画不画。
      return { ...base, role: 'assistant', text: text.trim() ? text : '', thinking: thinking || undefined };
    }
    if (message.role === 'toolResult') {
      // A tool result carries its own verdict (`isError`, pi-ai `ToolResultMessage`), so the UI never has to
      // guess "failed" from the absence of something else (see D44).
      const result = message as {
        isError?: boolean;
        details?: { taskId?: unknown; to?: unknown; title?: unknown } | null;
      };
      const details = result.details ?? {};
      // `base.taskId` is `byTaskId`: the task that *ran* this call, not the task it dispatched. A hand-off id
      // comes from the tool's own `details` (set by `assign_task`), so a tool entry takes it from there only.
      const taskId = typeof details.taskId === 'string' && details.taskId ? details.taskId : undefined;
      const to = typeof details.to === 'string' && details.to ? details.to : undefined;
      const title = typeof details.title === 'string' && details.title ? details.title : undefined;
      return {
        ...base,
        role: 'tool',
        toolName: message.toolName ?? 'tool',
        // 结构化判定，紧挨着写入点：前端只读这个布尔，不解析工具名 / 正文（W-w）。
        isDispatch: message.toolName === DISPATCH_TOOL_NAME,
        text: extractText(message.content).slice(0, 4000),
        failed: result.isError === true,
        taskId,
        to,
        title,
      };
    }
    return undefined;
  },

  indexEntry(conversationId: string, record: EntryRecord): void {
    const entry = this.toThreadEntry(record);
    if (!entry) return;
    // Design §7.1: tool results are indexed too, truncated to 2,000 characters and tagged `tool`;
    // thinking is never indexed. `toThreadEntry` already dropped the model's reasoning blocks.
    const text = entry.role === 'tool' ? entry.text.slice(0, 2000) : entry.text;
    if (!text.trim()) return;
    // Design §7.1 also wants compaction summaries searchable, so they get their own kind.
    const kind = record.kind === 'pi.compaction' ? 'summary' : entry.role;
    const botId = this.botIdOf(conversationId);
    this.memoryIndexQueue.push({
      conversationId,
      entryId: String(record.id),
      botId,
      kind,
      // chunk 的 `ts` = **入索引时间**，只服务 `since` 过滤与排序，不用于渲染。
      // entry 自己的 `ts` 缺失即 0（D28：assistant 输出与工具结果由底座写入，没有 `data.at`），
      // 直接拿它入索引会让这些 chunk 永远排在最后、并被 `AND c.ts >= ?` 过滤掉 —— 检索等于只看得到用户消息。
      // 幂等：`MemoryDb.indexChunk` 对同一 (conversation_id, entry_id) 直接返回，重复索引不会刷新这个时间。
      ts: entry.ts || Date.now(),
      text,
    });
    this.flushIndexQueue();
  },

  /**
   * `botId` of a conversation, resolved in the only order that is synchronously available: the local cache (fed
   * at startup and on every fresh hit) → the thread service's index cache → nothing. A miss is remembered so a
   * dawning conversation is not re-resolved for every entry, and warned once per conversation: chunks without a
   * bot are unsearchable, so a silent miss is a silent hole.
   */
  botIdOf(conversationId: string): string {
    const cached = this.threadCache.get(conversationId)?.botId;
    if (cached) return cached;
    const resolved = this.threads.botIdOf(conversationId) ?? '';
    if (resolved) {
      this.threadCache.set(conversationId, { botId: resolved });
      return resolved;
    }
    if (!this.warnedNoBot.has(conversationId)) {
      this.warnedNoBot.add(conversationId);
      log.warn(`no botId for conversation ${conversationId}; its entries are indexed without one`);
    }
    return '';
  },

  threadCache: new Map<string, { botId: string }>(),
  warnedNoBot: new Set<string>(),
  memoryIndexQueue: [] as { conversationId: string; entryId: string; botId: string; kind: string; ts: number; text: string }[],
  flushScheduled: false,
  flushTimer: undefined as ReturnType<typeof setTimeout> | undefined,

  /** Chunks are indexed outside the view callback: `advance` must never block a commit. */
  flushIndexQueue(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    this.flushTimer = setTimeout(() => {
      this.flushScheduled = false;
      this.flushTimer = undefined;
      this.drainIndexQueue();
    }, 50);
  },

  /** Write every queued chunk now. The single writer for both the timer and the shutdown path. */
  drainIndexQueue(): void {
    const batch = this.memoryIndexQueue.splice(0, this.memoryIndexQueue.length);
    for (const chunk of batch) {
      try {
        if (!chunk.botId) chunk.botId = this.botIdOf(chunk.conversationId);
        this.memoryDb.indexChunk(chunk);
      } catch (error) {
        log.warn('index failed', error);
      }
    }
  },

  /**
   * Shutdown: the queue is written by a 50ms timer, and `db.close()` has no ordering against it, so the batch
   * still waiting would be lost (or throw after the database closed). Called before anything is closed.
   */
  flushIndexNow(): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.flushScheduled = false;
    try {
      this.drainIndexQueue();
    } catch (error) {
      log.warn('flushing the index on shutdown failed', error);
    }
  },

    rememberBot(conversationId: string, botId: string): void {
      this.threadCache.set(conversationId, { botId });
    },

    clearContextTokens(): void {
      this.lastContextTokens.clear();
    },
  };

  return view;
}

function queuedText(item: { content?: unknown; entry?: { data?: { text?: unknown } } }): string {
  const shown = item.entry?.data?.text;
  if (typeof shown === 'string' && shown.trim()) return cleanUserMessageText(shown);
  const full = extractText(item.content);
  return cleanUserMessageText(full);
}

/** One listing line `modelContent` appends per saved attachment: `- 图片 name（mime，size）：path`. */
export const QUEUED_FILE_LINE = /^-\s*(图片|文件)\s+(.+?)（([^，]+)，([^）]+)）：(.+)$/;

/** Basename only, same rule as `resolveUpload`: no separators, no `.`/`..`, nothing escaping the uploads dir. */
export function storedNameOf(filePath: string): string | undefined {
  const name = path.basename(filePath.trim());
  if (!name || name === '.' || name.includes('/') || name.includes('\\') || name.includes('..')) return undefined;
  return name;
}

/**
 * Text parts only. `extractText` renders image parts as `[image]`, which would be glued onto the last listed
 * path when the content carries the inline base64 parts.
 */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) return extractText(content);
  return content
    .map((part) =>
      part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
        ? String((part as { text?: unknown }).text ?? '')
        : '',
    )
    .join('');
}

/**
 * Thumbnails of a queued input's images. The paths are read back out of the attachment note in the full model
 * content (`queuedText` is truncated for display and has no paths); the inline base64 parts are never forwarded,
 * because the queue travels over SSE.
 */
export function queuedAttachments(botId: string, item: { content?: unknown }): ThreadAttachment[] | undefined {
  if (!botId) return undefined;
  const full = contentText(item.content);
  const at = full.indexOf(ATTACHMENT_NOTE_MARK);
  if (at < 0) return undefined;
  const found: ThreadAttachment[] = [];
  for (const line of full.slice(at).split('\n')) {
    const match = QUEUED_FILE_LINE.exec(line.trim());
    if (!match || match[1] !== '图片') continue;
    const storedName = storedNameOf(match[5] ?? '');
    if (!storedName) continue;
    found.push({
      name: (match[2] ?? '').trim() || storedName,
      kind: 'image',
      url: `/api/bots/${encodeURIComponent(botId)}/uploads/${encodeURIComponent(storedName)}`,
    });
  }
  // A queued thumbnail whose file the GC took away must not render as a broken image.
  return visibleAttachments(found);
}

/**
 * The model's structured reasoning: every `type: 'thinking'` part that was not redacted, in order, joined with a
 * blank line so two blocks do not run together. Signatures are never passed on (see `ThreadEntry.thinking`).
 * `''` when there is nothing to show — the caller then omits the field instead of sending an empty one.
 */
function extractThinking(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (part): part is { type?: unknown; thinking?: unknown; redacted?: unknown } =>
        typeof part === 'object' && part !== null,
    )
    .filter((part) => part.type === 'thinking' && part.redacted !== true && typeof part.thinking === 'string')
    .map((part) => (part.thinking as string).trim())
    .filter((text) => text.length > 0)
    .join('\n\n');
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!content) return '';
  if (typeof content === 'object' && !Array.isArray(content)) {
    if ('text' in (content as any) && typeof (content as any).text === 'string') {
      return (content as any).text;
    }
    return '';
  }
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is { type: string; text?: string } => typeof part === 'object' && part !== null)
    .map((part) => (part.type === 'text' ? (part.text ?? '') : part.type === 'image' ? '[image]' : ''))
    .join('');
}
