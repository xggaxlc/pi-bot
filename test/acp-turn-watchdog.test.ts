import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_WORKER_IDLE_TIMEOUT_MS,
  createTurnWatchdog,
  normalizeWorkerTurnTimeoutMs,
  type TurnWatchdogClock,
  type TurnWatchdogTarget,
} from '../src/runtime/acp/direct-chat/turn-watchdog.js';

interface FakeTimer {
  id: number;
  at: number;
  fn: () => void;
  unrefCalls: number;
  unref(): void;
}

function createFakeClock(start = 1_000_000) {
  let current = start;
  let nextId = 0; // intentionally start at 0 to verify falsy handle clearing
  const timers = new Map<number, FakeTimer>();
  const scheduledDelays: number[] = [];
  const clearedIds: number[] = [];

  const clock: TurnWatchdogClock<FakeTimer> = {
    now: () => current,
    setTimeout(fn, ms) {
      scheduledDelays.push(ms);
      const id = nextId++;
      const timer: FakeTimer = {
        id,
        at: current + Math.max(0, ms),
        fn,
        unrefCalls: 0,
        unref() {
          timer.unrefCalls += 1;
        },
      };
      timers.set(id, timer);
      return timer;
    },
    clearTimeout(timer) {
      clearedIds.push(timer.id);
      timers.delete(timer.id);
    },
  };

  return {
    clock,
    timers,
    scheduledDelays,
    clearedIds,
    now: () => current,
    setNow(value: number) {
      current = value;
    },
    pendingCount: () => timers.size,
    advance(ms: number) {
      const target = current + ms;
      for (;;) {
        let due: FakeTimer | undefined;
        for (const timer of timers.values()) {
          if (timer.at <= target && (!due || timer.at < due.at || (timer.at === due.at && timer.id < due.id))) {
            due = timer;
          }
        }
        if (!due) break;
        timers.delete(due.id);
        current = Math.max(current, due.at);
        due.fn();
      }
      current = target;
    },
  };
}

function makeTarget(overrides: Partial<TurnWatchdogTarget> & { currentItem?: { id: string } } = {}) {
  const target = {
    currentItem: overrides.currentItem,
    holdCount: overrides.holdCount ?? 0,
    lastActivityAt: overrides.lastActivityAt,
    idleWatchdogWakers: overrides.idleWatchdogWakers ?? new Set<() => void>(),
  };
  return target;
}

function notifyWakers(target: TurnWatchdogTarget): void {
  for (const wake of target.idleWatchdogWakers) wake();
}

function makeTrackedAbortController() {
  const controller = new AbortController();
  let addCount = 0;
  let removeCount = 0;
  const origAdd = controller.signal.addEventListener.bind(controller.signal);
  const origRemove = controller.signal.removeEventListener.bind(controller.signal);
  const trackedSignal = Object.create(controller.signal, {
    aborted: { get: () => controller.signal.aborted },
    addEventListener: {
      value: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
        if (type === 'abort') addCount += 1;
        return origAdd(type, listener, options);
      },
    },
    removeEventListener: {
      value: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
        if (type === 'abort') removeCount += 1;
        return origRemove(type, listener, options);
      },
    },
  }) as AbortSignal;
  return {
    controller,
    signal: trackedSignal,
    addCount: () => addCount,
    removeCount: () => removeCount,
  };
}

test('normalizeWorkerTurnTimeoutMs clamps NaN, Infinity, negative, 0, and floats', () => {
  assert.equal(normalizeWorkerTurnTimeoutMs(Number.NaN, false), 1000);
  assert.equal(normalizeWorkerTurnTimeoutMs(Number.POSITIVE_INFINITY, false), 1000);
  assert.equal(normalizeWorkerTurnTimeoutMs(Number.NEGATIVE_INFINITY, false), 1000);
  assert.equal(normalizeWorkerTurnTimeoutMs(-50, false), 1000);
  assert.equal(normalizeWorkerTurnTimeoutMs(0, false), 1000);
  assert.equal(normalizeWorkerTurnTimeoutMs(999, false), 1000);
  assert.equal(normalizeWorkerTurnTimeoutMs(1500.9, false), 1500);

  assert.equal(normalizeWorkerTurnTimeoutMs(Number.NaN, true), DEFAULT_WORKER_IDLE_TIMEOUT_MS);
  assert.equal(normalizeWorkerTurnTimeoutMs(Number.POSITIVE_INFINITY, true), DEFAULT_WORKER_IDLE_TIMEOUT_MS);
  assert.equal(normalizeWorkerTurnTimeoutMs(Number.NEGATIVE_INFINITY, true), DEFAULT_WORKER_IDLE_TIMEOUT_MS);
  assert.equal(normalizeWorkerTurnTimeoutMs(-50, true), 1);
  assert.equal(normalizeWorkerTurnTimeoutMs(0, true), 1);
  assert.equal(normalizeWorkerTurnTimeoutMs(0.8, true), 1);
  assert.equal(normalizeWorkerTurnTimeoutMs(250.7, true), 250);
});

