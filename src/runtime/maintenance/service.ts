import fs from 'node:fs';
import path from 'node:path';
import { PATHS, ensureDir } from '../../config.js';
import type { TrashEntry } from '../../domain/trash.js';
import type { backupDatabases } from '../../ops/backup/index.js';
import type { BackupFile } from '../../ops/backup/index.js';
import { fsStamp, readJson, writeTextAtomic } from '../../util/files.js';
import { runDailyBackupRound } from './backup-round.js';
import { measureBotsDirectory } from './bots-fs.js';
import {
  DAILY_BACKUP_DIR,
  DAILY_INTERVAL_MS,
  DAILY_RETRY_MS,
  DAILY_STATE_FILE,
  LEGACY_DAILY_STATE_FILE,
  MAINTENANCE_FIRST_DELAY_MS,
  UPLOADS_ARCHIVE_MAX_BYTES,
  log,
} from './constants.js';
import { parseDailyBackupState } from './state.js';
import type { runTar } from './tar.js';
import type { BotsArchive, DailyBackupState } from './types.js';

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
  kernelPluginsTrashRemoved?: string[];
  /** P-e 后半：这一轮 uploads 的回收站扫描（`Platform.applyUploadsRetention` 的计数）。 */
  uploadsRetention?: { trashed: number; purged: number; deferred: number; ok: boolean };
  /** 这一轮消息性能指标保留扫描删掉的行数（`EntryTelemetryDb.pruneRetention`）。 */
  telemetryRetention?: { telemetry: number };
  error?: string;
  note?: string;
}

export interface MaintenanceDeps {
  dataDir?: string;
  botIds?: () => string[];
  now?: () => number;
  quotaMb?: () => number;
  dirOf?: (botId: string) => string;
  statfs?: (dir: string) => { bavail: number; bsize: number };
  dailyKeep?: () => number;
  workItemRetention?: () => Promise<unknown> | unknown;
  uploadsRetention?: () => Promise<unknown> | unknown;
  botRetention?: (entries: readonly TrashEntry[]) => Promise<unknown> | unknown;
  telemetryRetention?: () => Promise<unknown> | unknown;
  backgroundJobRetention?: () => Promise<unknown> | unknown;
  backup?: typeof backupDatabases;
  tar?: typeof runTar;
  uploadsArchiveMaxBytes?: number;
}

/**
 * Daily backup of the databases and the bot directories, plus the retention passes that depend on them.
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

  isRunning(): boolean {
    return this.running;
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

  private legacyStateFile(): string {
    return path.join(this.dir, LEGACY_DAILY_STATE_FILE);
  }

  private readState(): DailyBackupState | null {
    const file = fs.existsSync(this.stateFile()) ? this.stateFile() : this.legacyStateFile();
    const raw = readJson<Partial<DailyBackupState> | null>(file, null);
    return parseDailyBackupState(raw);
  }

  private writeState(state: DailyBackupState): void {
    this.state = state;
    try {
      ensureDir(path.dirname(this.stateFile()));
      writeTextAtomic(this.stateFile(), JSON.stringify(state, null, 2));
    } catch (error) {
      log.warn('每日备份：写入 daily-state.json 失败（/health 会继续显示上一次的记录）', error);
      return;
    }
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

  async runOnce(options: { force?: boolean } = {}): Promise<DailyBackupResult> {
    const now = this.clock();
    const started = performance.now();
    if (this.running) {
      log.info('每日备份：上一轮还在跑，这一轮跳过');
      return {
        ok: false,
        outcome: 'skipped',
        stamp: fsStamp(now),
        at: now,
        durationMs: Math.round(performance.now() - started),
        dir: this.dir,
        databases: [],
        removed: [],
        trashRemoved: [],
        note: '上一轮还在跑',
      };
    }
    const state = this.lastBackup();
    if (!options.force && state?.ok && state.at && now - state.at < DAILY_INTERVAL_MS) {
      log.info('每日备份：跳过，24 小时内已经成功过一次');
      return {
        ok: false,
        outcome: 'skipped',
        stamp: fsStamp(now),
        at: now,
        durationMs: Math.round(performance.now() - started),
        dir: this.dir,
        databases: [],
        removed: [],
        trashRemoved: [],
        note: '24 小时内已经成功过一次',
      };
    }
    this.running = true;
    let result: DailyBackupResult | null = null;
    try {
      result = await runDailyBackupRound({
        dataDir: this.dataDir,
        dailyDir: this.dir,
        uploadsArchiveMaxBytes: this.uploadsArchiveMaxBytes,
        now,
        started,
        state,
        deps: this.deps,
        writeState: (next) => this.writeState(next),
      });
      return result;
    } finally {
      this.running = false;
      this.lastResult = result;
    }
  }

  async measureBots(): Promise<{ total: number; withoutUploads: number; metadataOnly: number }> {
    return await measureBotsDirectory(this.dataDir);
  }
}
