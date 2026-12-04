import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, ChevronDown, History, RefreshCw, Search, X } from 'lucide-react';
import type { Topic } from '../../types';
import type { TopicsPanelData } from '../sidebar/TopicList';
import { InspectorSection, readInspectorSectionOpen } from './InspectorSection';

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

  const currentTopic = topics.find((t) => t.isCurrent);
  const collapsedSummaryText = currentTopic
    ? `当前 #${currentTopic.index}${currentTopic.preview ? ` · ${currentTopic.preview}` : ''}`
    : '按「新话题」分段归档';
  // 角标显示服务端扫到的**真实总数**，不是已加载条数：分页之后 `topics.length` 只是翻到哪儿了。
  const totalCount = total > 0 ? total : topics.length;
  const hasSearchQuery = Boolean(query.trim() || draftQuery.trim());

  return (
    <InspectorSection
      id="topics"
      icon={History}
      title="历史话题"
      subtitle="按「新话题」分段归档"
      collapsedSummary={collapsedSummaryText}
      badge={
        loaded || topics.length > 0 ? (
          <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)] font-mono whitespace-nowrap shrink-0">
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
              placeholder="搜索话题或 #序号"
              aria-label="搜索历史话题"
              data-testid="topics-search-input"
              className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 pl-6 pr-6 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-brand)] focus:outline-none"
            />
            {draftQuery && (
              <button
                type="button"
                onClick={clearSearch}
                aria-label="清空话题搜索"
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
              话题列表加载失败
            </span>
            <button
              type="button"
              onClick={onReload}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              重试
            </button>
          </div>
        ) : topics.length === 0 ? (
          <p className="py-3 text-center text-xs text-[var(--text-muted)]">
            {hasSearchQuery ? '没有匹配的历史话题' : '还没有历史话题分段'}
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
                  title={topic.preview || `话题 ${topic.index}`}
                  className={`flex w-full min-w-0 flex-col gap-0.5 rounded-[var(--radius-md)] p-2 text-left text-xs transition-all ${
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
                        <span className="rounded-full bg-[var(--accent-brand-fill,var(--accent-brand))] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--accent-brand-fg)] whitespace-nowrap shrink-0">
                          当前话题
                        </span>
                      )}
                    </span>
                    <span
                      className={`text-[10px] ${
                        topic.isCurrent ? 'text-[var(--text-secondary)]' : 'text-[var(--text-muted)]'
                      }`}
                    >
                      {topic.entryCount} 条{stamp ? ` · ${stamp}` : ''}
                    </span>
                  </div>

                  <p className="mt-0.5 text-[11px] text-[var(--text-secondary)] line-clamp-1 leading-snug">
                    {topic.preview || '（无预览内容）'}
                  </p>
                </button>
              );
            })}

            {hasMore ? (
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => onLoadMore?.()}
                className="mt-0.5 inline-flex w-full items-center justify-center gap-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] px-2 py-1.5 text-[10.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-default disabled:opacity-60 cursor-pointer"
              >
                <ChevronDown className={`h-3 w-3 ${loadingMore ? 'animate-pulse' : ''}`} />
                {loadingMore ? '加载中…' : `加载更多（已显示 ${topics.length} / ${totalCount}）`}
              </button>
            ) : topics.length > 1 ? (
              <p className="px-1 pt-1 text-center text-[9.5px] text-[var(--text-muted)]">
                共 {totalCount} 个话题
              </p>
            ) : null}

            {truncated && (
              <p className="px-1 pt-1 text-center text-[9.5px] text-[var(--text-muted)]">更早的话题未列出</p>
            )}
          </div>
        )}
      </div>
    </InspectorSection>
  );
};
