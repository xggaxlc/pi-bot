import type { ConversationView, EntryRecord } from '@earendil-works/pi-durable';
import type { TodosDoc } from '../../domain/docs.js';
import type { IndexEntryOutcome, LiveStateView } from '../live-view.js';
import type { ConversationServiceState } from './internal.js';

/**
 * 只读 `state.deps.live` 的两个薄封装，从 `transcript.ts` 搬到叶子模块：
 * `commit-observer.ts` 也要用 `indexEntry`，放这里才不会形成 `commit-observer → transcript` 的值依赖环。
 */
export function liveFrom(state: ConversationServiceState, view: ConversationView, todosDoc?: TodosDoc): LiveStateView {
  return state.deps.live.liveFrom(view, todosDoc);
}

export function indexEntry(state: ConversationServiceState, conversationId: string, record: EntryRecord): IndexEntryOutcome {
  return state.deps.live.indexEntry(conversationId, record);
}
