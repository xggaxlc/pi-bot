import React from 'react';
import { ChevronDown, Loader2 } from 'lucide-react';
import { WORK_HISTORY_PAGE_SIZE } from '../../types';
import { useI18n } from '../../lib/i18n';

export interface WorkHistoryArchiveProps<T> {
  label: string;
  items: readonly T[];
  archivedCount: number;
  open: boolean;
  onToggle: () => void;
  renderCard: (item: T) => React.ReactNode;
  hasMore: boolean;
  loadingMore: boolean;
  loadMoreError: string | null;
  onLoadMore: () => void;
  testIdPrefix: 'subagent' | 'collab' | 'swarm';
}

export function WorkHistoryArchive<T>({
  label,
  items,
  archivedCount,
  open,
  onToggle,
  renderCard,
  hasMore,
  loadingMore,
  loadMoreError,
  onLoadMore,
  testIdPrefix,
}: WorkHistoryArchiveProps<T>) {
  const { t } = useI18n();
  if (archivedCount <= 0 && items.length <= 0) return null;

  const remaining = Math.max(0, archivedCount - items.length);
  const shownAll = !hasMore && items.length > WORK_HISTORY_PAGE_SIZE;

  return (
    <div className="pt-1.5 border-t border-[var(--border-subtle)]">
      <button
        type="button"
        data-testid={`${testIdPrefix}-history-toggle`}
        aria-expanded={open}
        onClick={onToggle}
        className="flex items-center justify-between w-full text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] py-0.5 transition-colors cursor-pointer select-none"
      >
        <span className="flex items-center gap-1 font-medium whitespace-nowrap shrink-0">
          {label}
          <span className="text-[var(--text-muted)] font-normal">{t('ws.archive.count', { count: archivedCount })}</span>
        </span>
        <ChevronDown
          className={`w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 transition-transform ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open && (
        <div
          data-testid={`${testIdPrefix}-history-list`}
          className="mt-2 space-y-2 max-h-64 overflow-y-auto pr-1 animate-in fade-in duration-150"
        >
          {items.map((item) => renderCard(item))}

          {loadMoreError && (
            <div
              data-testid={`${testIdPrefix}-load-more-error`}
              className="text-[10.5px] text-rose-600 dark:text-rose-400 px-1 break-words"
            >
              {t('ws.archive.loadFailed', { error: loadMoreError })}
            </div>
          )}

          {hasMore && (
            <button
              type="button"
              data-testid={`${testIdPrefix}-load-more`}
              disabled={loadingMore}
              onClick={onLoadMore}
              className="w-full py-1.5 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] hover:border-[var(--border-strong)] text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
            >
              {loadingMore && <Loader2 className="w-3 h-3 animate-spin shrink-0" />}
              <span>
                {loadingMore
                  ? t('ws.archive.loadingOlder')
                  : loadMoreError
                    ? t('ws.archive.retryMore', { rem: remaining > 0 ? t('ws.archive.remParen', { rem: remaining }) : '' })
                    : remaining > 0
                      ? t('ws.archive.loadMoreRem', { rem: t('ws.archive.remParen', { rem: remaining }) })
                      : t('ws.archive.loadMore')}
              </span>
            </button>
          )}

          {shownAll && (
            <div
              data-testid={`${testIdPrefix}-history-all-loaded`}
              className="text-[10.5px] text-[var(--text-muted)] text-center py-1"
            >
              {t('ws.archive.allLoaded', { count: items.length })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
