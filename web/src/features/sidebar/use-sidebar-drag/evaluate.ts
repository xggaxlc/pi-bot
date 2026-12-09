import { t } from '../../../lib/i18n';
import type { BotConfig, BotGroup } from '../../../types';
import { planBotReorder, planGroupReorder, type BotDropTarget } from '../sidebarHelpers';
import type {
  ActiveSidebarDrag,
  DropEvaluationResult,
  DropLineRect,
  LayoutRect,
  SidebarLayoutSnapshot,
} from './types.js';

function computeIndexFromRects(rects: readonly LayoutRect[], clientY: number): number {
  for (let i = 0; i < rects.length; i += 1) {
    const rect = rects[i]!;
    if (clientY < rect.top + rect.height / 2) return i;
  }
  return rects.length;
}

function computeLineYForRects(rects: readonly LayoutRect[], index: number): number | null {
  if (rects.length === 0) return null;
  if (index <= 0) return rects[0]!.top - 1;
  if (index >= rects.length) return rects[rects.length - 1]!.bottom + 1;
  return (rects[index - 1]!.bottom + rects[index]!.top) / 2;
}

function pickSectionContainingOrNear<T extends { rect: LayoutRect }>(
  items: readonly T[],
  clientY: number,
  tolerancePx: number,
): T | null {
  for (const item of items) {
    if (clientY >= item.rect.top && clientY <= item.rect.bottom) return item;
  }
  let best: T | null = null;
  let bestDist = tolerancePx + 1;
  for (const item of items) {
    const dist = clientY < item.rect.top ? item.rect.top - clientY : clientY - item.rect.bottom;
    if (dist <= tolerancePx && dist < bestDist) {
      bestDist = dist;
      best = item;
    }
  }
  return best;
}

/**
 * 纯几何落点计算：根据侧栏容器与各区段/行矩形计算放置目标、指示线位置与悬停待展开分组 ID。
 */
