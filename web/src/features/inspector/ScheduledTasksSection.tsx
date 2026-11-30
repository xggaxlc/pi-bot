import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Bot,
  CalendarClock,
  CheckCircle2,
  ChevronRight,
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
import {
  formatRelativeCountdown,
  formatShortScheduleTime,
  resolveScheduleVisualState,
} from '../board/scheduleCardHelpers';
import { InspectorSection } from './InspectorSection';

interface ScheduledTasksSectionProps {
  schedules: ScheduledTask[];
  activeBot: BotConfig | null;
  defaultOpen?: boolean;
  focusSchedulesSeq?: number;
  onCreateClick: () => void;
  onViewClick?: (schedule: ScheduledTask) => void;
  onEditClick: (schedule: ScheduledTask) => void;
  onOpenRuns: (schedule: ScheduledTask) => void;
  onToggleEnabled: (schedule: ScheduledTask, enabled: boolean) => Promise<void>;
  onRunNow: (scheduleId: string) => Promise<void>;
  onCancelRun: (scheduleId: string) => Promise<void>;
  onDelete: (scheduleId: string) => Promise<void>;
}

export const ScheduledTasksSection: React.FC<ScheduledTasksSectionProps> = ({
  schedules,
  activeBot,
  defaultOpen = false,
  focusSchedulesSeq = 0,
  onCreateClick,
  onViewClick,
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
    const timeText = formatShortScheduleTime(schedule.lastRunAt, schedule.timezone);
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
        下次：{formatRelativeCountdown(earliestNext, nowMs)}（{formatShortScheduleTime(earliestNext)}）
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
        defaultOpen={defaultOpen}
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
                ? `最近触发：${formatRelativeCountdown(earliestNext, nowMs)}（${formatShortScheduleTime(earliestNext)}）`
                : botSchedules.length > 0
                  ? '当前全部已暂停或已结束'
                  : '支持 Cron、固定间隔、单次提醒'}
            </div>
            {activeBot && (
              <button
                type="button"
                onClick={onCreateClick}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-md)] text-[10.5px] font-medium bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] hover:brightness-110 transition-all shrink-0 whitespace-nowrap cursor-pointer"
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
                const { state, label: statusLabel } = resolveScheduleVisualState(schedule);
                const isRunning = state === 'running';
                const isBusy = busyId === schedule.id;
                const hasFailure =
                  (schedule.lastStatus === 'failed' || schedule.lastStatus === 'timeout') &&
                  Boolean(schedule.lastError);

                return (
                  <div
                    key={schedule.id}
                    data-schedule-card={schedule.id}
                    className={`rounded-[var(--radius-lg)] border p-2.5 space-y-2 transition-all ${
                      isRunning
                        ? 'bg-sky-500/10 border-sky-500/25 shadow-[var(--shadow-xs)]'
                        : schedule.enabled
                          ? 'bg-[var(--bg-elevated)] border-[var(--border-subtle)] hover:border-[var(--border-strong)] shadow-[var(--shadow-xs)]'
                          : 'bg-[var(--bg-surface)] border-[var(--border-subtle)]'
                    }`}
                  >
                    {/* 主体可点击区：标题、关键排期、任务指令预览 → 点开只读详情。
                        `div[role=button]` 而不是 `<button>`：里面装着 `<h5>` / `<p>` / 分块 `<div>`，
                        `<button>` 的内容模型只允许短语内容（HTML 校验会报，读屏也会当成一个长名字）。
                        父组件没传 `onViewClick` 时整块退成普通容器：不可点、不可聚焦、不报「查看详情」。 */}
                    <div
                      {...(onViewClick
                        ? {
                            role: 'button' as const,
                            tabIndex: 0,
                            onClick: () => onViewClick(schedule),
                            onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => {
                              if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
                                event.preventDefault();
                                onViewClick(schedule);
                              }
                            },
                            'aria-label': `查看定时任务「${schedule.title}」详情`,
                          }
                        : {})}
                      className={`block w-full text-left space-y-2 rounded-[var(--radius-md)] ${
                        onViewClick
                          ? 'cursor-pointer group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)]'
                          : ''
                      }`}
                    >
                      {/* 第一行：完整可读标题（最多两行）+ 自建标识 + 状态徽标 */}
                      <div className="flex items-start justify-between gap-1.5">
                        <div className="min-w-0 flex-1 flex flex-wrap items-center gap-1.5">
                          <h5 className="text-xs font-semibold text-[var(--text-primary)] line-clamp-2 leading-snug break-words">
                            {schedule.title}
                          </h5>
                          {schedule.createdBy === 'bot' && (
                            <span className="inline-flex items-center gap-0.5 px-1 py-0.2 rounded bg-[var(--bg-surface-2)] text-[var(--text-muted)] text-[9.5px] shrink-0">
                              <Bot className="w-2.5 h-2.5" />
                              <span>自建</span>
                            </span>
                          )}
                        </div>

                        <div className="shrink-0">
                          {isRunning ? (
                            <span className="inline-flex items-center gap-1 text-[10px] text-sky-700 dark:text-sky-300 bg-sky-500/15 border border-sky-500/25 px-1.5 py-0.5 rounded-full font-medium whitespace-nowrap shrink-0">
                              <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse shrink-0" />
                              <span>{statusLabel}</span>
                            </span>
                          ) : schedule.enabled ? (
                            <span className="inline-flex items-center gap-1 text-[10px] text-emerald-700 dark:text-emerald-300 bg-emerald-500/15 border border-emerald-500/25 px-1.5 py-0.5 rounded-full font-medium whitespace-nowrap shrink-0">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                              <span>{statusLabel}</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-[10px] text-[var(--text-muted)] bg-[var(--bg-surface-2)] px-1.5 py-0.5 rounded-full font-medium whitespace-nowrap shrink-0">
                              {statusLabel}
                            </span>
                          )}
                        </div>
                      </div>

                      {/* 第二行：重点排期信息（周期 + 下次触发倒计时 + 上次结果） */}
                      <div className="space-y-1 text-[10.5px]">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 tabular-nums">
                          <span className="font-medium text-[var(--text-primary)] bg-[var(--bg-surface-2)] px-1.5 py-0.5 rounded-[var(--radius-sm)]">
                            {schedule.scheduleSummary}
                          </span>
                          {schedule.enabled && schedule.nextRunAt ? (
                            <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                              <Clock className="w-2.5 h-2.5 text-[var(--text-muted)] shrink-0" />
                              <span className="font-medium text-[var(--text-primary)]">
                                {formatRelativeCountdown(schedule.nextRunAt, nowMs)}
                              </span>
                              <span className="text-[var(--text-muted)]">
                                ({formatShortScheduleTime(schedule.nextRunAt, schedule.timezone)})
                              </span>
                            </span>
                          ) : isRunning ? (
                            <span className="text-sky-600 dark:text-sky-400 font-medium">正在执行本次计划</span>
                          ) : (
                            <span className="text-[var(--text-muted)]">
                              {state === 'finished' ? '单次计划已结束' : '自动触发已暂停'}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center justify-between gap-2 text-[10px] text-[var(--text-muted)] tabular-nums">
                          <div className="truncate">
                            <span>上次：</span>
                            {renderLastOutcome(schedule)}
                          </div>
                          <span className="shrink-0">共 {schedule.runCount} 次</span>
                        </div>
                      </div>

                      {/* 第三行：错误告警或可点击「任务内容」预览槽 */}
                      {hasFailure && (
                        <div className="text-[10.5px] text-rose-700 dark:text-rose-300 bg-rose-500/10 border border-rose-500/20 rounded-[var(--radius-md)] px-2 py-1 line-clamp-2 break-words">
                          {schedule.lastError}
                        </div>
                      )}

                      <div className="rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] group-hover:border-[var(--border-strong)] group-hover:bg-[var(--bg-hover)] px-2.5 py-2 space-y-1 transition-colors">
                        <div className="flex items-center justify-between gap-2 text-[10px]">
                          <span className="font-medium text-[var(--text-muted)]">任务内容</span>
                          {onViewClick && (
                            <span className="inline-flex items-center gap-0.5 font-medium text-[var(--text-secondary)] group-hover:text-[var(--text-primary)] transition-colors">
                              <span>查看详情</span>
                              <ChevronRight className="w-3 h-3" />
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-[var(--text-primary)] line-clamp-3 leading-relaxed break-words">
                          {schedule.prompt}
                        </p>
                      </div>
                    </div>

                    {actionError?.id === schedule.id ? (
                      <p role="alert" className="text-[10.5px] leading-relaxed text-rose-600 dark:text-rose-400" data-testid="schedule-action-error">
                        {actionError.message}
                      </p>
                    ) : null}

                    {/* 底部：快捷操作栏 */}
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
