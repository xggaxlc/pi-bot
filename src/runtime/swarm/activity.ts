import type { ThreadListener } from '../live-view/types.js';
import type { SwarmActivitySubscriber } from './types.js';

/**
 * 把平台的会话订阅（`ConversationService.subscribe`）适配成 Swarm 回合的「活动信号」。
 * 一轮唤醒期间只要有新的实时状态（流式输出、工具调用、用量更新）或新条目落盘就算一次活动：
 * 空闲计时器据此续期，连续无活动达到 `swarm.idleTimeoutMin` 才判超时。
 */
export function createSwarmActivitySubscriber(
  subscribe: (conversationId: string, listener: ThreadListener) => () => void,
): SwarmActivitySubscriber {
  return (conversationId, onActivity) =>
    subscribe(conversationId, {
      onLive: () => onActivity(),
      onEntries: () => onActivity(),
    });
}

/**
 * 内存级活跃时间戳追踪器：按引用计数在回合订阅期间记录最近一次流式/落盘活动时间，
 * 并在所有订阅释放后清理，供 SwarmStallMonitor 避免误报正在输出的成员。
 */
export class SwarmActivityTracker {
  private readonly lastActivityAt = new Map<string, number>();
  private readonly refCounts = new Map<string, number>();

  wrap(subscribe: SwarmActivitySubscriber, now: () => number): SwarmActivitySubscriber {
    return (conversationId, onActivity) => {
      this.refCounts.set(conversationId, (this.refCounts.get(conversationId) ?? 0) + 1);
      const unsub = subscribe(conversationId, () => {
        this.lastActivityAt.set(conversationId, now());
        onActivity();
      });
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          unsub();
        } finally {
          const next = (this.refCounts.get(conversationId) ?? 1) - 1;
          if (next <= 0) {
            this.refCounts.delete(conversationId);
            this.lastActivityAt.delete(conversationId);
          } else {
            this.refCounts.set(conversationId, next);
          }
        }
      };
    };
  }

  getLastActivityAt(conversationIds: readonly string[]): number {
    let max = 0;
    for (const id of conversationIds) {
      if (!id) continue;
      const ts = this.lastActivityAt.get(id) ?? 0;
      if (ts > max) max = ts;
    }
    return max;
  }
}
