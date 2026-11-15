/**
 * 队列里的回执副本：同一条回执只留一份（用户反馈的「分身完成后还挂着一条（排队中）」）。
 *
 * 现场：分身完成 → 回执 `subagent-report:<runId>` 投进父会话，父会话正忙所以它排队；用户点了一次停止，
 * 排队项被 `withdrawQueuedInputs()` 结算成 `unanswered` 并从 inbox 移出，但「恢复队列」把它当成普通消息重投了
 * 一遍（`requeueWithdrawn`，那条路会丢掉 requestId）。之后巡检按账本用唯一的 `:re` 把回执重交成功——于是一份
 * 回执有了两条记录：真正送达的那条，和那条**匿名副本**。副本在账本里查不到，谁也不会去收它，界面上它就是一行
 * 「收到 X 的消息（排队中）」。
 *
 * 两道口一起堵：
 *
 * 1. 源头：`requeueWithdrawn()` 不再重投回执（`isReceiptRequest()`，`work-ids.ts`）。
 * 2. 兜底：回执真正送达时（`deliverSubagent`，也可能已经是 `:re` 那一轮），把队列里**同一个 `taskId` 的其它
 *    input 副本**结算成 `unanswered` / `superseded` 并从 inbox 移出。判定只看结构化字段（`entry.kind` +
 *    `entry.data.taskId`），不解析正文。
 *
 * 为什么不是「见到就删所有 bot-message」：队列里可能同时排着别的分身、别的工单的回执，它们各有自己的
 * `taskId`。这里只动**这一项工作**的副本，而且留着调用方刚交出去的那一条（`keepSubmissionId`）。
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Harness, SubmissionId } from '@earendil-works/pi-durable';
import { InboxDoc } from '@earendil-works/pi-durable';
import { createLogger } from '../log.js';
import { conversationIdOf } from './ids.js';

const log = createLogger('work-delivery');
const ctx: Context = BACKGROUND_CONTEXT;

/** inbox 里的一条排队项；只有 `app.bot-message` 带 `taskId`，其余不看。 */
interface InboxItemLike {
  id: number;
  entry?: { kind?: string; data?: { taskId?: unknown } };
}

export interface SupersedeQueuedReceiptCopiesInput {
  harness: Harness;
  /** 回执落在哪个会话（`dm:…` 与裸 id 都行）。 */
  conversationId: string;
  /** 这条回执讲的是哪一项工作（`app.bot-message` 的 `data.taskId`）。 */
  workId: string;
  /** 这一次刚交出去的那条：留着不动（它可能就是这次排队中的那一行）。 */
  keepSubmissionId?: number;
}

/**
 * 把队列里同一条回执的重复副本结算成 `superseded` 并移出 inbox，返回清掉几条。
 *
 * 幂等：没有副本就是 0；同一次交付重放也只会再算出 0。只碰 `queued` 的副本——已经 `placed` 的记录不在 inbox 里，
 * 而且那条是用户已经看见的回执，撤不回来也不该撤（`applySubmissionChange`：unanswered 的 input 保留 entry）。
 */
export async function supersedeQueuedReceiptCopies(input: SupersedeQueuedReceiptCopiesInput): Promise<number> {
  const keep = input.keepSubmissionId === undefined ? undefined : String(input.keepSubmissionId);
  const removed = await input.harness.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, conversationIdOf(input.conversationId));
    const items = inbox.items as unknown as InboxItemLike[];
    const dropped: number[] = [];
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (item.entry?.kind !== 'app.bot-message') continue;
      if (String(item.entry.data?.taskId ?? '') !== input.workId) continue;
      if (keep !== undefined && String(item.id) === keep) continue;
      tx.settleSubmission(item.id as SubmissionId, { status: 'unanswered', reason: 'superseded' });
      items.splice(index, 1);
      dropped.push(item.id);
    }
    return dropped;
  }, ctx);
  const count = removed?.length ?? 0;
  if (count > 0) log.info(`superseded ${count} queued duplicate(s) of the receipt for ${input.workId}`);
  return count;
}
