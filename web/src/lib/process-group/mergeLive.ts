/**
 * 把已落库的尾部过程组与流式进度合并成一个组。
 *
 * 从 lib/processGroup.ts 原样拆出（行为不变）。
 */

import type { LiveNestedToolProgress } from '../../types';
import type { LiveToolProgress, ProcessGroupItem, ProcessGroupView, ProcessNestedToolItem } from './types.js';
import { computeCombinedDurationMs } from './duration.js';
import { getToolLabel } from './toolLabels.js';

export function mergeLiveProcessGroup(params: {
  trailingGroup?: ProcessGroupView | null;
  liveThinking?: string | null;
  liveTools?: readonly LiveToolProgress[] | null;
  liveNestedTools?: readonly LiveNestedToolProgress[] | null;
  showThinking: boolean;
  showTools: boolean;
  hasMainContent: boolean;
}): ProcessGroupView | null {
  const {
    trailingGroup,
    liveThinking,
    liveTools,
    liveNestedTools,
    showThinking,
    showTools,
    hasMainContent,
  } = params;
  const items: ProcessGroupItem[] = trailingGroup ? [...trailingGroup.items] : [];

  const thinkingText = showThinking && liveThinking ? liveThinking.trim() : '';
  const visibleTools = showTools && liveTools ? liveTools : [];

  const lastItem = items[items.length - 1];
  const duplicateThinking = lastItem?.kind === 'thinking' && lastItem.text === thinkingText;
  if (thinkingText && !duplicateThinking) {
    // 工具已开始或正文已开始输出时，该轮思考已结束。
    const thinkingRunning = !hasMainContent && visibleTools.length === 0;
    items.push({
      key: 'live-thinking',
      kind: 'thinking',
      text: thinkingText,
      status: thinkingRunning ? 'running' : 'done',
    });
  }

  const nestedByParent = new Map<string, ProcessNestedToolItem[]>();
  if (showTools && liveNestedTools && liveNestedTools.length > 0) {
    for (const nested of liveNestedTools) {
      const parentId = nested.parentCallId;
      if (!parentId) continue;
      let list = nestedByParent.get(parentId);
      if (!list) {
        list = [];
        nestedByParent.set(parentId, list);
      }
      const nestedStatus: ProcessNestedToolItem['status'] = nested.isError
        ? 'error'
        : nested.status === 'running'
          ? 'running'
          : nested.status === 'pending' || nested.status === 'sleeping' || nested.status === 'waiting'
            ? 'pending'
            : 'done';
      list.push({
        key: nested.callId,
        name: nested.name,
        args: nested.args,
        status: nestedStatus,
        durationMs: nested.durationMs,
        error: nested.error,
      });
    }
  }

  const persistedEntryIds = new Set<string>();
  for (const item of items) {
    if (item.entryId) persistedEntryIds.add(item.entryId);
  }

  for (const tool of visibleTools) {
    if (tool.entryId && persistedEntryIds.has(tool.entryId)) continue;
    const status: ProcessGroupItem['status'] =
      tool.status === 'running'
        ? 'running'
        : tool.status === 'pending' || tool.status === 'sleeping' || tool.status === 'waiting'
          ? 'pending'
          : 'done';
    const nestedTools = nestedByParent.get(tool.callId);
    items.push({
      key: `live-tool-${tool.callId}`,
      kind: 'tool',
      toolName: tool.name,
      text: tool.output ?? '',
      ...(tool.entryId ? { entryId: tool.entryId } : {}),
      ...(tool.args ? { toolArgs: tool.args } : {}),
      ...(tool.argsTruncated ? { toolArgsTruncated: true } : {}),
      ...(tool.argsTruncated && typeof tool.argsChars === 'number' && tool.argsChars > 0
        ? { toolArgsChars: tool.argsChars }
        : {}),
      status,
      nestedTools: nestedTools && nestedTools.length > 0 ? nestedTools : undefined,
    });
  }

  const lazyRanges = trailingGroup?.lazyRanges;
  if (items.length === 0 && (!lazyRanges || lazyRanges.length === 0)) return null;

  let thinkingCount = 0;
  let toolCount = 0;
  let failedCount = 0;
  const labelSet = new Set<string>();

  if (lazyRanges) {
    for (const range of lazyRanges) {
      if (showThinking) thinkingCount += range.thinkingCount;
      if (showTools) {
        toolCount += range.toolCount;
        failedCount += range.failedCount;
        for (const sample of range.toolSamples ?? []) {
          labelSet.add(getToolLabel(sample.toolName, sample.toolArgsPreview));
        }
      }
    }
  }

  for (const item of items) {
    if (item.kind === 'thinking') {
      thinkingCount += 1;
    } else {
      toolCount += 1;
      if (item.failed) failedCount += 1;
      labelSet.add(getToolLabel(item.toolName, item.toolArgs ?? item.toolArgsPreview));
    }
  }

  const hasActiveItem = items.some((i) => i.status === 'running' || i.status === 'pending');
  const durationMs = computeCombinedDurationMs(lazyRanges, items);

  return {
    id: trailingGroup?.id ?? 'live-process',
    items,
    ...(lazyRanges && lazyRanges.length > 0 ? { lazyRanges } : {}),
    thinkingCount,
    toolCount,
    failedCount,
    toolLabels: Array.from(labelSet),
    live: hasActiveItem || !hasMainContent,
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}
