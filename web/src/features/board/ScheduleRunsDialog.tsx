import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  BellRing,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Cpu,
  Play,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react';
import type { BotConfig, ScheduledRunStatus, ScheduledTask, ScheduledTaskRun, ThreadEntry } from '../../types';
import { getScheduleRunEntries, listScheduleRuns } from '../../lib/api';
import { formatThinkingLabel } from '../../lib/modelThinking';
import { skipReasonLabel } from '../../lib/scheduleRun';
import {
  formatRunDateTime,
  formatRunDuration,
  reconcileMobilePaneAfterLoad,
  resolveInitialMobilePane,
  stepRunSelection,
  type ScheduleRunsMobilePane,
} from './lib/scheduleRunsView';
import { cn } from '../../lib/utils';
import { DIALOG_EXIT_MS, usePresence } from '../../lib/usePresence';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { Button } from '../../ui/Button';
import { MessageRenderer } from '../chat/MessageRenderer';
import { ScheduleRunTranscript } from './ScheduleRunTranscript';
import { t as translate, useI18n } from '../../lib/i18n';

interface ScheduleRunsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  schedule: ScheduledTask | null;
  initialRunId?: string | null;
  allBots: BotConfig[];
  showThinking?: boolean;
  onSelectBot?: (botId: string) => void;
  onRunNow?: (scheduleId: string) => Promise<void>;
  /** 可选初始运行列表与移动端视图（用于静态渲染单测；正常运行时由接口加载）。 */
  initialRuns?: ScheduledTaskRun[];
  initialMobilePane?: ScheduleRunsMobilePane;
}

function runStatusBadge(status: ScheduledRunStatus) {
  switch (status) {
    case 'running':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/25 whitespace-nowrap shrink-0">
          <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse shrink-0" />
          <span>{translate('ws.sched.runStatus.runningAlt')}</span>
        </span>
      );
    case 'completed':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25 whitespace-nowrap shrink-0">
          <CheckCircle2 className="w-3 h-3 shrink-0" />
          <span>{translate('ws.sched.runStatus.completedFull')}</span>
        </span>
      );
    case 'timeout':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/25 whitespace-nowrap shrink-0">
          <Clock className="w-3 h-3 shrink-0" />
          <span>{translate('ws.sched.runStatus.timeoutFull')}</span>
        </span>
      );
    case 'cancelled':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border border-[var(--border-subtle)] whitespace-nowrap shrink-0">
          <span>{translate('ws.sched.runStatus.cancelledAlt')}</span>
        </span>
      );
    // `skipped` = 这一档没跑（上一次还在跑 / 停机太久不补跑），**不是失败**：不能落到下面的 default。
    case 'skipped':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-muted)] border border-[var(--border-subtle)] whitespace-nowrap shrink-0">
          <span>{translate('ws.sched.runStatus.skipped')}</span>
        </span>
      );
    case 'failed':
    default:
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/25 whitespace-nowrap shrink-0">
          <AlertCircle className="w-3 h-3 shrink-0" />
          <span>{translate('ws.sched.runStatus.failed')}</span>
        </span>
      );
  }
}

