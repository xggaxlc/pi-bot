import React, { useState } from 'react';
import { AlertCircle, ChevronDown, History, RefreshCw } from 'lucide-react';
import { cn } from '../../lib/utils';
import type { Topic } from '../../types';
import { useI18n } from '../../lib/i18n';

export interface TopicsPanelData {
  /** 已加载的话题，服务端分页后是**新→旧**顺序（第一页最新）。 */
  topics: Topic[];
  /** 服务端扫到上限就停了：更早的话题根本没返回。 */
  truncated: boolean;
  loading: boolean;
  /** 是否已经拉取过当前会话的话题列表（懒加载前不误显 `0`）。 */
  loaded?: boolean;
  error: string;
  /** 服务端扫到的**全部**话题数（不是已加载条数）；`0` = 还没拿到。 */
  total?: number;
  /** 还有更老的话题可翻（`nextCursor` 不为空）。 */
  hasMore?: boolean;
  /** 「加载更多」在途。 */
  loadingMore?: boolean;
  /** 搜索关键词（空串 = 全部）。 */
  query?: string;
  onOpen?: () => void;
  onReload: () => void;
  onLoadMore?: () => void;
  onSearch?: (query: string) => void;
  onOpenTopic: (topic: Topic) => void;
}

interface TopicListProps extends TopicsPanelData {
  /** 折叠状态由内部持有：面板和侧边栏都不需要关心。 */
  defaultOpen?: boolean;
}

/** 先渲染 20 条，剩下的点「显示更多」；话题数一般远小于这个量级。 */
const INITIAL_ROWS = 20;

/** `MM-DD HH:mm`；`startedAt` 为 null（老数据没时间戳）时不显示，别编 1970。 */
const stampOf = (ts: number | null): string | null => {
  if (!ts || ts <= 0) return null;
  const date = new Date(ts);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/**
 * 「历史话题」列表。与位置无关的展示组件：数据只有一个来源（App 拉一次），
 * 主窗口不再画 reset 分隔线（M5-3a），话题分段只能从这里进。只读，点非当前话题打开只读查看器。
 */
export const TopicList: React.FC<TopicListProps> = ({
  topics,
  truncated,
  loading,
  loaded = true,
  error,
  onOpen,
  onReload,
  onOpenTopic,
  defaultOpen = false,
}) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const [rowLimit, setRowLimit] = useState(INITIAL_ROWS);
  const shown = topics.slice(0, rowLimit);

  return (
    <div className="min-w-0 overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      <button
        type="button"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) onOpen?.();
        }}
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-1.5 px-2.5 py-2 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
      >
        <History className="h-3 w-3 flex-shrink-0 text-[var(--text-muted)]" />
        <span className="min-w-0 flex-1 truncate text-left font-medium">{t('sidebar.topics.title')}</span>
        {(loaded || topics.length > 0) && (
          <span className="flex-shrink-0 rounded-full bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--text-secondary)]">
            {topics.length}
          </span>
        )}
        <ChevronDown
          className={cn('h-3 w-3 flex-shrink-0 text-[var(--text-muted)] transition-transform', open && 'rotate-180')}
        />
      </button>

      {open && (
        <div className="space-y-0.5 border-t border-[var(--border-subtle)] px-1 py-1">
          {loading && topics.length === 0 ? (
            <div className="space-y-1 px-1 py-1">
              {[0, 1, 2].map((row) => (
                <div key={row} className="h-8 animate-pulse rounded-[var(--radius-sm)] bg-[var(--bg-surface-2)]" />
              ))}
            </div>
          ) : error ? (
            <div className="flex min-w-0 flex-col items-start gap-1 px-1.5 py-1.5 text-[10.5px] text-rose-600 dark:text-rose-400">
              <span className="inline-flex min-w-0 items-center gap-1">
                <AlertCircle className="h-3 w-3 flex-shrink-0" />
                {t('sidebar.topics.loadFailed')}
              </span>
              <button
                type="button"
                onClick={onReload}
                className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <RefreshCw className="h-2.5 w-2.5" />
                {t('common.retry')}
              </button>
            </div>
          ) : shown.length === 0 ? (
            <p className="px-1.5 py-2 text-center text-[10.5px] text-[var(--text-muted)]">{t('sidebar.topics.empty')}</p>
          ) : (
            <>
              {shown.map((topic) => {
                const stamp = stampOf(topic.startedAt);
                return (
                  <button
                    key={topic.id}
                    type="button"
                    disabled={topic.isCurrent}
                    onClick={() => {
                      if (!topic.isCurrent) onOpenTopic(topic);
                    }}
                    title={topic.preview || t('sidebar.topics.fallbackTitle', { index: topic.index })}
                    className={cn(
                      'flex w-full min-w-0 flex-col gap-0.5 rounded-[var(--radius-sm)] px-1.5 py-1 text-left text-[11px] transition-colors',
                      topic.isCurrent
                        ? 'cursor-default bg-[var(--accent-brand-soft)] text-[var(--text-secondary)]'
                        : 'cursor-pointer text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    <span className="flex w-full min-w-0 items-center gap-1">
                      <span className="flex-shrink-0 font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                        #{topic.index}
                      </span>
                      {topic.isCurrent && (
                        <span className="flex-shrink-0 rounded-full bg-[var(--accent-brand-soft)] px-1.5 py-px text-[9px] font-medium text-[var(--accent-brand)]">
                          {t('sidebar.topics.current')}
                        </span>
                      )}
                      {stamp && (
                        <span className="flex-shrink-0 text-[9.5px] tabular-nums text-[var(--text-muted)]">{stamp}</span>
                      )}
                      <span className="ml-auto flex-shrink-0 text-[9.5px] tabular-nums text-[var(--text-muted)]">
                        {t('sidebar.topics.count', { count: topic.entryCount })}
                      </span>
                    </span>
                    <span className="w-full min-w-0 truncate text-[10.5px] text-[var(--text-secondary)]">
                      {topic.preview || t('sidebar.topics.noPreview')}
                    </span>
                  </button>
                );
              })}

              {topics.length > rowLimit && (
                <button
                  type="button"
                  onClick={() => setRowLimit(topics.length)}
                  className="w-full rounded-[var(--radius-sm)] px-1.5 py-1 text-left text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  {t('sidebar.topics.showMore', { remaining: topics.length - rowLimit })}
                </button>
              )}

              {truncated && <p className="px-1.5 py-1 text-[10px] text-[var(--text-muted)]">{t('sidebar.topics.truncated')}</p>}
            </>
          )}
        </div>
      )}
    </div>
  );
};
