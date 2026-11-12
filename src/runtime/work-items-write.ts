/**
 * `work_items` 回填（C1-f 中段）：建表 + 回填 + 索引 + 父链 + `work_ledger_meta`，**一个事务**。
 *
 * 规格：`docs/archive/refactor/01-spec-workitems-migration.md` §1–§3。这一层有 IO（打开好的 `bot.db` 连接由调用方给），
 * 行映射仍是 `work-items-map.ts` 的纯函数。CLI 入口（`--dry-run` / `--apply` / `--cleanup`、退出码矩阵、
 * 拒绝已知数据目录）不在本模块，也不进启动路径——本单只交函数。
 *
 * 事务边界：`BEGIN IMMEDIATE` … `COMMIT`。建表也是 DDL，SQLite 可回滚，所以失败一次整次 ROLLBACK，
 * 库里不会留下半截表或半截行。
 *
 * 幂等选了 **`INSERT … ON CONFLICT(id) DO NOTHING`**（不是「先比内容再写」）：没有任何 UPDATE 路径，
 * 所以第二遍 `changes = 0`，连 `updated_at` / `work_ledger_meta.migrated_at` 都不动。
 * 代价：`phase='backfilled'` 之后再跑，源表里**新增**的行仍会被补插（已有行永不覆盖）。
 * 若要按 §3 字面「只重跑步骤 5，不 INSERT」，由 CLI 在调用前判 `phase`——本层不替它决定。
 *
 * 中止与报告（规格步骤 4 / 5）：跨表撞 id、映射之后仍重复的执行会话、悬空 `continue_of`、
 * 父候选 `ambiguous` / `cycle` → 抛 `WorkItemsWriteError`，整次回滚；
 * 父 `missing` / `broken-chain` → 只进 `result.parents.report`，不中止。
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  WORK_ITEM_STATUSES,
  duplicateConversations,
  mapScheduledRunToWorkItem,
  mapSubagentRunToWorkItem,
  mapTaskToWorkItem,
  resolveParent,
  type ScheduledRunSourceRow,
  type SubagentSourceRow,
  type TaskSourceRow,
  type WorkItem,
  type WorkItemRef,
  type WorkItemStatus,
} from './work-items-map.js';

/** 写层的中止原因。CLI 下一单按这些 code 排退出码，本单只抛。 */
export type WorkItemsWriteErrorCode =
  | 'half-migrated'
  | 'cross-table-id-collision'
  | 'duplicate-session'
  | 'parent-ambiguous'
  | 'parent-cycle'
  | 'dangling-continue-of'
  | 'not-backfilled'
  | 'no-meta-row'
  /** 源行 `status` 掉出七值（G-42）：数据问题，不是脚本错误；CLI 有单独文案。 */
  | 'out-of-range-status'
  /** 库里的 `work_items` 是旧 DDL 建的（`CHECK` 六值，没有 `skipped`）：SQLite 改不了 `CHECK`，不重建表。 */
  | 'stale-status-check';

/** 需要人看清楚的坏数据：带上涉及的 id，不吞异常。 */
export class WorkItemsWriteError extends Error {
  readonly code: WorkItemsWriteErrorCode;
  readonly ids: readonly string[];
  /** 行级细节，一行一条（`表 id status=值`），CLI 原样打印；不吞掉「到底是哪一行」。 */
  readonly details: readonly string[];

  constructor(
    code: WorkItemsWriteErrorCode,
    message: string,
    ids: readonly string[] = [],
    details: readonly string[] = [],
  ) {
    super(message);
    this.name = 'WorkItemsWriteError';
    this.code = code;
    this.ids = ids;
    this.details = details;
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
    phase: 'backfilled' | 'cleaned';
    tasksN: number;
    subagentN: number;
    routineN: number;
    migratedAt: number;
    written: boolean;
    /** `refreshMeta` 生效、指纹与 `migrated_at` 被推到本次（只发生在补插过新行时）。 */
    refreshed: boolean;
  };
  /** `phase='cleaned'`（步骤 7 已做）：本次什么都没写，按成功返回（规格 §3）。 */
  alreadyCleaned: boolean;
  /** `dryRun` 生效：事务已 `ROLLBACK`，`counts` 只是「如果提交会是什么样」。 */
  rolledBack: boolean;
}

