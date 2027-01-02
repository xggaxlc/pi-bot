import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, FileText, Loader2, Square, Terminal } from 'lucide-react';
import { subscribeElapsedMinuteTick } from '../../../lib/liveClock';
import { cn } from '../../../lib/utils';
import { SmoothCollapse } from '../../../ui/SmoothCollapse';
import { formatShortDateTime } from '../../../lib/i18n/format';
import type { BackgroundJobStatus, BackgroundJobView } from '../../../types';
import { t as translate, useI18n } from '../../../lib/i18n';

export function bgJobStatusMeta(status: BackgroundJobStatus): { label: string; className: string } {
  switch (status) {
    case 'running':
      return {
        label: translate('chat.bg.status.running'),
        className: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
      };
    case 'completed':
      return {
        label: translate('chat.bg.status.completed'),
        className: 'bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/25',
      };
    case 'failed':
      return {
        label: translate('chat.bg.status.failed'),
        className: 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25',
      };
    case 'timeout':
      return {
        label: translate('chat.bg.status.timeout'),
        className: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25',
      };
    case 'cancelled':
      return {
        label: translate('chat.bg.status.cancelled'),
        className: 'bg-zinc-500/12 text-[var(--text-secondary)] border-[var(--border-subtle)]',
      };
    case 'interrupted':
      return {
        label: translate('chat.bg.status.interrupted'),
        className: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25',
      };
  }
}

export interface BackgroundJobsPanelProps {
  jobs: BackgroundJobView[];
  className?: string;
  defaultExpanded?: boolean;
  nowMs?: number;
  onStopJob?: (jobId: string) => Promise<void>;
  onOpenLogs?: (job: BackgroundJobView) => void;
}

export function formatBgJobElapsed(ms: number, options?: { minuteGranularity?: boolean }): string {
  const minuteGranularity = Boolean(options?.minuteGranularity);
  if (!Number.isFinite(ms) || ms < 0) {
    return minuteGranularity ? translate('chat.bg.ltMin') : translate('chat.bg.zeroSec');
  }
  const secs = Math.floor(ms / 1000);
  if (secs < 60) {
    return minuteGranularity ? translate('chat.bg.ltMin') : translate('chat.bg.secs', { s: secs });
  }
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  if (mins < 60) {
    if (minuteGranularity || remSecs === 0) return translate('chat.bg.mins', { m: mins });
    return translate('chat.bg.minSecs', { m: mins, s: remSecs });
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? translate('chat.bg.hourMins', { h: hours, m: remMins }) : translate('chat.bg.hours', { h: hours });
}

export function formatBgJobBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 10 ? 0 : 1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/**
 * 后台命令的时间点：当天只给 `HH:mm`，跨天带上日期（跟随界面语言与时区）。
 * `nowMs` 由调用方传入，便于 SSR 测试与面板刷新保持一致。
 */
export function formatBgJobClock(at: number, nowMs: number = Date.now()): string {
  const date = new Date(at);
  const now = new Date(nowMs);
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const time = `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`;
  return sameDay ? time : formatShortDateTime(date, false);
}

function lastLineOf(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1]! : '';
}

