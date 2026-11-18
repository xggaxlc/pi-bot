/**
 * Read-only thread views: the current topic window, raw-history paging and the topic list (D127).
 *
 * Scope: display reads only — nothing here writes or subscribes. `transcriptForTask` stays on `Platform`
 * because it first resolves a board row or a subagent run to a conversation (D131). `subscribe` / `liveState`
 * stay there because they own watches and the subscription table.
 *
 * Every body below was cut from `platform.ts` verbatim. The only mechanical edits are `this.toThreadEntry(...)`
 * -> `this.live.toThreadEntry(...)` (the wrapper it used to call) and the lazy `this.harness()` getter.
 */

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Conversation, Cursor, EntryId, EntryRecord, Harness } from '@earendil-works/pi-durable';
import { createLogger } from '../log.js';
import { conversationIdOf, entryIdOf } from './ids.js';
import { isUnknownConversation } from './delete-cascade.js';
import type { createLiveView } from './live-view.js';
import type { ThreadEntry } from './live-view.js';

// Tag stays `platform`: the bodies moved verbatim, so every log line must read the same as before.
const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

/**
 * Display order for the chat window: `anchorSeq ?? seq`, and on a tie the divider (the one carrying
 * `anchorSeq`) comes first, so a compaction hairline lands **above** the first entry it kept.
 *
 * `web/src/lib/entryOrder.ts` implements the same rule for the client, which re-sorts when live entries
 * arrive; keep the two in sync (a tie-break mismatch makes the divider jump on the next message, D39).
 */
function orderEntries(entries: ThreadEntry[]): ThreadEntry[] {
  return [...entries].sort((a, b) => {
    const left = a.anchorSeq ?? a.seq;
    const right = b.anchorSeq ?? b.seq;
    if (left !== right) return left - right;
    const leftDivider = a.anchorSeq === undefined ? 1 : 0;
    const rightDivider = b.anchorSeq === undefined ? 1 : 0;
    return leftDivider - rightDivider;
  });
}

/** The chat window: how many of a topic's newest entries a `transcript()` call returns by default. */
export const TRANSCRIPT_LIMIT = 500;

/** `transcriptForTask` paging: page size, and a cap so a long dm cannot be scanned without bound. */
export const TRANSCRIPT_PAGE = 200;
export const TRANSCRIPT_MAX_PAGES = 50;

/** `historyPage` bounds: the read-back view pages in small chunks (PRD §14.6 M5). */
export const HISTORY_PAGE_DEFAULT = 50;
export const HISTORY_PAGE_MAX = 200;

/** `topics()` scan bounds: a conversation can hold tens of thousands of entries (D27). */
export const TOPIC_PAGE = 500;
export const TOPIC_MAX_RECORDS = 50000;

/** Sidebar preview: one line, at most 40 characters (D27). */
const clipPreview = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 40);

/** One `pi.reset`-delimited topic, as the sidebar lists it (PRD §14.6, D25). */
export type Topic = {
  /** ID of the segment's first entry — stable, and directly usable as `GET /entries?around=`. */
  id: string;
  /** 1-based, chronological; the newest topic is the last item, so `isCurrent` marks the tail. */
  index: number;
  /**
   * Time of the segment's first displayable entry that carries one, or `null` when none does.
   *
   * `EntryRecord` has no timestamp column, so the time can only come from what the writer put in
   * `data.at`. Entries written before that field existed — and entries the harness writes itself
   * (`pi.reset`, `pi.compaction`, assistant output) — have none, and `null` says so instead of inventing
   * a value. Order by `index` / `id`; never by this.
   */
  startedAt: number | null;
  /** Entries of this segment that survive `toThreadEntry` (i.e. what the viewer will actually show). */
  entryCount: number;
  /** First user message, whitespace collapsed, 40 chars at most; dividers never supply one. */
  preview: string;
  /** The last segment: everything after the most recent `pi.reset`. */
  isCurrent: boolean;
};

export type TopicsResult =
  | { ok: true; topics: Topic[]; truncated: boolean }
  | { ok: false; reason: 'conversation' };

/**
 * One page of the raw history. `entries` is always chronological (oldest first), whatever direction the
 * underlying scan ran, because the reader prepends older pages above what it already shows.
 */
