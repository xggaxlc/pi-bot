import type { Conversation } from '@earendil-works/pi-durable';
import { isUnknownConversation } from '../../delete-cascade.js';
import { errorMessage } from '../../errors.js';
import type { AcpBridgeSessionKind } from '../../acp-platform-bridge.js';
import { ctx, log, sessionKindOfTaskId } from './shared.js';
import type {
  ActiveDirectConversation,
  AcpPendingWakeRef,
  AcpWakeSourceKind,
  PendingDirectMessage,
} from './types.js';
import type { AcpDirectChatRunnerState } from './internal.js';

export function wakeRetryKey(conversationId: string, requestId: string): string {
  return `${conversationId}\0${requestId}`;
}

export function clearWakeRetry(state: AcpDirectChatRunnerState, conversationId: string, requestId: string): void {
  const key = wakeRetryKey(conversationId, requestId);
  const scheduled = state.wakeRetryTimers.get(key);
  if (scheduled) {
    clearTimeout(scheduled.timer);
    state.wakeRetryTimers.delete(key);
  }
  state.wakeRetryAttempts.delete(key);
}

export function normalizeSessionKind(raw: string): AcpBridgeSessionKind {
  if (
    raw === 'dm' ||
    raw === 'assignment' ||
    raw === 'subagent' ||
    raw === 'routine' ||
    raw === 'swarm' ||
    raw === 'swarm_coordinator'
  ) {
    return raw;
  }
  return sessionKindOfTaskId(raw);
}

export async function hasTranscriptEntry(conversation: Conversation, requestId: string): Promise<boolean> {
  if (typeof conversation.commit !== 'function') return false;
  const existing = await conversation.commit(async (tx) => tx.submissionByRequest(conversation.id, requestId), ctx);
  return existing?.entry !== undefined;
}

export function findInMemoryWake(
  runs: Map<string, ActiveDirectConversation>,
  conversationId: string,
  requestId: string,
): PendingDirectMessage | undefined {
  const run = runs.get(conversationId);
  if (!run) return undefined;
  if (run.currentItem?.deferredEntry?.requestId === requestId) return run.currentItem;
  return run.queue.find((item) => item.deferredEntry?.requestId === requestId);
}

export function defaultDiscardDisposition(
  sourceKind: AcpWakeSourceKind,
  hooks?: { defaultDiscardDisposition?(kind: AcpWakeSourceKind): 'cancel' | 'fail' | undefined },
): 'cancel' | 'fail' {
  return hooks?.defaultDiscardDisposition?.(sourceKind) ?? (sourceKind === 'webhook_batch' ? 'fail' : 'cancel');
}

export function completePersistedWake(
  state: AcpDirectChatRunnerState,
  ref: AcpPendingWakeRef,
  at = Date.now(),
): void {
  clearWakeRetry(state, ref.conversationId, ref.requestId);
  const hooks = state.deps.pendingWakes;
  if (!hooks) return;
  try {
    hooks.complete({ ...ref, at });
  } catch (error) {
    log.warn(`completing ACP pending wake ${ref.sourceKind}:${ref.sourceId} failed:`, error);
  }
}

export function discardPersistedWake(
  state: AcpDirectChatRunnerState,
  item: PendingDirectMessage,
  reason: string,
  disposition?: 'cancel' | 'fail',
): void {
  const ref = item.persistedWake;
  const hooks = state.deps.pendingWakes;
  if (!ref || !hooks) return;
  clearWakeRetry(state, ref.conversationId, ref.requestId);
  try {
    hooks.failOrCancel({
      ...ref,
      reason,
      at: Date.now(),
      disposition: disposition ?? defaultDiscardDisposition(ref.sourceKind, hooks),
    });
  } catch (error) {
    log.warn(`discarding ACP pending wake ${ref.sourceKind}:${ref.sourceId} failed:`, error);
  }
}

export function recordPersistedWakeError(
  state: AcpDirectChatRunnerState,
  ref: AcpPendingWakeRef,
  error: unknown,
): void {
  const hooks = state.deps.pendingWakes;
  if (!hooks) return;
  const message = errorMessage(error);
  try {
    if (isUnknownConversation(error)) {
      clearWakeRetry(state, ref.conversationId, ref.requestId);
      hooks.failOrCancel({
        ...ref,
        reason: message || '对应的会话不存在',
        at: Date.now(),
        disposition: defaultDiscardDisposition(ref.sourceKind, hooks),
      });
    } else {
      hooks.recordError(ref.conversationId, ref.requestId, message);
    }
  } catch (hookError) {
    log.warn(`recording error for ACP pending wake ${ref.sourceKind}:${ref.sourceId} failed:`, hookError);
  }
}

export function clearWakeRetryTimersOnly(state: AcpDirectChatRunnerState): void {
  for (const scheduled of state.wakeRetryTimers.values()) {
    clearTimeout(scheduled.timer);
  }
  state.wakeRetryTimers.clear();
  state.wakeRetryAttempts.clear();
}

export function discardPendingWakeRetriesForConversation(
  state: AcpDirectChatRunnerState,
  conversationId: string,
  reason: string,
): void {
  const hooks = state.deps.pendingWakes;
  for (const [key, scheduled] of state.wakeRetryTimers.entries()) {
    if (scheduled.ref.conversationId !== conversationId) continue;
    clearTimeout(scheduled.timer);
    state.wakeRetryTimers.delete(key);
    state.wakeRetryAttempts.delete(key);
    if (hooks) {
      try {
        hooks.failOrCancel({
          ...scheduled.ref,
          reason,
          at: Date.now(),
          disposition: defaultDiscardDisposition(scheduled.ref.sourceKind, hooks),
        });
      } catch (error) {
        log.warn(`discarding retrying ACP wake ${scheduled.ref.sourceKind}:${scheduled.ref.sourceId} failed:`, error);
      }
    }
  }
  const prefix = `${conversationId}\0`;
  for (const key of state.wakeRetryAttempts.keys()) {
    if (key.startsWith(prefix)) state.wakeRetryAttempts.delete(key);
  }
}

export function isPersistedWakeActionable(
  state: AcpDirectChatRunnerState,
  ref: AcpPendingWakeRef,
): boolean {
  const hooks = state.deps.pendingWakes;
  if (!hooks) return true;
  try {
    return hooks.isSourceStillActionable({
      id: 0,
      botId: ref.botId,
      conversationId: ref.conversationId,
      requestId: ref.requestId,
      sourceKind: ref.sourceKind,
      sourceId: ref.sourceId,
      sessionKind: 'dm',
      modelPrompt: '',
      displayText: '',
      entryKind: '',
      entryDataJson: '{}',
      createdAt: 0,
      lastError: '',
    });
  } catch (error) {
    log.warn(`checking actionability for ACP pending wake ${ref.sourceKind}:${ref.sourceId} failed:`, error);
    return true;
  }
}
