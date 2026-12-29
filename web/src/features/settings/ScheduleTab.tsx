import React, { useEffect, useMemo, useSyncExternalStore } from 'react';
import { AlertCircle, CalendarClock, ChevronDown, History, Pause, Play, RefreshCw } from 'lucide-react';
import { formatScheduleTime, reportStatusLabel, skipReasonLabel } from '../../lib/scheduleRun';
import {
  createScheduleTabStore,
  scheduleDeliverLabel,
  scheduleLastLabel,
  scheduleNextLabel,
  scheduleStateLabel,
  scheduleToggleLabel,
} from '../../lib/scheduleTab';
import type { ScheduleAction, ScheduleRunsEntry, ScheduleTabState } from '../../lib/scheduleTab';
import type { BotAvatar, ScheduledTask } from '../../types';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { formatThinkingLabel } from '../../lib/modelThinking';
import { useI18n } from '../../lib/i18n';

/**
 * W-j 全局定时任务页（R-09 / D199）：设置里的一个**页签**，把那四条现成路由画成一张跨 Bot 的总表。
 *
 * 两层结构（同 `UsageTab`，不是为了分层而分层）：
 * - `ScheduleTableView` 是纯展示：状态进、HTML 出，**没有 effect、不发请求** —— 单测用
 *   `renderToStaticMarkup` 直接喂状态就能钉住显示口径（`test/web-render-schedule-tab.test.ts`）。
 * - `ScheduleTab` 只是把 `lib/scheduleRun` 的 store 接到 React 上：什么时候发请求全在 store 里，
 *   所以「展开前没有 `/runs`、展开后恰好一次」是**可测的行为**而不是注释里的承诺。
 *
 * 整个文件在 `SettingsModal` 里是 `lazy(() => import('./ScheduleTab'))` 的独立 chunk：
 * 设置弹窗本体已是 38.3 KiB（预算 42.0），块级新页面不能再往里塞。
 *
 * 送达方式只显示一行字，**没有控件**：`PATCH` 的 patch 类型里没有 `deliver`（见 `lib/scheduleRun`）。
 */

/** 某一行计划所属 Bot 的名字：`/api/schedules` 只给 `botId`，名字由设置弹窗的 `/api/bots` 带下来。 */
export interface ScheduleBotOption {
  id: string;
  name: string;
  avatar?: BotAvatar;
}

export interface ScheduleTableViewProps {
  state: ScheduleTabState;
  bots?: readonly ScheduleBotOption[];
  /** 三个回调都由连服务那层接；不传就是纯展示（单测）。 */
  onReload?: () => void;
  onToggleRuns?: (id: string) => void;
  onAction?: (id: string, action: ScheduleAction) => void;
}

const STATE_BADGE_RUNNING = 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/25';
const STATE_BADGE_ENABLED = 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/25';

const META_ROW = 'flex items-center justify-between gap-2 tabular-nums';
const ACTION_BUTTON =
  'inline-flex items-center gap-1 rounded-[var(--radius-md)] px-2 py-1 text-[10.5px] font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap shrink-0';

/** 一行「标签 + 值」（下次触发 / 上次执行 / 累计次数）。 */
const Meta: React.FC<{ label: string; value: string; testId?: string }> = ({ label, value, testId }) => (
  <div className={META_ROW} data-testid={testId}>
    <span className="flex-shrink-0 text-[var(--text-muted)]">{label}</span>
    <span className="truncate text-[var(--text-primary)] font-medium">{value}</span>
  </div>
);

/** 展开后的运行记录：三种状态各一句人话，都不占版式。 */
const RunsList: React.FC<{ entry?: ScheduleRunsEntry; timezone: string }> = ({ entry, timezone }) => {
  const { t } = useI18n();
  if (!entry || entry.status === 'loading') {
    return (
      <p className="text-[10.5px] text-[var(--text-muted)]" data-testid="schedule-runs-loading">
        {t('settings.schedule.runsLoading')}
      </p>
    );
  }
  if (entry.status === 'error') {
    return (
      <p role="alert" className="text-[10.5px] text-rose-600 dark:text-rose-400" data-testid="schedule-runs-error">
        {entry.error}
      </p>
    );
  }
  if (entry.runs.length === 0) {
    return (
      <p className="text-[10.5px] text-[var(--text-muted)]" data-testid="schedule-runs-empty">
        {t('settings.schedule.runsEmpty')}
      </p>
    );
  }
  return (
    <ul className="space-y-0.5" data-testid="schedule-runs">
      {entry.runs.map((run) => {
        const failed = run.status === 'failed' || run.status === 'timeout';
        return (
          <li key={run.id} className="flex items-center justify-between gap-2 text-[10.5px] tabular-nums">
            <span className="truncate text-[var(--text-secondary)]">
              {formatScheduleTime(run.scheduledAt ?? run.startedAt, timezone) || t('settings.schedule.timeUnknown')}
              <span className="ml-1 text-[9.5px] text-[var(--text-muted)]">{run.trigger === 'manual' ? t('settings.schedule.triggerManual') : t('settings.schedule.triggerCron')}</span>
            </span>
            <span className={failed ? 'text-rose-600 dark:text-rose-400' : 'text-[var(--text-muted)]'}>
              {reportStatusLabel(run.status)}
              {run.status === 'skipped' ? `（${skipReasonLabel(run.skipReason)}）` : ''}
            </span>
          </li>
        );
      })}
    </ul>
  );
};

