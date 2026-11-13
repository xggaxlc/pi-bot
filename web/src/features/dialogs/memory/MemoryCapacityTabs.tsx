import React from 'react';
import { BookOpen, Code2, FileText, History, Plus } from 'lucide-react';
import type { MemoryScope } from '../../../lib/api';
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
  <div className="px-3.5 sm:px-5 pt-3 pb-0 border-b border-zinc-100 bg-zinc-50/50 space-y-2.5 shrink-0">
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-1.5 sm:gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          <span className="font-medium text-zinc-700">
            {scope === 'bot' ? `MEMORY.md（${botName} 独享）` : 'USER.md（全部 Bot 共享）'}
          </span>
          {nearCap && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-amber-50 text-amber-700 border border-amber-200/80">
              <span>≥ 80% 警戒线：优先合并或下沉至 L3 主题</span>
            </span>
          )}
        </div>
        <div className="font-mono text-[11px] text-zinc-600 tabular-nums">
          <span className="font-semibold text-zinc-900">{used}</span>
          <span className="text-zinc-400 mx-0.5">/</span>
          <span>{limit} 字符</span>
          <span className="text-zinc-400 ml-1">({pct}%)</span>
          <span className="text-zinc-300 mx-1.5">·</span>
          <span>{entriesCount} 条事实</span>
          <span className="text-zinc-300 mx-1.5">·</span>
          <span>{topicsCount} 篇 L3 主题</span>
        </div>
      </div>

      <div className="h-1.5 w-full bg-zinc-200/70 rounded-full overflow-hidden">
        <div
          className={cn('h-full rounded-full', nearCap ? 'bg-amber-500' : 'bg-emerald-500')}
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
              ? 'border-zinc-900 text-zinc-900'
              : 'border-transparent text-zinc-500 hover:text-zinc-800',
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
              ? 'border-zinc-900 text-zinc-900'
              : 'border-transparent text-zinc-500 hover:text-zinc-800',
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
              ? 'border-zinc-900 text-zinc-900'
              : 'border-transparent text-zinc-500 hover:text-zinc-800',
          )}
        >
          <History className="size-3.5" />
          <span>变更记录 ({historyCount})</span>
        </button>
      </div>

      {tab === 'entries' && (
        <div className="flex items-center justify-end gap-1.5 pb-2 sm:pb-1.5 shrink-0">
          <button
            type="button"
            onClick={onToggleRawMode}
            className={cn(
              'inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium border transition-colors cursor-pointer',
              rawMode
                ? 'bg-zinc-900 text-white border-zinc-900'
                : 'bg-white text-zinc-600 border-zinc-200 hover:text-zinc-900 hover:bg-zinc-50',
            )}
          >
            <Code2 className="size-3" />
            <span>{rawMode ? '返回卡片视图' : '整篇编辑'}</span>
          </button>
          {!rawMode && (
            <button
              type="button"
              onClick={onStartAddEntry}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium bg-zinc-900 text-white hover:bg-zinc-800 transition-colors cursor-pointer"
            >
              <Plus className="size-3" />
              <span>新增条目</span>
            </button>
          )}
        </div>
      )}
    </div>
  </div>
);
