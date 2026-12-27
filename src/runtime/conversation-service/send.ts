import fs from 'node:fs';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Conversation } from '@earendil-works/pi-durable';
import {
  AttachmentError,
  MAX_ATTACHMENTS,
  commitStagedUploads,
  displayMessage,
  modelContent,
  resolveExistingAttachments,
  storeAttachments,
} from '../../media/inbound-attachments.js';
import type {
  ExistingAttachmentRef,
  IncomingFile,
  SavedAttachment,
  UserContent,
} from '../../media/inbound-attachments.js';
import type { BotConfig } from '../../domain/types.js';
import { buildUserModelText } from '../user-message-format.js';
import { expandAcpSlashCommandWithMeta } from '../../domain/acp-config.js';
import { expandSkillCommandWithMeta, parseSkillCommand } from '../../domain/skills.js';
import { skillIndexCache } from '../../domain/skills-cache.js';
import { runWithLogContext } from '../../log.js';
import type { AcpSavedAttachment } from '../acp-direct-chat.js';
import { replyContext } from '../message-reply.js';
import { conversationIdOf, conversationKey } from '../../domain/conversation-id.js';
import type { ThreadAttachment } from '../live-view.js';
import { NoModelConfiguredError } from '../models.js';
import type { MessageReply } from '../../contracts/thread.js';
import { log, ctx } from './shared.js';
import { InvalidMessageReplyError, ThreadBotMismatchError } from './types.js';
import type { ConversationServiceState } from './internal.js';
import { startCommitObserver } from './commit-observer.js';
import { abortWithQueueRecovery, noteInterruptedHandoffs, requeueWithdrawn } from './queue-recovery.js';
import { thread } from './threads.js';

function normalizeClientSubmissionId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > 128 ? trimmed.slice(0, 128) : trimmed;
}

