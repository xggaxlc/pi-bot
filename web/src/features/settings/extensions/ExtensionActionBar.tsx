import React from 'react';
import { Download, History, Terminal, Trash2 } from 'lucide-react';
import { exportExtensionUrl } from '../../../lib/api';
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
                <span>{showLogs ? '隐藏日志' : '运行日志'}</span>
              </button>
              <button
                type="button"
                onClick={handleToggleBackups}
                className="px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <History className="w-3 h-3" />
                <span>{showBackups ? '隐藏历史版本' : '历史备份与回滚'}</span>
              </button>
              <a
                href={exportExtensionUrl(ext.id)}
                download={`${ext.id}.zip`}
                className="px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] flex items-center gap-1 whitespace-nowrap shrink-0"
              >
                <Download className="w-3 h-3" />
                <span>导出 .zip</span>
              </a>
            </div>

            {ext.builtin ? (
              <span className="text-[11px] text-[var(--text-muted)]">
                内置扩展（可停用或配置，不可移除）
              </span>
            ) : confirmingDelete ? (
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-rose-600 dark:text-rose-400">
                  移入回收站（保留 7 天）？
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={onConfirmDelete}
                  className="px-2 py-1 rounded-md bg-rose-600 text-white text-[11px] font-medium hover:bg-rose-700 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  确认移除
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onRequestDelete(false)}
                  className="px-2 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] whitespace-nowrap shrink-0 cursor-pointer"
                >
                  取消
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
                <span>移除</span>
              </button>
            )}
          </div>
    </>
  );
};
