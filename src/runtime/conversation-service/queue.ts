import type { Conversation } from '@earendil-works/pi-durable';
import type { ExistingAttachmentRef } from '../../media/inbound-attachments.js';
import { runWithLogContext } from '../../log.js';
import type { QueueImageFilterOptions, QueuedInput, WithdrawPredicate } from '../conversation-queue.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { NoModelConfiguredError } from '../models.js';
import type {
  BeginEditQueueItemResult,
  MessageReply,
  QueuedEditAnchor,
  ReinsertQueueItemResult,
} from '../../contracts/thread.js';
import { ctx } from './shared.js';
import { InvalidMessageReplyError } from './types.js';
import type { ConversationServiceState } from './internal.js';
import { startCommitObserver } from './commit-observer.js';
import { abortWithQueueRecovery, noteInterruptedHandoffs, requeueWithdrawn } from './queue-recovery.js';
import { buildAcpDirectSendInput, prepareUserInput } from './send.js';
import { listThreads, thread } from './threads.js';

/**
 * Whether `conversationId` is this bot's **dm** — the only entry point 「全部停止」 accepts (C1-c). A pure read:
 * `ensureDmThread` would create an empty dm just to answer "no", and nothing is written before validation.
 */
export async function isBotDm(state: ConversationServiceState, botId: string, conversationId: string): Promise<boolean> {
  if (!conversationId) return false;
  const threads = await listThreads(state, botId);
  return threads.some((thread) => thread.conversationId === conversationId);
}

/** Queued `app.chat` inputs — the user's own messages. Hand-offs, replies and `message_task` are not counted. */
export async function queuedUserMessageCount(state: ConversationServiceState, conversationId: string): Promise<number> {
  return state.acpDirect.queuedUserMessageCount(conversationId) + (await state.queue.queuedUserMessageCount(conversationId));
}

/** A display-only `app.note` — the same shape `noteInterruptedHandoffs` uses: visible in the chat, never an input. */
export async function writeSystemNote(state: ConversationServiceState, conversation: Conversation, text: string): Promise<void> {
  await conversation.submit(
    { type: 'write', entry: { kind: 'app.note', data: { text, level: 'warn', at: Date.now() } } },
    ctx,
  );
}

export async function abortThread(state: ConversationServiceState, conversationId: string): Promise<void> {
  // R-15（D205）：停这一轮写出的日志带会话；`botId` 由线程缓存顺手带上（没有就不写空串）。
  return await runWithLogContext({ conversationId, botId: state.deps.threads.botIdOf(conversationId) }, async () => {
    if (state.acpDirect.hasActiveRun(conversationId)) {
      await state.acpDirect.abort(conversationId);
      return;
    }
    const conversation = await state.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return;
    // The stop button stops the current round only. Queued hand-offs are closed (D42) and every other queued
    // message is put back — a stop must not swallow a reply the user is waiting for (D118).
    await state.queue.runWithRecovery(conversationId, async () => {
      const { interrupted, withdrawn } = await abortWithQueueRecovery(state, conversation, conversationId);
      await requeueWithdrawn(state, conversation, withdrawn, ctx);
      await noteInterruptedHandoffs(state, conversation, interrupted, ctx);
    });
  });
}

export function isInterruptingQueue(state: ConversationServiceState, conversationId: string): boolean {
  return state.queue.isInterrupting(conversationId);
}

export function isRecovering(state: ConversationServiceState, conversationId: string): boolean {
  return state.queue.isRecovering(conversationId);
}

export async function runWithRecovery<T>(state: ConversationServiceState, conversationId: string, fn: () => Promise<T>): Promise<T> {
  return state.queue.runWithRecovery(conversationId, fn);
}

export async function snapshotQueuedInputs(state: ConversationServiceState, conversationId: string): Promise<QueuedInput[]> {
  return state.queue.snapshotQueuedInputs(conversationId);
}

export async function promoteThenSubmit(
  state: ConversationServiceState,
  conversationId: string,
  submitPriority: () => Promise<void>,
  options: { shouldWithdraw?: WithdrawPredicate } = {},
): Promise<void> {
  const conversation = await state.deps.harness().conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) {
    await submitPriority();
    return;
  }
  await state.queue.promoteThenSubmit(conversation, conversationId, submitPriority, options);
}

export async function promoteExistingSubmission(
  state: ConversationServiceState,
  conversationId: string,
  submissionId: string,
  options: { shouldWithdraw?: WithdrawPredicate } = {},
): Promise<void> {
  const conversation = await state.deps.harness().conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) return;
  await state.queue.promoteExistingSubmission(conversation, conversationId, submissionId, options);
}

export function isAcpQueueId(state: ConversationServiceState, conversationId: string, submissionId: string): boolean {
  return submissionId.startsWith('acp-') || state.acpDirect.hasQueueItem(conversationId, submissionId);
}

export async function steerQueueItem(state: ConversationServiceState, conversationId: string, submissionId: string): Promise<boolean> {
  if (isAcpQueueId(state, conversationId, submissionId)) {
    return state.acpDirect.steerQueueItem(conversationId, submissionId);
  }
  return state.queue.steerQueueItem(conversationId, submissionId);
}

export async function interruptQueueItem(state: ConversationServiceState, conversationId: string, submissionId: string): Promise<boolean> {
  if (isAcpQueueId(state, conversationId, submissionId)) {
    return await state.acpDirect.interruptQueueItem(conversationId, submissionId);
  }
  return state.queue.interruptQueueItem(conversationId, submissionId);
}

