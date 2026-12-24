import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { Conversation, EntryId, SubmissionRecord } from '@earendil-works/pi-durable';
import { entryAssistantText } from '../session-probe.js';
import type { FeishuOutcome } from './reply.js';

export interface FeishuSettled {
  outcome: FeishuOutcome;
  text: string;
}

/** Native: the submission says how it ended; `done` points at the exact answer entry. */
export async function readNativeOutcome(dm: Conversation, rec: SubmissionRecord): Promise<FeishuSettled | 'withdrawn' | undefined> {
  if (rec.type !== 'input') return { outcome: 'error', text: '' };
  if (rec.status === 'done') {
    const page = await dm.entries({ minEntryId: rec.answer, maxEntryId: rec.answer }, 1, undefined, ctx);
    const text = page.items[0] ? entryAssistantText(page.items[0]).trim() : '';
    return text ? { outcome: 'answer', text } : { outcome: 'error', text: '' };
  }
  if (rec.status !== 'unanswered') return undefined;
  if (rec.reason !== 'aborted') return { outcome: 'error', text: '' };
  if (rec.entry !== undefined) return { outcome: 'aborted', text: '' };
  // Taken out of the queue before it ran: a person cancelled it, or the platform withdrew it (the caller decides).
  return 'withdrawn';
}

/**
 * ACP: the first terminal record after the input decides. Same `turnRequestId` = this turn's result; another id or
 * none = this turn was cut off. `undefined` = no terminal record yet.
 */
export async function readAcpTurn(dm: Conversation, inputEntry: EntryId, requestId: string): Promise<FeishuSettled | undefined> {
  let cursor: Parameters<Conversation['entries']>[2];
  let last = '';
  do {
    const page = await dm.entries({ minEntryId: inputEntry, order: 'ascending' }, 100, cursor, ctx);
    for (const record of page.items) {
      if (record.id === inputEntry) continue;
      const data = (record.data ?? {}) as {
        text?: unknown;
        error?: unknown;
        stopReason?: unknown;
        durationMs?: unknown;
        turnRequestId?: unknown;
        turnCancelled?: unknown;
      };
      const reply = record.kind === 'app.acp-reply';
      if (reply && typeof data.text === 'string' && data.text.trim()) last = data.text.trim();
      const terminal =
        (reply && (data.error !== undefined || data.stopReason !== undefined || data.durationMs !== undefined)) ||
        (record.kind === 'app.note' && data.turnCancelled === true);
      if (!terminal) continue;
      if (data.turnRequestId !== requestId) return { outcome: 'interrupted', text: '' };
      if (data.error !== undefined) return { outcome: 'error', text: '' };
      if (data.turnCancelled === true || data.stopReason === 'cancelled') return { outcome: 'aborted', text: '' };
      return last ? { outcome: 'answer', text: last } : { outcome: 'error', text: '' };
    }
    cursor = page.next;
  } while (cursor);
  return undefined;
}
