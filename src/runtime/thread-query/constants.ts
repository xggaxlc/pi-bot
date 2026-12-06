/** How many of a topic's newest entries a `transcript()` call returns by default (internal / non-window reads). */
export const TRANSCRIPT_LIMIT = 500;

/**
 * First screen of the DM chat window (`GET /api/threads/:cid`) and the SSE snapshot fallback.
 * Counts visible chat messages (excluding collapsible process steps, D281).
 * Older messages in the same topic are loaded with `GET /api/threads/:cid/entries?withinTopic=1`.
 * Must stay aligned with the HTTP window so a snapshot cannot re-inflate a 50-message first page (D264 / D281).
 */
export const TRANSCRIPT_WINDOW_DEFAULT = 50;

/** Default & max page size for lazy process-group range reads (`fromSeq`..`toSeq`, D281). */
export const PROCESS_RANGE_DEFAULT = 200;
export const PROCESS_RANGE_MAX = 1000;

/** `transcriptForTask` paging: page size, and a cap so a long dm cannot be scanned without bound. */
export const TRANSCRIPT_PAGE = 200;
export const TRANSCRIPT_MAX_PAGES = 50;

/** `historyPage` bounds: the read-back view pages in small chunks (PRD §14.6 M5). */
export const HISTORY_PAGE_DEFAULT = 50;
export const HISTORY_PAGE_MAX = 200;

/** `transcriptPage` (the console's "load earlier steps") pages as large as the read-back view. */
export const TRANSCRIPT_PAGE_MAX = HISTORY_PAGE_MAX;

/** `topics()` scan bounds: a conversation can hold tens of thousands of entries (D27). */
export const TOPIC_PAGE = 500;
export const TOPIC_MAX_RECORDS = 50000;

/** `topicsPage()` bounds: the sidebar asks for a window, never the whole list. */
export const TOPIC_LIST_DEFAULT = 50;
export const TOPIC_LIST_MAX = 200;

/** Internal cache bounds (not re-exported from index.ts). */
export const SPEC_CACHE_MAX = 512;
export const TOPIC_MARK_MAX = 512;
