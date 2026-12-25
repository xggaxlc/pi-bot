import { Context, type Fiber } from 'cordis';
import type { DatabaseSync } from 'node:sqlite';
import type { KernelChannelAdapter, KernelChannelDelivery, KernelChannelIngestInput } from './channel-service.js';
import type { KernelHttpService } from './http-registry.js';
import type { KernelHarnessService, KernelExtensionRegistration } from './harness-registry.js';
import type { KernelAcpService, KernelAcpToolRegistration } from './acp-registry.js';
import type { KernelChannelService } from './channel-service.js';
import type { KernelStorageService } from './storage-service.js';
import type { EventBus } from '../runtime/events.js';
import type { Hono } from 'hono';

export const DEFAULT_KERNEL_LOAD_TIMEOUT_MS = 10_000;
export const DEFAULT_KERNEL_DISPOSE_TIMEOUT_MS = 5_000;

export function resolveTimeoutMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

export function formatTimeoutSeconds(ms: number): string {
  return String(Number((ms / 1000).toFixed(3)));
}

export type TimeoutOutcome<T> =
  | { timedOut: false; value: T }
  | { timedOut: true };

/**
 * Race a promise against a timer. Clears the timer on completion and attaches
 * a catch handler on the original promise when timed out so late rejections
 * never become unhandledRejection crashes.
 */
