import type { DatabaseSync } from 'node:sqlite';
import type { SwarmListCounts, SwarmStatus } from '../contracts/swarm.js';
import type { WorkPageCursor } from './query-types.js';
import { mapSwarmRow, type SwarmRow } from './swarms-core.js';
import { encodeWorkCursor } from './work-items-read.js';

export interface SwarmListFilter {
  conversationId?: string;
  botId?: string;
  status?: SwarmStatus[];
  cursor?: WorkPageCursor;
  limit?: number;
}

function buildSwarmWhere(filter: Omit<SwarmListFilter, 'limit'>): {
  where: string;
  params: Array<string | number>;
} {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (filter.conversationId) {
    clauses.push('coordinator_conversation_id = ?');
    params.push(filter.conversationId);
  }
  if (filter.botId) {
    clauses.push('bot_id = ?');
    params.push(filter.botId);
  }
  if (filter.status && filter.status.length > 0) {
    clauses.push(`status IN (${filter.status.map(() => '?').join(', ')})`);
    params.push(...filter.status);
  }
  if (filter.cursor) {
    clauses.push('(created_at < ? OR (created_at = ? AND id < ?))');
    params.push(filter.cursor.createdAt, filter.cursor.createdAt, filter.cursor.id);
  }
  return {
    where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

function clampSwarmLimit(rawLimit: number | undefined): number {
  const parsed = rawLimit ?? 50;
  if (!Number.isFinite(parsed)) return 50;
  return Math.max(1, Math.min(200, Math.floor(parsed)));
}

export function listSwarmRows(db: DatabaseSync, filter: SwarmListFilter = {}): SwarmRow[] {
  const { where, params } = buildSwarmWhere(filter);
  const limit = clampSwarmLimit(filter.limit);
  const rows = db
    .prepare(`SELECT * FROM swarms ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(...params, limit) as Record<string, unknown>[];
  return rows.map(mapSwarmRow);
}

/** Real total/active/archived counts matching scope (ignores status / cursor / limit). */
export function countSwarmRows(
  db: DatabaseSync,
  filter: Pick<SwarmListFilter, 'conversationId' | 'botId'> = {},
): SwarmListCounts {
  const { where, params } = buildSwarmWhere(filter);
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN status IN ('active', 'paused', 'closing') THEN 1 ELSE 0 END), 0) AS active
       FROM swarms ${where}`,
    )
    .get(...params) as { total?: unknown; active?: unknown } | undefined;
  const total = Math.max(0, Number(row?.total ?? 0));
  const active = Math.max(0, Number(row?.active ?? 0));
  return { total, active, archived: Math.max(0, total - active) };
}

export function listSwarmRowsPaged(
  db: DatabaseSync,
  filter: SwarmListFilter = {},
): { rows: SwarmRow[]; nextCursor: string | null; counts: SwarmListCounts } {
  const { status, cursor, limit: rawLimit, ...scope } = filter;
  const limit = clampSwarmLimit(rawLimit);
  const counts = countSwarmRows(db, scope);
  const { where, params } = buildSwarmWhere({ ...scope, status, cursor });
  const plusOne = db
    .prepare(`SELECT * FROM swarms ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(...params, limit + 1) as Record<string, unknown>[];
  const hasMore = plusOne.length > limit;
  const rows = (hasMore ? plusOne.slice(0, limit) : plusOne).map(mapSwarmRow);
  const last = rows[rows.length - 1];
  const nextCursor = hasMore && last ? encodeWorkCursor({ createdAt: last.createdAt, id: last.id }) : null;
  return { rows, nextCursor, counts };
}
