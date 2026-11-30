import React from 'react';
import { AlertCircle, ArrowUpCircle, CheckCircle2, Layers, RefreshCw } from 'lucide-react';
import type { UpdateCheckResult } from '../../../types';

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
  if (statusKind === 'loading') {
    return (
      <div className="flex items-center gap-3 p-3.5 rounded-[var(--radius-lg)] bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
        <div className="w-9 h-9 rounded-[var(--radius-md)] flex items-center justify-center bg-[var(--bg-elevated)] border border-[var(--border-subtle)] shadow-[var(--shadow-xs)] shrink-0 text-[var(--text-muted)]">
          <RefreshCw className="w-4 h-4 animate-spin" />
        </div>
        <div className="min-w-0">
          <div className="text-xs font-medium text-[var(--text-primary)]">正在检查最新版本…</div>
          <p className="text-[11px] text-[var(--text-muted)] mt-0.5 break-words">
            正在获取远程更新信息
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
                检查更新失败
              </span>
              <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-800 dark:text-amber-200 border border-amber-500/25">
                检查异常
              </span>
            </div>
            <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5 break-all">
              {updateResult?.error || '无法获取更新信息'}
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
            <span>重新检查</span>
          </button>
        </div>
      </div>
    );
  }

  if (statusKind === 'non-git') {
    return (
      <div className="flex items-center justify-between p-3.5 rounded-[var(--radius-lg)] bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-[var(--radius-md)] flex items-center justify-center bg-[var(--bg-elevated)] border border-[var(--border-subtle)] shadow-[var(--shadow-xs)] shrink-0 text-[var(--text-muted)]">
            <Layers className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-medium text-[var(--text-primary)]">
                独立运行模式
              </span>
              <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border border-[var(--border-subtle)]">
                离线包
              </span>
            </div>
            <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
              当前安装方式不支持在线自动更新，请通过包管理器或更新镜像升级。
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
                发现新版本
              </span>
              {updateResult?.latestVersion && (
                <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-800 dark:text-sky-200 border border-sky-500/25">
                  v{updateResult.latestVersion}
                </span>
              )}
            </div>
            <p className="text-[11px] text-sky-700 dark:text-sky-300 mt-0.5">
              可更新到稳定发版 v{updateResult?.latestVersion}
              {updateResult?.commitsBehind ? `（${updateResult.commitsBehind} 个提交）` : ''}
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
            立即更新
          </button>
        )}
      </div>
    );
  }

  const latestLabel = updateResult?.latestVersion ? `v${updateResult.latestVersion}` : '';
  const ahead = Boolean(updateResult?.aheadOfLatestRelease);
  // 分支通道比的不是发版：分支尖只是分支尖，所以措辞里不出现「发版」。notice 由服务端按通道生成，
  // 前端只负责显示，避免同一件事在 CLI / 网页两处各写一套说法。
  const isBranch = updateResult?.channel === 'branch';
  const notice = updateResult?.notice;
  const title = notice ? (isBranch ? '已是最新' : '已是最新发版') : ahead ? '已是最新发版' : '当前已是最新发版';
  const detail = notice
    ? notice
    : ahead
      ? `已是最新发版 ${latestLabel}（当前还含未发布提交）`
      : isBranch
        ? `已安装最新 ${updateResult?.targetRef ?? latestLabel}，无需额外操作。`
        : latestLabel
          ? `已安装最新发版 ${latestLabel}，无需额外操作。`
          : '已安装最新发版，无需额外操作。';

  return (
    <div className="flex items-center justify-between p-3.5 rounded-[var(--radius-lg)] bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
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
              {latestLabel || '已是最新'}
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
