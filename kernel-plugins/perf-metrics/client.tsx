import React from 'react';
import { defineClientPlugin, useI18n } from 'pi-bot/client';

type UiTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';
type PerfLocale = 'en' | 'zh-Hans' | 'zh-Hant';

interface PerfConfig {
  showRuntimeCards: boolean;
  showCacheHit: boolean;
  showTtft: boolean;
  showTps: boolean;
  showMessageFooter: boolean;
  showToolCalls: boolean;
}

interface LiveMetricsLike {
  cacheReadTokens?: number;
  cacheHitRatio?: number | null;
  ttftMs?: number;
  tokensPerSecond?: number;
}

interface TelemetryLike {
  cacheReadTokens?: number;
  cacheHitRatio?: number;
  ttftMs?: number;
  tokensPerSecond?: number;
  toolCallCount?: number;
}

interface PerfCopy {
  runtimeCacheHit: string;
  runtimeCacheHitShort: string;
  runtimeTtft: string;
  runtimeTtftShort: string;
  runtimeTps: string;
  runtimeTpsShort: string;
  summaryCache: string;
  summaryTtft: string;
  footerCache: string;
  footerTtft: string;
  footerTps: string;
  footerTools: string;
  tooltipCacheRead: string;
  tooltipTtft: string;
  tooltipTps: string;
  tooltipTools: string;
  toolCallsUnit: string;
}

const COPY: Record<PerfLocale, PerfCopy> = {
  'zh-Hans': {
    runtimeCacheHit: '缓存命中率',
    runtimeCacheHitShort: '缓存',
    runtimeTtft: '首字耗时',
    runtimeTtftShort: '首字',
    runtimeTps: '输出速度',
    runtimeTpsShort: '速度',
    summaryCache: '缓存',
    summaryTtft: '首字',
    footerCache: '缓存',
    footerTtft: '首字',
    footerTps: '速度',
    footerTools: '工具',
    tooltipCacheRead: '缓存读取',
    tooltipTtft: '首字耗时（TTFT）',
    tooltipTps: '生成速度（TPS）',
    tooltipTools: '本轮工具调用次数',
    toolCallsUnit: '次',
  },
  'zh-Hant': {
    runtimeCacheHit: '快取命中率',
    runtimeCacheHitShort: '快取',
    runtimeTtft: '首字耗時',
    runtimeTtftShort: '首字',
    runtimeTps: '輸出速度',
    runtimeTpsShort: '速度',
    summaryCache: '快取',
    summaryTtft: '首字',
    footerCache: '快取',
    footerTtft: '首字',
    footerTps: '速度',
    footerTools: '工具',
    tooltipCacheRead: '快取讀取',
    tooltipTtft: '首字耗時（TTFT）',
    tooltipTps: '生成速度（TPS）',
    tooltipTools: '本輪工具呼叫次數',
    toolCallsUnit: '次',
  },
  en: {
    runtimeCacheHit: 'Cache hit rate',
    runtimeCacheHitShort: 'Cache',
    runtimeTtft: 'Time to first token',
    runtimeTtftShort: 'TTFT',
    runtimeTps: 'Output speed',
    runtimeTpsShort: 'Speed',
    summaryCache: 'Cache',
    summaryTtft: 'TTFT',
    footerCache: 'Cache',
    footerTtft: 'TTFT',
    footerTps: 'Speed',
    footerTools: 'Tools',
    tooltipCacheRead: 'Cache read',
    tooltipTtft: 'Time to first token (TTFT)',
    tooltipTps: 'Generation speed (TPS)',
    tooltipTools: 'Tool calls this turn',
    toolCallsUnit: 'calls',
  },
};

function getCopy(locale: unknown): PerfCopy {
  if (locale === 'en') return COPY.en;
  if (locale === 'zh-Hant') return COPY['zh-Hant'];
  return COPY['zh-Hans'];
}

function readConfig(raw: Record<string, unknown> | undefined): PerfConfig {
  const c = raw ?? {};
  return {
    showRuntimeCards: typeof c.showRuntimeCards === 'boolean' ? c.showRuntimeCards : true,
    showCacheHit: typeof c.showCacheHit === 'boolean' ? c.showCacheHit : true,
    showTtft: typeof c.showTtft === 'boolean' ? c.showTtft : true,
    showTps: typeof c.showTps === 'boolean' ? c.showTps : true,
    showMessageFooter: typeof c.showMessageFooter === 'boolean' ? c.showMessageFooter : false,
    showToolCalls: typeof c.showToolCalls === 'boolean' ? c.showToolCalls : false,
  };
}

