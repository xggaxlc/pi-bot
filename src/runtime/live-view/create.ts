import { createToolCallArgsCache } from '../live-view-entry-helpers.js';
import { createAttachmentTombstoneCache } from '../live-view-entries.js';
import { createIndexQueue } from './index-queue.js';
import { createProjection } from './projection.js';
import type { LiveViewDeps } from './types.js';

/**
 * Builds the conversation view: entries, the live state the UI follows, and the recall index behind
 * `memory_search`. A factory rather than a class: the four collaborators above plus its own caches are all it
 * needs.
 */
export function createLiveView(deps: LiveViewDeps) {
  const tombstones = createAttachmentTombstoneCache();
  const toolCallArgs = createToolCallArgsCache();
  const projection = createProjection(deps, tombstones, toolCallArgs);
  const indexQueue = createIndexQueue(deps, projection);
  return {
    store: projection.store,
    models: projection.models,
    threads: projection.threads,
    memoryDb: projection.memoryDb,
    lastContextTokens: projection.lastContextTokens,
    lastAcpContextWindow: projection.lastAcpContextWindow,
    lastCacheMetrics: projection.lastCacheMetrics,
    lastTtftMs: projection.lastTtftMs,
    lastTokensPerSecond: projection.lastTokensPerSecond,
    hiddenAttachments: projection.hiddenAttachments,
    markAttachmentHidden: projection.markAttachmentHidden,
    isAttachmentHidden: projection.isAttachmentHidden,
    warmAttachmentTombstones: projection.warmAttachmentTombstones,
    warmToolCalls: projection.warmToolCalls,
    hasToolCall: projection.hasToolCall,
    attachmentsFor: projection.attachmentsFor,
    liveFrom: projection.liveFrom,
    enrichLiveState: projection.enrichLiveState,
    rememberContextTokens: projection.rememberContextTokens,
    rememberCacheMetrics: projection.rememberCacheMetrics,
    rememberTtftMs: projection.rememberTtftMs,
    rememberTokensPerSecond: projection.rememberTokensPerSecond,
    lastEntryUsage: projection.lastEntryUsage,
    toThreadEntry: projection.toThreadEntry,
    indexEntry: indexQueue.indexEntry,
    pushIndexChunk: indexQueue.pushIndexChunk,
    botIdOf: indexQueue.botIdOf,
    threadCache: indexQueue.threadCache,
    warnedNoBot: indexQueue.warnedNoBot,
    memoryIndexQueue: indexQueue.memoryIndexQueue,
    indexQueueCursor: indexQueue.indexQueueCursor,
    indexDropped: indexQueue.indexDropped,
    nextDropLogAt: indexQueue.nextDropLogAt,
    flushScheduled: indexQueue.flushScheduled,
    flushTimer: indexQueue.flushTimer,
    pendingIndexChunks: indexQueue.pendingIndexChunks,
    normalizeIndexCursor: indexQueue.normalizeIndexCursor,
    compactIndexQueue: indexQueue.compactIndexQueue,
    indexQueueStats: indexQueue.indexQueueStats,
    flushIndexQueue: indexQueue.flushIndexQueue,
    drainIndexQueue: indexQueue.drainIndexQueue,
    writeIndexBatch: indexQueue.writeIndexBatch,
    flushIndexNow: indexQueue.flushIndexNow,
    rememberBot: indexQueue.rememberBot,
    peekBotId: indexQueue.peekBotId,
    clearConversationUsage: projection.clearConversationUsage,
    clearContextTokens: projection.clearContextTokens,
  };
}
