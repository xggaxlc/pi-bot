import React from 'react';
import { Download, History, Terminal, Trash2 } from 'lucide-react';
import { exportExtensionUrl } from '../../../lib/api';
import { useI18n } from '../../../lib/i18n';
import type { ExtensionView } from '../../../types';

interface ExtensionActionBarProps {
  ext: ExtensionView;
  busy: boolean;
  showLogs: boolean;
  showBackups: boolean;
  confirmingDelete: boolean;
  onToggleLogs: () => void;
  onToggleBackups: () => void;
  onRequestDelete: (confirm: boolean) => void;
  onConfirmDelete: () => void;
}

export const ExtensionActionBar: React.FC<ExtensionActionBarProps> = ({
  ext,
  busy,
  showLogs,
  showBackups,
  confirmingDelete,
  onToggleLogs: handleToggleLogs,
  onToggleBackups: handleToggleBackups,
  onRequestDelete,
  onConfirmDelete,
}) => {
  const { t } = useI18n();
  return (
    <>
          {/* Action bar: logs, backups/rollback, export zip, soft-delete */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-subtle)]">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={handleToggleLogs}
                className="px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Terminal className="w-3 h-3" />
                <span>{showLogs ? t('ext.bar.hideLogs') : t('ext.bar.showLogs')}</span>
              </button>
              <button
                type="button"
                onClick={handleToggleBackups}
                className="px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <History className="w-3 h-3" />
                <span>{showBackups ? t('ext.bar.hideBackups') : t('ext.bar.showBackups')}</span>
              </button>
              <a
                href={exportExtensionUrl(ext.id)}
                download={`${ext.id}.zip`}
                className="px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] flex items-center gap-1 whitespace-nowrap shrink-0"
              >
                <Download className="w-3 h-3" />
                <span>{t('ext.bar.exportZip')}</span>
              </a>
            </div>

            {ext.builtin ? (
              <span className="text-[11px] text-[var(--text-muted)]">
                {t('ext.bar.builtinNote')}
              </span>
            ) : confirmingDelete ? (
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-rose-600 dark:text-rose-400">
                  {t('ext.bar.confirmTrash')}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={onConfirmDelete}
                  className="px-2 py-1 rounded-md bg-rose-600 text-white text-[11px] font-medium hover:bg-rose-700 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {t('ext.bar.confirmDel')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onRequestDelete(false)}
                  className="px-2 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {t('common.cancel')}
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => onRequestDelete(true)}
                className="px-2.5 py-1 rounded-md border border-rose-500/30 bg-rose-500/5 text-[11px] text-rose-600 dark:text-rose-400 hover:bg-rose-500/15 flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                <Trash2 className="w-3 h-3" />
                <span>{t('ext.bar.remove')}</span>
              </button>
            )}
          </div>
    </>
  );
};
