import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { createLogger } from '../log.js';
import {
  BACKUP_KEEP,
  BACKUP_TARGETS,
  backupDatabases,
  backupDatabasesSync,
  backupStamp,
  openReadOnly,
  pruneBackups,
  resolveDataDir,
  vacuumIntoInChild,
  vacuumIntoInChildSync,
  verifyBackupFile,
} from './upgrade-backup.js';
import type {
  BackupFile,
  BackupOptions,
  BackupReport,
  BackupVerifyResult,
  VacuumCopy,
} from './upgrade-backup.js';

export {
  BACKUP_KEEP,
  BACKUP_TARGETS,
  backupDatabases,
  backupDatabasesSync,
  backupStamp,
  pruneBackups,
  resolveDataDir,
  vacuumIntoInChild,
  vacuumIntoInChildSync,
  verifyBackupFile,
};
export type {
  BackupFile,
  BackupOptions,
  BackupReport,
  BackupVerifyResult,
  VacuumCopy,
};

const log = createLogger('upgrade-guard');

/**
 * Upgrade insurance (P-h / G-3 / G-10a, `docs/archive/refactor/00-overview.md` §5, `09-gaps.md` §1).
 *
 * One upgrade pipeline has three ways to hurt the person who started it, and each one is a separate
 * problem here:
 *
 *   1. **It kills work in flight.** A restart interrupts every harness task that is not terminal, and a
 *      pi-durable task version change can leave those tasks unable to resume. So the pipeline refuses
 *      while anything is live (`checkInFlightWork`).
 *   2. **It has no way back.** `bot.db` and `runtime.db` are the whole state; a copy taken with
 *      `copyFileSync` under WAL can be half a transaction (AGENTS §6.3), so backups go through
 *      `VACUUM INTO` and are verified with `PRAGMA integrity_check` before the pipeline touches git
 *      (`backupDatabases`).
 *   3. **It leaves the service on the bad version.** `runUpgrade()` rolls back to the pre-upgrade commit
 *      and restores those backups when the health probe fails.
 *
 * Everything here is deliberately dependency-free and synchronous-ish: it is called from the CLI
 * (`pi-bot upgrade`) *and* from the server route, so it must not assume a running Platform, a harness
 * object, or a rendered network. It reads the same files the platform writes, and reads them read-only.
 *
 * “Dependency-free” includes `config.ts`: that module resolves `PATHS` **at import time** and throws when
 * `PI_BOT_TEST=1` points at the real data directory. Pulling it in here would drag it into
 * `cli/update.ts` → `runtime/update-status.ts` → every test that imports either one. So the databases are
 * opened with a bare read-only `DatabaseSync` instead of `util/db.ts`'s `openDb()`: D135 governs the
 * platform's *write* path (WAL + busy_timeout + foreign_keys on its own files), while this module only ever
 * snapshots and verifies files it does not own (`runtime.db` belongs to pi-durable).
 */

/**
 * Harness task statuses that are **not** terminal — exactly the CHECK constraint on `runtime.db`'s
 * `tasks.status` (`pending`, `running`, `waiting`, `sleeping`, `completing`, `terminal`; `sleeping`
 * arrived in durable schema v2). `waiting` / `sleeping` are the two a naive "is anything running?"
 * check misses, and a restart drops a live task into reconciliation — the mistake D131.10 recorded.
 *
 * The gate itself queries `status <> 'terminal'` rather than this list, so a status added by a newer
 * pi-durable is still treated as in flight; the list is here to document what that means and to keep
 * the tests honest about the schema.
 */
export const IN_FLIGHT_STATUSES = ['pending', 'running', 'waiting', 'sleeping', 'completing'] as const;

/** How many in-flight items the refusal lists before it only counts the rest. */
export const IN_FLIGHT_LIST_LIMIT = 20;

/** Lockfiles whose change means the new code needs different dependencies. */
export const LOCKFILES = ['package-lock.json', 'web/package-lock.json'] as const;

export type InFlightKind = 'task' | 'subagent' | 'schedule' | 'turn' | 'runtime';

/** One piece of work a restart would interrupt. `type` says where it came from so the UI can say how to cancel it. */
export interface InFlightWorkItem {
  /** The id the *user* can act on: board task id, subagent run id, schedule run id, or the harness task id. */
  id: string;
  runtimeTaskId: string;
  type: InFlightKind;
  /** Human label for `type` (Chinese, matching the rest of the surface). */
  label: string;
  /** Harness status: `running` / `waiting` / `sleeping` / `pending` / `completing`. */
  status: string;
  botId: string | null;
  botName: string | null;
  /** Board title, subagent title, schedule title, or the harness task kind for a bare conversation task. */
  title: string;
  createdAt: number | null;
}

