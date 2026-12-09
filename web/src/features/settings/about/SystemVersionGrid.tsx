import React from 'react';
import { Check, ChevronDown, Clock, Copy, Cpu, GitCommit, HardDrive, Layers, Network } from 'lucide-react';
import type { SystemVersionInfo } from '../../../types';
import { formatUptime, useI18n } from '../../../lib/i18n';

interface SystemVersionGridProps {
  versionInfo: SystemVersionInfo | null;
  copiedKey: string | null;
  onCopy: (text: string, key: string) => void;
}

export const SystemVersionGrid: React.FC<SystemVersionGridProps> = ({
  versionInfo,
  copiedKey,
  onCopy,
}) => {
  const { t, locale } = useI18n();
  return (
  <div className="rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-5 shadow-[var(--shadow-xs)] space-y-3.5">
    <h3 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-2">
      <Layers className="w-4 h-4 text-[var(--text-secondary)]" />
      {t('settings.about.runtimeInfo')}
    </h3>

    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
      <div className="p-3 rounded-[var(--radius-lg)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-1">
        <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] font-medium">
          <span className="flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            {t('settings.about.uptime')}
          </span>
        </div>
        <div className="text-xs font-semibold text-[var(--text-primary)] tracking-tight break-all">
          {versionInfo && Number.isFinite(versionInfo.uptime)
            ? formatUptime(versionInfo.uptime, locale)
            : t('settings.about.justStarted')}
        </div>
      </div>

      <div className="p-3 rounded-[var(--radius-lg)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-1">
        <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] font-medium">
          <span className="flex items-center gap-1.5">
            <Network className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            {t('settings.about.port')}
          </span>
        </div>
        <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tracking-tight break-all">
          {versionInfo?.port ?? 3210}
        </div>
      </div>
    </div>

    <details
      data-testid="about-tech-details"
      className="group rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
    >
      <summary className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer select-none list-none">
        <span>{t('settings.about.techDetails')}</span>
        <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] transition-transform group-open:rotate-180" />
      </summary>

      <div className="px-3.5 pb-3.5 pt-1 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
        {/* 端口与 PID */}
        <div className="p-3 rounded-[var(--radius-md)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] space-y-1">
          <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] font-medium">
            <span className="flex items-center gap-1.5">
              <Network className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
              {t('settings.about.listenPid')}
            </span>
          </div>
          <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tracking-tight break-all select-all">
            :{versionInfo?.port ?? 3210} / PID {versionInfo?.pid ?? '-'}
          </div>
        </div>

        {/* Node.js 运行时 */}
        <div className="p-3 rounded-[var(--radius-md)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] space-y-1">
          <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] font-medium">
            <span className="flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
              {t('settings.about.nodeRuntime')}
            </span>
          </div>
          <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tracking-tight break-all select-all">
            {versionInfo?.nodeVersion || '-'} ({versionInfo?.platform ?? '-'}-{versionInfo?.arch ?? '-'})
          </div>
        </div>

        {/* 当前提交 (Commit) */}
        <div className="p-3 rounded-[var(--radius-md)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] space-y-1">
          <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] font-medium">
            <span className="flex items-center gap-1.5">
              <GitCommit className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
              {t('settings.about.commit')}
            </span>
            {versionInfo?.commit && (
              <button
                type="button"
                onClick={() => onCopy(versionInfo.commit, 'commit')}
                className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] rounded transition-colors cursor-pointer shrink-0"
                title={t('settings.about.copyCommit')}
              >
                {copiedKey === 'commit' ? (
                  <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
              </button>
            )}
          </div>
          <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tracking-tight break-all select-all">
            {versionInfo?.commit ?? 'unknown'}
          </div>
        </div>

        {/* 数据存储目录 */}
        <div className="sm:col-span-2 p-3 rounded-[var(--radius-md)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] font-medium">
            <span className="flex items-center gap-1.5">
              <HardDrive className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
              {t('settings.about.dataDir')}
            </span>
            {versionInfo?.dataDir && (
              <button
                type="button"
                onClick={() => onCopy(versionInfo.dataDir, 'dataDir')}
                className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] rounded transition-colors flex-shrink-0 cursor-pointer"
                title={t('settings.about.copyDataDir')}
              >
                {copiedKey === 'dataDir' ? (
                  <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
              </button>
            )}
          </div>
          <div className="bg-[var(--bg-surface)] px-2.5 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] font-mono text-xs text-[var(--text-primary)] break-all select-all">
            {versionInfo?.dataDir || '~/.pi-bot'}
          </div>
        </div>
      </div>
    </details>
  </div>
  );
};
