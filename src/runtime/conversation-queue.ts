import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { InboxDoc } from '@earendil-works/pi-durable';
import type {
  Conversation,
  Harness,
  SubmissionId,
} from '@earendil-works/pi-durable';
import { ATTACHMENT_GUIDE_TEXT, ATTACHMENT_NOTE_MARK, displayMessage } from '../media/inbound-attachments.js';
import type { UserContent } from '../media/inbound-attachments.js';
import type { BoardTask } from '../domain/types.js';
import { conversationIdOf } from './ids.js';
import { QUEUED_FILE_LINE } from './live-view.js';
import type { LiveStateView, ThreadAttachment } from './live-view.js';
import { replyContext } from './message-reply.js';
import type { MessageReply } from '../contracts/thread.js';
import { createLogger } from '../log.js';
import { isHandoffRequest } from './work-ids.js';

const log = createLogger('conversation');
const ctx: Context = BACKGROUND_CONTEXT;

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

/**
 * 「停止 → 重新入队」的一条回执副本（#502）。由接线方提供（它手里有账本）：
 *
 * - `requestIdOf`：这一行还归账本追（`required` / `exhausted` 且没盖章）→ 这次重投要用的 id
 *   （`receipt-copy:<workId>:<token>`）；不是回执 / 已经送达 / 不归账本管 → `undefined`（当普通消息重投）。
 * - `record`：提交成功之后把这个 id 记到那一行的账本上（`meta.receipt_copies`），巡检据此知道「还有一条活着」。
 *
 * 为何不能沿用原 requestId：底座把 request id 当幂等键，已知的 id 直接交回第一条（含已撤的，D42）——
 * 重投会被吞掉，副本根本进不了 inbox，回执就真丢了。
 */
export interface QueuedReceiptCopyPorts {
  requestIdOf(input: { workId: string; token: string }): string | undefined;
  record(input: { workId: string; requestId: string }): void;
}

export interface ConversationQueueDeps {
  harness: () => Harness;
  liveState: (conversationId: string) => Promise<LiveStateView>;
  releaseApprovals: (conversationId: string) => void;
  queuedHandoffs: (conversationId: string) => Promise<Array<{ row: BoardTask; submissionId: number }>>;
  markInterruptedHandoffs: (pending: Array<{ row: BoardTask; submissionId: number }>) => Promise<BoardTask[]>;
  /** 回执副本的账本口；测试用假实现时可以不给。 */
  receiptCopies?: QueuedReceiptCopyPorts;
}

/** 会话队列操作（steer / interrupt / edit / cancel）与 abort 后的队列恢复（D118）。 */
export class ConversationQueue {
  /**
   * 正在执行 `interruptQueueItem`（abort 旧 run → 重投目标消息）的会话计数。
   * 在 abort 已落盘、目标消息尚未重投进队列的瞬时窗口内，让 `conversationBusy` 保持为真，
   * 防止 `app.work` 的 `settleAssignmentRun` / `runSubagent` 误判会话空闲而提前结束任务。
   */
  private readonly activeInterrupts = new Map<string, number>();

  constructor(private readonly deps: ConversationQueueDeps) {}

  isInterrupting(conversationId: string): boolean {
    return (this.activeInterrupts.get(conversationId) ?? 0) > 0;
  }

