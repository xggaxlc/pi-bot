import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { Conversation, EntryId, EntryRecord, SubmissionRecord } from '@earendil-works/pi-durable';

export interface KernelTurnOutcome {
  outcome: 'answer' | 'aborted' | 'error' | 'interrupted';
  text: string;
}

export interface KernelPendingApprovalLike {
  conversationId: string;
  callId?: string | null;
  createdAt: number;
}

function defaultExtractAssistantText(record: EntryRecord): string {
  if (record.kind === 'app.acp-reply') {
    const data = (record.data ?? {}) as { text?: unknown; error?: unknown; stopReason?: unknown };
    if (typeof data.error === 'string' && data.error.trim()) return '';
    if (data.stopReason === 'cancelled') return '';
    return typeof data.text === 'string' ? data.text : '';
  }
  const messages = record.model ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i] as { role?: string; content?: unknown } | undefined;
    if (msg?.role !== 'assistant') continue;
    if (typeof msg.content === 'string') return msg.content;
    if (Array.isArray(msg.content)) {
      const text = msg.content
        .filter((part): part is { type: 'text'; text: string } => {
          return Boolean(part && typeof part === 'object' && (part as { type?: unknown }).type === 'text' && typeof (part as { text?: unknown }).text === 'string');
        })
        .map((part) => part.text)
        .join('');
      if (text) return text;
    }
  }
  return '';
}

/** Native: the submission record says how it ended; `done` points directly at the answer entry. */
export async function readNativeOutcome(
  conversation: Conversation,
  rec: SubmissionRecord,
  extractAssistantText: (record: EntryRecord) => string = defaultExtractAssistantText,
): Promise<KernelTurnOutcome | 'withdrawn' | undefined> {
  if (rec.type !== 'input') return { outcome: 'error', text: '' };
  if (rec.status === 'done') {
    const page = await conversation.entries({ minEntryId: rec.answer, maxEntryId: rec.answer }, 1, undefined, ctx);
    const text = page.items[0] ? extractAssistantText(page.items[0]).trim() : '';
    return text ? { outcome: 'answer', text } : { outcome: 'error', text: '' };
  }
  if (rec.status !== 'unanswered') return undefined;
  if (rec.reason !== 'aborted') return { outcome: 'error', text: '' };
  if (rec.entry !== undefined) return { outcome: 'aborted', text: '' };
  // Taken out of the queue before it ran: user cancelled or platform withdrew it (caller decides).
  return 'withdrawn';
}

/**
 * ACP: the first terminal record after `inputEntry` decides. Matching `turnRequestId` means this
 * turn's result; another id or none means this turn was interrupted. `undefined` = still running.
 */
export async function readAcpTurn(
  conversation: Conversation,
  inputEntry: EntryId,
  requestId: string,
): Promise<KernelTurnOutcome | undefined> {
  let cursor: Parameters<Conversation['entries']>[2];
  let last = '';
  do {
    const page = await conversation.entries({ minEntryId: inputEntry, order: 'ascending' }, 100, cursor, ctx);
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
 * Returns the creation timestamp when the running turn of `inputEntry` is parked on a pending
 * approval card of its own, or `undefined` otherwise.
 */
export async function parkedOnApprovalSince(
  conversation: Conversation,
  inputEntry: EntryId,
  engine: 'native' | 'acp',
  listPendingApprovals: (conversationId: string) => readonly KernelPendingApprovalLike[],
): Promise<number | undefined> {
  const pending = listPendingApprovals(String(conversation.id)).filter(
    (a) => a.conversationId === String(conversation.id),
  );
  if (pending.length === 0) return undefined;
  if (engine === 'acp') {
    const input = await conversation.entries({ minEntryId: inputEntry, maxEntryId: inputEntry }, 1, undefined, ctx);
    const began = Number((input.items[0]?.data as { at?: unknown } | undefined)?.at ?? Number.POSITIVE_INFINITY);
    return pending.find((a) => a.createdAt >= began)?.createdAt;
  }
  const calls = new Set<string>();
  let cursor: Parameters<Conversation['entries']>[2];
  do {
    const page = await conversation.entries({ minEntryId: inputEntry, order: 'ascending' }, 100, cursor, ctx);
    for (const message of page.items.flatMap((entry) => entry.model ?? [])) {
      if (message.role !== 'assistant') continue;
      for (const part of message.content) {
        if (part.type === 'toolCall') calls.add(part.id);
      }
    }
    cursor = page.next;
  } while (cursor);
  return pending.find((a) => a.callId !== null && a.callId !== undefined && calls.has(a.callId))?.createdAt;
}
