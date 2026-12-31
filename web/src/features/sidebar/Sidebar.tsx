import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { ArrowDownUp, Ban, Download, Folder, GripVertical, Lock, LockOpen, Pin, Trash2, X } from 'lucide-react';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { Hint } from '../../components/Tooltip';
import { UpdateBadgeDot, useUpdateBadge } from '../../components/UpdateBadge';
import { usePresenceValue } from '../../lib/usePresence';
import { cn } from '../../lib/utils';
import {
  disableNotifications,
  requestAndEnableNotifications,
  useNotificationSettings,
} from '../../lib/notifications';
import type { SettingsTab } from '../../store/route';
import {
  ApprovalRequest,
  BotConfig,
  BotGroup,
  ReorderBotsRequest,
  ReorderGroupsRequest,
  ScheduledTask,
} from '../../types';
import { ModalSkeleton } from '../../ui/ModalSkeleton';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { SidebarActivityList } from './SidebarActivityList';
import { SidebarBotList } from './SidebarBotList';
import { SidebarBotMenu } from './SidebarBotMenu';
import { SidebarBotRow } from './SidebarBotRow';
import { SidebarCollapsedRail } from './SidebarCollapsedRail';
import { SidebarFooter } from './SidebarFooter';
import { SidebarHeader } from './SidebarHeader';
import {
  buildActivityView,
  readRecentVisits,
  readSidebarViewMode,
  recordRecentVisit,
  writeSidebarViewMode,
  type SidebarViewMode,
} from './sidebarActivity';
import type { UnreadRow } from '../../lib/unread';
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
import { computeOverlayTop } from './sidebarDragOverlay';
import { useSidebarDialogs } from './useSidebarDialogs';
import { useSidebarDrag } from './useSidebarDrag';

export {
  formatUnreadCount,
  unreadOfBot,
  sumUnread,
  type BotStatus,
  BOT_STATUS_LABEL,
  botStatusOf,
  botStatusHint,
} from './sidebarHelpers';

const SIDEBAR_COLLAPSE_STORAGE_KEY = 'pibot:sidebar-collapsed';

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

interface SidebarProps {
  version?: string;
  bots: BotConfig[];
  groups: BotGroup[];
  activeBotId: string | null;
  botStatuses?: Record<string, string>;
  /** 有 `running` 任务的 Bot（从任务列表派生，比 `botStatuses` 快照更实时）。 */
  runningBotIds?: Set<string>;
  isLiveRunning?: boolean;
  /** 每个 Bot 的未读条数（当前活跃 Bot 未看底前也会保留未读数）；缺失即视为无未读。 */
  unreadByBot?: Record<string, number>;
  /** 每个 Bot 的未读行元数据（含 `latestAt` 时间戳），供「动态」面板排序与相对时间展示。 */
  unreadRows?: Record<string, UnreadRow>;
  viewMode?: SidebarViewMode;
  onChangeViewMode?: (mode: SidebarViewMode) => void;
  recentVisits?: Record<string, number>;
  onMarkAllRead?: (botIds: string[]) => void;
  approvals?: ApprovalRequest[];
  schedules?: ScheduledTask[];
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  desktopCollapsed?: boolean;
  onToggleDesktopCollapse?: () => void;
  onSelectBot: (botId: string) => void;
  onOpenSchedulesForBot?: (botId: string) => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onOpenCommandPalette?: () => void;
  onCreateBot: () => void;
  onCreateGroup: () => void;
  onMoveBot: (botId: string, targetGroupId: string | null) => Promise<void>;
  onReorderBots?: (input: ReorderBotsRequest, optimisticBots?: BotConfig[]) => Promise<void> | void;
  onReorderGroups?: (input: ReorderGroupsRequest, optimisticGroups?: BotGroup[]) => Promise<void> | void;
  onEditBot: (bot: BotConfig) => void;
  onCloneBot: (bot: BotConfig) => void;
  /** 第二个参数是删除弹窗的勾选（R-17 段 3 / D209）：不传 = 与以前逐字相同。 */
  onDeleteBot: (botId: string, options?: { purgeConversations?: boolean }) => Promise<void>;
  onDeleteGroup?: (groupId: string) => Promise<void>;
  onRenameGroup?: (groupId: string, name: string) => Promise<void>;
  onToggleBotPin: (botId: string, pinned: boolean) => Promise<void> | void;
  onToggleBotLocked: (botId: string, locked: boolean) => Promise<void>;
  onToggleGroupPin: (groupId: string, pinned: boolean) => Promise<void> | void;
}

