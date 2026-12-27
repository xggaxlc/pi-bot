import type { Context } from '@earendil-works/chord/context';
import type { Conversation } from '@earendil-works/pi-durable';
import type { BoardTask } from '../../domain/types.js';
import type { QueuedInput } from '../conversation-queue.js';
import type { ConversationServiceState } from './internal.js';

/**
 * 队列中止后的回收三件套：从 `queue.ts` 搬出的叶子模块（只读 `state.acpDirect` / `state.queue`），
 * 让 `send.ts` / `threads.ts` 直接调用而不与 `queue.ts` 形成值依赖环；`queue.ts` 原样 re-export。
 */
export async function abortWithQueueRecovery(
  state: ConversationServiceState,
  conversation: Conversation,
  conversationId: string,
  options: { queued?: QueuedInput[] } = {},
): Promise<{ interrupted: BoardTask[]; withdrawn: QueuedInput[] }> {
  if (state.acpDirect.hasActiveRun(conversationId)) {
    await state.acpDirect.abort(conversationId);
    return { interrupted: [], withdrawn: [] };
  }
  return state.queue.abortWithQueueRecovery(conversation, conversationId, options);
}

export async function requeueWithdrawn(
  state: ConversationServiceState,
  conversation: Conversation,
  items: QueuedInput[],
  context: Context,
  progress?: { requeuedUserMessages: number; requeueFailed: boolean },
): Promise<void> {
  return state.queue.requeueWithdrawn(conversation, items, context, progress);
}

export async function noteInterruptedHandoffs(
  state: ConversationServiceState,
  conversation: Conversation,
  interrupted: BoardTask[],
  context: Context,
): Promise<void> {
  return state.queue.noteInterruptedHandoffs(conversation, interrupted, context);
}
