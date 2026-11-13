/**
 * `bot.db` 的**结构**快照：表、列、索引；不含数据、不含 `sqlite_*` 内部表。
 *
 * 只用 `PRAGMA` 读结构，不比 `sqlite_master.sql` 的原文：同一张表 `CREATE` 一次建出和「`CREATE` + 若干
 * `ALTER TABLE ADD COLUMN`」补出来的，原文不同但结构相同，后者正是老实例升级之后的样子。
 */
import type { DatabaseSync } from 'node:sqlite';

export interface ColumnShape {
  name: string;
  type: string;
  notnull: number;
  dflt: string | null;
  pk: number;
}

export interface IndexShape {
  name: string;
  unique: number;
  partial: number;
  columns: string[];
  /** 部分索引的 WHERE（规范化空白）；没有就是 null。 */
  where: string | null;
}

export interface TableShape {
  name: string;
  /** 按列名排序：升级补列（追加在尾部）与新装一次建出的列序不同，但不是结构差异。 */
  columns: ColumnShape[];
  indexes: IndexShape[];
}

function normalize(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

export function schemaShape(db: DatabaseSync): TableShape[] {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  return tables.map(({ name }) => {
    const columns = (db.prepare(`PRAGMA table_info(${JSON.stringify(name)})`).all() as unknown as ColumnShape[])
      .map((column) => ({
        name: column.name,
        type: column.type.toUpperCase(),
        notnull: Number(column.notnull),
        dflt: column.dflt == null ? null : String(column.dflt),
        pk: Number(column.pk),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const list = db.prepare(`PRAGMA index_list(${JSON.stringify(name)})`).all() as {
      name: string;
      unique: number;
      partial: number;
      origin: string;
    }[];
    const indexes = list
      // 自动索引（PRIMARY KEY / UNIQUE 约束）名字是 sqlite_autoindex_*，随列定义走，不单独记。
      .filter((index) => !index.name.startsWith('sqlite_autoindex_'))
      .map((index) => {
        const sql = (
          db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(index.name) as
            | { sql: string | null }
            | undefined
        )?.sql;
        const where = sql != null && /\bWHERE\b/i.test(sql) ? normalize(sql.slice(sql.search(/\bWHERE\b/i))) : null;
        const columns = (
          db.prepare(`PRAGMA index_info(${JSON.stringify(index.name)})`).all() as { name: string | null }[]
        ).map((column) => column.name ?? '<expr>');
        return { name: index.name, unique: Number(index.unique), partial: Number(index.partial), columns, where };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    return { name, columns, indexes };
  });
}

/**
 * 新装 `bot.db` 的结构：`new BotDb()` 加一次启动闸门（`bootWorkItems()`，账本表由它建），与真实首启同一条路。
 * 调用方负责先把 `PI_BOT_DATA` 指到临时目录（`src/config.ts` 在 import 时读它）。
 */
export async function freshBotDbSchema(dataDir: string): Promise<{ version: number; shape: TableShape[]; sha256: string }> {
  const { createHash } = await import('node:crypto');
  const path = await import('node:path');
  const { BotDb, BOT_DB_SCHEMA_VERSION } = await import('../../src/db.js');
  const { bootWorkItems } = await import('../../src/runtime/work-items-boot.js');
  const db = new BotDb(path.join(dataDir, 'bot.db'));
  try {
    bootWorkItems(db.db, { dataDir, now: () => 1_700_000_000_000 });
    const shape = schemaShape(db.db);
    const sha256 = createHash('sha256').update(JSON.stringify(shape)).digest('hex');
    return { version: BOT_DB_SCHEMA_VERSION, shape, sha256 };
  } finally {
    db.close();
  }
}
