/**
 * C1-f2 工单 A：启动闸门（`bootWorkItems`）。
 *
 * 方案：`docs/archive/refactor/c1f2-plan.md` §1.2 / §2 / §7 A；规格 `docs/archive/refactor/01-spec-workitems-migration.md` §3。
 * 调用位置：`Platform.start()` 拿到 runtime 锁之后、`models.init()` 之前；抛错就**不要 listen**。
 *
 * 六条路（§2 的结论，不要自行简化）：
 *
 * | 看到的状态 | 做 |
 * |---|---|
 * | 没有 `phase`、一张旧表都没有（新装） | 只建空账本，**直接写 `phase=cleaned`**（不备份、不读 `runtime.db`、不做在途检查） |
 * | 没有 `phase`、旧三表在但 0 行 | 建空账本（`phase=backfilled` 全 0），再走下面的「自动步骤 7」 |
 * | 没有 `phase`、旧三表有行 | 步骤 1 在途 → 步骤 2 备份 → 步骤 3–5 提交 → 日志「未做步骤 7」（同一次启动不做步骤 7） |
 * | `phase=backfilled` 且水线干净 | 跳过补插（**不许每次启动都 apply**：生产 apply 是 1251ms 量级），再走「自动步骤 7」 |
 * | `phase=backfilled` 但水线脏 | exit 5，**不补插**（`ON CONFLICT DO NOTHING` 修不了已有行的 status） |
 * | `phase=cleaned` | 什么都不写（旧三表已经不在，不再建空表） |
 *
 * 自动步骤 7（{@link cleanupLegacyAtBoot}）与 `npm run migrate:work-items -- --cleanup` 同一组闸，任何一道不过都
 * **只记日志、保留旧三表、照常启动**（它不是启动的前提）：回滚窗口（回填满 7 天，空账本不用等）→ cleanup 口径
 * 对账通过且没有缺口（有缺口要人带 `--allow-pruned-source=<N>` 手动做，D214）→ 当次新做一套备份 →
 * `dropLegacyTables()` 单事务 DROP + `phase=cleaned`。不做在途检查：DROP 的三张表没有任何运行时代码读写，
 * 而 `app.routine` 长期睡着，在途检查在有定时任务的库上永远不会放行。
 *
 * 半截（`work_items` 在、`work_ledger_meta` 没有 `id = 1` 行、**旧三表还有行**）也 exit 5：
 * 人来 DROP 新表或换备份，不补插。旧三表 0 行的「有表无 meta」不是半截（没有任何东西可迁），走空账本那条。
 *
 * 退出码（沿用 D155 / 作业单 `c1f2-cutover-plan.md` 的矩阵，接线工单 D 照这个接，**不要塌成 1**）：
 *
 * - `3` 在途工作没清：`runtime.db` 缺失、读失败、`status <> 'terminal'` 非空
 *   （只在「旧表有行且还没有 phase」这条路；`checkInFlightWork` 缺文件时 `blocked=false`，这里自己当失败）
 * - `4` 步骤 5 对账不符：整次 ROLLBACK，库里不会留下 `work_items` / `phase` 行
 * - `5` 半截迁移、备份失败、写层抛错、源表水线比 `migrated_at` 新、行数与 meta 对不上
 *
 * 只抛 `WorkItemsBootError`，**不 `process.exit`**：单测要能断言 `exitCode`，进程退出由 `server.ts` 做。
 *
 * 水线判据（可测，阈值写死在这里，别处不要再写一套）：三张源表各自的
 * `MAX(tasks.updated_at)` / `MAX(subagent_runs.updated_at)` / `MAX(COALESCE(completed_at, started_at))`
 * 必须 `<= work_ledger_meta.migrated_at`（相等算干净：回填时 `migrated_at = max(now, 所有源行时间)`），
 * 且三表 `COUNT(*)` 必须等于 meta 的 `tasks_n` / `subagent_n` / `routine_n`。
 * 源表不在（表被 DROP 但 phase 还是 `backfilled`）同样算脏——那是半态，不是「没有新行」。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  checkInFlightWork,
  formatInFlightReport,
  type InFlightReport,
} from '../cli/upgrade-guard.js';
import { ensureBackup, type BackupOutcome } from '../cli/work-items-migrate.js';
import {
  backfillWorkItems,
  createWorkItemsSchema,
  dropLegacyTables,
  ensureWorkItemFiveColumns,
  staleStatusCheckOf,
} from './work-items-write.js';
import { hasLegacyBoardTables } from '../db-legacy-board.js';
import { createWorkItemEventsSchema } from './work-status.js';
import {
  assertWorkItemsVerified,
  ledgerTableExists,
  readLedgerMeta,
  sourceWatermark,
  verifyWorkItems,
  WorkItemsVerifyError,
  type LedgerMeta,
} from './work-items-verify.js';

/**
 * 启动闸门的中止。`exitCode` 是给 `server.ts` 的真退出码（3 / 4 / 5），不是「错误分类」：
 * 作业单与 D155 的矩阵认的就是这三个数，压成 1 会让停机窗口里的判据读错。
 */
