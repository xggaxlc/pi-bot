import type { Conversation, Cursor } from '@earendil-works/pi-durable';
import { conversationIdOf, entryIdOf } from '../../domain/conversation-id.js';
import {
  applyDmTopicUpdates,
  decodeTopicsCursor,
  encodeTopicsCursor,
  filterAndPageMemoryTopics,
  foldRecordsIntoDmTopics,
  getDmTopicState,
  getTailDmTopic,
  listAllDmTopics,
  queryDmTopicsPage,
  type DmTopicRow,
} from '../dm-topics-index.js';
import { TOPIC_LIST_DEFAULT, TOPIC_LIST_MAX, TOPIC_PAGE } from './constants.js';
import { entriesPage } from './entries.js';
import { ctx, log } from './internal.js';
import type { ThreadQueryState } from './internal.js';
import type { Topic, TopicsPageResult, TopicsResult } from './types.js';

/** Sidebar preview: one line, at most 40 characters (D27). */
const clipPreview = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 40);

/**
 * Split the raw history into topics at `pi.reset` boundaries (PRD §14.6 / §14.5 M5, D25/D27).
 *
 * 默认走 `bot.db` 持久化增量索引（`dm_topics` + `dm_topic_state`）：每次只从上次 `scanned_seq + 1` 增量续扫，
 * 零写入时仅 seek 最新 1 条 entry。显式传了 `maxRecords` 时（如测试扫描上限），保留受限降序扫路径。
 */
export async function topics(state: ThreadQueryState, conversationId: string, maxRecords?: number): Promise<TopicsResult> {
  if (maxRecords !== undefined) {
    const conversation = await state.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return { ok: false, reason: 'conversation' };
    const built = await scanTopics(state, conversation, conversationId, maxRecords);
    if (built === undefined) return { ok: false, reason: 'conversation' };
    return { ok: true, topics: built.topics, truncated: built.truncated };
  }
  const synced = await syncDmTopics(state, conversationId);
  if (!synced) return { ok: false, reason: 'conversation' };
  if (state.db) {
    return { ok: true, topics: listAllDmTopics(state.db, conversationId), truncated: false };
  }
  const rows = state.memTopicState.get(conversationId)?.rows ?? [];
  const maxIndex = rows.length > 0 ? rows[rows.length - 1]!.topicIndex : 0;
  return {
    ok: true,
    truncated: false,
    topics: rows.map((row, offset) => ({
      id: row.firstEntryId,
      index: row.topicIndex,
      startedAt: row.startedAt,
      entryCount: row.entryCount,
      preview: row.preview,
      isCurrent: row.topicIndex === maxIndex,
      nextTopicId: rows[offset + 1]?.firstEntryId ?? null,
    })),
  };
}

/**
 * One page of the topic list, **newest first** ({@link TopicsPage}), optionally filtered by keyword or `#index`.
 */
export async function topicsPage(
  state: ThreadQueryState,
  conversationId: string,
  options: { limit?: number; cursor?: string; maxRecords?: number; q?: string } = {},
): Promise<TopicsPageResult> {
  const limit = Math.min(Math.max(options.limit ?? TOPIC_LIST_DEFAULT, 1), TOPIC_LIST_MAX);
  const before = decodeTopicsCursor(options.cursor);
  if (options.maxRecords !== undefined) {
    const conversation = await state.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return { ok: false, reason: 'conversation' };
    const built = await scanTopics(state, conversation, conversationId, options.maxRecords);
    if (built === undefined) return { ok: false, reason: 'conversation' };
    const needle = options.q?.trim().toLowerCase() ?? '';
    const idxMatch = needle && /^#?(\d+)$/.test(needle) ? Number.parseInt(needle.replace(/^#/, ''), 10) : null;
    const filtered = needle
      ? built.topics.filter(
          (topic) =>
            topic.preview.toLowerCase().includes(needle) ||
            (idxMatch !== null && topic.index === idxMatch),
        )
      : built.topics;
    const newestFirst = [...filtered].reverse();
    const start = before === undefined ? newestFirst : newestFirst.filter((topic) => topic.index < before);
    const page = start.slice(0, limit);
    const tail = start.length > page.length ? page[page.length - 1] : undefined;
    return {
      ok: true,
      page: {
        topics: page,
        nextCursor: tail === undefined ? null : encodeTopicsCursor(tail.index),
        total: filtered.length,
        truncated: built.truncated,
      },
    };
  }

  const synced = await syncDmTopics(state, conversationId);
  if (!synced) return { ok: false, reason: 'conversation' };
  if (state.db) {
    return {
      ok: true,
      page: queryDmTopicsPage(state.db, {
        conversationId,
        limit,
        beforeIndex: before,
        query: options.q,
      }),
    };
  }
  const rows = state.memTopicState.get(conversationId)?.rows ?? [];
  return {
    ok: true,
    page: filterAndPageMemoryTopics(rows, {
      limit,
      beforeIndex: before,
      query: options.q,
    }),
  };
}

