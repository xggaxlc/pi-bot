import type { UnreadRow } from '../../lib/unread';
import { getActiveLocale, t, type UiLocale } from '../../lib/i18n';
import { BotConfig, BotGroup } from '../../types';
import {
  isBotCurrentlyActive,
  resolveBotGroupId,
  unreadOfBot,
} from './sidebarHelpers';

export type SidebarViewMode = 'all' | 'activity';

export const SIDEBAR_VIEW_STORAGE_KEY = 'pibot:sidebar-view-mode';
export const SIDEBAR_RECENT_VISITS_STORAGE_KEY = 'pibot:sidebar-recent-visits';

/** 「最近活跃」主窗口：默认保留 24 小时内交互过的 Bot。 */
export const RECENT_ACTIVITY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** 「最近活跃」上限条数：避免退化成几十只的大列表。 */
export const RECENT_ACTIVITY_MAX = 10;
/** 24 小时内不足此数时，从更早有时间戳的 Bot 中兜底补足。 */
export const RECENT_ACTIVITY_MIN_FALLBACK = 5;

const STORED_VISITS_MAX = 80;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function resolveStorage(storage?: Storage): Storage | undefined {
  if (storage) return storage;
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function readSidebarViewMode(storage?: Storage): SidebarViewMode {
  const store = resolveStorage(storage);
  if (!store) return 'all';
  try {
    return store.getItem(SIDEBAR_VIEW_STORAGE_KEY) === 'activity' ? 'activity' : 'all';
  } catch {
    return 'all';
  }
}

export function writeSidebarViewMode(mode: SidebarViewMode, storage?: Storage): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.setItem(SIDEBAR_VIEW_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors (private mode / quota).
  }
}

export function readRecentVisits(storage?: Storage): Record<string, number> {
  const store = resolveStorage(storage);
  if (!store) return {};
  let raw: string | null = null;
  try {
    raw = store.getItem(SIDEBAR_RECENT_VISITS_STORAGE_KEY);
  } catch {
    return {};
  }
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const visits: Record<string, number> = {};
  for (const [botId, ts] of Object.entries(parsed)) {
    if (botId && typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
      visits[botId] = Math.trunc(ts);
    }
  }
  return visits;
}

function writeRecentVisits(visits: Record<string, number>, storage?: Storage): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.setItem(SIDEBAR_RECENT_VISITS_STORAGE_KEY, JSON.stringify(visits));
  } catch {
    // Ignore storage errors.
  }
}

export function recordRecentVisit(
  botId: string,
  nowMs: number,
  prev: Record<string, number>,
  storage?: Storage,
): Record<string, number> {
  if (!botId || !Number.isFinite(nowMs) || nowMs <= 0) return prev;
  const ts = Math.trunc(nowMs);
  const existing = prev[botId];
  const nextTs = typeof existing === 'number' && Number.isFinite(existing) ? Math.max(existing, ts) : ts;
  if (existing === nextTs) return prev;

  const entries = Object.entries({ ...prev, [botId]: nextTs });
  if (entries.length > STORED_VISITS_MAX) {
    entries.sort((a, b) => b[1] - a[1]);
    entries.length = STORED_VISITS_MAX;
  }
  const next = Object.fromEntries(entries);
  writeRecentVisits(next, storage);
  return next;
}

export function pruneRecentVisits(
  validBotIds: Iterable<string>,
  prev: Record<string, number>,
  storage?: Storage,
): Record<string, number> {
  const keep = validBotIds instanceof Set ? validBotIds : new Set(validBotIds);
  const keys = Object.keys(prev);
  if (keys.length === 0) return prev;
  const kept = keys.filter((id) => keep.has(id));
  if (kept.length === keys.length) return prev;
  const next: Record<string, number> = {};
  for (const id of kept) next[id] = prev[id]!;
  writeRecentVisits(next, storage);
  return next;
}

