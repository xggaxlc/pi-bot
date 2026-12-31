import type { ConversationView, Cursor, EntryRecord, LiveState } from '@earendil-works/pi-durable';
import { executionConversationId } from '../../domain/types.js';
import { pendingQueueEditView, readQueueEditDraft } from '../queue-edit-draft.js';
import { visibleAttachments } from '../../media/uploads-gc.js';
import type { ThreadDoc, TodosDoc } from '../../domain/docs.js';
import { isUnknownConversation } from '../delete-cascade.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { countsAsUnread, parkedOnSleepingTool } from '../live-view.js';
import type { LiveStateView, ThreadEntry, ThreadListener } from '../live-view.js';
import { TRANSCRIPT_LIMIT } from '../thread-query.js';
import type { HistoryPage, TopicsPageResult, TopicsResult, TranscriptPage } from '../thread-query.js';
import type { PendingQueueEditView } from '../../contracts/thread.js';
import { log, ctx } from './shared.js';
import type { ConversationServiceState } from './internal.js';
import { startCommitObserver } from './commit-observer.js';
import { liveFrom, indexEntry } from './live.js';
import {
  enrichAcpLive,
  getCachedTodos,
  loadTodos,
  releaseLiveExtrasIfIdle,
} from './live-extras.js';
import type { ThreadSubscription } from './types.js';

// ------------------------------------------------------------- transcript
/**
 * The active context only. A reset or a compaction moves the head, so earlier entries stay in
 * storage and in the recall index, but they are not this topic anymore.
 */
export async function transcript(state: ConversationServiceState, conversationId: string, limit = TRANSCRIPT_LIMIT): Promise<ThreadEntry[]> {
  return state.deps.threadQuery.transcript(conversationId, limit);
}

/**
 * The **current topic's** messages, for the chat window.
 *
 * Reads the raw history (`entries()`), not `context()`: `context()` is the segment the *model* sees, so a
 * compaction would make everything before it disappear from the screen. Compaction is not a topic boundary
 * — the user still wants to read what they and the bot said (D39); only `pi.reset` starts a new topic, so
 * the window begins at the last reset entry and includes it (it renders as the divider).
 *
 * `truncated` says the topic is longer than `limit`: the newest `limit` entries are returned and the caller
 * must tell the user that the older ones are not shown (never truncate silently). This limit does not
 * contradict D25's "no scrolling across topics": topics are still separate, only long ones are windowed.
 */
export async function transcriptWindow(
  state: ConversationServiceState,
  conversationId: string,
  limit = TRANSCRIPT_LIMIT,
  options?: { sliceBySeq?: boolean; unit?: 'entry' | 'visible' },
): Promise<{ entries: ThreadEntry[]; truncated: boolean; resumeCursor?: Cursor | null; cut?: boolean }> {
  return state.deps.threadQuery.transcriptWindow(conversationId, limit, options);
}

/**
 * The current topic of the conversation a work order or a private subagent actually ran in (D131).
 *
 * A dedicated session has no reset, so the topic is the whole session. A historical row whose
 * `taskConversationId` was backfilled from the dm shows that dm's current topic. Subagent ids are
 * resolved the same way when they are not board rows.
 */
export async function transcriptForTask(state: ConversationServiceState, conversationId: string, boardTaskId: string, limit = 200): Promise<ThreadEntry[]> {
  return transcript(state, taskConversationId(state, conversationId, boardTaskId), limit);
}

/**
 * The conversation a work order or a private subagent actually ran in (D131).
 *
 * Same resolution as {@link transcriptForTask}, split out because the console reads one execution through three
 * different views (first page, older pages, the Spec entry) and all three have to look at the **same**
 * conversation: the work session, else the subagent's own session, else the executor's dm.
 */
export function taskConversationId(state: ConversationServiceState, conversationId: string, boardTaskId: string): string {
  const board = state.deps.db.getTask(boardTaskId);
  if (board) return executionConversationId(board) || conversationId;
  const run = state.deps.db.getSubagent(boardTaskId);
  return run?.subagentConversationId || conversationId;
}

