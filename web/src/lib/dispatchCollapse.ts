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

/**
 * Whether a dispatch tool result should render as a **failed** card.
 *
 * The verdict comes from the tool result itself (`entry.failed` ← `isError`), never from the board: `tasks` is
 * refreshed by its own SSE event, so it routinely arrives one tick after `entries`, and "no row yet" used to be
 * read as "the hand-off failed" — a red card for a task that was actually running (D44).
 *
 * `task` is accepted **on purpose and ignored**: it is here so the signature spells out that a missing board row
 * is not a failure signal. `test/tool-entry.test.ts` pins exactly that.
 */
export function isDispatchFailure(entry: ThreadEntry, task: unknown): boolean {
  void task;
  return entry.failed === true;
}