export class WorkItemsBootError extends Error {
  readonly exitCode: 3 | 4 | 5;

  constructor(exitCode: 3 | 4 | 5, message: string) {
    super(message);
    this.name = 'WorkItemsBootError';
    this.exitCode = exitCode;
  }
}

/** 注入点：默认实现就是生产实现；测试给固定时钟、假备份、假在途报告。 */
export interface WorkItemsBootOptions {
  /** 数据目录（`PATHS.data`）：`runtime.db` 与 `backups/` 都在它下面。 */
  dataDir: string;
  /** 日志出口（一行一条）；默认不打印。`server.ts` 会给平台 logger。 */
  log?: (line: string) => void;
  /** 只影响 `migrated_at` 与备份 stamp。 */
  now?: () => number;
  /** 步骤 1 的在途检查；默认 `checkInFlightWork`（只读 `runtime.db`）。 */
  checkInFlight?: (options: { dataDir: string }) => InFlightReport;
  /** 步骤 2 的备份；默认 `ensureBackup`（与 CLI `--apply` 同一份实现，沿用最新一套已验证的）。 */
  backup?: (dataDir: string, now: () => number, reuse: boolean) => BackupOutcome;
  /** 自动步骤 7（{@link cleanupLegacyAtBoot}）；默认开。`false` 时旧三表原样留着，与 v0.7.1 的行为相同。 */
  cleanupLegacy?: boolean;
}

/**
 * 回填之后多久才自动做步骤 7（毫秒）：回滚到回填之前的旧代码要靠旧三表，这段时间里不删。
 * 空账本（三个 `*_n` 全 0）没有东西可回滚，不等。
 */
export const LEGACY_CLEANUP_SOAK_MS = 7 * 24 * 60 * 60 * 1000;

/** 一张源表在「水线闸」下看到的样子。 */
interface SourceTableState {
  table: string;
  exists: boolean;
  rows: number;
  latest: number | null;
  metaCount: number;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return ledgerTableExists(db, name);
}

function countRows(db: DatabaseSync, table: string): number {
  if (!tableExists(db, table)) return 0;
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: unknown } | undefined;
  return Number(row?.n ?? 0);
}

/**
 * 三张源表 + 水线 + meta 指纹，一次读全。`sourceWatermark()` 与回填/CLI cleanup 用同一套 SQL：
 * 这里不再写第二份「什么算新」。
 */
function sourceTableStates(db: DatabaseSync, meta: LedgerMeta): SourceTableState[] {
  const marks = new Map(sourceWatermark(db).map((mark) => [mark.table, mark.latest]));
  return [
    { table: 'tasks', metaCount: meta.tasks },
    { table: 'subagent_runs', metaCount: meta.subagents },
    { table: 'scheduled_task_runs', metaCount: meta.runs },
  ].map((entry) => ({
    ...entry,
    exists: tableExists(db, entry.table),
    rows: countRows(db, entry.table),
    latest: marks.get(entry.table) ?? null,
  }));
}

