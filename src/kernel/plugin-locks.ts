/**
 * Shared per-plugin mutual-exclusion locks for kernel plugin mutations.
 *
 * Every write path that targets a kernel plugin id (host's public methods, creator flows,
 * HTTP routes) goes through this single module-level registry, so they all serialize on the
 * same per-plugin lock without knowing about each other.
 *
 * Contract (pinned by test/kernel-plugin-locks.test.ts):
 * - Same `id`: strict FIFO serialisation — tasks run one at a time, in submission order.
 * - Different ids: fully independent — a slow/blocked id never delays another id.
 * - Failure isolation: a task that throws/rejects only rejects its own returned promise; the
 *   next queued task still runs and no unhandled rejection is produced by the queue tail.
 * - Cleanup: once the tail settles with no successor enqueued, the Map entry is removed so
 *   idle churn cannot leak memory.
 * - NOT re-entrant: `fn` must never call `withPluginLock(id, ...)` again for the same `id` —
 *   it would wait for itself forever. Code already running inside the lock must call the
 *   host's `*Unlocked` variants instead.
 * - Lock order: `withPluginLock` is always the OUTER lock; the host's internal opChain
 *   (`withLock`) is the INNER lock. Never call `withPluginLock` while holding the host
 *   opChain, and never await a locked public method from inside a lock callback.
 */

/** Pending/active lock tail per plugin id. Each tail always resolves (never rejects). */
const lockTails = new Map<string, Promise<void>>();

/**
 * Run `fn` while holding the shared per-plugin lock for `id`.
 *
 * Same id runs FIFO one at a time; different ids run concurrently.
 */
export function withPluginLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const previous = lockTails.get(id) ?? Promise.resolve();
  // Run after the previous task settles whether it fulfilled or rejected — a failed task must
  // never skip or poison its successors.
  const run = previous.then(fn, fn);
  // The stored tail swallows both outcomes so queued waiters never see a rejected predecessor
  // and no unhandled rejection is emitted by the queue bookkeeping.
  const tail: Promise<void> = run.then(
    () => {
      if (lockTails.get(id) === tail) lockTails.delete(id);
    },
    () => {
      if (lockTails.get(id) === tail) lockTails.delete(id);
    },
  );
  lockTails.set(id, tail);
  return run;
}

/**
 * @internal Test/diagnostic helper only: number of plugin ids that currently have a pending or
 * active lock tail. Returns 0 once all queued tasks for all ids have settled.
 */
export function pendingPluginLockCount(): number {
  return lockTails.size;
}
