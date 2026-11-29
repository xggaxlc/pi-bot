/**
 * 启动账本检查与初始化（D232 移除 v0.6.0 之前旧三表直迁）。
 *
 * 调用位置：`Platform.start()` 拿到 runtime 锁之后、`models.init()` 之前；抛错就不要 listen。
 *
 * - 旧三表（`tasks` / `subagent_runs` / `scheduled_task_runs`）存在但**一行都没有**：
 *   没有东西可迁，建空账本、删掉空的旧三表，`phase='cleaned'`（与 D232 之前「旧三表 0 行走空账本」同一结果）。
 * - 旧三表存在、有行、无 `work_items`：抛出 `WorkItemsBootError(5, ...)`，拒绝直接从 `< 0.6.0` 升级（需先经 `v0.8.0` 迁移）。
 * - 旧三表存在、有行、`work_items` 已存在：**只有** `work_ledger_meta.phase` 是 `'backfilled'` / `'cleaned'`
 *   （回填已经做完）才清理残留旧三表并置 `'cleaned'`；其它 phase（或没有 meta）一律 exit 5，不 DROP 有行的旧表。
 * - 其余：幂等初始化空账本（`work_items`、`work_item_events`、`work_ledger_meta` 置 `phase='cleaned'`）。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createReceiptOutboxSchema } from '../db/schema.js';
import { openDb } from '../util/db.js';
import { migrateLegacyReceiptsToOutbox } from './receipt-outbox-store.js';
import { createWorkItemsSchema, ensureWorkItemFiveColumns } from './work-items-write.js';
import { createWorkItemEventsSchema } from './work-status.js';

const LEGACY_TABLES = ['tasks', 'subagent_runs', 'scheduled_task_runs'] as const;

/**
 * 启动闸门的中止。`exitCode` 是给 `server.ts` 的真退出码（3 / 4 / 5）。
 */
export class WorkItemsBootError extends Error {
  readonly exitCode: 3 | 4 | 5;

  constructor(exitCode: 3 | 4 | 5, message: string) {
    super(message);
    this.name = 'WorkItemsBootError';
    this.exitCode = exitCode;
  }
}

export interface WorkItemsBootOptions {
  /** 数据目录（可选，兼容既有调用方）。 */
  dataDir?: string;
  /** 日志出口（一行一条）；默认不打印。 */
  log?: (line: string) => void;
  /** 只影响 `migrated_at`。 */
  now?: () => number;
}

export interface WorkItemsBootReport {
  action: 'empty-ledger' | 'noop-cleaned' | 'cleaned-legacy';
  phase: 'cleaned';
  backupPath: string | null;
}

let backupSeq = 0;

function backupBeforeReceiptMigration(db: DatabaseSync, dataDir: string, ts: number): string {
  backupSeq += 1;
  const backupDir = path.join(
    dataDir,
    'backups',
    `receipt-outbox-migration-${ts}-${process.pid}-${backupSeq}`,
  );
  fs.mkdirSync(backupDir, { recursive: true });
  const backupFile = path.join(backupDir, 'bot.db');
  db.exec(`VACUUM INTO '${backupFile.replace(/'/g, "''")}'`);
  const verify = openDb(backupFile, { readOnly: true });
  try {
    const row = verify.prepare('PRAGMA integrity_check').get() as { integrity_check?: unknown } | undefined;
    if (String(row?.integrity_check ?? '').toLowerCase() !== 'ok') {
      throw new Error(`回执迁移前备份校验失败：${String(row?.integrity_check ?? 'unknown')}`);
    }
  } finally {
    verify.close();
  }
  return backupFile;
}

function finalizeReceiptOutbox(
  db: DatabaseSync,
  opts: WorkItemsBootOptions,
  now: () => number,
  say: (line: string) => void,
  report: Omit<WorkItemsBootReport, 'backupPath'>,
): WorkItemsBootReport {
  createReceiptOutboxSchema(db);
  let backupPath: string | null = null;
  const ts = now();
  const mig = migrateLegacyReceiptsToOutbox(db, {
    now: ts,
    beforeWriteBackup: () => {
      if (!opts.dataDir) return;
      const sourceDb = path.join(opts.dataDir, 'bot.db');
      if (!fs.existsSync(sourceDb)) return;
      backupPath = backupBeforeReceiptMigration(db, opts.dataDir, ts);
    },
  });
  if (mig.migratedWorkItems > 0) {
    say(
      `[c1f2] 已迁 ${mig.migratedWorkItems} 条旧回执到 Outbox（receipt=${mig.createdReceipts}，自愈=${mig.healedMembers}）` +
        (backupPath ? `；备份=${backupPath}` : ''),
    );
  }
  return { ...report, backupPath };
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) != null;
}

function hasAnyLegacyTable(db: DatabaseSync): boolean {
  return LEGACY_TABLES.some((name) => tableExists(db, name));
}