/**
 * 纯展示层：状态进、HTML 出（没有 effect、不发请求，SSR 能直接渲染）。连服务的是 {@link ScheduleTab}。
 */
export const ScheduleTableView: React.FC<ScheduleTableViewProps> = ({
  state,
  bots = [],
  onReload,
  onToggleRuns,
  onAction,
}) => {
  const { t } = useI18n();
  return (
    <div className="space-y-3" data-testid="schedule-section">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-xs font-semibold text-[var(--text-primary)]">{t('settings.schedule.title')}</h3>
          <p className="mt-1 text-[11px] text-[var(--text-muted)] leading-relaxed">
            {t('settings.schedule.subtitle')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => onReload?.()}
          className="flex shrink-0 items-center gap-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-colors"
        >
          <RefreshCw className="h-3 w-3" />
          {t('common.refresh')}
        </button>
      </div>

      {state.status === 'loading' ? (
        <p className="text-[11px] text-[var(--text-muted)]" data-testid="schedule-loading">
          {t('settings.schedule.loading')}
        </p>
      ) : state.status === 'error' ? (
        <div className="flex items-start gap-1.5" data-testid="schedule-error">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-rose-500" />
          <div className="min-w-0">
            <p role="alert" className="text-[11px] leading-relaxed text-rose-600 dark:text-rose-400">
              {state.listError}
            </p>
            <button
              type="button"
              onClick={() => onReload?.()}
              className="mt-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              {t('settings.reload')}
            </button>
          </div>
        </div>
      ) : state.plans.length === 0 ? (
        <div
          className="flex flex-col items-center rounded-[var(--radius-lg)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-5 text-center"
          data-testid="schedule-empty"
        >
          <CalendarClock className="mb-1 h-5 w-5 text-[var(--text-muted)] opacity-60" />
          <p className="text-xs font-medium text-[var(--text-secondary)]">{t('settings.schedule.emptyTitle')}</p>
          <p className="mt-0.5 text-[10.5px] leading-relaxed text-[var(--text-muted)]">
            {t('settings.schedule.emptyHint')}
          </p>
        </div>
      ) : (
        <div className="space-y-2.5" data-testid="schedule-list">
          {state.plans.map((plan) => {
            const ownerBot = bots.find((bot) => bot.id === plan.botId);
            return (
              <ScheduleRow
                key={plan.id}
                plan={plan}
                botName={ownerBot?.name ?? plan.botId}
                botAvatar={ownerBot?.avatar}
                expanded={state.expandedId === plan.id}
                runs={state.runs[plan.id]}
                busy={state.busyId === plan.id}
                actionError={state.actionError?.id === plan.id ? state.actionError.text : ''}
                onToggleRuns={onToggleRuns}
                onAction={onAction}
              />
            );
          })}
        </div>
      )}
    </div>
  );
};

