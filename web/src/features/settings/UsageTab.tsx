import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, BarChart3, RefreshCw } from 'lucide-react';
import { api } from '../../lib/api';
import {
  backfillUsageDateFilter,
  checkUsageDateRange,
  formatCacheHitRatio,
  formatCompactTokens,
  formatUsageTokens,
  shiftUsageDay,
  todayInTimezone,
  usageErrorText,
} from '../../lib/usage';
import type { UsageCounters, UsageFailure, UsagePayload } from '../../lib/usage';
import { subscribeElapsedMinuteTick } from '../../lib/liveClock';
import { UsageChart, type UsageChartMetric } from './UsageChart';
import { useI18n } from '../../lib/i18n';

/**
 * G-7 用量页签：设置里的独立「用量」页签（由原「数据」页签拆分独立）。
 *
 * 两层结构（同 `ScheduleTab` / `MemoryTab`）：
 * - `UsageTabView` 是纯展示层：三态（加载 / 失败 / 有数据）与筛选条件进、HTML 出，**没有 effect、不发请求**，
 *   单测直接喂状态即可验证显示口径（`test/web-render-usage.test.ts`）。
 * - `UsageTab` 是连服务层，按 `SettingsTabContent` 的 `React.lazy` 独立打成一个异步 chunk，不影响首屏与弹窗本体体积。
 *
 * 显示口径（详见 `lib/usage.ts` 的文件头）：`cacheHitRatio === null` → `—`（不是 `0%`）、失败按 `code` 给人话、
 * 没有数据给句子而不是空表。只展示 token 与调用次数，不展示花费。
 */

/** Bot 筛选项：只用 id 与名字，列表由设置弹窗传进来（它已经加载过 `/api/bots`，这里不另发一次请求）。 */
export interface UsageBotOption {
  id: string;
  name: string;
}

/** 三态互斥。`error` 只带 `code` —— 正文可能是服务端那句，也可能是 SQLite 原文，页面文案一律由 `usageErrorText` 决定。 */
export type UsageView =
  | { status: 'loading' }
  | { status: 'error'; code?: string }
  | { status: 'ready'; payload: UsagePayload };

/** 筛选条件：两个日期都为空 = 用服务端的默认窗口（今天，当天闭区间）。 */
export interface UsageFilters {
  from: string;
  to: string;
  botId: string;
}

export const EMPTY_USAGE_FILTERS: UsageFilters = { from: '', to: '', botId: '' };

type RangePreset = '1d' | '7d' | '14d' | '30d' | 'custom';

/** 表格列（顺序即显示顺序）。合计行同一套列，只是第一列写「合计」。 */
const COLUMNS = ['日期', '总计', '输入', '输出', '缓存读', '缓存写', '调用次数', '缓存命中率'] as const;

const HEAD_CLASS = 'px-2.5 py-2 font-medium whitespace-nowrap';
const NUM_CELL = 'px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap';
const FILTER_INPUT =
  'rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] outline-none transition-colors focus:border-[var(--border-strong)]';

const RANGE_PRESETS: ReadonlyArray<{ id: Exclude<RangePreset, 'custom'>; label: string; days: number }> = [
  { id: '1d', label: '今天', days: 1 },
  { id: '7d', label: '最近 7 天', days: 7 },
  { id: '14d', label: '最近 14 天', days: 14 },
  { id: '30d', label: '最近 30 天', days: 30 },
];

function activeRangePreset(filters: UsageFilters, anchorToday: string): RangePreset {
  if (!filters.from && !filters.to) return '1d';
  if (filters.to === anchorToday) {
    // 手选窗口与快捷窗口同区间时，自动点亮对应预设按钮（#569）。
    const matched = RANGE_PRESETS.find(
      (preset) => filters.from === shiftUsageDay(anchorToday, -(preset.days - 1)),
    );
    if (matched) return matched.id;
  }
  return 'custom';
}

