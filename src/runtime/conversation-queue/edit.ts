/** 排队消息的改写，以及抽出到输入框再按锚点插回。 */

import path from 'node:path';
import type { JsonValue } from '@earendil-works/chord/json';
import { ConversationIdle, InboxDoc } from '@earendil-works/pi-durable';
import type { Conversation, Submission, SubmissionId } from '@earendil-works/pi-durable';
import { ATTACHMENT_GUIDE_TEXT, ATTACHMENT_NOTE_MARK, displayMessage } from '../../media/inbound-attachments.js';
import type { UserContent } from '../../media/inbound-attachments.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { isHiddenInternalEntry, QUEUED_FILE_LINE, queuedAllAttachments } from '../live-view.js';
import { queuedText } from '../live-view-tombstones.js';
import type { ThreadAttachment } from '../live-view.js';
import { replyContext } from '../message-reply.js';
import type {
  BeginEditQueueItemResult,
  MessageReply,
  QueuedEditAnchor,
  ReinsertQueueItemResult,
} from '../../contracts/thread.js';
import { isHandoffRequest } from '../work-ids.js';
import { clearQueueEditDraft, readQueueEditDraft, writeQueueEditDraft } from '../queue-edit-draft.js';
import type { QueueEditDraftDoc } from '../../domain/docs.js';
import { ctx, log } from './shared.js';
import { keepAttachmentNote, shouldKeepQueuedImage, isPriorityAnswerItem } from './types.js';
import type { ConversationQueueState } from './internal.js';
import { snapshotQueuedInputs } from './recovery.js';
import { cancelQueueItem } from './reorder.js';
import { withdrawCurrentInbox, requeueWithdrawnTracked } from './promote.js';

/** Rewrite a queued input that has not been placed yet. Placed entries stay immutable. */
export async function editQueueItem(
  state: ConversationQueueState,
  conversationId: string,
  submissionId: string,
  text: string,
  options?: { removeImageNames?: string[]; removeImageUrls?: string[]; keepImageUrls?: string[] },
): Promise<boolean> {
    const next = text.trim();
    if (!next) return false;
    const cid = conversationIdOf(conversationId);
    return (
      (await state.deps.harness().commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, cid);
        const item = inbox.items.find((entry: { id: unknown }) => String(entry.id) === String(submissionId));
        if (!item || !('content' in item)) return false;
        // Labelled external channel entries stay immutable so rewriting cannot strip sender metadata.
        const entryKind = item.entry?.kind;
        const entryImmutable = (item.entry?.data as { immutable?: unknown } | undefined)?.immutable === true;
        if (
          entryImmutable ||
          entryKind === 'app.kernel-channel-message' ||
          (entryKind && state.deps.isImmutableEntryKind?.(entryKind))
        ) {
          return false;
        }

        const shouldKeep = (name: string, storedName: string, url?: string): boolean =>
          shouldKeepQueuedImage(name, storedName, url, options);

        const data = (item.entry?.data ?? undefined) as
          | { text?: string; attachments?: ThreadAttachment[]; reply?: MessageReply; slashCommand?: unknown }
          | undefined;

        if (Array.isArray(item.content)) {
          let current = '';
          for (const part of item.content) {
            if (part?.type === 'text' && typeof part.text === 'string') {
              current = part.text;
              break;
            }
          }
          const imageParts = item.content.filter(
            (part: any) => part?.type === 'image',
          ) as Array<{ type: 'image'; data: string; mimeType: string }>;

          const at = current.indexOf(ATTACHMENT_NOTE_MARK);
          if (at >= 0) {
            const noteSection = current.slice(at);
            const lines = noteSection.split('\n');
            const keptLines: string[] = [];
            const keptImageParts: Array<{ type: 'image'; data: string; mimeType: string }> = [];
            const remainingFiles: Array<{ name: string; kind: 'image' | 'text' | 'file' }> = [];
            let imgIdx = 0;

            for (const line of lines) {
              const match = QUEUED_FILE_LINE.exec(line.trim());
              if (!match) continue;
              const kind = match[1];
              const name = (match[2] ?? '').trim();
              const filePath = (match[5] ?? '').trim();
              const storedName = path.basename(filePath);

              if (kind === '图片') {
                const imgPart = imageParts[imgIdx++];
                if (shouldKeep(name, storedName)) {
                  keptLines.push(line);
                  if (imgPart) keptImageParts.push(imgPart);
                  remainingFiles.push({ name, kind: 'image' });
                }
              } else {
                keptLines.push(line);
                remainingFiles.push({ name, kind: 'file' });
              }
            }

            if (remainingFiles.length > 0) {
              const display = displayMessage(next, remainingFiles);
              const rewritten = `${display}${ATTACHMENT_NOTE_MARK}${ATTACHMENT_GUIDE_TEXT}\n${keptLines.join('\n')}`;
              item.content = keptImageParts.length > 0 ? [{ type: 'text', text: rewritten }, ...keptImageParts] : rewritten;
              if (data && typeof data === 'object') {
                data.text = display;
                if (data.attachments) {
                  data.attachments = data.attachments.filter((att) => {
                    if (att.kind !== 'image') return true;
                    const stored = path.basename(att.url);
                    return shouldKeep(att.name, stored, att.url);
                  });
                  if (data.attachments.length === 0) delete data.attachments;
                }
              }
            } else {
              item.content = next;
              if (data && typeof data === 'object') {
                data.text = next;
                if (data.attachments) delete data.attachments;
              }
            }
          } else {
            let imgIdx = 0;
            const keptImageParts: Array<{ type: 'image'; data: string; mimeType: string }> = [];
            for (const imgPart of imageParts) {
              const att = data?.attachments?.[imgIdx++];
              const name = att?.name ?? '';
              const stored = att?.url ? path.basename(att.url) : '';
              if (shouldKeep(name, stored, att?.url)) {
                keptImageParts.push(imgPart);
              }
            }
            item.content = keptImageParts.length > 0 ? [{ type: 'text', text: next }, ...keptImageParts] : next;
            if (data && typeof data === 'object') {
              data.text = next;
              if (data.attachments) {
                data.attachments = data.attachments.filter((att) => {
                  if (att.kind !== 'image') return true;
                  const stored = path.basename(att.url);
                  return shouldKeep(att.name, stored, att.url);
                });
                if (data.attachments.length === 0) delete data.attachments;
              }
            }
          }
        } else if (typeof item.content === 'string') {
          item.content = keepAttachmentNote(item.content, next);
          if (data && typeof data === 'object') data.text = next;
        } else {
          return false;
        }
        if (data && typeof data === 'object' && 'slashCommand' in data) {
          delete data.slashCommand;
        }
        if (data?.reply) {
          const quote = replyContext(data.reply);
          if (typeof item.content === 'string') item.content = quote + item.content;
          else if (item.content[0]?.type === 'text') item.content[0].text = quote + item.content[0].text;
        }
        return true;
      }, ctx)) ?? false
    );
  }

