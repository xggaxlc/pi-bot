/** 排队项的形状，以及不依赖会话状态的识别、指纹和图片过滤。 */

import type { Harness } from '@earendil-works/pi-durable';
import { ATTACHMENT_NOTE_MARK } from '../../media/inbound-attachments.js';
import type { UserContent } from '../../media/inbound-attachments.js';
import type { BoardTask } from '../../domain/types.js';
import type { LiveStateView } from '../live-view.js';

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
  /** Returns true when a queued entry kind must reject queue edits. */
  isImmutableEntryKind?: (kind: string) => boolean;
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

export function isEmptyContent(content: UserContent): boolean {
  if (typeof content === 'string') return content.trim().length === 0;
  return content.length === 0;
}

/** The bubble shows the short text. The path note after the mark stays for the model. */
export function keepAttachmentNote(current: string, next: string): string {
  const at = current.indexOf(ATTACHMENT_NOTE_MARK);
  if (at < 0) return next;
  return `${next}${current.slice(at)}`;
}
