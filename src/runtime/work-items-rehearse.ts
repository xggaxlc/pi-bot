/**
 * 步骤 5 摘要（G-43）：`--dry-run` / `--verify-only` 也要能一眼读到切换日人工核对的那几组数。
 *
 * 四组数来自 `docs/archive/refactor/c1f2-cutover-plan.md` §2 第 5 步「人工核对」的那几条 SQL（金样本
 * `docs/archive/refactor/c1f-duplicate-conversations.md`，sha256 前缀 `07b02020`）：
 *
 *   1. `dup-conversations`      重复执行会话：组数 / 行数（金样本 9 组 / 63 行；cutover 第一句）
 *   2. `parent-candidates-one`  `depth=1` 且候选父恰好 1（金样本 62；cutover 第四句）——唯一的候选父
 *      往往就是「执行会话 = 执行者 DM」那一行，映射时置 NULL，这类行的父静默为 NULL，所以它是「假父」名单
 *   3. `dm-session`             源行 `task_conversation_id = conversation_id`（金样本 66；cutover 第三句）——
 *      映射后执行会话置 NULL，所以 `--apply` 之后 `kind='assignment' AND session_conversation_id IS NULL` 应等于它
 *   4. `parent-candidates-many` 来源会话落在重复 sid 上（候选父 ≥ 2，金样本 105）——标量父查询会爆的那些行，
 *      靠上面那 66 行置 NULL 化解。**不是** 62：62 是「候选父恰好 1」，两笔说的不是一件事
 *
 * 金样本是**对照不是配额**（cutover 第 5 步原话）。某天数字不同不一定是错，但差额 id 必须写进切换记录，
 * 所以差额不为 0 时逐条打 id + 原因，为 0 时打「差额 0」——两种都留在日志里。切换日只看 `grep rehearse:`
 * 这几行，再拿 cutover 的 SQL 复核：脚本不替代独立核验。
 *
 * 只读：连接可以是 `openDb(botDb, { readOnly: true })`，也可以在事务里（`--dry-run` 在 ROLLBACK 之前调，
 * 那时 `work_items` 才数得到索引）。
 */
import type { DatabaseSync } from 'node:sqlite';

/** 明细清单的打印上限，与步骤 5 的抽样上限同一个口径。 */
export const REHEARSE_DETAIL_LIMIT = 20;

/** 金样本的对照数：`docs/archive/refactor/c1f-duplicate-conversations.md`（sha256 前缀 `07b02020`）。 */
export const REHEARSE_BASELINE = {
  dupGroups: 9,
  dupRows: 63,
  parentOne: 62,
  dmSession: 66,
  parentMany: 105,
} as const;

/** 一组可对账的数：`rehearse: <key> k=v…` 一行，加一行差额（不为 0 时再跟名单）。 */
export interface RehearseCheck {
  /** grep 键，例如 `dup-conversations`。 */
  key: string;
  /** 同一条 `key=value` 里的数，按顺序打在同一行。空数组 = 源表 / 列不在，打 `n/a`。 */
  values: { key: string; value: number }[];
  /** 金样本；`values` 里的 key 都要在这里有一份。 */
  baseline: { key: string; value: number }[];
  /** 差额不为 0 时逐条打（id + 差额原因）。 */
  rows: { id: string; note: string }[];
}

export interface RehearseSummary {
  /** 四组数（金样本可对照）。 */
  checks: RehearseCheck[];
  /** `tasks.depth` 分布（`depth1=270 depth2=2`）；源表 / 列不在是 `null`。 */
  depth: { key: string; value: number }[] | null;
  /** `work_items` 上的索引条数；表不在是 0。 */
  indexes: number;
  /** 三张源表行数；表不在是 `null`。 */
  sourceRows: { tasks: number | null; subagents: number | null; runs: number | null };
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) != null;
}

/** 表的列名集合；表不在就是 `null`（与「表在但没有这一列」分开）。 */
function tableColumns(db: DatabaseSync, name: string): Set<string> | null {
  if (!tableExists(db, name)) return null;
  const rows = db.prepare(`PRAGMA table_info(${name})`).all() as unknown as { name: unknown }[];
  return new Set(rows.map((row) => String(row.name)));
}

function countOf(db: DatabaseSync, sql: string): number {
  const row = db.prepare(sql).get() as unknown as { n: unknown } | undefined;
  return row?.n == null ? 0 : Number(row.n);
}

/** 一条 SQL 的 id 清单（按 SQL 的 `ORDER BY`）；`note` 由调用方按同一批行算。 */
function idsOf(db: DatabaseSync, sql: string): Record<string, unknown>[] {
  return db.prepare(sql).all() as unknown as Record<string, unknown>[];
}