/**
 * 原子把排队中的用户消息撤出队列并返回完整可编辑载荷（文本、全部附件、引用回复、原队列前后锚点）。
 * 若已被放行或不存在，则原样拒绝，绝不覆盖前端输入框。
 *
 * **先写留底再撤出**（N1）：撤出之后这条消息不存在于任何持久状态里，只活在那个页面的输入框中；
 * 响应丢失 / 关页面 / 换设备就等于永久丢消息。留底（`app.queue-edit`）在同一个会话上串行写，
 * 保存 / 取消时由 `reinsertQueueItem` / `discardQueueEditDraft` 清掉。
 */
export async function beginEditQueueItem(
  state: ConversationQueueState,
  conversationId: string,
  submissionId: string,
  botId: string,
): Promise<BeginEditQueueItemResult> {
    return await state.promoteMutex.run(conversationId, async () => {
      // 上一条留底还没结清时，先把那条消息**无损**放回队列：另一次 begin-edit 不能把上一条编辑中的消息吃掉。
      const previous = await readQueueEditDraft(state.deps.harness, conversationId);
      if (previous && previous.submissionId !== String(submissionId)) {
        await releaseStaleQueueEditDraft(state, conversationId, previous);
      }

      const cid = conversationIdOf(conversationId);
      const inbox = await state.deps.harness().snapshot(InboxDoc, cid, ctx);
      const visibleItems = (inbox?.items ?? []).filter(
        (entry) =>
          entry &&
          typeof entry === 'object' &&
          'content' in entry &&
          !isHiddenInternalEntry(entry.entry as { kind?: unknown; data?: { wake?: unknown } } | undefined),
      );
      const idx = visibleItems.findIndex((entry) => String(entry.id) === String(submissionId));
      const numericId = Number(submissionId);
      if (idx < 0) {
        if (Number.isSafeInteger(numericId) && numericId > 0) {
          const handle = await state.deps.harness().submission(numericId as SubmissionId, ctx);
          const record = await handle?.status(ctx);
          if (record && (record.status === 'placed' || record.status === 'done')) {
            return { ok: false, reason: 'already_placed' };
          }
        }
        return { ok: false, reason: 'not_found' };
      }

      const target = visibleItems[idx]!;
      const kind = target.entry?.kind ?? 'app.chat';
      if (kind !== 'app.chat') {
        return { ok: false, reason: 'not_editable' };
      }

      const leadingIds = visibleItems.slice(0, idx).map((entry) => String(entry.id));
      const trailingIds = visibleItems.slice(idx + 1).map((entry) => String(entry.id));
      const text = queuedText(target as { content?: unknown; entry?: { data?: { text?: unknown } } });
      const attachments = queuedAllAttachments(
        botId,
        target as { content?: unknown; entry?: { data?: { attachments?: unknown } } },
      );
      const rawReply = (target.entry?.data as { reply?: unknown } | undefined)?.reply;
      const reply: MessageReply | undefined =
        rawReply &&
        typeof rawReply === 'object' &&
        typeof (rawReply as { entryId?: unknown }).entryId === 'string' &&
        typeof (rawReply as { preview?: unknown }).preview === 'string'
          ? {
              entryId: (rawReply as { entryId: string }).entryId,
              preview: (rawReply as { preview: string }).preview,
            }
          : undefined;
      const mode: 'steer' | 'followUp' = target.mode === 'steer' ? 'steer' : 'followUp';

      await writeQueueEditDraft(state.deps.harness, conversationId, {
        submissionId: String(submissionId),
        text,
        mode,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...(reply ? { reply } : {}),
        anchor: { leadingIds, trailingIds },
        // 原样快照：另一次 begin-edit 顶掉这份留底时靠它把这条消息放回队列，而不是让它消失。
        item: {
          content: (target as { content?: unknown }).content as JsonValue,
          ...(target.entry
            ? {
                entry: {
                  kind: String(target.entry.kind ?? 'app.chat'),
                  ...(target.entry.data !== undefined ? { data: target.entry.data as JsonValue } : {}),
                },
              }
            : {}),
        },
      });

      const withdrawn = await cancelQueueItem(state, conversationId, submissionId);
      if (!withdrawn) {
        // 撤出失败：留底跟着作废，否则会凭空多出一份“待恢复”的记录。
        await clearQueueEditDraft(state.deps.harness, conversationId);
        if (Number.isSafeInteger(numericId) && numericId > 0) {
          const handle = await state.deps.harness().submission(numericId as SubmissionId, ctx);
          const record = await handle?.status(ctx);
          if (record && (record.status === 'placed' || record.status === 'done')) {
            return { ok: false, reason: 'already_placed' };
          }
        }
        return { ok: false, reason: 'not_found' };
      }

      return {
        ok: true,
        item: {
          submissionId: String(submissionId),
          conversationId,
          text,
          mode,
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
          ...(reply ? { reply } : {}),
          anchor: { leadingIds, trailingIds },
        },
      };
    });
  }