export interface InFlightReport {
  /** True when the pipeline must refuse: at least one non-terminal harness task exists. */
  blocked: boolean;
  /** How many in-flight work items exist in total (may exceed `items.length`). */
  total: number;
  /** The first `IN_FLIGHT_LIST_LIMIT` items, oldest first. */
  items: InFlightWorkItem[];
  /** One sentence telling the user what to do next; empty when `blocked` is false. */
  message: string;
  /** Set when the check itself could not run (unreadable database). The pipeline treats it as *not* blocked. */
  error?: string;
}

export interface CheckInFlightOptions {
  dataDir: string;
  /** List cap; tests use a small number to prove the truncation. */
  limit?: number;
}

export interface LockfileFingerprints {
  /** `sha256` of each lockfile, or `null` when the file does not exist (a repo without `web/`). */
  files: Record<string, string | null>;
}

export interface UpgradeNotes {
  version: string;
  /** False when `CHANGELOG.md` has no section for that version. */
  found: boolean;
  /** 「用户可见」段落原文（Markdown 列表）。 */
  user: string[];
  /** 「升级须知」段落原文，升级对话框与 CLI 输出直接展示这一段。 */
  upgrade: string[];
  /** 「内部」段落原文。 */
  internal: string[];
}

export interface UpgradeReportStep {
  /** Stable id so the web dialog can map a step to its own row. */
  step: string;
  ok: boolean;
  message: string;
}

export interface ProbeReport {
  ok: boolean;
  /** Why the probe never became healthy; `undefined` when it did. */
  error?: string;
  /** One line per attempt, for the log and the dialog. */
  attempts: number;
  waitedMs: number;
}

export interface DependencyReport {
  /** True when at least one lockfile changed and `npm ci` ran. */
  reinstalled: boolean;
  /** Lockfiles whose content differs between the pre-upgrade and post-merge trees. */
  changed: string[];
  /** Directories `npm ci` ran in, relative to the repo root (`''` = root). */
  dirs: string[];
}

export interface RollbackReport {
  attempted: boolean;
  ok: boolean;
  /** The commit the tree is back on (or was meant to be). */
  commit: string;
  /** Backup files copied back over the live databases. */
  restored: string[];
  /** Probe result *after* the rollback; the failing probe of the new version stays on `UpgradeReport.probe`. */
  probe?: ProbeReport;
  message: string;
}

/** The whole outcome of one upgrade attempt: the HTTP body, the CLI output and `upgrade-status.json`. */
export interface UpgradeReport {
  ok: boolean;
  message: string;
  version?: string;
  /** Set while the pipeline runs; the web dialog polls `GET /api/system/upgrade-status` to show progress. */
  current?: string;
  finished: boolean;
  startedAt: number;
  finishedAt?: number;
  fromCommit?: string;
  toCommit?: string;
  steps: UpgradeReportStep[];
  inFlight?: InFlightReport;
  backup?: BackupReport;
  dependencies?: DependencyReport;
  probe?: ProbeReport;
  rollback?: RollbackReport;
  notes?: UpgradeNotes;
}

/** `upgrade-status.json` lives in the data directory: the server writes it, the browser polls it. */
export const UPGRADE_REPORT_FILE = 'upgrade-status.json';

/** Read one table's rows from a database we do not own, read-only. `undefined` when the file is absent. */
function readRows<T>(file: string, sql: string): T[] | undefined {
  if (!fs.existsSync(file)) return undefined;
  const db = openReadOnly(file);
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    try {
      db.close();
    } catch (error) {
      log.warn(`closing ${file} failed`, error);
    }
  }
}

/**
 * `id → state.checkpoint.phase`，取不到（列不存在 / 不是合法 JSON）时返回 `undefined`。
 *
 * 只在识别 S-d 的闹钟时用到。读不到 = 「不知道相位」，调用方必须照旧把它算在途（不排除）。
 */
function readTaskPhases(runtimeDb: string): Map<number, string | null> | undefined {
  try {
    const rows = readRows<{ id: number; phase: string | null }>(
      runtimeDb,
      `SELECT id, json_extract(record, '$.state.checkpoint.phase') AS phase
         FROM tasks WHERE status <> 'terminal'`,
    );
    return rows ? new Map(rows.map((row) => [Number(row.id), row.phase ?? null])) : undefined;
  } catch (error) {
    log.warn('reading task phases for the in-flight check failed; treating every task as in flight', error);
    return undefined;
  }
}

