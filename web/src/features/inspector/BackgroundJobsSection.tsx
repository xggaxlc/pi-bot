import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { FileText, Loader2, Square, Terminal } from 'lucide-react';
import { subscribeElapsedMinuteTick, subscribeTimestampTick } from '../../lib/liveClock';
import { DIALOG_HOST_EXIT_MS, usePresenceValue } from '../../lib/usePresence';
import { cn } from '../../lib/utils';
import type { BackgroundJobView } from '../../types';
import { ModalSkeleton } from '../../ui/ModalSkeleton';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import {
  bgJobKind,
  bgJobPrimaryLabel,
  bgJobStatusMeta,
  BgJobKindBadge,
  BgJobKindIcon,
  formatBgJobBytes,
  formatBgJobClock,
  formatBgJobElapsed,
} from '../chat/area/BackgroundJobsPanel';
import { useBackgroundJobActions } from '../chat/area/useBackgroundJobActions';
import { InspectorSection } from './InspectorSection';
import { useI18n } from '../../lib/i18n';

const BackgroundJobLogModal = lazy(() =>
  import('../chat/area/BackgroundJobLogModal').then((m) => ({ default: m.BackgroundJobLogModal })),
);

export interface BackgroundJobsSectionProps {
  jobs: BackgroundJobView[];
  conversationId?: string | null;
  nowMs?: number;
  onStopJob?: (jobId: string) => Promise<void>;
  onOpenLogs?: (job: BackgroundJobView) => void;
}

