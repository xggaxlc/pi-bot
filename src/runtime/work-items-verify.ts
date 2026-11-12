/**
 * 步骤 5 对账（C1-f 后段）：`work_items` 对旧三表 / `work_ledger_meta` 的九项核对 + 一项只报告
 * （`status='skipped'` 与 `skip_reason` 的对应）。
 *
 * 规格：`docs/archive/refactor/01-spec-workitems-migration.md` §3 步骤 5。这一层**只读、不写**：
 * `--verify-only` 直接用它；`--apply` 把它挂在写层的提交前钩子上（不符就整次 ROLLBACK）；
 * `--cleanup` 把它当前置（规格步骤 7 的「步骤 5 再通过」）。
 *
 * 两种口径（{@link VerifyScope}）：`--apply` / `--dry-run` / `--verify-only` / 启动闸门问的是「迁移时刻对不对」，
 * 双向比；`--cleanup` 问的只有一件事——**旧三表的每一行还在不在 `work_items` 里（按 `id` + `kind`）**
 * （G-54：切换后 `work_items` 只会长，双向比会让步骤 7 永远跑不动；G-57：切换后被改过的旧行不是迁移错）。
 *
 * 中止级（`problems`，调用方给退出码 4 / 6）：行数、id 集合（migration 口径双向 / cleanup 口径单向且按
 * `(id, kind)`）、status 分布（**只 migration 口径**）、父链悬空 / 环、`continue_of` 悬空、映射之后仍重复的
 * 执行会话、源行 `task_conversation_id = conversation_id` 却留了执行会话、缺 `work_items` / 缺
 * `work_ledger_meta`、C1-f2 §3.1 的五列与源行不一致（**只 migration 口径**；cleanup 口径下它只进
 * 「跳过 N 行」那条注，见 {@link VerifyResult.report}.cleanupDrift）。
 *
 * 只进报告（`report`，不中止）：`depth` 与父链条数不一致（源行 `depth>1` 的父常常已经不在了）、
 * `schedule_id` 悬空（计划可删，运行历史还在）、`approvals.task_id` / `audit.task_id` 指向没人认识的行、
 * `status='skipped'` 与 `skip_reason` 不自洽（见 {@link verifyWorkItems} 第 11 项）。
 *
 * 清理之后（`phase='cleaned'`，三张旧表已 DROP）**旧表不存在 = 这一半校验通过**（D214）：原来「行数改与
 * `work_ledger_meta` 三个指纹比」在 cleaned 相位上是永久的假红——账本会继续新增（切换后新派单）也被保留窗口
 * 剪小（`pruneRoutineRows()`），指纹是回填那一刻的死数，两个方向都在动。现在只写一条注
 * 「旧三表已删除，无源可比」，剩下的结构检查（父链 / `continue_of` / 重复会话）照旧跑。
 *
 * 裁剪缺口（{@link VerifyResult.report}.prunedSource，cleanup 口径，D214）：`pruneRoutineRows()` 只剪
 * `work_items`、不剪旧表，所以「源表比账本多 N 行」随每次重启变大，且**多出来的行逐行可解释**（该计划保留窗口
 * 之外的那批）。默认仍然拒绝（真漏迁也长这样）；`--allow-pruned-source=N` 显式带数目才放行，N 对不上照样拒绝。
 */
import type { DatabaseSync } from 'node:sqlite';

/** 每张表进报告的 id 上限；按 `created_at` 取头尾（规格步骤 5「抽样只进报告」）。 */
export const VERIFY_SAMPLE_LIMIT = 20;

export type VerifyProblemCode =
  | 'no-work-items-table'
  | 'no-meta'
  | 'row-count'
  | 'id-set'
  | 'status-count'
  | 'dangling-parent'
  | 'parent-cycle'
  | 'dangling-continue-of'
  | 'duplicate-session'
  | 'dm-session-not-null'
  /** C1-f2 §3.1 的五列与源行不一致：回填没抄全，切读之后“继续” / 槽位会错（中止级）。 */
  | 'five-column';

export interface VerifyProblem {
  code: VerifyProblemCode;
  /** 人读的一句话：哪一项、差在哪。 */
  message: string;
  /** 涉及的 id；能列尽列，长清单由调用方截断。 */
  ids: string[];
}

/** 三张源表的行数指纹。`work_ledger_meta` 存的也是这三个数。 */
export interface VerifySourceCounts {
  tasks: number;
  subagents: number;
  runs: number;
}

export interface VerifyDepthMismatch {
  id: string;
  /** 源表 `tasks.depth`。 */
  sourceDepth: number;
  /** `parent_work_id` 边数 + 1；父为 NULL 时是 1。 */
  chainDepth: number;
}

/**
 * 源表里「比 `work_items` 多出来」的一行（cleanup 口径）。逐行打给人看：表名 + 主键 + 一个能认出这行的字段。
 * 真实来源只有一种——`pruneRoutineRows()` 按「每计划每池 50 行」把 `work_items` 剪掉，旧表冻结不剪（D214）。
 */
export interface PrunedSourceRow {
  table: 'tasks' | 'subagent_runs' | 'scheduled_task_runs';
  /** `work_items` 那一侧的 kind。 */
  kind: 'assignment' | 'subagent' | 'routine_run';
  /** 主键（源表的 `id`，与 `work_items.id` 同一个写法）。 */
  id: string;
  /** 能认出这行的字段，已格式化：工单 / 分身给标题 + Bot + 状态，定时运行给计划 + 触发 + 开始时间。 */
  label: string;
}