function botNameOf(dataDir: string, botId: string): string | null {  const file = path.join(dataDir, 'bots', botId, 'bot.yaml');
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = parseYaml(fs.readFileSync(file, 'utf8')) as { name?: unknown } | null;
    return typeof parsed?.name === 'string' ? parsed.name : null;
  } catch (error) {
    // A bot.yaml we cannot parse costs the refusal a name, never the gate itself.
    log.warn(`parsing ${file} failed`, error);
    return null;
  }
}

interface BoardRow {
  id: string;
  title: string;
  status: string;
  botId: string;
  runtimeTaskId: string | null;
  createdAt: number;
}

interface SubagentRow {
  id: string;
  title: string;
  status: string;
  botId: string;
  runtimeTaskId: string | null;
  createdAt: number;
}

interface ScheduleRunRow {
  id: string;
  title: string;
  status: string;
  botId: string;
  runtimeTaskId: string | null;
  startedAt: number;
}

interface FollowUpLedgerRow {
  id: string;
  reason: string;
  status: string;
  botId: string;
  runtimeTaskId: string | null;
  createdAt: number;
}

/** What the board knows about each harness task id, so the refusal can name the work instead of a number. */
interface Ledger {
  tasks: Map<string, BoardRow>;
  subagents: Map<string, SubagentRow>;
  scheduleRuns: Map<string, ScheduleRunRow>;
  followUps: Map<string, FollowUpLedgerRow>;
}

function readLedger(dataDir: string): Ledger {
  const botDb = path.join(dataDir, 'bot.db');
  const ledger: Ledger = { tasks: new Map(), subagents: new Map(), scheduleRuns: new Map(), followUps: new Map() };
  try {
    // Every row, not just the live ones: a board row can still say `running` after its harness task
    // moved to `sleeping`, and the harness status is the one that decides. Cheaper than it looks —
    // these tables are one row per unit of work the user ever started.
    //
    // C1-f2 工单 D：看板搬到 `work_items` 了（旧 `tasks` / `subagent_runs` / `scheduled_task_runs`
    // 在步骤 7 之后就不存在）。行映射同 `work-items-map.ts`：工单的 bot 是 `executor_bot_id`，
    // 定时运行的标题优先取现计划的（被改过名），计划删了就用行上的快照。
    for (const row of readRows<BoardRow>(
      botDb,
      `SELECT id, title, status, executor_bot_id AS botId, runtime_task_id AS runtimeTaskId, created_at AS createdAt
         FROM work_items WHERE kind = 'assignment'`,
    ) ?? []) {
      if (row.runtimeTaskId) ledger.tasks.set(row.runtimeTaskId, row);
    }
    for (const row of readRows<SubagentRow>(
      botDb,
      `SELECT id, title, status, executor_bot_id AS botId, runtime_task_id AS runtimeTaskId, created_at AS createdAt
         FROM work_items WHERE kind = 'subagent'`,
    ) ?? []) {
      if (row.runtimeTaskId) ledger.subagents.set(row.runtimeTaskId, row);
    }
    for (const row of readRows<ScheduleRunRow>(
      botDb,
      `SELECT w.id AS id, COALESCE(t.title, w.title) AS title, w.status AS status, w.executor_bot_id AS botId,
              w.runtime_task_id AS runtimeTaskId, w.started_at AS startedAt
         FROM work_items w LEFT JOIN scheduled_tasks t ON t.id = w.schedule_id
        WHERE w.kind = 'routine_run'`,
    ) ?? []) {
      if (row.runtimeTaskId) ledger.scheduleRuns.set(row.runtimeTaskId, row);
    }
  } catch (error) {
    // A ledger we cannot read costs names, not the gate: the harness status alone already decides.
    log.warn('reading bot.db for the in-flight list failed; listing harness tasks by id', error);
  }
  try {
    for (const row of readRows<FollowUpLedgerRow>(
      botDb,
      `SELECT id, reason, status, bot_id AS botId, runtime_task_id AS runtimeTaskId, created_at AS createdAt
         FROM follow_ups`,
    ) ?? []) {
      if (row.runtimeTaskId) ledger.followUps.set(row.runtimeTaskId, row);
    }
  } catch {
    // Older bot.db without `follow_ups` table: best-effort naming only.
  }
  return ledger;
}