/** One page of a task's execution trace, toward older steps (the console's "load earlier"). */
export async function transcriptPage(
  state: ConversationServiceState,
  conversationId: string,
  options: { limit: number; cursor?: Cursor; unit?: 'entry' | 'visible' },
): Promise<{ ok: true; page: TranscriptPage } | { ok: false; reason: 'conversation' }> {
  return state.deps.threadQuery.transcriptPage(conversationId, options);
}

/**
 * 当前话题的**稳定标识**（话题起点那条 `pi.reset` 的 seq，`0` = 会话没重置过，`null` = 未知）。
 *
 * 执行控制台的两个读口（首屏 / 更早一页）都带上它：`entries` 窗口只有 200 条，重置分隔线滑出窗口之后，
 * 客户端拿不到任何「换了话题」的证据（#485）。见 `ThreadQuery.topicStartSeq`。
 */
export async function topicStartSeq(state: ConversationServiceState, conversationId: string): Promise<number | null> {
  return await state.deps.threadQuery.topicStartSeq(conversationId);
}

/** The first instruction an execution received, read independently of any window (the Spec card). */
/**
 * The first instruction an execution received, read independently of any window (the Spec card).
 *
 * `requestedConversationId` is what the caller asked for (the dm the card lives in); `specEntry` compares it with
 * the conversation actually resolved to decide whether a missing own instruction may fall back to the topic's
 * oldest one (see `ThreadQuery.specEntry`).
 */
export async function specEntry(state: ConversationServiceState, conversationId: string, boardTaskId?: string, requestedConversationId?: string): Promise<ThreadEntry | null> {
  return state.deps.threadQuery.specEntry(conversationId, boardTaskId, requestedConversationId);
}

/** Cursor for the page **older** than `entryId`; `null` when nothing is older. */
export async function cursorBefore(state: ConversationServiceState, conversationId: string, entryId: string): Promise<Cursor | null> {
  return state.deps.threadQuery.cursorBefore(conversationId, entryId);
}

/**
 * One page of the **raw** history, for the topic read-back view (PRD §14.6 M5). `transcript()` reads
 * `context()`, so a reset or a compaction moves the head and hides everything before it; this reads
 * `conversation.entries()`, which walks the whole committed history, so the entries a reset hid are
 * still reachable.
 *
 * It is a display-only view: what it returns has no bearing on what the model sees, and nothing here
 * writes. Changed visibility here never changes the active context.
 *
 * Scanning: no cursor and no `around` reads backwards from the newest entry (first page); a cursor
 * continues in the direction it was issued for (`order` rides in the cursor); `around` scans forward
 * from that entry, so the page starts at it — the reader lands on the first entry of a topic and reads
 * on, instead of being shown the tail of the topic before it.
 */
export async function historyPage(
  state: ConversationServiceState,
  conversationId: string,
  options: { limit: number; cursor?: Cursor; around?: string; range?: { fromSeq: number; toSeq: number } },
): Promise<{ ok: true; page: HistoryPage } | { ok: false; reason: 'conversation' | 'entry' }> {
  return state.deps.threadQuery.historyPage(conversationId, options);
}

/**
 * Split the raw history into topics at `pi.reset` boundaries (PRD §14.6 / §14.5 M5, D25/D27).
 *
 * Raw history, not `context()`: a reset is exactly what ends a topic, so the view that lists topics has
 * to see what the context no longer does. Read-only; nothing here changes what the model sees.
 *
 * Rules (D27):
 * - a reset entry **starts** the segment it opens — it is that segment's first entry, never the tail of
 *   the previous one;
 * - a segment holding nothing but resets is merged into the newer one it directly precedes, so
 *   consecutive resets do not produce empty topics;
 * - the segment before the first reset is returned too (`index` 1);
 * - the scan reads **newest first** and stops at `TOPIC_MAX_RECORDS`: what falls off is the oldest
 *   history, never the tail the user is looking at, so `isCurrent` stays correct when `truncated`.
 */
