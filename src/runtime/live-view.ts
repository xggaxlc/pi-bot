import type { EntryRecord, ConversationView, LiveRun, LiveState } from '@earendil-works/pi-durable';
import type { DomainStore } from '../domain/store.js';
import {
  THINKING_LEVELS,
  type ModelRef,
  type ThinkingLevel,
  type WorkDecisionAnswer,
  type WorkDecisionClosedReason,
} from '../domain/types.js';
import { createLogger } from '../log.js';
import type { ThreadDoc, TodosDoc } from '../domain/docs.js';
import { conversationKey } from '../domain/conversation-id.js';
import type { ModelManager } from './models.js';
import type { IndexChunkInput } from '../memory/db.js';
import type { EntryTelemetry, ExtCardView } from '../contracts/extensions.js';
import type { FollowUpView } from '../contracts/followup.js';
import type { SecretRequestView } from '../contracts/secrets.js';
import {
  normalizeStoredUserSlashCommand,
  parseExplicitUserSlashCommand,
  stripStoredUserSlashCommand,
  type CompactionFailureView,
  type CompactionView,
  type LiveNestedToolProgress,
  type LiveStateView,
  type PromptPreviewView,
  type QueuedSubmission,
  type ThreadAttachment,
  type ThreadEntry,
  type TodoItemView,
} from '../contracts/thread.js';
import { normalizeTodoItems } from './todos.js';
import {
  createToolCallArgsCache,
  extractAssistantToolCalls,
  sanitizeLiveToolArgs,
} from './live-view-entry-helpers.js';
import {
  cacheHitRatioOf,
  cacheReadTokensOf,
  cleanCompactionSummary,
  cleanUserMessageText,
  compactionReason,
  contextTokensOfEntries,
  countsAsUnread,
  createAttachmentTombstoneCache,
  decodeOf,
  decodeWindowOf,
  effectiveOutputTokens,
  extractText,
  extractThinking,
  formatThreadEntry,
  hasResetAfterAcpReply,
  isHiddenInternalEntry,
  lastAcpReplyUsage,
  lastEntryTokensPerSecond,
  lastEntryTtftMs,
  lastEntryUsage,
  promptOriginOf,
  promptPreviewOf,
  promptTokensOf,
  QUEUED_FILE_LINE,
  queuedAllAttachments,
  queuedAttachments,
  queuedText,
  reasoningTokensOf,
  storedNameOf,
  tokensPerSecondOf,
  ttftMsOf,
  type AssistantMessageLike,
  type DecodeTimingResolver,
  type StreamTiming,
  type UsageLike,
} from './live-view-entries.js';

export type {
  CompactionFailureView,
  CompactionView,
  LiveNestedToolProgress,
  LiveStateView,
  PromptPreviewView,
  QueuedSubmission,
  StreamTiming,
  ThreadAttachment,
  ThreadEntry,
};

export {
  cacheHitRatioOf,
  cacheReadTokensOf,
  cleanCompactionSummary,
  cleanUserMessageText,
  contextTokensOfEntries,
  countsAsUnread,
  decodeOf,
  decodeWindowOf,
  effectiveOutputTokens,
  isHiddenInternalEntry,
  lastAcpReplyUsage,
  lastEntryTokensPerSecond,
  lastEntryTtftMs,
  lastEntryUsage,
  promptOriginOf,
  promptPreviewOf,
  promptTokensOf,
  QUEUED_FILE_LINE,
  queuedAllAttachments,
  queuedAttachments,
  reasoningTokensOf,
  storedNameOf,
  tokensPerSecondOf,
  ttftMsOf,
};

const log = createLogger('platform');

/**
 * 派单工具的唯一服务端对照（W-w）：只认 `assign_task`。
 *
 * `delegate_task` 已经不存在（`bot-comm.ts` 的 `assign_task` 取代了它），留着它只会让「工具改名 → 折叠悄悄失效」。
 * 工具名对照**只在服务端这一处**：前端读 `entry.isDispatch`，不再自己比对工具名（07-spec-web-batch2 §3 第 4 条）。
 */
const DISPATCH_TOOL_NAME = 'assign_task';

export interface ThreadListener {
  onEntries(entries: ThreadEntry[]): void;
  onLive(state: LiveStateView): void;
}

/**
 * What `indexEntry` did with one entry. A boolean cannot say the two things callers need to tell apart:
 *
 * - `'queued'` — indexable and now sitting in `memoryIndexQueue`; the recall watermark must **not** move past it
 *   until the chunk is really in `chunks`.
 * - `'skipped'` — deliberately not indexed (blank text, secret-request / ext cards, unformattable record). It can
 *   never produce a chunk, so it must not hold the watermark back forever.
 *
 * Getting this wrong is what made 「好」 unsearchable: the old code folded "short" into "not indexable", so the
 * seed loop treated a real message as absent and happily advanced the watermark past it.
 */
export type IndexEntryOutcome = 'queued' | 'skipped';

/** One queued recall-index row: what `memoryIndexQueue` holds and what a batch write consumes. */
export type IndexChunk = IndexChunkInput;

/** `lastContextTokens` cap: conversations are few, this only guards against unbounded growth. */
const CONTEXT_TOKEN_CACHE_MAX = 256;
const INDEX_FLUSH_DELAY_MS = 50;
const INDEX_FLUSH_CONTINUE_MS = 10;
const INDEX_DRAIN_BATCH_LIMIT = 25;
const INDEX_DRAIN_BUDGET_MS = 25;
/**
 * Per-tick work is bounded by **bytes** as well as item count: 25 items is fine for chat messages and a
 * multi-second stall for 25 × 12KB tool results (each one is an fts5 insert). 1MB per tick keeps a single
 * slice around a few milliseconds.
 */
