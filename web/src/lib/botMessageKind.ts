import type { ThreadEntry } from '../types';

/**
 * What a `bot-message` row actually *is*, decided from structured fields only (D123).
 *
 * - `worker-round` — the platform's own wake-up「后台回合结束」(`WorkService.postWorkerDone`). Addressed from a bot to
 *   **itself**, so 「已发消息给 <自己>」 was both wrong (nobody sent anything) and nonsensical (same bot on both ends).
 * - `task-reply` — the executor's result coming back (`direction: 'reply'` + task id).
 * - `chat` — an ordinary bot-to-bot message.
 *
 * The text prefix (`[任务 #x 后台一轮结束]`) is deliberately **not** consulted: it is copy, and copy changes.
 */
export type BotMessageKind = 'worker-round' | 'task-reply' | 'chat';

export function classifyBotMessage(entry: ThreadEntry): BotMessageKind {
  if (entry.notice === 'worker-round') return 'worker-round';
  if (entry.taskId && entry.direction === 'reply') return 'task-reply';
  return 'chat';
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

/** Lead text for a worker-round row: it is a system notice, not a message to anyone. */
export const WORKER_ROUND_LEAD = '后台回合结束';
