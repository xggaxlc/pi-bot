import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PATHS, ensureDir } from '../config.js';
import { TRASH_RETENTION_DAYS, expiredTrashEntries, pruneExtensionTrash, pruneTrash } from '../domain/trash.js';
import type { TrashEntry } from '../domain/trash.js';
import { createLogger } from '../log.js';
import { fsStamp, readJson, writeTextAtomic } from '../util/files.js';
import { backupDatabases } from '../cli/upgrade-guard.js';
import type { BackupFile } from '../cli/upgrade-guard.js';
import { uploadsGcPolicy, uploadsUsage } from '../media/uploads-gc.js';

const log = createLogger('maintenance');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** `measureBots`: how many `lstat` calls of one directory are in flight at once. */
const MEASURE_STAT_BATCH = 64;

/** How many daily backup sets are kept, this one included. */
export const DAILY_KEEP = 7;
/**
 * What the daily pass copies. `BACKUP_TARGETS` (the upgrade pair) deliberately omits `memory.db` — it is rebuildable
 * — but a daily archive is also the answer to "I deleted something last week", so the memory index goes in too.
 */
export const DAILY_BACKUP_TARGETS = ['bot.db', 'memory.db', 'runtime.db', 'extensions.db'] as const;
/** How many days a daily backup set stays on disk. Count and age are both enforced. */
export const DAILY_KEEP_DAYS = 7;
/** A successful backup younger than this is not replaced by a new one on boot. */
export const DAILY_INTERVAL_MS = DAY;
/** After a failure, try again this soon instead of waiting for tomorrow. */
export const DAILY_RETRY_MS = HOUR;
/**
 * Grace period before the first round of a process.
 *
 * A boot is the busiest moment (harness resume, reconciliation, reindex); a backup can wait half a minute and still
 * be "a round in the background at startup". It also keeps the first round out of short-lived processes (tests,
 * `pi-bot doctor`) entirely.
 */
export const MAINTENANCE_FIRST_DELAY_MS = 30_000;
/**
 * `uploads/` goes into the daily archive only while it is below this share of `uploads.quotaMb` AND below
 * `UPLOADS_ARCHIVE_MAX_BYTES`. Above either limit the archive carries metadata only (D152): seven full copies
 * of multi-gigabyte attachments would fill the disk the backup is supposed to protect.
 */
export const UPLOADS_ARCHIVE_MAX_RATIO = 0.8;
export const UPLOADS_ARCHIVE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * An unfinished `*.tar.tmp` older than this is certainly abandoned (G-35), not a `tar` that is still writing.
 * One hour is also the retry interval, so a killed round is cleaned by the next one.
 */
export const STALE_ARCHIVE_TMP_MS = HOUR;

/** `<data>/backups/daily` — deliberately not `<data>/backups`, where the upgrade backups are pruned by count. */
export const DAILY_BACKUP_DIR = path.join('backups', 'daily');

/**
 * `<data>/backups/daily-state.json`: the record `/health` and the settings screen read. No paths in it.
 * Deliberately **outside** `daily/` (G-38): a read-only `daily/` must not stop a failed round from being recorded.
 */
export const DAILY_STATE_FILE = 'daily-state.json';
/** Pre-G-38 name, inside `daily/`. Only read as an upgrade fallback and deleted once the new file is written. */
export const LEGACY_DAILY_STATE_FILE = 'last.json';

/**
 * Free disk space must be at least this multiple of the estimated archive size (G-37): the temp file and the
 * renamed archive never coexist, but the previous days' sets do, and the disk also has to keep running the bot.
 * Below it the archive drops `home/` and `uploads/` and carries metadata only.
 */
export const DISK_FREE_MULTIPLIER = 2;

export type UploadsOmittedReason = 'quota' | 'archive_cap' | 'degraded';

export interface DailyBackupState {
  /** Epoch ms of the last **successful** backup; `null` when none ever succeeded. */
  at: number | null;
  /** Whether the most recent attempt succeeded. */
  ok: boolean;
  /** Epoch ms of the most recent attempt (success or failure). Drives the retry window. */
  attemptAt: number | null;
  /** One short human line for the last attempt: what was left out, or why it failed. Never a path. */
  note?: string;
  /** Whether `bots/` in the newest archive contains `uploads/`. */
  includesUploads?: boolean;
  /** Why `uploads/` was omitted when `includesUploads === false`. */
  uploadsOmittedReason?: UploadsOmittedReason;
}

export interface BotsArchive {
  file: string;
  bytes: number;
  includesUploads: boolean;
  /** Why uploads were left out (over quota / archive cap / degraded), for the log and `daily-state.json`. */
  reason?: string;
  uploadsOmittedReason?: UploadsOmittedReason;
}

export interface DailyBackupResult {
  ok: boolean;
  /** `skipped` is a decision, not a failure: a fresh backup exists or another run holds the lock. */
  outcome: 'done' | 'skipped' | 'failed';
  stamp: string;
  at: number;
  durationMs: number;
  dir: string;
  databases: BackupFile[];
  bots?: BotsArchive;
  /** Files this run deleted, with the rule that condemned each one. */
  removed: Array<{ file: string; reason: string }>;
  trashRemoved: string[];
  /** P-e 后半：这一轮 uploads 的回收站扫描（`Platform.applyUploadsRetention` 的计数）。 */
  uploadsRetention?: { trashed: number; purged: number; deferred: number; ok: boolean };
  /** 这一轮扩展数据保留扫描删掉的行数（`ExtensionsDb.pruneRetention`）。 */
  extensionRetention?: { cards: number; telemetry: number };
  error?: string;
  note?: string;
}