export interface VerifyResult {
  ok: boolean;
  problems: VerifyProblem[];
  /** `work_ledger_meta.phase`；`null` = 没有该表或没有 `id = 1` 行。 */
  phase: 'backfilled' | 'cleaned' | null;
  counts: {
    /** 源表还在时是实测行数；已清理（表不在）为 `null`。 */
    source: VerifySourceCounts | null;
    meta: VerifySourceCounts | null;
    /** `work_items` 按 `kind` 的行数。 */
    workItems: Record<string, number>;
  };
  statusCounts: {
    /** 源表还在时按 `kind` 分组（`assignment` / `subagent` / `routine_run`）。 */
    source: Record<string, Record<string, number>> | null;
    workItems: Record<string, Record<string, number>>;
  };
  report: {
    depth: VerifyDepthMismatch[];
    danglingScheduleId: { id: string; scheduleId: string }[];
    danglingTaskRefs: { table: 'approvals' | 'audit'; id: string; taskId: string }[];
    /** 每张表最多 {@link VERIFY_SAMPLE_LIMIT} 个 id，按 `created_at` 头尾各一半。 */
    samples: { table: string; ids: string[] }[];
    /**
     * `status='skipped'` 与 `skip_reason` 不自洽的行（第 11 项，只报告）。
     * 两个方向都算：`skipped` 没带原因、非 `skipped` 却带了原因。
     */
    skipReasonInconsistent: {
      id: string;
      status: string;
      skipReason: string | null;
      problem: 'skipped-without-reason' | 'reason-without-skipped';
    }[];
    /**
     * cleanup 口径下「不比」的漂移行（G-57）：两侧都有的 migrated 行里，`status` / §3.1 五列已经对不上的那些。
     * 它们不是中止级（切换后被改过是常态），只用来写日志让别人在步骤 7 当天看得出「对账放过了几行真改动」。
     * `rows` 去重（同一行可能 status 与五列都漂），`migration` 口径下永远是 `null`（那里是要中止的 `problems`）。
     */
    cleanupDrift: { rows: number; status: number; fiveColumn: number } | null;
    /**
     * cleanup 口径下「源表有、`work_items` 没有」的行，**逐行**（D214）。为空不代表没缺口——`migration` 口径
     * 下永远是空数组（那里双向比，差额在 `problems` 的 `row-count` / `id-set` 里）；cleanup 口径下无论放不放行
     * 都收在这里，好让调用方逐行打出来。
     */
    prunedSource: PrunedSourceRow[];
    /** 跳过了哪几项、为什么（源表已清理等）。 */
    notes: string[];
  };
}

/**
 * 对账口径。
 *
 * - `migration`（默认）：**迁移时刻**对不对——源表与 `work_items` 双向 id 集合相等、逐状态计数相等、
 *   行数相等。`--apply` / `--dry-run` 的提交前钩子、`--verify-only`、启动闸门都用它（这几处库里还没有
 *   「切换后新写的行」，双向才是对的判据）。
 * - `cleanup`：**切换之后、DROP 之前**——只有一条判据：源表的每一行都还在 `work_items` 里，按
 *   `(id, kind)` 两个键认（三张源表的 id 空间不共享，只比 id 会把跨 kind 的碰撞当成存在）。**不比**
 *   status / `resume_round` / `scheduled_at` / `skip_reason` / `woken_at`（G-57）：迁移时刻对不对在
 *   `--apply` 那一刻已经双向验过；之后再比，只会把切换后正常发生的变更（对旧工单点「继续」、旧定时任务
 *   写槽位、新写口推进同一行）误判成错误——而步骤 7 当天没有「改代码走后门」这条路。`--cleanup` 的前置
 *   用它（G-54 / G-57）。缺口（源表比账本多出来的行）默认仍然中止；`--allow-pruned-source=N`
 *   （{@link VerifyOptions}）是唯一的放行口。
 */
export type VerifyScope = 'migration' | 'cleanup';

export interface VerifyOptions {
  /** 默认 `migration`，语义见 {@link VerifyScope}。 */
  scope?: VerifyScope;
  /**
   * `--allow-pruned-source=<N>`：cleanup 口径下允许「源表比 `work_items` 多 N 行」（D214）。
   *
   * 只有一种缺口是可解释的：`pruneRoutineRows()` 按「每计划每池 50 行」剪掉的那些 `routine_run`（旧表冻结不剪，
   * 所以缺口随重启变大）。真漏迁长着一模一样的形状，所以**必须显式带数目**，不带 / 数字对不上都照旧拒绝。
   * `N = 0` 与「参数没给」是两件事：前者要求「确实没有缺口」，后者是「没放行」。
   */
  allowPrunedSource?: number;
}

/** 对账用的错误：写层/CLI 的提交前钩子用它把「不符」和「写失败」分开。 */
export class WorkItemsVerifyError extends Error {
  readonly problems: readonly VerifyProblem[];

  constructor(problems: readonly VerifyProblem[]) {
    super(`步骤 5 对账不符（${problems.length} 项）：${problems.map((item) => item.message).join('；')}`);
    this.name = 'WorkItemsVerifyError';
    this.problems = problems;
  }
}

/** `SELECT id, status, … FROM <table>` 的最通用形状：三张源表都只用到 `id` / `status`。 */
interface SourceRow {
  id: string;
  status: string;
  depth?: number | null;
  createdAt?: number | null;
}

interface WorkItemRow {
  id: string;
  kind: string;
  status: string;
  parentWorkId: string | null;
  scheduleId: string | null;
  continueOf: string | null;
  sessionConversationId: string | null;
  /** C1-f2 §3.1 的五列，原样从 `work_items` 读出（比较前两边走同一个 `normalizeFiveColumn`）。 */
  failureReason: unknown;
  resumeRound: unknown;
  scheduledAt: unknown;
  skipReason: unknown;
  wokenAt: unknown;
}

