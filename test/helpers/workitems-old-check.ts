/**
 * 测试夹具：把库里已经建好的 `work_items` 换成**旧 DDL**（`status` 的 `CHECK` 六值、没有 `skipped`）。
 *
 * 真实世界里这张表长这样只有一种来路：**用旧代码 apply 过**的库（演练 / 试跑副本）。SQLite 改不了 `CHECK`，
 * 所以迁移层认出来就拒绝（`staleStatusCheckOf` / `stale-status-check`），本夹具就是造那个场景。
 *
 * 不复制一份 DDL 字面量：复制会随规格 §1 漂移，而这里要的恰恰是「和当前 DDL 只差 `skipped` 这一个词」。
 * 做法是拿 `sqlite_master` 里存的 DDL（SQLite 会把 `IF NOT EXISTS` 去掉）逐字删掉 `,'skipped'` 再建一次。
 * 找不到 `,'skipped'` 就抛——那是夹具自己坏了，不要静默退化成「新表 + 假结论」。
 */
import type { DatabaseSync } from 'node:sqlite';

/** DDL 里 `status` 的 `CHECK` 最后一个枚举值；删掉它就是这个文件要造的表。 */
export const SKIPPED_CHECK_TOKEN = ",'skipped'";

/**
 * 前提：库里已有 `work_items`（`createWorkItemsSchema()` 或一次回填建出来的），且 `work_ledger_meta`
 * 存在与否由调用方决定——本函数只动 `work_items`（连它的索引）与数据无关的那部分 DDL。
 *
 * **会丢掉 `work_items` 里已有的行**（DROP TABLE）。调用方要么在回填写入之前调，要么自己接受这一点。
 */
export function useSixValueStatusCheck(db: DatabaseSync): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'work_items'")
    .get() as { sql?: unknown } | undefined;
  if (row?.sql == null) {
    throw new Error('夹具前提不成立：库里还没有 work_items，先 createWorkItemsSchema() 或跑一次回填');
  }
  const current = String(row.sql);
  if (!current.includes(SKIPPED_CHECK_TOKEN)) {
    throw new Error(`夹具前提不成立：work_items 的 DDL 里没有 ${SKIPPED_CHECK_TOKEN}，与规格 §1 不一致：${current}`);
  }
  const sixValues = current.replace(SKIPPED_CHECK_TOKEN, '');
  db.exec('DROP TABLE work_items');
  db.exec(sixValues);
}
