import crypto from 'node:crypto';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Conversation } from '@earendil-works/pi-durable';
import { conversationIdOf } from '../../../domain/conversation-id.js';
import { isUnknownConversation } from '../../delete-cascade.js';
import { errorMessage } from '../../errors.js';
import type { BotConfig } from '../../../domain/types.js';
import type { AcpBridgeSessionKind } from '../../acp-platform-bridge.js';
import {
  ctx,
  log,
  createTurnSettlement,
  settleTurnItem,
  dropQueuedItemsAsCancelled,
} from './shared.js';
import type {
  PendingDirectMessage,
  ActiveDirectConversation,
  DirectTurnResult,
  AcpPendingWakeRef,
  AcpPendingWakeRecord,
} from './types.js';
import type { AcpDirectChatRunnerState } from './internal.js';
import {
  completePersistedWake,
  discardPersistedWake,
  recordPersistedWakeError,
  isPersistedWakeActionable,
  clearWakeRetry,
  wakeRetryKey,
  normalizeSessionKind,
  hasTranscriptEntry,
  findInMemoryWake,
  defaultDiscardDisposition,
} from './wake-state.js';
import { executeOneTurn, recordCancelledNote, resolveTurnWaiters } from './turn-execute.js';

const DEFAULT_WAKE_MAX_RETRIES = 3;
const DEFAULT_WAKE_RETRY_BASE_MS = 1_000;

/** 任务 / 分身 / 定时执行会话：一轮等整条队列跑完才结算（插话、追加、interrupt 都属于同一轮）。 */
function sessionCarriesRound(kind: AcpBridgeSessionKind): boolean {
  return kind === 'assignment' || kind === 'subagent' || kind === 'routine';
}

export function enqueueTurn(
    state: AcpDirectChatRunnerState,
    conversation: Conversation,
    conversationId: string,
    bot: BotConfig,
    item: PendingDirectMessage,
    mode: 'steer' | 'followUp' | 'interrupt' | undefined,
    sessionKind: AcpBridgeSessionKind,
    taskId?: string,
  ): ActiveDirectConversation {
    const callerOwnsSettlement = Boolean(item.settlement);
    // 每条消息都带一份自己的结算（`runWorkerTurn` 提前建好自己那份；其它入口在这里补）。
    if (!item.settlement) item.settlement = createTurnSettlement();

    const existing = state.runs.get(conversationId);
    if (existing) {
      const carriesRound = sessionCarriesRound(existing.sessionKind);
      if (carriesRound && callerOwnsSettlement) {
        // 任务 / 分身 / 定时执行会话里的 worker turn：同一轮的所有并发等待方都在队列排空时统一按
        // lastItemResult 结算；这条消息自己留一份空结算（即时完成，没人等它）。
        existing.roundSettlements.push(item.settlement);
        item.settlement = createTurnSettlement();
      }
      if (mode === 'interrupt') {
        existing.cancelRequested = true;
        existing.currentAbort?.abort();
        existing.queue.unshift(item);
      } else {
        existing.queue.push(item);
      }
      state.projector.emitNow(conversationId, existing);
      return existing;
    }

    const carriesRound = sessionCarriesRound(sessionKind);
    const roundSettlement = carriesRound && callerOwnsSettlement ? item.settlement : undefined;
    if (roundSettlement) item.settlement = createTurnSettlement();
    const active: ActiveDirectConversation = {
      botId: bot.id,
      conversation,
      sessionKind,
      ...(taskId ? { taskId } : {}),
      queue: [item],
      roundSettlements: roundSettlement ? [roundSettlement] : [],
      holdCount: 0,
      idleWatchdogWakers: new Set(),
      cancelRequested: false,
      clearEpoch: 0,
      partial: '',
      partialThinking: '',
      toolOrder: [],
      toolsById: new Map(),
      turnSettledResolvers: [],
    };
    state.runs.set(conversationId, active);
    // Let drainLoop shift the first item and emit live state synchronously before any await,
    // avoiding a momentary phantom queued badge when the conversation was idle.
    active.loopPromise = drainLoop(state, conversationId, active);
    return active;
  }

