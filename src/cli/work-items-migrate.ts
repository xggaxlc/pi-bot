/**
 * C1-f 的迁移 CLI（`scripts/migrate-work-items.ts` 是薄壳：解析参数、打印、`process.exit`）。
 *
 * 规格：`docs/archive/refactor/01-spec-workitems-migration.md` §3 步骤 1–7；退出码矩阵与拒绝目录见
 * `docs/archive/refactor/c1f-drill-runbook.md`「退出码」一节与决策 D155。
 *
 * 四种模式，**默认只报告**：
 *
 *   --dry-run（默认）  步骤 1 在途检查 → 步骤 3–5 在事务里跑完 **ROLLBACK**；库一个字节不改
 *                      并打步骤 5 摘要（四组数 / 差额名单 / depth 分布 / 索引数 / 源表行数，`grep rehearse:`）
 *   --apply            步骤 1 → 步骤 2 备份 → 步骤 3–5 提交；`phase='backfilled'` 之后再跑只**补插**源表新增行
 *                      并重跑步骤 5（已有行永不覆盖），日志写明「本次补插 N 行」
 *   --verify-only      只读对账：不开事务、不备份、不读 `runtime.db`；同样打步骤 5 摘要
 *   --cleanup          步骤 7：只读前置（对账 + 新行闸）→ 备份 → DROP 旧三表 + `phase='cleaned'`
 *                      对账走 cleanup 口径：**只验「旧三表每一行都还在 `work_items` 里（按 id + kind）」**，
 *                      不比 status / 五列（G-54：切换后 `work_items` 只会长；G-57：切换后被改过的旧行不是迁移错）
 *                      源表比账本多出来的行默认拒绝（真漏迁也长这个形状）；只有 `--allow-pruned-source=<N>`
 *                      带对上数目才放行，且逐行打出来（D214，见 {@link prunedSourceLines}）
 *
 *   --verify-only 在已 `--cleanup` 的库上**不再 exit 4**（D214 / P2）：旧三表已 DROP = 无源可比，
 *   行数也不与 `work_ledger_meta` 的死指纹比（账本会继续新增、也会被保留窗口剪小）。
 *
 * 退出码（**该拒绝时必须非 0**，C 系列判据直接读这个）：
 *
 *   0  该做的都做了 / 无需变更（含 `phase='cleaned'` 上再跑 `--apply` 或 `--cleanup`）
 *   2  输入不合法或拒绝的目录（含 `bot.db` 不存在、参数冲突、`--i-know-what-im-doing` 之外碰已知目录）
 *   3  在途工作没清：`runtime.db` 缺失、读失败、`status <> 'terminal'` 非空
 *   4  对账不符（`--verify-only` / `--apply` / `--report` 的步骤 5）
 *   5  迁移中止 / 回滚 / 备份失败 / `--apply` 写层拒绝（撞 id、重复会话、半截迁移…）
 *   6  cleanup 前置不满足（没回填、对账没过、源表有晚于 `migrated_at` 的新行、裁剪缺口没放行 / 数目对不上）
 *
 * 步骤 1 的判定比 D138 严：`checkInFlightWork` 在文件缺失 / 读失败时返回 `blocked=false`（后者带 `error`），
 * 迁移把这两种都当失败。**没有**「跳过在途检查」的开关。
 *
 * 这个模块**不进启动路径**：`listen` 之前没有任何代码调用它（步骤 7 只由人显式跑）。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  backupDatabasesSync,
  checkInFlightWork,
  formatInFlightReport,
  resolveDataDir,
  verifyBackupFile,
  type InFlightReport,
} from './upgrade-guard.js';
import { openDb } from '../util/db.js';
import { backfillWorkItems, dropLegacyTables, WorkItemsWriteError } from '../runtime/work-items-write.js';
import {
  assertWorkItemsVerified,
  readLedgerMeta,
  sourceWatermark,
  verifyWorkItems,
  WorkItemsVerifyError,
  type PrunedSourceRow,
  type VerifyProblem,
  type VerifyResult,
} from '../runtime/work-items-verify.js';
import { printRehearseSummary, rehearseSummary, type RehearseSummary } from '../runtime/work-items-rehearse.js';

/** 退出码矩阵（一个常量，测试与文档都引它，避免三处各写一遍）。 */
export const MIGRATE_EXIT = {
  ok: 0,
  invalid: 2,
  inFlight: 3,
  verifyFailed: 4,
  aborted: 5,
  cleanupBlocked: 6,
} as const;

export type MigrateMode = 'report' | 'apply' | 'verify-only' | 'cleanup';

const MODE_LABEL: Record<MigrateMode, string> = {
  report: 'DRY-RUN（默认，只报告，不写盘）',
  apply: 'APPLY（写库）',
  'verify-only': 'VERIFY-ONLY（只读对账）',
  cleanup: 'CLEANUP（步骤 7，DROP 旧三表，不可回滚）',
};

