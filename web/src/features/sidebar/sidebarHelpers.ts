import {
  ApprovalRequest,
  BotConfig,
  BotGroup,
  ReorderBotsRequest,
  ReorderGroupsRequest,
  ScheduledTask,
} from '../../types';
import { UNREAD_COUNT_CAP } from '../../lib/unread';
import { t } from '../../lib/i18n';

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

export function getBotStatusLabel(status: BotStatus): string {
  switch (status) {
    case 'idle':
      return t('sidebar.status.idle');
    case 'needs-you':
      return t('sidebar.status.needsYou');
    case 'waiting':
      return t('sidebar.status.waiting');
    default:
      return '';
  }
}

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
    ? t('sidebar.status.hintNeedsYou', { count: formatUnreadCount(unread) })
    : status === 'running'
      ? t('sidebar.status.hintRunning')
      : status === 'waiting' ? t('sidebar.status.hintWaiting') : t('sidebar.status.hintIdle');

/** 升序序号比较：已明确排序的项排在未设置排序（`undefined`）的新增项之前。 */
export function compareOrderNumbers(a: number | undefined, b: number | undefined): number {
  if (a !== undefined && b !== undefined) return a - b;
  if (a !== undefined) return -1;
  if (b !== undefined) return 1;
  return 0;
}

/** 置顶 Bot 排序：优先按 `pinnedOrder`，再按 `sortOrder`、`createdAt`、`id`。 */
export function sortPinnedBots(bots: readonly BotConfig[]): BotConfig[] {
  return [...bots].sort(
    (a, b) =>
      compareOrderNumbers(a.pinnedOrder, b.pinnedOrder) ||
      compareOrderNumbers(a.sortOrder, b.sortOrder) ||
      a.createdAt - b.createdAt ||
      a.id.localeCompare(b.id),
  );
}

/** 分组内 / 未分组区 Bot 排序：按 `sortOrder`、`createdAt`、`id`。 */
export function sortSectionBots(bots: readonly BotConfig[]): BotConfig[] {
  return [...bots].sort(
    (a, b) =>
      compareOrderNumbers(a.sortOrder, b.sortOrder) ||
      a.createdAt - b.createdAt ||
      a.id.localeCompare(b.id),
  );
}

/** 分组排序：置顶分组排在前面（按 `pinnedOrder`），未置顶分组在后（按 `sortOrder`），缺省按创建时间。 */
export function sortSidebarGroups(groups: BotGroup[]): BotGroup[] {
  const pinned: BotGroup[] = [];
  const unpinned: BotGroup[] = [];
  for (const group of groups) {
    if (group.pinned) pinned.push(group);
    else unpinned.push(group);
  }
  pinned.sort(
    (a, b) =>
      compareOrderNumbers(a.pinnedOrder, b.pinnedOrder) ||
      compareOrderNumbers(a.sortOrder, b.sortOrder) ||
      a.createdAt - b.createdAt ||
      a.id.localeCompare(b.id),
  );
  unpinned.sort(
    (a, b) =>
      compareOrderNumbers(a.sortOrder, b.sortOrder) ||
      a.createdAt - b.createdAt ||
      a.id.localeCompare(b.id),
  );
  return [...pinned, ...unpinned];
}

/**
 * 侧栏视觉顺序上的第一只 Bot —— 默认 Bot（空 hash / hash 里的 id 已不存在）的判据。
 *
 * 顺序与侧栏渲染一致，且只复用侧栏自己的 `sortPinnedBots` / `sortSidebarGroups` / `groupUnpinnedBots`
 * (内含 `sortSectionBots`)，不另写一套排序：
 *
 * 1. 未隐藏的置顶 Bot 里，置顶区第一个；
 * 2. 没有可见置顶 Bot 时，按 `sortSidebarGroups`（置顶分组在前）找到第一个有成员的组，取组内第一个；
 * 3. 分组都没有成员时，取「全部智能体」（未分组）第一个。
 *
 * 隐藏 Bot 不参与（不能当默认项）；分组折叠只是本机把行藏起来，也不参与 —— 否则换一台浏览器默认项就变了。
 * 列表为空（或全部隐藏）→ `null`。
 *
 * 组 id 指向已删除分组的「孤儿」Bot 在侧栏里渲染不出来（`sortedGroups` 只含真实分组）；这类 Bot 排在最后兜底，
 * 免得列表非空却返回 `null`。
 */