function formatPct(value: unknown, digits = 1): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  return `${(n * 100).toFixed(digits)}%`;
}

function formatTok(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatMs(value: unknown, digits = 1): string {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n >= 1_000) return `${(n / 1_000).toFixed(digits)}s`;
  return `${Math.round(n)}ms`;
}

function formatFixed(value: unknown, digits = 1): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  return n.toFixed(digits);
}

const VALUE_TONE_CLASS: Record<UiTone, string> = {
  neutral: 'text-[var(--text-primary)]',
  info: 'text-sky-600 dark:text-sky-400',
  success: 'text-emerald-600 dark:text-emerald-400',
  warning: 'text-amber-600 dark:text-amber-400',
  danger: 'text-rose-600 dark:text-rose-400',
};

const FOOTER_TONE_CLASS: Record<UiTone, string> = {
  neutral:
    'text-[var(--text-muted)] border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_60%,transparent)]',
  info: 'text-sky-700 dark:text-sky-300 border-sky-500/25 bg-sky-500/10',
  success: 'text-emerald-700 dark:text-emerald-300 border-emerald-500/25 bg-emerald-500/10',
  warning: 'text-amber-700 dark:text-amber-300 border-amber-500/25 bg-amber-500/10',
  danger: 'text-rose-700 dark:text-rose-300 border-rose-500/25 bg-rose-500/10',
};

function CacheIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="runtime-metric-icon w-2.5 h-2.5 shrink-0"
      aria-hidden="true"
    >
      <ellipse cx="12" cy="5" rx="9" ry="3" />
      <path d="M3 5V19A9 3 0 0 0 15 21.84" />
      <path d="M21 5V8" />
      <path d="M21 12L18 17H22L19 22" />
      <path d="M3 12A9 3 0 0 0 14.59 14.87" />
    </svg>
  );
}

function TimerIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="runtime-metric-icon w-2.5 h-2.5 shrink-0"
      aria-hidden="true"
    >
      <line x1="10" x2="14" y1="2" y2="2" />
      <line x1="12" x2="15" y1="14" y2="11" />
      <circle cx="12" cy="14" r="8" />
    </svg>
  );
}

function FlameIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="runtime-metric-icon w-2.5 h-2.5 shrink-0"
      aria-hidden="true"
    >
      <path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z" />
    </svg>
  );
}

interface CardSpec {
  id: string;
  label: string;
  shortLabel: string;
  icon: React.ReactElement;
  meta?: string;
  value: string | null;
  unit?: string;
  tone: UiTone;
  spanFullOnTwoCol?: boolean;
}

function buildRuntimeCards(
  live: LiveMetricsLike | null,
  cfg: PerfConfig,
  copy: PerfCopy,
): CardSpec[] {
  if (!cfg.showRuntimeCards) return [];
  const cards: CardSpec[] = [];

  if (cfg.showCacheHit) {
    const ratio = live?.cacheHitRatio;
    const hasRatio = typeof ratio === 'number' && Number.isFinite(ratio);
    const cacheRead = typeof live?.cacheReadTokens === 'number' ? live.cacheReadTokens : 0;
    const tone: UiTone = hasRatio
      ? ratio >= 0.5
        ? 'success'
        : ratio > 0
          ? 'info'
          : 'neutral'
      : 'neutral';
    cards.push({
      id: 'runtime-cache-hit',
      label: copy.runtimeCacheHit,
      shortLabel: copy.runtimeCacheHitShort,
      icon: <CacheIcon />,
      meta: cacheRead > 0 ? formatTok(cacheRead) : undefined,
      value: hasRatio ? formatPct(ratio, 1) : null,
      tone,
    });
  }

  if (cfg.showTtft) {
    const ttft = live?.ttftMs;
    const hasTtft = typeof ttft === 'number' && Number.isFinite(ttft) && ttft > 0;
    cards.push({
      id: 'runtime-ttft',
      label: copy.runtimeTtft,
      shortLabel: copy.runtimeTtftShort,
      icon: <TimerIcon />,
      meta: 'TTFT',
      value: hasTtft ? formatMs(ttft, 1) : null,
      tone: 'neutral',
    });
  }

  if (cfg.showTps) {
    const tps = live?.tokensPerSecond;
    const hasTps = typeof tps === 'number' && Number.isFinite(tps) && tps > 0;
    cards.push({
      id: 'runtime-tps',
      label: copy.runtimeTps,
      shortLabel: copy.runtimeTpsShort,
      icon: <FlameIcon />,
      meta: 'TPS',
      value: hasTps ? formatFixed(tps, 1) : null,
      unit: 'tok/s',
      tone: 'neutral',
      spanFullOnTwoCol: true,
    });
  }

  return cards;
}

