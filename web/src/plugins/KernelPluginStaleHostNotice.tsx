import React, { useState } from 'react';
import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import {
  kernelClientPluginLoader,
  useKernelPluginSyncState,
  type KernelClientPluginLoader,
} from './clientLoader';

export interface KernelPluginStaleHostNoticeProps {
  variant?: 'floating' | 'inline';
  loader?: KernelClientPluginLoader;
  onRefresh?: () => void;
}

/**
 * Persistent (non-auto-dismissing) prompt shown when one or more kernel plugin
 * client bundles require shared host module exports missing from this open page.
 * Never auto-reloads so the user does not lose unsaved composer input.
 */
export const KernelPluginStaleHostNotice: React.FC<KernelPluginStaleHostNoticeProps> = ({
  variant = 'inline',
  loader = kernelClientPluginLoader,
  onRefresh,
}) => {
  const { t } = useI18n();
  const syncState = useKernelPluginSyncState(loader);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  if (!syncState.staleHost) return null;

  const plugins = syncState.staleHostIds.join(', ') || 'kernel-plugin';
  const exportsText = syncState.staleHostMissingExports.join('; ');
  const currentKey = `${plugins}|${exportsText}`;

  if (variant === 'floating' && dismissedKey === currentKey) {
    return null;
  }

  const description = exportsText
    ? t('kplug.staleHost.desc', { plugins, exports: exportsText })
    : t('kplug.staleHost.descNoDetails', { plugins });

  const handleRefresh = () => {
    if (onRefresh) {
      onRefresh();
      return;
    }
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  const containerClass =
    variant === 'floating'
      ? 'fixed top-[calc(3.5rem+env(safe-area-inset-top,0px))] left-1/2 z-40 w-[min(92vw,34rem)] -translate-x-1/2 rounded-[var(--radius-md)] border border-amber-500/35 bg-[var(--bg-elevated)] px-3 py-2.5 text-xs text-amber-800 shadow-[var(--shadow-lg)] dark:text-amber-200 flex items-start gap-2.5'
      : 'rounded-[var(--radius-md)] border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2.5';

  return (
    <div role="alert" data-kernel-plugins-stale-host={variant} className={containerClass}>
      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="font-semibold text-[var(--text-primary)]">{t('kplug.staleHost.title')}</div>
        <p className="text-[11.5px] leading-relaxed break-words">{description}</p>
        <div className="pt-0.5">
          <button
            type="button"
            data-kernel-plugins-stale-host-refresh=""
            onClick={handleRefresh}
            className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-amber-500/35 bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-amber-800 dark:text-amber-200 hover:bg-amber-500/15 transition-colors cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" />
            <span>{t('kplug.staleHost.refresh')}</span>
          </button>
        </div>
      </div>
      {variant === 'floating' ? (
        <button
          type="button"
          aria-label={t('app.notice.close')}
          data-kernel-plugins-stale-host-dismiss=""
          onClick={() => setDismissedKey(currentKey)}
          className="shrink-0 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      ) : null}
    </div>
  );
};