const INDEX_DRAIN_BUDGET_BYTES = 1_000_000;
/**
 * Hard cap on the in-memory chunk queue.
 *
 * The queue used to be unbounded: a cold recall reindex of 196 threads enqueued ~30k entries (941MB RSS peak)
 * faster than the 25-items-per-tick drain could retire them. Over the cap the **oldest** entries are dropped
 * and counted — never silently: `indexQueueStats().dropped` and one warning per `INDEX_QUEUE_DROP_LOG_EVERY`.
 * A drop is safe because the caller only advances `recall_seed_head` for entries that actually reached
 * `chunks`, so a dropped entry is simply re-queued on the next boot instead of being skipped forever.
 */
const INDEX_QUEUE_MAX = 10_000;
/**
 * How many chunks one drain slice writes in a single transaction.
 *
 * Batching is where the reindex cost lives: every chunk is two hand-written statements (`chunks` + the
 * external-content `chunks_fts`), so the per-row `BEGIN IMMEDIATE`/`COMMIT` used to dominate. 25 matches
 * `INDEX_DRAIN_BATCH_LIMIT` — one timer tick is one transaction, so a flush still hands the event loop back at the
 * same cadence as before.
 */
const INDEX_WRITE_BATCH_MAX = 25;
const INDEX_QUEUE_DROP_LOG_EVERY = 1_000;
/**
 * How far the **array** may grow past `INDEX_QUEUE_MAX` before the consumed prefix is forcibly reclaimed.
 *
 * The cap bounds `pending` (array minus cursor). In a sustained flood the cursor advances while the array keeps
 * growing, so without a slack the array would quietly become the memory hog the cap was written to prevent.
 * Reclaiming every `INDEX_QUEUE_MAX / 2` dropped rows costs `O(INDEX_QUEUE_MAX)` each time, i.e. O(1) amortised per
 * dropped chunk — the same shape as the half-consumed rule, with a bound the cap path can rely on.
 */
const INDEX_QUEUE_COMPACT_SLACK = INDEX_QUEUE_MAX >> 1;
/** `reindexThreads` pauses while the queue sits above this, so the cap is a safety net, not the normal path. */
export const INDEX_QUEUE_BACKPRESSURE = 2_000;
/** How long `stop()` may spend flushing chunks before giving up; leftovers stay un-watermarked and re-seed. */
const INDEX_STOP_FLUSH_DEADLINE_MS = 10_000;

/**
 * Deadline for the shutdown flush. Read per call so a test (or an operator with a slow disk) can shorten it
 * without re-importing the module; a non-numeric value falls back to 10s.
 */
function stopFlushDeadlineMs(): number {
  const raw = process.env.PI_BOT_INDEX_STOP_FLUSH_MS;
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : INDEX_STOP_FLUSH_DEADLINE_MS;
}

/** What the view builder reads from the rest of the app; nothing else is passed in. */
export interface LiveViewDeps {
  store: DomainStore;
  models: ModelManager;
  /** `ThreadService.botIdOf`: the `conversationId → botId` cache the view needs synchronously. */
  threads: { botIdOf(conversationId: string): string | undefined };
  /**
   * The recall index. `indexChunksBatch` is what a drain slice uses — one transaction per slice instead of one per
   * row — and `indexChunk` stays for the per-row retry after a batch fails (see `drainIndexQueue`).
   */
  memoryDb: {
    indexChunk(chunk: IndexChunk): void;
    indexChunksBatch(chunks: readonly IndexChunk[]): void;
  };
  /**
   * A decision card's own state (`work_decisions` + the work's current status), by entry id (D148).
   *
   * Passed in rather than read here: the view must not scan tables, and the closed reason is a mix of a stored
   * column and the live status of the work (see `Platform.decisionOf`).
   */
  decisionOf(progressId: string): { answeredWith?: WorkDecisionAnswer; closedReason?: WorkDecisionClosedReason } | undefined;
  secretRequestOf?(requestId: string): SecretRequestView | undefined;
  extCardOf?(cardId: string): ExtCardView | undefined;
  entryTelemetryOf?(
    entryId: string,
  ): Pick<EntryTelemetry, 'ttftMs' | 'tokensPerSecond' | 'durationMs' | 'thinkingDurationMs' | 'toolCallCount'> | undefined;
  recordEntryTelemetry?(input: {
    entryId: string;
    conversationId: string;
    ttftMs?: number;
    tokensPerSecond?: number;
    durationMs?: number;
    thinkingDurationMs?: number;
    toolCallCount?: number;
  }): void;
  /** Resolves measured decode duration (ms) for completed assistant messages when tracked on this runtime. */
  decodeTiming?: DecodeTimingResolver;
  /** Pending one-shot session follow-up timers (`follow_ups`), ordered by `fireAt ASC`. */
  pendingFollowUpsOf?(conversationId: string): FollowUpView[];
}

