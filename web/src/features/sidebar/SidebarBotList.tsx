import React from 'react';
import { ChevronDown, Pin } from 'lucide-react';
import { cn } from '../../lib/utils';
import type { BotConfig, BotGroup } from '../../types';
import { SidebarGroupRow } from './SidebarGroupRow';
import { sumUnread } from './sidebarHelpers';

interface SidebarBotListProps {
  normalizedQuery: string;
  filteredBots: BotConfig[];
  pinnedBots: BotConfig[];
  sortedGroups: BotGroup[];
  groupMap: Map<string, BotConfig[]>;
  ungroupedBots: BotConfig[];
  hiddenBots: BotConfig[];
  showHidden: boolean;
  onToggleShowHidden: () => void;
  unreadByBot: Record<string, number>;
  activeBotId: string | null;
  isGroupCollapsed: (groupId: string) => boolean;
  onToggleGroup: (groupId: string) => void;
  onToggleGroupPin: (groupId: string, pinned: boolean) => Promise<void> | void;
  onRenameGroup?: (group: BotGroup) => void;
  onDeleteGroup?: (group: BotGroup) => void;
  renderBotItem: (bot: BotConfig) => React.ReactNode;
}

export const SidebarBotList: React.FC<SidebarBotListProps> = ({
  normalizedQuery,
  filteredBots,
  pinnedBots,
  sortedGroups,
  groupMap,
  ungroupedBots,
  hiddenBots,
  showHidden,
  onToggleShowHidden,
  unreadByBot,
  activeBotId,
  isGroupCollapsed,
  onToggleGroup,
  onToggleGroupPin,
  onRenameGroup,
  onDeleteGroup,
  renderBotItem,
}) => (
  <div className="flex-1 overflow-y-auto px-2 py-2.5 space-y-4">
    {normalizedQuery ? (
      <div className="space-y-1">
        <div className="px-2.5 py-1 text-[11px] font-semibold text-[var(--text-muted)] flex items-center justify-between">
          <span>搜索结果</span>
          <span className="text-[10px] font-normal tabular-nums">{filteredBots.length}</span>
        </div>
        {filteredBots.length === 0 ? (
          <p className="px-3 py-6 text-center text-xs text-[var(--text-muted)]">
            没有匹配的智能体
          </p>
        ) : (
          <div className="space-y-0.5">{filteredBots.map((bot) => renderBotItem(bot))}</div>
        )}
      </div>
    ) : (
      <>
        {pinnedBots.length > 0 && (
          <div className="space-y-1">
            <div className="px-2 py-1 text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider flex items-center justify-between">
              <span className="flex items-center gap-1.5">
                <Pin className="w-3 h-3 text-amber-500 fill-amber-500" />
                <span>置顶</span>
              </span>
              <span className="text-[10px] font-normal tabular-nums">{pinnedBots.length}</span>
            </div>
            <div className="space-y-0.5">{pinnedBots.map((bot) => renderBotItem(bot))}</div>
          </div>
        )}

        {sortedGroups.map((group) => {
          const groupBots = groupMap.get(group.id) || groupMap.get(group.name) || [];
          return (
            <SidebarGroupRow
              key={group.id}
              group={group}
              botCount={groupBots.length}
              groupUnread={sumUnread(groupBots, unreadByBot, activeBotId)}
              isCollapsed={isGroupCollapsed(group.id)}
              onToggleCollapse={() => onToggleGroup(group.id)}
              onTogglePin={() => void onToggleGroupPin(group.id, !group.pinned)}
              onRename={onRenameGroup ? () => onRenameGroup(group) : undefined}
              onDelete={onDeleteGroup ? () => onDeleteGroup(group) : undefined}
            >
              {groupBots.map((bot) => renderBotItem(bot))}
            </SidebarGroupRow>
          );
        })}

        {ungroupedBots.length > 0 && (
          <div className="space-y-1">
            <div className="px-2 py-1 text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider flex items-center justify-between">
              <span>全部智能体</span>
              <span className="text-[10px] font-normal tabular-nums">{ungroupedBots.length}</span>
            </div>
            <div className="space-y-0.5">{ungroupedBots.map((bot) => renderBotItem(bot))}</div>
          </div>
        )}

        {hiddenBots.length > 0 && (
          <div className="pt-1">
            <button
              type="button"
              onClick={onToggleShowHidden}
              className="w-full flex items-center justify-between px-2.5 py-1 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            >
              <span>已隐藏 ({hiddenBots.length})</span>
              <ChevronDown
                className={cn('w-3.5 h-3.5 transition-transform', showHidden && 'rotate-180')}
              />
            </button>
            {showHidden && <div className="space-y-0.5 mt-1">{hiddenBots.map((bot) => renderBotItem(bot))}</div>}
          </div>
        )}
      </>
    )}
  </div>
);