export async function drainLoop(state: AcpDirectChatRunnerState, conversationId: string, run: ActiveDirectConversation): Promise<void> {
    let currentItem: PendingDirectMessage | undefined;
    let lastItemResult: DirectTurnResult | undefined;
    try {
      while (run.queue.length > 0 && state.runs.get(conversationId) === run) {
        const nextItem = run.queue.shift()!;
        currentItem = nextItem;
        run.currentItem = nextItem;
        run.cancelRequested = false;
        run.clearQueueRequested = false;
        run.discardPersistedOnExit = false;
        run.lastActivityAt = Date.now();
        run.partial = '';
        run.partialThinking = '';
        run.statusHint = undefined;
        run.toolOrder = [];
        run.toolsById.clear();
        // Reset per-turn usage so queued turns never inherit the previous turn's values;
        // live view keeps displaying the prior reading via projector.lastUsageByConversation.
        run.contextTokens = undefined;
        run.contextWindow = undefined;
        run.routineCompletion = undefined;
        const abortController = new AbortController();
        run.currentAbort = abortController;
        state.projector.emitNow(conversationId, run);

        let itemResult: DirectTurnResult;
        try {
          if (nextItem.persistedWake && !isPersistedWakeActionable(state, nextItem.persistedWake)) {
            discardPersistedWake(state, nextItem, '来源记录已取消或结束');
            itemResult = { ok: false, text: '', cancelled: true };
          } else {
            await writeDeferredEntry(state, run, nextItem);
            if (run.cancelRequested || abortController.signal.aborted) {
              itemResult = await recordCancelledNote(state, run);
            } else {
              itemResult = await executeOneTurn(state, conversationId, run, nextItem, abortController);
            }
          }
        } catch (error) {
          log.warn(`ACP direct turn error for ${conversationId}:`, error);
          itemResult = {
            ok: false,
            text: '',
            error: error instanceof Error ? error.message : String(error),
          };
        }
        settleTurnItem(nextItem, itemResult);
        lastItemResult = itemResult;
        currentItem = undefined;
        run.currentItem = undefined;
        run.currentAbort = undefined;
        resolveTurnWaiters(state, run);
      }
    } catch (error) {
      log.warn(`ACP direct loop error for ${conversationId}:`, error);
      if (currentItem) {
        const failure = {
          ok: false,
          text: '',
          error: error instanceof Error ? error.message : String(error),
        };
        settleTurnItem(currentItem, failure);
        lastItemResult = failure;
        currentItem = undefined;
        run.currentItem = undefined;
        run.currentAbort = undefined;
      }
    } finally {
      if (currentItem) {
        const cancelled = { ok: false, text: '', cancelled: true };
        settleTurnItem(currentItem, cancelled);
        lastItemResult = cancelled;
        run.currentItem = undefined;
        run.currentAbort = undefined;
      }
      dropQueuedItemsAsCancelled(run, run.discardPersistedOnExit ? (dropped) => discardPersistedWake(state, dropped, '排队唤醒已取消') : undefined);
      // 任务 / 分身 / 定时执行会话的一轮：整条队列跑完才结算（旧语义），以最后一条的结果收尾。
      if (run.roundSettlements.length > 0) {
        const settlements = run.roundSettlements.splice(0, run.roundSettlements.length);
        const outcome = lastItemResult ?? { ok: false, text: '', cancelled: true };
        for (const settlement of settlements) settlement.resolve(outcome);
      }
      state.projector.clearFlushTimer(run);
      resolveTurnWaiters(state, run);
      if (state.runs.get(conversationId) === run) {
        state.runs.delete(conversationId);
        state.projector.emitNow(conversationId, undefined, run.botId);
      }
    }
  }

export async function writeDeferredEntry(
    state: AcpDirectChatRunnerState,
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
    retryOnFailure = true,
  ): Promise<void> {
    if (!item.deferredEntry) return;
    const raw = item.deferredEntry.data;
    const data =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? ({ ...(raw as Record<string, JsonValue>), at: Date.now() } as JsonValue)
        : raw;
    if (item.persistedWake && run.discardPersistedOnExit) { discardPersistedWake(state, item, '会话已重置，排队唤醒已取消'); return; }
    try {
      await run.conversation.submit({ type: 'write', ...(item.deferredEntry.requestId ? { requestId: item.deferredEntry.requestId } : {}), entry: { kind: item.deferredEntry.kind, data } }, ctx);
      if (item.persistedWake) completePersistedWake(state, item.persistedWake);
    } catch (error) {
      if (item.persistedWake) handlePersistedWakeWriteError(state, run, item, error, retryOnFailure);
      throw error;
    }
  }

