import type { EntryRecord } from '@earendil-works/pi-durable';
import { BOT_FILE_REMOVED_KIND, parseBotFileRemoved } from '../media/outbound-files.js';
import type { WorkDecisionAnswer, WorkDecisionClosedReason } from '../domain/types.js';
import { conversationKey } from '../domain/conversation-id.js';
import type { FollowUpNoticeEntryData } from '../contracts/followup.js';
import type { SecretRequestView } from '../contracts/secrets.js';
import type { SwarmNoticeEntryData } from '../contracts/swarm.js';
import {
  normalizeStoredUserSlashCommand,
  parseExplicitUserSlashCommand,
  stripStoredUserSlashCommand,
  type MessageReply,
  type PromptPreviewView,
  type ThreadAttachment,
  type EntryTelemetry,
  type ThreadEntry,
  type UserSlashCommand,
} from '../contracts/thread.js';
import {
  extractAcpReplyTelemetry,
  extractAssistantToolCalls,
  extractEntryTelemetry,
  formatSecretRequestEntry,
  formatToolResultEntry,
  formatWorkProgressEntry,
} from './live-view-entry-helpers.js';
import type { AssistantMessageLike, DecodeTimingResolver } from './stream-timing.js';
import { cleanCompactionSummary, cleanUserMessageText, extractText, extractThinking } from './live-view-text.js';

import {
  formatRegisteredPluginEntry,
  type EntryKindProjectionView,
  type EntryKindSpecView,
} from './live-view-plugin-entry.js';
export type { EntryKindProjectionView, EntryKindSpecView };
export { cleanCompactionSummary, cleanUserMessageText, extractText, extractThinking } from './live-view-text.js';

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
  queuedAllAttachments,
  queuedAttachments,
  queuedText,
  storedNameOf,
} from './live-view-tombstones.js';

/**
 * 侧边栏未读只数「用户真正能看到的 Bot 回复」（唯一口径在 `src/contracts/thread.ts`）。
 */
export { countsAsUnread } from '../contracts/thread.js';


export function lastAcpReplyUsage(entries: readonly EntryRecord[]): { used: number; size: number } | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const record = entries[i]!;
    if (record.kind === 'pi.reset') return undefined;
    if (record.kind !== 'app.acp-reply') continue;
    const data = (record.data ?? {}) as { contextTokens?: unknown; contextWindow?: unknown };
    if (
      typeof data.contextTokens === 'number' &&
      Number.isFinite(data.contextTokens) &&
      data.contextTokens >= 0 &&
      typeof data.contextWindow === 'number' &&
      Number.isFinite(data.contextWindow) &&
      data.contextWindow > 0
    ) {
      return { used: Math.round(data.contextTokens), size: Math.round(data.contextWindow) };
    }
  }
  return undefined;
}

export function hasResetAfterAcpReply(entries: readonly EntryRecord[]): boolean {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const record = entries[i]!;
    if (record.kind === 'pi.reset') return true;
    if (record.kind === 'app.acp-reply') return false;
  }
  return false;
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
  entryTelemetryOf?(
    entryId: string,
  ): Pick<EntryTelemetry, 'ttftMs' | 'tokensPerSecond' | 'durationMs' | 'thinkingDurationMs' | 'toolCallCount'> | undefined;
  decodeTiming?: DecodeTimingResolver;
  dispatchToolName: string;
  rememberToolCalls?(
    conversationId: string,
    calls: ReadonlyArray<{ callId: string; args?: Record<string, unknown> }>,
  ): void;
  resolveToolArgs?(conversationId: string, callId: string): Record<string, unknown> | undefined;
  getEntryKindSpec?(kind: string): EntryKindSpecView | undefined;
}

/**
 * Internal model-resume / wake entries that are never rendered as user-visible rows
 * (neither in the transcript nor in the pending composer queue while waiting in `pi.inbox`).
 */
export function isHiddenInternalEntry(
  entry: { kind?: unknown; data?: { wake?: unknown } } | undefined,
): boolean {
  if (!entry) return false;
  if (
    entry.kind === 'app.work-answer' ||
    entry.kind === 'app.secret-answer' ||
    entry.kind === 'app.approval-resume' ||
    entry.kind === 'app.ext-action-reply'
  ) {
    return true;
  }
  if (
    (entry.kind === 'app.scheduled-report' || entry.kind === 'app.swarm-kickoff') &&
    entry.data?.wake === true
  ) {
    return true;
  }
  return false;
}

