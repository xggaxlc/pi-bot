import type { AcpSystemInput, AcpWorkerTurnInput, AcpWorkerTurnOutcome } from '../acp-direct-chat.js';
import type { AcpBridgeSessionKind } from '../acp-platform-bridge.js';
import type { ConversationServiceState } from './internal.js';
import {
  dispatchAcpDelivery,
  markAcpDirectDisposed,
  type AcpDeliveryKind,
  type AcpDeliveryOutcome,
} from './acp-delivery-dispatcher.js';

export type { AcpDeliveryKind, AcpDeliveryOutcome };
export { createAcpPendingWakeHooks, recoverAcpPendingWakes } from './acp-wake-router.js';

export interface AcpDeliveryInputMap {
  workAnswer: Omit<AcpSystemInput, 'origin' | 'mode' | 'sessionKind'> & { sessionKind: AcpBridgeSessionKind };
  botMessage: Omit<AcpSystemInput, 'origin' | 'sessionKind'>;
  receipt: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>;
  taskMessage: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' };
  subagentMessage: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' };
  routineWake: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>;
  secretAnswer: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>;
  kernelChannelMessage: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>;
  persistedWake: Omit<AcpSystemInput, 'mode' | 'origin'> & { sourceKind: string; sourceId: string };
  followUpWake: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'> & { sessionKind?: AcpBridgeSessionKind };
  bgJobDone: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'> & { sessionKind?: AcpBridgeSessionKind };
}

export interface AcpDeliveryResultMap {
  workAnswer: void;
  botMessage: void;
  receipt: void;
  taskMessage: Promise<AcpDeliveryOutcome>;
  subagentMessage: Promise<AcpDeliveryOutcome>;
  routineWake: void;
  secretAnswer: Promise<void>;
  kernelChannelMessage: { accepted: boolean };
  persistedWake: Promise<void>;
  followUpWake: Promise<void>;
  bgJobDone: Promise<void>;
}

/** Unified typed ACP delivery entrypoint wrapping `acp-delivery-dispatcher` routes. */
export function deliverAcp<K extends AcpDeliveryKind>(
  state: ConversationServiceState,
  kind: K,
  input: AcpDeliveryInputMap[K],
): AcpDeliveryResultMap[K] {
  const dispatch = dispatchAcpDelivery as unknown as (
    s: ConversationServiceState,
    k: K,
    inp: AcpDeliveryInputMap[K],
  ) => AcpDeliveryResultMap[K];
  return dispatch(state, kind, input);
}

export function deliverAcpWorkAnswer(
  state: ConversationServiceState,
  input: AcpDeliveryInputMap['workAnswer'],
): void {
  deliverAcp(state, 'workAnswer', input);
}

export function deliverAcpBotMessage(state: ConversationServiceState, input: AcpDeliveryInputMap['botMessage']): void {
  deliverAcp(state, 'botMessage', input);
}

export function deliverAcpReceipt(state: ConversationServiceState, input: AcpDeliveryInputMap['receipt']): void {
  deliverAcp(state, 'receipt', input);
}

export async function deliverAcpTaskMessage(
  state: ConversationServiceState,
  input: AcpDeliveryInputMap['taskMessage'],
): Promise<AcpDeliveryOutcome> {
  return await deliverAcp(state, 'taskMessage', input);
}

export async function deliverAcpSubagentMessage(
  state: ConversationServiceState,
  input: AcpDeliveryInputMap['subagentMessage'],
): Promise<AcpDeliveryOutcome> {
  return await deliverAcp(state, 'subagentMessage', input);
}

export function deliverAcpRoutineWake(state: ConversationServiceState, input: AcpDeliveryInputMap['routineWake']): void {
  deliverAcp(state, 'routineWake', input);
}

export async function deliverAcpSecretAnswer(state: ConversationServiceState, input: AcpDeliveryInputMap['secretAnswer']): Promise<void> {
  await deliverAcp(state, 'secretAnswer', input);
}

export function deliverAcpKernelChannelMessage(
  state: ConversationServiceState,
  input: AcpDeliveryInputMap['kernelChannelMessage'],
): { accepted: boolean } {
  return deliverAcp(state, 'kernelChannelMessage', input);
}

export async function deliverAcpPersistedWake(
  state: ConversationServiceState,
  input: AcpDeliveryInputMap['persistedWake'],
): Promise<void> {
  await deliverAcp(state, 'persistedWake', input);
}

export async function deliverAcpFollowUpWake(
  state: ConversationServiceState,
  input: AcpDeliveryInputMap['followUpWake'],
): Promise<void> {
  await deliverAcp(state, 'followUpWake', input);
}

export async function deliverAcpBgJobDone(
  state: ConversationServiceState,
  input: AcpDeliveryInputMap['bgJobDone'],
): Promise<void> {
  await deliverAcp(state, 'bgJobDone', input);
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
