/**
 * 聊天窗口两级缓存（L1 内存 LRU + L2 IndexedDB）：
 *
 * - L1 内存 LRU（最近 8 个会话）：切 Bot 秒开，结合 `GET /api/threads/:cid?sinceSeq=` 只拉增量；
 * - L2 IndexedDB（最近 12 个会话，最多 100 条/会话，防抖 300ms 写盘）：手机外网冷启动/刷新先秒开本地窗口，
 *   同时按水位拉增量。无 `indexedDB` 或隐私模式异常时静默降级为纯内存 / 无缓存，绝不影响主流程。
 */
import type { ThreadEntry } from '../types';

export const TRANSCRIPT_CACHE_MEMORY_LIMIT = 8;
export const TRANSCRIPT_CACHE_IDB_LIMIT = 12;
export const TRANSCRIPT_CACHE_MAX_ENTRIES = 200;
export const TRANSCRIPT_CACHE_MEMORY_MAX_ENTRIES = 500;
const IDB_NAME = 'pi-bot-transcript-cache';
const IDB_VERSION = 1;
const IDB_STORE = 'windows';
const IDB_DEBOUNCE_MS = 300;
const TEMP_ID_PREFIX = 'temp-';

export interface CachedTranscriptWindow {
  botId: string;
  conversationId: string;
  entries: ThreadEntry[];
  truncated: boolean;
  entriesCursor: string | null;
  topicSeq: number | null;
  updatedAt: number;
}

/**
 * 缓存只保存已落库的真实条目，剔除乐观占位气泡（`temp-` / `MAX_SAFE_INTEGER`）。
 * 不从数组头部静默裁切，以免破坏与 `entriesCursor` / `truncated` 的边界对齐（否则翻更早消息会丢段）。
 */
export function sanitizeEntriesForCache(entries: readonly ThreadEntry[]): ThreadEntry[] {
  return entries.filter(
    (entry) =>
      typeof entry.id === 'string' &&
      !entry.id.startsWith(TEMP_ID_PREFIX) &&
      typeof entry.seq === 'number' &&
      Number.isFinite(entry.seq) &&
      entry.seq < Number.MAX_SAFE_INTEGER,
  );
}

const memoryLru = new Map<string, CachedTranscriptWindow>();
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function getMemoryCachedTranscript(
  botId: string | null | undefined,
  conversationId: string | null | undefined,
): CachedTranscriptWindow | null {
  if (!botId || !conversationId) return null;
  const hit = memoryLru.get(conversationId);
  if (!hit || hit.botId !== botId || hit.entries.length === 0) return null;
  // 刷新 LRU 位置
  memoryLru.delete(conversationId);
  memoryLru.set(conversationId, hit);
  return hit;
}

export function putMemoryCachedTranscript(window: CachedTranscriptWindow): void {
  if (!window.botId || !window.conversationId) return;
  const sanitized = sanitizeEntriesForCache(window.entries);
  if (sanitized.length === 0) {
    memoryLru.delete(window.conversationId);
    return;
  }
  if (sanitized.length > TRANSCRIPT_CACHE_MEMORY_MAX_ENTRIES) {
    // 超过上限时不裁切头部写回，保留先前与 entriesCursor/truncated 对齐的快照。
    return;
  }
  const normalized: CachedTranscriptWindow = {
    botId: window.botId,
    conversationId: window.conversationId,
    entries: sanitized,
    truncated: Boolean(window.truncated),
    entriesCursor: window.entriesCursor ?? null,
    topicSeq: typeof window.topicSeq === 'number' ? window.topicSeq : null,
    updatedAt: window.updatedAt || Date.now(),
  };
  memoryLru.delete(window.conversationId);
  memoryLru.set(window.conversationId, normalized);
  while (memoryLru.size > TRANSCRIPT_CACHE_MEMORY_LIMIT) {
    const oldestKey = memoryLru.keys().next().value;
    if (oldestKey === undefined) break;
    memoryLru.delete(oldestKey);
  }
}

