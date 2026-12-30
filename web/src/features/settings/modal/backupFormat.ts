import { t } from '../../../lib/i18n';

/** 占用展示（数据 tab）：与后端 `formatBytes` 同一个口径，只用来给人看。 */
export const formatUsageBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
  return `${Math.round(bytes / (1024 * 1024 * 102.4)) / 10} GB`;
};

/** 备份 / 删除时间：本机时区的 `YYYY-MM-DD HH:MM`，不显示秒。 */
export const formatBackupTime = (at: number): string => {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return t('settings.data.backupTimeUnknown');
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`;
};
