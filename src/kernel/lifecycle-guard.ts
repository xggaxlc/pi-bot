import { Context, symbols, type Fiber } from 'cordis';
import type { DatabaseSync } from 'node:sqlite';
import type { KernelChannelAdapter, KernelChannelDelivery, KernelChannelIngestInput, KernelEntryKindSpec, KernelPersistedAcpWakeInput, KernelReceiptHandler, KernelWakeSourceHandler } from './channel-service.js';
import type { KernelHttpService } from './http-registry.js';
import type { KernelHarnessService, KernelExtensionRegistration } from './harness-registry.js';
import type { KernelPluginHostApi } from './types.js';
import { assertAllowedEventName, bindPublicFacadeProperty, createFacadeProxy, READ_ONLY_TRAPS } from './facade-proxy.js';
import type { KernelAcpPromptSectionRegistration, KernelAcpService, KernelAcpToolRegistration } from './acp-registry.js';
import type { KernelChannelService } from './channel-service.js';
import type { KernelLifecycleService } from './lifecycle-service.js';
import type { KernelStorageService } from './storage-service.js';
import type { KernelUploadsService } from './uploads-service.js';
import type { ApprovalsController } from '../runtime/approvals.js';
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
interface GuardedPluginContextOptions {
  pluginId: string;
  pluginCtx: Context;
  isActive: () => boolean;
  trackDisposer: (disposer: () => unknown) => () => void;
  onBlocked: (operation: string) => void;
}

export function createGuardedPluginContext(options: GuardedPluginContextOptions): Context {
  return buildGuardedPluginContext(options, new Set<string>());
}