/** 重复执行会话（源 `tasks.task_conversation_id`，cutover 第一句）。组 / 行都要，行数是各组之和。 */
function duplicateCheck(db: DatabaseSync, available: boolean): RehearseCheck {
  const baseline = [
    { key: 'groups', value: REHEARSE_BASELINE.dupGroups },
    { key: 'rows', value: REHEARSE_BASELINE.dupRows },
  ];
  if (!available) return { key: 'dup-conversations', values: [], baseline, rows: [] };
  const groups = idsOf(
    db,
    `SELECT task_conversation_id AS sid, COUNT(*) AS n
       FROM tasks
      WHERE COALESCE(task_conversation_id, '') <> ''
      GROUP BY 1 HAVING COUNT(*) > 1
      ORDER BY n DESC, sid`,
  ).map((row) => ({ sid: String(row.sid), n: Number(row.n) }));
  const rows = groups.reduce((sum, group) => sum + group.n, 0);
  return {
    key: 'dup-conversations',
    values: [
      { key: 'groups', value: groups.length },
      { key: 'rows', value: rows },
    ],
    baseline,
    rows: groups.map((group) => ({ id: `sid=${group.sid}`, note: `${group.n} 张工单共用这个执行会话` })),
  };
}

/**
 * `depth=1` 且候选父恰好 1（cutover 第四句，逐字对齐那条 SQL）。
 * 三个子查询都要 0 / 1，分身与定时运行没有候选父时才算「唯一」，所以两张表不在就不算这组数。
 */
function parentOneCheck(db: DatabaseSync, available: boolean): RehearseCheck {
  const baseline = [{ key: 'rows', value: REHEARSE_BASELINE.parentOne }];
  if (!available) return { key: 'parent-candidates-one', values: [], baseline, rows: [] };
  const rows = idsOf(
    db,
    `SELECT t.id AS id
       FROM tasks AS t
      WHERE t.depth = 1
        AND (SELECT COUNT(*) FROM tasks p WHERE p.task_conversation_id = t.from_conversation_id AND p.id <> t.id) = 1
        AND (SELECT COUNT(*) FROM subagent_runs p WHERE p.subagent_conversation_id = t.from_conversation_id) = 0
        AND (SELECT COUNT(*) FROM scheduled_task_runs p WHERE p.worker_conversation_id = t.from_conversation_id) = 0
      ORDER BY t.id`,
  );
  return {
    key: 'parent-candidates-one',
    values: [{ key: 'rows', value: rows.length }],
    baseline,
    rows: rows.map((row) => ({
      id: String(row.id),
      note: 'depth=1 且候选父恰好 1（约定的父链不唯一，映射后父为 NULL）',
    })),
  };
}

/** 源行 `task_conversation_id = conversation_id`（cutover 第三句，逐字对齐；NULL 不计）。 */
function dmSessionCheck(db: DatabaseSync, available: boolean): RehearseCheck {
  const baseline = [{ key: 'rows', value: REHEARSE_BASELINE.dmSession }];
  if (!available) return { key: 'dm-session', values: [], baseline, rows: [] };
  const rows = idsOf(db, `SELECT id FROM tasks WHERE task_conversation_id = conversation_id ORDER BY id`);
  return {
    key: 'dm-session',
    values: [{ key: 'rows', value: rows.length }],
    baseline,
    rows: rows.map((row) => ({
      id: String(row.id),
      note: '执行会话 = 执行者 DM（映射后 session_conversation_id 写 NULL）',
    })),
  };
}

/** 来源会话落在重复 sid 上（候选父 ≥ 2）：标量父查询会爆的那些行，金样本 105。 */
function parentManyCheck(db: DatabaseSync, available: boolean): RehearseCheck {
  const baseline = [{ key: 'rows', value: REHEARSE_BASELINE.parentMany }];
  if (!available) return { key: 'parent-candidates-many', values: [], baseline, rows: [] };
  const rows = idsOf(
    db,
    `SELECT t.id AS id, t.from_conversation_id AS origin,
            (SELECT COUNT(*) FROM tasks p
              WHERE p.task_conversation_id = t.from_conversation_id AND p.id <> t.id) AS n
       FROM tasks AS t
      WHERE (SELECT COUNT(*) FROM tasks p
              WHERE p.task_conversation_id = t.from_conversation_id AND p.id <> t.id) >= 2
      ORDER BY t.from_conversation_id, t.id`,
  );
  return {
    key: 'parent-candidates-many',
    values: [{ key: 'rows', value: rows.length }],
    baseline,
    rows: rows.map((row) => ({
      id: String(row.id),
      note: `来源会话 ${String(row.origin)} 上有 ${Number(row.n)} 张工单（候选父不唯一）`,
    })),
  };
}

/**
 * 读一遍四组数（+ depth 分布 / `work_items` 索引数 / 三张源表行数）。只读、不改任何东西。
 *
 * 表或列不在（老库、`--cleanup` 之后）不算错：那一组打 `n/a`，其余照打。
 */
