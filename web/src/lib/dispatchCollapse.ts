import type { ThreadEntry } from '../types';

/** Tool names that hand a task to another bot. */
const DISPATCH_TOOLS = ['assign_task', 'delegate_task'];

export function isDispatchToolEntry(entry: ThreadEntry | undefined): boolean {
  return entry !== undefined && entry.role === 'tool' && entry.toolName !== undefined && DISPATCH_TOOLS.includes(entry.toolName);
}

/**
 * Whether this entry is the duplicate half of a dispatch card already drawn by the entry above it.
 *
 * Only a **note** may collapse into the tool result that precedes it (one dispatch = one card). Two adjacent
 * dispatch tool results are two separate hand-offs — a parallel tool round emits them back to back — so each
 * keeps its own banner. Collapsing on `prev` alone used to swallow the second card.
 */
export function collapsesIntoDispatchCard(entry: ThreadEntry, prev: ThreadEntry | undefined): boolean {
  return entry.role === 'note' && isDispatchToolEntry(prev);
}