// ---------------------------------------------------------------- inputs
/** Submit user input and return immediately; the answer arrives through events. */
export async function sendUserMessage(state: ConversationServiceState, input: {
  botId: string;
  text: string;
  mode?: 'steer' | 'followUp' | 'interrupt';
  threadId?: string;
  files?: IncomingFile[];
  stagedUploads?: string[];
  existingAttachments?: ExistingAttachmentRef[];
  replyToEntryId?: string;
  clientSubmissionId?: string;
}): Promise<{ conversationId: string; submissionId: string; interruptedTasks: number }> {
  // R-15（D205）：这次发送写出的每一行日志都带 `botId`；会话要到下面才解析出来，所以先开一层只带 botId 的
  // 作用域，拿到 conversationId 之后再套一层（内层与外层**合并**）。`threadId` 由调用方给时外层就已经两个都有。
  return await runWithLogContext({ botId: input.botId, conversationId: input.threadId }, async () => {
    // Refuse **before** creating a DM or submitting anything (G-14, D152): a data directory with no provider
    // configured used to accept the message and fail later inside the run with an English provider error, which
    // is neither actionable nor visible at send time. `bot.model` still wins, so a bot pinned to a catalog id with
    // no `models.json` keeps working exactly as before.
    const bot = state.deps.store.getBot(input.botId);
    const isAcpDirect = Boolean(bot?.acpAgentId);
    if (bot && !isAcpDirect && !bot.model && !state.deps.models.defaultModelRef()) throw new NoModelConfiguredError();
    // P0：`threadId` 必须属于这只 Bot。以前只校验了回复目标，于是拿别人的 threadId 也能把一句话投进别人的会话
    // （ACP 会话里连工具身份都是那个会话的），前端不改也能做到。
    if (input.threadId !== undefined) {
      const owner = await state.deps.threads.thread(input.threadId);
      if (!owner || owner.botId !== input.botId) throw new ThreadBotMismatchError();
    }
    if (input.replyToEntryId !== undefined && (!input.threadId || (await thread(state, input.threadId))?.botId !== input.botId)) {
      throw new InvalidMessageReplyError();
    }
    const conversation = input.threadId
      ? await state.deps.harness().conversation(conversationIdOf(input.threadId), ctx)
      : await state.deps.threads.ensureDmThread(input.botId);
    if (!conversation) throw new Error(`会话不存在: ${input.threadId}`);
    const conversationId = conversationKey(conversation.id);
    return await runWithLogContext({ conversationId }, async () => {
      let reply: MessageReply | undefined;
      if (input.replyToEntryId !== undefined) {
        const history = await state.deps.threadQuery.historyPage(conversationId, { limit: 1, around: input.replyToEntryId });
        const target = history.ok ? history.page.entries[0] : undefined;
        if (!target?.replyable || target.id !== input.replyToEntryId) throw new InvalidMessageReplyError();
        reply = { entryId: target.id, preview: target.text.trim().slice(0, 2000) };
      }
      state.deps.live.rememberBot(conversationId, input.botId);
      startCommitObserver(state);
      // A dm handed out by `ensureDmThread` already synced; a thread opened by id did not.
      if (input.threadId) await state.deps.threads.ensureAgentChange(conversationId);
      if (!isAcpDirect) {
        // Check the effective thread model, not a mutable global selection or only bot.model.
        await state.deps.models.assertSubscriptionAvailable((await conversation.agent(ctx)).model);
      }
      // No memory refresh here on purpose (D47). The snapshot is what the provider's prompt cache keys on, so
      // re-freezing it on every user message threw that cache away for nothing: a memory the bot just wrote is
      // already visible to it in the tool result. Re-freezing happens at the moments the prompt changes anyway
      // (reset, compaction, a settings/persona change, the user editing memory) and before a dispatch (D37).

      // Interrupt stops the current run, then sends this text as a normal follow-up. Abort also
      // drops anything still queued, so those items are put back behind the new message.
      // A tool waiting on approval never goes idle, so those prompts are declined as abort starts.
      const clientSubmissionId = normalizeClientSubmissionId(input.clientSubmissionId);
      const activeSwarmNote = !isAcpDirect ? state.deps.activeSwarmDmNote?.(conversationId) || '' : '';
      const prepared = await prepareUserInput(state, 
        input.botId,
        input.text,
        input.files ?? [],
        reply,
        input.stagedUploads ?? [],
        {
          skipModelExpansion: isAcpDirect,
          skipAcpSlashExpansion: isAcpDirect,
          existingAttachments: input.existingAttachments,
          clientSubmissionId,
          ...(activeSwarmNote ? { extraPrefix: activeSwarmNote } : {}),
        },
      );

      if (isAcpDirect && bot) {
        const acpSwarmNote = state.deps.activeSwarmDmNote?.(conversationId) || '';
        return await state.acpDirect.sendMessage({
          ...buildAcpDirectSendInput(state, conversation, conversationId, bot, input.text, prepared, reply, acpSwarmNote),
          mode: input.mode,
          ...(clientSubmissionId ? { clientSubmissionId } : {}),
        });
      }

      if (input.mode === 'interrupt') {
        // Stop the run and recover whatever the abort dropped (D118). The new text goes first, the recovered
        // items behind it, in their original order.
        return await state.queue.runWithRecovery(conversationId, async () => {
          const { interrupted, withdrawn } = await abortWithQueueRecovery(state, conversation, conversationId);
          const submission = await conversation.submit(
            {
              type: 'input',
              content: prepared.content,
              whenBusy: 'followUp',
              entry: { kind: 'app.chat', data: prepared.entry },
            },
            ctx,
          );
          await requeueWithdrawn(state, conversation, withdrawn, ctx);
          await noteInterruptedHandoffs(state, conversation, interrupted, ctx);
          return { conversationId, submissionId: String(submission.id), interruptedTasks: interrupted.length };
        });
      }

      const submission = await conversation.submit(
        {
          type: 'input',
          content: prepared.content,
          whenBusy: input.mode ?? 'followUp',
          entry: { kind: 'app.chat', data: prepared.entry },
        },
        ctx,
      );
      return { conversationId, submissionId: String(submission.id), interruptedTasks: 0 };
    });
  });
}

export function buildAcpDirectSendInput(
  state: ConversationServiceState,
  conversation: Conversation,
  conversationId: string,
  bot: BotConfig,
  text: string,
  prepared: {
    entry: JsonValue;
    saved: SavedAttachment[];
    savedPaths: string[];
    attachments: ThreadAttachment[];
    expandedText?: string;
  },
  reply?: MessageReply,
  activeSwarmNoteOverride?: string,
) {
  const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
  const savedAttachments: AcpSavedAttachment[] = prepared.saved.map((file, idx) => {
    const att = prepared.attachments[idx]!;
    let inlineImage: { data: string; mimeType: string } | undefined;
    if (file.kind === 'image' && file.bytes <= MAX_INLINE_IMAGE_BYTES) {
      try {
        const data = file.data ?? fs.readFileSync(file.path).toString('base64');
        inlineImage = { data, mimeType: file.mime || 'image/png' };
      } catch (err) {
        log.warn(`reading uploaded image ${file.path} for ACP failed:`, err);
      }
    }
    return {
      name: file.name,
      kind: file.kind,
      path: file.path,
      storedName: file.storedName,
      url: att.url,
      ...(inlineImage ? { inlineImage } : {}),
    };
  });
  const images = savedAttachments.flatMap((att) => (att.inlineImage ? [att.inlineImage] : []));
  const attachmentsNote =
    prepared.savedPaths.length > 0
      ? `\n\n附件本地路径：\n${prepared.savedPaths.map((filePath) => `- ${filePath}`).join('\n')}`
      : '';
  const activeSwarmNote = activeSwarmNoteOverride !== undefined ? activeSwarmNoteOverride : (state.deps.activeSwarmDmNote?.(conversationId) || '');
  const effectiveText = prepared.expandedText !== undefined ? prepared.expandedText : text.trim();
  const modelPrompt = `${activeSwarmNote ? `${activeSwarmNote}\n\n` : ''}${reply ? replyContext(reply) : ''}${effectiveText}${attachmentsNote}`;
  return {
    conversation,
    conversationId,
    bot,
    displayEntry: prepared.entry,
    modelPrompt,
    displayText: displayMessage(text, prepared.saved),
    ...(reply ? { reply } : {}),
    savedAttachments,
    attachments: prepared.attachments,
    ...(images.length > 0 ? { images } : {}),
  };
}

