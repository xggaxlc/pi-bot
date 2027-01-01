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