/** C1-f2 §3.1 的五列。 */
const FIVE_COLUMNS = ['failure_reason', 'resume_round', 'scheduled_at', 'skip_reason', 'woken_at'] as const;
type FiveColumn = (typeof FIVE_COLUMNS)[number];

/** 源表没有这一列时 `work_items` 里的期望值（建表默认值）。 */
const FIVE_COLUMN_DEFAULTS: Record<FiveColumn, string | number | null> = {
  failure_reason: '',
  resume_round: 0,
  scheduled_at: null,
  skip_reason: null,
  woken_at: null,
};

/**
 * 五列的规范形态：文本 `null → ''`、整数 `null → 0`（仅 `resume_round`）、其余 `null` 保留。
 * 源侧与新表侧都走这一个函数，免得 `'30'` 与 `30` 被当成不一致；`skip_reason` 不在两值里就当没有
 * （与 `toScheduledTaskRun()` / 映射层同一个口径）。
 */
function normalizeFiveColumn(column: FiveColumn, value: unknown): string | number | null {
  switch (column) {
    case 'failure_reason':
      return value === null || value === undefined ? '' : String(value);
    case 'resume_round':
      return value === null || value === undefined ? 0 : Number(value);
    case 'skip_reason':
      return value === 'overlap' || value === 'restart-miss' ? value : null;
    case 'scheduled_at':
    case 'woken_at':
      return value === null || value === undefined ? null : Number(value);
  }
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) != null;
}

/** `work_ledger_meta` 的一行；`null` = 表不在或没有 `id = 1`（半截迁移）。 */
export interface LedgerMeta {
  phase: 'backfilled' | 'cleaned';
  tasks: number;
  subagents: number;
  runs: number;
  /** 上次把账本与源表对齐的时间（毫秒）；`--cleanup` 的新行闸拿它当水线。 */
  migratedAt: number;
}

/** 读 meta；只读连接也能用。 */
export function readLedgerMeta(db: DatabaseSync): LedgerMeta | null {
  if (!tableExists(db, 'work_ledger_meta')) return null;
  const row = db
    .prepare('SELECT phase, tasks_n, subagent_n, routine_n, migrated_at FROM work_ledger_meta WHERE id = 1')
    .get() as unknown as Record<string, unknown> | undefined;
  if (row == null) return null;
  return {
    phase: row.phase === 'cleaned' ? 'cleaned' : 'backfilled',
    tasks: Number(row.tasks_n),
    subagents: Number(row.subagent_n),
    runs: Number(row.routine_n),
    migratedAt: Number(row.migrated_at),
  };
}

export interface SourceWatermarkRow {
  table: string;
  /** 这一表里最晚的时间（`tasks.updated_at` / `subagent_runs.updated_at` / 运行的 `COALESCE(completed_at, started_at)`）。 */
  latest: number | null;
}

/**
 * 三张源表的水线（`--cleanup` 的新行闸用）：表已删就是 `latest = null`。
 * 用「最新一行的写入时间」而不是行数：回滚到旧代码再切回来，旧表里会多出**新**行，但不一定多到能看出来。
 */
export function sourceWatermark(db: DatabaseSync): SourceWatermarkRow[] {
  const max = (sql: string): number | null => {
    const row = db.prepare(sql).get() as unknown as { v: unknown } | undefined;
    return row?.v == null ? null : Number(row.v);
  };
  return [
    { table: 'tasks', latest: tableExists(db, 'tasks') ? max('SELECT MAX(updated_at) AS v FROM tasks') : null },
    {
      table: 'subagent_runs',
      latest: tableExists(db, 'subagent_runs') ? max('SELECT MAX(updated_at) AS v FROM subagent_runs') : null,
    },
    {
      table: 'scheduled_task_runs',
      latest: tableExists(db, 'scheduled_task_runs')
        ? max('SELECT MAX(COALESCE(completed_at, started_at)) AS v FROM scheduled_task_runs')
        : null,
    },
  ];
}

/** 导出给 CLI / 启动闸门：判断「旧表 / 新表还在不在」是几种模式共用的第一个问题。 */
export { tableExists as workItemsTableExists, tableExists as ledgerTableExists };

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** 源表不在（老库没跑过 C1-e、或已被 `--cleanup` 删掉）就是 `null`，不当成空表。 */
function readSource(db: DatabaseSync, table: string, extra = ''): SourceRow[] | null {
  if (!tableExists(db, table)) return null;
  const rows = db
    .prepare(`SELECT id, status${extra} FROM ${table}`)
    .all() as unknown as Record<string, unknown>[];
  return rows.map((row) => ({
    id: String(row.id),
    status: String(row.status),
    depth: row.depth === undefined ? undefined : Number(row.depth),
    createdAt: row.created_at === undefined ? undefined : Number(row.created_at),
  }));
}

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

function statusCountsOf(rows: readonly SourceRow[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) bump(counts, row.status);
  return counts;
}

/** 头尾各一半；源行少于上限就全给。`sort` 只为了报告稳定。 */
function sampleOf(rows: readonly SourceRow[]): string[] {
  const sorted = [...rows].sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0) || left.id.localeCompare(right.id));
  if (sorted.length <= VERIFY_SAMPLE_LIMIT) return sorted.map((row) => row.id);
  const head = Math.ceil(VERIFY_SAMPLE_LIMIT / 2);
  const tail = VERIFY_SAMPLE_LIMIT - head;
  return [...sorted.slice(0, head), ...sorted.slice(-tail)].map((row) => row.id);
}

/** `2026-11-12 03:25:53 UTC`：与 CLI 的 `iso()` 同一个格式（别只改其中一处）。 */
function isoUtc(value: unknown): string {
  const ms = Number(value);
  if (!Number.isFinite(ms)) return 'n/a';
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', ' UTC');
}

