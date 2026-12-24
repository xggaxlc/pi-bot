import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { Conversation, EntryId, SubmissionRecord } from '@earendil-works/pi-durable';
import { entryAssistantText } from '../session-probe.js';
import type { DatabaseSync } from 'node:sqlite';
import { listApprovals } from '../../db/approvals.js';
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

/**
 * When the running turn of this input parked on an approval, `undefined` when it did not. An approval left over from
 * an earlier turn is not this message's: native matches the tool call ids written after the input, ACP (whose calls
 * are not in the transcript yet) the time the turn began. A call that cannot be matched, such as one made inside a
 * code script, counts as "did not".
 */
export async function parkedOnApprovalSince(
  db: DatabaseSync,
  dm: Conversation,
  inputEntry: EntryId,
  engine: 'native' | 'acp',
): Promise<number | undefined> {
  const pending = listApprovals(db, 'pending').filter((a) => a.conversationId === String(dm.id));
  if (pending.length === 0) return undefined;
  if (engine === 'acp') {
    const input = await dm.entries({ minEntryId: inputEntry, maxEntryId: inputEntry }, 1, undefined, ctx);
    const began = Number((input.items[0]?.data as { at?: unknown } | undefined)?.at ?? Number.POSITIVE_INFINITY);
    return pending.find((a) => a.createdAt >= began)?.createdAt;
  }
  const calls = new Set<string>();
  let cursor: Parameters<Conversation['entries']>[2];
  do {
    const page = await dm.entries({ minEntryId: inputEntry, order: 'ascending' }, 100, cursor, ctx);
    for (const message of page.items.flatMap((entry) => entry.model ?? [])) {
      if (message.role !== 'assistant') continue;
      for (const part of message.content) if (part.type === 'toolCall') calls.add(part.id);
    }
    cursor = page.next;
  } while (cursor);
  return pending.find((a) => a.callId !== null && a.callId !== undefined && calls.has(a.callId))?.createdAt;
}
