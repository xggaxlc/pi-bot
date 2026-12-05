import type { DatabaseSync } from 'node:sqlite';
import type { EntryRecord } from '@earendil-works/pi-durable';
import type { Topic, TopicsPage } from '../contracts/thread.js';
import { selectDmTopicsPage, type DmTopicRow } from '../db/dm-topics-index.js';
import type { ThreadEntry } from './live-view.js';

export {
  DM_TOPICS_TABLE,
  DM_TOPIC_STATE_TABLE,
  applyDmTopicUpdates,
  createDmTopicsSchema,
  deleteDmTopicsForConversations,
  getDmTopicState,
  getTailDmTopic,
  listAllDmTopics,
  type DmTopicRow,
} from '../db/dm-topics-index.js';

/** 单条话题索引保留的可检索正文上限（字符）。 */
export const DM_TOPIC_SEARCH_TEXT_LIMIT = 512;

const SEARCHABLE_ROLES = new Set(['user', 'assistant', 'bot-message', 'scheduled-report']);

const clipPreview = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 40);

/** `?cursor=` 编码：`{"v":1,"before":<index>}` base64url。 */
export function encodeTopicsCursor(before: number): string {
  return Buffer.from(JSON.stringify({ v: 1, before }), 'utf8').toString('base64url');
}

/** 无法解析的 cursor 退回第一页。 */
export function decodeTopicsCursor(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { v?: unknown; before?: unknown };
    if (value?.v !== 1 || typeof value.before !== 'number' || !Number.isSafeInteger(value.before)) return undefined;
    return value.before;
  } catch {
    return undefined;
  }
}

/**
 * 按正序（旧→新）增量折叠一批 `EntryRecord` 到话题表尾（等价 D27 分段与空段合并规则）：
 * - 已有非空内容后遇到 `pi.reset`：开启下一段（`topicIndex + 1`），`pi.reset` 是新段首条；
 * - 连续 `pi.reset` 且尚无非空内容：合并到当前段，保留最早那个 `firstEntryId`/`firstSeq`；
 * - 仅返回本批新建或被更新过的行（`touched`）及新的尾段与最大 `seq`。
 */
export function foldRecordsIntoDmTopics(
  tail: DmTopicRow | undefined,
  records: readonly EntryRecord[],
  toThreadEntry: (record: EntryRecord) => ThreadEntry | undefined,
): { touched: DmTopicRow[]; tail: DmTopicRow | undefined; maxSeq: number } {
  let current: DmTopicRow | undefined = tail ? { ...tail } : undefined;
  const touchedMap = new Map<number, DmTopicRow>();
  let maxSeq = tail?.lastSeq ?? 0;

  const markTouched = (row: DmTopicRow): void => {
    touchedMap.set(row.topicIndex, row);
  };

  for (const record of records) {
    const id = String(record.id);
    const seq = Number(record.id) || 0;
    if (seq > maxSeq) maxSeq = seq;
    const entry = toThreadEntry(record);

    if (record.kind === 'pi.reset') {
      if (!current || current.hasContent) {
        current = {
          topicIndex: (current?.topicIndex ?? 0) + 1,
          firstEntryId: id,
          firstSeq: seq,
          lastSeq: seq,
          startedAt: null,
          entryCount: entry ? 1 : 0,
          hasContent: false,
          preview: '',
          previewSource: '',
          searchText: '',
        };
      } else {
        current.lastSeq = seq;
        if (entry) current.entryCount += 1;
      }
      markTouched(current);
      continue;
    }

    if (!current) {
      current = {
        topicIndex: 1,
        firstEntryId: id,
        firstSeq: seq,
        lastSeq: seq,
        startedAt: null,
        entryCount: 0,
        hasContent: true,
        preview: '',
        previewSource: '',
        searchText: '',
      };
    } else {
      current.hasContent = true;
      current.lastSeq = seq;
    }

    if (entry) {
      current.entryCount += 1;
      if (current.startedAt === null && entry.ts > 0) {
        current.startedAt = entry.ts;
      }
      const topicText = entry.text.trim()
        ? entry.text
        : entry.slashCommand
          ? entry.slashCommand.label || entry.slashCommand.name
          : '';
      if (entry.role !== 'divider' && topicText.trim()) {
        const clipped = clipPreview(topicText);
        if (entry.role === 'user' && current.previewSource !== 'user') {
          current.preview = clipped;
          current.previewSource = 'user';
        } else if (current.previewSource === '') {
          current.preview = clipped;
          current.previewSource = 'any';
        }
        if (SEARCHABLE_ROLES.has(entry.role) && current.searchText.length < DM_TOPIC_SEARCH_TEXT_LIMIT) {
          const flat = topicText.replace(/\s+/g, ' ').trim();
          const joined = current.searchText ? `${current.searchText} ${flat}` : flat;
          current.searchText = joined.slice(0, DM_TOPIC_SEARCH_TEXT_LIMIT);
        }
      }
    }
    markTouched(current);
  }

  const touched = [...touchedMap.values()].sort((a, b) => a.topicIndex - b.topicIndex);
  return { touched, tail: current, maxSeq };
}

/** 从内存 `DmTopicRow[]` 过滤并分页（仅当 `ThreadQuery` 未传入 `db` 时兜底使用）。 */
export function filterAndPageMemoryTopics(
  rows: readonly DmTopicRow[],
  options: { limit: number; beforeIndex?: number; query?: string },
): TopicsPage {
  if (rows.length === 0) {
    return { topics: [], nextCursor: null, total: 0, truncated: false };
  }
  const maxIndex = rows[rows.length - 1]!.topicIndex;
  const allDtos: Topic[] = rows.map((row, offset) => ({
    id: row.firstEntryId,
    index: row.topicIndex,
    startedAt: row.startedAt,
    entryCount: row.entryCount,
    preview: row.preview,
    isCurrent: row.topicIndex === maxIndex,
    nextTopicId: rows[offset + 1]?.firstEntryId ?? null,
  }));
  const needle = options.query?.trim().toLowerCase() ?? '';
  const idxMatch = needle && /^#?(\d+)$/.test(needle) ? Number.parseInt(needle.replace(/^#/, ''), 10) : null;
  const matched = needle
    ? allDtos.filter((topic, offset) => {
        const raw = rows[offset]!;
        return (
          topic.preview.toLowerCase().includes(needle) ||
          raw.searchText.toLowerCase().includes(needle) ||
          (idxMatch !== null && topic.index === idxMatch)
        );
      })
    : allDtos;
  const newestFirst = [...matched].reverse();
  const afterCursor =
    options.beforeIndex === undefined
      ? newestFirst
      : newestFirst.filter((topic) => topic.index < options.beforeIndex!);
  const page = afterCursor.slice(0, options.limit);
  const tail = afterCursor.length > page.length ? page[page.length - 1] : undefined;
  return {
    topics: page,
    nextCursor: tail === undefined ? null : encodeTopicsCursor(tail.index),
    total: matched.length,
    truncated: false,
  };
}

/** 分页查询话题（新→旧），支持按关键词或 `#序号` 搜索。 */
export function queryDmTopicsPage(
  db: DatabaseSync,
  input: { conversationId: string; limit: number; beforeIndex?: number; query?: string },
): TopicsPage {
  const { topics, hasMore, total } = selectDmTopicsPage(db, input);
  const tail = hasMore && topics.length > 0 ? topics[topics.length - 1] : undefined;
  return {
    topics,
    nextCursor: tail === undefined ? null : encodeTopicsCursor(tail.index),
    total,
    truncated: false,
  };
}