const SKILL_OPEN_TAG_RE = /<skill\s+name="([^"]+)"/i;
const ACP_EXPANDED_PREFIX_RE = /用户通过快捷指令要求将以下任务委派给外部 ACP 智能体 "([^"]+)"（([^）]+)）执行。/;
const BARE_ACP_SLASH_RE = /^(\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,63}))\s+([\s\S]+)$/;

function resolveUserDisplay(
  rawText: string,
  rawStoredCommand: unknown,
  options: { kind: string; modelText?: string },
): { text: string; slashCommand?: UserSlashCommand } {
  const cleaned = cleanUserMessageText(rawText);
  const stored = normalizeStoredUserSlashCommand(rawStoredCommand);
  if (stored) {
    const stripped = stripStoredUserSlashCommand(cleaned, stored);
    if (stripped) {
      return { text: stripped.body, slashCommand: stripped.command };
    }
  }
  if (options.kind === 'app.chat') {
    if (options.modelText !== undefined) {
      const parsed = parseExplicitUserSlashCommand(cleaned);
      if (parsed) {
        if (parsed.command.kind === 'skill' && options.modelText.includes('<skill name="')) {
          const tagMatch = SKILL_OPEN_TAG_RE.exec(options.modelText);
          if (tagMatch) {
            const canonicalName = tagMatch[1]?.trim() || parsed.command.name;
            return {
              text: parsed.body,
              slashCommand: { ...parsed.command, name: canonicalName },
            };
          }
        } else if (parsed.command.kind === 'acp') {
          const acpMatch = ACP_EXPANDED_PREFIX_RE.exec(options.modelText);
          if (acpMatch && acpMatch[1] === parsed.command.name) {
            const displayName = acpMatch[2]?.trim() || parsed.command.name;
            return {
              text: parsed.body,
              slashCommand: {
                kind: 'acp',
                name: parsed.command.name,
                ...(displayName !== parsed.command.name ? { label: displayName } : {}),
                raw: parsed.command.raw,
              },
            };
          }
        }
      }
      const bareMatch = BARE_ACP_SLASH_RE.exec(cleaned.trim());
      if (bareMatch) {
        const raw = bareMatch[1]!;
        const agentId = bareMatch[2]!;
        const body = (bareMatch[3] ?? '').trim();
        const acpMatch = ACP_EXPANDED_PREFIX_RE.exec(options.modelText);
        if (acpMatch && acpMatch[1] === agentId && body) {
          const displayName = acpMatch[2]?.trim() || agentId;
          return {
            text: body,
            slashCommand: {
              kind: 'acp',
              name: agentId,
              ...(displayName !== agentId ? { label: displayName } : {}),
              raw,
            },
          };
        }
      }
    } else {
      const parsed = parseExplicitUserSlashCommand(cleaned);
      if (parsed) {
        return { text: parsed.body, slashCommand: parsed.command };
      }
    }
  }
  return { text: cleaned };
}

function parseFollowUpNotice(raw: unknown, fallbackAt: number): FollowUpNoticeEntryData | undefined {
  const data = (raw ?? {}) as { followUpId?: unknown; reason?: unknown; summary?: unknown; at?: unknown };
  const rawReason =
    typeof data.reason === 'string' && data.reason.trim()
      ? data.reason.trim()
      : typeof data.summary === 'string' && data.summary.trim()
        ? data.summary.trim().replace(/^跟进提醒[：:]\s*/, '').trim()
        : '';
  if (!rawReason) return undefined;
  const followUpId = typeof data.followUpId === 'string' && data.followUpId.trim() ? data.followUpId.trim() : undefined;
  const at =
    typeof data.at === 'number' && Number.isFinite(data.at) && data.at > 0
      ? data.at
      : Number.isFinite(fallbackAt) && fallbackAt > 0
        ? fallbackAt
        : undefined;
  return { reason: rawReason, ...(followUpId ? { followUpId } : {}), ...(at !== undefined ? { at } : {}) };
}

