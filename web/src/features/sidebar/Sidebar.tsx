import React, { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  Bell,
  BellOff,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FolderInput,
  FolderPlus,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Trash2,
  X,
} from 'lucide-react';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { PiBotLogo } from '../../components/PiBotLogo';
import { Hint } from '../../components/Tooltip';
import { UpdateBadgeDot, useUpdateBadge } from '../../components/UpdateBadge';
import { cn } from '../../lib/utils';
import {
  disableNotifications,
  requestAndEnableNotifications,
  useNotificationSettings,
} from '../../lib/notifications';
import type { SettingsTab } from '../../store/route';
import { ApprovalRequest, BotConfig, BotGroup, ScheduledTask } from '../../types';
import { Kbd } from '../../ui/Kbd';
import { ModalSkeleton } from '../../ui/ModalSkeleton';
import { ThemeSwitcher } from '../../ui/ThemeSwitcher';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { SidebarBotRow } from './SidebarBotRow';
import { SidebarGroupRow } from './SidebarGroupRow';
import {
  botStatusOf,
  countPendingApprovals,
  groupSchedulesByBot,
  groupUnpinnedBots,
  isBotCurrentlyActive,
  sortSidebarGroups,
  sumUnread,
  unreadOfBot,
} from './sidebarHelpers';
import { useSidebarDialogs } from './useSidebarDialogs';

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
  /** 每个 Bot 的未读条数；当前打开的 Bot 恒为 0。缺失即视为无未读。 */
  unreadByBot?: Record<string, number>;
  approvals?: ApprovalRequest[];
  schedules?: ScheduledTask[];
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  onSelectBot: (botId: string) => void;
  onOpenSchedulesForBot?: (botId: string) => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onOpenCommandPalette?: () => void;
  onCreateBot: () => void;
  onCreateGroup: () => void;
  onMoveBot: (botId: string, targetGroupId: string | null) => Promise<void>;
  onEditBot: (bot: BotConfig) => void;
  onCloneBot: (bot: BotConfig) => void;
  /** 第二个参数是删除弹窗的勾选（R-17 段 3 / D209）：不传 = 与以前逐字相同。 */
  onDeleteBot: (botId: string, options?: { purgeConversations?: boolean }) => Promise<void>;
  onDeleteGroup?: (groupId: string) => Promise<void>;
  onRenameGroup?: (groupId: string, name: string) => Promise<void>;
  onToggleBotPin: (botId: string, pinned: boolean) => Promise<void> | void;
  onToggleGroupPin: (groupId: string, pinned: boolean) => Promise<void> | void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  version,
  bots,
  groups,
  activeBotId,
  botStatuses = {},
  runningBotIds = new Set<string>(),
  isLiveRunning = false,
  unreadByBot = {},
  approvals = [],
  schedules = [],
  mobileOpen = false,
  onCloseMobile,
  onSelectBot,
  onOpenSchedulesForBot,
  onOpenSettings,
  onOpenCommandPalette,
  onCreateBot,
  onCreateGroup,
  onMoveBot,
  onEditBot,
  onCloneBot,
  onDeleteBot,
  onDeleteGroup,
  onRenameGroup,
  onToggleBotPin,
  onToggleGroupPin,
}) => {
  const activeBot = bots.find((b) => b.id === activeBotId) || bots[0];
  const {
    showHidden,
    setShowHidden,
    botToDelete,
    setBotToDelete,
    botToExport,
    setBotToExport,
    groupToDelete,
    setGroupToDelete,
    groupToRename,
    setGroupToRename,
    isGroupCollapsed,
    toggleGroup,
  } = useSidebarDialogs(groups, activeBot);

  const [searchQuery, setSearchQuery] = useState('');
  const [desktopCollapsed, setDesktopCollapsed] = useState(false);
  const notif = useNotificationSettings();

  const notifUnavailable =
    notif.support === 'insecure' || notif.support === 'unsupported' || notif.support === 'denied';
  const notifLabel = notif.active
    ? '关闭浏览器通知'
    : notifUnavailable
      ? '浏览器通知不可用（点击查看说明）'
      : '开启浏览器通知';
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
    if (typeof window === 'undefined') return;
    try {
      if (window.localStorage.getItem(SIDEBAR_COLLAPSE_STORAGE_KEY) === '1') {
        setDesktopCollapsed(true);
      }
    } catch {
      // Ignore storage errors
    }
  }, []);

  const toggleDesktopCollapse = () => {
    setDesktopCollapsed((prev) => {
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
  const pinnedBots = useMemo(() => allVisibleBots.filter((b) => b.pinned), [allVisibleBots]);
  const unpinnedBots = useMemo(() => allVisibleBots.filter((b) => !b.pinned), [allVisibleBots]);
  const { groupMap, ungroupedBots } = useMemo(() => groupUnpinnedBots(unpinnedBots), [unpinnedBots]);
  const pendingApprovalsByBotId = useMemo(() => countPendingApprovals(approvals), [approvals]);
  const schedulesByBotId = useMemo(() => groupSchedulesByBot(schedules), [schedules]);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredBots = useMemo(() => {
    if (!normalizedQuery) return [];
    return bots.filter((bot) => {
      const hay = `${bot.name} ${bot.id} ${bot.title ?? ''}`.toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [bots, normalizedQuery]);

  const renderBotMenuItems = (bot: BotConfig) => (
    <>
      <DropdownMenu.Item
        onClick={() => void onToggleBotPin(bot.id, !bot.pinned)}
        className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none"
      >
        {bot.pinned ? (
          <>
            <PinOff className="w-3.5 h-3.5 text-amber-500" />
            <span>取消置顶</span>
          </>
        ) : (
          <>
            <Pin className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <span>置顶</span>
          </>
        )}
      </DropdownMenu.Item>

      <DropdownMenu.Item
        onClick={() => onEditBot(bot)}
        className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none"
      >
        <Pencil className="w-3.5 h-3.5 text-[var(--text-muted)]" />
        <span>编辑</span>
      </DropdownMenu.Item>

      <DropdownMenu.Sub>
        <DropdownMenu.SubTrigger className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none">
          <div className="flex items-center gap-2">
            <FolderInput className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <span>移动到文件夹</span>
          </div>
          <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)]" />
        </DropdownMenu.SubTrigger>

        <DropdownMenu.Portal>
          <DropdownMenu.SubContent
            sideOffset={6}
            className="w-44 bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-lg)] shadow-lg border border-[var(--border-subtle)] p-1.5 z-50 text-xs animate-in fade-in outline-none select-none"
          >
            <DropdownMenu.Item
              onClick={() => onMoveBot(bot.id, null)}
              className={cn(
                'flex items-center px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] outline-none',
                !bot.group
                  ? 'font-semibold text-[var(--accent-brand)] bg-[var(--accent-brand-soft)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
              )}
            >
              未分组
            </DropdownMenu.Item>

            {groups.map((g) => (
              <DropdownMenu.Item
                key={g.id}
                onClick={() => onMoveBot(bot.id, g.id)}
                className={cn(
                  'flex items-center px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] outline-none truncate',
                  bot.group === g.id
                    ? 'font-semibold text-[var(--accent-brand)] bg-[var(--accent-brand-soft)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                )}
              >
                {g.name}
              </DropdownMenu.Item>
            ))}
          </DropdownMenu.SubContent>
        </DropdownMenu.Portal>
      </DropdownMenu.Sub>

      <DropdownMenu.Item
        onClick={() => onCloneBot(bot)}
        className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none"
      >
        <Copy className="w-3.5 h-3.5 text-[var(--text-muted)]" />
        <span>克隆智能体</span>
      </DropdownMenu.Item>

      {/* 导出（R-17 段 3 / D209）：只读 zip，弹窗里再说清「不含密钥」 */}
      <DropdownMenu.Item
        onClick={() => setBotToExport(bot)}
        className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none"
      >
        <Download className="w-3.5 h-3.5 text-[var(--text-muted)]" />
        <span>导出智能体</span>
      </DropdownMenu.Item>

      <DropdownMenu.Item
        onClick={() => setBotToDelete(bot)}
        className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-rose-500/10 text-rose-600 dark:text-rose-400 outline-none"
      >
        <Trash2 className="w-3.5 h-3.5" />
        <span>删除智能体</span>
      </DropdownMenu.Item>
    </>
  );

  const renderBotItem = (bot: BotConfig) => (
    <SidebarBotRow
      key={bot.id}
      bot={bot}
      isActive={bot.id === activeBotId}
      running={isBotCurrentlyActive(bot.id, activeBotId, isLiveRunning, runningBotIds, botStatuses)}
      unread={unreadOfBot(bot.id, unreadByBot, activeBotId)}
      pendingApprovalsCount={pendingApprovalsByBotId.get(bot.id) ?? 0}
      botSchedules={schedulesByBotId.get(bot.id) ?? []}
      onSelect={() => {
        onSelectBot(bot.id);
        onCloseMobile?.();
      }}
      onOpenSchedules={() => {
        onSelectBot(bot.id);
        onOpenSchedulesForBot?.(bot.id);
        onCloseMobile?.();
      }}
      menuContent={renderBotMenuItems(bot)}
    />
  );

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
        className={cn(
          'fixed inset-y-0 left-0 z-50 w-[272px] max-w-[85vw] h-full h-[100dvh] bg-[var(--bg-canvas)] text-[var(--text-primary)] flex flex-col border-r border-[var(--border-subtle)] shadow-lg transition-all duration-200 ease-out md:static md:h-[calc(100%-1rem)] md:my-2 md:ml-2 md:mr-2 md:rounded-[var(--radius-xl)] md:border md:border-[var(--border-subtle)] md:bg-[var(--bg-surface)] md:shadow-xs md:translate-x-0 overflow-hidden select-none',
          desktopCollapsed ? 'md:w-[68px]' : 'md:w-[258px]',
          mobileOpen ? 'translate-x-0' : '-translate-x-full md:translate-x-0',
        )}
      >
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
              {allVisibleBots.length}
            </span>
          </div>

          <div className="flex items-center gap-1">
            {!desktopCollapsed && (
              <Hint label="命令面板 (⌘K)">
                <button
                  type="button"
                  onClick={triggerCommandPalette}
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
                onClick={toggleDesktopCollapse}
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
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="筛选智能体…"
                aria-label="筛选智能体"
                className="w-full h-8 pl-8 pr-7 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--border-strong)] focus:bg-[var(--bg-elevated)] transition-colors"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="清除筛选"
                  className="absolute right-2 p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>
        )}

        {/* 桌面收起态：极简头像轨 */}
        {desktopCollapsed ? (
          <div className="hidden md:flex flex-1 flex-col items-center gap-2 overflow-y-auto py-3 px-2">
            {allVisibleBots.map((bot) => {
              const isActive = bot.id === activeBotId;
              const running = isBotCurrentlyActive(
                bot.id,
                activeBotId,
                isLiveRunning,
                runningBotIds,
                botStatuses,
              );
              const unread = unreadOfBot(bot.id, unreadByBot, activeBotId);
              const status = botStatusOf(unread, running);
              return (
                <Hint key={bot.id} label={bot.name} side="right">
                  <button
                    type="button"
                    onClick={() => onSelectBot(bot.id)}
                    aria-label={bot.name}
                    className={cn(
                      'relative p-1.5 rounded-[var(--radius-md)] transition-all cursor-pointer border',
                      isActive
                        ? 'bg-[var(--bg-elevated)] border-[var(--border-strong)] shadow-xs'
                        : 'border-transparent hover:bg-[var(--bg-hover)]',
                    )}
                  >
                    <BotAvatarIcon avatar={bot.avatar} name={bot.name} size="md" />
                    {status !== 'idle' && (
                      <span
                        aria-hidden="true"
                        className={cn(
                          'absolute bottom-1 right-1 h-2.5 w-2.5 rounded-full ring-2 ring-[var(--bg-canvas)]',
                          status === 'running' ? 'bg-emerald-500 animate-pulse' : 'bg-rose-500',
                        )}
                      />
                    )}
                  </button>
                </Hint>
              );
            })}
          </div>
        ) : (
          /* 智能体列表滚动区 */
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
                      onToggleCollapse={() => toggleGroup(group.id)}
                      onTogglePin={() => void onToggleGroupPin(group.id, !group.pinned)}
                      onRename={onRenameGroup ? () => setGroupToRename(group) : undefined}
                      onDelete={onDeleteGroup ? () => setGroupToDelete(group) : undefined}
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
                      onClick={() => setShowHidden(!showHidden)}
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
        )}

        {/* 底部真实系统状态与操作栏 */}
        <div
          className={cn(
            'p-2.5 pb-[calc(0.625rem_+_env(safe-area-inset-bottom,0px))] border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 space-y-2',
            desktopCollapsed && 'md:px-1.5',
          )}
        >
          {!desktopCollapsed && (
            <div className="flex items-center justify-between gap-1.5">
              <ThemeSwitcher variant="compact" size="xs" />

              <div className="flex items-center gap-0.5 text-[var(--text-muted)]">
                <Hint label="新建分组">
                  <button
                    aria-label="新建分组"
                    type="button"
                    onClick={() => {
                      onCreateGroup();
                      onCloseMobile?.();
                    }}
                    className="p-1.5 rounded-[var(--radius-sm)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                  >
                    <FolderPlus className="w-3.5 h-3.5" />
                  </button>
                </Hint>
                <Hint label="新建智能体">
                  <button
                    aria-label="新建智能体"
                    type="button"
                    onClick={() => {
                      onCreateBot();
                      onCloseMobile?.();
                    }}
                    className="p-1.5 rounded-[var(--radius-sm)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </Hint>
                <Hint label={notifLabel}>
                  <button
                    aria-label={notifLabel}
                    type="button"
                    onClick={handleToggleNotifications}
                    className={cn(
                      'p-1.5 rounded-[var(--radius-sm)] transition-colors cursor-pointer',
                      notif.active
                        ? 'text-[var(--accent-brand)] hover:bg-[var(--bg-hover)]'
                        : 'hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
                    )}
                  >
                    {notif.active ? <Bell className="w-3.5 h-3.5" /> : <BellOff className="w-3.5 h-3.5" />}
                  </button>
                </Hint>
                <Hint label="平台与模型设置">
                  <button
                    aria-label="平台与模型设置"
                    type="button"
                    onClick={() => {
                      onOpenSettings();
                      onCloseMobile?.();
                    }}
                    className="p-1.5 rounded-[var(--radius-sm)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                  >
                    <Settings className="w-3.5 h-3.5" />
                  </button>
                </Hint>
              </div>
            </div>
          )}

          <div
            className={cn(
              'flex items-center',
              desktopCollapsed ? 'flex-col gap-1.5' : 'justify-between',
            )}
          >
            <Hint label={hasUpdate ? '有新版本可更新 · 查看版本信息与更新' : '查看版本信息与更新'}>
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
                    {version ? (version.startsWith('v') ? version : `v${version}`) : '已连接'}
                  </span>
                )}
                {/* 角标只是提示，点击行为与版本号一致（进入关于页由用户自己决定升不升）。 */}
                {hasUpdate && <UpdateBadgeDot />}
              </button>
            </Hint>

            {desktopCollapsed && (
              <>
                <Hint label={notifLabel} side="right">
                  <button
                    aria-label={notifLabel}
                    type="button"
                    onClick={handleToggleNotifications}
                    className={cn(
                      'p-1.5 rounded-[var(--radius-sm)] transition-colors cursor-pointer',
                      notif.active
                        ? 'text-[var(--accent-brand)] hover:bg-[var(--bg-hover)]'
                        : 'text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
                    )}
                  >
                    {notif.active ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
                  </button>
                </Hint>
                <Hint label="平台与模型设置" side="right">
                  <button
                    aria-label="平台与模型设置"
                    type="button"
                    onClick={() => onOpenSettings()}
                    className="p-1.5 rounded-[var(--radius-sm)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                  >
                    <Settings className="w-4 h-4" />
                  </button>
                </Hint>
              </>
            )}
          </div>
        </div>

        {/* 删除智能体确认弹窗（R-17 段 3 / D209）：懒加载；里面那个「连对话一起删」的勾选**默认不勾** */}
        {botToDelete ? (
          <Suspense fallback={<ModalSkeleton label="正在加载删除确认…" />}>
            <DeleteBotDialog
              open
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
          <Suspense fallback={<ModalSkeleton label="正在准备导出…" />}>
            <ExportBotDialog
              open
              onOpenChange={(open) => {
                if (!open) setBotToExport(null);
              }}
              bot={botToExport}
            />
          </Suspense>
        ) : null}

        {/* 重命名分组弹窗（首屏还债第二轮：点开才加载，perf/web-headroom） */}
        {onRenameGroup && groupToRename ? (
          <Suspense fallback={<ModalSkeleton label="正在加载分组信息…" />}>
            <GroupNameModal
              open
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
          title={`删除分组「${groupToDelete?.name}」`}
          description="确定要删除此文件夹/分组吗？删除后，该分组下的所有智能体会自动移至「全部智能体」，智能体本身不会被删除。"
          confirmText="确认删除"
          onConfirm={async () => {
            if (groupToDelete && onDeleteGroup) {
              await onDeleteGroup(groupToDelete.id);
              setGroupToDelete(null);
            }
          }}
        />
      </aside>
    </>
  );
};
