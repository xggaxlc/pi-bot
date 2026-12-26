import React from 'react';
import { AlertCircle, ArrowUpCircle, CheckCircle2, Layers, RefreshCw } from 'lucide-react';
import type { UpdateCheckResult } from '../../../types';
import { useI18n } from '../../../lib/i18n';

export type UpdateStatusKind = 'loading' | 'error' | 'non-git' | 'has-update' | 'up-to-date';

interface VersionStatusCardProps {
  statusKind: UpdateStatusKind;
  updateResult: UpdateCheckResult | null;
  checkingUpdate: boolean;
  upgrading: boolean;
  onCheckUpdate: () => void;
  onStartUpgrade: () => void;
}

export const VersionStatusCard: React.FC<VersionStatusCardProps> = ({
  statusKind,
  updateResult,
  checkingUpdate,
  upgrading,
  onCheckUpdate,
  onStartUpgrade,
}) => {
  const { t } = useI18n();
  if (statusKind === 'loading') {
    return (
      <div className="flex items-center gap-3 p-3.5 rounded-[var(--radius-lg)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] shadow-[var(--shadow-xs)]">
        <div className="w-9 h-9 rounded-[var(--radius-md)] flex items-center justify-center bg-[var(--bg-elevated)] border border-[var(--border-subtle)] shadow-[var(--shadow-xs)] shrink-0 text-[var(--text-muted)]">
          <RefreshCw className="w-4 h-4 animate-spin" />
        </div>
        <div className="min-w-0">
          <div className="text-xs font-medium text-[var(--text-primary)]">{t('settings.about.checkingTitle')}</div>
          <p className="text-[11px] text-[var(--text-muted)] mt-0.5 break-words">
            {t('settings.about.checkingSub')}
          </p>
        </div>
      </div>
    );
  }

  if (statusKind === 'error') {
    return (
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-[var(--radius-lg)] bg-amber-500/10 border border-amber-500/25">
        <div className="flex items-start sm:items-center gap-3">
          <div className="w-9 h-9 rounded-[var(--radius-md)] flex items-center justify-center bg-[var(--bg-elevated)] border border-amber-500/25 shadow-[var(--shadow-xs)] shrink-0 text-amber-600 dark:text-amber-400">
            <AlertCircle className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-semibold text-amber-900 dark:text-amber-200">
                {t('settings.about.checkFailedTitle')}
              </span>
              <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-800 dark:text-amber-200 border border-amber-500/25">
                {t('settings.about.checkFailedBadge')}
              </span>
            </div>
            <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5 break-all">
              {updateResult?.error || t('settings.about.checkFailedFallback')}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 self-end sm:self-auto shrink-0">
          <button
            type="button"
            disabled={checkingUpdate || upgrading}
            onClick={onCheckUpdate}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-md)] text-xs font-medium text-amber-900 dark:text-amber-200 bg-amber-500/20 hover:bg-amber-500/30 transition-colors disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${checkingUpdate ? 'animate-spin' : ''}`} />
            <span>{t('settings.about.recheck')}</span>
          </button>
        </div>
      </div>
    );
  }

  if (statusKind === 'non-git') {
    return (
      <div className="flex items-center justify-between p-3.5 rounded-[var(--radius-lg)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] shadow-[var(--shadow-xs)]">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-[var(--radius-md)] flex items-center justify-center bg-[var(--bg-elevated)] border border-[var(--border-subtle)] shadow-[var(--shadow-xs)] shrink-0 text-[var(--text-muted)]">
            <Layers className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-medium text-[var(--text-primary)]">
                {t('settings.about.nonGitTitle')}
              </span>
              <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border border-[var(--border-subtle)]">
                {t('settings.about.nonGitBadge')}
              </span>
            </div>
            <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
              {t('settings.about.nonGitDesc')}
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (statusKind === 'has-update') {
    return (
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-[var(--radius-lg)] bg-sky-500/10 border border-sky-500/25">
        <div className="flex items-start sm:items-center gap-3">
          <div className="w-9 h-9 rounded-[var(--radius-md)] flex items-center justify-center bg-[var(--bg-elevated)] border border-sky-500/25 shadow-[var(--shadow-xs)] shrink-0 text-sky-600 dark:text-sky-400">
            <ArrowUpCircle className="w-5 h-5 animate-pulse" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-semibold text-sky-900 dark:text-sky-200">
                {t('settings.about.hasUpdateTitle')}
              </span>
              {updateResult?.latestVersion && (
                <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-800 dark:text-sky-200 border border-sky-500/25">
                  v{updateResult.latestVersion}
                </span>
              )}
            </div>
            <p className="text-[11px] text-sky-700 dark:text-sky-300 mt-0.5">
              {t('settings.about.hasUpdateDesc', { ver: updateResult?.latestVersion ?? '' })}
              {updateResult?.commitsBehind ? t('settings.about.commitsBehind', { count: updateResult.commitsBehind }) : ''}
            </p>
          </div>
        </div>

        {!upgrading && (
          <button
            type="button"
            onClick={onStartUpgrade}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[var(--radius-md)] text-xs font-semibold text-[var(--accent-brand-fg)] bg-[var(--accent-brand-fill,var(--accent-brand))] hover:brightness-110 active:brightness-95 shadow-[var(--shadow-xs)] transition-all cursor-pointer shrink-0 self-end sm:self-auto"
          >
            <ArrowUpCircle className="w-4 h-4" />
            {t('settings.about.upgradeNow')}
          </button>
        )}
      </div>
    );
  }

  const latestLabel = updateResult?.latestVersion ? `v${updateResult.latestVersion}` : '';
  // 分支通道比的不是发版：分支尖只是分支尖，所以措辞里不出现「发版」。服务端 `notice` 是给 CLI 的
  // 中文句子，网页按结构化字段自行取词，避免把中文原样印到别的语言界面。
  const isBranch = updateResult?.channel === 'branch';
  const aheadOfRelease = Boolean(updateResult?.aheadOfLatestRelease);
  const aheadOfTarget = Boolean(updateResult?.aheadOfTarget);
  const title = isBranch
    ? t('settings.about.upToDateBranch')
    : aheadOfRelease
      ? t('settings.about.upToDateRelease')
      : t('settings.about.upToDateCurrent');
  const detail = isBranch
    ? aheadOfTarget
      ? t('settings.about.upToDateAheadBranch', { ref: updateResult?.targetRef ?? latestLabel })
      : t('settings.about.upToDateBranchDetail', { ref: updateResult?.targetRef ?? latestLabel })
    : aheadOfRelease
      ? t('settings.about.upToDateAhead', { ver: latestLabel })
      : latestLabel
        ? t('settings.about.upToDateVerDetail', { ver: latestLabel })
        : t('settings.about.upToDateGeneric');

  return (
    <div className="flex items-center justify-between p-3.5 rounded-[var(--radius-lg)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] shadow-[var(--shadow-xs)]">
      <div className="flex items-center gap-3">
        <div className="w-9 h-9 rounded-[var(--radius-md)] flex items-center justify-center bg-[var(--bg-elevated)] border border-[var(--border-subtle)] shadow-[var(--shadow-xs)] shrink-0 text-emerald-600 dark:text-emerald-400">
          <CheckCircle2 className="w-5 h-5" />
        </div>
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs font-medium text-[var(--text-primary)]">
              {title}
            </span>
            <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
              {latestLabel || t('settings.about.upToDateBranch')}
            </span>
          </div>
          <p className="text-[11px] text-[var(--text-muted)] mt-0.5" data-testid="version-up-to-date-detail">
            {detail}
          </p>
        </div>
      </div>
    </div>
  );
};