function readMetaPhase(db: DatabaseSync): string | null {
  if (!tableExists(db, 'work_ledger_meta')) return null;
  const row = db.prepare('SELECT phase FROM work_ledger_meta WHERE id = 1').get() as
    | { phase?: unknown }
    | undefined;
  return row?.phase == null ? null : String(row.phase);
}

/** 旧三表里还有没有行（不在的表按 0 算）。 */
function legacyRowCount(db: DatabaseSync): number {
  let total = 0;
  for (const name of LEGACY_TABLES) {
    if (!tableExists(db, name)) continue;
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n?: unknown } | undefined;
    total += Number(row?.n ?? 0);
  }
  return total;
}

/** 建空账本的四张表与 meta 行（不开事务，由调用方包）。 */
function writeEmptyLedger(db: DatabaseSync, now: number): void {
  createWorkItemsSchema(db);
  createWorkItemEventsSchema(db);
  createReceiptOutboxSchema(db);
  db.prepare(
    `INSERT INTO work_ledger_meta (id, phase, tasks_n, subagent_n, routine_n, migrated_at)
     VALUES (1, 'cleaned', 0, 0, 0, ?)
     ON CONFLICT(id) DO NOTHING`,
  ).run(now);
}

/** 同一个事务里删掉旧三表并把 meta 置成 `cleaned`。 */
function dropLegacyTables(db: DatabaseSync, prepare: () => void): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    prepare();
    for (const table of LEGACY_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
    if (tableExists(db, 'work_ledger_meta')) {
      db.prepare("UPDATE work_ledger_meta SET phase = 'cleaned' WHERE id = 1").run();
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * 幂等创建空账本：`work_items`、`work_item_events`、`work_ledger_meta`（`phase='cleaned'`）。
 */
export function createEmptyLedger(db: DatabaseSync, now: number = Date.now()): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    writeEmptyLedger(db, now);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * 启动账本闸门。`db` 必须是 `BotDb` 的连接，且调用方不在事务内。
 */
export function bootWorkItems(db: DatabaseSync, opts: WorkItemsBootOptions = {}): WorkItemsBootReport {
  const say = opts.log ?? (() => {});
  const now = opts.now ?? Date.now;

  createWorkItemEventsSchema(db);

  const hasLegacy = hasAnyLegacyTable(db);
  const hasWorkItems = tableExists(db, 'work_items');

  if (hasLegacy) {
    const phase = readMetaPhase(db);
    const legacyRows = legacyRowCount(db);

    // 旧三表都是空的：没有东西可迁。建空账本（已有的行与 meta 不动）、删空表、phase=cleaned。
    if (legacyRows === 0) {
      dropLegacyTables(db, () => writeEmptyLedger(db, now()));
      say('[c1f2] 旧三表无行；已建空 work_items 账本并删除空的旧三表，phase=cleaned');
      return finalizeReceiptOutbox(db, opts, now, say, {
        action: hasWorkItems ? 'cleaned-legacy' : 'empty-ledger',
        phase: 'cleaned',
      });
    }

    if (!hasWorkItems) {
      throw new WorkItemsBootError(
        5,
        '[c1f2] 中止 exit=5：不再支持从 v0.6.0 之前的旧三表直接迁移，请先使用 v0.8.0 完成迁移',
      );
    }

    // 有行的旧表只在回填已经做完（meta 的 phase 是 backfilled / cleaned；CHECK 约束只允许这两个值）时才删。
    // 没有 meta = 迁移做到一半（D232 之前的「半截」）：不 DROP，交给人看。
    if (phase !== 'backfilled' && phase !== 'cleaned') {
      throw new WorkItemsBootError(
        5,
        `[c1f2] 中止 exit=5：旧三表还有 ${legacyRows} 行，work_ledger_meta.phase=${phase ?? '（无）'}，` +
          '不是 backfilled / cleaned，不自动删除旧表；请先用 v0.8.0 完成迁移',
      );
    }

    dropLegacyTables(db, () => ensureWorkItemFiveColumns(db));
    say('[c1f2] 已清理残留旧三表；phase=cleaned');
    return finalizeReceiptOutbox(db, opts, now, say, {
      action: 'cleaned-legacy',
      phase: 'cleaned',
    });
  }

  const alreadyCleaned = hasWorkItems && readMetaPhase(db) === 'cleaned';
  createEmptyLedger(db, now());
  if (!alreadyCleaned && readMetaPhase(db) === 'backfilled') {
    db.prepare("UPDATE work_ledger_meta SET phase = 'cleaned' WHERE id = 1").run();
  }
  say(alreadyCleaned ? '[c1f2] phase=cleaned；跳过建表' : '[c1f2] 新装：已初始化空 work_items 账本，phase=cleaned');
  return finalizeReceiptOutbox(db, opts, now, say, {
    action: alreadyCleaned ? 'noop-cleaned' : 'empty-ledger',
    phase: 'cleaned',
  });
}
