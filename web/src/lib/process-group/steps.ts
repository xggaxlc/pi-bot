/**
 * 把时间线里的中间过程条目聚合成可折叠的过程组。
 *
 * 从 lib/processGroup.ts 原样拆出（行为不变）。
 */

import type { ThreadEntry, ThreadNestedCall } from '../../types';
import { isDispatchToolEntry } from '../dispatchCollapse.js';
import { entryHasThinking } from '../entryThinking.js';
import { toolArgsEqual } from '../toolArgsJson.js';
import type { ProcessGroupItem, ProcessGroupLayout, ProcessGroupView, ProcessNestedToolItem } from './types.js';
import { computeProcessGroupDurationMs } from './duration.js';
import { getToolLabel } from './toolLabels.js';

export function isStandaloneProcessEntry(
  entry: ThreadEntry,
  options: { showThinking: boolean; showTools: boolean },
): boolean {
  if (entry.role === 'tool') {
    if (isDispatchToolEntry(entry)) return false;
    return options.showTools;
  }

  if (entry.role === 'assistant') {
    if (!options.showThinking) return false;
    if (entry.error) return false;
    if (entry.attachments && entry.attachments.length > 0) return false;
    if (entry.text.trim().length > 0) return false;
    return entryHasThinking(entry);
  }

  return false;
}

function isInvisibleEntry(
  entry: ThreadEntry,
  options: { showThinking: boolean; showTools: boolean },
): boolean {
  if (entry.role === 'tool') return !isDispatchToolEntry(entry) && !options.showTools;
  if (entry.role !== 'assistant') return false;
  if (entry.error) return false;
  if (entry.attachments && entry.attachments.length > 0) return false;
  // 只有空白的正文等于没有正文（D220，与 `shouldRenderChatEntry` 同一条口径）。
  if ((entry.text ?? '').trim().length > 0) return false;
  return !(options.showThinking && entryHasThinking(entry));
}

function formatNestedArgs(args: unknown): string | undefined {
  if (args === undefined || args === null) return undefined;
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args);
  } catch {
    return String(args);
  }
}

function mapPersistedNestedCalls(
  keyPrefix: string,
  calls?: readonly ThreadNestedCall[],
): ProcessNestedToolItem[] | undefined {
  if (!calls || calls.length === 0) return undefined;
  return calls.map((call, idx) => ({
    key: `${keyPrefix}-nested-${idx}`,
    name: call.name,
    args: formatNestedArgs(call.args),
    status:
      call.error || call.status === 'error' || call.status === 'cancelled'
        ? 'error'
        : call.status === 'running'
          ? 'running'
          : 'done',
    durationMs: call.durationMs,
    error: call.error ?? (call.status === 'cancelled' ? '已取消' : undefined),
  }));
}

function toProcessItem(entry: ThreadEntry, index: number): ProcessGroupItem {
  const key = entry.id ? `${entry.id}:${entry.seq ?? index}` : `proc-${index}`;
  const startedAt =
    typeof entry.startedAt === 'number' && Number.isFinite(entry.startedAt) && entry.startedAt > 0
      ? entry.startedAt
      : undefined;
  if (entry.role === 'tool') {
    const durationMs =
      typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) && entry.durationMs >= 0
        ? entry.durationMs
        : undefined;
    return {
      key,
      kind: 'tool',
      toolName: entry.toolName,
      text: entry.text,
      entryId: entry.id,
      ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
      ...(typeof entry.textChars === 'number' ? { textChars: entry.textChars } : {}),
      ...(entry.toolArgs ? { toolArgs: entry.toolArgs } : {}),
      ...(entry.toolArgsPreview ? { toolArgsPreview: entry.toolArgsPreview } : {}),
      ...(typeof entry.toolArgsChars === 'number' ? { toolArgsChars: entry.toolArgsChars } : {}),
      ...(entry.toolArgsTruncated ? { toolArgsTruncated: true } : {}),
      failed: entry.failed,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      nestedTools: mapPersistedNestedCalls(key, entry.nestedCalls),
    };
  }
  const durationMs =
    typeof entry.telemetry?.durationMs === 'number' &&
    Number.isFinite(entry.telemetry.durationMs) &&
    entry.telemetry.durationMs >= 0
      ? entry.telemetry.durationMs
      : undefined;
  return {
    key,
    kind: 'thinking',
    text: (entry.thinking ?? '').trim(),
    entryId: entry.id,
    ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
    ...(typeof entry.thinkingChars === 'number' ? { thinkingChars: entry.thinkingChars } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
  };
}

