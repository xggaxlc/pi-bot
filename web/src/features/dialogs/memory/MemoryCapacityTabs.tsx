import React from 'react';
import { BookOpen, Code2, FileText, History, Plus } from 'lucide-react';
import type { MemoryScope } from '../../../lib/api';
import { Button } from '../../../ui/Button';
import { cn, type ModalTab } from './memoryHelpers';

interface MemoryCapacityTabsProps {
  scope: MemoryScope;
  botName: string;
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
  botName,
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
            {scope === 'bot' ? `MEMORY.md（${botName} 独享）` : 'USER.md（全部 Bot 共享）'}
          </span>
          {nearCap && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/25">
              <span>≥ 80% 警戒线：优先合并或下沉至 L3 主题</span>
            </span>
          )}
        </div>
        <div className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
          <span className="font-semibold text-[var(--text-primary)]">{used}</span>
          <span className="text-[var(--text-muted)] mx-0.5">/</span>
          <span>{limit} 字符</span>
          <span className="text-[var(--text-muted)] ml-1">({pct}%)</span>
          <span className="text-[var(--border-strong)] mx-1.5">·</span>
          <span>{entriesCount} 条事实</span>
          <span className="text-[var(--border-strong)] mx-1.5">·</span>
          <span>{topicsCount} 篇 L3 主题</span>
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
          <span>L1 事实条目 ({entriesCount})</span>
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
          <span>L3 主题文件 ({topicsCount})</span>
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
          <Button
            variant={rawMode ? 'primary' : 'outline'}
            size="xs"
            onClick={onToggleRawMode}
          >
            <Code2 className="size-3" />
            <span>{rawMode ? '返回卡片视图' : '整篇编辑'}</span>
          </Button>
          {!rawMode && (
            <Button variant="primary" size="xs" onClick={onStartAddEntry}>
              <Plus className="size-3" />
              <span>新增条目</span>
            </Button>
          )}
        </div>
      )}
    </div>
  </div>
);
