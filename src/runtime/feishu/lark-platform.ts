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
  FeishuRegisterError,
  type FeishuConnection,
  type FeishuConnectionEvents,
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
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_PING_TIMEOUT_SEC = 15;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_MEMBER_PAGE_SIZE = 100;
const DEFAULT_MEMBER_MAX_PAGES = 10;
const DEFAULT_MEMBER_CACHE_TTL_MS = 2 * 60_000;
const DEFAULT_MEMBER_CACHE_MAX_CHATS = 64;

const WITHDRAWN_CODE = 230011;
/**
 * Feishu error codes that explicitly indicate throttling or transient server failure:
 * - 1: system busy (SDK ErrorCode.system_busy)
 * - 2200: server internal error
 * - 11232: IM create-message trigger rate limit
 * - 230020: message API frequency limit (HTTP 400)
 * - 99991400: open platform request frequency limit
 * - 1000040343: internal error (SDK ErrorCode.internal_error)
 */
const RETRYABLE_FEISHU_CODES = new Set([1, 2200, 11232, 230020, 99991400, 1000040343]);

/** Drops every log line: the SDK logs WS ticket URLs, full event payloads, tokens and axios errors. */
const SILENT_LOGGER: LarkSdk.Logger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
};

export interface LarkPlatformOptions {
  loadSdk?: () => Promise<LarkSdkModule>;
  /** Overrides OpenAPI / WS endpoint domain (for local tests). */
  apiDomain?: string;
  /** Overrides QR registration domain host (for local tests). */
  registerDomain?: string;
  registerLarkDomain?: string;
  httpInstance?: LarkSdk.HttpInstance;
  httpTimeoutMs?: number;
  pingTimeoutSec?: number;
  handshakeTimeoutMs?: number;
  memberCacheTtlMs?: number;
  memberMaxPages?: number;
  memberCacheMaxChats?: number;
  now?: () => number;
}

interface CachedClient {
  appSecret: string;
  client: LarkSdk.Client;
}

