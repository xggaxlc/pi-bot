/**
 * Shared state of the SDK-backed Feishu platform: options, lazy SDK loading, credentials and cached clients.
 * The other `lark-*.ts` files each implement a few platform methods on top of one {@link LarkCore}.
 */
import type * as LarkSdk from '@larksuiteoapi/node-sdk';
import { SILENT_LOGGER, withDefaultTimeout } from './lark-errors.js';
import type { FeishuCredentials, FeishuPlatformDeps } from './platform.js';
import { FeishuSendRejected } from './transport.js';

export type LarkSdkModule = typeof LarkSdk;

const DEFAULT_HTTP_TIMEOUT_MS = 15_000;

export interface LarkPlatformOptions {
  loadSdk?: () => Promise<LarkSdkModule>;
  /** Overrides OpenAPI / WS endpoint domain (for local tests). */
  apiDomain?: string;
  /** Overrides QR registration domain host (for local tests). */
  registerDomain?: string;
  registerLarkDomain?: string;
  httpInstance?: LarkSdk.HttpInstance;
  httpTimeoutMs?: number;
  registerBeginTimeoutMs?: number;
  pingTimeoutSec?: number;
  handshakeTimeoutMs?: number;
  connectTimeoutMs?: number;
  closeTimeoutMs?: number;
  memberCacheTtlMs?: number;
  memberRefreshCooldownMs?: number;
  memberNegativeCacheTtlMs?: number;
  memberFetchTimeoutMs?: number;
  memberMaxPages?: number;
  memberCacheMaxChats?: number;
  now?: () => number;
}

export interface CachedClient {
  appSecret: string;
  sdk: LarkSdkModule;
  cache: LarkSdk.DefaultCache;
  client: LarkSdk.Client;
  /** Shares `cache` and `httpInstance` with `client`, with `disableTokenCache: true` so `send()` owns token fetches. */
  sendClient: LarkSdk.Client;
}

export interface LarkCore {
  readonly deps: FeishuPlatformDeps;
  readonly options: LarkPlatformOptions;
  readonly now: () => number;
  readonly httpTimeoutMs: number;
  loadSdk(): Promise<LarkSdkModule>;
  requireCredentials(appId: string): FeishuCredentials;
  /** The client built for this app, whatever secret it was built with. */
  peekClient(appId: string): CachedClient | undefined;
  dropClient(appId: string): void;
  /** Runs whenever the client of an app is dropped (its secret changed), to clear caches kept elsewhere. */
  onClientDropped(listener: (appId: string) => void): void;
  makeClient(
    sdk: LarkSdkModule,
    creds: FeishuCredentials,
    cache: LarkSdk.DefaultCache,
    httpInstance: LarkSdk.HttpInstance,
    disableTokenCache: boolean,
  ): LarkSdk.Client;
  /** For reads: errors are plain. */
  getCachedClient(appId: string): Promise<CachedClient>;
  /** For sends: errors are {@link FeishuSendRejected}. */
  resolveSendClient(appId: string): Promise<CachedClient>;
}

export function createLarkCore(deps: FeishuPlatformDeps, options: LarkPlatformOptions): LarkCore {
  const now = options.now ?? (() => Date.now());
  const httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const loader = options.loadSdk ?? (() => import('@larksuiteoapi/node-sdk'));

  let sdkPromise: Promise<LarkSdkModule> | undefined;
  const loadSdk = async (): Promise<LarkSdkModule> => {
    if (!sdkPromise) {
      sdkPromise = loader().catch((err) => {
        sdkPromise = undefined;
        throw err;
      });
    }
    return sdkPromise;
  };

  const clients = new Map<string, CachedClient>();
  const dropListeners: Array<(appId: string) => void> = [];

  const requireCredentials = (appId: string): FeishuCredentials => {
    const creds = deps.credentials(appId);
    if (!creds?.appId || !creds.appSecret) {
      throw new Error('feishu credentials unavailable');
    }
    return creds;
  };

  const dropClient = (appId: string): void => {
    const existing = clients.get(appId);
    if (existing) {
      existing.cache.values.clear();
      clients.delete(appId);
    }
    for (const listener of dropListeners) listener(appId);
  };

  const makeClient = (
    sdk: LarkSdkModule,
    creds: FeishuCredentials,
    cache: LarkSdk.DefaultCache,
    httpInstance: LarkSdk.HttpInstance,
    disableTokenCache: boolean,
  ): LarkSdk.Client =>
    new sdk.Client({
      appId: creds.appId,
      appSecret: creds.appSecret,
      domain: options.apiDomain ?? sdk.Domain.Feishu,
      httpInstance,
      cache,
      disableTokenCache,
      logger: SILENT_LOGGER,
      // Use error (1), not fatal (0): SDK constructors evaluate `params.loggerLevel || LoggerLevel.info`.
      loggerLevel: sdk.LoggerLevel.error,
    });

  const buildCachedClient = (sdk: LarkSdkModule, creds: FeishuCredentials): CachedClient => {
    const cache = new sdk.DefaultCache();
    const httpInstance = withDefaultTimeout(
      (options.httpInstance ?? sdk.defaultHttpInstance) as unknown as LarkSdk.HttpInstance,
      httpTimeoutMs,
    );
    return {
      appSecret: creds.appSecret,
      sdk,
      cache,
      client: makeClient(sdk, creds, cache, httpInstance, false),
      sendClient: makeClient(sdk, creds, cache, httpInstance, true),
    };
  };

  const getCachedClient = async (appId: string): Promise<CachedClient> => {
    const creds = requireCredentials(appId);
    const existing = clients.get(creds.appId);
    if (existing && existing.appSecret === creds.appSecret) return existing;
    if (existing) dropClient(creds.appId);
    const sdk = await loadSdk();
    const afterLoad = clients.get(creds.appId);
    if (afterLoad && afterLoad.appSecret === creds.appSecret) return afterLoad;
    const entry = buildCachedClient(sdk, creds);
    clients.set(creds.appId, entry);
    return entry;
  };

  const resolveSendClient = async (appId: string): Promise<CachedClient> => {
    let creds: FeishuCredentials;
    try {
      creds = requireCredentials(appId);
    } catch {
      throw new FeishuSendRejected('permanent', 'feishu credentials unavailable');
    }
    const existing = clients.get(creds.appId);
    if (existing && existing.appSecret === creds.appSecret) return existing;
    if (existing) dropClient(creds.appId);
    let sdk: LarkSdkModule;
    try {
      sdk = await loadSdk();
    } catch {
      throw new FeishuSendRejected('retry', 'feishu sdk unavailable');
    }
    const afterLoad = clients.get(creds.appId);
    if (afterLoad && afterLoad.appSecret === creds.appSecret) return afterLoad;
    const entry = buildCachedClient(sdk, creds);
    clients.set(creds.appId, entry);
    return entry;
  };

  return {
    deps,
    options,
    now,
    httpTimeoutMs,
    loadSdk,
    requireCredentials,
    peekClient: (appId) => clients.get(appId),
    dropClient,
    onClientDropped: (listener) => {
      dropListeners.push(listener);
    },
    makeClient,
    getCachedClient,
    resolveSendClient,
  };
}
