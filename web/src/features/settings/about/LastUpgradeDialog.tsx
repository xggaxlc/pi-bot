import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  FileText,
  History,
  RefreshCw,
} from 'lucide-react';
import { getUpgradeLog } from '../../../lib/api';
import { getIntlLocale, useI18n } from '../../../lib/i18n';
import type { UpgradeLogResponse, UpgradeResult } from '../../../types';
import { DialogShell } from '../../../ui/DialogShell';
import { UpgradeStepTimeline } from './UpgradeStepTimeline';
import {
  buildUpgradeStepRows,
  formatUpgradeDuration,
  getUpgradeTotalDurationMs,
} from './upgradePoll';

interface LastUpgradeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  report: UpgradeResult | null;
  /** Optional initial log payload (for tests / SSR previews). */
  initialLog?: UpgradeLogResponse | null;
}

function formatStartTime(ms: number | undefined, locale: string): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString();
  }
}

export const LastUpgradeDialog: React.FC<LastUpgradeDialogProps> = ({
  open,
  onOpenChange,
  report,
  initialLog = null,
}) => {
  const { t, locale } = useI18n();
  const [logData, setLogData] = useState<UpgradeLogResponse | null>(initialLog);
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);

  const loadLog = useCallback(async (signal?: AbortSignal) => {
    setLogLoading(true);
    setLogError(null);
    try {
      const res = await getUpgradeLog({ signal });
      if (signal?.aborted) return;
      setLogData(res);
      if (!res.ok && res.error) {
        setLogError(res.error);
      }
    } catch (err: unknown) {
      if (signal?.aborted) return;
      setLogError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!signal?.aborted) setLogLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open || initialLog !== null) return;
    const controller = new AbortController();
    void loadLog(controller.signal);
    return () => controller.abort();
  }, [open, initialLog, loadLog]);

  const rows = useMemo(() => buildUpgradeStepRows(report), [report]);
  const totalDurationMs = getUpgradeTotalDurationMs(report);
  const hasParallelStep = rows.some((row) => row.parallel);

  const versionText = (() => {
    if (!report) return '—';
    if (report.version) {
      return report.version.startsWith('v') ? report.version : `v${report.version}`;
    }
    if (report.fromCommit && report.toCommit) {
      return `${report.fromCommit} → ${report.toCommit}`;
    }
    return report.toCommit || report.fromCommit || '—';
  })();

  const isRunning = report?.finished === false;
  const isOk = report?.ok === true;
  const statusBadge = !report ? null : isRunning ? (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
      <RefreshCw className="w-3 h-3 animate-spin" />
      {t('settings.about.lastUpgradeStatusRunning')}
    </span>
  ) : isOk ? (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
      <CheckCircle2 className="w-3 h-3" />
      {t('settings.about.lastUpgradeStatusOk')}
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/25">
      <AlertCircle className="w-3 h-3" />
      {t('settings.about.lastUpgradeStatusFailed')}
    </span>
  );

  const logFileName = logData?.logFile ?? report?.logFile ?? null;

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClassName="max-w-2xl"
      contentClassName="w-[min(92vw,42rem)] max-sm:w-[calc(100vw-16px)] max-sm:max-h-[90dvh]"
      bodyClassName="detail-scrollbar space-y-4"
      title={
        <span className="flex items-center gap-2 flex-wrap">
          <History className="w-4 h-4 text-[var(--text-muted)] shrink-0" />
          <span>{t('settings.about.lastUpgradeTitle')}</span>
          {statusBadge}
        </span>
      }
    >
      <div className="space-y-4" data-testid="last-upgrade-dialog">
        {report && (
          <div className="space-y-2 text-xs">
            <div className="grid grid-cols-3 gap-2">
              <div className="p-2.5 rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] min-w-0">
                <div className="text-[10px] text-[var(--text-muted)]">{t('settings.about.lastUpgradeVersion')}</div>
                <div className="font-mono font-semibold text-[var(--text-primary)] mt-0.5 break-words">
                  {versionText}
                </div>
              </div>
              <div className="p-2.5 rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] min-w-0">
                <div className="text-[10px] text-[var(--text-muted)]">{t('settings.about.lastUpgradeStartedAt')}</div>
                <div className="font-mono font-medium text-[var(--text-primary)] mt-0.5 break-words text-[11px] tabular-nums">
                  {formatStartTime(report.startedAt, getIntlLocale(locale))}
                </div>
              </div>
              <div className="p-2.5 rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] min-w-0">
                <div className="text-[10px] text-[var(--text-muted)]">{t('settings.about.lastUpgradeTotalDuration')}</div>
                <div className="font-mono font-semibold text-[var(--text-primary)] mt-0.5 tabular-nums">
                  {formatUpgradeDuration(totalDurationMs)}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 px-2.5 py-2 rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] min-w-0">
              <span className="text-[10px] text-[var(--text-muted)] shrink-0">{t('settings.about.lastUpgradeLogFile')}</span>
              <span className="font-mono text-[11px] text-[var(--text-primary)] truncate" title={logFileName ?? undefined}>
                {logFileName ?? '—'}
              </span>
            </div>
          </div>
        )}

        {report?.message && (
          <p
            className={`text-xs leading-relaxed whitespace-pre-line break-words p-3 rounded-[var(--radius-md)] border ${
              report.ok
                ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-900 dark:text-emerald-200'
                : 'bg-rose-500/10 border-rose-500/25 text-rose-700 dark:text-rose-300'
            }`}
          >
            {report.message}
          </p>
        )}

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h4 className="text-xs font-semibold text-[var(--text-primary)]">
              {t('settings.about.lastUpgradeSteps')}
            </h4>
          </div>
          <UpgradeStepTimeline
            rows={rows}
            expandable
            defaultExpandFailed={report?.ok === false}
          />
          {hasParallelStep && (
            <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
              {t('settings.about.lastUpgradeParallelHint')}
            </p>
          )}
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
              <FileText className="w-3.5 h-3.5 text-[var(--text-muted)]" />
              {t('settings.about.lastUpgradeRawLog')}
            </h4>
            <button
              type="button"
              disabled={logLoading}
              onClick={() => void loadLog()}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-md)] text-[11px] font-medium text-[var(--text-secondary)] bg-[var(--bg-surface-2)] hover:bg-[var(--bg-hover)] disabled:opacity-50 transition-colors cursor-pointer"
            >
              <RefreshCw className={`w-3 h-3 ${logLoading ? 'animate-spin' : ''}`} />
              <span>{t('settings.about.lastUpgradeRefreshLog')}</span>
            </button>
          </div>

          {logData?.truncated && (
            <p className="text-[11px] text-[var(--text-muted)]">
              {t('settings.about.lastUpgradeLogTruncated')}
            </p>
          )}

          {logLoading && !logData ? (
            <div className="text-xs text-[var(--text-muted)] py-3">
              {t('settings.about.lastUpgradeLogLoading')}
            </div>
          ) : logError && !logData?.content ? (
            <div className="text-xs text-rose-600 dark:text-rose-400 p-3 rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 break-words">
              {t('settings.about.lastUpgradeLogErr', { error: logError })}
            </div>
          ) : logData?.content ? (
            <pre
              data-testid="last-upgrade-raw-log"
              className="max-h-72 overflow-auto p-3 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] font-mono text-[11px] text-[var(--text-secondary)] leading-relaxed whitespace-pre m-0"
            >
              {logData.content}
            </pre>
          ) : (
            <p className="text-[11px] text-[var(--text-muted)] py-2">
              {t('settings.about.lastUpgradeLogEmpty')}
            </p>
          )}
        </div>
      </div>
    </DialogShell>
  );
};