interface HarnessTaskRow {
  id: number;
  conversation_id: number;
  kind: string;
  status: string;
  /** `record.state.checkpoint.phase`；只用来认 S-d 的闹钟（`app.routine` + `wait`）。 */
  phase?: string | null;
}

/**
 * `runtime.db.tasks.kind` 的归一化。
 *
 * pi-durable 在这一列存的是**JSON 编码后的字符串**（`"app.routine"`，前后各一个双引号；生产实测
 * length 13、hex `226170702E726F7574696E6522`）。见 durable 的 `dist/storage/store/tables.js`：
 * 索引列按 Durable 的 JSON 编码落盘（`kind` 与 `request_id` 是不许有损的那两个）。所以拿这一列跟
 * `'app.routine'` 等值比较**恒为假**——S-d 的「睡着的闹钟不算在途」曾因此完全没生效（G-alarm）。
 *
 * 解不出字符串就**原样返回**：老库 / 最小形状的裸值（`app.routine`）照样能用，而不是合法 JSON 的怪值
 * 也不等于任何已知 kind，调用方照旧把它算在途。**不吞、不猜**：这里只解码，不判断「该不该放行」。
 */
export function normalizeTaskKind(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'string' ? parsed : raw;
  } catch {
    return raw;
  }
}

/**
 * 一行 harness 任务是不是 S-d 的**闹钟**（`app.routine` 且 `phase=wait`）。
 *
 * 它是长期 `sleeping` 的：到下一次触发可能要等一天。不排除它，每只启用的计划都会让以后每一次升级永远被
 * 「有工作在途」拒掉（规格 §2 / §8 第 1 问）。**只排这一种**：同一个任务换到别的相位（正在建 `routine_run`）、
 * 工单 drain 的 `sleeping`、在跑的定时运行，照旧拒绝。
 */
export function isRoutineAlarm(row: { kind: string; phase?: string | null }): boolean {
  return normalizeTaskKind(row.kind) === 'app.routine' && row.phase === 'wait';
}

/**
 * 一行 harness 任务是不是正在睡眠等点的**跟进提醒**（`app.followup` + `status=sleeping` + `phase=wait`）。
 *
 * 与 `app.routine` 一样，它靠 `runtime.sleepUntil` 睡眠并由 `bot.db.follow_ups` 持久化；升级重启后
 * pi-durable 会自动恢复（已过点的立即唤醒），`FollowUpService.reconcileFollowUps()` 也会补武装缺失任务的
 * pending 记录，不会因为升级重启而丢失触发。
 *
 * 只排除 `status === 'sleeping'` 且 `phase === 'wait'`：正在触发投递中（`running` / `completing`）或读不到
 * 相位时仍照旧算在途。
 */
export function isFollowUpAlarm(row: { kind: string; status?: string | null; phase?: string | null }): boolean {
  return normalizeTaskKind(row.kind) === 'app.followup' && row.status === 'sleeping' && row.phase === 'wait';
}

/**
 * Every non-terminal harness task, named through the board when the board knows it.
 *
 * The harness database is the ground truth for "is something in flight": `pending`, `running`,
 * `waiting`, `sleeping` and `completing` are all live, and a restart drops an in-flight
 * pi-durable task into reconciliation. `runtime.db` is read read-only — pi-durable owns that file and
 * this check must never write to it.
 */
