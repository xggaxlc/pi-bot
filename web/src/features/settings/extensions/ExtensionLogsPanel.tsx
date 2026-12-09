import React from 'react';
import { RefreshCw } from 'lucide-react';
import { useI18n } from '../../../lib/i18n';

interface ExtensionLogsPanelProps {
  showLogs: boolean;
  logs: string[] | undefined;
  logsLoading: boolean;
  onLoadLogs: () => void;
}

export const ExtensionLogsPanel: React.FC<ExtensionLogsPanelProps> = ({
  showLogs,
  logs,
  logsLoading,
  onLoadLogs,
}) => {
  const { t } = useI18n();
  return (
    <>
          {/* Logs panel */}
          {showLogs && (
            <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-[var(--text-secondary)]">{t('ext.logs.title')}</span>
                <button
                  type="button"
                  disabled={logsLoading}
                  onClick={onLoadLogs}
                  className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${logsLoading ? 'animate-spin' : ''}`} />
                  <span>{t('common.refresh')}</span>
                </button>
              </div>
              {logsLoading && !logs ? (
                <div className="text-[11px] text-[var(--text-muted)] py-2">{t('ext.logs.loading')}</div>
              ) : !logs || logs.length === 0 ? (
                <div className="text-[11px] text-[var(--text-muted)] py-2">{t('ext.logs.empty')}</div>
              ) : (
                <pre className="max-h-44 overflow-auto text-[10.5px] leading-relaxed font-mono text-[var(--text-secondary)] whitespace-pre-wrap break-all bg-[var(--bg-elevated)] p-2 rounded">
                  {logs.join('\n')}
                </pre>
              )}
            </div>
          )}
    </>
  );
};