/**
 * 本轮还没 settle 的工具全都停在等待上（审批挂起）：对用户来说这一轮不是「在干活」，是「等你」。
 *
 * 判据里必须把已完成的槽挑出去：`LiveState.tools` 是本轮整套槽（从 tool-calling answer 起，到 generation 的
 * tools 阶段才清），先跑完的调用以 `status: 'done'` 留在数组里，直接 `every(sleeping)` 会让「done + sleeping」
 * 的混合轮永远判成运行中（#623）。侧栏状态和 commit observer 共用这一个判据，别再各写一套。
 */
export function parkedOnSleepingTool(live: LiveState | undefined): boolean {
  if (!live?.run || live.run.afterRun !== undefined || live.generation) return false;
  const pending = (live.tools ?? []).filter((tool) => tool.status !== 'done');
  return pending.length > 0 && pending.every((tool) => tool.status === 'sleeping');
}

/**
 * Builds the conversation view: entries, the live state the UI follows, and the recall index behind
 * `memory_search`. A factory rather than a class: the four collaborators above plus its own caches are all it
 * needs.
 */
export function createLiveView(deps: LiveViewDeps) {
  const tombstones = createAttachmentTombstoneCache();
  const toolCallArgs = createToolCallArgsCache();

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
    lastAcpContextWindow: new Map<string, number>(),
    lastCacheMetrics: new Map<string, { cacheReadTokens: number; cacheHitRatio: number }>(),
    lastTtftMs: new Map<string, number>(),
    lastTokensPerSecond: new Map<string, number>(),

    /**
     * `conversationId → entryId → removed attachment indices`, learned from the `app.bot-file-removed` tombstones
     * this view has already read (D115). It is a cache of what the transcript says, never the source of truth: a
     * cold process simply has not seen a tombstone yet, and the file being gone is the other half of the rule.
     */
    hiddenAttachments: tombstones.hiddenAttachments,

    /** Remember one deletion (called when a tombstone is read, and by the delete endpoint itself). */
    markAttachmentHidden(conversationId: string, entryId: string, index: number): void {
      tombstones.markAttachmentHidden(conversationId, entryId, index);
    },

    /** Has this exact attachment been deleted? Used for the delete endpoint's idempotency too. */
    isAttachmentHidden(conversationId: string, entryId: string, index: number): boolean {
      return tombstones.isAttachmentHidden(conversationId, entryId, index);
    },

    warmAttachmentTombstones(records: readonly EntryRecord[]): void {
      tombstones.warmAttachmentTombstones(records);
    },

    warmToolCalls(records: readonly EntryRecord[]): void {
      for (const record of records) {
        const msg = (record as { model?: ReadonlyArray<{ role?: unknown; content?: unknown }> }).model?.[0];
        if (!msg || msg.role !== 'assistant') continue;
        const calls = extractAssistantToolCalls(msg.content);
        if (calls.length > 0) {
          toolCallArgs.remember(conversationKey(record.conversationId), calls);
        }
      }
    },

    hasToolCall(conversationId: string, callId: string): boolean {
      return toolCallArgs.get(conversationId, callId) !== undefined;
    },

    attachmentsFor(
      conversationId: string,
      entryId: string,
      raw: unknown,
    ): ThreadAttachment[] | undefined {
      return tombstones.attachmentsFor(conversationId, entryId, raw);
    },

    liveFrom(conversationView: ConversationView, explicitTodosDoc?: TodosDoc): LiveStateView {
      const live = conversationView.docs['pi.live'] as
        | {
            run?: LiveRun;
            generation?: { message?: { content?: unknown } };
            tools?: { callId: string; name: string; status: string; output?: string; entry?: unknown }[];
            nestedTools?: {
              callId: string;
              parentCallId: string;
              name: string;
              status: string;
              output?: string;
              arguments?: unknown;
              summary?: { isError?: boolean; durationMs?: number; error?: string };
            }[];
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
      const agentDoc = conversationView.docs['pi.agent'] as
        | { maxTurns?: unknown; model?: unknown; thinkingLevel?: unknown }
        | undefined;
      const maxTurns = agentDoc?.maxTurns;
      const agentModelRaw = agentDoc?.model as { provider?: unknown; modelId?: unknown } | undefined;
      const agentModel: ModelRef | undefined =
        agentModelRaw &&
        typeof agentModelRaw === 'object' &&
        typeof agentModelRaw.provider === 'string' &&
        agentModelRaw.provider &&
        typeof agentModelRaw.modelId === 'string' &&
        agentModelRaw.modelId
          ? { provider: agentModelRaw.provider, modelId: agentModelRaw.modelId }
          : undefined;
      const agentThinkingRaw = agentDoc?.thinkingLevel;
      const agentThinkingLevel: ThinkingLevel | undefined =
        typeof agentThinkingRaw === 'string' && (THINKING_LEVELS as readonly string[]).includes(agentThinkingRaw)
          ? (agentThinkingRaw as ThinkingLevel)
          : undefined;

      const todosDoc = (explicitTodosDoc ?? conversationView.docs['app.todos']) as TodosDoc | undefined;
      const normalizedTodos = normalizeTodoItems(todosDoc?.items);
      const todos: TodoItemView[] | undefined = normalizedTodos.length > 0 ? normalizedTodos : undefined;

      const inbox = conversationView.docs['pi.inbox'] as {
        items?: Array<{
          id: unknown;
          mode?: string;
          content?: unknown;
          entry?: { kind?: unknown; data?: { text?: unknown; from?: unknown; to?: unknown; notice?: unknown; wake?: unknown } };
        }>;
      } | undefined;
      const threadDoc = conversationView.docs['app.thread'] as ThreadDoc | undefined;
      const threadKey = conversationKey(conversationView.conversation.id);
      // Older conversations have no `app.thread` doc at all (the hook that writes it came later), which used to
      // leave `contextWindow` permanently unknown. Fall back to the thread index's cached `conversationId → botId`.
      const threadBotId =
        (typeof threadDoc?.botId === 'string' ? threadDoc.botId : '') || (this.threads.botIdOf(threadKey) ?? '');
      // `live.generation.message` is a throttled partial that usually has no `usage` yet (or on Anthropic proxies
      // carries only `message_start` input tokens while `stopReason === 'pending'` before `message_delta` arrives),
      // and it is removed the moment the run ends — so the durable source is the transcript: the newest assistant
      // entry carries the complete `AssistantMessage`. Order: settled in-flight partial, newest assistant entry, cache.
      const inFlightMessage = live?.generation?.message as AssistantMessageLike | undefined;
      const inFlightSettledUsage =
        inFlightMessage &&
        inFlightMessage.stopReason !== 'pending' &&
        inFlightMessage.stopReason !== 'error' &&
        inFlightMessage.stopReason !== 'aborted'
          ? inFlightMessage.usage
          : undefined;
      const usageSources: ReadonlyArray<UsageLike | undefined> = [
        inFlightSettledUsage,
        this.lastEntryUsage(conversationView.entries),
      ];
      const threadBot = threadBotId ? this.store.getBot(threadBotId) : undefined;
      const acpUsage = threadBot?.acpAgentId ? lastAcpReplyUsage(conversationView.entries) : undefined;
      let contextTokens: number | undefined;
      let contextWindow: number | undefined;
      if (threadBot?.acpAgentId) {
        if (acpUsage) {
          this.lastContextTokens.delete(threadKey);
          this.lastContextTokens.set(threadKey, acpUsage.used);
          if (this.lastContextTokens.size > CONTEXT_TOKEN_CACHE_MAX) {
            const oldest = this.lastContextTokens.keys().next().value;
            if (oldest !== undefined) this.lastContextTokens.delete(oldest);
          }
          this.lastAcpContextWindow.delete(threadKey);
          this.lastAcpContextWindow.set(threadKey, acpUsage.size);
          if (this.lastAcpContextWindow.size > CONTEXT_TOKEN_CACHE_MAX) {
            const oldest = this.lastAcpContextWindow.keys().next().value;
            if (oldest !== undefined) this.lastAcpContextWindow.delete(oldest);
          }
          contextTokens = acpUsage.used;
          contextWindow = acpUsage.size;
        } else if (hasResetAfterAcpReply(conversationView.entries)) {
          this.lastContextTokens.delete(threadKey);
          this.lastAcpContextWindow.delete(threadKey);
        } else {
          contextTokens = this.lastContextTokens.get(threadKey);
          contextWindow = this.lastAcpContextWindow.get(threadKey);
        }
      } else {
        contextTokens = this.rememberContextTokens(threadKey, usageSources);
      }
      const cacheMetrics = this.rememberCacheMetrics(threadKey, usageSources);
      const ttftMs = this.rememberTtftMs(threadKey, [
        ttftMsOf(inFlightMessage, deps.decodeTiming),
        lastEntryTtftMs(conversationView.entries, deps.decodeTiming),
      ]);
      const tokensPerSecond = this.rememberTokensPerSecond(threadKey, [
        tokensPerSecondOf(inFlightMessage, deps.decodeTiming),
        lastEntryTokensPerSecond(conversationView.entries, deps.decodeTiming),
      ]);
      // Window of the model this session actually runs with (or the bot's configured model); unknown stays unfilled so a UI can say "未知".
      let effectiveModel = threadBot?.acpAgentId ? undefined : agentModel;
      if (!effectiveModel && threadBot && !threadBot.acpAgentId) {
        effectiveModel = threadBot.model ?? this.models.defaultModelRef();
      }
      if (!threadBot?.acpAgentId) {
        contextWindow = effectiveModel ? this.models.contextWindow(effectiveModel) : undefined;
      }
      const queue: QueuedSubmission[] = (inbox?.items ?? [])
        .filter(
          (item) =>
            item &&
            typeof item === 'object' &&
            'content' in item &&
            !isHiddenInternalEntry(item.entry),
        )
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
          const to = item.entry?.data?.to;
          if (queued.origin === 'bot' && typeof to === 'string' && to) queued.to = to;
          // A queued subagent receipt / merged window / round-end notice is not a message anyone sent: it has to
          // stay recognisable **while it waits**, otherwise the queue row reads 「收到 <这只 Bot> 的消息（排队中）」
          // — the bot messaging itself (生产现场 2026-11-24，关见 会话 494)。同一个白名单，同一份判据（D123）。
          if (item.entry?.kind === 'app.bot-message') {
            const notice = item.entry.data?.notice;
            if (notice === 'worker-round' || notice === 'subagent-done' || notice === 'work-batch') {
              queued.notice = notice;
            }
          }
          const attachments = queuedAttachments(threadBotId, item);
          if (attachments) queued.attachments = attachments;
          if (queued.origin === 'user') {
            const storedSlash = normalizeStoredUserSlashCommand(
              (item.entry?.data as { slashCommand?: unknown } | undefined)?.slashCommand,
            );
            const matchedStored = storedSlash ? stripStoredUserSlashCommand(queued.text, storedSlash) : null;
            if (matchedStored) {
              queued.slashCommand = matchedStored.command;
            } else {
              const parsedExplicit = parseExplicitUserSlashCommand(queued.text);
              if (parsedExplicit) queued.slashCommand = parsedExplicit.command;
            }
          }
          return queued;
        });

      const nestedTools: LiveNestedToolProgress[] = (live?.nestedTools ?? []).map((slot) => {
        let args: string | undefined;
        if (slot.arguments && typeof slot.arguments === 'object') {
          try {
            const raw = JSON.stringify(slot.arguments);
            if (raw && raw !== '{}') args = raw.length > 160 ? `${raw.slice(0, 159)}…` : raw;
          } catch {
            // ignore non-serializable
          }
        }
        const status =
          slot.status === 'done'
            ? slot.summary?.isError
              ? 'error'
              : 'ok'
            : slot.status;
        return {
          callId: slot.callId,
          parentCallId: slot.parentCallId,
          name: slot.name,
          status,
          ...(args ? { args } : {}),
          ...(slot.output !== undefined ? { output: slot.output } : {}),
          ...(slot.summary?.isError !== undefined ? { isError: slot.summary.isError } : {}),
          ...(typeof slot.summary?.durationMs === 'number' ? { durationMs: slot.summary.durationMs } : {}),
          ...(slot.summary?.error ? { error: slot.summary.error } : {}),
        };
      });

      const cid = conversationKey(conversationView.conversation.id);
      if (Array.isArray(conversationView.entries)) {
        this.warmToolCalls(conversationView.entries);
      }
      const streamedCalls = extractAssistantToolCalls(live?.generation?.message?.content);
      const streamedArgsById = new Map<string, Record<string, unknown>>();
      for (const call of streamedCalls) {
        if (call.args) streamedArgsById.set(call.callId, call.args);
      }
      const liveTools =
        live?.tools && live.tools.length > 0
          ? live.tools.map((tool) => {
              const preview = sanitizeLiveToolArgs(
                streamedArgsById.get(tool.callId) ?? toolCallArgs.get(cid, tool.callId),
              );
              const entryId =
                typeof tool.entry === 'string' || typeof tool.entry === 'number'
                  ? String(tool.entry)
                  : undefined;
              return {
                callId: tool.callId,
                name: tool.name,
                status: tool.status,
                output: tool.output,
                ...(preview.args ? { args: preview.args } : {}),
                // 截断必须显式告诉前端：预览值既不能当完整参数展示，也不能被复制（#567 P2）。
                ...(preview.truncated ? { argsTruncated: true } : {}),
                ...(preview.truncated && preview.chars > 0 ? { argsChars: preview.chars } : {}),
                ...(entryId ? { entryId } : {}),
              };
            })
          : live?.run !== undefined
            ? streamedCalls
                .filter((call) => Boolean(call.name))
                .map((call) => {
                  const preview = sanitizeLiveToolArgs(call.args);
                  return {
                    callId: call.callId,
                    name: call.name,
                    status: 'pending',
                    ...(preview.args ? { args: preview.args } : {}),
                    ...(preview.truncated ? { argsTruncated: true } : {}),
                    ...(preview.truncated && preview.chars > 0 ? { argsChars: preview.chars } : {}),
                  };
                })
            : [];

      return {
        conversationId: cid,
        running: live?.run !== undefined,
        ...(live?.run?.afterRun !== undefined ? { waitingForUser: true } : {}),
        failure: failure ? `${failure.reason}${failure.detail ? `: ${failure.detail}` : ''}` : undefined,
        partial: extractText(partialContent),
        // Reasoning arrives before the body: without this the card has nothing to show while the model thinks.
        partialThinking: extractThinking(partialContent),
        tools: liveTools,
        ...(nestedTools.length > 0 ? { nestedTools } : {}),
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
        ...(agentModel ? { model: agentModel } : {}),
        ...(agentThinkingLevel ? { thinkingLevel: agentThinkingLevel } : {}),
        contextTokens,
        contextWindow,
        ...(cacheMetrics
          ? {
              cacheReadTokens: cacheMetrics.cacheReadTokens,
              cacheHitRatio: cacheMetrics.cacheHitRatio,
            }
          : {}),
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
        ...(todos && todos.length > 0 ? { todos } : {}),
        ...(() => {
          const followUps = deps.pendingFollowUpsOf?.(threadKey);
          return followUps && followUps.length > 0 ? { followUps } : {};
        })(),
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

    rememberCacheMetrics(
      conversationId: string,
      sources: ReadonlyArray<UsageLike | undefined>,
    ): { cacheReadTokens: number; cacheHitRatio: number } | undefined {
      for (const usage of sources) {
        const ratio = cacheHitRatioOf(usage);
        if (ratio === undefined) continue;
        const entry = { cacheReadTokens: cacheReadTokensOf(usage), cacheHitRatio: ratio };
        this.lastCacheMetrics.delete(conversationId);
        this.lastCacheMetrics.set(conversationId, entry);
        if (this.lastCacheMetrics.size > CONTEXT_TOKEN_CACHE_MAX) {
          const oldest = this.lastCacheMetrics.keys().next().value;
          if (oldest !== undefined) this.lastCacheMetrics.delete(oldest);
        }
        return entry;
      }
      return this.lastCacheMetrics.get(conversationId);
    },

    rememberTtftMs(
      conversationId: string,
      sources: ReadonlyArray<number | undefined>,
    ): number | undefined {
      for (const ttft of sources) {
        if (typeof ttft !== 'number' || !Number.isFinite(ttft) || ttft <= 0) continue;
        this.lastTtftMs.delete(conversationId);
        this.lastTtftMs.set(conversationId, ttft);
        if (this.lastTtftMs.size > CONTEXT_TOKEN_CACHE_MAX) {
          const oldest = this.lastTtftMs.keys().next().value;
          if (oldest !== undefined) this.lastTtftMs.delete(oldest);
        }
        return ttft;
      }
      return this.lastTtftMs.get(conversationId);
    },

    rememberTokensPerSecond(
      conversationId: string,
      sources: ReadonlyArray<number | undefined>,
    ): number | undefined {
      for (const tps of sources) {
        if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) continue;
        this.lastTokensPerSecond.delete(conversationId);
        this.lastTokensPerSecond.set(conversationId, tps);
        if (this.lastTokensPerSecond.size > CONTEXT_TOKEN_CACHE_MAX) {
          const oldest = this.lastTokensPerSecond.keys().next().value;
          if (oldest !== undefined) this.lastTokensPerSecond.delete(oldest);
        }
        return tps;
      }
      return this.lastTokensPerSecond.get(conversationId);
    },

    /** Usage of the newest assistant message in a context window (see `lastEntryUsage`). */
    lastEntryUsage(entries: readonly EntryRecord[]): UsageLike | undefined {
      return lastEntryUsage(entries);
    },

    toThreadEntry(record: EntryRecord): ThreadEntry | undefined {
      return formatThreadEntry(record, {
        attachmentsFor: (conversationId, entryId, raw) => this.attachmentsFor(conversationId, entryId, raw),
        markAttachmentHidden: (conversationId, entryId, index) =>
          this.markAttachmentHidden(conversationId, entryId, index),
        decisionOf: deps.decisionOf,
        secretRequestOf: deps.secretRequestOf,
        extCardOf: deps.extCardOf,
        entryTelemetryOf: deps.entryTelemetryOf,
        decodeTiming: deps.decodeTiming,
        dispatchToolName: DISPATCH_TOOL_NAME,
        rememberToolCalls: (conversationId, calls) => toolCallArgs.remember(conversationId, calls),
        resolveToolArgs: (conversationId, callId) => toolCallArgs.get(conversationId, callId),
      });
    },

    indexEntry(conversationId: string, record: EntryRecord): IndexEntryOutcome {
      const entry = this.toThreadEntry(record);
      if (entry?.role === 'assistant' && entry.telemetry && deps.recordEntryTelemetry) {
        const { ttftMs, tokensPerSecond, durationMs, thinkingDurationMs, toolCallCount } = entry.telemetry;
        if (
          ttftMs !== undefined ||
          tokensPerSecond !== undefined ||
          durationMs !== undefined ||
          thinkingDurationMs !== undefined ||
          toolCallCount !== undefined
        ) {
          try {
            deps.recordEntryTelemetry({
              entryId: String(record.id),
              conversationId,
              ttftMs,
              tokensPerSecond,
              durationMs,
              thinkingDurationMs,
              toolCallCount,
            });
          } catch (error) {
            log.warn('record entry telemetry failed', error);
          }
        }
      }
      if (!entry || entry.role === 'secret-request' || entry.role === 'ext-card') return 'skipped';
      // Design §7.1: tool results are indexed too, truncated to 2,000 characters and tagged `tool`;
      // thinking is never indexed. `toThreadEntry` already dropped the model's reasoning blocks.
      const text =
        entry.role === 'tool'
          ? entry.text.slice(0, 2000)
          : !entry.text.trim() && entry.slashCommand
            ? entry.slashCommand.raw
            : entry.text;
      // Only **blank** entries are unindexable. A 1–2 character message used to be dropped here (and inside
      // `MemoryDb.indexChunk`), which permanently removed the most common Chinese acknowledgements — 「好」
      // 「收到」「可以」 — from recall. Short is not empty: a two-character chunk is still reachable through the
      // LIKE fallback in `MemoryDb.searchChunks` (the trigram index needs three characters), and a longer query
      // that contains the short text matches it too.
      if (!text.trim()) return 'skipped';
      // Design §7.1 also wants compaction summaries searchable, so they get their own kind.
      const kind = record.kind === 'pi.compaction' ? 'summary' : entry.role;
      const botId = this.botIdOf(conversationId);
      this.pushIndexChunk({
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
      return 'queued';
    },

    /**
     * Enqueue one chunk, enforcing `INDEX_QUEUE_MAX`: at the cap the **oldest** entries are dropped and counted.
     * Dropping is safe (nothing was watermarked, the next boot re-reads them from the seed head) but never silent —
     * `indexQueueStats().dropped` plus one warning per `INDEX_QUEUE_DROP_LOG_EVERY` entries.
     */
    pushIndexChunk(chunk: IndexChunk): void {
      this.normalizeIndexCursor();
      const overflow = this.pendingIndexChunks() - INDEX_QUEUE_MAX + 1;
      if (overflow > 0) {
        // Dropping is a cursor move, not a `splice(0, n)`: the consumed rows are already invisible to the drain,
        // so the oldest pending ones just become consumed too and `compactIndexQueue` reclaims both later.
        this.indexQueueCursor += overflow;
        this.indexDropped += overflow;
        if (this.indexDropped >= this.nextDropLogAt) {
          this.nextDropLogAt = this.indexDropped + INDEX_QUEUE_DROP_LOG_EVERY;
          log.warn(
            `recall index queue at its ${INDEX_QUEUE_MAX} cap: dropped ${this.indexDropped} oldest chunk(s) so far; ` +
              'they stay un-watermarked and get re-queued on the next boot',
          );
        }
      }
      this.memoryIndexQueue.push(chunk);
      // Keeps the array itself bounded while the cap is discarding: the cursor, not the array, is what the cap
      // bounds, so a sustained flood is reclaimed every `INDEX_QUEUE_COMPACT_SLACK` drops (amortised O(1) a chunk).
      if (this.memoryIndexQueue.length > INDEX_QUEUE_MAX + INDEX_QUEUE_COMPACT_SLACK) this.compactIndexQueue(true);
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
    /**
     * The queue is a **log plus a cursor**, never `shift()`ed: shifting a 10 000-element array per chunk is O(n) a
     * row, i.e. O(n²) a flush, and it was the second-largest cost of the cold reindex after the per-row commit.
     * `memoryIndexQueue[0 .. indexQueueCursor)` is consumed, `[indexQueueCursor .. length)` is pending.
     */
    memoryIndexQueue: [] as IndexChunk[],
    /** First unconsumed index in `memoryIndexQueue`; always `compactIndexQueue()`-normalised before a slice. */
    indexQueueCursor: 0,
    /** Chunks the queue cap discarded; never reset, it is a lifetime counter (see `indexQueueStats`). */
    indexDropped: 0,
    nextDropLogAt: INDEX_QUEUE_DROP_LOG_EVERY,
    flushScheduled: false,
    flushTimer: undefined as ReturnType<typeof setTimeout> | undefined,

    /** Chunks still waiting to be written: the queue minus everything the cursor has already consumed. */
    pendingIndexChunks(): number {
      return Math.max(0, this.memoryIndexQueue.length - this.indexQueueCursor);
    },

    /** Clamp a cursor that a caller moved the array out from under (`memoryIndexQueue.length = 0` in tests). */
    normalizeIndexCursor(): void {
      if (this.indexQueueCursor > this.memoryIndexQueue.length) this.indexQueueCursor = this.memoryIndexQueue.length;
      if (this.indexQueueCursor < 0) this.indexQueueCursor = 0;
    },

    /**
     * Reclaim the consumed prefix once it is at least half the array.
     *
     * That threshold is what makes the cursor free: each `splice` costs O(len) and drops `>= len / 2` rows, so the
     * amortised cost is O(1) per chunk. Compacting on every call (`consumed > 0`) would be O(n) per row again,
     * which is exactly the `shift()` this replaced.
     *
     * `force` bypasses the threshold for the one caller that must keep the array itself bounded: at the cap the
     * cursor advances without the array growing past `INDEX_QUEUE_MAX + INDEX_QUEUE_COMPACT_SLACK` (see
     * `pushIndexChunk`), because that path is the memory-pressure path the cap exists for.
     */
    compactIndexQueue(force = false): void {
      this.normalizeIndexCursor();
      const consumed = this.indexQueueCursor;
      if (consumed === 0) return;
      if (!force && consumed * 2 < this.memoryIndexQueue.length) return;
      this.memoryIndexQueue.splice(0, consumed);
      this.indexQueueCursor = 0;
    },

    /** Queue depth, lifetime drop count and the cap, for `/health`-style diagnostics and tests. */
    indexQueueStats(): { pending: number; dropped: number; max: number } {
      return { pending: this.pendingIndexChunks(), dropped: this.indexDropped, max: INDEX_QUEUE_MAX };
    },

    /** Chunks are indexed outside the view callback: `advance` must never block a commit. */
    flushIndexQueue(delayMs = INDEX_FLUSH_DELAY_MS): void {
      if (this.flushScheduled) return;
      this.flushScheduled = true;
      this.flushTimer = setTimeout(() => {
        this.flushScheduled = false;
        this.flushTimer = undefined;
        this.drainIndexQueue({
          maxItems: INDEX_DRAIN_BATCH_LIMIT,
          budgetMs: INDEX_DRAIN_BUDGET_MS,
          maxBytes: INDEX_DRAIN_BUDGET_BYTES,
        });
        if (this.pendingIndexChunks() > 0) {
          this.flushIndexQueue(INDEX_FLUSH_CONTINUE_MS);
        }
      }, delayMs);
      this.flushTimer.unref?.();
    },

    /**
     * Write queued chunks. Every bound is optional and independent:
     *
     * - `maxItems` / `maxBytes` — how much one slice may cover (timer flushes slice so `/health` stays responsive);
     * - `budgetMs` — wall clock for one slice, counted from the first chunk;
     * - `until` — an absolute `performance.now()` deadline. Unlike `budgetMs` it also stops a slice that has not
     *   started yet (drain returns immediately), which is what makes `flushIndexNow(deadline)` a real deadline.
     *
     * Rows are written in **batches** (`INDEX_WRITE_BATCH_MAX`), one transaction each: a cold reindex used to pay a
     * `BEGIN IMMEDIATE` / `COMMIT` per chunk. A bounded slice still writes its **first** chunk on its own, so the
     * promise that `flushIndexNow(0)` makes progress is exactly one row — never a whole batch after a deadline;
     * every batch after that is started only when the deadline has not passed yet.
     *
     * Returns how many chunks were written.
     */
    drainIndexQueue(limit?: { maxItems?: number; budgetMs?: number; maxBytes?: number; until?: number }): number {
      const maxItems = limit?.maxItems ?? Number.POSITIVE_INFINITY;
      const budgetMs = limit?.budgetMs ?? Number.POSITIVE_INFINITY;
      const maxBytes = limit?.maxBytes ?? Number.POSITIVE_INFINITY;
      const until = limit?.until ?? Number.POSITIVE_INFINITY;
      const started = limit ? performance.now() : 0;
      this.normalizeIndexCursor();
      let processed = 0;
      let bytes = 0;
      /**
       * The same bounds, checked at the same points as the per-row loop they replace: before every chunk except the
       * very first one of a bounded slice. `offset` is how many rows of the batch being built are already reserved —
       * so this still stops on the deadline *between* rows rather than after a whole transaction.
       */
      const exhausted = (offset: number): boolean => {
        if (!limit) return false;
        if (processed + offset === 0) return false;
        const now = performance.now();
        return now - started >= budgetMs || now >= until;
      };
      /**
       * A **bounded** slice writes its first chunk on its own: that is the only row the deadline can promise to
       * finish, and it is what keeps `flushIndexNow(0)` at exactly one row instead of one batch. After that, the
       * deadline is honoured per batch — a batch that has started is not abandoned half-way.
       */
      let batchCap = limit ? 1 : INDEX_WRITE_BATCH_MAX;
      while (processed < maxItems && bytes < maxBytes) {
        const pending = this.pendingIndexChunks();
        if (pending === 0 || exhausted(0)) break;
        const batch: IndexChunk[] = [];
        while (batch.length < batchCap && batch.length < pending && processed + batch.length < maxItems) {
          if (exhausted(batch.length)) break;
          if (bytes >= maxBytes) break;
          const chunk = this.memoryIndexQueue[this.indexQueueCursor + batch.length]!;
          batch.push(chunk);
          bytes += chunk.text.length;
        }
        if (batch.length === 0) break;
        this.indexQueueCursor += batch.length;
        processed += batch.length;
        this.writeIndexBatch(batch);
        this.compactIndexQueue();
        batchCap = INDEX_WRITE_BATCH_MAX;
      }
      this.compactIndexQueue();
      return processed;
    },

    /**
     * One transaction for the whole batch. If it fails, the batch is retried **row by row** so a single bad chunk
     * (an OOM-sized text, a corrupt row) is logged and skipped instead of taking the rest of the batch with it —
     * the drain has always been failure-tolerant per chunk, and batching must not turn that into all-or-nothing.
     */
    writeIndexBatch(batch: readonly IndexChunk[]): void {
      for (const chunk of batch) {
        if (!chunk.botId) chunk.botId = this.botIdOf(chunk.conversationId);
      }
      try {
        this.memoryDb.indexChunksBatch(batch);
      } catch (error) {
        log.warn('index batch failed, retrying row by row', error);
        for (const chunk of batch) {
          try {
            this.memoryDb.indexChunk(chunk);
          } catch (rowError) {
            log.warn('index failed', rowError);
          }
        }
      }
    },

    /**
     * Shutdown: the queue is written by a 50ms timer, and `db.close()` has no ordering against it, so the batch
     * still waiting would be lost (or throw after the database closed). Called before anything is closed.
     *
     * It takes a **deadline**, because the old unbounded version made `stop()` itself the outage: a 35k-chunk
     * backlog took 112 seconds to flush, and a restart or a second upgrade in that window hits the systemd
     * `TimeoutStopSec`. Whatever does not fit stays in the queue (and out of `chunks`), which is safe by design:
     * the recall watermark only moves for entries already persisted, so the next boot re-seeds the leftovers.
     */
    flushIndexNow(deadlineMs: number = stopFlushDeadlineMs()): { drained: number; pending: number; timedOut: boolean } {
      if (this.flushTimer !== undefined) {
        clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
      }
      this.flushScheduled = false;
      const waitMs = Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs) : Number.POSITIVE_INFINITY;
      const before = this.pendingIndexChunks();
      let drained = 0;
      try {
        drained = this.drainIndexQueue({ until: performance.now() + waitMs });
      } catch (error) {
        log.warn('flushing the index on shutdown failed', error);
      }
      const pending = this.pendingIndexChunks();
      const timedOut = pending > 0;
      if (timedOut && before > 0) {
        log.warn(
          `recall index flush stopped at its ${Math.round(waitMs)}ms deadline: ${drained}/${before} chunk(s) written, ` +
            `${pending} left queued but not watermarked (the next boot re-seeds them)`,
        );
      }
      return { drained, pending, timedOut };
    },

    rememberBot(conversationId: string, botId: string): void {
      this.threadCache.set(conversationId, { botId });
    },

    /** Non-warning lookup used by synchronous commit observers (checks Pass-1 threadCache before threads index). */
    peekBotId(conversationId: string): string | undefined {
      return this.threadCache.get(conversationId)?.botId ?? this.threads.botIdOf(conversationId);
    },

    clearConversationUsage(conversationId: string): void {
      this.lastContextTokens.delete(conversationId);
      this.lastAcpContextWindow.delete(conversationId);
    },

    clearContextTokens(): void {
      this.lastContextTokens.clear();
      this.lastAcpContextWindow.clear();
      this.lastCacheMetrics.clear();
      this.lastTtftMs.clear();
      this.lastTokensPerSecond.clear();
    },
  };

  return view;
}
