import { SWARM_IDLE_TICK_INTERVAL_MS } from './swarmIdle';

type IdleTickListener = (nowMs: number) => void;

const listeners = new Set<IdleTickListener>();
let timer: ReturnType<typeof setInterval> | null = null;
let visibilityBound = false;
let serverClockOffsetMs = 0;

/** Record latest server-minus-client clock offset (ms) to keep idle durations skew-safe. */
export function updateServerClockOffset(serverNow: number | undefined, localNow: number = Date.now()): void {
  if (typeof serverNow !== 'number' || !Number.isFinite(serverNow) || serverNow <= 0) return;
  if (!Number.isFinite(localNow) || localNow <= 0) return;
  serverClockOffsetMs = serverNow - localNow;
}

export function getServerNow(localNow: number = Date.now()): number {
  return localNow + serverClockOffsetMs;
}

export function resetServerClockOffsetForTest(): void {
  serverClockOffsetMs = 0;
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function notifyAll(): void {
  const now = getServerNow();
  // oxlint-disable-next-line unicorn/no-useless-spread -- 先快照监听器集合，避免回调内退订/增订影响本轮通知
  for (const listener of [...listeners]) {
    listener(now);
  }
}

function stopTimer(): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

function startTimerIfNeeded(): void {
  if (timer !== null || listeners.size === 0 || isDocumentHidden()) return;
  timer = setInterval(() => {
    if (listeners.size === 0 || isDocumentHidden()) {
      stopTimer();
      return;
    }
    notifyAll();
  }, SWARM_IDLE_TICK_INTERVAL_MS);
}

function handleVisibilityChange(): void {
  if (isDocumentHidden()) {
    stopTimer();
    return;
  }
  if (listeners.size > 0) {
    notifyAll();
    startTimerIfNeeded();
  }
}

function bindVisibilityIfNeeded(): void {
  if (visibilityBound || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
  document.addEventListener('visibilitychange', handleVisibilityChange);
  visibilityBound = true;
}

function unbindVisibilityIfIdle(): void {
  if (!visibilityBound || listeners.size > 0) return;
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
  }
  visibilityBound = false;
}

/**
 * Subscribe to the single shared low-frequency idle check timer.
 * Automatically stops when no active drawer/card is mounted or when the tab is hidden.
 */
export function subscribeSwarmIdleTick(listener: IdleTickListener): () => void {
  listeners.add(listener);
  bindVisibilityIfNeeded();
  startTimerIfNeeded();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopTimer();
      unbindVisibilityIfIdle();
    }
  };
}

export function getSwarmIdleClockStateForTest(): { subscriberCount: number; timerActive: boolean } {
  return {
    subscriberCount: listeners.size,
    timerActive: timer !== null,
  };
}
