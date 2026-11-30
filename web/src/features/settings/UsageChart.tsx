import React, { useMemo, useState } from 'react';
import { SegmentedControl } from '../../ui/SegmentedControl';
import {
  USAGE_ESTIMATED_HINT,
  buildLineSegments,
  buildUsageChartSeries,
  formatAxisCost,
  formatCacheHitRatio,
  formatCompactTokens,
  formatShortChartDay,
  formatUsageCost,
  formatUsageTokens,
  niceAxisScale,
} from '../../lib/usage';
import type { UsageDayRow, UsagePayload } from '../../lib/usage';

export type UsageChartMetric = 'tokens' | 'calls' | 'cost' | 'cacheHitRatio';

type TokenSeriesKey = 'output' | 'input' | 'cacheWrite' | 'cacheRead';

interface TokenSeriesSpec {
  key: TokenSeriesKey;
  label: string;
  dotClass?: string;
  dotStyle?: React.CSSProperties;
  fillClass?: string;
  fillStyle?: React.CSSProperties;
}

/**
 * Token 堆叠顺序（自底向上）：把高单价但体量小的 `输出` / `输入` 放底部贴近基线，
 * 体量占比常达 90%+ 的 `缓存读` 放顶部柔和底色，避免高占比缓存读把其它序列压得看不清趋势。
 */
const TOKEN_SERIES: readonly TokenSeriesSpec[] = [
  {
    key: 'output',
    label: '输出',
    dotClass: 'bg-amber-500 dark:bg-amber-400',
    fillClass: 'fill-amber-500 dark:fill-amber-400',
  },
  {
    key: 'input',
    label: '输入',
    dotClass: 'bg-[var(--accent-brand)]',
    fillClass: 'fill-[var(--accent-brand)]',
  },
  {
    key: 'cacheWrite',
    label: '缓存写',
    dotClass: 'bg-pink-500 dark:bg-pink-400',
    fillClass: 'fill-pink-500 dark:fill-pink-400',
  },
  {
    key: 'cacheRead',
    label: '缓存读',
    dotStyle: { backgroundColor: 'color-mix(in srgb, var(--text-muted) 45%, var(--bg-surface-2))' },
    fillStyle: { fill: 'color-mix(in srgb, var(--text-muted) 45%, var(--bg-surface-2))' },
  },
];

const METRIC_OPTIONS: ReadonlyArray<{ value: UsageChartMetric; label: string }> = [
  { value: 'tokens', label: 'Token' },
  { value: 'calls', label: '调用次数' },
  { value: 'cost', label: '花费' },
  { value: 'cacheHitRatio', label: '缓存命中率' },
];

const VIEW_W = 640;
const VIEW_H = 196;
const PAD_LEFT = 48;
const PAD_RIGHT = 12;
const PAD_TOP = 12;
const PAD_BOTTOM = 26;
const PLOT_W = VIEW_W - PAD_LEFT - PAD_RIGHT;
const PLOT_H = VIEW_H - PAD_TOP - PAD_BOTTOM;
const BASELINE_Y = PAD_TOP + PLOT_H;

/** 生成顶角微圆、底角直角的柱体路径，堆叠最顶层使用它，内部层用矩形无缝拼接。 */
function topRoundedBarPath(x: number, y: number, w: number, h: number, radius: number): string {
  const r = Math.min(radius, w / 2, h);
  if (r <= 0) return `M${x} ${y}h${w}v${h}h-${w}Z`;
  return [
    `M${x} ${y + h}`,
    `V${y + r}`,
    `Q${x} ${y} ${x + r} ${y}`,
    `H${x + w - r}`,
    `Q${x + w} ${y} ${x + w} ${y + r}`,
    `V${y + h}`,
    'Z',
  ].join('');
}

/** 稀疏采样 X 轴日期标签：首尾必显、中间等距抽样，防止 14/30 天窗口文字撞在一起。 */
function shouldShowXLabel(index: number, total: number): boolean {
  if (total <= 8) return true;
  if (index === 0 || index === total - 1) return true;
  const stride = Math.ceil((total - 1) / 6);
  return index % stride === 0 && total - 1 - index >= Math.ceil(stride * 0.55);
}

function seriesSlotX(index: number, total: number): number {
  return PAD_LEFT + (index / Math.max(1, total)) * PLOT_W;
}

function seriesCenterX(index: number, total: number): number {
  const slotW = PLOT_W / Math.max(1, total);
  return PAD_LEFT + index * slotW + slotW / 2;
}

