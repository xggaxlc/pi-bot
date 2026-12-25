import type { ThreadEntry } from '../types';

/**
 * 这条工具结果是不是一次派单（`assign_task`）。
 *
 * **判定读服务端写好的 `isDispatch`，不读 `toolName`，更不读正文**（W-w，07-spec-web-batch2 §3 第 4 条）。
 * 这里以前是一张工具名字面量表（`assign_task` / `delegate_task`）：`delegate_task` 早就不存在了，
 * 工具一改名折叠就悄悄失效，而且「哪些工具算派单」会散在前后端两处。工具名对照现在只有
 * `src/runtime/live-view.ts` 那一处，本文件里不出现工具名字面量（`test/web-no-text-parsing.test.ts` 钉住）。
 *
 * 缺省（旧 payload / 旧夹具）= 不折叠：派单会多出一张卡，但不会停错工作。
 */
export function isDispatchToolEntry(entry: ThreadEntry | undefined): boolean {
  return entry !== undefined && entry.role === 'tool' && entry.isDispatch === true;
}

/**
 * Whether this entry is the duplicate half of a dispatch card already drawn by the entry above it.
 *
 * Only a **note** may collapse into the tool result that precedes it (one dispatch = one card). Two adjacent
 * dispatch tool results are two separate hand-offs — a parallel tool round emits them back to back — so each
 * keeps its own banner. Collapsing on `prev` alone used to swallow the second card.
 */
export function collapsesIntoDispatchCard(entry: ThreadEntry, prev: ThreadEntry | undefined): boolean {
  // Structured Swarm notices (paused / closed / coordinator_failed) must never be swallowed by a preceding dispatch tool result.
  return entry.role === 'note' && !entry.swarmNotice && !entry.feishu && isDispatchToolEntry(prev);
}

/**
 * Whether a dispatch tool result should render as a **failed** card.
 *
 * The verdict comes from the tool result itself (`entry.failed` ← `isError`), never from the board: `tasks` is
 * refreshed by its own SSE event, so it routinely arrives one tick after `entries`, and "no row yet" used to be
 * read as "the hand-off failed" — a red card for a task that was actually running (D44).
 *
 * `task` is accepted **on purpose and ignored**: it is here so the signature spells out that a missing board row
 * is not a failure signal. `test/tool-entry.test.ts` pins exactly that.
 */
export function isDispatchFailure(entry: ThreadEntry, task: unknown): boolean {
  void task;
  return entry.failed === true;
}
