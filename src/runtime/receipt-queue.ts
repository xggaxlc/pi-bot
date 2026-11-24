/**
 * 队列里的回执副本：同一条回执只留一份（用户反馈的「分身完成后还挂着一条（排队中）」）。
 *
 * 现场：分身完成 → 回执 `subagent-report:<runId>` 投进父会话，父会话正忙所以它排队；用户点了一次停止，
 * 排队项被 `withdrawQueuedInputs()` 结算成 `unanswered` 并从 inbox 移出，但「恢复队列」又把它当成普通消息重投了
 * 一遍（`requeueWithdrawn()`：#502 之前不带 requestId，之后带一张与回执同源的 `receipt-copy:<workId>:<token>` 并
 * 记进账本；回执必须让派单方知道任务结束了，D118 不变）。之后账本按巡检用唯一的 `:re` 把回执重交成功——于是
 * 一份回执有了两条记录：真正送达的那条，和那条副本（旧版本里它是**匿名**的，账本查不到，谁也不会去收它，界面
 * 上就是一行永远「收到 X 的消息（排队中）」）。
 *
 * 所以这里不是「源头堵」，是**送达之后清场**：`WorkReceipts.submitWorkReceipt()`（刷桶器与巡检 `:re` 重交共用
 * 的唯一提交口）交完回执之后调这个函数，把队列里**同一个 `taskId` 的其它 input 副本**结算成
 * `unanswered` / `superseded` 并从 inbox 移出。`deliverSubagent()`（不可合并终态的那条老路）也挂了一处：
 * 同一个幂等函数，挂两次不会多清一条。
 *
 * 为什么不是「见到就删所有 bot-message」：队列里可能同时排着别的分身、别的工单的回执，它们各有自己的
 * `taskId`。这里只动**这一项工作**的副本，而且留着调用方刚交出去的那一条（`keepSubmissionId`）。
 *
 * ⚠️ 挂点写错就等于没修：`completed` / `timeout` 的分身写的是 `meta.receipt='required'`，回执由**刷桶器**
 * （`work-runtime.ts` 的 `hold` → `batchFlush` → `submitWorkReceipt`）交，`deliverTerminal` 那条路根本走不到。
 * 改动这个文件时先看 `test/receipt-queue-real-path.test.ts`：它跑的是真 Platform + 真刷桶器。
 *
 * ⚠️ 「账本看得见的副本」不靠这里清：`meta.receipt_copies` 里记着的副本只要还排着队，巡检就不会走到放弃那一步
 * （`planReceiptStep` 只 `wait`），所以它根本不会念到 `exhaustReceipt` 里的这次清场——清场面对的是旧版本留下的
 * 匿名副本与同一工单的重复副本。
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Harness, SubmissionId } from '@earendil-works/pi-durable';
import { InboxDoc } from '@earendil-works/pi-durable';
import { createLogger } from '../log.js';
import { conversationIdOf } from './ids.js';
import { receiptCopyTokenOf } from './work-ids.js';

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
  /**
   * 账本此刻记着的副本 id（`meta.receipt_copies`）。它们已经可送达，清场不许收。
   *
   * 交**读取器**，不是快照（#508）：清场在事务里、**读到 inbox 之后**才现读（见下面的顺序说明），这样「登记 →
   * 清场」之间那段异步窗口就关上了。若交的是调用方在 `await` 之前拍的快照，刚好在那之后登记并重投入队的那一条
   * 会被当成旧副本清掉——那是一条实际还能送达的回执。
   */
  registeredCopies?: () => readonly string[];
}

/**
 * 把队列里同一条回执的重复副本结算成 `superseded` 并移出 inbox，返回清掉几条。
 *
 * 幂等：没有副本就是 0；同一次交付重放也只会再算出 0。只碰 `queued` 的副本——已经 `placed` 的记录不在 inbox 里，
 * 而且那条是用户已经看见的回执，撤不回来也不该撤（`applySubmissionChange`：unanswered 的 input 保留 entry）。
 *
 * 两处顺序是刻意的（#508）：
 *
 * 1. **先拍 inbox、再读账本**。副本的登记严格先于它入队（`submitRequeued`：先 `addReceiptCopy` 再 `submit`），所以
 *    这一拍在 inbox 里看得见的副本，它那条登记一定已经写在账本上了；反过来读（账本 → inbox）会漏掉刚好在中间
 *    登记并重投的那一条。
 * 2. **用实际队列 id 认副本，不从 id 字符串推**。副本 id 里的 token 是**被撤那一条**的 submission id（D42 让那次
 *    撤回重放幂等），而重投出来的这一条拿到的是**新的**队列 id——两者不相等（#508）。留住它只能拿账本里那个请求
 *    id 去 substrate 换实际提交记录，再拿 `record.id` 去比对 inbox 项。
 */
export async function supersedeQueuedReceiptCopies(input: SupersedeQueuedReceiptCopiesInput): Promise<number> {
  const keep = input.keepSubmissionId === undefined ? undefined : String(input.keepSubmissionId);
  const removed = await input.harness.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, conversationIdOf(input.conversationId));
    const items = inbox.items as unknown as InboxItemLike[];
    // 账本在**拍完 inbox 之后**现读（顺序说明见函数头注）。
    const keepIds = new Set<string>();
    for (const requestId of input.registeredCopies?.() ?? []) {
      const token = receiptCopyTokenOf(requestId);
      if (token !== undefined) keepIds.add(token);
      const record = await tx.submissionByRequest(conversationIdOf(input.conversationId), requestId);
      if (record !== undefined) keepIds.add(String(record.id));
    }
    const dropped: number[] = [];
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (item.entry?.kind !== 'app.bot-message') continue;
      if (String(item.entry.data?.taskId ?? '') !== input.workId) continue;
      if (keep !== undefined && String(item.id) === keep) continue;
      if (keepIds.has(String(item.id))) continue;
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
