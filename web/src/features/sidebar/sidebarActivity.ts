import type { UnreadRow } from '../../lib/unread';
import { getActiveLocale, LOCALE_MESSAGES, translateFromCatalog, type UiLocale } from '../../lib/i18n';
import { BotConfig, BotGroup } from '../../types';
import {
  isBotCurrentlyActive,
  resolveBotGroupId,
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

function mergeRecentVisits(
  base: Record<string, number>,
  extra: Record<string, number>,
): Record<string, number> {
  const merged: Record<string, number> = { ...base };
  for (const [id, val] of Object.entries(extra)) {
    if (!id || typeof val !== 'number' || !Number.isFinite(val) || val <= 0) continue;
    const ts = Math.trunc(val);
    const prevVal = merged[id];
    merged[id] = typeof prevVal === 'number' ? Math.max(prevVal, ts) : ts;
  }
  return merged;
}

function equalRecentVisits(a: Record<string, number>, b: Record<string, number>): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  for (const id of aKeys) {
    if (a[id] !== b[id]) return false;
  }
  return true;
}

export function recordRecentVisit(
  botId: string,
  nowMs: number,
  prev: Record<string, number>,
  storage?: Storage,
): Record<string, number> {
  if (!botId || !Number.isFinite(nowMs) || nowMs <= 0) return prev;
  const ts = Math.trunc(nowMs);
  const stored = readRecentVisits(storage);
  const merged = mergeRecentVisits(stored, prev);
  const existing = merged[botId];
  const nextTs = typeof existing === 'number' && Number.isFinite(existing) ? Math.max(existing, ts) : ts;
  if (prev[botId] === nextTs && stored[botId] === nextTs && Object.keys(merged).length === Object.keys(prev).length) {
    return prev;
  }

  const entries = Object.entries({ ...merged, [botId]: nextTs });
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
  const stored = readRecentVisits(storage);
  const merged = mergeRecentVisits(stored, prev);
  const entries = Object.entries(merged).filter(([id]) => keep.has(id));
  if (entries.length > STORED_VISITS_MAX) {
    entries.sort((a, b) => b[1] - a[1]);
    entries.length = STORED_VISITS_MAX;
  }
  const next = Object.fromEntries(entries);
  if (!equalRecentVisits(next, stored)) {
    writeRecentVisits(next, storage);
  }
  return equalRecentVisits(next, prev) ? prev : next;
}

/** 相对活动时间文案（唯一实现，统一走 i18n 目录，生产与测试共用）。 */
export function formatRelativeActivityTime(
  ts: number,
  nowMs: number = Date.now(),
  locale: UiLocale = getActiveLocale(),
): string {
  if (!Number.isFinite(ts) || ts <= 0 || !Number.isFinite(nowMs)) return '';
  const diff = Math.max(0, nowMs - ts);
  if (diff < MINUTE_MS) {
    return translateFromCatalog(LOCALE_MESSAGES, locale, 'sidebar.activity.timeJustNow');
  }
  if (diff < HOUR_MS) {
    return translateFromCatalog(LOCALE_MESSAGES, locale, 'sidebar.activity.timeMinutesAgo', {
      count: Math.floor(diff / MINUTE_MS),
    });
  }
  if (diff < DAY_MS) {
    return translateFromCatalog(LOCALE_MESSAGES, locale, 'sidebar.activity.timeHoursAgo', {
      count: Math.floor(diff / HOUR_MS),
    });
  }
  return translateFromCatalog(LOCALE_MESSAGES, locale, 'sidebar.activity.timeDaysAgo', {
    count: Math.floor(diff / DAY_MS),
  });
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

export function rawUnreadOf(botId: string, unreadByBot: Record<string, number>): number {
  const val = unreadByBot[botId];
  return typeof val === 'number' && Number.isFinite(val) ? Math.max(0, Math.floor(val)) : 0;
}

function serverLatestAtOf(botId: string, unreadRows: Record<string, UnreadRow>): number {
  const rawLatestAt = unreadRows[botId]?.latestAt;
  return typeof rawLatestAt === 'number' && Number.isFinite(rawLatestAt) && rawLatestAt > 0
    ? rawLatestAt
    : 0;
}

function attentionTierOf(pendingApprovals: number, waitingForUser: boolean): number {
  if (pendingApprovals > 0) return 0;
  if (waitingForUser) return 1;
  return 2;
}

function attentionTier(item: ActivityBotItem): number {
  return attentionTierOf(item.pendingApprovals, item.waitingForUser);
}

export interface FindNextAttentionBotInput {
  bots: readonly BotConfig[];
  activeBotId: string | null;
  botStatuses: Record<string, string>;
  unreadByBot: Record<string, number>;
  unreadRows: Record<string, UnreadRow>;
  pendingApprovalsByBotId: ReadonlyMap<string, number>;
}

/** 轻量查找除当前活跃 Bot 外优先级最高的待处理 Bot（供命令面板使用，不依赖 `recentVisits`）。 */
export function findNextAttentionBot(input: FindNextAttentionBotInput): BotConfig | null {
  const { bots, activeBotId, botStatuses, unreadByBot, unreadRows, pendingApprovalsByBotId } = input;
  let best: { bot: BotConfig; tier: number; serverLatestAt: number; fallbackIndex: number } | null = null;
  let fallbackIndex = 0;
  for (const bot of bots) {
    if (bot.hidden) continue;
    const idx = fallbackIndex++;
    if (bot.id === activeBotId) continue;
    const pendingApprovals = Math.max(0, Math.floor(pendingApprovalsByBotId.get(bot.id) ?? 0));
    const waitingForUser = botStatuses[bot.id] === 'waiting';
    const rawUnread = rawUnreadOf(bot.id, unreadByBot);
    if (pendingApprovals === 0 && !waitingForUser && rawUnread === 0) continue;
    const tier = attentionTierOf(pendingApprovals, waitingForUser);
    const serverLatestAt = serverLatestAtOf(bot.id, unreadRows);
    if (
      best === null ||
      tier < best.tier ||
      (tier === best.tier && serverLatestAt > best.serverLatestAt) ||
      (tier === best.tier && serverLatestAt === best.serverLatestAt && idx < best.fallbackIndex)
    ) {
      best = { bot, tier, serverLatestAt, fallbackIndex: idx };
    }
  }
  return best?.bot ?? null;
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
    const rawUnread = rawUnreadOf(bot.id, unreadByBot);
    const runningNow = isBotCurrentlyActive(bot.id, activeBotId, isLiveRunning, runningBotIds, botStatuses);
    const serverLatestAt = serverLatestAtOf(bot.id, unreadRows);
    const rawVisitAt = recentVisits[bot.id];
    const visitAt = typeof rawVisitAt === 'number' && Number.isFinite(rawVisitAt) && rawVisitAt > 0 ? rawVisitAt : 0;
    const lastActiveAt = Math.max(serverLatestAt, visitAt);
    const hasRealAttention = pendingApprovals > 0 || waitingForUser || rawUnread > 0;
    const stickyRead =
      !hasRealAttention &&
      !runningNow &&
      stickyAttentionBotId !== null &&
      bot.id === stickyAttentionBotId &&
      bot.id === activeBotId;

    const item: ActivityBotItem = {
      bot,
      groupName,
      unread: rawUnread,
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
