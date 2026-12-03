import type { TaskStatus } from '../domain/types.js';

/** Default page size of the board lists (`listTasks` / `listSubagents`) when the caller passes no `limit`. */
export const BOARD_PAGE = 200;

/** Keyset cursor for `created_at DESC, id DESC` work-item pagination. */
export interface WorkPageCursor {
  createdAt: number;
  id: string;
}

/** One SQL value bound into a prepared statement. Values are never interpolated into SQL. */
export type SqlValue = string | number;

/** One statement plus the parameters to bind to it. */
export interface SqlQuery {
  sql: string;
  params: SqlValue[];
}

/**
 * What a board query asks for. Every field is optional and every one is pushed down to `WHERE` (D137) — the board
 * used to be read whole and filtered in JS, which cost a full scan plus an object per row on paths that run on
 * every dispatch, stop and subagent report.
 */
export interface TaskQuery {
  /** Rows where this bot is either side: `to_bot_id = ? OR from_bot_id = ?`. */
  botId?: string;
  /** Rows this bot dispatched. */
  fromBotId?: string;
  status?: TaskStatus | TaskStatus[];
  /** The conversation that dispatched the task (`from_conversation_id`). */
  fromConversationId?: string;
  /**
   * Rows that **run** in this conversation — `executionConversationId()` semantics: the work-order session once it
   * exists, else the executor dm (a historical row, or one that has not started).
   */
  executionConversationId?: string;
  /** The work-order session column alone (`task_conversation_id`), whatever the row's status. */
  taskConversationId?: string;
  /** Inclusive lower bound on `created_at` (epoch ms). */
  since?: number;
  /** Inclusive upper bound on `created_at` (epoch ms). */
  until?: number;
  /** Only cross-bot assignments (`owner_bot_id != executor_bot_id`). */
  crossBot?: boolean;
  /** Keyset pagination cursor (rows strictly older than this point). */
  cursor?: WorkPageCursor;
  /** Defaults to {@link BOARD_PAGE}. */
  limit?: number;
}

/** Same idea as {@link TaskQuery}, for private subagent runs. */
export interface SubagentQuery {
  botId?: string;
  /** The conversation that called `spawn_subagent` — a dm (D260); historical rows may still point at a work-order session. */
  parentConversationId?: string;
  /** The subagent's own session. */
  subagentConversationId?: string;
  status?: TaskStatus | TaskStatus[];
  /** Inclusive lower bound on `created_at` (epoch ms). */
  since?: number;
  /** Inclusive upper bound on `created_at` (epoch ms). */
  until?: number;
  /** Keyset pagination cursor (rows strictly older than this point). */
  cursor?: WorkPageCursor;
  /** Defaults to {@link BOARD_PAGE}. */
  limit?: number;
}
