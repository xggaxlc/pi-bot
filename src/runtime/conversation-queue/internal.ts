/** 类方法搬出之后的共享状态，不从入口导出。 */

import type { ConversationQueueDeps } from './types.js';
import type { ConversationMutex } from './mutex.js';

/**
 * The data the sibling-module functions run against: the deps and counters the
 * `ConversationQueue` instance holds, passed explicitly as the first argument instead of
 * being smuggled in as `this`. Not part of the public entry (`index.ts` does not re-export this).
 */
export interface ConversationQueueState {
  readonly promoteMutex: ConversationMutex;
  readonly activeInterrupts: Map<string, number>;
  readonly activeRecoveries: Map<string, number>;
  readonly deps: ConversationQueueDeps;
}
