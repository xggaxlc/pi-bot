import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';
import type { Topic } from '../contracts/thread.js';

export const DM_TOPICS_TABLE = 'dm_topics';

export const DM_TOPIC_STATE_TABLE = 'dm_topic_state';

/** CONST 表名拼出的稳定 SQL（运行期恒定；再交给 cachedPrepare）。动态 IN / 动态 WHERE 不缓存。 */
const DM_TOPICS_DELETE_CONV_SQL = `DELETE FROM ${DM_TOPICS_TABLE} WHERE conversation_id = ?`;
const DM_TOPIC_STATE_GET_SQL = `SELECT scanned_seq AS scannedSeq FROM ${DM_TOPIC_STATE_TABLE} WHERE conversation_id = ?`;
const DM_TOPICS_MAX_INDEX_SQL = `SELECT MAX(topic_index) AS maxIndex FROM ${DM_TOPICS_TABLE} WHERE conversation_id = ?`;
const DM_TOPICS_GET_TAIL_SQL = `SELECT topic_index AS topicIndex, first_entry_id AS firstEntryId, first_seq AS firstSeq,
              last_seq AS lastSeq, started_at AS startedAt, entry_count AS entryCount,
              has_content AS hasContent, preview, preview_source AS previewSource,
              search_text AS searchText
         FROM ${DM_TOPICS_TABLE}
        WHERE conversation_id = ?
        ORDER BY topic_index DESC
        LIMIT 1`;
const DM_TOPICS_LIST_ALL_SQL = `SELECT t.topic_index AS topicIndex, t.first_entry_id AS firstEntryId, t.started_at AS startedAt,
              t.entry_count AS entryCount, t.preview AS preview, n.first_entry_id AS nextTopicId
         FROM ${DM_TOPICS_TABLE} t
         LEFT JOIN ${DM_TOPICS_TABLE} n
           ON n.conversation_id = t.conversation_id AND n.topic_index = t.topic_index + 1
        WHERE t.conversation_id = ?
        ORDER BY t.topic_index ASC`;
const DM_TOPICS_UPSERT_TOPIC_SQL = `INSERT INTO ${DM_TOPICS_TABLE} (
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
           search_text = excluded.search_text`;
const DM_TOPIC_STATE_UPSERT_SQL = `INSERT INTO ${DM_TOPIC_STATE_TABLE} (conversation_id, scanned_seq, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         scanned_seq = excluded.scanned_seq,
         updated_at = excluded.updated_at`;

const CHUNK_SIZE = 400;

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

export function getDmTopicState(db: DatabaseSync, conversationId: string): { scannedSeq: number } | undefined {
  const row = cachedPrepare(db, DM_TOPIC_STATE_GET_SQL).get(conversationId) as { scannedSeq?: unknown } | undefined;
  if (!row) return undefined;
  return { scannedSeq: Number(row.scannedSeq ?? 0) };
}

export function getTailDmTopic(db: DatabaseSync, conversationId: string): DmTopicRow | undefined {
  const row = cachedPrepare(db, DM_TOPICS_GET_TAIL_SQL).get(conversationId) as
    | Record<string, unknown>
    | undefined;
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
      cachedPrepare(db, DM_TOPICS_DELETE_CONV_SQL).run(input.conversationId);
    }
    if (input.rows.length > 0) {
      const upsert = cachedPrepare(db, DM_TOPICS_UPSERT_TOPIC_SQL);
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
    cachedPrepare(db, DM_TOPIC_STATE_UPSERT_SQL).run(input.conversationId, input.scannedSeq, input.now);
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
  const rows = cachedPrepare(db, DM_TOPICS_LIST_ALL_SQL).all(conversationId) as unknown as Array<
    Record<string, unknown>
  >;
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

/** 分页查询话题的 SQL 本体（新→旧），由 `src/runtime/dm-topics-index.ts` 补上分页游标编码。 */
export function selectDmTopicsPage(
  db: DatabaseSync,
  input: { conversationId: string; limit: number; beforeIndex?: number; query?: string },
): { topics: Topic[]; hasMore: boolean; total: number } {
  const maxRow = cachedPrepare(db, DM_TOPICS_MAX_INDEX_SQL).get(input.conversationId) as { maxIndex?: unknown } | undefined;
  const maxIndex = maxRow?.maxIndex === null || maxRow?.maxIndex === undefined ? 0 : Number(maxRow.maxIndex);
  if (maxIndex === 0) {
    return { topics: [], hasMore: false, total: 0 };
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
    return { topics: [], hasMore: false, total: 0 };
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
  return { topics, hasMore, total };
}