export interface BackfillOptions {
  /** 只用于 `work_ledger_meta.migrated_at`。行映射不看时钟，这里也必须可注入。 */
  now?: () => number;
  /**
   * 步骤 3–5 走完就 `ROLLBACK`（`--dry-run`）：DDL 与行都是事务里的，退回去库里什么都不留。
   * 返回值仍报「如果真的提交会是什么样」，`rolledBack=true` 提醒调用方别把它当已提交。
   */
  dryRun?: boolean;
  /**
   * 提交前钩子（步骤 5 对账）。在 `work_ledger_meta` 写完之后、`COMMIT` 之前调用；抛错就整次 `ROLLBACK`，
   * 连 meta 一起回滚。写层不解释它的错误，由调用方（CLI）决定退出码。
   */
  verify?: (db: DatabaseSync) => void;
  /**
   * `phase='backfilled'` 之后再跑时，源表里**新增**的行仍会被补插（`ON CONFLICT DO NOTHING`，已有行永不覆盖）。
   * 这一项让 CLI 决定：真的补插了行（`inserted > 0` 且 meta 行本来就在）就把三个指纹与 `migrated_at` 刷新到
   * 本次，否则 `--cleanup` 的「源表比迁移新」闸会永远认为有未迁移的新行。**只有补插过才会写**。
   */
  refreshMeta?: boolean;
}

export interface DropResult {
  /** 真的删掉的表；第二遍（`phase=cleaned`）是空数组。 */
  dropped: readonly string[];
  alreadyCleaned: boolean;
}

/**
 * §1 的 DDL，逐字对齐。`IF NOT EXISTS`：第二遍、以及“表在但 `work_ledger_meta` 不在”的守卫都靠它。
 *
 * `status` 七个值：`skipped` 是第七个，**只由定时运行产生**（`scheduled_task_runs.status='skipped'`，
 * D151）。工单与分身不用这个词（`tasks` / `subagent_runs` 的 `CHECK` 仍是六值），也没人能在这里写入它——
 * `status` 一律从源行原样抄。六值的老库不自修：见 {@link staleStatusCheckOf}。
 */
const WORK_ITEMS_DDL = `
  CREATE TABLE IF NOT EXISTS work_items (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('assignment', 'subagent', 'routine_run')),
    owner_bot_id TEXT NOT NULL, executor_bot_id TEXT NOT NULL, parent_work_id TEXT,
    origin_conversation_id TEXT, executor_dm_id TEXT, session_conversation_id TEXT,
    runtime_task_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled','timeout','skipped')),
    continue_of TEXT, round INTEGER,
    title TEXT NOT NULL, spec TEXT NOT NULL DEFAULT '', progress TEXT NOT NULL DEFAULT '',
    result TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '', turns INTEGER, cost REAL,
    priority TEXT CHECK (priority IS NULL OR priority IN ('low','normal','high')),
    pending_change_id TEXT, schedule_id TEXT,
    started_at INTEGER, deadline_at INTEGER, delivered_at INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER,
    meta TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta)),
    -- C1-f2 §3.1 的五列（D161）。depth 不加列（对完即弃）。新库直接建进来，
    -- 已经按旧 DDL apply 过的演练库由 ensureWorkItemFiveColumns() 补；回填必须从源行抄，不靠默认值。
    failure_reason TEXT NOT NULL DEFAULT '',
    resume_round INTEGER NOT NULL DEFAULT 0,
    scheduled_at INTEGER,
    skip_reason TEXT,
    woken_at INTEGER,
    -- R-17 段 2（D204）：删 Bot 时勾了「连同对话一起删」的标记（epoch ms，0 = 没清过）。行不删，账本要留。
    purged_at INTEGER NOT NULL DEFAULT 0
  )`;

/**
 * §3.1 的五列**加上** R-17 段 2（D204）的 `purged_at`：`ALTER TABLE` 只能一列一条。默认值只用于
 * 「演练库已经按旧 DDL apply 过」——生产第一次启动走回填，五列从源行抄（`mapTaskToWorkItem` /
 * `mapScheduledRunToWorkItem`）；`purged_at` 的默认值 `0` 就是「这个 Bot 没被清过」，不需要回填。
 *
 * 常量改了名（`…_FIVE_…` → `…_LEDGER_…`）是因为它已经不止五列；`ensureWorkItemFiveColumns()` 的
 * **函数名保留**：三个调用点用的是「缺列就补」这件事，加一列不改变它。
 */
const WORK_ITEM_LEDGER_COLUMN_ALTERS: readonly { column: string; sql: string }[] = [
  { column: 'failure_reason', sql: "ALTER TABLE work_items ADD COLUMN failure_reason TEXT NOT NULL DEFAULT ''" },
  { column: 'resume_round', sql: 'ALTER TABLE work_items ADD COLUMN resume_round INTEGER NOT NULL DEFAULT 0' },
  { column: 'scheduled_at', sql: 'ALTER TABLE work_items ADD COLUMN scheduled_at INTEGER' },
  { column: 'skip_reason', sql: 'ALTER TABLE work_items ADD COLUMN skip_reason TEXT' },
  { column: 'woken_at', sql: 'ALTER TABLE work_items ADD COLUMN woken_at INTEGER' },
  { column: 'purged_at', sql: 'ALTER TABLE work_items ADD COLUMN purged_at INTEGER NOT NULL DEFAULT 0' },
];

