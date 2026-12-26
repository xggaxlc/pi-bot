import crypto from 'node:crypto';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Conversation } from '@earendil-works/pi-durable';
import { conversationIdOf } from '../../../domain/conversation-id.js';
import { isUnknownConversation } from '../../delete-cascade.js';
import { errorMessage } from '../../errors.js';
import type { AcpBridgeSessionKind } from '../../acp-platform-bridge.js';
import { ctx, log, sessionKindOfTaskId } from './shared.js';
import type {
  ActiveDirectConversation,
  AcpPendingWakeRecord,
  AcpPendingWakeRef,
  AcpPersistedWakeInput,
  AcpWakeSourceKind,
  PendingDirectMessage,
} from './types.js';

const DEFAULT_WAKE_MAX_RETRIES = 3;
const DEFAULT_WAKE_RETRY_BASE_MS = 1_000;

function wakeRetryKey(conversationId: string, requestId: string): string {
  return `${conversationId}\0${requestId}`;
}

function clearWakeRetry(runner: AcpDirectChatRunnerInternal, conversationId: string, requestId: string): void {
  const key = wakeRetryKey(conversationId, requestId);
  const scheduled = runner.wakeRetryTimers.get(key);
  if (scheduled) {
    clearTimeout(scheduled.timer);
    runner.wakeRetryTimers.delete(key);
  }
  runner.wakeRetryAttempts.delete(key);
}
import type { AcpDirectChatRunnerInternal } from './internal.js';

function normalizeSessionKind(raw: string): AcpBridgeSessionKind {
  if (
    raw === 'dm' ||
    raw === 'assignment' ||
    raw === 'subagent' ||
    raw === 'routine' ||
    raw === 'swarm' ||
    raw === 'swarm_coordinator'
  ) {
    return raw;
  }
  return sessionKindOfTaskId(raw);
}

async function hasTranscriptEntry(conversation: Conversation, requestId: string): Promise<boolean> {
  if (typeof conversation.commit !== 'function') return false;
  const existing = await conversation.commit(async (tx) => tx.submissionByRequest(conversation.id, requestId), ctx);
  return existing?.entry !== undefined;
}

function findInMemoryWake(
  runs: Map<string, ActiveDirectConversation>,
  conversationId: string,
  requestId: string,
): PendingDirectMessage | undefined {
  const run = runs.get(conversationId);
  if (!run) return undefined;
  if (run.currentItem?.deferredEntry?.requestId === requestId) return run.currentItem;
  return run.queue.find((item) => item.deferredEntry?.requestId === requestId);
}

function defaultDiscardDisposition(
  sourceKind: AcpWakeSourceKind,
  hooks?: { defaultDiscardDisposition?(kind: AcpWakeSourceKind): 'cancel' | 'fail' | undefined },
): 'cancel' | 'fail' {
  return hooks?.defaultDiscardDisposition?.(sourceKind) ?? (sourceKind === 'webhook_batch' ? 'fail' : 'cancel');
}

export function completePersistedWake(
  this: AcpDirectChatRunnerInternal,
  ref: AcpPendingWakeRef,
  at = Date.now(),
): void {
  clearWakeRetry(this, ref.conversationId, ref.requestId);
  const hooks = this.deps.pendingWakes;
  if (!hooks) return;
  try {
    hooks.complete({ ...ref, at });
  } catch (error) {
    log.warn(`completing ACP pending wake ${ref.sourceKind}:${ref.sourceId} failed:`, error);
  }
}

export function discardPersistedWake(
  this: AcpDirectChatRunnerInternal,
  item: PendingDirectMessage,
  reason: string,
  disposition?: 'cancel' | 'fail',
): void {
  const ref = item.persistedWake;
  const hooks = this.deps.pendingWakes;
  if (!ref || !hooks) return;
  clearWakeRetry(this, ref.conversationId, ref.requestId);
  try {
    hooks.failOrCancel({
      ...ref,
      reason,
      at: Date.now(),
      disposition: disposition ?? defaultDiscardDisposition(ref.sourceKind, hooks),
    });
  } catch (error) {
    log.warn(`discarding ACP pending wake ${ref.sourceKind}:${ref.sourceId} failed:`, error);
  }
}

export function recordPersistedWakeError(
  this: AcpDirectChatRunnerInternal,
  ref: AcpPendingWakeRef,
  error: unknown,
): void {
  const hooks = this.deps.pendingWakes;
  if (!hooks) return;
  const message = errorMessage(error);
  try {
    if (isUnknownConversation(error)) {
      clearWakeRetry(this, ref.conversationId, ref.requestId);
      hooks.failOrCancel({
        ...ref,
        reason: message || '对应的会话不存在',
        at: Date.now(),
        disposition: defaultDiscardDisposition(ref.sourceKind, hooks),
      });
    } else {
      hooks.recordError(ref.conversationId, ref.requestId, message);
    }
  } catch (hookError) {
    log.warn(`recording error for ACP pending wake ${ref.sourceKind}:${ref.sourceId} failed:`, hookError);
  }
}

