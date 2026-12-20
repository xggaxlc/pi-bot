import { createLogger } from '../../log.js';
import type { SwarmStallMonitor } from './monitor.js';
import type { SwarmRouter } from './router.js';
import type { SwarmServiceDeps } from './types.js';

const log = createLogger('swarm');

const swarmMutationQueues = new WeakMap<object, Map<string, Promise<void>>>();

/**
 * Per-swarm FIFO async mutex shared by addMembers, killMemberControl, pauseSwarmControl,
 * resumeSwarmControl, closeSwarmControl, retryCoordinatorWakeControl, and autoResume status updates.
 * Note: callers inside the callback must NOT re-enter this lock for the same swarmId.
 * Runtime aborts (conv.abort / abortActiveWork / abortAcpRun / abortTask), router.postMessage
 * pause handling, background job stops, and router.pump MUST be deferred until after the callback
 * returns to avoid deadlocks with member tool calls waiting on the same lock.
 */
async function runWithSwarmMutationLock<T>(
  db: object,
  swarmId: string,
  fn: () => Promise<T>,
  wait: boolean,
): Promise<T | undefined> {
  let queues = swarmMutationQueues.get(db);
  if (!queues) {
    queues = new Map();
    swarmMutationQueues.set(db, queues);
  }
  const prev = queues.get(swarmId);
  if (!wait && prev) return undefined;
  const waitOn = prev ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = waitOn.then(() => gate);
  queues.set(swarmId, tail);
  await waitOn;
  try {
    return await fn();
  } finally {
    release();
    if (queues.get(swarmId) === tail) {
      queues.delete(swarmId);
      if (queues.size === 0) swarmMutationQueues.delete(db);
    }
  }
}

export async function withSwarmMutationLock<T>(
  db: object,
  swarmId: string,
  fn: () => Promise<T>,
): Promise<T> {
  return (await runWithSwarmMutationLock(db, swarmId, fn, true)) as T;
}

/** Non-blocking variant for closeSwarmControl: concurrent close returns busy instead of queueing forever. */
export async function tryWithSwarmMutationLock<T>(
  db: object,
  swarmId: string,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  return await runWithSwarmMutationLock(db, swarmId, fn, false);
}

export async function runDeferredSwarmRuntime(deferred: ReadonlyArray<() => Promise<void>>): Promise<void> {
  for (const task of deferred) {
    try {
      await task();
    } catch (error) {
      log.warn('deferred swarm runtime action failed', error);
    }
  }
}

export async function withDeferredSwarmRuntime<T>(
  deferred: Array<() => Promise<void>>,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } finally {
    await runDeferredSwarmRuntime(deferred);
  }
}

export interface SwarmControlContext {
  readonly deps: SwarmServiceDeps;
  readonly router: SwarmRouter;
  readonly monitor: SwarmStallMonitor;
  now(): number;
}
