import type { ThreadEntry } from '../types';
import { transcriptWatermark } from './transcriptSync';

/**
 * SSE 连接健康检查与后台恢复策略（纯函数）。
 *
 * 解决 PWA / 浏览器标签页退到后台再切回前台时，消息不自动同步的问题：
 * - 移动端（iOS/Android PWA）或桌面端休眠/最小化/切后台后，系统常会挂起或半关闭 TCP，
 *   但浏览器里的 `EventSource` 仍停在 `OPEN`（僵尸连接）或已退化为 `CLOSED`（不再自愈重连），
 *   导致切回前台后 `connected` 永不触发、后续消息收不到，只有切去别的 Bot 再切回来才能恢复。
 * - 本模块把「切回前台 / 网络恢复 / 窗口聚焦 / 心跳超时」下应该什么也不做（`'none'`）、
 *   只补拉（`'sync'`）还是重建连接（`'reconnect'`）的判断抽成零副作用纯函数，供单测直接覆盖。
 */

export const SSE_CONNECTING = 0;
export const SSE_OPEN = 1;
export const SSE_CLOSED = 2;

/** 服务端 `/api/events` 每 20 秒发一次 `ping`（见 `src/server.ts`）。 */
export const SSE_SERVER_PING_MS = 20_000;

/** 切回前台 / 聚焦时若距上次收到任何 SSE 事件已超过一轮心跳，说明连接很可能已失联。 */
export const SSE_RESUME_STALE_MS = 25_000;

/** 前台可见状态下超过两轮心跳未收到任何 SSE 事件（含 `ping`），判定为半开僵尸连接并重连。 */
export const SSE_HEARTBEAT_STALE_MS = 45_000;

/** 同一轮唤醒常连续触发 `visibilitychange` + `pageshow` + `focus` + `online`，冷却期内不重复拆建连接。 */
export const SSE_RECONNECT_COOLDOWN_MS = 1_000;

/** `EventSource` 彻底 `CLOSED` 后的退避重连间隔（毫秒）。 */
export const SSE_CLOSED_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 30_000] as const;

export type SseResumeTrigger = 'visibility' | 'pageshow' | 'online' | 'focus' | 'watchdog';

export type SseRecoveryAction = 'none' | 'sync' | 'reconnect';

export interface SseRecoveryInput {
  /** `EventSource.readyState`（0 = CONNECTING, 1 = OPEN, 2 = CLOSED）。 */
  readyState: number;
  /** 最近一次收到任意 SSE 事件（`open` / `ping` / `connected` / `snapshot` / `entries` 等）的时间戳。 */
  lastActivityAt: number;
  /** 最近一次主动创建 `EventSource` 的时间戳，用于合并同一时刻的多个恢复事件。 */
  lastConnectAttemptAt: number;
  /** 页面切入后台时的时间戳；未曾切后台或已清理则为 `null`。 */
  hiddenAt: number | null;
  /** 当前时间戳。 */
  now: number;
  /** 当前页面是否可见（`document.visibilityState === 'visible'`）。 */
  visible: boolean;
  /** 触发来源。 */
  trigger: SseResumeTrigger;
  /** `pageshow` 事件的 `persisted`（bfcache 恢复）。 */
  persisted?: boolean;
  /** 当前是否处于未登录/锁屏态；锁屏时不建 SSE。 */
  authRequired?: boolean;
}

/**
 * 判断在当前触发下应该重建 `EventSource`、做一次 HTTP 增量同步，还是什么都不做。
 */
export function evaluateSseRecovery(input: SseRecoveryInput): SseRecoveryAction {
  if (input.authRequired || !input.visible) return 'none';

  const inCooldown = input.now - input.lastConnectAttemptAt < SSE_RECONNECT_COOLDOWN_MS;
  const staleForResume = input.now - input.lastActivityAt >= SSE_RESUME_STALE_MS;

  switch (input.trigger) {
    case 'watchdog': {
      if (inCooldown) return 'none';
      if (input.readyState === SSE_CLOSED) return 'reconnect';
      if (input.now - input.lastActivityAt >= SSE_HEARTBEAT_STALE_MS) return 'reconnect';
      return 'none';
    }
    case 'online': {
      if (inCooldown && input.readyState !== SSE_CLOSED) return 'none';
      return 'reconnect';
    }
    case 'pageshow': {
      if (!input.persisted) return 'none';
      if (inCooldown && input.readyState !== SSE_CLOSED) return 'none';
      return 'reconnect';
    }
    case 'visibility': {
      if (inCooldown && input.readyState !== SSE_CLOSED) return 'none';
      if (input.readyState !== SSE_OPEN || input.hiddenAt !== null || staleForResume) {
        return 'reconnect';
      }
      return 'sync';
    }
    case 'focus': {
      if (inCooldown && input.readyState !== SSE_CLOSED) return 'none';
      if (input.readyState !== SSE_OPEN || staleForResume) {
        return 'reconnect';
      }
      return 'none';
    }
  }
}

/** 计算 `EventSource` 彻底 `CLOSED` 后的下一次退避重连延迟。 */
export function nextClosedRetryDelayMs(attempt: number): number {
  const index = Math.max(0, Math.min(Math.trunc(attempt), SSE_CLOSED_RETRY_DELAYS_MS.length - 1));
  return SSE_CLOSED_RETRY_DELAYS_MS[index];
}

export interface SseConnectUrlInput {
  baseUrl: string;
  conversationId: string;
  isReconnect: boolean;
  storeConversationId: string | null;
  entries: readonly ThreadEntry[];
}

/**
 * 计算本次 SSE 连接 URL：同一会话且本地已有真实条目水位时附带 `sinceSeq`（D264）。
 *
 * 首次建连也带水位：主窗是在 `GET /api/threads/:cid` 成功后才打开 EventSource 的，
 * 再要一份未压缩的整窗 snapshot 等于把同一份记录传两遍。跨会话残留或只有乐观占位
 * 气泡时仍不带（服务端走完整快照，窗口大小与首屏一致）。
 *
 * `isReconnect` 不再决定是否带水位；重连必须带**当前**水位，所以调用方应在每次
 * `new EventSource` 时用最新 entries 重算 URL，而不是复用浏览器对旧 URL 的自动重连。
 */
export function resolveSseConnectUrl(input: SseConnectUrlInput): string {
  if (input.storeConversationId !== input.conversationId) return input.baseUrl;
  const watermark = transcriptWatermark(input.entries);
  if (watermark <= 0) return input.baseUrl;
  const sep = input.baseUrl.includes('?') ? '&' : '?';
  return `${input.baseUrl}${sep}sinceSeq=${watermark}`;
}
