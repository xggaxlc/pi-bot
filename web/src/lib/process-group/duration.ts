/**
 * 过程步骤耗时的格式化与合并（并行重叠区间去重）。
 *
 * 从 lib/processGroup.ts 原样拆出（行为不变）。
 */

import type { ProcessGroupItem, ProcessGroupLazyRange, ProcessGroupView } from './types.js';

export function formatProcessDuration(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export function computeProcessGroupDurationMs(items: readonly ProcessGroupItem[]): number | undefined {
  const intervals: Array<[number, number]> = [];
  let unplacedMs = 0;
  let hasAny = false;

  for (const item of items) {
    const d = item.durationMs;
    if (typeof d !== 'number' || !Number.isFinite(d) || d < 0) continue;
    hasAny = true;
    if (typeof item.startedAt === 'number' && Number.isFinite(item.startedAt) && item.startedAt > 0) {
      intervals.push([item.startedAt, item.startedAt + d]);
    } else {
      unplacedMs += d;
    }
  }

  if (!hasAny) return undefined;

  let mergedMs = 0;
  if (intervals.length > 0) {
    intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let [curStart, curEnd] = intervals[0]!;
    for (let i = 1; i < intervals.length; i += 1) {
      const [nextStart, nextEnd] = intervals[i]!;
      if (nextStart <= curEnd) {
        if (nextEnd > curEnd) curEnd = nextEnd;
      } else {
        mergedMs += curEnd - curStart;
        curStart = nextStart;
        curEnd = nextEnd;
      }
    }
    mergedMs += curEnd - curStart;
  }

  return Math.round(mergedMs + unplacedMs);
}

export function computeCombinedDurationMs(
  lazyRanges: readonly ProcessGroupLazyRange[] | undefined,
  items: readonly ProcessGroupItem[],
): number | undefined {
  const itemsDuration = computeProcessGroupDurationMs(items);
  if (!lazyRanges || lazyRanges.length === 0) return itemsDuration;
  let lazySum = 0;
  let hasLazyDuration = false;
  for (const range of lazyRanges) {
    if (typeof range.durationMs === 'number' && Number.isFinite(range.durationMs) && range.durationMs >= 0) {
      lazySum += range.durationMs;
      hasLazyDuration = true;
    }
  }
  if (!hasLazyDuration && itemsDuration === undefined) return undefined;
  return Math.round(lazySum + (itemsDuration ?? 0));
}

export function appendTrailingThinkingToGroup(
  prevGroup: ProcessGroupView,
  trailingItem: ProcessGroupItem,
): ProcessGroupView {
  const nextItems = [...prevGroup.items, trailingItem];
  const durationMs = computeCombinedDurationMs(prevGroup.lazyRanges, nextItems);
  return {
    ...prevGroup,
    thinkingCount: prevGroup.thinkingCount + 1,
    items: nextItems,
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}