test('wall-clock mode fires once, unrefs timer, and ignores activity renewal', async () => {
  const fake = createFakeClock(10_000);
  const target = makeTarget({ currentItem: { id: 'item-1' } });
  let stopCalls = 0;
  let removeCalls = 0;
  let timeoutWaitResolved = 0;

  const watchdog = createTurnWatchdog({
    active: target,
    itemId: 'item-1',
    timeoutMs: 2_000,
    idleTimeout: false,
    clock: fake.clock,
    onStopRun: () => {
      stopCalls += 1;
    },
    onRemoveQueuedItem: () => {
      removeCalls += 1;
    },
  });
  void watchdog.timeoutWait.then(() => {
    timeoutWaitResolved += 1;
  });

  assert.equal(target.idleWatchdogWakers.size, 0);
  assert.equal(fake.pendingCount(), 1);
  const onlyTimer = [...fake.timers.values()][0]!;
  assert.equal(onlyTimer.unrefCalls, 1);

  fake.advance(1_500);
  target.lastActivityAt = fake.now();
  notifyWakers(target);
  assert.equal(watchdog.timedOut(), false);
  assert.equal(stopCalls, 0);

  fake.advance(499);
  assert.equal(watchdog.timedOut(), false);

  fake.advance(1);
  await Promise.resolve();
  assert.equal(watchdog.timedOut(), true);
  assert.equal(stopCalls, 1);
  assert.equal(removeCalls, 0);
  assert.equal(timeoutWaitResolved, 1);
  assert.equal(fake.pendingCount(), 0);

  // Advancing further does not re-fire
  fake.advance(10_000);
  assert.equal(stopCalls, 1);
  watchdog.dispose();
});

test('idle timeout renews on lastActivityAt updates and respects turnStartedAt floor', async () => {
  const start = 50_000;
  const fake = createFakeClock(start);
  // Pre-turn stale lastActivityAt must be floored at turnStartedAt
  const target = makeTarget({
    currentItem: { id: 'item-idle' },
    lastActivityAt: start - 10_000,
  });
  let stopCalls = 0;
  let resolved = false;

  const watchdog = createTurnWatchdog({
    active: target,
    itemId: 'item-idle',
    timeoutMs: 1_000,
    idleTimeout: true,
    clock: fake.clock,
    onStopRun: () => {
      stopCalls += 1;
    },
    onRemoveQueuedItem: () => {},
  });
  void watchdog.timeoutWait.then(() => {
    resolved = true;
  });

  assert.deepEqual(fake.scheduledDelays, [1_000]);
  assert.equal(target.idleWatchdogWakers.size, 1);

  // Activity at +600ms renews window
  fake.advance(600);
  target.lastActivityAt = fake.now();
  notifyWakers(target);
  assert.equal(fake.scheduledDelays.at(-1), 1_000);
  assert.equal(watchdog.timedOut(), false);

  // Advance 900ms (total 1500ms > 1000ms timeoutMs, only 900ms since last activity)
  fake.advance(900);
  assert.equal(watchdog.timedOut(), false);

  // Activity without notifying wakers still delays timeout when prior timer wakes
  fake.advance(50);
  target.lastActivityAt = fake.now(); // +1550ms
  fake.advance(50); // prior timer from +600ms fires at +1600ms -> re-arms with 950ms
  assert.equal(watchdog.timedOut(), false);
  assert.equal(fake.scheduledDelays.at(-1), 950);

  fake.advance(949);
  assert.equal(watchdog.timedOut(), false);
  fake.advance(1);
  await Promise.resolve();
  assert.equal(watchdog.timedOut(), true);
  assert.equal(resolved, true);
  assert.equal(stopCalls, 1);
  assert.equal(target.idleWatchdogWakers.size, 0);
  assert.equal(fake.pendingCount(), 0);
  watchdog.dispose();
});

