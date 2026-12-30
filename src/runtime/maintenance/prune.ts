import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_DAILY_KEEP, log } from './constants.js';

/**
 * Every file the daily pass writes; `daily-state.json` and stray temp files are left alone by the pruner.
 * Plugin databases are flattened into the backup directory (`plugin-data/feishu/feishu.db` →
 * `plugin-data-feishu-feishu-<stamp>.db`), so they need their own prefix alternative here.
 */
export const DAILY_FILE_RE =
  /^(bot|memory|runtime|kernel-plugins|entry-telemetry|extensions|bots|plugin-data-[A-Za-z0-9._-]+)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-\d+)?\.(db|tar)$/;

/** The set timestamp tag for a daily backup file name, or `undefined` when unrecognized. */
export function dailyBackupStampOf(name: string): string | undefined {
  return DAILY_FILE_RE.exec(name)?.[2];
}

export interface DailyPruneResult {
  removed: Array<{ file: string; reason: string }>;
  keptSets: number;
}

/**
 * Delete daily backup sets beyond the count limit (`keep` sets, this one included).
 *
 * Retention is **by count only** — never by age, so setting keep = 14 works and a streak of failures can
 * never age away the last good backups. A *set* is every file carrying one timestamp tag: the `.db` copies
 * and the `bots` archive. Deleting half a set would leave an archive nobody can pair with a database, so the
 * whole stamp goes together. Callers run this only after a round succeeded.
 */
export function pruneDailyDir(options: { dir: string; keep?: number }): DailyPruneResult {
  const keep = Math.max(1, options.keep ?? DEFAULT_DAILY_KEEP);
  const result: DailyPruneResult = { removed: [], keptSets: 0 };
  let names: string[];
  try {
    names = fs.readdirSync(options.dir);
  } catch {
    return result;
  }
  const byStamp = new Map<string, string[]>();
  for (const name of names) {
    const stamp = dailyBackupStampOf(name);
    if (!stamp) continue;
    const files = byStamp.get(stamp);
    if (files) files.push(name);
    else byStamp.set(stamp, [name]);
  }
  // Newest first: the tag is an ISO timestamp, so string order is time order.
  const stamps = [...byStamp.keys()].sort().reverse();
  result.keptSets = Math.min(stamps.length, keep);
  for (const stamp of stamps.slice(keep)) {
    const reason = `超过保留份数 ${keep} 份`;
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
