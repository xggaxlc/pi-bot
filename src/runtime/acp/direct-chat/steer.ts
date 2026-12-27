import { errorMessage } from '../../errors.js';
import { log, settleTurnItem } from './shared.js';
import type { PendingDirectMessage, ActiveDirectConversation } from './types.js';
import type { AcpDirectChatRunnerState } from './internal.js';
import { writeDeferredEntry } from './turn-loop.js';
import { discardPersistedWake } from './wake-state.js';

export async function trySteerActiveTurn(
    state: AcpDirectChatRunnerState,
    conversationId: string,
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
  ): Promise<boolean> {
    if (
      !run.activeSessionId ||
      !run.activeAgentId ||
      run.cancelRequested ||
      run.clearQueueRequested ||
      run.currentAbort?.signal.aborted
    ) {
      return false;
    }
    const turnAbort = run.currentAbort;
    const steered = await state.manager.steerSession({
      agentId: run.activeAgentId,
      sessionId: run.activeSessionId,
      sessionScope: conversationId,
      prompt: item.modelPrompt,
      ...(item.images && item.images.length > 0 ? { images: item.images } : {}),
      ...(turnAbort ? { signal: turnAbort.signal } : {}),
    });
    if (!steered) return false;
    if (
      run.cancelRequested ||
      turnAbort?.signal.aborted ||
      state.runs.get(conversationId) !== run
    ) {
      return false;
    }
    try {
      await writeDeferredEntry(state, run, item, false);
    } catch (error) {
      log.warn(`writing steered ACP entry for ${conversationId} failed:`, error);
      if (item.persistedWake) {
        discardPersistedWake(state,
          item,
          `回合中注入成功但写入记录失败，避免重启重复执行：${errorMessage(error)}`,
          'fail',
        );
      }
    }
    settleTurnItem(item, { ok: true, text: '' });
    if (state.runs.get(conversationId) === run) {
      state.projector.emitNow(conversationId, run);
    }
    return true;
  }

export async function trySteerDirectInput(
    state: AcpDirectChatRunnerState,
    conversationId: string,
    item: PendingDirectMessage,
  ): Promise<'steered' | 'cancelled' | 'fallback'> {
    const existing = state.runs.get(conversationId);
    if (!existing) return 'fallback';
    const clearEpoch = existing.clearEpoch;
    if (await trySteerActiveTurn(state, conversationId, existing, item)) {
      return 'steered';
    }
    if (existing.clearQueueRequested || existing.clearEpoch !== clearEpoch) {
      settleTurnItem(item, { ok: false, text: '', cancelled: true });
      if (state.runs.get(conversationId) === existing) {
        state.projector.emitNow(conversationId, existing);
      }
      return 'cancelled';
    }
    return 'fallback';
  }
