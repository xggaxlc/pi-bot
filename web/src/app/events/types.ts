import type { MutableRefObject } from 'react';

/**
 * 一次 SSE effect 里跨监听共享的可变状态。
 * `live` 上的字段按引用读写，和原来闭包里的 `let` 是同一份：重连换 EventSource、
 * 清 retry、global 去抖定时器都不能各写各的。
 */
export interface SseLive {
  disposed: boolean;
  currentEs: EventSource | null;
  retryAttempt: number;
  bootstrapTimer: ReturnType<typeof setTimeout> | undefined;
}

export interface SseCtx {
  live: SseLive;
  conversationId: string;
  sseLiveRef: MutableRefObject<string | null>;
  eventSourceRef: MutableRefObject<EventSource | null>;
  catchUpTranscriptRef: MutableRefObject<(cid: string) => Promise<void>>;
  loadBootstrapRef: MutableRefObject<() => Promise<void>>;
  loadTasksAndApprovals: () => Promise<void>;
  refreshActiveSubagents: () => Promise<void>;
  refreshActiveCollaborations: () => Promise<void>;
  touchActivity: () => void;
  scheduleClosedRetry: () => void;
  clearRetryTimer: () => void;
  clearHeartbeatTimer: () => void;
}

/** 这一条 EventSource 自己的范围。`sawConnected` 只给 connected 用，但每个处理函数签名一致。 */
export interface EventScope {
  es: EventSource;
  isReconnect: boolean;
  sawConnected: boolean;
}

export type AppEventHandler = (event: MessageEvent, ctx: SseCtx, scope: EventScope) => void;
