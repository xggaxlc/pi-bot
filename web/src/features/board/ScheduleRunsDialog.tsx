import React, { useCallback, useEffect, useState } from 'react';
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
import { Button } from '../../ui/Button';
import { MessageRenderer } from '../chat/MessageRenderer';
import { ToolExecutionCard } from '../chat/ToolExecutionCard';
import { AttachmentList } from '../chat/AttachmentList';

interface ScheduleRunsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  schedule: ScheduledTask | null;
  initialRunId?: string | null;
  allBots: BotConfig[];
  onSelectBot?: (botId: string) => void;
  onRunNow?: (scheduleId: string) => Promise<void>;
}

function formatDateTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return '—';
  }
}

function formatDuration(startedAt: number, completedAt: number | null): string {
  if (!completedAt || completedAt < startedAt) return '进行中';
  const sec = Math.max(1, Math.round((completedAt - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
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
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)] whitespace-nowrap shrink-0">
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
  onSelectBot,
  onRunNow,
}) => {
  const [runs, setRuns] = useState<ScheduledTaskRun[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [workerEntries, setWorkerEntries] = useState<ThreadEntry[]>([]);
  const [loadingEntries, setLoadingEntries] = useState(false);
  const [triggering, setTriggering] = useState(false);

  const loadRuns = useCallback(async () => {
    if (!schedule) return;
    setLoadingRuns(true);
    try {
      const list = await listScheduleRuns(schedule.id, 30);
      setRuns(list);
      setSelectedRunId((prev) => {
        if (initialRunId && list.some((r) => r.id === initialRunId)) return initialRunId;
        if (prev && list.some((r) => r.id === prev)) return prev;
        return list[0]?.id ?? null;
      });
    } catch {
      setRuns([]);
    } finally {
      setLoadingRuns(false);
    }
  }, [schedule?.id, initialRunId]);

  useEffect(() => {
    if (!open || !schedule) return;
    void loadRuns();
  }, [open, schedule?.id, schedule?.lastRunAt, schedule?.runningRunId, loadRuns]);

  useEffect(() => {
    if (!open || !schedule || !selectedRunId) {
      setWorkerEntries([]);
      return;
    }
    let active = true;
    setLoadingEntries(true);
    getScheduleRunEntries(schedule.id, selectedRunId)
      .then((res) => {
        if (active) setWorkerEntries(res.entries || []);
      })
      .catch(() => {
        if (active) setWorkerEntries([]);
      })
      .finally(() => {
        if (active) setLoadingEntries(false);
      });
    return () => {
      active = false;
    };
  }, [open, schedule?.id, selectedRunId, runs]);

  const selectedRun = runs.find((r) => r.id === selectedRunId) || null;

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

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 animate-in fade-in duration-150" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[95vw] max-w-3xl h-[82dvh] bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-xl)] shadow-[var(--shadow-lg)] border border-[var(--border-subtle)] z-50 flex flex-col overflow-hidden animate-dialog-in focus:outline-none">
          {/* Header */}
          <div className="flex items-center justify-between px-5 py-3.5 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex-shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] flex items-center justify-center flex-shrink-0">
                <CalendarClock className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <Dialog.Title className="text-sm font-semibold text-[var(--text-primary)] truncate">
                  {schedule?.title || '定时任务执行记录'}
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-[var(--text-muted)] truncate mt-0.5 tabular-nums">
                  {schedule ? `${schedule.scheduleSummary} · 时区 ${schedule.timezone} · 累计执行 ${schedule.runCount} 次` : ''}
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
                onClick={() => void loadRuns()}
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
            <div className="w-full sm:w-64 border-b sm:border-b-0 sm:border-r border-[var(--border-subtle)] overflow-y-auto p-2.5 space-y-1.5 max-h-48 sm:max-h-none flex-shrink-0 bg-[var(--bg-surface)]">
              {runs.length === 0 && !loadingRuns ? (
                <div className="py-8 text-center text-xs text-[var(--text-muted)]">暂无执行记录</div>
              ) : (
                runs.map((run) => {
                  const active = run.id === selectedRunId;
                  return (
                    <button
                      key={run.id}
                      type="button"
                      onClick={() => setSelectedRunId(run.id)}
                      className={`w-full text-left p-2.5 rounded-[var(--radius-lg)] border transition-all cursor-pointer space-y-1.5 ${
                        active
                          ? 'bg-[var(--bg-elevated)] border-[var(--border-strong)] shadow-[var(--shadow-xs)]'
                          : 'bg-transparent border-transparent hover:bg-[var(--bg-hover)] hover:border-[var(--border-subtle)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        {runStatusBadge(run.status)}
                        <span className="text-[10px] text-[var(--text-muted)] tabular-nums">
                          {run.status === 'skipped' ? '—' : formatDuration(run.startedAt, run.completedAt)}
                        </span>
                      </div>
                      {/* 优先显示「这一档该跑的时间」：停机补跑时它和 startedAt 可能差很远。 */}
                      <div className="text-[11px] text-[var(--text-secondary)] tabular-nums">
                        {formatDateTime(run.scheduledAt ?? run.startedAt)}
                      </div>
                      {run.status === 'skipped' && (
                        <div className="text-[10px] text-[var(--text-muted)] leading-snug">
                          {skipReasonLabel(run.skipReason)}
                        </div>
                      )}
                      <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                        <span>{run.trigger === 'manual' ? '手动触发' : '计划触发'}</span>
                        {run.notifiedAt && (
                          <span className="inline-flex items-center gap-0.5 text-emerald-600 dark:text-emerald-400 font-medium">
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
            <div className="flex-1 min-w-0 overflow-y-auto p-4 space-y-4">
              {!selectedRun ? (
                <div className="h-full flex items-center justify-center text-xs text-[var(--text-muted)]">
                  选择左侧一条运行记录查看详情与后台会话日志
                </div>
              ) : (
                <>
                  <div className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        {runStatusBadge(selectedRun.status)}
                        <span className="text-xs text-[var(--text-secondary)] tabular-nums">
                          {selectedRun.status === 'skipped'
                            ? `计划于 ${formatDateTime(selectedRun.scheduledAt ?? selectedRun.startedAt)}`
                            : `开始于 ${formatDateTime(selectedRun.startedAt)}`}
                        </span>
                        {selectedRun.status === 'skipped' && (
                          <span className="text-[11px] text-[var(--text-muted)]">
                            {skipReasonLabel(selectedRun.skipReason)}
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
                          <span>已于 {formatDateTime(selectedRun.notifiedAt)} 通知主对话</span>
                        </span>
                      ) : (
                        <span className="text-[11px] text-[var(--text-muted)] whitespace-nowrap shrink-0">
                          {selectedRun.status === 'running' ? '完成后将自动通知主对话' : '未发送通知'}
                        </span>
                      )}
                    </div>

                    {selectedRun.error && (
                      <div className="rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-700 dark:text-rose-300 whitespace-pre-wrap">
                        {selectedRun.error}
                      </div>
                    )}

                    {selectedRun.result && (
                      <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 text-xs text-[var(--text-primary)]">
                        <div className="text-[10.5px] font-medium text-[var(--text-muted)] mb-1.5">结果摘要</div>
                        <MessageRenderer
                          content={selectedRun.result}
                          allBots={allBots}
                          onSelectBot={onSelectBot}
                        />
                      </div>
                    )}
                  </div>

                  {/* Worker Session Transcript */}
                  <div className="space-y-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
                      <Terminal className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                      <span>独立工作会话执行过程</span>
                    </div>

                    {loadingEntries ? (
                      <div className="py-6 text-center text-xs text-[var(--text-muted)]">正在加载会话记录…</div>
                    ) : workerEntries.length === 0 ? (
                      <div className="py-6 text-center text-xs text-[var(--text-muted)] rounded-[var(--radius-lg)] border border-dashed border-[var(--border-subtle)]">
                        暂无会话步骤记录
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        {workerEntries.map((entry) => {
                          if (entry.role === 'tool') {
                            return (
                              <div key={entry.id} className="pl-2">
                                <ToolExecutionCard
                                  toolName={entry.toolName}
                                  text={entry.text}
                                  status={entry.failed ? 'error' : 'success'}
                                />
                              </div>
                            );
                          }
                          if (entry.role === 'user') {
                            return (
                              <div
                                key={entry.id}
                                className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-secondary)] whitespace-pre-wrap"
                              >
                                <div className="text-[10px] font-medium text-[var(--text-muted)] mb-1">触发指令</div>
                                {entry.text}
                              </div>
                            );
                          }
                          if (entry.role === 'assistant') {
                            return (
                              <div
                                key={entry.id}
                                className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 text-xs text-[var(--text-primary)] shadow-[var(--shadow-xs)]"
                              >
                                <MessageRenderer
                                  content={entry.text}
                                  allBots={allBots}
                                  onSelectBot={onSelectBot}
                                />
                              </div>
                            );
                          }
                          // Bot 在这次运行里主动投递的文件（`send_file`）：以前这种角色会直接落到
                          // 下面的 `return null`，用户什么都看不到。
                          if (entry.role === 'bot-file') {
                            return (
                              <div
                                key={entry.id}
                                className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 text-xs text-[var(--text-primary)] shadow-[var(--shadow-xs)] space-y-2"
                              >
                                <div className="text-[10px] font-medium text-[var(--text-muted)]">投递文件</div>
                                <AttachmentList
                                  attachments={entry.attachments ?? []}
                                  entryId={entry.id}
                                  conversationId={entry.conversationId}
                                  deletable={entry.role === 'bot-file'}
                                />
                                {entry.text?.trim() && (
                                  <div className="whitespace-pre-wrap break-words leading-relaxed text-[var(--text-secondary)]">
                                    {entry.text}
                                  </div>
                                )}
                              </div>
                            );
                          }
                          return null;
                        })}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
