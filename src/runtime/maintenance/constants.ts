import path from 'node:path';
import { DEFAULT_DAILY_BACKUP_KEEP } from '../../contracts/backup.js';
import { createLogger } from '../../log.js';

export const log = createLogger('maintenance');

const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;

/** Default number of daily backup sets kept when `backup.dailyKeep` is unset. Retention is by count only. */
export const DEFAULT_DAILY_KEEP = DEFAULT_DAILY_BACKUP_KEEP;
/**
 * What the daily pass copies. `BACKUP_TARGETS` (the upgrade pair) deliberately omits `memory.db` — it is rebuildable
 * — but a daily archive is also the answer to "I deleted something last week", so the memory index goes in too.
 */
export const DAILY_BACKUP_TARGETS = ['bot.db', 'memory.db', 'runtime.db', 'kernel-plugins.db', 'entry-telemetry.db'] as const;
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
 * `UPLOADS_ARCHIVE_MAX_BYTES`. Above either limit the archive carries metadata only (D152): several full copies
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
