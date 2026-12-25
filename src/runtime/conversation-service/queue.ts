import type { Context } from '@earendil-works/chord/context';
import type { Conversation } from '@earendil-works/pi-durable';
import type { ExistingAttachmentRef } from '../../media/inbound-attachments.js';
import type { BoardTask } from '../../domain/types.js';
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
import type { ConversationServiceInternal } from './internal.js';

export async function abortWithQueueRecovery(
  this: ConversationServiceInternal,
  conversation: Conversation,
  conversationId: string,
  options: { queued?: QueuedInput[] } = {},
): Promise<{ interrupted: BoardTask[]; withdrawn: QueuedInput[] }> {
  if (this.acpDirect.hasActiveRun(conversationId)) {
    await this.acpDirect.abort(conversationId);
    return { interrupted: [], withdrawn: [] };
  }
  return this.queue.abortWithQueueRecovery(conversation, conversationId, options);
}

export async function requeueWithdrawn(
  this: ConversationServiceInternal,
  conversation: Conversation,
  items: QueuedInput[],
  context: Context,
  progress?: { requeuedUserMessages: number; requeueFailed: boolean },
): Promise<void> {
  return this.queue.requeueWithdrawn(conversation, items, context, progress);
}

/**
 * Whether `conversationId` is this bot's **dm** — the only entry point 「全部停止」 accepts (C1-c). A pure read:
 * `ensureDmThread` would create an empty dm just to answer "no", and nothing is written before validation.
 */
export async function isBotDm(this: ConversationServiceInternal, botId: string, conversationId: string): Promise<boolean> {
  if (!conversationId) return false;
  const threads = await this.listThreads(botId);
  return threads.some((thread) => thread.conversationId === conversationId);
}

/** Queued `app.chat` inputs — the user's own messages. Hand-offs, replies and `message_task` are not counted. */
export async function queuedUserMessageCount(this: ConversationServiceInternal, conversationId: string): Promise<number> {
  return this.acpDirect.queuedUserMessageCount(conversationId) + (await this.queue.queuedUserMessageCount(conversationId));
}

/** A display-only `app.note` — the same shape `noteInterruptedHandoffs` uses: visible in the chat, never an input. */
export async function writeSystemNote(this: ConversationServiceInternal, conversation: Conversation, text: string): Promise<void> {
  await conversation.submit(
    { type: 'write', entry: { kind: 'app.note', data: { text, level: 'warn', at: Date.now() } } },
    ctx,
  );
}

export async function abortThread(this: ConversationServiceInternal, conversationId: string): Promise<void> {
  // R-15（D205）：停这一轮写出的日志带会话；`botId` 由线程缓存顺手带上（没有就不写空串）。
  return await runWithLogContext({ conversationId, botId: this.deps.threads.botIdOf(conversationId) }, async () => {
    if (this.acpDirect.hasActiveRun(conversationId)) {
      await this.acpDirect.abort(conversationId);
      return;
    }
    const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return;
    // The stop button stops the current round only. Queued hand-offs are closed (D42) and every other queued
    // message is put back — a stop must not swallow a reply the user is waiting for (D118).
    await this.queue.runWithRecovery(conversationId, async () => {
      const { interrupted, withdrawn } = await this.abortWithQueueRecovery(conversation, conversationId);
      await this.requeueWithdrawn(conversation, withdrawn, ctx);
      await this.noteInterruptedHandoffs(conversation, interrupted, ctx);
    });
  });
}

export async function noteInterruptedHandoffs(
  this: ConversationServiceInternal,
  conversation: Conversation,
  interrupted: BoardTask[],
  context: Context,
): Promise<void> {
  return this.queue.noteInterruptedHandoffs(conversation, interrupted, context);
}

export function isInterruptingQueue(this: ConversationServiceInternal, conversationId: string): boolean {
  return this.queue.isInterrupting(conversationId);
}

export function isRecovering(this: ConversationServiceInternal, conversationId: string): boolean {
  return this.queue.isRecovering(conversationId);
}

export async function runWithRecovery<T>(this: ConversationServiceInternal, conversationId: string, fn: () => Promise<T>): Promise<T> {
  return this.queue.runWithRecovery(conversationId, fn);
}

export async function snapshotQueuedInputs(this: ConversationServiceInternal, conversationId: string): Promise<QueuedInput[]> {
  return this.queue.snapshotQueuedInputs(conversationId);
}

export async function promoteThenSubmit(
  this: ConversationServiceInternal,
  conversationId: string,
  submitPriority: () => Promise<void>,
  options: { shouldWithdraw?: WithdrawPredicate } = {},
): Promise<void> {
  const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) {
    await submitPriority();
    return;
  }
  await this.queue.promoteThenSubmit(conversation, conversationId, submitPriority, options);
}

export async function promoteExistingSubmission(
  this: ConversationServiceInternal,
  conversationId: string,
  submissionId: string,
  options: { shouldWithdraw?: WithdrawPredicate } = {},
): Promise<void> {
  const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) return;
  await this.queue.promoteExistingSubmission(conversation, conversationId, submissionId, options);
}

export function isAcpQueueId(this: ConversationServiceInternal, conversationId: string, submissionId: string): boolean {
  return submissionId.startsWith('acp-') || this.acpDirect.hasQueueItem(conversationId, submissionId);
}

