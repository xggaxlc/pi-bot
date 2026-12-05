import { createLogger } from '../../log.js';

export const log = createLogger('platform');

/**
 * 派单工具的唯一服务端对照（W-w）：只认 `assign_task`。
 *
 * `delegate_task` 已经不存在（`bot-comm.ts` 的 `assign_task` 取代了它），留着它只会让「工具改名 → 折叠悄悄失效」。
 * 工具名对照**只在服务端这一处**：前端读 `entry.isDispatch`，不再自己比对工具名（07-spec-web-batch2 §3 第 4 条）。
 */
export const DISPATCH_TOOL_NAME = 'assign_task';

/** `lastContextTokens` cap: conversations are few, this only guards against unbounded growth. */
export const CONTEXT_TOKEN_CACHE_MAX = 256;
export const INDEX_FLUSH_DELAY_MS = 50;
export const INDEX_FLUSH_CONTINUE_MS = 10;
export const INDEX_DRAIN_BATCH_LIMIT = 25;
export const INDEX_DRAIN_BUDGET_MS = 25;
/**
 * Per-tick work is bounded by **bytes** as well as item count: 25 items is fine for chat messages and a
 * multi-second stall for 25 × 12KB tool results (each one is an fts5 insert). 1MB per tick keeps a single
 * slice around a few milliseconds.
 */
export const INDEX_DRAIN_BUDGET_BYTES = 1_000_000;
/**
 * Hard cap on the in-memory chunk queue.
 *
 * The queue used to be unbounded: a cold recall reindex of 196 threads enqueued ~30k entries (941MB RSS peak)
 * faster than the 25-items-per-tick drain could retire them. Over the cap the **oldest** entries are dropped
 * and counted — never silently: `indexQueueStats().dropped` and one warning per `INDEX_QUEUE_DROP_LOG_EVERY`.
 * A drop is safe because the caller only advances `recall_seed_head` for entries that actually reached
 * `chunks`, so a dropped entry is simply re-queued on the next boot instead of being skipped forever.
 */
export const INDEX_QUEUE_MAX = 10_000;
/**
 * How many chunks one drain slice writes in a single transaction.
 *
 * Batching is where the reindex cost lives: every chunk is two hand-written statements (`chunks` + the
 * external-content `chunks_fts`), so the per-row `BEGIN IMMEDIATE`/`COMMIT` used to dominate. 25 matches
 * `INDEX_DRAIN_BATCH_LIMIT` — one timer tick is one transaction, so a flush still hands the event loop back at the
 * same cadence as before.
 */
export const INDEX_WRITE_BATCH_MAX = 25;
export const INDEX_QUEUE_DROP_LOG_EVERY = 1_000;
/**
 * How far the **array** may grow past `INDEX_QUEUE_MAX` before the consumed prefix is forcibly reclaimed.
 *
 * The cap bounds `pending` (array minus cursor). In a sustained flood the cursor advances while the array keeps
 * growing, so without a slack the array would quietly become the memory hog the cap was written to prevent.
 * Reclaiming every `INDEX_QUEUE_MAX / 2` dropped rows costs `O(INDEX_QUEUE_MAX)` each time, i.e. O(1) amortised per
 * dropped chunk — the same shape as the half-consumed rule, with a bound the cap path can rely on.
 */
export const INDEX_QUEUE_COMPACT_SLACK = INDEX_QUEUE_MAX >> 1;
/** `reindexThreads` pauses while the queue sits above this, so the cap is a safety net, not the normal path. */
export const INDEX_QUEUE_BACKPRESSURE = 2_000;
/** How long `stop()` may spend flushing chunks before giving up; leftovers stay un-watermarked and re-seed. */
export const INDEX_STOP_FLUSH_DEADLINE_MS = 10_000;

/**
 * Deadline for the shutdown flush. Read per call so a test (or an operator with a slow disk) can shorten it
 * without re-importing the module; a non-numeric value falls back to 10s.
 */
export function stopFlushDeadlineMs(): number {
  const raw = process.env.PI_BOT_INDEX_STOP_FLUSH_MS;
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : INDEX_STOP_FLUSH_DEADLINE_MS;
}