export interface MaintenanceDeps {
  dataDir?: string;
  /** Bot ids whose `uploads/` participate in the quota decision; read at each run. */
  botIds?: () => string[];
  now?: () => number;
  /** Settings `uploads.quotaMb`; tests pass a fixed value instead of writing settings.yaml. */
  quotaMb?: () => number;
  /** `bots/<id>/uploads` resolver; defaults to the real layout under `dataDir`. */
  dirOf?: (botId: string) => string;
  /** Free-space probe for `<data>/backups/daily`; tests inject it instead of filling the disk. Default `fs.statfsSync`. */
  statfs?: (dir: string) => { bavail: number; bsize: number };
  /**
   * P-e 前半（D176）：终态工单 / 分身的回收站扫描，由 `server.ts` 接到
   * `Platform.applyWorkItemRetention`。与 `pruneTrash`（Bot 目录）同一个 24 小时扫，不另起一条钟。
   *
   * 它自己已经逐步隔离、不抛；这里仍然 `catch`：一条保留策略不该让每日备份这一轮整体变红。
   */
  workItemRetention?: () => Promise<unknown> | unknown;
  /**
   * P-e 后半（D180）：uploads 的回收站扫描（扫一轮 + 物理删满 7 天的），由 `server.ts` 接到
   * `Platform.applyUploadsRetention`。
   *
   * **排在当轮备份成功之后**（不是之前）：物理删要带一份备份，备份失败的那一轮根本走不到这里——
   * 也就是「备份失败就跳过物理删」，而且是结构上成立的，不另写一个判据（与 `workItemRetention`
   * 那一行分工不同：工单 / 分身的那一步必须在备份**之前**，否则当轮归档的就是扫描之前的库）。
   */
  uploadsRetention?: () => Promise<unknown> | unknown;
  /**
   * R-17 段 2（D204）：回收站**过期**条目的库行清理，由 `server.ts` 接到 `Platform.applyTrashRetention`。
   *
   * 传进去的是这一轮真的过期的条目（`expiredTrashEntries`），回来的 `blocked` 是「库行这一轮没处理完」
   * 的目录名：那些目录**不删**，留到下一轮再试——目录是库行清理唯一的重试令牌，删了就再也没有第二次机会。
   * 这一步抛错时整轮不删任何回收站目录（同一条道理）。
   */
  botRetention?: (entries: readonly TrashEntry[]) => Promise<unknown> | unknown;
  /**
   * 扩展数据的保留期（#446 m8）：结束超过 30 天的扩展卡片与 entry telemetry，由 `server.ts` 接到
   * `extensionHost.db.pruneRetention()`。与回收站那几步分开：它删的是行、不是目录，失败也不影响别的步骤。
   */
  extensionRetention?: () => Promise<unknown> | unknown;
  /** Test seams. */
  backup?: typeof backupDatabases;
  tar?: typeof runTar;
  /** Override absolute cap for including `uploads/` in daily `bots-*.tar` (defaults to `UPLOADS_ARCHIVE_MAX_BYTES`). */
  uploadsArchiveMaxBytes?: number;
}

/**
 * The argv for `bots-<stamp>.tar`, with the archive name **relative to the backup directory** (the child's `cwd`).
 *
 * Windows has two `tar`s and they disagree about an absolute archive path: GNU tar (Git for Windows) reads the drive
 * letter of "-f C:/data/backups/bots-x.tar.tmp" as a *remote host* and dies with "tar: Cannot connect to C: resolve
 * failed" — the production backup log — while bsdtar (System32) takes it but rejects GNU's escape hatch
 * ("Option --force-local is not supported"). A relative name under `cwd` is the one spelling both accept, and it keeps
 * their argv byte-identical, so nothing has to sniff which implementation sits on PATH: a wrong guess there breaks
 * *every* backup, which is the failure being fixed here.
 *
 * `-C` and `-T` are a directory and a plain file, not archive names, so `host:` parsing never applies to them and
 * both tars take them absolute (measured on GNU tar 1.35 and bsdtar 3.8.9). Members stay `bots/...` either way,
 * because `-C` only changes where they are collected from.
 */
export function botsTarArgs(file: string, dataDir: string, listFile?: string): string[] {
  const args = ['-cf', file, '-C', dataDir];
  if (listFile === undefined) args.push('bots');
  else args.push('--null', '-T', listFile);
  return args;
}

/** A `tar` invocation that failed, with the tool's own stderr (the reason a user needs). */
export class TarError extends Error {
  constructor(message: string, readonly stderr: string) {
    super(message);
    this.name = 'TarError';
  }
}

/**
 * Run `tar` asynchronously: a multi-gigabyte `bots/` must not block the event loop for every chat request.
 *
 * `cwd` is the backup directory and the `-f` name inside `args` is relative to it (`botsTarArgs`): the one
 * spelling of an archive path that GNU tar and bsdtar both accept on Windows. `windowsHide` keeps a console window
 * from flashing when the caller has no console.
 */
function runTar(args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', args, { cwd, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      // Bounded: tar can be chatty on a broken pipe, and the log line only needs the first hint.
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      reject(
        new TarError(
          error.code === 'ENOENT' ? '系统里没有 tar，Bot 目录没有打进备份' : `tar 启动失败：${error.message}`,
          stderr,
        ),
      );
    });
    child.on('close', (code) => {
      if (code === 0) return resolve();
      reject(new TarError(`tar 退出码 ${code ?? 'unknown'}`, stderr.trim()));
    });
  });
}

