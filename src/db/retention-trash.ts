/**
 * P-e 前半：终态工单 / 分身先进回收站，满 7 天再物理删（D176）。
 *
 * 规格 [10-spec-phase3.md](../../docs/archive/refactor/10-spec-phase3.md) §4。**这一模块只碰 `bot.db` 的 `work_items`
 * 与它的回收站表**：不删会话正文（`runtime.db` 的 entry 没有 GC 合同），不碰 uploads（那是 P-e 后半），
 * 不删日志（日志不在库里）。
 *
 * 三条口径写歪了就会出事：
 *
 * 1. **终态是白名单，不是「不等于 running」**（{@link TERMINAL_STATUSES}）。以后 pi-durable 加一个非终态
 *    状态，白名单让它留在原地；黑名单会把它当终态搬走。搬运不可逆的一半是「看板少一行」，用户看到的是
 *    工单凭空消失。
 * 2. **harness 说还活着就不搬**。看板行说终态、harness 里还在 `running` / `waiting` / `sleeping` 的行，
 *    是「收尾写了一半」的窗口（`reconcileBoardTasks` 的输入）。判据在调用方（`Platform.applyWorkItemRetention`），
 *    这里只按传进来的 id 集合排除；集合拿不到 = 一步失败 = 这一轮不搬（见平台方法）。
 * 3. **先入 trash，再删原行，同一个事务**。反过来（先删后插）崩在中间就是永久丢一行；两个语句在一个
 *    `BEGIN IMMEDIATE` 里，SQLite 保证要么都算要么都不算。
 *
 * 物理删除前要先有一份 `VACUUM INTO` 备份（{@link WorkItemTrashPruneOptions.backup}）：这一层在调用方注入，
 * 因为 `VACUUM INTO` 不该由这个纯 SQL 模块起子进程。备份失败就不删，行留在 trash 里等下一轮。
 */
import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';
import { createLogger } from '../log.js';

const log = createLogger('retention');

/** 回收站表名。同库，`bot.db`：备份 / 恢复是一次 SQLite 事务，不是一次跨文件的搬目录。 */
export const WORK_ITEM_TRASH_TABLE = 'work_items_trash';

/** CONST 表名拼出的稳定 SQL（统一走 cachedPrepare）。 */
const TRASH_TABLE_EXISTS_SQL = "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?";
const TRASH_COUNT_ALL_SQL = `SELECT COUNT(*) AS n FROM ${WORK_ITEM_TRASH_TABLE}`;
const TRASH_COUNT_KEPT_SQL = `SELECT COUNT(*) AS n FROM ${WORK_ITEM_TRASH_TABLE} WHERE trashed_at > ?`;
const TRASH_EXPIRED_IDS_SQL = `SELECT id FROM ${WORK_ITEM_TRASH_TABLE} WHERE trashed_at <= ? ORDER BY trashed_at ASC, id ASC`;
const TRASH_INSERT_SQL = `INSERT OR REPLACE INTO ${WORK_ITEM_TRASH_TABLE} (id, row_json, trashed_at) VALUES (?, ?, ?)`;
const TRASH_DELETE_BY_ID_SQL = `DELETE FROM ${WORK_ITEM_TRASH_TABLE} WHERE id = ?`;


/** 进了回收站之后留多久才物理删（天）。规格 §4 的 7 天，与 Bot 目录回收站同一个数。 */
export const WORK_ITEM_TRASH_RETENTION_DAYS = 7;

/** 每个 Bot 保留的终态工单 / 分身行数（`tasks` 与 `subagent_runs` 各算各的旧口径，这里按 Bot 合并算）。 */
export const WORK_ITEM_TERMINAL_KEEP = 500;

/** 终态之后还要再放多久才允许动（天）。更年轻的一律不碰，哪怕已经超额。 */
export const WORK_ITEM_TERMINAL_MIN_AGE_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 可以进回收站的行种类：只有工单与分身。
 *
 * `routine_run` **不在这里**：定时运行的保留是「每计划 50 条」（{@link import('./work-items-mutate.js').pruneRoutineRows}），
 * 不是「每 Bot 500 条」，两套窗口混在一起会让定时历史被工单的额度挤掉，或者反过来。
 */
export const TRASHABLE_KINDS = ['assignment', 'subagent'] as const;

/**
 * 终态白名单（见文件头第 1 条）。
 *
 * `work_items.status` 的七值里，`queued` / `running` 不是终态；`skipped` 只由定时运行产生
 * （`routine_run`，本模块不碰）。剩下的四个就是这里。
 */
export const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled', 'timeout'] as const;

