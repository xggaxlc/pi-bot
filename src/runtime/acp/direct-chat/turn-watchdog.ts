export const DEFAULT_WORKER_IDLE_TIMEOUT_MS = 30 * 60_000;

export interface TurnWatchdogClock<TTimer = unknown> {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => TTimer;
  clearTimeout: (timer: TTimer) => void;
}

export interface TurnWatchdogTarget {
  readonly currentItem?: { readonly id: string };
  readonly holdCount: number;
  readonly lastActivityAt?: number;
  readonly idleWatchdogWakers: Set<() => void>;
}

export interface TurnWatchdogOptions<TTimer = unknown> {
  active: TurnWatchdogTarget;
  itemId: string;
  timeoutMs: number;
  idleTimeout?: boolean;
  cancelOnTimeout?: boolean;
  signal?: AbortSignal;
  onStopRun: () => void;
  onRemoveQueuedItem: () => void;
  clock?: TurnWatchdogClock<TTimer>;
}

export interface TurnWatchdog {
  readonly timeoutMs: number;
  readonly idleTimeout: boolean;
  readonly cancelOnTimeout: boolean;
  readonly timeoutWait: Promise<'timeout'>;
  timedOut(): boolean;
  externallyAborted(): boolean;
  isDisposed(): boolean;
  dispose(): void;
}

const defaultClock: TurnWatchdogClock<ReturnType<typeof setTimeout>> = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (timer) => {
    clearTimeout(timer);
  },
};

/**
 * Clamp raw worker-turn timeout input identically to the historical `runWorkerTurn` rule:
 * non-finite values fall back to safe defaults so `setTimeout(NaN)` never triggers
 * `TimeoutNaNWarning` or 1ms spinning.
 */
export function normalizeWorkerTurnTimeoutMs(rawTimeoutMs: number, idleTimeout: boolean): number {
  return Number.isFinite(rawTimeoutMs)
    ? Math.max(idleTimeout ? 1 : 1000, Math.floor(rawTimeoutMs))
    : idleTimeout
      ? DEFAULT_WORKER_IDLE_TIMEOUT_MS
      : 1000;
}

/**
 * Clock-injectable timeout / idle-watchdog / hold-pause / external-abort state machine
 * for a single worker turn in `AcpDirectChatRunner`.
 */
export function createTurnWatchdog<TTimer = unknown>(
  options: TurnWatchdogOptions<TTimer>,
): TurnWatchdog {
  const {
    active,
    itemId,
    onStopRun,
    onRemoveQueuedItem,
  } = options;
  const idleTimeout = options.idleTimeout === true;
  const timeoutMs = normalizeWorkerTurnTimeoutMs(options.timeoutMs, idleTimeout);
  const cancelOnTimeout = options.cancelOnTimeout !== false;
  const signal = options.signal;
  const clock = (options.clock ?? defaultClock) as TurnWatchdogClock<TTimer>;

  let timedOut = false;
  let externallyAborted = Boolean(signal?.aborted);
  let disposed = false;
  let hasTimer = false;
  let timer: TTimer | undefined;
  let wakerRegistered = false;
  let abortListenerRegistered = false;

  let wakeTimeoutWait!: () => void;
  const timeoutWait = new Promise<'timeout'>((resolve) => {
    wakeTimeoutWait = () => resolve('timeout');
  });

  const clearTimer = () => {
    if (!hasTimer) return;
    const handle = timer as TTimer;
    hasTimer = false;
    timer = undefined;
    clock.clearTimeout(handle);
  };

  let armIdleWatchdog: (() => void) | undefined;

  const detachWaker = () => {
    if (!wakerRegistered || !armIdleWatchdog) return;
    wakerRegistered = false;
    active.idleWatchdogWakers.delete(armIdleWatchdog);
  };

  const detachAbortListener = () => {
    if (!abortListenerRegistered || !signal) return;
    abortListenerRegistered = false;
    signal.removeEventListener('abort', onAbort);
  };

  const scheduleTimer = (fn: () => void, ms: number) => {
    let fired = false;
    const handle = clock.setTimeout(() => {
      fired = true;
      hasTimer = false;
      timer = undefined;
      fn();
    }, ms);
    if (!fired && !disposed && !timedOut && !externallyAborted) {
      timer = handle;
      hasTimer = true;
      (handle as { unref?: () => void } | null | undefined)?.unref?.();
    } else if (!fired) {
      clock.clearTimeout(handle);
    }
  };

  const fireTimeout = () => {
    if (disposed || timedOut || externallyAborted) return;
    timedOut = true;
    clearTimer();
    detachWaker();
    detachAbortListener();
    if (cancelOnTimeout) {
      // 排队中且还没轮到自己时只摘除自身，绝不 stopRun() 误杀正在跑的前一条与其余队列。
      if (active.currentItem?.id === itemId) onStopRun();
      else onRemoveQueuedItem();
    }
    wakeTimeoutWait();
  };

  const onAbort = () => {
    if (disposed || timedOut || externallyAborted) return;
    externallyAborted = true;
    abortListenerRegistered = false;
    clearTimer();
    detachWaker();
    onStopRun();
  };

  if (externallyAborted) {
    onStopRun();
  } else if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
    abortListenerRegistered = true;
  }

  if (!externallyAborted) {
    if (idleTimeout) {
      // 空闲看门狗循环：hold 期间暂停，endHold/活动/通知刷新 lastActivityAt 并重新武装；
      // 连续空闲满 `timeoutMs` 才触发超时逻辑。
      const turnStartedAt = clock.now();
      armIdleWatchdog = () => {
        clearTimer();
        if (disposed || timedOut || externallyAborted || active.holdCount > 0) return;
        const activityAt = Math.max(turnStartedAt, active.lastActivityAt ?? 0);
        const remaining = timeoutMs - Math.max(0, clock.now() - activityAt);
        if (remaining <= 0) {
          fireTimeout();
          return;
        }
        scheduleTimer(() => {
          armIdleWatchdog?.();
        }, remaining);
      };
      active.idleWatchdogWakers.add(armIdleWatchdog);
      wakerRegistered = true;
      armIdleWatchdog();
    } else {
      // 墙钟模式（默认，assignment / subagent / routine 的剩余墙钟预算）：到点就超时，活动不续期。
      scheduleTimer(() => {
        fireTimeout();
      }, timeoutMs);
    }
  }

  return {
    timeoutMs,
    idleTimeout,
    cancelOnTimeout,
    timeoutWait,
    timedOut: () => timedOut,
    externallyAborted: () => externallyAborted,
    isDisposed: () => disposed,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimer();
      detachWaker();
      detachAbortListener();
    },
  };
}
