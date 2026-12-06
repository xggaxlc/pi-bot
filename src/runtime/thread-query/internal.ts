import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Conversation, Cursor, EntryId, EntryRecord, Harness } from '@earendil-works/pi-durable';
import type { DatabaseSync } from 'node:sqlite';
import { createLogger } from '../../log.js';
import type { DmTopicRow } from '../dm-topics-index.js';
import type { createLiveView, ThreadEntry } from '../live-view.js';
import type { Topic } from './types.js';

// Tag stays `platform`: the bodies moved verbatim, so every log line must read the same as before.
export const log = createLogger('platform');
export const ctx: Context = BACKGROUND_CONTEXT;

/**
 * 一个会话的 `pi.reset` 水位，见 `ThreadQuery.topicMark`：
 * `[floor, scannedTo]` 是已经连续扫过的区间，`newestReset` 是这段区间里（也就是整个历史里）最新一条
 * `pi.reset` 的 seq（`0` = 没有）。
 */
export type TopicMark = { readonly scannedTo: number; readonly floor: number; readonly newestReset: number };

/**
 * Sibling-module view of ThreadQuery. Methods that moved out of the class body
 * keep the original statements and still run with the query instance as `this`.
 * Not part of the public entry (`thread-query.ts` does not re-export this).
 */
export interface ThreadQueryInternal {
  readonly harness: () => Harness;
  readonly live: ReturnType<typeof createLiveView>;
  readonly db?: DatabaseSync;
  readonly specCache: Map<string, { entry: ThreadEntry; checkedSeq: number }>;
  readonly topicMarks: Map<string, TopicMark>;
  readonly topicSyncInflight: Map<string, Promise<boolean>>;
  readonly memTopicState: Map<string, { scannedSeq: number; rows: DmTopicRow[] }>;

  entriesPage(
    conversation: Conversation,
    query: Parameters<Conversation['entries']>[0],
    limit: number,
    cursor: Cursor | undefined,
  ): Promise<Awaited<ReturnType<Conversation['entries']>> | undefined>;

  cursorBeyond(
    conversation: Conversation,
    order: 'ascending' | 'descending',
    boundary: EntryId,
  ): Promise<Cursor | null>;

  warmPrecedingToolCallsIfNeeded(
    conversation: Conversation,
    chronological: readonly EntryRecord[],
  ): Promise<void>;

  countDisplayable(records: readonly EntryRecord[]): number;

  resetsSince(mark: TopicMark, minSeq: number): 'yes' | 'no' | 'unknown';

  topicMark(conversation: Conversation, conversationId: string): Promise<TopicMark | null>;

  evictSpecCacheForConversation(conversationId: string): void;

  rememberSpec(cacheKey: string, entry: ThreadEntry, checkedSeq: number): void;

  transcriptWindow(
    conversationId: string,
    limit?: number,
    options?: { sliceBySeq?: boolean; unit?: 'entry' | 'visible' },
  ): Promise<{ entries: ThreadEntry[]; truncated: boolean; resumeCursor?: Cursor | null; cut?: boolean }>;

  syncDmTopics(conversationId: string): Promise<boolean>;

  runSyncDmTopics(conversationId: string): Promise<boolean>;

  scanTopics(
    conversation: Conversation,
    conversationId: string,
    maxRecords: number,
  ): Promise<{ topics: Topic[]; truncated: boolean } | undefined>;
}