interface MemberCacheEntry {
  expiresAt: number;
  names: Map<string, string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const numericCode = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** Wraps an `HttpInstance` without mutating it, adding a default request timeout so hung sockets cannot wedge sends. */
function withDefaultTimeout(base: LarkSdk.HttpInstance, timeoutMs: number): LarkSdk.HttpInstance {
  const apply = <D>(opts?: LarkSdk.HttpRequestOptions<D>): LarkSdk.HttpRequestOptions<D> => ({
    ...opts,
    timeout: opts?.timeout ?? timeoutMs,
  });
  return {
    request: (opts) => base.request(apply(opts)),
    get: (url, opts) => base.get(url, apply(opts)),
    delete: (url, opts) => base.delete(url, apply(opts)),
    head: (url, opts) => base.head(url, apply(opts)),
    options: (url, opts) => base.options(url, apply(opts)),
    post: (url, data, opts) => base.post(url, data, apply(opts)),
    put: (url, data, opts) => base.put(url, data, apply(opts)),
    patch: (url, data, opts) => base.patch(url, data, apply(opts)),
  };
}

function mapRegisterError(err: unknown, aborted: boolean): FeishuRegisterError {
  if (err instanceof FeishuRegisterError) return err;
  if (aborted) return new FeishuRegisterError('aborted');
  const code = isRecord(err) && typeof err.code === 'string' ? err.code : '';
  if (code === 'abort') return new FeishuRegisterError('aborted');
  if (code === 'expired_token') return new FeishuRegisterError('expired');
  if (code === 'access_denied') return new FeishuRegisterError('denied');
  return new FeishuRegisterError('failed');
}

function rejectionMessage(kind: FeishuSendRejected['kind'], status?: number, code?: number): string {
  if (code !== undefined) return `feishu send rejected (${kind}, code ${code})`;
  if (status !== undefined) return `feishu send rejected (${kind}, http ${status})`;
  return `feishu send rejected (${kind})`;
}

/**
 * Classifies a non-zero Feishu business code or HTTP error response into `FeishuSendRejected`.
 * Returns `undefined` when no explicit Feishu response was received (network drop, timeout, malformed reply),
 * so the caller throws an ordinary error instead of misreporting an unknown outcome as rejected.
 */
function classifySendRejection(status?: number, code?: number): FeishuSendRejected | undefined {
  if (code === WITHDRAWN_CODE) {
    return new FeishuSendRejected('withdrawn', rejectionMessage('withdrawn', status, code));
  }
  if (status === 429 || (status !== undefined && status >= 500 && status <= 599)) {
    return new FeishuSendRejected('retry', rejectionMessage('retry', status, code));
  }
  if (code !== undefined && RETRYABLE_FEISHU_CODES.has(code)) {
    return new FeishuSendRejected('retry', rejectionMessage('retry', status, code));
  }
  if (code !== undefined || (status !== undefined && status >= 400 && status <= 499)) {
    return new FeishuSendRejected('permanent', rejectionMessage('permanent', status, code));
  }
  return undefined;
}

function classifySendError(err: unknown): Error {
  if (err instanceof FeishuSendRejected) return err;
  if (isRecord(err) && isRecord(err.response)) {
    const status = numericCode(err.response.status);
    const rawCode = isRecord(err.response.data) ? numericCode(err.response.data.code) : undefined;
    const code = rawCode !== undefined && rawCode !== 0 ? rawCode : undefined;
    const rejected = classifySendRejection(status, code);
    if (rejected) return rejected;
  }
  return new Error('feishu send outcome unknown');
}

/**
 * Creates a `FeishuPlatform` backed by `@larksuiteoapi/node-sdk`.
 * Use {@link createLarkPlatform} at call sites; this variant exposes test seams without changing `FeishuPlatformDeps`.
 */
export function createLarkPlatformWith(deps: FeishuPlatformDeps, options: LarkPlatformOptions = {}): FeishuPlatform {
  const now = options.now ?? (() => Date.now());
  const httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const pingTimeoutSec = options.pingTimeoutSec ?? DEFAULT_PING_TIMEOUT_SEC;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const memberCacheTtlMs = options.memberCacheTtlMs ?? DEFAULT_MEMBER_CACHE_TTL_MS;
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

  const makeClient = (sdk: LarkSdkModule, creds: FeishuCredentials): LarkSdk.Client => {
    const httpInstance = withDefaultTimeout((options.httpInstance ?? sdk.defaultHttpInstance) as unknown as LarkSdk.HttpInstance, httpTimeoutMs);
    return new sdk.Client({
      appId: creds.appId,
      appSecret: creds.appSecret,
      domain: options.apiDomain ?? sdk.Domain.Feishu,
      httpInstance,
      logger: SILENT_LOGGER,
      // Use error (1), not fatal (0): SDK constructors evaluate `params.loggerLevel || LoggerLevel.info`.
      loggerLevel: sdk.LoggerLevel.error,
    });
  };

  const getClient = async (appId: string): Promise<LarkSdk.Client> => {
    const creds = requireCredentials(appId);
    const cached = clients.get(creds.appId);
    if (cached && cached.appSecret === creds.appSecret) return cached.client;
    if (cached) clearMemberCacheForApp(creds.appId);
    const sdk = await loadSdk();
    const client = makeClient(sdk, creds);
    clients.set(creds.appId, { appSecret: creds.appSecret, client });
    return client;
  };

  const setMemberCache = (key: string, names: Map<string, string>): void => {
    memberCache.delete(key);
    memberCache.set(key, { expiresAt: now() + memberCacheTtlMs, names });
    while (memberCache.size > memberCacheMaxChats) {
      const oldest = memberCache.keys().next().value;
      if (oldest === undefined) break;
      memberCache.delete(oldest);
    }
  };

  const fetchChatMembers = async (appId: string, chatId: string): Promise<Map<string, string> | undefined> => {
    try {
      const client = await getClient(appId);
      const names = new Map<string, string>();
      const seenTokens = new Set<string>();
      let pageToken: string | undefined;
      for (let page = 0; page < memberMaxPages; page += 1) {
        const res = await client.im.chatMembers.get({
          path: { chat_id: chatId },
          params: {
            member_id_type: 'open_id',
            page_size: DEFAULT_MEMBER_PAGE_SIZE,
            ...(pageToken ? { page_token: pageToken } : {}),
          },
        });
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

  return {
    async register(regOptions): Promise<FeishuRegistration> {
      if (regOptions.signal.aborted) throw new FeishuRegisterError('aborted');
      try {
        const sdk = await loadSdk();
        if (regOptions.signal.aborted) throw new FeishuRegisterError('aborted');
        const res = await sdk.registerApp({
          createOnly: true,
          addons: {
            preset: false,
            scopes: { tenant: [...REGISTER_TENANT_SCOPES] },
            events: { items: { tenant: [...REGISTER_TENANT_EVENTS] } },
          },
          signal: regOptions.signal,
          ...(options.registerDomain ? { domain: options.registerDomain } : {}),
          ...(options.registerLarkDomain ? { larkDomain: options.registerLarkDomain } : {}),
          onQRCodeReady: (info) => {
            if (regOptions.signal.aborted) return;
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
      } catch (err) {
        throw mapRegisterError(err, regOptions.signal.aborted);
      }
    },

    async botInfo(credentials: FeishuCredentials): Promise<{ openId: string; name: string }> {
      if (!credentials?.appId || !credentials.appSecret) {
        throw new Error('feishu credentials unavailable');
      }
      let res: unknown;
      try {
        const sdk = await loadSdk();
        const client = makeClient(sdk, credentials);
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
      const sdk = await loadSdk();
      let closed = false;
      let closePromise: Promise<void> | undefined;
      let lastState: 'connecting' | 'connected' | 'disconnected' | undefined;
      const inFlight = new Set<Promise<void>>();

      const emitState = (state: 'connecting' | 'connected' | 'disconnected', force = false): void => {
        if ((closed && !force) || lastState === state) return;
        lastState = state;
        try {
          events.onState(state);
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

      const httpInstance = withDefaultTimeout((options.httpInstance ?? sdk.defaultHttpInstance) as unknown as LarkSdk.HttpInstance, httpTimeoutMs);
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
        onReady: () => emitState('connected'),
        onReconnecting: () => emitState('disconnected'),
        onReconnected: () => emitState('connected'),
        onError: () => emitState('disconnected'),
      });

      emitState('connecting');
      try {
        await wsClient.start({ eventDispatcher: dispatcher });
      } catch {
        emitState('disconnected');
        throw new Error('feishu connection failed to start');
      }

      return {
        close(): Promise<void> {
          if (closePromise) return closePromise;
          closed = true;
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
            emitState('disconnected', true);
            await Promise.allSettled(inFlight);
          })();
          return closePromise;
        },
      };
    },

    async chatInfo(appId: string, chatId: string): Promise<FeishuChatInfo> {
      const client = await getClient(appId);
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
        clearMemberCacheForApp(creds.appId);
        clients.delete(creds.appId);
      }
      const key = `${creds.appId}\0${chatId}`;
      const cached = memberCache.get(key);
      if (cached && cached.expiresAt > now()) {
        return cached.names.get(openId) ?? '';
      }
      if (cached) memberCache.delete(key);
      const flightKey = `${creds.appId}\0${creds.appSecret}\0${chatId}`;
      let pending = memberInFlight.get(flightKey);
      if (!pending) {
        pending = fetchChatMembers(creds.appId, chatId)
          .then((names) => {
            if (names && deps.credentials(creds.appId)?.appSecret === creds.appSecret) {
              setMemberCache(key, names);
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
      const client = await getClient(message.appId);
      const content = JSON.stringify({
        zh_cn: {
          content: [[{ tag: 'md', text: message.markdown }]],
        },
      });
      let res: unknown;
      try {
        res = message.replyTo
          ? await client.im.message.reply({
              path: { message_id: message.replyTo },
              data: {
                msg_type: 'post',
                content,
                reply_in_thread: false,
                uuid: message.uuid,
              },
            })
          : await client.im.message.create({
              params: { receive_id_type: 'chat_id' },
              data: {
                receive_id: message.chatId,
                msg_type: 'post',
                content,
                uuid: message.uuid,
              },
            });
      } catch (err) {
        throw classifySendError(err);
      }
      if (!isRecord(res)) throw new Error('feishu send outcome unknown');
      const code = numericCode(res.code);
      if (code === undefined) throw new Error('feishu send outcome unknown');
      if (code === 0) return;
      throw classifySendRejection(undefined, code) ?? new FeishuSendRejected('permanent', rejectionMessage('permanent', undefined, code));
    },
  };
}

export function createLarkPlatform(deps: FeishuPlatformDeps): FeishuPlatform {
  return createLarkPlatformWith(deps);
}
