import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Bell,
  Bot,
  CalendarClock,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Cpu,
  History,
  Pause,
  Pencil,
  Play,
  Square,
} from 'lucide-react';
import type { AcpAgentStatus, BotConfig, ModelInfo, ScheduledTask } from '../../types';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { copyText } from '../../lib/clipboard';
import { useSlice } from '../../store/useStore';
import { Button } from '../../ui/Button';
import { DialogShell } from '../../ui/DialogShell';
import { Surface } from '../../ui/Surface';
import {
  describeScheduleDeliver,
  formatRelativeCountdown,
  formatShortScheduleTime,
  resolveScheduleVisualState,
} from './scheduleCardHelpers';
import {
  formatResolvedScheduleModel,
  resolveScheduleEffectiveModel,
} from './ScheduleModelField';
import { useDetailNow } from './useDetailNow';
import { useI18n } from '../../lib/i18n';

export interface ScheduleDetailModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  schedule: ScheduledTask | null;
  bot?: BotConfig | null;
  /** 可选覆盖（供 SSR 单测无 store 时注入）。 */
  availableModels?: readonly ModelInfo[];
  acpAgents?: readonly AcpAgentStatus[];
  globalDefaultModel?: string | null;
  onEdit?: (schedule: ScheduledTask) => void;
  onOpenRuns?: (schedule: ScheduledTask) => void;
  onToggleEnabled?: (schedule: ScheduledTask, enabled: boolean) => Promise<void>;
  onRunNow?: (scheduleId: string) => Promise<void>;
  onCancelRun?: (scheduleId: string) => Promise<void>;
}

const MOBILE_SHEET_CLASS =
  'max-sm:top-auto max-sm:bottom-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:rounded-t-[var(--radius-xl)] max-sm:animate-sheet-bottom';

/**
 * 只读定时任务详情弹窗：把任务内容（完整指令）作为主角展示，附带计划、下次触发、送达方式与最近结果摘要，
 * 避免点卡片只能进入编辑表单、且无法从侧边栏 2 行预览里看清任务究竟做什么。
 */
