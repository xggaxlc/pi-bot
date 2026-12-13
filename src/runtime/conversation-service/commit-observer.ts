import type { LiveState } from '@earendil-works/pi-durable';
import { THINKING_LEVELS } from '../../domain/types.js';
import type { ModelRef, ThinkingLevel } from '../../domain/types.js';
import type { TodosDoc } from '../../domain/docs.js';
import { isUnknownConversation } from '../delete-cascade.js';
import { conversationIdOf, conversationKey, entryIdOf } from '../../domain/conversation-id.js';
import { countsAsUnread, lastEntryUsage, parkedOnSleepingTool, promptTokensOf } from '../live-view.js';
import { noteCompactionPlaced } from '../deferred-tool-clear.js';
import { log, ctx } from './shared.js';
import type { ConversationServiceInternal } from './internal.js';

/** One boot-seed page: the first seed reads the newest page, later seeds page up from the watermark. */
const SEED_PAGE_SIZE = 200;

/**
 * P-b: Global persistent commit observer attached once at boot (detached on stop).
 * Drives recall indexing, unread activity notifications, `bot_status` (`pi.live.run`),
 * and subscribed `app.todos` / cold-start entry delivery without pinning per-thread `watch()` handles.
 */
export function startCommitObserver(this: ConversationServiceInternal): void {
  if (this.commitObserverDetach) return;
  try {
    const handle = this.deps.harness().observeCommits({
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
                this.deps.live.rememberBot(conversationKey(change.conversationId), botId);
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
                const sub = this.deps.subscriptions.get(cid);
                if (sub?.onTodosChanged) {
                  const todosDoc = change.kind === 'change' ? (change.value as unknown as TodosDoc) : undefined;
                  sub.onTodosChanged(todosDoc);
                }
              } else if (change.record?.kind === 'pi.live') {
                const liveVal = change.kind === 'change' ? (change.value as LiveState | undefined) : undefined;
                const run = liveVal?.run;
                const botId = this.deps.live.peekBotId(cid);
                const prev = this.observedRunning.get(cid);
                if (run) {
                  const waitingOnTool = parkedOnSleepingTool(liveVal);
                  const next = run.afterRun || waitingOnTool ? 'waiting' : 'running';
                  if (botId && prev !== next) {
                    this.observedRunning.set(cid, next);
                    this.deps.onLiveRunningChange?.(cid, botId, true, next === 'waiting');
                  }
                } else if (prev) {
                  this.observedRunning.delete(cid);
                  this.deps.onLiveRunningChange?.(cid, botId, false);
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
                  this.deps.onConversationAgentConfig?.(cid, { model, thinkingLevel });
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
              }
              this.indexEntry(cid, record);
              const tokens = promptTokensOf(lastEntryUsage([record]));
              if (tokens > 0) {
                this.deps.onConversationContextTokens?.(cid, tokens);
              }
              const entry = this.deps.live.toThreadEntry(record);
              if (entry && countsAsUnread(entry)) {
                this.deps.onUnreadAppended(cid);
              }
              const sub = this.deps.subscriptions.get(cid);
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
        this.commitObserverDetach = undefined;
        this.observedRunning.clear();
      },
    });
    this.commitObserverDetach = handle.detach;
  } catch (error) {
    log.warn('failed to observe commits', error);
  }
}

export function stopCommitObserver(this: ConversationServiceInternal): void {
  this.commitObserverDetach?.();
  this.commitObserverDetach = undefined;
  this.observedRunning.clear();
}

/**
 * One-shot recall index seeding for a single conversation (used at boot by `reindexThreads()`).
 * Reads only entries newer than the persisted `recallSeedHead` watermark (or the newest page on first seed)
 * without opening a persistent `conversation.watch()` handle.
 */
export async function seedThreadIndex(
  this: ConversationServiceInternal,
  conversationId: string,
  memoryDb: {
    indexedEntries(conversationId: string): ReadonlySet<string>;
    recallSeedHead(conversationId: string): number | undefined;
    setRecallSeedHead(conversationId: string, entryId: number): void;
  },
): Promise<'scanned' | 'skipped'> {
  try {
    const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return 'skipped';
    const seedHead = memoryDb.recallSeedHead(conversationId);
    // First seed: the newest page is what recall should start with, older history is out of scope on purpose.
    // After that: page **ascending** from the watermark. A descending page only ever sees the newest entries
    // above the head, so a backlog larger than one page would advance the head over entries that were never
    // even looked at — the P3 hole (`queued === 0` on the newest page used to skip everything older in between).
    const page =
      seedHead !== undefined
        ? await conversation.entries(
            { order: 'ascending', minEntryId: entryIdOf(String(seedHead + 1)) },
            SEED_PAGE_SIZE,
            undefined,
            ctx,
          )
        : await conversation.entries({ order: 'descending' }, SEED_PAGE_SIZE, undefined, ctx);
    if (page.items.length === 0) {
      if (seedHead === undefined) memoryDb.setRecallSeedHead(conversationId, 0);
      return seedHead !== undefined ? 'skipped' : 'scanned';
    }
    const alreadyIndexed = memoryDb.indexedEntries(conversationId);
    let queued = 0;
    let newestId = Number.NEGATIVE_INFINITY;
    for (const record of page.items) {
      const id = Number(record.id);
      if (Number.isSafeInteger(id) && id > newestId) newestId = id;
      if (alreadyIndexed.has(String(record.id))) continue;
      if (this.indexEntry(conversationId, record) === 'queued') queued += 1;
    }
    // Advance the watermark only when every indexable entry up to the newest one in this page is already
    // persisted in `chunks`, so a crash before `memoryIndexQueue` flushes never causes missing recall chunks on
    // the next boot. `'skipped'` entries (blank / card) can never produce a chunk, so they must not hold it back
    // — that is exactly why `indexEntry` reports them as `'skipped'` instead of a bare `false` (P2-2).
    if (queued === 0 && Number.isSafeInteger(newestId) && newestId >= 0) {
      memoryDb.setRecallSeedHead(conversationId, newestId);
    }
    return 'scanned';
  } catch (error) {
    if (!isUnknownConversation(error)) {
      log.warn(`seeding recall index failed for ${conversationId}`, error);
    }
    return 'skipped';
  }
}
