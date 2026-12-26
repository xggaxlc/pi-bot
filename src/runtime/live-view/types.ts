import type { DomainStore } from '../../domain/store.js';
import type { WorkDecisionAnswer, WorkDecisionClosedReason } from '../../domain/types.js';
import type { ModelManager } from '../models.js';
import type { IndexChunkInput } from '../../memory/db.js';
import type { BackgroundJobView } from '../../contracts/background-jobs.js';
import type { FollowUpView } from '../../contracts/followup.js';
import type { SecretRequestView } from '../../contracts/secrets.js';
import type { EntryTelemetry, LiveStateView, ThreadEntry } from '../../contracts/thread.js';
import type { DecodeTimingResolver } from '../live-view-entries.js';

export interface ThreadListener {
  onEntries(entries: ThreadEntry[]): void;
  onLive(state: LiveStateView): void;
}

/**
 * What `indexEntry` did with one entry. A boolean cannot say the two things callers need to tell apart:
 *
 * - `'queued'` — indexable and now sitting in `memoryIndexQueue`; the recall watermark must **not** move past it
 *   until the chunk is really in `chunks`.
 * - `'skipped'` — deliberately not indexed (blank text, secret-request / ext cards, unformattable record). It can
 *   never produce a chunk, so it must not hold the watermark back forever.
 *
 * Getting this wrong is what made 「好」 unsearchable: the old code folded "short" into "not indexable", so the
 * seed loop treated a real message as absent and happily advanced the watermark past it.
 */
export type IndexEntryOutcome = 'queued' | 'skipped';

/** One queued recall-index row: what `memoryIndexQueue` holds and what a batch write consumes. */
export type IndexChunk = IndexChunkInput;

/** What the view builder reads from the rest of the app; nothing else is passed in. */
export interface LiveViewDeps {
  store: DomainStore;
  models: ModelManager;
  /** `ThreadService.botIdOf`: the `conversationId → botId` cache the view needs synchronously. */
  threads: { botIdOf(conversationId: string): string | undefined };
  /**
   * The recall index. `indexChunksBatch` is what a drain slice uses — one transaction per slice instead of one per
   * row — and `indexChunk` stays for the per-row retry after a batch fails (see `drainIndexQueue`).
   */
  memoryDb: {
    indexChunk(chunk: IndexChunk): void;
    indexChunksBatch(chunks: readonly IndexChunk[]): void;
  };
  /**
   * A decision card's own state (`work_decisions` + the work's current status), by entry id (D148).
   *
   * Passed in rather than read here: the view must not scan tables, and the closed reason is a mix of a stored
   * column and the live status of the work (see `Platform.decisionOf`).
   */
  decisionOf(progressId: string): { answeredWith?: WorkDecisionAnswer; closedReason?: WorkDecisionClosedReason } | undefined;
  secretRequestOf?(requestId: string): SecretRequestView | undefined;
  entryTelemetryOf?(
    entryId: string,
  ): Pick<EntryTelemetry, 'ttftMs' | 'tokensPerSecond' | 'durationMs' | 'thinkingDurationMs' | 'toolCallCount'> | undefined;
  recordEntryTelemetry?(input: {
    entryId: string;
    conversationId: string;
    ttftMs?: number;
    tokensPerSecond?: number;
    durationMs?: number;
    thinkingDurationMs?: number;
    toolCallCount?: number;
  }): void;
  /** Resolves measured decode duration (ms) for completed assistant messages when tracked on this runtime. */
  decodeTiming?: DecodeTimingResolver;
  /** Pending one-shot session follow-up timers (`follow_ups`), ordered by `fireAt ASC`. */
  pendingFollowUpsOf?(conversationId: string): FollowUpView[];
  /** Visible managed background shell jobs (`background_jobs`). */
  backgroundJobsOf?(conversationId: string): BackgroundJobView[];
  /** Plugin entry kind projection registry (`KernelChannelService.getEntryKindSpec`). */
  getEntryKindSpec?: import('../live-view-entries.js').FormatThreadEntryDeps['getEntryKindSpec'];
}