test('idle timeout pauses while holdCount > 0 and re-arms with remaining budget when returning to 0', async () => {
  const fake = createFakeClock(20_000);
  const target = makeTarget({ currentItem: { id: 'item-hold' }, holdCount: 0 });
  let stopCalls = 0;

  const watchdog = createTurnWatchdog({
    active: target,
    itemId: 'item-hold',
    timeoutMs: 1_000,
    idleTimeout: true,
    clock: fake.clock,
    onStopRun: () => {
      stopCalls += 1;
    },
    onRemoveQueuedItem: () => {},
  });

  // Hold begins at +300ms: timer cleared and paused
  fake.advance(300);
  target.holdCount = 1;
  notifyWakers(target);
  assert.equal(fake.pendingCount(), 0);

  // Nested hold + advancing well past timeout does not fire while held
  target.holdCount = 2;
  fake.advance(500);
  notifyWakers(target);
  assert.equal(fake.pendingCount(), 0);
  assert.equal(watchdog.timedOut(), false);

  // Dropping from 2 -> 1 stays paused
  target.holdCount = 1;
  notifyWakers(target);
  assert.equal(fake.pendingCount(), 0);
  assert.equal(watchdog.timedOut(), false);

  // Dropping to 0 without refreshing lastActivityAt re-arms with remaining budget (1000 - 800 = 200ms)
  target.holdCount = 0;
  notifyWakers(target);
  assert.equal(fake.pendingCount(), 1);
  assert.equal(fake.scheduledDelays.at(-1), 200);

  // Holding again and releasing past deadline with refreshed lastActivityAt (as endRunHold does) gives full window
  fake.advance(100); // +900ms
  target.holdCount = 1;
  notifyWakers(target);
  fake.advance(3_000); // +3900ms (> 1000ms timeoutMs)
  assert.equal(watchdog.timedOut(), false);
  target.holdCount = 0;
  target.lastActivityAt = fake.now();
  notifyWakers(target);
  assert.equal(fake.scheduledDelays.at(-1), 1_000);

  fake.advance(999);
  assert.equal(watchdog.timedOut(), false);
  fake.advance(1);
  assert.equal(watchdog.timedOut(), true);
  assert.equal(stopCalls, 1);
  watchdog.dispose();
});

test('idle timeout fires immediately when hold returns to 0 with zero remaining budget', async () => {
  const fake = createFakeClock(30_000);
  const target = makeTarget({ currentItem: { id: 'item-expired-hold' }, holdCount: 1 });
  let stopCalls = 0;
  let resolved = false;

  const watchdog = createTurnWatchdog({
    active: target,
    itemId: 'item-expired-hold',
    timeoutMs: 500,
    idleTimeout: true,
    clock: fake.clock,
    onStopRun: () => {
      stopCalls += 1;
    },
    onRemoveQueuedItem: () => {},
  });
  void watchdog.timeoutWait.then(() => {
    resolved = true;
  });

  assert.equal(fake.pendingCount(), 0);
  fake.advance(500);
  assert.equal(watchdog.timedOut(), false);

  target.holdCount = 0;
  notifyWakers(target);
  await Promise.resolve();
  assert.equal(watchdog.timedOut(), true);
  assert.equal(resolved, true);
  assert.equal(stopCalls, 1);
  assert.equal(fake.pendingCount(), 0);
  assert.equal(target.idleWatchdogWakers.size, 0);
});

