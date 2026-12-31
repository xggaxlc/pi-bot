/**
 * Shared lightweight clock for relative entry timestamps (`刚刚` → `今天 HH:mm` → `M月D日 HH:mm`)
 * and for work-card elapsed labels (minute-boundary ticks).
 *
 * Uses at most a single `setTimeout` scheduled for the earliest upcoming transition across all
 * mounted subscribers, plus `visibilitychange` / `focus` wake-ups for mobile/backgrounded tabs.
 *
 * 订阅 / 退订都是 O(1)：只有「还没有定时器」或「这条的触发点早于已排的那个」时才重排（全量重算 O(N)）。
 * 一个时间戳一个组件，长会话里几百个订阅者会连着挂载、连着卸载（切话题 = 整表重挂），
 * 不能每来一个就全量扫一遍——那会退化成 O(N²)（500 条订阅实测几十毫秒，机器负载高时 300ms+）。
 */

const MAX_TIMEOUT_MS = 2_147_483_647;
const JUST_NOW_WINDOW_MS = 60_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const TIMER_SAFETY_BUFFER_MS = 50;

export function nextTimestampTransitionMs(ts: number, nowMs: number = Date.now()): number | null {
  if (!ts || ts <= 0 || !Number.isFinite(ts) || !Number.isFinite(nowMs)) return null;
  const diffMs = nowMs - ts;
  if (diffMs >= 0 && diffMs < JUST_NOW_WINDOW_MS) {
    return ts + JUST_NOW_WINDOW_MS;
  }
  const date = new Date(ts);
  const now = new Date(nowMs);
  const isToday =
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear();
  if (isToday) {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  }
  return null;
}

/**
 * 下一分钟刻度的绝对时间点（`armTimer` 还会再加 50ms 缓冲，
 * 所以实际 delay 是 `60_000 - elapsed % 60_000 + 50`）。
 * 起点无效或在未来（elapsed < 0）时返回 null，调用方不要排定时器。
 */
export function nextElapsedMinuteTickMs(start: number, nowMs: number = Date.now()): number | null {
  if (!start || start <= 0 || !Number.isFinite(start) || !Number.isFinite(nowMs)) return null;
  const elapsed = nowMs - start;
  if (elapsed < 0) return null;
  return nowMs + (MINUTE_MS - (elapsed % MINUTE_MS));
}

/** 距下一分钟刻度的 delay（含 50ms 缓冲）。无法排定时器时返回 null。 */
export function elapsedMinuteTickDelayMs(start: number, nowMs: number = Date.now()): number | null {
  const nextAt = nextElapsedMinuteTickMs(start, nowMs);
  if (nextAt === null) return null;
  return nextAt - nowMs + TIMER_SAFETY_BUFFER_MS;
}

/**
 * 侧栏「最近活跃」相对时间的下一次跳变点（按真实粒度调度，并兼容服务端时钟超前）。
 * - `< 1h`：每分钟边界
 * - `1h ~ 24h`：每小时边界（同时在午夜刷新 tooltip `title`）
 * - `>= 24h`：每天边界（同时在午夜刷新 tooltip `title`）
 * - `nowMs < ts`（时钟偏移）：绝不返回 `null`，避免永久卡死在「刚刚」
 */
export function nextRelativeActivityTickMs(ts: number, nowMs: number = Date.now()): number | null {
  if (!ts || ts <= 0 || !Number.isFinite(ts) || !Number.isFinite(nowMs)) return null;
  const now = new Date(nowMs);
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  if (nowMs < ts) {
    return Math.min(ts - nowMs > HOUR_MS ? nowMs + MINUTE_MS : ts + MINUTE_MS, nextMidnight);
  }
  const diff = nowMs - ts;
  if (diff < HOUR_MS) {
    return Math.min(ts + (Math.floor(diff / MINUTE_MS) + 1) * MINUTE_MS, nextMidnight);
  }
  if (diff < DAY_MS) {
    return Math.min(ts + (Math.floor(diff / HOUR_MS) + 1) * HOUR_MS, nextMidnight);
  }
  return Math.min(ts + (Math.floor(diff / DAY_MS) + 1) * DAY_MS, nextMidnight);
}

type TickKind = 'timestamp' | 'elapsed-minute' | 'relative-activity';

interface ClockSubscriber {
  kind: TickKind;
  ts: number;
  nextAt: number | null;
  onTick: () => void;
}

function nextAtFor(sub: ClockSubscriber, now: number): number | null {
  if (sub.kind === 'elapsed-minute') return nextElapsedMinuteTickMs(sub.ts, now);
  if (sub.kind === 'relative-activity') return nextRelativeActivityTickMs(sub.ts, now);
  return nextTimestampTransitionMs(sub.ts, now);
}

const subscribers = new Set<ClockSubscriber>();
let activeTimer: ReturnType<typeof setTimeout> | null = null;
/** 当前这个定时器瞄的绝对时间点（ms）；`null` = 没排上定时器。 */
let scheduledAt: number | null = null;
let listenersBound = false;

function clearActiveTimer(): void {
  if (activeTimer !== null) {
    clearTimeout(activeTimer);
    activeTimer = null;
  }
  scheduledAt = null;
}