export function schedulePersistedWakeRetry(
  state: AcpDirectChatRunnerState,
  ref: AcpPendingWakeRef,
  error: unknown,
): void {
  const hooks = state.deps.pendingWakes;
  if (!hooks) return;
  const message = errorMessage(error);
  if (isUnknownConversation(error)) {
    clearWakeRetry(state, ref.conversationId, ref.requestId);
    try {
      hooks.failOrCancel({
        ...ref,
        reason: message || '对应的会话不存在',
        at: Date.now(),
        disposition: defaultDiscardDisposition(ref.sourceKind, hooks),
      });
    } catch (hookError) {
      log.warn(`discarding ACP pending wake ${ref.sourceKind}:${ref.sourceId} failed:`, hookError);
    }
    return;
  }
  try {
    hooks.recordError(ref.conversationId, ref.requestId, message);
  } catch (hookError) {
    log.warn(`recording error for ACP pending wake ${ref.sourceKind}:${ref.sourceId} failed:`, hookError);
  }
  if (state.disposed) return;
  const maxRetries = Math.max(0, Math.floor(state.deps.pendingWakeRetry?.maxRetries ?? DEFAULT_WAKE_MAX_RETRIES));
  const baseDelayMs = Math.max(1, Math.floor(state.deps.pendingWakeRetry?.baseDelayMs ?? DEFAULT_WAKE_RETRY_BASE_MS));
  const key = wakeRetryKey(ref.conversationId, ref.requestId);
  const attempt = (state.wakeRetryAttempts.get(key) ?? 0) + 1;
  if (attempt > maxRetries) {
    clearWakeRetry(state, ref.conversationId, ref.requestId);
    log.warn(`ACP pending wake ${ref.sourceKind}:${ref.sourceId} exhausted ${maxRetries} retries; marking failed: ${message}`);
    try {
      hooks.failOrCancel({
        ...ref,
        reason: `唤醒投递失败（已重试 ${maxRetries} 次）：${message}`,
        at: Date.now(),
        disposition: 'fail',
      });
    } catch (hookError) {
      log.warn(`failing ACP pending wake ${ref.sourceKind}:${ref.sourceId} failed:`, hookError);
    }
    return;
  }
  const prev = state.wakeRetryTimers.get(key);
  if (prev) clearTimeout(prev.timer);
  state.wakeRetryAttempts.set(key, attempt);
  const delayMs = baseDelayMs * 2 ** (attempt - 1);
  const timer = setTimeout(() => {
    state.wakeRetryTimers.delete(key);
    if (state.disposed) return;
    void (async () => {
      try {
        const row = hooks.listPending().find(
          (entry) => entry.conversationId === ref.conversationId && entry.requestId === ref.requestId,
        );
        if (!row) {
          state.wakeRetryAttempts.delete(key);
          return;
        }
        const outcome = await recoverOnePendingWake(state, row);
        if (outcome === 'deduped' || outcome === 'settled') {
          state.wakeRetryAttempts.delete(key);
        }
      } catch (retryError) {
        log.warn(`retrying ACP pending wake ${ref.sourceKind}:${ref.sourceId} failed:`, retryError);
        schedulePersistedWakeRetry(state, ref, retryError);
      }
    })();
  }, delayMs);
  timer.unref?.();
  state.wakeRetryTimers.set(key, { timer, ref });
}

export function handlePersistedWakeWriteError(
  state: AcpDirectChatRunnerState,
  run: ActiveDirectConversation,
  item: PendingDirectMessage,
  error: unknown,
  retryOnFailure: boolean,
): void {
  const ref = item.persistedWake;
  if (!ref) return;
  if (isUnknownConversation(error)) {
    discardPersistedWake(state, item, errorMessage(error) || '对应的会话不存在');
    return;
  }
  if (run.discardPersistedOnExit) {
    discardPersistedWake(state, item, '会话已重置，排队唤醒已取消');
    return;
  }
  if (!retryOnFailure || state.disposed || run.clearQueueRequested) {
    recordPersistedWakeError(state, ref, error);
    return;
  }
  schedulePersistedWakeRetry(state, ref, error);
}