/**
 * 缺口清单里的「一个能认出这行的字段」（D214）。刻意只读一行、只取几个短字段：
 * 人拿它回原始表 `SELECT` 就能对上是哪条，不需要把整行历史搬进日志。
 */
function describeSourceRow(
  db: DatabaseSync,
  table: PrunedSourceRow['table'],
  id: string,
): string {
  const one = (sql: string): Record<string, unknown> | undefined =>
    db.prepare(sql).get(id) as unknown as Record<string, unknown> | undefined;
  if (table === 'scheduled_task_runs') {
    const row = one(
      'SELECT schedule_id AS scheduleId, bot_id AS botId, trigger, status, started_at AS startedAt FROM scheduled_task_runs WHERE id = ?',
    );
    if (row == null) return '（源行读不到）';
    return `schedule_id=${String(row.scheduleId)} bot_id=${String(row.botId)} trigger=${String(row.trigger)} started_at=${isoUtc(row.startedAt)} status=${String(row.status)}`;
  }
  const row =
    table === 'tasks'
      ? one('SELECT title, to_bot_id AS botId, status, created_at AS createdAt FROM tasks WHERE id = ?')
      : one('SELECT title, bot_id AS botId, status, created_at AS createdAt FROM subagent_runs WHERE id = ?');
  if (row == null) return '（源行读不到）';
  return `title=${JSON.stringify(String(row.title))} bot_id=${String(row.botId)} status=${String(row.status)} created_at=${isoUtc(row.createdAt)}`;
}

function columnNamesOf(db: DatabaseSync, table: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: unknown }[]).map((row) => String(row.name)),
  );
}

/** `work_items` 那一侧的五列，已归一化，可直接与源行比。 */
function fiveColumnValuesOf(item: WorkItemRow): Record<FiveColumn, string | number | null> {
  return {
    failure_reason: normalizeFiveColumn('failure_reason', item.failureReason),
    resume_round: normalizeFiveColumn('resume_round', item.resumeRound),
    scheduled_at: normalizeFiveColumn('scheduled_at', item.scheduledAt),
    skip_reason: normalizeFiveColumn('skip_reason', item.skipReason),
    woken_at: normalizeFiveColumn('woken_at', item.wokenAt),
  };
}

/** 一处不一致。`source` / `target` 是归一化之后的形态，报告里能直接看出差在哪。 */
export interface FiveColumnMismatch {
  id: string;
  column: FiveColumn;
  source: string | number | null;
  target: string | number | null;
}

/**
 * C1-f2 §3.1 的五列：源表 → `work_items` 逐行一致。**不一致就是步骤 5 失败**（exit 4），不只进报告：
 * 回填漏了 `resume_round` 会把已经续过的轮次从 0 再计，漏了 `scheduled_at` 会让同一槽位重跑。
 *
 * 比法：源表有这一列就用源行的值，没这一列就用建表默认值（分身恒 `''` / 0 / NULL）。
 * id 只在一侧的行不在这里报——那是 `id-set` 的事。
 */
function fiveColumnMismatches(db: DatabaseSync, items: ReadonlyMap<string, WorkItemRow>): FiveColumnMismatch[] {
  const mismatches: FiveColumnMismatch[] = [];
  const sources = [
    { table: 'tasks', kind: 'assignment' },
    { table: 'subagent_runs', kind: 'subagent' },
    { table: 'scheduled_task_runs', kind: 'routine_run' },
  ] as const;
  for (const source of sources) {
    if (!tableExists(db, source.table)) continue;
    const columns = columnNamesOf(db, source.table);
    const present = FIVE_COLUMNS.filter((column) => columns.has(column));
    const rows = db
      .prepare(`SELECT id${present.map((column) => `, ${column}`).join('')} FROM ${source.table}`)
      .all() as unknown as Record<string, unknown>[];
    for (const row of rows) {
      const item = items.get(String(row.id));
      if (item == null || item.kind !== source.kind) continue;
      const target = fiveColumnValuesOf(item);
      for (const column of FIVE_COLUMNS) {
        const expected = columns.has(column)
          ? normalizeFiveColumn(column, row[column])
          : FIVE_COLUMN_DEFAULTS[column];
        if (expected !== target[column]) {
          mismatches.push({ id: item.id, column, source: expected, target: target[column] });
        }
      }
    }
  }
  return mismatches;
}

/**
 * 步骤 5 的九项核对。只读：连接可以来自 `openDb(botDb, { readOnly: true })`。
 *
 * 调用方不用自己判 `ok` 之外的细节——`problems` 非空就是「对账不符」，`report` 里是可以带着往前走的清单。
 *
 * `options.scope` 只改「行数 / id 集合 / status 分布 / §3.1 五列」这四项的比法（见 {@link VerifyScope}）：
 * 其余七项（父链悬空与环、`continue_of`、重复会话、DM 会话没置空…）在两种口径下完全一样——它们判的是
 * **行本身自洽**，与「新表多不多行」无关，放宽它们就等于漏掉真问题。五列是例外（G-57）：它比的是**可变列**，
 * 切换之后本来就该变，所以 cleanup 口径下只计数、不中止。
 */