/** 把唯一的定时器排到 `targetAt`（绝对时间点）。 */
function armTimer(targetAt: number, now: number): void {
  clearActiveTimer();
  const delay = Math.min(MAX_TIMEOUT_MS, Math.max(TIMER_SAFETY_BUFFER_MS, targetAt - now + TIMER_SAFETY_BUFFER_MS));
  scheduledAt = targetAt;
  activeTimer = setTimeout(flushDueSubscribers, delay);
}

function flushDueSubscribers(): void {
  clearActiveTimer();
  if (subscribers.size === 0) return;

  const now = Date.now();
  const due: ClockSubscriber[] = [];
  for (const sub of subscribers) {
    if (sub.nextAt !== null && sub.nextAt <= now) {
      due.push(sub);
    }
  }
  for (const sub of due) {
    sub.nextAt = nextAtFor(sub, now);
    try {
      sub.onTick();
    } catch {
      // 单个订阅者抛错不能让整块时间戳停摆：其它订阅者照常刷新，下面的重排也照常执行。
    }
  }
  scheduleNextTick(now);
}

/** 全量重算（O(N)）：刷新每个订阅者的下一个触发点，并为最早的那个排定时器。只在真需要时调用。 */
function scheduleNextTick(now: number = Date.now()): void {
  clearActiveTimer();
  if (subscribers.size === 0) return;

  let earliest = Infinity;
  for (const sub of subscribers) {
    sub.nextAt = nextAtFor(sub, now);
    if (sub.nextAt !== null && sub.nextAt < earliest) {
      earliest = sub.nextAt;
    }
  }

  if (!Number.isFinite(earliest)) return;
  armTimer(earliest, now);
}

function onVisibilityChange(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
    flushDueSubscribers();
  }
}

function onWindowFocus(): void {
  flushDueSubscribers();
}

function bindDomListeners(): void {
  if (listenersBound) return;
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', onWindowFocus);
  }
  listenersBound = true;
}

function unbindDomListeners(): void {
  if (!listenersBound) return;
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', onVisibilityChange);
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('focus', onWindowFocus);
  }
  listenersBound = false;
}

export function subscribeTimestampTick(ts: number, onTick: () => void): () => void {
  const now = Date.now();
  const nextAt = nextTimestampTransitionMs(ts, now);
  if (nextAt === null) {
    return () => {};
  }

  const sub: ClockSubscriber = { kind: 'timestamp', ts, nextAt, onTick };
  const wasEmpty = subscribers.size === 0;
  subscribers.add(sub);
  if (wasEmpty) bindDomListeners();
  // 已经有定时器瞄着更早（或同一个）时间点时，不必重排：到点那次 flush 会顺带处理新的订阅者。
  if (activeTimer === null || scheduledAt === null || nextAt < scheduledAt) {
    armTimer(nextAt, now);
  }

  return () => {
    if (!subscribers.delete(sub)) return;
    if (subscribers.size === 0) {
      clearActiveTimer();
      unbindDomListeners();
      return;
    }
    // 只有「被删掉的这条正是已排的那个最早触发点」才需要重排；批量卸载走这条快路径，避免 O(N²)。
    // 若还有别的订阅者共享同一个触发点，定时器会照常到点，flush 里发现没有到期项会自己重排。
    if (scheduledAt !== null && sub.nextAt !== null && sub.nextAt < scheduledAt) {
      scheduleNextTick();
    }
  };
}

export function subscribeElapsedMinuteTick(start: number, onTick: () => void): () => void {
  const now = Date.now();
  const nextAt = nextElapsedMinuteTickMs(start, now);
  if (nextAt === null) {
    return () => {};
  }

  const sub: ClockSubscriber = { kind: 'elapsed-minute', ts: start, nextAt, onTick };
  const wasEmpty = subscribers.size === 0;
  subscribers.add(sub);
  if (wasEmpty) bindDomListeners();
  if (activeTimer === null || scheduledAt === null || nextAt < scheduledAt) {
    armTimer(nextAt, now);
  }

  return () => {
    if (!subscribers.delete(sub)) return;
    if (subscribers.size === 0) {
      clearActiveTimer();
      unbindDomListeners();
      return;
    }
    if (scheduledAt !== null && sub.nextAt !== null && sub.nextAt < scheduledAt) {
      scheduleNextTick();
    }
  };
}

export function subscribeRelativeActivityTick(ts: number, onTick: () => void): () => void {
  const now = Date.now();
  const nextAt = nextRelativeActivityTickMs(ts, now);
  if (nextAt === null) {
    return () => {};
  }

  const sub: ClockSubscriber = { kind: 'relative-activity', ts, nextAt, onTick };
  const wasEmpty = subscribers.size === 0;
  subscribers.add(sub);
  if (wasEmpty) bindDomListeners();
  if (activeTimer === null || scheduledAt === null || nextAt < scheduledAt) {
    armTimer(nextAt, now);
  }

  return () => {
    if (!subscribers.delete(sub)) return;
    if (subscribers.size === 0) {
      clearActiveTimer();
      unbindDomListeners();
      return;
    }
    if (scheduledAt !== null && sub.nextAt !== null && sub.nextAt < scheduledAt) {
      scheduleNextTick();
    }
  };
}