/**
 * 增量同步单个会话的 `dm_topics` 索引到最新 entry：
 * - 无新增记录时只 seek 头部 1 条即返回；
 * - 有新增记录时仅正序扫描 `(scannedSeq, 最新]` 并原地折叠更新尾段与新增段。
 */
export async function syncDmTopics(state: ThreadQueryState, conversationId: string): Promise<boolean> {
  const inflight = state.topicSyncInflight.get(conversationId);
  if (inflight) return inflight;
  const job = runSyncDmTopics(state, conversationId).finally(() => {
    if (state.topicSyncInflight.get(conversationId) === job) {
      state.topicSyncInflight.delete(conversationId);
    }
  });
  state.topicSyncInflight.set(conversationId, job);
  return job;
}

export async function runSyncDmTopics(state: ThreadQueryState, conversationId: string): Promise<boolean> {
  const conversation = await state.harness().conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) return false;

  const head = await entriesPage(state, conversation, { order: 'descending' }, 1, undefined);
  if (!head) return false;
  const headSeq = Number(head.items[0]?.id) || 0;

  let scannedSeq = state.db
    ? (getDmTopicState(state.db, conversationId)?.scannedSeq ?? 0)
    : (state.memTopicState.get(conversationId)?.scannedSeq ?? 0);

  if (headSeq === 0) {
    if (scannedSeq > 0) {
      if (state.db) {
        applyDmTopicUpdates(state.db, {
          conversationId,
          scannedSeq: 0,
          rows: [],
          resetAll: true,
          now: Date.now(),
        });
      } else {
        state.memTopicState.set(conversationId, { scannedSeq: 0, rows: [] });
      }
    }
    return true;
  }

  if (headSeq === scannedSeq) return true;

  let resetAll = false;
  let tail: DmTopicRow | undefined;
  if (headSeq < scannedSeq) {
    resetAll = true;
    scannedSeq = 0;
  } else if (scannedSeq > 0) {
    if (state.db) {
      tail = getTailDmTopic(state.db, conversationId);
    } else {
      const memRows = state.memTopicState.get(conversationId)?.rows;
      tail = memRows && memRows.length > 0 ? memRows[memRows.length - 1] : undefined;
    }
  }

  let cursor: Cursor | undefined;
  let currentTail = tail;
  let maxSeq = scannedSeq;
  const touchedByIndex = new Map<number, DmTopicRow>();

  for (;;) {
    const query =
      cursor === undefined && scannedSeq > 0
        ? { order: 'ascending' as const, minEntryId: entryIdOf(String(scannedSeq + 1)) }
        : { order: 'ascending' as const };
    const chunk = await entriesPage(state, conversation, query, TOPIC_PAGE, cursor);
    if (!chunk) return false;
    if (chunk.items.length > 0) {
      const folded = foldRecordsIntoDmTopics(
        currentTail,
        chunk.items,
        (record) => state.live.toThreadEntry(record),
      );
      currentTail = folded.tail;
      if (folded.maxSeq > maxSeq) maxSeq = folded.maxSeq;
      for (const row of folded.touched) {
        touchedByIndex.set(row.topicIndex, row);
      }
    }
    cursor = chunk.next;
    if (!cursor) break;
  }

  const touched = [...touchedByIndex.values()].sort((a, b) => a.topicIndex - b.topicIndex);
  const nextScannedSeq = Math.max(maxSeq, headSeq);
  if (state.db) {
    applyDmTopicUpdates(state.db, {
      conversationId,
      scannedSeq: nextScannedSeq,
      rows: touched,
      resetAll,
      now: Date.now(),
    });
  } else {
    const prevRows = resetAll ? [] : [...(state.memTopicState.get(conversationId)?.rows ?? [])];
    const byIndex = new Map<number, DmTopicRow>(prevRows.map((row) => [row.topicIndex, row]));
    for (const row of touched) byIndex.set(row.topicIndex, row);
    state.memTopicState.set(conversationId, {
      scannedSeq: nextScannedSeq,
      rows: [...byIndex.values()].sort((a, b) => a.topicIndex - b.topicIndex),
    });
  }
  return true;
}