export const ScheduleRunsDialog: React.FC<ScheduleRunsDialogProps> = ({
  open,
  onOpenChange,
  schedule,
  initialRunId = null,
  allBots,
  showThinking = true,
  onSelectBot,
  onRunNow,
  initialRuns,
  initialMobilePane,
}) => {
  const { t } = useI18n();
  const [runs, setRuns] = useState<ScheduledTaskRun[]>(() => initialRuns ?? []);
  const [loadingRuns, setLoadingRuns] = useState(false);
  const [runsError, setRunsError] = useState('');
  const [selectedRunId, setSelectedRunId] = useState<string | null>(
    () => initialRunId ?? initialRuns?.[0]?.id ?? null,
  );
  const [mobilePane, setMobilePane] = useState<ScheduleRunsMobilePane>(
    () => initialMobilePane ?? resolveInitialMobilePane(initialRunId),
  );
  const [mobileNavDir, setMobileNavDir] = useState<'none' | 'push' | 'pop'>('none');
  const [workerEntries, setWorkerEntries] = useState<ThreadEntry[]>([]);
  const [loadingEntries, setLoadingEntries] = useState(false);
  const [entriesError, setEntriesError] = useState('');
  const [triggering, setTriggering] = useState(false);
  const loadedRunKeyRef = useRef<string | null>(null);
  const loadedScheduleKeyRef = useRef<string | null>(null);
  const entriesReqSeqRef = useRef(0);
  const { present, visible } = usePresence(open, DIALOG_EXIT_MS);

  const scheduleId = schedule?.id ?? null;
  const timezone = schedule?.timezone;
  const ownerBot = schedule ? allBots.find((b) => b.id === schedule.botId) ?? null : null;

  const loadRuns = useCallback(async () => {
    if (!scheduleId) return;
    setLoadingRuns(true);
    setRunsError('');
    try {
      const list = await listScheduleRuns(scheduleId, 30);
      setRuns(list);
      setSelectedRunId((prev) => {
        if (initialRunId && list.some((r) => r.id === initialRunId)) return initialRunId;
        if (prev && list.some((r) => r.id === prev)) return prev;
        return list[0]?.id ?? null;
      });
      setMobilePane((prev) => reconcileMobilePaneAfterLoad(prev, list.length > 0, false));
    } catch (err) {
      setRuns([]);
      setRunsError(err instanceof Error ? err.message : t('ws.sched.runsLoadFailed'));
      setMobilePane((prev) => reconcileMobilePaneAfterLoad(prev, false, true));
    } finally {
      setLoadingRuns(false);
    }
  }, [scheduleId, initialRunId]);

  useEffect(() => {
    if (!open || !scheduleId) {
      if (!present) loadedScheduleKeyRef.current = null;
      return;
    }
    const scheduleKey = `${scheduleId}:${initialRunId ?? ''}`;
    if (loadedScheduleKeyRef.current !== scheduleKey) {
      loadedScheduleKeyRef.current = scheduleKey;
      setRuns([]);
      setSelectedRunId(initialRunId ?? null);
      setMobilePane(resolveInitialMobilePane(initialRunId));
      setMobileNavDir('none');
      setWorkerEntries([]);
      setEntriesError('');
      loadedRunKeyRef.current = null;
    }
    void loadRuns();
  }, [open, present, scheduleId, initialRunId, schedule?.lastRunAt, schedule?.runningRunId, loadRuns]);

  const selectedRunIndex = selectedRunId ? runs.findIndex((r) => r.id === selectedRunId) : -1;
  const selectedRun = selectedRunIndex >= 0 ? runs[selectedRunIndex] : null;
  const selectedRunStatus = selectedRun?.status ?? null;
  const selectedRunCompletedAt = selectedRun?.completedAt ?? null;

  const loadSelectedRunEntries = useCallback(async () => {
    const seq = ++entriesReqSeqRef.current;
    if (!present || !scheduleId || !selectedRunId) {
      setWorkerEntries([]);
      setEntriesError('');
      setLoadingEntries(false);
      return;
    }
    if (!open) return;
    if (selectedRunStatus === 'skipped') {
      setWorkerEntries([]);
      setEntriesError('');
      setLoadingEntries(false);
      return;
    }
    const key = `${scheduleId}:${selectedRunId}`;
    const switchingRun = loadedRunKeyRef.current !== key;
    if (switchingRun) {
      setWorkerEntries([]);
      setLoadingEntries(true);
    }
    setEntriesError('');
    try {
      const res = await getScheduleRunEntries(scheduleId, selectedRunId);
      if (seq !== entriesReqSeqRef.current) return;
      loadedRunKeyRef.current = key;
      setWorkerEntries(res.entries || []);
    } catch (err) {
      if (seq !== entriesReqSeqRef.current) return;
      if (switchingRun) setWorkerEntries([]);
      setEntriesError(err instanceof Error ? err.message : t('ws.sched.traceLoadFailed'));
    } finally {
      if (seq === entriesReqSeqRef.current) setLoadingEntries(false);
    }
  }, [open, present, scheduleId, selectedRunId, selectedRunStatus, selectedRunCompletedAt]);

  useEffect(() => {
    void loadSelectedRunEntries();
    return () => {
      entriesReqSeqRef.current += 1;
    };
  }, [loadSelectedRunEntries]);

  const handleRunNow = async () => {
    if (!schedule || !onRunNow) return;
    setTriggering(true);
    try {
      await onRunNow(schedule.id);
      await loadRuns();
    } finally {
      setTriggering(false);
    }
  };

  const handleRefresh = () => {
    void loadRuns();
    if (selectedRunId) void loadSelectedRunEntries();
  };

  const handleSelectRun = (runId: string) => {
    setSelectedRunId(runId);
    setMobileNavDir('push');
    setMobilePane('detail');
  };

  const handleStepRun = (delta: -1 | 1) => {
    const targetId = stepRunSelection(runs, selectedRunId, delta);
    if (targetId) setSelectedRunId(targetId);
  };

  if (!present) return null;

  return (
    <Dialog.Root open={visible} onOpenChange={onOpenChange}>
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          forceMount
          className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
        />
        <Dialog.Content
          forceMount
          data-mobile-fullscreen="true"
          className="fixed inset-0 sm:inset-auto sm:top-1/2 sm:left-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2 w-full h-[100dvh] sm:w-[95vw] sm:max-w-4xl sm:h-[86dvh] sm:max-h-[820px] bg-[var(--bg-elevated)] text-[var(--text-primary)] sm:rounded-[var(--radius-xl)] shadow-[var(--shadow-lg)] sm:border sm:border-[var(--border-subtle)] z-50 flex flex-col overflow-hidden overscroll-contain data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out max-sm:data-[state=open]:animate-sheet-bottom max-sm:data-[state=closed]:animate-sheet-bottom-out data-[state=closed]:pointer-events-none focus:outline-none"
        >
          {/* Header */}
          <div className="flex items-center justify-between gap-2 sm:gap-3 px-3.5 sm:px-5 pt-[calc(0.75rem_+_env(safe-area-inset-top,0px))] sm:pt-3.5 pb-3 sm:pb-3.5 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex-shrink-0">
            <div className="flex items-center gap-2 sm:gap-2.5 min-w-0">
              {ownerBot ? (
                <BotAvatarIcon avatar={ownerBot.avatar} name={ownerBot.name} size="md" />
              ) : (
                <div className="w-8 h-8 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] flex items-center justify-center flex-shrink-0">
                  <CalendarClock className="w-4 h-4" />
                </div>
              )}
              <div className="min-w-0">
                <Dialog.Title className="text-sm font-semibold text-[var(--text-primary)] truncate">
                  {schedule?.title || t('ws.sched.runsModalTitle')}
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-[var(--text-muted)] truncate mt-0.5 tabular-nums">
                  {schedule
                    ? t('ws.sched.runsDescMeta', { prefix: ownerBot ? `${ownerBot.name} · ` : '', summary: schedule.scheduleSummary, tz: schedule.timezone, count: schedule.runCount })
                    : ''}
                </Dialog.Description>
              </div>
            </div>

            <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
              {schedule && onRunNow && !schedule.runningRunId && (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  aria-label={t('ws.sched.action.runNow')}
                  loading={triggering}
                  onClick={() => void handleRunNow()}
                  className="px-2.5 sm:px-3"
                >
                  <Play className="w-3 h-3 shrink-0" />
                  <span className="sm:hidden">{t('ws.sched.runShort')}</span>
                  <span className="hidden sm:inline">{t('ws.sched.action.runNow')}</span>
                </Button>
              )}
              <button
                type="button"
                aria-label={t('ws.sched.refreshRunsAria')}
                onClick={handleRefresh}
                className="w-7 h-7 rounded-[var(--radius-md)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingRuns ? 'animate-spin' : ''}`} />
              </button>
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label={t('ws.sched.closeBtn')}
                  className="w-7 h-7 rounded-[var(--radius-md)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </Dialog.Close>
            </div>
          </div>

          {/* Body: 桌面端左右分栏；移动端单栏在「记录列表」与「执行详情」间切换，不再上下堆叠 */}
          <div
            data-schedule-runs-body=""
            data-mobile-pane={mobilePane}
            className="flex-1 flex min-h-0 overflow-hidden"
          >
            {/* Left list of runs */}
            <div
              data-schedule-runs-list=""
              className={cn(
                'w-full sm:w-64 sm:flex-none sm:border-r border-[var(--border-subtle)] overflow-y-auto overscroll-contain p-3 sm:p-2.5 pb-[calc(1rem_+_env(safe-area-inset-bottom,0px))] sm:pb-2.5 space-y-2 sm:space-y-1.5 bg-[var(--bg-surface)]',
                mobilePane === 'list'
                  ? cn('flex-1 block', mobileNavDir === 'pop' && 'max-sm:animate-view-pop')
                  : 'hidden sm:block',
              )}
            >
              {runsError && !loadingRuns ? (
                <div className="py-6 px-3 text-center space-y-2">
                  <p role="alert" className="text-xs text-rose-600 dark:text-rose-400 break-words">
                    {runsError}
                  </p>
                  <Button type="button" variant="outline" size="xs" onClick={() => void loadRuns()}>
                    <RefreshCw className="w-3 h-3" />
                    <span>{t('common.retry')}</span>
                  </Button>
                </div>
              ) : runs.length === 0 && !loadingRuns ? (
                <div className="py-8 text-center text-xs text-[var(--text-muted)]">{t('ws.sched.noRuns')}</div>
              ) : (
                <>
                  {runs.length > 0 && (
                    <div className="sm:hidden flex items-center justify-between px-1 pb-0.5 text-[11px] text-[var(--text-muted)]">
                      <span className="tabular-nums">{t('ws.sched.runsTotalMobile', { count: runs.length })}</span>
                      <span>{t('ws.sched.tapDetail')}</span>
                    </div>
                  )}
                  {runs.map((run) => {
                    const active = run.id === selectedRunId;
                    return (
                      <button
                        key={run.id}
                        type="button"
                        onClick={() => handleSelectRun(run.id)}
                        className={cn(
                          'w-full text-left p-3 sm:p-2.5 rounded-[var(--radius-lg)] border transition-colors cursor-pointer space-y-1.5',
                          active
                            ? 'bg-[var(--bg-elevated)] border-[color-mix(in_srgb,var(--accent-brand)_45%,transparent)] ring-1 ring-[color-mix(in_srgb,var(--accent-brand)_15%,transparent)] shadow-[var(--shadow-xs)]'
                            : 'bg-[color-mix(in_srgb,var(--bg-elevated)_70%,transparent)] sm:bg-transparent border-[color-mix(in_srgb,var(--border-subtle)_80%,transparent)] sm:border-transparent hover:bg-[var(--bg-hover)] hover:border-[var(--border-subtle)]',
                        )}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          {runStatusBadge(run.status)}
                          <div className="flex items-center gap-1 shrink-0">
                            <span className="text-[10.5px] text-[var(--text-muted)] tabular-nums">
                              {run.status === 'skipped' ? '—' : formatRunDuration(run.startedAt, run.completedAt)}
                            </span>
                            <ChevronRight className="w-3.5 h-3.5 text-[color-mix(in_srgb,var(--text-muted)_70%,transparent)] sm:hidden shrink-0" />
                          </div>
                        </div>
                        {/* 优先显示「这一档该跑的时间」：停机补跑时它和 startedAt 可能差很远。 */}
                        <div className="text-[12px] font-medium text-[var(--text-primary)] tabular-nums">
                          {formatRunDateTime(run.scheduledAt ?? run.startedAt, timezone)}
                        </div>
                        {run.status === 'skipped' && (
                          <div className="text-[10.5px] text-[var(--text-muted)] leading-snug">
                            {skipReasonLabel(run.skipReason)}
                          </div>
                        )}
                        {(run.status === 'failed' || run.status === 'timeout') && run.error && (
                          <div className="text-[10.5px] text-rose-600 dark:text-rose-400 line-clamp-1 leading-snug">
                            {run.error}
                          </div>
                        )}
                        <div className="flex items-center justify-between gap-1 text-[10.5px] text-[var(--text-muted)]">
                          <span className="tabular-nums truncate">
                            {run.trigger === 'manual' ? t('ws.sched.triggerManual') : t('ws.sched.triggerScheduled')}
                            {run.turns ? t('ws.sched.turnsSuffix', { turns: run.turns }) : ''}
                          </span>
                          {run.notifiedAt && (
                            <span className="inline-flex items-center gap-0.5 text-emerald-600 dark:text-emerald-400 font-medium shrink-0">
                              <BellRing className="w-2.5 h-2.5" />
                              <span>{t('ws.sched.notifiedBot')}</span>
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </>
              )}
            </div>

            {/* Right detail & worker transcript */}
            <div
              data-schedule-runs-detail=""
              className={cn(
                'flex-1 min-w-0 min-h-0 flex-col bg-[color-mix(in_srgb,var(--bg-canvas)_55%,transparent)]',
                mobilePane === 'detail'
                  ? cn('flex', mobileNavDir === 'push' && 'max-sm:animate-view-push')
                  : 'hidden sm:flex',
              )}
            >
              {/* Mobile-only navigation bar pinned above detail scroll area */}
              <div
                data-schedule-runs-mobile-bar=""
                className="sm:hidden flex items-center justify-between gap-2 px-3 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex-shrink-0"
              >
                <button
                  type="button"
                  data-schedule-runs-back=""
                  onClick={() => {
                    setMobileNavDir('pop');
                    setMobilePane('list');
                  }}
                  className="inline-flex items-center gap-1 px-2 py-1 -ml-1 rounded-[var(--radius-md)] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                >
                  <ChevronLeft className="w-4 h-4 shrink-0" />
                  <span>{t('ws.sched.allRunsBack')}</span>
                  {runs.length > 0 && (
                    <span className="text-[11px] text-[var(--text-muted)] tabular-nums">({runs.length})</span>
                  )}
                </button>

                {selectedRunIndex >= 0 && runs.length > 1 && (
                  <div className="flex items-center gap-1 shrink-0">
                    <span className="text-[11px] text-[var(--text-muted)] tabular-nums mr-1">
                      {selectedRunIndex + 1} / {runs.length}
                    </span>
                    <button
                      type="button"
                      aria-label={t('ws.sched.prevRunAria')}
                      disabled={selectedRunIndex <= 0}
                      onClick={() => handleStepRun(-1)}
                      className="w-7 h-7 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-35 disabled:cursor-not-allowed transition-colors cursor-pointer"
                    >
                      <ChevronUp className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label={t('ws.sched.nextRunAria')}
                      disabled={selectedRunIndex >= runs.length - 1}
                      onClick={() => handleStepRun(1)}
                      className="w-7 h-7 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-35 disabled:cursor-not-allowed transition-colors cursor-pointer"
                    >
                      <ChevronDown className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3.5 sm:p-5 pb-[calc(1rem_+_env(safe-area-inset-bottom,0px))] sm:pb-5 space-y-4">
                {!selectedRun ? (
                  <div className="h-full flex items-center justify-center text-xs text-[var(--text-muted)]">
                    {loadingRuns ? t('ws.sched.loadingRuns') : t('ws.sched.selectRunHint')}
                  </div>
                ) : (
                  <>
                    {/* Run summary card */}
                    <div className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 sm:p-3.5 shadow-2xs space-y-2.5 min-w-0">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 min-w-0">
                          {runStatusBadge(selectedRun.status)}
                          <span className="text-[10.5px] px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] font-medium">
                            {selectedRun.trigger === 'manual' ? t('ws.sched.triggerManual') : t('ws.sched.triggerScheduled')}
                          </span>
                          <span className="text-xs text-[var(--text-secondary)] tabular-nums">
                            {selectedRun.status === 'skipped'
                              ? t('ws.sched.plannedAt', { time: formatRunDateTime(selectedRun.scheduledAt ?? selectedRun.startedAt, timezone) })
                              : t('ws.sched.startedAt', { time: formatRunDateTime(selectedRun.startedAt, timezone) })}
                          </span>
                          {selectedRun.status !== 'skipped' && (
                            <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                              <span aria-hidden="true" className="hidden sm:inline">· </span>
                              {t('ws.sched.elapsed')} {formatRunDuration(selectedRun.startedAt, selectedRun.completedAt)}
                            </span>
                          )}
                          {selectedRun.turns ? (
                            <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                              <span aria-hidden="true" className="hidden sm:inline">· </span>
                              {selectedRun.turns} {t('ws.sched.turnsUnit')}
                            </span>
                          ) : null}
                          {(selectedRun.model || selectedRun.thinkingLevel) && (
                            <span className="inline-flex items-center gap-1 text-[10.5px] px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] font-mono max-w-full min-w-0">
                              <Cpu className="w-3 h-3 shrink-0" />
                              <span className="truncate">
                                {selectedRun.modelName?.trim() ||
                                  (selectedRun.model
                                    ? `${selectedRun.model.provider}/${selectedRun.model.modelId}`
                                    : t('ws.sched.modelFollowBot'))}
                                {selectedRun.thinkingLevel ? ` · ${formatThinkingLabel(selectedRun.thinkingLevel)}` : ''}
                              </span>
                            </span>
                          )}
                        </div>
                        {selectedRun.notifiedAt ? (
                          <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 rounded-full tabular-nums whitespace-nowrap shrink-0">
                            <BellRing className="w-3 h-3 shrink-0" />
                            <span>{t('ws.sched.notifiedAt', { time: formatRunDateTime(selectedRun.notifiedAt, timezone) })}</span>
                          </span>
                        ) : selectedRun.status !== 'skipped' ? (
                          <span className="text-[11px] text-[var(--text-muted)] whitespace-nowrap shrink-0">
                            {selectedRun.status === 'running' ? t('ws.sched.willNotify') : t('ws.sched.notNotified')}
                          </span>
                        ) : null}
                      </div>

                      {selectedRun.status === 'skipped' && (
                        <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-secondary)]">
                          {skipReasonLabel(selectedRun.skipReason)}
                        </div>
                      )}

                      {selectedRun.error && (
                        <div className="flex items-start gap-1.5 rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300 whitespace-pre-wrap break-words">
                          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                          <span className="min-w-0">{selectedRun.error}</span>
                        </div>
                      )}

                      {selectedRun.result?.trim() && (
                        <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 text-xs text-[var(--text-primary)] min-w-0">
                          <div className="text-[10.5px] font-medium text-[var(--text-muted)] mb-1.5">{t('ws.sched.resultSummary')}</div>
                          <Suspense fallback={<div className="py-1 text-xs text-[var(--text-muted)]">{t('ws.sched.renderingSummary')}</div>}>
                            <MessageRenderer
                              content={selectedRun.result}
                              allBots={allBots}
                              showThinking={false}
                              onSelectBot={onSelectBot}
                            />
                          </Suspense>
                        </div>
                      )}
                    </div>

                    {/* Worker Session Transcript */}
                    {selectedRun.status === 'skipped' ? null : (
                      <div className="space-y-2.5 min-w-0">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
                            <Terminal className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                            <span>{t('ws.sched.sessionSteps')}</span>
                          </div>
                        </div>

                        {loadingEntries ? (
                          <div className="space-y-2.5" aria-label={t('ws.sched.loadingSessionLog')}>
                            <div className="h-9 rounded-[var(--radius-lg)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] animate-pulse" />
                            <div className="h-20 rounded-[var(--radius-lg)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] animate-pulse" />
                          </div>
                        ) : entriesError ? (
                          <div className="flex items-center justify-between gap-2 rounded-[var(--radius-lg)] border border-rose-500/25 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-700 dark:text-rose-300">
                            <span className="min-w-0 break-words">{entriesError}</span>
                            <Button type="button" variant="outline" size="xs" onClick={() => void loadSelectedRunEntries()}>
                              <RefreshCw className="w-3 h-3" />
                              <span>{t('common.retry')}</span>
                            </Button>
                          </div>
                        ) : (
                          <Suspense fallback={<div className="py-6 text-center text-xs text-[var(--text-muted)]">{t('ws.sched.loadingContent')}</div>}>
                            <ScheduleRunTranscript
                              entries={workerEntries}
                              ownerBot={ownerBot}
                              allBots={allBots}
                              timezone={timezone}
                              showThinking={showThinking}
                              promptPreview={schedule?.prompt}
                              onSelectBot={onSelectBot}
                            />
                          </Suspense>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
