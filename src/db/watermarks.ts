import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';

export function getReadWatermark(db: DatabaseSync, botId: string): number | undefined {
  const row = cachedPrepare(db, 'SELECT read_seq FROM bot_read_watermarks WHERE bot_id = ?').get(botId) as
    | { read_seq: number }
    | undefined;
  return row ? Number(row.read_seq) : undefined;
}

export function listReadWatermarks(db: DatabaseSync): Record<string, number> {
  const rows = cachedPrepare(db, 'SELECT bot_id, read_seq FROM bot_read_watermarks').all() as {
    bot_id: string;
    read_seq: number;
  }[];
  const marks: Record<string, number> = {};
  for (const row of rows) {
    marks[String(row.bot_id)] = Number(row.read_seq);
  }
  return marks;
}

/**
 * Monotonically advance one bot's read watermark (`MAX(existing, seq)`).
 * Returns `changed: true` only when a row was inserted or `read_seq` moved forward.
 */
export function advanceReadWatermark(
  db: DatabaseSync,
  botId: string,
  seq: number,
  now: number = Date.now(),
): { readSeq: number; updatedAt: number; changed: boolean } {
  const normalized = Number.isFinite(seq) ? Math.max(0, Math.trunc(seq)) : 0;
  const existing = cachedPrepare(db, 'SELECT read_seq, updated_at FROM bot_read_watermarks WHERE bot_id = ?').get(
    botId,
  ) as { read_seq: number; updated_at: number } | undefined;
  if (existing && Number(existing.read_seq) >= normalized) {
    return {
      readSeq: Number(existing.read_seq),
      updatedAt: Number(existing.updated_at),
      changed: false,
    };
  }
  cachedPrepare(
    db,
    `INSERT INTO bot_read_watermarks (bot_id, read_seq, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(bot_id) DO UPDATE SET
       read_seq = MAX(bot_read_watermarks.read_seq, excluded.read_seq),
       updated_at = CASE
         WHEN excluded.read_seq > bot_read_watermarks.read_seq THEN excluded.updated_at
         ELSE bot_read_watermarks.updated_at
       END`,
  ).run(botId, normalized, now);
  const saved = cachedPrepare(db, 'SELECT read_seq, updated_at FROM bot_read_watermarks WHERE bot_id = ?').get(
    botId,
  ) as { read_seq: number; updated_at: number };
  return {
    readSeq: Number(saved.read_seq),
    updatedAt: Number(saved.updated_at),
    changed: true,
  };
}
