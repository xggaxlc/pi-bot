import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Bot,
  CalendarClock,
  CheckCircle2,
  ChevronRight,
  Cpu,
  History,
  Pause,
  Pencil,
  Play,
  Plus,
  Square,
  Trash2,
} from 'lucide-react';
import type { AcpAgentStatus, BotConfig, ModelInfo, ScheduledTask } from '../../types';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { Hint } from '../../components/Tooltip';
import {
  formatRelativeCountdown,
  formatShortScheduleTime,
  resolveScheduleVisualState,
} from '../board/scheduleCardHelpers';
import {
  formatResolvedScheduleModel,
  resolveScheduleEffectiveModel,
} from '../board/ScheduleModelField';
import { useSlice } from '../../store/useStore';
import { InspectorSection } from './InspectorSection';
import { useI18n } from '../../lib/i18n';

interface ScheduledTasksSectionProps {
  schedules: ScheduledTask[];
  activeBot: BotConfig | null;
  defaultOpen?: boolean;
  focusSchedulesSeq?: number;
  /** 可选覆盖（供 SSR 单测无 store 时注入）。 */
  availableModels?: readonly ModelInfo[];
  acpAgents?: readonly AcpAgentStatus[];
  globalDefaultModel?: string | null;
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
  availableModels: modelsProp,
  acpAgents: acpAgentsProp,
  globalDefaultModel: globalDefaultProp,
  onCreateClick,
  onViewClick,
  onEditClick,
  onOpenRuns,
  onToggleEnabled,
  onRunNow,
  onCancelRun,
  onDelete,
}) => {
  const { t } = useI18n();
  const storeModels = useSlice((state) => state.session.models);
  const storeAcpAgents = useSlice((state) => state.session.acpAgents);
  const rawGlobalDefault = useSlice((state) => state.session.globalSettings['model.default']);
  const availableModels = modelsProp ?? storeModels;
  const acpAgents = acpAgentsProp ?? storeAcpAgents;
  const globalDefaultModel =
    globalDefaultProp !== undefined
      ? globalDefaultProp
      : typeof rawGlobalDefault === 'string'
        ? rawGlobalDefault
        : undefined;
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
      return <span className="text-[var(--text-muted)]">{t('ws.schedSec.never')}</span>;
    }
    const timeText = formatShortScheduleTime(schedule.lastRunAt, schedule.timezone);
    if (schedule.lastStatus === 'completed') {
      return (
        <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300 tabular-nums">
          <CheckCircle2 className="w-2.5 h-2.5 flex-shrink-0" />
          <span>{t('ws.schedSec.doneAt', { time: timeText })}</span>
        </span>
      );
    }
    if (schedule.lastStatus === 'failed' || schedule.lastStatus === 'timeout') {
      return (
        <span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-400 tabular-nums">
          <AlertCircle className="w-2.5 h-2.5 flex-shrink-0" />
          <span>{t('ws.schedSec.statusAt', { time: timeText, status: schedule.lastStatus === 'timeout' ? t('ws.schedSec.failTimeout') : t('ws.schedSec.failFailed') })}</span>
        </span>
      );
    }
    if (schedule.lastStatus === 'cancelled') {
      return <span className="text-[var(--text-secondary)] tabular-nums">{t('ws.schedSec.abortedAt', { time: timeText })}</span>;
    }
    return <span className="text-sky-600 dark:text-sky-400 tabular-nums">{t('ws.schedSec.runningAt', { time: timeText })}</span>;
  };

  const collapsedSummaryNode =
    runningCount > 0 ? (
      <span className="text-sky-700 dark:text-sky-300 font-medium">
        {t('ws.schedSec.runningSummary', { count: botSchedules.length })}
      </span>
    ) : earliestNext ? (
      <span className="tabular-nums text-[var(--text-secondary)]">
        {t('ws.followup.nextCollapsed', { countdown: formatRelativeCountdown(earliestNext, nowMs), time: formatShortScheduleTime(earliestNext) })}
      </span>
    ) : botSchedules.length > 0 ? (
      <span>{t('ws.schedSec.allPaused', { count: botSchedules.length })}</span>
    ) : (
      <span>{t('ws.schedSec.noPlans')}</span>
    );

  const createScheduleButton = activeBot ? (
    <button
      type="button"
      onClick={onCreateClick}
      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] text-[11px] font-medium bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] hover:brightness-110 transition-[filter] shrink-0 whitespace-nowrap cursor-pointer"
    >
      <Plus className="w-3 h-3 shrink-0" />
      <span>{t('ws.schedSec.newBtn')}</span>
    </button>
  ) : null;

  return (
    <>
      <InspectorSection
        id="scheduled-tasks"
        icon={CalendarClock}
        title={t('ws.schedSec.title')}
        defaultOpen={defaultOpen}
        openSignal={focusSchedulesSeq}
        subtitle={
          activeBot
            ? t('ws.schedSec.subtitleWithBot', { name: activeBot.name })
            : t('ws.schedSec.subtitleAnon')
        }
        collapsedSummary={collapsedSummaryNode}
        badge={
          runningCount > 0 ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-700 dark:text-sky-300 tabular-nums whitespace-nowrap shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse shrink-0" />
              <span>{t('ws.schedSec.runningBadge', { count: runningCount })}</span>
            </span>
          ) : enabledCount > 0 ? (
            <span className="text-[11px] font-mono font-medium text-emerald-700 dark:text-emerald-300 tabular-nums whitespace-nowrap shrink-0">
              {t('ws.schedSec.enabledBadge', { enabled: enabledCount, total: botSchedules.length })}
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
                <span className="truncate">{t('ws.schedSec.empty')}</span>
              </div>
              {createScheduleButton}
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2">
                <div className="text-[10.5px] text-[var(--text-muted)] truncate tabular-nums">
                  {earliestNext
                    ? t('ws.schedSec.lastTriggeredRange', { countdown: formatRelativeCountdown(earliestNext, nowMs), time: formatShortScheduleTime(earliestNext) })
                    : t('ws.schedSec.allPausedOrDone')}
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
                const resolvedModel = resolveScheduleEffectiveModel({
                  schedule,
                  bot: activeBot,
                  availableModels,
                  acpAgents,
                  globalDefaultModel,
                });
                const modelDisplay = formatResolvedScheduleModel(resolvedModel, t);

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
                            'aria-label': t('ws.schedSec.openDetailAria', { title: schedule.title }),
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
                              title={t('ws.schedSec.botCreatedTitle')}
                              className="inline-flex items-center gap-0.5 text-[var(--text-muted)] text-[10px] shrink-0"
                            >
                              <Bot className="w-2.5 h-2.5" />
                              <span>{t('ws.schedSec.botCreatedBadge')}</span>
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
                            <span className="text-sky-600 dark:text-sky-400">{t('ws.schedSec.runningInlineSpaced')}</span>
                          ) : (
                            <span className="text-[var(--text-muted)]">
                              {' · '}
                              {state === 'finished' ? t('ws.schedSec.finishedTag') : t('ws.schedSec.pausedTag')}
                            </span>
                          )}
                        </div>

                        {onViewClick && (
                          <span className="inline-flex items-center gap-0.5 text-[10.5px] text-[var(--text-muted)] group-hover:text-[var(--text-primary)] transition-colors shrink-0">
                            <span>{t('ws.schedSec.viewDetails')}</span>
                            <ChevronRight className="w-3 h-3" />
                          </span>
                        )}
                      </div>

                      {/* 第三行：生效模型 + 思考等级 + 来源标注 */}
                      <div
                        data-schedule-model-row={schedule.id}
                        title={modelDisplay.tooltip}
                        className="flex items-center justify-between gap-1.5 min-w-0 text-[10px] leading-snug"
                      >
                        <div className="min-w-0 flex-1 flex items-center gap-1 overflow-hidden">
                          <Cpu
                            aria-hidden="true"
                            className={`w-2.5 h-2.5 shrink-0 ${
                              resolvedModel.hasOverride
                                ? 'text-[var(--text-secondary)]'
                                : 'text-[var(--text-muted)] opacity-75'
                            }`}
                          />
                          <span
                            data-schedule-model-text=""
                            className={`min-w-0 truncate font-mono ${
                              resolvedModel.hasOverride
                                ? 'text-[var(--text-secondary)]'
                                : 'text-[var(--text-muted)]'
                            }`}
                          >
                            {modelDisplay.baseModelLabel}
                          </span>
                          {modelDisplay.thinkingLabel && (
                            <span
                              data-schedule-model-thinking=""
                              className={`shrink-0 whitespace-nowrap font-mono ${
                                resolvedModel.hasOverride
                                  ? 'text-[var(--text-secondary)]'
                                  : 'text-[var(--text-muted)]'
                              }`}
                            >
                              {`· ${modelDisplay.thinkingLabel}`}
                            </span>
                          )}
                        </div>
                        {modelDisplay.sourceTag && (
                          <span
                            data-schedule-model-tag=""
                            className={`shrink-0 whitespace-nowrap rounded px-1 py-0.5 text-[9.5px] leading-none ${
                              resolvedModel.hasOverride
                                ? 'border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                                : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                            }`}
                          >
                            {modelDisplay.sourceTag}
                          </span>
                        )}
                      </div>

                      {/* 第四行：精简摘要（失败原因优先，否则上次结果 + 累计次数） */}
                      {hasFailure ? (
                        <p className="text-[10.5px] text-rose-700 dark:text-rose-300 truncate">
                          {schedule.lastError}
                        </p>
                      ) : (
                        <p className="flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)] tabular-nums">
                          <span className="truncate">
                            {t('ws.schedSec.lastPrefix')}{renderLastOutcome(schedule)}
                          </span>
                          <span className="shrink-0">{t('ws.schedSec.totalCount', { count: schedule.runCount })}</span>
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
                          <Hint label={t('ws.schedSec.stopHint')}>
                            <button
                              type="button"
                              disabled={isBusy}
                              aria-label={t('ws.schedSec.stopAria')}
                              onClick={() => void runAction(schedule.id, () => onCancelRun(schedule.id))}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[10.5px] font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-500/15 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                            >
                              <Square className="w-2.5 h-2.5 fill-current shrink-0" />
                              <span>{t('ws.schedSec.stopBtn')}</span>
                            </button>
                          </Hint>
                        ) : (
                          <Hint label={t('ws.schedSec.runNowHint')}>
                            <button
                              type="button"
                              disabled={isBusy}
                              aria-label={t('ws.schedSec.runNowAria')}
                              onClick={() => void runAction(schedule.id, () => onRunNow(schedule.id))}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                            >
                              <Play className="w-2.5 h-2.5 shrink-0" />
                              <span>{t('ws.schedSec.runBtn')}</span>
                            </button>
                          </Hint>
                        )}

                        <Hint label={schedule.enabled ? t('ws.schedSec.pauseHint') : t('ws.schedSec.resumeHint')}>
                          <button
                            type="button"
                            disabled={isBusy}
                            aria-label={schedule.enabled ? t('ws.schedSec.pauseAria') : t('ws.schedSec.resumeAria')}
                            onClick={() => handleToggle(schedule)}
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                          >
                            <Pause className="w-2.5 h-2.5 shrink-0" />
                            <span>{schedule.enabled ? t('ws.schedSec.pauseBtn') : t('ws.schedSec.resumeBtn')}</span>
                          </button>
                        </Hint>
                      </div>

                      <div className="flex items-center gap-0.5">
                        <Hint label={t('ws.schedSec.runsHint')}>
                          <button
                            type="button"
                            aria-label={t('ws.schedSec.runsAria')}
                            onClick={() => onOpenRuns(schedule)}
                            className="w-5 h-5 rounded-[var(--radius-xs)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                          >
                            <History className="w-3 h-3" />
                          </button>
                        </Hint>
                        <Hint label={t('ws.schedSec.editAria')}>
                          <button
                            type="button"
                            aria-label={t('ws.schedSec.editAria')}
                            onClick={() => onEditClick(schedule)}
                            className="w-5 h-5 rounded-[var(--radius-xs)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                          >
                            <Pencil className="w-3 h-3" />
                          </button>
                        </Hint>
                        <Hint label={t('ws.schedSec.deleteAria')}>
                          <button
                            type="button"
                            aria-label={t('ws.schedSec.deleteAria')}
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
        title={t('ws.schedSec.deleteTitle')}
        description={
          deletingSchedule
            ? t('ws.schedSec.deleteDesc', { title: deletingSchedule.title, summary: deletingSchedule.scheduleSummary })
            : ''
        }
        confirmText={t('ws.schedSec.confirmDelete')}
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