/** `tar -tf`: the member names of an archive, for the "did uploads slip in" check. */
function listTar(file: string, cwd: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', ['-tf', file], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const out: Buffer[] = [];
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => reject(new TarError(`tar -tf 启动失败：${error.message}`, stderr)));
    child.on('close', (code) => {
      if (code !== 0) return reject(new TarError(`tar -tf 退出码 ${code ?? 'unknown'}`, stderr.trim()));
      // bsdtar (System32) terminates every member name with CRLF on Windows, GNU tar with LF. A trailing CR makes
      // each name look absent to the self-check below, which then reports a perfectly good archive as incomplete.
      resolve(
        Buffer.concat(out)
          .toString('utf8')
          .split('\n')
          .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
          .filter((line) => line.length > 0),
      );
    });
  });
}

/** Every file the daily pass writes; `daily-state.json` and stray temp files are left alone by the pruner. */
const DAILY_FILE_RE =
  /^(bot|memory|runtime|extensions|bots)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-\d+)?\.(db|tar)$/;

export interface DailyPruneResult {
  removed: Array<{ file: string; reason: string }>;
  keptSets: number;
}

/**
 * Delete daily backup sets beyond the count and the age limit.
 *
 * A *set* is every file carrying one timestamp tag: the `.db` copies and the `bots` archive. Deleting half a
 * set would leave an archive nobody can pair with a database, so the whole stamp goes together. The reason is
 * returned (and logged) per file — a retention pass that deletes silently is impossible to audit.
 */
export function pruneDailyDir(options: {
  dir: string;
  keep?: number;
  keepDays?: number;
  now?: () => number;
}): DailyPruneResult {
  const keep = Math.max(1, options.keep ?? DAILY_KEEP);
  const keepDays = Math.max(1, options.keepDays ?? DAILY_KEEP_DAYS);
  const now = options.now ? options.now() : Date.now();
  const result: DailyPruneResult = { removed: [], keptSets: 0 };
  let names: string[];
  try {
    names = fs.readdirSync(options.dir);
  } catch {
    return result;
  }
  const byStamp = new Map<string, string[]>();
  for (const name of names) {
    const match = DAILY_FILE_RE.exec(name);
    if (!match) continue;
    const stamp = match[2]!;
    const files = byStamp.get(stamp);
    if (files) files.push(name);
    else byStamp.set(stamp, [name]);
  }
  // Newest first: the tag is an ISO timestamp, so string order is time order.
  const stamps = [...byStamp.keys()].sort().reverse();
  const cutoff = now - keepDays * DAY;
  const doomed = new Map<string, string>();
  stamps.forEach((stamp, index) => {
    if (index >= keep) {
      doomed.set(stamp, `超过保留份数 ${keep} 份`);
      return;
    }
    if (stampMs(stamp) < cutoff) doomed.set(stamp, `超过保留天数 ${keepDays} 天`);
  });
  result.keptSets = stamps.length - doomed.size;
  for (const [stamp, reason] of doomed) {
    for (const name of byStamp.get(stamp) ?? []) {
      const file = path.join(options.dir, name);
      try {
        fs.rmSync(file, { force: true });
        result.removed.push({ file: name, reason });
        log.info(`每日备份：删除 ${name}（${reason}）`);
      } catch (error) {
        log.warn(`每日备份：删除 ${name} 失败（${reason}），下次再试`, error);
      }
    }
  }
  return result;
}

