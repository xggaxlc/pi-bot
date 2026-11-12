import React, { lazy, Suspense, useMemo, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { PiBotLogo } from '../../components/PiBotLogo';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { ModalSkeleton } from '../../ui/ModalSkeleton';
import { BotConfig, BotGroup, ApprovalRequest, ScheduledTask } from '../../types';
import { UpdateBadgeDot, useUpdateBadge } from '../../components/UpdateBadge';
import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FolderInput,
  FolderPlus,
  MoreVertical,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Settings,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import { Hint } from '../../components/Tooltip';
import { UNREAD_COUNT_CAP } from '../../lib/unread';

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

/**
 * 未读条数的显示文本：超过上限显示 `N+`。Bot 行徽标与分组标题徽标共用，避免两处上限口径漂移。
 */
export const formatUnreadCount = (count: number): string =>
  count >= UNREAD_COUNT_CAP ? `${UNREAD_COUNT_CAP}+` : String(count);

/** 单个 Bot 的未读数：当前打开的 Bot 恒为 0，缺失即视为无未读，负数与脏数据归一为 0。 */
export const unreadOfBot = (
  botId: string,
  unreadByBot: Record<string, number>,
  activeBotId: string | null,
): number => (botId === activeBotId ? 0 : Math.max(0, Math.floor(unreadByBot[botId] ?? 0)));

/**
 * 分组标题的未读汇总：只累加传进来的 Bot 列表（即该组当前可见、未被置顶移出的 Bot），
 * 返回 0 表示该组不渲染徽标。
 */
export const sumUnread = (
  bots: Array<{ id: string }>,
  unreadByBot: Record<string, number>,
  activeBotId: string | null,
): number => bots.reduce((total, bot) => total + unreadOfBot(bot.id, unreadByBot, activeBotId), 0);

/** 侧栏每只 Bot 的状态（R-08 / W-n）：需要你处理 > 在跑 > 空闲。 */
export type BotStatus = 'idle' | 'running' | 'needs-you';

/** 三种状态的徽标文案。文案就是判据的名字：读屏与测试都按它断言。 */
export const BOT_STATUS_LABEL: Record<BotStatus, string> = {
  idle: '空闲',
  running: '在跑',
  'needs-you': '需要你处理',
};

/** 徽标配色（文案在 `BOT_STATUS_LABEL`；颜色只是加速辨认，不是判据）。 */
const BOT_STATUS_CLASS: Record<BotStatus, string> = {
  idle: 'bg-white/70 text-zinc-500 border-zinc-200/90',
  running: 'bg-emerald-50 text-emerald-700 border-emerald-200/80',
  'needs-you': 'bg-rose-50 text-rose-700 border-rose-200/80',
};

/**
 * 一只 Bot 的状态。判据只有两条（R-08 规格）：
 * - 有未读（本窗口还没看过的助手回复 / 回执 = 侧栏那一行 > 0）→ **需要你处理**；
 * - 否则看板上有 `running` 的工作项 → **在跑**；
 * - 都不满足 → **空闲**。
 *
 * 「需要你处理」优先于「在跑」：一只 Bot 可以同时在跑又有未读，这时先让人看未读。
 */
export function botStatusOf(unread: number, running: boolean): BotStatus {
  if (unread > 0) return 'needs-you';
  return running ? 'running' : 'idle';
}

/** 徽标上的一句话（`title`）：把判据说出来，不只靠颜色。 */
export const botStatusHint = (status: BotStatus, unread: number): string =>
  status === 'needs-you'
    ? `需要你处理：${formatUnreadCount(unread)} 条未读`
    : status === 'running'
      ? '在跑：看板上有正在执行的工作'
      : '空闲：没有未读，也没有在跑的工作';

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
  onOpenSettings: (tab?: string) => void;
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
  const [userToggledGroups, setUserToggledGroups] = useState<Record<string, boolean>>({});
  const [showHidden, setShowHidden] = useState(false);
  const [botToDelete, setBotToDelete] = useState<BotConfig | null>(null);
  const [botToExport, setBotToExport] = useState<BotConfig | null>(null);
  const [groupToDelete, setGroupToDelete] = useState<BotGroup | null>(null);
  const [groupToRename, setGroupToRename] = useState<BotGroup | null>(null);

  // 有没有新版本（只是提示，不触发升级）；节奏与缓存策略见 `lib/updateBadge.ts`。
  const hasUpdate = useUpdateBadge();

  const activeBot = bots.find((b) => b.id === activeBotId) || bots[0];

  const isGroupCollapsed = (groupId: string): boolean => {
    if (userToggledGroups[groupId] !== undefined) {
      return userToggledGroups[groupId];
    }
    // 默认折叠：只有当前激活 Bot 所在分组、或置顶分组才展开；未激活且未置顶的分组默认折叠
    const group = groups.find((g) => g.id === groupId);
    const isPinned = Boolean(group?.pinned);
    const isActiveBotGroup = activeBot?.group === groupId;
    return !(isPinned || isActiveBotGroup);
  };

  const toggleGroup = (groupId: string) => {
    const current = isGroupCollapsed(groupId);
    setUserToggledGroups((prev) => ({ ...prev, [groupId]: !current }));
  };

  // 分组排序：加了 Pin 的分组排在最前面！未置顶排在后面；组内保持原顺序
  const sortedGroups = useMemo(() => {
    const pinned: BotGroup[] = [];
    const unpinned: BotGroup[] = [];
    for (const group of groups) {
      if (group.pinned) {
        pinned.push(group);
      } else {
        unpinned.push(group);
      }
    }
    return [...pinned, ...unpinned];
  }, [groups]);

  const hiddenBots = bots.filter((b) => b.hidden);
  const allVisibleBots = useMemo(() => bots.filter((b) => !b.hidden), [bots]);
  const pinnedBots = useMemo(() => allVisibleBots.filter((b) => b.pinned), [allVisibleBots]);
  const unpinnedBots = useMemo(() => allVisibleBots.filter((b) => !b.pinned), [allVisibleBots]);

  const groupMap = new Map<string, BotConfig[]>();
  const ungroupedBots: BotConfig[] = [];

  for (const bot of unpinnedBots) {
    if (bot.group) {
      const list = groupMap.get(bot.group) || [];
      list.push(bot);
      groupMap.set(bot.group, list);
    } else {
      ungroupedBots.push(bot);
    }
  }

  // 检查某个 Bot 是否正在运行/回复。
  // 选中的 Bot 以真实 run 状态为准（它可能正在跑一段不属于任务的回复）；其它 Bot 看任务列表，
  // 再退回 `botStatuses`（服务端给的是 'idle' | 'busy'，历史版本可能给 'running' / 'active'）。
  const isBotActive = (botId: string) => {
    if (botId === activeBotId) return isLiveRunning;
    const status = botStatuses[botId];
    return runningBotIds.has(botId) || status === 'busy' || status === 'running' || status === 'active';
  };

  const pendingApprovalsByBotId = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of approvals) {
      if (a.status === 'pending') {
        map.set(a.botId, (map.get(a.botId) ?? 0) + 1);
      }
    }
    return map;
  }, [approvals]);

  const schedulesByBotId = useMemo(() => {
    const map = new Map<string, ScheduledTask[]>();
    for (const s of schedules) {
      const list = map.get(s.botId);
      if (list) list.push(s);
      else map.set(s.botId, [s]);
    }
    return map;
  }, [schedules]);

  // 渲染单个 Bot 项
  const renderBotItem = (bot: BotConfig) => {
    const isActive = bot.id === activeBotId;
    const running = isBotActive(bot.id);
    const unread = unreadOfBot(bot.id, unreadByBot, activeBotId);
    const status = botStatusOf(unread, running);
    const unreadLabel = `${formatUnreadCount(unread)} 条未读`;

    const pendingApprovalsCount = pendingApprovalsByBotId.get(bot.id) ?? 0;
    const botSchedules = schedulesByBotId.get(bot.id) ?? [];
    const runningSchedulesCount = botSchedules.filter((s) => Boolean(s.runningRunId)).length;
    const enabledSchedulesCount = botSchedules.filter((s) => s.enabled).length;
    const scheduleTooltip =
      botSchedules.length > 0
        ? botSchedules
            .slice(0, 4)
            .map(
              (s) =>
                `${s.runningRunId ? '● 执行中' : s.enabled ? '✓ 启用' : '⏸ 暂停'} · ${s.title}（${s.scheduleSummary}）`,
            )
            .join('\n')
        : '';

    return (
      <div
        key={bot.id}
        onClick={() => {
          onSelectBot(bot.id);
          onCloseMobile?.();
        }}
        className={`group relative w-full flex items-center justify-between px-2.5 py-2 rounded-xl text-left transition-all cursor-pointer ${
          isActive
            ? 'bg-zinc-200/90 text-zinc-900 shadow-2xs font-medium'
            : 'text-zinc-700 hover:bg-zinc-200/50'
        }`}
      >
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <BotAvatarIcon avatar={bot.avatar} name={bot.name} size="md" />
          <div className="flex-1 min-w-0">
            <div className="text-xs font-medium flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 truncate">{bot.name}</span>
              {/* 状态徽标（R-08）：空闲 / 在跑 / 需要你处理。文案在 `BOT_STATUS_LABEL`，判据在 `botStatusOf()`。 */}
              <span
                data-bot-status={status}
                title={botStatusHint(status, unread)}
                className={`shrink-0 whitespace-nowrap px-1.5 py-0.2 rounded-full text-[10px] font-medium border ${BOT_STATUS_CLASS[status]}`}
              >
                {BOT_STATUS_LABEL[status]}
              </span>
              {unread > 0 && (
                // 只靠颜色不行：`aria-label` 把条数说出来，读到红色也读得到数字。
                <span
                  role="status"
                  aria-label={unreadLabel}
                  title={unreadLabel}
                  className="min-w-[16px] h-4 px-1 rounded-full bg-rose-500 text-white text-[10px] font-semibold leading-4 text-center tabular-nums shrink-0"
                >
                  {formatUnreadCount(unread)}
                </span>
              )}
              {running && (
                <span className="relative flex h-2 w-2 flex-shrink-0">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
                </span>
              )}
              {pendingApprovalsCount > 0 && (
                <span className="flex shrink-0 whitespace-nowrap items-center gap-1 px-1.5 py-0.2 rounded-full bg-amber-100 text-amber-800 text-[10px] font-semibold border border-amber-200/80 animate-pulse">
                  <ShieldAlert className="w-2.5 h-2.5 text-amber-600 shrink-0" />
                  <span>待审批</span>
                </span>
              )}
              {(runningSchedulesCount > 0 || enabledSchedulesCount > 0) && (
                <Hint label={scheduleTooltip}>
                  <button
                    type="button"
                    aria-label={`${bot.name} 的定时任务`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectBot(bot.id);
                      onOpenSchedulesForBot?.(bot.id);
                      onCloseMobile?.();
                    }}
                    className={`flex shrink-0 whitespace-nowrap items-center gap-0.5 px-1.5 py-0.2 rounded-full text-[10px] font-medium border tabular-nums cursor-pointer transition-colors ${
                      runningSchedulesCount > 0
                        ? 'bg-blue-100 text-blue-800 border-blue-200'
                        : 'bg-white/80 text-zinc-600 border-zinc-200/90 hover:border-zinc-300'
                    }`}
                  >
                    <CalendarClock className="w-2.5 h-2.5 flex-shrink-0" />
                    <span>{runningSchedulesCount > 0 ? `${runningSchedulesCount}运行` : enabledSchedulesCount}</span>
                  </button>
                </Hint>
              )}
            </div>
            {running && (
              <div className="text-[11px] truncate mt-0.5 text-emerald-600 font-medium">
                正在思考与回复…
              </div>
            )}
          </div>
        </div>

        {/* 操作菜单 ··· */}
        <div className="ml-1 flex-shrink-0" onClick={(e) => e.stopPropagation()}>
          <DropdownMenu.Root>
            {/* 解耦双重 asChild：DropdownMenu.Trigger asChild 直接包裹真实 <button> 节点，消除 ref 竞争与合成事件覆盖 */}
            <DropdownMenu.Trigger asChild>
              <button
                aria-label="更多操作"
                title="更多操作"
                type="button"
                className="w-6 h-6 rounded-md flex items-center justify-center opacity-70 md:opacity-30 md:group-hover:opacity-100 hover:bg-zinc-300/60 text-zinc-500 hover:text-zinc-800 transition-all cursor-pointer"
              >
                <MoreVertical className="w-3.5 h-3.5" />
              </button>
            </DropdownMenu.Trigger>

            <DropdownMenu.Portal>
              <DropdownMenu.Content
                align="end"
                sideOffset={4}
                className="w-48 bg-white rounded-2xl shadow-xl border border-zinc-200 p-1.5 z-50 text-xs animate-in fade-in-50 zoom-in-95 outline-none select-none"
              >
                {/* 置顶 / 取消置顶 */}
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

                {/* 移动到文件夹 */}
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

                {/* 克隆 */}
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

                {/* 删除 */}
                <DropdownMenu.Item
                  onClick={() => setBotToDelete(bot)}
                  className="w-full flex items-center gap-2 px-3 py-1.5 rounded-xl cursor-pointer hover:bg-red-50 text-red-600 outline-none"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>删除智能体</span>
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>
      </div>
    );
  };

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
        {/* 置顶智能体 */}
        {pinnedBots.length > 0 && (
          <div className="space-y-1">
            <div className="px-2.5 py-1 text-[11px] font-semibold text-zinc-400 uppercase tracking-wider flex items-center justify-between">
              <span className="flex items-center gap-1.5">
                <Pin className="w-3 h-3 text-amber-500 fill-amber-500" />
                <span>置顶</span>
              </span>
              <span className="text-[10px] font-normal">{pinnedBots.length}</span>
            </div>
            <div className="space-y-0.5">
              {pinnedBots.map((bot) => renderBotItem(bot))}
            </div>
          </div>
        )}

        {/* 分组列表 */}
        {sortedGroups.map((group) => {
          const groupBots = groupMap.get(group.id) || groupMap.get(group.name) || [];
          const isCollapsed = isGroupCollapsed(group.id);
          // 组内未读汇总：`groupBots` 已排除隐藏 Bot 与被置顶移出的 Bot，所以不会与置顶区重复统计。
          // 折叠与展开都渲染，折叠后也能看到组里还有多少未读。
          const groupUnread = sumUnread(groupBots, unreadByBot, activeBotId);
          const groupUnreadLabel = `${group.name} 分组内 ${formatUnreadCount(groupUnread)} 条未读`;

          return (
            <div key={group.id} className="space-y-1">
              <div className="w-full flex items-center justify-between px-2.5 py-1 text-xs font-semibold text-zinc-500 hover:text-zinc-800 transition-colors group">
                <button
                  type="button"
                  onClick={() => toggleGroup(group.id)}
                  className="flex items-center gap-1.5 flex-1 min-w-0 text-left cursor-pointer"
                >
                  {group.pinned && (
                    <Pin className="w-3.5 h-3.5 text-amber-500 fill-amber-500 shrink-0" />
                  )}
                  <span className="truncate">{group.name}</span>
                  {groupUnread > 0 && (
                    // 与 Bot 行徽标同款（rose 底白字圆角），字号/高度适配标题行；aria-label + title 兜底读屏与长按提示。
                    <span
                      role="status"
                      aria-label={groupUnreadLabel}
                      title={groupUnreadLabel}
                      className="min-w-[14px] h-[15px] px-1 rounded-full bg-rose-500 text-white text-[10px] font-semibold leading-[15px] text-center tabular-nums shrink-0"
                    >
                      {formatUnreadCount(groupUnread)}
                    </span>
                  )}
                  <span className="text-[10px] text-zinc-400 font-normal">
                    {groupBots.length}
                  </span>
                </button>

                <div className="flex items-center gap-0.5">
                  <DropdownMenu.Root>
                    <DropdownMenu.Trigger asChild>
                      <button
                        aria-label="分组操作"
                        title="分组操作"
                        type="button"
                        className="w-5 h-5 rounded-md flex items-center justify-center opacity-0 group-hover:opacity-100 hover:bg-zinc-200/80 text-zinc-400 hover:text-zinc-700 transition-all cursor-pointer"
                      >
                        <MoreVertical className="w-3 h-3" />
                      </button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content
                        align="end"
                        sideOffset={4}
                        className="w-36 bg-white rounded-xl shadow-xl border border-zinc-200 p-1 z-50 text-xs animate-in fade-in-50 zoom-in-95 outline-none select-none"
                      >
                        <DropdownMenu.Item
                          onClick={() => void onToggleGroupPin(group.id, !group.pinned)}
                          className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg cursor-pointer hover:bg-zinc-50 text-zinc-700 outline-none"
                        >
                          {group.pinned ? (
                            <>
                              <PinOff className="w-3.5 h-3.5 text-amber-500" />
                              <span>取消置顶</span>
                            </>
                          ) : (
                            <>
                              <Pin className="w-3.5 h-3.5 text-zinc-400" />
                              <span>置顶分组</span>
                            </>
                          )}
                        </DropdownMenu.Item>

                        {onRenameGroup && (
                          <DropdownMenu.Item
                            onClick={() => setGroupToRename(group)}
                            className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg cursor-pointer hover:bg-zinc-50 text-zinc-700 outline-none"
                          >
                            <Pencil className="w-3.5 h-3.5 text-zinc-400" />
                            <span>重命名分组</span>
                          </DropdownMenu.Item>
                        )}

                        {onDeleteGroup && (
                          <DropdownMenu.Item
                            onClick={() => setGroupToDelete(group)}
                            className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg cursor-pointer hover:bg-red-50 text-red-600 outline-none"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>删除分组</span>
                          </DropdownMenu.Item>
                        )}
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>

                  <button
                    type="button"
                    onClick={() => toggleGroup(group.id)}
                    className="p-0.5 text-zinc-400 hover:text-zinc-600 cursor-pointer"
                  >
                    <ChevronDown
                      className={`w-3.5 h-3.5 transition-transform ${
                        isCollapsed ? '-rotate-90' : ''
                      }`}
                    />
                  </button>
                </div>
              </div>

              {!isCollapsed && (
                <div className="space-y-0.5">
                  {groupBots.length === 0 ? (
                    <div className="px-3 py-2 text-[11px] text-zinc-400 italic">
                      空文件夹 (可通过 Bot 菜单移动至此)
                    </div>
                  ) : (
                    groupBots.map((bot) => renderBotItem(bot))
                  )}
                </div>
              )}
            </div>
          );
        })}

        {/* 全部未分组智能体 */}
        {ungroupedBots.length > 0 && (
          <div className="space-y-1">
            <div className="px-2.5 py-1 text-[11px] font-semibold text-zinc-400 uppercase tracking-wider flex items-center justify-between">
              <span>全部智能体</span>
              <span className="text-[10px] font-normal">{ungroupedBots.length}</span>
            </div>
            <div className="space-y-0.5">
              {ungroupedBots.map((bot) => renderBotItem(bot))}
            </div>
          </div>
        )}

        {/* 已隐藏智能体 */}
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
            {showHidden && (
              <div className="space-y-0.5 mt-1">
                {hiddenBots.map((bot) => renderBotItem(bot))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 底部真实系统状态与操作栏 */}
      <div className="p-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] border-t border-zinc-200/70 bg-[#fafafa]/90 flex items-center justify-between">
        <Hint label={hasUpdate ? '有新版本可更新 · 点此查看平台关于与平滑升级' : '点击查看平台关于与平滑升级'}>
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
          <Hint label="新建文件夹/分组">
            <button
              aria-label="新建文件夹/分组"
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
