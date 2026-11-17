import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Bot,
  CalendarClock,
  CheckCircle2,
  Clock,
  History,
  Pause,
  Pencil,
  Play,
  Plus,
  Square,
  Trash2,
} from 'lucide-react';
import type { BotConfig, ScheduledTask } from '../../types';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { Hint } from '../../components/Tooltip';
import { InspectorSection } from './InspectorSection';

interface ScheduledTasksSectionProps {
  schedules: ScheduledTask[];
  activeBot: BotConfig | null;
  focusSchedulesSeq?: number;
  onCreateClick: () => void;
  onEditClick: (schedule: ScheduledTask) => void;
  onOpenRuns: (schedule: ScheduledTask) => void;
  onToggleEnabled: (schedule: ScheduledTask, enabled: boolean) => Promise<void>;
  onRunNow: (scheduleId: string) => Promise<void>;
  onCancelRun: (scheduleId: string) => Promise<void>;
  onDelete: (scheduleId: string) => Promise<void>;
}

function formatShortTime(ts: number | null | undefined, tz?: string): string {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      ...(tz ? { timeZone: tz } : {}),
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return new Date(ts).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  }
}

function formatRelativeCountdown(targetMs: number | null | undefined, nowMs: number): string {
  if (!targetMs) return '';
  const diff = targetMs - nowMs;
  if (diff <= 0) return '即将触发';
  const mins = Math.ceil(diff / 60_000);
  if (mins < 60) return `${mins} 分钟后`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0 ? `${hours} 小时 ${remMins} 分后` : `${hours} 小时后`;
  }
  const days = Math.floor(hours / 24);
  return `${days} 天后`;
}

