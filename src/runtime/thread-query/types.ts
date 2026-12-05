import type { Cursor } from '@earendil-works/pi-durable';
import type { ThreadEntry } from '../live-view.js';

/**
 * One page of a task's execution trace, chronological (oldest first) like {@link HistoryPage}.
 *
 * `nextCursor` continues toward **older** steps and is `null` once the page reaches the first record of the
 * execution — the console's "load earlier" stops exactly there.
 */
export type TranscriptPage = {
  readonly entries: ThreadEntry[];
  readonly nextCursor: Cursor | null;
};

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
  /** Next chronological topic's first entry id, or `null` for the current topic. */
  nextTopicId?: string | null;
};

export type TopicsResult =
  | { ok: true; topics: Topic[]; truncated: boolean }
  | { ok: false; reason: 'conversation' };

/**
 * One page of the topic list, **newest first**.
 *
 * Why the order lives on the server: a page is a window over a sorted sequence, so whoever sorts has to be the
 * one who pages. Sorting a page in the browser only reorders *that* page — page 1 (the oldest batch, under the
 * legacy ascending order) would show its own newest item first while page 2 still held older topics than
 * everything on page 1. The cursor is taken on the same order, so the two can never disagree.
 *
 * `index` stays the topic's true 1-based chronological position, so "#7" still names the seventh topic of the
 * conversation however the list is paged or displayed.
 */
export type TopicsPage = {
  readonly topics: Topic[];
  /** Continue toward **older** topics (`?cursor=`); `null` once the page holds the oldest one. */
  readonly nextCursor: string | null;
  /** Every topic the scan found, not just this page — the sidebar can say "50 / 137". */
  readonly total: number;
  /** The underlying scan stopped at its cap: topics older than the returned window may be missing. */
  readonly truncated: boolean;
};

export type TopicsPageResult = { ok: true; page: TopicsPage } | { ok: false; reason: 'conversation' };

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