function defaultFocusRow(series: readonly UsageDayRow[]): UsageDayRow | null {
  for (let i = series.length - 1; i >= 0; i -= 1) {
    const row = series[i]!;
    if (row.totalTokens > 0 || row.calls > 0 || row.cost > 0) return row;
  }
  return series[series.length - 1] ?? null;
}

function formatDayAriaLabel(
  row: UsageDayRow,
  metric: UsageChartMetric,
  tokens: number,
  visibleOnly: boolean,
): string {
  const estimateNote = row.estimated === 1 ? '（估算）' : '';
  if (metric === 'tokens') {
    // 图里只画可见序列：关掉某项后读数只能算剩下的那几项，并写明口径（#569）。
    const note = visibleOnly ? '（可见序列合计）' : '';
    return `${row.day}${estimateNote}：${formatCompactTokens(tokens)} tokens${note}`;
  }
  if (metric === 'calls') return `${row.day}：${formatUsageTokens(row.calls)} 次调用`;
  if (metric === 'cost') return `${row.day}${estimateNote}：${formatUsageCost(row.cost)}`;
  return `${row.day}：缓存命中率 ${formatCacheHitRatio(row.cacheHitRatio)}`;
}

/** Token 堆叠的可见合计：全选时等于 `totalTokens`，关掉某项后就是图上那几项之和。 */
function visibleTokensOf(row: UsageDayRow, keys: readonly TokenSeriesSpec[]): number {
  return keys.reduce((sum, spec) => sum + row[spec.key], 0);
}

export interface UsageChartProps {
  payload: UsagePayload;
  /** 可选受控指标（单测可直接传）；不传时默认展示 Token 构成趋势。 */
  metric?: UsageChartMetric;
  onMetricChange?: (metric: UsageChartMetric) => void;
  /** 可选初始序列可见性（单测直传，省掉模拟点击）；不传就是四项全开。 */
  defaultVisibleSeries?: Partial<Record<TokenSeriesKey, boolean>>;
}

/**
 * 每日用量趋势图：纯 SVG 响应式渲染（零第三方图表库依赖，自动跟随全站 4 套主题与深浅模式）。
 */
