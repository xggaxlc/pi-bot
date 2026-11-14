import React from 'react';
import { BookOpen, FileText, History, Plus } from 'lucide-react';
import type { MemoryScope } from '../../../lib/api';
import { Button } from '../../../ui/Button';
import { cn, type ModalTab } from './memoryHelpers';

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
}) => (
  <div className="px-3.5 sm:px-5 pt-3 pb-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] space-y-2.5 shrink-0">
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-1.5 sm:gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          <span className="font-medium text-[var(--text-primary)]">
            {scope === 'bot' ? '常用记忆（当前 Bot 独享）' : '全局偏好（所有 Bot 共享）'}
          </span>
          {nearCap && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/25">
              <span>容量快满了，建议合并相似条目或移入专题笔记</span>
            </span>
          )}
        </div>
        <div className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
          <span className="font-semibold text-[var(--text-primary)]">{used}</span>
          <span className="text-[var(--text-muted)] mx-0.5">/</span>
          <span>{limit} 字符</span>
          <span className="text-[var(--text-muted)] ml-1">({pct}%)</span>
          <span className="text-[var(--border-strong)] mx-1.5">·</span>
          <span>{entriesCount} 条</span>
          <span className="text-[var(--border-strong)] mx-1.5">·</span>
          <span>{topicsCount} 篇专题</span>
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
          <span>核心记忆 ({entriesCount})</span>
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
          <span>专题笔记 ({topicsCount})</span>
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
          <span>变更记录 ({historyCount})</span>
        </button>
      </div>

      {tab === 'entries' && (
        <div className="flex items-center justify-end gap-1.5 pb-2 sm:pb-1.5 shrink-0">
          {rawMode ? (
            <Button variant="outline" size="xs" onClick={onToggleRawMode}>
              <span>返回卡片视图</span>
            </Button>
          ) : (
            <Button variant="primary" size="xs" onClick={onStartAddEntry}>
              <Plus className="size-3" />
              <span>新增记忆</span>
            </Button>
          )}
        </div>
      )}
    </div>
  </div>
);
