/**
 * 构建过程组布局并把末轮思考收进上一组（轻量时间线复用）。
 *
 * 从 lib/processGroup.ts 原样拆出（行为不变）。
 */

import type { ThreadEntry } from '../../types';
import { entryHasThinking } from '../entryThinking.js';
import type { ProcessGroupItem, ProcessGroupLayout } from './types.js';
import { computeProcessGroupDurationMs } from './duration.js';
import { buildProcessGroupLayout } from './steps.js';

export function buildFoldedProcessLayout(
  entries: readonly ThreadEntry[],
  options: { showThinking: boolean; showTools: boolean },
): ProcessGroupLayout & { thinkingFolded: Set<number> } {
  const layout = buildProcessGroupLayout(entries, new Set(), options);
  const thinkingFolded = new Set<number>();
  let prevAnchorIndex: number | null = null;

  for (let i = 0; i < entries.length; i += 1) {
    if (layout.hidden.has(i)) continue;
    const anchor = layout.anchors.get(i);
    if (anchor) {
      prevAnchorIndex = i;
      continue;
    }
    const e = entries[i];
    if (
      prevAnchorIndex !== null &&
      options.showThinking &&
      e.role === 'assistant' &&
      entryHasThinking(e) &&
      !e.error
    ) {
      const prevGroup = layout.anchors.get(prevAnchorIndex);
      if (prevGroup) {
        const trailingDurationMs =
          typeof e.telemetry?.thinkingDurationMs === 'number' &&
          Number.isFinite(e.telemetry.thinkingDurationMs) &&
          e.telemetry.thinkingDurationMs >= 0
            ? e.telemetry.thinkingDurationMs
            : undefined;
        const trailingStartedAt =
          trailingDurationMs !== undefined &&
          typeof e.startedAt === 'number' &&
          Number.isFinite(e.startedAt) &&
          e.startedAt > 0
            ? e.startedAt
            : undefined;
        const nextItems: ProcessGroupItem[] = [
          ...prevGroup.items,
          {
            key: `${e.id || `entry-${i}`}-trailing-thinking`,
            kind: 'thinking',
            text: (e.thinking ?? '').trim(),
            entryId: e.id,
            ...(e.conversationId ? { conversationId: e.conversationId } : {}),
            ...(typeof e.thinkingChars === 'number' ? { thinkingChars: e.thinkingChars } : {}),
            ...(trailingDurationMs !== undefined ? { durationMs: trailingDurationMs } : {}),
            ...(trailingStartedAt !== undefined ? { startedAt: trailingStartedAt } : {}),
          },
        ];
        const durationMs = computeProcessGroupDurationMs(nextItems);
        layout.anchors.set(prevAnchorIndex, {
          ...prevGroup,
          thinkingCount: prevGroup.thinkingCount + 1,
          items: nextItems,
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
        thinkingFolded.add(i);
      }
      prevAnchorIndex = null;
      continue;
    }
    if (e.role !== 'tool') {
      prevAnchorIndex = null;
    }
  }

  return { ...layout, thinkingFolded };
}