export async function recoverOnePendingWake(
  state: AcpDirectChatRunnerState,
  row: AcpPendingWakeRecord,
): Promise<'recovered' | 'deduped' | 'settled' | 'failed' | 'skipped'> {
  const hooks = state.deps.pendingWakes;
  if (!hooks || state.disposed) return 'skipped';
  const ref: AcpPendingWakeRef = {
    conversationId: row.conversationId,
    requestId: row.requestId,
    sourceKind: row.sourceKind,
    sourceId: row.sourceId,
    botId: row.botId,
  };
  const now = Date.now();
  try {
    const bot = state.deps.store.getBot(row.botId);
    if (!bot) {
      clearWakeRetry(state, row.conversationId, row.requestId);
      hooks.failOrCancel({
        ...ref,
        reason: '所属 Bot 不存在',
        at: now,
        disposition: defaultDiscardDisposition(row.sourceKind, hooks),
      });
      return 'settled';
    }
    if (!bot.acpAgentId?.trim()) {
      clearWakeRetry(state, row.conversationId, row.requestId);
      hooks.failOrCancel({
        ...ref,
        reason: 'Bot 已不再绑定外部 ACP 智能体',
        at: now,
        disposition: 'fail',
      });
      return 'settled';
    }

    let conversation: Conversation | undefined;
    try {
      conversation = await state.deps.harness().conversation(conversationIdOf(row.conversationId), ctx);
    } catch (error) {
      if (isUnknownConversation(error)) conversation = undefined;
      else throw error;
    }
    if (!conversation) {
      clearWakeRetry(state, row.conversationId, row.requestId);
      hooks.failOrCancel({
        ...ref,
        reason: '对应的会话不存在',
        at: now,
        disposition: defaultDiscardDisposition(row.sourceKind, hooks),
      });
      return 'settled';
    }

    if (await hasTranscriptEntry(conversation, row.requestId)) {
      completePersistedWake(state, ref, now);
      return 'deduped';
    }

    if (!hooks.isSourceStillActionable(row)) {
      clearWakeRetry(state, row.conversationId, row.requestId);
      hooks.failOrCancel({
        ...ref,
        reason: '来源记录已结束或已删除',
        at: now,
        disposition: defaultDiscardDisposition(row.sourceKind, hooks),
      });
      return 'settled';
    }

    if (findInMemoryWake(state.runs, row.conversationId, row.requestId)) {
      clearWakeRetry(state, row.conversationId, row.requestId);
      return 'deduped';
    }

    let entryData: JsonValue;
    try {
      entryData = JSON.parse(row.entryDataJson) as JsonValue;
    } catch {
      clearWakeRetry(state, row.conversationId, row.requestId);
      hooks.failOrCancel({
        ...ref,
        reason: '待执行唤醒载荷损坏',
        at: now,
        disposition: 'fail',
      });
      return 'failed';
    }

    if (hooks.subscribe) {
      try {
        hooks.subscribe(row.conversationId);
      } catch (error) {
        log.warn(`subscribing ACP conversation ${row.conversationId} before wake recovery failed:`, error);
      }
    }
    if (hooks.refreshBeforeDispatch) {
      try {
        await hooks.refreshBeforeDispatch(row.conversationId);
      } catch (error) {
        log.warn(`refreshing ACP conversation ${row.conversationId} before wake recovery failed:`, error);
      }
    }
    if (state.disposed) return 'skipped';
    if (await hasTranscriptEntry(conversation, row.requestId)) {
      completePersistedWake(state, ref, Date.now());
      return 'deduped';
    }
    if (!hooks.isSourceStillActionable(row)) {
      clearWakeRetry(state, row.conversationId, row.requestId);
      hooks.failOrCancel({
        ...ref,
        reason: '来源记录已结束或已删除',
        at: Date.now(),
        disposition: defaultDiscardDisposition(row.sourceKind, hooks),
      });
      return 'settled';
    }
    if (findInMemoryWake(state.runs, row.conversationId, row.requestId)) {
      clearWakeRetry(state, row.conversationId, row.requestId);
      return 'deduped';
    }

    const submissionId = `acp-${crypto.randomUUID()}`;
    const item: PendingDirectMessage = {
      id: submissionId,
      modelPrompt: row.modelPrompt,
      mode: 'followUp',
      displayText: row.displayText,
      origin: 'system',
      deferredEntry: {
        kind: row.entryKind,
        requestId: row.requestId,
        data: entryData,
      },
      persistedWake: ref,
    };
    enqueueTurn(state,
      conversation,
      row.conversationId,
      bot,
      item,
      'followUp',
      normalizeSessionKind(row.sessionKind),
    );
    return 'recovered';
  } catch (error) {
    log.warn(`recovering ACP pending wake ${row.sourceKind}:${row.sourceId} failed:`, error);
    schedulePersistedWakeRetry(state, ref, error);
    return 'failed';
  }
}
