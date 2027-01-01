import { Context, type Fiber } from 'cordis';
import type { DatabaseSync } from 'node:sqlite';
import { releaseCordisFiberProvisions } from './cordis-compat.js';
import type { KernelChannelAdapter, KernelChannelDelivery, KernelChannelIngestInput, KernelEntryKindSpec, KernelPersistedAcpWakeInput, KernelReceiptHandler, KernelWakeSourceHandler } from '../services/channel-service.js';
import type { KernelHttpService } from '../services/http-registry.js';
import type { KernelHarnessService, KernelExtensionRegistration } from '../services/harness-registry.js';
import type {
  KernelAcpPromptSectionRegistration,
  KernelAcpRemoveAgentInput,
  KernelAcpRunAgentCommandInput,
  KernelAcpService,
  KernelAcpToolRegistration,
  KernelAcpUpsertAgentInput,
} from '../services/acp-registry.js';
import type { KernelExternalMcpService, KernelExternalMcpToolRegistration } from '../services/external-mcp-registry.js';
import type { KernelChannelService } from '../services/channel-service.js';
import type { KernelLifecycleService } from '../services/lifecycle-service.js';
import type { KernelStorageService } from '../services/storage-service.js';
import type { KernelUploadsService } from '../services/uploads-service.js';
import type { ApprovalsController } from '../../runtime/approvals.js';
import type { EventBus } from '../../runtime/events.js';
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

/**
 * Defensively remove any Cordis service provisions still held by a timed-out fiber
 * (e.g. from `new Service(ctx, name)` before `Service.init()` hung) so a subsequent
 * reload of the same plugin is not blocked by a stale service entry.
 */