export async function topics(state: ConversationServiceState, conversationId: string, maxRecords?: number): Promise<TopicsResult> {
  return state.deps.threadQuery.topics(conversationId, maxRecords);
}

/** Newest-first page of {@link topics} — the sidebar's read (see `ThreadQuery.topicsPage`). */
export async function topicsPage(
  state: ConversationServiceState,
  conversationId: string,
  options: { limit?: number; cursor?: string; maxRecords?: number; q?: string } = {},
): Promise<TopicsPageResult> {
  return state.deps.threadQuery.topicsPage(conversationId, options);
}

export async function liveState(state: ConversationServiceState, conversationId: string): Promise<LiveStateView> {
  // 编辑中的排队消息（N1）对 Pi 与 ACP 两种会话都是同一份留底：它是「重新打开会话 → 回填输入框」的唯一来源。
  const [pendingQueueEdit, todosResult] = await Promise.all([
    pendingQueueEditOf(state, conversationId),
    loadTodos(state, conversationId),
  ]);
  const todosDoc = todosResult.ok ? todosResult.doc : getCachedTodos(state, conversationId);
  const acpLive = state.acpDirect.getLiveState(conversationId);
  if (acpLive) {
    const enriched = enrichAcpLive(state, conversationId, acpLive, {
      hasTodos: true,
      todosDoc,
      refreshDbCaches: true,
    });
    return { ...enriched, ...(pendingQueueEdit ? { pendingQueueEdit } : {}) };
  }
  const cid = conversationIdOf(conversationId);
  const conversation = await state.deps.harness().conversation(cid, ctx);
  if (!conversation) {
    return { conversationId, running: false, partial: '', partialThinking: '', tools: [], compactions: [], compactionFailure: null };
  }
  // R-17 段 2（D204）：被「连同对话一起删」清掉的会话，本进程缓存里可能还有记录（见
  // `isUnknownConversation`），`watch` 会抛 `Unknown conversation` —— 那是「没有这条会话」，给空状态；
  // 别的错误照旧抛。
  try {
    const watch = await conversation.watch(ctx);
    const liveView = liveFrom(state, watch.value, todosDoc);
    await watch.stop();
    return { ...liveView, ...(pendingQueueEdit ? { pendingQueueEdit } : {}) };
  } catch (error) {
    if (!isUnknownConversation(error)) throw error;
    return { conversationId, running: false, partial: '', partialThinking: '', tools: [], compactions: [], compactionFailure: null };
  }
}

/**
 * 服务端留底的「正在编辑」状态（N1）：读 `app.queue-edit`，附件按文件是否还在过滤。
 * 读失败按「没有留底」处理——留底是恢复用的额外信息，不能让它把会话打开流程打挂。
 */
export async function pendingQueueEditOf(state: ConversationServiceState, conversationId: string): Promise<PendingQueueEditView | undefined> {
  try {
    const doc = await readQueueEditDraft(state.deps.harness, conversationId);
    return pendingQueueEditView(doc, (attachments) => visibleAttachments(attachments));
  } catch (error) {
    log.warn(`reading the pending queue edit of ${conversationId} failed`, error);
    return undefined;
  }
}

/** Detach from a conversation's view, stopping its watch and clearing subscriptions. */
export function unsubscribe(state: ConversationServiceState, conversationId: string): void {
  const existing = state.deps.subscriptions.get(conversationId);
  if (existing) {
    existing.stop();
  }
}