test('cancelOnTimeout: false marks timedOut and wakes timeoutWait without stopping or removing', async () => {
  const fake = createFakeClock(40_000);
  const target = makeTarget({ currentItem: { id: 'item-no-cancel' } });
  let stopCalls = 0;
  let removeCalls = 0;
  let resolved: string | undefined;

  const watchdog = createTurnWatchdog({
    active: target,
    itemId: 'item-no-cancel',
    timeoutMs: 1_000,
    idleTimeout: true,
    cancelOnTimeout: false,
    clock: fake.clock,
    onStopRun: () => {
      stopCalls += 1;
    },
    onRemoveQueuedItem: () => {
      removeCalls += 1;
    },
  });
  void watchdog.timeoutWait.then((value) => {
    resolved = value;
  });

  fake.advance(1_000);
  await Promise.resolve();
  assert.equal(watchdog.timedOut(), true);
  assert.equal(resolved, 'timeout');
  assert.equal(stopCalls, 0);
  assert.equal(removeCalls, 0);
  assert.equal(fake.pendingCount(), 0);
  watchdog.dispose();
});

test('cancelOnTimeout: true distinguishes queued item removal from active turn stopRun', () => {
  const fake = createFakeClock(60_000);
  const target = makeTarget({ currentItem: { id: 'active-item' } });
  let stopCalls = 0;
  let removeCalls = 0;

  const queuedWatchdog = createTurnWatchdog({
    active: target,
    itemId: 'queued-item',
    timeoutMs: 500,
    idleTimeout: true,
    cancelOnTimeout: true,
    clock: fake.clock,
    onStopRun: () => {
      stopCalls += 1;
    },
    onRemoveQueuedItem: () => {
      removeCalls += 1;
    },
  });

  fake.advance(500);
  assert.equal(queuedWatchdog.timedOut(), true);
  assert.equal(removeCalls, 1);
  assert.equal(stopCalls, 0);

  const activeWatchdog = createTurnWatchdog({
    active: target,
    itemId: 'active-item',
    timeoutMs: 500,
    idleTimeout: true,
    cancelOnTimeout: true,
    clock: fake.clock,
    onStopRun: () => {
      stopCalls += 1;
    },
    onRemoveQueuedItem: () => {
      removeCalls += 1;
    },
  });

  fake.advance(500);
  assert.equal(activeWatchdog.timedOut(), true);
  assert.equal(removeCalls, 1);
  assert.equal(stopCalls, 1);
  queuedWatchdog.dispose();
  activeWatchdog.dispose();
});

test('pre-aborted AbortSignal calls onStopRun immediately without registering timer, waker, or listener', () => {
  const fake = createFakeClock(70_000);
  const target = makeTarget({ currentItem: { id: 'item-pre-abort' } });
  const tracked = makeTrackedAbortController();
  tracked.controller.abort();
  let stopCalls = 0;

  const watchdog = createTurnWatchdog({
    active: target,
    itemId: 'item-pre-abort',
    timeoutMs: 1_000,
    idleTimeout: true,
    signal: tracked.signal,
    clock: fake.clock,
    onStopRun: () => {
      stopCalls += 1;
    },
    onRemoveQueuedItem: () => {},
  });

  assert.equal(watchdog.externallyAborted(), true);
  assert.equal(watchdog.timedOut(), false);
  assert.equal(stopCalls, 1);
  assert.equal(fake.pendingCount(), 0);
  assert.equal(target.idleWatchdogWakers.size, 0);
  assert.equal(tracked.addCount(), 0);
  watchdog.dispose();
  assert.equal(tracked.removeCount(), 0);
});

test('mid-flight AbortSignal cancels run, clears timer, removes waker, and suppresses subsequent timeout', () => {
  const fake = createFakeClock(80_000);
  const target = makeTarget({ currentItem: { id: 'item-mid-abort' } });
  const tracked = makeTrackedAbortController();
  let stopCalls = 0;

  const watchdog = createTurnWatchdog({
    active: target,
    itemId: 'item-mid-abort',
    timeoutMs: 1_000,
    idleTimeout: true,
    signal: tracked.signal,
    clock: fake.clock,
    onStopRun: () => {
      stopCalls += 1;
    },
    onRemoveQueuedItem: () => {},
  });

  assert.equal(fake.pendingCount(), 1);
  assert.equal(target.idleWatchdogWakers.size, 1);
  assert.equal(tracked.addCount(), 1);

  fake.advance(400);
  tracked.controller.abort();
  assert.equal(watchdog.externallyAborted(), true);
  assert.equal(watchdog.timedOut(), false);
  assert.equal(stopCalls, 1);
  assert.equal(fake.pendingCount(), 0);
  assert.equal(target.idleWatchdogWakers.size, 0);

  fake.advance(10_000);
  assert.equal(watchdog.timedOut(), false);
  assert.equal(stopCalls, 1);
  watchdog.dispose();
});

