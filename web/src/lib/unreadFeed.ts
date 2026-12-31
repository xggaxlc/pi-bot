/**
 * 侧栏未读的数据流（R-08 / D200）：把 SSE 上两条事件接到 store 上，**判断只在这里**。
 *
 * 前端的未读数据只有两个来源：
 * 1. `activity`（上游 R-07 段 1 / D198）：写路径推来的**行**，与 `GET /api/unread` 同形 → 替换本地行 + 用本窗口
 *    水线重算。**不拉取、不重连**：事件里已经有行，再打一次接口就是第二套口径。
 * 2. `connected`：每次（重）连上都**整拉一次** `/api/unread`。第一次是首屏的首拉，之后是断线兜底 ——
 *    EventSource 会自己重连，但断开期间的 `activity` 不会补发，只有整表能补齐。
 *
 * **这条链上没有定时器**：轮询（60 秒那一版，落地时是 15 秒）在 W-n 里摘掉了，空闲 60 秒 `/api/unread` 的请求数
 * 是 0 —— 这是 W-n 的验收。要加回「兜底轮询」之前先想清楚：重连整拉 + 每只 Bot 的写路径推送已经覆盖了两种
 * 丢失场景（断线、在别处打开）。
 */

import { applyReadWatermark } from '../store/state';
import type { UnreadRow } from './unread';

/** 只用到 `addEventListener`：真的 `EventSource` 与测试里的假对象都满足。 */
export interface EventSourceLike {
  addEventListener(type: string, listener: (event: { data?: unknown }) => void, options?: unknown): void;
}

export interface UnreadFeedDeps {
  /** 整拉一次 `/api/unread`（路由与返回结构没变：老页面、断线兜底都靠它）。 */
  pull: () => unknown;
  /** 把一批行并进 store；`replaceAll` 决定是整表还是「只替换这些 Bot」。 */
  apply: (rows: UnreadRow[], replaceAll: boolean) => void;
  /** 其它设备/标签页通过 `POST /api/bots/:id/read` 推进已读水线时触发；默认写入 store。 */
  onRead?: (botId: string, readSeq: number) => void;
  /** 解析失败 / 行不合法时收口：默认 `console.error`，不静默。 */
  onError?: (context: string, detail: unknown) => void;
  /** 实时收到 `activity` 事件时回调（早于 `apply`，便于与已有行对比是否新增未读回复）。 */
  onActivity?: (rows: readonly UnreadRow[], reason: string | undefined) => void;
}

/**
 * `activity` 事件体 → 行。事件形状是 `{ bots: UnreadRow[], total, reason }`（`src/runtime/events.ts`）。
 *
 * 坏事件不能让整条连接失效（与 App 里其它 handler 同一条纪律）：没有 `bots` 数组 → `null`；单行形状不对
 * （缺 `botId` / `latestSeq` 不是有限数字 / `recentSeqs` 不是数字数组）→ 只丢那一行。
 * **一行都不重算**：行已经与 `/api/unread` 同形，重算就是第二套口径（D198）。
 */
export function parseActivityRows(raw: unknown): UnreadRow[] | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const bots = (raw as { bots?: unknown }).bots;
  if (!Array.isArray(bots)) return null;
  return bots.filter(isUnreadRow);
}

/** 解析 `read` 事件体 `{ botId, readSeq, updatedAt? }`。 */
export function parseReadEvent(raw: unknown): { botId: string; readSeq: number } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const payload = raw as Record<string, unknown>;
  if (typeof payload.botId !== 'string' || payload.botId === '') return null;
  if (typeof payload.readSeq !== 'number' || !Number.isFinite(payload.readSeq) || payload.readSeq < 0) return null;
  return { botId: payload.botId, readSeq: Math.trunc(payload.readSeq) };
}

const isUnreadRow = (value: unknown): value is UnreadRow => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.botId === 'string' &&
    row.botId !== '' &&
    typeof row.conversationId === 'string' &&
    typeof row.latestSeq === 'number' &&
    Number.isFinite(row.latestSeq) &&
    Array.isArray(row.recentSeqs) &&
    row.recentSeqs.every((seq) => typeof seq === 'number' && Number.isFinite(seq)) &&
    (row.latestAt === undefined || (typeof row.latestAt === 'number' && Number.isFinite(row.latestAt) && row.latestAt >= 0)) &&
    (row.readSeq === undefined || (typeof row.readSeq === 'number' && Number.isFinite(row.readSeq) && row.readSeq >= 0))
  );
};

/**
 * 把三条事件接上：`connected` 整拉、 `activity` 局部替换、`read` 跨端同步已读水线。
 */
export function attachUnreadFeed(source: EventSourceLike, deps: UnreadFeedDeps): void {
  const report = deps.onError ?? ((context: string, detail: unknown) => console.error(context, detail));
  const handleRead = deps.onRead ?? applyReadWatermark;

  source.addEventListener('connected', () => {
    try {
      const pending = deps.pull() as Promise<unknown> | undefined;
      // `pull` 是 promise（真实现是）；失败要有声音，不能变成 unhandled rejection。
      if (pending && typeof pending.catch === 'function') {
        pending.catch((error) => report('Failed to pull unread after connecting:', error));
      }
    } catch (error) {
      report('Failed to pull unread after connecting:', error);
    }
  });

  source.addEventListener('activity', (event) => {
    let raw: unknown = event?.data;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch (error) {
        report('Error parsing activity event:', error);
        return;
      }
    }
    const rows = parseActivityRows(raw);
    if (!rows) {
      report('Activity event without rows:', raw);
      return;
    }
    const reason =
      raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as { reason?: unknown }).reason === 'string'
        ? (raw as { reason: string }).reason
        : undefined;
    deps.onActivity?.(rows, reason);
    deps.apply(rows, false);
  });

  source.addEventListener('read', (event) => {
    let raw: unknown = event?.data;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch (error) {
        report('Error parsing read event:', error);
        return;
      }
    }
    const parsed = parseReadEvent(raw);
    if (!parsed) {
      report('Read event without valid payload:', raw);
      return;
    }
    handleRead(parsed.botId, parsed.readSeq);
  });
}
