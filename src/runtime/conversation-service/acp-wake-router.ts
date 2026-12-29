import type { AcpPendingWakeHooks } from '../acp-direct-chat.js';
import type { ConversationServiceDeps } from './types.js';
import type { ConversationServiceState } from './internal.js';

/** F-3 窄口：ACP 持久化唤醒的钩子（persist/complete/failOrCancel/actionability）与启动恢复。 */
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
      const changed = deps.db.completeAcpPendingWake(input, (sourceKind, sourceId, at) => {
        const handler = deps.getWakeSourceHandler?.(sourceKind);
        return handler?.onComplete?.(sourceId, at);
      });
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

export async function recoverAcpPendingWakes(
  state: ConversationServiceState,
): Promise<{ recovered: number; deduped: number; settled: number; failed: number }> {
  return await state.acpDirect.recoverPendingWakes();
}
