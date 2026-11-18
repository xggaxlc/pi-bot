import React from 'react';
import { PanelLeftClose, PanelLeftOpen, Search, X } from 'lucide-react';
import { PiBotLogo } from '../../components/PiBotLogo';
import { Hint } from '../../components/Tooltip';
import { cn } from '../../lib/utils';
import { Kbd } from '../../ui/Kbd';

interface SidebarHeaderProps {
  visibleBotCount: number;
  desktopCollapsed: boolean;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  onToggleDesktopCollapse: () => void;
  onTriggerCommandPalette: () => void;
  onCloseMobile?: () => void;
}

export const SidebarHeader: React.FC<SidebarHeaderProps> = ({
  visibleBotCount,
  desktopCollapsed,
  searchQuery,
  onSearchChange,
  onToggleDesktopCollapse,
  onTriggerCommandPalette,
  onCloseMobile,
}) => (
  <>
    {/* 顶部品牌栏 */}
    <div
      className={cn(
        'px-3 pt-[calc(0.75rem_+_env(safe-area-inset-top,0px))] pb-2.5 flex items-center border-b border-[var(--border-subtle)]',
        desktopCollapsed ? 'md:justify-center md:px-2' : 'justify-between',
      )}
    >
      <div className={cn('flex items-center gap-2 min-w-0', desktopCollapsed && 'md:hidden')}>
        <PiBotLogo size={22} className="flex-shrink-0" />
        <span className="font-semibold text-sm tracking-tight text-[var(--text-primary)] truncate">
          Pi-bot
        </span>
        <span className="rounded-full bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)] tabular-nums">
          {visibleBotCount}
        </span>
      </div>

      <div className="flex items-center gap-1">
        {!desktopCollapsed && (
          <Hint label="命令面板 (⌘K)">
            <button
              type="button"
              onClick={onTriggerCommandPalette}
              aria-label="打开命令面板"
              className="hidden md:inline-flex items-center gap-1 px-1.5 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)] transition-colors cursor-pointer"
            >
              <Kbd className="border-0 bg-transparent px-0 py-0 shadow-none">⌘K</Kbd>
            </button>
          </Hint>
        )}

        <Hint label={desktopCollapsed ? '展开侧边栏' : '收起为窄栏'}>
          <button
            type="button"
            onClick={onToggleDesktopCollapse}
            aria-label={desktopCollapsed ? '展开侧边栏' : '收起侧边栏'}
            className="hidden md:inline-flex p-1.5 rounded-[var(--radius-sm)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
          >
            {desktopCollapsed ? (
              <PanelLeftOpen className="w-4 h-4" />
            ) : (
              <PanelLeftClose className="w-4 h-4" />
            )}
          </button>
        </Hint>

        {onCloseMobile && (
          <button
            type="button"
            onClick={onCloseMobile}
            className="md:hidden p-1.5 rounded-[var(--radius-sm)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            aria-label="关闭侧边栏"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>
    </div>

    {/* 搜索过滤条（展开态显示） */}
    {!desktopCollapsed && (
      <div className="px-2.5 pt-2.5 pb-1">
        <div className="relative flex items-center">
          <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="筛选智能体…"
            aria-label="筛选智能体"
            className="w-full h-8 pl-8 pr-7 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--border-strong)] focus:bg-[var(--bg-elevated)] transition-colors"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => onSearchChange('')}
              aria-label="清除筛选"
              className="absolute right-2 p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>
    )}
  </>
);
