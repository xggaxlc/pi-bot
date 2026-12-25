import type { EntryRecord } from '@earendil-works/pi-durable';
import {
  INDEX_DRAIN_BATCH_LIMIT,
  INDEX_DRAIN_BUDGET_BYTES,
  INDEX_DRAIN_BUDGET_MS,
  INDEX_FLUSH_CONTINUE_MS,
  INDEX_FLUSH_DELAY_MS,
  INDEX_QUEUE_COMPACT_SLACK,
  INDEX_QUEUE_DROP_LOG_EVERY,
  INDEX_QUEUE_MAX,
  INDEX_WRITE_BATCH_MAX,
  log,
  stopFlushDeadlineMs,
} from './constants.js';
import type { Projection } from './projection.js';
import type { IndexChunk, IndexEntryOutcome, LiveViewDeps } from './types.js';

export function createIndexQueue(deps: LiveViewDeps, linked: Projection) {
  return {
    threads: deps.threads,
    memoryDb: deps.memoryDb,
    toThreadEntry: linked.toThreadEntry,

    indexEntry(conversationId: string, record: EntryRecord): IndexEntryOutcome {
      const entry = this.toThreadEntry(record);
      if (entry?.role === 'assistant' && entry.telemetry && deps.recordEntryTelemetry) {
        const { ttftMs, tokensPerSecond, durationMs, thinkingDurationMs, toolCallCount } = entry.telemetry;
        if (
          ttftMs !== undefined ||
          tokensPerSecond !== undefined ||
          durationMs !== undefined ||
          thinkingDurationMs !== undefined ||
          toolCallCount !== undefined
        ) {
          try {
            deps.recordEntryTelemetry({
              entryId: String(record.id),
              conversationId,
              ttftMs,
              tokensPerSecond,
              durationMs,
              thinkingDurationMs,
              toolCallCount,
            });
          } catch (error) {
            log.warn('record entry telemetry failed', error);
          }
        }
      }
      if (!entry || entry.role === 'secret-request' || record.kind === 'app.ext-card') return 'skipped';
      // Design §7.1: tool results are indexed too, truncated to 2,000 characters and tagged `tool`;
      // thinking is never indexed. `toThreadEntry` already dropped the model's reasoning blocks.
      const text =
        entry.role === 'tool'
          ? entry.text.slice(0, 2000)
          : !entry.text.trim() && entry.slashCommand
            ? entry.slashCommand.raw
            : entry.text;
      // Only **blank** entries are unindexable. A 1–2 character message used to be dropped here (and inside
      // `MemoryDb.indexChunk`), which permanently removed the most common Chinese acknowledgements — 「好」
      // 「收到」「可以」 — from recall. Short is not empty: a two-character chunk is still reachable through the
      // LIKE fallback in `MemoryDb.searchChunks` (the trigram index needs three characters), and a longer query
      // that contains the short text matches it too.
      if (!text.trim()) return 'skipped';
      // Design §7.1 also wants compaction summaries searchable, so they get their own kind.
      const kind = record.kind === 'pi.compaction' ? 'summary' : entry.role;
      const botId = this.botIdOf(conversationId);
      this.pushIndexChunk({
        conversationId,
        entryId: String(record.id),
        botId,
        kind,
        // chunk 的 `ts` = **入索引时间**，只服务 `since` 过滤与排序，不用于渲染。
        // entry 自己的 `ts` 缺失即 0（D28：assistant 输出与工具结果由底座写入，没有 `data.at`），
        // 直接拿它入索引会让这些 chunk 永远排在最后、并被 `AND c.ts >= ?` 过滤掉 —— 检索等于只看得到用户消息。
        // 幂等：`MemoryDb.indexChunk` 对同一 (conversation_id, entry_id) 直接返回，重复索引不会刷新这个时间。
        ts: entry.ts || Date.now(),
        text,
      });
      return 'queued';
    },

    /**
     * Enqueue one chunk, enforcing `INDEX_QUEUE_MAX`: at the cap the **oldest** entries are dropped and counted.
     * Dropping is safe (nothing was watermarked, the next boot re-reads them from the seed head) but never silent —
     * `indexQueueStats().dropped` plus one warning per `INDEX_QUEUE_DROP_LOG_EVERY` entries.
     */
    pushIndexChunk(chunk: IndexChunk): void {
      this.normalizeIndexCursor();
      const overflow = this.pendingIndexChunks() - INDEX_QUEUE_MAX + 1;
      if (overflow > 0) {
        // Dropping is a cursor move, not a `splice(0, n)`: the consumed rows are already invisible to the drain,
        // so the oldest pending ones just become consumed too and `compactIndexQueue` reclaims both later.
        this.indexQueueCursor += overflow;
        this.indexDropped += overflow;
        if (this.indexDropped >= this.nextDropLogAt) {
          this.nextDropLogAt = this.indexDropped + INDEX_QUEUE_DROP_LOG_EVERY;
          log.warn(
            `recall index queue at its ${INDEX_QUEUE_MAX} cap: dropped ${this.indexDropped} oldest chunk(s) so far; ` +
              'they stay un-watermarked and get re-queued on the next boot',
          );
        }
      }
      this.memoryIndexQueue.push(chunk);
      // Keeps the array itself bounded while the cap is discarding: the cursor, not the array, is what the cap
      // bounds, so a sustained flood is reclaimed every `INDEX_QUEUE_COMPACT_SLACK` drops (amortised O(1) a chunk).
      if (this.memoryIndexQueue.length > INDEX_QUEUE_MAX + INDEX_QUEUE_COMPACT_SLACK) this.compactIndexQueue(true);
      this.flushIndexQueue();
    },

    /**
     * `botId` of a conversation, resolved in the only order that is synchronously available: the local cache (fed
     * at startup and on every fresh hit) → the thread service's index cache → nothing. A miss is remembered so a
     * dawning conversation is not re-resolved for every entry, and warned once per conversation: chunks without a
     * bot are unsearchable, so a silent miss is a silent hole.
     */
    botIdOf(conversationId: string): string {
      const cached = this.threadCache.get(conversationId)?.botId;
      if (cached) return cached;
      const resolved = this.threads.botIdOf(conversationId) ?? '';
      if (resolved) {
        this.threadCache.set(conversationId, { botId: resolved });
        return resolved;
      }
      if (!this.warnedNoBot.has(conversationId)) {
        this.warnedNoBot.add(conversationId);
        log.warn(`no botId for conversation ${conversationId}; its entries are indexed without one`);
      }
      return '';
    },

    threadCache: new Map<string, { botId: string }>(),
    warnedNoBot: new Set<string>(),
    /**
     * The queue is a **log plus a cursor**, never `shift()`ed: shifting a 10 000-element array per chunk is O(n) a
     * row, i.e. O(n²) a flush, and it was the second-largest cost of the cold reindex after the per-row commit.
     * `memoryIndexQueue[0 .. indexQueueCursor)` is consumed, `[indexQueueCursor .. length)` is pending.
     */
    memoryIndexQueue: [] as IndexChunk[],
    /** First unconsumed index in `memoryIndexQueue`; always `compactIndexQueue()`-normalised before a slice. */
    indexQueueCursor: 0,
    /** Chunks the queue cap discarded; never reset, it is a lifetime counter (see `indexQueueStats`). */
    indexDropped: 0,
    nextDropLogAt: INDEX_QUEUE_DROP_LOG_EVERY,
    flushScheduled: false,
    flushTimer: undefined as ReturnType<typeof setTimeout> | undefined,

    /** Chunks still waiting to be written: the queue minus everything the cursor has already consumed. */
    pendingIndexChunks(): number {
      return Math.max(0, this.memoryIndexQueue.length - this.indexQueueCursor);
    },

    /** Clamp a cursor that a caller moved the array out from under (`memoryIndexQueue.length = 0` in tests). */
    normalizeIndexCursor(): void {
      if (this.indexQueueCursor > this.memoryIndexQueue.length) this.indexQueueCursor = this.memoryIndexQueue.length;
      if (this.indexQueueCursor < 0) this.indexQueueCursor = 0;
    },

    /**
     * Reclaim the consumed prefix once it is at least half the array.
     *
     * That threshold is what makes the cursor free: each `splice` costs O(len) and drops `>= len / 2` rows, so the
     * amortised cost is O(1) per chunk. Compacting on every call (`consumed > 0`) would be O(n) per row again,
     * which is exactly the `shift()` this replaced.
     *
     * `force` bypasses the threshold for the one caller that must keep the array itself bounded: at the cap the
     * cursor advances without the array growing past `INDEX_QUEUE_MAX + INDEX_QUEUE_COMPACT_SLACK` (see
     * `pushIndexChunk`), because that path is the memory-pressure path the cap exists for.
     */
    compactIndexQueue(force = false): void {
      this.normalizeIndexCursor();
      const consumed = this.indexQueueCursor;
      if (consumed === 0) return;
      if (!force && consumed * 2 < this.memoryIndexQueue.length) return;
      this.memoryIndexQueue.splice(0, consumed);
      this.indexQueueCursor = 0;
    },

    /** Queue depth, lifetime drop count and the cap, for `/health`-style diagnostics and tests. */
    indexQueueStats(): { pending: number; dropped: number; max: number } {
      return { pending: this.pendingIndexChunks(), dropped: this.indexDropped, max: INDEX_QUEUE_MAX };
    },

    /** Chunks are indexed outside the view callback: `advance` must never block a commit. */
    flushIndexQueue(delayMs = INDEX_FLUSH_DELAY_MS): void {
      if (this.flushScheduled) return;
      this.flushScheduled = true;
      this.flushTimer = setTimeout(() => {
        this.flushScheduled = false;
        this.flushTimer = undefined;
        this.drainIndexQueue({
          maxItems: INDEX_DRAIN_BATCH_LIMIT,
          budgetMs: INDEX_DRAIN_BUDGET_MS,
          maxBytes: INDEX_DRAIN_BUDGET_BYTES,
        });
        if (this.pendingIndexChunks() > 0) {
          this.flushIndexQueue(INDEX_FLUSH_CONTINUE_MS);
        }
      }, delayMs);
      this.flushTimer.unref?.();
    },

    /**
     * Write queued chunks. Every bound is optional and independent:
     *
     * - `maxItems` / `maxBytes` — how much one slice may cover (timer flushes slice so `/health` stays responsive);
     * - `budgetMs` — wall clock for one slice, counted from the first chunk;
     * - `until` — an absolute `performance.now()` deadline. Unlike `budgetMs` it also stops a slice that has not
     *   started yet (drain returns immediately), which is what makes `flushIndexNow(deadline)` a real deadline.
     *
     * Rows are written in **batches** (`INDEX_WRITE_BATCH_MAX`), one transaction each: a cold reindex used to pay a
     * `BEGIN IMMEDIATE` / `COMMIT` per chunk. A bounded slice still writes its **first** chunk on its own, so the
     * promise that `flushIndexNow(0)` makes progress is exactly one row — never a whole batch after a deadline;
     * every batch after that is started only when the deadline has not passed yet.
     *
     * Returns how many chunks were written.
     */
    drainIndexQueue(limit?: { maxItems?: number; budgetMs?: number; maxBytes?: number; until?: number }): number {
      const maxItems = limit?.maxItems ?? Number.POSITIVE_INFINITY;
      const budgetMs = limit?.budgetMs ?? Number.POSITIVE_INFINITY;
      const maxBytes = limit?.maxBytes ?? Number.POSITIVE_INFINITY;
      const until = limit?.until ?? Number.POSITIVE_INFINITY;
      const started = limit ? performance.now() : 0;
      this.normalizeIndexCursor();
      let processed = 0;
      let bytes = 0;
      /**
       * The same bounds, checked at the same points as the per-row loop they replace: before every chunk except the
       * very first one of a bounded slice. `offset` is how many rows of the batch being built are already reserved —
       * so this still stops on the deadline *between* rows rather than after a whole transaction.
       */
      const exhausted = (offset: number): boolean => {
        if (!limit) return false;
        if (processed + offset === 0) return false;
        const now = performance.now();
        return now - started >= budgetMs || now >= until;
      };
      /**
       * A **bounded** slice writes its first chunk on its own: that is the only row the deadline can promise to
       * finish, and it is what keeps `flushIndexNow(0)` at exactly one row instead of one batch. After that, the
       * deadline is honoured per batch — a batch that has started is not abandoned half-way.
       */
      let batchCap = limit ? 1 : INDEX_WRITE_BATCH_MAX;
      while (processed < maxItems && bytes < maxBytes) {
        const pending = this.pendingIndexChunks();
        if (pending === 0 || exhausted(0)) break;
        const batch: IndexChunk[] = [];
        while (batch.length < batchCap && batch.length < pending && processed + batch.length < maxItems) {
          if (exhausted(batch.length)) break;
          if (bytes >= maxBytes) break;
          const chunk = this.memoryIndexQueue[this.indexQueueCursor + batch.length]!;
          batch.push(chunk);
          bytes += chunk.text.length;
        }
        if (batch.length === 0) break;
        this.indexQueueCursor += batch.length;
        processed += batch.length;
        this.writeIndexBatch(batch);
        this.compactIndexQueue();
        batchCap = INDEX_WRITE_BATCH_MAX;
      }
      this.compactIndexQueue();
      return processed;
    },

    /**
     * One transaction for the whole batch. If it fails, the batch is retried **row by row** so a single bad chunk
     * (an OOM-sized text, a corrupt row) is logged and skipped instead of taking the rest of the batch with it —
     * the drain has always been failure-tolerant per chunk, and batching must not turn that into all-or-nothing.
     */
    writeIndexBatch(batch: readonly IndexChunk[]): void {
      for (const chunk of batch) {
        if (!chunk.botId) chunk.botId = this.botIdOf(chunk.conversationId);
      }
      try {
        this.memoryDb.indexChunksBatch(batch);
      } catch (error) {
        log.warn('index batch failed, retrying row by row', error);
        for (const chunk of batch) {
          try {
            this.memoryDb.indexChunk(chunk);
          } catch (rowError) {
            log.warn('index failed', rowError);
          }
        }
      }
    },

    /**
     * Shutdown: the queue is written by a 50ms timer, and `db.close()` has no ordering against it, so the batch
     * still waiting would be lost (or throw after the database closed). Called before anything is closed.
     *
     * It takes a **deadline**, because the old unbounded version made `stop()` itself the outage: a 35k-chunk
     * backlog took 112 seconds to flush, and a restart or a second upgrade in that window hits the systemd
     * `TimeoutStopSec`. Whatever does not fit stays in the queue (and out of `chunks`), which is safe by design:
     * the recall watermark only moves for entries already persisted, so the next boot re-seeds the leftovers.
     */
    flushIndexNow(deadlineMs: number = stopFlushDeadlineMs()): { drained: number; pending: number; timedOut: boolean } {
      if (this.flushTimer !== undefined) {
        clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
      }
      this.flushScheduled = false;
      const waitMs = Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs) : Number.POSITIVE_INFINITY;
      const before = this.pendingIndexChunks();
      let drained = 0;
      try {
        drained = this.drainIndexQueue({ until: performance.now() + waitMs });
      } catch (error) {
        log.warn('flushing the index on shutdown failed', error);
      }
      const pending = this.pendingIndexChunks();
      const timedOut = pending > 0;
      if (timedOut && before > 0) {
        log.warn(
          `recall index flush stopped at its ${Math.round(waitMs)}ms deadline: ${drained}/${before} chunk(s) written, ` +
            `${pending} left queued but not watermarked (the next boot re-seeds them)`,
        );
      }
      return { drained, pending, timedOut };
    },

    rememberBot(conversationId: string, botId: string): void {
      this.threadCache.set(conversationId, { botId });
    },

    /** Non-warning lookup used by synchronous commit observers (checks Pass-1 threadCache before threads index). */
    peekBotId(conversationId: string): string | undefined {
      return this.threadCache.get(conversationId)?.botId ?? this.threads.botIdOf(conversationId);
    },
  };
}

export type IndexQueuePart = ReturnType<typeof createIndexQueue>;
