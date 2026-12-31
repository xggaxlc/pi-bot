import type { Cursor, LiveState } from '@earendil-works/pi-durable';
import { THINKING_LEVELS } from '../../domain/types.js';
import type { ModelRef, ThinkingLevel } from '../../domain/types.js';
import type { TodosDoc } from '../../domain/docs.js';
import { isUnknownConversation } from '../delete-cascade.js';
import { conversationIdOf, conversationKey, entryIdOf } from '../../domain/conversation-id.js';
import { countsAsUnread, INDEX_QUEUE_BACKPRESSURE, lastEntryUsage, parkedOnSleepingTool, promptTokensOf } from '../live-view.js';
import { noteCompactionPlaced } from '../deferred-tool-clear.js';
import { log, ctx } from './shared.js';
import type { ConversationServiceState } from './internal.js';
import { indexEntry } from './live.js';
import { clearLiveExtras, recordTodosCommit } from './live-extras.js';

/** One boot-seed page: seeding always pages **ascending** from the oldest un-scanned entry, full history in scope. */
const SEED_PAGE_SIZE = 200;
/**
 * How many un-flushed chunks one `seedThreadIndex` call may queue before returning `'more'`: the caller must drain
 * `memoryIndexQueue` (same threshold `reindexThreads` keeps the queue under) and call again from the watermark.
 */
const SEED_QUEUE_BUDGET = INDEX_QUEUE_BACKPRESSURE;
/** A call also hands back control after this many pages or ms, so a catch-up pass never starves the event loop. */
const SEED_MAX_PAGES_PER_CALL = 20;
const SEED_CALL_BUDGET_MS = 15;

/**
 * P-b: Global persistent commit observer attached once at boot (detached on stop).
 * Drives recall indexing, unread activity notifications, `bot_status` (`pi.live.run`),
 * and subscribed `app.todos` / cold-start entry delivery without pinning per-thread `watch()` handles.
 */