/** `[c1f2] 中止 exit=<n>：<哪一步> —— <原因>。下一步：<照着做>。` */
function bootFailure(
  exitCode: 3 | 4 | 5,
  step: string,
  detail: string,
  next: string,
): WorkItemsBootError {
  return new WorkItemsBootError(exitCode, `[c1f2] 中止 exit=${exitCode}：${step} —— ${detail}。下一步：${next}`);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 步骤 2 的日志：沿用已有的一套还是新做，都写清路径与文件。 */
function backupLine(outcome: BackupOutcome): string {
  const files = outcome.files.map((file) => path.basename(file.file)).join(', ');
  return `[c1f2] 步骤 2 备份${outcome.reused ? '沿用已验证的一套' : '完成（VACUUM INTO + integrity_check）'}：${outcome.dir}（${files}）`;
}

/**
 * 启动闸门。**只抛 `WorkItemsBootError`**；成功时把做过 / 跳过的理由写进 `log`。
 *
 * `db` 必须是 `BotDb` 那条连接（`BotDb.migrate()` 已经跑过，三张源表与 v2 的一次性搬迁都已就位），
 * 且调用方不能自己在事务里——回填会自己 `BEGIN IMMEDIATE`。
 */
export function bootWorkItems(db: DatabaseSync, opts: WorkItemsBootOptions): void {
  const dataDir = path.resolve(opts.dataDir);
  const say = opts.log ?? (() => {});
  const now = opts.now ?? Date.now;
  const checkInFlight = opts.checkInFlight ?? checkInFlightWork;
  const backup = opts.backup ?? ensureBackup;

  // ---- 事件表（账本 §2.2 的 `work_item_events`）：**无条件**建，且必须在下面所有相位分支之前。
  // 不能只挂在 `createWorkItemsSchema()` 旁边：`phase=backfilled` 的存量库直接 `return`（跳过补插），那条路
  // 一辈子不会再跑建表；`phase=cleaned` 同样不建表，可那时 `work_items` 才是唯一账本。两种情况第一次写终态
  // 都会响地报 `no such table: work_item_events` —— G1 为此单独导出 `createWorkItemEventsSchema()`。
  // `IF NOT EXISTS` 幂等；只建表、不写数据、不动 `work_ledger_meta`，下面半截 exit 5 的判据都不受影响。
  createWorkItemEventsSchema(db);

  const meta = readLedgerMeta(db);
  const workItemsExists = tableExists(db, 'work_items');
  const sourceRows =
    countRows(db, 'tasks') + countRows(db, 'subagent_runs') + countRows(db, 'scheduled_task_runs');

  // 旧 DDL（六值 CHECK）建出来的 `work_items` 收不了 `skipped`。启动路径**不重建表**（理由见
  // `staleStatusCheckOf`），但也不能默默带着一个「下次写入就炸」的库 listen：写一行日志。
  // 真正拒绝在 `backfillWorkItems()`（本次会写行的那条路），这里只保证“不静默”。
  const staleStatusCheck = staleStatusCheckOf(db);
  if (staleStatusCheck != null) {
    say(
      `[c1f2] 注意：work_items 是旧 DDL（status 的 CHECK 还是六值：${staleStatusCheck}），收不了 skipped 行。`
        + '本次不写库所以不修；要写之前先 DROP TABLE work_items; DROP TABLE work_ledger_meta; 再重启（SQLite 改不了 CHECK）',
    );
  }

  // ---- 5. phase=cleaned：步骤 7 已经做完，旧三表不在。**不再建空表**（建了会让看板像没有工单）。
  if (meta?.phase === 'cleaned') {
    say('[c1f2] phase=cleaned；步骤 7 已完成；不补插');
    return;
  }

  if (meta?.phase === 'backfilled') {
    runWatermarkGate(db, meta, say);
    if (opts.cleanupLegacy !== false) cleanupLegacyAtBoot(db, dataDir, now, backup, say);
    return;
  }

  // ---- 没有 phase。空账本这条不看 work_items 在不在（§2 表头一行：无表、或有表但无 meta，且旧三表 0 行）：
  // 首装 / 单测常常连 runtime.db 都还没有，0 行没有什么可迁，也没有东西要被备份。
  if (sourceRows === 0) {
    // 新装（`BotDb.migrate()` 不再建旧三表）：直接是终态布局，没有步骤 7 要做。
    if (!hasLegacyBoardTables(db)) {
      createEmptyLedger(db, dataDir, now, say, 'cleaned');
      return;
    }
    createEmptyLedger(db, dataDir, now, say, 'backfilled');
    if (opts.cleanupLegacy !== false) cleanupLegacyAtBoot(db, dataDir, now, backup, say);
    return;
  }

  // ---- 半截：有表、没 meta，**且旧三表有行**。补插不是修法（写层也会拒），交给人。
  if (workItemsExists) {
    throw bootFailure(
      5,
      '半截迁移检查',
      'work_items 在，但 work_ledger_meta 没有 id = 1 的行（上次迁移没提交完），旧三表还有行',
      `不要让它自己补插：先确认没有 work_ledger_meta 行，再 DROP TABLE work_items 后重启（下次启动会重跑步骤 1–5），或按 docs/archive/refactor/c1f2-cutover-plan.md §4 换回窗口前的 bot.db（数据目录 ${dataDir}）`,
    );
  }

  // ---- 有行且没有 phase：切换日那一次，步骤 1 → 2 → 3–5。
  assertNoInFlightWork(dataDir, checkInFlight);
  runBackup(dataDir, now, backup, say);
  runBackfill(db, dataDir, now, say);
  say('[c1f2] 步骤 6 已提交；未做步骤 7（旧三表仍在，不 DROP）');
}

/**
 * 空库首启：建表 + 索引 + meta 全 0。不备份、不读 `runtime.db`、不做在途检查。
 *
 * `phase`：新装（一张旧表都没有）写 `cleaned`——没有旧表可删，步骤 7 本来就是空操作；旧三表在但 0 行写 `backfilled`，
 * 由调用方接着走自动步骤 7（那一步会先备份再删）。
 */
function createEmptyLedger(
  db: DatabaseSync,
  dataDir: string,
  now: () => number,
  say: (line: string) => void,
  phase: 'backfilled' | 'cleaned',
): void {
  const migratedAt = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    createWorkItemsSchema(db);
    db.prepare(
      `INSERT INTO work_ledger_meta (id, phase, tasks_n, subagent_n, routine_n, migrated_at)
       VALUES (1, ?, 0, 0, 0, ?)
       ON CONFLICT(id) DO NOTHING`,
    ).run(phase, migratedAt);
    // 与 `--apply` 同一个对账口径；空库上它只验证「表 / 索引 / meta 形状对不对」。
    assertWorkItemsVerified(db);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    if (error instanceof WorkItemsVerifyError) {
      throw bootFailure(
        4,
        '空账本对账（步骤 5）',
        error.message,
        '这是建表 / 索引 / meta 形状的问题，不是数据问题：先按 docs/archive/refactor/c1f2-plan.md §3.1 核对五列与索引，再重启',
      );
    }
    throw bootFailure(
      5,
      '空账本写入',
      describeError(error),
      `确认数据目录 ${dataDir} 可写、磁盘没满；本次已 ROLLBACK，库里没有半截表`,
    );
  }
  say(
    phase === 'cleaned'
      ? '[c1f2] 新装：没有旧三表；已写空 work_items，phase=cleaned'
      : '[c1f2] 旧三表无行；已写空 work_items；步骤 7 见下一行',
  );
}

