/**
 * 一张只带账本的 `bot.db`（C1-f2 工单 D）。
 *
 * 生产里 `work_items` / `work_ledger_meta` 由 `Platform.start()` 里的 `bootWorkItems()` 建（方案 §1.2）。
 * 直接 `new BotDb()` 的夹具没有那条启动路径，而读写自工单 D 起都打在 `work_items` 上，所以在这里补同一步：
 * 调写模块的 `createWorkItemsSchema()`（**不是**第二套 DDL）+ 一行全 0 的 meta，与 `bootWorkItems()` 的空库首启
 * 逐字一致（`test/work-items-boot.test.ts` 的 N1 / N1b）：新装（没有旧三表）是 `phase=cleaned`；
 * 老布局（`test/helpers/legacy-bot-db.ts` 起的库，旧三表在）是 `phase=backfilled`。
 *
 * 不要往这种库里再插旧三表（`tasks` / `subagent_runs` / `scheduled_task_runs`）的行然后指望看板读得到：
 * 那是**回填**的活（`backfillWorkItems` / `bootWorkItems`），不是接线之后读路径的活。
 */
import type { DatabaseSync } from 'node:sqlite';
import { hasLegacyBoardTables } from '../../src/db-legacy-board.js';
import { createWorkItemsSchema } from '../../src/runtime/work-items-write.js';
import { createWorkItemEventsSchema } from '../../src/runtime/work-status.js';

export function createEmptyLedger(db: DatabaseSync, now: number = Date.now()): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    createWorkItemsSchema(db);
    // 事件表也是空库首启的门（G4）：`bootWorkItems()` 无条件建它，这里跟上，夹具才真的“逐字一致”。
    createWorkItemEventsSchema(db);
    db.prepare(
      `INSERT INTO work_ledger_meta (id, phase, tasks_n, subagent_n, routine_n, migrated_at)
       VALUES (1, ?, 0, 0, 0, ?)
       ON CONFLICT(id) DO NOTHING`,
    ).run(hasLegacyBoardTables(db) ? 'backfilled' : 'cleaned', now);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
