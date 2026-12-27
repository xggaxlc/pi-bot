import type { Cursor, EntryId, EntryRecord } from '@earendil-works/pi-durable';
import { conversationIdOf, entryIdOf } from '../../domain/conversation-id.js';
import type { ThreadEntry } from '../live-view.js';
import {
  HISTORY_PAGE_DEFAULT,
  HISTORY_PAGE_MAX,
  PROCESS_RANGE_DEFAULT,
  PROCESS_RANGE_MAX,
  TRANSCRIPT_MAX_PAGES,
  TRANSCRIPT_PAGE,
} from './constants.js';
import { cursorBeyond, entriesPage, warmPrecedingToolCallsIfNeeded } from './entries.js';
import { ctx } from './internal.js';
import type { ThreadQueryState } from './internal.js';
import { countDisplayable } from './transcript.js';
import type { HistoryPage } from './types.js';

/**
 * One page of the **raw** history, for the topic read-back view (PRD §14.6 M5). `transcript()` reads
 * `context()`, so a reset or a compaction moves the head and hides everything before it; this reads
 * `conversation.entries()`, which walks the whole committed history, so the entries a reset hid are
 * still reachable.
 *
 * It is a display-only view: what it returns has no bearing on what the model sees, and nothing here
 * writes. Changed visibility here never changes the active context.
 *
 * Scanning: no cursor and no `around` reads backwards from the newest entry (first page); a cursor
 * continues in the direction it was issued for (`order` rides in the cursor); `around` scans forward
 * from that entry, so the page starts at it — the reader lands on the first entry of a topic and reads
 * on, instead of being shown the tail of the topic before it.
 */
export async function historyPage(
  state: ThreadQueryState,
  conversationId: string,
  options: { limit: number; cursor?: Cursor; around?: string; range?: { fromSeq: number; toSeq: number } },
): Promise<{ ok: true; page: HistoryPage } | { ok: false; reason: 'conversation' | 'entry' }> {
  const conversation = await state.harness().conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) return { ok: false, reason: 'conversation' };

  if (options.range) {
    const fromSeq = Math.trunc(options.range.fromSeq);
    const toSeq = Math.trunc(options.range.toSeq);
    if (!Number.isSafeInteger(fromSeq) || !Number.isSafeInteger(toSeq) || fromSeq <= 0 || toSeq < fromSeq) {
      return { ok: true, page: { entries: [], nextCursor: null, prevCursor: null } };
    }
    const rangeLimit = Math.min(
      Math.max(1, Math.trunc(options.limit) || PROCESS_RANGE_DEFAULT),
      PROCESS_RANGE_MAX,
    );
    const rawChronological: EntryRecord[] = [];
    let rangeCursor: Cursor | undefined = options.cursor;
    let displayable = 0;
    let reachedEnd = false;
    for (let page = 0; page < TRANSCRIPT_MAX_PAGES; page += 1) {
      const chunk = await entriesPage(
        state,
        conversation,
        {
          order: 'ascending',
          minEntryId: entryIdOf(String(fromSeq)),
          maxEntryId: entryIdOf(String(toSeq)),
        },
        TRANSCRIPT_PAGE,
        rangeCursor,
      );
      if (!chunk) return { ok: false, reason: 'conversation' };
      rawChronological.push(...chunk.items);
      displayable += countDisplayable(state, chunk.items);
      if (!chunk.next) {
        reachedEnd = true;
        break;
      }
      rangeCursor = chunk.next;
      if (displayable >= rangeLimit + 1) break;
    }
    if (rawChronological.length === 0) {
      return { ok: true, page: { entries: [], nextCursor: null, prevCursor: null } };
    }
    state.live.warmAttachmentTombstones(rawChronological);
    state.live.warmToolCalls(rawChronological);
    await warmPrecedingToolCallsIfNeeded(state, conversation, rawChronological);
    const mapped = rawChronological
      .map((record) => state.live.toThreadEntry(record))
      .filter((entry): entry is ThreadEntry => entry !== undefined && entry.seq >= fromSeq && entry.seq <= toSeq);
    const hasMoreInMapped = mapped.length > rangeLimit;
    const sliced = hasMoreInMapped ? mapped.slice(0, rangeLimit) : mapped;
    const hasMore = hasMoreInMapped || !reachedEnd;
    const lastSeq =
      sliced.length > 0 ? sliced[sliced.length - 1]!.seq : Number(rawChronological[rawChronological.length - 1]!.id);
    return {
      ok: true,
      page: {
        entries: sliced,
        nextCursor: null,
        prevCursor: hasMore ? { after: lastSeq, order: 'ascending' } : null,
      },
    };
  }

  const limit = Math.min(Math.max(1, Math.trunc(options.limit) || HISTORY_PAGE_DEFAULT), HISTORY_PAGE_MAX);
  let anchor: EntryId | undefined;
  if (options.around !== undefined) {
    // Ids are numbers, and storage compares them as numbers: a non-numeric `around` cannot name an
    // entry, so it must be rejected here rather than handed down as NaN.
    const parsed = Number(options.around);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) return { ok: false, reason: 'entry' };
    anchor = entryIdOf(options.around);
  }
  // A cursor carries the direction it was issued for, so a continuation never silently flips sides;
  // an `around` anchor always reads forwards, and a fresh read starts at the newest entry.
  const order: 'ascending' | 'descending' =
    anchor !== undefined ? 'ascending' : options.cursor?.order === 'ascending' ? 'ascending' : 'descending';
  const cursor = anchor === undefined ? options.cursor : undefined;

  const page = await entriesPage(
    state,
    conversation,
    anchor === undefined ? { order } : { order, minEntryId: anchor },
    limit,
    cursor,
  );
  if (!page) return { ok: false, reason: 'conversation' };
  const records = page.items;
  // Bounds are inclusive, so a real anchor is the first record of such a scan. Anything else means that
  // id is not an entry of this conversation — including an id past the end, which scans to nothing.
  if (anchor !== undefined && (records.length === 0 || String(records[0].id) !== options.around)) {
    return { ok: false, reason: 'entry' };
  }
  if (records.length === 0) return { ok: true, page: { entries: [], nextCursor: null, prevCursor: null } };

  const chronological = order === 'descending' ? [...records].reverse() : [...records];
  const oldest = chronological[0];
  const newest = chronological[chronological.length - 1];
  state.live.warmAttachmentTombstones(records);
  state.live.warmToolCalls(chronological);
  await warmPrecedingToolCallsIfNeeded(state, conversation, chronological);
  return {
    ok: true,
    page: {
      entries: chronological
        .map((record) => state.live.toThreadEntry(record))
        .filter((entry): entry is ThreadEntry => entry !== undefined),
      // The scan's own `next` points one way; the other side is derived from a one-entry probe on this
      // page's boundary, so a cursor is never assembled by hand.
      nextCursor: order === 'descending' ? page.next ?? null : await cursorBeyond(state, conversation, 'descending', oldest.id),
      prevCursor: order === 'ascending' ? page.next ?? null : await cursorBeyond(state, conversation, 'ascending', newest.id),
    },
  };
}