export function startCommitObserver(state: ConversationServiceState): void {
  if (state.commitObserverDetach) return;
  try {
    const handle = state.deps.harness().observeCommits({
      advance: (publication) => {
        // Pass 1: learn `app.thread.botId` before handling `pi.live` or `entry` in the same commit
        // (`CommitPublication.changes` has unspecified order). Every handler is guarded because an
        // uncaught throw inside `observeCommits.advance` detaches the global observer permanently.
        for (const change of publication.changes) {
          try {
            if (
              change.type === 'document' &&
              change.kind === 'change' &&
              change.record?.kind === 'app.thread' &&
              change.conversationId !== undefined
            ) {
              const botId = (change.value as { botId?: unknown }).botId;
              if (typeof botId === 'string' && botId) {
                state.deps.live.rememberBot(conversationKey(change.conversationId), botId);
              }
            }
          } catch (error) {
            log.warn('commit observer thread pass failed', error);
          }
        }

        // Pass 2: process `app.todos`, `pi.live`, and appended entries across all conversations.
        for (const change of publication.changes) {
          try {
            if (change.type === 'document' && change.conversationId !== undefined) {
              const cid = conversationKey(change.conversationId);
              if (change.record?.kind === 'app.todos') {
                const todosDoc = change.kind === 'change' ? (change.value as unknown as TodosDoc) : undefined;
                recordTodosCommit(state, cid, todosDoc);
                const sub = state.deps.subscriptions.get(cid);
                if (sub?.onTodosChanged) {
                  sub.onTodosChanged(todosDoc);
                }
              } else if (change.record?.kind === 'pi.live') {
                const liveVal = change.kind === 'change' ? (change.value as LiveState | undefined) : undefined;
                const run = liveVal?.run;
                const botId = state.deps.live.peekBotId(cid);
                const prev = state.observedRunning.get(cid);
                if (run) {
                  const waitingOnTool = parkedOnSleepingTool(liveVal);
                  const next = run.afterRun || waitingOnTool ? 'waiting' : 'running';
                  if (botId && prev !== next) {
                    state.observedRunning.set(cid, next);
                    state.deps.onLiveRunningChange?.(cid, botId, true, next === 'waiting');
                  }
                } else if (prev) {
                  state.observedRunning.delete(cid);
                  state.deps.onLiveRunningChange?.(cid, botId, false);
                }
              } else if (change.record?.kind === 'pi.agent' && change.kind === 'change') {
                const agentVal = change.value as { model?: unknown; thinkingLevel?: unknown } | undefined;
                const rawModel = agentVal?.model as { provider?: unknown; modelId?: unknown } | undefined;
                const model: ModelRef | undefined =
                  rawModel &&
                  typeof rawModel === 'object' &&
                  typeof rawModel.provider === 'string' &&
                  rawModel.provider &&
                  typeof rawModel.modelId === 'string' &&
                  rawModel.modelId
                    ? { provider: rawModel.provider, modelId: rawModel.modelId }
                    : undefined;
                const rawThinking = agentVal?.thinkingLevel;
                const thinkingLevel: ThinkingLevel | undefined =
                  typeof rawThinking === 'string' && (THINKING_LEVELS as readonly string[]).includes(rawThinking)
                    ? (rawThinking as ThinkingLevel)
                    : undefined;
                if (model || thinkingLevel) {
                  state.deps.onConversationAgentConfig?.(cid, { model, thinkingLevel });
                }
              }
              continue;
            }
            if (change.type === 'entry') {
              const record = change.value;
              const cid = conversationKey(record.conversationId);
              // 压缩摘要落地：把压缩开始前记的快照转成「待清」（只写内存表、不碰文档），
              // 真清在下一次请求发出前的 beforeRequest（tool-search 扩展）。摘要没落地
              // （拒绝/失败/无可压缩）时条目根本不存在，这里就不会触发。
              if (record.kind === 'pi.compaction' && typeof record.head === 'number') {
                noteCompactionPlaced(cid, record.head);
                state.deps.onConversationCompacted?.(cid);
              }
              indexEntry(state, cid, record);
              const tokens = promptTokensOf(lastEntryUsage([record]));
              if (tokens > 0) {
                state.deps.onConversationContextTokens?.(cid, tokens);
              }
              const entry = state.deps.live.toThreadEntry(record);
              if (entry && countsAsUnread(entry)) {
                state.deps.onUnreadAppended(cid);
              }
              const sub = state.deps.subscriptions.get(cid);
              if (sub?.onCommitEntry) {
                sub.onCommitEntry(record);
              }
            }
          } catch (error) {
            log.warn('commit observer change failed', error);
          }
        }
      },
      end: () => {
        state.commitObserverDetach = undefined;
        state.observedRunning.clear();
        clearLiveExtras(state);
      },
    });
    state.commitObserverDetach = handle.detach;
  } catch (error) {
    log.warn('failed to observe commits', error);
  }
}

export function stopCommitObserver(state: ConversationServiceState): void {
  state.commitObserverDetach?.();
  state.commitObserverDetach = undefined;
  state.observedRunning.clear();
  clearLiveExtras(state);
}

/**
 * Recall index seeding for a single conversation (used at boot by `reindexThreads()`): pages **ascending** from the
 * persisted `recallSeedHead` watermark, or from the oldest entry when there is none yet — the whole history is in
 * scope, never just the newest page. Never opens a persistent `conversation.watch()` handle.
 *
 * Returns `'skipped'` when there is nothing new, `'scanned'` when the conversation is caught up, and `'more'` when
 * a long backlog was only partially covered (new chunks queued or the per-call page budget reached): the caller
 * must wait for `memoryIndexQueue` to empty, yield, and call again — the next call resumes from the watermark.
 */
