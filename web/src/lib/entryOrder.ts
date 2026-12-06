import { isProcessThreadEntry } from '../../../src/contracts/thread.js';
import type { ThreadEntry } from '../types';

/**
 * Display order for the chat window (D39).
 *
 * `seq` is `Number(entry.id)` — the durable ordering key. A compaction summary is an exception: it is
 * **appended at the tail** but describes a cut further up, so the backend stamps it with `anchorSeq` (the
 * `seq` of the first entry the compaction kept) and it is drawn there instead.
 *
 * Tie-break: on equal keys the divider (the entry carrying `anchorSeq`) comes first, so the hairline lands
 * above the first kept message rather than after it. The backend (`Platform.transcriptWindow`) implements the
 * same rule; a mismatch would move the line on the next live entry.
 */
export function entryOrder(a: ThreadEntry, b: ThreadEntry): number {
  const left = a.anchorSeq ?? a.seq;
  const right = b.anchorSeq ?? b.seq;
  if (left !== right) return left - right;
  const leftDivider = a.anchorSeq === undefined ? 1 : 0;
  const rightDivider = b.anchorSeq === undefined ? 1 : 0;
  return leftDivider - rightDivider;
}

/** A sorted copy: never mutate the array React is rendering. */
export function orderEntries(entries: ThreadEntry[]): ThreadEntry[] {
  return [...entries].sort(entryOrder);
}

/**
 * Merge a live batch into what is on screen, keyed by entry id, then order for display.
 *
 * Idempotent: receiving the same entry twice changes nothing, and the result is a pure function of the inputs
 * — which is what keeps a compaction divider at the same index when later entries arrive.
 */
export function mergeEntries(prev: ThreadEntry[], incoming: ThreadEntry[]): ThreadEntry[] {
  const byId = new Map<string, ThreadEntry>();
  for (const entry of prev) byId.set(entry.id, entry);
  for (const entry of incoming) {
    const existing = byId.get(entry.id);
    let next = entry;
    if (
      existing?.extCard &&
      entry.extCard &&
      existing.extCard.cardId === entry.extCard.cardId &&
      existing.extCard.updatedAt > entry.extCard.updatedAt
    ) {
      next = { ...entry, extCard: existing.extCard };
    }
    // 已展开并写入 store 的思考正文，不能被稍后到达、只有 thinkingChars 的列表投影整条盖掉（D264）。
    const existingThinking = typeof existing?.thinking === 'string' ? existing.thinking.trim() : '';
    const incomingThinking = typeof next.thinking === 'string' ? next.thinking.trim() : '';
    if (existing && existingThinking && !incomingThinking) {
      next = { ...next, thinking: existing.thinking };
      delete next.thinkingChars;
    }
    // 已展开并写入 store 的工具输出 / 压缩摘要正文，同样不被只有 textChars 的投影盖掉（D264 扩展）。
    const existingText = typeof existing?.text === 'string' ? existing.text.trim() : '';
    const incomingText = typeof next.text === 'string' ? next.text.trim() : '';
    if (
      existing &&
      existingText &&
      !incomingText &&
      typeof next.textChars === 'number' &&
      next.textChars > 0
    ) {
      next = { ...next, text: existing.text };
      delete next.textChars;
    }
    // 入参同理，但多一条：**截断预览不算完整参数**（#567 P2）。
    // - existing 有完整参数（非截断）且 incoming 只有长度 / 只有截断预览 → 保留 existing；
    // - existing 本身就是截断预览、incoming 也没给完整值 → 用 incoming（它带着 truncated 标记），
    //   前端才知道该去 `/content` 补，而不会把截断值当完整值展示/复制。
    const existingArgsComplete =
      Boolean(existing?.toolArgs) && existing?.toolArgsTruncated !== true;
    const incomingArgsComplete = Boolean(next.toolArgs) && next.toolArgsTruncated !== true;
    const incomingWantsFullArgs =
      !incomingArgsComplete &&
      (next.toolArgsTruncated === true ||
        (typeof next.toolArgsChars === 'number' && next.toolArgsChars > 0));
    if (existing && existingArgsComplete && incomingWantsFullArgs) {
      next = { ...next, toolArgs: existing.toolArgs };
      delete next.toolArgsChars;
      delete next.toolArgsTruncated;
      delete next.toolArgsPreview;
    }
    byId.set(entry.id, next);
  }
  const all = Array.from(byId.values());
  const summaries = all
    .filter((entry) => entry.role === 'process-summary' && entry.processSummary)
    .sort(
      (a, b) =>
        a.processSummary!.startSeq - b.processSummary!.startSeq ||
        b.processSummary!.endSeq - a.processSummary!.endSeq,
    );
  if (summaries.length === 0) {
    return orderEntries(all);
  }
  const keptSummaries: ThreadEntry[] = [];
  for (const summary of summaries) {
    const s = summary.processSummary!;
    const covered = keptSummaries.some(
      (kept) =>
        kept.conversationId === summary.conversationId &&
        kept.processSummary!.startSeq <= s.startSeq &&
        kept.processSummary!.endSeq >= s.endSeq,
    );
    if (!covered) keptSummaries.push(summary);
  }
  const keptSummaryIds = new Set(keptSummaries.map((entry) => entry.id));
  const deduped = all.filter((entry) => {
    if (entry.role === 'process-summary' && entry.processSummary) {
      return keptSummaryIds.has(entry.id);
    }
    if (!isProcessThreadEntry(entry)) return true;
    return !keptSummaries.some(
      (summary) =>
        summary.conversationId === entry.conversationId &&
        entry.seq >= summary.processSummary!.startSeq &&
        entry.seq <= summary.processSummary!.endSeq,
    );
  });
  return orderEntries(deduped);
}
