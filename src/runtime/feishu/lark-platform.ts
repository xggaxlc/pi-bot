/**
 * Feishu platform implementation over the official `@larksuiteoapi/node-sdk` (1.78.0).
 *
 * The SDK is loaded with `await import()` only when a Feishu operation actually runs, so importing this module keeps
 * the SDK out of memory. Uses `WSClient` + `EventDispatcher` (not `LarkChannel`, which acknowledges in memory before
 * work finishes), injects a silent logger, and never includes secrets, tokens, ids, message bodies or auth URLs in
 * thrown error messages or logs.
 */
import type * as LarkSdk from '@larksuiteoapi/node-sdk';
import type { FeishuGroupLost } from './binding.js';
import { fromNormalized } from './inbound.js';
import {
  APP_ID_PATTERN,
  SILENT_LOGGER,
  TOKEN_INVALID_FEISHU_CODES,
  classifySendError,
  classifySendResponseCode,
  classifyTokenError,
  extractConnectionErrorCode,
  isRecord,
  mapRegisterError,
  numericCode,
  rejectionMessage,
  sameProblem,
  withDefaultTimeout,
  withWsEndpointNormalization,
} from './lark-errors.js';
import {
  FeishuRegisterError,
  type FeishuConnection,
  type FeishuConnectionEvents,
  type FeishuConnectionProblem,
  type FeishuCredentials,
  type FeishuPlatform,
  type FeishuPlatformDeps,
  type FeishuRegistration,
} from './platform.js';
import { FeishuSendRejected, type FeishuChatInfo, type FeishuOutgoing } from './transport.js';

type LarkSdkModule = typeof LarkSdk;

const REGISTER_TENANT_SCOPES = [
  'im:message.group_at_msg:readonly',
  'im:message:send_as_bot',
  'im:chat:readonly',
  'im:chat.members:read',
] as const;

const REGISTER_TENANT_EVENTS = [
  'im.message.receive_v1',
  'im.chat.member.bot.deleted_v1',
  'im.chat.disbanded_v1',
] as const;

const DEFAULT_REGISTER_EXPIRE_SEC = 600;
const DEFAULT_REGISTER_BEGIN_TIMEOUT_MS = 15_000;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_PING_TIMEOUT_SEC = 15;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
const DEFAULT_MEMBER_PAGE_SIZE = 100;
const DEFAULT_MEMBER_MAX_PAGES = 10;
const DEFAULT_MEMBER_CACHE_TTL_MS = 2 * 60_000;
const DEFAULT_MEMBER_REFRESH_COOLDOWN_MS = 15_000;
const DEFAULT_MEMBER_NEGATIVE_CACHE_TTL_MS = 30_000;
const DEFAULT_MEMBER_FETCH_TIMEOUT_MS = 5_000;
const DEFAULT_MEMBER_CACHE_MAX_CHATS = 64;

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

interface CachedClient {
  appSecret: string;
  sdk: LarkSdkModule;
  cache: LarkSdk.DefaultCache;
  client: LarkSdk.Client;
  /** Shares `cache` and `httpInstance` with `client`, with `disableTokenCache: true` so `send()` owns token fetches. */
  sendClient: LarkSdk.Client;
}

interface MemberCacheEntry {
  expiresAt: number;
  names?: Map<string, string>;
  lastFetchedAt: number;
  failedUntil?: number;
}

