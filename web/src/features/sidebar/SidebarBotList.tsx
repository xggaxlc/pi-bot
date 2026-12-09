import React from 'react';
import { ChevronDown, Pin } from 'lucide-react';
import { cn } from '../../lib/utils';
import type { BotConfig, BotGroup } from '../../types';
import { SidebarGroupRow } from './SidebarGroupRow';
import { sumUnread } from './sidebarHelpers';
import type { ActiveSidebarDrag, DropPreview } from './useSidebarDrag';
import { useI18n } from '../../lib/i18n';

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
  const { t } = useI18n();
  const showUngroupedDropZone =
    activeDrag?.kind === 'bot' && !activeDrag.isPinned && activeDrag.sourceGroupId !== null;
  const highlightUngrouped = dropPreview?.kind === 'bot' && dropPreview.highlightUngrouped;
  const blockedPinned = dropPreview?.kind === 'bot' && dropPreview.blockedSection === 'pinned';
  const blockedHidden = dropPreview?.kind === 'bot' && dropPreview.blockedSection === 'hidden';
  const highlightPinned =
    activeDrag?.kind === 'bot' &&
    activeDrag.isPinned &&
    dropPreview?.kind === 'bot' &&
    dropPreview.target?.section === 'pinned' &&
    Boolean(dropPreview.line);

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
          data-drop-line="true"
          style={{
            top: `${dropPreview.line.top}px`,
            left: `${dropPreview.line.left}px`,
            width: `${dropPreview.line.width}px`,
          }}
          className="pointer-events-none absolute z-30 -translate-y-1/2 flex items-center"
        >
          <span className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-2.5 rounded-full bg-[color-mix(in_srgb,var(--accent-brand)_20%,transparent)]" />
          <span className="relative h-2.5 w-2.5 -ml-1 rounded-full bg-[var(--bg-surface)] border-2 border-[var(--accent-brand)] shadow-xs shrink-0" />
          <span className="relative flex-1 h-[3px] rounded-full bg-[var(--accent-brand)] ring-2 ring-[var(--bg-sidebar,var(--bg-surface))]" />
          {dropPreview.lineLabel ? (
            <span className="relative ml-1 px-1.5 py-0.5 rounded-full bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] text-[10px] font-semibold leading-none whitespace-nowrap shadow-sm ring-2 ring-[var(--bg-sidebar,var(--bg-surface))] shrink-0">
              {dropPreview.lineLabel}
            </span>
          ) : (
            <span className="relative h-2 w-2 -mr-0.5 rounded-full bg-[var(--accent-brand)] ring-2 ring-[var(--bg-sidebar,var(--bg-surface))] shrink-0" />
          )}
        </div>
      )}

      <div className="space-y-4">
        {normalizedQuery ? (
          <div className="space-y-1">
            <div className="px-2.5 py-1 text-[11px] font-semibold text-[var(--text-muted)] flex items-center justify-between">
              <span>{t('sidebar.list.searchResults')}</span>
              <span className="text-[10px] font-normal tabular-nums">{filteredBots.length}</span>
            </div>
            {filteredBots.length === 0 ? (
              <p className="px-3 py-6 text-center text-xs text-[var(--text-muted)]">
                {t('sidebar.list.noMatch')}
              </p>
            ) : (
              <div className="space-y-0.5">{filteredBots.map((bot) => renderBotItem(bot, { draggable: false }))}</div>
            )}
          </div>
        ) : (
          <>
            {pinnedBots.length > 0 && (
              <div
                data-drop-section="pinned"
                className={cn(
                  'space-y-1 rounded-[var(--radius-md)] transition-colors',
                  blockedPinned && 'bg-amber-500/10 ring-1 ring-amber-500/50',
                  highlightPinned &&
                    'bg-[var(--accent-brand-soft)] ring-1 ring-[color-mix(in_srgb,var(--accent-brand)_45%,transparent)]',
                )}
              >
                <div className="px-2 py-1 text-[11px] font-medium text-[var(--text-muted)] flex items-center justify-between">
                  <span className="flex items-center gap-1.5">
                    <Pin className="w-3 h-3 text-amber-500 fill-amber-500" />
                    <span>{t('sidebar.list.pinned')}</span>
                  </span>
                  {blockedPinned ? (
                    <span className="px-1.5 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px] font-medium leading-none normal-case tracking-normal">
                      {t('sidebar.list.cannotDropHere')}
                    </span>
                  ) : (
                    <span className="text-[10px] font-normal tabular-nums">{pinnedBots.length}</span>
                  )}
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
                  canDropIntoCollapsed={
                    dropPreview?.kind === 'bot' && dropPreview.highlightGroupId === group.id
                      ? dropPreview.target !== null
                      : true
                  }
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
                    'bg-[var(--accent-brand-soft)] ring-2 ring-[color-mix(in_srgb,var(--accent-brand)_65%,transparent)]',
                )}
              >
                <div
                  className={cn(
                    'px-2 py-1 text-[11px] font-medium flex items-center justify-between gap-2',
                    highlightUngrouped ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]',
                  )}
                >
                  <span className="flex items-center gap-1.5">
                    <span>{t('sidebar.list.allBots')}</span>
                    {highlightUngrouped && ungroupedBots.length > 0 && (
                      <span className="px-1.5 py-0.5 rounded-full bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] text-[10px] font-semibold leading-none normal-case tracking-normal">
                        {t('sidebar.list.moveOut')}
                      </span>
                    )}
                  </span>
                  <span className="text-[10px] font-normal tabular-nums">{ungroupedBots.length}</span>
                </div>
                {ungroupedBots.length === 0 ? (
                  <div
                    className={cn(
                      'px-3 py-2.5 text-[11px] rounded-[var(--radius-sm)] border-2 border-dashed text-center transition-colors',
                      highlightUngrouped
                        ? 'border-[var(--accent-brand)] bg-[color-mix(in_srgb,var(--accent-brand)_18%,transparent)] text-[var(--text-primary)] font-semibold shadow-xs'
                        : 'border-[var(--border-strong)] bg-[color-mix(in_srgb,var(--bg-surface-2)_65%,transparent)] text-[var(--text-secondary)] font-medium',
                    )}
                  >
                    {highlightUngrouped ? t('sidebar.list.dropToUngroup') : t('sidebar.list.dragToUngroup')}
                  </div>
                ) : (
                  <div className="space-y-0.5">{ungroupedBots.map((bot) => renderBotItem(bot, { draggable: true }))}</div>
                )}
              </div>
            )}

            {hiddenBots.length > 0 && (
              <div
                data-drop-section="hidden"
                className={cn(
                  'pt-1 rounded-[var(--radius-md)] transition-colors',
                  blockedHidden && 'bg-amber-500/10 ring-1 ring-amber-500/50 pb-1',
                )}
              >
                <button
                  type="button"
                  onClick={onToggleShowHidden}
                  className="w-full flex items-center justify-between px-2.5 py-1 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
                >
                  <span>{t('sidebar.list.hidden', { count: hiddenBots.length })}</span>
                  {blockedHidden ? (
                    <span className="px-1.5 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px] font-medium leading-none">
                      {t('sidebar.list.noDrop')}
                    </span>
                  ) : (
                    <ChevronDown
                      className={cn('w-3.5 h-3.5 transition-transform', showHidden && 'rotate-180')}
                    />
                  )}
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