export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<TimeoutOutcome<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settledByTimeout = false;

  const guarded = promise.then(
    (value): TimeoutOutcome<T> => ({ timedOut: false, value }),
    (error: unknown) => {
      if (settledByTimeout) {
        return { timedOut: true } as const;
      }
      throw error;
    },
  );

  const timeout = new Promise<TimeoutOutcome<T>>((resolve) => {
    timer = setTimeout(() => {
      settledByTimeout = true;
      resolve({ timedOut: true });
    }, Math.max(0, timeoutMs));
  });

  try {
    return await Promise.race([guarded, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function runDisposerSafely(
  disposer: () => unknown,
  onError: (error: unknown) => void,
): void {
  try {
    const result = disposer();
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(onError);
    }
  } catch (error) {
    onError(error);
  }
}

interface InternalProvisionImpl {
  name: string;
  isolate: symbol;
  release?: () => void;
}

/**
 * Defensively remove any Cordis service provisions still held by a timed-out fiber
 * (e.g. from `new Service(ctx, name)` before `Service.init()` hung) so a subsequent
 * reload of the same plugin is not blocked by a stale service entry.
 */
export function cleanupAttemptProvisions(root: Context, fiber: Fiber | undefined): void {
  if (!fiber) return;
  const store = root[Context.services].store as Record<symbol, InternalProvisionImpl | undefined>;
  const provisions = (fiber as unknown as { _provisions?: Set<InternalProvisionImpl> })._provisions;
  if (!provisions || provisions.size === 0) return;

  for (const impl of Array.from(provisions)) {
    if (store[impl.isolate] === impl) {
      delete store[impl.isolate];
      root.isolate(impl.name, impl.isolate)[Context.services].notify([impl.name]);
    }
    impl.release?.();
    provisions.delete(impl);
  }
}

const noop = () => {};

function bindFallbackProperty<T extends object>(raw: T, prop: PropertyKey): unknown {
  const value = Reflect.get(raw, prop, raw);
  return typeof value === 'function' ? value.bind(raw) : value;
}

function wrapDisposer(
  disposer: () => unknown,
  track: (fn: () => unknown) => () => void,
): () => void {
  return track(disposer);
}

/**
 * Build a per-attempt guarded Cordis Context facade passed to a plugin's entry component.
 *
 * - Tracks every registration disposer (HTTP, harness, ACP, channels, storage DB handle,
 *   EventBus listener, Cordis effect/event/service provision) on this attempt alone, so
 *   timed-out cleanup never wipes a reloaded instance's resources.
 * - Caches service facade proxies per attempt so even destructured references
 *   (`const { http } = ctx`) are fenced after timeout or disposal.
 * - Ignores late registrations (no-op disposer) and rejects late `storage.openDb` /
 *   `dataDir` calls so timed-out code cannot leak state or cause unhandled rejections.
 */
export function createGuardedPluginContext(options: {
  pluginId: string;
  pluginCtx: Context;
  isActive: () => boolean;
  trackDisposer: (disposer: () => unknown) => () => void;
  onBlocked: (operation: string) => void;
}): Context {
  const { pluginId, pluginCtx, isActive, trackDisposer, onBlocked } = options;
  const cachedFacades = new Map<PropertyKey, unknown>();

  const guardInactiveError = (operation: string): Error => {
    onBlocked(operation);
    return new Error(`Kernel plugin '${pluginId}' attempt is no longer active (${operation})`);
  };

  const wrapHttp = (raw: KernelHttpService): KernelHttpService =>
    new Proxy(raw, {
      get(target, prop) {
        if (prop === 'mountApi') {
          return (targetPluginId: string, subApp: Hono) => {
            if (!isActive()) {
              onBlocked('http.mountApi');
              return noop;
            }
            return wrapDisposer(target.mountApi(targetPluginId, subApp), trackDisposer);
          };
        }
        if (prop === 'mountWebhook') {
          return (targetPluginId: string, subApp: Hono) => {
            if (!isActive()) {
              onBlocked('http.mountWebhook');
              return noop;
            }
            return wrapDisposer(target.mountWebhook(targetPluginId, subApp), trackDisposer);
          };
        }
        if (prop === 'mountWs') {
          return (targetPluginId: string, handler: Parameters<KernelHttpService['mountWs']>[1], opts?: Parameters<KernelHttpService['mountWs']>[2]) => {
            if (!isActive()) {
              onBlocked('http.mountWs');
              return noop;
            }
            if (targetPluginId !== pluginId) {
              throw new Error(
                `Kernel plugin '${pluginId}' cannot call http.mountWs for another plugin id ('${String(targetPluginId)}')`,
              );
            }
            return wrapDisposer(target.mountWs(targetPluginId, handler, opts), trackDisposer);
          };
        }
        return bindFallbackProperty(target, prop);
      },
    });

  const wrapHarness = (raw: KernelHarnessService): KernelHarnessService =>
    new Proxy(raw, {
      get(target, prop) {
        if (prop === 'registerExtension') {
          return (input: KernelExtensionRegistration) => {
            if (!isActive()) {
              onBlocked('harness.registerExtension');
              return noop;
            }
            return wrapDisposer(target.registerExtension(input), trackDisposer);
          };
        }
        return bindFallbackProperty(target, prop);
      },
    });

  const wrapAcp = (raw: KernelAcpService): KernelAcpService =>
    new Proxy(raw, {
      get(target, prop) {
        if (prop === 'registerTool') {
          return (input: KernelAcpToolRegistration) => {
            if (!isActive()) {
              onBlocked('acp.registerTool');
              return noop;
            }
            return wrapDisposer(target.registerTool(input), trackDisposer);
          };
        }
        return bindFallbackProperty(target, prop);
      },
    });

  const wrapChannels = (raw: KernelChannelService): KernelChannelService =>
    new Proxy(raw, {
      get(target, prop) {
        if (prop === 'registerAdapter') {
          return (targetPluginId: string, adapter: KernelChannelAdapter) => {
            if (!isActive()) {
              onBlocked('channels.registerAdapter');
              return noop;
            }
            return wrapDisposer(target.registerAdapter(targetPluginId, adapter), trackDisposer);
          };
        }
        if (prop === 'ingest') {
          return (input: KernelChannelIngestInput) => {
            if (!isActive()) {
              onBlocked('channels.ingest');
              return Promise.resolve({
                ok: false,
                code: 'plugin_disabled' as const,
                error: `Plugin '${pluginId}' attempt is no longer active`,
              });
            }
            return target.ingest(input);
          };
        }
        if (prop === 'notifyDelivery') {
          return (channelId: string, reply: KernelChannelDelivery) => {
            if (!isActive()) {
              onBlocked('channels.notifyDelivery');
              return Promise.resolve({ delivered: 0, errors: [] });
            }
            return target.notifyDelivery(channelId, reply);
          };
        }
        return bindFallbackProperty(target, prop);
      },
    });

  const wrapStorage = (raw: KernelStorageService): KernelStorageService =>
    new Proxy(raw, {
      get(target, prop) {
        if (prop === 'openDb') {
          return (targetPluginId: string, filename?: string): DatabaseSync => {
            if (!isActive()) {
              throw guardInactiveError('storage.openDb');
            }
            const db = target.openDb(targetPluginId, filename);
            trackDisposer(() => target.closeHandle(targetPluginId, db));
            return db;
          };
        }
        if (prop === 'dataDir') {
          return (targetPluginId: string): string => {
            if (!isActive()) {
              throw guardInactiveError('storage.dataDir');
            }
            return target.dataDir(targetPluginId);
          };
        }
        return bindFallbackProperty(target, prop);
      },
    });

  const wrapEvents = (raw: EventBus): EventBus =>
    new Proxy(raw, {
      get(target, prop) {
        if (prop === 'subscribe') {
          return (listener: Parameters<EventBus['subscribe']>[0]) => {
            if (!isActive()) {
              onBlocked('events.subscribe');
              return noop;
            }
            return wrapDisposer(target.subscribe(listener), trackDisposer);
          };
        }
        if (prop === 'publish') {
          return (...args: Parameters<EventBus['publish']>) => {
            if (!isActive()) {
              onBlocked('events.publish');
              return;
            }
            return target.publish(...args);
          };
        }
        return bindFallbackProperty(target, prop);
      },
    });

  const wrapCordisServices = (raw: Context[typeof Context.services]) =>
    new Proxy(raw, {
      get(target, prop) {
        if (prop === 'provide') {
          return (...args: unknown[]) => {
            if (!isActive()) {
              onBlocked('provide');
              return noop;
            }
            const disposer = Reflect.apply(target.provide, target, args) as () => unknown;
            return wrapDisposer(disposer, trackDisposer);
          };
        }
        return bindFallbackProperty(target, prop);
      },
    });

  return new Proxy(pluginCtx, {
    get(target, prop, receiver) {
      if (cachedFacades.has(prop)) {
        return cachedFacades.get(prop);
      }

      if (prop === Context.services) {
        const raw = Reflect.get(target, prop, target);
        const facade = wrapCordisServices(raw);
        cachedFacades.set(prop, facade);
        return facade;
      }
      if (prop === 'http' || prop === 'harness' || prop === 'acp' || prop === 'channels' || prop === 'storage' || prop === 'events') {
        const raw = Reflect.get(target, prop, target);
        if (!raw) return raw;
        const facade =
          prop === 'http' ? wrapHttp(raw as KernelHttpService)
            : prop === 'harness' ? wrapHarness(raw as KernelHarnessService)
              : prop === 'acp' ? wrapAcp(raw as KernelAcpService)
                : prop === 'channels' ? wrapChannels(raw as KernelChannelService)
                  : prop === 'storage' ? wrapStorage(raw as KernelStorageService)
                    : wrapEvents(raw as EventBus);
        cachedFacades.set(prop, facade);
        return facade;
      }
      if (prop === 'provide') {
        return (...args: unknown[]) => {
          if (!isActive()) {
            onBlocked('provide');
            return noop;
          }
          const disposer = Reflect.apply(target.provide, target, args) as () => unknown;
          return wrapDisposer(disposer, trackDisposer);
        };
      }
      if (prop === 'effect') {
        return (setup: () => unknown, label?: string) => {
          if (!isActive()) {
            onBlocked('effect');
            return noop;
          }
          const guardedSetup = () => {
            if (!isActive()) return undefined;
            return setup();
          };
          const disposer = Reflect.apply(target.effect, target, [guardedSetup, label]) as () => unknown;
          return wrapDisposer(disposer, trackDisposer);
        };
      }
      if (prop === 'on' || prop === 'once') {
        return (name: unknown, listener: (...args: unknown[]) => unknown, opts?: unknown) => {
          if (!isActive()) {
            onBlocked(String(prop));
            return noop;
          }
          const wrappedListener = function (this: unknown, ...args: unknown[]) {
            if (!isActive()) return undefined;
            return Reflect.apply(listener, this, args);
          };
          const disposer = Reflect.apply(
            target[prop] as (...callArgs: unknown[]) => () => unknown,
            target,
            [name, wrappedListener, opts],
          );
          return wrapDisposer(disposer, trackDisposer);
        };
      }
      if (prop === 'set') {
        return (name: unknown, value: unknown) => {
          if (!isActive()) {
            onBlocked('set');
            return false;
          }
          return Reflect.apply(target.set, target, [name, value]);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}