/**
 * 自动步骤 7：`phase=backfilled`、水线干净之后，按 `--cleanup` 的同一组闸把旧三表删掉。
 *
 * **永不抛**：任何一道闸不过、备份或 DROP 失败，都只写一行「为什么没做」、保留旧三表，启动照常继续——这一步是
 * 收尾，不是启动的前提。`dropLegacyTables()` 自带单事务，失败时整次 ROLLBACK，库里不会留下半截。
 */
export function cleanupLegacyAtBoot(
  db: DatabaseSync,
  dataDir: string,
  now: () => number,
  backup: (dataDir: string, now: () => number, reuse: boolean) => BackupOutcome,
  say: (line: string) => void,
): void {
  const meta = readLedgerMeta(db);
  if (meta?.phase !== 'backfilled') return;
  const migrated = meta.tasks + meta.subagents + meta.runs;
  const age = now() - meta.migratedAt;
  if (migrated > 0 && age < LEGACY_CLEANUP_SOAK_MS) {
    const days = Math.max(0, Math.floor(age / (24 * 60 * 60 * 1000)));
    say(`[c1f2] 未做步骤 7：回填才 ${days} 天，满 7 天后自动删旧三表（这段时间保留回滚到旧代码的余地）`);
    return;
  }
  let verified: ReturnType<typeof verifyWorkItems>;
  try {
    verified = verifyWorkItems(db, { scope: 'cleanup' });
  } catch (error) {
    say(`[c1f2] 未做步骤 7：cleanup 口径对账读库失败（${describeError(error)}）；旧三表保留`);
    return;
  }
  if (!verified.ok) {
    const gap = verified.report.prunedSource.length;
    say(
      gap > 0
        ? `[c1f2] 未做步骤 7：旧三表有 ${gap} 行不在 work_items 里（D214 的裁剪缺口要人确认）；旧三表保留。` +
            `逐行核对后手动跑 npm run migrate:work-items -- --cleanup --allow-pruned-source=${gap}`
        : `[c1f2] 未做步骤 7：cleanup 口径对账没通过（${verified.problems.map((item) => item.message).join('；')}）；旧三表保留`,
    );
    return;
  }
  let made: BackupOutcome;
  try {
    // 与 `--cleanup` 同一条：不复用旧备份，动手前必须有当时的产物。
    made = backup(dataDir, now, false);
  } catch (error) {
    say(`[c1f2] 未做步骤 7：备份失败（${describeError(error)}）；旧三表保留，下次启动再试`);
    return;
  }
  say(backupLine(made));
  try {
    const dropped = dropLegacyTables(db);
    say(`[c1f2] 步骤 7 完成：已 DROP ${dropped.dropped.join(', ') || '（旧三表本来就不在）'}；phase=cleaned`);
  } catch (error) {
    say(`[c1f2] 未做步骤 7：DROP 失败已回滚（${describeError(error)}）；旧三表保留，下次启动再试`);
  }
}

