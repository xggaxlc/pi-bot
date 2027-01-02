import { setImmediate as nextTurn } from 'node:timers/promises';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createLogger } from '../../log.js';
import type { DirectConnection } from '../direct-models.js';

const log = createLogger('models');

/** Backstop above the SDK's own 15s OAuth refresh limit, so a stuck resolution cannot hold the update queue. */
const AUTH_DRAIN_TIMEOUT_MS = 20_000;

const authInFlight = new WeakMap<ModelRuntime, Set<Promise<unknown>>>();

/** Record the auth resolutions of `runtime`, so retiring it can wait for requests that already picked it. */
export function trackAuth(runtime: ModelRuntime): ModelRuntime {
  const pending = new Set<Promise<unknown>>();
  const getAuth = runtime.getAuth.bind(runtime) as (...args: unknown[]) => ReturnType<ModelRuntime['getAuth']>;
  runtime.getAuth = ((...args: unknown[]) => {
    const result = getAuth(...args);
    const settle = () => { pending.delete(result); };
    pending.add(result);
    result.then(settle, settle);
    return result;
  }) as ModelRuntime['getAuth'];
  authInFlight.set(runtime, pending);
  return runtime;
}

/**
 * Disposes runtimes. `ModelRuntime.dispose()` aborts every auth resolution in progress, and a model request caught
 * there ends as "This operation was aborted", which the SDK does not retry: the user's turn fails. So a runtime a
 * reload/rebuild replaced is drained first, while shutdown disposes at once.
 */
export class RuntimeDisposer {
  private readonly stopping = new AbortController();
  private readonly retiring = new Set<Promise<void>>();

  async dispose(runtime: ModelRuntime | undefined, label: string): Promise<void> {
    if (!runtime) return;
    try {
      await runtime.dispose();
    } catch (error) {
      log.warn(`failed to dispose ${label}`, error);
    }
  }

  async disposePair(base: ModelRuntime | undefined, direct: DirectConnection | undefined, label: string): Promise<void> {
    await Promise.all([
      this.dispose(base, `${label} base runtime`),
      this.dispose(direct?.runtime, `${label} direct runtime`),
    ]);
  }

  /** Dispose a replaced pair once the requests that already picked it have resolved their auth. */
  retirePair(base: ModelRuntime | undefined, direct: DirectConnection | undefined, label: string): Promise<void> {
    const work = (async () => {
      await Promise.all([this.drainAuth(base), this.drainAuth(direct?.runtime)]);
      await this.disposePair(base, direct, label);
    })();
    this.retiring.add(work);
    void work.then(() => this.retiring.delete(work));
    return work;
  }

  /** Dispose the active pair now, cut pending drains short, and wait for the credential writes of all of them. */
  async shutdown(base: ModelRuntime | undefined, direct: DirectConnection | undefined): Promise<void> {
    this.stopping.abort();
    await Promise.all([this.disposePair(base, direct, 'active'), ...this.retiring]);
  }

  private async drainAuth(runtime: ModelRuntime | undefined): Promise<void> {
    const pending = runtime && authInFlight.get(runtime);
    if (!pending) return;
    const signal = AbortSignal.any([this.stopping.signal, AbortSignal.timeout(AUTH_DRAIN_TIMEOUT_MS)]);
    const stopped = new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    });
    // A request that read the runtime just before the swap reaches getAuth() a few microtasks later.
    await nextTurn();
    while (pending.size > 0 && !signal.aborted) await Promise.race([Promise.allSettled(pending), stopped]);
  }
}
