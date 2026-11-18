import type { EntryRecord } from '@earendil-works/pi-durable';
import { ATTACHMENT_NOTE_MARK } from '../attachments.js';
import { BOT_FILE_REMOVED_KIND, parseBotFileRemoved } from '../outbound-files.js';
import type { WorkDecisionAnswer, WorkDecisionClosedReason } from '../domain/types.js';
import { conversationKey } from './ids.js';
import type { SecretRequestView } from '../contracts/secrets.js';
import type { MessageReply, PromptPreviewView, ThreadAttachment, ThreadEntry } from '../contracts/thread.js';
import {
  formatSecretRequestEntry,
  formatToolResultEntry,
  formatWorkProgressEntry,
} from './live-view-entry-helpers.js';

export {
  HELD_SHARE,
  HELD_WINDOW_MS,
  MAX_DECODE_SPEED,
  MIN_BUFFERED_FALLBACK_TOKENS,
  MIN_DECODE_DURATION_MS,
  THINK_PACE,
  cacheHitRatioOf,
  cacheReadTokensOf,
  contextTokensOfEntries,
  decodeOf,
  decodeWindowOf,
  effectiveOutputTokens,
  lastEntryTokensPerSecond,
  lastEntryTtftMs,
  lastEntryUsage,
  promptTokensOf,
  reasoningTokensOf,
  tokensPerSecondOf,
  ttftMsOf,
  type AssistantMessageLike,
  type DecodeTimingResolver,
  type StreamTiming,
  type UsageLike,
} from './stream-timing.js';

export {
  QUEUED_FILE_LINE,
  createAttachmentTombstoneCache,
  queuedAttachments,
  queuedText,
  storedNameOf,
} from './live-view-tombstones.js';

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
  let text = rawText
    .replace(/^\[来自系统真实用户本人\](?:（[^）\n]*）)?：\s*/, '')
    .replace(/^<\s*event\b[^>]*kind="user_message"[^>]*>\r?\n?/, '');
  const markIdx = text.indexOf(ATTACHMENT_NOTE_MARK);
  if (markIdx !== -1) {
    text = text.slice(0, markIdx);
  } else {
    const rawGuideIdx = text.indexOf('这些文件已经在磁盘上。');
    if (rawGuideIdx !== -1) {
      text = text.slice(0, rawGuideIdx);
    }
  }
  text = text.replace(/\r?\n?<\s*\/\s*event>\s*$/, '');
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
  return (
    entry.role === 'bot-message' ||
    entry.role === 'scheduled-report' ||
    entry.role === 'bot-file' ||
    entry.role === 'secret-request'
  );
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

/** pi-durable's `CompactionReason`; anything unexpected (a newer runtime) reads as `manual`. */
export function compactionReason(raw: unknown): 'manual' | 'threshold' | 'overflow' {
  return raw === 'threshold' || raw === 'overflow' ? raw : 'manual';
}

/**
 * Time of an entry: what the writer put in `data.at`, else unknown (`0`).
 *
 * There is no clock in the storage layer (`entries` has id/head/commit_seq/record), and a process-local
 * map would restamp every old entry on restart. So a missing `at` stays missing: callers show nothing
 * rather than a wrong date, and order by `seq` (the entry id) instead.
 */
export function entryTime(record: EntryRecord): number {
  const at = (record.data as { at?: unknown } | undefined)?.at;
  // Reject non-numbers, epochs before 1970 and anything far in the future: a bogus `at` is worse than none.
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return 0;
  if (at > Date.now() + 24 * 60 * 60 * 1000) return 0;
  return at;
}

export interface FormatThreadEntryDeps {
  attachmentsFor(conversationId: string, entryId: string, raw: unknown): ThreadAttachment[] | undefined;
  markAttachmentHidden(conversationId: string, entryId: string, index: number): void;
  decisionOf(progressId: string): { answeredWith?: WorkDecisionAnswer; closedReason?: WorkDecisionClosedReason } | undefined;
  secretRequestOf?(requestId: string): SecretRequestView | undefined;
  dispatchToolName: string;
}

