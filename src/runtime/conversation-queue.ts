import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { ConversationIdle, InboxDoc } from '@earendil-works/pi-durable';
import type {
  Conversation,
  Harness,
  Submission,
  SubmissionId,
} from '@earendil-works/pi-durable';
import { ATTACHMENT_GUIDE_TEXT, ATTACHMENT_NOTE_MARK, displayMessage } from '../media/inbound-attachments.js';
import type { UserContent } from '../media/inbound-attachments.js';
import type { BoardTask } from '../domain/types.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import { isHiddenInternalEntry, QUEUED_FILE_LINE, queuedAllAttachments } from './live-view.js';
import { queuedText } from './live-view-tombstones.js';
import type { LiveStateView, ThreadAttachment } from './live-view.js';
import { replyContext } from './message-reply.js';
import type {
  BeginEditQueueItemResult,
  MessageReply,
  QueuedEditAnchor,
  ReinsertQueueItemResult,
} from '../contracts/thread.js';
import { isHandoffRequest } from './work-ids.js';
import { clearQueueEditDraft, readQueueEditDraft, writeQueueEditDraft } from './queue-edit-draft.js';
import type { QueueEditDraftDoc } from '../domain/docs.js';
import { createLogger } from '../log.js';

const ctx: Context = BACKGROUND_CONTEXT;
const log = createLogger('conversation-queue');

/**
 * One input waiting in a conversation's queue, snapshotted before an abort so it can be put back afterwards
 * (D118). `requestId` is what tells a hand-off (closed by the abort) from a message (replayed).
 */
export interface QueuedInput {
  id: string;
  mode: 'steer' | 'followUp';
  content: UserContent;
  entry?: { kind: string; data?: unknown };
  requestId?: string;
}

export interface ConversationQueueDeps {
  harness: () => Harness;
  liveState: (conversationId: string) => Promise<LiveStateView>;
  releaseApprovals: (conversationId: string) => void;
  queuedHandoffs: (conversationId: string) => Promise<Array<{ row: BoardTask; submissionId: number }>>;
  markInterruptedHandoffs: (pending: Array<{ row: BoardTask; submissionId: number }>) => Promise<BoardTask[]>;
  /** 停止 → 恢复被撤回的排队回执（D258）：由 `ReceiptOutbox.recoverWithdrawn` 接管。 */
  recoverWithdrawnReceipt?: (requestId: string) => Promise<'handled' | 'not_receipt'>;
  /**
   * 撤回意图（#512-1）：Stop 在 abort **之前**把「这条排队回执即将被撤回」写进账本。
   * 只写意图不作判定——巡检/恢复永远以底座记录为准，所以提前写也安全（记录还在排队就清掉标记）。
   */
  markWithdrawnReceipt?: (requestId: string) => void;
  /** abort 之后，把没被真正撤掉的（这一刻已经跑起来 / 已落地）意图撤掉。 */
  clearWithdrawnReceipt?: (requestId: string) => void;
}

/** 卡片答案 / 凭据回执 / 审批恢复：已在队内、排在旧队列之前时不应再整队撤一遍（D259）。 */
export const PRIORITY_ANSWER_ENTRY_KINDS = new Set([
  'app.work-answer',
  'app.secret-answer',
  'app.approval-resume',
]);

export function isPriorityAnswerItem(item: QueuedInput): boolean {
  return PRIORITY_ANSWER_ENTRY_KINDS.has(item.entry?.kind ?? '');
}

/** 用来认出「弹卡时已经在 inbox 里」的那批条目（重交后 id 会变，内容与 requestId 不变）。 */
export function queuedItemFingerprint(item: QueuedInput): string {
  return JSON.stringify({
    kind: item.entry?.kind ?? 'app.chat',
    requestId: item.requestId ?? '',
    content: item.content,
  });
}

export type WithdrawPredicate = (item: QueuedInput) => boolean;

/** 同一会话上的撤队重交串行执行，避免并发 snapshot / abort / 重交打乱或丢掉 inbox。 */
class ConversationMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(conversationId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(conversationId, current);
    try {
      await prev;
    } catch {
      // 上一段自己的错误由它的调用方处理，不堵住后续。
    }
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(conversationId) === current) this.tails.delete(conversationId);
    }
  }
}

export interface QueueImageFilterOptions {
  removeImageNames?: string[];
  removeImageUrls?: string[];
  keepImageUrls?: string[];
}