  private bumpInterrupt(conversationId: string, delta: 1 | -1): void {
    const next = (this.activeInterrupts.get(conversationId) ?? 0) + delta;
    if (next <= 0) this.activeInterrupts.delete(conversationId);
    else this.activeInterrupts.set(conversationId, next);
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
    // Which hand-offs are only *queued* has to be recorded before the abort: afterwards a withdrawn queued
    // hand-off and an aborted in-flight one both read `unanswered` / `aborted`.
    const pendingHandoffs = await this.deps.queuedHandoffs(conversationId);
    const stopping = live.running ? conversation.abort(ctx) : Promise.resolve();
    // Deferred approvals persist while idle too, so aborting releases any pending prompts for this conversation.
    this.deps.releaseApprovals(conversationId);
    await stopping;
    const interrupted = await this.deps.markInterruptedHandoffs(pendingHandoffs);
    return { interrupted, withdrawn: await this.withdrawnQueuedItems(queued) };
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
      if (isEmptyContent(item.content)) continue;
      await this.submitRequeued(conversation, item, item.mode, context);
      if (progress && (item.entry?.kind ?? 'app.chat') === 'app.chat') progress.requeuedUserMessages += 1;
    }
  }

  /**
   * 把一条被撤掉的排队项放回队列。回执副本带上与那一行同源的 id 并记进账本（#502）：少了这一步，巡检只看得见
   * 已经被撤掉的原 id，就会把这一行判死、顺手把副本清掉——一份实际还能送达的回执就这么没了。
   */
  private async submitRequeued(
    conversation: Conversation,
    item: QueuedInput,
    whenBusy: 'steer' | 'followUp',
    context: Context,
  ): Promise<void> {
    const copy = this.receiptCopyOf(item);
    // 先把副本登记进账本，**再**把它放回队列（#506）：反过来的话，巡检在登记之前拍下的旧快照仍然会按旧状态放弃，
    // 顺手把刚入队的这条副本清掉。正着写最坏只留下一个「账本记着、底座里没有」的副本 id：它没有记录，既不挡放弃，
    // 也不会被当成排队中的那一条。
    if (copy !== undefined) {
      try {
        this.deps.receiptCopies?.record({ workId: copy.workId, requestId: copy.requestId });
      } catch (error) {
        log.warn(`recording the requeued receipt copy for ${copy.workId} failed`, error);
      }
    }
    await conversation.submit(
      {
        type: 'input',
        content: item.content,
        whenBusy,
        ...(copy === undefined ? {} : { requestId: copy.requestId }),
        entry: {
          kind: item.entry?.kind ?? 'app.chat',
          data: (item.entry?.data ?? { author: 'user' }) as JsonValue,
        },
      },
      context,
    );
  }

  /**
   * 这一条排队项是不是「一条回执的副本」：`app.bot-message`，且 `entry.data.taskId`（批是 `batch.items[0].workId`）
   * 指向一行还归账本追的回执。是 → 这次重投要用的 id。
   */
  private receiptCopyOf(item: QueuedInput): { workId: string; requestId: string } | undefined {
    const ports = this.deps.receiptCopies;
    if (ports === undefined) return undefined;
    if (item.entry?.kind !== 'app.bot-message') return undefined;
    const workId = workIdOfBotMessage(item.entry.data);
    if (workId === undefined) return undefined;
    const requestId = ports.requestIdOf({ workId, token: item.id });
    return requestId === undefined ? undefined : { workId, requestId };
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

        const shouldKeep = (name: string, storedName: string, url?: string): boolean => {
          if (options?.removeImageNames && options.removeImageNames.includes(name)) {
            return false;
          }
          if (options?.removeImageUrls) {
            const match = options.removeImageUrls.some(
              (u) =>
                (url && u === url) ||
                (storedName && (u.includes(encodeURIComponent(storedName)) || u.includes(storedName))),
            );
            if (match) return false;
          }
          if (options?.keepImageUrls) {
            const match = options.keepImageUrls.some(
              (u) =>
                (url && u === url) ||
                (storedName && (u.includes(encodeURIComponent(storedName)) || u.includes(storedName))),
            );
            if (!match) return false;
          }
          return true;
        };

        const data = (item.entry?.data ?? undefined) as
          | { text?: string; attachments?: ThreadAttachment[]; reply?: MessageReply }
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
        if (data?.reply) {
          const quote = replyContext(data.reply);
          if (typeof item.content === 'string') item.content = quote + item.content;
          else if (item.content[0]?.type === 'text') item.content[0].text = quote + item.content[0].text;
        }
        return true;
      }, ctx)) ?? false
    );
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
}

function isEmptyContent(content: UserContent): boolean {
  if (typeof content === 'string') return content.trim().length === 0;
  return content.length === 0;
}

/**
 * 一条 `app.bot-message` 属于哪一项工作：单条回执写 `data.taskId`；批（`notice: 'work-batch'`）**不写** `taskId`
 * （写了会把同窗其它项折进一张工作卡，账本 §3.3），它的工作项在 `batch.items[].workId` 里。
 *
 * 只读 `entry.data`，不看 `notice` / `direction`：队列项的结构是它们唯一的依据，多一个白名单只会多一处漂移。
 */
function workIdOfBotMessage(data: unknown): string | undefined {
  if (data === null || typeof data !== 'object') return undefined;
  const record = data as { taskId?: unknown; batch?: { items?: unknown } };
  if (typeof record.taskId === 'string' && record.taskId !== '') return record.taskId;
  const items = record.batch?.items;
  if (!Array.isArray(items)) return undefined;
  for (const item of items) {
    const workId = (item as { workId?: unknown } | undefined)?.workId;
    if (typeof workId === 'string' && workId !== '') return workId;
  }
  return undefined;
}

/** The bubble shows the short text. The path note after the mark stays for the model. */
function keepAttachmentNote(current: string, next: string): string {
  const at = current.indexOf(ATTACHMENT_NOTE_MARK);
  if (at < 0) return next;
  return `${next}${current.slice(at)}`;
}
