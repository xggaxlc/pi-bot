import type { DatabaseSync, StatementSync } from 'node:sqlite';

export const FEISHU_PLUGIN_ID = 'feishu';
export const FEISHU_ENTRY_KIND = 'app.feishu-message';
export const FEISHU_WAKE_SOURCE_KIND = 'plugin:feishu:message';
export const FEISHU_LEGACY_WAKE_SOURCE_KIND = 'feishu';

/** Safe bot identifier pattern matching core `store.ts` / `secrets.ts`. */
export const SAFE_BOT_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function isSafeBotId(botId: string): boolean {
  return typeof botId === 'string' && SAFE_BOT_ID_RE.test(botId);
}

export function assertSafeBotId(botId: string): string {
  if (!isSafeBotId(botId)) {
    throw new Error(`Invalid botId: '${String(botId)}'`);
  }
  return botId;
}

/** Extract `Error.message` when `error` is an `Error`, otherwise stringify safely without stack traces. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface FeishuLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export const noopLogger: FeishuLogger = {
  info() {},
  warn() {},
  error() {},
};

export interface FeishuBotSummary {
  id: string;
  name?: string;
  acpAgentId?: string;
  defaultEnv?: string;
}

export interface FeishuBotLookup {
  getBot(botId: string): FeishuBotSummary | undefined;
}

export interface FeishuTrashBot {
  botId: string;
  name?: string;
}

/** Safe JSON parser that returns `undefined` on malformed input. */
export function parseJson(raw: unknown): unknown {
  try {
    return JSON.parse(String(raw ?? ''));
  } catch {
    return undefined;
  }
}

export function inTransaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const statementCache = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

/** Connection-scoped prepared statement cache matching core `src/util/db.ts`. */
export function cachedPrepare(db: DatabaseSync, sql: string): StatementSync {
  let statements = statementCache.get(db);
  if (!statements) {
    statements = new Map();
    statementCache.set(db, statements);
  }
  const cached = statements.get(sql);
  if (cached) return cached;
  const prepared = db.prepare(sql);
  statements.set(sql, prepared);
  return prepared;
}