function matchesQueuedImageUrl(candidates: readonly string[], storedName: string, url?: string): boolean {
  const encodedStoredName = storedName ? encodeURIComponent(storedName) : "";
  return candidates.some(
    (u) =>
      (url && u === url) ||
      (storedName && ((encodedStoredName && u.includes(encodedStoredName)) || u.includes(storedName))),
  );
}

/** Decide whether a queued image attachment survives an edit operation. */
export function shouldKeepQueuedImage(
  name: string,
  storedName: string,
  url?: string,
  options?: QueueImageFilterOptions,
): boolean {
  if (options?.removeImageNames?.includes(name)) return false;
  if (options?.removeImageUrls && matchesQueuedImageUrl(options.removeImageUrls, storedName, url)) {
    return false;
  }
  if (options?.keepImageUrls && !matchesQueuedImageUrl(options.keepImageUrls, storedName, url)) {
    return false;
  }
  return true;
}

/** 会话队列操作（steer / interrupt / edit / cancel）与 abort 后的队列恢复（D118）。 */
export class ConversationQueue {
  private readonly promoteMutex = new ConversationMutex();

  /**
   * 正在执行 `interruptQueueItem`（abort 旧 run → 重投目标消息）的会话计数。
   * 在 abort 已落盘、目标消息尚未重投进队列的瞬时窗口内，让 `conversationBusy` 保持为真，
   * 防止 `app.work` 的 `settleAssignmentRun` / `runSubagent` 误判会话空闲而提前结束任务。
   */
  private readonly activeInterrupts = new Map<string, number>();

  /** 正在执行「abort → 队列撤回恢复」的会话计数：保护窗口内巡检跳过该会话，防止并发误判 exhausted（D258）。 */
  private readonly activeRecoveries = new Map<string, number>();

  constructor(private readonly deps: ConversationQueueDeps) {}

  isInterrupting(conversationId: string): boolean {
    return (this.activeInterrupts.get(conversationId) ?? 0) > 0;
  }

  isRecovering(conversationId: string): boolean {
    return (this.activeRecoveries.get(conversationId) ?? 0) > 0;
  }