/** Attach to a conversation's view: entry appends, live state, and the recall index. */
export function subscribe(state: ConversationServiceState, conversationId: string, listener?: ThreadListener): () => void {
  startCommitObserver(state);
  const existing = state.deps.subscriptions.get(conversationId);
  if (existing) {
    if (listener) existing.listeners.add(listener);
    else existing.pinned = true;
    return () => {
      if (listener) existing.listeners.delete(listener);
      if (!existing.pinned && existing.listeners.size === 0) existing.stop();
    };
  }

  const SEEN_MAX = 2000;
  const SEEN_KEEP = 1000;
  const listeners = new Set<ThreadListener>();
  if (listener) listeners.add(listener);
  const seen = new Set<string>();
  let prunedMaxSeq = 0;
  let stopped = false;
  let watchHandle: { stop: () => Promise<unknown> } | undefined;
  let lastRunning: 'running' | 'waiting' | 'idle' | undefined;

  const markSeen = (id: string): void => {
    seen.add(id);
    if (seen.size <= SEEN_MAX) return;
    const numeric: Array<{ id: string; num: number }> = [];
    for (const existingId of seen) {
      const num = Number(existingId);
      if (Number.isSafeInteger(num) && num > 0) numeric.push({ id: existingId, num });
    }
    numeric.sort((a, b) => a.num - b.num);
    const dropCount = Math.max(0, numeric.length - SEEN_KEEP);
    for (let i = 0; i < dropCount; i += 1) {
      seen.delete(numeric[i].id);
      if (numeric[i].num > prunedMaxSeq) prunedMaxSeq = numeric[i].num;
    }
  };

  const isSeen = (id: string): boolean => {
    if (seen.has(id)) return true;
    if (prunedMaxSeq === 0) return false;
    const num = Number(id);
    return Number.isSafeInteger(num) && num > 0 && num <= prunedMaxSeq;
  };

  const reportRunning = (running: boolean, view?: ConversationView, waitingForUser = false) => {
    // #623: 工具挂起等审批也是「等你」，和 commit observer 用同一个判据 —— 否则重开会话时这一帧会把侧栏
    // 从 waiting 顶回 running，而 sleeping 的槽不会再提交，状态就一直卡在 busy。
    const liveDoc = view?.docs['pi.live'] as unknown as LiveState | undefined;
    const waiting = waitingForUser || parkedOnSleepingTool(liveDoc);
    const next = running ? (waiting ? 'waiting' : 'running') : 'idle';
    if (lastRunning === next) return;
    const threadDoc = view?.docs['app.thread'] as ThreadDoc | undefined;
    const docBotId = typeof threadDoc?.botId === 'string' && threadDoc.botId ? threadDoc.botId : undefined;
    if (docBotId) state.deps.live.rememberBot(conversationId, docBotId);
    const ownerBotId = docBotId ?? state.deps.live.peekBotId(conversationId);
    if (running && !ownerBotId) return;
    lastRunning = next;
    const prevObserved = state.observedRunning.get(conversationId) ?? 'idle';
    if (next !== 'idle') state.observedRunning.set(conversationId, next);
    else state.observedRunning.delete(conversationId);
    if (prevObserved === next && state.commitObserverDetach) return;
    state.deps.onLiveRunningChange?.(conversationId, ownerBotId, running, waiting);
  };

  let currentTodos: TodosDoc | undefined;
  let todosChangedByObserver = false;
  let lastWatchValue: ConversationView | undefined;

  const pushLive = () => {
    const acpLive = state.acpDirect.getLiveState(conversationId);
    if (!acpLive && !lastWatchValue) return;
    const live = acpLive
      ? enrichAcpLive(state, conversationId, acpLive)
      : liveFrom(state, lastWatchValue!, currentTodos);
    reportRunning(live.running, lastWatchValue, live.waitingForUser);
    for (const target of listeners) {
      try {
        target.onLive(live);
      } catch (error) {
        log.warn(`thread live listener failed for ${conversationId}`, error);
      }
    }
  };

  const processWatchEntries = (records: readonly EntryRecord[]) => {
    state.deps.live.warmToolCalls(records);
    const appended: ThreadEntry[] = [];
    for (const record of records) {
      const id = String(record.id);
      if (isSeen(id)) continue;
      markSeen(id);
      if (!state.commitObserverDetach) {
        indexEntry(state, conversationId, record);
      }
      const entry = state.deps.live.toThreadEntry(record);
      if (entry) appended.push(entry);
    }
    if (appended.length > 0) {
      for (const target of listeners) {
        try {
          target.onEntries(appended);
        } catch (error) {
          log.warn(`thread entries listener failed for ${conversationId}`, error);
        }
      }
      if (!state.commitObserverDetach && appended.some((entry) => countsAsUnread(entry))) {
        state.deps.onUnreadAppended(conversationId);
      }
    }
  };

  const subscription: ThreadSubscription = {
    listeners,
    seen,
    pinned: !listener,
    onTodosChanged: (todosDoc) => {
      todosChangedByObserver = true;
      currentTodos = todosDoc;
      pushLive();
    },
    onTodosLoaded: () => {
      if (stopped) return;
      pushLive();
    },
    onCommitEntry: (record) => {
      if (stopped || listeners.size === 0) return;
      processWatchEntries([record]);
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      // When the global commit observer is active, closing an SSE-only watch must NOT falsely flip a still-running
      // conversation to idle — `observeCommits` will report `running: false` once `pi.live.run` actually clears.
      if (!state.commitObserverDetach) {
        reportRunning(false);
      }
      void watchHandle?.stop();
      if (state.deps.subscriptions.get(conversationId) === subscription) {
        state.deps.subscriptions.delete(conversationId);
      }
      releaseLiveExtrasIfIdle(state, conversationId);
    },
  };
  state.deps.subscriptions.set(conversationId, subscription);

  // Opening a subscription awaits storage; a rejection here used to be an unhandled rejection (which ends
  // the process on Node >= 15) and left the entry in `subscriptions` with no watch, so every later
  // `subscribe()` for that conversation returned a zombie. Fail loudly, clean up, and let the next call retry.
  void (async () => {
    try {
      const [conversation, initialTodosResult] = await Promise.all([
        state.deps.harness().conversation(conversationIdOf(conversationId), ctx),
        loadTodos(state, conversationId),
      ]);
      if (!conversation) {
        if (state.deps.subscriptions.get(conversationId) === subscription) {
          state.deps.subscriptions.delete(conversationId);
          releaseLiveExtrasIfIdle(state, conversationId);
        }
        return;
      }
      if (!todosChangedByObserver && initialTodosResult.ok) {
        currentTodos = initialTodosResult.doc;
      }
      // Seed the seen set (and recall index only if the global commit observer isn't already maintaining it).
      const page = await conversation.entries({ order: 'descending' }, 200, undefined, ctx);
      for (const record of page.items) {
        markSeen(String(record.id));
        if (!state.commitObserverDetach) {
          indexEntry(state, conversationId, record);
        }
      }
      const watch = await conversation.watch(ctx, { min: 50, max: 200 });
      watchHandle = watch;
      if (stopped) {
        void watch.stop();
        return;
      }
      lastWatchValue = watch.value;
      processWatchEntries(watch.value.entries);
      pushLive();

      watch.start(async (call) => {
        if (call.kind !== 'value') return;
        // A throwing listener or index write must not escape as an unhandled rejection of the watch callback.
        try {
          processWatchEntries(call.value.entries);
          lastWatchValue = call.value;
          pushLive();
        } catch (error) {
          log.warn(`thread subscription callback failed for ${conversationId}`, error);
        }
      });
    } catch (error) {
      log.warn(`thread subscription failed for ${conversationId}`, error);
      if (!state.commitObserverDetach) reportRunning(false);
      // Only drop the entry this attempt created: a later `subscribe()` may already have replaced it.
      if (state.deps.subscriptions.get(conversationId) === subscription) state.deps.subscriptions.delete(conversationId);
      try {
        await watchHandle?.stop();
      } catch (stopError) {
        log.warn('stopping a failed subscription failed', stopError);
      }
      watchHandle = undefined;
    }
  })();

  return () => {
    if (listener) listeners.delete(listener);
    if (!subscription.pinned && listeners.size === 0) subscription.stop();
  };
}

export { liveFrom, indexEntry } from './live.js';