export const ScheduleDetailModal: React.FC<ScheduleDetailModalProps> = ({
  open,
  onOpenChange,
  schedule,
  bot = null,
  availableModels: modelsProp,
  acpAgents: acpAgentsProp,
  globalDefaultModel: globalDefaultProp,
  onEdit,
  onOpenRuns,
  onToggleEnabled,
  onRunNow,
  onCancelRun,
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
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [copyFailedPrompt, setCopyFailedPrompt] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const copyTimerRef = useRef<number | null>(null);
  // 弹窗常开时倒计时也要走（分钟刻度，走共享 liveClock）；`Date.now()` 只在渲染那一刻取会冻住。
  const nowMs = useDetailNow(open);

  useEffect(() => {
    setCopiedPrompt(false);
    setCopyFailedPrompt(false);
    setActionError('');
  }, [open, schedule?.id]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  if (!schedule) return null;

  const { state, label: statusLabel } = resolveScheduleVisualState(schedule);
  const isRunning = state === 'running';
  const deliverOption = describeScheduleDeliver(schedule.deliver);
  const resolvedModel = resolveScheduleEffectiveModel({
    schedule,
    bot,
    availableModels,
    acpAgents,
    globalDefaultModel,
  });
  const modelDisplay = formatResolvedScheduleModel(resolvedModel, t);
  const hasFailure = (schedule.lastStatus === 'failed' || schedule.lastStatus === 'timeout') && Boolean(schedule.lastError);

  const statusBadgeClass =
    state === 'running'
      ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/25'
      : state === 'enabled'
        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/25'
        : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)] border-[var(--border-subtle)]';

  const statusDotClass =
    state === 'running'
      ? 'bg-sky-500 animate-pulse'
      : state === 'enabled'
        ? 'bg-emerald-500'
        : 'bg-[var(--text-muted)] opacity-60';

  const handleCopyPrompt = async () => {
    if (!schedule.prompt) return;
    // 统一走 `lib/clipboard`：局域网 http 也能复制，写不进去就把「复制失败」显示出来
    // （正文仍可选中，用户还能手动复制）。
    const ok = await copyText(schedule.prompt);
    setCopiedPrompt(ok);
    setCopyFailedPrompt(!ok);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedPrompt(false);
      setCopyFailedPrompt(false);
      copyTimerRef.current = null;
    }, ok ? 1500 : 2200);
  };

  const runAction = async (fn?: () => Promise<void>) => {
    if (!fn) return;
    setBusy(true);
    setActionError('');
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggle = () => {
    if (!schedule.enabled && schedule.kind === 'at' && (!schedule.atMs || schedule.atMs <= Date.now())) {
      onOpenChange(false);
      onEdit?.(schedule);
      return;
    }
    void runAction(() => onToggleEnabled?.(schedule, !schedule.enabled) ?? Promise.resolve());
  };

  const lastStatusText = (() => {
    if (!schedule.lastRunAt || !schedule.lastStatus) return t('ws.sched.neverRun');
    const timeText = formatShortScheduleTime(schedule.lastRunAt, schedule.timezone);
    if (schedule.lastStatus === 'completed') return `${timeText}${t('ws.sched.detailRunSuffix', { label: t('ws.sched.runStatus.completed') })}`;
    if (schedule.lastStatus === 'timeout') return `${timeText}${t('ws.sched.detailRunSuffix', { label: t('ws.sched.runStatus.timeout') })}`;
    if (schedule.lastStatus === 'failed') return `${timeText}${t('ws.sched.detailRunSuffix', { label: t('ws.sched.runStatus.failedShort') })}`;
    if (schedule.lastStatus === 'cancelled') return `${timeText}${t('ws.sched.detailRunSuffix', { label: t('ws.sched.runStatus.aborted') })}`;
    return `${timeText}${t('ws.sched.detailRunSuffix', { label: t('ws.sched.runStatus.runningAlt') })}`;
  })();

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClassName="max-w-lg"
      contentClassName={MOBILE_SHEET_CLASS}
      title={
        <div className="flex items-start gap-2.5 min-w-0">
          {bot ? (
            <BotAvatarIcon avatar={bot.avatar} name={bot.name} size="md" />
          ) : (
            <div className="w-8 h-8 rounded-[var(--radius-md)] bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] flex items-center justify-center shrink-0">
              <CalendarClock className="w-4 h-4" />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-semibold text-[var(--text-primary)] leading-snug break-words">
              {schedule.title}
            </div>
          </div>
        </div>
      }
      description={
        <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <span
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10.5px] font-medium whitespace-nowrap ${statusBadgeClass}`}
          >
            <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${statusDotClass}`} />
            <span>{statusLabel}</span>
          </span>
          {bot && (
            <span className="text-[11px] font-medium text-[var(--text-secondary)]">
              {bot.name}
            </span>
          )}
          <span className="text-[11px] text-[var(--text-muted)]">· {schedule.scheduleSummary}</span>
          {schedule.createdBy === 'bot' && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--bg-surface-2)] text-[var(--text-muted)] text-[10px]">
              <Bot className="w-2.5 h-2.5" />
              <span>{t('ws.sched.botCreated')}</span>
            </span>
          )}
        </span>
      }
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2 pb-safe">
          <div className="flex flex-wrap items-center gap-1.5">
            {isRunning && onCancelRun ? (
              <Button
                variant="danger"
                size="xs"
                disabled={busy}
                onClick={() => void runAction(() => onCancelRun(schedule.id))}
              >
                <Square className="w-2.5 h-2.5 fill-current" />
                <span>{t('ws.sched.stopBtn')}</span>
              </Button>
            ) : onRunNow ? (
              <Button
                variant="secondary"
                size="xs"
                disabled={busy}
                onClick={() => void runAction(() => onRunNow(schedule.id))}
              >
                <Play className="w-3 h-3" />
                <span>{t('ws.sched.action.runNow')}</span>
              </Button>
            ) : null}

            {onToggleEnabled && (
              <Button
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={handleToggle}
              >
                {schedule.enabled ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                <span>{schedule.enabled ? t('ws.sched.action.pause') : t('ws.sched.action.resume')}</span>
              </Button>
            )}

            {onOpenRuns && (
              <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                  onOpenChange(false);
                  onOpenRuns(schedule);
                }}
              >
                <History className="w-3 h-3" />
                <span>{t('ws.sched.runsBtn')}</span>
              </Button>
            )}
          </div>

          <div className="flex items-center gap-1.5 ml-auto">
            {onEdit && (
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  onOpenChange(false);
                  onEdit(schedule);
                }}
              >
                <Pencil className="w-3 h-3" />
                <span>{t('ws.sched.editBtn')}</span>
              </Button>
            )}
            <Button variant="primary" size="xs" onClick={() => onOpenChange(false)}>
              {t('ws.sched.closeBtn')}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {hasFailure && (
          <div className="flex items-start gap-2 rounded-[var(--radius-lg)] border border-rose-500/25 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-700 dark:text-rose-300">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <div className="min-w-0 space-y-0.5">
              <div className="font-medium">
                {t('ws.sched.lastRunFailed', { kind: schedule.lastStatus === 'timeout' ? t('ws.sched.failKindTimeout') : t('ws.sched.failKindFailed') })}
              </div>
              <p className="text-[11px] leading-relaxed whitespace-pre-wrap break-words">
                {schedule.lastError}
              </p>
            </div>
          </div>
        )}

        {/* 主角：完整执行指令 */}
        <section className="space-y-1.5" aria-labelledby="sched-detail-prompt-heading">
          <div className="flex items-center justify-between gap-2">
            <h4
              id="sched-detail-prompt-heading"
              className="text-xs font-semibold text-[var(--text-primary)]"
            >
              {t('ws.sched.promptHeader')}
            </h4>
            <button
              type="button"
              onClick={() => void handleCopyPrompt()}
              title={copyFailedPrompt ? t('common.copyFailedHint') : undefined}
              className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] px-2 py-0.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            >
              {copiedPrompt ? (
                <>
                  <Check className="w-3 h-3 text-emerald-500" />
                  <span className="text-emerald-600 dark:text-emerald-400">{t('ws.sched.copied')}</span>
                </>
              ) : copyFailedPrompt ? (
                <>
                  <AlertCircle className="w-3 h-3 text-rose-500" />
                  <span className="text-rose-600 dark:text-rose-400">{t('common.copyFailed')}</span>
                </>
              ) : (
                <>
                  <Copy className="w-3 h-3" />
                  <span>{t('ws.sched.copyPrompt')}</span>
                </>
              )}
            </button>
          </div>
          <Surface
            variant="sunken"
            className="max-h-[38dvh] overflow-y-auto overscroll-contain rounded-[var(--radius-lg)] px-3.5 py-2.5 select-text"
          >
            <div className="whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-[var(--text-primary)]">
              {schedule.prompt || t('ws.sched.noPrompt')}
            </div>
          </Surface>
        </section>

        {/* 调度与通知关键信息 */}
        <section
          aria-label={t('ws.sched.settingsSectionAria')}
          className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs"
        >
          <div className="space-y-0.5 min-w-0">
            <div className="flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
              <CalendarClock className="w-3 h-3 shrink-0" />
              <span>{t('ws.sched.scheduleLabel')}</span>
            </div>
            <div className="font-medium text-[var(--text-primary)] break-words">
              {schedule.scheduleSummary}
            </div>
            {/* 只有 cron 才有「表达式 + 时区」这对有意义的组合：`every` 是间隔、`at` 是一次性时间戳，
                再挂一行时区是噪音（旧条件 `kind === 'cron' || kind !== 'every'` 恒为真）。 */}
            {schedule.kind === 'cron' && (
              <div className="text-[10.5px] font-mono text-[var(--text-muted)] tabular-nums truncate">
                {`${schedule.cronExpr} · ${schedule.timezone}`}
              </div>
            )}
          </div>

          <div className="space-y-0.5 min-w-0">
            <div className="flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
              <Clock className="w-3 h-3 shrink-0" />
              <span>{t('ws.sched.nextTrigger')}</span>
            </div>
            <div className="font-medium text-[var(--text-primary)] tabular-nums">
              {schedule.enabled && schedule.nextRunAt
                ? `${formatShortScheduleTime(schedule.nextRunAt, schedule.timezone)}（${formatRelativeCountdown(schedule.nextRunAt, nowMs)}）`
                : state === 'finished'
                  ? t('ws.sched.onceDone')
                  : t('ws.sched.autoPaused')}
            </div>
          </div>

          <div className="space-y-0.5 min-w-0">
            <div className="flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
              <Bell className="w-3 h-3 shrink-0" />
              <span>{t('ws.sched.deliveryLabel')}</span>
            </div>
            <div className="font-medium text-[var(--text-primary)]">{deliverOption.label}</div>
            <div className="text-[10.5px] text-[var(--text-muted)] leading-snug">{deliverOption.hint}</div>
          </div>

          <div className="space-y-0.5 min-w-0">
            <div className="flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
              <CheckCircle2 className="w-3 h-3 shrink-0" />
              <span>{t('ws.sched.lastRunLabel')}</span>
            </div>
            <div className="font-medium text-[var(--text-primary)] tabular-nums">{lastStatusText}</div>
            <div className="text-[10.5px] text-[var(--text-muted)] tabular-nums">
              {t('ws.sched.totalRuns', { count: schedule.runCount })}
            </div>
          </div>

          <div className="space-y-0.5 min-w-0 sm:col-span-2" data-schedule-detail-model="">
            <div className="flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
              <Cpu className="w-3 h-3 shrink-0" />
              <span>{t('ws.sched.modelLabel')}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              <span
                className="font-medium text-[var(--text-primary)] break-words"
                title={resolvedModel.modelRefText || undefined}
              >
                {modelDisplay.summary}
              </span>
              {modelDisplay.sourceTag && (
                <span
                  title={modelDisplay.sourceDetail}
                  className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] leading-none whitespace-nowrap ${
                    resolvedModel.hasOverride
                      ? 'border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] font-medium text-[var(--text-secondary)]'
                      : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                  }`}
                >
                  {modelDisplay.sourceDetail}
                </span>
              )}
            </div>
            {resolvedModel.modelRefText && resolvedModel.modelRefText !== resolvedModel.modelDisplay && (
              <div className="text-[10.5px] font-mono text-[var(--text-muted)] break-all">
                {resolvedModel.modelRefText}
              </div>
            )}
          </div>
        </section>

        {schedule.lastResult?.trim() && (
          <section className="space-y-1.5" aria-label={t('ws.sched.lastResultAria')}>
            <div className="text-[11px] font-medium text-[var(--text-secondary)]">{t('ws.sched.lastResultHeader')}</div>
            <div className="max-h-28 overflow-y-auto overscroll-contain rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[11.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap break-words select-text">
              {schedule.lastResult}
            </div>
          </section>
        )}

        {actionError && (
          <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">
            {actionError}
          </p>
        )}
      </div>
    </DialogShell>
  );
};