export interface UsageTabViewProps {
  view: UsageView;
  /** Bot 筛选项；只有「全部 Bot」也照常渲染。 */
  bots?: readonly UsageBotOption[];
  filters: UsageFilters;
  refreshing?: boolean;
  /** 可选受控图表指标（供单测直传）。 */
  chartMetric?: UsageChartMetric;
  onChartMetricChange?: (metric: UsageChartMetric) => void;
  /** 改了日期 / Bot 就重新查（由连服务那层接）；不传就是只读展示（单测）。 */
  onQuery?: (next: UsageFilters) => void;
  onReload?: () => void;
  /** 日期对不上时的提示（倒序，或补不出来的窗口）；由连服务那层算，展示层只负责显示。 */
  filterError?: string | null;
  /** 连服务那层每 60 秒喂一次「今天」：跨零点后快捷窗口才不会差一天。不传就按 payload 的时区自己算。 */
  todayAnchor?: string;
}

/** 一行数据。token 列统一展示 `B` / `M` / `K` 简写，并在 `title` 中保留完整千分位数字。 */
function UsageRowCells({ row }: { row: UsageCounters }) {
  const tokenCell = (value: number, extraClass?: string) => (
    <td
      className={extraClass ? `${NUM_CELL} ${extraClass}` : NUM_CELL}
      title={`${formatUsageTokens(value)} tokens`}
    >
      {formatCompactTokens(value)}
    </td>
  );

  return (
    <>
      {tokenCell(row.totalTokens, 'font-medium text-[var(--text-primary)]')}
      {tokenCell(row.input)}
      {tokenCell(row.output)}
      {tokenCell(row.cacheRead)}
      {tokenCell(row.cacheWrite)}
      <td className={NUM_CELL}>{formatUsageTokens(row.calls)}</td>
      <td className={NUM_CELL} data-testid="usage-ratio">
        {formatCacheHitRatio(row.cacheHitRatio)}
      </td>
    </>
  );
}

/** 排名表的一行展示数据：第一列是已解析好的标签（Bot 名或模型字符串），其余列与每日明细共用 `UsageRowCells`。 */
interface UsageRankDisplayRow {
  key: string;
  label: string;
  counters: UsageCounters;
}