export type HistoryPage = {
  readonly entries: ThreadEntry[];
  /** Continue toward **older** entries (`?cursor=`); `null` once the page reaches the first entry. */
  readonly nextCursor: Cursor | null;
  /** Continue toward **newer** entries; `null` once the page reaches the latest entry. */
  readonly prevCursor: Cursor | null;
};

/**
 * The read half of the thread model (D127): the current topic window, raw-history paging and the topic list.
 *
 * Built by `Platform` with the same `live` view it uses, and with a lazy `harness` getter because the harness
 * only exists after `start()` (same shape as `WorkService`). No state of its own.
 */
export class ThreadQuery {
  private readonly harness: () => Harness;
  private readonly live: ReturnType<typeof createLiveView>;

  constructor(deps: { harness: () => Harness; live: ReturnType<typeof createLiveView> }) {
    this.harness = deps.harness;
    this.live = deps.live;
  }

  /**
   * 读一页 entries；**会话已经不在库里**时给 `undefined`（R-17 段 2 / D204），别的错误照旧抛。
   *
   * 为什么需要它：删 Bot 时勾了「连同对话一起删」之后，行在 `runtime.db` 里已经没了，但本进程的
   * `CachedStorage` 可能还留着那条会话记录（pi-durable 没有删除 API，缓存也没有失效入口），于是
   * `conversation()` 还给得出手、读到 entries 才抛 `StorageRequestError: Unknown conversation: N`。
   * 重启之后这种会话连 `conversation()` 都拿不到，走各方法自己的早退——两条路给同一个答案：没有正文。
   * 这不是吞错：会话不存在与「没有条目」在显示层是同一件事，而**别的**错误（拿不到库、超时）继续抛。
   */
  private async entriesPage(
    conversation: Conversation,
    query: Parameters<Conversation['entries']>[0],
    limit: number,
    cursor: Cursor | undefined,
  ): Promise<Awaited<ReturnType<Conversation['entries']>> | undefined> {
    try {
      return await conversation.entries(query, limit, cursor, ctx);
    } catch (error) {
      if (!isUnknownConversation(error)) throw error;
      return undefined;
    }
  }

  /**
   * The active context only. A reset or a compaction moves the head, so earlier entries stay in
   * storage and in the recall index, but they are not this topic anymore.
   */
  async transcript(conversationId: string, limit = TRANSCRIPT_LIMIT): Promise<ThreadEntry[]> {
    return (await this.transcriptWindow(conversationId, limit)).entries;
  }