export async function prepareUserInput(
  state: ConversationServiceState,
  botId: string,
  text: string,
  files: IncomingFile[],
  reply?: MessageReply,
  stagedUploads: readonly string[] = [],
  options: {
    skipModelExpansion?: boolean;
    skipAcpSlashExpansion?: boolean;
    existingAttachments?: readonly ExistingAttachmentRef[];
    clientSubmissionId?: string;
    extraPrefix?: string;
  } = {},
): Promise<{
  content: UserContent;
  entry: JsonValue;
  saved: SavedAttachment[];
  savedPaths: string[];
  attachments: ThreadAttachment[];
  expandedText?: string;
}> {
  const existingRefs = options.existingAttachments ?? [];
  if (existingRefs.length + files.length + stagedUploads.length > MAX_ATTACHMENTS) {
    throw new AttachmentError(`一次最多 ${MAX_ATTACHMENTS} 个文件。`);
  }
  const savedExisting = existingRefs.length > 0 ? resolveExistingAttachments(botId, existingRefs) : [];
  const existingBytes = savedExisting.reduce((sum, item) => sum + item.bytes, 0);
  const savedDirect = files.length > 0 ? await storeAttachments(botId, files) : [];
  const directBytes = savedDirect.reduce((sum, item) => sum + item.bytes, 0);
  let savedStaged: SavedAttachment[] = [];
  try {
    savedStaged =
      stagedUploads.length > 0
        ? await commitStagedUploads(botId, stagedUploads, {
            extraCount: savedExisting.length + savedDirect.length,
            extraBytes: existingBytes + directBytes,
          })
        : [];
  } catch (error) {
    for (const item of savedDirect) {
      fs.rmSync(item.path, { force: true });
    }
    throw error;
  }
  const saved = [...savedExisting, ...savedDirect, ...savedStaged];
  let expandedText = text;
  let slashCommand: { kind: 'skill' | 'acp'; name: string; label?: string; raw: string } | undefined;
  const expandSkill = !options.skipModelExpansion || options.skipAcpSlashExpansion === true;
  if (expandSkill && parseSkillCommand(text)) {
    const result = expandSkillCommandWithMeta(skillIndexCache.indexFor(botId), text);
    expandedText = result.expanded;
    slashCommand = result.slashCommand;
  } else if (!options.skipModelExpansion) {
    // `/skill:<name> ...` 与 `/<acpAgentId> ...` 在发给模型前展开；聊天记录里仍保留用户原始输入，
    // 同时写入结构化 `slashCommand` 供视图层剥离指令前缀并以徽章展示。
    const result = expandAcpSlashCommandWithMeta(text);
    expandedText = result.expanded;
    slashCommand = result.slashCommand;
  }
  // 当前时间放在**这条 user 消息的开头**，不进 system 前缀：写进历史后这一段就不再变，缓存只多一条消息；
  // 放进 system 则每分钟都换一次前缀，整段缓存全部失效。
  const modelText = `${options.extraPrefix ? `${options.extraPrefix}\n\n` : ''}${reply ? replyContext(reply) : ''}${buildUserModelText(expandedText, undefined, {
    preserveSkillTags: slashCommand?.kind === 'skill',
  })}`;
  const built = modelContent(modelText, saved);
  const attachments: ThreadAttachment[] = saved.map((file) => ({
    name: file.name,
    kind: file.kind,
    url: `/api/bots/${encodeURIComponent(botId)}/uploads/${encodeURIComponent(file.storedName)}`,
  }));
  // `at` is the transcript's own clock: storage keeps no timestamp, so the writer has to record one.
  const entry: { [key: string]: JsonValue } = { author: 'user', text: displayMessage(text, saved), at: Date.now() };
  if (slashCommand) entry.slashCommand = { ...slashCommand };
  if (reply) entry.reply = { ...reply };
  const clientSubmissionId = normalizeClientSubmissionId(options.clientSubmissionId);
  if (clientSubmissionId) entry.clientSubmissionId = clientSubmissionId;
  if (attachments.length > 0) {
    entry.attachments = attachments.map((file) => ({ name: file.name, kind: file.kind, url: file.url }));
  }
  return {
    content: built.content,
    entry,
    saved,
    savedPaths: saved.map((item) => item.path),
    attachments,
    ...(slashCommand?.kind === 'skill' ? { expandedText } : {}),
  };
}
