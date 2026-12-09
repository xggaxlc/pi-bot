import React from 'react';
import { useI18n } from '../lib/i18n';
import { Hint } from './Tooltip';

interface ContextRingProps {
  /** Prompt tokens of the last response ≈ context in use. */
  tokens: number;
  /** Context window of the conversation's model. */
  window: number;
}

/** 28px 圆环：半径 15.5，描边 3，从 12 点方向顺时针。 */
const RADIUS = 15.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/** 123456 → `123k`，12345 → `12.3k`，999 → `999`。 */
export function formatTokens(value: number): string {
  if (value < 1000) return String(Math.round(value));
  if (value >= 100_000) return `${Math.round(value / 1000)}k`;
  return `${(value / 1000).toFixed(1)}k`;
}

/** 三档配色：<60% 中性，60%–85% 琥珀，>85% 红。 */
function toneOf(ratio: number): { ring: string; track: string } {
  if (ratio > 0.85) return { ring: 'text-rose-600 dark:text-rose-400', track: 'text-rose-500/20 dark:text-rose-400/20' };
  if (ratio >= 0.6) return { ring: 'text-amber-600 dark:text-amber-400', track: 'text-amber-500/20 dark:text-amber-400/20' };
  return { ring: 'text-[var(--text-secondary)]', track: 'text-[var(--border-strong)]' };
}

/**
 * 上下文用量圆环。`tokens` 或 `window` 缺一个就没法算比例，调用方也不渲染（这里再兜一层，
 * 避免除零得出 NaN 弧度）。百分比取四舍五入整数，超过 999% 用 `!` 代替数字。
 */
export const ContextRing: React.FC<ContextRingProps> = ({ tokens, window }) => {
  const { t } = useI18n();
  if (!(window > 0) || !(tokens >= 0)) return null;

  const ratio = Math.min(Math.max(tokens / window, 0), 1);
  const percent = Math.round((tokens / window) * 100);
  const label = percent > 999 ? '!' : String(percent);
  const tone = toneOf(tokens / window);
  const title = t('dialogs.contextRing.used', { used: formatTokens(tokens), total: formatTokens(window), percent });

  return (
    <Hint label={title}>
      <span className="inline-flex flex-shrink-0 cursor-help">
        <svg
        viewBox="0 0 36 36"
        className="w-7 h-7"
        role="img"
        aria-label={t('dialogs.contextRing.aria', { title })}
      >
        <circle
          cx="18"
          cy="18"
          r={RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth={3}
          className={tone.track}
        />
        <circle
          cx="18"
          cy="18"
          r={RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth={3}
          strokeLinecap="round"
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={CIRCUMFERENCE * (1 - ratio)}
          transform="rotate(-90 18 18)"
          className={`${tone.ring} transition-[stroke-dashoffset] duration-300`}
        />
        <text
          x="18"
          y="18"
          textAnchor="middle"
          dominantBaseline="central"
          fill="currentColor"
          className={`${tone.ring} text-[9px] font-medium tabular-nums select-none`}
        >
          {label}
        </text>
        </svg>
      </span>
    </Hint>
  );
};