  /**
   * The **current topic's** messages, for the chat window.
   *
   * Reads the raw history (`entries()`), not `context()`: `context()` is the segment the *model* sees, so a
   * compaction would make everything before it disappear from the screen. Compaction is not a topic boundary
   * — the user still wants to read what they and the bot said (D39); only `pi.reset` starts a new topic, so
   * the window begins at the last reset entry and includes it (it renders as the divider).
   *
   * `truncated` says the topic is longer than `limit`: the newest `limit` entries are returned and the caller
   * must tell the user that the older ones are not shown (never truncate silently). This limit does not
   * contradict D25's "no scrolling across topics": topics are still separate, only long ones are windowed.
   */
  async transcriptWindow(
    conversationId: string,
    limit = TRANSCRIPT_LIMIT,
  ): Promise<{ entries: ThreadEntry[]; truncated: boolean }> {
    const conversation = await this.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return { entries: [], truncated: false };

    // Scan **newest first**: the window is the current topic, so the newest page either contains the last reset
    // (topic found, stop) or is entirely inside the topic. Reading from the head instead would walk the whole
    // 5,000-entry topic on every call, and both `GET /api/threads/:id` and the SSE snapshot call this.
    const newestFirst: EntryRecord[] = [];
    let cursor: Cursor | undefined;
    let boundaryFound = false;
    let reachedStart = false;
    // Hard cap: 50 pages × 200 = 10,000 records. Only a topic longer than that is cut by it; nothing older
    // than the topic boundary is scanned anyway, because the scan stops as soon as the reset is seen.
    for (let page = 0; page < TRANSCRIPT_MAX_PAGES; page += 1) {
      const chunk = await this.entriesPage(conversation, { order: 'descending' }, TRANSCRIPT_PAGE, cursor);
      // 会话不在库里了（见 `entriesPage` 的注释）：没有正文可返回。
      if (!chunk) return { entries: [], truncated: false };
      const resetAt = chunk.items.findIndex((record) => record.kind === 'pi.reset');
      if (resetAt >= 0) {
        // The reset starts this topic and belongs to it; everything older is another topic.
        newestFirst.push(...chunk.items.slice(0, resetAt + 1));
        boundaryFound = true;
        break;
      }
      newestFirst.push(...chunk.items);
      cursor = chunk.next;
      if (!cursor) {
        reachedStart = true;
        break;
      }
      // Enough to fill the window and no boundary in sight: everything older would be cut anyway, so stop.
      if (this.countDisplayable(newestFirst) >= limit) break;
    }

    // Warm the deletion index **before** mapping (D115): a tombstone (`app.bot-file-removed`) is appended after the
    // entry it removes, so mapping in display order on a cold process would render the deleted attachment once
    // before the tombstone was ever read. Two passes over an in-memory array, no extra IO.
    this.live.warmAttachmentTombstones(newestFirst);
    const entries = newestFirst
      .reverse()
      .map((record) => this.live.toThreadEntry(record))
      .filter((entry): entry is ThreadEntry => entry !== undefined);

    // `anchorSeq` only means something when the entry it points at is in the same window. An old compaction
    // (head truncated away, or a head that predates the topic) keeps its own position instead.
    const shown = new Set(entries.map((entry) => entry.id));
    for (const entry of entries) {
      if (entry.anchorSeq !== undefined && !shown.has(String(entry.anchorSeq))) entry.anchorSeq = undefined;
    }

    // Return **display order**, not raw id order: a compaction divider goes in front of the entry it compressed
    // (`anchorSeq`), which is where the context was actually cut. The client applies the same comparator when it
    // merges live entries, so the position is stable across the snapshot and every later `entries` event (D39).
    const ordered = orderEntries(entries);

    const truncated = ordered.length > limit || (!boundaryFound && !reachedStart);
    return { entries: truncated ? ordered.slice(-limit) : ordered, truncated };
  }

