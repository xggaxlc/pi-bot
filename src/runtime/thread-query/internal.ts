import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import type { DatabaseSync } from 'node:sqlite';
import { createLogger } from '../../log.js';
import type { DmTopicRow } from '../dm-topics-index.js';
import type { createLiveView, ThreadEntry } from '../live-view.js';

// Tag stays `platform`: the bodies moved verbatim, so every log line must read the same as before.
export const log = createLogger('platform');
export const ctx: Context = BACKGROUND_CONTEXT;

/**
 * 一个会话的 `pi.reset` 水位，见 `ThreadQuery.topicMark`：
 * `[floor, scannedTo]` 是已经连续扫过的区间，`newestReset` 是这段区间里（也就是整个历史里）最新一条
 * `pi.reset` 的 seq（`0` = 没有）。
 */
export type TopicMark = { readonly scannedTo: number; readonly floor: number; readonly newestReset: number };

/**
 * The data the sibling-module functions run against: the deps and maps the
 * `ThreadQuery` instance holds, passed explicitly as the first argument instead of
 * being smuggled in as `this`. Not part of the public entry (`thread-query.ts` does
 * not re-export this).
 */
export interface ThreadQueryState {
  readonly harness: () => Harness;
  readonly live: ReturnType<typeof createLiveView>;
  readonly db?: DatabaseSync;
  readonly specCache: Map<string, { entry: ThreadEntry; checkedSeq: number }>;
  readonly topicMarks: Map<string, TopicMark>;
  readonly topicSyncInflight: Map<string, Promise<boolean>>;
  readonly memTopicState: Map<string, { scannedSeq: number; rows: DmTopicRow[] }>;
}