/**
 * harness 里「还能推进它」的状态（`IN_FLIGHT_STATUSES` 的同一条口径，`src/cli/upgrade-guard.ts:50`）。
 *
 * 规格只写了 `running` / `waiting` / `sleeping` 三个；`pending` / `completing` 也是 worker 还在或马上要跑，
 * 一起算活着的。反过来，harness 里**查不到**这个 id、或者状态是 `terminal` / `blocked`，都不算活着：
 * `blocked` 是「没有定义能接手」，它不会再有任何进展（`stale-work.ts` 对这两类的判法是同一个）。
 */
export const LIVE_HARNESS_STATES = ['pending', 'running', 'waiting', 'sleeping', 'completing'] as const;

/** `sqlite_master` 里有没有这张表。没有 = 老库 / 还没跑启动闸门，调用方按「跳过」处理，不是错误。 */
function tableExists(db: DatabaseSync, name: string): boolean {
  return cachedPrepare(db, TRASH_TABLE_EXISTS_SQL).get(name) !== undefined;
}

/** 回收站表在不在。老库第一次启动时由 {@link createWorkItemTrashSchema} 建；测试夹具可以直接调它。 */
export function workItemTrashExists(db: DatabaseSync): boolean {
  return tableExists(db, WORK_ITEM_TRASH_TABLE);
}

/**
 * 建回收站表，幂等。
 *
 * 列照规格 §4：「原主键、整行 JSON、`trashed_at`」。不建 `bot_id` / `kind` 的影子列——整行 JSON 里有，
 * 需要按 Bot 数的时候用 `json_extract(row_json, '$.executor_bot_id')`；多存一份就有「两份不一致」的可能。
 *
 * **不建索引**（有意）：这张表天生有界——只有「每 Bot 终态超过 500 的溢出部分」+ 只活 7 天，行数远小于
 * `work_items`；`WHERE trashed_at <= ?` 扫几千行是微秒级。另一个原因：`test/workitems-write.test.ts` 钉的是
 * `idx_work_items_%` 这个命名空间里的十个索引（`work_items` 自己的），给它加一个同前缀的索引会让那条断言变成 11。
 */
