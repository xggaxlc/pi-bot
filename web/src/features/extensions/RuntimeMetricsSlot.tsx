import React from 'react';
import { Activity, DatabaseZap, Flame, Gauge, Timer, Zap } from 'lucide-react';
import type { EvaluatedRuntimeMetricCard } from '../../lib/extExpr';
import type { UiTone } from '../../types';

const METRIC_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  cache: DatabaseZap,
  timer: Timer,
  flame: Flame,
  gauge: Gauge,
  activity: Activity,
  zap: Zap,
};

const VALUE_TONE_CLASS: Record<UiTone, string> = {
  neutral: 'text-[var(--text-primary)]',
  info: 'text-sky-600 dark:text-sky-400',
  success: 'text-emerald-600 dark:text-emerald-400',
  warning: 'text-amber-600 dark:text-amber-400',
  danger: 'text-rose-600 dark:text-rose-400',
};

interface RuntimeMetricsSlotProps {
  cards: readonly EvaluatedRuntimeMetricCard[];
}

/**
 * General declarative runtime metrics slot rendered inside `RuntimeSection`.
 * Renders responsive metric cards declared via `ui.runtimeMetrics` by any enabled extension.
 */
export const RuntimeMetricsSlot: React.FC<RuntimeMetricsSlotProps> = ({ cards }) => {
  if (cards.length === 0) return null;
  const cols = cards.length === 1 ? '1' : cards.length === 2 ? '2' : '3';

  return (
    <div className="runtime-metrics-container pt-1.5 border-t border-[var(--border-subtle)]">
      <div className="runtime-metrics-grid gap-1.5" data-cols={cols}>
        {cards.map((card) => {
          const Icon = (card.icon && METRIC_ICONS[card.icon]) || Activity;
          const toneClass = VALUE_TONE_CLASS[card.tone] ?? VALUE_TONE_CLASS.neutral;
          return (
            <div
              key={card.key}
              data-ui={card.id}
              data-ext-id={card.extId}
              data-span-full={card.spanFullOnTwoCol ? 'true' : undefined}
              title={card.label}
              className="runtime-metric-card rounded-[var(--radius-sm)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-1.5 py-1.5 space-y-0.5 min-w-0"
            >
              <div className="flex items-center justify-between gap-1 text-[10px] text-[var(--text-muted)] min-w-0">
                <span className="inline-flex items-center gap-1 min-w-0">
                  <Icon className="runtime-metric-icon w-2.5 h-2.5 shrink-0" />
                  {card.shortLabel ? (
                    <>
                      <span className="runtime-metric-label-full truncate">{card.label}</span>
                      <span className="runtime-metric-label-short truncate" aria-hidden="true">
                        {card.shortLabel}
                      </span>
                    </>
                  ) : (
                    <span className="truncate">{card.label}</span>
                  )}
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
                  <span className="text-[var(--text-muted)] font-normal">{card.emptyText}</span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