/**
 * 步骤 1（在途）。比 `checkInFlightWork` 的返回值更严：缺文件、读失败都算失败——
 * 那种情况下「没有在途工作」是没有证据的结论，不能拿来当闸门放行（D155 第 7 条）。
 */
function assertNoInFlightWork(
  dataDir: string,
  checkInFlight: (options: { dataDir: string }) => InFlightReport,
): void {
  const runtimeDb = path.join(dataDir, 'runtime.db');
  if (!fs.existsSync(runtimeDb)) {
    throw bootFailure(
      3,
      '步骤 1 在途检查',
      `${runtimeDb} 不存在，无从确认没有在途工作`,
      `确认 PI_BOT_DATA 指对了（现在是 ${dataDir}）且服务真的停过（systemctl --user stop pi-bot.service）；缺文件说明数据目录指错或 runtime.db 被删，修好后再启动`,
    );
  }
  let report: InFlightReport;
  try {
    report = checkInFlight({ dataDir });
  } catch (error) {
    throw bootFailure(
      3,
      '步骤 1 在途检查',
      `读 ${runtimeDb} 失败（${describeError(error)}）`,
      '先确认 runtime.db 没被占用 / 没损坏（sqlite3 "file:…/runtime.db?mode=ro" "PRAGMA integrity_check"），再重启',
    );
  }
  if (report.error != null) {
    throw bootFailure(
      3,
      '步骤 1 在途检查',
      `读 ${runtimeDb} 失败（${report.error}）`,
      '先确认 runtime.db 没被占用 / 没损坏，再重启；不提供跳过在途检查的开关',
    );
  }
  if (report.blocked) {
    const items = formatInFlightReport(report).join('\n');
    throw bootFailure(
      3,
      '步骤 1 在途检查',
      `还有 ${report.total} 项工作在途（harness 里的任务不是终态）\n${items}`,
      '先让这些工作收尾或取消（或等定时任务这次执行结束），停止服务后再启动；迁移期间不能有在途工作',
    );
  }
}

/** 步骤 2（备份）。失败一律 exit 5：没有备份就不许写 `work_items`。 */
function runBackup(
  dataDir: string,
  now: () => number,
  backup: (dataDir: string, now: () => number, reuse: boolean) => BackupOutcome,
  say: (line: string) => void,
): void {
  let outcome: BackupOutcome;
  try {
    // reuse = true：与 CLI `--apply` 一致，`<data>/backups/` 里已有通过 integrity_check 的一套就沿用。
    outcome = backup(dataDir, now, true);
  } catch (error) {
    throw bootFailure(
      5,
      '步骤 2 备份',
      `备份失败（${describeError(error)}）`,
      `确认 ${path.join(dataDir, 'backups')} 可写、磁盘没满；本次没有动 work_items，修好后重启会重跑步骤 1–5`,
    );
  }
  say(backupLine(outcome));
}