export function evaluateSidebarDropPreview(params: {
  drag: ActiveSidebarDrag;
  clientX: number;
  clientY: number;
  layout: SidebarLayoutSnapshot;
  bots: readonly BotConfig[];
  groups: readonly BotGroup[];
  groupMap: ReadonlyMap<string, readonly BotConfig[]>;
  isGroupCollapsed: (groupId: string) => boolean;
}): DropEvaluationResult {
  const { drag, clientX, clientY, layout, bots, groups, groupMap, isGroupCollapsed } = params;
  const { containerRect, scrollTop, clientWidth, pinnedSection, groupSections, ungroupedSection, hiddenRect } =
    layout;
  const lineLeft = 10;
  const lineWidth = Math.max(120, clientWidth - 20);
  const toRelTop = (viewportY: number) => viewportY - containerRect.top + scrollTop;
  const toLineRect = (viewportY: number): DropLineRect => ({
    top: toRelTop(viewportY),
    left: lineLeft,
    width: lineWidth,
    viewportTop: viewportY,
  });

  // 拖出侧栏水平或垂直边界时，视为取消态（松手不落地任何变更）
  if (
    clientX < containerRect.left - 32 ||
    clientX > containerRect.right + 48 ||
    clientY < containerRect.top - 24 ||
    clientY > containerRect.bottom + 24
  ) {
    return {
      hoverExpandGroupId: null,
      preview:
        drag.kind === 'bot'
          ? {
              kind: 'bot',
              target: null,
              line: null,
              lineLabel: null,
              highlightGroupId: null,
              highlightUngrouped: false,
              blockedSection: null,
              hintLabel: t('sidebar.drag.cancelOutside'),
              hintTone: 'cancel',
            }
          : {
              kind: 'group',
              isPinned: drag.isPinned,
              targetIndex: null,
              line: null,
              lineLabel: null,
              hintLabel: t('sidebar.drag.cancelOutside'),
              hintTone: 'cancel',
            },
    };
  }

  if (drag.kind === 'bot') {
    if (drag.isPinned) {
      if (!pinnedSection) return { hoverExpandGroupId: null, preview: null };
      if (clientY < pinnedSection.rect.top - 16 || clientY > pinnedSection.rect.bottom + 16) {
        return {
          hoverExpandGroupId: null,
          preview: {
            kind: 'bot',
            target: null,
            line: null,
            lineLabel: null,
            highlightGroupId: null,
            highlightUngrouped: false,
            blockedSection: null,
            hintLabel: t('sidebar.drag.pinnedSameOnly'),
            hintTone: 'blocked',
          },
        };
      }
      const index = computeIndexFromRects(pinnedSection.rowRects, clientY);
      const target: BotDropTarget = { section: 'pinned', index };
      const plan = planBotReorder({ bots, groups, botId: drag.bot.id, target });
      const changed = plan.ok && plan.changed;
      const edgeY = changed ? computeLineYForRects(pinnedSection.rowRects, index) : null;
      const posLabel = changed ? t('sidebar.drag.pos', { pos: plan.insertIndex + 1 }) : null;
      return {
        hoverExpandGroupId: null,
        preview: {
          kind: 'bot',
          target,
          line: edgeY !== null ? toLineRect(edgeY) : null,
          lineLabel: posLabel,
          highlightGroupId: null,
          highlightUngrouped: false,
          blockedSection: null,
          hintLabel: changed ? t('sidebar.drag.pinnedPos', { pos: posLabel ?? '' }) : t('sidebar.drag.currentPos'),
          hintTone: changed ? 'valid' : 'neutral',
        },
      };
    }

    // 非置顶 Bot：置顶区与已隐藏区不接收放置
    if (pinnedSection && clientY >= pinnedSection.rect.top - 4 && clientY <= pinnedSection.rect.bottom) {
      return {
        hoverExpandGroupId: null,
        preview: {
          kind: 'bot',
          target: null,
          line: null,
          lineLabel: null,
          highlightGroupId: null,
          highlightUngrouped: false,
          blockedSection: 'pinned',
          hintLabel: t('sidebar.drag.noDropPinned'),
          hintTone: 'blocked',
        },
      };
    }
    if (hiddenRect && clientY >= hiddenRect.top - 4) {
      return {
        hoverExpandGroupId: null,
        preview: {
          kind: 'bot',
          target: null,
          line: null,
          lineLabel: null,
          highlightGroupId: null,
          highlightUngrouped: false,
          blockedSection: 'hidden',
          hintLabel: t('sidebar.drag.noDropHidden'),
          hintTone: 'blocked',
        },
      };
    }

    const candidates: Array<
      | { kind: 'group'; group: BotGroup; rect: LayoutRect; headerRect: LayoutRect | null; rowRects: LayoutRect[] }
      | { kind: 'ungrouped'; rect: LayoutRect; rowRects: LayoutRect[] }
    > = groupSections.map((s) => ({ kind: 'group', ...s }));
    if (ungroupedSection) {
      candidates.push({ kind: 'ungrouped', ...ungroupedSection });
    }

    const hit = pickSectionContainingOrNear(candidates, clientY, 10);
    if (!hit) {
      if (ungroupedSection && clientY > ungroupedSection.rect.bottom) {
        const rows = ungroupedSection.rowRects;
        const target: BotDropTarget = { section: 'ungrouped', index: rows.length };
        const plan = planBotReorder({ bots, groups, botId: drag.bot.id, target });
        const changed = plan.ok && plan.changed;
        const edgeY = changed ? computeLineYForRects(rows, rows.length) : null;
        const isDetaching = drag.sourceGroupId !== null;
        const posLabel = changed ? t('sidebar.drag.pos', { pos: plan.insertIndex + 1 }) : null;
        return {
          hoverExpandGroupId: null,
          preview: {
            kind: 'bot',
            target,
            line: edgeY !== null ? toLineRect(edgeY) : null,
            lineLabel: posLabel,
            highlightGroupId: null,
            highlightUngrouped: rows.length === 0 || isDetaching,
            blockedSection: null,
            hintLabel: changed
              ? isDetaching
                ? t('sidebar.drag.ungroupPos', { pos: posLabel ?? '' })
                : t('sidebar.drag.toAllPos', { pos: posLabel ?? '' })
              : isDetaching
                ? t('sidebar.drag.toAll')
                : t('sidebar.drag.currentPos'),
            hintTone: changed || isDetaching ? 'valid' : 'neutral',
          },
        };
      }
      return { hoverExpandGroupId: null, preview: null };
    }

    if (hit.kind === 'group') {
      const { group, headerRect, rowRects } = hit;
      const collapsed = isGroupCollapsed(group.id);
      const groupBots = groupMap.get(group.id) || [];
      const overHeader =
        headerRect !== null && clientY >= headerRect.top - 4 && clientY <= headerRect.bottom + 4;

      if (collapsed) {
        const target: BotDropTarget = { section: 'group', groupId: group.id, index: groupBots.length };
        const plan = planBotReorder({ bots, groups, botId: drag.bot.id, target });
        const willMoveIntoGroup = plan.ok && plan.changed;
        return {
          hoverExpandGroupId: overHeader ? group.id : null,
          preview: {
            kind: 'bot',
            target: willMoveIntoGroup ? target : null,
            line: null,
            lineLabel: null,
            highlightGroupId: group.id,
            highlightUngrouped: false,
            blockedSection: null,
            hintLabel: willMoveIntoGroup ? t('sidebar.drag.intoGroupEnd', { name: group.name }) : t('sidebar.drag.inGroupHover', { name: group.name }),
            hintTone: willMoveIntoGroup ? 'valid' : 'neutral',
          },
        };
      }

      if (rowRects.length === 0) {
        const target: BotDropTarget = { section: 'group', groupId: group.id, index: 0 };
        return {
          hoverExpandGroupId: null,
          preview: {
            kind: 'bot',
            target,
            line: null,
            lineLabel: null,
            highlightGroupId: group.id,
            highlightUngrouped: false,
            blockedSection: null,
            hintLabel: t('sidebar.drag.intoGroup', { name: group.name }),
            hintTone: 'valid',
          },
        };
      }

      const index = computeIndexFromRects(rowRects, clientY);
      const target: BotDropTarget = { section: 'group', groupId: group.id, index };
      const plan = planBotReorder({ bots, groups, botId: drag.bot.id, target });
      const changed = plan.ok && plan.changed;
      const edgeY = changed ? computeLineYForRects(rowRects, index) : null;
      const isCrossGroup = drag.sourceGroupId !== group.id;
      const posLabel = changed ? t('sidebar.drag.pos', { pos: plan.insertIndex + 1 }) : null;
      return {
        hoverExpandGroupId: null,
        preview: {
          kind: 'bot',
          target,
          line: edgeY !== null ? toLineRect(edgeY) : null,
          lineLabel: posLabel,
          highlightGroupId: isCrossGroup ? group.id : null,
          highlightUngrouped: false,
          blockedSection: null,
          hintLabel: changed
            ? t('sidebar.drag.moveToGroupPos', { name: group.name, pos: posLabel ?? '' })
            : isCrossGroup
              ? t('sidebar.drag.intoGroup', { name: group.name })
              : t('sidebar.drag.currentPos'),
          hintTone: changed || isCrossGroup ? 'valid' : 'neutral',
        },
      };
    }

    const rows = hit.rowRects;
    if (rows.length === 0) {
      const target: BotDropTarget = { section: 'ungrouped', index: 0 };
      return {
        hoverExpandGroupId: null,
        preview: {
          kind: 'bot',
          target,
          line: null,
          lineLabel: null,
          highlightGroupId: null,
          highlightUngrouped: true,
          blockedSection: null,
          hintLabel: t('sidebar.drag.moveToAll'),
          hintTone: 'valid',
        },
      };
    }

    const index = computeIndexFromRects(rows, clientY);
    const target: BotDropTarget = { section: 'ungrouped', index };
    const plan = planBotReorder({ bots, groups, botId: drag.bot.id, target });
    const changed = plan.ok && plan.changed;
    const edgeY = changed ? computeLineYForRects(rows, index) : null;
    const isDetaching = drag.sourceGroupId !== null;
    const posLabel = changed ? t('sidebar.drag.pos', { pos: plan.insertIndex + 1 }) : null;
    return {
      hoverExpandGroupId: null,
      preview: {
        kind: 'bot',
        target,
        line: edgeY !== null ? toLineRect(edgeY) : null,
        lineLabel: posLabel,
        highlightGroupId: null,
        highlightUngrouped: isDetaching,
        blockedSection: null,
        hintLabel: changed
          ? isDetaching
            ? t('sidebar.drag.ungroupPos', { pos: posLabel ?? '' })
            : t('sidebar.drag.moveToPos', { pos: posLabel ?? '' })
          : isDetaching
            ? t('sidebar.drag.moveToAll')
            : t('sidebar.drag.currentPos'),
        hintTone: changed || isDetaching ? 'valid' : 'neutral',
      },
    };
  }

  // drag.kind === 'group'
  const samePartition = groupSections.filter((s) => (s.group.pinned === true) === drag.isPinned);
  if (samePartition.length === 0) return { hoverExpandGroupId: null, preview: null };

  const firstRect = samePartition[0]!.rect;
  const lastRect = samePartition[samePartition.length - 1]!.rect;
  if (clientY < firstRect.top - 16 || clientY > lastRect.bottom + 16) {
    let hintLabel: string;
    if (drag.isPinned) {
      hintLabel = t('sidebar.drag.groupPinnedOnly');
    } else if (clientY < firstRect.top - 16) {
      hintLabel = t('sidebar.drag.groupCannotPin');
    } else {
      hintLabel = t('sidebar.drag.dropInGroups');
    }
    return {
      hoverExpandGroupId: null,
      preview: {
        kind: 'group',
        isPinned: drag.isPinned,
        targetIndex: null,
        line: null,
        lineLabel: null,
        hintLabel,
        hintTone: 'blocked',
      },
    };
  }

  // 以每个分组的标题栏中线判定跨组换位，避免高分组展开时拖过半个列表才触发换位
  const hitRects = samePartition.map((s) => s.headerRect ?? s.rect);
  const targetIndex = computeIndexFromRects(hitRects, clientY);
  const plan = planGroupReorder({ groups, groupId: drag.group.id, targetIndex });
  const changed = plan.ok && plan.changed;
  const blockRects = samePartition.map((s) => s.rect);
  const edgeY = changed ? computeLineYForRects(blockRects, targetIndex) : null;
  const posLabel = changed ? t('sidebar.drag.moveToPos', { pos: t('sidebar.drag.pos', { pos: plan.insertIndex + 1 }) }) : null;
  return {
    hoverExpandGroupId: null,
    preview: {
      kind: 'group',
      isPinned: drag.isPinned,
      targetIndex,
      line: edgeY !== null ? toLineRect(edgeY) : null,
      lineLabel: posLabel,
      hintLabel: changed
        ? posLabel
        : samePartition.length <= 1
          ? t('sidebar.drag.onlyOneGroup')
          : t('sidebar.drag.currentPos'),
      hintTone: changed ? 'valid' : 'neutral',
    },
  };
}
