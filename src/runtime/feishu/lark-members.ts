/** Reading a chat and the names of its members, with a small per-chat cache. */
import type { LarkCore } from './lark-core.js';
import { isRecord } from './lark-errors.js';
import type { FeishuCredentials, FeishuPlatform } from './platform.js';
import type { FeishuChatInfo, FeishuMember } from './transport.js';

const DEFAULT_MEMBER_PAGE_SIZE = 100;
const DEFAULT_MEMBER_MAX_PAGES = 10;
const DEFAULT_MEMBER_CACHE_TTL_MS = 2 * 60_000;
const DEFAULT_MEMBER_REFRESH_COOLDOWN_MS = 15_000;
const DEFAULT_MEMBER_NEGATIVE_CACHE_TTL_MS = 30_000;
const DEFAULT_MEMBER_FETCH_TIMEOUT_MS = 5_000;
const DEFAULT_MEMBER_CACHE_MAX_CHATS = 64;

interface MemberCacheEntry {
  expiresAt: number;
  names?: Map<string, string>;
  lastFetchedAt: number;
  failedUntil?: number;
}

export function createLarkMembers(core: LarkCore): Pick<FeishuPlatform, 'chatInfo' | 'memberName' | 'members'> {
  const { deps, options, now, requireCredentials, dropClient, getCachedClient } = core;
  const memberCacheTtlMs = options.memberCacheTtlMs ?? DEFAULT_MEMBER_CACHE_TTL_MS;
  const memberRefreshCooldownMs = options.memberRefreshCooldownMs ?? DEFAULT_MEMBER_REFRESH_COOLDOWN_MS;
  const memberNegativeCacheTtlMs = options.memberNegativeCacheTtlMs ?? DEFAULT_MEMBER_NEGATIVE_CACHE_TTL_MS;
  const memberFetchTimeoutMs = options.memberFetchTimeoutMs ?? DEFAULT_MEMBER_FETCH_TIMEOUT_MS;
  const memberMaxPages = options.memberMaxPages ?? DEFAULT_MEMBER_MAX_PAGES;
  const memberCacheMaxChats = options.memberCacheMaxChats ?? DEFAULT_MEMBER_CACHE_MAX_CHATS;

  const memberCache = new Map<string, MemberCacheEntry>();
  const memberInFlight = new Map<string, Promise<Map<string, string> | undefined>>();

  const clearMemberCacheForApp = (appId: string): void => {
    const prefix = `${appId}\0`;
    for (const key of memberCache.keys()) {
      if (key.startsWith(prefix)) memberCache.delete(key);
    }
  };
  core.onClientDropped(clearMemberCacheForApp);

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

    async members(): Promise<{ members: FeishuMember[]; truncated: boolean }> {
      throw new Error('feishu member list is not implemented yet');
    },

    async memberName(appId: string, chatId: string, openId: string): Promise<string> {
      if (!openId) return '';
      let creds: FeishuCredentials;
      try {
        creds = requireCredentials(appId);
      } catch {
        return '';
      }
      const existingClient = core.peekClient(creds.appId);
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
  };
}