export function formatRelativeActivityTime(
  ts: number,
  nowMs: number = Date.now(),
  locale: UiLocale = getActiveLocale(),
): string {
  if (!Number.isFinite(ts) || ts <= 0 || !Number.isFinite(nowMs)) return '';
  const diff = Math.max(0, nowMs - ts);
  if (diff < MINUTE_MS) {
    return locale === 'en' ? 'Just now' : locale === 'zh-Hant' ? '剛剛' : '刚刚';
  }
  if (diff < HOUR_MS) {
    const count = Math.floor(diff / MINUTE_MS);
    return locale === 'en' ? `${count}m` : locale === 'zh-Hant' ? `${count}分鐘前` : `${count}分钟前`;
  }
  if (diff < DAY_MS) {
    const count = Math.floor(diff / HOUR_MS);
    return locale === 'en' ? `${count}h` : locale === 'zh-Hant' ? `${count}小時前` : `${count}小时前`;
  }
  const count = Math.floor(diff / DAY_MS);
  return locale === 'en' ? `${count}d` : `${count}天前`;
}

/** 供组件使用（经 `t()` 读取三语目录，确保语言切换一致）。 */
export function formatRelativeActivityLabel(
  ts: number,
  nowMs: number = Date.now(),
): string {
  if (!Number.isFinite(ts) || ts <= 0 || !Number.isFinite(nowMs)) return '';
  const diff = Math.max(0, nowMs - ts);
  if (diff < MINUTE_MS) {
    return t('sidebar.activity.timeJustNow');
  }
  if (diff < HOUR_MS) {
    return t('sidebar.activity.timeMinutesAgo', { count: Math.floor(diff / MINUTE_MS) });
  }
  if (diff < DAY_MS) {
    return t('sidebar.activity.timeHoursAgo', { count: Math.floor(diff / HOUR_MS) });
  }
  return t('sidebar.activity.timeDaysAgo', { count: Math.floor(diff / DAY_MS) });
}

export interface ActivityBotItem {
  bot: BotConfig;
  groupName: string | null;
  unread: number;
  running: boolean;
  waitingForUser: boolean;
  pendingApprovals: number;
  serverLatestAt: number;
  lastActiveAt: number;
  hasRealAttention: boolean;
  stickyRead: boolean;
  fallbackIndex: number;
}

export interface ActivityView {
  attention: ActivityBotItem[];
  running: ActivityBotItem[];
  recent: ActivityBotItem[];
  attentionCount: number;
  runningCount: number;
  unreadBotIds: string[];
  nextAttentionBot: BotConfig | null;
}

export interface BuildActivityViewInput {
  bots: readonly BotConfig[];
  groups: readonly BotGroup[];
  activeBotId: string | null;
  isLiveRunning: boolean;
  runningBotIds: Set<string>;
  botStatuses: Record<string, string>;
  unreadByBot: Record<string, number>;
  unreadRows: Record<string, UnreadRow>;
  pendingApprovalsByBotId: ReadonlyMap<string, number>;
  recentVisits: Record<string, number>;
  stickyAttentionBotId: string | null;
  nowMs?: number;
}

function attentionTier(item: ActivityBotItem): number {
  if (item.pendingApprovals > 0) return 0;
  if (item.waitingForUser) return 1;
  return 2;
}

