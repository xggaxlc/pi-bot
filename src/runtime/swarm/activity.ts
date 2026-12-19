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
