import React from 'react';
import { RefreshCw, RotateCcw } from 'lucide-react';
import type { ExtensionBackupEntry } from '../../../lib/api';
import { useI18n } from '../../../lib/i18n';

interface ExtensionBackupsPanelProps {
  showBackups: boolean;
  backups: ExtensionBackupEntry[] | undefined;
  backupsLoading: boolean;
  busy: boolean;
  onLoadBackups: () => void;
  onRollback: (stamp?: string) => void;
}

export const ExtensionBackupsPanel: React.FC<ExtensionBackupsPanelProps> = ({
  showBackups,
  backups,
  backupsLoading,
  busy,
  onLoadBackups,
  onRollback,
}) => {
  const { t } = useI18n();
  return (
    <>
          {/* Backups & Rollback panel */}
          {showBackups && (
            <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                  {t('ext.bk.title')}
                </span>
                <button
                  type="button"
                  disabled={backupsLoading}
                  onClick={onLoadBackups}
                  className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${backupsLoading ? 'animate-spin' : ''}`} />
                  <span>{t('common.refresh')}</span>
                </button>
              </div>
              {backupsLoading && !backups ? (
                <div className="text-[11px] text-[var(--text-muted)] py-2">{t('ext.bk.loading')}</div>
              ) : !backups || backups.length === 0 ? (
                <div className="text-[11px] text-[var(--text-muted)] py-2">
                  {t('ext.bk.empty')}
                </div>
              ) : (
                <div className="space-y-1.5">
                  {backups.map((b) => (
                    <div
                      key={b.stamp}
                      className="flex items-center justify-between gap-2 px-2 py-1.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)]"
                    >
                      <div className="min-w-0 font-mono text-[11px] text-[var(--text-secondary)]">
                        <span>{b.stamp}</span>
                        {b.version && (
                          <span className="ml-2 text-[var(--text-muted)]">v{b.version}</span>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onRollback(b.stamp)}
                        className="px-2 py-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>{t('ext.bk.rollback')}</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
    </>
  );
};