/** 一张计划卡：标题 / Bot / 计划 / 状态 / 三个数字 / 三条动作 / 展开的运行记录。 */
const ScheduleRow: React.FC<{
  plan: ScheduledTask;
  botName: string;
  botAvatar?: BotAvatar;
  expanded: boolean;
  runs?: ScheduleRunsEntry;
  busy: boolean;
  actionError: string;
  onToggleRuns?: (id: string) => void;
  onAction?: (id: string, action: ScheduleAction) => void;
}> = ({ plan, botName, botAvatar, expanded, runs, busy, actionError, onToggleRuns, onAction }) => {
  const { t } = useI18n();
  const status = scheduleStateLabel(plan);
  return (
    <div
      className={`space-y-1.5 rounded-[var(--radius-lg)] border p-2.5 shadow-[var(--shadow-xs)] ${
        plan.enabled
          ? 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]'
          : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] opacity-70'
      }`}
      data-testid="schedule-row"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="truncate text-xs font-medium text-[var(--text-primary)]">{plan.title}</span>
            <span className="inline-flex items-center gap-1 shrink-0 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] pl-1 pr-2 py-0.5 text-[10px] font-medium text-[var(--text-primary)]">
              <BotAvatarIcon avatar={botAvatar} name={botName} size="xs" />
              <span>{botName}</span>
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
            <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-medium text-[var(--text-secondary)]">
              {plan.scheduleSummary}
            </span>
            {plan.kind === 'cron' && (
              <span className="font-mono text-[10px] text-[var(--text-muted)]">{plan.cronExpr}</span>
            )}
            <span className="text-[10px] text-[var(--text-muted)]">{scheduleDeliverLabel(plan.deliver)}</span>
            {(plan.model || plan.thinkingLevel) && (
              <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                {plan.model ? plan.modelName || `${plan.model.provider}/${plan.model.modelId}` : t('ws.sched.modelFollowBot')}
                {plan.thinkingLevel ? ` · ${formatThinkingLabel(plan.thinkingLevel)}` : ''}
              </span>
            )}
          </div>
        </div>
        <span
          className={`shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-medium ${
            plan.runningRunId ? STATE_BADGE_RUNNING : plan.enabled ? STATE_BADGE_ENABLED : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
          }`}
        >
          {status}
        </span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-x-3 gap-y-0.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[10.5px]">
        <Meta label={t('settings.schedule.nextMeta')} value={scheduleNextLabel(plan)} testId="schedule-next" />
        <Meta label={t('settings.schedule.lastMeta')} value={scheduleLastLabel(plan)} testId="schedule-last" />
        <Meta label={t('settings.schedule.countMeta')} value={t('settings.schedule.countValue', { count: plan.runCount })} testId="schedule-count" />
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-1.5">
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={busy}
            onClick={() => onAction?.(plan.id, plan.enabled ? 'pause' : 'resume')}
            className={`${ACTION_BUTTON} text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]`}
            data-testid="schedule-toggle"
          >
            {plan.enabled ? <Pause className="h-2.5 w-2.5" /> : <Play className="h-2.5 w-2.5" />}
            <span>{scheduleToggleLabel(plan.enabled)}</span>
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => onAction?.(plan.id, 'run')}
            className={`${ACTION_BUTTON} bg-[var(--bg-surface-2)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]`}
            data-testid="schedule-run"
          >
            <RefreshCw className="h-2.5 w-2.5" />
            <span>{t('settings.schedule.runNow')}</span>
          </button>
        </div>
        <button
          type="button"
          onClick={() => onToggleRuns?.(plan.id)}
          aria-expanded={expanded}
          className="inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-md)] px-2 py-1 text-[10.5px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-colors"
          data-testid="schedule-runs-toggle"
        >
          <History className="h-3 w-3" />
          <span>{t('settings.schedule.runsToggle')}</span>
          <ChevronDown className={`h-3 w-3 transition-transform ${expanded ? 'rotate-180' : ''}`} />
        </button>
      </div>

      {actionError && (
        <p role="alert" className="text-[10.5px] leading-relaxed text-rose-600 dark:text-rose-400" data-testid="schedule-action-error">
          {actionError}
        </p>
      )}

      {expanded && (
        <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2">
          <RunsList entry={runs} timezone={plan.timezone} />
        </div>
      )}
    </div>
  );
};

/**
 * 连服务的那一层：`useSyncExternalStore` 把 store 的快照接到 React 上，**没有别的状态**。
 * 挂载时只 `start()`（一次 `GET /api/schedules`）；`/runs` 只有点了「运行记录」才会发。
 */
export const ScheduleTab: React.FC<{ bots?: readonly ScheduleBotOption[] }> = ({ bots = [] }) => {
  const store = useMemo(() => createScheduleTabStore(), []);
  const state = useSyncExternalStore(store.subscribe, store.get, store.get);
  useEffect(() => {
    void store.start();
  }, [store]);

  return (
    <ScheduleTableView
      state={state}
      bots={bots}
      onReload={() => void store.start()}
      onToggleRuns={(id) => void store.toggleRuns(id)}
      onAction={(id, action) => void store.act(id, action)}
    />
  );
};