export function createWorkItemTrashSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${WORK_ITEM_TRASH_TABLE} (
      id TEXT PRIMARY KEY,
      row_json TEXT NOT NULL CHECK (json_valid(row_json)),
      trashed_at INTEGER NOT NULL
    );
  `);
}

/** 一条候选：搬之前只需要这四个字段，判定与日志都用它。 */
export interface WorkItemTrashCandidate {
  id: string;
  /** 「该 Bot」= 工单看执行者（`executor_bot_id`），分身看 owner（两者在分身行上同一个值，见 `work-items-map.ts`）。 */
  botId: string;
  status: string;
  runtimeTaskId: string | null;
  /** `completed_at`，谓词里的年龄就是它（不是 `updated_at`：之后还可能被回执 / 补写碰一次）。 */
  completedAt: number;
}

export interface SelectTrashCandidatesOptions {
  now?: number;
  /** 每个 Bot 保留多少条终态行；默认 {@link WORK_ITEM_TERMINAL_KEEP}。 */
  keep?: number;
  /** 终态之后至少放多少天；默认 {@link WORK_ITEM_TERMINAL_MIN_AGE_DAYS}。 */
  minAgeDays?: number;
}

export interface TrashCandidates {
  /** 每个 Bot 的（kind, bot）终态行数，只含超过 `keep` 的 Bot。给日志与测试看。 */
  perBot: Array<{ botId: string; terminal: number; overflow: number }>;
  /** 超出部分里最旧的那些行，按 `completed_at` 升序。是否真的搬由调用方按 harness 状态过滤。 */
  candidates: WorkItemTrashCandidate[];
}

/**
 * 选出「更老的超额终态」：先按 Bot 数终态行，再取每个 Bot 最旧的 `n - keep` 条。
 *
 * 两步 SQL（不是一条窗口函数）是为了让「哪些 Bot 超额」这件事可读、可断言：`GROUP BY … HAVING` 一行一个 Bot，
 * 第二步只对这些 Bot 取行，`LIMIT overflow` 把内存按住。
 *
 * **不含 harness 判据**：那一半是异步的（`inspect()`），在平台层做。这里给的是「年龄 + 条数」的纯 SQL 结果。
 */
export function selectWorkItemTrashCandidates(
  db: DatabaseSync,
  options: SelectTrashCandidatesOptions = {},
): TrashCandidates {
  if (!tableExists(db, 'work_items')) return { perBot: [], candidates: [] };
  const now = options.now ?? Date.now();
  const keep = Math.max(0, options.keep ?? WORK_ITEM_TERMINAL_KEEP);
  const minAgeDays = options.minAgeDays ?? WORK_ITEM_TERMINAL_MIN_AGE_DAYS;
  const cutoff = now - minAgeDays * DAY_MS;
  const kinds = TRASHABLE_KINDS.map((kind) => `'${kind}'`).join(', ');
  const statuses = TERMINAL_STATUSES.map((status) => `'${status}'`).join(', ');
  // 白名单式的谓词：kind / status 都不在清单里的行永远轮不到（见文件头第 1 条）。
  const eligible = `
    kind IN (${kinds})
    AND status IN (${statuses})
    AND completed_at IS NOT NULL
    AND completed_at < ?`;

  const bots = db
    .prepare(
      `SELECT COALESCE(NULLIF(executor_bot_id, ''), owner_bot_id) AS botId, COUNT(*) AS terminal
         FROM work_items
        WHERE ${eligible}
        GROUP BY botId
       HAVING COUNT(*) > ?
        ORDER BY botId`,
    )
    .all(cutoff, keep) as unknown as Array<{ botId: string; terminal: number }>;

  const perBot: TrashCandidates['perBot'] = [];
  const candidates: WorkItemTrashCandidate[] = [];
  const pick = db.prepare(
    `SELECT id, COALESCE(NULLIF(executor_bot_id, ''), owner_bot_id) AS botId, status,
            runtime_task_id AS runtimeTaskId, completed_at AS completedAt
       FROM work_items
      WHERE ${eligible}
        AND COALESCE(NULLIF(executor_bot_id, ''), owner_bot_id) = ?
      ORDER BY completed_at ASC, id ASC
      LIMIT ?`,
  );
  for (const bot of bots) {
    const overflow = Math.max(0, Number(bot.terminal) - keep);
    if (overflow === 0) continue;
    perBot.push({ botId: bot.botId, terminal: Number(bot.terminal), overflow });
    for (const row of pick.all(cutoff, bot.botId, overflow) as unknown as WorkItemTrashCandidate[]) {
      candidates.push({
        id: String(row.id),
        botId: String(row.botId),
        status: String(row.status),
        runtimeTaskId: row.runtimeTaskId === null || row.runtimeTaskId === undefined ? null : String(row.runtimeTaskId),
        completedAt: Number(row.completedAt),
      });
    }
  }
  return { perBot, candidates };
}

export interface MoveToTrashResult {
  /** 真的搬进去的 id，按搬的顺序。 */
  moved: string[];
  /** 读的时候已经不在 `work_items` 里（并发删了 / 上一轮搬过）：跳过，不报错。 */
  missing: string[];
}

/** `JSON.stringify` 的 replacer：node:sqlite 对大整数给 BigInt，`JSON.stringify` 直接抛。 */
function jsonSafe(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? Number(value) : value;
}

/**
 * 把若干 `work_items` 行搬进回收站：**每行一个事务**里「读整行 → 插 trash → 删原行」。
 *
 * 每行一个事务而不是整批一个：一批 100 行里有一行被并发改坏，整批回滚会让另外 99 行永远搬不动。单行的原子性
 * 已经足够——最坏情况是两个事务之间的崩溃，那时行要么还在原表（下一轮再搬），要么已经在 trash 里（原表没有它）。
 *
 * `INSERT OR REPLACE` 而不是 `INSERT`：trash 的 id 是主键，同一行被搬两次只能是重试（上一次删原行成功、
 * 写 trash 成功，但调用方认为失败）。覆盖成最新一份，不会留两行。
 */
export function moveWorkItemsToTrash(
  db: DatabaseSync,
  ids: readonly string[],
  options: { now?: number } = {},
): MoveToTrashResult {
  const result: MoveToTrashResult = { moved: [], missing: [] };
  if (!tableExists(db, 'work_items') || !workItemTrashExists(db) || ids.length === 0) return result;
  const now = options.now ?? Date.now();
  const read = cachedPrepare(db, 'SELECT * FROM work_items WHERE id = ?');
  const insert = cachedPrepare(db, TRASH_INSERT_SQL);
  const remove = cachedPrepare(db, 'DELETE FROM work_items WHERE id = ?');
  for (const id of ids) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = read.get(id) as unknown as Record<string, unknown> | undefined;
      if (!row) {
        db.exec('COMMIT');
        result.missing.push(id);
        continue;
      }
      insert.run(id, JSON.stringify(row, jsonSafe), now);
      remove.run(id);
      db.exec('COMMIT');
      result.moved.push(id);
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* the transaction is already gone; the original error is the one worth reporting */
      }
      throw error;
    }
  }
  return result;
}

export interface PruneTrashResult {
  /** 物理删掉的 id。 */
  removed: string[];
  /** 还没到 7 天、留在 trash 里的条数。 */
  kept: number;
  /** 这一轮要删、但因为备份失败没删的条数（下次再试）。 */
  deferred: number;
  /**
   * `deferred > 0` 时的原因。这一步「不算抛错」（行还在，什么都没丢），但它**确实是要报出来的失败**：
   * 调用方（`Platform.applyWorkItemRetention`）按它把 `ok` 置 false，否则「备份一直失败、一条都没删」会静静躺着。
   */
  error?: string;
}

export interface WorkItemTrashPruneOptions {
  now?: number;
  retentionDays?: number;
  /**
   * 物理删除**之前**的备份。抛错 = 这一轮一条都不删（规格 §4：「备份失败就跳过物理删除」）。
   *
   * 默认不备份（`undefined` = 没有备份就算过）：这个模块不决定备份去哪，生产由
   * `Platform.applyWorkItemRetention` 注入 `VACUUM INTO`，测试注入替身。把它做成「默认失败」会让单测
   * 无法覆盖删除本身；做成「默认放行」则不会把没备份的删静默掉——调用方必须显式给。
   */
  backup?: () => Promise<void> | void;
}

/**
 * 物理删 `trashed_at` 早于 7 天的回收站行。
 *
 * 只删 trash 表：原表那行在 {@link moveWorkItemsToTrash} 里已经没了。删之前先跑 `backup`，失败就整轮不删
 * （`deferred` 记条数），日志里写清 id 范围——「删了什么」必须能 grep 到。
 */
export async function pruneWorkItemTrash(
  db: DatabaseSync,
  options: WorkItemTrashPruneOptions = {},
): Promise<PruneTrashResult> {
  if (!workItemTrashExists(db)) return { removed: [], kept: 0, deferred: 0 };
  const now = options.now ?? Date.now();
  const retentionDays = options.retentionDays ?? WORK_ITEM_TRASH_RETENTION_DAYS;
  const cutoff = now - retentionDays * DAY_MS;
  const expired = cachedPrepare(db, TRASH_EXPIRED_IDS_SQL).all(cutoff) as unknown as Array<{ id: string }>;
  const kept = Number((cachedPrepare(db, TRASH_COUNT_KEPT_SQL).get(cutoff) as { n: number }).n);
  if (expired.length === 0) return { removed: [], kept, deferred: 0 };
  if (options.backup) {
    try {
      await options.backup();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn(
        `回收站：删除 ${expired.length} 条过期任务 / 分身之前备份失败，这一轮不删（行还在 trash 里）：${message}`,
        error,
      );
      return { removed: [], kept, deferred: expired.length, error: message };
    }
  }
  const remove = cachedPrepare(db, TRASH_DELETE_BY_ID_SQL);
  const removed: string[] = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of expired) {
      if (Number(remove.run(String(row.id)).changes) > 0) removed.push(String(row.id));
    }
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* the transaction is already gone; the original error is the one worth reporting */
    }
    throw error;
  }
  log.info(
    `回收站：物理删除 ${removed.length} 条超过 ${retentionDays} 天的任务 / 分身（id ${removed[0]} … ${removed[removed.length - 1]}）`,
  );
  return { removed, kept, deferred: 0 };
}

/** 一轮 P-e 保留扫描的结果（`Platform.applyWorkItemRetention`）。全部是计数，不含路径与 id 列表。 */
export interface WorkItemRetentionResult {
  /** 两步都成功才是 `true`；失败的那一步已经写进 `failures`。 */
  ok: boolean;
  /** 这一轮搬进回收站的行数。 */
  trashed: number;
  /** 这一轮从回收站里物理删掉的行数。 */
  purged: number;
  /** 该物理删、但备份失败而留在回收站里的行数（下一轮再试）。 */
  deferred: number;
  /** 按「年龄 + 条数」选出来的候选行数（过 harness 判据之前）。 */
  candidates: number;
  failures: string[];
}

/** trash 里现有多少条（设置页「回收站 N 条」与 `/health` 将来都用这一句，别各写一份）。 */
export function countTrashedWorkItems(db: DatabaseSync): number {
  if (!workItemTrashExists(db)) return 0;
  return Number((cachedPrepare(db, TRASH_COUNT_ALL_SQL).get() as { n: number }).n);
}
