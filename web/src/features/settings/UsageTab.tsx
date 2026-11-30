import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, BarChart3, RefreshCw } from 'lucide-react';
import { api } from '../../lib/api';
import {
  USAGE_ESTIMATED_HINT,
  backfillUsageDateFilter,
  checkUsageDateRange,
  formatCacheHitRatio,
  formatCompactTokens,
  formatUsageCost,
  formatUsageTokens,
  shiftUsageDay,
  todayInTimezone,
  usageErrorText,
} from '../../lib/usage';
import type { UsageCounters, UsageFailure, UsagePayload } from '../../lib/usage';
import { Hint } from '../../components/Tooltip';
import { subscribeElapsedMinuteTick } from '../../lib/liveClock';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { UsageChart, type UsageChartMetric } from './UsageChart';

/**
 * G-7 用量页签：设置里的独立「用量」页签（由原「数据」页签拆分独立）。
 *
 * 两层结构（同 `ScheduleTab` / `MemoryTab`）：
 * - `UsageTabView` 是纯展示层：三态（加载 / 失败 / 有数据）与筛选条件进、HTML 出，**没有 effect、不发请求**，
 *   单测直接喂状态即可验证显示口径（`test/web-render-usage.test.ts`）。
 * - `UsageTab` 是连服务层，按 `SettingsTabContent` 的 `React.lazy` 独立打成一个异步 chunk，不影响首屏与弹窗本体体积。
 *
 * 显示口径（详见 `lib/usage.ts` 的文件头）：`cacheHitRatio === null` → `—`（不是 `0%`）、`estimated === 1` →
 * 「估算」标记、失败按 `code` 给人话、没有数据给句子而不是空表。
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

/** 筛选条件：两个日期都为空 = 用服务端的默认窗口（最近 7 天、闭区间、含今天）。 */
export interface UsageFilters {
  from: string;
  to: string;
  botId: string;
}

export const EMPTY_USAGE_FILTERS: UsageFilters = { from: '', to: '', botId: '' };

/** 表格 token 列显示模式：默认用 `B` / `M` / `K` 简写，也可一键切回完整千分位整数。 */
export type UsageNumberMode = 'compact' | 'exact';

type RangePreset = '7d' | '14d' | '30d' | 'custom';

/** 表格列（顺序即显示顺序）。合计行同一套列，只是第一列写「合计」。 */
const COLUMNS = ['日期', '输入', '输出', '缓存读', '缓存写', '调用次数', '花费', '缓存命中率'] as const;

const HEAD_CLASS = 'px-2.5 py-2 font-medium whitespace-nowrap';
const NUM_CELL = 'px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap';
const FILTER_INPUT =
  'rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] outline-none transition-colors focus:border-[var(--border-strong)]';

const NUMBER_MODE_OPTIONS: ReadonlyArray<{ value: UsageNumberMode; label: string }> = [
  { value: 'compact', label: '简写 (B/M)' },
  { value: 'exact', label: '完整数值' },
];

const RANGE_PRESETS: ReadonlyArray<{ id: '7d' | '14d' | '30d'; label: string; days: number }> = [
  { id: '7d', label: '最近 7 天', days: 7 },
  { id: '14d', label: '最近 14 天', days: 14 },
  { id: '30d', label: '最近 30 天', days: 30 },
];

function activeRangePreset(filters: UsageFilters, anchorToday: string): RangePreset {
  if (!filters.from && !filters.to) return '7d';
  if (filters.to === anchorToday) {
    // 手选 7 天（今天 - 6 ~ 今天）与服务端默认窗口是同一个区间，也要认成「最近 7 天」（#569）。
    if (filters.from === shiftUsageDay(anchorToday, -6)) return '7d';
    if (filters.from === shiftUsageDay(anchorToday, -13)) return '14d';
    if (filters.from === shiftUsageDay(anchorToday, -29)) return '30d';
  }
  return 'custom';
}

