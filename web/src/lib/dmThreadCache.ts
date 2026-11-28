/**
 * Bot ID -> 活跃 DM 会话 ID 缓存（内存 + localStorage）。
 *
 * 目的：冷启动与切 Bot 时跳过串行的 `GET /api/threads?botId=`，一步直达 `GET /api/threads/:cid`（省 1 轮 RTT）。
 * 若本地缓存过期（如换库 / 线程被删导致 404），`loadTranscript` 会自动回退到 `listThreads -> ensureThread` 并刷新缓存。
 */

const STORAGE_KEY = 'pi-bot-dm-cids';
const memoryCache = new Map<string, string>();
let hydratedFromStorage = false;

function readStorageMap(): Record<string, string> | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof key === 'string' && key && typeof value === 'string' && value) {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return null;
  }
}

function writeStorageMap(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const obj: Record<string, string> = {};
    for (const [key, value] of memoryCache.entries()) {
      obj[key] = value;
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // 隐私模式或存储配额满时静默降级为纯内存缓存
  }
}

function ensureHydrated(): void {
  if (hydratedFromStorage) return;
  hydratedFromStorage = true;
  const stored = readStorageMap();
  if (!stored) return;
  for (const [botId, cid] of Object.entries(stored)) {
    if (!memoryCache.has(botId)) {
      memoryCache.set(botId, cid);
    }
  }
}

export function getCachedDmConversationId(botId: string | null | undefined): string | null {
  if (!botId) return null;
  ensureHydrated();
  return memoryCache.get(botId) ?? null;
}

export function setCachedDmConversationId(botId: string, conversationId: string): void {
  if (!botId || !conversationId) return;
  ensureHydrated();
  if (memoryCache.get(botId) === conversationId) return;
  memoryCache.set(botId, conversationId);
  writeStorageMap();
}

export function evictDmConversationId(botId: string): void {
  if (!botId) return;
  ensureHydrated();
  if (!memoryCache.delete(botId)) return;
  writeStorageMap();
}

export function seedDmConversationIds(map: Record<string, string> | undefined | null): void {
  hydratedFromStorage = true;
  memoryCache.clear();
  if (map && typeof map === 'object') {
    for (const [botId, cid] of Object.entries(map)) {
      if (typeof botId === 'string' && botId && typeof cid === 'string' && cid) {
        memoryCache.set(botId, cid);
      }
    }
  }
  writeStorageMap();
}

export function clearDmConversationCache(): void {
  memoryCache.clear();
  hydratedFromStorage = false;
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}
