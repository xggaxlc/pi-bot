import React from 'react';
import { PanelLeftClose, PanelLeftOpen, Search, X } from 'lucide-react';
import { PiBotLogo } from '../../components/PiBotLogo';
import { useI18n } from '../../lib/i18n';
import { Hint } from '../../components/Tooltip';
import { cn } from '../../lib/utils';
import { Kbd } from '../../ui/Kbd';
import { SegmentedControl } from '../../ui/SegmentedControl';
import type { SidebarViewMode } from './sidebarActivity';

interface SidebarHeaderProps {
  visibleBotCount: number;
  desktopCollapsed: boolean;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  onToggleDesktopCollapse: () => void;
  onTriggerCommandPalette: () => void;
  onCloseMobile?: () => void;
  viewMode?: SidebarViewMode;
  onChangeViewMode?: (mode: SidebarViewMode) => void;
  attentionCount?: number;
  runningCount?: number;
}

const formatHeaderCount = (count: number): string => (count > 99 ? '99+' : String(count));

export const SidebarHeader: React.FC<SidebarHeaderProps> = ({
  visibleBotCount,
  desktopCollapsed,
  searchQuery,
  onSearchChange,
  onToggleDesktopCollapse,
  onTriggerCommandPalette,
  onCloseMobile,
  viewMode = 'all',
  onChangeViewMode,
  attentionCount = 0,
  runningCount = 0,
}) => {
  const { t } = useI18n();
  const activityTitle =
    attentionCount > 0
      ? t('sidebar.view.activityTitleAttention', { count: attentionCount })
      : runningCount > 0
        ? t('sidebar.view.activityTitleRunning', { count: runningCount })
        : t('sidebar.view.activityTitleIdle');
  return (
  <>
    {/* 顶部品牌栏 */}
    <div
      className={cn(
        'px-3 pt-[calc(0.75rem_+_env(safe-area-inset-top,0px))] pb-2.5 md:h-12 md:py-0 flex items-center border-b border-[var(--border-subtle)]',
        desktopCollapsed ? 'md:justify-center md:px-2' : 'justify-between',
      )}
    >
      <div className={cn('flex items-center gap-2 min-w-0', desktopCollapsed && 'md:hidden')}>
        <PiBotLogo size={22} className="flex-shrink-0" />
        <span className="font-semibold text-sm tracking-tight text-[var(--text-primary)] truncate">
          Pi-Bot
        </span>
        <span className="text-[11px] font-mono text-[var(--text-muted)] tabular-nums">
          {visibleBotCount}
        </span>
      </div>

      <div className="flex items-center gap-1">
        {!desktopCollapsed && (
          <Hint label={t('sidebar.header.paletteHint')}>
            <button
              type="button"
              onClick={onTriggerCommandPalette}
              aria-label={t('sidebar.header.paletteAria')}
              className="hidden md:inline-flex items-center gap-1 px-1.5 py-1 rounded-[var(--radius-sm)] text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              <Kbd className="border-0 bg-transparent px-0 py-0 shadow-none text-[var(--text-muted)]">⌘K</Kbd>
            </button>
          </Hint>
        )}

        <Hint label={desktopCollapsed ? t('sidebar.header.expand') : t('sidebar.header.collapseRail')}>
          <button
            type="button"
            onClick={onToggleDesktopCollapse}
            aria-label={desktopCollapsed ? t('sidebar.header.expand') : t('sidebar.header.collapse')}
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
            aria-label={t('sidebar.header.close')}
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>
    </div>

    {/* 搜索过滤条与视图切换（展开态显示） */}
    {!desktopCollapsed && (
      <div className="px-2.5 pt-2.5 pb-1 space-y-2">
        <div className="relative flex items-center">
          <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={t('sidebar.header.filterPlaceholder')}
            aria-label={t('sidebar.header.filterAria')}
            className="w-full h-8 pl-8 pr-7 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--border-strong)] focus:bg-[var(--bg-elevated)] transition-colors"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => onSearchChange('')}
              aria-label={t('sidebar.header.clearFilter')}
              className="absolute right-2 p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>

        {onChangeViewMode && (
          <div data-sidebar-view-switch={viewMode}>
            <SegmentedControl<SidebarViewMode>
              value={viewMode}
              onChange={onChangeViewMode}
              size="xs"
              fullWidth
              allowReselect={Boolean(searchQuery)}
              aria-label={t('sidebar.view.ariaLabel')}
              options={[
                { value: 'all', label: t('sidebar.view.all') },
                {
                  value: 'activity',
                  title: activityTitle,
                  ariaLabel: activityTitle,
                  label: (
                    <span className="inline-flex items-center justify-center gap-1.5 min-w-0">
                      <span>{t('sidebar.view.activity')}</span>
                      {attentionCount > 0 ? (
                        <span
                          data-sidebar-view-badge="attention"
                          aria-hidden="true"
                          className="min-w-[16px] h-[16px] px-1 rounded-full bg-rose-500 text-white text-[10px] font-semibold leading-[16px] text-center tabular-nums shrink-0"
                        >
                          {formatHeaderCount(attentionCount)}
                        </span>
                      ) : runningCount > 0 ? (
                        <span
                          data-sidebar-view-badge="running"
                          aria-hidden="true"
                          className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums shrink-0"
                        >
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 motion-safe:animate-pulse" />
                          <span>{formatHeaderCount(runningCount)}</span>
                        </span>
                      ) : null}
                    </span>
                  ),
                },
              ]}
            />
          </div>
        )}
      </div>
    )}
  </>
  );
};
