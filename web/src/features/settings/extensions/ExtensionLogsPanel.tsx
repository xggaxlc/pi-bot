import React from 'react';
import { RefreshCw } from 'lucide-react';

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
  return (
    <>
          {/* Logs panel */}
          {showLogs && (
            <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-[var(--text-secondary)]">最近运行日志</span>
                <button
                  type="button"
                  disabled={logsLoading}
                  onClick={onLoadLogs}
                  className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${logsLoading ? 'animate-spin' : ''}`} />
                  <span>刷新</span>
                </button>
              </div>
              {logsLoading && !logs ? (
                <div className="text-[11px] text-[var(--text-muted)] py-2">读取日志中…</div>
              ) : !logs || logs.length === 0 ? (
                <div className="text-[11px] text-[var(--text-muted)] py-2">暂无日志输出。</div>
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
