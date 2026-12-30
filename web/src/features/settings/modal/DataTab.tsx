import React from 'react';
import type {
  BackupListPayload,
  BackupStatusPayload,
  BackupType,
  SettingSpec,
  SettingsPayload,
  TrashPayload,
  UploadsUsagePayload,
} from '../../../types';
import { useI18n } from '../../../lib/i18n';
import { SettingControl, displayValue } from '../SettingControl';
import { BackupManageSection } from './BackupManageSection';
import { formatBackupTime, formatUsageBytes } from './backupFormat';
import { SettingsPageStack } from './SettingsSection';

export { formatUsageBytes, formatBackupTime } from './backupFormat';

interface DataTabProps {
  specs: SettingSpec[];
  drafts: Record<string, string | boolean>;
  sources?: SettingsPayload['sources'];
  disabled: boolean;
  onDraftChange: (key: string, next: string | boolean) => void;
  uploadsUsage: UploadsUsagePayload | null;
  uploadsUsageError: string;
  onReloadUploadsUsage: () => void;
  backupState: BackupStatusPayload | null;
  backupError: string;
  backupList?: BackupListPayload | null;
  backupListError?: string;
  onDeleteBackup?: (type: BackupType, timestamp: string) => Promise<void> | void;
  trash: TrashPayload | null;
  trashError: string;
  restoring: string;
  onReloadMaintenance: () => void;
  onRestoreFromTrash: (dirname: string) => void;
}