/** D137 的五个 + 替旧热路径的三个 + C1-f2 的槽位唯一索引 + §3.1 的 `executor_dm_id`，与回填同一事务。 */
const WORK_ITEMS_INDEXES: readonly string[] = [
  'CREATE INDEX IF NOT EXISTS idx_work_items_executor_bot_id_status ON work_items(executor_bot_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_work_items_owner_bot_id_status ON work_items(owner_bot_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_work_items_origin_conversation_id ON work_items(origin_conversation_id)',
  'CREATE INDEX IF NOT EXISTS idx_work_items_session_conversation_id ON work_items(session_conversation_id)',
  'CREATE INDEX IF NOT EXISTS idx_work_items_parent_work_id ON work_items(parent_work_id)',
  'CREATE INDEX IF NOT EXISTS idx_work_items_created_at ON work_items(created_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_work_items_runtime_task_id ON work_items(runtime_task_id)',
  'CREATE INDEX IF NOT EXISTS idx_work_items_schedule_id_started_at ON work_items(schedule_id, started_at DESC)',
  // §3.1 的槽位唯一索引，与 scheduled_task_runs 那条同名同形（D151）：手动触发的 scheduled_at 是 NULL，不进索引。
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_work_items_routine_slot\n'
    + "  ON work_items(schedule_id, scheduled_at) WHERE kind = 'routine_run' AND scheduled_at IS NOT NULL",
  // §3.1：`whoIs()` 的 `taskByConversation`（`db.ts:215`）按招待会话查，现有八个索引里没有 `executor_dm_id`。
  // 热路径，不是预建；partial 同 `kind='assignment'`：分身 / 定时运行没有 DM。改前 / 改后的 `EXPLAIN QUERY PLAN` 在 C1-f2 工单 C 的 PR 里。
  "CREATE INDEX IF NOT EXISTS idx_work_items_executor_dm_id ON work_items(executor_dm_id) WHERE kind = 'assignment'",
];

/** §1：只有一行（`id = 1`）。`phase` 是迁移版本，三个 `*_n` 是源库指纹，`migrated_at` 是时间。 */
const META_DDL = `
  CREATE TABLE IF NOT EXISTS work_ledger_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    phase TEXT NOT NULL CHECK (phase IN ('backfilled', 'cleaned')),
    tasks_n INTEGER NOT NULL, subagent_n INTEGER NOT NULL,
    routine_n INTEGER NOT NULL, migrated_at INTEGER NOT NULL
  )`;

/** 步骤 7 只删这三张（索引随表走）。`scheduled_tasks` / `approvals` / `audit` 不动。 */
const LEGACY_TABLES: readonly string[] = ['tasks', 'subagent_runs', 'scheduled_task_runs'];

/**
 * 建账本：`work_items` + 五列 + 索引 + `work_ledger_meta`，幂等。
 *
 * 单独导出是给启动闸门 A 的「旧三表无行 → 只建空账本」用：那条路不读源表，
 * 不能靠 {@link backfillWorkItems}（它先 `SELECT * FROM tasks`，表不在就报错）。
 * 调用方自己决定事务：回填在事务里调它（DDL 可回滚），空账本也是。
 */
export function createWorkItemsSchema(db: DatabaseSync): void {
  db.exec(WORK_ITEMS_DDL);
  ensureWorkItemFiveColumns(db);
  for (const statement of WORK_ITEMS_INDEXES) db.exec(statement);
  db.exec(META_DDL);
}

/**
 * §3.1 的五列 + R-17 段 2（D204）的 `purged_at`：`PRAGMA table_info` 缺了就 `ALTER`。新库走
 * `CREATE TABLE` 已经有列，这里是空操作；只对「已经按旧 DDL apply 过」的演练库有意义。
 * 列顺序不保证与 `CREATE TABLE` 一致。
 *
 * 单独导出：启动闸门在「水线干净 → 跳过」那条路上也要补一次——只补 schema、不碰数据，
 * 否则一个按旧 DDL apply 过的副本会在切读之后读到不存在的列。
 */
export function ensureWorkItemFiveColumns(db: DatabaseSync): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(work_items)').all() as unknown as { name: unknown }[]).map((row) =>
      String(row.name),
    ),
  );
  for (const alter of WORK_ITEM_LEDGER_COLUMN_ALTERS) {
    if (!columns.has(alter.column)) db.exec(alter.sql);
  }
}

