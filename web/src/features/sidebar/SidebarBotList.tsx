import React from 'react';
import { ChevronDown, Pin } from 'lucide-react';
import { cn } from '../../lib/utils';
import type { BotConfig, BotGroup } from '../../types';
import { SidebarGroupRow } from './SidebarGroupRow';
import { sumUnread } from './sidebarHelpers';
import type { ActiveSidebarDrag, DropPreview } from './useSidebarDrag';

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
  renderBotItem: (bot: BotConfig, options?: { draggable?: boolean }) => React.ReactNode;
  scrollContainerRef?: React.RefObject<HTMLDivElement>;
  activeDrag?: ActiveSidebarDrag | null;
  dropPreview?: DropPreview | null;
  announcement?: string;
  canReorderGroups?: boolean;
  onGroupPointerDown?: (group: BotGroup, event: React.PointerEvent<HTMLDivElement>) => void;
  onGroupKeyDown?: (group: BotGroup, event: React.KeyboardEvent<HTMLButtonElement>) => void;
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
  scrollContainerRef,
  activeDrag = null,
  dropPreview = null,
  announcement = '',
  canReorderGroups = false,
  onGroupPointerDown,
  onGroupKeyDown,
}) => {
  const showUngroupedDropZone =
    activeDrag?.kind === 'bot' && !activeDrag.isPinned && activeDrag.sourceGroupId !== null;
  const highlightUngrouped = dropPreview?.kind === 'bot' && dropPreview.highlightUngrouped;

  return (
    <div
      ref={scrollContainerRef}
      onContextMenuCapture={(event) => {
        if (activeDrag) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      className={cn(
        'relative flex-1 overflow-y-auto px-2 py-2.5',
        activeDrag && 'touch-none select-none',
      )}
    >
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>

      {dropPreview?.line && (
        <div
          aria-hidden="true"
          style={{
            top: `${dropPreview.line.top}px`,
            left: `${dropPreview.line.left}px`,
            width: `${dropPreview.line.width}px`,
          }}
          className="pointer-events-none absolute z-20 h-[2px] -translate-y-1/2 rounded-full bg-[var(--accent-brand)]"
        >
          <span className="absolute -left-1 -top-[2px] h-1.5 w-1.5 rounded-full bg-[var(--accent-brand)]" />
        </div>
      )}

      <div className="space-y-4">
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
              <div className="space-y-0.5">{filteredBots.map((bot) => renderBotItem(bot, { draggable: false }))}</div>
            )}
          </div>
        ) : (
          <>
            {pinnedBots.length > 0 && (
              <div data-drop-section="pinned" className="space-y-1">
                <div className="px-2 py-1 text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider flex items-center justify-between">
                  <span className="flex items-center gap-1.5">
                    <Pin className="w-3 h-3 text-amber-500 fill-amber-500" />
                    <span>置顶</span>
                  </span>
                  <span className="text-[10px] font-normal tabular-nums">{pinnedBots.length}</span>
                </div>
                <div className="space-y-0.5">{pinnedBots.map((bot) => renderBotItem(bot, { draggable: true }))}</div>
              </div>
            )}

            {sortedGroups.map((group) => {
              const groupBots = groupMap.get(group.id) || [];
              const isGroupDropTarget = dropPreview?.kind === 'bot' && dropPreview.highlightGroupId === group.id;
              const isGroupDragging = activeDrag?.kind === 'group' && activeDrag.group.id === group.id;
              return (
                <SidebarGroupRow
                  key={group.id}
                  group={group}
                  botCount={groupBots.length}
                  groupUnread={sumUnread(groupBots, unreadByBot, activeBotId)}
                  isCollapsed={isGroupCollapsed(group.id)}
                  canDrag={canReorderGroups}
                  isDragging={isGroupDragging}
                  isDropTarget={isGroupDropTarget}
                  dropHint={isGroupDropTarget ? dropPreview.hintLabel : null}
                  onHeaderPointerDown={
                    onGroupPointerDown ? (event) => onGroupPointerDown(group, event) : undefined
                  }
                  onHeaderKeyDown={onGroupKeyDown ? (event) => onGroupKeyDown(group, event) : undefined}
                  onToggleCollapse={() => onToggleGroup(group.id)}
                  onTogglePin={() => void onToggleGroupPin(group.id, !group.pinned)}
                  onRename={onRenameGroup ? () => onRenameGroup(group) : undefined}
                  onDelete={onDeleteGroup ? () => onDeleteGroup(group) : undefined}
                >
                  {groupBots.map((bot) => renderBotItem(bot, { draggable: true }))}
                </SidebarGroupRow>
              );
            })}

            {(ungroupedBots.length > 0 || showUngroupedDropZone) && (
              <div
                data-drop-section="ungrouped"
                className={cn(
                  'space-y-1 rounded-[var(--radius-md)] transition-colors',
                  highlightUngrouped &&
                    ungroupedBots.length > 0 &&
                    'bg-[color-mix(in_srgb,var(--accent-brand-soft)_25%,transparent)] ring-1 ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)]',
                )}
              >
                <div className="px-2 py-1 text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider flex items-center justify-between">
                  <span>全部智能体</span>
                  <span className="text-[10px] font-normal tabular-nums">{ungroupedBots.length}</span>
                </div>
                {ungroupedBots.length === 0 ? (
                  <div
                    className={cn(
                      'px-3 py-2.5 text-[11px] rounded-[var(--radius-sm)] border border-dashed text-center transition-colors',
                      highlightUngrouped
                        ? 'border-[var(--accent-brand)] bg-[color-mix(in_srgb,var(--accent-brand-soft)_35%,transparent)] text-[var(--accent-brand)] font-medium'
                        : 'border-[var(--border-subtle)] text-[var(--text-muted)]',
                    )}
                  >
                    松手移出分组到「全部智能体」
                  </div>
                ) : (
                  <div className="space-y-0.5">{ungroupedBots.map((bot) => renderBotItem(bot, { draggable: true }))}</div>
                )}
              </div>
            )}

            {hiddenBots.length > 0 && (
              <div data-drop-section="hidden" className="pt-1">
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
                {showHidden && (
                  <div className="space-y-0.5 mt-1">
                    {hiddenBots.map((bot) => renderBotItem(bot, { draggable: false }))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