  /** How many of these records would survive `toThreadEntry` — the count `limit` is compared against. */
  private countDisplayable(records: readonly EntryRecord[]): number {
    let count = 0;
    for (const record of records) if (this.live.toThreadEntry(record) !== undefined) count += 1;
    return count;
  }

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
  async historyPage(
    conversationId: string,
    options: { limit: number; cursor?: Cursor; around?: string },
  ): Promise<{ ok: true; page: HistoryPage } | { ok: false; reason: 'conversation' | 'entry' }> {
    const conversation = await this.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return { ok: false, reason: 'conversation' };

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

    const page = await this.entriesPage(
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
    this.live.warmAttachmentTombstones(records);
    return {
      ok: true,
      page: {
        entries: chronological
          .map((record) => this.live.toThreadEntry(record))
          .filter((entry): entry is ThreadEntry => entry !== undefined),
        // The scan's own `next` points one way; the other side is derived from a one-entry probe on this
        // page's boundary, so a cursor is never assembled by hand.
        nextCursor: order === 'descending' ? page.next ?? null : await this.cursorBeyond(conversation, 'descending', oldest.id),
        prevCursor: order === 'ascending' ? page.next ?? null : await this.cursorBeyond(conversation, 'ascending', newest.id),
      },
    };
  }

  /**
   * The cursor that continues `order` **past** `boundary`: a one-entry scan starting at it returns the
   * boundary itself plus its continuation, so callers never need to know the storage cursor's shape.
   */
  private async cursorBeyond(
    conversation: Conversation,
    order: 'ascending' | 'descending',
    boundary: EntryId,
  ): Promise<Cursor | null> {
    const probe = await conversation.entries(
      order === 'ascending' ? { order, minEntryId: boundary } : { order, maxEntryId: boundary },
      1,
      undefined,
      ctx,
    );
    return probe.next ?? null;
  }

  /**
   * Split the raw history into topics at `pi.reset` boundaries (PRD §14.6 / §14.5 M5, D25/D27).
   *
   * Raw history, not `context()`: a reset is exactly what ends a topic, so the view that lists topics has
   * to see what the context no longer does. Read-only; nothing here changes what the model sees.
   *
   * Rules (D27):
   * - a reset entry **starts** the segment it opens — it is that segment's first entry, never the tail of
   *   the previous one;
   * - a segment holding nothing but resets is merged into the newer one it directly precedes, so
   *   consecutive resets do not produce empty topics;
   * - the segment before the first reset is returned too (`index` 1);
   * - the scan reads **newest first** and stops at `TOPIC_MAX_RECORDS`: what falls off is the oldest
   *   history, never the tail the user is looking at, so `isCurrent` stays correct when `truncated`.
   */
  async topics(conversationId: string, maxRecords = TOPIC_MAX_RECORDS): Promise<TopicsResult> {
    const conversation = await this.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return { ok: false, reason: 'conversation' };

    type Draft = {
      /** First entry of the segment: its reset, or the oldest entry of the open-ended first topic. */
      firstId: string;
      /** Oldest entry scanned into this draft so far; only used when no reset closes it. */
      oldestId?: string;
      entryCount: number;
      startedAt: number | null;
      fromUser?: string;
      fromAny?: string;
      /** Anything besides resets: what makes a segment worth returning on its own. */
      hasContent: boolean;
    };
    const drafts: Draft[] = [];
    let current: Draft | undefined;
    let truncated = false;
    let scanned = 0;
    let cursor: Cursor | undefined;

    for (;;) {
      const remaining = maxRecords - scanned;
      if (remaining <= 0) break;
      const chunk = await this.entriesPage(conversation, { order: 'descending' }, Math.min(TOPIC_PAGE, remaining), cursor);
      if (!chunk) return { ok: false, reason: 'conversation' };
      for (const record of chunk.items) {
        scanned += 1;
        const id = String(record.id);
        const entry = this.live.toThreadEntry(record);
        if (!current) current = { firstId: id, entryCount: 0, startedAt: null, hasContent: false };
        if (record.kind === 'pi.reset') {
          // A reset heads the segment it opens, so going backwards it is the last entry of the segment
          // being accumulated: that segment is complete right here.
          current.firstId = id;
          if (entry) current.entryCount += 1;
          drafts.push(current);
          current = undefined;
          continue;
        }
        current.oldestId = id;
        current.hasContent = true;
        if (!entry) continue;
        current.entryCount += 1;
        // Reading backwards, the last value written is the earliest one — which is what a topic reports.
        if (entry.ts > 0) current.startedAt = entry.ts;
        if (entry.role === 'divider') continue;
        if (entry.text.trim()) {
          current.fromAny = entry.text;
          if (entry.role === 'user') current.fromUser = entry.text;
        }
      }
      cursor = chunk.next;
      if (!cursor) break;
      if (scanned >= maxRecords) {
        truncated = true;
        log.warn(`topics(${conversationId}): stopped after ${scanned} entries; older topics are missing`);
        break;
      }
    }
    if (current) {
      // The oldest topic: no reset above it, so it starts at the oldest entry we saw. Under `truncated`
      // that is not its real start and `entryCount` only covers the scanned part.
      current.firstId = current.oldestId ?? current.firstId;
      drafts.push(current);
    }

    // An empty (reset-only) segment merges into the newer segment it directly precedes; the merged one
    // keeps the earliest reset as its head, which is what a viewer jump has to land on.
    const merged: Draft[] = [];
    for (const draft of drafts) {
      const newer = merged[merged.length - 1];
      if (!draft.hasContent && newer) {
        newer.entryCount += draft.entryCount;
        newer.firstId = draft.firstId;
        newer.startedAt = draft.startedAt ?? newer.startedAt;
        newer.fromAny = draft.fromAny ?? newer.fromAny;
        newer.fromUser = draft.fromUser ?? newer.fromUser;
        continue;
      }
      merged.push(draft);
    }

    merged.reverse();
    return {
      ok: true,
      truncated,
      topics: merged.map((draft, offset) => ({
        id: draft.firstId,
        index: offset + 1,
        startedAt: draft.startedAt,
        entryCount: draft.entryCount,
        preview: clipPreview(draft.fromUser ?? draft.fromAny ?? ''),
        isCurrent: offset === merged.length - 1,
      })),
    };
  }
}