export function rehearseSummary(db: DatabaseSync): RehearseSummary {
  const taskColumns = tableColumns(db, 'tasks');
  const hasSession = taskColumns?.has('task_conversation_id') ?? false;
  const hasOrigin = taskColumns?.has('from_conversation_id') ?? false;
  const others = tableExists(db, 'subagent_runs') && tableExists(db, 'scheduled_task_runs');
  // 父链两组要三张表和 tasks 的三列齐全，少一样就不是同一件事，别打一个看起来像对得上的数。
  const parentable = hasSession && hasOrigin && (taskColumns?.has('depth') ?? false) && others;

  const depth =
    taskColumns?.has('depth') ?? false
      ? (idsOf(db, 'SELECT depth AS d, COUNT(*) AS n FROM tasks GROUP BY 1 ORDER BY 1') as { d: unknown; n: unknown }[]).map(
          (row) => ({ key: `depth${Number(row.d)}`, value: Number(row.n) }),
        )
      : null;

  return {
    checks: [
      duplicateCheck(db, hasSession),
      parentOneCheck(db, parentable),
      dmSessionCheck(db, hasSession),
      parentManyCheck(db, parentable),
    ],
    depth,
    // 只数 DDL 建的 10 条（D137 的 5 个 + 旧热路径 3 个 + C1-f2 的槽位索引 + §3.1 的 executor_dm_id）；
    // `sqlite_autoindex_*` 是 TEXT 主键的陪侍产物，不算约定好的索引。
    indexes: countOf(
      db,
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND tbl_name = 'work_items' AND name NOT LIKE 'sqlite_autoindex%'",
    ),
    sourceRows: {
      tasks: taskColumns == null ? null : countOf(db, 'SELECT COUNT(*) AS n FROM tasks'),
      subagents: tableExists(db, 'subagent_runs') ? countOf(db, 'SELECT COUNT(*) AS n FROM subagent_runs') : null,
      runs: tableExists(db, 'scheduled_task_runs')
        ? countOf(db, 'SELECT COUNT(*) AS n FROM scheduled_task_runs')
        : null,
    },
  };
}

function baselineText(check: RehearseCheck): string {
  return check.baseline.map((entry) => `${entry.key}=${entry.value}`).join(' ');
}

/** 与金样本的总差额（各项绝对值之和）；`values` 为空时是 0，由调用方先判 `n/a`。 */
export function rehearseDelta(check: RehearseCheck): number {
  return check.values.reduce((sum, entry) => {
    const base = check.baseline.find((candidate) => candidate.key === entry.key)?.value ?? entry.value;
    return sum + Math.abs(entry.value - base);
  }, 0);
}

/** 差额那一行：有差额给 `+3` / `-1` 逐项，没差额写「差额 0」。 */
export function rehearseDiffLine(check: RehearseCheck): string {
  if (check.values.length === 0) return `rehearse: diff ${check.key} n/a（源表 / 列不在，无从对账）`;
  if (rehearseDelta(check) === 0) return `rehearse: diff ${check.key} 差额 0（金样本 ${baselineText(check)}）`;
  const deltas = check.values
    .map((entry) => {
      const base = check.baseline.find((candidate) => candidate.key === entry.key)?.value ?? entry.value;
      const delta = entry.value - base;
      return `${entry.key} ${delta > 0 ? `+${delta}` : String(delta)}`;
    })
    .join(' ');
  return `rehearse: diff ${check.key} 差额 ${deltas}（金样本 ${baselineText(check)}）`;
}

/**
 * 打步骤 5 摘要。**每行一组数、以 `rehearse:` 开头**，切换日的脚本直接
 * `grep -E '^rehearse:'` 就能对账，不用在窗口里手跑 SQL。
 */
export function printRehearseSummary(say: (line: string) => void, summary: RehearseSummary): void {
  say('[步骤 5 摘要] 切换日对账要的几组数；每行一组，`grep rehearse:` 就是那几行（金样本是对照，不是配额）');
  for (const check of summary.checks) {
    const numbers =
      check.values.length === 0
        ? 'n/a（源表 / 列不在）'
        : check.values.map((entry) => `${entry.key}=${entry.value}`).join(' ');
    say(`rehearse: ${check.key} ${numbers}`);
    say(rehearseDiffLine(check));
    if (rehearseDelta(check) !== 0) {
      for (const row of check.rows.slice(0, REHEARSE_DETAIL_LIMIT)) say(`  - ${row.id} ${row.note}`);
      if (check.rows.length > REHEARSE_DETAIL_LIMIT) {
        say(`  … 还有 ${check.rows.length - REHEARSE_DETAIL_LIMIT} 条没打（明细用 cutover 的 SQL 复核）`);
      }
    }
  }
  say(
    `rehearse: tasks-depth ${
      summary.depth == null ? 'n/a（tasks.depth 不在）' : summary.depth.map((entry) => `${entry.key}=${entry.value}`).join(' ')
    }`,
  );
  say(`rehearse: work-items-indexes n=${summary.indexes}`);
  const source = summary.sourceRows;
  say(
    `rehearse: source-rows tasks=${source.tasks ?? 'n/a'} subagent_runs=${source.subagents ?? 'n/a'} ` +
      `scheduled_task_runs=${source.runs ?? 'n/a'}`,
  );
}
