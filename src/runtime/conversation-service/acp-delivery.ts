import type { AcpSystemInput, AcpWorkerTurnInput, AcpWorkerTurnOutcome } from '../acp-direct-chat.js';
import type { AcpBridgeSessionKind } from '../acp-platform-bridge.js';
import type { ConversationServiceInternal } from './internal.js';

export function deliverAcpWorkAnswer(
  this: ConversationServiceInternal,
  input: Omit<AcpSystemInput, 'origin' | 'mode' | 'sessionKind'> & { sessionKind: AcpBridgeSessionKind },
): void {
  this.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system' });
}

export function deliverAcpBotMessage(this: ConversationServiceInternal, input: Omit<AcpSystemInput, 'origin' | 'sessionKind'>): void {
  this.acpDirect.enqueueSystemInput({ ...input, origin: 'bot', sessionKind: 'dm' });
}

export function deliverAcpReceipt(this: ConversationServiceInternal, input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void {
  this.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system', sessionKind: 'dm' });
}

export async function deliverAcpTaskMessage(
  this: ConversationServiceInternal,
  input: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' },
): Promise<'steered' | 'queued' | 'interrupted'> {
  const res = await this.acpDirect.deliverSystemInput({ ...input, origin: input.origin ?? 'bot', sessionKind: 'assignment' });
  return res.delivery;
}

export async function deliverAcpSubagentMessage(
  this: ConversationServiceInternal,
  input: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' },
): Promise<'steered' | 'queued' | 'interrupted'> {
  const res = await this.acpDirect.deliverSystemInput({ ...input, origin: input.origin ?? 'bot', sessionKind: 'subagent' });
  return res.delivery;
}

export function deliverAcpRoutineWake(this: ConversationServiceInternal, input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void {
  this.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system', sessionKind: 'dm' });
}

export function deliverAcpSecretAnswer(this: ConversationServiceInternal, input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void {
  this.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system', sessionKind: 'dm' });
}

export function deliverAcpWebhookBatch(this: ConversationServiceInternal, input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void {
  this.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system', sessionKind: 'dm' });
}

export function deliverAcpFollowUpWake(
  this: ConversationServiceInternal,
  input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'> & { sessionKind?: AcpBridgeSessionKind },
): void {
  this.acpDirect.enqueueSystemInput({
    ...input,
    mode: 'followUp',
    origin: 'system',
    sessionKind: input.sessionKind ?? 'dm',
  });
}

export async function runAcpWorkerTurn(this: ConversationServiceInternal, input: AcpWorkerTurnInput): Promise<AcpWorkerTurnOutcome> {
  return await this.acpDirect.runWorkerTurn(input);
}

export async function abortAcpIfActive(
  this: ConversationServiceInternal,
  conversationId: string,
  options?: { clearQueue?: boolean },
): Promise<void> {
  if (this.acpDirect.hasActiveRun(conversationId)) {
    await this.acpDirect.abort(conversationId, options);
  }
}

export function hasActiveAcpRun(this: ConversationServiceInternal, conversationId: string): boolean {
  return this.acpDirect.hasActiveRun(conversationId);
}