const EMPTY_STATUSES: Record<string, string> = {};
const EMPTY_RUNNING_BOT_IDS = new Set<string>();
const EMPTY_UNREAD: Record<string, number> = {};
const EMPTY_UNREAD_ROWS: Record<string, UnreadRow> = {};
const EMPTY_RECENT_VISITS: Record<string, number> = {};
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

  const botToDeletePresence = usePresenceValue(rawBotToDelete, 150);
  const botToDelete = botToDeletePresence.value;
  const botToExportPresence = usePresenceValue(rawBotToExport, 150);
  const botToExport = botToExportPresence.value;
  const groupToRenamePresence = usePresenceValue(rawGroupToRename, 150);
  const groupToRename = groupToRenamePresence.value;

  const [searchQuery, setSearchQuery] = useState('');
  const [internalDesktopCollapsed, setInternalDesktopCollapsed] = useState(false);
  const desktopCollapsed = desktopCollapsedProp ?? internalDesktopCollapsed;
  const [internalViewMode, setInternalViewMode] = useState<SidebarViewMode>('all');
  const effectiveViewMode = viewModeProp ?? internalViewMode;
  const [internalRecentVisits, setInternalRecentVisits] = useState<Record<string, number>>(EMPTY_RECENT_VISITS);
  const effectiveRecentVisits = recentVisitsProp ?? internalRecentVisits;
  const [stickyAttentionBotId, setStickyAttentionBotId] = useState<string | null>(null);
  const [activityOpenedAt, setActivityOpenedAt] = useState<number>(() => Date.now());
  const prevAttentionIdsRef = useRef<Set<string>>(new Set());
  const prevActiveBotIdRef = useRef<string | null>(activeBotId);
  const prevViewModeRef = useRef<SidebarViewMode>(effectiveViewMode);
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
    if (desktopCollapsedProp !== undefined || typeof window === 'undefined') return;
    try {
      if (window.localStorage.getItem(SIDEBAR_COLLAPSE_STORAGE_KEY) === '1') {
        setInternalDesktopCollapsed(true);
      }
    } catch {
      // Ignore storage errors
    }
  }, [desktopCollapsedProp]);

  useEffect(() => {
    if (viewModeProp !== undefined || typeof window === 'undefined') return;
    setInternalViewMode(readSidebarViewMode());
  }, [viewModeProp]);

  useEffect(() => {
    if (recentVisitsProp !== undefined || typeof window === 'undefined') return;
    setInternalRecentVisits(readRecentVisits());
  }, [recentVisitsProp]);

  const handleChangeViewMode = (mode: SidebarViewMode) => {
    if (searchQuery) setSearchQuery('');
    if (mode === 'activity') {
      if (effectiveViewMode !== 'activity') setActivityOpenedAt(Date.now());
    } else {
      setStickyAttentionBotId(null);
    }
    if (onChangeViewModeProp) {
      onChangeViewModeProp(mode);
      return;
    }
    setInternalViewMode(mode);
    writeSidebarViewMode(mode);
  };

  const toggleDesktopCollapse = () => {
    if (onToggleDesktopCollapseProp) {
      onToggleDesktopCollapseProp();
      return;
    }
    setInternalDesktopCollapsed((prev) => {
      const next = !prev;
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(SIDEBAR_COLLAPSE_STORAGE_KEY, next ? '1' : '0');
        } catch {
          // Ignore storage errors
        }
      }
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

  const activityView = useMemo(
    () =>
      buildActivityView({
        bots,
        groups,
        activeBotId,
        isLiveRunning,
        runningBotIds,
        botStatuses,
        unreadByBot,
        unreadRows,
        pendingApprovalsByBotId,
        recentVisits: effectiveRecentVisits,
        stickyAttentionBotId,
        nowMs: activityOpenedAt,
      }),
    [
      bots,
      groups,
      activeBotId,
      isLiveRunning,
      runningBotIds,
      botStatuses,
      unreadByBot,
      unreadRows,
      pendingApprovalsByBotId,
      effectiveRecentVisits,
      stickyAttentionBotId,
      activityOpenedAt,
    ],
  );

  // 收敛外部切换（⌘K、通知、URL hash、窄轨等）下的搜索态与留驻态，杜绝幽灵留驻。
  useEffect(() => {
    const viewModeChanged = prevViewModeRef.current !== effectiveViewMode;
    const activeBotChanged = prevActiveBotIdRef.current !== activeBotId;
    if (viewModeChanged) {
      setSearchQuery('');
      if (effectiveViewMode === 'activity') setActivityOpenedAt(Date.now());
      else setStickyAttentionBotId(null);
      prevViewModeRef.current = effectiveViewMode;
    }
    if (activeBotChanged) {
      if (effectiveViewMode === 'activity' && activeBotId && prevAttentionIdsRef.current.has(activeBotId)) {
        setStickyAttentionBotId(activeBotId);
      } else {
        setStickyAttentionBotId(null);
      }
      prevActiveBotIdRef.current = activeBotId;
    }
    prevAttentionIdsRef.current = new Set(
      activityView.attention.filter((item) => item.hasRealAttention).map((item) => item.bot.id),
    );
  }, [effectiveViewMode, activeBotId, activityView.attention]);

  useEffect(() => {
    if (effectiveViewMode !== 'activity' || typeof document === 'undefined') return undefined;
    const onVisibility = () => {
      if (document.visibilityState === 'visible') setActivityOpenedAt(Date.now());
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [effectiveViewMode]);

  const selectBotFromSidebar = (botId: string) => {
    if (recentVisitsProp === undefined) {
      setInternalRecentVisits((prev) => recordRecentVisit(botId, Date.now(), prev));
    }
    if (effectiveViewMode === 'activity' && activityView.attention.some((item) => item.bot.id === botId)) {
      setStickyAttentionBotId(botId);
    } else {
      setStickyAttentionBotId(null);
    }
    onSelectBot(botId);
  };

  const collapsedBots = useMemo(
    () =>
      effectiveViewMode === 'activity'
        ? [...activityView.attention, ...activityView.running, ...activityView.recent].map((item) => item.bot)
        : allVisibleBots,
    [effectiveViewMode, activityView, allVisibleBots],
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredBots = useMemo(() => {
    if (!normalizedQuery) return [];
    return bots.filter((bot) => {
      const hay = `${bot.name} ${bot.id} ${bot.title ?? ''}`.toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [bots, normalizedQuery]);

  const dragEnabled = !normalizedQuery && !desktopCollapsed && effectiveViewMode === 'all';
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
    itemOptions?: { draggable?: boolean; groupLabel?: string | null; activityAt?: number },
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
        unread={unreadOfBot(bot.id, unreadByBot, activeBotId)}
        pendingApprovalsCount={pendingApprovalsByBotId.get(bot.id) ?? 0}
        botSchedules={schedulesByBotId.get(bot.id) ?? []}
        groupLabel={itemOptions?.groupLabel}
        activityAt={itemOptions?.activityAt}
        canDrag={canDrag}
        isDragging={isDragging}
        onPointerDown={canDrag ? (event) => drag.startBotDrag(bot, event) : undefined}
        onDragKeyDown={canDrag ? (event) => drag.handleBotKeyDown(bot, event) : undefined}
        onSelect={() => {
          selectBotFromSidebar(bot.id);
          onCloseMobile?.();
        }}
        onOpenSchedules={() => {
          selectBotFromSidebar(bot.id);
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
              {/* 导出（R-17 段 3 / D209）：只读 zip，弹窗里再说清「不含密钥」 */}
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
      {/* 移动端遮罩层 */}
      <div
        className={cn(
          'fixed inset-0 bg-black/45 backdrop-blur-xs z-40 md:hidden transition-opacity duration-200',
          mobileOpen ? 'opacity-100' : 'opacity-0 pointer-events-none',
        )}
        onClick={onCloseMobile}
        onTouchMove={(e) => e.preventDefault()}
        aria-hidden="true"
      />

      <aside
        data-sidebar-root=""
        className={cn(
          'fixed inset-y-0 left-0 z-50 w-[272px] max-w-[85vw] h-full h-[100dvh] bg-[var(--bg-sidebar,var(--bg-surface))] text-[var(--text-primary)] flex flex-col border-r border-[var(--border-subtle)] shadow-lg transition-[transform,width] duration-200 ease-out md:static md:h-full md:my-0 md:mx-0 md:rounded-none md:border-y-0 md:border-l-0 md:border-r md:border-[var(--border-subtle)] md:bg-[var(--bg-sidebar,var(--bg-surface))] md:shadow-none md:translate-x-0 overflow-hidden select-none',
          desktopCollapsed ? 'md:w-[68px]' : 'md:w-[258px]',
          mobileOpen ? 'translate-x-0' : '-translate-x-full md:translate-x-0',
        )}
      >
        <SidebarHeader
          visibleBotCount={allVisibleBots.length}
          desktopCollapsed={desktopCollapsed}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          onToggleDesktopCollapse={toggleDesktopCollapse}
          onTriggerCommandPalette={triggerCommandPalette}
          onCloseMobile={onCloseMobile}
          viewMode={effectiveViewMode}
          onChangeViewMode={handleChangeViewMode}
          attentionCount={activityView.attentionCount}
          runningCount={activityView.runningCount}
        />

        {desktopCollapsed ? (
          <SidebarCollapsedRail
            bots={collapsedBots}
            activeBotId={activeBotId}
            isLiveRunning={isLiveRunning}
            runningBotIds={runningBotIds}
            botStatuses={botStatuses}
            unreadByBot={unreadByBot}
            pendingApprovalsByBotId={pendingApprovalsByBotId}
            onSelectBot={selectBotFromSidebar}
            viewMode={effectiveViewMode}
            onChangeViewMode={handleChangeViewMode}
            attentionCount={activityView.attentionCount}
            runningCount={activityView.runningCount}
          />
        ) : !normalizedQuery && effectiveViewMode === 'activity' ? (
          <SidebarActivityList
            view={activityView}
            onMarkAllRead={
              onMarkAllRead
                ? (botIds) => {
                    setStickyAttentionBotId(null);
                    onMarkAllRead(botIds);
                  }
                : undefined
            }
            onSwitchToAll={() => handleChangeViewMode('all')}
            renderBotItem={(item, { showActivityTime }) =>
              renderBotItem(item.bot, {
                draggable: false,
                groupLabel: item.groupName,
                activityAt: showActivityTime ? item.lastActiveAt : undefined,
              })
            }
          />
        ) : (
          <SidebarBotList
            normalizedQuery={normalizedQuery}
            filteredBots={filteredBots}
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
                {/* 角标只是提示，点击行为与版本号一致（进入关于页由用户自己决定升不升）。 */}
                {hasUpdate && <UpdateBadgeDot />}
              </button>
            </Hint>
          }
        />

        {/* 删除智能体确认弹窗（R-17 段 3 / D209）：懒加载；里面那个「连对话一起删」的勾选**默认不勾** */}
        {botToDelete ? (
          <Suspense fallback={<ModalSkeleton label={t('sidebar.loading.delete')} />}>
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

        {/* 导出智能体（R-17 段 3 / D209）：懒加载；文件名用服务端 `Content-Disposition` 里的那个 */}
        {botToExport ? (
          <Suspense fallback={<ModalSkeleton label={t('sidebar.loading.export')} />}>
            <ExportBotDialog
              open={botToExportPresence.visible}
              onOpenChange={(open) => {
                if (!open) setBotToExport(null);
              }}
              bot={botToExport}
            />
          </Suspense>
        ) : null}

        {/* 重命名分组弹窗（首屏还债第二轮：点开才加载，perf/web-headroom） */}
        {onRenameGroup && groupToRename ? (
          <Suspense fallback={<ModalSkeleton label={t('sidebar.loading.group')} />}>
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

        {/* 删除分组确认弹窗 */}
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

      {drag.activeDrag && (() => {
        const hintTone = drag.dropPreview?.hintTone ?? 'neutral';
        const hintText = drag.dropPreview?.hintLabel ?? t('sidebar.drag.defaultHint');
        const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1024;
        const viewportH = typeof window !== 'undefined' ? window.innerHeight : 800;
        const sidebarRight = drag.activeDrag.containerRight ?? 266;
        const dockRightOfSidebar = viewportW >= sidebarRight + 220;
        const maxLeft = Math.max(8, viewportW - 268);
        // 停靠侧栏外侧时沿用旧 clamp（卡片高 48 + 16 边距）；窄屏跟指针时交给 computeOverlayTop
        const dockedMaxTop = Math.max(8, viewportH - 64);
        const lineTop = drag.dropPreview?.line?.viewportTop ?? null;
        const cardLeft = dockRightOfSidebar
          ? Math.max(8, Math.min(maxLeft, Math.max(sidebarRight + 14, drag.activeDrag.pointerX + 16)))
          : Math.max(8, Math.min(maxLeft, drag.activeDrag.pointerX + 14));
        const cardTop = dockRightOfSidebar
          ? Math.max(8, Math.min(dockedMaxTop, drag.activeDrag.pointerY - 22))
          : computeOverlayTop({
              pointerY: drag.activeDrag.pointerY,
              viewportHeight: viewportH,
              lineTop,
            });
        const isBlocked = hintTone === 'blocked';
        const isCancel = hintTone === 'cancel';
        const isValid = hintTone === 'valid';
        return (
          <div
            aria-hidden="true"
            data-drag-overlay="true"
            style={{ left: `${cardLeft}px`, top: `${cardTop}px` }}
            className={cn(
              'fixed z-[70] pointer-events-none flex items-center gap-2 px-2.5 py-2 rounded-[var(--radius-md)] bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-lg border min-w-[172px] max-w-[260px]',
              isValid &&
                'border-[var(--accent-brand)] ring-1 ring-[color-mix(in_srgb,var(--accent-brand)_25%,transparent)]',
              isBlocked && 'border-amber-500/70 ring-1 ring-amber-500/25',
              isCancel && 'border-rose-500/45 opacity-95',
              !isValid && !isBlocked && !isCancel && 'border-[var(--border-strong)]',
            )}
          >
            <GripVertical
              className={cn(
                'w-3.5 h-3.5 shrink-0',
                isBlocked
                  ? 'text-amber-500'
                  : isCancel
                    ? 'text-rose-500'
                    : isValid
                      ? 'text-[var(--accent-brand)]'
                      : 'text-[var(--text-muted)]',
              )}
            />
            {drag.activeDrag.kind === 'bot' ? (
              <BotAvatarIcon avatar={drag.activeDrag.bot.avatar} name={drag.activeDrag.bot.name} size="sm" />
            ) : drag.activeDrag.group.pinned ? (
              <Pin className="w-3.5 h-3.5 text-amber-500 fill-amber-500 shrink-0" />
            ) : (
              <Folder className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            )}
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-semibold leading-tight text-[var(--text-primary)]">
                {drag.activeDrag.kind === 'bot' ? drag.activeDrag.bot.name : drag.activeDrag.group.name}
              </div>
              <div
                className={cn(
                  'mt-0.5 flex items-center gap-1 truncate text-[10.5px] leading-tight',
                  isValid && 'text-[var(--accent-brand-fill,var(--accent-brand))] font-medium',
                  isBlocked && 'text-amber-700 dark:text-amber-300 font-medium',
                  isCancel && 'text-rose-600 dark:text-rose-400 font-medium',
                  !isValid && !isBlocked && !isCancel && 'text-[var(--text-muted)]',
                )}
              >
                {isBlocked && <Ban className="w-2.5 h-2.5 shrink-0" />}
                {isCancel && <X className="w-2.5 h-2.5 shrink-0" />}
                {isValid && <ArrowDownUp className="w-2.5 h-2.5 shrink-0" />}
                <span className="truncate">{hintText}</span>
              </div>
            </div>
          </div>
        );
      })()}
    </>
  );
});
