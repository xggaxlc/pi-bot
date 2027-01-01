import type { SettingsTab } from '../../store/route';
import type { UnreadRow } from '../../lib/unread';
import type {
  ApprovalRequest,
  BotConfig,
  BotGroup,
  ReorderBotsRequest,
  ReorderGroupsRequest,
  ScheduledTask,
} from '../../types';
import type { SidebarViewMode } from './sidebarActivity';

export interface SidebarProps {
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
