/**
 * Shared lightweight clock for relative entry timestamps (`刚刚` → `今天 HH:mm` → `M月D日 HH:mm`).
 *
 * Uses at most a single `setTimeout` scheduled for the earliest upcoming transition across all
 * mounted timestamp subscribers, plus `visibilitychange` / `focus` wake-ups for mobile/backgrounded tabs.
 *
 * 订阅 / 退订都是 O(1)：只有「还没有定时器」或「这条的触发点早于已排的那个」时才重排（全量重算 O(N)）。
 * 一个时间戳一个组件，长会话里几百个订阅者会连着挂载、连着卸载（切话题 = 整表重挂），
 * 不能每来一个就全量扫一遍——那会退化成 O(N²)（500 条订阅实测几十毫秒，机器负载高时 300ms+）。
 */

const MAX_TIMEOUT_MS = 2_147_483_647;
const JUST_NOW_WINDOW_MS = 60_000;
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

interface TimestampSubscriber {
  ts: number;
  nextAt: number | null;
  onTick: () => void;
}

const subscribers = new Set<TimestampSubscriber>();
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
  const due: TimestampSubscriber[] = [];
  for (const sub of subscribers) {
    if (sub.nextAt !== null && sub.nextAt <= now) {
      due.push(sub);
    }
  }
  for (const sub of due) {
    sub.nextAt = nextTimestampTransitionMs(sub.ts, now);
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
    sub.nextAt = nextTimestampTransitionMs(sub.ts, now);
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

  const sub: TimestampSubscriber = { ts, nextAt, onTick };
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