/**
 * 另一条 begin-edit 顶掉旧留底时：把旧留底里那条消息放回队列（保住它），再清留底。
 *
 * 只能重交原样的 inbox 项；拿不到快照（更早版本写的留底）时至少留着文本让前端恢复，不静默丢。
 */
export async function releaseStaleQueueEditDraft(
  state: ConversationQueueState,
  conversationId: string,
  draft: QueueEditDraftDoc,
): Promise<void> {
    const stored = draft.item;
    if (stored && stored.content !== undefined) {
      const conversation = await state.deps.harness().conversation(conversationIdOf(conversationId), ctx);
      if (conversation) {
        try {
          // 走同一条「按锚点插回原位」的路径，而不是 submit 到队尾：它在编辑期间也可能被新消息挤到后面，
          // 用户看到的顺序不该因为「另一次编辑」而变。
          await insertEditedAtAnchor(
            state,
            conversation,
            conversationId,
            {
              content: stored.content as unknown as UserContent,
              entry: (stored.entry?.data ?? { author: 'user' }) as JsonValue,
              mode: draft.mode === 'steer' ? 'steer' : 'followUp',
            },
            { anchor: draft.anchor },
          );
        } catch (error) {
          log.warn(`requeueing a superseded queue-edit draft failed in ${conversationId}`, error);
        }
      }
    }
    await clearQueueEditDraft(state.deps.harness, conversationId);
  }

/**
 * 用户明确「不再放回队列」（保留在输入框 / 放弃）时清掉服务端留底（N1）。
 * 返回清之前有没有留底。
 */
export async function discardQueueEditDraft(state: ConversationQueueState, conversationId: string): Promise<boolean> {
    return await clearQueueEditDraft(state.deps.harness, conversationId);
  }

/**
 * 编辑完成后将消息按原队列锚点插回原位（把仍存活的后继条目暂时撤下并重放到后面）；
 * 若会话在编辑期间已变空闲且 `onlyIfBusy !== true`，则直接作为新消息开始运行。
 */
