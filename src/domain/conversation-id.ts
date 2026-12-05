import type { ConversationId, EntryId } from '@earendil-works/pi-durable';

/**
 * Durable ids are branded numbers; our tables and HTTP payloads use strings. Convert only at the
 * boundary, never in the middle of a flow.
 */
export function conversationKey(id: ConversationId): string {
  return String(id);
}

export function conversationIdOf(key: string): ConversationId {
  return Number(key) as ConversationId;
}

export function entryIdOf(key: string): EntryId {
  return Number(key) as EntryId;
}