function summarizeRuntime(
  live: LiveMetricsLike | null,
  cfg: PerfConfig,
  locale: unknown,
): string[] {
  if (!cfg.showRuntimeCards || !live) return [];
  const copy = getCopy(locale);
  const parts: string[] = [];

  if (cfg.showCacheHit && typeof live.cacheHitRatio === 'number' && Number.isFinite(live.cacheHitRatio)) {
    const pct = formatPct(live.cacheHitRatio, 1);
    if (pct) parts.push(`${copy.summaryCache} ${pct}`);
  }
  if (cfg.showTtft && typeof live.ttftMs === 'number' && Number.isFinite(live.ttftMs) && live.ttftMs > 0) {
    const ms = formatMs(live.ttftMs, 1);
    if (ms) parts.push(`${copy.summaryTtft} ${ms}`);
  }
  if (cfg.showTps && typeof live.tokensPerSecond === 'number' && Number.isFinite(live.tokensPerSecond) && live.tokensPerSecond > 0) {
    const fps = formatFixed(live.tokensPerSecond, 1);
    if (fps) parts.push(`${fps} tok/s`);
  }

  return parts;
}

interface FooterBadge {
  key: string;
  label: string;
  text: string;
  tooltip?: string;
  tone: UiTone;
}

function buildFooterBadges(
  telemetry: TelemetryLike | undefined,
  cfg: PerfConfig,
  copy: PerfCopy,
): FooterBadge[] {
  if (!cfg.showMessageFooter || !telemetry) return [];
  const badges: FooterBadge[] = [];

  if (
    cfg.showCacheHit &&
    typeof telemetry.cacheHitRatio === 'number' &&
    Number.isFinite(telemetry.cacheHitRatio) &&
    telemetry.cacheHitRatio > 0
  ) {
    const text = formatPct(telemetry.cacheHitRatio, 1);
    if (text) {
      const hasCacheRead =
        typeof telemetry.cacheReadTokens === 'number' && Number.isFinite(telemetry.cacheReadTokens);
      badges.push({
        key: 'cache',
        label: copy.footerCache,
        text,
        ...(hasCacheRead ? { tooltip: `${copy.tooltipCacheRead} ${formatTok(telemetry.cacheReadTokens)} tokens` } : {}),
        tone: 'success',
      });
    }
  }
  if (
    cfg.showTtft &&
    typeof telemetry.ttftMs === 'number' &&
    Number.isFinite(telemetry.ttftMs) &&
    telemetry.ttftMs > 0
  ) {
    const text = formatMs(telemetry.ttftMs, 1);
    if (text) {
      badges.push({
        key: 'ttft',
        label: copy.footerTtft,
        text,
        tooltip: copy.tooltipTtft,
        tone: 'info',
      });
    }
  }
  if (
    cfg.showTps &&
    typeof telemetry.tokensPerSecond === 'number' &&
    Number.isFinite(telemetry.tokensPerSecond) &&
    telemetry.tokensPerSecond > 0
  ) {
    const text = formatFixed(telemetry.tokensPerSecond, 1);
    if (text) {
      badges.push({
        key: 'tps',
        label: copy.footerTps,
        text: `${text} tok/s`,
        tooltip: copy.tooltipTps,
        tone: 'neutral',
      });
    }
  }
  if (
    cfg.showToolCalls &&
    typeof telemetry.toolCallCount === 'number' &&
    Number.isFinite(telemetry.toolCallCount) &&
    telemetry.toolCallCount > 0
  ) {
    badges.push({
      key: 'tools',
      label: copy.footerTools,
      text: `${telemetry.toolCallCount} ${copy.toolCallsUnit}`,
      tooltip: copy.tooltipTools,
      tone: 'neutral',
    });
  }

  return badges;
}

function hasAnyFooterBadge(telemetry: TelemetryLike | undefined, cfg: PerfConfig): boolean {
  if (!cfg.showMessageFooter || !telemetry) return false;
  if (
    cfg.showCacheHit &&
    typeof telemetry.cacheHitRatio === 'number' &&
    Number.isFinite(telemetry.cacheHitRatio) &&
    telemetry.cacheHitRatio > 0
  ) {
    return true;
  }
  if (
    cfg.showTtft &&
    typeof telemetry.ttftMs === 'number' &&
    Number.isFinite(telemetry.ttftMs) &&
    telemetry.ttftMs > 0
  ) {
    return true;
  }
  if (
    cfg.showTps &&
    typeof telemetry.tokensPerSecond === 'number' &&
    Number.isFinite(telemetry.tokensPerSecond) &&
    telemetry.tokensPerSecond > 0
  ) {
    return true;
  }
  if (
    cfg.showToolCalls &&
    typeof telemetry.toolCallCount === 'number' &&
    Number.isFinite(telemetry.toolCallCount) &&
    telemetry.toolCallCount > 0
  ) {
    return true;
  }
  return false;
}