/**
 * 规格 §7 #8：这几处碰不得。比较的是 realpath 之后的字符串，不要求目录存在。
 * 仓库里不写任何部署机上的真实路径：生产目录走下面的 `~/.pi-bot` 规则，dev 常驻目录走路径标记；
 * 本机还有别的目录要拒绝，用环境变量 `PI_BOT_MIGRATE_REFUSE_DIRS`（按 `path.delimiter` 分隔的绝对路径）追加。
 */
export function refusedDataDirs(env: NodeJS.ProcessEnv = process.env): readonly { dir: string; why: string }[] {
  return (env.PI_BOT_MIGRATE_REFUSE_DIRS ?? '')
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0)
    .map((dir) => ({ dir: path.resolve(dir), why: '本机登记的禁碰目录（PI_BOT_MIGRATE_REFUSE_DIRS）' }));
}

/** 演练金样本目录只读（规格 §5）：路径里带这几个字就拒绝，不要求它此刻存在。 */
export const REFUSED_PATH_MARKER = 'pi-bot-rehearse-data';

/** dev 常驻数据目录的约定名：路径里带它就拒绝。 */
export const REFUSED_DEV_DATA_MARKER = 'pi-bot-dev-data';

/** 平台默认数据目录 `~/.pi-bot`：不管哪个用户的 home，都算「真库」。 */
const DEFAULT_DATA_DIR_NAME = '.pi-bot';

/**
 * 解析真实路径；不存在就退回 `path.resolve`（但父目录尽量 realpath，好让软链不成为绕过口）。
 * 返回**拒绝原因**，`null` = 可以动。
 */
export function refuseKnownDataDir(dataDir: string): string | null {
  const resolved = realpathLoose(dataDir);
  for (const refused of refusedDataDirs()) {
    if (resolved === refused.dir) return `${resolved} 是${refused.why}，脚本不碰`;
  }
  if (path.basename(resolved) === DEFAULT_DATA_DIR_NAME) {
    return `${resolved} 是平台默认数据目录（${DEFAULT_DATA_DIR_NAME}），脚本不碰`;
  }
  if (resolved.includes(REFUSED_DEV_DATA_MARKER)) {
    return `${resolved} 在 ${REFUSED_DEV_DATA_MARKER} 之下（dev 常驻数据目录），脚本不碰`;
  }
  if (resolved.includes(REFUSED_PATH_MARKER)) {
    return `${resolved} 在 ${REFUSED_PATH_MARKER} 之下（演练金样本只读），脚本不碰`;
  }
  return null;
}

