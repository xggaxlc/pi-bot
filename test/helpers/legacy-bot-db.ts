/**
 * 一张「老布局」的 `bot.db`：旧三表（`tasks` / `subagent_runs` / `scheduled_task_runs`）按回填认的最终形状建好，
 * 还没有账本——也就是 v0.7.1 及更早的实例在升级那一刻的样子。
 *
 * 新装的 `new BotDb()` 不再建旧三表（`BOT_DB_SCHEMA_VERSION` 2），所以回填 / 对账 / 步骤 7 的夹具要从这里起库。
 * 建表走 `db-legacy-board.ts` 的同一份实现（**不是**第二套 DDL）；之后 `new BotDb()` 看到旧表还在，按老库迁移。
 */
import { DatabaseSync } from 'node:sqlite';
import { BotDb } from '../../src/db.js';
import { migrateLegacyBoardTables } from '../../src/db-legacy-board.js';

/** 只把旧三表种进 `file`（不开 `BotDb`）：给要先手改旧表再打开的用例。 */
export function seedLegacyBoardTables(file: string): void {
  const raw = new DatabaseSync(file);
  try {
    migrateLegacyBoardTables(raw);
  } finally {
    raw.close();
  }
}

/** 老布局的 `bot.db`，用 `BotDb` 打开。 */
export function openLegacyBotDb(file: string): BotDb {
  seedLegacyBoardTables(file);
  return new BotDb(file);
}
