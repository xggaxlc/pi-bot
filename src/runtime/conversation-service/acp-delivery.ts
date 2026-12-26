import type { AcpPendingWakeHooks, AcpSystemInput, AcpWorkerTurnInput, AcpWorkerTurnOutcome } from '../acp-direct-chat.js';
import type { AcpBridgeSessionKind } from '../acp-platform-bridge.js';
import type { ConversationServiceDeps } from './types.js';
import type { ConversationServiceInternal } from './internal.js';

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
): Promise<'steered' | 'queued' | 'interrupted' | 'cancelled'> {
  const res = await this.acpDirect.deliverSystemInput({ ...input, origin: input.origin ?? 'bot', sessionKind: 'assignment' });
  return res.delivery;
}

export async function deliverAcpSubagentMessage(
  this: ConversationServiceInternal,
  input: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' },
): Promise<'steered' | 'queued' | 'interrupted' | 'cancelled'> {
  const res = await this.acpDirect.deliverSystemInput({ ...input, origin: input.origin ?? 'bot', sessionKind: 'subagent' });
  return res.delivery;
}

export function deliverAcpRoutineWake(this: ConversationServiceInternal, input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void {
  this.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system', sessionKind: 'dm' });
}

export async function deliverAcpSecretAnswer(this: ConversationServiceInternal, input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): Promise<void> {
  const sourceId = readEntryString(input.deferredEntry?.data, 'requestId');
  if (sourceId && input.deferredEntry?.requestId) {
    await this.acpDirect.enqueuePersistedWake({
      ...input,
      mode: 'followUp',
      origin: 'system',
      sessionKind: 'dm',
      sourceKind: 'secret_answer',
      sourceId,
    });
    return;
  }
  this.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system', sessionKind: 'dm' });
}

const disposedRunners = new WeakSet<object>();

export function deliverAcpKernelChannelMessage(
  this: ConversationServiceInternal,
  input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>,
): { accepted: boolean } {
  if (disposedRunners.has(this.acpDirect)) return { accepted: false };
  this.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system', sessionKind: 'dm' });
  return { accepted: true };
}

export async function deliverAcpWebhookBatch(this: ConversationServiceInternal, input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): Promise<void> {
  const sourceId = readEntryString(input.deferredEntry?.data, 'batchId');
  if (sourceId && input.deferredEntry?.requestId) {
    await this.acpDirect.enqueuePersistedWake({
      ...input,
      mode: 'followUp',
      origin: 'system',
      sessionKind: 'dm',
      sourceKind: 'webhook_batch',
      sourceId,
    });
    return;
  }
  this.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system', sessionKind: 'dm' });
}

export async function deliverAcpPersistedWake(
  this: ConversationServiceInternal,
  input: Omit<AcpSystemInput, 'mode' | 'origin'> & { sourceKind: string; sourceId: string },
): Promise<void> {
  const { sourceKind, sourceId, sessionKind, ...rest } = input;
  await this.acpDirect.enqueuePersistedWake({
    ...rest,
    mode: 'followUp',
    origin: 'system',
    sessionKind: sessionKind ?? 'dm',
    sourceKind,
    sourceId,
  });
}

export async function deliverAcpFollowUpWake(
  this: ConversationServiceInternal,
  input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'> & { sessionKind?: AcpBridgeSessionKind },
): Promise<void> {
  const sourceId = readEntryString(input.deferredEntry?.data, 'followUpId');
  if (sourceId && input.deferredEntry?.requestId) {
    await this.acpDirect.enqueuePersistedWake({
      ...input,
      mode: 'followUp',
      origin: 'system',
      sessionKind: input.sessionKind ?? 'dm',
      sourceKind: 'followup',
      sourceId,
    });
    return;
  }
  this.acpDirect.enqueueSystemInput({
    ...input,
    mode: 'followUp',
    origin: 'system',
    sessionKind: input.sessionKind ?? 'dm',
  });
}

export async function recoverAcpPendingWakes(
  this: ConversationServiceInternal,
): Promise<{ recovered: number; deduped: number; settled: number; failed: number }> {
  return await this.acpDirect.recoverPendingWakes();
}

export async function stopAcpForShutdown(this: ConversationServiceInternal): Promise<void> {
  disposedRunners.add(this.acpDirect);
  await this.acpDirect.abortAll();
  this.acpDirect.dispose();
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
