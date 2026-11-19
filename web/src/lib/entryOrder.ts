import type { ThreadEntry } from '../types';

/**
 * Display order for the chat window (D39).
 *
 * `seq` is `Number(entry.id)` — the durable ordering key. A compaction summary is an exception: it is
 * **appended at the tail** but describes a cut further up, so the backend stamps it with `anchorSeq` (the
 * `seq` of the first entry the compaction kept) and it is drawn there instead.
 *
 * Tie-break: on equal keys the divider (the entry carrying `anchorSeq`) comes first, so the hairline lands
 * above the first kept message rather than after it. The backend (`Platform.transcriptWindow`) implements the
 * same rule; a mismatch would move the line on the next live entry.
 */
export function entryOrder(a: ThreadEntry, b: ThreadEntry): number {
  const left = a.anchorSeq ?? a.seq;
  const right = b.anchorSeq ?? b.seq;
  if (left !== right) return left - right;
  const leftDivider = a.anchorSeq === undefined ? 1 : 0;
  const rightDivider = b.anchorSeq === undefined ? 1 : 0;
  return leftDivider - rightDivider;
}

/** A sorted copy: never mutate the array React is rendering. */
export function orderEntries(entries: ThreadEntry[]): ThreadEntry[] {
  return [...entries].sort(entryOrder);
}

/**
 * Merge a live batch into what is on screen, keyed by entry id, then order for display.
 *
 * Idempotent: receiving the same entry twice changes nothing, and the result is a pure function of the inputs
 * — which is what keeps a compaction divider at the same index when later entries arrive.
 */
export function mergeEntries(prev: ThreadEntry[], incoming: ThreadEntry[]): ThreadEntry[] {
  const byId = new Map<string, ThreadEntry>();
  for (const entry of prev) byId.set(entry.id, entry);
  for (const entry of incoming) {
    const existing = byId.get(entry.id);
    if (
      existing?.extCard &&
      entry.extCard &&
      existing.extCard.cardId === entry.extCard.cardId &&
      existing.extCard.updatedAt > entry.extCard.updatedAt
    ) {
      byId.set(entry.id, { ...entry, extCard: existing.extCard });
      continue;
    }
    byId.set(entry.id, entry);
  }
  return orderEntries(Array.from(byId.values()));
}