export function cleanupAttemptProvisions(root: Context, fiber: Fiber | undefined): void {
  releaseCordisFiberProvisions(root, fiber);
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

  const assertOwnPluginId = (op: string, targetPluginId: string): void => {
    if (targetPluginId !== pluginId) {
      throw new Error(`Kernel plugin '${pluginId}' cannot call ${op} for another plugin id ('${String(targetPluginId)}')`);
    }
  };

  const rejectHostOnly = (op: string) => () => {
    throw new Error(`Kernel plugin '${pluginId}' cannot call host-only method '${op}'`);
  };

  const HARNESS_HOST_ONLY = new Set<PropertyKey>(['setPluginBuiltin', 'removePlugin', 'bindRuntime']);
  const ACP_HOST_ONLY = new Set<PropertyKey>(['setPluginBuiltin', 'removePlugin', 'bindVisibility', 'bindAgents']);
  const EXTERNAL_MCP_HOST_ONLY = new Set<PropertyKey>(['removePlugin']);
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

  const wrapHarness = (raw: KernelHarnessService): KernelHarnessService =>
    new Proxy(raw, {
      get(target, prop) {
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
        return bindFallbackProperty(target, prop);
      },
    });

  const wrapAcp = (raw: KernelAcpService): KernelAcpService =>
    new Proxy(raw, {
      get(target, prop) {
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
        if (prop === 'getAgentRevision') {
          return (id: string) => {
            if (!isActive()) {
              throw guardInactiveError('acp.getAgentRevision');
            }
            return target.getAgentRevision(id);
          };
        }
        if (prop === 'runAgentCommand') {
          return async (input: KernelAcpRunAgentCommandInput) => {
            if (!isActive()) {
              throw guardInactiveError('acp.runAgentCommand');
            }
            assertOwnPluginId('acp.runAgentCommand', input.pluginId);
            return await target.runAgentCommand(input);
          };
        }
        if (prop === 'upsertAgent') {
          return (input: KernelAcpUpsertAgentInput) => {
            if (!isActive()) {
              throw guardInactiveError('acp.upsertAgent');
            }
            assertOwnPluginId('acp.upsertAgent', input.pluginId);
            return target.upsertAgent(input);
          };
        }
        if (prop === 'removeAgent') {
          return (input: KernelAcpRemoveAgentInput) => {
            if (!isActive()) {
              return Promise.reject(guardInactiveError('acp.removeAgent'));
            }
            try {
              assertOwnPluginId('acp.removeAgent', input.pluginId);
            } catch (err) {
              return Promise.reject(err);
            }
            return target.removeAgent(input);
          };
        }
        return bindFallbackProperty(target, prop);
      },
    });

  const wrapExternalMcp = (raw: KernelExternalMcpService): KernelExternalMcpService =>
    new Proxy(raw, {
      get(target, prop) {
        if (EXTERNAL_MCP_HOST_ONLY.has(prop)) {
          return rejectHostOnly(`externalMcp.${String(prop)}`);
        }
        if (prop === 'registerTool') {
          return (input: KernelExternalMcpToolRegistration) => {
            if (!isActive()) {
              onBlocked('externalMcp.registerTool');
              return noop;
            }
            assertOwnPluginId('externalMcp.registerTool', input.pluginId);
            const fenced: KernelExternalMcpToolRegistration = {
              ...input,
              ...(input.isVisible
                ? {
                    isVisible: (ctx) => {
                      if (!isActive()) return false;
                      return input.isVisible!(ctx);
                    },
                  }
                : {}),
              execute: (args, ctx) => {
                if (!isActive()) {
                  return Promise.reject(guardInactiveError('externalMcp.execute'));
                }
                return input.execute(args, ctx);
              },
            };
            return wrapDisposer(target.registerTool(fenced), trackDisposer);
          };
        }
        return bindFallbackProperty(target, prop);
      },
    });

  const wrapChannels = (raw: KernelChannelService): KernelChannelService =>
    new Proxy(raw, {
      get(target, prop) {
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
        return bindFallbackProperty(target, prop);
      },
    });

  const wrapLifecycle = (raw: KernelLifecycleService): KernelLifecycleService =>
    new Proxy(raw, {
      get(target, prop) {
        if (LIFECYCLE_HOST_ONLY.has(prop)) {
          return rejectHostOnly(`lifecycle.${String(prop)}`);
        }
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
        return bindFallbackProperty(target, prop);
      },
    });

  const wrapUploads = (raw: KernelUploadsService): KernelUploadsService =>
    new Proxy(raw, {
      get(target, prop) {
        if (prop === 'storeInboundAttachments' || prop === 'trashBotUploads' || prop === 'readOutboundFile') {
          return (...args: unknown[]) => {
            if (!isActive()) {
              throw guardInactiveError(`uploads.${prop}`);
            }
            return Reflect.apply(target[prop], target, args);
          };
        }
        return bindFallbackProperty(target, prop);
      },
    });

  const wrapApprovals = (raw: ApprovalsController): ApprovalsController =>
    new Proxy(raw, {
      get(target, prop) {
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
        return bindFallbackProperty(target, prop);
      },
    });

  const GUARDED_SERVICE_PROPS = new Set<string>([
    'http',
    'harness',
    'acp',
    'externalMcp',
    'channels',
    'lifecycle',
    'uploads',
    'approvals',
    'storage',
    'events',
  ]);

  const buildFacade = (prop: string, raw: unknown): unknown =>
    prop === 'http' ? wrapHttp(raw as KernelHttpService)
      : prop === 'harness' ? wrapHarness(raw as KernelHarnessService)
        : prop === 'acp' ? wrapAcp(raw as KernelAcpService)
          : prop === 'externalMcp' ? wrapExternalMcp(raw as KernelExternalMcpService)
            : prop === 'channels' ? wrapChannels(raw as KernelChannelService)
              : prop === 'lifecycle' ? wrapLifecycle(raw as KernelLifecycleService)
                : prop === 'uploads' ? wrapUploads(raw as KernelUploadsService)
                  : prop === 'approvals' ? wrapApprovals(raw as ApprovalsController)
                    : prop === 'storage' ? wrapStorage(raw as KernelStorageService)
                      : wrapEvents(raw as EventBus);

  const guardContext = (ctx: Context): Context =>
    createGuardedPluginContext({ pluginId, pluginCtx: ctx, isActive, trackDisposer, onBlocked });

  const facadeFor = (name: unknown): unknown => {
    if (typeof name !== 'string') return undefined;
    if (cachedFacades.has(name)) return cachedFacades.get(name);
    if (!GUARDED_SERVICE_PROPS.has(name)) {
      return (pluginCtx as unknown as { get(serviceName: string): unknown }).get(name);
    }
    const raw = Reflect.get(pluginCtx, name, pluginCtx);
    if (!raw) return raw;
    const facade = buildFacade(name, raw);
    cachedFacades.set(name, facade);
    return facade;
  };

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
        if (prop === 'get') {
          return (name: unknown) => facadeFor(name);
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
      if (prop === Context.root) {
        const raw = Reflect.get(target, prop, target) as Context | undefined;
        if (!raw) return raw;
        const guardedRoot = guardContext(raw);
        cachedFacades.set(prop, guardedRoot);
        return guardedRoot;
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
