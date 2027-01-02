import React, { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Download, Lock, LockOpen, Trash2 } from 'lucide-react';
import { Hint } from '../../components/Tooltip';
import { UpdateBadgeDot, useUpdateBadge } from '../../components/UpdateBadge';
import { DIALOG_HOST_EXIT_MS, usePresenceValue } from '../../lib/usePresence';
import { cn } from '../../lib/utils';
import {
  disableNotifications,
  requestAndEnableNotifications,
  useNotificationSettings,
} from '../../lib/notifications';
import type { BotConfig } from '../../types';
import { ModalSkeleton } from '../../ui/ModalSkeleton';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { SidebarActivityList } from './SidebarActivityList';
import { SidebarBotList } from './SidebarBotList';
import { SidebarBotMenu } from './SidebarBotMenu';
import { SidebarBotRow } from './SidebarBotRow';
import { SidebarCollapsedRail } from './SidebarCollapsedRail';
import { SidebarDragOverlay } from './SidebarDragOverlayCard';
import { SidebarFooter } from './SidebarFooter';
import { SidebarHeader } from './SidebarHeader';
import type { SidebarProps } from './sidebarTypes';
import type { UnreadRow } from '../../lib/unread';
import type { ApprovalRequest, ScheduledTask } from '../../types';
import {
  countPendingApprovals,
  groupSchedulesByBot,
  groupUnpinnedBots,
  isBotCurrentlyActive,
  sortPinnedBots,
  sortSidebarGroups,
  unreadOfBot,
} from './sidebarHelpers';
import { useI18n } from '../../lib/i18n';
import { ListSlot } from '../../plugins';
import { useSidebarActivitySync } from './useSidebarActivitySync';
import { useSidebarDialogs } from './useSidebarDialogs';
import { useSidebarDrag } from './useSidebarDrag';
import { readSidebarDesktopCollapsed, writeSidebarDesktopCollapsed } from './useSidebarShellState';

export {
  formatUnreadCount,
  unreadOfBot,
  sumUnread,
  type BotStatus,
  BOT_STATUS_LABEL,
  botStatusOf,
  botStatusHint,
} from './sidebarHelpers';

/*
 * 首屏还债第二轮（perf/web-headroom）：重命名分组弹窗只有点「重命名」才会出现，从首屏闭包里搬出去。
 * 约束同 App.tsx —— 只在 `open` 时挂载，挂载时包 `<Suspense>` + `ModalSkeleton`，不能白屏。
 */
const GroupNameModal = lazy(() =>
  import('../../components/GroupNameModal').then((m) => ({ default: m.GroupNameModal })),
);

/*
 * R-17 段 3（D209）：两个 Bot 数据弹窗也只有点菜单时才会出现 —— 删除确认（带「连对话一起删」的勾选，
 * **默认不勾**）与导出 zip。约束同 `GroupNameModal`：只在 `open` 时挂载，挂载时包 `<Suspense>` +
 * `ModalSkeleton`，不能白屏；首屏只剩不到 30 KiB 余量，所以它们不能进首屏闭包。
 */
const DeleteBotDialog = lazy(() =>
  import('../dialogs/BotDataDialogs').then((m) => ({ default: m.DeleteBotDialog })),
);
const ExportBotDialog = lazy(() =>
  import('../dialogs/BotDataDialogs').then((m) => ({ default: m.ExportBotDialog })),
);

const EMPTY_STATUSES: Record<string, string> = {};
const EMPTY_RUNNING_BOT_IDS = new Set<string>();
const EMPTY_UNREAD: Record<string, number> = {};
const EMPTY_UNREAD_ROWS: Record<string, UnreadRow> = {};
const EMPTY_APPROVALS: ApprovalRequest[] = [];
const EMPTY_SCHEDULES: ScheduledTask[] = [];

