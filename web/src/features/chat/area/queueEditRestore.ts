import type { MessageReply, QueuedEditAnchor, ReinsertQueueItemResult, ThreadAttachment } from '../../../types';

/**
 * 「取消编辑 → 把原消息放回队列」的判断（N7）。
 *
 * 这里被单独抽出来，是因为它出过一个只有真机上才看得见的错：前端用 `live.running` 预判「智能体是不是
 * 已经空闲」，但服务端的真判据是 `running || queue.length > 0`（队列里还有别人的消息时，会话并不算空闲，
 * 放回队列完全合法）。两者不一致的结果是：队列非空但 `running === false` 时，前端直接弹出「智能体已空闲」
 * 询问框，用户面对一个并没有发生的空闲，取消编辑也走不完。
 *
 * 所以这里**不看任何本地推断**：总是先带 `onlyIfBusy: true` 请求服务端，只有服务端真的回
 * `idle_rejected`（它的判据：既没在跑、队列也空）才让上层弹框。
 */
export type QueueEditRestoreOutcome = 'restored' | 'idle_rejected';

/** 取消编辑要放回去的那条消息（与编辑会话里 `original` 同形）。 */
export interface QueueEditRestoreSession {
  conversationId: string;
  text: string;
  mode: 'steer' | 'followUp';
  attachments?: ThreadAttachment[];
  reply?: MessageReply | null;
  anchor: QueuedEditAnchor;
}

export interface QueueEditRestoreRequest {
  conversationId: string;
  text: string;
  mode: 'steer' | 'followUp';
  existingAttachments?: ThreadAttachment[];
  replyToEntryId?: string;
  anchor: QueuedEditAnchor;
  onlyIfBusy: true;
}

/**
 * 把 `session` 放回原队列位置。
 *
 * 抛错表示请求本身失败（网络 / 服务端 5xx），由调用方提示；`idle_rejected` 是**正常的业务结果**，
 * 不是错误。
 */
export async function restoreQueueEdit(input: {
  session: QueueEditRestoreSession;
  reinsertQueue: (request: QueueEditRestoreRequest) => Promise<ReinsertQueueItemResult>;
}): Promise<QueueEditRestoreOutcome> {
  const { session } = input;
  const request: QueueEditRestoreRequest = {
    conversationId: session.conversationId,
    text: session.text,
    mode: session.mode,
    ...(session.attachments && session.attachments.length > 0
      ? { existingAttachments: session.attachments }
      : {}),
    ...(session.reply ? { replyToEntryId: session.reply.entryId } : {}),
    anchor: session.anchor,
    onlyIfBusy: true,
  };
  const res = await input.reinsertQueue(request);
  return res?.state === 'idle_rejected' ? 'idle_rejected' : 'restored';
}