export function formatThreadEntry(record: EntryRecord, deps: FormatThreadEntryDeps): ThreadEntry | undefined {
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
    const attachments = deps.attachmentsFor(base.conversationId, id, data.attachments);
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
    if (removed) deps.markAttachmentHidden(base.conversationId, removed.targetEntryId, removed.index);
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
    return formatWorkProgressEntry(base, record.data, (progressId) => deps.decisionOf(progressId));
  }
  if (
    record.kind === 'app.work-answer' ||
    record.kind === 'app.secret-answer' ||
    record.kind === 'app.approval-resume'
  ) {
    // Internal resume inputs (decision cards / secret requests / deferred approvals) are recorded in the
    // transcript for the model, not rendered as user chat bubbles.
    return undefined;
  }
  if (record.kind === 'app.secret-request') {
    return formatSecretRequestEntry(base, record.data, deps.secretRequestOf);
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
      // have to match 「[任务 #x 后台一轮结束]」 to know what it is looking at. `work-batch` is the merged-receipt
      // window (D172 / D222) — it has to survive this whitelist or the row renders as 「已发消息给 <自己>」.
      notice:
        data.notice === 'worker-round' || data.notice === 'subagent-done' || data.notice === 'work-batch'
          ? data.notice
          : undefined,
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
  if (record.kind === 'app.followup-wake') {
    const data = (record.data ?? {}) as { summary?: unknown; reason?: unknown; wake?: unknown };
    const summary =
      typeof data.summary === 'string' && data.summary.trim()
        ? data.summary.trim()
        : typeof data.reason === 'string' && data.reason.trim()
          ? `跟进提醒：${data.reason.trim()}`
          : '';
    if (summary) return { ...base, role: 'note', text: summary };
    if (data.wake === true) return undefined;
    return undefined;
  }
  if (record.kind === 'app.webhook-event') {
    const data = (record.data ?? {}) as { summary?: unknown; count?: unknown };
    const summary =
      typeof data.summary === 'string' && data.summary.trim()
        ? data.summary.trim()
        : `收到 ${typeof data.count === 'number' ? data.count : 1} 条 Webhook 事件`;
    return { ...base, role: 'note', text: summary };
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
    const data = (record.data ?? {}) as { text?: string; attachments?: unknown; reply?: MessageReply };
    // User uploads live in the same directory and expire the same way, so they are filtered by the same rule
    // (the model side is untouched: `data.attachments` is what the UI reads, `model` is what the model saw).
    const attachments = deps.attachmentsFor(base.conversationId, id, data.attachments);
    const rawText = typeof data.text === 'string' ? data.text : extractText(message.content);
    const text = cleanUserMessageText(rawText);
    return { ...base, role: 'user', text, attachments, reply: record.kind === 'app.chat' ? data.reply : undefined };
  }
  if (message.role === 'assistant') {
    const text = extractText(message.content);
    const thinking = extractThinking(message.content);
    const anyMsg = message as { errorMessage?: unknown; stopReason?: unknown };
    const data = (record.data ?? {}) as { error?: unknown };
    const dataError = typeof data.error === 'string' ? data.error.trim() : '';
    const errorMessage =
      typeof anyMsg.errorMessage === 'string' && anyMsg.errorMessage.trim()
        ? anyMsg.errorMessage.trim()
        : dataError || undefined;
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
    const replyable = record.kind === 'pi.assistant' && anyMsg.stopReason === 'stop' && Boolean(text.trim());
    return { ...base, role: 'assistant', text: text.trim() ? text : '', thinking: thinking || undefined, replyable: replyable || undefined };
  }
  if (message.role === 'toolResult') {
    return formatToolResultEntry(base, message, deps.dispatchToolName, extractText);
  }
  return undefined;
}

/**
 * The model's structured reasoning: every `type: 'thinking'` part that was not redacted, in order, joined with a
 * blank line so two blocks do not run together. Signatures are never passed on (see `ThreadEntry.thinking`).
 * `''` when there is nothing to show — the caller then omits the field instead of sending an empty one.
 */
export function extractThinking(content: unknown): string {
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

export function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!content) return '';
  if (typeof content === 'object' && !Array.isArray(content)) {
    if ('text' in content && typeof content.text === 'string') {
      return content.text;
    }
    return '';
  }
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is { type: string; text?: string } => typeof part === 'object' && part !== null)
    .map((part) => (part.type === 'text' ? (part.text ?? '') : part.type === 'image' ? '[image]' : ''))
    .join('');
}