function buildGuardedPluginContext(options: GuardedPluginContextOptions, providedNames: Set<string>): Context {
  const { pluginId, pluginCtx, isActive, trackDisposer, onBlocked } = options;
  const cachedFacades = new Map<PropertyKey, unknown>();

  const guardInactiveError = (operation: string): Error => {
    onBlocked(operation);
    return new Error(`Kernel plugin '${pluginId}' attempt is no longer active (${operation})`);
  };

  const assertOwnPluginId = (op: string, targetPluginId: string): void => {
    if (targetPluginId !== pluginId) {
      throw new Error(`Kernel plugin '${pluginId}' cannot call ${op} for another plugin id ('${String(targetPluginId)}')`);
    }
  };

  const wrapHttp = (raw: KernelHttpService): KernelHttpService =>
    createFacadeProxy(raw, (target, prop) => {
      if (prop === 'mountApi') {
        return (targetPluginId: string, subApp: Hono) => {
          if (!isActive()) {
            onBlocked('http.mountApi');
            return noop;
          }
          assertOwnPluginId('http.mountApi', targetPluginId);
          return wrapDisposer(target.mountApi(targetPluginId, subApp), trackDisposer);
        };
      }
      if (prop === 'mountWebhook') {
        return (targetPluginId: string, subApp: Hono) => {
          if (!isActive()) {
            onBlocked('http.mountWebhook');
            return noop;
          }
          assertOwnPluginId('http.mountWebhook', targetPluginId);
          return wrapDisposer(target.mountWebhook(targetPluginId, subApp), trackDisposer);
        };
      }
      if (prop === 'mountWs') {
        return (targetPluginId: string, handler: Parameters<KernelHttpService['mountWs']>[1], opts?: Parameters<KernelHttpService['mountWs']>[2]) => {
          if (!isActive()) {
            onBlocked('http.mountWs');
            return noop;
          }
          assertOwnPluginId('http.mountWs', targetPluginId);
          return wrapDisposer(target.mountWs(targetPluginId, handler, opts), trackDisposer);
        };
      }
      return bindPublicFacadeProperty(target, prop, FACADE_HIDDEN.http);
    });

  const rejectHostOnly = (op: string) => () => {
    throw new Error(`Kernel plugin '${pluginId}' cannot call host-only method '${op}'`);
  };

  const HARNESS_HOST_ONLY = new Set<PropertyKey>(['setPluginBuiltin', 'removePlugin', 'bindRuntime']);
  const ACP_HOST_ONLY = new Set<PropertyKey>(['setPluginBuiltin', 'removePlugin', 'bindVisibility']);
  const CHANNELS_HOST_ONLY = new Set<PropertyKey>(['removePlugin', 'bindRuntime', 'handleConversationRunEnded']);
  const LIFECYCLE_HOST_ONLY = new Set<PropertyKey>([
    'removePlugin',
    'bindRuntime',
    'runBeforeResume',
    'runReady',
    'runBeforeStop',
    'notifyBotPurged',
    'runRetention',
    'notifyConversationRunEnded',
  ]);
  const APPROVALS_HOST_ONLY = new Set<PropertyKey>(['removeRequesterPlugin']);
  const STORAGE_HOST_ONLY = new Set<PropertyKey>(['closeHandle', 'closeForPlugin', 'closeAll']);
  const FACADE_HIDDEN: Record<string, Set<PropertyKey>> = {
    http: new Set(['findWsMount']),
    harness: new Set(['isEnabledForBot', 'removeRecord']),
    acp: new Set(['isEnabledForBot']),
    channels: new Set([
      'rememberDedup',
      'hasDeliverAdapter',
      'trackPendingIngest',
      'dropPendingIngest',
      'settlePendingIngest',
      'ownedReceiptHandler',
    ]),
    approvals: new Set(['whoIs']),
  };
  const PLUGIN_HOST_API_PROPS = new Set<PropertyKey>([
    'isSafeMode',
    'listPlugins',
    'getPlugin',
    'listServices',
    'snapshot',
    'reload',
    'reloadPlugin',
    'updatePluginState',
    'isEnabledForBot',
    'getBotConfig',
  ]);
  const CONTEXT_HOST_ONLY = new Set<PropertyKey>(['plugin', 'use', 'inject', 'runtime']);

  const wrapHarness = (raw: KernelHarnessService): KernelHarnessService =>
    createFacadeProxy(raw, (target, prop) => {
      if (HARNESS_HOST_ONLY.has(prop)) {
        return rejectHostOnly(`harness.${String(prop)}`);
      }
      if (prop === 'registerExtension') {
        return (input: KernelExtensionRegistration) => {
          if (!isActive()) {
            onBlocked('harness.registerExtension');
            return noop;
          }
          assertOwnPluginId('harness.registerExtension', input.pluginId);
          return wrapDisposer(target.registerExtension(input), trackDisposer);
        };
      }
      return bindPublicFacadeProperty(target, prop, FACADE_HIDDEN.harness);
    });

  const wrapAcp = (raw: KernelAcpService): KernelAcpService =>
    createFacadeProxy(raw, (target, prop) => {
      if (ACP_HOST_ONLY.has(prop)) {
        return rejectHostOnly(`acp.${String(prop)}`);
      }
      if (prop === 'registerTool') {
        return (input: KernelAcpToolRegistration) => {
          if (!isActive()) {
            onBlocked('acp.registerTool');
            return noop;
          }
          assertOwnPluginId('acp.registerTool', input.pluginId);
          return wrapDisposer(target.registerTool(input), trackDisposer);
        };
      }
      if (prop === 'registerPromptSection') {
        return (input: KernelAcpPromptSectionRegistration) => {
          if (!isActive()) {
            onBlocked('acp.registerPromptSection');
            return noop;
          }
          assertOwnPluginId('acp.registerPromptSection', input.pluginId);
          const fenced: KernelAcpPromptSectionRegistration = {
            ...input,
            render: (context) => {
              if (!isActive()) return undefined;
              return input.render(context);
            },
          };
          return wrapDisposer(target.registerPromptSection(fenced), trackDisposer);
        };
      }
      return bindPublicFacadeProperty(target, prop, FACADE_HIDDEN.acp);
    });

  const wrapChannels = (raw: KernelChannelService): KernelChannelService =>
    createFacadeProxy(raw, (target, prop) => {
      if (CHANNELS_HOST_ONLY.has(prop)) {
        return rejectHostOnly(`channels.${String(prop)}`);
      }
      if (prop === 'registerAdapter') {
        return (targetPluginId: string, adapter: KernelChannelAdapter) => {
          if (!isActive()) {
            onBlocked('channels.registerAdapter');
            return noop;
          }
          assertOwnPluginId('channels.registerAdapter', targetPluginId);
          return wrapDisposer(target.registerAdapter(targetPluginId, adapter), trackDisposer);
        };
      }
      if (prop === 'registerWakeSource') {
        return (targetPluginId: string, sourceKind: string, handler: KernelWakeSourceHandler) => {
          if (!isActive()) {
            onBlocked('channels.registerWakeSource');
            return noop;
          }
          assertOwnPluginId('channels.registerWakeSource', targetPluginId);
          return wrapDisposer(target.registerWakeSource(targetPluginId, sourceKind, handler), trackDisposer);
        };
      }
      if (prop === 'enqueuePersistedAcpWake') {
        return (targetPluginId: string, input: KernelPersistedAcpWakeInput) => {
          if (!isActive()) {
            onBlocked('channels.enqueuePersistedAcpWake');
            return Promise.resolve();
          }
          assertOwnPluginId('channels.enqueuePersistedAcpWake', targetPluginId);
          return target.enqueuePersistedAcpWake(targetPluginId, input);
        };
      }
      if (prop === 'registerReceiptHandler') {
        return (targetPluginId: string, handler: KernelReceiptHandler) => {
          if (!isActive()) {
            onBlocked('channels.registerReceiptHandler');
            return noop;
          }
          assertOwnPluginId('channels.registerReceiptHandler', targetPluginId);
          return wrapDisposer(target.registerReceiptHandler(targetPluginId, handler), trackDisposer);
        };
      }
      if (prop === 'registerEntryKind') {
        return (targetPluginId: string, kind: string, spec: KernelEntryKindSpec) => {
          if (!isActive()) {
            onBlocked('channels.registerEntryKind');
            return noop;
          }
          assertOwnPluginId('channels.registerEntryKind', targetPluginId);
          return wrapDisposer(target.registerEntryKind(targetPluginId, kind, spec), trackDisposer);
        };
      }
      if (prop === 'submitNativeInput') {
        return (input: Parameters<KernelChannelService['submitNativeInput']>[0]) => {
          if (!isActive()) {
            throw guardInactiveError('channels.submitNativeInput');
          }
          return target.submitNativeInput(input, pluginId);
        };
      }
      if (prop === 'abortSubmission') {
        return (submissionId: Parameters<KernelChannelService['abortSubmission']>[0]) => {
          if (!isActive()) {
            throw guardInactiveError('channels.abortSubmission');
          }
          return target.abortSubmission(submissionId);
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
          assertOwnPluginId('channels.ingest', input.pluginId);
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
      return bindPublicFacadeProperty(target, prop, FACADE_HIDDEN.channels);
    });

  const wrapLifecycle = (raw: KernelLifecycleService): KernelLifecycleService =>
    createFacadeProxy(raw, (target, prop) => {
      if (LIFECYCLE_HOST_ONLY.has(prop)) {
        return rejectHostOnly(`lifecycle.${String(prop)}`);
      }
      if (prop === 'dataDir') return target.dataDir;
      if (
        prop === 'onBeforeResume' ||
        prop === 'onReady' ||
        prop === 'onBeforeStop' ||
        prop === 'onBotPurged' ||
        prop === 'onRetention' ||
        prop === 'onConversationRunEnded'
      ) {
        return (targetPluginId: string, fn: (...args: unknown[]) => unknown) => {
          const op = `lifecycle.${prop}`;
          if (!isActive()) {
            onBlocked(op);
            return noop;
          }
          assertOwnPluginId(op, targetPluginId);
          const fenced = (...args: unknown[]) => {
            if (!isActive()) return undefined;
            return fn(...args);
          };
          const register = target[prop].bind(target) as (pid: string, cb: (...a: unknown[]) => unknown) => () => void;
          return wrapDisposer(register(targetPluginId, fenced), trackDisposer);
        };
      }
      if (prop === 'resetThread' || prop === 'subscribeConversation' || prop === 'refreshBeforeDispatch') {
        return (...args: unknown[]) => {
          if (!isActive()) {
            throw guardInactiveError(`lifecycle.${prop}`);
          }
          return Reflect.apply(target[prop], target, args);
        };
      }
      return bindPublicFacadeProperty(target, prop);
    });

  const wrapUploads = (raw: KernelUploadsService): KernelUploadsService =>
    createFacadeProxy(raw, (target, prop) => {
      if (prop === 'storeInboundAttachments' || prop === 'trashBotUploads' || prop === 'readOutboundFile') {
        return (...args: unknown[]) => {
          if (!isActive()) {
            throw guardInactiveError(`uploads.${prop}`);
          }
          return Reflect.apply(target[prop], target, args);
        };
      }
      return bindPublicFacadeProperty(target, prop);
    });

  const wrapPlugins = (raw: KernelPluginHostApi): KernelPluginHostApi =>
    createFacadeProxy(raw, (target, prop) => {
      if (PLUGIN_HOST_API_PROPS.has(prop)) {
        return bindPublicFacadeProperty(target, prop);
      }
      // The host API object (`PluginKernel`) also holds raw `root`/`harness`/`acp`/… internals;
      // expose only the documented host-API methods to kernel plugin code.
      return undefined;
    });

  const wrapApprovals = (raw: ApprovalsController): ApprovalsController =>
    createFacadeProxy(raw, (target, prop) => {
      if (APPROVALS_HOST_ONLY.has(prop)) {
        return rejectHostOnly(`approvals.${String(prop)}`);
      }
      if (prop === 'registerRequesterResolver') {
        return (targetPluginId: string, fn: Parameters<ApprovalsController['registerRequesterResolver']>[1]) => {
          if (!isActive()) {
            onBlocked('approvals.registerRequesterResolver');
            return noop;
          }
          assertOwnPluginId('approvals.registerRequesterResolver', targetPluginId);
          const fenced: typeof fn = (call) => {
            if (!isActive()) return null;
            return fn(call);
          };
          return wrapDisposer(target.registerRequesterResolver(targetPluginId, fenced), trackDisposer);
        };
      }
      return bindPublicFacadeProperty(target, prop, FACADE_HIDDEN.approvals);
    });

  const wrapStorage = (raw: KernelStorageService): KernelStorageService =>
    createFacadeProxy(raw, (target, prop) => {
      if (STORAGE_HOST_ONLY.has(prop)) {
        return rejectHostOnly(`storage.${String(prop)}`);
      }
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
      return bindPublicFacadeProperty(target, prop);
    });

  const wrapEvents = (raw: EventBus): EventBus =>
    createFacadeProxy(raw, (target, prop) => {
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
        return (event: Parameters<EventBus['publish']>[0]) => {
          if (!isActive()) {
            onBlocked('events.publish');
            return;
          }
          if (!event || event.type !== 'plugin_event') {
            throw new Error(
              `Kernel plugin '${pluginId}' may only publish 'plugin_event' events (got '${String(event?.type)}')`,
            );
          }
          const data = event.data;
          if (!data || typeof data !== 'object' || data.pluginId !== pluginId) {
            throw new Error(
              `Kernel plugin '${pluginId}' cannot publish plugin_event for another plugin id ('${String(data?.pluginId)}')`,
            );
          }
          return target.publish({
            type: 'plugin_event',
            data: {
              pluginId,
              topic: String(data.topic ?? ''),
              ...(typeof data.botId === 'string' && data.botId.trim() ? { botId: data.botId.trim() } : {}),
              payload: data.payload,
            },
          });
        };
      }
      return bindPublicFacadeProperty(target, prop);
    });

  const GUARDED_SERVICE_PROPS = new Set<string>([
    'http',
    'harness',
    'acp',
    'channels',
    'lifecycle',
    'uploads',
    'approvals',
    'storage',
    'events',
    'plugins',
  ]);
  const INTERNAL_SYMBOLS = new Set<PropertyKey>([
    symbols.original, symbols.shadow, symbols.caller, symbols.receiver, symbols.tracker,
  ]);

  const buildFacade = (prop: string, raw: unknown): unknown =>
    prop === 'http' ? wrapHttp(raw as KernelHttpService)
      : prop === 'harness' ? wrapHarness(raw as KernelHarnessService)
        : prop === 'acp' ? wrapAcp(raw as KernelAcpService)
          : prop === 'channels' ? wrapChannels(raw as KernelChannelService)
            : prop === 'lifecycle' ? wrapLifecycle(raw as KernelLifecycleService)
              : prop === 'uploads' ? wrapUploads(raw as KernelUploadsService)
                : prop === 'approvals' ? wrapApprovals(raw as ApprovalsController)
                  : prop === 'storage' ? wrapStorage(raw as KernelStorageService)
                    : prop === 'plugins' ? wrapPlugins(raw as KernelPluginHostApi)
                      : wrapEvents(raw as EventBus);

  const guardContext = (ctx: Context): Context =>
    buildGuardedPluginContext({ pluginId, pluginCtx: ctx, isActive, trackDisposer, onBlocked }, providedNames);

  let guardedCtx: Context | undefined;

  /**
   * Cordis wraps `Service` instances in traceable proxies whose `.ctx` returns the caller's raw
   * context and whose methods are rebound to it. Wrap those again so kernel plugin code sees the
   * guarded context (never the raw one) on `.ctx`, while plain service objects pass through.
   */
  const wrapExternalService = (value: unknown): unknown => {
    if (!value || (typeof value !== 'object' && typeof value !== 'function')) return value;
    let raw: unknown = value;
    let tracker: unknown;
    try {
      const record = value as Record<PropertyKey, unknown>;
      raw = record[symbols.original] ?? value;
      tracker = (raw as Record<PropertyKey, unknown>)[symbols.tracker];
    } catch {
      return value;
    }
    if (!tracker) return value;
    return createFacadeProxy(raw as object, (target, prop) => {
      if (prop === 'ctx') return guardedCtx;
      return bindPublicFacadeProperty(target, prop);
    });
  };

  const facadeFor = (name: unknown): unknown => {
    if (typeof name !== 'string') return undefined;
    if (cachedFacades.has(name)) return cachedFacades.get(name);
    if (!GUARDED_SERVICE_PROPS.has(name)) {
      return wrapExternalService((pluginCtx as unknown as { get(serviceName: string): unknown }).get(name));
    }
    const raw = Reflect.get(pluginCtx, name, pluginCtx);
    if (!raw) return raw;
    const facade = buildFacade(name, raw);
    cachedFacades.set(name, facade);
    return facade;
  };

  const assertCanSetService = (name: unknown): void => {
    if (typeof name !== 'string' || !providedNames.has(name)) {
      throw new Error(
        `Kernel plugin '${pluginId}' cannot set service '${String(name)}': only services provided by this plugin can be reassigned`,
      );
    }
  };

  const guardedProvide = (targetObj: { provide: (...args: unknown[]) => unknown }, args: unknown[]): unknown => {
    if (!isActive()) {
      onBlocked('provide');
      return noop;
    }
    const disposer = Reflect.apply(targetObj.provide, targetObj, args) as () => unknown;
    const name = args[0];
    if (typeof name === 'string' && name) providedNames.add(name);
    return wrapDisposer(() => {
      if (typeof name === 'string' && name) providedNames.delete(name);
      return disposer();
    }, trackDisposer);
  };

  const guardedSet = (
    targetObj: { set: (name: unknown, value: unknown) => boolean },
    name: unknown,
    value: unknown,
  ): boolean => {
    if (!isActive()) {
      onBlocked('set');
      return false;
    }
    assertCanSetService(name);
    return Reflect.apply(targetObj.set, targetObj, [name, value]);
  };

  const wrapCordisServices = (raw: Context[typeof Context.services]) =>
    new Proxy(raw, {
      ...(READ_ONLY_TRAPS as ProxyHandler<typeof raw>),
      get(target, prop) {
        if (prop === 'provide') {
          return (...args: unknown[]) =>
            guardedProvide(target as unknown as { provide: (...callArgs: unknown[]) => unknown }, args);
        }
        if (prop === 'get') {
          return (name: unknown) => facadeFor(name);
        }
        if (prop === 'set') {
          return (name: unknown, value: unknown) =>
            guardedSet(target as unknown as { set: (n: unknown, v: unknown) => boolean }, name, value);
        }
        // Never expose ServiceRegistry internals (`_getImpl`, `store`, `ctx`, `notify`, `accessor`,
        // `namespace`, `symbols.original`, …) or raw provision records to kernel plugin code.
        return undefined;
      },
      getOwnPropertyDescriptor(target, prop) {
        const desc = Reflect.getOwnPropertyDescriptor(target, prop);
        if (!desc) return undefined;
        if (typeof prop === 'string' && desc.configurable) return undefined;
        return desc;
      },
      getPrototypeOf() {
        return Object.prototype;
      },
      has(target, prop) {
        if (prop === 'get' || prop === 'set' || prop === 'provide') return true;
        const desc = Reflect.getOwnPropertyDescriptor(target, prop);
        return Boolean(desc && !desc.configurable);
      },
    });

  const proxy = new Proxy(pluginCtx, {
    ...(READ_ONLY_TRAPS as ProxyHandler<Context>),
    get(target, prop) {
      if (cachedFacades.has(prop)) {
        return cachedFacades.get(prop);
      }

      if (prop === Context.services) {
        const raw = Reflect.get(target, prop, target);
        const facade = wrapCordisServices(raw);
        cachedFacades.set(prop, facade);
        return facade;
      }
      if (prop === Context.root) {
        const raw = Reflect.get(target, prop, target) as Context | undefined;
        if (!raw) return raw;
        const guardedRoot = guardContext(raw);
        cachedFacades.set(prop, guardedRoot);
        return guardedRoot;
      }
      if (prop === 'fiber') {
        return rejectHostOnly('ctx.fiber')();
      }
      if (CONTEXT_HOST_ONLY.has(prop)) {
        return rejectHostOnly(`ctx.${String(prop)}`)();
      }
      if (prop === Context.components || prop === Context.events) {
        return rejectHostOnly(`ctx[${String(prop)}]`)();
      }
      if (prop === 'get') {
        return (name: unknown) => facadeFor(name);
      }
      if (prop === 'extend' || prop === 'isolate' || prop === 'intercept') {
        return (...args: unknown[]) => {
          const method = Reflect.get(target, prop, target) as (...callArgs: unknown[]) => Context;
          return guardContext(Reflect.apply(method, target, args));
        };
      }
      if (typeof prop === 'string' && GUARDED_SERVICE_PROPS.has(prop)) {
        return facadeFor(prop);
      }
      if (prop === 'provide') {
        return (...args: unknown[]) =>
          guardedProvide(target as unknown as { provide: (...callArgs: unknown[]) => unknown }, args);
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
          assertAllowedEventName(pluginId, String(prop), name);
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
      if (prop === 'emit' || prop === 'parallel' || prop === 'bail' || prop === 'serial' || prop === 'waterfall') {
        return (...eventArgs: unknown[]) => {
          const first = eventArgs[0];
          const name = typeof first === 'object' || typeof first === 'function' ? eventArgs[1] : first;
          assertAllowedEventName(pluginId, String(prop), name);
          const method = Reflect.get(target, prop, target) as (...callArgs: unknown[]) => unknown;
          return Reflect.apply(method, target, eventArgs);
        };
      }
      if (prop === 'set') {
        return (name: unknown, value: unknown) =>
          guardedSet(target as unknown as { set: (n: unknown, v: unknown) => boolean }, name, value);
      }
      if (INTERNAL_SYMBOLS.has(prop)) return undefined;
      if (typeof prop === 'symbol') return undefined;
      if (prop === 'constructor') return undefined;
      if (prop === '__proto__') return Object.prototype;
      // Resolve through the raw target as receiver so Cordis's own service lookup (which reads
      // `defSite.fiber` / symbols internally) never touches the host-only traps above.
      return wrapExternalService(Reflect.get(target, prop, target));
    },
    getOwnPropertyDescriptor(target, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(target, prop);
      if (!desc || !desc.configurable) return desc;
      if (
        typeof prop === 'symbol' ||
        prop === 'fiber' ||
        prop === '__proto__' ||
        CONTEXT_HOST_ONLY.has(prop)
      ) {
        return undefined;
      }
      return desc;
    },
    getPrototypeOf() {
      return Object.prototype;
    },
  });
  guardedCtx = proxy;
  return proxy;
}
