import type { ConversationView, EntryRecord, LiveRun } from '@earendil-works/pi-durable';
import type { ThreadDoc, TodosDoc } from '../../domain/docs.js';
import { conversationKey } from '../../domain/conversation-id.js';
import { THINKING_LEVELS, type ModelRef, type ThinkingLevel } from '../../domain/types.js';
import type { BackgroundJobView } from '../../contracts/background-jobs.js';
import type { FollowUpView } from '../../contracts/followup.js';
import {
  normalizeStoredUserSlashCommand,
  parseExplicitUserSlashCommand,
  stripStoredUserSlashCommand,
  type CompactionView,
  type LiveNestedToolProgress,
  type LiveStateView,
  type QueuedSubmission,
  type ThreadAttachment,
  type ThreadEntry,
  type TodoItemView,
} from '../../contracts/thread.js';
import { normalizeTodoItems } from '../todos.js';
import {
  createToolCallArgsCache,
  extractAssistantToolCalls,
  sanitizeLiveToolArgs,
} from '../live-view-entry-helpers.js';
import {
  cacheHitRatioOf,
  cacheReadTokensOf,
  compactionReason,
  createAttachmentTombstoneCache,
  extractText,
  extractThinking,
  formatThreadEntry,
  hasResetAfterAcpReply,
  isHiddenInternalEntry,
  lastAcpReplyUsage,
  lastEntryTokensPerSecond,
  lastEntryTtftMs,
  lastEntryUsage,
  promptTokensOf,
  queuedAttachments,
  queuedText,
  tokensPerSecondOf,
  ttftMsOf,
  type AssistantMessageLike,
  type UsageLike,
} from '../live-view-entries.js';
import { CONTEXT_TOKEN_CACHE_MAX, DISPATCH_TOOL_NAME } from './constants.js';
import type { LiveViewDeps } from './types.js';

function normalizeLiveExtras(
  conversationId: string,
  deps: Pick<LiveViewDeps, 'pendingFollowUpsOf' | 'backgroundJobsOf'>,
  extras?: {
    hasTodos?: boolean;
    todosDoc?: TodosDoc;
    todos?: TodoItemView[];
    followUps?: FollowUpView[];
    backgroundJobs?: BackgroundJobView[];
  },
): Pick<LiveStateView, 'todos' | 'followUps' | 'backgroundJobs'> {
  const todosSource = extras?.hasTodos
    ? normalizeTodoItems(extras.todosDoc?.items)
    : extras?.todos;
  const todos: TodoItemView[] | undefined = todosSource && todosSource.length > 0 ? todosSource : undefined;
  const followUpsSource = extras && 'followUps' in extras
    ? extras.followUps
    : deps.pendingFollowUpsOf?.(conversationId);
  const followUps: FollowUpView[] | undefined =
    followUpsSource && followUpsSource.length > 0 ? followUpsSource : undefined;
  const backgroundJobsSource = extras && 'backgroundJobs' in extras
    ? extras.backgroundJobs
    : deps.backgroundJobsOf?.(conversationId);
  const backgroundJobs: BackgroundJobView[] | undefined =
    backgroundJobsSource && backgroundJobsSource.length > 0 ? backgroundJobsSource : undefined;
  return {
    ...(todos ? { todos } : {}),
    ...(followUps ? { followUps } : {}),
    ...(backgroundJobs ? { backgroundJobs } : {}),
  };
}

export function createProjection(
  deps: LiveViewDeps,
  tombstones: ReturnType<typeof createAttachmentTombstoneCache>,
  toolCallArgs: ReturnType<typeof createToolCallArgsCache>,
) {
  return {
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
          const clientSubmissionId = (item.entry?.data as { clientSubmissionId?: unknown } | undefined)?.clientSubmissionId;
          const queued: QueuedSubmission = {
            id: String(item.id),
            ...(typeof clientSubmissionId === 'string' && clientSubmissionId ? { clientSubmissionId } : {}),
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
        ...normalizeLiveExtras(threadKey, deps, { hasTodos: true, todosDoc }),
      };
    },

    enrichLiveState(
      conversationId: string,
      live: LiveStateView,
      extras?: {
        hasTodos?: boolean;
        todosDoc?: TodosDoc;
        followUps?: FollowUpView[];
        backgroundJobs?: BackgroundJobView[];
      },
    ): LiveStateView {
      const { todos: existingTodos, followUps: _f, backgroundJobs: _b, ...rest } = live;
      return {
        ...rest,
        ...normalizeLiveExtras(conversationId, deps, {
          ...extras,
          ...(extras?.hasTodos ? {} : { todos: existingTodos }),
        }),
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
        entryTelemetryOf: deps.entryTelemetryOf,
        decodeTiming: deps.decodeTiming,
        dispatchToolName: DISPATCH_TOOL_NAME,
        rememberToolCalls: (conversationId, calls) => toolCallArgs.remember(conversationId, calls),
        resolveToolArgs: (conversationId, callId) => toolCallArgs.get(conversationId, callId),
        ...(deps.getEntryKindSpec ? { getEntryKindSpec: deps.getEntryKindSpec } : {}),
      });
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
}

export type Projection = ReturnType<typeof createProjection>;
