import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Harness } from '@earendil-works/pi-durable';
import { botUploadsDir } from '../config.js';
import type { MessageReply, PendingQueueEditView, QueuedEditAnchor, ThreadAttachment } from '../contracts/thread.js';
import { markUploadInFlight, parseUploadUrl } from '../media/uploads-gc.js';
import { AppQueueEditDraft } from '../domain/docs.js';
import type { QueueEditDraftAttachment, QueueEditDraftDoc } from '../domain/docs.js';
import { conversationIdOf } from '../domain/conversation-id.js';

/**
 * 队列消息「编辑中」的服务端留底（N1）。
 *
 * `POST /queue/:id/begin-edit` 会把消息从 `pi.inbox` 撤出，只把内容交给发起请求的那个页面。响应丢失 /
 * 编辑中关页面 / 换设备时，消息既不在队列里、也不在任何还活着的输入框里 —— 这条消息就永久没了。这份文档
 * 就是那段窗口期的账本：
 *
 * - `begin-edit` **先写留底再撤出**（反过来的话，两步之间崩溃就丢消息）；
 * - 保存 / 取消（消息回到队列）或用户明确「保留在输入框 / 放弃」时清掉；
 * - 重新打开会话时 `live.pendingQueueEdit` 带回文本与附件引用，前端回填输入框并提示「上次编辑未保存，已恢复」。
 *
 * 附件：撤出后没有任何队列项引用那几个文件了，上传 GC（按保留期 / 配额判定）会把它们当孤儿回收。所以留底
 * 期间把文件 pin 在 `markUploadInFlight` 的名单里（与「已发布、还没提交」那个窗口共用同一套机制），清掉留底
 * 时一并 release。pin 只在进程内有效——重启后靠 `isAttachmentPresent` 兜底：文件真没了就恢复文本，不假装
 * 附件还在。
 */

const ctx: Context = BACKGROUND_CONTEXT;

/** `conversationId → 正在 pin 的附件文件`：重复写留底先释放上一批，清留底时全部释放。 */
const draftPins = new Map<string, Array<() => void>>();

/**
 * 把这条消息的附件钉在上传 GC 之外（撤出期间没人引用它们）。
 *
 * 先释放这个会话上一批 pin：留底是单槽的，同一会话只可能有一条正在编辑的消息。
 */
export function pinQueueEditUploads(
  conversationId: string,
  attachments: readonly ThreadAttachment[] | undefined,
): void {
  releaseQueueEditUploads(conversationId);
  const releases: Array<() => void> = [];
  for (const attachment of attachments ?? []) {
    const parsed = parseUploadUrl(attachment?.url);
    if (!parsed) continue;
    releases.push(markUploadInFlight(path.join(botUploadsDir(parsed.botId), parsed.storedName)));
  }
  if (releases.length > 0) draftPins.set(conversationId, releases);
}

/** 释放一个会话留底占着的上传 pin。幂等。 */
export function releaseQueueEditUploads(conversationId: string): void {
  const releases = draftPins.get(conversationId);
  if (!releases) return;
  draftPins.delete(conversationId);
  for (const release of releases) {
    try {
      release();
    } catch {
      // 释放失败只会让文件多留一轮（下一次 GC 之前本来就还有机会），不该打断收尾流程。
    }
  }
}

/** 有没有留底（`submissionId` 为空串 = 没有，与 `initial()` 同口径）。 */
export function hasQueueEditDraft(doc: QueueEditDraftDoc | undefined): doc is QueueEditDraftDoc {
  return typeof doc?.submissionId === 'string' && doc.submissionId.length > 0;
}

/** 读当前会话的留底；没有则 `undefined`（冷启动、老会话都一样）。 */
export async function readQueueEditDraft(
  harness: () => Harness,
  conversationId: string,
): Promise<QueueEditDraftDoc | undefined> {
  const doc = await harness().snapshot(AppQueueEditDraft, conversationIdOf(conversationId), ctx);
  return hasQueueEditDraft(doc as QueueEditDraftDoc | undefined) ? (doc as QueueEditDraftDoc) : undefined;
}