  async runWithRecovery<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    this.bumpRecovery(conversationId, 1);
    try {
      return await fn();
    } finally {
      this.bumpRecovery(conversationId, -1);
    }
  }

  private bumpInterrupt(conversationId: string, delta: 1 | -1): void {
    const next = (this.activeInterrupts.get(conversationId) ?? 0) + delta;
    if (next <= 0) this.activeInterrupts.delete(conversationId);
    else this.activeInterrupts.set(conversationId, next);
  }

  private bumpRecovery(conversationId: string, delta: 1 | -1): void {
    const next = (this.activeRecoveries.get(conversationId) ?? 0) + delta;
    if (next <= 0) this.activeRecoveries.delete(conversationId);
    else this.activeRecoveries.set(conversationId, next);
  }

  /** The queued inputs abort is about to drop, including image parts a text-only copy would lose. */
  async snapshotQueuedInputs(conversationId: string): Promise<QueuedInput[]> {
    const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return [];
    const watch = await conversation.watch(ctx);
    let items: Array<{ id?: number; mode?: string; content?: UserContent; entry?: { kind: string; data?: unknown } }>;
    try {
      const inbox = watch.value.docs['pi.inbox'] as { items?: typeof items } | undefined;
      items = inbox?.items ?? [];
    } finally {
      await watch.stop();
    }
    // The request id lives on the submission, not on the inbox item (an inbox item is `{ id, mode, content,
    // entry }`), so one inspection maps every queued item. Only the caller decides what it means.
    const inspection = await this.deps.harness().inspect(ctx);
    const requestIdOf = new Map(inspection.submissions.map((submission) => [String(submission.id), submission.requestId]));
    return items
      .filter((item) => item && item.content !== undefined && item.id !== undefined)
      .map((item) => ({
        id: String(item.id),
        mode: item.mode === 'steer' ? 'steer' as const : 'followUp' as const,
        content: item.content as UserContent,
        entry: item.entry,
        requestId: requestIdOf.get(String(item.id)),
      }));
  }

  /**
   * Which of the snapshotted items the abort actually dropped: `unanswered` with reason `aborted`.
   *
   * Ground truth per item instead of a `live.running` guess, so nothing is replayed twice: an item still `queued`
   * was never withdrawn and must stay where it is.
   */
  async withdrawnQueuedItems<T extends { id: string }>(items: T[]): Promise<T[]> {
    const dropped: T[] = [];
    for (const item of items) {
      // `Harness.submission(id)` hands back an awaitable handle (`Tx` has no by-id read; it only has the
      // request-key lookup). A conversation's inbox is short, so one call per item is fine.
      const handle = await this.deps.harness().submission(Number(item.id) as SubmissionId, ctx);
      const record = await handle?.status(ctx);
      if (record?.type === 'input' && record.status === 'unanswered' && record.reason === 'aborted') dropped.push(item);
    }
    return dropped;
  }

  /**
   * Stop the conversation and put back everything the abort dropped that still has to arrive (D118).
   *
   * `Conversation.abort()` withdraws **every** queued input, not just the running round, so an abort that only
   * calls it silently eats queued messages — a finished task's reply, a `message_task` instruction, a
   * `send_message`, the user's own text. Both abort entry points (`sendUserMessage` interrupt mode and the stop
   * button's `abortThread`) go through here, and each replays the result with `requeueWithdrawn`. A queued
   * hand-off is the one exception: it is closed by `markInterruptedHandoffs` (D42), never replayed as text.
   *
   * Nothing is dropped when the conversation is idle: a stop button pressed on an idle dm must not withdraw
   * whatever the queue happens to hold.
   *
   * @returns `withdrawn` in queue order, so the caller decides what goes back first (the interrupting text does).
   */
  async abortWithQueueRecovery(
    conversation: Conversation,
    conversationId: string,
    options: { queued?: QueuedInput[] } = {},
  ): Promise<{ interrupted: BoardTask[]; withdrawn: QueuedInput[] }> {
    const live = await this.deps.liveState(conversationId);
    // Snapshot whatever is queued; which items were actually dropped is read back after the abort, per item.
    const queued = options.queued ?? (await this.snapshotQueuedInputs(conversationId));
    // 撤回意图先落库（#512-1），**在 abort 之前**（仅当会话正在跑、确实将调 `abort()` 时）：`isConversationRecovering`
    // 只是进程内计数，Stop 撤掉排队提交之后、恢复意图（`recoverWithdrawn`）跑起来之前进程退出，重启的巡检就只看得到
    // 「一条死提交 + 早已超时」，于是判死并彻底退出扫描——回执就此永久丢失。提前写不会误重交：账本只把这一列当
    // **意图**，真值永远读底座。
    if (live.running) {
      for (const item of queued) {
        if (item.requestId !== undefined && item.requestId !== '') this.deps.markWithdrawnReceipt?.(item.requestId);
      }
    }
    // Which hand-offs are only *queued* has to be recorded before the abort: afterwards a withdrawn queued
    // hand-off and an aborted in-flight one both read `unanswered` / `aborted`.
    const pendingHandoffs = await this.deps.queuedHandoffs(conversationId);
    const stopping = live.running ? conversation.abort(ctx) : Promise.resolve();
    // Deferred approvals persist while idle too, so aborting releases any pending prompts for this conversation.
    this.deps.releaseApprovals(conversationId);
    await stopping;
    const interrupted = await this.deps.markInterruptedHandoffs(pendingHandoffs);
    const withdrawn = await this.withdrawnQueuedItems(queued);
    // 没被真正撤掉的（这一瞬间已经跑起来 / 已经落地）：意图作废，一切照常。
    for (const item of queued) {
      if (item.requestId === undefined || item.requestId === '') continue;
      if (withdrawn.includes(item)) continue;
      this.deps.clearWithdrawnReceipt?.(item.requestId);
    }
    return { interrupted, withdrawn };
  }

  /**
   * Put withdrawn queued inputs back in the order given, keeping images, mode and the entry that carries their
   * author/text. Hand-offs are skipped by design: their board row already says "撤回，任务未执行" (D42).
   *
   * A queued **receipt copy** goes back under an id derived from the receipt (`receipt-copy:<workId>:<token>`, #502)
   * and that id is registered on the receipt's ledger row: the sweep can then tell "a copy is still queued, wait"
   * from "the receipt is dead, give up and clear the copies". The receipt's own id cannot be reused — see
   * {@link QueuedReceiptCopyPorts}.
   *
   * `progress` (停全部) counts how many user messages made it back and whether one of them failed halfway: the
   * withdrawn list only exists in memory, so the caller has to be told rather than left guessing (§4). Without it
   * the behaviour is unchanged — an error propagates, as it always did.
   */
  async requeueWithdrawn(
    conversation: Conversation,
    items: QueuedInput[],
    context: Context,
    progress?: { requeuedUserMessages: number; requeueFailed: boolean },
  ): Promise<void> {
    for (const item of items) {
      if (isHandoffRequest(item.requestId)) continue;
      // 审批恢复（`app.approval-resume`）在这里**无条件**丢掉，包括「用户已经批准、但这一轮还来不及消费」的那条。
      // `abortWithQueueRecovery` 先调 `releaseApprovals`（未决审批置 `denied`、`status='allowed' AND consumed_at
      // IS NULL` 的 grant 一并置已消费）再 `abort()`，所以重放它等于拿被吊销的授权去叫醒一个刚被停下的会话。
      // 取舍：用户按了停止就是要停，宁可下次遇到同样的调用重新弹一次审批，也不在停止之后悄悄补跑一条他自己
      // 叫停的工具调用；授权行本身没有遗留（`releaseApprovals` 已经把它们消费掉），所以这里不需要额外清理。
      if (item.entry?.kind === 'app.approval-resume') continue;
      if (isEmptyContent(item.content)) continue;
      await this.submitRequeued(conversation, item, item.mode, context);
      if (progress && (item.entry?.kind ?? 'app.chat') === 'app.chat') progress.requeuedUserMessages += 1;
    }
  }

  /**
   * 把一条被撤掉的排队项放回队列。若该项是 Outbox 管理的回执提交，交由 `recoverWithdrawnReceipt` 原子推进并重交（D258）；
   * 否则按原 mode/content 放回队列。
   */
  private async submitRequeued(
    conversation: Conversation,
    item: QueuedInput,
    whenBusy: 'steer' | 'followUp',
    context: Context,
  ): Promise<void> {
    if (item.requestId && this.deps.recoverWithdrawnReceipt) {
      const outcome = await this.deps.recoverWithdrawnReceipt(item.requestId);
      if (outcome === 'handled') return;
    }
    await conversation.submit(
      {
        type: 'input',
        content: item.content,
        whenBusy,
        entry: {
          kind: item.entry?.kind ?? 'app.chat',
          data: (item.entry?.data ?? { author: 'user' }) as JsonValue,
        },
      },
      context,
    );
  }

  /** Queued `app.chat` inputs — the user's own messages. Hand-offs, replies and `message_task` are not counted. */
  async queuedUserMessageCount(conversationId: string): Promise<number> {
    const queued = await this.snapshotQueuedInputs(conversationId);
    return queued.filter((item) => (item.entry?.kind ?? 'app.chat') === 'app.chat').length;
  }

  /**
   * Say in the conversation itself that an abort dropped queued hand-offs — visible where the user is looking,
   * and to the model on its next turn. An interrupt must never remove work silently.
   */
  async noteInterruptedHandoffs(
    conversation: Conversation,
    interrupted: BoardTask[],
    context: Context,
  ): Promise<void> {
    if (interrupted.length === 0) return;
    await conversation.submit(
      {
        type: 'write',
        entry: {
          kind: 'app.note',
          data: {
            text: `用户打断：${interrupted.length} 个排队中的派发已被撤回，任务未执行（需要的话请重新派发）：${interrupted
              .map((task) => `#${task.id}「${task.title}」`)
              .join('、')}`,
            level: 'warn',
            at: Date.now(),
          },
        },
      },
      context,
    );
  }

  async steerQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    const cid = conversationIdOf(conversationId);
    return (
      (await this.deps.harness().commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, cid);
        const item = inbox.items.find((i: any) => String(i.id) === String(submissionId));
        if (item && 'mode' in item) {
          item.mode = 'steer';
          return true;
        }
        return false;
      }, ctx)) ?? false
    );
  }

  /**
   * Interrupt the current in-flight run and move this queued item to be executed immediately,
   * keeping all other queued inputs in their original order behind it.
   */
  async interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    const cid = conversationIdOf(conversationId);
    const conversation = await this.deps.harness().conversation(cid, ctx);
    if (!conversation) return false;

    const queued = await this.snapshotQueuedInputs(conversationId);
    const target = queued.find((item) => String(item.id) === String(submissionId));
    if (!target) return false;

    // Same abort + recovery as every other stop path (D118): the queue snapshot above is reused so the target
    // is found in the same id space that gets withdrawn.
    this.bumpInterrupt(conversationId, 1);
    try {
      return await this.runWithRecovery(conversationId, async () => {
        const { interrupted, withdrawn } = await this.abortWithQueueRecovery(conversation, conversationId, { queued });

        const targetWithdrawn = withdrawn.find((item) => String(item.id) === String(submissionId));
        if (!targetWithdrawn) {
          // Target was not withdrawn (e.g. already placed or completed): put the others back where they were.
          await this.requeueWithdrawn(conversation, withdrawn, ctx);
          await this.noteInterruptedHandoffs(conversation, interrupted, ctx);
          return false;
        }

        // Submit target item first so it executes immediately as a followUp
        await this.submitRequeued(conversation, targetWithdrawn, 'followUp', ctx);

        // Replay remaining withdrawn items behind the target
        await this.requeueWithdrawn(
          conversation,
          withdrawn.filter((item) => String(item.id) !== String(submissionId)),
          ctx,
        );

        await this.noteInterruptedHandoffs(conversation, interrupted, ctx);
        return true;
      });
    } finally {
      this.bumpInterrupt(conversationId, -1);
    }
  }

  /** Rewrite a queued input that has not been placed yet. Placed entries stay immutable. */
  async editQueueItem(
    conversationId: string,
    submissionId: string,
    text: string,
    options?: { removeImageNames?: string[]; removeImageUrls?: string[]; keepImageUrls?: string[] },
  ): Promise<boolean> {
    const next = text.trim();
    if (!next) return false;
    const cid = conversationIdOf(conversationId);
    return (
      (await this.deps.harness().commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, cid);
        const item = inbox.items.find((entry: { id: unknown }) => String(entry.id) === String(submissionId));
        if (!item || !('content' in item)) return false;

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
  async beginEditQueueItem(
    conversationId: string,
    submissionId: string,
    botId: string,
  ): Promise<BeginEditQueueItemResult> {
    return await this.promoteMutex.run(conversationId, async () => {
      // 上一条留底还没结清时，先把那条消息**无损**放回队列：另一次 begin-edit 不能把上一条编辑中的消息吃掉。
      const previous = await readQueueEditDraft(this.deps.harness, conversationId);
      if (previous && previous.submissionId !== String(submissionId)) {
        await this.releaseStaleQueueEditDraft(conversationId, previous);
      }

      const cid = conversationIdOf(conversationId);
      const inbox = await this.deps.harness().snapshot(InboxDoc, cid, ctx);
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
          const handle = await this.deps.harness().submission(numericId as SubmissionId, ctx);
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

      await writeQueueEditDraft(this.deps.harness, conversationId, {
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

      const withdrawn = await this.cancelQueueItem(conversationId, submissionId);
      if (!withdrawn) {
        // 撤出失败：留底跟着作废，否则会凭空多出一份“待恢复”的记录。
        await clearQueueEditDraft(this.deps.harness, conversationId);
        if (Number.isSafeInteger(numericId) && numericId > 0) {
          const handle = await this.deps.harness().submission(numericId as SubmissionId, ctx);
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
  private async releaseStaleQueueEditDraft(
    conversationId: string,
    draft: QueueEditDraftDoc,
  ): Promise<void> {
    const stored = draft.item;
    if (stored && stored.content !== undefined) {
      const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
      if (conversation) {
        try {
          // 走同一条「按锚点插回原位」的路径，而不是 submit 到队尾：它在编辑期间也可能被新消息挤到后面，
          // 用户看到的顺序不该因为「另一次编辑」而变。
          await this.insertEditedAtAnchor(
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
    await clearQueueEditDraft(this.deps.harness, conversationId);
  }

  /**
   * 用户明确「不再放回队列」（保留在输入框 / 放弃）时清掉服务端留底（N1）。
   * 返回清之前有没有留底。
   */
  async discardQueueEditDraft(conversationId: string): Promise<boolean> {
    return await clearQueueEditDraft(this.deps.harness, conversationId);
  }

  /**
   * 编辑完成后将消息按原队列锚点插回原位（把仍存活的后继条目暂时撤下并重放到后面）；
   * 若会话在编辑期间已变空闲且 `onlyIfBusy !== true`，则直接作为新消息开始运行。
   */
  async reinsertQueueItem(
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
    return await this.promoteMutex.run(conversationId, () =>
      this.insertEditedAtAnchor(conversation, conversationId, draft, options),
    );
  }

  /**
   * 按锚点插回原位（`reinsertQueueItem` 的实现）。调用方持有 `promoteMutex`：
   * 「顶掉上一份留底、把它放回队列」也要走同一条插入路径，不能自己 `submit` 到队尾。
   */
  private async insertEditedAtAnchor(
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
    const queued = await this.snapshotQueuedInputs(conversationId);
    // 「是否空闲」的唯一判据：没在跑 **并且** 队列是空的。队列里还有消息时会话并不空（底座会把它们
    // 一起放行、开一轮），前端也不能拿 `running` 自己预判（N7）。
    let runningAtCheck = false;
    if (options.onlyIfBusy) {
      const live = await this.deps.liveState(conversationId);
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
      toMove.length > 0 ? await this.withdrawCurrentInbox(conversation, conversationId, toMove) : [];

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
        await this.requeueWithdrawnTracked(conversation, leftover, ctx);
      }
      if (error instanceof ConversationIdle) {
        return { ok: true, state: 'idle_rejected', conversationId };
      }
      throw error;
    }

    const statusRecord = await submission.status(ctx);
    const state: 'queued' | 'started' = statusRecord.status === 'queued' ? 'queued' : 'started';
    // 消息已经回到队列（或已开跑）：留底到此为止，否则重开会话会把它再恢复一份出来（N1）。
    await clearQueueEditDraft(this.deps.harness, conversationId);
    if (leftover.length > 0) {
      await this.requeueWithdrawnTracked(conversation, leftover, ctx);
    }

    return {
      ok: true,
      state,
      conversationId,
      submissionId: String(submission.id),
      mode: draft.mode,
    };
  }

  async cancelQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    const cid = conversationIdOf(conversationId);
    const numericId = Number(submissionId);
    if (Number.isSafeInteger(numericId) && numericId > 0) {
      // 真实 submission 先走 abortSubmission：同事务结算为 unanswered 并从 InboxDoc 移出；
      // 若已被放置或结算，拒绝假成功；仅测试夹具直接写 InboxDoc 时才回退下面的 splice。
      const outcome = await this.deps.harness().abortSubmission(numericId as SubmissionId, ctx, cid);
      if (outcome === 'aborted') return true;
      if (outcome === 'already_placed' || outcome === 'settled') return false;
    }
    return (
      (await this.deps.harness().commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, cid);
        const idx = inbox.items.findIndex((i: any) => String(i.id) === String(submissionId));
        if (idx >= 0) {
          inbox.items.splice(idx, 1);
          return true;
        }
        return false;
      }, ctx)) ?? false
    );
  }

  /**
   * D259：在会话仍被卡片 hold 住时，先撤掉当前 inbox 里需要让路的 followUp，提交优先 input，再按原序放回。
   * 底座按 submission id 顺序 place，所以必须重交，不能只调换数组位置。
   * 已在队内的优先答案默认不撤（后答不得把先答整队撤一遍导致颠倒）。
   * 不走 `abortWithQueueRecovery`：那会 `conversation.abort()` 拆掉 hold，还会 `releaseApprovals`。
   */
  async promoteThenSubmit(
    conversation: Conversation,
    conversationId: string,
    submitPriority: () => Promise<void>,
    options: { shouldWithdraw?: WithdrawPredicate } = {},
  ): Promise<void> {
    await this.promoteMutex.run(conversationId, async () => {
      const queued = await this.snapshotQueuedInputs(conversationId);
      const shouldWithdraw = options.shouldWithdraw ?? ((item) => !isPriorityAnswerItem(item));
      const toWithdraw = queued.filter((item) => shouldWithdraw(item) && !isHandoffRequest(item.requestId));
      const leftover = toWithdraw.length > 0 ? await this.withdrawCurrentInbox(conversation, conversationId, toWithdraw) : [];
      let submitError: unknown;
      try {
        await submitPriority();
      } catch (error) {
        submitError = error;
      }
      try {
        await this.requeueWithdrawnTracked(conversation, leftover, ctx);
      } catch (requeueError) {
        if (submitError === undefined) submitError = requeueError;
        else log.warn(`requeue after promote failed in ${conversationId}`, requeueError);
      }
      if (submitError !== undefined) throw submitError;
    });
  }

  /**
   * D259 / D239：把已经在 inbox 里的那条提交提到「已在队内的优先答案」之后、旧队列之前。
   * 若它已经在目标位置，不撤队。
   */
  async promoteExistingSubmission(
    conversation: Conversation,
    conversationId: string,
    submissionId: string,
    options: { shouldWithdraw?: WithdrawPredicate } = {},
  ): Promise<void> {
    await this.promoteMutex.run(conversationId, async () => {
      const queued = await this.snapshotQueuedInputs(conversationId);
      const priority = queued.find((item) => String(item.id) === String(submissionId));
      if (!priority) return;
      const shouldWithdraw = options.shouldWithdraw ?? ((item) => !isPriorityAnswerItem(item));
      const keep = queued.filter((item) => String(item.id) !== String(submissionId) && !shouldWithdraw(item));
      const desiredIndex = keep.length;
      const currentIndex = queued.findIndex((item) => String(item.id) === String(submissionId));
      if (currentIndex === desiredIndex) return;
      // The user message is already accepted. Leave its submission intact; only older background items need new ids.
      const toWithdraw = queued.filter(
        (item) => String(item.id) !== String(submissionId) && shouldWithdraw(item) && !isHandoffRequest(item.requestId),
      );
      const leftover = toWithdraw.length > 0 ? await this.withdrawCurrentInbox(conversation, conversationId, toWithdraw) : [];
      let submitError: unknown;
      try {
        await this.requeueWithdrawnTracked(conversation, leftover, ctx);
      } catch (error) {
        submitError = error;
        try {
          await this.requeueWithdrawnTracked(conversation, leftover, ctx);
        } catch (requeueError) {
          log.warn(`requeue after promote failed in ${conversationId}`, requeueError);
        }
      }
      if (submitError !== undefined) throw submitError;
    });
  }

  /**
   * 只 abort 指定的 inbox 条目，不 abort 整个会话。
   * 带 requestId 的条目在 abort 前写撤回意图、abort 后对未被真正撤回的条目清掉意图（D258 / #512-1）。
   * 整段包在 `runWithRecovery` 里，避免巡检在崩溃窗口把回执判死。
   */
  private async withdrawCurrentInbox(conversation: Conversation, conversationId: string, items: QueuedInput[]): Promise<QueuedInput[]> {
    if (items.length === 0) return [];
    return this.runWithRecovery(conversationId, async () => {
      const cid = conversationIdOf(conversationId);
      for (const item of items) {
        if (item.requestId !== undefined && item.requestId !== '') this.deps.markWithdrawnReceipt?.(item.requestId);
      }
      let abortError: unknown;
      try {
        for (const item of items) {
          const numericId = Number(item.id);
          if (!Number.isSafeInteger(numericId) || numericId <= 0) continue;
          await this.deps.harness().abortSubmission(numericId as SubmissionId, ctx, cid);
        }
      } catch (error) {
        abortError = error;
      }
      const withdrawn = await this.withdrawnQueuedItems(items);
      for (const item of items) {
        if (item.requestId === undefined || item.requestId === '') continue;
        if (withdrawn.includes(item)) continue;
        this.deps.clearWithdrawnReceipt?.(item.requestId);
      }
      if (abortError !== undefined) {
        try {
          await this.requeueWithdrawnTracked(conversation, withdrawn, ctx);
        } catch (error) {
          log.warn(`requeue after partial withdrawal failed in ${conversationId}`, error);
        }
        throw abortError;
      }
      return withdrawn;
    });
  }

  /**
   * 按序重交；每成功一条就从 `items` 里去掉，失败时调用方仍拿得到还没放回的条目。
   */
  private async requeueWithdrawnTracked(
    conversation: Conversation,
    items: QueuedInput[],
    context: Context,
  ): Promise<void> {
    while (items.length > 0) {
      const item = items[0]!;
      if (isHandoffRequest(item.requestId) || isEmptyContent(item.content)) {
        items.shift();
        continue;
      }
      await this.submitRequeued(conversation, item, item.mode, context);
      items.shift();
    }
  }
}

function isEmptyContent(content: UserContent): boolean {
  if (typeof content === 'string') return content.trim().length === 0;
  return content.length === 0;
}

/** The bubble shows the short text. The path note after the mark stays for the model. */
function keepAttachmentNote(current: string, next: string): string {
  const at = current.indexOf(ATTACHMENT_NOTE_MARK);
  if (at < 0) return next;
  return `${next}${current.slice(at)}`;
}