export const ScheduledTasksSection: React.FC<ScheduledTasksSectionProps> = ({
  schedules,
  activeBot,
  focusSchedulesSeq = 0,
  onCreateClick,
  onEditClick,
  onOpenRuns,
  onToggleEnabled,
  onRunNow,
  onCancelRun,
  onDelete,
}) => {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyId, setBusyId] = useState<string | null>(null);
  /** 卡片上按钮（启停 / 立即运行 / 中止）失败的原因，就近显示在那张卡上（同设置页 `ScheduleTab` 的 `actionError`）。 */
  const [actionError, setActionError] = useState<{ id: string; message: string } | null>(null);
  const [deletingSchedule, setDeletingSchedule] = useState<ScheduledTask | null>(null);
  const [deletingLoading, setDeletingLoading] = useState(false);

  // Refresh relative countdown every 30s while the Inspector sidebar is open.
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const botSchedules = useMemo(() => {
    if (!activeBot) return [];
    return schedules
      .filter((s) => s.botId === activeBot.id)
      .sort((a, b) => {
        const aRun = a.runningRunId ? 1 : 0;
        const bRun = b.runningRunId ? 1 : 0;
        if (aRun !== bRun) return bRun - aRun;
        if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
        if (a.enabled && b.enabled) {
          return (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (b.nextRunAt ?? Number.MAX_SAFE_INTEGER);
        }
        return b.updatedAt - a.updatedAt;
      });
  }, [schedules, activeBot]);

  const runningCount = botSchedules.filter((s) => Boolean(s.runningRunId)).length;
  const enabledCount = botSchedules.filter((s) => s.enabled).length;
  const earliestNext = botSchedules.find((s) => s.enabled && s.nextRunAt)?.nextRunAt ?? null;

  const runAction = async (id: string, fn: () => Promise<void>) => {
    setBusyId(id);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError({ id, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyId(null);
    }
  };

  const handleToggle = (schedule: ScheduledTask) => {
    // Re-enabling an expired one-shot `at` task requires picking a new future timestamp.
    if (!schedule.enabled && schedule.kind === 'at' && (!schedule.atMs || schedule.atMs <= Date.now())) {
      onEditClick(schedule);
      return;
    }
    void runAction(schedule.id, () => onToggleEnabled(schedule, !schedule.enabled));
  };

  const renderLastOutcome = (schedule: ScheduledTask) => {
    if (!schedule.lastRunAt || !schedule.lastStatus) {
      return <span className="text-[var(--text-muted)]">尚未执行</span>;
    }
    const timeText = formatShortTime(schedule.lastRunAt, schedule.timezone);
    if (schedule.lastStatus === 'completed') {
      return (
        <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300 tabular-nums">
          <CheckCircle2 className="w-2.5 h-2.5 flex-shrink-0" />
          <span>{timeText} 完成</span>
        </span>
      );
    }
    if (schedule.lastStatus === 'failed' || schedule.lastStatus === 'timeout') {
      return (
        <span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-400 tabular-nums">
          <AlertCircle className="w-2.5 h-2.5 flex-shrink-0" />
          <span>{timeText} {schedule.lastStatus === 'timeout' ? '超时' : '失败'}</span>
        </span>
      );
    }
    if (schedule.lastStatus === 'cancelled') {
      return <span className="text-[var(--text-secondary)] tabular-nums">{timeText} 已中止</span>;
    }
    return <span className="text-sky-600 dark:text-sky-400 tabular-nums">{timeText} 执行中</span>;
  };

  const collapsedSummaryNode =
    runningCount > 0 ? (
      <span className="text-sky-700 dark:text-sky-300 font-medium">
        正在执行定时任务 · 共 {botSchedules.length} 项
      </span>
    ) : earliestNext ? (
      <span className="tabular-nums text-[var(--text-secondary)]">
        下次：{formatRelativeCountdown(earliestNext, nowMs)}（{formatShortTime(earliestNext)}）
      </span>
    ) : botSchedules.length > 0 ? (
      <span>全部已暂停 · 共 {botSchedules.length} 项</span>
    ) : (
      <span>暂无定时计划 · 支持 Cron / 间隔 / 单次</span>
    );

  return (
    <>
      <InspectorSection
        id="scheduled-tasks"
        icon={CalendarClock}
        title="定时任务"
        defaultOpen={false}
        openSignal={focusSchedulesSeq}
        subtitle={
          activeBot
            ? `${activeBot.name} 专属计划 · 完成自动通知主对话`
            : '每个 Bot 独立的周期与单次计划'
        }
        collapsedSummary={collapsedSummaryNode}
        badge={
          runningCount > 0 ? (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/25 tabular-nums whitespace-nowrap shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse shrink-0" />
              <span>{runningCount} 执行中</span>
            </span>
          ) : enabledCount > 0 ? (
            <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25 tabular-nums whitespace-nowrap shrink-0">
              {enabledCount}/{botSchedules.length} 启用
            </span>
          ) : (
            <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-muted)] tabular-nums whitespace-nowrap shrink-0">
              {botSchedules.length}
            </span>
          )
        }
      >
        <div className="space-y-2">
          {/* 顶栏：最近触发提示 + 新建按钮 */}
          <div className="flex items-center justify-between gap-2">
            <div className="text-[10.5px] text-[var(--text-muted)] truncate tabular-nums">
              {earliestNext
                ? `最近触发：${formatRelativeCountdown(earliestNext, nowMs)}（${formatShortTime(earliestNext)}）`
                : botSchedules.length > 0
                  ? '当前全部已暂停或已结束'
                  : '支持 Cron、固定间隔、单次提醒'}
            </div>
            {activeBot && (
              <button
                type="button"
                onClick={onCreateClick}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-md)] text-[10.5px] font-medium bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] hover:opacity-90 transition-opacity shrink-0 whitespace-nowrap cursor-pointer"
              >
                <Plus className="w-3 h-3 shrink-0" />
                <span>新建</span>
              </button>
            )}
          </div>

          {botSchedules.length === 0 ? (
            <div className="py-2 px-2.5 flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-dashed border-[var(--border-subtle)] text-[11px] text-[var(--text-muted)]">
              <CalendarClock className="w-3.5 h-3.5 text-[var(--text-muted)] opacity-60 shrink-0" />
              <span className="truncate">暂无定时任务 · 点右上角「新建」或在对话中创建</span>
            </div>
          ) : (
            <div className="space-y-2">
              {botSchedules.map((schedule) => {
                const isRunning = Boolean(schedule.runningRunId);
                const isBusy = busyId === schedule.id;
                const isFinishedOneShot = !schedule.enabled && schedule.kind === 'at' && schedule.runCount > 0;

                return (
                  <div
                    key={schedule.id}
                    className={`rounded-[var(--radius-lg)] border p-2.5 space-y-2 transition-all ${
                      isRunning
                        ? 'bg-sky-500/10 border-sky-500/25 shadow-[var(--shadow-xs)]'
                        : schedule.enabled
                          ? 'bg-[var(--bg-elevated)] border-[var(--border-subtle)] hover:border-[var(--border-strong)] shadow-[var(--shadow-xs)]'
                          : 'bg-[var(--bg-surface)] border-[var(--border-subtle)]'
                    }`}
                  >
                    {/* 第一行：标题 + 状态 */}
                    <div className="flex items-start justify-between gap-1.5">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <h5 className="text-xs font-medium text-[var(--text-primary)] truncate">
                            {schedule.title}
                          </h5>
                          {schedule.createdBy === 'bot' && (
                            <Hint label="由 Bot 在对话中自动创建">
                              <span className="inline-flex items-center gap-0.5 px-1 py-0.2 rounded bg-[var(--bg-surface-2)] text-[var(--text-muted)] text-[9.5px] flex-shrink-0">
                                <Bot className="w-2.5 h-2.5" />
                                <span>自建</span>
                              </span>
                            </Hint>
                          )}
                        </div>
                      </div>

                      <div className="shrink-0">
                        {isRunning ? (
                          <span className="inline-flex items-center gap-1 text-[10px] text-sky-700 dark:text-sky-300 bg-sky-500/15 border border-sky-500/25 px-1.5 py-0.5 rounded-full font-medium whitespace-nowrap shrink-0">
                            <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse shrink-0" />
                            <span>执行中</span>
                          </span>
                        ) : schedule.enabled ? (
                          <span className="inline-flex items-center gap-1 text-[10px] text-emerald-700 dark:text-emerald-300 bg-emerald-500/15 border border-emerald-500/25 px-1.5 py-0.5 rounded-full font-medium whitespace-nowrap shrink-0">
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                            <span>启用中</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[10px] text-[var(--text-muted)] bg-[var(--bg-surface-2)] px-1.5 py-0.5 rounded-full font-medium whitespace-nowrap shrink-0">
                            {isFinishedOneShot ? '单次已执行' : '已暂停'}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* 第二行：计划表达式与时区 */}
                    <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
                      <span className="font-medium text-[var(--text-secondary)] bg-[var(--bg-surface-2)] px-1.5 py-0.5 rounded-[var(--radius-sm)]">
                        {schedule.scheduleSummary}
                      </span>
                      {schedule.kind === 'cron' && (
                        <span className="font-mono tabular-nums text-[10px] text-[var(--text-muted)]">
                          {schedule.cronExpr}
                        </span>
                      )}
                      {schedule.kind !== 'every' && (
                        <span className="text-[10px] text-[var(--text-muted)] ml-auto truncate max-w-[100px]">
                          {schedule.timezone}
                        </span>
                      )}
                    </div>

                    {/* 第三行：下次运行 & 上次状态 */}
                    <div className="rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2 py-1.5 space-y-1 text-[10.5px]">
                      <div className="flex items-center justify-between gap-2 tabular-nums">
                        <span className="text-[var(--text-muted)] flex items-center gap-1 flex-shrink-0">
                          <Clock className="w-2.5 h-2.5" />
                          <span>下次触发</span>
                        </span>
                        <span className="text-[var(--text-secondary)] font-medium truncate">
                          {schedule.enabled && schedule.nextRunAt
                            ? `${formatShortTime(schedule.nextRunAt, schedule.timezone)}（${formatRelativeCountdown(schedule.nextRunAt, nowMs)}）`
                            : '—'}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2 tabular-nums">
                        <span className="text-[var(--text-muted)] flex-shrink-0">
                          上次（共 {schedule.runCount} 次）
                        </span>
                        <div className="truncate">{renderLastOutcome(schedule)}</div>
                      </div>
                    </div>

                    {/* 第四行：最近错误或指令预览 */}
                    {(schedule.lastStatus === 'failed' || schedule.lastStatus === 'timeout') && schedule.lastError ? (
                      <div className="text-[10.5px] text-rose-700 dark:text-rose-300 bg-rose-500/10 border border-rose-500/20 rounded-[var(--radius-md)] px-2 py-1 line-clamp-2">
                        {schedule.lastError}
                      </div>
                    ) : (
                      <div className="text-[10.5px] text-[var(--text-secondary)] line-clamp-2 leading-relaxed">
                        {schedule.prompt}
                      </div>
                    )}

                    {actionError?.id === schedule.id ? (
                      <p role="alert" className="text-[10.5px] leading-relaxed text-rose-600 dark:text-rose-400" data-testid="schedule-action-error">
                        {actionError.message}
                      </p>
                    ) : null}

                    {/* 第五行：快捷操作栏 */}
                    <div className="flex items-center justify-between pt-1 border-t border-[var(--border-subtle)]">
                      <div className="flex items-center gap-1">
                        {isRunning ? (
                          <Hint label="停止当前正在运行的实例">
                            <button
                              type="button"
                              disabled={isBusy}
                              aria-label="停止本次运行"
                              onClick={() => void runAction(schedule.id, () => onCancelRun(schedule.id))}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-md)] text-[10.5px] font-medium text-rose-600 dark:text-rose-400 bg-rose-500/10 hover:bg-rose-500/20 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                            >
                              <Square className="w-2.5 h-2.5 fill-current shrink-0" />
                              <span>停止</span>
                            </button>
                          </Hint>
                        ) : (
                          <Hint label="立即触发执行一次（完成后通知主对话）">
                            <button
                              type="button"
                              disabled={isBusy}
                              aria-label="立即运行"
                              onClick={() => void runAction(schedule.id, () => onRunNow(schedule.id))}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-md)] text-[10.5px] font-medium text-[var(--text-primary)] bg-[var(--bg-surface-2)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                            >
                              <Play className="w-2.5 h-2.5 shrink-0" />
                              <span>运行</span>
                            </button>
                          </Hint>
                        )}

                        <Hint label={schedule.enabled ? '暂停自动触发' : '恢复自动触发'}>
                          <button
                            type="button"
                            disabled={isBusy}
                            aria-label={schedule.enabled ? '暂停任务' : '恢复任务'}
                            onClick={() => handleToggle(schedule)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-md)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                          >
                            <Pause className="w-2.5 h-2.5 shrink-0" />
                            <span>{schedule.enabled ? '暂停' : '恢复'}</span>
                          </button>
                        </Hint>
                      </div>

                      <div className="flex items-center gap-0.5">
                        <Hint label="查看历史运行记录与后台日志">
                          <button
                            type="button"
                            aria-label="查看历史运行记录"
                            onClick={() => onOpenRuns(schedule)}
                            className="w-6 h-6 rounded-[var(--radius-md)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                          >
                            <History className="w-3.5 h-3.5" />
                          </button>
                        </Hint>
                        <Hint label="编辑定时任务">
                          <button
                            type="button"
                            aria-label="编辑定时任务"
                            onClick={() => onEditClick(schedule)}
                            className="w-6 h-6 rounded-[var(--radius-md)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                          >
                            <Pencil className="w-3 h-3" />
                          </button>
                        </Hint>
                        <Hint label="删除定时任务">
                          <button
                            type="button"
                            aria-label="删除定时任务"
                            onClick={() => setDeletingSchedule(schedule)}
                            className="w-6 h-6 rounded-[var(--radius-md)] flex items-center justify-center text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </Hint>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </InspectorSection>

      <ConfirmDialog
        open={Boolean(deletingSchedule)}
        onOpenChange={(open) => {
          if (!open) setDeletingSchedule(null);
        }}
        variant="danger"
        title="删除定时任务？"
        description={
          deletingSchedule
            ? `确认删除「${deletingSchedule.title}」（${deletingSchedule.scheduleSummary}）？删除后将不再自动触发，历史通知消息仍保留在聊天记录中。`
            : ''
        }
        confirmText="确认删除"
        loading={deletingLoading}
        onConfirm={async () => {
          if (!deletingSchedule) return;
          setDeletingLoading(true);
          try {
            await onDelete(deletingSchedule.id);
          } finally {
            setDeletingLoading(false);
          }
        }}
      />
    </>
  );
};
