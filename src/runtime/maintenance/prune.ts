import fs from 'node:fs';
import path from 'node:path';
import { DAILY_KEEP, DAILY_KEEP_DAYS, DAY, log } from './constants.js';

/**
 * Every file the daily pass writes; `daily-state.json` and stray temp files are left alone by the pruner.
 * Plugin databases are flattened into the backup directory (`plugin-data/feishu/feishu.db` →
 * `plugin-data-feishu-feishu-<stamp>.db`), so they need their own prefix alternative here.
 */
const DAILY_FILE_RE =
  /^(bot|memory|runtime|kernel-plugins|entry-telemetry|extensions|bots|plugin-data-[A-Za-z0-9._-]+)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-\d+)?\.(db|tar)$/;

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
