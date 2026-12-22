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
  AcpPendingWakeRef,
  AcpPersistedWakeInput,
  AcpWakeSourceKind,
  PendingDirectMessage,
} from './types.js';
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

function defaultDiscardDisposition(sourceKind: AcpWakeSourceKind): 'cancel' | 'fail' {
  return sourceKind === 'webhook_batch' ? 'fail' : 'cancel';
}

export function completePersistedWake(
  this: AcpDirectChatRunnerInternal,
  ref: AcpPendingWakeRef,
  at = Date.now(),
): void {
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
  try {
    hooks.failOrCancel({
      ...ref,
      reason,
      at: Date.now(),
      disposition: disposition ?? defaultDiscardDisposition(ref.sourceKind),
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
      hooks.failOrCancel({
        ...ref,
        reason: message || '对应的会话不存在',
        at: Date.now(),
        disposition: defaultDiscardDisposition(ref.sourceKind),
      });
    } else {
      hooks.recordError(ref.conversationId, ref.requestId, message);
    }
  } catch (hookError) {
    log.warn(`recording error for ACP pending wake ${ref.sourceKind}:${ref.sourceId} failed:`, hookError);
  }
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
      disposition: defaultDiscardDisposition(ref.sourceKind),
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

export async function recoverPendingWakes(
  this: AcpDirectChatRunnerInternal,
): Promise<{ recovered: number; deduped: number; settled: number; failed: number }> {
  const hooks = this.deps.pendingWakes;
  const stats = { recovered: 0, deduped: 0, settled: 0, failed: 0 };
  if (!hooks) return stats;

  const pending = hooks.listPending();
  for (const row of pending) {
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
        hooks.failOrCancel({
          ...ref,
          reason: '所属 Bot 不存在',
          at: now,
          disposition: defaultDiscardDisposition(row.sourceKind),
        });
        stats.settled += 1;
        continue;
      }
      if (!bot.acpAgentId?.trim()) {
        hooks.failOrCancel({
          ...ref,
          reason: 'Bot 已不再绑定外部 ACP 智能体',
          at: now,
          disposition: 'fail',
        });
        stats.settled += 1;
        continue;
      }

      let conversation: Conversation | undefined;
      try {
        conversation = await this.deps.harness().conversation(conversationIdOf(row.conversationId), ctx);
      } catch (error) {
        if (isUnknownConversation(error)) conversation = undefined;
        else throw error;
      }
      if (!conversation) {
        hooks.failOrCancel({
          ...ref,
          reason: '对应的会话不存在',
          at: now,
          disposition: defaultDiscardDisposition(row.sourceKind),
        });
        stats.settled += 1;
        continue;
      }

      if (await hasTranscriptEntry(conversation, row.requestId)) {
        this.completePersistedWake(ref, now);
        stats.deduped += 1;
        continue;
      }

      if (!hooks.isSourceStillActionable(row)) {
        hooks.failOrCancel({
          ...ref,
          reason: '来源记录已结束或已删除',
          at: now,
          disposition: defaultDiscardDisposition(row.sourceKind),
        });
        stats.settled += 1;
        continue;
      }

      if (findInMemoryWake(this.runs, row.conversationId, row.requestId)) {
        stats.deduped += 1;
        continue;
      }

      let entryData: JsonValue;
      try {
        entryData = JSON.parse(row.entryDataJson) as JsonValue;
      } catch {
        hooks.failOrCancel({
          ...ref,
          reason: '待执行唤醒载荷损坏',
          at: now,
          disposition: 'fail',
        });
        stats.failed += 1;
        continue;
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
      stats.recovered += 1;
    } catch (error) {
      log.warn(`recovering ACP pending wake ${row.sourceKind}:${row.sourceId} failed:`, error);
      try {
        hooks.recordError(row.conversationId, row.requestId, errorMessage(error));
      } catch {
        // ignore secondary logging failure
      }
      stats.failed += 1;
    }
  }
  return stats;
}