export async function reinsertQueueItem(
  state: ConversationQueueState,
  conversation: Conversation,
  conversationId: string,
  draft: {
      content: UserContent;
      entry: JsonValue;
      mode: 'steer' | 'followUp';
    },
  options: {
      anchor?: QueuedEditAnchor;
      onlyIfBusy?: boolean;
    } = {},
): Promise<ReinsertQueueItemResult> {
    return await state.promoteMutex.run(conversationId, () =>
      insertEditedAtAnchor(state, conversation, conversationId, draft, options),
    );
  }

/**
 * 按锚点插回原位（`reinsertQueueItem` 的实现）。调用方持有 `promoteMutex`：
 * 「顶掉上一份留底、把它放回队列」也要走同一条插入路径，不能自己 `submit` 到队尾。
 */
export async function insertEditedAtAnchor(
  state: ConversationQueueState,
  conversation: Conversation,
  conversationId: string,
  draft: {
      content: UserContent;
      entry: JsonValue;
      mode: 'steer' | 'followUp';
    },
  options: {
      anchor?: QueuedEditAnchor;
      onlyIfBusy?: boolean;
    } = {},
): Promise<ReinsertQueueItemResult> {
    const queued = await snapshotQueuedInputs(state, conversationId);
    // 「是否空闲」的唯一判据：没在跑 **并且** 队列是空的。队列里还有消息时会话并不空（底座会把它们
    // 一起放行、开一轮），前端也不能拿 `running` 自己预判（N7）。
    let runningAtCheck = false;
    if (options.onlyIfBusy) {
      const live = await state.deps.liveState(conversationId);
      if (!live.running && queued.length === 0) {
        return { ok: true, state: 'idle_rejected', conversationId };
      }
      runningAtCheck = live.running;
    }
    // `whenIdle: 'reject'` 只在「本来在跑」时留作竞态兜底（判定到提交之间 run 刚好结束 → 底座拒绝，
    // 上层照样弹空闲询问框）。若「不空闲」是靠队列里还有消息得出的，就不能带它：底座只把
    // `live.run !== undefined` 当 busy，会拿 `ConversationIdle` 拒绝一条平台自己刚批准的消息（N7 的根因）。
    const rejectIfIdle = options.onlyIfBusy === true && runningAtCheck;

    let splitIdx = -1;
    const anchor = options.anchor;
    if (anchor) {
      // 降级顺序（N3）：原后继之前 → 原前驱之后 → 队尾。
      // 原来就在队尾的消息（`trailingIds` 为空）不能因为锚点只剩前驱就落到队尾——编辑期间新到的消息
      // 会把它挤到后面，用户看到的是自己编辑完排到了刚发的消息之后。
      if (anchor.trailingIds.length > 0) {
        const trailingSet = new Set(anchor.trailingIds);
        splitIdx = queued.findIndex((item) => trailingSet.has(item.id));
      }
      if (splitIdx < 0 && anchor.leadingIds.length > 0) {
        const leadingSet = new Set(anchor.leadingIds);
        for (let i = queued.length - 1; i >= 0; i -= 1) {
          if (leadingSet.has(queued[i]!.id)) {
            splitIdx = i + 1;
            break;
          }
        }
      }
    }

    const toMove =
      splitIdx >= 0 && splitIdx < queued.length
        ? queued
            .slice(splitIdx)
            .filter(
              (item) =>
                !isHandoffRequest(item.requestId) &&
                !isPriorityAnswerItem(item) &&
                item.entry?.kind !== 'app.approval-resume',
            )
        : [];

    const leftover =
      toMove.length > 0 ? await withdrawCurrentInbox(state, conversation, conversationId, toMove) : [];

    let submission: Submission;
    try {
      submission = await conversation.submit(
        {
          type: 'input',
          content: draft.content,
          whenBusy: draft.mode,
          ...(rejectIfIdle ? { whenIdle: 'reject' as const } : {}),
          entry: { kind: 'app.chat', data: draft.entry },
        },
        ctx,
      );
    } catch (error) {
      if (leftover.length > 0) {
        await requeueWithdrawnTracked(state, conversation, leftover, ctx);
      }
      if (error instanceof ConversationIdle) {
        return { ok: true, state: 'idle_rejected', conversationId };
      }
      throw error;
    }

    const statusRecord = await submission.status(ctx);
    const reinsertState: 'queued' | 'started' = statusRecord.status === 'queued' ? 'queued' : 'started';
    // 消息已经回到队列（或已开跑）：留底到此为止，否则重开会话会把它再恢复一份出来（N1）。
    await clearQueueEditDraft(state.deps.harness, conversationId);
    if (leftover.length > 0) {
      await requeueWithdrawnTracked(state, conversation, leftover, ctx);
    }

    return {
      ok: true,
      state: reinsertState,
      conversationId,
      submissionId: String(submission.id),
      mode: draft.mode,
    };
  }
