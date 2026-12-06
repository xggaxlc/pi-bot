import type { Conversation, Cursor, EntryId, EntryRecord, Harness } from '@earendil-works/pi-durable';
import type { DatabaseSync } from 'node:sqlite';
import type { DmTopicRow } from '../dm-topics-index.js';
import type { createLiveView, ThreadEntry } from '../live-view.js';
import { TRANSCRIPT_LIMIT } from './constants.js';
import type { ThreadQueryInternal, TopicMark } from './internal.js';
import type { HistoryPage, Topic, TopicsPageResult, TopicsResult, TranscriptPage } from './types.js';
import {
  cursorBefore as cursorBeforeImpl,
  cursorBeyond as cursorBeyondImpl,
  entriesPage as entriesPageImpl,
  warmPrecedingToolCallsIfNeeded as warmPrecedingToolCallsIfNeededImpl,
} from './entries.js';
import { historyPage as historyPageImpl } from './history.js';
import {
  runSyncDmTopics as runSyncDmTopicsImpl,
  scanTopics as scanTopicsImpl,
  syncDmTopics as syncDmTopicsImpl,
  topics as topicsImpl,
  topicsPage as topicsPageImpl,
} from './topics.js';
import {
  countDisplayable as countDisplayableImpl,
  evictSpecCacheForConversation as evictSpecCacheForConversationImpl,
  rememberSpec as rememberSpecImpl,
  resetsSince as resetsSinceImpl,
  specEntry as specEntryImpl,
  topicMark as topicMarkImpl,
  topicStartSeq as topicStartSeqImpl,
  transcript as transcriptImpl,
  transcriptPage as transcriptPageImpl,
  transcriptWindow as transcriptWindowImpl,
} from './transcript.js';

/**
 * The read half of the thread model (D127): the current topic window, raw-history paging and the topic list.
 *
 * Built by `Platform` with the same `live` view it uses, and with a lazy `harness` getter because the harness
 * only exists after `start()` (same shape as `WorkService`). No state of its own.
 */
export class ThreadQuery {
  private readonly harness: () => Harness;
  private readonly live: ReturnType<typeof createLiveView>;
  private readonly db?: DatabaseSync;

  constructor(deps: { harness: () => Harness; live: ReturnType<typeof createLiveView>; db?: DatabaseSync }) {
    this.harness = deps.harness;
    this.live = deps.live;
    this.db = deps.db;
  }

  private readonly specCache = new Map<string, { entry: ThreadEntry; checkedSeq: number }>();

  /** {@link topicMark} 的缓存：一个会话的 `pi.reset` 水位，见 `TopicMark`。 */
  private readonly topicMarks = new Map<string, TopicMark>();

  /** 同会话并发话题索引同步去重：同一时刻只允许一条增量扫描写 `dm_topics`。 */
  private readonly topicSyncInflight = new Map<string, Promise<boolean>>();
  /** 未注入 `db` 时的内存兜底话题索引。 */
  private readonly memTopicState = new Map<string, { scannedSeq: number; rows: DmTopicRow[] }>();

  private async entriesPage(
    conversation: Conversation,
    query: Parameters<Conversation['entries']>[0],
    limit: number,
    cursor: Cursor | undefined,
  ): Promise<Awaited<ReturnType<Conversation['entries']>> | undefined> {
    return entriesPageImpl.call(this as unknown as ThreadQueryInternal, conversation, query, limit, cursor);
  }

  async transcript(conversationId: string, limit = TRANSCRIPT_LIMIT): Promise<ThreadEntry[]> {
    return transcriptImpl.call(this as unknown as ThreadQueryInternal, conversationId, limit);
  }

  async transcriptWindow(
    conversationId: string,
    limit = TRANSCRIPT_LIMIT,
    options?: { sliceBySeq?: boolean; unit?: 'entry' | 'visible' },
  ): Promise<{ entries: ThreadEntry[]; truncated: boolean; resumeCursor?: Cursor | null; cut?: boolean }> {
    return transcriptWindowImpl.call(this as unknown as ThreadQueryInternal, conversationId, limit, options);
  }