/** The scan itself: walk the raw history newest-first and cut it at `pi.reset` (used when `maxRecords` is pinned). */
export async function scanTopics(
  state: ThreadQueryState,
  conversation: Conversation,
  conversationId: string,
  maxRecords: number,
): Promise<{ topics: Topic[]; truncated: boolean } | undefined> {
  type Draft = {
    /** First entry of the segment: its reset, or the oldest entry of the open-ended first topic. */
    firstId: string;
    /** Oldest entry scanned into this draft so far; only used when no reset closes it. */
    oldestId?: string;
    entryCount: number;
    startedAt: number | null;
    fromUser?: string;
    fromAny?: string;
    /** Anything besides resets: what makes a segment worth returning on its own. */
    hasContent: boolean;
  };
  const drafts: Draft[] = [];
  let current: Draft | undefined;
  let truncated = false;
  let scanned = 0;
  let cursor: Cursor | undefined;

  for (;;) {
    const remaining = maxRecords - scanned;
    if (remaining <= 0) break;
    const chunk = await entriesPage(state, conversation, { order: 'descending' }, Math.min(TOPIC_PAGE, remaining), cursor);
    if (!chunk) return undefined;
    for (const record of chunk.items) {
      scanned += 1;
      const id = String(record.id);
      const entry = state.live.toThreadEntry(record);
      if (!current) current = { firstId: id, entryCount: 0, startedAt: null, hasContent: false };
      if (record.kind === 'pi.reset') {
        // A reset heads the segment it opens, so going backwards it is the last entry of the segment
        // being accumulated: that segment is complete right here.
        current.firstId = id;
        if (entry) current.entryCount += 1;
        drafts.push(current);
        current = undefined;
        continue;
      }
      current.oldestId = id;
      current.hasContent = true;
      if (!entry) continue;
      current.entryCount += 1;
      // Reading backwards, the last value written is the earliest one — which is what a topic reports.
      if (entry.ts > 0) current.startedAt = entry.ts;
      if (entry.role === 'divider') continue;
      if (entry.text.trim()) {
        current.fromAny = entry.text;
        if (entry.role === 'user') current.fromUser = entry.text;
      }
    }
    cursor = chunk.next;
    if (!cursor) break;
    if (scanned >= maxRecords) {
      truncated = true;
      log.warn(`topics(${conversationId}): stopped after ${scanned} entries; older topics are missing`);
      break;
    }
  }
  if (current) {
    // The oldest topic: no reset above it, so it starts at the oldest entry we saw. Under `truncated`
    // that is not its real start and `entryCount` only covers the scanned part.
    current.firstId = current.oldestId ?? current.firstId;
    drafts.push(current);
  }

  // An empty (reset-only) segment merges into the newer segment it directly precedes; the merged one
  // keeps the earliest reset as its head, which is what a viewer jump has to land on.
  const merged: Draft[] = [];
  for (const draft of drafts) {
    const newer = merged[merged.length - 1];
    if (!draft.hasContent && newer) {
      newer.entryCount += draft.entryCount;
      newer.firstId = draft.firstId;
      newer.startedAt = draft.startedAt ?? newer.startedAt;
      newer.fromAny = draft.fromAny ?? newer.fromAny;
      newer.fromUser = draft.fromUser ?? newer.fromUser;
      continue;
    }
    merged.push(draft);
  }

  merged.reverse();
  return {
    truncated,
    topics: merged.map((draft, offset) => ({
      id: draft.firstId,
      index: offset + 1,
      startedAt: draft.startedAt,
      entryCount: draft.entryCount,
      preview: clipPreview(draft.fromUser ?? draft.fromAny ?? ''),
      isCurrent: offset === merged.length - 1,
      nextTopicId: merged[offset + 1]?.firstId ?? null,
    })),
  };
}