export const UsageChart: React.FC<UsageChartProps> = ({
  payload,
  metric: controlledMetric,
  onMetricChange,
  defaultVisibleSeries,
}) => {
  const [uncontrolledMetric, setUncontrolledMetric] = useState<UsageChartMetric>('tokens');
  const metric = controlledMetric ?? uncontrolledMetric;
  const setMetric = (next: UsageChartMetric) => {
    if (controlledMetric === undefined) setUncontrolledMetric(next);
    onMetricChange?.(next);
  };

  const [visibleSeries, setVisibleSeries] = useState<Record<TokenSeriesKey, boolean>>(() => ({
    output: true,
    input: true,
    cacheWrite: true,
    cacheRead: true,
    ...defaultVisibleSeries,
  }));
  const [hoveredDay, setHoveredDay] = useState<string | null>(null);

  const series = useMemo(() => buildUsageChartSeries(payload), [payload]);
  const activeTokensKeys = useMemo(
    () => TOKEN_SERIES.filter((spec) => visibleSeries[spec.key]),
    [visibleSeries],
  );

  const toggleSeries = (key: TokenSeriesKey) => {
    setVisibleSeries((prev) => {
      const enabledCount = TOKEN_SERIES.filter((spec) => prev[spec.key]).length;
      // 仅剩最后一个序列再点一次时恢复全选，方便「单独看某一项 → 一键还原全部」。
      if (prev[key] && enabledCount <= 1) {
        return { output: true, input: true, cacheWrite: true, cacheRead: true };
      }
      return { ...prev, [key]: !prev[key] };
    });
  };

  const focusedRow = useMemo(() => {
    if (hoveredDay) {
      const found = series.find((row) => row.day === hoveredDay);
      if (found) return found;
    }
    return defaultFocusRow(series);
  }, [hoveredDay, series]);

  const yScale = useMemo(() => {
    if (metric === 'cacheHitRatio') {
      return { max: 1, ticks: [0, 0.25, 0.5, 0.75, 1] };
    }
    if (metric === 'cost') {
      const peak = Math.max(0, ...series.map((row) => row.cost));
      return niceAxisScale(peak, { tickCount: 4 });
    }
    if (metric === 'calls') {
      const peak = Math.max(0, ...series.map((row) => row.calls));
      return niceAxisScale(peak, { tickCount: 4, minStep: 1 });
    }
    const peak = Math.max(
      0,
      ...series.map((row) => activeTokensKeys.reduce((sum, spec) => sum + row[spec.key], 0)),
    );
    return niceAxisScale(peak, { tickCount: 4, minStep: 1 });
  }, [metric, series, activeTokensKeys]);

  const ratioSegments = useMemo(
    () => (metric === 'cacheHitRatio' ? buildLineSegments(series, (row) => row.cacheHitRatio) : []),
    [metric, series],
  );
  const callsSegments = useMemo(
    () => (metric === 'calls' ? buildLineSegments(series, (row) => row.calls) : []),
    [metric, series],
  );

  const hasAnyCost = useMemo(() => series.some((row) => row.cost > 0), [series]);
  const hasAnyRatio = ratioSegments.length > 0;
  const hasEstimatedDay = useMemo(() => series.some((row) => row.estimated === 1), [series]);

  const yOf = (value: number): number => {
    if (yScale.max <= 0) return BASELINE_Y;
    const ratio = Math.max(0, Math.min(1, value / yScale.max));
    return BASELINE_Y - ratio * PLOT_H;
  };

  const formatYTick = (value: number): string => {
    if (metric === 'cacheHitRatio') return `${Math.round(value * 100)}%`;
    if (metric === 'cost') return formatAxisCost(value);
    return formatCompactTokens(value);
  };

  const slotW = PLOT_W / Math.max(1, series.length);
  const barW = Math.min(34, Math.max(4, slotW * 0.58));
  const barRadius = barW >= 10 ? 2.5 : 1;

  const isEmptyChart =
    (metric === 'cost' && !hasAnyCost) || (metric === 'cacheHitRatio' && !hasAnyRatio);

  // 读数口径与柱子同一套：tokens 指标下关掉某项，图上就没有它，读数也不能把它算进去（#569）。
  const tokensFiltered = metric === 'tokens' && activeTokensKeys.length < TOKEN_SERIES.length;
  const readoutTokens = focusedRow
    ? metric === 'tokens'
      ? visibleTokensOf(focusedRow, activeTokensKeys)
      : focusedRow.totalTokens
    : 0;

  return (
    <figure
      className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3.5 shadow-[var(--shadow-xs)] space-y-3"
      data-testid="usage-chart"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <figcaption className="text-xs font-semibold text-[var(--text-primary)]">用量趋势</figcaption>
          <p className="mt-0.5 text-[10.5px] text-[var(--text-muted)]">
            {series.length} 天按日走势 · 悬停或点按可看当天详情
          </p>
        </div>
        <SegmentedControl
          size="xs"
          aria-label="趋势指标切换"
          value={metric}
          onChange={setMetric}
          options={METRIC_OPTIONS}
        />
      </div>

      {/* Token 模式支持点击图例开关序列，方便把「缓存读」关掉后看清「输入 / 输出」波动 */}
      {metric === 'tokens' && (
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Token 序列筛选">
          {TOKEN_SERIES.map((spec) => {
            const active = visibleSeries[spec.key];
            return (
              <button
                key={spec.key}
                type="button"
                aria-pressed={active}
                onClick={() => toggleSeries(spec.key)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10.5px] transition-colors cursor-pointer ${
                  active
                    ? 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--border-strong)]'
                    : 'border-transparent bg-[var(--bg-surface-2)] text-[var(--text-muted)] opacity-60 hover:opacity-90'
                }`}
              >
                <span
                  className={`size-2 rounded-full shrink-0 ${spec.dotClass ?? ''}`}
                  style={spec.dotStyle}
                  aria-hidden="true"
                />
                <span>{spec.label}</span>
              </button>
            );
          })}
        </div>
      )}

      {metric === 'cost' && hasAnyCost && hasEstimatedDay && (
        <div className="flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
          <span className="size-1.5 rounded-full bg-amber-500 dark:bg-amber-400 shrink-0" aria-hidden="true" />
          <span>带琥珀圆点的日期含目录价估算（{USAGE_ESTIMATED_HINT}）</span>
        </div>
      )}

      {isEmptyChart ? (
        <div
          className="flex h-[156px] items-center justify-center rounded-[var(--radius-md)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 text-center text-[11px] text-[var(--text-muted)]"
          data-testid="usage-chart-empty-metric"
        >
          {metric === 'cost'
            ? '所选时段内累计花费为 $0（或供应商未返回计费且无目录单价）。'
            : '所选时段内没有提示词缓存数据，暂无可绘制的命中率曲线。'}
        </div>
      ) : (
        <div
          className="relative w-full"
          onMouseLeave={() => setHoveredDay(null)}
        >
          <svg
            viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
            className="block w-full h-auto aspect-[640/196] select-none overflow-visible"
            aria-hidden="true"
          >
            {/* Y 轴网格线与刻度 */}
            {yScale.ticks.map((tick) => {
              const y = yOf(tick);
              return (
                <g key={tick}>
                  <line
                    x1={PAD_LEFT}
                    y1={y}
                    x2={VIEW_W - PAD_RIGHT}
                    y2={y}
                    stroke={tick === 0 ? 'var(--border-strong)' : 'var(--border-subtle)'}
                    strokeWidth={1}
                    strokeDasharray={tick === 0 ? undefined : '3 3'}
                  />
                  <text
                    x={PAD_LEFT - 8}
                    y={y}
                    textAnchor="end"
                    dominantBaseline="central"
                    fill="var(--text-muted)"
                    fontSize={10}
                    className="tabular-nums"
                  >
                    {formatYTick(tick)}
                  </text>
                </g>
              );
            })}

            {/* 悬停 / 选中列的背景高亮带 */}
            {series.map((row, index) => {
              const isFocused = hoveredDay !== null && focusedRow?.day === row.day;
              if (!isFocused) return null;
              return (
                <rect
                  key={`hl-${row.day}`}
                  x={seriesSlotX(index, series.length)}
                  y={PAD_TOP}
                  width={slotW}
                  height={PLOT_H}
                  rx={4}
                  fill="var(--bg-hover)"
                />
              );
            })}

            {/* Token 堆叠柱状图 */}
            {metric === 'tokens' &&
              series.map((row, index) => {
                const x = seriesCenterX(index, series.length) - barW / 2;
                const segments = activeTokensKeys
                  .map((spec) => ({ spec, value: row[spec.key] }))
                  .filter((seg) => seg.value > 0);
                if (segments.length === 0) return null;

                let acc = 0;
                return (
                  <g key={row.day} opacity={hoveredDay && hoveredDay !== row.day ? 0.65 : 1}>
                    {segments.map((seg, segIdx) => {
                      const bottomVal = acc;
                      const topVal = acc + seg.value;
                      acc = topVal;
                      const yTop = yOf(topVal);
                      const yBottom = yOf(bottomVal);
                      const segH = Math.max(1, yBottom - yTop);
                      const isTopSegment = segIdx === segments.length - 1;
                      if (isTopSegment) {
                        return (
                          <path
                            key={seg.spec.key}
                            d={topRoundedBarPath(x, yBottom - segH, barW, segH, barRadius)}
                            className={seg.spec.fillClass}
                            style={seg.spec.fillStyle}
                          />
                        );
                      }
                      return (
                        <rect
                          key={seg.spec.key}
                          x={x}
                          y={yBottom - segH}
                          width={barW}
                          height={segH}
                          className={seg.spec.fillClass}
                          style={seg.spec.fillStyle}
                        />
                      );
                    })}
                  </g>
                );
              })}

            {/* 花费柱状图 */}
            {metric === 'cost' &&
              series.map((row, index) => {
                if (row.cost <= 0) return null;
                const x = seriesCenterX(index, series.length) - barW / 2;
                const y = yOf(row.cost);
                const h = Math.max(2, BASELINE_Y - y);
                return (
                  <g key={row.day} opacity={hoveredDay && hoveredDay !== row.day ? 0.65 : 1}>
                    <path
                      d={topRoundedBarPath(x, BASELINE_Y - h, barW, h, barRadius)}
                      fill="var(--accent-brand)"
                    />
                    {row.estimated === 1 && (
                      <circle
                        cx={seriesCenterX(index, series.length)}
                        cy={Math.max(6, BASELINE_Y - h - 5)}
                        r={2.5}
                        className="fill-amber-500 dark:fill-amber-400"
                      />
                    )}
                  </g>
                );
              })}

            {/* 调用次数 / 缓存命中率 折线面积图 */}
            {(metric === 'calls' || metric === 'cacheHitRatio') &&
              (metric === 'calls' ? callsSegments : ratioSegments).map((segment, segIndex) => {
                if (segment.length === 0) return null;
                const pts = segment.map((pt) => ({
                  ...pt,
                  x: seriesCenterX(pt.index, series.length),
                  y: yOf(pt.value),
                }));
                const linePath = pts.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join(' ');
                const areaPath =
                  pts.length >= 2
                    ? `${linePath} L${pts[pts.length - 1]!.x.toFixed(1)} ${BASELINE_Y} L${pts[0]!.x.toFixed(1)} ${BASELINE_Y} Z`
                    : '';

                return (
                  <g key={segIndex}>
                    {areaPath && <path d={areaPath} fill="var(--accent-brand-soft)" />}
                    {pts.length >= 2 && (
                      <path
                        d={linePath}
                        fill="none"
                        stroke="var(--accent-brand)"
                        strokeWidth={2}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    )}
                    {pts.map((pt) => {
                      const active = focusedRow?.day === pt.item.day && hoveredDay !== null;
                      // 14/30 天密集点位静置用小圆点，悬停或断点单点放大，避免拥挤。
                      const showDot = active || pts.length === 1 || series.length <= 16;
                      if (!showDot) return null;
                      return (
                        <circle
                          key={pt.item.day}
                          cx={pt.x}
                          cy={pt.y}
                          r={active ? 4 : pts.length === 1 ? 3.5 : 2.5}
                          fill="var(--bg-elevated)"
                          stroke="var(--accent-brand)"
                          strokeWidth={active ? 2.5 : 2}
                        />
                      );
                    })}
                  </g>
                );
              })}

            {/* X 轴日期刻度 */}
            {series.map((row, index) => {
              if (!shouldShowXLabel(index, series.length)) return null;
              return (
                <text
                  key={`x-${row.day}`}
                  x={seriesCenterX(index, series.length)}
                  y={BASELINE_Y + 16}
                  textAnchor="middle"
                  fill={hoveredDay === row.day ? 'var(--text-primary)' : 'var(--text-muted)'}
                  fontSize={10}
                  fontWeight={hoveredDay === row.day ? 600 : 400}
                  className="tabular-nums"
                >
                  {formatShortChartDay(row.day)}
                </text>
              );
            })}
          </svg>

          {/* 全高列交互热区用原生 HTML 按钮覆在绘图区上：键盘与无障碍语义原生完备，不与 SVG role="img" 嵌套冲突 */}
          <div
            className="absolute flex"
            style={{
              left: `${(PAD_LEFT / VIEW_W) * 100}%`,
              right: `${(PAD_RIGHT / VIEW_W) * 100}%`,
              top: `${(PAD_TOP / VIEW_H) * 100}%`,
              bottom: `${(PAD_BOTTOM / VIEW_H) * 100}%`,
            }}
            role="group"
            aria-label={`按天查看${METRIC_OPTIONS.find((item) => item.value === metric)?.label ?? ''}明细（${payload.from} 至 ${payload.to}）`}
          >
            {series.map((row) => {
              const tokensTotal = metric === 'tokens' ? visibleTokensOf(row, activeTokensKeys) : row.totalTokens;
              const visibleOnly = metric === 'tokens' && activeTokensKeys.length < TOKEN_SERIES.length;
              return (
                <button
                  key={`hit-${row.day}`}
                  type="button"
                  aria-label={formatDayAriaLabel(row, metric, tokensTotal, visibleOnly)}
                  onMouseEnter={() => setHoveredDay(row.day)}
                  onFocus={() => setHoveredDay(row.day)}
                  onClick={() => setHoveredDay(row.day)}
                  className="flex-1 h-full bg-transparent cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--accent-brand)] rounded-[var(--radius-xs)]"
                />
              );
            })}
          </div>
        </div>
      )}

      {/* 锚定读数栏：不悬浮裁剪，移动端点击与桌面悬停表现一致 */}
      {focusedRow && (
        <div
          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] tabular-nums"
          data-testid="usage-chart-readout"
        >
          <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
            <span>{focusedRow.day}</span>
            {focusedRow.estimated === 1 && (
              <span className="rounded bg-amber-500/15 px-1 py-0.5 text-[9.5px] font-normal text-amber-700 dark:text-amber-300">
                估算
              </span>
            )}
            {hoveredDay === null && (
              <span className="text-[10px] font-normal text-[var(--text-muted)]">（最近活跃日）</span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-[var(--text-secondary)]">
            <span>
              {tokensFiltered ? '可见合计' : '总计'}{' '}
              <strong className="font-medium text-[var(--text-primary)]">{formatCompactTokens(readoutTokens)}</strong>
            </span>
            <span>输入 {formatCompactTokens(focusedRow.input)}</span>
            <span>输出 {formatCompactTokens(focusedRow.output)}</span>
            <span>缓存读 {formatCompactTokens(focusedRow.cacheRead)}</span>
            {focusedRow.cacheWrite > 0 && <span>缓存写 {formatCompactTokens(focusedRow.cacheWrite)}</span>}
            <span>调用 {formatUsageTokens(focusedRow.calls)}</span>
            <span>花费 {formatUsageCost(focusedRow.cost)}</span>
            <span>命中 {formatCacheHitRatio(focusedRow.cacheHitRatio)}</span>
          </div>
        </div>
      )}
    </figure>
  );
};