export async function editQueueItem(
  state: ConversationServiceState,
  conversationId: string,
  submissionId: string,
  text: string,
  options?: QueueImageFilterOptions,
): Promise<boolean> {
  if (isAcpQueueId(state, conversationId, submissionId)) {
    return state.acpDirect.editQueueItem(conversationId, submissionId, text, options);
  }
  return state.queue.editQueueItem(conversationId, submissionId, text, options);
}

export async function beginEditQueueItem(state: ConversationServiceState, conversationId: string, submissionId: string): Promise<BeginEditQueueItemResult> {
  if (isAcpQueueId(state, conversationId, submissionId)) {
    return state.acpDirect.beginEditQueueItem(conversationId, submissionId);
  }
  const botId =
    state.deps.threads.botIdOf(conversationId) ||
    (await thread(state, conversationId))?.botId ||
    '';
  return await state.queue.beginEditQueueItem(conversationId, submissionId, botId);
}

export async function reinsertQueueItem(state: ConversationServiceState, input: {
  conversationId: string;
  text: string;
  mode?: 'steer' | 'followUp';
  existingAttachments?: ExistingAttachmentRef[];
  stagedUploads?: string[];
  replyToEntryId?: string;
  anchor?: QueuedEditAnchor;
  onlyIfBusy?: boolean;
}): Promise<ReinsertQueueItemResult> {
  const owner = await thread(state, input.conversationId);
  if (!owner) throw new Error(`会话不存在: ${input.conversationId}`);
  const botId = owner.botId;
  const bot = state.deps.store.getBot(botId);
  if (!bot) throw new Error(`Bot 不存在: ${botId}`);
  const isAcpDirect = Boolean(bot.acpAgentId);
  if (!isAcpDirect && !bot.model && !state.deps.models.defaultModelRef()) {
    throw new NoModelConfiguredError();
  }

  const conversation = await state.deps.harness().conversation(conversationIdOf(input.conversationId), ctx);
  if (!conversation) throw new Error(`会话不存在: ${input.conversationId}`);

  return await runWithLogContext({ botId, conversationId: input.conversationId }, async () => {
    let reply: MessageReply | undefined;
    if (input.replyToEntryId !== undefined) {
      const history = await state.deps.threadQuery.historyPage(input.conversationId, {
        limit: 1,
        around: input.replyToEntryId,
      });
      const target = history.ok ? history.page.entries[0] : undefined;
      if (!target?.replyable || target.id !== input.replyToEntryId) throw new InvalidMessageReplyError();
      reply = { entryId: target.id, preview: target.text.trim().slice(0, 2000) };
    }
    state.deps.live.rememberBot(input.conversationId, botId);
    startCommitObserver(state);
    await state.deps.threads.ensureAgentChange(input.conversationId);
    if (!isAcpDirect) {
      await state.deps.models.assertSubscriptionAvailable((await conversation.agent(ctx)).model);
    }

    const activeSwarmNote = !isAcpDirect ? state.deps.activeSwarmDmNote?.(input.conversationId) || '' : '';
    const prepared = await prepareUserInput(state, 
      botId,
      input.text,
      [],
      reply,
      input.stagedUploads ?? [],
      {
        skipModelExpansion: isAcpDirect,
        skipAcpSlashExpansion: isAcpDirect,
        existingAttachments: input.existingAttachments,
        ...(activeSwarmNote ? { extraPrefix: activeSwarmNote } : {}),
      },
    );

    if (isAcpDirect) {
      const acpSwarmNote = state.deps.activeSwarmDmNote?.(input.conversationId) || '';
      const result = await state.acpDirect.reinsertEditedMessage({
        ...buildAcpDirectSendInput(state, conversation, input.conversationId, bot, input.text, prepared, reply, acpSwarmNote),
        anchor: input.anchor,
        onlyIfBusy: input.onlyIfBusy,
      });
      // 消息已经回到队列（或已开跑）：留底到此为止（N1）。只在拒绝时保留，等用户决定保留/放弃。
      if (result.state !== 'idle_rejected') await clearQueueEditDraft(state, input.conversationId);
      return result;
    }

    return await state.queue.reinsertQueueItem(
      conversation,
      input.conversationId,
      {
        content: prepared.content,
        entry: prepared.entry,
        mode: input.mode ?? 'followUp',
      },
      {
        anchor: input.anchor,
        onlyIfBusy: input.onlyIfBusy,
      },
    );
  });
}

export async function cancelQueueItem(state: ConversationServiceState, conversationId: string, submissionId: string): Promise<boolean> {
  if (isAcpQueueId(state, conversationId, submissionId)) {
    return state.acpDirect.cancelQueueItem(conversationId, submissionId);
  }
  return state.queue.cancelQueueItem(conversationId, submissionId);
}

/**
 * 用户明确「不再放回队列」（保留在输入框 / 放弃）时清掉编辑留底（N1）。
 * 不清的话下次打开会话会把这条消息再恢复一次，跟用户已经决定的事打架。
 */
export async function clearQueueEditDraft(state: ConversationServiceState, conversationId: string): Promise<boolean> {
  return await state.queue.discardQueueEditDraft(conversationId);
}

export { abortWithQueueRecovery, noteInterruptedHandoffs, requeueWithdrawn } from './queue-recovery.js';
