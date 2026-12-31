import type { ConversationQueue } from '../conversation-queue.js';
import type { AcpDirectChatRunner } from '../acp-direct-chat.js';
import type { ConversationServiceDeps } from './types.js';
import type { LiveExtrasCache } from './live-extras.js';

/**
 * 类方法搬出之后的共享状态，不从入口导出（`index.ts` 只导出公开面）。
 *
 * `ConversationService` 的兄弟模块函数以显式 `state` 传参取代 `this` 强转（原先靠一个内部接口把实例
 * 伪装成 `this`）。这里只有 6 个数据字段：`commitObserverDetach` 是可重赋的真源（全局 commit observer 的
 * detach 句柄，`startCommitObserver` / `stopCommitObserver` / observer 的 `end` 写，订阅侧读），其余五个
 * 与 `ConversationService` 实例字段引用同一批对象（`observedRunning` / `queue` / `acpDirect` / `liveExtras` / `deps`）。
 */
export interface ConversationServiceState {
  readonly deps: ConversationServiceDeps;
  commitObserverDetach: (() => void) | undefined;
  readonly observedRunning: Map<string, 'running' | 'waiting'>;
  readonly queue: ConversationQueue;
  readonly acpDirect: AcpDirectChatRunner;
  readonly liveExtras: LiveExtrasCache;
}