/** 写入列顺序。`id` 在首位，`parent_work_id` 先 NULL，父链在插入之后按 §2 的 SQL 补。 */
const WORK_ITEM_COLUMNS: readonly (keyof WorkItem)[] = [
  'id',
  'kind',
  'owner_bot_id',
  'executor_bot_id',
  'parent_work_id',
  'origin_conversation_id',
  'executor_dm_id',
  'session_conversation_id',
  'runtime_task_id',
  'status',
  'continue_of',
  'round',
  'title',
  'spec',
  'progress',
  'result',
  'error',
  'turns',
  'cost',
  'priority',
  'pending_change_id',
  'schedule_id',
  'started_at',
  'deadline_at',
  'delivered_at',
  'created_at',
  'updated_at',
  'completed_at',
  'meta',
  'failure_reason',
  'resume_round',
  'scheduled_at',
  'skip_reason',
  'woken_at',
];

// ---------------------------------------------------------------- 读源行（IO）

/** SQLite 里 `NULL` 与 `TEXT` 混在一起；落列前统一成 `string | null` / `number | null`。 */
function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function intOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 三张源表的读法。列不在（老库没跑过 C1-e / D149）就是 `undefined`，映射层按 NULL 处理。
 * 事务内读：与回填看到的是同一个快照。
 */
function readTaskRows(db: DatabaseSync): TaskSourceRow[] {
  const rows = db.prepare('SELECT * FROM tasks').all() as Record<string, unknown>[];
  return rows.map((row) => ({
    id: String(row.id),
    from_bot_id: String(row.from_bot_id),
    to_bot_id: String(row.to_bot_id),
    conversation_id: textOrNull(row.conversation_id),
    from_conversation_id: textOrNull(row.from_conversation_id),
    task_conversation_id: textOrNull(row.task_conversation_id),
    runtime_task_id: textOrNull(row.runtime_task_id),
    status: String(row.status),
    title: textOrNull(row.title) ?? '',
    spec: textOrNull(row.spec) ?? '',
    progress: textOrNull(row.progress) ?? '',
    result: textOrNull(row.result) ?? '',
    error: textOrNull(row.error) ?? '',
    turns: intOrNull(row.turns),
    cost: numberOrNull(row.cost),
    priority: textOrNull(row.priority),
    pending_change_id: textOrNull(row.pending_change_id),
    created_at: intOrNull(row.created_at),
    updated_at: intOrNull(row.updated_at),
    completed_at: intOrNull(row.completed_at),
    continue_of: textOrNull(row.continue_of),
    round: intOrNull(row.round),
    // D146 的两列：老库没跑过 migrateTurnLimitColumns() 时就是 `undefined`，映射层按默认值处理。
    failure_reason: textOrNull(row.failure_reason),
    resume_round: intOrNull(row.resume_round),
    depth: intOrNull(row.depth) ?? 1,
  }));
}

function readSubagentRows(db: DatabaseSync): SubagentSourceRow[] {
  const rows = db.prepare('SELECT * FROM subagent_runs').all() as Record<string, unknown>[];
  return rows.map((row) => ({
    id: String(row.id),
    bot_id: String(row.bot_id),
    parent_conversation_id: textOrNull(row.parent_conversation_id),
    subagent_conversation_id: textOrNull(row.subagent_conversation_id),
    runtime_task_id: textOrNull(row.runtime_task_id),
    status: String(row.status),
    title: textOrNull(row.title) ?? '',
    spec: textOrNull(row.spec) ?? '',
    progress: textOrNull(row.progress) ?? '',
    result: textOrNull(row.result) ?? '',
    error: textOrNull(row.error) ?? '',
    turns: intOrNull(row.turns),
    cost: numberOrNull(row.cost),
    continue_of: textOrNull(row.continue_of),
    round: intOrNull(row.round),
    created_at: intOrNull(row.created_at),
    updated_at: intOrNull(row.updated_at),
    completed_at: intOrNull(row.completed_at),
  }));
}

/** §2：`title` 不在本表——`LEFT JOIN scheduled_tasks`，计划已删就是 `''`。 */
function readScheduledRunRows(db: DatabaseSync): ScheduledRunSourceRow[] {
  const rows = db
    .prepare(
      `SELECT r.*, s.title AS schedule_title
         FROM scheduled_task_runs AS r
         LEFT JOIN scheduled_tasks AS s ON s.id = r.schedule_id`,
    )
    .all() as Record<string, unknown>[];
  return rows.map((row) => ({
    id: String(row.id),
    schedule_id: String(row.schedule_id),
    bot_id: String(row.bot_id),
    trigger: textOrNull(row.trigger),
    status: String(row.status),
    worker_conversation_id: textOrNull(row.worker_conversation_id),
    runtime_task_id: textOrNull(row.runtime_task_id),
    title: textOrNull(row.schedule_title) ?? '',
    started_at: intOrNull(row.started_at),
    completed_at: intOrNull(row.completed_at),
    turns: intOrNull(row.turns),
    cost: numberOrNull(row.cost),
    result: textOrNull(row.result) ?? '',
    error: textOrNull(row.error) ?? '',
    notified_at: intOrNull(row.notified_at),
    // D151 / D157 的三列（老库没跑过 migrateScheduledDelivery() 时是 `undefined`，按 NULL 处理）。
    scheduled_at: intOrNull(row.scheduled_at),
    skip_reason: textOrNull(row.skip_reason),
    woken_at: intOrNull(row.woken_at),
  }));
}