export function clearTranscriptMemoryCache(): void {
  memoryLru.clear();
  for (const timer of persistTimers.values()) clearTimeout(timer);
  persistTimers.clear();
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          const store = db.createObjectStore(IDB_STORE, { keyPath: 'conversationId' });
          store.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });
  return dbPromise;
}

export async function readPersistedTranscript(
  botId: string,
  conversationId: string,
): Promise<CachedTranscriptWindow | null> {
  if (!botId || !conversationId) return null;
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise<CachedTranscriptWindow | null>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(conversationId);
      req.onsuccess = () => {
        const record = req.result as CachedTranscriptWindow | undefined;
        if (
          !record ||
          record.botId !== botId ||
          record.conversationId !== conversationId ||
          !Array.isArray(record.entries) ||
          record.entries.length === 0
        ) {
          resolve(null);
          return;
        }
        resolve({
          botId: record.botId,
          conversationId: record.conversationId,
          entries: sanitizeEntriesForCache(record.entries),
          truncated: Boolean(record.truncated),
          entriesCursor: record.entriesCursor ?? null,
          topicSeq: typeof record.topicSeq === 'number' ? record.topicSeq : null,
          updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0,
        });
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writePersistedTranscript(window: CachedTranscriptWindow): Promise<void> {
  const sanitized = sanitizeEntriesForCache(window.entries);
  if (sanitized.length === 0 || sanitized.length > TRANSCRIPT_CACHE_MAX_ENTRIES) return;
  const db = await openCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      store.put({
        botId: window.botId,
        conversationId: window.conversationId,
        entries: sanitized,
        truncated: Boolean(window.truncated),
        entriesCursor: window.entriesCursor ?? null,
        topicSeq: typeof window.topicSeq === 'number' ? window.topicSeq : null,
        updatedAt: window.updatedAt || Date.now(),
      } satisfies CachedTranscriptWindow);
      const getAllReq = store.getAll();
      getAllReq.onsuccess = () => {
        const all = (getAllReq.result as CachedTranscriptWindow[]) || [];
        if (all.length > TRANSCRIPT_CACHE_IDB_LIMIT) {
          all.sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0));
          const excess = all.length - TRANSCRIPT_CACHE_IDB_LIMIT;
          for (let i = 0; i < excess; i += 1) {
            const victim = all[i];
            if (victim && victim.conversationId !== window.conversationId) {
              store.delete(victim.conversationId);
            }
          }
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export function schedulePersistTranscript(window: CachedTranscriptWindow): void {
  if (!window.botId || !window.conversationId) return;
  if (typeof indexedDB === 'undefined') return;
  const sanitized = sanitizeEntriesForCache(window.entries);
  // 翻页过多超出持久上限时，保留先前已入库的 <=上限 且与游标严格对齐的快照（不清除等待写入的合法定时器）。
  if (sanitized.length === 0 || sanitized.length > TRANSCRIPT_CACHE_MAX_ENTRIES) return;
  const prev = persistTimers.get(window.conversationId);
  if (prev) clearTimeout(prev);
  const snapshot: CachedTranscriptWindow = {
    ...window,
    entries: sanitized,
  };
  const timer = setTimeout(() => {
    persistTimers.delete(snapshot.conversationId);
    void writePersistedTranscript(snapshot);
  }, IDB_DEBOUNCE_MS);
  persistTimers.set(window.conversationId, timer);
}

export async function deletePersistedTranscript(conversationId: string): Promise<void> {
  if (!conversationId) return;
  const pending = persistTimers.get(conversationId);
  if (pending) {
    clearTimeout(pending);
    persistTimers.delete(conversationId);
  }
  const db = await openCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(conversationId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export function evictCachedTranscript(conversationId: string | null | undefined): void {
  if (!conversationId) return;
  memoryLru.delete(conversationId);
  void deletePersistedTranscript(conversationId);
}
