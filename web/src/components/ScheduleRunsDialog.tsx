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
import type { BotConfig, ScheduledRunStatus, ScheduledTask, ScheduledTaskRun, ThreadEntry } from '../types';
import { getScheduleRunEntries, listScheduleRuns } from '../lib/api';
import { skipReasonLabel } from '../lib/scheduleRun';
import { MessageRenderer } from '../features/chat/MessageRenderer';
import { ToolExecutionCard } from '../features/chat/ToolExecutionCard';
import { AttachmentList } from '../features/chat/AttachmentList';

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
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-blue-50 text-blue-700 border border-blue-200/70 whitespace-nowrap shrink-0">
          <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse shrink-0" />
          <span>执行中</span>
        </span>
      );
    case 'completed':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/70 whitespace-nowrap shrink-0">
          <CheckCircle2 className="w-3 h-3 shrink-0" />
          <span>已完成</span>
        </span>
      );
    case 'timeout':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-amber-50 text-amber-700 border border-amber-200/70 whitespace-nowrap shrink-0">
          <Clock className="w-3 h-3 shrink-0" />
          <span>执行超时</span>
        </span>
      );
    case 'cancelled':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-zinc-100 text-zinc-600 whitespace-nowrap shrink-0">
          <span>已取消</span>
        </span>
      );
    // `skipped` = 这一档没跑（上一次还在跑 / 停机太久不补跑），**不是失败**：不能落到下面的 default。
    case 'skipped':
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-zinc-100 text-zinc-500 border border-zinc-200 whitespace-nowrap shrink-0">
          <span>跳过</span>
        </span>
      );
    case 'failed':
    default:
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-rose-50 text-rose-700 border border-rose-200/70 whitespace-nowrap shrink-0">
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
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in duration-150" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[95vw] max-w-3xl h-[82dvh] bg-white rounded-2xl shadow-2xl border border-zinc-200/90 z-50 flex flex-col overflow-hidden animate-in zoom-in-95 duration-150 focus:outline-none">
          {/* Header */}
          <div className="flex items-center justify-between px-5 py-3.5 border-b border-zinc-100 flex-shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-zinc-100 text-zinc-700 flex items-center justify-center flex-shrink-0">
                <CalendarClock className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <Dialog.Title className="text-sm font-semibold text-zinc-900 truncate">
                  {schedule?.title || '定时任务执行记录'}
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-zinc-500 truncate mt-0.5 tabular-nums">
                  {schedule ? `${schedule.scheduleSummary} · 时区 ${schedule.timezone} · 累计执行 ${schedule.runCount} 次` : ''}
                </Dialog.Description>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {schedule && onRunNow && !schedule.runningRunId && (
                <button
                  type="button"
                  disabled={triggering}
                  onClick={() => void handleRunNow()}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-zinc-900 text-white hover:bg-zinc-800 transition-colors cursor-pointer disabled:opacity-60 whitespace-nowrap shrink-0"
                >
                  <Play className="w-3 h-3 shrink-0" />
                  <span>立即运行</span>
                </button>
              )}
              <button
                type="button"
                aria-label="刷新执行记录"
                onClick={() => void loadRuns()}
                className="w-7 h-7 rounded-lg flex items-center justify-center text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100 transition-colors cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingRuns ? 'animate-spin' : ''}`} />
              </button>
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="关闭"
                  className="w-7 h-7 rounded-lg flex items-center justify-center text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </Dialog.Close>
            </div>
          </div>

          {/* Body: master-detail */}
          <div className="flex-1 flex flex-col sm:flex-row min-h-0 overflow-hidden">
            {/* Left list of runs */}
            <div className="w-full sm:w-64 border-b sm:border-b-0 sm:border-r border-zinc-100 overflow-y-auto p-2.5 space-y-1.5 max-h-48 sm:max-h-none flex-shrink-0 bg-zinc-50/40">
              {runs.length === 0 && !loadingRuns ? (
                <div className="py-8 text-center text-xs text-zinc-400">暂无执行记录</div>
              ) : (
                runs.map((run) => {
                  const active = run.id === selectedRunId;
                  return (
                    <button
                      key={run.id}
                      type="button"
                      onClick={() => setSelectedRunId(run.id)}
                      className={`w-full text-left p-2.5 rounded-xl border transition-all cursor-pointer space-y-1.5 ${
                        active
                          ? 'bg-white border-zinc-300 shadow-2xs'
                          : 'bg-transparent border-transparent hover:bg-white/70 hover:border-zinc-200/70'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        {runStatusBadge(run.status)}
                        <span className="text-[10px] text-zinc-400 tabular-nums">
                          {run.status === 'skipped' ? '—' : formatDuration(run.startedAt, run.completedAt)}
                        </span>
                      </div>
                      {/* 优先显示「这一档该跑的时间」：停机补跑时它和 startedAt 可能差很远。 */}
                      <div className="text-[11px] text-zinc-600 tabular-nums">
                        {formatDateTime(run.scheduledAt ?? run.startedAt)}
                      </div>
                      {run.status === 'skipped' && (
                        <div className="text-[10px] text-zinc-500 leading-snug">
                          {skipReasonLabel(run.skipReason)}
                        </div>
                      )}
                      <div className="flex items-center justify-between text-[10px] text-zinc-400">
                        <span>{run.trigger === 'manual' ? '手动触发' : '计划触发'}</span>
                        {run.notifiedAt && (
                          <span className="inline-flex items-center gap-0.5 text-emerald-600 font-medium">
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
                <div className="h-full flex items-center justify-center text-xs text-zinc-400">
                  选择左侧一条运行记录查看详情与后台会话日志
                </div>
              ) : (
                <>
                  <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/60 p-3 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        {runStatusBadge(selectedRun.status)}
                        <span className="text-xs text-zinc-500 tabular-nums">
                          {selectedRun.status === 'skipped'
                            ? `计划于 ${formatDateTime(selectedRun.scheduledAt ?? selectedRun.startedAt)}`
                            : `开始于 ${formatDateTime(selectedRun.startedAt)}`}
                        </span>
                        {selectedRun.status === 'skipped' && (
                          <span className="text-[11px] text-zinc-500">
                            {skipReasonLabel(selectedRun.skipReason)}
                          </span>
                        )}
                        {selectedRun.turns ? (
                          <span className="text-[11px] text-zinc-400 tabular-nums">
                            · {selectedRun.turns} 轮
                          </span>
                        ) : null}
                      </div>
                      {selectedRun.notifiedAt ? (
                        <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200/70 px-2 py-0.5 rounded-full tabular-nums whitespace-nowrap shrink-0">
                          <BellRing className="w-3 h-3 shrink-0" />
                          <span>已于 {formatDateTime(selectedRun.notifiedAt)} 通知主对话</span>
                        </span>
                      ) : (
                        <span className="text-[11px] text-zinc-400 whitespace-nowrap shrink-0">
                          {selectedRun.status === 'running' ? '完成后将自动通知主对话' : '未发送通知'}
                        </span>
                      )}
                    </div>

                    {selectedRun.error && (
                      <div className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs text-rose-700 whitespace-pre-wrap">
                        {selectedRun.error}
                      </div>
                    )}

                    {selectedRun.result && (
                      <div className="rounded-lg border border-zinc-200/80 bg-white p-3 text-xs text-zinc-800">
                        <div className="text-[10.5px] font-medium text-zinc-400 mb-1.5">结果摘要</div>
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
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-700">
                      <Terminal className="w-3.5 h-3.5 text-zinc-400" />
                      <span>独立工作会话执行过程</span>
                    </div>

                    {loadingEntries ? (
                      <div className="py-6 text-center text-xs text-zinc-400">正在加载会话记录…</div>
                    ) : workerEntries.length === 0 ? (
                      <div className="py-6 text-center text-xs text-zinc-400 rounded-xl border border-dashed border-zinc-200">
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
                                className="rounded-xl border border-zinc-200/70 bg-zinc-50 px-3 py-2 text-xs text-zinc-600 whitespace-pre-wrap"
                              >
                                <div className="text-[10px] font-medium text-zinc-400 mb-1">触发指令</div>
                                {entry.text}
                              </div>
                            );
                          }
                          if (entry.role === 'assistant') {
                            return (
                              <div
                                key={entry.id}
                                className="rounded-xl border border-zinc-200 bg-white p-3 text-xs text-zinc-900 shadow-2xs"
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
                                className="rounded-xl border border-zinc-200 bg-white p-3 text-xs text-zinc-900 shadow-2xs space-y-2"
                              >
                                <div className="text-[10px] font-medium text-zinc-400">投递文件</div>
                                <AttachmentList
                                  attachments={entry.attachments ?? []}
                                  entryId={entry.id}
                                  conversationId={entry.conversationId}
                                  deletable={entry.role === 'bot-file'}
                                />
                                {entry.text?.trim() && (
                                  <div className="whitespace-pre-wrap break-words leading-relaxed text-zinc-700">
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
