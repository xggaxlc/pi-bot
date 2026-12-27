import type { Conversation, Cursor, EntryId, EntryRecord, Harness } from '@earendil-works/pi-durable';
import type { DatabaseSync } from 'node:sqlite';
import type { DmTopicRow } from '../dm-topics-index.js';
import type { createLiveView, ThreadEntry } from '../live-view.js';
import { TRANSCRIPT_LIMIT } from './constants.js';
import type { ThreadQueryState, TopicMark } from './internal.js';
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
 * only exists after `start()` (same shape as `WorkService`). The moved-out functions receive the deps and
 * maps below through a {@link ThreadQueryState} object instead of running with the instance as `this`.
 */
export class ThreadQuery {
  private readonly state: ThreadQueryState;

  constructor(deps: { harness: () => Harness; live: ReturnType<typeof createLiveView>; db?: DatabaseSync }) {
    this.state = {
      harness: deps.harness,
      live: deps.live,
      db: deps.db,
      specCache: this.specCache,
      topicMarks: this.topicMarks,
      topicSyncInflight: this.topicSyncInflight,
      memTopicState: this.memTopicState,
    };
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
    return entriesPageImpl(this.state, conversation, query, limit, cursor);
  }

  async transcript(conversationId: string, limit = TRANSCRIPT_LIMIT): Promise<ThreadEntry[]> {
    return transcriptImpl(this.state, conversationId, limit);
  }

  async transcriptWindow(
    conversationId: string,
    limit = TRANSCRIPT_LIMIT,
    options?: { sliceBySeq?: boolean; unit?: 'entry' | 'visible' },
  ): Promise<{ entries: ThreadEntry[]; truncated: boolean; resumeCursor?: Cursor | null; cut?: boolean }> {
    return transcriptWindowImpl(this.state, conversationId, limit, options);
  }

  async transcriptPage(
    conversationId: string,
    options: { limit: number; cursor?: Cursor; unit?: 'entry' | 'visible' },
  ): Promise<{ ok: true; page: TranscriptPage } | { ok: false; reason: 'conversation' }> {
    return transcriptPageImpl(this.state, conversationId, options);
  }

  async topicStartSeq(conversationId: string): Promise<number | null> {
    return topicStartSeqImpl(this.state, conversationId);
  }

  async specEntry(
    conversationId: string,
    boardTaskId?: string,
    requestedConversationId?: string,
  ): Promise<ThreadEntry | null> {
    return specEntryImpl(
      this.state,
      conversationId,
      boardTaskId,
      requestedConversationId,
    );
  }

  private resetsSince(mark: TopicMark, minSeq: number): 'yes' | 'no' | 'unknown' {
    return resetsSinceImpl(this.state, mark, minSeq);
  }

  private async topicMark(conversation: Conversation, conversationId: string): Promise<TopicMark | null> {
    return topicMarkImpl(this.state, conversation, conversationId);
  }

  private evictSpecCacheForConversation(conversationId: string): void {
    return evictSpecCacheForConversationImpl(this.state, conversationId);
  }

  private rememberSpec(cacheKey: string, entry: ThreadEntry, checkedSeq: number): void {
    return rememberSpecImpl(this.state, cacheKey, entry, checkedSeq);
  }

  async cursorBefore(conversationId: string, entryId: string): Promise<Cursor | null> {
    return cursorBeforeImpl(this.state, conversationId, entryId);
  }

  private countDisplayable(records: readonly EntryRecord[]): number {
    return countDisplayableImpl(this.state, records);
  }

  async historyPage(
    conversationId: string,
    options: { limit: number; cursor?: Cursor; around?: string; range?: { fromSeq: number; toSeq: number } },
  ): Promise<{ ok: true; page: HistoryPage } | { ok: false; reason: 'conversation' | 'entry' }> {
    return historyPageImpl(this.state, conversationId, options);
  }

  private async cursorBeyond(
    conversation: Conversation,
    order: 'ascending' | 'descending',
    boundary: EntryId,
  ): Promise<Cursor | null> {
    return cursorBeyondImpl(this.state, conversation, order, boundary);
  }

  private async warmPrecedingToolCallsIfNeeded(
    conversation: Conversation,
    chronological: readonly EntryRecord[],
  ): Promise<void> {
    return warmPrecedingToolCallsIfNeededImpl(this.state, conversation, chronological);
  }

  async topics(conversationId: string, maxRecords?: number): Promise<TopicsResult> {
    return topicsImpl(this.state, conversationId, maxRecords);
  }

  async topicsPage(
    conversationId: string,
    options: { limit?: number; cursor?: string; maxRecords?: number; q?: string } = {},
  ): Promise<TopicsPageResult> {
    return topicsPageImpl(this.state, conversationId, options);
  }

  async syncDmTopics(conversationId: string): Promise<boolean> {
    return syncDmTopicsImpl(this.state, conversationId);
  }

  private async runSyncDmTopics(conversationId: string): Promise<boolean> {
    return runSyncDmTopicsImpl(this.state, conversationId);
  }

  private async scanTopics(
    conversation: Conversation,
    conversationId: string,
    maxRecords: number,
  ): Promise<{ topics: Topic[]; truncated: boolean } | undefined> {
    return scanTopicsImpl(this.state, conversation, conversationId, maxRecords);
  }
}