async function waitForInFlight(pending: Iterable<Promise<void>>, timeoutMs: number): Promise<void> {
  const snapshot = Array.from(pending);
  if (snapshot.length === 0 || timeoutMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(snapshot).then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Creates a `FeishuPlatform` backed by `@larksuiteoapi/node-sdk`.
 * Use {@link createLarkPlatform} at call sites; this variant exposes test seams without changing `FeishuPlatformDeps`.
 */
export function createLarkPlatformWith(deps: FeishuPlatformDeps, options: LarkPlatformOptions = {}): FeishuPlatform {
  const now = options.now ?? (() => Date.now());
  const httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const registerBeginTimeoutMs = options.registerBeginTimeoutMs ?? DEFAULT_REGISTER_BEGIN_TIMEOUT_MS;
  const pingTimeoutSec = options.pingTimeoutSec ?? DEFAULT_PING_TIMEOUT_SEC;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  const memberCacheTtlMs = options.memberCacheTtlMs ?? DEFAULT_MEMBER_CACHE_TTL_MS;
  const memberRefreshCooldownMs = options.memberRefreshCooldownMs ?? DEFAULT_MEMBER_REFRESH_COOLDOWN_MS;
  const memberNegativeCacheTtlMs = options.memberNegativeCacheTtlMs ?? DEFAULT_MEMBER_NEGATIVE_CACHE_TTL_MS;
  const memberFetchTimeoutMs = options.memberFetchTimeoutMs ?? DEFAULT_MEMBER_FETCH_TIMEOUT_MS;
  const memberMaxPages = options.memberMaxPages ?? DEFAULT_MEMBER_MAX_PAGES;
  const memberCacheMaxChats = options.memberCacheMaxChats ?? DEFAULT_MEMBER_CACHE_MAX_CHATS;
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
  const memberCache = new Map<string, MemberCacheEntry>();
  const memberInFlight = new Map<string, Promise<Map<string, string> | undefined>>();

  const requireCredentials = (appId: string): FeishuCredentials => {
    const creds = deps.credentials(appId);
    if (!creds?.appId || !creds.appSecret) {
      throw new Error('feishu credentials unavailable');
    }
    return creds;
  };

  const clearMemberCacheForApp = (appId: string): void => {
    const prefix = `${appId}\0`;
    for (const key of memberCache.keys()) {
      if (key.startsWith(prefix)) memberCache.delete(key);
    }
  };

  const dropClient = (appId: string): void => {
    const existing = clients.get(appId);
    if (existing) {
      existing.cache.values.clear();
      clients.delete(appId);
    }
    clearMemberCacheForApp(appId);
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

  const writeMemberCache = (key: string, entry: MemberCacheEntry): void => {
    memberCache.delete(key);
    memberCache.set(key, entry);
    while (memberCache.size > memberCacheMaxChats) {
      const oldest = memberCache.keys().next().value;
      if (oldest === undefined) break;
      memberCache.delete(oldest);
    }
  };

  const fetchChatMembers = async (appId: string, chatId: string): Promise<Map<string, string> | undefined> => {
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const runFetch = async (): Promise<Map<string, string> | undefined> => {
      try {
        const { client } = await getCachedClient(appId);
        if (timedOut) return undefined;
        const names = new Map<string, string>();
        const seenTokens = new Set<string>();
        let pageToken: string | undefined;
        for (let page = 0; page < memberMaxPages; page += 1) {
          if (timedOut) return undefined;
          const res = await client.im.chatMembers.get({
            path: { chat_id: chatId },
            params: {
              member_id_type: 'open_id',
              page_size: DEFAULT_MEMBER_PAGE_SIZE,
              ...(pageToken ? { page_token: pageToken } : {}),
            },
          });
          if (timedOut) return undefined;
          if (!res || res.code !== 0) return undefined;
          for (const item of res.data?.items ?? []) {
            if (typeof item.member_id === 'string' && item.member_id && typeof item.name === 'string') {
              names.set(item.member_id, item.name);
            }
          }
          const next = typeof res.data?.page_token === 'string' ? res.data.page_token : '';
          if (!res.data?.has_more || !next || seenTokens.has(next)) break;
          seenTokens.add(next);
          pageToken = next;
        }
        return names;
      } catch {
        return undefined;
      }
    };
    try {
      return await Promise.race([
        runFetch(),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve(undefined);
          }, memberFetchTimeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  return {
    register(regOptions): Promise<FeishuRegistration> {
      if (regOptions.signal.aborted) {
        return Promise.reject(new FeishuRegisterError('aborted'));
      }
      return new Promise<FeishuRegistration>((resolve, reject) => {
        const innerAc = new AbortController();
        let done = false;
        let beginSettled = false;
        let beginTimer: ReturnType<typeof setTimeout> | undefined;

        const clearBeginTimer = (): void => {
          if (beginTimer !== undefined) {
            clearTimeout(beginTimer);
            beginTimer = undefined;
          }
        };

        const cleanup = (): void => {
          clearBeginTimer();
          regOptions.signal.removeEventListener('abort', onAbort);
        };

        const finishResolve = (value: FeishuRegistration): void => {
          if (done) return;
          done = true;
          beginSettled = true;
          cleanup();
          resolve(value);
        };

        const finishReject = (err: FeishuRegisterError): void => {
          if (done) return;
          done = true;
          beginSettled = true;
          cleanup();
          reject(err);
        };

        const onAbort = (): void => {
          innerAc.abort();
          finishReject(new FeishuRegisterError('aborted'));
        };

        regOptions.signal.addEventListener('abort', onAbort, { once: true });
        beginTimer = setTimeout(() => {
          if (beginSettled || done) return;
          innerAc.abort();
          finishReject(new FeishuRegisterError('failed'));
        }, registerBeginTimeoutMs);

        void (async () => {
          const sdk = await loadSdk();
          if (done || regOptions.signal.aborted || innerAc.signal.aborted) {
            throw new FeishuRegisterError(regOptions.signal.aborted ? 'aborted' : 'failed');
          }
          const res = await sdk.registerApp({
            createOnly: true,
            addons: {
              preset: false,
              scopes: { tenant: [...REGISTER_TENANT_SCOPES] },
              events: { items: { tenant: [...REGISTER_TENANT_EVENTS] } },
            },
            signal: innerAc.signal,
            ...(options.registerDomain ? { domain: options.registerDomain } : {}),
            ...(options.registerLarkDomain ? { larkDomain: options.registerLarkDomain } : {}),
            onQRCodeReady: (info) => {
              if (beginSettled || done || regOptions.signal.aborted || innerAc.signal.aborted) return;
              beginSettled = true;
              clearBeginTimer();
              const expireSec =
                typeof info.expireIn === 'number' && Number.isFinite(info.expireIn) && info.expireIn > 0
                  ? info.expireIn
                  : DEFAULT_REGISTER_EXPIRE_SEC;
              regOptions.onUrl({ url: info.url, expiresAt: now() + expireSec * 1000 });
            },
          });
          if (!res?.client_id || !res?.client_secret) {
            throw new FeishuRegisterError('failed');
          }
          const ownerOpenId =
            typeof res.user_info?.open_id === 'string' && res.user_info.open_id ? res.user_info.open_id : undefined;
          return {
            appId: res.client_id,
            appSecret: res.client_secret,
            ...(ownerOpenId ? { ownerOpenId } : {}),
          };
        })().then(finishResolve, (err) => {
          finishReject(mapRegisterError(err, regOptions.signal.aborted));
        });
      });
    },

    async botInfo(credentials: FeishuCredentials): Promise<{ openId: string; name: string }> {
      if (!credentials?.appId || !credentials.appSecret) {
        throw new Error('feishu credentials unavailable');
      }
      let res: unknown;
      try {
        const sdk = await loadSdk();
        const httpInstance = withDefaultTimeout(
          (options.httpInstance ?? sdk.defaultHttpInstance) as unknown as LarkSdk.HttpInstance,
          httpTimeoutMs,
        );
        const client = makeClient(sdk, credentials, new sdk.DefaultCache(), httpInstance, false);
        res = await client.request({ method: 'GET', url: '/open-apis/bot/v3/info' });
      } catch {
        throw new Error('feishu bot info request failed');
      }
      if (!isRecord(res)) throw new Error('feishu bot info invalid response');
      if (res.code !== undefined && res.code !== 0) throw new Error('feishu bot info rejected');
      const bot = isRecord(res.bot) ? res.bot : undefined;
      const openId = typeof bot?.open_id === 'string' ? bot.open_id : '';
      if (!openId) throw new Error('feishu bot info invalid response');
      const name = typeof bot?.app_name === 'string' ? bot.app_name : '';
      return { openId, name };
    },

    async connect(
      credentials: FeishuCredentials,
      botOpenId: string,
      events: FeishuConnectionEvents,
    ): Promise<FeishuConnection> {
      if (!credentials?.appId || !credentials.appSecret) {
        throw new Error('feishu credentials unavailable');
      }
      if (!APP_ID_PATTERN.test(credentials.appId)) {
        throw new Error('feishu app id invalid');
      }
      const sdk = await loadSdk();
      let closed = false;
      let everConnected = false;
      let errored = false;
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      let closePromise: Promise<void> | undefined;
      let lastState: 'connecting' | 'connected' | 'disconnected' | undefined;
      let lastProblem: FeishuConnectionProblem | undefined;
      const inFlight = new Set<Promise<void>>();

      const clearConnectTimer = (): void => {
        if (connectTimer !== undefined) {
          clearTimeout(connectTimer);
          connectTimer = undefined;
        }
      };

      const emitState = (
        state: 'connecting' | 'connected' | 'disconnected',
        problem?: FeishuConnectionProblem,
        force = false,
      ): void => {
        if (closed && !force) return;
        if (lastState === state && sameProblem(lastProblem, problem)) return;
        lastState = state;
        lastProblem = problem ? { ...problem } : undefined;
        try {
          if (problem) {
            events.onState(state, { ...problem });
          } else {
            events.onState(state);
          }
        } catch {
          // Listener errors must never destabilize the WS state machine or leak details.
        }
      };

      const track = (work: () => Promise<void>): Promise<void> => {
        if (closed) return Promise.reject(new Error('feishu connection closed'));
        const p = work().finally(() => {
          inFlight.delete(p);
        });
        inFlight.add(p);
        return p;
      };

      const dispatcher = new sdk.EventDispatcher({
        logger: SILENT_LOGGER,
        loggerLevel: sdk.LoggerLevel.error,
      });

      const handleGroupLost = async (raw: unknown, reason: FeishuGroupLost): Promise<void> => {
        await track(async () => {
          const chatId = isRecord(raw) && typeof raw.chat_id === 'string' ? raw.chat_id : '';
          if (!chatId) return;
          try {
            await events.onGroupLost(chatId, reason);
          } catch {
            throw new Error('feishu group lost handler failed');
          }
        });
      };

      dispatcher.register({
        'im.message.receive_v1': async (raw) => {
          await track(async () => {
            if (!isRecord(raw) || !isRecord(raw.message)) return;
            const messageId = typeof raw.message.message_id === 'string' ? raw.message.message_id : '';
            const chatId = typeof raw.message.chat_id === 'string' ? raw.message.chat_id : '';
            if (!messageId || !chatId) return;
            const sender: Record<string, unknown> = isRecord(raw.sender) ? raw.sender : {};
            const senderId = isRecord(sender.sender_id) ? sender.sender_id : {};
            const safeEvent: LarkSdk.RawMessageEvent = {
              sender: {
                sender_id: senderId as LarkSdk.RawMessageEvent['sender']['sender_id'],
                ...(typeof sender.sender_type === 'string' ? { sender_type: sender.sender_type } : {}),
              },
              message: {
                ...(raw.message as unknown as LarkSdk.RawMessageEvent['message']),
                message_id: messageId,
                chat_id: chatId,
                chat_type: raw.message.chat_type as 'p2p' | 'group',
                message_type: typeof raw.message.message_type === 'string' ? raw.message.message_type : '',
                content: typeof raw.message.content === 'string' ? raw.message.content : '',
              },
            };
            const normalized = await sdk.normalize(safeEvent, {
              botIdentity: { openId: botOpenId, name: '' },
              stripBotMentions: true,
            });
            if (closed) throw new Error('feishu connection closed');
            const inbound = fromNormalized(safeEvent, normalized);
            try {
              await events.onMessage(inbound);
            } catch {
              throw new Error('feishu message handler failed');
            }
          });
        },
        'im.chat.member.bot.deleted_v1': (raw) => handleGroupLost(raw, 'bot_removed'),
        'im.chat.disbanded_v1': (raw) => handleGroupLost(raw, 'chat_disbanded'),
      });

      const httpInstance = withWsEndpointNormalization(
        withDefaultTimeout((options.httpInstance ?? sdk.defaultHttpInstance) as unknown as LarkSdk.HttpInstance, httpTimeoutMs),
      );
      const wsClient = new sdk.WSClient({
        appId: credentials.appId,
        appSecret: credentials.appSecret,
        domain: options.apiDomain ?? sdk.Domain.Feishu,
        httpInstance,
        logger: SILENT_LOGGER,
        loggerLevel: sdk.LoggerLevel.error,
        autoReconnect: true,
        handshakeTimeoutMs,
        wsConfig: { pingTimeout: pingTimeoutSec },
        onReady: () => {
          everConnected = true;
          clearConnectTimer();
          emitState('connected');
        },
        onReconnecting: () => emitState('disconnected'),
        onReconnected: () => {
          everConnected = true;
          clearConnectTimer();
          emitState('connected');
        },
        onError: (err) => {
          errored = true;
          clearConnectTimer();
          const code = extractConnectionErrorCode(err);
          emitState('disconnected', { terminal: true, ...(code !== undefined ? { code } : {}) });
        },
      });

      emitState('connecting');
      connectTimer = setTimeout(() => {
        connectTimer = undefined;
        if (closed || everConnected || errored) return;
        emitState('disconnected', { terminal: false });
      }, connectTimeoutMs);

      try {
        await wsClient.start({ eventDispatcher: dispatcher });
      } catch {
        clearConnectTimer();
        emitState('disconnected');
        throw new Error('feishu connection failed to start');
      }

      return {
        close(): Promise<void> {
          if (closePromise) return closePromise;
          closed = true;
          clearConnectTimer();
          closePromise = (async () => {
            dispatcher.unregister(
              'im.message.receive_v1',
              'im.chat.member.bot.deleted_v1',
              'im.chat.disbanded_v1',
            );
            try {
              wsClient.close({ force: true });
            } catch {
              // Best-effort teardown; close must stay idempotent.
            }
            if (lastState !== 'disconnected') {
              emitState('disconnected', undefined, true);
            }
            await waitForInFlight(inFlight, closeTimeoutMs);
          })();
          return closePromise;
        },
      };
    },

    async chatInfo(appId: string, chatId: string): Promise<FeishuChatInfo> {
      const { client } = await getCachedClient(appId);
      let res: unknown;
      try {
        res = await client.im.chat.get({ path: { chat_id: chatId } });
      } catch {
        throw new Error('feishu chat info request failed');
      }
      if (!isRecord(res)) throw new Error('feishu chat info invalid response');
      if (res.code !== 0) throw new Error('feishu chat info rejected');
      const data = isRecord(res.data) ? res.data : undefined;
      if (!data) throw new Error('feishu chat info invalid response');
      const info: FeishuChatInfo = {};
      if (typeof data.name === 'string') info.name = data.name;
      if (typeof data.external === 'boolean') info.external = data.external;
      if (typeof data.chat_status === 'string' && data.chat_status.length > 0) info.chatStatus = data.chat_status;
      return info;
    },

    async memberName(appId: string, chatId: string, openId: string): Promise<string> {
      if (!openId) return '';
      let creds: FeishuCredentials;
      try {
        creds = requireCredentials(appId);
      } catch {
        return '';
      }
      const existingClient = clients.get(creds.appId);
      if (existingClient && existingClient.appSecret !== creds.appSecret) {
        dropClient(creds.appId);
      }
      const key = `${creds.appId}\0${chatId}`;
      const currentTime = now();
      const cached = memberCache.get(key);
      if (cached?.names && cached.expiresAt > currentTime && cached.names.has(openId)) {
        return cached.names.get(openId) ?? '';
      }
      if (cached?.failedUntil !== undefined && cached.failedUntil > currentTime) {
        return '';
      }
      if (cached?.names && cached.expiresAt > currentTime && currentTime - cached.lastFetchedAt < memberRefreshCooldownMs) {
        return '';
      }
      if (cached && cached.expiresAt <= currentTime && (cached.failedUntil === undefined || cached.failedUntil <= currentTime)) {
        memberCache.delete(key);
      }
      const flightKey = `${creds.appId}\0${creds.appSecret}\0${chatId}`;
      let pending = memberInFlight.get(flightKey);
      if (!pending) {
        pending = fetchChatMembers(creds.appId, chatId)
          .then((names) => {
            if (deps.credentials(creds.appId)?.appSecret === creds.appSecret) {
              const doneAt = now();
              if (names) {
                writeMemberCache(key, { expiresAt: doneAt + memberCacheTtlMs, names, lastFetchedAt: doneAt });
              } else {
                const prev = memberCache.get(key);
                const keepNames = prev?.names && prev.expiresAt > doneAt ? prev.names : undefined;
                writeMemberCache(key, {
                  expiresAt: keepNames && prev ? prev.expiresAt : doneAt + memberNegativeCacheTtlMs,
                  ...(keepNames ? { names: keepNames } : {}),
                  lastFetchedAt: doneAt,
                  failedUntil: doneAt + memberNegativeCacheTtlMs,
                });
              }
            }
            return names;
          })
          .finally(() => {
            memberInFlight.delete(flightKey);
          });
        memberInFlight.set(flightKey, pending);
      }
      const names = await pending;
      return names?.get(openId) ?? '';
    },

    async send(message: FeishuOutgoing): Promise<void> {
      const content = JSON.stringify({
        zh_cn: {
          content: [[{ tag: 'md', text: message.markdown }]],
        },
      });
      const sendOnce = async (attempt: number): Promise<void> => {
        const cached = await resolveSendClient(message.appId);
        let token: string;
        try {
          const fetched: unknown = await cached.sendClient.tokenManager.getTenantAccessToken();
          if (typeof fetched !== 'string' || !fetched) {
            throw new FeishuSendRejected('retry', 'feishu token fetch failed (retry)');
          }
          token = fetched;
        } catch (err) {
          if (err instanceof FeishuSendRejected) throw err;
          throw classifyTokenError(err);
        }
        const reqOpts = cached.sdk.withTenantToken(token);
        let res: unknown;
        try {
          res = message.replyTo
            ? await cached.sendClient.im.message.reply(
                {
                  path: { message_id: message.replyTo },
                  data: {
                    msg_type: 'post',
                    content,
                    reply_in_thread: false,
                    uuid: message.uuid,
                  },
                },
                reqOpts,
              )
            : await cached.sendClient.im.message.create(
                {
                  params: { receive_id_type: 'chat_id' },
                  data: {
                    receive_id: message.chatId,
                    msg_type: 'post',
                    content,
                    uuid: message.uuid,
                  },
                },
                reqOpts,
              );
        } catch (err) {
          const { error, code, status } = classifySendError(err);
          if (code !== undefined && TOKEN_INVALID_FEISHU_CODES.has(code)) {
            if (attempt === 0) {
              cached.cache.values.clear();
              return sendOnce(1);
            }
            throw new FeishuSendRejected('retry', rejectionMessage('retry', status, code));
          }
          throw error;
        }
        if (!isRecord(res)) throw new Error('feishu send outcome unknown');
        const code = numericCode(res.code);
        if (code === undefined) throw new Error('feishu send outcome unknown');
        if (code === 0) return;
        if (TOKEN_INVALID_FEISHU_CODES.has(code)) {
          if (attempt === 0) {
            cached.cache.values.clear();
            return sendOnce(1);
          }
          throw new FeishuSendRejected('retry', rejectionMessage('retry', undefined, code));
        }
        throw classifySendResponseCode(code);
      };
      await sendOnce(0);
    },
  };
}

export function createLarkPlatform(deps: FeishuPlatformDeps): FeishuPlatform {
  return createLarkPlatformWith(deps);
}