export function buildProcessGroupLayout(
  entries: readonly ThreadEntry[],
  hiddenIndexes: ReadonlySet<number>,
  options: { showThinking: boolean; showTools: boolean },
): ProcessGroupLayout {
  const anchors = new Map<number, ProcessGroupView>();
  const hidden = new Set<number>();

  let runStart = -1;
  let runItems: ProcessGroupItem[] = [];

  const flush = () => {
    if (runStart < 0 || runItems.length === 0) {
      runStart = -1;
      runItems = [];
      return;
    }

    let thinkingCount = 0;
    let toolCount = 0;
    let failedCount = 0;
    const labelSet = new Set<string>();

    for (const item of runItems) {
      if (item.kind === 'thinking') {
        thinkingCount += 1;
      } else {
        toolCount += 1;
        if (item.failed) failedCount += 1;
        labelSet.add(getToolLabel(item.toolName, item.toolArgs ?? item.toolArgsPreview));
      }
    }

    const durationMs = computeProcessGroupDurationMs(runItems);
    anchors.set(runStart, {
      id: runItems[0].key,
      items: runItems,
      thinkingCount,
      toolCount,
      failedCount,
      toolLabels: Array.from(labelSet),
      ...(durationMs !== undefined ? { durationMs } : {}),
    });

    runStart = -1;
    runItems = [];
  };

  for (let i = 0; i < entries.length; i += 1) {
    if (hiddenIndexes.has(i)) {
      flush();
      continue;
    }

    const entry = entries[i];
    if (isStandaloneProcessEntry(entry, options)) {
      const item = toProcessItem(entry, i);
      if (runStart < 0) {
        runStart = i;
      } else {
        hidden.add(i);
      }
      runItems.push(item);
    } else if (isInvisibleEntry(entry, options)) {
      // 不可见的行不打断当前组，也不开新组（它自己照旧渲染成 null）。
      continue;
    } else {
      flush();
    }
  }

  flush();
  return { anchors, hidden };
}

export function processGroupEqual(a?: ProcessGroupView, b?: ProcessGroupView): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.id !== b.id ||
    a.items.length !== b.items.length ||
    a.thinkingCount !== b.thinkingCount ||
    a.toolCount !== b.toolCount ||
    a.failedCount !== b.failedCount ||
    a.durationMs !== b.durationMs ||
    Boolean(a.live) !== Boolean(b.live)
  ) {
    return false;
  }
  for (let i = 0; i < a.items.length; i += 1) {
    const x = a.items[i];
    const y = b.items[i];
    if (
      x.key !== y.key ||
      x.kind !== y.kind ||
      x.toolName !== y.toolName ||
      x.text !== y.text ||
      x.entryId !== y.entryId ||
      x.conversationId !== y.conversationId ||
      x.thinkingChars !== y.thinkingChars ||
      x.textChars !== y.textChars ||
      x.toolArgsChars !== y.toolArgsChars ||
      Boolean(x.toolArgsTruncated) !== Boolean(y.toolArgsTruncated) ||
      !toolArgsEqual(x.toolArgs, y.toolArgs) ||
      !toolArgsEqual(x.toolArgsPreview, y.toolArgsPreview) ||
      x.failed !== y.failed ||
      x.status !== y.status ||
      x.durationMs !== y.durationMs ||
      x.startedAt !== y.startedAt ||
      (x.nestedTools?.length ?? 0) !== (y.nestedTools?.length ?? 0)
    ) {
      return false;
    }
    if (x.nestedTools && y.nestedTools) {
      for (let j = 0; j < x.nestedTools.length; j += 1) {
        const nx = x.nestedTools[j]!;
        const ny = y.nestedTools[j]!;
        if (
          nx.key !== ny.key ||
          nx.name !== ny.name ||
          nx.status !== ny.status ||
          nx.durationMs !== ny.durationMs ||
          nx.error !== ny.error ||
          nx.args !== ny.args
        ) {
          return false;
        }
      }
    }
  }
  return true;
}
