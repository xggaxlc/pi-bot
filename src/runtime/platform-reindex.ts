import { createLogger } from '../log.js';
import type { MemoryDb } from '../memory/db.js';
import type { ConversationService } from './conversation-service.js';
import { INDEX_QUEUE_BACKPRESSURE, type createLiveView } from './live-view.js';
import type { ThreadService } from './threads.js';

const log = createLogger('platform');

// Background recall seeding yields across macrotasks because NodeSqliteStorage settles reads synchronously.
const REINDEX_INITIAL_DELAY_MS = 50;
const REINDEX_THREAD_PAUSE_MS = 10;
const REINDEX_SKIP_YIELD_COUNT = 16;
const REINDEX_SKIP_BUDGET_MS = 15;
const REINDEX_QUEUE_DRAIN_TIMEOUT_MS = 5_000;
const REINDEX_QUEUE_DRAIN_POLL_MS = 20;
/** How long a catch-up conversation waits for `memoryIndexQueue` to empty before deferring to the next boot. */
const REINDEX_QUEUE_EMPTY_TIMEOUT_MS = 30_000;
/** Per-thread `'more'` rounds per boot: each round either queues up to the budget or advances the watermark. */
const REINDEX_MAX_CATCHUP_ROUNDS_PER_THREAD = 1_000;

export interface PlatformReindexHost {
  readonly conversations: Pick<ConversationService, 'startCommitObserver' | 'oldestEntryId' | 'seedThreadIndex'>;
  readonly threads: () => Pick<ThreadService, 'threads'>;
  readonly live: Pick<ReturnType<typeof createLiveView>, 'rememberBot' | 'indexQueueStats'>;
  readonly memoryDb: MemoryDb;
  readonly isStopping: () => boolean;
  readonly setCancel: (cancel: (() => void) | undefined) => void;
  readonly getCancel: () => (() => void) | undefined;
}

function waitForReindexSlot(host: PlatformReindexHost, delayMs: number): Promise<boolean> {
  if (host.isStopping()) return Promise.resolve(false);
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (host.getCancel() === cancel) host.setCancel(undefined);
      resolve(false);
    };
    host.setCancel(cancel);
    timer = setTimeout(() => {
      timer = undefined;
      if (host.getCancel() === cancel) host.setCancel(undefined);
      resolve(!host.isStopping());
    }, delayMs);
    timer.unref?.();
  });
}

/**
 * Keep the chunk queue under its cap while seeding: without this the cold reindex enqueues ~30k entries faster
 * than the 25-chunks-per-tick drain retires them (941MB RSS peak), and `INDEX_QUEUE_MAX` starts dropping.
 */
async function drainIndexQueueBeforeSeeding(host: PlatformReindexHost): Promise<void> {
  if (host.live.indexQueueStats().pending <= INDEX_QUEUE_BACKPRESSURE) return;
  const started = Date.now();
  while (
    !host.isStopping() &&
    host.live.indexQueueStats().pending > INDEX_QUEUE_BACKPRESSURE &&
    Date.now() - started < REINDEX_QUEUE_DRAIN_TIMEOUT_MS
  ) {
    if (!(await waitForReindexSlot(host, REINDEX_QUEUE_DRAIN_POLL_MS))) return;
  }
}

/**
 * One-time backfill for history the retired per-conversation 2000-chunk cap left out of the recall index.
 */
async function resetPrunedRecallWatermarks(
  host: PlatformReindexHost,
  threads: readonly { conversationId: string }[],
): Promise<{ ok: boolean; reset: number } | undefined> {
  let reset = 0;
  let failed = false;
  let checkedSinceYield = 0;
  let sliceStart = performance.now();
  for (let i = 0; i < threads.length; i += 1) {
    if (host.isStopping()) return undefined;
    const conversationId = threads[i]!.conversationId;
    try {
      if (host.memoryDb.recallSeedHead(conversationId) !== undefined) {
        const oldest = await host.conversations.oldestEntryId(conversationId);
        if (oldest !== undefined) {
          const indexed = host.memoryDb.minIndexedEntryId(conversationId);
          if (indexed === undefined || indexed > oldest) {
            host.memoryDb.resetRecallSeedHead(conversationId);
            reset += 1;
          }
        }
      }
    } catch (error) {
      failed = true;
      log.warn(`recall backfill check failed for ${conversationId}`, error);
    }
    checkedSinceYield += 1;
    if (checkedSinceYield >= REINDEX_SKIP_YIELD_COUNT || performance.now() - sliceStart >= REINDEX_SKIP_BUDGET_MS) {
      if (!(await waitForReindexSlot(host, 0))) return undefined;
      checkedSinceYield = 0;
      sliceStart = performance.now();
    }
  }
  return { ok: !failed, reset };
}

