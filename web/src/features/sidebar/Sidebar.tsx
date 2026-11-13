import React, { lazy, Suspense, useMemo } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FolderInput,
  FolderPlus,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Settings,
  Trash2,
  X,
} from 'lucide-react';
import { PiBotLogo } from '../../components/PiBotLogo';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { ModalSkeleton } from '../../ui/ModalSkeleton';
import { BotConfig, BotGroup, ApprovalRequest, ScheduledTask } from '../../types';
import type { SettingsTab } from '../../store/route';
import { UpdateBadgeDot, useUpdateBadge } from '../../components/UpdateBadge';
import { Hint } from '../../components/Tooltip';
import {
  countPendingApprovals,
  groupSchedulesByBot,
  groupUnpinnedBots,
  isBotCurrentlyActive,
  sortSidebarGroups,
  sumUnread,
  unreadOfBot,
} from './sidebarHelpers';
import { SidebarBotRow } from './SidebarBotRow';
import { SidebarGroupRow } from './SidebarGroupRow';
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

  const renderBotMenuItems = (bot: BotConfig) => (
    <>
      <DropdownMenu.Item
        onClick={() => void onToggleBotPin(bot.id, !bot.pinned)}
        className="w-full flex items-center gap-2 px-3 py-1.5 rounded-xl cursor-pointer hover:bg-zinc-50 text-zinc-700 outline-none"
      >
        {bot.pinned ? (
          <>
            <PinOff className="w-3.5 h-3.5 text-amber-500" />
            <span>取消置顶</span>
          </>
        ) : (
          <>
            <Pin className="w-3.5 h-3.5 text-zinc-400" />
            <span>置顶</span>
          </>
        )}
      </DropdownMenu.Item>

      <DropdownMenu.Item
        onClick={() => onEditBot(bot)}
        className="w-full flex items-center gap-2 px-3 py-1.5 rounded-xl cursor-pointer hover:bg-zinc-50 text-zinc-700 outline-none"
      >
        <Pencil className="w-3.5 h-3.5 text-zinc-400" />
        <span>编辑</span>
      </DropdownMenu.Item>

      <DropdownMenu.Sub>
        <DropdownMenu.SubTrigger className="w-full flex items-center justify-between px-3 py-1.5 rounded-xl cursor-pointer hover:bg-zinc-50 text-zinc-700 outline-none">
          <div className="flex items-center gap-2">
            <FolderInput className="w-3.5 h-3.5 text-zinc-400" />
            <span>移动到文件夹</span>
          </div>
          <ChevronRight className="w-3.5 h-3.5 text-zinc-400" />
        </DropdownMenu.SubTrigger>

        <DropdownMenu.Portal>
          <DropdownMenu.SubContent
            sideOffset={6}
            className="w-44 bg-white rounded-2xl shadow-xl border border-zinc-200 p-1.5 z-50 text-xs animate-in fade-in-50 zoom-in-95 outline-none select-none"
          >
            <DropdownMenu.Item
              onClick={() => onMoveBot(bot.id, null)}
              className={`flex items-center px-3 py-1.5 rounded-xl cursor-pointer hover:bg-zinc-50 outline-none ${
                !bot.group ? 'font-semibold text-emerald-700 bg-emerald-50/50' : 'text-zinc-700'
              }`}
            >
              未分组
            </DropdownMenu.Item>

            {groups.map((g) => (
              <DropdownMenu.Item
                key={g.id}
                onClick={() => onMoveBot(bot.id, g.id)}
                className={`flex items-center px-3 py-1.5 rounded-xl cursor-pointer hover:bg-zinc-50 outline-none truncate ${
                  bot.group === g.id ? 'font-semibold text-emerald-700 bg-emerald-50/50' : 'text-zinc-700'
                }`}
              >
                {g.name}
              </DropdownMenu.Item>
            ))}
          </DropdownMenu.SubContent>
        </DropdownMenu.Portal>
      </DropdownMenu.Sub>

      <DropdownMenu.Item
        onClick={() => onCloneBot(bot)}
        className="w-full flex items-center gap-2 px-3 py-1.5 rounded-xl cursor-pointer hover:bg-zinc-50 text-zinc-700 outline-none"
      >
        <Copy className="w-3.5 h-3.5 text-zinc-400" />
        <span>克隆智能体</span>
      </DropdownMenu.Item>

      {/* 导出（R-17 段 3 / D209）：只读 zip，弹窗里再说清「不含密钥」 */}
      <DropdownMenu.Item
        onClick={() => setBotToExport(bot)}
        className="w-full flex items-center gap-2 px-3 py-1.5 rounded-xl cursor-pointer hover:bg-zinc-50 text-zinc-700 outline-none"
      >
        <Download className="w-3.5 h-3.5 text-zinc-400" />
        <span>导出智能体</span>
      </DropdownMenu.Item>

      <DropdownMenu.Item
        onClick={() => setBotToDelete(bot)}
        className="w-full flex items-center gap-2 px-3 py-1.5 rounded-xl cursor-pointer hover:bg-red-50 text-red-600 outline-none"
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
        className={`fixed inset-0 bg-black/40 backdrop-blur-xs z-40 md:hidden transition-opacity duration-200 ${
          mobileOpen ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
        onClick={onCloseMobile}
        onTouchMove={(e) => e.preventDefault()}
        aria-hidden="true"
      />

      <aside
        className={`fixed inset-y-0 left-0 z-50 w-[270px] max-w-[85vw] h-full h-[100dvh] bg-[#f5f5f7] flex flex-col border-r border-zinc-200/80 shadow-2xl transition-transform duration-200 ease-out md:static md:w-[250px] md:h-full md:shadow-none md:translate-x-0 select-none ${
          mobileOpen ? 'translate-x-0' : '-translate-x-full md:translate-x-0'
        }`}
      >
        {/* 顶部品牌栏 */}
        <div className="px-3.5 pt-[calc(0.75rem_+_env(safe-area-inset-top,0px))] pb-2.5 flex items-center justify-between border-b border-zinc-200/60 bg-white/70">
          <div className="flex items-center gap-2">
            <PiBotLogo size={22} className="flex-shrink-0" />
            <span className="font-bold text-sm tracking-tight text-zinc-900">Pi-bot</span>
            <span className="text-xs text-zinc-400 font-normal ml-0.5">{allVisibleBots.length}</span>
          </div>
          {onCloseMobile && (
            <button
              type="button"
              onClick={onCloseMobile}
              className="md:hidden p-1 rounded-lg text-zinc-400 hover:text-zinc-700 hover:bg-zinc-200/60 transition-colors"
              aria-label="关闭侧边栏"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* 智能体列表滚动区 */}
        <div className="flex-1 overflow-y-auto px-2 py-3 space-y-4">
          {pinnedBots.length > 0 && (
            <div className="space-y-1">
              <div className="px-2.5 py-1 text-[11px] font-semibold text-zinc-400 uppercase tracking-wider flex items-center justify-between">
                <span className="flex items-center gap-1.5">
                  <Pin className="w-3 h-3 text-amber-500 fill-amber-500" />
                  <span>置顶</span>
                </span>
                <span className="text-[10px] font-normal">{pinnedBots.length}</span>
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
              <div className="px-2.5 py-1 text-[11px] font-semibold text-zinc-400 uppercase tracking-wider flex items-center justify-between">
                <span>全部智能体</span>
                <span className="text-[10px] font-normal">{ungroupedBots.length}</span>
              </div>
              <div className="space-y-0.5">{ungroupedBots.map((bot) => renderBotItem(bot))}</div>
            </div>
          )}

          {hiddenBots.length > 0 && (
            <div className="pt-2">
              <button
                type="button"
                onClick={() => setShowHidden(!showHidden)}
                className="w-full flex items-center justify-between px-2.5 py-1 text-xs text-zinc-400 hover:text-zinc-600 transition-colors"
              >
                <span>已隐藏 ({hiddenBots.length})</span>
                <ChevronDown className={`w-3.5 h-3.5 transition-transform ${showHidden ? 'rotate-180' : ''}`} />
              </button>
              {showHidden && <div className="space-y-0.5 mt-1">{hiddenBots.map((bot) => renderBotItem(bot))}</div>}
            </div>
          )}
        </div>

        {/* 底部真实系统状态与操作栏 */}
        <div className="p-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] border-t border-zinc-200/70 bg-[#fafafa]/90 flex items-center justify-between">
          <Hint label={hasUpdate ? '有新版本可更新 · 查看版本信息与更新' : '查看版本信息与更新'}>
            <button
              type="button"
              onClick={() => {
                onOpenSettings('about');
                onCloseMobile?.();
              }}
              className="flex items-center gap-2 px-1.5 py-1 -ml-1 rounded-lg hover:bg-zinc-200/60 transition-colors text-left group cursor-pointer"
            >
              <span className="w-2 h-2 rounded-full bg-emerald-500 shadow-xs flex-shrink-0"></span>
              <span className="font-mono text-[11.5px] font-medium text-zinc-600 group-hover:text-zinc-900 transition-colors">
                {version ? (version.startsWith('v') ? version : `v${version}`) : 'v0.1.0'}
              </span>
              {/* 角标只是提示，点击行为与版本号一致（进入关于页由用户自己决定升不升）。 */}
              {hasUpdate && <UpdateBadgeDot />}
            </button>
          </Hint>

          <div className="flex items-center gap-1 text-zinc-400">
            <Hint label="新建分组">
              <button
                aria-label="新建分组"
                type="button"
                onClick={() => {
                  onCreateGroup();
                  onCloseMobile?.();
                }}
                className="p-1.5 rounded-lg hover:text-zinc-800 hover:bg-zinc-200/60 transition-colors cursor-pointer"
              >
                <FolderPlus className="w-4 h-4" />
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
                className="p-1.5 rounded-lg hover:text-zinc-800 hover:bg-zinc-200/60 transition-colors cursor-pointer"
              >
                <Plus className="w-4 h-4" />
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
                className="p-1.5 rounded-lg hover:text-zinc-800 hover:bg-zinc-200/60 transition-colors cursor-pointer"
              >
                <Settings className="w-4 h-4" />
              </button>
            </Hint>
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
