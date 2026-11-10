import type { ThreadEntry } from '../types';

/**
 * What a `bot-message` row actually *is*, decided from structured fields only (D123).
 *
 * - `worker-round` — a historical self-addressed wake-up「后台回合结束」. Old transcripts still carry it.
 * - `subagent-done` — a private subagent posting its result back to the parent (D131). Also self-addressed.
 * - `task-reply` — the executor's result coming back (`direction: 'reply'` + task id).
 * - `chat` — an ordinary bot-to-bot message.
 *
 * The text prefix is deliberately **not** consulted: it is copy, and copy changes (D123).
 */
export type BotMessageKind = 'worker-round' | 'subagent-done' | 'task-reply' | 'chat';

export function classifyBotMessage(entry: ThreadEntry): BotMessageKind {
  if (entry.notice === 'worker-round') return 'worker-round';
  if (entry.notice === 'subagent-done') return 'subagent-done';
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
/** Lead text for a subagent result posted back into the parent conversation. */
export const SUBAGENT_DONE_LEAD = '分身完成';