export default defineClientPlugin({
  apply(ctx) {
    const cfg = readConfig(ctx.config);

    const PerfRuntimeCards = ({
      liveState,
      isAcpBot,
    }: {
      liveState: LiveMetricsLike | null;
      botId: string | null;
      isAcpBot: boolean;
    }) => {
      const { locale } = useI18n();
      if (isAcpBot || !cfg.showRuntimeCards) return null;
      const cards = buildRuntimeCards(liveState, cfg, getCopy(locale));
      if (cards.length === 0) return null;
      const cols = cards.length === 1 ? '1' : cards.length === 2 ? '2' : '3';

      return (
        <div className="runtime-metrics-container pt-1.5 border-t border-[var(--border-subtle)]">
          <div className="runtime-metrics-grid gap-1.5" data-cols={cols}>
            {cards.map((card) => {
              const toneClass = VALUE_TONE_CLASS[card.tone] ?? VALUE_TONE_CLASS.neutral;
              return (
                <div
                  key={card.id}
                  data-ui={card.id}
                  data-ext-id="perf-metrics"
                  data-span-full={card.spanFullOnTwoCol ? 'true' : undefined}
                  title={card.label}
                  className="runtime-metric-card rounded-[var(--radius-sm)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-1.5 py-1.5 space-y-0.5 min-w-0"
                >
                  <div className="flex items-center justify-between gap-1 text-[10px] text-[var(--text-muted)] min-w-0">
                    <span className="inline-flex items-center gap-1 min-w-0">
                      {card.icon}
                      <span className="runtime-metric-label-full truncate">{card.label}</span>
                      <span className="runtime-metric-label-short truncate" aria-hidden="true">
                        {card.shortLabel}
                      </span>
                    </span>
                    {card.meta && (
                      <span className="runtime-metric-meta font-mono text-[9.5px] text-[var(--text-muted)] shrink-0">
                        {card.meta}
                      </span>
                    )}
                  </div>
                  <div className="runtime-metric-value font-mono text-xs font-semibold tabular-nums truncate">
                    {card.value !== null ? (
                      <span className={toneClass}>
                        {card.value}
                        {card.unit && (
                          <>
                            {' '}
                            <span className="runtime-metric-unit text-[10px] font-normal text-[var(--text-muted)]">
                              {card.unit}
                            </span>
                          </>
                        )}
                      </span>
                    ) : (
                      <span className="text-[var(--text-muted)] font-normal">—</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      );
    };

    const PerfMessageFooter = ({
      telemetry,
    }: {
      entry: unknown;
      botId: string | null;
      telemetry?: TelemetryLike;
    }) => {
      const { locale } = useI18n();
      const badges = buildFooterBadges(telemetry, cfg, getCopy(locale));
      if (badges.length === 0) return null;

      return (
        <>
          {badges.map((badge) => (
            <span
              key={badge.key}
              title={badge.tooltip}
              data-ext-footer-badge="perf-metrics"
              className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10.5px] leading-none tabular-nums ${
                FOOTER_TONE_CLASS[badge.tone] ?? FOOTER_TONE_CLASS.neutral
              }`}
            >
              <span className="opacity-75">{badge.label}</span>
              <span className="font-medium">{badge.text}</span>
            </span>
          ))}
        </>
      );
    };

    const offRuntime = ctx.slots.registerList('runtime.metrics', PerfRuntimeCards, {
      order: 10,
      meta: {
        summarize: (liveState: LiveMetricsLike | null, locale: string) =>
          summarizeRuntime(liveState, cfg, locale),
        hasContent: () => cfg.showRuntimeCards && (cfg.showCacheHit || cfg.showTtft || cfg.showTps),
      },
    });

    const offFooter = ctx.slots.registerList('message.footer', PerfMessageFooter, {
      order: 10,
      meta: {
        hasContent: (telemetry?: TelemetryLike) => hasAnyFooterBadge(telemetry, cfg),
      },
    });

    ctx.effect(() => offRuntime);
    ctx.effect(() => offFooter);
  },
});