export function clearWakeRetryTimersOnly(this: AcpDirectChatRunnerInternal): void {
  for (const scheduled of this.wakeRetryTimers.values()) {
    clearTimeout(scheduled.timer);
  }
  this.wakeRetryTimers.clear();
  this.wakeRetryAttempts.clear();
}

export function discardPendingWakeRetriesForConversation(
  this: AcpDirectChatRunnerInternal,
  conversationId: string,
  reason: string,
): void {
  const hooks = this.deps.pendingWakes;
  for (const [key, scheduled] of this.wakeRetryTimers.entries()) {
    if (scheduled.ref.conversationId !== conversationId) continue;
    clearTimeout(scheduled.timer);
    this.wakeRetryTimers.delete(key);
    this.wakeRetryAttempts.delete(key);
    if (hooks) {
      try {
        hooks.failOrCancel({
          ...scheduled.ref,
          reason,
          at: Date.now(),
          disposition: defaultDiscardDisposition(scheduled.ref.sourceKind, hooks),
        });
      } catch (error) {
        log.warn(`discarding retrying ACP wake ${scheduled.ref.sourceKind}:${scheduled.ref.sourceId} failed:`, error);
      }
    }
  }
  const prefix = `${conversationId}\0`;
  for (const key of this.wakeRetryAttempts.keys()) {
    if (key.startsWith(prefix)) this.wakeRetryAttempts.delete(key);
  }
}

