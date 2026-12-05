/**
 * Bot ID -> 活跃 DM 会话 ID 的会话内内存缓存。
 *
 * 目的：切 Bot 时跳过串行的 `GET /api/threads?botId=`，一步直达 `GET /api/threads/:cid`（省 1 轮 RTT）。
 * 只保留当前页面内存，不写入 `localStorage`（锁屏/登出时同步清空）；
 * 若缓存过期（如换库 / 线程被删归档），`loadTranscript` 会自动回退到 `listThreads -> ensureThread` 并刷新。
 */
import { onAuthRequired } from './auth';

const memoryCache = new Map<string, string>();

export function getCachedDmConversationId(botId: string | null | undefined): string | null {
  if (!botId) return null;
  return memoryCache.get(botId) ?? null;
}

export function setCachedDmConversationId(botId: string, conversationId: string): void {
  if (!botId || !conversationId) return;
  if (memoryCache.get(botId) === conversationId) return;
  memoryCache.set(botId, conversationId);
}

export function evictDmConversationId(botId: string): void {
  if (!botId) return;
  memoryCache.delete(botId);
}

export function seedDmConversationIds(map: Record<string, string> | undefined | null): void {
  memoryCache.clear();
  if (map && typeof map === 'object') {
    for (const [botId, cid] of Object.entries(map)) {
      if (typeof botId === 'string' && botId && typeof cid === 'string' && cid) {
        memoryCache.set(botId, cid);
      }
    }
  }
}

export function clearDmConversationCache(): void {
  memoryCache.clear();
}

// 锁屏 / 退出登录时清空（由本模块注册，`lib/auth` 不反向 import 这里 —— 依赖方向只留「缓存 → auth」）。
onAuthRequired(clearDmConversationCache);
