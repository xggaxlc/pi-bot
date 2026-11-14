import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  BellRing,
  CalendarClock,
  CheckCircle2,
  Clock,
  Play,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react';
import type { BotConfig, ScheduledRunStatus, ScheduledTask, ScheduledTaskRun, ThreadEntry } from '../../types';
import { getScheduleRunEntries, listScheduleRuns } from '../../lib/api';
import { skipReasonLabel } from '../../lib/scheduleRun';
import { formatRunDateTime, formatRunDuration } from '../../lib/scheduleRunsView';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { Button } from '../../ui/Button';
import { MessageRenderer } from '../chat/MessageRenderer';
import { ScheduleRunTranscript } from './ScheduleRunTranscript';

interface ScheduleRunsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  schedule: ScheduledTask | null;
  initialRunId?: string | null;
  allBots: BotConfig[];
  showThinking?: boolean;
  onSelectBot?: (botId: string) => void;
  onRunNow?: (scheduleId: string) => Promise<void>;
}

function runStatusBadge(status: ScheduledRunStatus) {
  switch (status) {
    case 'running':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/25 whitespace-nowrap shrink-0">
          <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse shrink-0" />
          <span>执行中</span>
        </span>
      );
    case 'completed':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25 whitespace-nowrap shrink-0">
          <CheckCircle2 className="w-3 h-3 shrink-0" />
          <span>已完成</span>
        </span>
      );
    case 'timeout':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/25 whitespace-nowrap shrink-0">
          <Clock className="w-3 h-3 shrink-0" />
          <span>执行超时</span>
        </span>
      );
    case 'cancelled':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border border-[var(--border-subtle)] whitespace-nowrap shrink-0">
          <span>已取消</span>
        </span>
      );
    // `skipped` = 这一档没跑（上一次还在跑 / 停机太久不补跑），**不是失败**：不能落到下面的 default。
    case 'skipped':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-muted)] border border-[var(--border-subtle)] whitespace-nowrap shrink-0">
          <span>跳过</span>
        </span>
      );
    case 'failed':
    default:
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/25 whitespace-nowrap shrink-0">
          <AlertCircle className="w-3 h-3 shrink-0" />
          <span>执行失败</span>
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
}) => {
  const [runs, setRuns] = useState<ScheduledTaskRun[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);
  const [runsError, setRunsError] = useState('');
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [workerEntries, setWorkerEntries] = useState<ThreadEntry[]>([]);
  const [loadingEntries, setLoadingEntries] = useState(false);
  const [entriesError, setEntriesError] = useState('');
  const [triggering, setTriggering] = useState(false);
  const loadedRunKeyRef = useRef<string | null>(null);
  const loadedScheduleKeyRef = useRef<string | null>(null);
  const entriesReqSeqRef = useRef(0);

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
    } catch (err) {
      setRuns([]);
      setRunsError(err instanceof Error ? err.message : '加载执行记录失败');
    } finally {
      setLoadingRuns(false);
    }
  }, [scheduleId, initialRunId]);

  useEffect(() => {
    if (!open || !scheduleId) {
      loadedScheduleKeyRef.current = null;
      return;
    }
    const scheduleKey = `${scheduleId}:${initialRunId ?? ''}`;
    if (loadedScheduleKeyRef.current !== scheduleKey) {
      loadedScheduleKeyRef.current = scheduleKey;
      setRuns([]);
      setSelectedRunId(initialRunId ?? null);
      setWorkerEntries([]);
      setEntriesError('');
      loadedRunKeyRef.current = null;
    }
    void loadRuns();
  }, [open, scheduleId, initialRunId, schedule?.lastRunAt, schedule?.runningRunId, loadRuns]);

  const selectedRun = runs.find((r) => r.id === selectedRunId) || null;
  const selectedRunStatus = selectedRun?.status ?? null;
  const selectedRunCompletedAt = selectedRun?.completedAt ?? null;

  const loadSelectedRunEntries = useCallback(async () => {
    const seq = ++entriesReqSeqRef.current;
    if (!open || !scheduleId || !selectedRunId) {
      setWorkerEntries([]);
      setEntriesError('');
      setLoadingEntries(false);
      return;
    }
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
      setEntriesError(err instanceof Error ? err.message : '加载执行过程失败');
    } finally {
      if (seq === entriesReqSeqRef.current) setLoadingEntries(false);
    }
  }, [open, scheduleId, selectedRunId, selectedRunStatus, selectedRunCompletedAt]);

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

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 animate-in fade-in duration-150" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[95vw] max-w-4xl h-[86dvh] max-h-[820px] bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-xl)] shadow-[var(--shadow-lg)] border border-[var(--border-subtle)] z-50 flex flex-col overflow-hidden animate-dialog-in focus:outline-none">
          {/* Header */}
          <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex-shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              {ownerBot ? (
                <BotAvatarIcon avatar={ownerBot.avatar} name={ownerBot.name} size="md" />
              ) : (
                <div className="w-8 h-8 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] flex items-center justify-center flex-shrink-0">
                  <CalendarClock className="w-4 h-4" />
                </div>
              )}
              <div className="min-w-0">
                <Dialog.Title className="text-sm font-semibold text-[var(--text-primary)] truncate">
                  {schedule?.title || '定时任务执行记录'}
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-[var(--text-muted)] truncate mt-0.5 tabular-nums">
                  {schedule
                    ? `${ownerBot ? `${ownerBot.name} · ` : ''}${schedule.scheduleSummary} · 时区 ${schedule.timezone} · 累计执行 ${schedule.runCount} 次`
                    : ''}
                </Dialog.Description>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {schedule && onRunNow && !schedule.runningRunId && (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  loading={triggering}
                  onClick={() => void handleRunNow()}
                >
                  <Play className="w-3 h-3 shrink-0" />
                  <span>立即运行</span>
                </Button>
              )}
              <button
                type="button"
                aria-label="刷新执行记录"
                onClick={handleRefresh}
                className="w-7 h-7 rounded-[var(--radius-md)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingRuns ? 'animate-spin' : ''}`} />
              </button>
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="关闭"
                  className="w-7 h-7 rounded-[var(--radius-md)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </Dialog.Close>
            </div>
          </div>

          {/* Body: master-detail */}
          <div className="flex-1 flex flex-col sm:flex-row min-h-0 overflow-hidden">
            {/* Left list of runs */}
            <div className="w-full sm:w-64 border-b sm:border-b-0 sm:border-r border-[var(--border-subtle)] overflow-y-auto overscroll-contain p-2.5 space-y-1.5 max-h-44 sm:max-h-none flex-shrink-0 bg-[var(--bg-surface)]">
              {runsError && !loadingRuns ? (
                <div className="py-6 px-3 text-center space-y-2">
                  <p role="alert" className="text-xs text-rose-600 dark:text-rose-400 break-words">
                    {runsError}
                  </p>
                  <Button type="button" variant="outline" size="xs" onClick={() => void loadRuns()}>
                    <RefreshCw className="w-3 h-3" />
                    <span>重试</span>
                  </Button>
                </div>
              ) : runs.length === 0 && !loadingRuns ? (
                <div className="py-8 text-center text-xs text-[var(--text-muted)]">暂无执行记录</div>
              ) : (
                runs.map((run) => {
                  const active = run.id === selectedRunId;
                  return (
                    <button
                      key={run.id}
                      type="button"
                      onClick={() => setSelectedRunId(run.id)}
                      className={`w-full text-left p-2.5 rounded-[var(--radius-lg)] border transition-colors cursor-pointer space-y-1.5 ${
                        active
                          ? 'bg-[var(--bg-elevated)] border-[var(--accent-brand)]/45 ring-1 ring-[var(--accent-brand)]/15 shadow-[var(--shadow-xs)]'
                          : 'bg-transparent border-transparent hover:bg-[var(--bg-hover)] hover:border-[var(--border-subtle)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        {runStatusBadge(run.status)}
                        <span className="text-[10.5px] text-[var(--text-muted)] tabular-nums shrink-0">
                          {run.status === 'skipped' ? '—' : formatRunDuration(run.startedAt, run.completedAt)}
                        </span>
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
                          {run.trigger === 'manual' ? '手动触发' : '计划触发'}
                          {run.turns ? ` · ${run.turns} 轮` : ''}
                        </span>
                        {run.notifiedAt && (
                          <span className="inline-flex items-center gap-0.5 text-emerald-600 dark:text-emerald-400 font-medium shrink-0">
                            <BellRing className="w-2.5 h-2.5" />
                            <span>已通知 Bot</span>
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            {/* Right detail & worker transcript */}
            <div className="flex-1 min-w-0 overflow-y-auto overscroll-contain p-4 sm:p-5 space-y-4 bg-[var(--bg-canvas)]/55">
              {!selectedRun ? (
                <div className="h-full flex items-center justify-center text-xs text-[var(--text-muted)]">
                  选择左侧一条运行记录查看详情与后台会话日志
                </div>
              ) : (
                <>
                  {/* Run summary card */}
                  <div className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3.5 shadow-2xs space-y-2.5 min-w-0">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        {runStatusBadge(selectedRun.status)}
                        <span className="text-[10.5px] px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] font-medium">
                          {selectedRun.trigger === 'manual' ? '手动触发' : '计划触发'}
                        </span>
                        <span className="text-xs text-[var(--text-secondary)] tabular-nums">
                          {selectedRun.status === 'skipped'
                            ? `计划于 ${formatRunDateTime(selectedRun.scheduledAt ?? selectedRun.startedAt, timezone)}`
                            : `开始于 ${formatRunDateTime(selectedRun.startedAt, timezone)}`}
                        </span>
                        {selectedRun.status !== 'skipped' && (
                          <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                            · 耗时 {formatRunDuration(selectedRun.startedAt, selectedRun.completedAt)}
                          </span>
                        )}
                        {selectedRun.turns ? (
                          <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                            · {selectedRun.turns} 轮
                          </span>
                        ) : null}
                      </div>
                      {selectedRun.notifiedAt ? (
                        <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 rounded-full tabular-nums whitespace-nowrap shrink-0">
                          <BellRing className="w-3 h-3 shrink-0" />
                          <span>已于 {formatRunDateTime(selectedRun.notifiedAt, timezone)} 通知主对话</span>
                        </span>
                      ) : selectedRun.status !== 'skipped' ? (
                        <span className="text-[11px] text-[var(--text-muted)] whitespace-nowrap shrink-0">
                          {selectedRun.status === 'running' ? '完成后将自动通知主对话' : '未发送通知'}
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
                        <div className="text-[10.5px] font-medium text-[var(--text-muted)] mb-1.5">结果摘要</div>
                        <Suspense fallback={<div className="py-1 text-xs text-[var(--text-muted)]">正在渲染摘要…</div>}>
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
                          <span>独立工作会话执行过程</span>
                        </div>
                      </div>

                      {loadingEntries ? (
                        <div className="space-y-2.5" aria-label="正在加载会话记录">
                          <div className="h-9 rounded-[var(--radius-lg)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] animate-pulse" />
                          <div className="h-20 rounded-[var(--radius-lg)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] animate-pulse" />
                        </div>
                      ) : entriesError ? (
                        <div className="flex items-center justify-between gap-2 rounded-[var(--radius-lg)] border border-rose-500/25 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-700 dark:text-rose-300">
                          <span className="min-w-0 break-words">{entriesError}</span>
                          <Button type="button" variant="outline" size="xs" onClick={() => void loadSelectedRunEntries()}>
                            <RefreshCw className="w-3 h-3" />
                            <span>重试</span>
                          </Button>
                        </div>
                      ) : (
                        <Suspense fallback={<div className="py-6 text-center text-xs text-[var(--text-muted)]">正在加载内容…</div>}>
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
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