export const BackgroundJobsPanel: React.FC<BackgroundJobsPanelProps> = ({
  jobs,
  className,
  defaultExpanded = false,
  nowMs: controlledNowMs,
  onStopJob,
  onOpenLogs,
}) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [tickNow, setTickNow] = useState(() => controlledNowMs ?? Date.now());
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const running = useMemo(
    () =>
      jobs
        .filter((job) => job.status === 'running')
        .sort((a, b) => a.startedAt - b.startedAt || a.createdAt - b.createdAt),
    [jobs],
  );

  useEffect(() => {
    if (controlledNowMs === undefined) {
      setTickNow(Date.now());
    }
    if (running.length === 0) {
      setError(null);
    }
  }, [jobs, controlledNowMs, running.length]);

  useEffect(() => {
    if (controlledNowMs !== undefined || running.length === 0) return;
    const unsubs = running.map((item) =>
      subscribeElapsedMinuteTick(item.startedAt, () => setTickNow(Date.now())),
    );
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [controlledNowMs, running]);

  if (running.length === 0) return null;

  const nowMs = controlledNowMs ?? tickNow;
  const total = running.length;
  const first = running[0]!;
  const busy = pendingId !== null;
  const elapsed = formatBgJobElapsed(Math.max(0, nowMs - first.startedAt), { minuteGranularity: true });
  const envTag = first.envId === 'local' || !first.envId ? t('chat.workspace.local') : `ssh:${first.envId}`;
  const firstPrimary = first.label;

  const handleStop = async (id: string) => {
    if (!onStopJob || busy) return;
    setPendingId(id);
    setError(null);
    try {
      await onStopJob(id);
    } catch (err: unknown) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : t('chat.bg.stopFailed'));
      }
    } finally {
      if (mountedRef.current) {
        setPendingId(null);
      }
    }
  };

  return (
    <div
      data-bg-jobs-panel=""
      className={cn(
        'rounded-[var(--radius-lg)] border border-emerald-500/25 bg-[var(--bg-elevated)] backdrop-blur-sm px-3 py-2 shadow-xs transition-colors',
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 min-w-0">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          data-bg-jobs-toggle=""
          aria-expanded={expanded}
          aria-label={expanded ? t('chat.bg.collapseAria') : t('chat.bg.expandAria')}
          className="flex items-center justify-between gap-2 min-w-0 flex-1 text-left cursor-pointer select-none rounded-[var(--radius-sm)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40"
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <div className="flex items-center gap-1.5 shrink-0">
              <Terminal className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <span
                data-bg-jobs-title=""
                className="text-[11.5px] font-semibold text-[var(--text-secondary)] whitespace-nowrap"
              >
                {t('chat.bg.panelTitle')}{total > 1 ? ` ${total}` : ''}
              </span>
            </div>

            <span
              data-bg-jobs-elapsed=""
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10.5px] font-medium tabular-nums bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25 whitespace-nowrap shrink-0"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse shrink-0" />
              <span>{t('chat.bg.ranFor', { time: elapsed })}</span>
              <span className="hidden sm:inline opacity-75" data-bg-jobs-clock="">
                · {t('chat.bg.startedAt', { time: formatBgJobClock(first.startedAt, nowMs) })}
              </span>
              <span className="hidden sm:inline opacity-75">· {envTag}</span>
            </span>

            <span className="text-[var(--border-strong)] shrink-0 text-xs hidden sm:inline">·</span>

            <span
              data-bg-jobs-summary=""
              className="text-[12px] text-[var(--text-primary)] truncate min-w-0 flex-1"
              title={first.command}
            >
              {firstPrimary}
            </span>
          </div>

          <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] px-2 py-1 rounded-[var(--radius-xs)] transition-colors shrink-0 whitespace-nowrap">
            <span className="hidden sm:inline">{expanded ? t('chat.row.collapse') : total > 1 ? t('chat.followup.viewAll') : t('chat.row.detailBtn')}</span>
            <ChevronDown
              className={cn('w-3.5 h-3.5 transition-transform duration-200', expanded && 'rotate-180')}
            />
          </span>
        </button>

        {total === 1 && onOpenLogs ? (
          <button
            type="button"
            onClick={() => onOpenLogs(first)}
            data-bg-jobs-quick-logs=""
            aria-label={t('chat.bg.logBtn')}
            className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-[var(--radius-xs)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer shrink-0 whitespace-nowrap"
          >
            <FileText className="w-3 h-3" />
            <span className="hidden sm:inline">{t('chat.bg.logBtn')}</span>
          </button>
        ) : null}

        {total === 1 && onStopJob ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleStop(first.id)}
            data-bg-jobs-quick-stop=""
            aria-label={t('chat.bg.stopNamedAria', { label: firstPrimary })}
            className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-50"
          >
            {pendingId === first.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Square className="w-3 h-3" />}
            <span className="hidden sm:inline">{t('chat.bg.terminate')}</span>
          </button>
        ) : null}
      </div>

      {error ? (
        <div
          role="alert"
          className="mt-2 rounded-[var(--radius-sm)] border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-700 dark:text-rose-300"
        >
          {error}
        </div>
      ) : null}

      <SmoothCollapse open={expanded}>
        <ul
          data-bg-jobs-list=""
          className="mt-2 pt-2 border-t border-[var(--border-subtle)] space-y-1.5 max-h-52 overflow-y-auto pr-0.5"
        >
          {running.map((item) => {
            const itemElapsed = formatBgJobElapsed(Math.max(0, nowMs - item.startedAt), { minuteGranularity: true });
            const itemEnv = item.envId === 'local' || !item.envId ? t('chat.workspace.local') : `ssh:${item.envId}`;
            const itemPrimary = item.label;
            const itemSecondary = lastLineOf(item.tailPreview) || item.command;
            const itemBusy = pendingId === item.id;
            return (
              <li
                key={item.id}
                data-bg-job-item={item.id}
                className="flex items-start justify-between gap-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] tabular-nums">
                    <span className="font-medium text-emerald-700 dark:text-emerald-300">{t('chat.bg.ranFor', { time: itemElapsed })}</span>
                    <span className="text-[var(--text-muted)]" data-bg-jobs-clock={item.id}>
                      · {t('chat.bg.startedAt', { time: formatBgJobClock(item.startedAt, nowMs) })}
                    </span>
                    <span className="text-[var(--text-muted)]">· {itemEnv}</span>
                    {item.outputBytes > 0 ? (
                      <span className="text-[var(--text-muted)]">· {formatBgJobBytes(item.outputBytes)}</span>
                    ) : null}
                    {item.daemon ? <span className="text-[var(--text-muted)]">{t('chat.bg.daemonTag')}</span> : null}
                  </div>
                  <p className="flex items-center gap-1 text-xs font-medium text-[var(--text-primary)] min-w-0">
                    <Terminal className="w-3 h-3 shrink-0 text-[var(--text-muted)]" />
                    <span data-bg-job-primary={item.id} className="truncate">
                      {itemPrimary}
                    </span>
                  </p>
                  <p
                    data-bg-job-secondary={item.id}
                    className="text-[11px] font-mono text-[var(--text-muted)] truncate"
                    title={itemSecondary}
                  >
                    {itemSecondary}
                  </p>
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  {onOpenLogs ? (
                    <button
                      type="button"
                      onClick={() => onOpenLogs(item)}
                      data-bg-job-logs={item.id}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <FileText className="w-3 h-3" />
                      <span>{t('chat.bg.logBtn')}</span>
                    </button>
                  ) : null}
                  {onStopJob ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleStop(item.id)}
                      data-bg-job-stop={item.id}
                      aria-label={t('chat.bg.stopNamedAria', { label: itemPrimary })}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50"
                    >
                      {itemBusy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Square className="w-3 h-3" />}
                      <span>{t('chat.bg.terminate')}</span>
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      </SmoothCollapse>
    </div>
  );
};
