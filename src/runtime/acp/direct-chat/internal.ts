import type { AcpPlatformBridge } from '../../acp-platform-bridge.js';
import type { AcpClientManager } from '../../acp-manager.js';
import type { AcpStreamProjector } from '../stream-projector.js';
import type {
  ActiveDirectConversation,
  AcpDirectChatRunnerDeps,
  AcpPendingWakeRef,
} from './types.js';

/**
 * The data the sibling-module functions run against: the deps and maps the
 * `AcpDirectChatRunner` instance holds, passed explicitly as the first argument instead of
 * being smuggled in as `this`. Not part of the public entry (`direct-chat.ts` does not
 * re-export this).
 */
export interface AcpDirectChatRunnerState {
  readonly deps: AcpDirectChatRunnerDeps;
  readonly manager: AcpClientManager;
  readonly bridge?: AcpPlatformBridge;
  readonly runs: Map<string, ActiveDirectConversation>;
  readonly sessionIds: Map<string, string>;
  readonly wakeRetryAttempts: Map<string, number>;
  readonly wakeRetryTimers: Map<string, { timer: ReturnType<typeof setTimeout>; ref: AcpPendingWakeRef }>;
  /** 唯一可变字段：`dispose()` 置 true，唤醒重试等路径据此停手。 */
  disposed: boolean;
  readonly projector: AcpStreamProjector;
  readonly unhookCleanup: () => void;
}