export function firstSidebarBotId(bots: readonly BotConfig[], groups: readonly BotGroup[]): string | null {
  const visible = bots.filter((bot) => !bot.hidden);
  if (visible.length === 0) return null;

  const pinned = sortPinnedBots(visible.filter((bot) => bot.pinned === true));
  if (pinned.length > 0) return pinned[0].id;

  const { groupMap, ungroupedBots } = groupUnpinnedBots(
    visible.filter((bot) => bot.pinned !== true),
    groups,
  );
  for (const group of sortSidebarGroups([...groups])) {
    const groupBots = groupMap.get(group.id);
    if (groupBots && groupBots.length > 0) return groupBots[0].id;
  }
  return ungroupedBots[0]?.id ?? sortSectionBots(visible)[0]?.id ?? null;
}

/**
 * 解析 Bot 所属的规范分组 ID（优先精确匹配 `group.id`，其次回退旧数据 `group.name`）。
 * 确保同名/跨 ID 分组不会互相抢占成员，且统一归并到规范 `group.id`。
 */
export function resolveBotGroupId(
  bot: Pick<BotConfig, 'group'> | undefined,
  groups: readonly BotGroup[],
): string | null {
  const raw = bot?.group;
  if (!raw) return null;
  const byId = groups.find((g) => g.id === raw);
  if (byId) return byId.id;
  const byName = groups.find((g) => g.name === raw);
  return byName ? byName.id : raw;
}

/** 按置顶、分组、未分组拆分可见 Bot 列表（每组内已按顺序排好）。 */
export function groupUnpinnedBots(
  unpinnedBots: BotConfig[],
  groups?: readonly BotGroup[],
): {
  groupMap: Map<string, BotConfig[]>;
  ungroupedBots: BotConfig[];
} {
  const groupMap = new Map<string, BotConfig[]>();
  const ungroupedBots: BotConfig[] = [];
  for (const bot of sortSectionBots(unpinnedBots)) {
    const resolvedGroup = groups ? resolveBotGroupId(bot, groups) : bot.group || null;
    if (resolvedGroup) {
      const list = groupMap.get(resolvedGroup) || [];
      list.push(bot);
      groupMap.set(resolvedGroup, list);
    } else {
      ungroupedBots.push(bot);
    }
  }
  return { groupMap, ungroupedBots };
}

export type BotDropTarget =
  | { section: 'pinned'; index: number }
  | { section: 'group'; groupId: string; index: number }
  | { section: 'ungrouped'; index: number };

export type BotReorderPlan =
  | { ok: false }
  | { ok: true; changed: false }
  | {
      ok: true;
      changed: true;
      payload: ReorderBotsRequest;
      nextBots: BotConfig[];
      insertIndex: number;
    };

/** 计算 Bot 拖拽或键盘移位后的重排请求与乐观状态；强制隔离置顶区与非置顶区。 */
export function planBotReorder(params: {
  bots: readonly BotConfig[];
  groups: readonly BotGroup[];
  botId: string;
  target: BotDropTarget;
}): BotReorderPlan {
  const { bots, groups, botId, target } = params;
  const dragged = bots.find((bot) => bot.id === botId);
  if (!dragged || dragged.hidden) return { ok: false };

  const isPinnedBot = dragged.pinned === true;
  if (target.section === 'pinned' && !isPinnedBot) return { ok: false };
  if (target.section !== 'pinned' && isPinnedBot) return { ok: false };

  let current: BotConfig[];
  let targetGroup: BotGroup | undefined;
  if (target.section === 'pinned') {
    current = sortPinnedBots(bots.filter((bot) => !bot.hidden && bot.pinned === true));
  } else if (target.section === 'group') {
    targetGroup = groups.find((group) => group.id === target.groupId);
    if (!targetGroup) return { ok: false };
    current = sortSectionBots(
      bots.filter(
        (bot) =>
          !bot.hidden &&
          bot.pinned !== true &&
          resolveBotGroupId(bot, groups) === targetGroup!.id,
      ),
    );
  } else {
    current = sortSectionBots(bots.filter((bot) => !bot.hidden && bot.pinned !== true && !bot.group));
  }

  const oldIndex = current.findIndex((bot) => bot.id === botId);
  const clampedTarget = Math.max(0, Math.min(target.index, current.length));
  const insertAt = oldIndex !== -1 && clampedTarget > oldIndex ? clampedTarget - 1 : clampedTarget;
  if (oldIndex !== -1 && insertAt === oldIndex) {
    return { ok: true, changed: false };
  }

  const reordered = current.filter((bot) => bot.id !== botId);
  reordered.splice(insertAt, 0, dragged);
  const botIds = reordered.map((bot) => bot.id);
  const idToOrder = new Map(botIds.map((id, idx) => [id, idx]));
  const orderField = target.section === 'pinned' ? 'pinnedOrder' : 'sortOrder';

  const sameHiddenBucket = (bot: BotConfig): boolean => {
    if (!bot.hidden || idToOrder.has(bot.id)) return false;
    if (target.section === 'pinned') return bot.pinned === true;
    if (target.section === 'group') {
      return bot.pinned !== true && resolveBotGroupId(bot, groups) === targetGroup!.id;
    }
    return bot.pinned !== true && !bot.group;
  };
  const hiddenWithOrder = sortSectionBots(
    bots.filter((bot) => sameHiddenBucket(bot) && bot[orderField] !== undefined),
  );
  hiddenWithOrder.forEach((bot, offset) => {
    idToOrder.set(bot.id, botIds.length + offset);
  });

  const targetGroupId = target.section === 'group' ? target.groupId : target.section === 'ungrouped' ? null : undefined;
  const nextBots = sortSectionBots(
    bots.map((bot) => {
      const nextOrder = idToOrder.get(bot.id);
      if (nextOrder === undefined) return bot;
      return {
        ...bot,
        ...(targetGroupId !== undefined ? { group: targetGroupId } : {}),
        [orderField]: nextOrder,
      };
    }),
  );

  return {
    ok: true,
    changed: true,
    payload: {
      section: target.section,
      ...(target.section === 'group' ? { groupId: target.groupId } : {}),
      botIds,
    },
    nextBots,
    insertIndex: insertAt,
  };
}

