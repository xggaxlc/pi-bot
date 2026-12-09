import React from 'react';
import { useI18n } from '../../../lib/i18n';

export const TodoPanelSkeleton: React.FC = () => {
  const { t } = useI18n();
  return (
  <div
    role="status"
    aria-label={t('chat.todo.loadingSkeleton')}
    className="h-[38px] rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 shadow-xs flex items-center justify-between gap-2"
  >
    <div className="flex items-center gap-2 min-w-0 flex-1">
      <div className="w-16 h-3 animate-pulse rounded bg-[var(--bg-surface-2)] shrink-0" />
      <div className="hidden sm:block w-16 h-1.5 animate-pulse rounded-full bg-[var(--bg-surface-2)] shrink-0" />
      <div className="w-24 h-3 animate-pulse rounded bg-[var(--bg-surface-2)]" />
    </div>
    <div className="w-10 h-3 animate-pulse rounded bg-[var(--bg-surface-2)] shrink-0" />
  </div>
);
};