/** 窗口内排名表（按 Bot / 按供应商模型共用一个骨架）：服务端已排好序，前端照单渲染、不再重排。 */
const UsageRankTable: React.FC<{
  title: string;
  count: number;
  columns: readonly string[];
  testId: string;
  rowTestId: string;
  rows: readonly UsageRankDisplayRow[];
}> = ({ title, count, columns, testId, rowTestId, rows }) => {
  const { t } = useI18n();
  return (
    <div className="space-y-2">
      <div className="flex items-baseline gap-2">
        <h3 className="text-xs font-semibold text-[var(--text-primary)]">{title}</h3>
        <span className="text-[10.5px] text-[var(--text-muted)] tabular-nums">
          {t('settings.usage.rankCount', { count })}
        </span>
      </div>
      <div
        tabIndex={0}
        role="region"
        aria-label={title}
        className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-[var(--shadow-xs)]"
      >
        <table className="w-full text-[11.5px]" data-testid={testId}>
          <thead className="bg-[var(--bg-surface-2)] text-[var(--text-secondary)] select-none">
            <tr>
              {columns.map((label, index) => (
                <th
                  key={label}
                  scope="col"
                  className={`${HEAD_CLASS} ${index === 0 ? 'text-left' : 'text-right'}`}
                >
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={row.key}
                className="border-t border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] transition-colors"
                data-testid={rowTestId}
              >
                <td className="px-2.5 py-1.5 whitespace-nowrap text-[var(--text-primary)]">{row.label}</td>
                <UsageRowCells row={row.counters} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

/** 3 格汇总指标条（用 `gap-px` 生成精确十字发丝线，避免 2×2 移动端出现半截顶边线）。 */
const UsageSummaryStrip: React.FC<{ total: UsageCounters; activeDays: number }> = ({ total, activeDays }) => {
  const { t } = useI18n();
  return (
  <div
    className="grid grid-cols-2 sm:grid-cols-3 gap-px overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--border-subtle)] shadow-[var(--shadow-xs)]"
    data-testid="usage-summary"
  >
    <div className="bg-[var(--bg-elevated)] px-3.5 py-2.5 min-w-0">
      <div className="text-[10.5px] text-[var(--text-muted)]">{t('settings.usage.totalTokens')}</div>
      <div
        className="mt-0.5 text-base font-semibold tracking-tight text-[var(--text-primary)] tabular-nums truncate"
        title={`${formatUsageTokens(total.totalTokens)} tokens`}
      >
        {formatCompactTokens(total.totalTokens)}
      </div>
      <div className="mt-0.5 text-[10.5px] text-[var(--text-secondary)] tabular-nums truncate">
        {t('settings.usage.inputInline', { val: formatCompactTokens(total.input) })} · {t('settings.usage.outputInline', { val: formatCompactTokens(total.output) })}
      </div>
    </div>

    <div className="bg-[var(--bg-elevated)] px-3.5 py-2.5 min-w-0">
      <div className="text-[10.5px] text-[var(--text-muted)]">{t('settings.usage.cacheHitRatio')}</div>
      <div className="mt-0.5 text-base font-semibold tracking-tight text-[var(--text-primary)] tabular-nums">
        {formatCacheHitRatio(total.cacheHitRatio)}
      </div>
      <div className="mt-0.5 text-[10.5px] text-[var(--text-secondary)] tabular-nums truncate">
        {total.cacheHitRatio !== null ? t('settings.usage.cacheReadPrefix', { val: formatCompactTokens(total.cacheRead) }) : t('settings.usage.noCacheData')}
      </div>
    </div>

    <div className="bg-[var(--bg-elevated)] px-3.5 py-2.5 min-w-0">
      <div className="text-[10.5px] text-[var(--text-muted)]">{t('settings.usage.callsTitle')}</div>
      <div className="mt-0.5 text-base font-semibold tracking-tight text-[var(--text-primary)] tabular-nums">
        {formatUsageTokens(total.calls)}
      </div>
      <div className="mt-0.5 text-[10.5px] text-[var(--text-secondary)] tabular-nums">
        {t('settings.usage.activeDaysLabel')}{activeDays} {t('settings.usage.daysUnit')}
      </div>
    </div>

  </div>
  );
};

/**
 * 纯展示层：三态进、HTML 出（没有 effect、不发请求，SSR 能直接渲染）。连服务的是 {@link UsageTab}。
 */
export const UsageTabView: React.FC<UsageTabViewProps> = ({
  view,
  bots = [],
  filters,
  refreshing = false,
  chartMetric,
  onChartMetricChange,
  onQuery,
  onReload,
  filterError,
  todayAnchor,
}) => {
  const { t } = useI18n();
  const columns = [
    t('settings.usage.colDate'), t('settings.usage.colTotal'), t('settings.usage.colInput'), t('settings.usage.colOutput'),
    t('settings.usage.colCacheRead'), t('settings.usage.colCacheWrite'), t('settings.usage.colCalls'), t('settings.usage.colCacheHit'),
  ];
  const presetLabels: Record<Exclude<RangePreset, 'custom'>, string> = {
    '1d': t('settings.usage.presetToday'),
    '7d': t('settings.usage.preset7d'),
    '14d': t('settings.usage.preset14d'),
    '30d': t('settings.usage.preset30d'),
  };
  const payload = view.status === 'ready' ? view.payload : null;
  const rows = payload?.rows ?? [];
  const botNameById = new Map(bots.map((bot) => [bot.id, bot.name]));
  // 老响应可能没有 bots / models：缺了当空数组。Bot 已不在列表里时没有名字，第一列就显示 id 本身。
  const botRankRows: UsageRankDisplayRow[] = (payload?.bots ?? []).map((row) => ({
    key: row.botId,
    label: botNameById.get(row.botId) ?? row.botId,
    counters: row,
  }));
  const modelRankRows: UsageRankDisplayRow[] = (payload?.models ?? []).map((row) => ({
    key: row.model,
    label: row.model,
    counters: row,
  }));
  const change = (patch: Partial<UsageFilters>) => onQuery?.({ ...filters, ...patch });

  // 计算快捷窗口时对齐服务端时区，防止跨零点本地与服务端差一天。
  const computedToday = useMemo(() => todayInTimezone(payload?.timezone), [payload?.timezone]);
  const anchorToday = todayAnchor ?? computedToday;
  const currentPreset = activeRangePreset(filters, anchorToday);

  const selectPreset = (preset: (typeof RANGE_PRESETS)[number]) => {
    if (preset.id === '1d') {
      change({ from: '', to: '' });
      return;
    }
    change({ from: shiftUsageDay(anchorToday, -(preset.days - 1)), to: anchorToday });
  };

  // 默认窗口（今天）与手选的当天是同一个区间，没有可重置的东西（#569 回填后 from/to 总是有值）。
  const hasCustomFilter = Boolean(filters.botId) || currentPreset !== '1d';

  return (
    <div className="space-y-4" data-testid="usage-section">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-xs font-semibold text-[var(--text-primary)] sm:hidden">{t('settings.usage.title')}</h3>
          <p className="mt-0.5 sm:mt-0 text-[11px] text-[var(--text-muted)] leading-relaxed">
            {t('settings.usage.subtitleBase')}
            {payload ? t('settings.usage.rangeTzSuffix', { from: payload.from, to: payload.to, tz: payload.timezone }) : ''}.
          </p>
        </div>
        <button
          type="button"
          onClick={() => onReload?.()}
          disabled={refreshing}
          className="shrink-0 flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60 cursor-pointer transition-colors"
        >
          <RefreshCw className={`w-3 h-3 ${refreshing ? 'animate-spin' : ''}`} />
          {t('common.refresh')}
        </button>
      </div>

      {/* 筛选栏：快捷天数 + 自定义起止日期 + Bot 筛选 */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
        <div className="inline-flex items-center rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-0.5">
          {RANGE_PRESETS.map((preset) => {
            const active = currentPreset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                aria-pressed={active}
                onClick={() => selectPreset(preset)}
                className={`rounded-[calc(var(--radius-md)-2px)] px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors cursor-pointer ${
                  active
                    ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-transparent'
                }`}
              >
                {presetLabels[preset.id]}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1">
            {t('settings.usage.fromLabel')}
            <input
              type="date"
              value={filters.from}
              onChange={(event) => change({ from: event.target.value })}
              className={FILTER_INPUT}
              aria-label={t('settings.usage.startDateAria')}
            />
          </label>
          <label className="flex items-center gap-1">
            {t('settings.usage.toLabel')}
            <input
              type="date"
              value={filters.to}
              onChange={(event) => change({ to: event.target.value })}
              className={FILTER_INPUT}
              aria-label={t('settings.usage.endDateAria')}
            />
          </label>
          <label className="flex items-center gap-1">
            Bot
            <select
              value={filters.botId}
              onChange={(event) => change({ botId: event.target.value })}
              className={FILTER_INPUT}
              aria-label={t('settings.usage.botFilterAria')}
            >
              <option value="">{t('settings.usage.allBots')}</option>
              {bots.map((bot) => (
                <option key={bot.id} value={bot.id}>
                  {bot.name}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {/* 日期对不上就当场说清楚，不白发一次注定 400 的请求 */}
      {filterError && (
        <div
          role="alert"
          data-testid="usage-filter-error"
          className="flex items-start gap-1.5 rounded-[var(--radius-md)] border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300"
        >
          <AlertCircle className="mt-0.5 w-3.5 h-3.5 flex-shrink-0" />
          <span className="min-w-0">{filterError}</span>
        </div>
      )}

      {view.status === 'loading' && (
        <div className="space-y-3" data-testid="usage-loading">
          <p className="text-[11px] text-[var(--text-muted)]">{t('settings.usage.loading')}</p>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2" aria-hidden="true">
            {[0, 1, 2].map((idx) => (
              <div key={idx} className="h-16 animate-pulse rounded-[var(--radius-lg)] bg-[var(--bg-surface-2)]" />
            ))}
          </div>
          <div className="h-44 animate-pulse rounded-[var(--radius-lg)] bg-[var(--bg-surface-2)]" aria-hidden="true" />
        </div>
      )}

      {/* 400 / 500 都只给一句人话：文案按 `code` 查表，正文（可能是 SQLite 原文）只进服务端日志。 */}
      {view.status === 'error' && (
        <div
          role="alert"
          data-testid="usage-error"
          className="flex items-start gap-1.5 rounded-[var(--radius-lg)] border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-700 dark:text-rose-300"
        >
          <AlertCircle className="mt-0.5 w-3.5 h-3.5 flex-shrink-0" />
          <div className="min-w-0">
            <span>{usageErrorText(view.code)}</span>
            <button
              type="button"
              onClick={() => onReload?.()}
              className="ml-2 underline decoration-dotted text-rose-700 dark:text-rose-300 hover:opacity-80 cursor-pointer"
            >
              {t('common.retry')}
            </button>
          </div>
        </div>
      )}

      {/* 空态：一句人话，不画空图或空表。 */}
      {view.status === 'ready' && rows.length === 0 && (
        <div
          className="flex flex-col items-center rounded-[var(--radius-lg)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-7 text-center"
          data-testid="usage-empty"
        >
          <BarChart3 className="mb-1.5 h-5 w-5 text-[var(--text-muted)] opacity-60" aria-hidden="true" />
          <p className="text-[11.5px] text-[var(--text-secondary)] leading-relaxed">
            {t('settings.usage.emptyText')}
          </p>
          {hasCustomFilter && (
            <button
              type="button"
              onClick={() => onQuery?.(EMPTY_USAGE_FILTERS)}
              className="mt-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
            >
              {t('settings.usage.resetFilters')}
            </button>
          )}
        </div>
      )}

      {view.status === 'ready' && rows.length > 0 && payload && (
        <div className={`space-y-4 transition-opacity ${refreshing ? 'opacity-70' : ''}`}>
          <UsageSummaryStrip total={payload.total} activeDays={rows.length} />

          <UsageChart payload={payload} metric={chartMetric} onMetricChange={onChartMetricChange} />

          {botRankRows.length > 0 && (
            <UsageRankTable
              title={t('settings.usage.byBot')}
              count={botRankRows.length}
              columns={[t('settings.usage.colBot'), ...columns.slice(1)]}
              testId="usage-by-bot"
              rowTestId="usage-by-bot-row"
              rows={botRankRows}
            />
          )}

          {modelRankRows.length > 0 && (
            <UsageRankTable
              title={t('settings.usage.byModel')}
              count={modelRankRows.length}
              columns={[t('settings.usage.colModel'), ...columns.slice(1)]}
              testId="usage-by-model"
              rowTestId="usage-by-model-row"
              rows={modelRankRows}
            />
          )}

          <div className="space-y-2">
            <div className="flex items-baseline gap-2">
              <h3 className="text-xs font-semibold text-[var(--text-primary)]">{t('settings.usage.dailyDetails')}</h3>
              <span className="text-[10.5px] text-[var(--text-muted)] tabular-nums">{t('settings.usage.daysCount', { count: rows.length })}</span>
            </div>

            <div
              tabIndex={0}
              role="region"
              aria-label={t('settings.usage.tableAria')}
              className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-[var(--shadow-xs)]"
            >
              <table className="w-full text-[11.5px]" data-testid="usage-table">
                <thead className="bg-[var(--bg-surface-2)] text-[var(--text-secondary)] select-none">
                  <tr>
                    {columns.map((label, index) => (
                      <th
                        key={label}
                        scope="col"
                        className={`${HEAD_CLASS} ${index === 0 ? 'text-left' : 'text-right'}`}
                      >
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr
                      key={row.day}
                      className="border-t border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] transition-colors"
                      data-testid="usage-row"
                    >
                      <td className="px-2.5 py-1.5 whitespace-nowrap">
                        <span className="tabular-nums text-[var(--text-primary)]">{row.day}</span>
                      </td>
                      <UsageRowCells row={row} />
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr
                    className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] font-medium text-[var(--text-primary)]"
                    data-testid="usage-total"
                  >
                    <td className="px-2.5 py-2 whitespace-nowrap">{t('settings.usage.sumRow')}</td>
                    <UsageRowCells row={payload.total} />
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export interface UsageTabProps {
  /** 设置弹窗已经加载好的 Bot 列表（`BotConfig` 有 id / name，结构兼容）。 */
  bots?: readonly UsageBotOption[];
}

/**
 * 连服务的那一层（`usage` 页签）：拿筛选条件与三态，展示交给 {@link UsageTabView}。
 *
 * 第一次挂载不带任何 query —— 服务端默认窗口是「今天」（当天闭区间），前端不自己算一遍日期，
 * 免得和服务端时区切天不一致。响应里的 `from` / `to` 是**实际生效**的窗口，拿到后回填进输入框（`backfillUsageDateFilter`），
 * 否则「输入框空着、图上是当天」会让人以为查的是全部历史（#569）。
 *
 * 三个容易写错的地方都在这一层，不在展示层：
 * - 只填「到」时补出默认窗口的「从」、倒序不发请求（`checkUsageDateRange`）；
 * - 「今天」每 60 秒刷一次并传给展示层，跨零点后快捷窗口不会差一天；
 * - 请求序号（`reqSeqRef`）让迟到的旧响应不覆盖新响应。
 */
export const UsageTab: React.FC<UsageTabProps> = ({ bots = [] }) => {
  const [filters, setFilters] = useState<UsageFilters>(EMPTY_USAGE_FILTERS);
  const [view, setView] = useState<UsageView>({ status: 'loading' });
  const [refreshing, setRefreshing] = useState(false);
  const [filterError, setFilterError] = useState<string | null>(null);
  /** 60 秒一刷的「现在」：快捷窗口按服务端时区的今天算，跨零点不刷新就会差一天。 */
  const [now, setNow] = useState(() => Date.now());
  const hasPayloadRef = useRef(false);
  const reqSeqRef = useRef(0);

  const load = useCallback(async (query: UsageFilters) => {
    const seq = ++reqSeqRef.current;
    if (hasPayloadRef.current) {
      setRefreshing(true);
    } else {
      setView({ status: 'loading' });
    }
    const params = new URLSearchParams();
    const from = query.from.trim();
    const to = query.to.trim();
    const botId = query.botId.trim();
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    if (botId) params.set('botId', botId);
    const suffix = params.toString();
    try {
      const payload = await api<UsagePayload>(`/api/usage${suffix ? `?${suffix}` : ''}`);
      if (seq !== reqSeqRef.current) return;
      hasPayloadRef.current = true;
      setView({ status: 'ready', payload });
      // 空输入框其实查的是服务端默认窗口：把实际生效的 from/to 写回来，免得「输入框空着、图上是当天」。
      setFilters((prev) => backfillUsageDateFilter(prev, payload));
    } catch (error) {
      if (seq !== reqSeqRef.current) return;
      hasPayloadRef.current = false;
      // 只留 `code`：正文可能是 SQLite 原文（500），页面文案一律由 `usageErrorText` 按码给。
      const code = (error as UsageFailure | undefined)?.code;
      setView({ status: 'error', ...(code === undefined ? {} : { code }) });
    } finally {
      if (seq === reqSeqRef.current) {
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void load(EMPTY_USAGE_FILTERS);
  }, [load]);

  // 走共享的 liveClock 分钟刻度，不在 features/ 里自建定时器（web-render-sidebar-status 门禁）。
  useEffect(() => {
    const startedAt = Date.now();
    setNow(startedAt);
    return subscribeElapsedMinuteTick(startedAt, () => setNow(Date.now()));
  }, []);

  const timezone = view.status === 'ready' ? view.payload.timezone : undefined;
  const todayAnchor = useMemo(() => todayInTimezone(timezone, now), [timezone, now]);

  return (
    <UsageTabView
      view={view}
      bots={bots}
      filters={filters}
      refreshing={refreshing}
      filterError={filterError}
      todayAnchor={todayAnchor}
      onQuery={(next) => {
        // 只填「到」时补出默认窗口的「从」；倒序就不发请求，当场说清那句人话（#569）。
        const checked = checkUsageDateRange(next.from, next.to);
        const normalized: UsageFilters = { ...next, from: checked.from, to: checked.to };
        setFilters(normalized);
        setFilterError(checked.error ?? null);
        if (checked.error) return;
        void load(normalized);
      }}
      onReload={() => void load(filters)}
    />
  );
};