export function buildActivityView(input: BuildActivityViewInput): ActivityView {
  const {
    bots,
    groups,
    activeBotId,
    isLiveRunning,
    runningBotIds,
    botStatuses,
    unreadByBot,
    unreadRows,
    pendingApprovalsByBotId,
    recentVisits,
    stickyAttentionBotId,
    nowMs = Date.now(),
  } = input;

  const groupNameById = new Map<string, string>();
  for (const group of groups) groupNameById.set(group.id, group.name);

  const visibleBots = bots.filter((bot) => !bot.hidden);
  const attention: ActivityBotItem[] = [];
  const running: ActivityBotItem[] = [];
  const rest: ActivityBotItem[] = [];

  visibleBots.forEach((bot, fallbackIndex) => {
    const groupId = resolveBotGroupId(bot, groups);
    const groupName = groupId ? (groupNameById.get(groupId) ?? null) : null;
    const pendingApprovals = Math.max(0, Math.floor(pendingApprovalsByBotId.get(bot.id) ?? 0));
    const waitingForUser = botStatuses[bot.id] === 'waiting';
    const unread = unreadOfBot(bot.id, unreadByBot, activeBotId);
    const runningNow = isBotCurrentlyActive(bot.id, activeBotId, isLiveRunning, runningBotIds, botStatuses);
    const rawLatestAt = unreadRows[bot.id]?.latestAt;
    const serverLatestAt = typeof rawLatestAt === 'number' && Number.isFinite(rawLatestAt) && rawLatestAt > 0 ? rawLatestAt : 0;
    const rawVisitAt = recentVisits[bot.id];
    const visitAt = typeof rawVisitAt === 'number' && Number.isFinite(rawVisitAt) && rawVisitAt > 0 ? rawVisitAt : 0;
    const lastActiveAt = Math.max(serverLatestAt, visitAt);
    const hasRealAttention = pendingApprovals > 0 || waitingForUser || unread > 0;
    const stickyRead =
      !hasRealAttention &&
      stickyAttentionBotId !== null &&
      bot.id === stickyAttentionBotId &&
      bot.id === activeBotId;

    const item: ActivityBotItem = {
      bot,
      groupName,
      unread,
      running: runningNow,
      waitingForUser,
      pendingApprovals,
      serverLatestAt,
      lastActiveAt,
      hasRealAttention,
      stickyRead,
      fallbackIndex,
    };

    if (hasRealAttention || stickyRead) {
      attention.push(item);
    } else if (runningNow) {
      running.push(item);
    } else {
      rest.push(item);
    }
  });

  // 同档按 `serverLatestAt` 降序（不含 `recentVisits`），确保点开待处理 Bot 进入 stickyRead 时原位不动。
  attention.sort(
    (a, b) =>
      attentionTier(a) - attentionTier(b) ||
      b.serverLatestAt - a.serverLatestAt ||
      a.fallbackIndex - b.fallbackIndex,
  );

  running.sort(
    (a, b) => b.lastActiveAt - a.lastActiveAt || a.fallbackIndex - b.fallbackIndex,
  );

  const candidates = rest
    .filter((item) => item.lastActiveAt > 0)
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt || a.fallbackIndex - b.fallbackIndex);

  const recent: ActivityBotItem[] = [];
  const recentIds = new Set<string>();
  for (const item of candidates) {
    if (recent.length >= RECENT_ACTIVITY_MAX) break;
    if (nowMs - item.lastActiveAt <= RECENT_ACTIVITY_WINDOW_MS) {
      recent.push(item);
      recentIds.add(item.bot.id);
    }
  }
  if (recent.length < RECENT_ACTIVITY_MIN_FALLBACK) {
    for (const item of candidates) {
      if (recent.length >= RECENT_ACTIVITY_MIN_FALLBACK) break;
      if (recentIds.has(item.bot.id)) continue;
      recent.push(item);
      recentIds.add(item.bot.id);
    }
  }

  // 若当前选中的可见 Bot 既不在待处理/运行中、也没进最近列表，将其补到首位，避免当前会话凭空消失。
  if (activeBotId) {
    const activeInRest = rest.find((item) => item.bot.id === activeBotId);
    if (activeInRest && !recentIds.has(activeBotId)) {
      recent.unshift(activeInRest);
      if (recent.length > RECENT_ACTIVITY_MAX) {
        recent.length = RECENT_ACTIVITY_MAX;
      }
    }
  }

  const attentionCount = attention.filter((item) => item.hasRealAttention).length;
  const unreadBotIds = attention.filter((item) => item.unread > 0).map((item) => item.bot.id);
  const nextAttentionBot =
    attention.find((item) => item.hasRealAttention && item.bot.id !== activeBotId)?.bot ?? null;

  return {
    attention,
    running,
    recent,
    attentionCount,
    runningCount: running.length,
    unreadBotIds,
    nextAttentionBot,
  };
}