/** Wait until `memoryIndexQueue` is empty; `false` when stopping or the timeout bites. */
async function waitForIndexQueueEmpty(host: PlatformReindexHost): Promise<boolean> {
  const started = Date.now();
  while (
    !host.isStopping() &&
    host.live.indexQueueStats().pending > 0 &&
    Date.now() - started < REINDEX_QUEUE_EMPTY_TIMEOUT_MS
  ) {
    if (!(await waitForReindexSlot(host, REINDEX_QUEUE_DRAIN_POLL_MS))) return false;
  }
  if (host.isStopping()) return false;
  const pending = host.live.indexQueueStats().pending;
  if (pending > 0) {
    log.warn(
      `recall backfill paused: index queue still holds ${pending} chunk(s) after ${REINDEX_QUEUE_EMPTY_TIMEOUT_MS}ms; ` +
        'remaining history resumes from its watermark on the next boot',
    );
    return false;
  }
  return true;
}

export async function reindexPlatformThreads(host: PlatformReindexHost): Promise<void> {
  try {
    host.conversations.startCommitObserver();
    const threads = await host.threads().threads();
    for (const thread of threads) {
      host.live.rememberBot(thread.conversationId, thread.botId);
    }
    // Yield via macrotask before scanning threads so httpServer.listen() and /health are never starved.
    if (!(await waitForReindexSlot(host, REINDEX_INITIAL_DELAY_MS))) return;
    if (!host.memoryDb.recallBackfillDone()) {
      const backfill = await resetPrunedRecallWatermarks(host, threads);
      if (backfill === undefined) return;
      if (backfill.reset > 0) {
        log.info(`recall backfill: reset watermark for ${backfill.reset} conversation(s) to re-index full history`);
      }
      if (backfill.ok) host.memoryDb.markRecallBackfillDone();
    }
    let scanned = 0;
    let skipped = 0;
    let skippedSinceYield = 0;
    let sliceStart = performance.now();
    for (let i = 0; i < threads.length && !host.isStopping(); i += 1) {
      const conversationId = threads[i]!.conversationId;
      let outcome = await host.conversations.seedThreadIndex(conversationId, host.memoryDb);
      for (let round = 0; outcome === 'more' && !host.isStopping(); round += 1) {
        if (round >= REINDEX_MAX_CATCHUP_ROUNDS_PER_THREAD) break;
        if (!(await waitForIndexQueueEmpty(host))) return;
        if (!(await waitForReindexSlot(host, 0))) return;
        outcome = await host.conversations.seedThreadIndex(conversationId, host.memoryDb);
      }
      if (host.isStopping()) return;
      if (outcome === 'scanned') scanned += 1;
      else skipped += 1;
      if (i + 1 >= threads.length) break;
      if (outcome === 'scanned') {
        await drainIndexQueueBeforeSeeding(host);
        if (!(await waitForReindexSlot(host, REINDEX_THREAD_PAUSE_MS))) return;
        skippedSinceYield = 0;
        sliceStart = performance.now();
      } else {
        skippedSinceYield += 1;
        if (skippedSinceYield >= REINDEX_SKIP_YIELD_COUNT || performance.now() - sliceStart >= REINDEX_SKIP_BUDGET_MS) {
          if (!(await waitForReindexSlot(host, 0))) return;
          skippedSinceYield = 0;
          sliceStart = performance.now();
        }
      }
    }
    if (!host.isStopping()) {
      log.info(
        `seeded recall index for ${threads.length} thread(s) (scanned=${scanned}, unchanged=${skipped}, on-demand subscriptions active)`,
      );
    }
  } catch (error) {
    if (!host.isStopping()) log.warn('background recall index seeding failed', error);
  }
}
