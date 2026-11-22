/**
 * Shared lightweight clock for relative entry timestamps (`刚刚` → `今天 HH:mm` → `M月D日 HH:mm`).
 *
 * Uses at most a single `setTimeout` scheduled for the earliest upcoming transition across all
 * mounted timestamp subscribers, plus `visibilitychange` / `focus` wake-ups for mobile/backgrounded tabs.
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
let listenersBound = false;

function clearActiveTimer(): void {
  if (activeTimer !== null) {
    clearTimeout(activeTimer);
    activeTimer = null;
  }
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
    sub.onTick();
  }
  scheduleNextTick(now);
}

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
  const delay = Math.min(MAX_TIMEOUT_MS, Math.max(TIMER_SAFETY_BUFFER_MS, earliest - now + TIMER_SAFETY_BUFFER_MS));
  activeTimer = setTimeout(flushDueSubscribers, delay);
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
  const nextAt = nextTimestampTransitionMs(ts, Date.now());
  if (nextAt === null) {
    return () => {};
  }

  const sub: TimestampSubscriber = { ts, nextAt, onTick };
  const wasEmpty = subscribers.size === 0;
  subscribers.add(sub);
  if (wasEmpty) bindDomListeners();
  scheduleNextTick();

  return () => {
    subscribers.delete(sub);
    if (subscribers.size === 0) {
      clearActiveTimer();
      unbindDomListeners();
    } else {
      scheduleNextTick();
    }
  };
}
