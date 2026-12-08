import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, FileText, Loader2, Square, Terminal } from 'lucide-react';
import { subscribeElapsedMinuteTick } from '../../../lib/liveClock';
import { cn } from '../../../lib/utils';
import type { BackgroundJobStatus, BackgroundJobView } from '../../../types';

export function bgJobStatusMeta(status: BackgroundJobStatus): { label: string; className: string } {
  switch (status) {
    case 'running':
      return {
        label: '运行中',
        className: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
      };
    case 'completed':
      return {
        label: '已完成',
        className: 'bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/25',
      };
    case 'failed':
      return {
        label: '执行失败',
        className: 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25',
      };
    case 'timeout':
      return {
        label: '执行超时',
        className: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25',
      };
    case 'cancelled':
      return {
        label: '已终止',
        className: 'bg-zinc-500/12 text-[var(--text-secondary)] border-[var(--border-subtle)]',
      };
    case 'interrupted':
      return {
        label: '重启中断',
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
  if (!Number.isFinite(ms) || ms < 0) return minuteGranularity ? '<1 分钟' : '0 秒';
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return minuteGranularity ? '<1 分钟' : `${secs} 秒`;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  if (mins < 60) {
    if (minuteGranularity || remSecs === 0) return `${mins} 分钟`;
    return `${mins} 分 ${remSecs} 秒`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours} 小时 ${remMins} 分` : `${hours} 小时`;
}

export function formatBgJobBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 10 ? 0 : 1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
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
  const envTag = first.envId === 'local' || !first.envId ? '本机' : `ssh:${first.envId}`;

  const handleStop = async (id: string) => {
    if (!onStopJob || busy) return;
    setPendingId(id);
    setError(null);
    try {
      await onStopJob(id);
    } catch (err: unknown) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : '终止后台命令失败');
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
          aria-label={expanded ? '收起后台命令' : '展开后台命令'}
          className="flex items-center justify-between gap-2 min-w-0 flex-1 text-left cursor-pointer select-none rounded-[var(--radius-sm)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40"
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <div className="flex items-center gap-1.5 shrink-0">
              <Terminal className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span
                data-bg-jobs-title=""
                className="text-[11.5px] font-semibold text-[var(--text-secondary)] whitespace-nowrap"
              >
                后台运行{total > 1 ? ` ${total}` : ''}
              </span>
            </div>

            <span
              data-bg-jobs-elapsed=""
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10.5px] font-medium tabular-nums bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25 whitespace-nowrap shrink-0"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse shrink-0" />
              <span>已运行 {elapsed}</span>
              <span className="hidden sm:inline opacity-75">· {envTag}</span>
            </span>

            <span className="text-[var(--border-strong)] shrink-0 text-xs hidden sm:inline">·</span>

            <span
              data-bg-jobs-summary=""
              className="text-[12px] text-[var(--text-primary)] truncate min-w-0 flex-1"
              title={first.command}
            >
              {first.label}
            </span>
          </div>

          <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] px-2 py-1 rounded-[var(--radius-xs)] transition-colors shrink-0 whitespace-nowrap">
            <span>{expanded ? '收起' : total > 1 ? '查看全部' : '详情'}</span>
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
            className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-[var(--radius-xs)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer shrink-0 whitespace-nowrap"
          >
            <FileText className="w-3 h-3" />
            <span>日志</span>
          </button>
        ) : null}

        {total === 1 && onStopJob ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleStop(first.id)}
            data-bg-jobs-quick-stop=""
            aria-label={`终止后台命令：${first.label}`}
            className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-50"
          >
            {pendingId === first.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Square className="w-3 h-3" />}
            <span>终止</span>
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

      {expanded ? (
        <ul
          data-bg-jobs-list=""
          className="mt-2 pt-2 border-t border-[var(--border-subtle)] space-y-1.5 max-h-52 overflow-y-auto pr-0.5"
        >
          {running.map((item) => {
            const itemElapsed = formatBgJobElapsed(Math.max(0, nowMs - item.startedAt), { minuteGranularity: true });
            const itemEnv = item.envId === 'local' || !item.envId ? '本机' : `ssh:${item.envId}`;
            const tailLine = lastLineOf(item.tailPreview);
            const itemBusy = pendingId === item.id;
            return (
              <li
                key={item.id}
                data-bg-job-item={item.id}
                className="flex items-start justify-between gap-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] tabular-nums">
                    <span className="font-medium text-emerald-700 dark:text-emerald-300">已运行 {itemElapsed}</span>
                    <span className="text-[var(--text-muted)]">· {itemEnv}</span>
                    {item.outputBytes > 0 ? (
                      <span className="text-[var(--text-muted)]">· {formatBgJobBytes(item.outputBytes)}</span>
                    ) : null}
                    {item.daemon ? <span className="text-[var(--text-muted)]">· 常驻</span> : null}
                  </div>
                  <p className="text-xs font-medium text-[var(--text-primary)] truncate">{item.label}</p>
                  <p className="text-[11px] font-mono text-[var(--text-muted)] truncate">
                    {tailLine || item.command}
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
                      <span>日志</span>
                    </button>
                  ) : null}
                  {onStopJob ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleStop(item.id)}
                      data-bg-job-stop={item.id}
                      aria-label={`终止后台命令：${item.label}`}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50"
                    >
                      {itemBusy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Square className="w-3 h-3" />}
                      <span>终止</span>
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
};