/** `2026-11-12T03-00-00-000Z` back to epoch ms (the colons a filename cannot carry are put back). */
function stampMs(stamp: string): number {
  return Date.parse(stamp.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z'));
}

/**
 * Daily backup of the databases and the bot directories, plus the retention passes that depend on them.
 *
 * Runs from `server.ts` after `platform.start()`, **not** from a bot's `Scheduler`: the first run has to work on
 * a fresh install with no bot and no model configured (G-14 says that state is normal), and a cron entry belongs
 * to one bot. Scheduling is a chained `setTimeout` (`UploadsGc`'s pattern): a run that takes minutes must not
 * queue the next one behind it, and the handle is `unref()`ed so a pending backup never keeps the process alive.
 */
export class MaintenanceService {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = false;
  private state: DailyBackupState | null | undefined;
  private lastResult: DailyBackupResult | null = null;

  constructor(private readonly deps: MaintenanceDeps = {}) {}

  private get uploadsArchiveMaxBytes(): number {
    return this.deps.uploadsArchiveMaxBytes ?? UPLOADS_ARCHIVE_MAX_BYTES;
  }

  private get dataDir(): string {
    return this.deps.dataDir ?? PATHS.data;
  }

  get dir(): string {
    return path.join(this.dataDir, DAILY_BACKUP_DIR);
  }

  private clock(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private stateFile(): string {
    return path.join(this.dataDir, 'backups', DAILY_STATE_FILE);
  }

  /** `daily-state.json` as last written. Cached: `/health` must not read a file per request. */
  lastBackup(): DailyBackupState | null {
    if (this.state === undefined) this.state = this.readState();
    return this.state;
  }

  /** Where the state lived before G-38 (`backups/daily/last.json`); read once as a fallback, removed on the next write. */
  private legacyStateFile(): string {
    return path.join(this.dir, LEGACY_DAILY_STATE_FILE);
  }

  private readState(): DailyBackupState | null {
    // Upgrade path (D229): no `daily-state.json` yet, so the record still sits in the old place. Without this the
    // first boot after the upgrade would show "no backup" on `/health` and redo a backup that is not due.
    const file = fs.existsSync(this.stateFile()) ? this.stateFile() : this.legacyStateFile();
    const raw = readJson<Partial<DailyBackupState> | null>(file, null);
    if (!raw || typeof raw !== 'object') return null;
    const omitted =
      raw.uploadsOmittedReason === 'quota' ||
      raw.uploadsOmittedReason === 'archive_cap' ||
      raw.uploadsOmittedReason === 'degraded'
        ? raw.uploadsOmittedReason
        : undefined;
    return {
      at: typeof raw.at === 'number' ? raw.at : null,
      ok: raw.ok === true,
      attemptAt: typeof raw.attemptAt === 'number' ? raw.attemptAt : null,
      note: typeof raw.note === 'string' ? raw.note : undefined,
      includesUploads: raw.includesUploads === true,
      ...(omitted ? { uploadsOmittedReason: omitted } : {}),
    };
  }

  private writeState(state: DailyBackupState): void {
    this.state = state;
    try {
      ensureDir(path.dirname(this.stateFile()));
      writeTextAtomic(this.stateFile(), JSON.stringify(state, null, 2));
    } catch (error) {
      // A backup that worked but cannot record itself is still better than nothing; say so loudly.
      log.warn('每日备份：写入 daily-state.json 失败（/health 会继续显示上一次的记录）', error);
      return;
    }
    // The new file is written: the pre-G-38 copy is now stale and only misleads whoever looks into `daily/`.
    try {
      fs.rmSync(this.legacyStateFile(), { force: true });
    } catch (error) {
      log.warn('每日备份：删除旧的 daily/last.json 失败，下次再试', error);
    }
  }

  /** Start the clock. A backup younger than a day is not redone; a missing or stale one runs now. */
  start(): void {
    if (this.timer || this.stopped) return;
    const state = this.lastBackup();
    const now = this.clock();
    const dueAt = state?.at ? state.at + DAILY_INTERVAL_MS : 0;
    const delay = Math.max(0, dueAt - now);
    if (delay > 0 && state?.at) {
      log.info(
        `每日备份：跳过，最近一次成功在 ${new Date(state.at).toISOString()}（${Math.round(
          (now - state.at) / 60000,
        )} 分钟前），${Math.round(delay / 60000)} 分钟后到期`,
      );
      this.arm(delay);
      return;
    }
    log.info(`每日备份：${Math.round(MAINTENANCE_FIRST_DELAY_MS / 1000)} 秒后在后台开始一轮（不阻塞监听）`);
    this.arm(MAINTENANCE_FIRST_DELAY_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private arm(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runOnce().finally(() => {
        if (this.stopped) return;
        this.arm(this.nextDelay());
      });
    }, Math.max(0, delayMs));
    this.timer.unref?.();
  }

  /**
   * 回收站的过期清理：**先库行、后目录**（R-17 段 2 / D204）。
   *
   * 顺序反过来就是本段要修的坑：目录删了、库行还在，`runtime.db` 的正文与 `thread_index` 的行就再也没有
   * 清理的机会（§10.2 实测的「只删磁盘目录，DB 行一行不动」）。
   *
   * 库行那一步失败 / 有条目被 `blocked`（还有轮次在跑）时**这一轮一个目录都不删**，`pruneTrash` 的
   * `filter` 把那些条目留在原处当重试令牌。成功路径与失败路径都用它：一条目录都不允许在没有库行结论的
   * 情况下消失。成功路径的语义是「库行清完 → 目录删掉」，失败路径证明的是「删目录这件事不依赖当轮备份，
   * 但库行清不干净就不删目录」。
   */
  private async sweepTrash(now: number): Promise<string[]> {
    const expired = expiredTrashEntries({
      dataDir: this.dataDir,
      now: () => now,
      retentionDays: TRASH_RETENTION_DAYS,
    });
    const blocked = new Set<string>();
    if (expired.length > 0 && this.deps.botRetention) {
      try {
        const outcome = (await this.deps.botRetention(expired)) as
          | { ok?: boolean; purged?: number; blocked?: string[]; failures?: string[] }
          | undefined;
        for (const dirname of outcome?.blocked ?? []) blocked.add(dirname);
        if (outcome?.ok === false || blocked.size > 0) {
          log.warn(
            `回收站：${expired.length} 个过期条目里有 ${blocked.size} 个库行没处理完，` +
              `这一轮先不删它们的目录（下次再试）：${(outcome?.failures ?? []).join('；').slice(0, 300)}`,
          );
        }
      } catch (error) {
        log.warn('回收站：过期条目的库行清理失败，这一轮一个目录都不删，下次再试', error);
        return [];
      }
    }
    const botRemoved = pruneTrash({
      dataDir: this.dataDir,
      now: () => now,
      retentionDays: TRASH_RETENTION_DAYS,
      filter: (entry) => !blocked.has(entry.dirname),
    }).removed;
    const extRemoved = pruneExtensionTrash({
      dataDir: this.dataDir,
      now: () => now,
      retentionDays: TRASH_RETENTION_DAYS,
    }).removed;
    return [...botRemoved, ...extRemoved];
  }

  private nextDelay(): number {
    const state = this.lastBackup();
    if (!state) return 0;
    const now = this.clock();
    if (state.ok && state.at) return Math.max(60_000, state.at + DAILY_INTERVAL_MS - now);
    return DAILY_RETRY_MS;
  }

  /** The last run's full result, for tests; `null` before the first run in this process. */
  lastResultView(): DailyBackupResult | null {
    return this.lastResult;
  }

  /**
   * One backup round. Never throws: a full disk or a missing `tar` must not take the server down, and the caller
   * (a timer) has nothing useful to do with an exception. `skipped` is a normal answer, not a failure.
   */
  async runOnce(options: { force?: boolean } = {}): Promise<DailyBackupResult> {
    const now = this.clock();
    const started = performance.now();
    const result: DailyBackupResult = {
      ok: false,
      outcome: 'failed',
      stamp: fsStamp(now),
      at: now,
      durationMs: 0,
      dir: this.dir,
      databases: [],
      removed: [],
      trashRemoved: [],
    };
    if (this.running) {
      log.info('每日备份：上一轮还在跑，这一轮跳过');
      result.outcome = 'skipped';
      result.note = '上一轮还在跑';
      result.durationMs = Math.round(performance.now() - started);
      return result;
    }
    const state = this.lastBackup();
    if (!options.force && state?.ok && state.at && now - state.at < DAILY_INTERVAL_MS) {
      log.info('每日备份：跳过，24 小时内已经成功过一次');
      result.outcome = 'skipped';
      result.note = '24 小时内已经成功过一次';
      result.durationMs = Math.round(performance.now() - started);
      return result;
    }
    this.running = true;
    try {
      // P-e 前半（D176）：`work_items` / `work_items_trash` 的保留。放在备份之前，这一轮归档的就是扫描之后的库
      // （刚搬进 trash 的行也在里面）。它自己失败不成这一轮的失败：下一轮再试，备份照跑。
      try {
        await this.deps.workItemRetention?.();
      } catch (error) {
        log.warn('P-e 保留扫描（任务 / 分身回收站）失败，这一轮跳过，下次再试', error);
      }
      // A `*.tar.tmp` left by a killed process is never a usable artifact; drop it before this round adds its own
      // (G-35). Recorded in `removed` so "what was deleted and why" stays auditable on both outcomes.
      result.removed.push(...this.sweepArchiveTemps());
      const backup = await (this.deps.backup ?? backupDatabases)({
        dataDir: this.dataDir,
        dir: this.dir,
        targets: DAILY_BACKUP_TARGETS,
        keep: DAILY_KEEP,
        // A half-written set must not occupy a retention slot in a directory nobody inspects.
        cleanupOnFailure: true,
        // One clock for the databases and the archive: a set is only a set while the tags match.
        now: () => now,
      });
      result.databases = backup.files;
      result.bots = await this.archiveBots(result.stamp);
      // `backupDatabases` already pruned by count; the age rule is ours, and it must see the archive too.
      result.removed = pruneDailyDir({
        dir: this.dir,
        keep: DAILY_KEEP,
        keepDays: DAILY_KEEP_DAYS,
        now: () => now,
      }).removed;
      result.trashRemoved = await this.sweepTrash(now);
      // #446 m8：扩展卡片 / entry telemetry 的 30 天保留期。只删行，与上面的目录回收站互不影响；
      // 失败只记一条警告——一条保留策略不该让每日备份这一轮变红。
      try {
        const pruned = (await this.deps.extensionRetention?.()) as { cards?: number; telemetry?: number } | undefined;
        if (pruned) {
          result.extensionRetention = { cards: Number(pruned.cards ?? 0), telemetry: Number(pruned.telemetry ?? 0) };
        }
      } catch (error) {
        log.warn('扩展数据保留扫描失败，这一轮跳过，下次再试', error);
      }
      // P-e 后半（D180）：uploads 回收站。**放在备份之后**：这一行跑到了，就说明当轮备份成功了；
      // 备份失败的一轮会直接跳到下面的 catch，一个文件都不会物理删。自己失败不成这一轮的失败（文件还在回收站里）。
      try {
        const retention = (await this.deps.uploadsRetention?.()) as
          | { trashed?: number; purged?: number; deferred?: number; ok?: boolean }
          | undefined;
        if (retention) {
          result.uploadsRetention = {
            trashed: Number(retention.trashed ?? 0),
            purged: Number(retention.purged ?? 0),
            deferred: Number(retention.deferred ?? 0),
            ok: retention.ok !== false,
          };
        }
      } catch (error) {
        log.warn('uploads 保留（回收站）失败，这一轮跳过，下次再试', error);
      }
      result.ok = true;
      result.outcome = 'done';
      result.durationMs = Math.round(performance.now() - started);
      const bytes = backup.files.reduce((sum, file) => sum + file.bytes, 0) + (result.bots?.bytes ?? 0);
      log.info(
        `每日备份：完成 ${result.stamp} — ${backup.files.length} 个库，共 ${bytes} 字节（含归档），` +
          `删掉 ${result.removed.length} 个旧文件、${result.trashRemoved.length} 个回收站条目；` +
          `保留 ${DAILY_KEEP} 份 / ${DAILY_KEEP_DAYS} 天`,
      );
      this.writeState({
        at: now,
        ok: true,
        attemptAt: now,
        note: result.bots?.reason,
        includesUploads: result.bots?.includesUploads === true,
        ...(result.bots?.uploadsOmittedReason ? { uploadsOmittedReason: result.bots.uploadsOmittedReason } : {}),
      });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const stderr = error instanceof TarError && error.stderr ? `（${error.stderr}）` : '';
      result.error = `${message}${stderr}`;
      result.durationMs = Math.round(performance.now() - started);
      log.error(`每日备份：失败 — ${result.error}；${Math.round(DAILY_RETRY_MS / 60000)} 分钟后重试`, error);
      // A round that failed produced **no usable set**, so it leaves nothing behind (G-35): the database copies
      // this round already wrote are deleted here (the tar half used to survive, and a retry loop — every hour —
      // then kept them all). The same reason `cleanupOnFailure` exists: an incomplete set must not occupy a
      // retention slot, otherwise a failing tar would slowly push the last *complete* sets out of the directory.
      const orphaned = result.databases.length;
      for (const written of result.databases) {
        try {
          fs.rmSync(written.file, { force: true });
        } catch (cleanupError) {
          log.warn(`每日备份：删除本轮未完成的副本 ${written.file} 失败，下次再试`, cleanupError);
        }
      }
      result.databases = [];
      // Retention no longer waits for a successful round to run (G-35): a directory whose rounds keep failing still
      // has to shrink, and every file removed says why.
      try {
        const pruned = pruneDailyDir({
          dir: this.dir,
          keep: DAILY_KEEP,
          keepDays: DAILY_KEEP_DAYS,
          now: () => now,
        });
        result.removed.push(...pruned.removed);
        result.removed.push(...this.sweepArchiveTemps());
        result.trashRemoved = await this.sweepTrash(now);
      } catch (cleanupError) {
        log.warn('每日备份：失败后清理旧文件也失败了，下次再试', cleanupError);
      }
      if (orphaned > 0) {
        log.warn(`每日备份：删掉本轮已写的 ${orphaned} 个库副本（没有归档的不算一份备份）`);
      }
      // Keep `at` (the last success) so the 24h rule and `/health` still describe the real state.
      this.writeState({
        at: state?.at ?? null,
        ok: false,
        attemptAt: now,
        note: `备份失败：${message}`.slice(0, 300),
        includesUploads: state?.includesUploads,
        ...(state?.uploadsOmittedReason ? { uploadsOmittedReason: state.uploadsOmittedReason } : {}),
      });
      return result;
    } finally {
      this.running = false;
      this.lastResult = result;
    }
  }

  /**
   * Delete leftover `*.tar.tmp` files: an archive that never got its `rename` (G-35).
   *
   * A failed `tar` deletes its own temp file, so what is left here is from a process that was killed mid-archive.
   * Nothing can use such a file (the name says it is unfinished) and a retry loop would collect one per hour.
   * Files younger than `STALE_ARCHIVE_TMP_MS` are left alone so a slow archive in another process is not cut off.
   */
  private sweepArchiveTemps(): Array<{ file: string; reason: string }> {
    const removed: Array<{ file: string; reason: string }> = [];
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return removed;
    }
    const cutoff = this.clock() - STALE_ARCHIVE_TMP_MS;
    for (const name of names) {
      if (!name.endsWith('.tar.tmp')) continue;
      const full = path.join(this.dir, name);
      try {
        if (fs.statSync(full).mtimeMs > cutoff) continue;
        fs.rmSync(full, { force: true });
        removed.push({ file: name, reason: '未完成的归档（tar 中途失败或进程被杀）' });
        log.info(`每日备份：删除 ${name}（未完成的归档）`);
      } catch (error) {
        log.warn(`每日备份：删除 ${name} 失败，下次再试`, error);
      }
    }
    return removed;
  }

  /**
   * `bots/` as one archive, with `uploads/` in or out depending on the quota.
   *
   * Above 80% of `uploads.quotaMb` the archive carries metadata only: the user's own uploads are already on disk
   * once, and seven copies of them is how the backup eats the space it is protecting (D152). The decision is
   * written into the log line, `daily-state.json` and the API so it is never a silent omission.
   */
  private async archiveBots(stamp: string): Promise<BotsArchive | undefined> {
    if (!fs.existsSync(path.join(this.dataDir, 'bots'))) {
      log.warn('每日备份：没有 bots 目录，跳过 Bot 归档');
      return undefined;
    }
    const usage = this.readUploadsUsage();
    const quotaBytes = usage.quotaMb * 1024 * 1024;
    const ratio = quotaBytes > 0 ? usage.totalBytes / quotaBytes : 0;
    const limitBytes = quotaBytes * UPLOADS_ARCHIVE_MAX_RATIO;
    const sizes = await this.measureBots();
    const botsRatio = quotaBytes > 0 ? sizes.total / quotaBytes : 0;
    const overUploadsCap = usage.totalBytes > this.uploadsArchiveMaxBytes;
    const overRatio = quotaBytes > 0 && (ratio > UPLOADS_ARCHIVE_MAX_RATIO || botsRatio > UPLOADS_ARCHIVE_MAX_RATIO);
    const overQuota = overRatio || overUploadsCap;
    const includesUploads = !overQuota;
    // G-37: second tier. Even without uploads the tree may be too big or the disk too tight: metadata only.
    const estimated = includesUploads ? sizes.total : sizes.withoutUploads;
    const free = this.freeBytes();
    let degraded: string | undefined;
    if (free !== undefined && free < estimated * DISK_FREE_MULTIPLIER) {
      degraded = `磁盘剩余空间不足（剩 ${free} 字节，预计归档 ${estimated} 字节，需要 ${DISK_FREE_MULTIPLIER} 倍余量）`;
    } else if (quotaBytes > 0 && sizes.withoutUploads > limitBytes) {
      degraded = `bots 目录（不含 uploads）${sizes.withoutUploads} 字节，超过配额 ${usage.quotaMb} MB 的 ${Math.round(
        UPLOADS_ARCHIVE_MAX_RATIO * 100,
      )}%`;
    }
    const metadataOnly = degraded !== undefined;
    const archiveUploads = includesUploads && !metadataOnly;
    ensureDir(this.dir);
    const name = `bots-${stamp}.tar`;
    const file = path.join(this.dir, name);
    // **Write `*.tar.tmp`, then `rename`** (G-35): a `tar` that dies half-way used to leave
    // `bots-<stamp>.tar` behind (5,252,120 bytes measured), which looks like a backup to everything that lists
    // the directory and which the retention pass can only remove as part of a whole set. `rename` inside one
    // directory is atomic, so the final name only ever points at a complete archive.
    const tmp = path.join(this.dir, `${name}.tmp`);
    // What stays out is only ever a bot's **top-level** `home/` / `uploads/` (D229). No `--exclude` patterns:
    // GNU tar does not anchor them and its `*` crosses `/`, and bsdtar's `*` crosses `/` too, so
    // `bots/*/home` also dropped `bots/<id>/skills/foo/home/` and `bots/<id>/memory/uploads/`. Instead the kept
    // top-level entries are listed explicitly (NUL-separated, via `-T`: no argv limit, any file name) — the
    // same command line on GNU tar and bsdtar.
    const skipTop = new Set<string>();
    if (!archiveUploads) skipTop.add('uploads');
    if (metadataOnly) skipTop.add('home');
    let listDir: string | undefined;
    const tarStarted = Date.now();
    try {
      let listFile: string | undefined;
      if (skipTop.size > 0) {
        listDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bots-list-'));
        listFile = path.join(listDir, 'members');
        const entries = this.keptBotEntries(skipTop);
        fs.writeFileSync(listFile, entries.map((entry) => `${entry}\0`).join(''));
      }
      // The archive name is relative on purpose (see `botsTarArgs`): GNU tar reads the drive letter of an absolute
      // -f path as a remote host name. `cwd` below is the directory it is relative to.
      const args = botsTarArgs(path.basename(tmp), this.dataDir, listFile);
      await (this.deps.tar ?? runTar)(args, this.dir);
      if (skipTop.size > 0) await this.verifyBotsArchive(tmp, name, skipTop, tarStarted);
      fs.renameSync(tmp, file);
    } catch (error) {
      // Delete both names: the half-written temp and anything an older run left under the final name. A retry
      // once an hour must not add one more dead archive every hour.
      for (const leftover of [tmp, file]) {
        try {
          fs.rmSync(leftover, { force: true });
        } catch (cleanupError) {
          log.warn(`每日备份：删除未完成的归档 ${leftover} 失败，下次再试`, cleanupError);
        }
      }
      throw error;
    } finally {
      if (listDir) fs.rmSync(listDir, { recursive: true, force: true });
    }
    const bytes = fs.statSync(file).size;
    const uploadsOmittedReason: UploadsOmittedReason | undefined = metadataOnly
      ? 'degraded'
      : overRatio
        ? 'quota'
        : overUploadsCap
          ? 'archive_cap'
          : undefined;
    const reason = metadataOnly
      ? `${degraded}，本次仅备份元数据，不含上传文件，也不含 home/`
      : overQuota
      ? overRatio
        ? ratio > UPLOADS_ARCHIVE_MAX_RATIO
          ? `uploads 已占配额 ${usage.quotaMb} MB 的 ${Math.round(ratio * 100)}%（超过 ${Math.round(
              UPLOADS_ARCHIVE_MAX_RATIO * 100,
            )}%），本次只备元数据，不含上传文件`
          : `bots 目录合计 ${sizes.total} 字节，占配额 ${usage.quotaMb} MB 的 ${Math.round(
              botsRatio * 100,
            )}%（超过 ${Math.round(UPLOADS_ARCHIVE_MAX_RATIO * 100)}%），本次不含上传文件`
        : `本次备份不包含上传文件（uploads 合计 ${usage.totalBytes} 字节，超过 ${Math.round(
            this.uploadsArchiveMaxBytes / (1024 * 1024),
          )} MB 归档上限），这些文件没有其他备份`
      : undefined;
    if (reason) log.warn(`每日备份：${reason}`);
    else if (usage.totalBytes > 0) {
      log.info(
        `每日备份：bots 归档包含 uploads（${usage.totalBytes} 字节，占配额 ${usage.quotaMb} MB 的 ${Math.round(
          ratio * 100,
        )}%）`,
      );
    }
    return {
      file: name,
      bytes,
      includesUploads: archiveUploads,
      reason,
      ...(uploadsOmittedReason ? { uploadsOmittedReason } : {}),
    };
  }

  /**
   * `bots/<id>/<entry>` for every top-level entry that goes into the archive, relative to `dataDir`.
   *
   * A bot directory that is empty goes in as itself (recursion is harmless then); a bot directory that cannot
   * be read fails the round — passing it whole would smuggle `home/` back in. Plain files and symlinks directly
   * under `bots/` go in as they are (tar stores a symlink, never follows it).
   */
  private keptBotEntries(skipTop: Set<string>): string[] {
    const root = path.join(this.dataDir, 'bots');
    const out: string[] = [];
    for (const bot of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const botRel = `bots/${bot.name}`;
      if (!bot.isDirectory()) {
        out.push(botRel);
        continue;
      }
      const children = fs.readdirSync(path.join(root, bot.name));
      if (children.length === 0) {
        out.push(botRel);
        continue;
      }
      for (const child of children.sort()) {
        if (!skipTop.has(child)) out.push(`${botRel}/${child}`);
      }
    }
    return out;
  }

  /**
   * The archive self-check when something was left out (D229): no top-level `home/` / `uploads/` slipped in,
   * **and** nothing else went missing — every directory, file and symlink under `bots/` outside the skipped
   * top-level entries must be a member. Entries whose ctime is newer than the start of `tar` (created or
   * renamed meanwhile) are not held against the archive, and neither are names `tar -t` may print escaped
   * (anything but printable ASCII anywhere in the path, a backslash) or sockets/FIFOs tar skips. Async walk: no event-loop stall.
   */
  private async verifyBotsArchive(tmp: string, name: string, skipTop: Set<string>, startedMs: number): Promise<void> {
    const members = new Set((await listTar(path.basename(tmp), this.dir)).map((member) => member.replace(/\/+$/, '')));
    for (const member of members) {
      const parts = member.split('/');
      if (parts.length >= 3 && parts[0] === 'bots' && skipTop.has(parts[2]!)) {
        throw new Error(`bots 归档应当不含 ${parts[2]}，但里面仍然有：${name}`);
      }
    }
    const missing: string[] = [];
    const plain = /^[\x20-\x5b\x5d-\x7e]+$/;
    const walk = async (rel: string, depth: number): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(path.join(this.dataDir, rel), { withFileTypes: true });
      } catch {
        return; // vanished mid-check
      }
      for (const entry of entries) {
        if (depth === 1 && skipTop.has(entry.name)) continue;
        const childRel = `${rel}/${entry.name}`;
        const isDir = entry.isDirectory();
        // A bot directory itself is implicit (only its children are listed); escaped names cannot be compared.
        const expected = (isDir ? depth > 0 : entry.isFile() || entry.isSymbolicLink()) && plain.test(childRel);
        if (expected && !members.has(childRel)) {
          try {
            const st = await fs.promises.lstat(path.join(this.dataDir, childRel));
            if (st.ctimeMs < startedMs) missing.push(childRel);
          } catch {
            // deleted after tar ran: fine
          }
          if (missing.length >= 5) return;
        }
        if (isDir) {
          await walk(childRel, depth + 1);
          if (missing.length >= 5) return;
        }
      }
    };
    await walk('bots', 0);
    if (missing.length > 0) {
      throw new Error(`bots 归档缺少本该在里面的内容（${missing.join('、')}）：${name}`);
    }
  }

  private freeBytes(): number | undefined {
    try {
      ensureDir(this.dir);
      const st = (this.deps.statfs ?? ((dir: string) => fs.statfsSync(dir)))(this.dir);
      return Number(st.bavail) * Number(st.bsize);
    } catch (error) {
      log.warn('每日备份：读取磁盘剩余空间失败，跳过余量检查', error);
      return undefined;
    }
  }

  /**
   * Whole `bots/` size and the part outside `bots/<id>/uploads`. `lstat` only: symlinks are counted, never followed.
   *
   * Async on purpose: a large `bots/` tree used to be walked with `readdirSync` + `lstatSync`, which stalled the
   * event loop (HTTP, SSE, running work) for the whole walk. `fs.promises` runs each call on the libuv pool, and
   * the `lstat`s of one directory go out in batches of `MEASURE_STAT_BATCH` so a wide directory does not queue
   * thousands of requests at once. Same numbers as before: unreadable directories and entries that vanish
   * mid-walk count as 0.
   */
  async measureBots(): Promise<{ total: number; withoutUploads: number }> {
    let total = 0;
    let withoutUploads = 0;
    const walk = async (dir: string, depth: number, inUploads: boolean): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      const files: string[] = [];
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full, depth + 1, inUploads || (depth === 1 && entry.name === 'uploads'));
          continue;
        }
        files.push(full);
      }
      for (let i = 0; i < files.length; i += MEASURE_STAT_BATCH) {
        const sizes = await Promise.all(
          files.slice(i, i + MEASURE_STAT_BATCH).map(async (full) => {
            try {
              return (await fs.promises.lstat(full)).size;
            } catch {
              return 0; // vanished mid-walk
            }
          }),
        );
        for (const size of sizes) {
          total += size;
          if (!inUploads) withoutUploads += size;
        }
      }
    };
    await walk(path.join(this.dataDir, 'bots'), 0, false);
    return { total, withoutUploads };
  }

  private readUploadsUsage(): { totalBytes: number; totalFiles: number; quotaMb: number; retentionDays: number } {
    const policy = uploadsGcPolicy();
    const quotaMb = this.deps.quotaMb ? this.deps.quotaMb() : policy.quotaMb;
    // Resolved against `dataDir`, not `PATHS`: the quota decision has to describe the tree we are about to tar.
    const dirOf = this.deps.dirOf ?? ((botId: string) => path.join(this.dataDir, 'bots', botId, 'uploads'));
    try {
      const usage = uploadsUsage(this.deps.botIds ? this.deps.botIds() : [], dirOf);
      return {
        totalBytes: usage.totalBytes,
        totalFiles: usage.totalFiles,
        quotaMb,
        retentionDays: policy.retentionDays,
      };
    } catch (error) {
      // No number means no reason to leave uploads out: keep the archive complete and say we could not tell.
      log.warn('每日备份：统计 uploads 占用失败，本次按「未超配额」处理（归档包含 uploads）', error);
      return { totalBytes: 0, totalFiles: 0, quotaMb, retentionDays: policy.retentionDays };
    }
  }
}