export function verifyWorkItems(db: DatabaseSync, options: VerifyOptions = {}): VerifyResult {
  const scope: VerifyScope = options.scope ?? 'migration';
  const problems: VerifyProblem[] = [];
  const notes: string[] = [];
  const report: VerifyResult['report'] = {
    depth: [],
    danglingScheduleId: [],
    danglingTaskRefs: [],
    samples: [],
    skipReasonInconsistent: [],
    cleanupDrift: null,
    prunedSource: [],
    notes,
  };
  const empty: VerifyResult = {
    ok: false,
    problems,
    phase: null,
    counts: { source: null, meta: null, workItems: {} },
    statusCounts: { source: null, workItems: {} },
    report,
  };

  if (scope === 'cleanup') {
    notes.push(
      'cleanup 口径：只验「源表每一行都还在 work_items 里（按 id + kind）」；不比 status / resume_round / '
        + '定时槽位列——迁移时刻对不对在 --apply 那一刻已经双向验过（G-57）',
    );
  }

  if (!tableExists(db, 'work_items')) {
    problems.push({
      code: 'no-work-items-table',
      message: 'work_items 不存在：还没跑 --apply（或已被回滚），没有可对账的目标',
      ids: [],
    });
    return empty;
  }

  const meta = readLedgerMeta(db);
  const phase: VerifyResult['phase'] = meta == null ? null : meta.phase;
  if (meta == null) {
    problems.push({
      code: 'no-meta',
      message: 'work_ledger_meta 没有 id = 1 的行：半截迁移，对账无从建立',
      ids: [],
    });
  }
  const metaCounts: VerifySourceCounts | null =
    meta == null ? null : { tasks: meta.tasks, subagents: meta.subagents, runs: meta.runs };

  // ---- 新表：一次读全（本表是「一切以它为准」的那一侧，不再逐项查 SQL）
  const itemRows = db
    .prepare(
      `SELECT id, kind, status, parent_work_id AS parent, schedule_id AS schedule,
              continue_of AS continueOf, session_conversation_id AS session,
              failure_reason AS failureReason, resume_round AS resumeRound,
              scheduled_at AS scheduledAt, skip_reason AS skipReason, woken_at AS wokenAt
         FROM work_items`,
    )
    .all() as unknown as Record<string, unknown>[];
  const items: WorkItemRow[] = itemRows.map((row) => ({
    id: String(row.id),
    kind: String(row.kind),
    status: String(row.status),
    parentWorkId: textOrNull(row.parent),
    scheduleId: textOrNull(row.schedule),
    continueOf: textOrNull(row.continueOf),
    sessionConversationId: textOrNull(row.session),
    failureReason: row.failureReason,
    resumeRound: row.resumeRound,
    scheduledAt: row.scheduledAt,
    skipReason: row.skipReason,
    wokenAt: row.wokenAt,
  }));
  const itemById = new Map(items.map((item) => [item.id, item]));
  const ids = new Set(itemById.keys());

  const byKind: Record<string, number> = {};
  const workStatus: Record<string, Record<string, number>> = {};
  for (const item of items) {
    bump(byKind, item.kind);
    const bucket = workStatus[item.kind] ?? (workStatus[item.kind] = {});
    bump(bucket, item.status);
  }

  // ---- 源表：不在就是已清理（不是空表）
  const tasks = readSource(db, 'tasks', ', depth, created_at');
  const subagents = readSource(db, 'subagent_runs', ', created_at');
  const runs = readSource(db, 'scheduled_task_runs', ', started_at AS created_at');
  const source: VerifySourceCounts | null =
    tasks && subagents && runs
      ? { tasks: tasks.length, subagents: subagents.length, runs: runs.length }
      : null;

  const sources = [
    { kind: 'assignment', table: 'tasks', rows: tasks },
    { kind: 'subagent', table: 'subagent_runs', rows: subagents },
    { kind: 'routine_run', table: 'scheduled_task_runs', rows: runs },
  ] as const;

  // D214（P2）：旧三表全不在 = 已跑过 `--cleanup`，**无源可比**，这一半直接算过。
  const allSourceTablesGone = tasks == null && subagents == null && runs == null;
  if (allSourceTablesGone) {
    notes.push(
      `旧三表已删除，无源可比：跳过行数 / id 集合 / status 分布 / 五列，只查 work_items 自身的形状（phase=${phase ?? 'null'}）`,
    );
  }

  // ---- 1 / 2 / 3：行数、id 集合、status 分布（比法取决于口径，见 VerifyScope）
  // cleanup 口径下只累计「哪几行的 status 已经对不上」（G-57）：不中止，但要能写进日志。
  const driftedStatusIds = new Set<string>();
  // cleanup 口径下「源表有、work_items 没有」的行（D214）：先收着，循环完了才知道总数（`--allow-pruned-source` 的 N 是总数）。
  const prunedRows: PrunedSourceRow[] = [];
  const gapByTable: { table: PrunedSourceRow['table']; kind: PrunedSourceRow['kind']; ids: string[] }[] = [];
  for (const source_ of sources) {
    if (source_.rows == null) {
      // D214（P2）：表不在 = 这一半无从比，**不当失败**。原来这里拿 `byKind` 与 `work_ledger_meta` 的指纹比，
      // 而指纹是回填那一刻的死数：cleaned 之后账本会继续新增（新派单进 assignment）也会被保留窗口剪小
      // （`pruneRoutineRows()` 剪 routine_run）——两个方向都会动，于是 `--verify-only` 永久 exit 4。
      // 不报缺口，也不假装「比过且相等」：三张表全不在时上面已经写了一条总注。
      if (!allSourceTablesGone) {
        notes.push(`${source_.table} 已清理：跳过行数 / id 双向 EXCEPT / status 分布（不与 work_ledger_meta 指纹比）`);
      }
      continue;
    }
    const sourceIds = new Set(source_.rows.map((row) => row.id));
    const workKindIds = new Set(items.filter((item) => item.kind === source_.kind).map((item) => item.id));
    if (scope === 'cleanup') {
      // 迁移对不对在 `--apply` 那一刻已经双向验过（D155 / D166）。切换之后只剩一个问题值得回答：
      // **旧表这行还在新账本里吗**。`(id, kind)` 两个键都要：三张源表的 id 空间不共享，只比 id 会把
      // 「同一个 id 挂在另一个 kind 上」当成存在，把一条真漏迁放过去。
      //
      // 不比 status / `resume_round` / 定时槽位列：切换之后 `work_items` 的 `status` / `resume_round` /
      // `scheduled_at` 本来就该变（新写口推进同一行），旧代码回滚窗口里点「继续」也会改旧行——拿它们卡前置，
      // 步骤 7 当天必红，而那一步不可回滚、也没有改代码的后门。
      //
      // migrated 子集按 **id 在源表里** 认，不按 `created_at <= migrated_at` 水线：`--apply` 在
      // `phase='backfilled'` 之后再跑会把 `migrated_at` 推到最新源行（`refreshMeta`），水线判据会把「两次 apply
      // 之间新代码写的行」也算成 migrated → 假红；回填「id 原样保留」+ 新代码生成新 id，id 判据与时钟无关。
      const migrated = items.filter((item) => item.kind === source_.kind && sourceIds.has(item.id));
      const missing = [...sourceIds].filter((id) => !workKindIds.has(id));
      if (missing.length > 0) {
        // 缺口（D214）：默认中止（真漏迁也长这个形状），只有 `--allow-pruned-source=<总数>` 能放行。
        // 逐行清单无论如何都收进 report：拒绝的时候要打给人看，放行的时候要能写进切换记录。
        gapByTable.push({ table: source_.table, kind: source_.kind, ids: missing });
        for (const id of missing) {
          prunedRows.push({
            table: source_.table,
            kind: source_.kind,
            id,
            label: describeSourceRow(db, source_.table, id),
          });
        }
      }
      // 漂移只统计两侧都有的 migrated 行（`missing` 已经在上一条报过，不在这里重复算）。
      const sourceById = new Map(source_.rows.map((row) => [row.id, row]));
      for (const item of migrated) {
        if ((sourceById.get(item.id) as SourceRow).status !== item.status) driftedStatusIds.add(item.id);
      }
      const extra = workKindIds.size - migrated.length;
      notes.push(
        `${source_.table}：migrated 子集 ${migrated.length} 行参与对账`
          + (extra > 0 ? `，另有 ${extra} 行是切换后新增的，不参与` : ''),
      );
      report.samples.push({ table: source_.table, ids: sampleOf(source_.rows) });
      continue;
    }
    if ((byKind[source_.kind] ?? 0) !== source_.rows.length) {
      problems.push({
        code: 'row-count',
        message: `${source_.table} ${source_.rows.length} 行，work_items(kind=${source_.kind}) 是 ${byKind[source_.kind] ?? 0} 行`,
        ids: [],
      });
    }
    const missing = [...sourceIds].filter((id) => !workKindIds.has(id));
    const extra = [...workKindIds].filter((id) => !sourceIds.has(id));
    if (missing.length > 0 || extra.length > 0) {
      problems.push({
        code: 'id-set',
        message: `${source_.table} ↔ work_items(kind=${source_.kind}) 的 id 不一致：源有 ${missing.length} 个新表没有、新表有 ${extra.length} 个源没有`,
        ids: [...missing.slice(0, VERIFY_SAMPLE_LIMIT), ...extra.slice(0, VERIFY_SAMPLE_LIMIT)],
      });
    }
    pushStatusCountProblem(problems, source_.table, statusCountsOf(source_.rows), workStatus[source_.kind] ?? {}, '新表');
    report.samples.push({ table: source_.table, ids: sampleOf(source_.rows) });
  }

  // ---- 裁剪缺口汇总（D214）：总数对上了才放行，否则按表报中止级（文案与旧版一字不差，
  //      逐行的行清单由调用方打：`report.prunedSource`）。
  report.prunedSource = prunedRows;
  if (prunedRows.length > 0) {
    if (options.allowPrunedSource === prunedRows.length) {
      notes.push(
        `源表比 work_items 多 ${prunedRows.length} 行，已用 --allow-pruned-source=${prunedRows.length} 显式放行（逐行清单在日志里）`,
      );
    } else {
      for (const gap of gapByTable) {
        problems.push({
          code: 'id-set',
          message: `${gap.table} 有 ${gap.ids.length} 行在 work_items(kind=${gap.kind}) 里找不到：真的漏迁，DROP 会把它们删掉`,
          ids: gap.ids.slice(0, VERIFY_SAMPLE_LIMIT),
        });
      }
    }
  }

  // ---- 10：C1-f2 §3.1 的五列（migration 口径下是中止级：回填没抄全就不能切读；cleanup 口径下只计数）
  const columnMismatches = fiveColumnMismatches(db, itemById);
  if (scope === 'cleanup') {
    // G-57：cleanup 口径不比这五列。但要把「有多少行已经对不上」写进日志——步骤 7 那天人看数字才知道
    // 对账放过了几行真改动，还是本来就没动过。去重（同一行可能 status 与五列都漂）。
    const columnIds = new Set(columnMismatches.map((item) => item.id));
    const driftIds = new Set([...driftedStatusIds, ...columnIds]);
    report.cleanupDrift = { rows: driftIds.size, status: driftedStatusIds.size, fiveColumn: columnIds.size };
    notes.push(
      `跳过 ${driftIds.size} 行（切换后被修改的旧行不参与状态比对：status 改过 ${driftedStatusIds.size} 行、`
        + `resume_round / 定时槽位等五列改过 ${columnIds.size} 行）`,
    );
  } else if (columnMismatches.length > 0) {
    const columns = [...new Set(columnMismatches.map((item) => item.column))];
    const sample = columnMismatches
      .slice(0, 5)
      .map((item) => `${item.id}.${item.column} 新表=${JSON.stringify(item.target)} 源=${JSON.stringify(item.source)}`)
      .join('；');
    problems.push({
      code: 'five-column',
      message: `${columnMismatches.length} 处五列与源行不一致（涉及 ${columns.join(', ')}）：${sample}`,
      ids: [...new Set(columnMismatches.map((item) => item.id))].slice(0, VERIFY_SAMPLE_LIMIT),
    });
  }

  // ---- 4：父链悬空 / 环；顺带算出每行的「父链边数 + 1」，给第 5 项用
  const parentOf = new Map<string, string>();
  const danglingParents: string[] = [];
  for (const item of items) {
    if (item.parentWorkId == null) continue;
    if (!ids.has(item.parentWorkId)) {
      danglingParents.push(item.id);
      continue;
    }
    parentOf.set(item.id, item.parentWorkId);
  }
  if (danglingParents.length > 0) {
    problems.push({
      code: 'dangling-parent',
      message: `${danglingParents.length} 行的 parent_work_id 指向不存在的行`,
      ids: danglingParents.slice(0, VERIFY_SAMPLE_LIMIT),
    });
  }

  // 环与深度一起走：向上追到根（或已算过的节点），路径上重复出现的就是环。
  const chainDepth = new Map<string, number>();
  const cycleIds = new Set<string>();
  for (const item of items) {
    if (chainDepth.has(item.id) || cycleIds.has(item.id)) continue;
    const path: string[] = [];
    const seen = new Set<string>();
    let cursor: string | null = item.id;
    while (cursor != null && !chainDepth.has(cursor) && !cycleIds.has(cursor)) {
      if (seen.has(cursor)) {
        for (const id of path.slice(path.indexOf(cursor))) cycleIds.add(id);
        break;
      }
      seen.add(cursor);
      path.push(cursor);
      cursor = parentOf.get(cursor) ?? null;
    }
    const base = cursor != null && chainDepth.has(cursor) ? (chainDepth.get(cursor) as number) : 0;
    const cycleAt = path.findIndex((id) => cycleIds.has(id));
    if (cycleAt >= 0) {
      // 环上的节点没有「边数」可言：只给环之前的尾巴编号，环本体留给 problems。
      for (let index = cycleAt - 1; index >= 0; index -= 1) chainDepth.set(path[index], base + (cycleAt - index));
      continue;
    }
    for (let index = path.length - 1; index >= 0; index -= 1) chainDepth.set(path[index], base + (path.length - index));
  }
  if (cycleIds.size > 0) {
    problems.push({
      code: 'parent-cycle',
      message: `${cycleIds.size} 行的父链绕回自己`,
      ids: [...cycleIds].slice(0, VERIFY_SAMPLE_LIMIT),
    });
  }

  // ---- 8：continue_of 悬空（源表没有该列时映射出来就是 NULL，这里自然空）
  const danglingContinue = items.filter((item) => item.continueOf != null && !ids.has(item.continueOf));
  if (danglingContinue.length > 0) {
    problems.push({
      code: 'dangling-continue-of',
      message: `${danglingContinue.length} 行的 continue_of 指向不存在的行`,
      ids: danglingContinue.map((item) => item.id).slice(0, VERIFY_SAMPLE_LIMIT),
    });
  }

  // ---- 映射之后仍重复的执行会话（规格 §2：重复就整次回滚，不该在提交后的库里看到）
  const duplicates = db
    .prepare(
      `SELECT session_conversation_id AS session, COUNT(*) AS n
         FROM work_items WHERE session_conversation_id IS NOT NULL
         GROUP BY 1 HAVING COUNT(*) > 1`,
    )
    .all() as unknown as { session: string; n: number }[];
  if (duplicates.length > 0) {
    problems.push({
      code: 'duplicate-session',
      message: `映射之后仍有重复的执行会话：${duplicates.map((row) => `${row.session}×${row.n}`).join(', ')}`,
      ids: duplicates.map((row) => String(row.session)).slice(0, VERIFY_SAMPLE_LIMIT),
    });
  }

  // ---- 5：depth 分布（只报告）。只有 tasks 有 depth；源行已清理就无从比。
  if (tasks == null) {
    notes.push('tasks 已清理：跳过 depth 分布对账');
  } else {
    const depthOf = new Map(tasks.map((row) => [row.id, row.depth ?? 1]));
    for (const item of items) {
      if (item.kind !== 'assignment' || cycleIds.has(item.id)) continue;
      const sourceDepth = depthOf.get(item.id);
      if (sourceDepth === undefined) continue;
      const got = chainDepth.get(item.id) ?? 1;
      if (got !== sourceDepth) report.depth.push({ id: item.id, sourceDepth, chainDepth: got });
    }
  }

  // ---- 6：schedule_id 悬空（计划可删，运行历史还在 → 只报告）
  if (!tableExists(db, 'scheduled_tasks')) {
    notes.push('scheduled_tasks 不存在：跳过 schedule_id 悬空检查');
  } else {
    const known = new Set(
      (db.prepare('SELECT id FROM scheduled_tasks').all() as unknown as { id: unknown }[]).map((row) => String(row.id)),
    );
    for (const item of items) {
      if (item.scheduleId != null && !known.has(item.scheduleId)) {
        report.danglingScheduleId.push({ id: item.id, scheduleId: item.scheduleId });
      }
    }
  }

  // ---- 7：approvals / audit 的 task_id 指向（只报告）。认的是 work_items：旧表里还有、新表没有，
  //      那是上面 id-set 的问题，不在这里重复计数。
  for (const table of ['approvals', 'audit'] as const) {
    if (!tableExists(db, table)) {
      notes.push(`${table} 不存在：跳过 task_id 指向检查`);
      continue;
    }
    const rows = db
      .prepare(`SELECT id, task_id AS taskId FROM ${table} WHERE task_id IS NOT NULL AND task_id <> ''`)
      .all() as unknown as { id: unknown; taskId: unknown }[];
    for (const row of rows) {
      const taskId = String(row.taskId);
      if (ids.has(taskId)) continue;
      report.danglingTaskRefs.push({ table, id: String(row.id), taskId });
    }
  }
  if (report.danglingTaskRefs.length > 0) {
    notes.push(`${report.danglingTaskRefs.length} 条 approvals / audit 的 task_id 指向 work_items 里没有的行（只报告）`);
  }

  // ---- 9：源行「执行会话 = 执行者 DM」却留了 session_conversation_id（规格 §2，中止级）
  if (tasks != null) {
    const rows = db
      .prepare(
        `SELECT id FROM tasks
          WHERE COALESCE(task_conversation_id, '') <> '' AND task_conversation_id = conversation_id`,
      )
      .all() as unknown as { id: unknown }[];
    const offenders = rows
      .map((row) => String(row.id))
      .filter((id) => (itemById.get(id)?.sessionConversationId ?? null) != null);
    if (offenders.length > 0) {
      problems.push({
        code: 'dm-session-not-null',
        message: `${offenders.length} 条源行的 task_conversation_id = conversation_id，映射之后却留了执行会话（应为 NULL）`,
        ids: offenders.slice(0, VERIFY_SAMPLE_LIMIT),
      });
    }
  }

  // ---- 11：`status='skipped'` 与 `skip_reason` 的对应（**只报告**，判据见下）
  //
  // 为什么能当判据：`skipped` 只有两个写口，两个都把原因写上了——`recordOverlapSkip`
  // （`src/runtime/scheduler.ts:672-702`：`scheduledAt === null` 先 return，插入时同时给
  // `status:'skipped'` / `scheduledAt` / `skipReason:'overlap'`，见 `:689` / `:698`）与停机错过
  // （`:890-912`：由 `schedule.nextRunAt !== null` 守卫，给 `:900` 的 `skipped` 与 `:909` 的 `'restart-miss'`）。
  // 手动触发永远不是 skipped（`launchRun` 只写 `running`），所以写口不会产生「skipped 没原因」。
  //
  // 为什么只报告、不中止：源行里 `skip_reason` 不在两值里时映射层就当 NULL（与 `toScheduledTaskRun()`
  // 同一个口径），产品也对未知原因有兼容——`skipReasonLabel` 的未知分支落到「这次跳过」
  // （`docs/archive/refactor/03-spec-scheduler.md:64`）。拿它卡步骤 5 等于给一条装饰性数据加一个切换日阻塞点。
  // 读的是**归一化之后**的新表值（不是源行原文）：`five-column` 已经保证它与源行一致，
  // 所以这里不会在脏值上误报，也不会重复报同一件事。
  for (const item of items) {
    if (item.status === 'skipped' && item.skipReason == null) {
      report.skipReasonInconsistent.push({
        id: item.id,
        status: item.status,
        skipReason: null,
        problem: 'skipped-without-reason',
      });
    } else if (item.status !== 'skipped' && item.skipReason != null) {
      report.skipReasonInconsistent.push({
        id: item.id,
        status: item.status,
        skipReason: String(item.skipReason),
        problem: 'reason-without-skipped',
      });
    }
  }
  if (report.skipReasonInconsistent.length > 0) {
    const withoutReason = report.skipReasonInconsistent.filter((row) => row.problem === 'skipped-without-reason').length;
    notes.push(
      `${report.skipReasonInconsistent.length} 行 status 与 skip_reason 不自洽（只报告：skipped 没原因 ${withoutReason} 行、`
        + `非 skipped 却有原因 ${report.skipReasonInconsistent.length - withoutReason} 行；写口不会产生这种行，UI 落到「这次跳过」）`,
    );
  }

  return {
    ok: problems.length === 0,
    problems,
    phase,
    counts: { source, meta: metaCounts, workItems: byKind },
    statusCounts: { source: tasks && subagents && runs ? sourceStatusAll(tasks, subagents, runs) : null, workItems: workStatus },
    report,
  };
}

