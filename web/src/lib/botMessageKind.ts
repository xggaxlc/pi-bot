import type { ThreadEntry } from '../types';

/**
 * What a `bot-message` row actually *is*, decided from structured fields only (D123).
 *
 * - `worker-round` — a historical self-addressed wake-up「后台回合结束」. Old transcripts still carry it.
 * - `subagent-done` — a private subagent posting its result back to the parent (D131). Also self-addressed.
 * - `work-batch` — several receipts merged into **one** self-addressed delivery「[本窗口 N 项回执]」(D172 / D222).
 * - `task-reply` — the executor's result coming back (`direction: 'reply'` + task id).
 * - `chat` — an ordinary bot-to-bot message.
 *
 * The text prefix is deliberately **not** consulted: it is copy, and copy changes (D123).
 */
export type BotMessageKind = 'worker-round' | 'subagent-done' | 'work-batch' | 'task-reply' | 'chat';

export function classifyBotMessage(entry: ThreadEntry): BotMessageKind {
  // The batch goes first on purpose: `batchReceiptInput` never writes a `taskId` (one would fold the row into a single
  // work card and hide the rest of the window), but if a writer ever did, `task-reply`'s wording —「交付给 X 的任务
  // 成果」— would be wrong for a window full of receipts.
  if (entry.notice === 'work-batch') return 'work-batch';
  if (entry.notice === 'worker-round') return 'worker-round';
  if (entry.notice === 'subagent-done') return 'subagent-done';
  if (entry.taskId && entry.direction === 'reply') return 'task-reply';
  return 'chat';
}

/**
 * 平台自己写的通知（不是「谁发给谁」的消息）：行上不画收发图标，也不许把某只 Bot 的名字放在两端。
 *
 * 三者都是自投递（`from === to`）；`send_message` 明确拒绝发给自己，所以自投递只可能是平台通知。
 */
export function isSystemNoticeKind(kind: BotMessageKind): boolean {
  return kind === 'worker-round' || kind === 'subagent-done' || kind === 'work-batch';
}

/**
 * How that background round ended, as the banner's tail: `已完成` / `未完成` / `已取消`.
 *
 * Empty string for entries that carry no round outcome (old data, or a round whose record predates the field) — the
 * banner then simply has no tail instead of inventing one.
 */
export function workerRoundOutcomeLabel(roundStatus?: string): string {
  switch (roundStatus) {
    case 'done':
      return '已完成';
    case 'unanswered':
      return '未完成';
    case 'cancelled':
      return '已取消';
    default:
      return '';
  }
}

/** 服务端写在正文第一行的表头（`batchReceiptInput`）：`[本窗口 2 项回执]`，N 就是桶里的项数。 */
const WORK_BATCH_HEADER = /^\[本窗口\s+(\d+)\s+项回执\]/;

/**
 * 表头不算判据、只用来数 N。表头被裁掉时退回数每条回执自己的标题句（`prompts/events/*-header-*.md`）：
 * `[任务 #id 完成] …` / `[分身 #id 未完成] …`。
 */
const WORK_BATCH_ITEM = /^\[(?:任务|分身) #\S+[^\]]*\]/gm;

/**
 * 这一批里有几份回执（D222）。
 *
 * 数不出来（正文被裁、格式变了）就 `undefined` —— 文案退成「收到任务回执」，**不编数字**。
 */
export function workBatchCount(entry: ThreadEntry): number | undefined {
  const text = entry.text ?? '';
  const header = WORK_BATCH_HEADER.exec(text.trimStart());
  if (header) {
    const declared = Number(header[1]);
    if (Number.isInteger(declared) && declared > 0) return declared;
  }
  const items = text.match(WORK_BATCH_ITEM);
  return items && items.length > 0 ? items.length : undefined;
}

/**
 * 批量回执行 / 弹窗标题的措辞：`收到 2 份任务回执`。
 *
 * 自投递，所以两端都不出现 Bot 名字：原来是「已发消息给 pi-bot · PM」，用户读成这只 Bot 在跟自己说话（D222）。
 */
export function workBatchLead(count?: number): string {
  return count === undefined ? '收到任务回执' : `收到 ${count} 份任务回执`;
}

/** Lead text for a worker-round row: it is a system notice, not a message to anyone. */
export const WORKER_ROUND_LEAD = '后台回合结束';
/** Lead text for a subagent result posted back into the parent conversation. */
export const SUBAGENT_DONE_LEAD = '分身完成';
/** Lead text for a self-addressed bot-message whose notice kind this build does not know (D222). */
export const PLATFORM_NOTICE_LEAD = '平台通知';
