import React from 'react';
import { BookOpen, FileText, History, Plus } from 'lucide-react';
import type { MemoryScope } from '../../../lib/api';
import { Button } from '../../../ui/Button';
import { cn, type ModalTab } from './memoryHelpers';
import { useI18n } from '../../../lib/i18n';

interface MemoryCapacityTabsProps {
  scope: MemoryScope;
  used: number;
  limit: number;
  pct: number;
  nearCap: boolean;
  entriesCount: number;
  topicsCount: number;
  historyCount: number;
  tab: ModalTab;
  rawMode: boolean;
  onTabChange: (tab: ModalTab) => void;
  onToggleRawMode: () => void;
  onStartAddEntry: () => void;
}

export const MemoryCapacityTabs: React.FC<MemoryCapacityTabsProps> = ({
  scope,
  used,
  limit,
  pct,
  nearCap,
  entriesCount,
  topicsCount,
  historyCount,
  tab,
  rawMode,
  onTabChange,
  onToggleRawMode,
  onStartAddEntry,
}) => {
  const { t } = useI18n();
  return (
  <div className="px-3.5 sm:px-5 pt-3 pb-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] space-y-2.5 shrink-0">
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-1.5 sm:gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          <span className="font-medium text-[var(--text-primary)]">
            {scope === 'bot' ? t('dialogs.memory.scopeBot') : t('dialogs.memory.scopeUser')}
          </span>
          {nearCap && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/25">
              <span>{t('dialogs.memory.capWarn')}</span>
            </span>
          )}
        </div>
        <div className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
          <span className="font-semibold text-[var(--text-primary)]">{used}</span>
          <span className="text-[var(--text-muted)] mx-0.5">/</span>
          <span>{limit} {t('dialogs.memory.chars')}</span>
          <span className="text-[var(--text-muted)] ml-1">({pct}%)</span>
          <span className="text-[var(--border-strong)] mx-1.5">·</span>
          <span>{t('dialogs.memory.entriesCount', { count: entriesCount })}</span>
          <span className="text-[var(--border-strong)] mx-1.5">·</span>
          <span>{t('dialogs.memory.topicsCount', { count: topicsCount })}</span>
        </div>
      </div>

      <div className="h-1.5 w-full bg-[var(--bg-surface-2)] rounded-full overflow-hidden">
        <div
          className={cn('h-full rounded-full transition-all', nearCap ? 'bg-amber-500' : 'bg-[var(--accent-brand)]')}
          style={{ width: `${Math.max(pct, used > 0 ? 2 : 0)}%` }}
        />
      </div>
    </div>

    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 sm:gap-2">
      <div className="flex items-center gap-1 overflow-x-auto no-scrollbar -mx-3.5 px-3.5 sm:mx-0 sm:px-0">
        <button
          type="button"
          onClick={() => onTabChange('entries')}
          className={cn(
            'inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-2 text-xs font-medium border-b-2 transition-colors cursor-pointer tabular-nums whitespace-nowrap shrink-0',
            tab === 'entries'
              ? 'border-[var(--accent-brand)] text-[var(--text-primary)]'
              : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]',
          )}
        >
          <BookOpen className="size-3.5" />
          <span>{t('dialogs.memory.tabEntries', { count: entriesCount })}</span>
        </button>
        <button
          type="button"
          onClick={() => onTabChange('topics')}
          className={cn(
            'inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-2 text-xs font-medium border-b-2 transition-colors cursor-pointer tabular-nums whitespace-nowrap shrink-0',
            tab === 'topics'
              ? 'border-[var(--accent-brand)] text-[var(--text-primary)]'
              : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]',
          )}
        >
          <FileText className="size-3.5" />
          <span>{t('dialogs.memory.tabTopics', { count: topicsCount })}</span>
        </button>
        <button
          type="button"
          onClick={() => onTabChange('history')}
          className={cn(
            'inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-2 text-xs font-medium border-b-2 transition-colors cursor-pointer tabular-nums whitespace-nowrap shrink-0',
            tab === 'history'
              ? 'border-[var(--accent-brand)] text-[var(--text-primary)]'
              : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]',
          )}
        >
          <History className="size-3.5" />
          <span>{t('dialogs.memory.tabHistory', { count: historyCount })}</span>
        </button>
      </div>

      {tab === 'entries' && (
        <div className="flex items-center justify-end gap-1.5 pb-2 sm:pb-1.5 shrink-0">
          {rawMode ? (
            <Button variant="outline" size="xs" onClick={onToggleRawMode}>
              <span>{t('dialogs.memory.backToCards')}</span>
            </Button>
          ) : (
            <Button variant="primary" size="xs" onClick={onStartAddEntry}>
              <Plus className="size-3" />
              <span>{t('dialogs.memory.addMemory')}</span>
            </Button>
          )}
        </div>
      )}
    </div>
  </div>
  );
};
