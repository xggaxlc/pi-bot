import crypto from 'node:crypto';
import type {
  PendingDirectMessage,
  AcpPendingWakeRef,
  AcpPersistedWakeInput,
} from './types.js';
import type { AcpDirectChatRunnerState } from './internal.js';
import {
  completePersistedWake,
  discardPersistedWake,
  recordPersistedWakeError,
  clearWakeRetryTimersOnly,
  discardPendingWakeRetriesForConversation,
  isPersistedWakeActionable,
  defaultDiscardDisposition,
  findInMemoryWake,
  hasTranscriptEntry,
} from './wake-state.js';
import { enqueueTurn, recoverOnePendingWake } from './turn-loop.js';
import { enqueueSystemInput } from './turns.js';
export {
  completePersistedWake,
  discardPersistedWake,
  recordPersistedWakeError,
  clearWakeRetryTimersOnly,
  discardPendingWakeRetriesForConversation,
  isPersistedWakeActionable,
};
export { schedulePersistedWakeRetry, handlePersistedWakeWriteError } from './turn-loop.js';

export async function enqueuePersistedWake(
  state: AcpDirectChatRunnerState,
  input: AcpPersistedWakeInput,
): Promise<{ conversationId: string; submissionId: string; deduped?: boolean }> {
  const requestId = input.deferredEntry?.requestId;
  const hooks = state.deps.pendingWakes;
  if (!hooks || !requestId || !input.deferredEntry) {
    return enqueueSystemInput(state, input);
  }

  const ref: AcpPendingWakeRef = {
    conversationId: input.conversationId,
    requestId,
    sourceKind: input.sourceKind,
    sourceId: input.sourceId,
    botId: input.bot.id,
  };

  if (await hasTranscriptEntry(input.conversation, requestId)) {
    completePersistedWake(state, ref);
    return { conversationId: input.conversationId, submissionId: '', deduped: true };
  }

  const existingInMemory = findInMemoryWake(state.runs, input.conversationId, requestId);
  if (existingInMemory) {
    return { conversationId: input.conversationId, submissionId: existingInMemory.id, deduped: true };
  }

  if (!isPersistedWakeActionable(state, ref)) {
    hooks.failOrCancel({
      ...ref,
      reason: '来源状态已变更，跳过投递',
      at: Date.now(),
      disposition: defaultDiscardDisposition(ref.sourceKind, hooks),
    });
    return { conversationId: input.conversationId, submissionId: '', deduped: true };
  }

  // Persist BEFORE enqueueing into memory so an immediate synchronous drainLoop start or a crash
  // before writeDeferredEntry always finds the durable row. Errors propagate so callers roll back.
  hooks.persist({
    botId: input.bot.id,
    conversationId: input.conversationId,
    requestId,
    sourceKind: input.sourceKind,
    sourceId: input.sourceId,
    sessionKind: input.sessionKind ?? 'dm',
    modelPrompt: input.modelPrompt,
    displayText: input.displayText,
    entryKind: input.deferredEntry.kind,
    entryDataJson: JSON.stringify(input.deferredEntry.data),
    createdAt: Date.now(),
  });

  const submissionId = `acp-${crypto.randomUUID()}`;
  const item: PendingDirectMessage = {
    id: submissionId,
    modelPrompt: input.modelPrompt,
    mode: 'followUp',
    displayText: input.displayText,
    origin: input.origin,
    fromBotId: input.fromBotId,
    deferredEntry: input.deferredEntry,
    persistedWake: ref,
  };
  enqueueTurn(state,
    input.conversation,
    input.conversationId,
    input.bot,
    item,
    input.mode,
    input.sessionKind ?? 'dm',
  );
  return { conversationId: input.conversationId, submissionId };
}

export async function recoverPendingWakes(
  state: AcpDirectChatRunnerState,
): Promise<{ recovered: number; deduped: number; settled: number; failed: number }> {
  const hooks = state.deps.pendingWakes;
  const stats = { recovered: 0, deduped: 0, settled: 0, failed: 0 };
  if (!hooks) return stats;

  const pending = hooks.listPending();
  for (const row of pending) {
    const outcome = await recoverOnePendingWake(state, row);
    if (outcome !== 'skipped') stats[outcome] += 1;
  }
  return stats;
}