export interface UsageTabViewProps {
  view: UsageView;
  /** Bot 筛选项；只有「全部 Bot」也照常渲染。 */
  bots?: readonly UsageBotOption[];
  filters: UsageFilters;
  refreshing?: boolean;
  /** 可选受控数值格式（不传时默认 `'compact'`，并支持视图内切换）。 */
  numberMode?: UsageNumberMode;
  onNumberModeChange?: (mode: UsageNumberMode) => void;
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

/** 一行数据。token 列按 `numberMode` 渲染，并在简写态通过 `title` 保留完整千分位数字。 */
function UsageRowCells({ row, numberMode }: { row: UsageCounters; numberMode: UsageNumberMode }) {
  const formatToken = (value: number) =>
    numberMode === 'compact' ? formatCompactTokens(value) : formatUsageTokens(value);
  const exactTitle = (value: number) =>
    numberMode === 'compact' ? `${formatUsageTokens(value)} tokens` : undefined;

  return (
    <>
      <td className={NUM_CELL} title={exactTitle(row.input)}>
        {formatToken(row.input)}
      </td>
      <td className={NUM_CELL} title={exactTitle(row.output)}>
        {formatToken(row.output)}
      </td>
      <td className={NUM_CELL} title={exactTitle(row.cacheRead)}>
        {formatToken(row.cacheRead)}
      </td>
      <td className={NUM_CELL} title={exactTitle(row.cacheWrite)}>
        {formatToken(row.cacheWrite)}
      </td>
      <td className={NUM_CELL}>{formatUsageTokens(row.calls)}</td>
      <td className={NUM_CELL}>{formatUsageCost(row.cost)}</td>
      <td className={NUM_CELL} data-testid="usage-ratio">
        {formatCacheHitRatio(row.cacheHitRatio)}
      </td>
    </>
  );
}

/** 4 格汇总指标条（用 `gap-px` 生成精确十字发丝线，避免 2×2 移动端出现半截顶边线）。 */
const UsageSummaryStrip: React.FC<{ total: UsageCounters; activeDays: number }> = ({ total, activeDays }) => (
  <div
    className="grid grid-cols-2 sm:grid-cols-4 gap-px overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--border-subtle)] shadow-[var(--shadow-xs)]"
    data-testid="usage-summary"
  >
    <div className="bg-[var(--bg-elevated)] px-3.5 py-2.5 min-w-0">
      <div className="text-[10.5px] text-[var(--text-muted)]">总 Token</div>
      <div
        className="mt-0.5 text-base font-semibold tracking-tight text-[var(--text-primary)] tabular-nums truncate"
        title={`${formatUsageTokens(total.totalTokens)} tokens`}
      >
        {formatCompactTokens(total.totalTokens)}
      </div>
      <div className="mt-0.5 text-[10.5px] text-[var(--text-secondary)] tabular-nums truncate">
        输入 {formatCompactTokens(total.input)} · 输出 {formatCompactTokens(total.output)}
      </div>
    </div>

    <div className="bg-[var(--bg-elevated)] px-3.5 py-2.5 min-w-0">
      <div className="text-[10.5px] text-[var(--text-muted)]">缓存命中率</div>
      <div className="mt-0.5 text-base font-semibold tracking-tight text-[var(--text-primary)] tabular-nums">
        {formatCacheHitRatio(total.cacheHitRatio)}
      </div>
      <div className="mt-0.5 text-[10.5px] text-[var(--text-secondary)] tabular-nums truncate">
        {total.cacheHitRatio !== null ? `缓存读 ${formatCompactTokens(total.cacheRead)}` : '无提示词缓存数据'}
      </div>
    </div>

    <div className="bg-[var(--bg-elevated)] px-3.5 py-2.5 min-w-0">
      <div className="text-[10.5px] text-[var(--text-muted)]">调用次数</div>
      <div className="mt-0.5 text-base font-semibold tracking-tight text-[var(--text-primary)] tabular-nums">
        {formatUsageTokens(total.calls)}
      </div>
      <div className="mt-0.5 text-[10.5px] text-[var(--text-secondary)] tabular-nums">
        活跃 {activeDays} 天
      </div>
    </div>

    <div className="bg-[var(--bg-elevated)] px-3.5 py-2.5 min-w-0">
      <div className="text-[10.5px] text-[var(--text-muted)]">累计花费</div>
      <div className="mt-0.5 text-base font-semibold tracking-tight text-[var(--text-primary)] tabular-nums">
        {formatUsageCost(total.cost)}
      </div>
      <div className="mt-0.5 text-[10.5px] text-[var(--text-secondary)] truncate">
        {total.estimated === 1 ? '含目录价估算' : '供应商实报'}
      </div>
    </div>
  </div>
);

/**
 * 纯展示层：三态进、HTML 出（没有 effect、不发请求，SSR 能直接渲染）。连服务的是 {@link UsageTab}。
 */
export const UsageTabView: React.FC<UsageTabViewProps> = ({
  view,
  bots = [],
  filters,
  refreshing = false,
  numberMode: controlledNumberMode,
  onNumberModeChange,
  chartMetric,
  onChartMetricChange,
  onQuery,
  onReload,
  filterError,
  todayAnchor,
}) => {
  const [uncontrolledNumberMode, setUncontrolledNumberMode] = useState<UsageNumberMode>('compact');
  const numberMode = controlledNumberMode ?? uncontrolledNumberMode;
  const setNumberMode = (next: UsageNumberMode) => {
    if (controlledNumberMode === undefined) setUncontrolledNumberMode(next);
    onNumberModeChange?.(next);
  };

  const payload = view.status === 'ready' ? view.payload : null;
  const rows = payload?.rows ?? [];
  const change = (patch: Partial<UsageFilters>) => onQuery?.({ ...filters, ...patch });

  // 计算快捷窗口时对齐服务端时区，防止跨零点本地与服务端差一天。
  const computedToday = useMemo(() => todayInTimezone(payload?.timezone), [payload?.timezone]);
  const anchorToday = todayAnchor ?? computedToday;
  const currentPreset = activeRangePreset(filters, anchorToday);

  const selectPreset = (presetId: '7d' | '14d' | '30d') => {
    if (presetId === '7d') {
      change({ from: '', to: '' });
      return;
    }
    const days = presetId === '14d' ? 14 : 30;
    change({ from: shiftUsageDay(anchorToday, -(days - 1)), to: anchorToday });
  };

  // 默认窗口（最近 7 天）与手选的 7 天是同一个区间，没有可重置的东西（#569 回填后 from/to 总是有值）。
  const hasCustomFilter = Boolean(filters.botId) || currentPreset !== '7d';

  return (
    <div className="space-y-4" data-testid="usage-section">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-xs font-semibold text-[var(--text-primary)] sm:hidden">用量</h3>
          <p className="mt-0.5 sm:mt-0 text-[11px] text-[var(--text-muted)] leading-relaxed">
            按天汇总的 Token、调用次数与花费
            {payload ? `（${payload.from} ~ ${payload.to} · 时区 ${payload.timezone}）` : ''}。
            带「估算」标记的那天至少有一笔不是供应商实报，是按目录价估的。
          </p>
        </div>
        <button
          type="button"
          onClick={() => onReload?.()}
          disabled={refreshing}
          className="shrink-0 flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60 cursor-pointer transition-colors"
        >
          <RefreshCw className={`w-3 h-3 ${refreshing ? 'animate-spin' : ''}`} />
          刷新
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
                onClick={() => selectPreset(preset.id)}
                className={`rounded-[calc(var(--radius-md)-2px)] px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors cursor-pointer ${
                  active
                    ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-transparent'
                }`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1">
            从
            <input
              type="date"
              value={filters.from}
              onChange={(event) => change({ from: event.target.value })}
              className={FILTER_INPUT}
              aria-label="开始日期"
            />
          </label>
          <label className="flex items-center gap-1">
            到
            <input
              type="date"
              value={filters.to}
              onChange={(event) => change({ to: event.target.value })}
              className={FILTER_INPUT}
              aria-label="结束日期"
            />
          </label>
          <label className="flex items-center gap-1">
            Bot
            <select
              value={filters.botId}
              onChange={(event) => change({ botId: event.target.value })}
              className={FILTER_INPUT}
              aria-label="按 Bot 筛选"
            >
              <option value="">全部 Bot</option>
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
          <p className="text-[11px] text-[var(--text-muted)]">正在读用量…</p>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2" aria-hidden="true">
            {[0, 1, 2, 3].map((idx) => (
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
              重试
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
            这段时间没有用量记录。跑一轮对话或一次后台工作之后，这里会出现当天的行。
          </p>
          {hasCustomFilter && (
            <button
              type="button"
              onClick={() => onQuery?.(EMPTY_USAGE_FILTERS)}
              className="mt-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
            >
              重置筛选（全部 Bot · 最近 7 天）
            </button>
          )}
        </div>
      )}

      {view.status === 'ready' && rows.length > 0 && payload && (
        <div className={`space-y-4 transition-opacity ${refreshing ? 'opacity-70' : ''}`}>
          <UsageSummaryStrip total={payload.total} activeDays={rows.length} />

          <UsageChart payload={payload} metric={chartMetric} onMetricChange={onChartMetricChange} />

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-baseline gap-2">
                <h3 className="text-xs font-semibold text-[var(--text-primary)]">每日明细</h3>
                <span className="text-[10.5px] text-[var(--text-muted)] tabular-nums">{rows.length} 天</span>
              </div>
              <SegmentedControl
                size="xs"
                aria-label="数值显示单位"
                value={numberMode}
                onChange={setNumberMode}
                options={NUMBER_MODE_OPTIONS}
              />
            </div>

            <div
              tabIndex={0}
              role="region"
              aria-label="每日用量明细表"
              className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-[var(--shadow-xs)]"
            >
              <table className="w-full text-[11.5px]" data-testid="usage-table">
                <thead className="bg-[var(--bg-surface-2)] text-[var(--text-secondary)] select-none">
                  <tr>
                    {COLUMNS.map((label, index) => (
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
                        {row.estimated === 1 && (
                          <Hint label={USAGE_ESTIMATED_HINT}>
                            <span
                              className="ml-1.5 rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300"
                              data-testid="usage-estimated"
                            >
                              估算
                            </span>
                          </Hint>
                        )}
                      </td>
                      <UsageRowCells row={row} numberMode={numberMode} />
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr
                    className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] font-medium text-[var(--text-primary)]"
                    data-testid="usage-total"
                  >
                    <td className="px-2.5 py-2 whitespace-nowrap">合计</td>
                    <UsageRowCells row={payload.total} numberMode={numberMode} />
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
 * 第一次挂载不带任何 query —— 服务端默认窗口是「最近 7 天、闭区间、含今天」（D191），前端不自己算一遍日期，
 * 免得和服务端时区切天不一致。响应里的 `from` / `to` 是**实际生效**的窗口，拿到后回填进输入框（`backfillUsageDateFilter`），
 * 否则「输入框空着、图上是 7 天」会让人以为查的是全部历史（#569）。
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
      // 空输入框其实查的是服务端默认窗口：把实际生效的 from/to 写回来，免得「输入框空着、图上是 7 天」。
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