export function schedulePersistedWakeRetry(
  this: AcpDirectChatRunnerInternal,
  ref: AcpPendingWakeRef,
  error: unknown,
): void {
  const hooks = this.deps.pendingWakes;
  if (!hooks) return;
  const message = errorMessage(error);
  if (isUnknownConversation(error)) {
    clearWakeRetry(this, ref.conversationId, ref.requestId);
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
  if (this.disposed) return;
  const maxRetries = Math.max(0, Math.floor(this.deps.pendingWakeRetry?.maxRetries ?? DEFAULT_WAKE_MAX_RETRIES));
  const baseDelayMs = Math.max(1, Math.floor(this.deps.pendingWakeRetry?.baseDelayMs ?? DEFAULT_WAKE_RETRY_BASE_MS));
  const key = wakeRetryKey(ref.conversationId, ref.requestId);
  const attempt = (this.wakeRetryAttempts.get(key) ?? 0) + 1;
  if (attempt > maxRetries) {
    clearWakeRetry(this, ref.conversationId, ref.requestId);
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
  const prev = this.wakeRetryTimers.get(key);
  if (prev) clearTimeout(prev.timer);
  this.wakeRetryAttempts.set(key, attempt);
  const delayMs = baseDelayMs * 2 ** (attempt - 1);
  const timer = setTimeout(() => {
    this.wakeRetryTimers.delete(key);
    if (this.disposed) return;
    void (async () => {
      try {
        const row = hooks.listPending().find(
          (entry) => entry.conversationId === ref.conversationId && entry.requestId === ref.requestId,
        );
        if (!row) {
          this.wakeRetryAttempts.delete(key);
          return;
        }
        const outcome = await recoverOnePendingWake.call(this, row);
        if (outcome === 'deduped' || outcome === 'settled') {
          this.wakeRetryAttempts.delete(key);
        }
      } catch (retryError) {
        log.warn(`retrying ACP pending wake ${ref.sourceKind}:${ref.sourceId} failed:`, retryError);
        this.schedulePersistedWakeRetry(ref, retryError);
      }
    })();
  }, delayMs);
  timer.unref?.();
  this.wakeRetryTimers.set(key, { timer, ref });
}

export function handlePersistedWakeWriteError(
  this: AcpDirectChatRunnerInternal,
  run: ActiveDirectConversation,
  item: PendingDirectMessage,
  error: unknown,
  retryOnFailure: boolean,
): void {
  const ref = item.persistedWake;
  if (!ref) return;
  if (isUnknownConversation(error)) {
    this.discardPersistedWake(item, errorMessage(error) || '对应的会话不存在');
    return;
  }
  if (run.discardPersistedOnExit) {
    this.discardPersistedWake(item, '会话已重置，排队唤醒已取消');
    return;
  }
  if (!retryOnFailure || this.disposed || run.clearQueueRequested) {
    this.recordPersistedWakeError(ref, error);
    return;
  }
  this.schedulePersistedWakeRetry(ref, error);
}

export function isPersistedWakeActionable(
  this: AcpDirectChatRunnerInternal,
  ref: AcpPendingWakeRef,
): boolean {
  const hooks = this.deps.pendingWakes;
  if (!hooks) return true;
  try {
    return hooks.isSourceStillActionable({
      id: 0,
      botId: ref.botId,
      conversationId: ref.conversationId,
      requestId: ref.requestId,
      sourceKind: ref.sourceKind,
      sourceId: ref.sourceId,
      sessionKind: 'dm',
      modelPrompt: '',
      displayText: '',
      entryKind: '',
      entryDataJson: '{}',
      createdAt: 0,
      lastError: '',
    });
  } catch (error) {
    log.warn(`checking actionability for ACP pending wake ${ref.sourceKind}:${ref.sourceId} failed:`, error);
    return true;
  }
}

export async function enqueuePersistedWake(
  this: AcpDirectChatRunnerInternal,
  input: AcpPersistedWakeInput,
): Promise<{ conversationId: string; submissionId: string; deduped?: boolean }> {
  const requestId = input.deferredEntry?.requestId;
  const hooks = this.deps.pendingWakes;
  if (!hooks || !requestId || !input.deferredEntry) {
    return this.enqueueSystemInput(input);
  }

  const ref: AcpPendingWakeRef = {
    conversationId: input.conversationId,
    requestId,
    sourceKind: input.sourceKind,
    sourceId: input.sourceId,
    botId: input.bot.id,
  };

  if (await hasTranscriptEntry(input.conversation, requestId)) {
    this.completePersistedWake(ref);
    return { conversationId: input.conversationId, submissionId: '', deduped: true };
  }

  const existingInMemory = findInMemoryWake(this.runs, input.conversationId, requestId);
  if (existingInMemory) {
    return { conversationId: input.conversationId, submissionId: existingInMemory.id, deduped: true };
  }

  if (!this.isPersistedWakeActionable(ref)) {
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
  this.enqueueTurn(
    input.conversation,
    input.conversationId,
    input.bot,
    item,
    input.mode,
    input.sessionKind ?? 'dm',
  );
  return { conversationId: input.conversationId, submissionId };
}

async function recoverOnePendingWake(
  this: AcpDirectChatRunnerInternal,
  row: AcpPendingWakeRecord,
): Promise<'recovered' | 'deduped' | 'settled' | 'failed' | 'skipped'> {
  const hooks = this.deps.pendingWakes;
  if (!hooks || this.disposed) return 'skipped';
  const ref: AcpPendingWakeRef = {
    conversationId: row.conversationId,
    requestId: row.requestId,
    sourceKind: row.sourceKind,
    sourceId: row.sourceId,
    botId: row.botId,
  };
  const now = Date.now();
  try {
    const bot = this.deps.store.getBot(row.botId);
    if (!bot) {
      clearWakeRetry(this, row.conversationId, row.requestId);
      hooks.failOrCancel({
        ...ref,
        reason: '所属 Bot 不存在',
        at: now,
        disposition: defaultDiscardDisposition(row.sourceKind, hooks),
      });
      return 'settled';
    }
    if (!bot.acpAgentId?.trim()) {
      clearWakeRetry(this, row.conversationId, row.requestId);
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
      conversation = await this.deps.harness().conversation(conversationIdOf(row.conversationId), ctx);
    } catch (error) {
      if (isUnknownConversation(error)) conversation = undefined;
      else throw error;
    }
    if (!conversation) {
      clearWakeRetry(this, row.conversationId, row.requestId);
      hooks.failOrCancel({
        ...ref,
        reason: '对应的会话不存在',
        at: now,
        disposition: defaultDiscardDisposition(row.sourceKind, hooks),
      });
      return 'settled';
    }

    if (await hasTranscriptEntry(conversation, row.requestId)) {
      this.completePersistedWake(ref, now);
      return 'deduped';
    }

    if (!hooks.isSourceStillActionable(row)) {
      clearWakeRetry(this, row.conversationId, row.requestId);
      hooks.failOrCancel({
        ...ref,
        reason: '来源记录已结束或已删除',
        at: now,
        disposition: defaultDiscardDisposition(row.sourceKind, hooks),
      });
      return 'settled';
    }

    if (findInMemoryWake(this.runs, row.conversationId, row.requestId)) {
      clearWakeRetry(this, row.conversationId, row.requestId);
      return 'deduped';
    }

    let entryData: JsonValue;
    try {
      entryData = JSON.parse(row.entryDataJson) as JsonValue;
    } catch {
      clearWakeRetry(this, row.conversationId, row.requestId);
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
    if (this.disposed) return 'skipped';
    if (await hasTranscriptEntry(conversation, row.requestId)) {
      this.completePersistedWake(ref, Date.now());
      return 'deduped';
    }
    if (!hooks.isSourceStillActionable(row)) {
      clearWakeRetry(this, row.conversationId, row.requestId);
      hooks.failOrCancel({
        ...ref,
        reason: '来源记录已结束或已删除',
        at: Date.now(),
        disposition: defaultDiscardDisposition(row.sourceKind, hooks),
      });
      return 'settled';
    }
    if (findInMemoryWake(this.runs, row.conversationId, row.requestId)) {
      clearWakeRetry(this, row.conversationId, row.requestId);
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
    this.enqueueTurn(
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
    this.schedulePersistedWakeRetry(ref, error);
    return 'failed';
  }
}

export async function recoverPendingWakes(
  this: AcpDirectChatRunnerInternal,
): Promise<{ recovered: number; deduped: number; settled: number; failed: number }> {
  const hooks = this.deps.pendingWakes;
  const stats = { recovered: 0, deduped: 0, settled: 0, failed: 0 };
  if (!hooks) return stats;

  const pending = hooks.listPending();
  for (const row of pending) {
    const outcome = await recoverOnePendingWake.call(this, row);
    if (outcome !== 'skipped') stats[outcome] += 1;
  }
  return stats;
}
