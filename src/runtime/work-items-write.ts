/**
 * `work_items` 回填（C1-f 中段）：建表 + 回填 + 索引 + 父链 + `work_ledger_meta`，**一个事务**。
 *
 * 规格：`docs/refactor/01-spec-workitems-migration.md` §1–§3。这一层有 IO（打开好的 `bot.db` 连接由调用方给），
 * 行映射仍是 `work-items-map.ts` 的纯函数。CLI 入口（`--dry-run` / `--apply` / `--cleanup`、退出码矩阵、
 * 拒绝已知数据目录）不在本模块，也不进启动路径——本单只交函数。
 *
 * 事务边界：`BEGIN IMMEDIATE` … `COMMIT`。建表也是 DDL，SQLite 可回滚，所以失败一次整次 ROLLBACK，
 * 库里不会留下半截表或半截行。幂等：`INSERT … ON CONFLICT(id) DO NOTHING`，没有 UPDATE 路径，
 * 所以第二遍 `changes = 0`，连 `updated_at` 都不动（见 §3「`phase=backfilled` 只重跑步骤 5，不 INSERT、不覆盖」）。
 */
import type { DatabaseSync } from 'node:sqlite';

/** 写层的中止原因。CLI 下一单按这些 code 排退出码，本单只抛。 */
export type WorkItemsWriteErrorCode =
  | 'half-migrated'
  | 'cross-table-id-collision'
  | 'duplicate-session'
  | 'parent-ambiguous'
  | 'parent-cycle'
  | 'dangling-continue-of'
  | 'not-backfilled'
  | 'no-meta-row';

/** 需要人看清楚的坏数据：带上涉及的 id，不吞异常。 */
export class WorkItemsWriteError extends Error {
  readonly code: WorkItemsWriteErrorCode;
  readonly ids: readonly string[];

  constructor(code: WorkItemsWriteErrorCode, message: string, ids: readonly string[] = []) {
    super(message);
    this.name = 'WorkItemsWriteError';
    this.code = code;
    this.ids = ids;
  }
}

/** 只报告、不中止的父链结果（规格 §8.2）。 */
export interface ParentReport {
  workItemId: string;
  reason: 'missing' | 'broken-chain';
  /** 对不上的来源会话；`reason` 之外的行不会进这里。 */
  origin: string | null;
}

export interface BackfillResult {
  /** 本次真正写入的 `work_items` 行数；第二遍是 0。 */
  inserted: number;
  /** 已存在、内容未动的行数（`ON CONFLICT DO NOTHING` 吃掉的那些）。 */
  unchanged: number;
  /** 表里的行数，按 `kind` / `status` 分组——回填后应该是全量，不是本遍增量。 */
  counts: { byKind: Record<string, number>; byStatus: Record<string, number> };
  /** 父链：挂上的条数 + 只进报告的清单。 */
  parents: { resolved: number; report: ParentReport[] };
  /** `work_ledger_meta` 的落库结果；`written=false` 表示行已存在（第二遍）。 */
  meta: {
    phase: 'backfilled';
    tasksN: number;
    subagentN: number;
    routineN: number;
    migratedAt: number;
    written: boolean;
  };
}

export interface BackfillOptions {
  /** 只用于 `work_ledger_meta.migrated_at`。行映射不看时钟，这里也必须可注入。 */
  now?: () => number;
}

export interface DropResult {
  /** 真的删掉的表；第二遍（`phase=cleaned`）是空数组。 */
  dropped: readonly string[];
  alreadyCleaned: boolean;
}

/** 步骤 3–5：建表 + 回填 + 索引 + 父链 + meta，单事务。失败整次 ROLLBACK 并抛 `WorkItemsWriteError`。 */
export function backfillWorkItems(db: DatabaseSync, options: BackfillOptions = {}): BackfillResult {
  void db;
  void options;
  throw new Error('not implemented');
}

/** 步骤 7：`DROP` 旧三表 + `phase='cleaned'`，单事务。只写函数，不做 CLI 入口、不进启动路径。 */
export function dropLegacyTables(db: DatabaseSync): DropResult {
  void db;
  throw new Error('not implemented');
}