export async function seedThreadIndex(
  state: ConversationServiceState,
  conversationId: string,
  memoryDb: {
    indexedEntries(conversationId: string): ReadonlySet<string>;
    recallSeedHead(conversationId: string): number | undefined;
    setRecallSeedHead(conversationId: string, entryId: number): void;
  },
): Promise<'scanned' | 'skipped' | 'more'> {
  try {
    const conversation = await state.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return 'skipped';
    const seedHead = memoryDb.recallSeedHead(conversationId);
    // Both first seed and incremental catch-up walk **ascending** from the oldest un-scanned entry. A descending
    // page only ever sees the newest entries, so a backlog larger than one page would advance the head over
    // entries never looked at — the P3 hole — and the old "newest page only" first seed left everything older
    // out of the index for good (`reindexThreads` resets watermarks for conversations that lost history).
    const minEntryId = entryIdOf(String((seedHead ?? 0) + 1));
    const startedAt = performance.now();
    let cursor: Cursor | undefined;
    let scannedAny = false;
    let pages = 0;
    // Newest entry id up to which every entry is already in `chunks` or unindexable ('skipped'): only this far may
    // the watermark move. A single `'queued'` entry blocks it until `memoryIndexQueue` flushes, so a crash before
    // the flush never skips chunks on the next boot (P2-2).
    let safeHead: number | undefined;
    let blocked = false;
    let queued = 0;
    let alreadyIndexed: ReadonlySet<string> | undefined;
    for (;;) {
      const page = await conversation.entries({ order: 'ascending', minEntryId }, SEED_PAGE_SIZE, cursor, ctx);
      if (page.items.length === 0) {
        if (!scannedAny) {
          if (seedHead === undefined) memoryDb.setRecallSeedHead(conversationId, 0);
          return seedHead === undefined ? 'scanned' : 'skipped';
        }
        break;
      }
      scannedAny = true;
      pages += 1;
      alreadyIndexed ??= memoryDb.indexedEntries(conversationId);
      for (const record of page.items) {
        const id = Number(record.id);
        const validId = Number.isSafeInteger(id) && id >= 0;
        if (validId && alreadyIndexed.has(String(record.id))) {
          if (!blocked) safeHead = id;
          continue;
        }
        if (indexEntry(state, conversationId, record) === 'queued') {
          queued += 1;
          blocked = true;
          continue;
        }
        // `'skipped'` entries (blank / card) can never produce a chunk, so they must not hold the watermark back.
        if (!blocked && validId) safeHead = id;
      }
      if (!blocked && safeHead !== undefined) memoryDb.setRecallSeedHead(conversationId, safeHead);
      if (!page.next) {
        // Caught up to the newest entry. If this call queued chunks, the watermark could not move past them yet:
        // ask for one more round after the queue drains so the watermark catches up to the newest entry too.
        return blocked ? 'more' : 'scanned';
      }
      const overBudget =
        state.deps.live.indexQueueStats().pending >= SEED_QUEUE_BUDGET && queued > 0;
      if (overBudget || pages >= SEED_MAX_PAGES_PER_CALL || performance.now() - startedAt >= SEED_CALL_BUDGET_MS) {
        return 'more';
      }
      cursor = page.next;
    }
    return scannedAny ? 'scanned' : 'skipped';
  } catch (error) {
    if (!isUnknownConversation(error)) {
      log.warn(`seeding recall index failed for ${conversationId}`, error);
    }
    return 'skipped';
  }
}

/**
 * Oldest entry id of a conversation (one-entry ascending page). Used by the one-time recall backfill check to tell
 * whether a conversation's chunks start at its first entry or only cover a recent suffix. An unknown conversation
 * is `undefined`; any other failure propagates so the caller can retry the pass on the next boot.
 */
export async function oldestEntryId(
  state: ConversationServiceState,
  conversationId: string,
): Promise<number | undefined> {
  try {
    const conversation = await state.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return undefined;
    const page = await conversation.entries({ order: 'ascending' }, 1, undefined, ctx);
    const id = Number(page.items[0]?.id);
    return Number.isSafeInteger(id) && id >= 0 ? id : undefined;
  } catch (error) {
    if (isUnknownConversation(error)) return undefined;
    throw error;
  }
}