/** 步骤 3–5：建表 + 回填 + 索引 + 父链 + meta，单事务。失败整次 ROLLBACK 并抛 `WorkItemsWriteError`。 */
// ---------------------------------------------------------------- 表状态与守卫

interface LedgerState {
  workItemsExists: boolean;
  /** `null` = 没有 `work_ledger_meta`，或者有表没行（半截）。 */
  phase: 'backfilled' | 'cleaned' | null;
  metaRow: { tasksN: number; subagentN: number; routineN: number; migratedAt: number } | null;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) != null;
}

/** `CREATE TABLE` 里 `status` 那条 `CHECK (status IN (…))` 的枚举清单。 */
const STATUS_CHECK_LIST = /status\s+TEXT\s+NOT NULL\s+CHECK\s*\(\s*status\s+IN\s*\(([^)]*)\)/i;

/**
 * 库里已经存在的 `work_items` 是不是**旧 DDL**（`status` 的 `CHECK` 六值、没有 `skipped`）；是就返回旧的枚举清单。
 *
 * SQLite 改不了 `CHECK`，唯一的就地升级是「建新表 → 拷行 → DROP → RENAME」那套重建。本层**不做重建**，
 * 只认出来并让调用方报一条人能照做的错——理由：生产今天根本没有 `work_items`（`phase` 没有，第一次启动按新 DDL 建），
 * 会撞上这条的只有「用旧代码 apply 过的演练库」；在一个已有的 34 列表上搬行，搬错一列就是静默的数据错，
 * 这件事不该发生在启动 / 迁移这种一个人盯着的路径上。
 *
 * 表不在、或 `CHECK` 认不出（更老的 DDL / 手改过的）→ `null`：交给 `CHECK` 自己判，不替不认识的形状新加拒绝。
 */
export function staleStatusCheckOf(db: DatabaseSync): string | null {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'work_items'")
    .get() as { sql?: unknown } | undefined;
  if (row?.sql == null) return null;
  const match = STATUS_CHECK_LIST.exec(String(row.sql));
  if (match == null) return null;
  const list = match[1].trim();
  return /'skipped'/.test(list) ? null : list;
}

function ledgerState(db: DatabaseSync): LedgerState {
  const workItemsExists = tableExists(db, 'work_items');
  if (!tableExists(db, 'work_ledger_meta')) return { workItemsExists, phase: null, metaRow: null };
  const row = db
    .prepare('SELECT phase, tasks_n, subagent_n, routine_n, migrated_at FROM work_ledger_meta WHERE id = 1')
    .get() as Record<string, unknown> | undefined;
  if (row == null) return { workItemsExists, phase: null, metaRow: null };
  return {
    workItemsExists,
    phase: row.phase === 'cleaned' ? 'cleaned' : 'backfilled',
    metaRow: {
      tasksN: Number(row.tasks_n),
      subagentN: Number(row.subagent_n),
      routineN: Number(row.routine_n),
      migratedAt: Number(row.migrated_at),
    },
  };
}

function tableCounts(db: DatabaseSync): { byKind: Record<string, number>; byStatus: Record<string, number> } {
  const byKind: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  const kinds = db.prepare('SELECT kind, COUNT(*) AS n FROM work_items GROUP BY 1').all() as {
    kind: string;
    n: number;
  }[];
  for (const row of kinds) byKind[String(row.kind)] = Number(row.n);
  const statuses = db.prepare('SELECT status, COUNT(*) AS n FROM work_items GROUP BY 1').all() as {
    status: string;
    n: number;
  }[];
  for (const row of statuses) byStatus[String(row.status)] = Number(row.n);
  return { byKind, byStatus };
}

/** `id` 是主键：`ON CONFLICT DO NOTHING` 会把跨表撞上的那一行静默吃掉，所以先查（规格步骤 4）。 */
function assertNoIdCollision(...sources: readonly { id: string }[][]): void {
  const seen = new Map<string, number>();
  for (const rows of sources) for (const row of rows) seen.set(row.id, (seen.get(row.id) ?? 0) + 1);
  const collisions = [...seen].filter(([, count]) => count > 1).map(([id]) => id);
  if (collisions.length > 0) {
    throw new WorkItemsWriteError(
      'cross-table-id-collision',
      `三张源表里有同 id 的行（不改号，整次回滚）：${collisions.join(', ')}`,
      collisions,
    );
  }
}

