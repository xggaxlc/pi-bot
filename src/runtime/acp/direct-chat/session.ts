import type { BotConfig } from '../../../domain/types.js';
import { ABORT_WAIT_TIMEOUT_MS, dropQueuedItemsAsCancelled } from './shared.js';
import type { AcpAbortOptions } from './types.js';
import type { AcpDirectChatRunnerState } from './internal.js';
import {
  clearWakeRetryTimersOnly,
  discardPendingWakeRetriesForConversation,
  discardPersistedWake,
} from './wake-state.js';
import { persistSessionId, readStoredSessionId, resolveWorkingDir } from './session-state.js';
export { resolveWorkingDir, readStoredSessionId, persistSessionId };

export async function abort(state: AcpDirectChatRunnerState, conversationId: string, options?: AcpAbortOptions): Promise<void> {
    if (options?.clearQueue) {
      discardPendingWakeRetriesForConversation(state, conversationId, '排队唤醒已取消');
    }
    const run = state.runs.get(conversationId);
    if (!run) return;
    if (options?.clearQueue) {
      // Swarm 成员中止：队列里残留的唤醒（尚未开跑）同步摘掉并结算 cancelled，不再继续执行。
      run.clearQueueRequested = true;
      run.clearEpoch += 1;
      run.discardPersistedOnExit = true;
      dropQueuedItemsAsCancelled(run, (item) => discardPersistedWake(state, item, '排队唤醒已取消'));
      state.projector.emitNow(conversationId, run);
    }
    run.cancelRequested = true;
    run.currentAbort?.abort();
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, ABORT_WAIT_TIMEOUT_MS);
      timer.unref?.();
      run.turnSettledResolvers.push(finish);
      if (!run.currentAbort) finish();
    });
  }

export async function resetSession(state: AcpDirectChatRunnerState, conversationId: string, bot: BotConfig): Promise<void> {
    discardPendingWakeRetriesForConversation(state, conversationId, '会话已重置，排队唤醒已取消');
    const run = state.runs.get(conversationId);
    if (run) {
      run.clearQueueRequested = true;
      run.clearEpoch += 1;
      run.discardPersistedOnExit = true;
      dropQueuedItemsAsCancelled(run, (item) => discardPersistedWake(state, item, '会话已重置，排队唤醒已取消'));
      await abort(state, conversationId);
      await run.loopPromise?.catch(() => {});
    }
    state.projector.clearUsage(conversationId);
    state.bridge?.revokeConversation(conversationId);
    const oldSessionId = await readStoredSessionId(state, conversationId);
    if (oldSessionId && bot.acpAgentId) {
      await state.manager.evictSession(bot.acpAgentId, oldSessionId, conversationId);
    }
    await persistSessionId(state, conversationId, undefined);
  }

export async function abortAll(state: AcpDirectChatRunnerState): Promise<void> {
    clearWakeRetryTimersOnly(state);
    const ids = [...state.runs.keys()];
    for (const id of ids) {
      const run = state.runs.get(id);
      if (run) {
        run.clearQueueRequested = true;
        run.clearEpoch += 1;
        run.discardPersistedOnExit = false;
        dropQueuedItemsAsCancelled(run);
      }
    }
    const loops = ids.map((id) => state.runs.get(id)?.loopPromise).filter((p): p is Promise<void> => Boolean(p));
    await Promise.all(ids.map((id) => abort(state, id)));
    await Promise.all(loops.map((p) => p.catch(() => {})));
    await state.bridge?.dispose();
  }

export function dispose(state: AcpDirectChatRunnerState): void {
    state.disposed = true;
    clearWakeRetryTimersOnly(state);
    state.unhookCleanup();
    void state.bridge?.dispose();
  }
