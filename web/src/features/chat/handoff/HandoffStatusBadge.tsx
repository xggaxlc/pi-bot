import React from 'react';
import { AlertCircle, CheckCircle2, Clock, StopCircle } from 'lucide-react';
import { TaskStatus } from '../../../types';
import { useI18n } from '../../../lib/i18n';

/** 状态徽标渲染组件 */
export const HandoffStatusBadge: React.FC<{ status: TaskStatus }> = ({ status }) => {
  const { t } = useI18n();
  switch (status) {
    case 'running':
      return (
        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-sky-500/10 text-sky-700 dark:text-sky-300 border border-sky-500/25 shadow-xs">
          <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse" />
          <span>{t('chat.handoff.statusRunning')}</span>
        </span>
      );
    case 'queued':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/25 shadow-xs">
          <Clock className="w-3 h-3 text-amber-500" />
          <span>{t('chat.handoff.statusQueued')}</span>
        </span>
      );
    case 'completed':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25 shadow-xs">
          <CheckCircle2 className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
          <span>{t('chat.handoff.statusCompleted')}</span>
        </span>
      );
    case 'cancelled':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border border-[var(--border-subtle)] shadow-xs">
          <StopCircle className="w-3 h-3 text-[var(--text-muted)]" />
          <span>{t('chat.handoff.statusCancelled')}</span>
        </span>
      );
    case 'failed':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-rose-500/10 text-rose-700 dark:text-rose-300 border border-rose-500/25 shadow-xs">
          <AlertCircle className="w-3 h-3 text-rose-600 dark:text-rose-400" />
          <span>{t('chat.handoff.statusFailed')}</span>
        </span>
      );
    case 'timeout':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/25 shadow-xs">
          <Clock className="w-3 h-3 text-amber-600 dark:text-amber-400" />
          <span>{t('chat.handoff.statusTimeout')}</span>
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)]">
          {status}
        </span>
      );
  }
};