/**
 * 源行 `status` 掉出七值（G-42）：`work_items.status` 的 `CHECK` 迟早会抛，但在写之前先查一遍，
 * 才能把**每一行**的 id 与值都列出来（映射层只抛第一条）。同一个文案在 CLI 里是「数据问题，不是脚本错误」。
 */
function assertStatusesInRange(...sources: readonly { table: string; rows: readonly { id: string; status: string }[] }[]): void {
  const details: string[] = [];
  const ids: string[] = [];
  for (const source of sources) {
    for (const row of source.rows) {
      if (WORK_ITEM_STATUSES.includes(row.status as WorkItemStatus)) continue;
      ids.push(row.id);
      details.push(`${source.table} ${row.id} status=${JSON.stringify(row.status)}`);
    }
  }
  if (details.length === 0) return;
  throw new WorkItemsWriteError(
    'out-of-range-status',
    `源数据有越界状态值（七值之外，共 ${details.length} 行）：${details.join('，')}`,
    ids,
    details,
  );
}

/** 重复检查打在映射之后的 `session_conversation_id` 上（规格 §2）：有行就整次回滚。 */
function assertNoDuplicateSessions(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT session_conversation_id AS session, COUNT(*) AS n
         FROM work_items WHERE session_conversation_id IS NOT NULL
         GROUP BY 1 HAVING COUNT(*) > 1`,
    )
    .all() as { session: string; n: number }[];
  if (rows.length > 0) {
    const ids = rows.map((row) => String(row.session));
    const detail = rows.map((row) => `${row.session}×${row.n}`).join(', ');
    throw new WorkItemsWriteError('duplicate-session', `映射之后仍有重复的执行会话（整次回滚）：${detail}`, ids);
  }
}

/** 规格步骤 5 #8：`continue_of` 悬空 → 中止。源表没有该列时映射出来就是 NULL，这里自然跳过。 */
function assertContinueOfKnown(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT w.id AS id, w.continue_of AS continue_of
         FROM work_items AS w
        WHERE w.continue_of IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM work_items AS p WHERE p.id = w.continue_of)`,
    )
    .all() as { id: string; continue_of: string }[];
  if (rows.length > 0) {
    const detail = rows.map((row) => `${row.id}→${row.continue_of}`).join(', ');
    throw new WorkItemsWriteError(
      'dangling-continue-of',
      `continue_of 指向不存在的行（整次回滚）：${detail}`,
      rows.map((row) => String(row.id)),
    );
  }
}

/** 父链解析结果：挂上的边、条数，以及只进报告的清单（规格 §8.2）。 */
export interface ParentResolutionResult {
  parentOf: Map<string, string>;
  resolved: number;
  report: ParentReport[];
}

/**
 * 把 `resolveParent` 跑到全部行上：`ambiguous` / `cycle` → 抛 `WorkItemsWriteError`（整次回滚），
 * `missing` / `broken-chain` → 只进报告。单独一个函数是为了能在重复集合不成立时直接单测这两条分支。
 *
 * `depthOf` 只对 `tasks` 有值：`depth>1` 父对不上算 `broken-chain`，否则 `missing`。
 */
export function resolveWorkItemParents(
  items: readonly WorkItem[],
  refs: readonly WorkItemRef[],
  depthOf: ReadonlyMap<string, number> = new Map(),
): ParentResolutionResult {
  const parentOf = new Map<string, string>();
  const report: ParentReport[] = [];
  for (const item of items) {
    const origin = item.origin_conversation_id;
    if (origin == null) continue;
    const resolution = resolveParent(
      { id: item.id, from_conversation_id: origin, depth: depthOf.get(item.id) },
      { workItems: refs },
    );
    if (resolution.reason === 'ambiguous') {
      throw new WorkItemsWriteError(
        'parent-ambiguous',
        `来源会话对上多行，不挑一行当父（整次回滚）：${item.id} ← ${origin}`,
        [item.id],
      );
    }
    if (resolution.reason === 'cycle') {
      throw new WorkItemsWriteError('parent-cycle', `父链绕回本行（整次回滚）：${item.id}`, [item.id]);
    }
    if (resolution.reason === 'missing' || resolution.reason === 'broken-chain') {
      report.push({ workItemId: item.id, reason: resolution.reason, origin });
      continue;
    }
    if (resolution.parentWorkItemId != null) parentOf.set(item.id, resolution.parentWorkItemId);
  }
  return { parentOf, resolved: parentOf.size, report };
}

