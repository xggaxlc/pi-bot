import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, ChevronDown, History, RefreshCw, Search, X } from 'lucide-react';
import type { Topic } from '../../types';
import type { TopicsPanelData } from '../sidebar/TopicList';
import { InspectorSection, readInspectorSectionOpen } from './InspectorSection';
import { useI18n } from '../../lib/i18n';

interface TopicsSectionProps {
  topicsPanel?: TopicsPanelData;
  onOpenTopic: (topic: Topic) => void;
}

const stampOf = (ts: number | null): string | null => {
  if (!ts || ts <= 0) return null;
  const date = new Date(ts);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

export const TopicsSection: React.FC<TopicsSectionProps> = ({
  topicsPanel,
  onOpenTopic,
}) => {
  const { t } = useI18n();
  const onOpen = topicsPanel?.onOpen;
  useEffect(() => {
    if (readInspectorSectionOpen('topics', false)) {
      onOpen?.();
    }
  }, [onOpen]);

  if (!topicsPanel) return null;

  const {
    topics,
    truncated,
    loading,
    loaded = true,
    error,
    onReload,
    total = 0,
    hasMore = false,
    loadingMore = false,
    onLoadMore,
    query = '',
    onSearch,
  } = topicsPanel;
  const [draftQuery, setDraftQuery] = useState(query);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setDraftQuery(query);
  }, [query]);

  useEffect(
    () => () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    },
    [],
  );

  const scheduleSearch = (nextValue: string) => {
    setDraftQuery(nextValue);
    if (!onSearch) return;
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    searchTimerRef.current = setTimeout(() => {
      onSearch(nextValue);
    }, 200);
  };

  const clearSearch = () => {
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    setDraftQuery('');
    onSearch?.('');
  };

  const currentTopic = topics.find((topic) => topic.isCurrent);
  const collapsedSummaryText = currentTopic
    ? `${t('ws.topics.currentIndex', { index: currentTopic.index })}${currentTopic.preview ? ` · ${currentTopic.preview}` : ''}`
    : t('ws.topics.archiveSubtitle');
  // 角标显示服务端扫到的**真实总数**，不是已加载条数：分页之后 `topics.length` 只是翻到哪儿了。
  const totalCount = total > 0 ? total : topics.length;
  const hasSearchQuery = Boolean(query.trim() || draftQuery.trim());

  return (
    <InspectorSection
      id="topics"
      icon={History}
      title={t('ws.topics.title')}
      subtitle={t('ws.topics.archiveSubtitle')}
      collapsedSummary={collapsedSummaryText}
      badge={
        loaded || topics.length > 0 ? (
          <span className="text-[11px] text-[var(--text-muted)] font-mono tabular-nums whitespace-nowrap shrink-0">
            {totalCount}
          </span>
        ) : undefined
      }
      defaultOpen={false}
      onOpenChange={(next) => {
        if (next) onOpen?.();
      }}
    >
      <div className="space-y-1.5">
        {onSearch && (
          <div className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2 h-3 w-3 text-[var(--text-muted)]" />
            <input
              type="text"
              value={draftQuery}
              onChange={(e) => scheduleSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
                  onSearch(draftQuery);
                } else if (e.key === 'Escape' && draftQuery) {
                  clearSearch();
                }
              }}
              placeholder={t('ws.topics.searchPlaceholder')}
              aria-label={t('ws.topics.searchAria')}
              data-testid="topics-search-input"
              className="w-full rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 pl-6 pr-6 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-brand)] focus:outline-none"
            />
            {draftQuery && (
              <button
                type="button"
                onClick={clearSearch}
                aria-label={t('ws.topics.clearSearchAria')}
                className="absolute right-1.5 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        )}
        {loading && topics.length === 0 ? (
          <div className="space-y-1 py-1">
            {[0, 1, 2].map((row) => (
              <div key={row} className="h-9 animate-pulse rounded-[var(--radius-md)] bg-[var(--bg-surface-2)]" />
            ))}
          </div>
        ) : error ? (
          <div className="flex flex-col items-start gap-1.5 py-2 text-[11px] text-rose-600 dark:text-rose-400">
            <span className="inline-flex items-center gap-1 font-medium">
              <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
              {t('ws.topics.loadError')}
            </span>
            <button
              type="button"
              onClick={onReload}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              {t('common.retry')}
            </button>
          </div>
        ) : topics.length === 0 ? (
          <p className="py-3 text-center text-xs text-[var(--text-muted)]">
            {hasSearchQuery ? t('ws.topics.noMatch') : t('ws.topics.empty')}
          </p>
        ) : (
          <div className="space-y-1 max-h-64 overflow-y-auto pr-0.5">
            {topics.map((topic) => {
              const stamp = stampOf(topic.startedAt);
              return (
                <button
                  key={topic.id}
                  type="button"
                  disabled={topic.isCurrent}
                  onClick={() => {
                    if (!topic.isCurrent) onOpenTopic(topic);
                  }}
                  title={topic.preview || t('ws.topics.topicIndex', { index: topic.index })}
                  className={`flex w-full min-w-0 flex-col gap-0.5 rounded-[var(--radius-sm)] p-2 text-left text-xs transition-colors ${
                    topic.isCurrent
                      ? 'cursor-default bg-[var(--accent-brand-soft)] border border-[var(--border-user-bubble,var(--accent-brand))] text-[var(--text-secondary)]'
                      : 'cursor-pointer border border-transparent hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)]'
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-1">
                    <span className="flex items-center gap-1.5">
                      <span
                        className={`font-mono text-[10px] font-semibold ${
                          topic.isCurrent ? 'text-[var(--text-secondary)]' : 'text-[var(--text-muted)]'
                        }`}
                      >
                        #{topic.index}
                      </span>
                      {topic.isCurrent && (
                        <span className="text-[10.5px] font-medium text-[var(--accent-brand)] whitespace-nowrap shrink-0">
                          {t('ws.topics.currentBadge')}
                        </span>
                      )}
                    </span>
                    <span
                      className={`text-[10px] ${
                        topic.isCurrent ? 'text-[var(--text-secondary)]' : 'text-[var(--text-muted)]'
                      }`}
                    >
                      {t('ws.topics.msgUnit', { count: topic.entryCount })}{stamp ? ` · ${stamp}` : ''}
                    </span>
                  </div>

                  <p className="mt-0.5 text-[11px] text-[var(--text-secondary)] line-clamp-1 leading-snug">
                    {topic.preview || t('ws.topics.noPreview')}
                  </p>
                </button>
              );
            })}

            {hasMore ? (
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => onLoadMore?.()}
                className="mt-0.5 inline-flex w-full items-center justify-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] px-2 py-1.5 text-[10.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-default disabled:opacity-60 cursor-pointer"
              >
                <ChevronDown className={`h-3 w-3 ${loadingMore ? 'animate-pulse' : ''}`} />
                {loadingMore ? t('ws.topics.loadingMore') : t('ws.topics.loadMoreCount', { shown: topics.length, total: totalCount })}
              </button>
            ) : topics.length > 1 ? (
              <p className="px-1 pt-1 text-center text-[10.5px] text-[var(--text-muted)]">
                {t('ws.topics.totalBadge', { total: totalCount })}
              </p>
            ) : null}

            {truncated && (
              <p className="px-1 pt-1 text-center text-[9.5px] text-[var(--text-muted)]">{t('ws.topics.truncatedHint')}</p>
            )}
          </div>
        )}
      </div>
    </InspectorSection>
  );
};
