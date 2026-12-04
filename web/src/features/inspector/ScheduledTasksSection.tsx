import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Bot,
  CalendarClock,
  CheckCircle2,
  ChevronRight,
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
      <span>暂无定时计划</span>
    );

  const createScheduleButton = activeBot ? (
    <button
      type="button"
      onClick={onCreateClick}
      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] text-[11px] font-medium bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] hover:brightness-110 transition-[filter] shrink-0 whitespace-nowrap cursor-pointer"
    >
      <Plus className="w-3 h-3 shrink-0" />
      <span>新建</span>
    </button>
  ) : null;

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
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-700 dark:text-sky-300 tabular-nums whitespace-nowrap shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse shrink-0" />
              <span>{runningCount} 执行中</span>
            </span>
          ) : enabledCount > 0 ? (
            <span className="text-[11px] font-mono font-medium text-emerald-700 dark:text-emerald-300 tabular-nums whitespace-nowrap shrink-0">
              {enabledCount}/{botSchedules.length} 启用
            </span>
          ) : (
            <span className="text-[11px] font-mono text-[var(--text-muted)] tabular-nums whitespace-nowrap shrink-0">
              {botSchedules.length}
            </span>
          )
        }
      >
        <div className="space-y-2">
          {botSchedules.length === 0 ? (
            <div className="flex items-center justify-between gap-2 py-0.5">
              <div className="flex items-center gap-1.5 min-w-0 text-[11px] text-[var(--text-muted)]">
                <CalendarClock className="w-3 h-3 text-[var(--text-muted)] opacity-60 shrink-0" />
                <span className="truncate">暂无定时任务</span>
              </div>
              {createScheduleButton}
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2">
                <div className="text-[10.5px] text-[var(--text-muted)] truncate tabular-nums">
                  {earliestNext
                    ? `最近触发：${formatRelativeCountdown(earliestNext, nowMs)}（${formatShortScheduleTime(earliestNext)}）`
                    : '当前全部已暂停或已结束'}
                </div>
                {createScheduleButton}
              </div>

              <div className="space-y-1.5">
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
                    className={`rounded-[var(--radius-sm)] border px-2.5 py-2 space-y-1.5 transition-colors ${
                      isRunning
                        ? 'bg-sky-500/10 border-sky-500/25'
                        : schedule.enabled
                          ? 'bg-[var(--bg-surface)] border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)] hover:border-[var(--border-strong)]'
                          : 'bg-transparent border-[var(--border-subtle)] opacity-85 hover:opacity-100'
                    }`}
                  >
                    {/* 主体可点击区：精简 3 行概览，完整指令与明细点开 ScheduleDetailModal 查看。
                        保留 `div[role=button]` 与内部 `<h5>`/`<p>` 结构，兼容键盘聚焦与合法 HTML 内容模型。 */}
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
                      className={`block w-full text-left space-y-1 rounded-[var(--radius-xs)] ${
                        onViewClick
                          ? 'cursor-pointer group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)]'
                          : ''
                      }`}
                    >
                      {/* 第一行：单行标题 + 自建 + 轻量状态点 */}
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0 flex-1 flex items-center gap-1.5">
                          <h5 className="text-xs font-medium text-[var(--text-primary)] truncate leading-snug">
                            {schedule.title}
                          </h5>
                          {schedule.createdBy === 'bot' && (
                            <span
                              title="由智能体自动创建"
                              className="inline-flex items-center gap-0.5 text-[var(--text-muted)] text-[10px] shrink-0"
                            >
                              <Bot className="w-2.5 h-2.5" />
                              <span>自建</span>
                            </span>
                          )}
                        </div>

                        <div className="shrink-0">
                          {isRunning ? (
                            <span className="inline-flex items-center gap-1 text-[10.5px] text-sky-700 dark:text-sky-300 font-medium whitespace-nowrap">
                              <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse shrink-0" />
                              <span>{statusLabel}</span>
                            </span>
                          ) : schedule.enabled ? (
                            <span className="inline-flex items-center gap-1 text-[10.5px] text-emerald-700 dark:text-emerald-300 font-medium whitespace-nowrap">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                              <span>{statusLabel}</span>
                            </span>
                          ) : (
                            <span className="text-[10.5px] text-[var(--text-muted)] font-medium whitespace-nowrap">
                              {statusLabel}
                            </span>
                          )}
                        </div>
                      </div>

                      {/* 第二行：频率 + 倒计时 + 查看详情提示 */}
                      <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                        <div className="min-w-0 truncate text-[var(--text-secondary)]">
                          <span className="font-medium text-[var(--text-primary)]">
                            {schedule.scheduleSummary}
                          </span>
                          {schedule.enabled && schedule.nextRunAt ? (
                            <span className="text-[var(--text-muted)]">
                              {' · '}
                              {formatRelativeCountdown(schedule.nextRunAt, nowMs)}
                            </span>
                          ) : isRunning ? (
                            <span className="text-sky-600 dark:text-sky-400"> · 执行中</span>
                          ) : (
                            <span className="text-[var(--text-muted)]">
                              {' · '}
                              {state === 'finished' ? '已结束' : '已暂停'}
                            </span>
                          )}
                        </div>

                        {onViewClick && (
                          <span className="inline-flex items-center gap-0.5 text-[10.5px] text-[var(--text-muted)] group-hover:text-[var(--text-primary)] transition-colors shrink-0">
                            <span>查看详情</span>
                            <ChevronRight className="w-3 h-3" />
                          </span>
                        )}
                      </div>

                      {/* 第三行：精简摘要（失败原因优先，否则上次结果 + 累计次数） */}
                      {hasFailure ? (
                        <p className="text-[10.5px] text-rose-700 dark:text-rose-300 truncate">
                          {schedule.lastError}
                        </p>
                      ) : (
                        <p className="flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)] tabular-nums">
                          <span className="truncate">
                            上次：{renderLastOutcome(schedule)}
                          </span>
                          <span className="shrink-0">共 {schedule.runCount} 次</span>
                        </p>
                      )}
                    </div>

                    {actionError?.id === schedule.id ? (
                      <p role="alert" className="text-[10.5px] leading-relaxed text-rose-600 dark:text-rose-400" data-testid="schedule-action-error">
                        {actionError.message}
                      </p>
                    ) : null}

                    {/* 底部：轻量级快捷操作条 */}
                    <div className="flex items-center justify-between pt-0.5">
                      <div className="flex items-center gap-1">
                        {isRunning ? (
                          <Hint label="停止当前正在运行的实例">
                            <button
                              type="button"
                              disabled={isBusy}
                              aria-label="停止本次运行"
                              onClick={() => void runAction(schedule.id, () => onCancelRun(schedule.id))}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[10.5px] font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-500/15 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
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
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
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
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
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
                            className="w-5 h-5 rounded-[var(--radius-xs)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                          >
                            <History className="w-3 h-3" />
                          </button>
                        </Hint>
                        <Hint label="编辑定时任务">
                          <button
                            type="button"
                            aria-label="编辑定时任务"
                            onClick={() => onEditClick(schedule)}
                            className="w-5 h-5 rounded-[var(--radius-xs)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                          >
                            <Pencil className="w-3 h-3" />
                          </button>
                        </Hint>
                        <Hint label="删除定时任务">
                          <button
                            type="button"
                            aria-label="删除定时任务"
                            onClick={() => setDeletingSchedule(schedule)}
                            className="w-5 h-5 rounded-[var(--radius-xs)] flex items-center justify-center text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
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
            </>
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
