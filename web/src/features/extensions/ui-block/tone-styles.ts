import type { UiTone } from '../../../types';

export const TONE_BADGE_CLASS: Record<UiTone, string> = {
  neutral: 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)]',
  info: 'border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300',
  success: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  warning: 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  danger: 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300',
};

export const TONE_BAR_CLASS: Record<UiTone, string> = {
  neutral: 'bg-[var(--text-muted)]',
  info: 'bg-sky-500',
  success: 'bg-emerald-500',
  warning: 'bg-amber-500',
  danger: 'bg-rose-500',
};

export const CALLOUT_CLASS: Record<Exclude<UiTone, 'neutral'>, string> = {
  info: 'border-sky-500/30 bg-sky-500/10 text-sky-900 dark:text-sky-200',
  success: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-900 dark:text-emerald-200',
  warning: 'border-amber-500/30 bg-amber-500/10 text-amber-900 dark:text-amber-200',
  danger: 'border-rose-500/30 bg-rose-500/10 text-rose-900 dark:text-rose-200',
};
