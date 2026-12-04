import type { DatabaseSync } from 'node:sqlite';
import type { EntryRecord } from '@earendil-works/pi-durable';
import type { Topic, TopicsPage } from '../contracts/thread.js';
import type { ThreadEntry } from './live-view.js';

export const DM_TOPICS_TABLE = 'dm_topics';
export const DM_TOPIC_STATE_TABLE = 'dm_topic_state';

/** 单条话题索引保留的可检索正文上限（字符）。 */
export const DM_TOPIC_SEARCH_TEXT_LIMIT = 512;

const CHUNK_SIZE = 400;
const SEARCHABLE_ROLES = new Set(['user', 'assistant', 'bot-message', 'scheduled-report']);

const clipPreview = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 40);

export interface DmTopicRow {
  topicIndex: number;
  firstEntryId: string;
  firstSeq: number;
  lastSeq: number;
  startedAt: number | null;
  entryCount: number;
  hasContent: boolean;
  preview: string;
  previewSource: '' | 'any' | 'user';
  searchText: string;
}

/** 建表与索引（幂等）。随 `migrateBotDb` 执行，结构变更时必须同步 bump `BOT_DB_SCHEMA_VERSION`。 */
export function createDmTopicsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${DM_TOPIC_STATE_TABLE} (
      conversation_id TEXT PRIMARY KEY,
      scanned_seq INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS ${DM_TOPICS_TABLE} (
      conversation_id TEXT NOT NULL,
      topic_index INTEGER NOT NULL,
      first_entry_id TEXT NOT NULL,
      first_seq INTEGER NOT NULL,
      last_seq INTEGER NOT NULL,
      started_at INTEGER,
      entry_count INTEGER NOT NULL DEFAULT 0,
      has_content INTEGER NOT NULL DEFAULT 0,
      preview TEXT NOT NULL DEFAULT '',
      preview_source TEXT NOT NULL DEFAULT '',
      search_text TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (conversation_id, topic_index)
    );
    CREATE INDEX IF NOT EXISTS idx_dm_topics_conv_index
      ON ${DM_TOPICS_TABLE} (conversation_id, topic_index DESC);
  `);
}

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

export function getDmTopicState(db: DatabaseSync, conversationId: string): { scannedSeq: number } | undefined {
  const row = db
    .prepare(`SELECT scanned_seq AS scannedSeq FROM ${DM_TOPIC_STATE_TABLE} WHERE conversation_id = ?`)
    .get(conversationId) as { scannedSeq?: unknown } | undefined;
  if (!row) return undefined;
  return { scannedSeq: Number(row.scannedSeq ?? 0) };
}

export function getTailDmTopic(db: DatabaseSync, conversationId: string): DmTopicRow | undefined {
  const row = db
    .prepare(
      `SELECT topic_index AS topicIndex, first_entry_id AS firstEntryId, first_seq AS firstSeq,
              last_seq AS lastSeq, started_at AS startedAt, entry_count AS entryCount,
              has_content AS hasContent, preview, preview_source AS previewSource,
              search_text AS searchText
         FROM ${DM_TOPICS_TABLE}
        WHERE conversation_id = ?
        ORDER BY topic_index DESC
        LIMIT 1`,
    )
    .get(conversationId) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return {
    topicIndex: Number(row.topicIndex),
    firstEntryId: String(row.firstEntryId),
    firstSeq: Number(row.firstSeq),
    lastSeq: Number(row.lastSeq),
    startedAt: row.startedAt === null || row.startedAt === undefined ? null : Number(row.startedAt),
    entryCount: Number(row.entryCount),
    hasContent: Number(row.hasContent) === 1,
    preview: String(row.preview ?? ''),
    previewSource: (row.previewSource === 'user' || row.previewSource === 'any' ? row.previewSource : '') as
      | ''
      | 'any'
      | 'user',
    searchText: String(row.searchText ?? ''),
  };
}

export function applyDmTopicUpdates(
  db: DatabaseSync,
  input: {
    conversationId: string;
    scannedSeq: number;
    rows: readonly DmTopicRow[];
    resetAll: boolean;
    now: number;
  },
): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (input.resetAll) {
      db.prepare(`DELETE FROM ${DM_TOPICS_TABLE} WHERE conversation_id = ?`).run(input.conversationId);
    }
    if (input.rows.length > 0) {
      const upsert = db.prepare(
        `INSERT INTO ${DM_TOPICS_TABLE} (
           conversation_id, topic_index, first_entry_id, first_seq, last_seq,
           started_at, entry_count, has_content, preview, preview_source, search_text
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id, topic_index) DO UPDATE SET
           first_entry_id = excluded.first_entry_id,
           first_seq = excluded.first_seq,
           last_seq = excluded.last_seq,
           started_at = excluded.started_at,
           entry_count = excluded.entry_count,
           has_content = excluded.has_content,
           preview = excluded.preview,
           preview_source = excluded.preview_source,
           search_text = excluded.search_text`,
      );
      for (const row of input.rows) {
        upsert.run(
          input.conversationId,
          row.topicIndex,
          row.firstEntryId,
          row.firstSeq,
          row.lastSeq,
          row.startedAt,
          row.entryCount,
          row.hasContent ? 1 : 0,
          row.preview,
          row.previewSource,
          row.searchText,
        );
      }
    }
    db.prepare(
      `INSERT INTO ${DM_TOPIC_STATE_TABLE} (conversation_id, scanned_seq, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         scanned_seq = excluded.scanned_seq,
         updated_at = excluded.updated_at`,
    ).run(input.conversationId, input.scannedSeq, input.now);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 事务已不在 */
    }
    throw error;
  }
}

export function deleteDmTopicsForConversations(db: DatabaseSync, conversationIds: readonly string[]): void {
  if (conversationIds.length === 0) return;
  for (let offset = 0; offset < conversationIds.length; offset += CHUNK_SIZE) {
    const chunk = conversationIds.slice(offset, offset + CHUNK_SIZE);
    const marks = chunk.map(() => '?').join(', ');
    db.prepare(`DELETE FROM ${DM_TOPICS_TABLE} WHERE conversation_id IN (${marks})`).run(...chunk);
    db.prepare(`DELETE FROM ${DM_TOPIC_STATE_TABLE} WHERE conversation_id IN (${marks})`).run(...chunk);
  }
}

function mapTopicDto(row: Record<string, unknown>, maxIndex: number): Topic {
  const index = Number(row.topicIndex);
  const nextTopicId =
    row.nextTopicId === null || row.nextTopicId === undefined ? null : String(row.nextTopicId);
  return {
    id: String(row.firstEntryId),
    index,
    startedAt: row.startedAt === null || row.startedAt === undefined ? null : Number(row.startedAt),
    entryCount: Number(row.entryCount),
    preview: String(row.preview ?? ''),
    isCurrent: index === maxIndex,
    nextTopicId,
  };
}

/** 按时间正序（1..N）返回会话的全部话题（供兼容路径 `GET /topics` 使用）。 */
export function listAllDmTopics(db: DatabaseSync, conversationId: string): Topic[] {
  const rows = db
    .prepare(
      `SELECT t.topic_index AS topicIndex, t.first_entry_id AS firstEntryId, t.started_at AS startedAt,
              t.entry_count AS entryCount, t.preview AS preview, n.first_entry_id AS nextTopicId
         FROM ${DM_TOPICS_TABLE} t
         LEFT JOIN ${DM_TOPICS_TABLE} n
           ON n.conversation_id = t.conversation_id AND n.topic_index = t.topic_index + 1
        WHERE t.conversation_id = ?
        ORDER BY t.topic_index ASC`,
    )
    .all(conversationId) as unknown as Array<Record<string, unknown>>;
  if (rows.length === 0) return [];
  const maxIndex = Number(rows[rows.length - 1]!.topicIndex);
  return rows.map((row) => mapTopicDto(row, maxIndex));
}

function buildSearchFilter(
  query: string | undefined,
): { sql: string; params: Array<string | number> } | undefined {
  const trimmed = query?.trim() ?? '';
  if (!trimmed) return undefined;
  const escaped = trimmed.replace(/[\\%_]/g, '\\$&');
  const pattern = `%${escaped}%`;
  const clauses = [
    "LOWER(t.preview) LIKE LOWER(?) ESCAPE '\\'",
    "LOWER(t.search_text) LIKE LOWER(?) ESCAPE '\\'",
  ];
  const params: Array<string | number> = [pattern, pattern];
  if (/^#?(\d+)$/.test(trimmed)) {
    const idx = Number.parseInt(trimmed.startsWith('#') ? trimmed.slice(1) : trimmed, 10);
    if (Number.isSafeInteger(idx) && idx > 0) {
      clauses.push('t.topic_index = ?');
      params.push(idx);
    }
  }
  return { sql: `(${clauses.join(' OR ')})`, params };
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
  const maxRow = db
    .prepare(`SELECT MAX(topic_index) AS maxIndex FROM ${DM_TOPICS_TABLE} WHERE conversation_id = ?`)
    .get(input.conversationId) as { maxIndex?: unknown } | undefined;
  const maxIndex = maxRow?.maxIndex === null || maxRow?.maxIndex === undefined ? 0 : Number(maxRow.maxIndex);
  if (maxIndex === 0) {
    return { topics: [], nextCursor: null, total: 0, truncated: false };
  }

  const filter = buildSearchFilter(input.query);
  const baseWhere = ['t.conversation_id = ?'];
  const baseParams: Array<string | number> = [input.conversationId];
  if (filter) {
    baseWhere.push(filter.sql);
    baseParams.push(...filter.params);
  }
  const totalRow = db
    .prepare(`SELECT COUNT(*) AS total FROM ${DM_TOPICS_TABLE} t WHERE ${baseWhere.join(' AND ')}`)
    .get(...baseParams) as { total?: unknown } | undefined;
  const total = Number(totalRow?.total ?? 0);
  if (total === 0) {
    return { topics: [], nextCursor: null, total: 0, truncated: false };
  }

  const pageWhere = [...baseWhere];
  const pageParams = [...baseParams];
  if (input.beforeIndex !== undefined) {
    pageWhere.push('t.topic_index < ?');
    pageParams.push(input.beforeIndex);
  }
  const rows = db
    .prepare(
      `SELECT t.topic_index AS topicIndex, t.first_entry_id AS firstEntryId, t.started_at AS startedAt,
              t.entry_count AS entryCount, t.preview AS preview, n.first_entry_id AS nextTopicId
         FROM ${DM_TOPICS_TABLE} t
         LEFT JOIN ${DM_TOPICS_TABLE} n
           ON n.conversation_id = t.conversation_id AND n.topic_index = t.topic_index + 1
        WHERE ${pageWhere.join(' AND ')}
        ORDER BY t.topic_index DESC
        LIMIT ?`,
    )
    .all(...pageParams, input.limit + 1) as unknown as Array<Record<string, unknown>>;

  const hasMore = rows.length > input.limit;
  const slice = hasMore ? rows.slice(0, input.limit) : rows;
  const topics = slice.map((row) => mapTopicDto(row, maxIndex));
  const tail = hasMore && topics.length > 0 ? topics[topics.length - 1] : undefined;
  return {
    topics,
    nextCursor: tail === undefined ? null : encodeTopicsCursor(tail.index),
    total,
    truncated: false,
  };
}