/** 右侧工作台里的「后台命令」模块：展示运行中与近期结束的后台命令，支持查看实时日志与终止。 */
export const BackgroundJobsSection: React.FC<BackgroundJobsSectionProps> = ({
  jobs,
  conversationId,
  nowMs: controlledNowMs,
  onStopJob: controlledStopJob,
  onOpenLogs: controlledOpenLogs,
}) => {
  const { t } = useI18n();
  const [tickNow, setTickNow] = useState(() => controlledNowMs ?? Date.now());
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  const { openLogJob, openLogJobId, setOpenLogJobId, stopJob } = useBackgroundJobActions(
    conversationId,
    jobs,
  );
  const effectiveStopJob = controlledStopJob ?? (conversationId ? stopJob : undefined);
  const effectiveOpenLogs =
    controlledOpenLogs ?? (conversationId ? (job: BackgroundJobView) => setOpenLogJobId(job.id) : undefined);
  const logModalPresence = usePresenceValue(
    !controlledOpenLogs && conversationId && openLogJobId && openLogJob ? openLogJob : null,
    DIALOG_HOST_EXIT_MS,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const sorted = useMemo(
    () =>
      [...jobs].sort((a, b) => {
        const aRunning = a.status === 'running' ? 0 : 1;
        const bRunning = b.status === 'running' ? 0 : 1;
        if (aRunning !== bRunning) return aRunning - bRunning;
        return b.createdAt - a.createdAt;
      }),
    [jobs],
  );

  const runningCount = sorted.filter((j) => j.status === 'running').length;

  useEffect(() => {
    setError(null);
  }, [conversationId]);

  useEffect(() => {
    if (controlledNowMs === undefined) {
      setTickNow(Date.now());
    }
  }, [jobs, controlledNowMs]);

  useEffect(() => {
    if (controlledNowMs !== undefined) return;
    const unsubs: Array<() => void> = [];
    for (const item of sorted) {
      if (item.status === 'running') {
        // 运行中：分钟刻度驱动耗时与时间点刷新。
        unsubs.push(subscribeElapsedMinuteTick(item.startedAt, () => setTickNow(Date.now())));
      } else {
        // 已结束：跨本地午夜时重渲染一次，让 formatBgJobClock 切换到带日期。
        unsubs.push(
          subscribeTimestampTick(item.finishedAt ?? item.createdAt, () => setTickNow(Date.now())),
        );
      }
    }
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [controlledNowMs, sorted]);

  if (sorted.length === 0) return null;

  const nowMs = controlledNowMs ?? tickNow;
  const busy = pendingId !== null;

  const handleStop = async (id: string) => {
    if (!effectiveStopJob || busy) return;
    setPendingId(id);
    setError(null);
    try {
      await effectiveStopJob(id);
    } catch (err: unknown) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : t('ws.bg.stopFailed'));
      }
    } finally {
      if (mountedRef.current) {
        setPendingId(null);
      }
    }
  };

  return (
    <>
      <InspectorSection
        id="background-jobs"
        icon={Terminal}
        title={t('ws.bg.title')}
        defaultOpen={true}
        subtitle={t('ws.bg.subtitle')}
        collapsedSummary={
          runningCount > 0 ? (
            <span className="tabular-nums text-emerald-700 dark:text-emerald-300 font-medium">
              {t('ws.bg.runningCount', { count: runningCount })}
            </span>
          ) : (
            <span className="tabular-nums text-[var(--text-muted)]">{t('ws.bg.recentCount', { count: sorted.length })}</span>
          )
        }
        badge={
          runningCount > 0 ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-300 tabular-nums whitespace-nowrap shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse shrink-0" />
              <span>{t('ws.bg.runningBadge', { count: runningCount })}</span>
            </span>
          ) : (
            <span className="text-[11px] text-[var(--text-muted)] tabular-nums whitespace-nowrap shrink-0">
              {t('ws.bg.itemsCount', { count: sorted.length })}
            </span>
          )
        }
      >
        <div className="space-y-2">
          {error ? (
            <div
              role="alert"
              className="rounded-[var(--radius-sm)] border border-rose-500/30 bg-rose-500/10 px-2 py-1.5 text-[11px] text-rose-700 dark:text-rose-300"
            >
              {error}
            </div>
          ) : null}

          {sorted.map((item) => {
            const isRunning = item.status === 'running';
            const statusMeta = bgJobStatusMeta(item.status);
            const elapsed = formatBgJobElapsed(Math.max(0, (item.finishedAt ?? nowMs) - item.startedAt), {
              minuteGranularity: isRunning,
            });
            // 运行中给开始时间，已结束给结束时间：两者都带词汇标签，避免和耗时混淆。
            const clock = formatBgJobClock(
              isRunning ? item.startedAt : (item.finishedAt ?? item.createdAt),
              nowMs,
            );
            const envTag = item.envId === 'local' || !item.envId ? t('ws.bg.local') : `ssh:${item.envId}`;
            const itemBusy = pendingId === item.id;
            const kind = bgJobKind(item);
            const isAcp = kind === 'acp';
            const primary = bgJobPrimaryLabel(item);

            return (
              <div
                key={item.id}
                data-inspector-bg-job={item.id}
                className={cn(
                  'border-l-2 bg-[var(--bg-surface)] rounded-r-[var(--radius-sm)] px-2.5 py-2 space-y-1',
                  isRunning ? 'border-l-emerald-500/70' : 'border-l-[var(--border-strong)]',
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium border whitespace-nowrap',
                        statusMeta.className,
                      )}
                    >
                      {isRunning ? <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" /> : null}
                      <span>{statusMeta.label}</span>
                    </span>
                    <span
                      data-bg-job-clock={item.id}
                      className="text-[10.5px] text-[var(--text-muted)] tabular-nums whitespace-nowrap"
                    >
                      {isRunning
                        ? t('chat.bg.startedAt', { time: clock })
                        : t('chat.bg.finishedAt', { time: clock })}
                    </span>
                    <span className="text-[10.5px] text-[var(--text-muted)] tabular-nums whitespace-nowrap">
                      {elapsed} · {envTag}
                    </span>
                    {item.outputBytes > 0 ? (
                      <span className="text-[10.5px] text-[var(--text-muted)] tabular-nums whitespace-nowrap">
                        · {formatBgJobBytes(item.outputBytes)}
                      </span>
                    ) : null}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {effectiveOpenLogs ? (
                      <button
                        type="button"
                        onClick={() => effectiveOpenLogs(item)}
                        aria-label={t('ws.bg.viewLogsAria', { label: primary })}
                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <FileText className="w-2.5 h-2.5" />
                        <span>{t('ws.bg.logsBtn')}</span>
                      </button>
                    ) : null}
                    {isRunning && effectiveStopJob ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleStop(item.id)}
                        aria-label={t('ws.bg.stopAria', { label: primary })}
                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[10.5px] text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50"
                      >
                        {itemBusy ? <Loader2 className="w-2.5 h-2.5 animate-spin" /> : <Square className="w-2.5 h-2.5" />}
                        <span>{t('ws.bg.stopBtn')}</span>
                      </button>
                    ) : null}
                  </div>
                </div>

                <p className="flex items-center gap-1 text-xs font-medium text-[var(--text-primary)] leading-snug min-w-0" title={item.label}>
                  <BgJobKindIcon
                    kind={kind}
                    className={cn(
                      'w-3 h-3 shrink-0',
                      isAcp ? 'text-violet-600 dark:text-violet-400' : 'text-[var(--text-muted)]',
                    )}
                  />
                  {isAcp ? <BgJobKindBadge /> : null}
                  <span data-bg-job-primary={item.id} className="truncate">
                    {primary}
                  </span>
                </p>
                <p
                  className="text-[11px] font-mono text-[var(--text-muted)] truncate"
                  title={item.command}
                >
                  {item.command}
                </p>
              </div>
            );
          })}
        </div>
      </InspectorSection>

      {logModalPresence.present && logModalPresence.value && conversationId ? (
        <ErrorBoundary title="dialogs.eb.bgLog">
          <Suspense fallback={<ModalSkeleton label={t('chat.bg.loadingLogModal')} variant="sheet" />}>
            <BackgroundJobLogModal
              open={logModalPresence.visible}
              onOpenChange={(open) => {
                if (!open) setOpenLogJobId(null);
              }}
              conversationId={conversationId}
              job={logModalPresence.value}
              onStopJob={effectiveStopJob}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}
    </>
  );
};
