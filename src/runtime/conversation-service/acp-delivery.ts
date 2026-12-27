import type { AcpPendingWakeHooks, AcpSystemInput, AcpWorkerTurnInput, AcpWorkerTurnOutcome } from '../acp-direct-chat.js';
import type { AcpBridgeSessionKind } from '../acp-platform-bridge.js';
import type { ConversationServiceDeps } from './types.js';
import type { ConversationServiceState } from './internal.js';

function readEntryString(data: unknown, key: string): string | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const val = (data as Record<string, unknown>)[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

export function createAcpPendingWakeHooks(deps: ConversationServiceDeps): AcpPendingWakeHooks {
  /** A wake source still queued after its bot left ACP switches back to native instead of failing. */
  const releaseIfNative = (input: { sourceKind: string; sourceId: string; botId: string }): void => {
    const bot = deps.store.getBot(input.botId);
    if (!bot || bot.acpAgentId?.trim()) return;
    const handler = deps.getWakeSourceHandler?.(input.sourceKind);
    handler?.onSwitchToNative?.(input.sourceId);
  };
  return {
    persist: (input) => {
      deps.db.insertAcpPendingWake(input);
    },
    listPending: () => deps.db.listAcpPendingWakes(),
    complete: (input) => {
      const changed = deps.db.completeAcpPendingWake(input);
      if (changed && input.sourceKind === 'followup') {
        deps.onFollowUpChanged?.(input.botId, input.conversationId);
      }
    },
    failOrCancel: (input) => {
      if (input.disposition === 'fail') releaseIfNative(input);
      const changed = deps.db.settleCancelledOrFailedAcpPendingWake(
        input,
        (sourceKind, sourceId, disposition, at) => {
          const handler = deps.getWakeSourceHandler?.(sourceKind);
          if (handler) return handler.onSettle(sourceId, disposition, at);
          return undefined;
        },
      );
      if (changed && input.sourceKind === 'followup') {
        deps.onFollowUpChanged?.(input.botId, input.conversationId);
      }
    },
    recordError: (conversationId, requestId, error) => {
      deps.db.recordAcpPendingWakeError(conversationId, requestId, error);
    },
    isSourceStillActionable: (record) => {
      releaseIfNative(record);
      return deps.db.isAcpPendingWakeSourceActionable(record.sourceKind, record.sourceId, (sourceKind, sourceId) => {
        const handler = deps.getWakeSourceHandler?.(sourceKind);
        if (handler) return handler.isActionable(sourceId);
        return false;
      });
    },
    defaultDiscardDisposition: (sourceKind) => deps.getWakeSourceHandler?.(sourceKind)?.defaultDiscardDisposition,
    ...(deps.subscribe ? { subscribe: (conversationId: string) => { deps.subscribe?.(conversationId); } } : {}),
    ...(deps.refreshBeforeDispatch ? { refreshBeforeDispatch: deps.refreshBeforeDispatch } : {}),
  };
}

export function deliverAcpWorkAnswer(
  state: ConversationServiceState,
  input: Omit<AcpSystemInput, 'origin' | 'mode' | 'sessionKind'> & { sessionKind: AcpBridgeSessionKind },
): void {
  state.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system' });
}

export function deliverAcpBotMessage(state: ConversationServiceState, input: Omit<AcpSystemInput, 'origin' | 'sessionKind'>): void {
  state.acpDirect.enqueueSystemInput({ ...input, origin: 'bot', sessionKind: 'dm' });
}

export function deliverAcpReceipt(state: ConversationServiceState, input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void {
  state.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system', sessionKind: 'dm' });
}

export async function deliverAcpTaskMessage(
  state: ConversationServiceState,
  input: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' },
): Promise<'steered' | 'queued' | 'interrupted' | 'cancelled'> {
  const res = await state.acpDirect.deliverSystemInput({ ...input, origin: input.origin ?? 'bot', sessionKind: 'assignment' });
  return res.delivery;
}

export async function deliverAcpSubagentMessage(
  state: ConversationServiceState,
  input: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' },
): Promise<'steered' | 'queued' | 'interrupted' | 'cancelled'> {
  const res = await state.acpDirect.deliverSystemInput({ ...input, origin: input.origin ?? 'bot', sessionKind: 'subagent' });
  return res.delivery;
}

export function deliverAcpRoutineWake(state: ConversationServiceState, input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void {
  state.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system', sessionKind: 'dm' });
}

export async function deliverAcpSecretAnswer(state: ConversationServiceState, input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): Promise<void> {
  const sourceId = readEntryString(input.deferredEntry?.data, 'requestId');
  if (sourceId && input.deferredEntry?.requestId) {
    await state.acpDirect.enqueuePersistedWake({
      ...input,
      mode: 'followUp',
      origin: 'system',
      sessionKind: 'dm',
      sourceKind: 'secret_answer',
      sourceId,
    });
    return;
  }
  state.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system', sessionKind: 'dm' });
}

const disposedRunners = new WeakSet<object>();

export function deliverAcpKernelChannelMessage(
  state: ConversationServiceState,
  input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>,
): { accepted: boolean } {
  if (disposedRunners.has(state.acpDirect)) return { accepted: false };
  state.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system', sessionKind: 'dm' });
  return { accepted: true };
}

export async function deliverAcpWebhookBatch(state: ConversationServiceState, input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): Promise<void> {
  const sourceId = readEntryString(input.deferredEntry?.data, 'batchId');
  if (sourceId && input.deferredEntry?.requestId) {
    await state.acpDirect.enqueuePersistedWake({
      ...input,
      mode: 'followUp',
      origin: 'system',
      sessionKind: 'dm',
      sourceKind: 'webhook_batch',
      sourceId,
    });
    return;
  }
  state.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system', sessionKind: 'dm' });
}

export async function deliverAcpPersistedWake(
  state: ConversationServiceState,
  input: Omit<AcpSystemInput, 'mode' | 'origin'> & { sourceKind: string; sourceId: string },
): Promise<void> {
  const { sourceKind, sourceId, sessionKind, ...rest } = input;
  await state.acpDirect.enqueuePersistedWake({
    ...rest,
    mode: 'followUp',
    origin: 'system',
    sessionKind: sessionKind ?? 'dm',
    sourceKind,
    sourceId,
  });
}

export async function deliverAcpFollowUpWake(
  state: ConversationServiceState,
  input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'> & { sessionKind?: AcpBridgeSessionKind },
): Promise<void> {
  const sourceId = readEntryString(input.deferredEntry?.data, 'followUpId');
  if (sourceId && input.deferredEntry?.requestId) {
    await state.acpDirect.enqueuePersistedWake({
      ...input,
      mode: 'followUp',
      origin: 'system',
      sessionKind: input.sessionKind ?? 'dm',
      sourceKind: 'followup',
      sourceId,
    });
    return;
  }
  state.acpDirect.enqueueSystemInput({
    ...input,
    mode: 'followUp',
    origin: 'system',
    sessionKind: input.sessionKind ?? 'dm',
  });
}

export async function recoverAcpPendingWakes(
  state: ConversationServiceState,
): Promise<{ recovered: number; deduped: number; settled: number; failed: number }> {
  return await state.acpDirect.recoverPendingWakes();
}

export async function stopAcpForShutdown(state: ConversationServiceState): Promise<void> {
  disposedRunners.add(state.acpDirect);
  await state.acpDirect.abortAll();
  state.acpDirect.dispose();
}

export async function runAcpWorkerTurn(state: ConversationServiceState, input: AcpWorkerTurnInput): Promise<AcpWorkerTurnOutcome> {
  return await state.acpDirect.runWorkerTurn(input);
}

export async function abortAcpIfActive(
  state: ConversationServiceState,
  conversationId: string,
  options?: { clearQueue?: boolean },
): Promise<void> {
  if (state.acpDirect.hasActiveRun(conversationId)) {
    await state.acpDirect.abort(conversationId, options);
  }
}

export function hasActiveAcpRun(state: ConversationServiceState, conversationId: string): boolean {
  return state.acpDirect.hasActiveRun(conversationId);
}