/** 要写的留底内容。`item` 是撤出时那条 inbox 项的原样快照，用来把它无损放回队列。 */
export interface QueueEditDraftInput {
  submissionId: string;
  text: string;
  mode: 'steer' | 'followUp';
  attachments?: readonly ThreadAttachment[];
  reply?: MessageReply;
  anchor: QueuedEditAnchor;
  item?: { content: JsonValue; entry?: { kind: string; data?: JsonValue } };
  /** 默认 `Date.now()`；测试里固定它更方便断言。 */
  startedAt?: number;
}

/** 写成一份新留底（覆盖旧的），并把它的附件钉住。调用方保证「旧的已经处理过」。 */
export async function writeQueueEditDraft(
  harness: () => Harness,
  conversationId: string,
  draft: QueueEditDraftInput,
): Promise<void> {
  const startedAt = draft.startedAt ?? Date.now();
  const attachments: QueueEditDraftAttachment[] = (draft.attachments ?? []).map((attachment) => ({
    name: attachment.name,
    kind: attachment.kind,
    url: attachment.url,
    ...(typeof attachment.bytes === 'number' ? { bytes: attachment.bytes } : {}),
  }));
  await harness().commit(async (tx) => {
    const doc = await tx.doc(AppQueueEditDraft, conversationIdOf(conversationId));
    doc.submissionId = draft.submissionId;
    doc.text = draft.text;
    doc.mode = draft.mode;
    doc.anchor = { leadingIds: [...draft.anchor.leadingIds], trailingIds: [...draft.anchor.trailingIds] };
    doc.startedAt = startedAt;
    if (attachments.length > 0) doc.attachments = attachments;
    else if ('attachments' in doc) delete doc.attachments;
    if (draft.reply) doc.reply = { entryId: draft.reply.entryId, preview: draft.reply.preview };
    else if ('reply' in doc) delete doc.reply;
    if (draft.item) doc.item = draft.item;
    else if ('item' in doc) delete doc.item;
  }, ctx);
  pinQueueEditUploads(conversationId, draft.attachments);
}

/** 清掉留底并释放附件 pin。返回清之前有没有留底。 */
export async function clearQueueEditDraft(harness: () => Harness, conversationId: string): Promise<boolean> {
  const existing = await readQueueEditDraft(harness, conversationId);
  releaseQueueEditUploads(conversationId);
  if (!existing) return false;
  await harness().commit(async (tx) => {
    const doc = await tx.doc(AppQueueEditDraft, conversationIdOf(conversationId));
    doc.submissionId = '';
    doc.text = '';
    doc.mode = 'followUp';
    doc.anchor = { leadingIds: [], trailingIds: [] };
    doc.startedAt = 0;
    if ('attachments' in doc) delete doc.attachments;
    if ('reply' in doc) delete doc.reply;
    if ('item' in doc) delete doc.item;
  }, ctx);
  return true;
}

/**
 * 留底 → `live.pendingQueueEdit`（前端恢复输入框用）。附件按「文件还在不在」过滤：GC 真的回收了就不假装
 * 它还能发出去。返回 `undefined` 表示没有留底。
 */
export function pendingQueueEditView(
  doc: QueueEditDraftDoc | undefined,
  filterAttachments?: (attachments: ThreadAttachment[]) => ThreadAttachment[] | undefined,
): PendingQueueEditView | undefined {
  if (!hasQueueEditDraft(doc)) return undefined;
  const raw = Array.isArray(doc.attachments) ? (doc.attachments as ThreadAttachment[]) : [];
  const attachments = filterAttachments ? filterAttachments(raw) : raw.length > 0 ? raw : undefined;
  const reply: MessageReply | undefined =
    doc.reply && typeof doc.reply.entryId === 'string' && typeof doc.reply.preview === 'string'
      ? { entryId: doc.reply.entryId, preview: doc.reply.preview }
      : undefined;
  const anchor: QueuedEditAnchor = {
    leadingIds: Array.isArray(doc.anchor?.leadingIds) ? doc.anchor.leadingIds.map(String) : [],
    trailingIds: Array.isArray(doc.anchor?.trailingIds) ? doc.anchor.trailingIds.map(String) : [],
  };
  return {
    submissionId: doc.submissionId,
    text: typeof doc.text === 'string' ? doc.text : '',
    mode: doc.mode === 'steer' ? 'steer' : 'followUp',
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    ...(reply ? { reply } : {}),
    anchor,
    startedAt: typeof doc.startedAt === 'number' ? doc.startedAt : 0,
  };
}