export function checkInFlightWork(options: CheckInFlightOptions): InFlightReport {
  const dataDir = resolveDataDir(options.dataDir);
  const limit = options.limit ?? IN_FLIGHT_LIST_LIMIT;
  const runtimeDb = path.join(dataDir, 'runtime.db');
  const capped = (message: string): InFlightReport => ({ blocked: false, total: 0, items: [], message });

  if (!fs.existsSync(runtimeDb)) {
    return capped('未发现运行中的会话数据库（runtime.db 不存在），视为没有在途工作');
  }

  let rows: HarnessTaskRow[];
  try {
    rows = readRows<HarnessTaskRow>(
      runtimeDb,
      `SELECT id, conversation_id, kind, status FROM tasks WHERE status <> 'terminal' ORDER BY id ASC`,
    ) ?? [];
  } catch (error) {
    // Refusing an upgrade because a *read* failed would strand the operator with no way forward. Say so
    // in the report and let the pipeline continue: the backups are the remaining insurance.
    return {
      blocked: false,
      total: 0,
      items: [],
      message: '在途检查没能读取 runtime.db，按“没有在途工作”继续；升级前的备份仍然有效',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  if (rows.length === 0) return capped('没有在途工作（harness 任务全部终态）');

  // S-d + app.followup：睡着的定时闹钟和睡着的跟进提醒都不算在途工作（重启后均可自动恢复触发）。
  // 相位在 `record` 里，**单独一次查询、单独 try**。旧库 / 最小形状的库没有这一列，
  // 那时当作「不知道相位」（照旧算在途）：不能因为读不到相位就把整个闸门放行。
  const phases = readTaskPhases(runtimeDb);
  const phaseOf = (row: HarnessTaskRow): string | null => phases?.get(Number(row.id)) ?? null;
  const inFlight = rows.filter((row) => {
    const phase = phaseOf(row);
    return !isRoutineAlarm({ kind: row.kind, phase }) && !isFollowUpAlarm({ kind: row.kind, status: row.status, phase });
  });
  if (inFlight.length === 0) {
    const hasRoutine = rows.some((row) => isRoutineAlarm({ kind: row.kind, phase: phaseOf(row) }));
    const hasFollowUp = rows.some((row) =>
      isFollowUpAlarm({ kind: row.kind, status: row.status, phase: phaseOf(row) }),
    );
    if (hasRoutine && hasFollowUp) {
      return capped('没有在途工作（harness 任务只有睡着的定时闹钟与跟进提醒）');
    }
    if (hasFollowUp) {
      return capped('没有在途工作（harness 任务只有睡着的跟进提醒）');
    }
    return capped('没有在途工作（harness 任务只有睡着的定时闹钟）');
  }

  const ledger = readLedger(dataDir);
  const names = new Map<string, string | null>();
  const nameOf = (botId: string | null): string | null => {
    if (!botId) return null;
    if (!names.has(botId)) names.set(botId, botNameOf(dataDir, botId));
    return names.get(botId) ?? null;
  };

  const items: InFlightWorkItem[] = inFlight.map((row) => {
    const runtimeTaskId = String(row.id);
    const task = ledger.tasks.get(runtimeTaskId);
    if (task) {
      return {
        id: task.id,
        runtimeTaskId,
        type: 'task',
        label: '任务',
        status: row.status,
        botId: task.botId,
        botName: nameOf(task.botId),
        title: task.title,
        createdAt: task.createdAt,
      };
    }
    const subagent = ledger.subagents.get(runtimeTaskId);
    if (subagent) {
      return {
        id: subagent.id,
        runtimeTaskId,
        type: 'subagent',
        label: '分身',
        status: row.status,
        botId: subagent.botId,
        botName: nameOf(subagent.botId),
        title: subagent.title,
        createdAt: subagent.createdAt,
      };
    }
    const run = ledger.scheduleRuns.get(runtimeTaskId);
    if (run) {
      return {
        id: run.id,
        runtimeTaskId,
        type: 'schedule',
        label: '定时任务',
        status: row.status,
        botId: run.botId,
        botName: nameOf(run.botId),
        title: run.title ?? '',
        createdAt: run.startedAt,
      };
    }
    const followUp = ledger.followUps.get(runtimeTaskId);
    if (followUp) {
      return {
        id: followUp.id,
        runtimeTaskId,
        type: 'runtime',
        label: '跟进提醒',
        status: row.status,
        botId: followUp.botId,
        botName: nameOf(followUp.botId),
        title: followUp.reason,
        createdAt: followUp.createdAt,
      };
    }
    // A harness task the board does not know: a dm turn (`pi.agent`), a tool task, or a task whose
    // board row was written by a newer version. Still in flight, so still listed — with its kind.
    const kind = normalizeTaskKind(row.kind);
    return {
      id: runtimeTaskId,
      runtimeTaskId,
      type: kind === 'pi.agent' ? 'turn' : 'runtime',
      label: kind === 'pi.agent' ? '对话回合' : '运行时任务',
      status: row.status,
      botId: null,
      botName: null,
      title: `会话 ${row.conversation_id} · ${kind}`,
      createdAt: null,
    };
  });

  const total = items.length;
  return {
    blocked: true,
    total,
    items: items.slice(0, Math.max(1, limit)),
    message:
      `有 ${total} 项工作还在途（running / waiting / sleeping 都算），升级会重启服务并中断它们。` +
      '请先取消或等它们结束：任务在任务卡片上取消，分身在侧栏「分身」里取消，定时任务等这次执行跑完。',
  };
}

/** One-liner the CLI prints and the dialog shows: what blocks the upgrade, item by item. */
export function formatInFlightReport(report: InFlightReport, options: { limit?: number } = {}): string[] {
  if (!report.blocked) {
    return report.error ? [`${report.message}（原因：${report.error}）`] : [report.message];
  }
  const limit = Math.max(1, options.limit ?? IN_FLIGHT_LIST_LIMIT);
  // The cap is applied here, not only in `checkInFlightWork()`: a caller that wants a shorter list (the
  // dialog) must get one, and the "N more" line has to count against what was actually printed.
  const shown = report.items.slice(0, limit);
  const lines = [report.message];
  const when = (createdAt: number | null): string =>
    createdAt === null ? '时间未知' : new Date(createdAt).toISOString().replace('T', ' ').slice(0, 19);
  for (const item of shown) {
    const who = item.botName ?? item.botId ?? '未知 Bot';
    lines.push(
      `  - [${item.label}] ${item.id} · ${item.status} · ${who} · ${when(item.createdAt)}` +
        (item.title ? ` · ${item.title}` : ''),
    );
  }
  const hidden = report.total - shown.length;
  if (hidden > 0) lines.push(`  …另有 ${hidden} 项未列出（共 ${report.total} 项）`);
  return lines;
}

/** `sha256` per lockfile, `null` when absent: only the content matters, not the mtime git rewrites. */
export function lockfileFingerprints(repoDir: string): LockfileFingerprints {
  const files: Record<string, string | null> = {};
  for (const name of LOCKFILES) {
    const file = path.join(repoDir, name);
    if (!fs.existsSync(file)) {
      files[name] = null;
      continue;
    }
    files[name] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }
  return { files };
}

/** Lockfiles whose fingerprint differs — either direction counts, since a rollback runs this too. */
export function changedLockfiles(before: LockfileFingerprints, after: LockfileFingerprints): string[] {
  const changed: string[] = [];
  for (const name of LOCKFILES) {
    if ((before.files[name] ?? null) !== (after.files[name] ?? null)) changed.push(name);
  }
  return changed;
}

/**
 * The 「升级须知」 section for a version, out of `CHANGELOG.md`.
 *
 * That section is the only part of the changelog a user must read *before* upgrading (it says what will
 * break or need attention), so the pipeline prints it and the dialog shows it instead of a commit list.
 */
export function readUpgradeNotes(repoDir: string, version: string): UpgradeNotes {
  const file = path.join(repoDir, 'CHANGELOG.md');
  const notes: UpgradeNotes = { version, found: false, user: [], upgrade: [], internal: [] };
  if (!fs.existsSync(file)) return notes;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const wanted = version.replace(/^v/, '');
  let inside = false;
  let section: 'user' | 'upgrade' | 'internal' | null = null;
  const buckets = { user: notes.user, upgrade: notes.upgrade, internal: notes.internal };
  for (const line of lines) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const current = /^v?(\d+\.\d+\.\d+[^\s]*)/.exec(heading[1]!)?.[1];
      inside = current === wanted;
      if (inside) notes.found = true;
      section = null;
      continue;
    }
    if (!inside) continue;
    const sub = /^###\s+(.+?)\s*$/.exec(line);
    if (sub) {
      const title = sub[1]!;
      section = title.includes('用户可见') ? 'user' : title.includes('升级须知') ? 'upgrade' : title.includes('内部') ? 'internal' : null;
      continue;
    }
    if (!section) continue;
    const text = line.trim();
    if (text) buckets[section].push(text.replace(/^[-*]\s*/, ''));
  }
  return notes;
}

function reportPath(dataDir: string): string {
  return path.join(resolveDataDir(dataDir), UPGRADE_REPORT_FILE);
}

/**
 * Publish the report for the browser.
 *
 * The web upgrade is `detach: true`: the request returns while the real pipeline runs in a child
 * process, so the dialog has nothing to show unless the child leaves a trail. Written atomically
 * (temp file + rename) because the dialog polls it while it is being replaced.
 */
export function writeUpgradeReport(dataDir: string, report: UpgradeReport): void {
  const file = reportPath(dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    // Losing the progress trail costs the dialog its detail, never the upgrade itself.
    log.warn(`writing ${file} failed`, error);
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort
    }
  }
}

export function readUpgradeReport(dataDir: string): UpgradeReport | null {
  const file = reportPath(dataDir);
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8')) as UpgradeReport;
  } catch (error) {
    log.warn(`reading ${file} failed`, error);
    return null;
  }
}