test('dispose is idempotent and removes timer (including falsy handle 0), waker, and abort listener', () => {
  const fake = createFakeClock(90_000);
  const target = makeTarget({ currentItem: { id: 'item-dispose' } });
  const tracked = makeTrackedAbortController();
  let stopCalls = 0;

  const watchdog = createTurnWatchdog({
    active: target,
    itemId: 'item-dispose',
    timeoutMs: 1_000,
    idleTimeout: true,
    signal: tracked.signal,
    clock: fake.clock,
    onStopRun: () => {
      stopCalls += 1;
    },
    onRemoveQueuedItem: () => {},
  });

  assert.equal(fake.timers.has(0), true);
  assert.equal(target.idleWatchdogWakers.size, 1);
  assert.equal(tracked.addCount(), 1);
  assert.equal(watchdog.isDisposed(), false);

  watchdog.dispose();
  assert.equal(watchdog.isDisposed(), true);
  assert.equal(fake.pendingCount(), 0);
  assert.deepEqual(fake.clearedIds, [0]);
  assert.equal(target.idleWatchdogWakers.size, 0);
  assert.equal(tracked.removeCount(), 1);

  // Second dispose is a complete no-op
  watchdog.dispose();
  assert.deepEqual(fake.clearedIds, [0]);
  assert.equal(tracked.removeCount(), 1);

  // Aborting or advancing after dispose does nothing
  tracked.controller.abort();
  fake.advance(10_000);
  assert.equal(stopCalls, 0);
  assert.equal(watchdog.timedOut(), false);
  assert.equal(watchdog.externallyAborted(), false);
});

test('abort after timeout and before dispose is ignored and listener is detached on timeout', async () => {
  const fake = createFakeClock(100_000);
  const target = makeTarget({ currentItem: { id: 'item-timeout-then-abort' } });
  const tracked = makeTrackedAbortController();
  let stopCalls = 0;

  const watchdog = createTurnWatchdog({
    active: target,
    itemId: 'item-timeout-then-abort',
    timeoutMs: 1_000,
    idleTimeout: true,
    signal: tracked.signal,
    clock: fake.clock,
    onStopRun: () => {
      stopCalls += 1;
    },
    onRemoveQueuedItem: () => {},
  });

  assert.equal(tracked.addCount(), 1);
  fake.advance(1_000);
  await Promise.resolve();
  assert.equal(watchdog.timedOut(), true);
  assert.equal(watchdog.externallyAborted(), false);
  assert.equal(stopCalls, 1);
  assert.equal(tracked.removeCount(), 1);

  // Abort after timeout before dispose must not flip externallyAborted or re-trigger onStopRun
  tracked.controller.abort();
  assert.equal(watchdog.timedOut(), true);
  assert.equal(watchdog.externallyAborted(), false);
  assert.equal(stopCalls, 1);

  watchdog.dispose();
  assert.equal(tracked.removeCount(), 1);
});

test('synchronous abort inside timeout onStopRun does not flip externallyAborted or re-enter onStopRun', async () => {
  const fake = createFakeClock(110_000);
  const target = makeTarget({ currentItem: { id: 'item-sync-abort' } });
  const tracked = makeTrackedAbortController();
  let stopCalls = 0;

  const watchdog = createTurnWatchdog({
    active: target,
    itemId: 'item-sync-abort',
    timeoutMs: 1_000,
    idleTimeout: false,
    signal: tracked.signal,
    clock: fake.clock,
    onStopRun: () => {
      stopCalls += 1;
      tracked.controller.abort();
    },
    onRemoveQueuedItem: () => {},
  });

  fake.advance(1_000);
  await Promise.resolve();
  assert.equal(watchdog.timedOut(), true);
  assert.equal(watchdog.externallyAborted(), false);
  assert.equal(stopCalls, 1);
  assert.equal(tracked.removeCount(), 1);
  watchdog.dispose();
  assert.equal(tracked.removeCount(), 1);
});