/** 逐状态计数的差额（两个口径共用一种文案，`targetLabel` 说明比的是新表的哪个子集）。 */
function pushStatusCountProblem(
  problems: VerifyProblem[],
  table: string,
  sourceStatus: Record<string, number>,
  targetStatus: Record<string, number>,
  targetLabel: string,
): void {
  const keys = new Set([...Object.keys(sourceStatus), ...Object.keys(targetStatus)]);
  const diffs = [...keys].filter((key) => (sourceStatus[key] ?? 0) !== (targetStatus[key] ?? 0));
  if (diffs.length === 0) return;
  problems.push({
    code: 'status-count',
    message: `${table} 的 status 分布不一致（${targetLabel}/源表）：${diffs
      .map((key) => `${key} ${targetStatus[key] ?? 0}/${sourceStatus[key] ?? 0}`)
      .join(', ')}`,
    ids: [],
  });
}

/** 源侧按 `kind` 分组的 status 计数，形状与 `work_items` 那侧一致，报告里能直接比。 */
function sourceStatusAll(
  tasks: readonly SourceRow[],
  subagents: readonly SourceRow[],
  runs: readonly SourceRow[],
): Record<string, Record<string, number>> {
  return {
    assignment: statusCountsOf(tasks),
    subagent: statusCountsOf(subagents),
    routine_run: statusCountsOf(runs),
  };
}

/** 提交前 / `--cleanup` 前置用的一步：不符就抛 `WorkItemsVerifyError`，调用方按退出码 4 / 6 收。 */
export function assertWorkItemsVerified(db: DatabaseSync): VerifyResult {
  const result = verifyWorkItems(db);
  if (!result.ok) throw new WorkItemsVerifyError(result.problems);
  return result;
}
