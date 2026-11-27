import { ApprovalRequest, BotConfig, BotGroup, ScheduledTask } from '../../types';
import { UNREAD_COUNT_CAP } from '../../lib/unread';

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

/** 侧栏每只 Bot 的状态（R-08 / W-n）：需要你处理 > 运行中 > 空闲。 */
export type BotStatus = 'idle' | 'running' | 'needs-you' | 'waiting';

/** 三种状态的徽标文案。运行中由头像绿色状态点表示，不再额外显示「在跑」二字。 */
export const BOT_STATUS_LABEL: Record<BotStatus, string> = {
  idle: '空闲',
  running: '',
  'needs-you': '需要你处理',
  waiting: '等待你的答复',
};

/** 徽标配色（文案在 `BOT_STATUS_LABEL`；颜色只是加速辨认，不是判据）。 */
export const BOT_STATUS_CLASS: Record<BotStatus, string> = {
  idle: 'text-[var(--text-muted)]',
  running: 'text-emerald-600 dark:text-emerald-400 font-medium',
  'needs-you': 'text-rose-600 dark:text-rose-400 font-medium',
  waiting: 'text-amber-600 dark:text-amber-400 font-medium',
};

/**
 * 一只 Bot 的状态。判据只有两条（R-08 规格）：
 * - 有未读（本窗口还没看过的助手回复 / 回执 = 侧栏那一行 > 0）→ **需要你处理**；
 * - 否则有正在进行的对话 / 看板任务 / 分身 / 定时运行 → **running**；
 * - 都不满足 → **空闲**。
 *
 * 「需要你处理」优先于「running」：一只 Bot 可以同时在执行又有未读，这时先让人看未读。
 */
export function botStatusOf(unread: number, running: boolean, waiting = false): BotStatus {
  if (waiting && !running) return 'waiting';
  if (unread > 0) return 'needs-you';
  return running ? 'running' : 'idle';
}

/** 徽标上的一句话（`title`）：把判据说出来，不只靠颜色。 */
export const botStatusHint = (status: BotStatus, unread: number): string =>
  status === 'needs-you'
    ? `需要你处理：${formatUnreadCount(unread)} 条未读`
    : status === 'running'
      ? '正在思考与执行工作中'
      : status === 'waiting' ? '等待你的答复' : '空闲：没有未读，也没有正在执行的工作';

/** 分组排序：置顶分组排在前面，组内保持原顺序。 */
export function sortSidebarGroups(groups: BotGroup[]): BotGroup[] {
  const pinned: BotGroup[] = [];
  const unpinned: BotGroup[] = [];
  for (const group of groups) {
    if (group.pinned) pinned.push(group);
    else unpinned.push(group);
  }
  return [...pinned, ...unpinned];
}

/** 按置顶、分组、未分组拆分可见 Bot 列表。 */
export function groupUnpinnedBots(unpinnedBots: BotConfig[]): {
  groupMap: Map<string, BotConfig[]>;
  ungroupedBots: BotConfig[];
} {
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
  return { groupMap, ungroupedBots };
}

/** 统计每个 Bot 待审批数量。 */
export function countPendingApprovals(approvals: ApprovalRequest[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const a of approvals) {
    if (a.status === 'pending') {
      map.set(a.botId, (map.get(a.botId) ?? 0) + 1);
    }
  }
  return map;
}

/** 按 Bot 聚合定时任务。 */
export function groupSchedulesByBot(schedules: ScheduledTask[]): Map<string, ScheduledTask[]> {
  const map = new Map<string, ScheduledTask[]>();
  for (const s of schedules) {
    const list = map.get(s.botId);
    if (list) list.push(s);
    else map.set(s.botId, [s]);
  }
  return map;
}

/** 生成定时任务徽标的 hover 提示文本。 */
export function formatScheduleTooltip(botSchedules: ScheduledTask[]): string {
  if (botSchedules.length === 0) return '';
  return botSchedules
    .slice(0, 4)
    .map(
      (s) =>
        `${s.runningRunId ? '● 执行中' : s.enabled ? '✓ 启用' : '⏸ 暂停'} · ${s.title}（${s.scheduleSummary}）`,
    )
    .join('\n');
}

/** 检查某个 Bot 是否正在运行/回复。 */
export function isBotCurrentlyActive(
  botId: string,
  activeBotId: string | null,
  isLiveRunning: boolean,
  runningBotIds: Set<string>,
  botStatuses: Record<string, string>,
): boolean {
  const status = botStatuses[botId];
  const backendBusy = runningBotIds.has(botId) || status === 'busy' || status === 'running' || status === 'active';
  if (botId === activeBotId) return isLiveRunning || backendBusy;
  return backendBusy;
}