export async function steerQueueItem(this: ConversationServiceInternal, conversationId: string, submissionId: string): Promise<boolean> {
  if (this.isAcpQueueId(conversationId, submissionId)) {
    return this.acpDirect.steerQueueItem(conversationId, submissionId);
  }
  return this.queue.steerQueueItem(conversationId, submissionId);
}

export async function interruptQueueItem(this: ConversationServiceInternal, conversationId: string, submissionId: string): Promise<boolean> {
  if (this.isAcpQueueId(conversationId, submissionId)) {
    return await this.acpDirect.interruptQueueItem(conversationId, submissionId);
  }
  return this.queue.interruptQueueItem(conversationId, submissionId);
}

export async function editQueueItem(
  this: ConversationServiceInternal,
  conversationId: string,
  submissionId: string,
  text: string,
  options?: QueueImageFilterOptions,
): Promise<boolean> {
  if (this.isAcpQueueId(conversationId, submissionId)) {
    return this.acpDirect.editQueueItem(conversationId, submissionId, text, options);
  }
  return this.queue.editQueueItem(conversationId, submissionId, text, options);
}

export async function beginEditQueueItem(this: ConversationServiceInternal, conversationId: string, submissionId: string): Promise<BeginEditQueueItemResult> {
  if (this.isAcpQueueId(conversationId, submissionId)) {
    return this.acpDirect.beginEditQueueItem(conversationId, submissionId);
  }
  const botId =
    this.deps.threads.botIdOf(conversationId) ||
    (await this.thread(conversationId))?.botId ||
    '';
  return await this.queue.beginEditQueueItem(conversationId, submissionId, botId);
}

export async function reinsertQueueItem(this: ConversationServiceInternal, input: {
  conversationId: string;
  text: string;
  mode?: 'steer' | 'followUp';
  existingAttachments?: ExistingAttachmentRef[];
  stagedUploads?: string[];
  replyToEntryId?: string;
  anchor?: QueuedEditAnchor;
  onlyIfBusy?: boolean;
}): Promise<ReinsertQueueItemResult> {
  const owner = await this.thread(input.conversationId);
  if (!owner) throw new Error(`会话不存在: ${input.conversationId}`);
  const botId = owner.botId;
  const bot = this.deps.store.getBot(botId);
  if (!bot) throw new Error(`Bot 不存在: ${botId}`);
  const isAcpDirect = Boolean(bot.acpAgentId);
  if (!isAcpDirect && !bot.model && !this.deps.models.defaultModelRef()) {
    throw new NoModelConfiguredError();
  }

  const conversation = await this.deps.harness().conversation(conversationIdOf(input.conversationId), ctx);
  if (!conversation) throw new Error(`会话不存在: ${input.conversationId}`);

  return await runWithLogContext({ botId, conversationId: input.conversationId }, async () => {
    let reply: MessageReply | undefined;
    if (input.replyToEntryId !== undefined) {
      const history = await this.deps.threadQuery.historyPage(input.conversationId, {
        limit: 1,
        around: input.replyToEntryId,
      });
      const target = history.ok ? history.page.entries[0] : undefined;
      if (!target?.replyable || target.id !== input.replyToEntryId) throw new InvalidMessageReplyError();
      reply = { entryId: target.id, preview: target.text.trim().slice(0, 2000) };
    }
    this.deps.live.rememberBot(input.conversationId, botId);
    this.startCommitObserver();
    await this.deps.threads.ensureAgentChange(input.conversationId);
    if (!isAcpDirect) {
      await this.deps.models.assertSubscriptionAvailable((await conversation.agent(ctx)).model);
    }

    const activeSwarmNote = !isAcpDirect ? this.deps.activeSwarmDmNote?.(input.conversationId) || '' : '';
    const prepared = await this.prepareUserInput(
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
      const acpSwarmNote = this.deps.activeSwarmDmNote?.(input.conversationId) || '';
      const result = await this.acpDirect.reinsertEditedMessage({
        ...this.buildAcpDirectSendInput(conversation, input.conversationId, bot, input.text, prepared, reply, acpSwarmNote),
        anchor: input.anchor,
        onlyIfBusy: input.onlyIfBusy,
      });
      // 消息已经回到队列（或已开跑）：留底到此为止（N1）。只在拒绝时保留，等用户决定保留/放弃。
      if (result.state !== 'idle_rejected') await this.clearQueueEditDraft(input.conversationId);
      return result;
    }

    return await this.queue.reinsertQueueItem(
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

export async function cancelQueueItem(this: ConversationServiceInternal, conversationId: string, submissionId: string): Promise<boolean> {
  if (this.isAcpQueueId(conversationId, submissionId)) {
    return this.acpDirect.cancelQueueItem(conversationId, submissionId);
  }
  return this.queue.cancelQueueItem(conversationId, submissionId);
}

/**
 * 用户明确「不再放回队列」（保留在输入框 / 放弃）时清掉编辑留底（N1）。
 * 不清的话下次打开会话会把这条消息再恢复一次，跟用户已经决定的事打架。
 */
export async function clearQueueEditDraft(this: ConversationServiceInternal, conversationId: string): Promise<boolean> {
  return await this.queue.discardQueueEditDraft(conversationId);
}
