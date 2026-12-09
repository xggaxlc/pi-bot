import type { ThreadEntry } from '../types';
import { t } from './i18n';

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

/** The `notice` values this build knows (`contracts/thread.ts` 的白名单，两处必须一致）。 */
export type BotMessageNotice = 'worker-round' | 'subagent-done' | 'work-batch';

/**
 * 一条**还在队列里**的 input 的抬头（`QueuedSubmission.notice`）。
 *
 * 与落地行同一个判据（`classifyBotMessage`）：分身回执、后台回合结束、合并回执窗口都是**平台自己写的通知**，
 * 自投递（`from === to`）。不给它们一个名字，界面就只剩通用分支「收到 <这只 Bot> 的消息」——用户读成这只 Bot
 * 在给自己发消息（生产现场 2026-11-24，豆见 会话 494：分身回执排队十五分钟，界面上就是这么一行）。
 *
 * `undefined` = 没有结构化标记（普通消息 / 旧快照）：调用方退回「收到 X 的消息」。
 */
export function queuedNoticeLead(notice?: BotMessageNotice): string | undefined {
  switch (notice) {
    case 'subagent-done':
      return getSubagentDoneLead();
    case 'worker-round':
      return getWorkerRoundLead();
    case 'work-batch':
      // 批窗口在队列里只有正文（`[本窗口 N 项回执]` 在提示词里，不在预览文本上）：不数数，不编数字。
      return workBatchLead(undefined);
    default:
      return undefined;
  }
}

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
 * 一条还在队列里的 input 的**整行抬头**（含普通消息那一支）。
 *
 * 与落地行同一套判据（`describeBotMessage`）：带 `notice` 的按种类给名字，自投递给「平台通知」，其余才是
 * 「收到 X 的消息」。写在这里而不是 JSX 里，是为了让措辞能被 Node 侧的用例钉住（`test/queued-receipt-wording`）。
 */
export function queuedRowLead(
  item: { notice?: BotMessageNotice; from?: string; to?: string },
  fromName: string,
): string {
  const lead = queuedNoticeLead(item.notice);
  if (lead !== undefined) return lead;
  return isSelfAddressed(item.from, item.to) ? getPlatformNoticeLead() : t('chat.botMsg.queuedRecvFrom', { name: fromName });
}

/**
 * 自投递：`from === to`。`send_message` 明确拒绝发给自己的消息，所以一条自己的 bot-message 只可能是平台写的通知
 * （D222）。空 id 是「不知道对方是谁」，不是「自己」。
 */
export function isSelfAddressed(from?: string, to?: string): boolean {
  return typeof from === 'string' && from !== '' && from === to;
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
      return t('chat.botMsg.roundDone');
    case 'unanswered':
      return t('chat.botMsg.roundUnanswered');
    case 'cancelled':
      return t('chat.botMsg.roundCancelled');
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
  return count === undefined ? t('chat.botMsg.batchAnon') : t('chat.botMsg.batchCount', { count });
}

/** Lead text for a worker-round row: it is a system notice, not a message to anyone. */
export const WORKER_ROUND_LEAD = '后台回合结束';
/** Lead text for a subagent result posted back into the parent conversation. */
export const SUBAGENT_DONE_LEAD = '分身完成';
/** Lead text for a self-addressed bot-message whose notice kind this build does not know (D222). */
export const PLATFORM_NOTICE_LEAD = '平台通知';
export const getWorkerRoundLead = (): string => t('chat.botMsg.workerRoundLead');
export const getSubagentDoneLead = (): string => t('chat.botMsg.subagentDoneLead');
export const getPlatformNoticeLead = (): string => t('chat.botMsg.platformNoticeLead');
