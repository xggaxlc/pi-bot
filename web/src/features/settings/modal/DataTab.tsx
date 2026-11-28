import React, { Suspense, lazy } from 'react';
import type {
  BackupStatusPayload,
  BotConfig,
  SettingSpec,
  SettingsPayload,
  TrashPayload,
  UploadsUsagePayload,
} from '../../../types';
import { SettingControl, displayValue } from '../SettingControl';

/**
 * 用量视图（R-03 / D193）：自己的 chunk。设置弹窗本体不直接打包，保持与 `SettingsModal` 解耦。
 */
const UsageSection = lazy(() => import('../UsageSection').then((m) => ({ default: m.UsageSection })));

/** 占用展示（数据 tab）：与后端 `formatBytes` 同一个口径，只用来给人看。 */
export const formatUsageBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
  return `${Math.round(bytes / (1024 * 1024 * 102.4)) / 10} GB`;
};

/** 备份 / 删除时间：本机时区的 `YYYY-MM-DD HH:MM`，不显示秒（这一列只需要「什么时候」）。 */
export const formatBackupTime = (at: number): string => {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '时间未知';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`;
};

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
  trash: TrashPayload | null;
  trashError: string;
  restoring: string;
  onReloadMaintenance: () => void;
  onRestoreFromTrash: (dirname: string) => void;
  bots: BotConfig[];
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
  trash,
  trashError,
  restoring,
  onReloadMaintenance,
  onRestoreFromTrash,
  bots,
}) => (
  <div className="space-y-4">
    <div className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 shadow-[var(--shadow-xs)] space-y-4">
      <div>
        <h3 className="text-xs font-semibold text-[var(--text-primary)]">附件存储</h3>
        <p className="mt-0.5 text-[11px] text-[var(--text-muted)] leading-relaxed">
          Bot 发送的文件和用户上传的附件会保存在本地。超出保留天数或总空间上限后将自动移入回收站，仅清理对应文件，不会影响聊天记录本身。
        </p>
      </div>
      <div className="space-y-4">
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
      </div>
      {specs.length === 0 && (
        <p className="text-[11px] text-[var(--text-muted)]">暂无可用的存储设置项。</p>
      )}
    </div>

    <div className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 py-3 shadow-[var(--shadow-xs)]">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-[var(--text-secondary)]">当前占用</span>
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-[var(--text-primary)] tabular-nums" aria-label="附件当前占用">
            {uploadsUsage ? formatUsageBytes(uploadsUsage.totalBytes) : uploadsUsageError ? '读取失败' : '读取中…'}
          </span>
          <button
            type="button"
            onClick={onReloadUploadsUsage}
            className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] underline decoration-dotted cursor-pointer"
          >
            刷新
          </button>
        </div>
      </div>
      {uploadsUsage && (
        <p className="mt-1 text-[10.5px] text-[var(--text-muted)] leading-relaxed">
          {uploadsUsage.totalFiles} 个文件 · 上限 {formatUsageBytes(uploadsUsage.quotaBytes)}（{uploadsUsage.quotaMb} MB）· 保留{' '}
          {uploadsUsage.retentionDays} 天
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
          回收站中有 {uploadsUsage.trashFiles} 个已清理文件 · 暂存 {uploadsUsage.trashRetentionDays} 天后彻底清除
        </p>
      )}
    </div>

    {/* 每日备份（G-5 / D152）：只显示时间与结果，不显示路径。 */}
    <div className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 py-3 shadow-[var(--shadow-xs)]">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-[var(--text-secondary)]">最近备份</span>
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-[var(--text-primary)] tabular-nums" data-testid="last-backup">
            {backupState
              ? backupState.at
                ? `${formatBackupTime(backupState.at)}${backupState.ok === false ? '（上次尝试失败）' : ''}`
                : '从未'
              : backupError
                ? '读取失败'
                : '读取中…'}
          </span>
          <button
            type="button"
            onClick={onReloadMaintenance}
            className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] underline decoration-dotted cursor-pointer"
          >
            刷新
          </button>
        </div>
      </div>
      {backupState && (
        <p className="mt-1 text-[10.5px] text-[var(--text-muted)] leading-relaxed">
          每天一次 · 保留 {backupState.retention.keep} 份 / {backupState.retention.keepDays} 天
          {backupState.includesUploads === false
            ? backupState.uploadsOmittedReason === 'archive_cap'
              ? ' · 不含上传文件（超过 2GB 归档上限，这些文件没有其他备份）'
              : backupState.uploadsOmittedReason === 'degraded'
                ? ' · 仅备份元数据（不含上传文件）'
                : backupState.uploadsOmittedReason === 'quota'
                  ? ' · 不含上传文件（已超配额）'
                  : ' · 不含上传文件'
            : ''}
        </p>
      )}
      {backupState?.includesUploads === false && backupState.uploadsOmittedReason === 'archive_cap' && !backupState.note && (
        <p className="mt-1 text-[10.5px] text-amber-700 dark:text-amber-300 leading-relaxed">
          本次备份不包含上传文件（超过 2GB 归档上限），这些文件没有其他备份。
        </p>
      )}
      {backupState?.note && <p className="mt-1 text-[10.5px] text-amber-700 dark:text-amber-300 leading-relaxed">{backupState.note}</p>}
      {backupError && (
        <p role="alert" className="mt-1 text-[11px] text-rose-600 dark:text-rose-400 leading-relaxed">
          {backupError}
        </p>
      )}
    </div>

    {/* 回收站（G-5 / D152）：只有 id 和删除时间，没有路径；过保留期自动删。 */}
    <div className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 py-3 shadow-[var(--shadow-xs)]">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-[var(--text-secondary)]">回收站</span>
        <span className="text-[10.5px] text-[var(--text-muted)]">
          {trash ? `${trash.entries.length} 项 · 保留 ${trash.retentionDays} 天` : '读取中…'}
        </span>
      </div>
      {trash && trash.entries.length === 0 && (
        <p className="mt-1 text-[10.5px] text-[var(--text-muted)] leading-relaxed">
          暂无已删除的 Bot。删除的 Bot 会先移入回收站暂存，期间可随时恢复。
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
                title={entry.idTaken ? '已存在相同 ID 的 Bot，无法恢复' : '将此 Bot 恢复到工作区'}
              >
                {restoring === entry.dirname ? '恢复中…' : '恢复'}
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

    {/* 用量（R-03 / D193）：懒加载 chunk，挂在「数据」页签里，不新增 tab。 */}
    <div className="border-t border-[var(--border-subtle)] pt-4">
      <Suspense fallback={<p className="text-[11px] text-[var(--text-muted)]">正在读用量…</p>}>
        <UsageSection bots={bots} />
      </Suspense>
    </div>
  </div>
);