function realpathLoose(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    try {
      return path.join(fs.realpathSync.native(path.dirname(resolved)), path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

export interface BackupOutcome {
  /** `backups/` 目录。 */
  dir: string;
  files: { file: string; bytes: number }[];
  /** 沿用了 `<data>/backups/` 里已经通过 `integrity_check` 的一套（规格步骤 2）。 */
  reused: boolean;
}

const BACKUP_NAME_RE = /^(bot|runtime)-(.+)\.db$/;

/** 最新一套（`bot-*` + `runtime-*` 同一 stamp）且两份都能打开、`integrity_check=ok` 的那套。 */
function newestVerifiedBackupSet(dir: string): { file: string; bytes: number }[] | null {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const byStamp = new Map<string, { target: string; file: string }[]>();
  for (const name of names) {
    const match = BACKUP_NAME_RE.exec(name);
    if (match == null) continue;
    const list = byStamp.get(match[2]) ?? [];
    list.push({ target: match[1], file: path.join(dir, name) });
    byStamp.set(match[2], list);
  }
  // stamp 是 `2026-11-11T10-20-30-123Z`：定宽 ISO，字典序就是时间序。
  for (const stamp of [...byStamp.keys()].sort().reverse()) {
    const set = byStamp.get(stamp) as { target: string; file: string }[];
    const bot = set.find((entry) => entry.target === 'bot');
    const runtime = set.find((entry) => entry.target === 'runtime');
    if (bot == null || runtime == null) continue;
    if (!verifyBackupFile(bot.file).ok || !verifyBackupFile(runtime.file).ok) continue;
    return [bot, runtime].map((entry) => ({ file: entry.file, bytes: fs.statSync(entry.file).size }));
  }
  return null;
}

/**
 * 步骤 2：备份。`reuse = true`（`--apply`）按规格沿用最新一套已验证的；`false`（`--cleanup`）总是新做——
 * 步骤 7 是唯一不可回滚点，动手前必须有当时的产物。
 */
export function ensureBackup(dataDir: string, now: () => number, reuse: boolean): BackupOutcome {
  const dir = path.join(dataDir, 'backups');
  if (reuse) {
    const existing = newestVerifiedBackupSet(dir);
    if (existing != null) return { dir, files: existing, reused: true };
  }
  // `backupDatabasesSync`（G-36 / D156）：迁移 CLI 是短命的单线程进程，没有事件循环要保；异步版会把
  // `runMigrate` 的同步外形一路改到调用方。两个版本走同一个子进程拷贝与 `integrity_check`。
  const report = backupDatabasesSync({ dataDir, now });
  return { dir: report.dir, files: report.files.map((file) => ({ file: file.file, bytes: file.bytes })), reused: false };
}

export interface MigrateDeps {
  /** 只影响 `migrated_at` 与备份 stamp；测试注入固定时钟。 */
  now?: () => number;
  /** 日志出口；默认不打印（测试用返回值里的 `messages`）。 */
  log?: (line: string) => void;
  /** 步骤 1 的在途检查（测试注入返回值，跑真实实现要一只 `runtime.db`）。 */
  checkInFlight?: (options: { dataDir: string }) => InFlightReport;
  /** 步骤 2 的备份（测试注入以避开 `VACUUM INTO` 的耗时）。 */
  backup?: (dataDir: string, now: () => number, reuse: boolean) => BackupOutcome;
}

export interface MigrateRequest {
  dataDir: string;
  mode: MigrateMode;
  /** `--allow-newer-source`：`--cleanup` 时允许源表有晚于 `migrated_at` 的行。默认不给。 */
  allowNewerSource?: boolean;
  /**
   * `--allow-pruned-source=<N>`：`--cleanup` 时允许「源表比 `work_items` 多 N 行」（D214）。
   * 缺口是 `pruneRoutineRows()` 每计划每池留 50 行造成的（旧表冻结不剪），真漏迁长着一模一样的形状，
   * 所以必须显式带数目；不带或数目对不上都拒绝。语义见 `VerifyOptions.allowPrunedSource`。
   */
  allowPrunedSource?: number;
  /** `--i-know-what-im-doing`：跳过已知数据目录的拒绝。只给演练副本用。 */
  allowRefusedDataDir?: boolean;
  deps?: MigrateDeps;
}

/** 停在哪个判断上：测试按它断言「是步骤 1 中止，不是重复会话」。 */
export type MigrateStopPoint =
  | 'dir-guard'
  | 'input'
  | 'in-flight'
  | 'backup'
  | 'write'
  | 'verify'
  | 'cleanup-gate'
  | 'cleanup'
  | 'done';

export interface MigrateOutcome {
  exitCode: number;
  mode: MigrateMode;
  dataDir: string;
  /** `--apply` 本次真正写进 `work_items` 的行数（`--dry-run` 是「如果提交会写几行」）。 */
  inserted: number;
  backup: BackupOutcome | null;
  verify: VerifyResult | null;
  stoppedAt: MigrateStopPoint;
  /** 打印过的每一行，按顺序。 */
  messages: string[];
}

/** 只读地看一眼 `phase`；表不在 / 打不开就是 `null`（交给后面的正常路径去报）。 */
function peekLedgerPhase(botDbPath: string): 'backfilled' | 'cleaned' | null {
  let db: DatabaseSync | null = null;
  try {
    db = openDb(botDbPath, { readOnly: true });
    return readLedgerMeta(db)?.phase ?? null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** `2026-11-11 10:20:30 UTC`：日志与报告里的时间都走这一个格式，别处不要再 `toISOString`。 */
function iso(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', ' UTC');
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function fmtCounts(counts: Record<string, number>): string {
  const entries = Object.entries(counts);
  if (entries.length === 0) return '（空）';
  return entries.map(([key, value]) => `${key}=${value}`).join(' ');
}

/** 中止级问题的打印：message + 涉及的 id（截 20 个），两处调用共用一种形状。 */
export function problemLine(problem: VerifyProblem): string {
  const ids =
    problem.ids.length > 0
      ? `（${problem.ids.slice(0, 20).join(', ')}${problem.ids.length > 20 ? ' …' : ''}）`
      : '';
  return `[步骤 5] ✗ ${problem.message}${ids}`;
}

/**
 * 裁剪缺口（D214）：源表比 `work_items` 多出来的行，**逐行**打出来，再给一句该怎么办。
 *
 * 为什么逐行：这一屏是「确认这 N 行真的只是保留窗口剪掉的」的唯一凭据——只报一个数字等于让人凭猜。
 * 行首统一是 `  - `，表名 + 主键 + 一个能认出这行的字段（工单 / 分身给标题，定时运行给计划 + 开始时间）。
 *
 * 三种情形：没带参数（拒绝）、数目对（放行、清单写进切换记录）、数目不对（拒绝，并写出差多少）。
 * `requested` 给了但库里根本没缺口（实际 0）也是「数目不对」，也拒绝——这个开关只对真缺口有意义。
 */
export function prunedSourceLines(
  rows: readonly PrunedSourceRow[],
  requested: number | undefined,
): string[] {
  const total = rows.length;
  if (total === 0) {
    if (requested == null) return [];
    return [
      `[步骤 7] 拒绝：--allow-pruned-source=${requested}，但源表与 work_items 没有缺口（实际 0 行）`,
      '[步骤 7] 这个开关只在「源表比账本多 N 行」时才有意义；确认没用错参数后不带它重跑',
    ];
  }
  const lines: string[] = [];
  if (requested === total) {
    lines.push(
      `[步骤 7] ⚠️ --allow-pruned-source=${total}：源表比 work_items 多 ${total} 行，已显式放行（逐行清单如下，写进切换记录）`,
    );
  } else {
    lines.push(`[步骤 7] 源表比 work_items 多 ${total} 行（逐行清单如下，共 ${total} 行）`);
  }
  for (const row of rows) lines.push(`  - ${row.table}#${row.id}（${row.label}）`);
  if (requested === total) return lines;
  if (requested == null) {
    lines.push(`[步骤 7] 拒绝：源表比账本多 ${total} 行，且没有 --allow-pruned-source 显式放行（默认拒绝）`);
  } else {
    const delta = requested - total;
    lines.push(
      `[步骤 7] 拒绝：--allow-pruned-source=${requested} 与实际缺口 ${total} 行不符`
        + `（${delta > 0 ? `多报了 ${delta}` : `少报了 ${-delta}`} 行）`,
    );
  }
  lines.push(
    '[步骤 7] 缺口来源：pruneRoutineRows() 每计划每池只留 50 行、只剪 work_items，旧表冻结不剪（缺口随重启变大）',
  );
  lines.push(`[步骤 7] 逐行确认上面这些行都是保留窗口剪掉的旧运行（不是漏迁）之后，用 --allow-pruned-source=${total} 重跑`);
  return lines;
}

/** 步骤 5 的打印：中止级在前，只报告的清单在后，逐条带 id。 */
export function printVerify(say: (line: string) => void, result: VerifyResult): void {
  const source = result.counts.source;
  say(`[步骤 5] work_items：${fmtCounts(result.counts.workItems)}`);
  if (source != null) {
    say(`[步骤 5] 源表：tasks=${source.tasks} subagent_runs=${source.subagents} scheduled_task_runs=${source.runs}`);
  } else if (result.counts.meta != null) {
    const meta = result.counts.meta;
    say(
      `[步骤 5] 源表已清理，无源可比（work_ledger_meta 指纹只显示、不比）：tasks=${meta.tasks} subagent=${meta.subagents} routine=${meta.runs}`,
    );
  }
  for (const note of result.report.notes) say(`[步骤 5] 注：${note}`);
  for (const problem of result.problems) say(problemLine(problem));
  if (result.report.depth.length > 0) {
    say(`[步骤 5] depth 与父链条数不符 ${result.report.depth.length} 行（只报告，不中止）`);
    for (const row of result.report.depth.slice(0, 20)) {
      say(`  - ${row.id}: tasks.depth=${row.sourceDepth}，父链 ${row.chainDepth}`);
    }
  }
  if (result.report.danglingScheduleId.length > 0) {
    say(`[步骤 5] schedule_id 不在 scheduled_tasks：${result.report.danglingScheduleId.length} 行（只报告）`);
    for (const row of result.report.danglingScheduleId.slice(0, 20)) say(`  - ${row.id} → ${row.scheduleId}`);
  }
  if (result.report.danglingTaskRefs.length > 0) {
    say(`[步骤 5] approvals / audit 的 task_id 指向 work_items 里没有的行：${result.report.danglingTaskRefs.length} 条（只报告）`);
    for (const row of result.report.danglingTaskRefs.slice(0, 20)) say(`  - ${row.table}#${row.id} → ${row.taskId}`);
  }
  if (result.report.skipReasonInconsistent.length > 0) {
    say(`[步骤 5] status 与 skip_reason 不自洽：${result.report.skipReasonInconsistent.length} 行（只报告，不中止）`);
    for (const row of result.report.skipReasonInconsistent.slice(0, 20)) {
      say(`  - ${row.id}: status=${row.status} skip_reason=${row.skipReason === null ? 'NULL' : JSON.stringify(row.skipReason)}（${row.problem}）`);
    }
  }
  say(result.ok ? '[步骤 5] 通过：没有中止级问题' : `[步骤 5] 不符：${result.problems.length} 项中止级问题`);
}

/**
 * 新行闸的两种提示（G-41）：`migrated_at` 之后源表有过写入，不一定是**新增行**。
 *
 * - 行数变了（源表多了行）：`--apply` 会补插这些行并把 `migrated_at` 推到最新源行 → 就按它做。
 * - 只有时间 / 内容变了（`UPDATE` 过、行数没变）：`--apply` 补插 0 行、`migrated_at` 也不刷新（`refreshMeta`
 *   只在新行真的进来时写），跑它等于空转——只能人工确认之后用 `--allow-newer-source` 放行。
 */
export function newerSourceHint(input: {
  rowsChanged: boolean;
  counts: { tasks: number | null; subagents: number | null; runs: number | null };
  meta: { tasks: number; subagents: number; runs: number };
}): string[] {
  if (input.rowsChanged) {
    return [
      '[步骤 7] 先 --apply（只补插这些行并刷新 migrated_at）再 cleanup；确认这些行已迁走或不再需要时才加 --allow-newer-source',
    ];
  }
  return [
    '[步骤 7] 源表被改过但行数无变化（' +
      `tasks ${input.counts.tasks ?? 'n/a'}=${input.meta.tasks}，` +
      `subagent_runs ${input.counts.subagents ?? 'n/a'}=${input.meta.subagents}，` +
      `scheduled_task_runs ${input.counts.runs ?? 'n/a'}=${input.meta.runs}；左为实测、右为 work_ledger_meta）：` +
      '--apply 只会补插 0 行、migrated_at 也不刷新，跑它等于空转',
    '[步骤 7] 需人工确认这些改动确实不用进 work_items 之后，再用 --allow-newer-source 放行',
  ];
}

/** 步骤 3–5 的结果打印（`--dry-run` 与 `--apply` 共用）。 */
function logBackfill(
  say: (line: string) => void,
  result: {
    inserted: number;
    unchanged: number;
    counts: { byKind: Record<string, number>; byStatus: Record<string, number> };
    parents: { resolved: number; report: { workItemId: string; reason: string; origin: string | null }[] };
    meta: { phase: string; tasksN: number; subagentN: number; routineN: number; migratedAt: number; written: boolean; refreshed: boolean };
  },
  dryRun: boolean,
): void {
  say(`[步骤 3] work_items：${fmtCounts(result.counts.byKind)}`);
  say(`[步骤 3] by status：${fmtCounts(result.counts.byStatus)}`);
  say(`[步骤 4] 本次补插 ${result.inserted} 行（已有 ${result.unchanged} 行不覆盖）`);
  say(`[步骤 4] 父链：挂上 ${result.parents.resolved} 条，对不上 ${result.parents.report.length} 条（只报告）`);
  for (const item of result.parents.report.slice(0, 20)) {
    say(`  - ${item.workItemId} ${item.reason}${item.origin != null ? ` ← ${item.origin}` : ''}`);
  }
  const meta = result.meta;
  const how = meta.written ? '本次写入' : meta.refreshed ? '本次刷新（补插后对齐源表）' : '未动';
  say(
    `[步骤 5] work_ledger_meta：phase=${meta.phase} tasks=${meta.tasksN} subagent=${meta.subagentN} ` +
      `routine=${meta.routineN} migrated_at=${iso(meta.migratedAt)}（${how}）`,
  );
  say(
    dryRun
      ? '[步骤 5] ROLLBACK：库未改，work_items / work_ledger_meta 都不会留下'
      : '[步骤 6] 已提交；本次**不** DROP 旧三表（步骤 7 只由 --cleanup 做）',
  );
}

/** 步骤 3–5 的一次尝试：成功给结果，失败直接给一个带退出码的 outcome。 */
type BackfillAttempt =
  | { kind: 'ok'; result: Awaited<ReturnType<typeof backfillWorkItems>> }
  | { kind: 'exit'; outcome: MigrateOutcome };

/**
 * 迁移入口。**默认只报告**：`mode='report'` 走步骤 3–5 再 ROLLBACK。
 *
 * 不抛异常（除编程错误）：每一种拒绝都变成一个退出码 + 一行日志，命令行用 `process.exit(outcome.exitCode)`。
 */
export function runMigrate(request: MigrateRequest): MigrateOutcome {
  const mode = request.mode;
  const dataDir = path.resolve(request.dataDir);
  const deps = request.deps ?? {};
  const now = deps.now ?? Date.now;
  const logger = deps.log ?? ((): void => {});
  const lines: string[] = [];
  const say = (line: string): void => {
    lines.push(line);
    logger(line);
  };

  let inserted = 0;
  let backup: BackupOutcome | null = null;
  let verify: VerifyResult | null = null;
  // 步骤 5 摘要（G-43）：dry-run / verify-only / apply / cleanup 都要打那四组数。
  let rehearsal: RehearseSummary | null = null;

  const finish = (exitCode: number, stoppedAt: MigrateStopPoint): MigrateOutcome => ({
    exitCode,
    mode,
    dataDir,
    inserted,
    backup,
    verify,
    stoppedAt,
    messages: lines,
  });

  say(`[work-items] 数据目录：${dataDir}`);
  say(`[work-items] 模式：${MODE_LABEL[mode]}`);

  // ---- 目录拒绝（规格 §7 #8）：先判路径，再碰文件
  if (request.allowRefusedDataDir === true) {
    say('[work-items] ⚠️ --i-know-what-im-doing：跳过了已知数据目录的拒绝（只给演练副本用）');
  } else {
    const refusal = refuseKnownDataDir(dataDir);
    if (refusal != null) {
      say(`[work-items] 拒绝：${refusal}`);
      say('[work-items] 这三处是生产 / dev / 演练金样本；`--i-know-what-im-doing` 只给演练副本用');
      return finish(MIGRATE_EXIT.invalid, 'dir-guard');
    }
  }

  const botDbPath = path.join(dataDir, 'bot.db');
  const runtimeDbPath = path.join(dataDir, 'runtime.db');
  if (!fs.existsSync(botDbPath)) {
    say(`[work-items] 输入不合法：${botDbPath} 不存在`);
    return finish(MIGRATE_EXIT.invalid, 'input');
  }

  // ---- --verify-only：只读对账，不要在途检查、不备份
  if (mode === 'verify-only') {
    say('[verify-only] 只读：不开事务、不备份、不读 runtime.db');
    let db: DatabaseSync;
    try {
      db = openDb(botDbPath, { readOnly: true });
    } catch (error) {
      say(`[verify-only] 打不开 ${botDbPath}（${describeError(error)}）`);
      return finish(MIGRATE_EXIT.aborted, 'input');
    }
    try {
      verify = verifyWorkItems(db);
      // 摘要要在关连接之前读：`--verify-only` 只开这一次只读连接。
      rehearsal = rehearseSummary(db);
    } finally {
      db.close();
    }
    printVerify(say, verify);
    if (rehearsal != null) printRehearseSummary(say, rehearsal);
    return finish(verify.ok ? MIGRATE_EXIT.ok : MIGRATE_EXIT.verifyFailed, verify.ok ? 'done' : 'verify');
  }

  // ---- 步骤 1：在途。缺文件 / 读失败都中止（`blocked=false` 不等于「没有在途」）
  if (!fs.existsSync(runtimeDbPath)) {
    say(`[步骤 1] 中止：${runtimeDbPath} 不存在`);
    say('[步骤 1] 迁移要先确认没有在途工作；缺这个文件就无从确认（不提供跳过开关）');
    return finish(MIGRATE_EXIT.inFlight, 'in-flight');
  }
  const inFlight = (deps.checkInFlight ?? checkInFlightWork)({ dataDir });
  if (inFlight.error != null) {
    say(`[步骤 1] 中止：读 runtime.db 失败（${inFlight.error}）`);
    return finish(MIGRATE_EXIT.inFlight, 'in-flight');
  }
  if (inFlight.blocked) {
    say('[步骤 1] 中止：还有工作在途');
    for (const line of formatInFlightReport(inFlight)) say(`  ${line}`);
    return finish(MIGRATE_EXIT.inFlight, 'in-flight');
  }
  say(`[步骤 1] ${inFlight.message}`);

  const attempt = (dryRun: boolean): BackfillAttempt => {
    let db: DatabaseSync;
    try {
      db = openDb(botDbPath);
    } catch (error) {
      say(`[步骤 3] 中止：打不开 ${botDbPath}（${describeError(error)}）`);
      return { kind: 'exit', outcome: finish(MIGRATE_EXIT.aborted, 'write') };
    }
    try {
      const result = backfillWorkItems(db, {
        now,
        dryRun,
        refreshMeta: true,
        // 步骤 5 的对账钩子：写层在 meta 之后、COMMIT 之前调它，抛错就整次 ROLLBACK。
        verify: (conn) => {
          verify = assertWorkItemsVerified(conn);
          // 摘要在这里取：`work_items` 是本次事务建的，ROLLBACK 之后就数不到索引了。
          rehearsal = rehearseSummary(conn);
        },
      });
      return { kind: 'ok', result };
    } catch (error) {
      if (error instanceof WorkItemsVerifyError) {
        for (const problem of error.problems) say(problemLine(problem));
        say(`[步骤 5] 对账不符：整次 ROLLBACK，库里没有留下 work_items / phase 行`);
        return { kind: 'exit', outcome: finish(MIGRATE_EXIT.verifyFailed, 'verify') };
      }
      // G-42：越界状态值是数据问题，不是脚本错误。单独一条文案，并把每一行的 id 与值列出来。
      if (error instanceof WorkItemsWriteError && error.code === 'out-of-range-status') {
        say('[步骤 3–4] 源数据有越界状态值，这是数据问题，不是脚本错误（status 只收七值：queued / running / completed / failed / cancelled / timeout / skipped）');
        for (const detail of error.details.slice(0, 20)) say(`  - ${detail}`);
        if (error.details.length > 20) say(`  … 还有 ${error.details.length - 20} 行没打`);
        say('[步骤 5] 整次 ROLLBACK：库里没有留下 work_items / phase 行；修数据（或补回正常状态）后再跑');
        return { kind: 'exit', outcome: finish(MIGRATE_EXIT.aborted, 'write') };
      }
      // 表形状旧（旧 DDL 的六值 CHECK）：SQLite 改不了 CHECK，就地升级只有「重建表」那一条路，
      // 而本层不做重建（规格 §1）：报错里已经把要敲的两句写全，守卫在 BEGIN 之前，本次没写库。
      if (error instanceof WorkItemsWriteError && error.code === 'stale-status-check') {
        say(`[步骤 3–4] 中止（stale-status-check）：${error.message}`);
        say('[步骤 5] 本次没有写库：库里与跑之前一样');
        return { kind: 'exit', outcome: finish(MIGRATE_EXIT.aborted, 'write') };
      }
      const code = error instanceof WorkItemsWriteError ? error.code : 'unexpected';
      say(`[步骤 3–4] 中止（${code}）：${describeError(error)}`);
      if (error instanceof WorkItemsWriteError && error.ids.length > 0) {
        say(`  涉及 id：${error.ids.slice(0, 20).join(', ')}`);
      }
      say('[步骤 5] 整次 ROLLBACK：库里没有留下 work_items / phase 行');
      return { kind: 'exit', outcome: finish(MIGRATE_EXIT.aborted, 'write') };
    } finally {
      db.close();
    }
  };

  if (mode === 'report') {
    say('[步骤 2] dry-run 不备份：不写盘就没有要回滚的产物（--apply / --cleanup 才备份）');
    const tried = attempt(true);
    if (tried.kind === 'exit') return tried.outcome;
    if (tried.result.alreadyCleaned) {
      say('[步骤 3] phase=cleaned（步骤 7 已做）：无需变更');
      return finish(MIGRATE_EXIT.ok, 'done');
    }
    logBackfill(say, tried.result, true);
    inserted = tried.result.inserted;
    if (rehearsal != null) printRehearseSummary(say, rehearsal);
    return finish(MIGRATE_EXIT.ok, 'done');
  }

  if (mode === 'apply') {
    // 已经 cleaned：该做的都做过了，连备份产物也不该再造一套。
    if (peekLedgerPhase(botDbPath) === 'cleaned') {
      say('[步骤 3] phase=cleaned（步骤 7 已做）：无需变更，不备份也不写');
      return finish(MIGRATE_EXIT.ok, 'done');
    }
    let created: BackupOutcome;
    try {
      created = (deps.backup ?? ensureBackup)(dataDir, now, true);
    } catch (error) {
      say(`[步骤 2] 中止：备份失败（${describeError(error)}）`);
      return finish(MIGRATE_EXIT.aborted, 'backup');
    }
    backup = created;
    say(`[步骤 2] 备份${created.reused ? '沿用已验证的一套（规格步骤 2）' : '完成（VACUUM INTO + integrity_check）'}：${created.dir}`);
    for (const file of created.files) say(`  - ${path.basename(file.file)}（${file.bytes} 字节）`);

    const tried = attempt(false);
    if (tried.kind === 'exit') return tried.outcome;
    inserted = tried.result.inserted;
    if (tried.result.alreadyCleaned) {
      say('[步骤 3] phase=cleaned（步骤 7 已做）：--apply 当成功返回，什么都不写');
      return finish(MIGRATE_EXIT.ok, 'done');
    }
    logBackfill(say, tried.result, false);
    if (verify != null) printVerify(say, verify);
    if (rehearsal != null) printRehearseSummary(say, rehearsal);
    return finish(MIGRATE_EXIT.ok, 'done');
  }

  // ---- --cleanup（步骤 7）：只读前置先跑完，过了才备份，最后 DROP。
  // 顺序刻意与 --apply 相反：备份不是过闸的代价，先拒绝就不该在 backups/ 里留一套没用上的产物。
  let peekError: string | null = null;
  let meta: ReturnType<typeof readLedgerMeta> = null;
  let watermark: ReturnType<typeof sourceWatermark> = [];
  let pre: VerifyResult | null = null;
  let peek: DatabaseSync | null = null;
  try {
    peek = openDb(botDbPath, { readOnly: true });
    meta = readLedgerMeta(peek);
    if (meta != null && meta.phase === 'backfilled') {
      // cleanup 口径（G-54 / G-57）：只问「旧三表的每一行是不是都还在 `work_items` 里（按 id + kind）」。
      // 迁移对不对在 `--apply` 那一刻已经双向验过；切换之后 `work_items` 只会长、被改过的旧行也不是迁移错，
      // 拿双向 / 逐状态 / 五列卡这一步会让步骤 7 永远跑不动。
      // 缺口（D214）的放行数目也在这里给：三张表的总数只有 verify 数得准。
      pre = verifyWorkItems(peek, { scope: 'cleanup', allowPrunedSource: request.allowPrunedSource });
      watermark = sourceWatermark(peek);
      rehearsal = rehearseSummary(peek);
    }
  } catch (error) {
    peekError = describeError(error);
  } finally {
    peek?.close();
  }
  if (peekError != null) {
    say(`[步骤 7] 中止：只读预检失败（${peekError}）`);
    return finish(MIGRATE_EXIT.cleanupBlocked, 'cleanup-gate');
  }
  if (meta == null) {
    say('[步骤 7] 拒绝：没有 work_ledger_meta 的 id = 1 行');
    say('[步骤 7] 先 --apply 回填；步骤 7 是唯一不可回滚点，不能单独做');
    return finish(MIGRATE_EXIT.cleanupBlocked, 'cleanup-gate');
  }
  if (meta.phase === 'cleaned') {
    say('[步骤 7] phase=cleaned：旧三表已经删过，无需变更');
    return finish(MIGRATE_EXIT.ok, 'done');
  }
  verify = pre;
  // 裁剪缺口（D214）：逐行清单不管放不放行都打——放行时它是切换记录，拒绝时它是让人能逐行确认的凭据。
  const gapRows = pre?.report.prunedSource ?? [];
  const gapRequested = request.allowPrunedSource;
  // 带了参数却对不上数（含「库里没缺口却带了 5」）：参数本身就不成立，当步骤 7 的闸拒绝。
  const gapNumberMismatch = gapRequested != null && gapRequested !== gapRows.length;
  if (pre != null) printVerify(say, pre);
  for (const line of prunedSourceLines(gapRows, gapRequested)) say(line);
  if (pre == null || !pre.ok || gapNumberMismatch) {
    if (rehearsal != null) printRehearseSummary(say, rehearsal);
    say('[步骤 7] 拒绝：步骤 5 对账没通过（规格步骤 7 的前置「步骤 5 再通过」）');
    return finish(MIGRATE_EXIT.cleanupBlocked, pre == null || !pre.ok ? 'verify' : 'cleanup-gate');
  }
  if (rehearsal != null) printRehearseSummary(say, rehearsal);

  // 新行闸（PM 加的那条）：源表里若有晚于 migrated_at 的行，DROP 会把它们删掉且不进 work_items。
  const newer = watermark.filter((row) => row.latest != null && row.latest > meta.migratedAt);
  if (newer.length > 0) {
    const detail = newer.map((row) => `${row.table} 最新 ${iso(row.latest as number)}`).join('，');
    if (request.allowNewerSource !== true) {
      // G-41：提示分两种。行数变了 `--apply` 才有用；只 UPDATE 过的行跑 `--apply` 是空转。
      const counts = rehearsal?.sourceRows ?? { tasks: null, subagents: null, runs: null };
      const rowsChanged =
        (counts.tasks != null && counts.tasks !== meta.tasks) ||
        (counts.subagents != null && counts.subagents !== meta.subagents) ||
        (counts.runs != null && counts.runs !== meta.runs);
      say(`[步骤 7] 拒绝：源表有晚于 work_ledger_meta.migrated_at（${iso(meta.migratedAt)}）的行：${detail}`);
      say('[步骤 7] 这通常是回滚到旧代码后又切回来，旧表里留下了没迁的新行；DROP 会把它们删掉且不进 work_items');
      for (const line of newerSourceHint({ rowsChanged, counts, meta })) say(line);
      return finish(MIGRATE_EXIT.cleanupBlocked, 'cleanup-gate');
    }
    say(`[步骤 7] ⚠️ --allow-newer-source：源表有比 migrated_at 新的行，已显式放行（${detail}）`);
  } else {
    say(`[步骤 7] 新行闸：源表最新的行都不晚于 migrated_at（${iso(meta.migratedAt)}）`);
  }

  let created: BackupOutcome;
  try {
    // cleanup 不复用旧一套：动手前必须有当时的产物（步骤 7 不可回滚）。
    created = (deps.backup ?? ensureBackup)(dataDir, now, false);
  } catch (error) {
    say(`[步骤 2] 中止：备份失败（${describeError(error)}）`);
    return finish(MIGRATE_EXIT.aborted, 'backup');
  }
  backup = created;
  say(`[步骤 2] 备份完成（cleanup 不复用旧备份）：${created.dir}`);
  for (const file of created.files) say(`  - ${path.basename(file.file)}（${file.bytes} 字节）`);

  let rw: DatabaseSync;
  try {
    rw = openDb(botDbPath);
  } catch (error) {
    say(`[步骤 7] 中止：打不开 ${botDbPath}（${describeError(error)}）`);
    return finish(MIGRATE_EXIT.cleanupBlocked, 'cleanup');
  }
  try {
    const dropped = dropLegacyTables(rw);
    say(
      `[步骤 7] ${dropped.alreadyCleaned ? 'phase 已经是 cleaned' : `已 DROP：${dropped.dropped.join(', ') || '（旧三表本来就不在）'}`}`,
    );
  } catch (error) {
    const code = error instanceof WorkItemsWriteError ? error.code : 'unexpected';
    say(`[步骤 7] 中止（${code}）：${describeError(error)}`);
    return finish(MIGRATE_EXIT.cleanupBlocked, 'cleanup');
  } finally {
    rw.close();
  }
  say('[步骤 7] 保留：scheduled_tasks / approvals / audit / work_items 一行未动；phase=cleaned');
  return finish(MIGRATE_EXIT.ok, 'done');
}

/** `dataDir` 的默认值：`--data` > `PI_BOT_DATA` > `~/.pi-bot`（与服务器同一套解析）。 */
export function resolveMigrateDataDir(explicit?: string): string {
  return resolveDataDir(explicit);
}
