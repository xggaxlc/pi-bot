import type { AcpSystemInput, AcpWorkerTurnInput, AcpWorkerTurnOutcome } from '../acp-direct-chat.js';
import type { AcpBridgeSessionKind } from '../acp-platform-bridge.js';
import type { ConversationServiceState } from './internal.js';
import { dispatchAcpDelivery, markAcpDirectDisposed } from './acp-delivery-dispatcher.js';

export { createAcpPendingWakeHooks, recoverAcpPendingWakes } from './acp-wake-router.js';

export function deliverAcpWorkAnswer(
  state: ConversationServiceState,
  input: Omit<AcpSystemInput, 'origin' | 'mode' | 'sessionKind'> & { sessionKind: AcpBridgeSessionKind },
): void {
  dispatchAcpDelivery(state, 'workAnswer', input);
}

export function deliverAcpBotMessage(state: ConversationServiceState, input: Omit<AcpSystemInput, 'origin' | 'sessionKind'>): void {
  dispatchAcpDelivery(state, 'botMessage', input);
}

export function deliverAcpReceipt(state: ConversationServiceState, input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void {
  dispatchAcpDelivery(state, 'receipt', input);
}

export async function deliverAcpTaskMessage(
  state: ConversationServiceState,
  input: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' },
): Promise<'steered' | 'queued' | 'interrupted' | 'cancelled'> {
  return await dispatchAcpDelivery(state, 'taskMessage', input);
}

export async function deliverAcpSubagentMessage(
  state: ConversationServiceState,
  input: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' },
): Promise<'steered' | 'queued' | 'interrupted' | 'cancelled'> {
  return await dispatchAcpDelivery(state, 'subagentMessage', input);
}

export function deliverAcpRoutineWake(state: ConversationServiceState, input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void {
  dispatchAcpDelivery(state, 'routineWake', input);
}

export async function deliverAcpSecretAnswer(state: ConversationServiceState, input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): Promise<void> {
  await dispatchAcpDelivery(state, 'secretAnswer', input);
}

export function deliverAcpKernelChannelMessage(
  state: ConversationServiceState,
  input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>,
): { accepted: boolean } {
  return dispatchAcpDelivery(state, 'kernelChannelMessage', input);
}

export async function deliverAcpPersistedWake(
  state: ConversationServiceState,
  input: Omit<AcpSystemInput, 'mode' | 'origin'> & { sourceKind: string; sourceId: string },
): Promise<void> {
  await dispatchAcpDelivery(state, 'persistedWake', input);
}

export async function deliverAcpFollowUpWake(
  state: ConversationServiceState,
  input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'> & { sessionKind?: AcpBridgeSessionKind },
): Promise<void> {
  await dispatchAcpDelivery(state, 'followUpWake', input);
}

export async function deliverAcpBgJobDone(
  state: ConversationServiceState,
  input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'> & { sessionKind?: AcpBridgeSessionKind },
): Promise<void> {
  await dispatchAcpDelivery(state, 'bgJobDone', input);
}

export async function stopAcpForShutdown(state: ConversationServiceState): Promise<void> {
  markAcpDirectDisposed(state.acpDirect);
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