  async transcriptPage(
    conversationId: string,
    options: { limit: number; cursor?: Cursor; unit?: 'entry' | 'visible' },
  ): Promise<{ ok: true; page: TranscriptPage } | { ok: false; reason: 'conversation' }> {
    return transcriptPageImpl.call(this as unknown as ThreadQueryInternal, conversationId, options);
  }

  async topicStartSeq(conversationId: string): Promise<number | null> {
    return topicStartSeqImpl.call(this as unknown as ThreadQueryInternal, conversationId);
  }

  async specEntry(
    conversationId: string,
    boardTaskId?: string,
    requestedConversationId?: string,
  ): Promise<ThreadEntry | null> {
    return specEntryImpl.call(
      this as unknown as ThreadQueryInternal,
      conversationId,
      boardTaskId,
      requestedConversationId,
    );
  }

  private resetsSince(mark: TopicMark, minSeq: number): 'yes' | 'no' | 'unknown' {
    return resetsSinceImpl.call(this as unknown as ThreadQueryInternal, mark, minSeq);
  }

  private async topicMark(conversation: Conversation, conversationId: string): Promise<TopicMark | null> {
    return topicMarkImpl.call(this as unknown as ThreadQueryInternal, conversation, conversationId);
  }

  private evictSpecCacheForConversation(conversationId: string): void {
    return evictSpecCacheForConversationImpl.call(this as unknown as ThreadQueryInternal, conversationId);
  }

  private rememberSpec(cacheKey: string, entry: ThreadEntry, checkedSeq: number): void {
    return rememberSpecImpl.call(this as unknown as ThreadQueryInternal, cacheKey, entry, checkedSeq);
  }

  async cursorBefore(conversationId: string, entryId: string): Promise<Cursor | null> {
    return cursorBeforeImpl.call(this as unknown as ThreadQueryInternal, conversationId, entryId);
  }

  private countDisplayable(records: readonly EntryRecord[]): number {
    return countDisplayableImpl.call(this as unknown as ThreadQueryInternal, records);
  }

  async historyPage(
    conversationId: string,
    options: { limit: number; cursor?: Cursor; around?: string; range?: { fromSeq: number; toSeq: number } },
  ): Promise<{ ok: true; page: HistoryPage } | { ok: false; reason: 'conversation' | 'entry' }> {
    return historyPageImpl.call(this as unknown as ThreadQueryInternal, conversationId, options);
  }

  private async cursorBeyond(
    conversation: Conversation,
    order: 'ascending' | 'descending',
    boundary: EntryId,
  ): Promise<Cursor | null> {
    return cursorBeyondImpl.call(this as unknown as ThreadQueryInternal, conversation, order, boundary);
  }

  private async warmPrecedingToolCallsIfNeeded(
    conversation: Conversation,
    chronological: readonly EntryRecord[],
  ): Promise<void> {
    return warmPrecedingToolCallsIfNeededImpl.call(this as unknown as ThreadQueryInternal, conversation, chronological);
  }

  async topics(conversationId: string, maxRecords?: number): Promise<TopicsResult> {
    return topicsImpl.call(this as unknown as ThreadQueryInternal, conversationId, maxRecords);
  }

  async topicsPage(
    conversationId: string,
    options: { limit?: number; cursor?: string; maxRecords?: number; q?: string } = {},
  ): Promise<TopicsPageResult> {
    return topicsPageImpl.call(this as unknown as ThreadQueryInternal, conversationId, options);
  }

  async syncDmTopics(conversationId: string): Promise<boolean> {
    return syncDmTopicsImpl.call(this as unknown as ThreadQueryInternal, conversationId);
  }

  private async runSyncDmTopics(conversationId: string): Promise<boolean> {
    return runSyncDmTopicsImpl.call(this as unknown as ThreadQueryInternal, conversationId);
  }

  private async scanTopics(
    conversation: Conversation,
    conversationId: string,
    maxRecords: number,
  ): Promise<{ topics: Topic[]; truncated: boolean } | undefined> {
    return scanTopicsImpl.call(this as unknown as ThreadQueryInternal, conversation, conversationId, maxRecords);
  }
}