/**
 * 步骤 3–5：建表 + 回填 + 索引 + 父链 + meta，单事务。失败整次 ROLLBACK 并抛 `WorkItemsWriteError`。
 *
 * 调用方给的连接必须**不在事务里**（自己 `BEGIN IMMEDIATE`）；`openDb()` 之后的裸连接就行。
 * `phase='cleaned'` 时当成功返回（`alreadyCleaned`），`work_items` 在但 meta 没行时拒绝（半截，不补插）。
 */
export function backfillWorkItems(db: DatabaseSync, options: BackfillOptions = {}): BackfillResult {
  const now = options.now ?? Date.now;
  const before = ledgerState(db);
  // 步骤 7 之后：`--apply` 当成功返回，什么都不写（规格 §3）。
  if (before.phase === 'cleaned') {
    const meta = before.metaRow;
    return {
      inserted: 0,
      unchanged: 0,
      counts: before.workItemsExists ? tableCounts(db) : { byKind: {}, byStatus: {} },
      parents: { resolved: 0, report: [] },
      meta: {
        phase: 'cleaned',
        tasksN: meta?.tasksN ?? 0,
        subagentN: meta?.subagentN ?? 0,
        routineN: meta?.routineN ?? 0,
        migratedAt: meta?.migratedAt ?? 0,
        written: false,
        refreshed: false,
      },
      alreadyCleaned: true,
      rolledBack: false,
    };
  }
  // 有表但没有 meta 行 = 半截，人来 DROP 或恢复备份，不补插（规格 §3）。
  if (before.workItemsExists && before.phase == null) {
    throw new WorkItemsWriteError(
      'half-migrated',
      'work_items 在但 work_ledger_meta 没有 phase 行：半截迁移，先 DROP 新表或恢复备份，不补插',
    );
  }
  // 写之前先看 `CHECK`：旧 DDL 建出来的表收不了 `skipped`，而 `INSERT` 只给一句
  // `CHECK constraint failed: work_items`，看不出是表旧还是数据脏（G-42 的预检也管不到表形状）。
  // 放在上面两个早返回之后：半截 / 已清理各有自己的诊断，不要被这条盖掉。
  const staleStatusCheck = staleStatusCheckOf(db);
  if (staleStatusCheck != null) {
    throw new WorkItemsWriteError(
      'stale-status-check',
      `work_items 是旧 DDL（status 的 CHECK 还是六值：${staleStatusCheck}），skipped 行写不进去；`
        + 'SQLite 改不了 CHECK，本次没有写库：先 DROP TABLE work_items; DROP TABLE work_ledger_meta; 再重跑（步骤 1–5 会按新 DDL 重建账本）',
    );
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    createWorkItemsSchema(db);

    // 事务内读源行：与回填看到的是同一个快照。
    const taskRows = readTaskRows(db);
    const subagentRows = readSubagentRows(db);
    const runRows = readScheduledRunRows(db);
    // G-42：越界状态值是数据问题。先查一遍，好把每一行的 id 与值都列出来（整次回滚，退出码不变）。
    assertStatusesInRange(
      { table: 'tasks', rows: taskRows },
      { table: 'subagent_runs', rows: subagentRows },
      { table: 'scheduled_task_runs', rows: runRows },
    );
    assertNoIdCollision(taskRows, subagentRows, runRows);

    const duplicates = duplicateConversations(taskRows);
    const mapped: WorkItem[] = [
      ...taskRows.map((row) => mapTaskToWorkItem(row, { duplicateConversationIds: duplicates })),
      ...subagentRows.map((row) => mapSubagentRunToWorkItem(row)),
      ...runRows.map((row) => mapScheduledRunToWorkItem(row)),
    ];

    // 幂等：只 INSERT，没有 UPDATE 路径。第二遍 `changes = 0`，`updated_at` 动不了。
    const insert = db.prepare(
      `INSERT INTO work_items (${WORK_ITEM_COLUMNS.join(', ')})
       VALUES (${WORK_ITEM_COLUMNS.map(() => '?').join(', ')})
       ON CONFLICT(id) DO NOTHING`,
    );
    let inserted = 0;
    for (const item of mapped) {
      const record = item as unknown as Record<string, string | number | null>;
      const values = WORK_ITEM_COLUMNS.map((column) => record[column]);
      inserted += Number(insert.run(...values).changes ?? 0);
    }

    // 先拒绝重复的执行会话，再填父（规格 §2）。
    assertNoDuplicateSessions(db);

    const depthOf = new Map<string, number>();
    for (const row of taskRows) depthOf.set(row.id, row.depth ?? 1);
    const refs = (
      db
        .prepare(
          'SELECT id, origin_conversation_id AS origin, session_conversation_id AS session FROM work_items',
        )
        .all() as { id: string; origin: string | null; session: string | null }[]
    ).map((row) => ({
      id: String(row.id),
      origin_conversation_id: textOrNull(row.origin),
      session_conversation_id: textOrNull(row.session),
    }));

    const setParent = db.prepare(
      'UPDATE work_items SET parent_work_id = ? WHERE id = ? AND parent_work_id IS NOT ?',
    );
    // 先拒绝重复的执行会话，再填父（规格 §2）；ambiguous / cycle 在这里抛，整次回滚。
    const parents = resolveWorkItemParents(mapped, refs, depthOf);
    for (const [id, parentId] of parents.parentOf) setParent.run(parentId, id, parentId);

    assertContinueOfKnown(db);

    const migratedAt = Math.max(
      now(),
      // 补插的行可能带比时钟更新的时间（回滚期间写下的行、或时钟偏了），
      // 不把它们算进 `migrated_at`，`--cleanup` 的新行闸会永远认为「源表比迁移新」。
      ...taskRows.map((row) => row.updated_at ?? 0),
      ...subagentRows.map((row) => row.updated_at ?? 0),
      ...runRows.map((row) => row.completed_at ?? row.started_at ?? 0),
    );
    const metaWrite = db
      .prepare(
        `INSERT INTO work_ledger_meta (id, phase, tasks_n, subagent_n, routine_n, migrated_at)
         VALUES (1, 'backfilled', ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(taskRows.length, subagentRows.length, runRows.length, migratedAt);
    const written = Number(metaWrite.changes ?? 0) > 0;
    // 补插（`--apply` 在 `phase='backfilled'` 之后又跑了）：只在新行真的进来时刷新指纹与 `migrated_at`。
    // 一遍空跑的 `--apply` 仍然一个字节都不写（runbook 的「双跑幂等」靠这条）。
    let refreshed = false;
    if (options.refreshMeta === true && !written && inserted > 0) {
      db.prepare(
        `UPDATE work_ledger_meta SET tasks_n = ?, subagent_n = ?, routine_n = ?, migrated_at = ? WHERE id = 1`,
      ).run(taskRows.length, subagentRows.length, runRows.length, migratedAt);
      refreshed = true;
    }
    // 步骤 5 的对账钩子：放在 meta 之后是为了让它能读到本次的 `phase`；不符时整次 ROLLBACK，meta 一起退。
    options.verify?.(db);
    const metaRow = ledgerState(db).metaRow;

    const counts = tableCounts(db);
    if (options.dryRun === true) db.exec('ROLLBACK');
    else db.exec('COMMIT');
    return {
      inserted,
      unchanged: mapped.length - inserted,
      counts,
      parents: { resolved: parents.resolved, report: parents.report },
      meta: {
        phase: 'backfilled',
        tasksN: metaRow?.tasksN ?? taskRows.length,
        subagentN: metaRow?.subagentN ?? subagentRows.length,
        routineN: metaRow?.routineN ?? runRows.length,
        migratedAt: metaRow?.migratedAt ?? migratedAt,
        written,
        refreshed,
      },
      alreadyCleaned: false,
      rolledBack: options.dryRun === true,
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * 步骤 7：`DROP` 旧三表 + `phase='cleaned'`，单事务。
 *
 * **只写函数**：不做 CLI 入口、不进启动路径。调用方（下一单的 `--cleanup`）先自己跑一遍
 * {@link backfillWorkItems}（规格步骤 7 的前置「步骤 5 再通过」），这里只查 `phase` 并删表。
 * `scheduled_tasks` / `approvals` / `audit` 一行不动；`work_items` 也不动。
 * `phase='cleaned'` 时当成功返回（幂等）；没跑过回填就拒绝——删了就回不来了。
 */
export function dropLegacyTables(db: DatabaseSync): DropResult {
  const state = ledgerState(db);
  if (state.phase === 'cleaned') return { dropped: [], alreadyCleaned: true };
  if (!tableExists(db, 'work_ledger_meta')) {
    throw new WorkItemsWriteError(
      'not-backfilled',
      '没有 work_ledger_meta：先跑回填（--apply）再清理；步骤 7 是唯一不可回滚点，不能单独做',
    );
  }
  if (state.phase == null) {
    throw new WorkItemsWriteError('no-meta-row', 'work_ledger_meta 没有 id = 1 的行：半截迁移，人来 DROP 或恢复备份');
  }

  const existing = LEGACY_TABLES.filter((name) => tableExists(db, name));
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const name of existing) db.exec(`DROP TABLE ${name}`);
    db.prepare("UPDATE work_ledger_meta SET phase = 'cleaned' WHERE id = 1").run();
    db.exec('COMMIT');
    return { dropped: existing, alreadyCleaned: false };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