export type GroupReorderPlan =
  | { ok: false }
  | { ok: true; changed: false }
  | {
      ok: true;
      changed: true;
      payload: ReorderGroupsRequest;
      nextGroups: BotGroup[];
      insertIndex: number;
    };

/** 计算分组拖拽或键盘移位后的重排请求与乐观状态；置顶分组与未置顶分组各自独立排序。 */
export function planGroupReorder(params: {
  groups: readonly BotGroup[];
  groupId: string;
  targetIndex: number;
}): GroupReorderPlan {
  const { groups, groupId, targetIndex } = params;
  const dragged = groups.find((group) => group.id === groupId);
  if (!dragged) return { ok: false };

  const isPinned = dragged.pinned === true;
  const partition = sortSidebarGroups([...groups]).filter((group) => (group.pinned === true) === isPinned);
  const oldIndex = partition.findIndex((group) => group.id === groupId);
  if (oldIndex === -1) return { ok: false };

  const clampedTarget = Math.max(0, Math.min(targetIndex, partition.length));
  const insertAt = clampedTarget > oldIndex ? clampedTarget - 1 : clampedTarget;
  if (insertAt === oldIndex) return { ok: true, changed: false };

  const reordered = partition.filter((group) => group.id !== groupId);
  reordered.splice(insertAt, 0, dragged);
  const groupIds = reordered.map((group) => group.id);
  const idToOrder = new Map(groupIds.map((id, idx) => [id, idx]));
  const orderField = isPinned ? 'pinnedOrder' : 'sortOrder';

  const nextGroups = groups.map((group) => {
    const nextOrder = idToOrder.get(group.id);
    if (nextOrder === undefined) return group;
    return { ...group, [orderField]: nextOrder };
  });

  return {
    ok: true,
    changed: true,
    payload: { pinned: isPinned, groupIds },
    nextGroups,
    insertIndex: insertAt,
  };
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
        `${s.runningRunId ? t('sidebar.schedule.running') : s.enabled ? t('sidebar.schedule.enabled') : t('sidebar.schedule.paused')} · ${s.title}（${s.scheduleSummary}）`,
    )
    .join('\n');
}

const ACP_SIDEBAR_LABEL_ALIAS: Record<string, string> = {
  antigravity: 'agy',
};

/** 侧栏副标题展示用的外部平台短名（`antigravity` 简写为 `agy`）。 */
export function formatAcpSidebarLabel(acpAgentId?: string | null): string {
  const trimmed = acpAgentId?.trim() ?? '';
  if (!trimmed) return '';
  const key = trimmed.toLowerCase();
  // 只认别名表自己的键：普通对象查 `constructor` / `toString` 会命中继承来的原型成员。
  return Object.prototype.hasOwnProperty.call(ACP_SIDEBAR_LABEL_ALIAS, key)
    ? ACP_SIDEBAR_LABEL_ALIAS[key]
    : trimmed;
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
