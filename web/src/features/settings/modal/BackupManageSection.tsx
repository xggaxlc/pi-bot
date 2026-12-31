import React, { useState } from 'react';
import type {
  BackupListPayload,
  BackupSetInfo,
  BackupType,
  SettingSpec,
  SettingsPayload,
} from '../../../types';
import { useI18n } from '../../../lib/i18n';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';
import { SettingControl, displayValue } from '../SettingControl';
import { formatBackupTime, formatUsageBytes } from './backupFormat';

interface BackupManageSectionProps {
  specs: SettingSpec[];
  drafts: Record<string, string | boolean>;
  sources?: SettingsPayload['sources'];
  disabled: boolean;
  onDraftChange: (key: string, next: string | boolean) => void;
  backupList: BackupListPayload | null;
  backupListError?: string;
  onDeleteBackup?: (type: BackupType, timestamp: string) => Promise<void> | void;
}

const BACKUP_TYPE_KEY: Record<BackupType, string> = {
  daily: 'settings.data.backupTypeDaily',
  upgrade: 'settings.data.backupTypeUpgrade',
  import: 'settings.data.backupTypeImport',
};

/** 备份管理（保留份数、总占用 / 磁盘剩余、备份列表与整份删除）。拆出 DataTab 单独维护。 */
export const BackupManageSection: React.FC<BackupManageSectionProps> = ({
  specs,
  drafts,
  sources,
  disabled,
  onDraftChange,
  backupList,
  backupListError = '',
  onDeleteBackup,
}) => {
  const { t } = useI18n();
  const [pendingDelete, setPendingDelete] = useState<BackupSetInfo | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const latestRemainingCount =
    pendingDelete && backupList
      ? backupList.backups.filter((b) => b.type === pendingDelete.type && b.timestamp !== pendingDelete.timestamp).length
      : 0;

  const typeLabel = (type: BackupType): string => {
    const key = BACKUP_TYPE_KEY[type] ?? BACKUP_TYPE_KEY.daily;
    return t(key as Parameters<typeof t>[0]);
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    setDeleteError('');
    try {
      await onDeleteBackup?.(pendingDelete.type, pendingDelete.timestamp);
      setPendingDelete(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : t('settings.data.backupDeleteFailed'));
      // ConfirmDialog 在 onConfirm 抛错时保持打开，由 description 里的 deleteError 展示原因。
      throw err;
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="py-5 space-y-3.5" data-testid="backup-manage-section">
      <div>
        <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">{t('settings.data.backupSectionTitle')}</h3>
      </div>

      {/* 占用与磁盘剩余：窄屏单列、宽屏两列，数字等宽。 */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 min-w-0">
          <div className="text-[11px] text-[var(--text-muted)]">{t('settings.data.backupTotalUsage')}</div>
          <div className="mt-1 text-[14px] font-semibold text-[var(--text-primary)] tabular-nums" data-testid="backup-total-usage">
            {backupList ? formatUsageBytes(backupList.totalBytes) : t('settings.data.reading')}
          </div>
          {backupList && (
            <div className="mt-0.5 text-[10.5px] text-[var(--text-muted)] break-words">
              {t('settings.data.backupOtherLabel')}：{formatUsageBytes(backupList.otherBytes)}
            </div>
          )}
        </div>
        <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 min-w-0">
          <div className="text-[11px] text-[var(--text-muted)]">{t('settings.data.diskFree')}</div>
          <div className="mt-1 text-[14px] font-semibold text-[var(--text-primary)] tabular-nums" data-testid="backup-disk-free">
            {backupList
              ? backupList.diskFreeBytes !== null
                ? formatUsageBytes(backupList.diskFreeBytes)
                : t('settings.data.diskFreeUnknown')
              : t('settings.data.reading')}
          </div>
        </div>
      </div>

      {/* 两个保留份数：沿用 schema 驱动的 SettingControl，草稿随底部「保存更改」一起提交。 */}
      <div className="space-y-3 pt-1">
        {specs.map((spec) => (
          <SettingControl
            key={spec.key}
            spec={spec}
            draft={drafts[spec.key] ?? displayValue(spec, spec.default)}
            overridden={sources?.[spec.key] === 'global'}
            disabled={disabled}
            onChange={(next) => onDraftChange(spec.key, next)}
          />
        ))}
        <p className="text-[10.5px] text-[var(--text-muted)] leading-relaxed" data-testid="backup-retention-hint">
          {t('settings.data.retentionApplyHint')}
        </p>
      </div>

      {/* 备份列表：整份删除前必须确认；不认识的文件只在「其它」里展示占用，不提供删除入口。 */}
      <div className="space-y-2 pt-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] font-medium text-[var(--text-primary)]">{t('settings.data.backupListTitle')}</span>
          {backupList && (
            <span className="text-[10.5px] text-[var(--text-muted)] tabular-nums">{backupList.backups.length}</span>
          )}
        </div>

        {backupListError && (
          <p role="alert" className="text-[11px] text-rose-600 dark:text-rose-400 leading-relaxed">
            {backupListError}
          </p>
        )}

        {backupList && backupList.backups.length === 0 && (
          <p className="text-[11px] text-[var(--text-muted)]">{t('settings.data.backupListEmpty')}</p>
        )}

        {backupList && backupList.backups.length > 0 && (
          <ul className="space-y-2">
            {backupList.backups.map((item) => (
              <li
                key={`${item.type}:${item.timestamp}`}
                data-testid="backup-item"
                data-backup-type={item.type}
                className="flex flex-wrap items-start justify-between gap-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] p-2.5"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-primary)]">
                      {typeLabel(item.type)}
                    </span>
                    <span className="text-[11.5px] text-[var(--text-primary)] tabular-nums">{formatBackupTime(item.at)}</span>
                    <span className="text-[11px] text-[var(--text-muted)] tabular-nums">{formatUsageBytes(item.bytes)}</span>
                    {item.isLatest && (
                      <span className="rounded border border-[var(--border-strong)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                        {t('settings.data.backupLatestBadge')}
                      </span>
                    )}
                    {item.hasUnrecognized && (
                      <span
                        data-testid="backup-unrecognized-badge"
                        className="rounded border border-amber-500/40 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300"
                      >
                        {t('settings.data.backupUnrecognizedBadge')}
                      </span>
                    )}
                  </div>
                  <details className="text-[10.5px] text-[var(--text-muted)]">
                    <summary className="cursor-pointer select-none w-fit hover:text-[var(--text-primary)]">
                      {t('settings.data.backupFilesSummary', { count: item.files.length })}
                    </summary>
                    <ul className="mt-1 space-y-0.5 pl-2">
                      {item.files.map((file) => (
                        <li key={file.name} className="flex flex-wrap justify-between gap-x-3 gap-y-0.5">
                          <span className="break-all">{file.name}</span>
                          <span className="shrink-0 tabular-nums">{formatUsageBytes(file.bytes)}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                </div>
                <button
                  type="button"
                  data-testid="backup-delete-btn"
                  disabled={disabled || deleting}
                  onClick={() => {
                    setDeleteError('');
                    setPendingDelete(item);
                  }}
                  className={`shrink-0 rounded-[var(--radius-sm)] border px-2.5 py-1 text-[11px] transition-colors ${
                    disabled || deleting
                      ? 'cursor-not-allowed border-[var(--border-subtle)] text-[var(--text-muted)] opacity-60'
                      : 'border-[var(--border-strong)] text-rose-600 dark:text-rose-400 hover:bg-[var(--bg-hover)] cursor-pointer'
                  }`}
                >
                  {t('settings.data.backupDelete')}
                </button>
              </li>
            ))}
          </ul>
        )}

        {backupList && backupList.otherCount > 0 && (
          <p className="text-[10.5px] text-[var(--text-muted)] leading-relaxed" data-testid="backup-other-item">
            {t('settings.data.backupOtherItem', { size: formatUsageBytes(backupList.otherBytes) })}
          </p>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onOpenChange={(open) => {
          if (!open && !deleting) {
            setPendingDelete(null);
            setDeleteError('');
          }
        }}
        title={t('settings.data.deleteBackupConfirmTitle')}
        description={
          <div className="space-y-2 text-left">
            <p>
              {pendingDelete
                ? t('settings.data.deleteBackupConfirmDesc', {
                    typeLabel: typeLabel(pendingDelete.type),
                    time: formatBackupTime(pendingDelete.at),
                    size: formatUsageBytes(pendingDelete.bytes),
                  })
                : ''}
            </p>
            {pendingDelete?.isLatest && (
              <p className="font-medium text-amber-700 dark:text-amber-300" data-testid="delete-latest-warning">
                {latestRemainingCount === 0
                  ? t('settings.data.deleteOnlyBackupWarning')
                  : t('settings.data.deleteLatestWarning', { count: latestRemainingCount })}
              </p>
            )}
            {pendingDelete?.hasUnrecognized && (
              <p className="font-medium text-amber-700 dark:text-amber-300" data-testid="delete-unrecognized-warning">
                {t('settings.data.backupUnrecognizedWarning')}
              </p>
            )}
            {deleteError && (
              <p role="alert" className="text-rose-600 dark:text-rose-400" data-testid="delete-backup-error">
                {deleteError}
              </p>
            )}
          </div>
        }
        confirmText={t('common.delete')}
        variant="danger"
        loading={deleting}
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
};