function parseSwarmNotice(raw: unknown): SwarmNoticeEntryData | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const swarmId = typeof o.swarmId === 'string' ? o.swarmId.trim() : '';
  const event = o.event;
  if (!swarmId || (event !== 'paused' && event !== 'closed' && event !== 'coordinator_failed' && event !== 'stalled')) return undefined;
  const outcome = o.outcome === 'completed' || o.outcome === 'cancelled' ? o.outcome : undefined;
  const pauseReason = typeof o.pauseReason === 'string' && o.pauseReason.trim() ? o.pauseReason : undefined;
  const summary = typeof o.summary === 'string' && o.summary.trim() ? o.summary : undefined;
  const hasWorkSession = typeof o.hasWorkSession === 'boolean' ? o.hasWorkSession : undefined;
  const at = typeof o.at === 'number' && Number.isFinite(o.at) && o.at > 0 ? o.at : undefined;
  return {
    swarmId,
    event,
    ...(outcome ? { outcome } : {}),
    ...(pauseReason ? { pauseReason } : {}),
    ...(summary ? { summary } : {}),
    ...(hasWorkSession !== undefined ? { hasWorkSession } : {}),
    ...(at !== undefined ? { at } : {}),
  };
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
    const data = (record.data ?? {}) as { text?: unknown; swarmNotice?: unknown };
    const text = typeof data.text === 'string' ? data.text : '';
    const swarmNotice = parseSwarmNotice(data.swarmNotice);
    return { ...base, role: 'note', text, ...(swarmNotice ? { swarmNotice } : {}) };
  }
  if (record.kind === 'app.work-progress') {
    // `report_to_user` (C1-d / D148): a display-only progress entry, written into the conversation the user is
    // meant to read (their dm, or the delegator's chat for work done elsewhere). It has no `model`, so it must be
    // read here — before the "no model → nothing to render" bail-out further down.
    return formatWorkProgressEntry(base, record.data, (progressId) => deps.decisionOf(progressId));
  }
  if (isHiddenInternalEntry({ kind: record.kind, data: record.data as { wake?: unknown } | undefined })) {
    // Internal resume/wake inputs (decision cards / secret requests / deferred approvals /
    // extension card replies / scheduled wake prompts) are for the model, not rendered as user rows.
    return undefined;
  }
  if (record.kind === 'app.secret-request') {
    return formatSecretRequestEntry(base, record.data, deps.secretRequestOf);
  }
  if (record.kind === 'app.ext-card') {
    // Legacy v1 extension cards stay readable as plain-text notes without loading v1 card UI.
    const data = (record.data ?? {}) as { title?: unknown; resolvedText?: unknown; extId?: unknown };
    const title = typeof data.title === 'string' ? data.title.trim() : '';
    const resolvedText = typeof data.resolvedText === 'string' ? data.resolvedText.trim() : '';
    const extId = typeof data.extId === 'string' ? data.extId.trim() : '';
    const summary = title || resolvedText || (extId ? `[已下线的扩展卡片：${extId}]` : '[已下线的扩展卡片]');
    return { ...base, role: 'note', text: summary };
  }
  // Structured hand-offs: the model reads the `pi.user` message of the same entry, the UI reads
  // these fields instead of guessing the peer from the text (see toThreadEntry in web).
  if (record.kind === 'app.swarm-card') {
    const data = (record.data ?? {}) as { swarmId?: unknown; botId?: unknown; title?: unknown; goal?: unknown; at?: unknown };
    const swarmId = typeof data.swarmId === 'string' ? data.swarmId.trim() : '';
    if (!swarmId) return undefined;
    const title = typeof data.title === 'string' ? data.title : '';
    const goal = typeof data.goal === 'string' ? data.goal : '';
    const botId = typeof data.botId === 'string' ? data.botId : '';
    const at = typeof data.at === 'number' ? data.at : base.ts;
    return {
      ...base,
      role: 'swarm-card',
      text: title || goal,
      swarmCard: { swarmId, botId, title, goal, at },
    };
  }
  if (record.kind === 'app.swarm-wake') {
    const data = (record.data ?? {}) as {
      swarmId?: unknown;
      fromSeq?: unknown;
      toSeq?: unknown;
      count?: unknown;
      authors?: unknown;
      preview?: unknown;
      at?: unknown;
    };
    const swarmId = typeof data.swarmId === 'string' ? data.swarmId.trim() : '';
    if (!swarmId) return undefined;
    const fromSeq = typeof data.fromSeq === 'number' ? data.fromSeq : 0;
    const toSeq = typeof data.toSeq === 'number' ? data.toSeq : fromSeq;
    const count = typeof data.count === 'number' ? data.count : 0;
    const authors = Array.isArray(data.authors) ? data.authors.filter((item): item is string => typeof item === 'string') : [];
    const preview = typeof data.preview === 'string' ? data.preview : '';
    const at = typeof data.at === 'number' ? data.at : base.ts;
    return {
      ...base,
      role: 'swarm-wake',
      text: preview,
      swarmWake: { swarmId, fromSeq, toSeq, count, authors, preview, at },
    };
  }
  if (record.kind === 'app.workspace-share') {
    // `share_workspace`（V-1）：工作区卡片。和 `app.bot-file` 一样是只显示的 write（无 `model`），所以必须在
    // 「没有 model 就没什么可渲染」那道门之前读 `data`。没有路径的条目画不出卡片，直接不显示（不留空白框）。
    const data = (record.data ?? {}) as {
      botId?: unknown;
      envId?: unknown;
      envName?: unknown;
      path?: unknown;
      note?: unknown;
    };
    const path = typeof data.path === 'string' ? data.path.trim() : '';
    if (!path) return undefined;
    const botId = typeof data.botId === 'string' ? data.botId : '';
    const envId = typeof data.envId === 'string' ? data.envId : '';
    const envName = typeof data.envName === 'string' && data.envName.trim() ? data.envName.trim() : undefined;
    const note = typeof data.note === 'string' && data.note.trim() ? data.note.trim() : undefined;
    return {
      ...base,
      role: 'workspace-card',
      // 正文就是路径：复制、无障碍朗读、搜索都不必再知道卡片内部结构。
      text: path,
      workspace: { botId, envId, path, ...(envName ? { envName } : {}), ...(note ? { note } : {}) },
    };
  }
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
    const followupNotice = parseFollowUpNotice(record.data, base.ts);
    if (!followupNotice) return undefined;
    return { ...base, role: 'note', text: '跟进提醒', standalone: true as const, followupNotice };
  }
  if (record.kind === 'app.bg-job-done') {
    const data = (record.data ?? {}) as { summary?: unknown; label?: unknown; status?: unknown };
    const summary =
      typeof data.summary === 'string' && data.summary.trim()
        ? data.summary.trim()
        : typeof data.label === 'string' && data.label.trim()
          ? `后台命令「${data.label.trim()}」已结束（${String(data.status ?? 'done')}）`
          : '后台命令已结束';
    return { ...base, role: 'note', text: summary };
  }
  if (record.kind === 'app.webhook-event') {
    const data = (record.data ?? {}) as { summary?: unknown; count?: unknown };
    const summary =
      typeof data.summary === 'string' && data.summary.trim()
        ? data.summary.trim()
        : `收到 ${typeof data.count === 'number' ? data.count : 1} 条 Webhook 事件`;
    return { ...base, role: 'note', text: summary };
  }
  if (record.kind === 'app.kernel-channel-message') {
    return formatRegisteredPluginEntry(base, id, record, deps.attachmentsFor, deps.getEntryKindSpec?.(record.kind), true);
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
  if (record.kind === 'app.chat' && (!record.model || record.model.length === 0)) {
    const data = (record.data ?? {}) as {
      author?: unknown;
      text?: string;
      attachments?: unknown;
      reply?: MessageReply;
      slashCommand?: unknown;
    };
    if (data.author !== 'user') return undefined;
    const attachments = deps.attachmentsFor(base.conversationId, id, data.attachments);
    const rawText = typeof data.text === 'string' ? data.text : '';
    const { text, slashCommand } = resolveUserDisplay(rawText, data.slashCommand, { kind: record.kind });
    return {
      ...base,
      role: 'user',
      text,
      ...(slashCommand ? { slashCommand } : {}),
      attachments,
      reply: data.reply,
    };
  }
  if (record.kind === 'app.acp-tool') {
    const data = (record.data ?? {}) as {
      toolName?: unknown;
      title?: unknown;
      output?: unknown;
      isError?: unknown;
      taskId?: unknown;
      durationMs?: unknown;
      input?: unknown;
    };
    const toolName =
      typeof data.toolName === 'string' && data.toolName.trim() ? data.toolName.trim() : 'acp_step';
    const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : '';
    const output = typeof data.output === 'string' ? data.output : '';
    const rawInput =
      data.input && typeof data.input === 'object' && !Array.isArray(data.input)
        ? (data.input as Record<string, unknown>)
        : {};
    const toolArgs: Record<string, unknown> = {
      ...(title ? { title } : {}),
      ...rawInput,
    };
    const durationMs =
      typeof data.durationMs === 'number' && Number.isFinite(data.durationMs) && data.durationMs >= 0
        ? data.durationMs
        : undefined;
    const taskId =
      typeof data.taskId === 'string' && data.taskId.trim() ? data.taskId.trim() : undefined;
    return {
      ...base,
      role: 'tool',
      toolName,
      text: output,
      ...(toolName === deps.dispatchToolName ? { isDispatch: true } : {}),
      failed: data.isError === true ? true : undefined,
      taskId,
      ...(Object.keys(toolArgs).length > 0 ? { toolArgs } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  }
  if (record.kind === 'app.acp-reply') {
    const data = (record.data ?? {}) as {
      text?: unknown;
      thinking?: unknown;
      error?: unknown;
      agentId?: unknown;
      model?: unknown;
      thinkingLevel?: unknown;
      usage?: unknown;
      durationMs?: unknown;
      ttftMs?: unknown;
      toolCallCount?: unknown;
    };
    const text = typeof data.text === 'string' ? data.text : '';
    const thinking = typeof data.thinking === 'string' ? data.thinking.trim() : '';
    const errorMessage = typeof data.error === 'string' ? data.error.trim() : '';
    if (errorMessage) {
      return {
        ...base,
        role: 'assistant',
        text: text.trim() || `[调用失败: ${errorMessage}]`,
        error: errorMessage,
      };
    }
    const telemetry = extractAcpReplyTelemetry(data as Record<string, unknown>);
    // Keep metadata-only trailing ACP replies so `index-queue` persists telemetry and the UI can show
    // footer badges alone; `shouldRenderChatEntry` still returns false to prevent blank bubbles (D220).
    if (!text.trim() && !thinking && !telemetry) return undefined;
    return {
      ...base,
      role: 'assistant',
      text: text.trim() ? text : '',
      ...(thinking ? { thinking } : {}),
      ...(text.trim() ? { replyable: true } : {}),
      ...(telemetry ? { telemetry } : {}),
    };
  }
  const pluginSpec = deps.getEntryKindSpec?.(record.kind);
  if (pluginSpec) return formatRegisteredPluginEntry(base, id, record, deps.attachmentsFor, pluginSpec, false);
  // Disabled or removed channel plugin: keep `app.<id>-message` entries as a safe note instead of dropping or exposing raw model text.
  if (/^app\.[a-z][a-z0-9-]{1,47}-message$/.test(record.kind)) {
    return formatRegisteredPluginEntry(base, id, record, deps.attachmentsFor, undefined, true);
  }
  const message = record.model?.[0] as { role: string; content?: unknown; toolName?: string } | undefined;
  if (!message) return undefined;
  if (message.role === 'user') {
    const data = (record.data ?? {}) as {
      text?: string;
      attachments?: unknown;
      reply?: MessageReply;
      slashCommand?: unknown;
    };
    // User uploads live in the same directory and expire the same way, so they are filtered by the same rule
    // (the model side is untouched: `data.attachments` is what the UI reads, `model` is what the model saw).
    const attachments = deps.attachmentsFor(base.conversationId, id, data.attachments);
    const rawText = typeof data.text === 'string' ? data.text : extractText(message.content);
    const { text, slashCommand } = resolveUserDisplay(rawText, data.slashCommand, {
      kind: record.kind,
      modelText: extractText(message.content),
    });
    return {
      ...base,
      role: 'user',
      text,
      ...(slashCommand ? { slashCommand } : {}),
      attachments,
      reply: record.kind === 'app.chat' ? data.reply : undefined,
    };
  }
  if (message.role === 'assistant') {
    const calls = extractAssistantToolCalls(message.content);
    if (calls.length > 0) deps.rememberToolCalls?.(base.conversationId, calls);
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
    const telemetry = extractEntryTelemetry(
      message as AssistantMessageLike & { content?: unknown; model?: unknown; provider?: unknown },
      deps.entryTelemetryOf?.(id),
      deps.decodeTiming,
    );
    const rawMsgTs = (message as { timestamp?: unknown }).timestamp;
    const startedAt =
      (telemetry?.durationMs !== undefined || telemetry?.thinkingDurationMs !== undefined) &&
      typeof rawMsgTs === 'number' &&
      Number.isFinite(rawMsgTs) &&
      rawMsgTs > 0 &&
      rawMsgTs <= Date.now() + 24 * 60 * 60 * 1000
        ? Math.round(rawMsgTs)
        : undefined;
    return {
      ...base,
      role: 'assistant',
      text: text.trim() ? text : '',
      thinking: thinking || undefined,
      replyable: replyable || undefined,
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(telemetry ? { telemetry } : {}),
    };
  }
  if (message.role === 'toolResult') {
    return formatToolResultEntry(
      base,
      message,
      deps.dispatchToolName,
      extractText,
      (callId) => deps.resolveToolArgs?.(base.conversationId, callId),
    );
  }
  return undefined;
}