export const Sidebar: React.FC<SidebarProps> = React.memo(({
  version,
  bots,
  groups,
  activeBotId,
  botStatuses = EMPTY_STATUSES,
  runningBotIds = EMPTY_RUNNING_BOT_IDS,
  isLiveRunning = false,
  unreadByBot = EMPTY_UNREAD,
  unreadRows = EMPTY_UNREAD_ROWS,
  viewMode: viewModeProp,
  onChangeViewMode: onChangeViewModeProp,
  recentVisits: recentVisitsProp,
  onMarkAllRead,
  approvals = EMPTY_APPROVALS,
  schedules = EMPTY_SCHEDULES,
  mobileOpen = false,
  onCloseMobile,
  desktopCollapsed: desktopCollapsedProp,
  onToggleDesktopCollapse: onToggleDesktopCollapseProp,
  onSelectBot,
  onOpenSchedulesForBot,
  onOpenSettings,
  onOpenCommandPalette,
  onCreateBot,
  onCreateGroup,
  onMoveBot,
  onReorderBots,
  onReorderGroups,
  onEditBot,
  onCloneBot,
  onDeleteBot,
  onDeleteGroup,
  onRenameGroup,
  onToggleBotPin,
  onToggleBotLocked,
  onToggleGroupPin,
}) => {
  const activeBot = bots.find((b) => b.id === activeBotId) || bots[0];
  const {
    showHidden,
    setShowHidden,
    botToDelete: rawBotToDelete,
    setBotToDelete,
    botToExport: rawBotToExport,
    setBotToExport,
    groupToDelete,
    setGroupToDelete,
    groupToRename: rawGroupToRename,
    setGroupToRename,
    isGroupCollapsed,
    toggleGroup,
    expandGroup,
    collapseKey,
  } = useSidebarDialogs(groups, activeBot);

  const botToDeletePresence = usePresenceValue(rawBotToDelete, DIALOG_HOST_EXIT_MS);
  const botToDelete = botToDeletePresence.value;
  const botToExportPresence = usePresenceValue(rawBotToExport, DIALOG_HOST_EXIT_MS);
  const botToExport = botToExportPresence.value;
  const groupToRenamePresence = usePresenceValue(rawGroupToRename, DIALOG_HOST_EXIT_MS);
  const groupToRename = groupToRenamePresence.value;

  const [internalDesktopCollapsed, setInternalDesktopCollapsed] = useState(false);
  const desktopCollapsed = desktopCollapsedProp ?? internalDesktopCollapsed;
  const { t } = useI18n();
  const notif = useNotificationSettings();

  const notifUnavailable =
    notif.support === 'insecure' || notif.support === 'unsupported' || notif.support === 'denied';
  const notifLabel = notif.active
    ? t('sidebar.notif.disable')
    : notifUnavailable
      ? t('sidebar.notif.unavailable')
      : t('sidebar.notif.enable');
  const handleToggleNotifications = () => {
    if (notif.active) {
      disableNotifications();
      return;
    }
    if (notifUnavailable) {
      onOpenSettings('general');
      onCloseMobile?.();
      return;
    }
    void requestAndEnableNotifications();
  };

  useEffect(() => {
    if (desktopCollapsedProp !== undefined) return;
    if (readSidebarDesktopCollapsed()) setInternalDesktopCollapsed(true);
  }, [desktopCollapsedProp]);

  const toggleDesktopCollapse = () => {
    if (onToggleDesktopCollapseProp) {
      onToggleDesktopCollapseProp();
      return;
    }
    setInternalDesktopCollapsed((prev) => {
      const next = !prev;
      writeSidebarDesktopCollapsed(next);
      return next;
    });
  };

  const triggerCommandPalette = () => {
    if (onOpenCommandPalette) {
      onOpenCommandPalette();
      return;
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }));
    }
  };

  // 有没有新版本（只是提示，不触发升级）；节奏与缓存策略见 `lib/updateBadge.ts`。
  const hasUpdate = useUpdateBadge();

  const sortedGroups = useMemo(() => sortSidebarGroups(groups), [groups]);
  const hiddenBots = useMemo(() => bots.filter((b) => b.hidden), [bots]);
  const allVisibleBots = useMemo(() => bots.filter((b) => !b.hidden), [bots]);
  const pinnedBots = useMemo(() => sortPinnedBots(allVisibleBots.filter((b) => b.pinned)), [allVisibleBots]);
  const unpinnedBots = useMemo(() => allVisibleBots.filter((b) => !b.pinned), [allVisibleBots]);
  const { groupMap, ungroupedBots } = useMemo(
    () => groupUnpinnedBots(unpinnedBots, groups),
    [unpinnedBots, groups],
  );
  const pendingApprovalsByBotId = useMemo(() => countPendingApprovals(approvals), [approvals]);
  const schedulesByBotId = useMemo(() => groupSchedulesByBot(schedules), [schedules]);

  const activity = useSidebarActivitySync({
    bots,
    groups,
    allVisibleBots,
    activeBotId,
    isLiveRunning,
    runningBotIds,
    botStatuses,
    unreadByBot,
    unreadRows,
    pendingApprovalsByBotId,
    viewModeProp,
    onChangeViewModeProp,
    recentVisitsProp,
    onSelectBot,
  });

  const dragEnabled = !activity.normalizedQuery && !desktopCollapsed && activity.effectiveViewMode === 'all';
  const drag = useSidebarDrag({
    enabled: dragEnabled,
    collapseKey,
    bots,
    groups,
    pinnedBots,
    sortedGroups,
    groupMap,
    ungroupedBots,
    isGroupCollapsed,
    onExpandGroup: expandGroup,
    onReorderBots,
    onReorderGroups,
  });

  const renderBotItem = (
    bot: BotConfig,
    itemOptions?: { draggable?: boolean; groupLabel?: string | null; activityAt?: number; unread?: number },
  ) => {
    const canDrag = itemOptions?.draggable === true && dragEnabled && Boolean(onReorderBots);
    const isDragging = drag.activeDrag?.kind === 'bot' && drag.activeDrag.bot.id === bot.id;
    return (
      <SidebarBotRow
        key={bot.id}
        bot={bot}
        isActive={bot.id === activeBotId}
        running={isBotCurrentlyActive(bot.id, activeBotId, isLiveRunning, runningBotIds, botStatuses)}
        waitingForUser={botStatuses[bot.id] === 'waiting'}
        unread={itemOptions?.unread ?? unreadOfBot(bot.id, unreadByBot, activeBotId)}
        pendingApprovalsCount={pendingApprovalsByBotId.get(bot.id) ?? 0}
        botSchedules={schedulesByBotId.get(bot.id) ?? []}
        groupLabel={itemOptions?.groupLabel}
        activityAt={itemOptions?.activityAt}
        canDrag={canDrag}
        isDragging={isDragging}
        onPointerDown={canDrag ? (event) => drag.startBotDrag(bot, event) : undefined}
        onDragKeyDown={canDrag ? (event) => drag.handleBotKeyDown(bot, event) : undefined}
        onSelect={() => {
          activity.selectBotFromSidebar(bot.id);
          onCloseMobile?.();
        }}
        onOpenSchedules={() => {
          activity.selectBotFromSidebar(bot.id);
          onOpenSchedulesForBot?.(bot.id);
          onCloseMobile?.();
        }}
        menuContent={
          <SidebarBotMenu
            bot={bot}
            groups={groups}
            onToggleBotPin={onToggleBotPin}
            onEditBot={onEditBot}
            onMoveBot={onMoveBot}
            onCloneBot={onCloneBot}
            dataActions={
              <>
                <DropdownMenu.Item
                  onClick={() => setBotToExport(bot)}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none"
                >
                  <Download className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <span>{t('sidebar.menu.export')}</span>
                </DropdownMenu.Item>

                <DropdownMenu.CheckboxItem
                  checked={bot.locked === true}
                  onCheckedChange={(locked) => void onToggleBotLocked(bot.id, locked)}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none"
                >
                  {bot.locked ? (
                    <Lock aria-hidden="true" className="w-3.5 h-3.5 text-amber-500" />
                  ) : (
                    <LockOpen aria-hidden="true" className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  )}
                  <span>{t('sidebar.menu.lock')}</span>
                </DropdownMenu.CheckboxItem>

                <DropdownMenu.Item
                  disabled={bot.locked}
                  onSelect={() => setBotToDelete(bot)}
                  className={cn(
                    'w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] outline-none',
                    bot.locked
                      ? 'cursor-not-allowed text-[var(--text-muted)]'
                      : 'cursor-pointer hover:bg-rose-500/10 text-rose-600 dark:text-rose-400',
                  )}
                >
                  <Trash2 className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    {t('sidebar.menu.delete')}
                    {bot.locked && <span className="block text-[10px]">{t('sidebar.menu.lockedHint')}</span>}
                  </span>
                </DropdownMenu.Item>
              </>
            }
          />
        }
      />
    );
  };

  return (
    <>
      <div
        className={cn(
          'fixed inset-0 bg-black/45 backdrop-blur-xs z-40 md:hidden transition-opacity duration-[260ms] motion-reduce:transition-none',
          mobileOpen ? 'opacity-100' : 'opacity-0 pointer-events-none',
        )}
        onClick={onCloseMobile}
        onTouchMove={(e) => e.preventDefault()}
        aria-hidden="true"
      />

      <aside
        data-sidebar-root=""
        className={cn(
          'fixed inset-y-0 left-0 z-50 w-[272px] max-w-[85vw] h-full h-[100dvh] bg-[var(--bg-sidebar,var(--bg-surface))] text-[var(--text-primary)] flex flex-col border-r border-[var(--border-subtle)] shadow-lg transition-[transform,width] duration-[340ms] ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none md:static md:h-full md:my-0 md:mx-0 md:rounded-none md:border-y-0 md:border-l-0 md:border-r md:border-[var(--border-subtle)] md:bg-[var(--bg-sidebar,var(--bg-surface))] md:shadow-none md:translate-x-0 overflow-hidden select-none',
          desktopCollapsed ? 'md:w-[68px]' : 'md:w-[258px]',
          mobileOpen ? 'translate-x-0' : '-translate-x-full md:translate-x-0',
        )}
      >
        <SidebarHeader
          visibleBotCount={allVisibleBots.length}
          desktopCollapsed={desktopCollapsed}
          searchQuery={activity.searchQuery}
          onSearchChange={activity.setSearchQuery}
          onToggleDesktopCollapse={toggleDesktopCollapse}
          onTriggerCommandPalette={triggerCommandPalette}
          onCloseMobile={onCloseMobile}
          viewMode={activity.effectiveViewMode}
          onChangeViewMode={activity.handleChangeViewMode}
          attentionCount={activity.activityView.attentionCount}
          runningCount={activity.activityView.runningCount}
        />

        {desktopCollapsed ? (
          <SidebarCollapsedRail
            bots={activity.collapsedBots}
            activeBotId={activeBotId}
            isLiveRunning={isLiveRunning}
            runningBotIds={runningBotIds}
            botStatuses={botStatuses}
            unreadByBot={unreadByBot}
            pendingApprovalsByBotId={pendingApprovalsByBotId}
            onSelectBot={activity.selectBotFromSidebar}
            viewMode={activity.effectiveViewMode}
            onChangeViewMode={activity.handleChangeViewMode}
            attentionCount={activity.activityView.attentionCount}
            runningCount={activity.activityView.runningCount}
          />
        ) : !activity.normalizedQuery && activity.effectiveViewMode === 'activity' ? (
          <SidebarActivityList
            view={activity.activityView}
            onMarkAllRead={
              onMarkAllRead
                ? (botIds) => {
                    activity.clearStickyAttention();
                    onMarkAllRead(botIds);
                  }
                : undefined
            }
            onSwitchToAll={() => activity.handleChangeViewMode('all')}
            renderBotItem={(item, { showActivityTime }) =>
              renderBotItem(item.bot, {
                draggable: false,
                groupLabel: item.groupName,
                activityAt: showActivityTime ? item.lastActiveAt : undefined,
                unread: item.unread,
              })
            }
          />
        ) : (
          <SidebarBotList
            normalizedQuery={activity.normalizedQuery}
            filteredBots={activity.filteredBots}
            pinnedBots={pinnedBots}
            sortedGroups={sortedGroups}
            groupMap={groupMap}
            ungroupedBots={ungroupedBots}
            hiddenBots={hiddenBots}
            showHidden={showHidden}
            onToggleShowHidden={() => setShowHidden(!showHidden)}
            unreadByBot={unreadByBot}
            activeBotId={activeBotId}
            isGroupCollapsed={isGroupCollapsed}
            onToggleGroup={toggleGroup}
            onToggleGroupPin={onToggleGroupPin}
            onRenameGroup={onRenameGroup ? (group) => setGroupToRename(group) : undefined}
            onDeleteGroup={onDeleteGroup ? (group) => setGroupToDelete(group) : undefined}
            renderBotItem={renderBotItem}
            scrollContainerRef={drag.scrollContainerRef}
            activeDrag={drag.activeDrag}
            dropPreview={drag.dropPreview}
            announcement={drag.announcement}
            canReorderGroups={dragEnabled && Boolean(onReorderGroups)}
            onGroupPointerDown={onReorderGroups ? drag.startGroupDrag : undefined}
            onGroupKeyDown={onReorderGroups ? drag.handleGroupKeyDown : undefined}
          />
        )}

        {!desktopCollapsed && (
          <ListSlot name="sidebar.section" slotProps={{ activeBot: activeBot ?? null, bots }} />
        )}

        <SidebarFooter
          desktopCollapsed={desktopCollapsed}
          notifActive={notif.active}
          notifLabel={notifLabel}
          onToggleNotifications={handleToggleNotifications}
          onCreateGroup={onCreateGroup}
          onCreateBot={onCreateBot}
          onOpenSettings={onOpenSettings}
          onCloseMobile={onCloseMobile}
          versionButton={
            <Hint label={hasUpdate ? t('sidebar.version.updateAvailable') : t('sidebar.version.view')}>
              <button
                type="button"
                onClick={() => {
                  onOpenSettings('about');
                  onCloseMobile?.();
                }}
                className={cn(
                  'flex items-center gap-2 px-1.5 py-1 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] transition-colors text-left group cursor-pointer',
                  desktopCollapsed ? 'justify-center' : '-ml-0.5',
                )}
              >
                <span className="w-2 h-2 rounded-full bg-emerald-500 shadow-xs flex-shrink-0" />
                {!desktopCollapsed && (
                  <span className="font-mono text-[11px] font-medium text-[var(--text-secondary)] group-hover:text-[var(--text-primary)] transition-colors">
                    {version ? (version.startsWith('v') ? version : `v${version}`) : t('sidebar.connected')}
                  </span>
                )}
                {hasUpdate && <UpdateBadgeDot />}
              </button>
            </Hint>
          }
        />

        {botToDelete ? (
          <Suspense fallback={<ModalSkeleton label={t('sidebar.loading.delete')} variant="sheet" />}>
            <DeleteBotDialog
              open={botToDeletePresence.visible}
              onOpenChange={(open) => {
                if (!open) setBotToDelete(null);
              }}
              bot={botToDelete}
              onDelete={onDeleteBot}
            />
          </Suspense>
        ) : null}

        {botToExport ? (
          <Suspense fallback={<ModalSkeleton label={t('sidebar.loading.export')} variant="sheet" />}>
            <ExportBotDialog
              open={botToExportPresence.visible}
              onOpenChange={(open) => {
                if (!open) setBotToExport(null);
              }}
              bot={botToExport}
            />
          </Suspense>
        ) : null}

        {onRenameGroup && groupToRename ? (
          <Suspense fallback={<ModalSkeleton label={t('sidebar.loading.group')} variant="sheet" />}>
            <GroupNameModal
              open={groupToRenamePresence.visible}
              onOpenChange={(open) => {
                if (!open) setGroupToRename(null);
              }}
              mode="rename"
              initialName={groupToRename.name}
              onSubmit={async (name) => {
                await onRenameGroup(groupToRename.id, name);
                setGroupToRename(null);
              }}
            />
          </Suspense>
        ) : null}

        <ConfirmDialog
          open={Boolean(groupToDelete)}
          onOpenChange={(open) => {
            if (!open) setGroupToDelete(null);
          }}
          title={t('sidebar.deleteGroup.title', { name: groupToDelete?.name ?? '' })}
          description={t('sidebar.deleteGroup.desc')}
          confirmText={t('sidebar.deleteGroup.confirm')}
          onConfirm={async () => {
            if (groupToDelete && onDeleteGroup) {
              await onDeleteGroup(groupToDelete.id);
              setGroupToDelete(null);
            }
          }}
        />
      </aside>

      {drag.activeDrag && (
        <SidebarDragOverlay activeDrag={drag.activeDrag} dropPreview={drag.dropPreview} />
      )}
    </>
  );
});