export const DataTab: React.FC<DataTabProps> = ({
  specs,
  drafts,
  sources,
  disabled,
  onDraftChange,
  uploadsUsage,
  uploadsUsageError,
  onReloadUploadsUsage,
  backupState,
  backupError,
  backupList = null,
  backupListError = '',
  onDeleteBackup,
  trash,
  trashError,
  restoring,
  onReloadMaintenance,
  onRestoreFromTrash,
}) => {
  const { t } = useI18n();
  // 附件存储只放 uploads.*；两个备份保留份数放到「备份管理」区块里。
  const attachmentSpecs = specs.filter((spec) => spec.key.startsWith('uploads.'));
  const backupSpecs = specs.filter((spec) => spec.key === 'backup.dailyKeep' || spec.key === 'backup.upgradeKeep');
  const spaceSkip = backupState?.errorCode === 'insufficient_space' && backupState.space ? backupState.space : null;
  const spaceSkipMaxFree = spaceSkip ? (spaceSkip.maxFreeAfterCleanup ?? spaceSkip.freeBytes) : 0;
  return (
  <SettingsPageStack>
    <div className="py-5 first:pt-0 space-y-4">
      <div>
        <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">{t('settings.data.storageTitle')}</h3>
        <p className="mt-1 text-[11.5px] text-[var(--text-muted)] leading-relaxed">
          {t('settings.data.storageDesc')}
        </p>
      </div>
      <div className="space-y-4">
        {attachmentSpecs.map((spec) => (
          <SettingControl
            key={spec.key}
            spec={spec}
            draft={drafts[spec.key] ?? displayValue(spec, spec.default)}
            overridden={sources?.[spec.key] === 'global'}
            disabled={disabled}
            onChange={(next) => onDraftChange(spec.key, next)}
          />
        ))}
      </div>
      {specs.length === 0 && (
        <p className="text-[11px] text-[var(--text-muted)]">{t('settings.data.empty')}</p>
      )}
    </div>

    <div className="py-5 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-[var(--text-primary)]">{t('settings.data.currentUsage')}</span>
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold text-[var(--text-primary)] tabular-nums" aria-label={t('settings.data.usageAria')}>
            {uploadsUsage ? formatUsageBytes(uploadsUsage.totalBytes) : uploadsUsageError ? t('settings.data.readFailed') : t('settings.data.reading')}
          </span>
          <button
            type="button"
            onClick={onReloadUploadsUsage}
            className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] underline decoration-dotted cursor-pointer"
          >
            {t('common.refresh')}
          </button>
        </div>
      </div>
      {uploadsUsage && (
        <p className="mt-1 text-[10.5px] text-[var(--text-muted)] leading-relaxed">
          {t('settings.data.usageDetail', { files: uploadsUsage.totalFiles, quota: formatUsageBytes(uploadsUsage.quotaBytes), quotaMb: uploadsUsage.quotaMb, days: uploadsUsage.retentionDays })}
        </p>
      )}
      {uploadsUsageError && (
        <p role="alert" className="mt-1 text-[11px] text-rose-600 dark:text-rose-400 leading-relaxed">
          {uploadsUsageError}
        </p>
      )}
      {/* 回收站（P-e 后半 / D180）：一行只读，不新开版式。 */}
      {uploadsUsage && (
        <p className="mt-0.5 text-[10.5px] text-[var(--text-muted)] leading-relaxed" data-testid="uploads-trash">
          {t('settings.data.trashNotice', { files: uploadsUsage.trashFiles, days: uploadsUsage.trashRetentionDays })}
        </p>
      )}
    </div>

    {/* 每日备份（G-5 / D152）：只显示时间与结果，不显示路径；失败或空间跳过明确给出原因。 */}
    <div className="py-5 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-[var(--text-primary)]">{t('settings.data.recentBackup')}</span>
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold text-[var(--text-primary)] tabular-nums" data-testid="last-backup">
            {backupState
              ? backupState.at
                ? `${formatBackupTime(backupState.at)}${backupState.ok === false ? t('settings.data.backupAttemptFailed') : ''}`
                : backupState.ok === false
                  ? t('settings.data.backupAttemptFailed')
                  : t('settings.data.never')
              : backupError
                ? t('settings.data.readFailed')
                : t('settings.data.reading')}
          </span>
          <button
            type="button"
            onClick={onReloadMaintenance}
            className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] underline decoration-dotted cursor-pointer"
          >
            {t('common.refresh')}
          </button>
        </div>
      </div>
      {backupState && backupState.ok !== false && (
        <p className="mt-1 text-[10.5px] text-[var(--text-muted)] leading-relaxed">
          {t('settings.data.backupRetention', { keep: backupState.retention.keep })}
          {backupState.includesUploads === false
            ? backupState.uploadsOmittedReason === 'archive_cap'
              ? t('settings.data.backupOmitCap')
              : backupState.uploadsOmittedReason === 'degraded'
                ? t('settings.data.backupOmitDegraded')
                : backupState.uploadsOmittedReason === 'quota'
                  ? t('settings.data.backupOmitQuota')
                  : t('settings.data.backupOmitOther')
            : ''}
        </p>
      )}
      {backupState?.includesUploads === false && backupState.uploadsOmittedReason === 'archive_cap' && !backupState.note && (
        <p className="mt-1 text-[10.5px] text-amber-700 dark:text-amber-300 leading-relaxed">
          {t('settings.data.backupCapWarn')}
        </p>
      )}
      {backupState?.ok === false ? (
        spaceSkip ? (
          <p role="alert" data-testid="backup-space-skip-reason" className="mt-1 text-[11px] text-rose-600 dark:text-rose-400 leading-relaxed">
            {t('settings.data.backupSkippedSpace', {
              required: formatUsageBytes(spaceSkip.requiredBytes),
              free: formatUsageBytes(spaceSkip.freeBytes),
              maxFree: formatUsageBytes(spaceSkipMaxFree),
              shortfall: formatUsageBytes(Math.max(0, spaceSkip.requiredBytes - spaceSkipMaxFree)),
            })}
          </p>
        ) : backupState.note ? (
          <p role="alert" data-testid="backup-failure-reason" className="mt-1 text-[11px] text-rose-600 dark:text-rose-400 leading-relaxed">
            {backupState.note}
          </p>
        ) : null
      ) : (
        backupState?.note && <p className="mt-1 text-[10.5px] text-amber-700 dark:text-amber-300 leading-relaxed">{backupState.note}</p>
      )}
      {backupError && (
        <p role="alert" className="mt-1 text-[11px] text-rose-600 dark:text-rose-400 leading-relaxed">
          {backupError}
        </p>
      )}
    </div>

    <BackupManageSection
      specs={backupSpecs}
      drafts={drafts}
      sources={sources}
      disabled={disabled}
      onDraftChange={onDraftChange}
      backupList={backupList}
      backupListError={backupListError}
      {...(onDeleteBackup ? { onDeleteBackup } : {})}
    />

    {/* 回收站（G-5 / D152）：只有 id 和删除时间，没有路径；过保留期自动删。 */}
    <div className="py-5 last:pb-0 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-[var(--text-primary)]">{t('settings.data.trashTitle')}</span>
        <span className="text-[10.5px] text-[var(--text-muted)]">
          {trash ? t('settings.data.trashSummary', { count: trash.entries.length, days: trash.retentionDays }) : t('settings.data.reading')}
        </span>
      </div>
      {trash && trash.entries.length === 0 && (
        <p className="mt-1 text-[10.5px] text-[var(--text-muted)] leading-relaxed">
          {t('settings.data.trashEmpty')}
        </p>
      )}
      {trash && trash.entries.length > 0 && (
        <ul className="mt-1.5 space-y-1">
          {trash.entries.map((entry) => (
            <li key={entry.dirname} className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-[11px] text-[var(--text-primary)]">
                {entry.botId}
                <span className="ml-1.5 text-[10.5px] text-[var(--text-muted)]">{formatBackupTime(entry.deletedAt)}</span>
              </span>
              <button
                type="button"
                disabled={entry.idTaken || restoring === entry.dirname}
                onClick={() => onRestoreFromTrash(entry.dirname)}
                className={`shrink-0 rounded-[var(--radius-sm)] border px-2 py-0.5 text-[10.5px] transition-colors ${
                  entry.idTaken || restoring === entry.dirname
                    ? 'cursor-not-allowed border-[var(--border-subtle)] text-[var(--text-muted)] opacity-60'
                    : 'border-[var(--border-strong)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer'
                }`}
                title={entry.idTaken ? t('settings.data.restoreIdTaken') : t('settings.data.restoreTitle')}
              >
                {restoring === entry.dirname ? t('settings.data.restoring') : t('settings.data.restore')}
              </button>
            </li>
          ))}
        </ul>
      )}
      {trashError && (
        <p role="alert" className="mt-1 text-[11px] text-rose-600 dark:text-rose-400 leading-relaxed">
          {trashError}
        </p>
      )}
    </div>
  </SettingsPageStack>
  );
};