/** 步骤 3–5（建表 + 回填 + 父链 + meta + 对账）。对账不符 exit 4，其它写层错误 exit 5。 */
function runBackfill(db: DatabaseSync, dataDir: string, now: () => number, say: (line: string) => void): void {
  try {
    const result = backfillWorkItems(db, {
      now,
      // 启动路径**不补插**：`refreshMeta` 只给 CLI 的 `--apply`（§2）。
      verify: (conn) => {
        assertWorkItemsVerified(conn);
      },
    });
    say(
      `[c1f2] 步骤 3–5 回填完成：inserted=${result.inserted} unchanged=${result.unchanged} ` +
        `tasks_n=${result.meta.tasksN} subagent_n=${result.meta.subagentN} routine_n=${result.meta.routineN} ` +
        `migrated_at=${result.meta.migratedAt}`,
    );
  } catch (error) {
    if (error instanceof WorkItemsVerifyError) {
      throw bootFailure(
        4,
        '步骤 5 对账不符',
        error.message,
        `整次已 ROLLBACK（库里没有 work_items / phase 行）：先只读复现，npm run migrate:work-items -- --dry-run --data-dir ${dataDir}，按报告修数据后重启；不要让它带着不符启动`,
      );
    }
    throw bootFailure(
      5,
      '步骤 3–5 回填',
      describeError(error),
      '整次已 ROLLBACK：先确认三张源表可读、没有越界 status / 撞 id / 重复执行会话（报告里带 id），修好后重启；不要手工插行',
    );
  }
}

/**
 * 水线闸（`phase=backfilled`）：只读，不 `BEGIN`、不备份、不补插。
 *
 * 干净 = 三表都在，且 `MAX(时间) <= migrated_at`，且 `COUNT(*)` 等于 meta 的三个指纹。
 * 脏就 exit 5：`ON CONFLICT(id) DO NOTHING` 只补新 id，旧代码在回滚期间 UPDATE 过的 status /
 * `failure_reason` / `resume_round` 抄不回来；补完还 listen 会让看板停在迁移当时的状态，
 * 而且 `inserted > 0` 会把 `migrated_at` 推到本次，冲掉 `--cleanup` 的新行闸。
 */
function runWatermarkGate(db: DatabaseSync, meta: LedgerMeta, say: (line: string) => void): void {
  if (!tableExists(db, 'work_items')) {
    throw bootFailure(
      5,
      '水线检查',
      'work_ledger_meta 说 phase=backfilled，但 work_items 表不在（半态）',
      '按 docs/archive/refactor/c1f2-cutover-plan.md §4 换回窗口前的 bot.db，或 DROP work_ledger_meta 后重启重跑步骤 1–5',
    );
  }
  // 只补 schema、不碰数据：按旧 DDL apply 过的副本（缺五列）在这里补齐，否则切读之后读不到列。
  // 列已存在时只是一次 `PRAGMA table_info`，不是「每次启动都 apply」那个 1251ms 量级的东西。
  ensureWorkItemFiveColumns(db);
  const problems: string[] = [];
  for (const state of sourceTableStates(db, meta)) {
    if (!state.exists) {
      problems.push(`源表 ${state.table} 不在了（phase 仍是 backfilled）`);
      continue;
    }
    if (state.rows !== state.metaCount) {
      problems.push(`${state.table} 现在 ${state.rows} 行，work_ledger_meta 记的是 ${state.metaCount} 行`);
    }
    if (state.latest != null && state.latest > meta.migratedAt) {
      problems.push(
        `${state.table} 的最新写入时间 ${state.latest} 晚于 migrated_at ${meta.migratedAt}（差 ${state.latest - meta.migratedAt}ms）`,
      );
    }
  }
  if (problems.length > 0) {
    throw bootFailure(
      5,
      '水线检查（源表比迁移新）',
      `${problems.join('；')}。旧代码在迁移之后又写过旧表，补插修不了已有行的 status`,
      '停进程，按 docs/archive/refactor/c1f2-cutover-plan.md §4 换回窗口前的 bot.db，或先停机做一次人工对过的修复再启动；不要在启动路径里「尽量补上」',
    );
  }
  say('[c1f2] phase=backfilled；源表不新于 migrated_at；跳过补插');
}
