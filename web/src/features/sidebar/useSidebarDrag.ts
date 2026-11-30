import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { BotConfig, BotGroup, ReorderBotsRequest, ReorderGroupsRequest } from '../../types';
import {
  type BotDropTarget,
  planBotReorder,
  planGroupReorder,
  resolveBotGroupId,
  sortSidebarGroups,
} from './sidebarHelpers';

const MOUSE_DRAG_THRESHOLD_PX = 5;
const TOUCH_CANCEL_SCROLL_PX = 8;
const TOUCH_LONG_PRESS_MS = 220;
const COLLAPSED_GROUP_EXPAND_DELAY_MS = 400;
const AUTO_SCROLL_EDGE_PX = 44;
const AUTO_SCROLL_MAX_PX_PER_SEC = 480;

export interface LayoutRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  height: number;
}

export type ActiveSidebarDrag =
  | {
      kind: 'bot';
      bot: BotConfig;
      isPinned: boolean;
      sourceGroupId: string | null;
      pointerId: number;
      pointerX: number;
      pointerY: number;
      width: number;
      containerRight?: number;
    }
  | {
      kind: 'group';
      group: BotGroup;
      isPinned: boolean;
      pointerId: number;
      pointerX: number;
      pointerY: number;
      width: number;
      containerRight?: number;
    };

export interface DropLineRect {
  top: number;
  left: number;
  width: number;
}

export type DropHintTone = 'valid' | 'blocked' | 'cancel' | 'neutral';

export type DropPreview =
  | {
      kind: 'bot';
      target: BotDropTarget | null;
      line: DropLineRect | null;
      lineLabel?: string | null;
      highlightGroupId: string | null;
      highlightUngrouped: boolean;
      blockedSection?: 'pinned' | 'hidden' | null;
      hintLabel: string | null;
      hintTone?: DropHintTone;
    }
  | {
      kind: 'group';
      isPinned: boolean;
      targetIndex: number | null;
      line: DropLineRect | null;
      lineLabel?: string | null;
      hintLabel: string | null;
      hintTone?: DropHintTone;
    };

export interface SidebarLayoutSnapshot {
  containerRect: LayoutRect;
  scrollTop: number;
  clientWidth: number;
  pinnedSection: { rect: LayoutRect; rowRects: LayoutRect[] } | null;
  groupSections: Array<{
    group: BotGroup;
    rect: LayoutRect;
    headerRect: LayoutRect | null;
    rowRects: LayoutRect[];
  }>;
  ungroupedSection: { rect: LayoutRect; rowRects: LayoutRect[] } | null;
  hiddenRect: LayoutRect | null;
}

export interface DropEvaluationResult {
  preview: DropPreview | null;
  hoverExpandGroupId: string | null;
}

type PendingDrag = {
  kind: 'bot' | 'group';
  id: string;
  bot?: BotConfig;
  group?: BotGroup;
  isPinned: boolean;
  sourceGroupId: string | null;
  pointerId: number;
  pointerType: string;
  startX: number;
  startY: number;
  width: number;
  timer?: ReturnType<typeof setTimeout>;
};

export interface UseSidebarDragOptions {
  enabled: boolean;
  collapseKey: string;
  bots: readonly BotConfig[];
  groups: readonly BotGroup[];
  pinnedBots: readonly BotConfig[];
  sortedGroups: readonly BotGroup[];
  groupMap: Map<string, BotConfig[]>;
  ungroupedBots: readonly BotConfig[];
  isGroupCollapsed: (groupId: string) => boolean;
  onExpandGroup: (groupId: string) => void;
  onReorderBots?: (input: ReorderBotsRequest, optimisticBots?: BotConfig[]) => Promise<void> | void;
  onReorderGroups?: (input: ReorderGroupsRequest, optimisticGroups?: BotGroup[]) => Promise<void> | void;
}

function toLayoutRect(rect: DOMRect): LayoutRect {
  return {
    top: rect.top,
    bottom: rect.bottom,
    left: rect.left,
    right: rect.right,
    height: rect.height,
  };
}

function isInteractiveNestedTarget(target: EventTarget | null, role: 'bot' | 'group'): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest('[data-no-drag="true"], [role="menuitem"], input, textarea, select, a')) {
    return true;
  }
  if (role === 'bot' && target.closest('button')) {
    return true;
  }
  return false;
}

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
              hintLabel: '移出侧栏松手可取消',
              hintTone: 'cancel',
            }
          : {
              kind: 'group',
              isPinned: drag.isPinned,
              targetIndex: null,
              line: null,
              lineLabel: null,
              hintLabel: '移出侧栏松手可取消',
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
            hintLabel: '置顶区只能组内改顺序',
            hintTone: 'blocked',
          },
        };
      }
      const index = computeIndexFromRects(pinnedSection.rowRects, clientY);
      const target: BotDropTarget = { section: 'pinned', index };
      const plan = planBotReorder({ bots, groups, botId: drag.bot.id, target });
      const changed = plan.ok && plan.changed;
      const edgeY = changed ? computeLineYForRects(pinnedSection.rowRects, index) : null;
      const posLabel = changed ? `第 ${plan.insertIndex + 1} 位` : null;
      return {
        hoverExpandGroupId: null,
        preview: {
          kind: 'bot',
          target,
          line: edgeY !== null ? { top: toRelTop(edgeY), left: lineLeft, width: lineWidth } : null,
          lineLabel: posLabel,
          highlightGroupId: null,
          highlightUngrouped: false,
          blockedSection: null,
          hintLabel: changed ? `置顶区 · ${posLabel}` : '当前位置（上下拖动调整）',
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
          hintLabel: '置顶区不接收拖拽移入',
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
          hintLabel: '已隐藏区不支持拖拽',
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
        const posLabel = changed ? `第 ${plan.insertIndex + 1} 位` : null;
        return {
          hoverExpandGroupId: null,
          preview: {
            kind: 'bot',
            target,
            line: edgeY !== null ? { top: toRelTop(edgeY), left: lineLeft, width: lineWidth } : null,
            lineLabel: posLabel,
            highlightGroupId: null,
            highlightUngrouped: rows.length === 0 || isDetaching,
            blockedSection: null,
            hintLabel: changed
              ? isDetaching
                ? `移出分组 · ${posLabel}`
                : `放到「全部智能体」${posLabel}`
              : isDetaching
                ? '移至「全部智能体」'
                : '当前位置（上下拖动调整）',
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
            hintLabel: willMoveIntoGroup ? `放入「${group.name}」末尾` : `已在「${group.name}」（悬停展开排序）`,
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
            hintLabel: `放入「${group.name}」`,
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
      const posLabel = changed ? `第 ${plan.insertIndex + 1} 位` : null;
      return {
        hoverExpandGroupId: null,
        preview: {
          kind: 'bot',
          target,
          line: edgeY !== null ? { top: toRelTop(edgeY), left: lineLeft, width: lineWidth } : null,
          lineLabel: posLabel,
          highlightGroupId: isCrossGroup ? group.id : null,
          highlightUngrouped: false,
          blockedSection: null,
          hintLabel: changed
            ? isCrossGroup
              ? `移入「${group.name}」${posLabel}`
              : `移至「${group.name}」${posLabel}`
            : isCrossGroup
              ? `移至「${group.name}」`
              : '当前位置（上下拖动调整）',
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
          hintLabel: '移出分组到「全部智能体」',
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
    const posLabel = changed ? `第 ${plan.insertIndex + 1} 位` : null;
    return {
      hoverExpandGroupId: null,
      preview: {
        kind: 'bot',
        target,
        line: edgeY !== null ? { top: toRelTop(edgeY), left: lineLeft, width: lineWidth } : null,
        lineLabel: posLabel,
        highlightGroupId: null,
        highlightUngrouped: isDetaching,
        blockedSection: null,
        hintLabel: changed
          ? isDetaching
            ? `移出分组 · ${posLabel}`
            : `移至${posLabel}`
          : isDetaching
            ? '移出分组到「全部智能体」'
            : '当前位置（上下拖动调整）',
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
      hintLabel = '置顶分组只能在置顶分组内调序';
    } else if (clientY < firstRect.top - 16) {
      hintLabel = '未置顶分组不能拖入置顶区';
    } else {
      hintLabel = '拖回分组列表中松手排序';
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
  const posLabel = changed ? `移至第 ${plan.insertIndex + 1} 位` : null;
  return {
    hoverExpandGroupId: null,
    preview: {
      kind: 'group',
      isPinned: drag.isPinned,
      targetIndex,
      line: edgeY !== null ? { top: toRelTop(edgeY), left: lineLeft, width: lineWidth } : null,
      lineLabel: posLabel,
      hintLabel: changed
        ? `分组${posLabel}`
        : samePartition.length <= 1
          ? '当前分区仅 1 个分组'
          : '当前位置（上下拖动调序）',
      hintTone: changed ? 'valid' : 'neutral',
    },
  };
}

function captureLayoutSnapshot(
  container: HTMLElement,
  sortedGroups: readonly BotGroup[],
): SidebarLayoutSnapshot {
  const containerRect = toLayoutRect(container.getBoundingClientRect());

  const pinnedEl = container.querySelector<HTMLElement>('[data-drop-section="pinned"]');
  const pinnedSection = pinnedEl
    ? {
        rect: toLayoutRect(pinnedEl.getBoundingClientRect()),
        rowRects: Array.from(pinnedEl.querySelectorAll<HTMLElement>('[data-bot-row]')).map((r) =>
          toLayoutRect(r.getBoundingClientRect()),
        ),
      }
    : null;

  const groupNodeMap = new Map<string, HTMLElement>();
  for (const el of container.querySelectorAll<HTMLElement>('[data-drop-group-id]')) {
    const gid = el.dataset.dropGroupId;
    if (gid) groupNodeMap.set(gid, el);
  }
  const groupSections: SidebarLayoutSnapshot['groupSections'] = [];
  for (const group of sortedGroups) {
    const el = groupNodeMap.get(group.id);
    if (!el) continue;
    const headerEl = el.querySelector<HTMLElement>('[data-group-header]');
    groupSections.push({
      group,
      rect: toLayoutRect(el.getBoundingClientRect()),
      headerRect: headerEl ? toLayoutRect(headerEl.getBoundingClientRect()) : null,
      rowRects: Array.from(el.querySelectorAll<HTMLElement>('[data-bot-row]')).map((r) =>
        toLayoutRect(r.getBoundingClientRect()),
      ),
    });
  }

  const ungroupedEl = container.querySelector<HTMLElement>('[data-drop-section="ungrouped"]');
  const ungroupedSection = ungroupedEl
    ? {
        rect: toLayoutRect(ungroupedEl.getBoundingClientRect()),
        rowRects: Array.from(ungroupedEl.querySelectorAll<HTMLElement>('[data-bot-row]')).map((r) =>
          toLayoutRect(r.getBoundingClientRect()),
        ),
      }
    : null;

  const hiddenEl = container.querySelector<HTMLElement>('[data-drop-section="hidden"]');
  const hiddenRect = hiddenEl ? toLayoutRect(hiddenEl.getBoundingClientRect()) : null;

  return {
    containerRect,
    scrollTop: container.scrollTop,
    clientWidth: container.clientWidth,
    pinnedSection,
    groupSections,
    ungroupedSection,
    hiddenRect,
  };
}

/**
 * 管理侧栏 Bot 与分组的指针拖拽排序、跨组移动、悬停展开折叠分组、边缘自动滚动及键盘排序。
 */
export function useSidebarDrag(options: UseSidebarDragOptions) {
  const {
    enabled,
    collapseKey,
    bots,
    groups,
    pinnedBots,
    sortedGroups,
    groupMap,
    ungroupedBots,
    isGroupCollapsed,
    onExpandGroup,
    onReorderBots,
    onReorderGroups,
  } = options;

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [activeDrag, setActiveDrag] = useState<ActiveSidebarDrag | null>(null);
  const [dropPreview, setDropPreview] = useState<DropPreview | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const pendingRef = useRef<PendingDrag | null>(null);
  const activeDragRef = useRef<ActiveSidebarDrag | null>(null);
  const dropPreviewRef = useRef<DropPreview | null>(null);
  const cancelledPointerIdRef = useRef<number | null>(null);
  const clickSuppressCleanupRef = useRef<(() => void) | null>(null);
  const hoverExpandRef = useRef<{ groupId: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number | null>(null);
  const lastPointerRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const pendingFocusRef = useRef<{ kind: 'bot' | 'group'; id: string } | null>(null);

  const latestRef = useRef({
    enabled,
    bots,
    groups,
    pinnedBots,
    sortedGroups,
    groupMap,
    ungroupedBots,
    isGroupCollapsed,
    onExpandGroup,
    onReorderBots,
    onReorderGroups,
  });
  latestRef.current = {
    enabled,
    bots,
    groups,
    pinnedBots,
    sortedGroups,
    groupMap,
    ungroupedBots,
    isGroupCollapsed,
    onExpandGroup,
    onReorderBots,
    onReorderGroups,
  };

  const clearHoverExpand = useCallback(() => {
    if (hoverExpandRef.current) {
      clearTimeout(hoverExpandRef.current.timer);
      hoverExpandRef.current = null;
    }
  }, []);

  const scheduleHoverExpand = useCallback(
    (groupId: string) => {
      if (hoverExpandRef.current?.groupId === groupId) return;
      clearHoverExpand();
      const timer = setTimeout(() => {
        hoverExpandRef.current = null;
        latestRef.current.onExpandGroup(groupId);
      }, COLLAPSED_GROUP_EXPAND_DELAY_MS);
      hoverExpandRef.current = { groupId, timer };
    },
    [clearHoverExpand],
  );

  const stopAutoScroll = useCallback(() => {
    if (autoScrollRafRef.current !== null) {
      cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
    lastFrameTimeRef.current = null;
  }, []);

  const setBodyDraggingClass = useCallback((dragging: boolean) => {
    if (typeof document === 'undefined') return;
    if (dragging) document.body.classList.add('pibot-dragging');
    else document.body.classList.remove('pibot-dragging');
  }, []);

  const suppressNextWindowClick = useCallback(() => {
    if (typeof window === 'undefined') return;
    if (clickSuppressCleanupRef.current) {
      clickSuppressCleanupRef.current();
    }
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener('click', handler, true);
      if (clickSuppressCleanupRef.current === cleanup) {
        clickSuppressCleanupRef.current = null;
      }
    };
    const handler = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      cleanup();
    };
    const timer = setTimeout(cleanup, 80);
    clickSuppressCleanupRef.current = cleanup;
    window.addEventListener('click', handler, true);
  }, []);

  const updateDropPreview = useCallback(
    (clientX: number, clientY: number) => {
      const drag = activeDragRef.current;
      const container = scrollContainerRef.current;
      if (!drag || !container) return;
      const state = latestRef.current;
      const layout = captureLayoutSnapshot(container, state.sortedGroups);
      const { preview, hoverExpandGroupId } = evaluateSidebarDropPreview({
        drag,
        clientX,
        clientY,
        layout,
        bots: state.bots,
        groups: state.groups,
        groupMap: state.groupMap,
        isGroupCollapsed: state.isGroupCollapsed,
      });
      if (hoverExpandGroupId) scheduleHoverExpand(hoverExpandGroupId);
      else clearHoverExpand();
      dropPreviewRef.current = preview;
      setDropPreview(preview);
    },
    [clearHoverExpand, scheduleHoverExpand],
  );

  const hasActiveDrag = Boolean(activeDrag);
  // 折叠分组悬停自动展开（collapseKey 变化）、起拖后挂载空未分组区或列表更新后，下一帧按最新布局重算指示线落点
  useEffect(() => {
    if (!activeDragRef.current) return;
    const raf = requestAnimationFrame(() => {
      updateDropPreview(lastPointerRef.current.x, lastPointerRef.current.y);
    });
    return () => cancelAnimationFrame(raf);
  }, [hasActiveDrag, sortedGroups, groupMap, ungroupedBots, collapseKey, updateDropPreview]);

  // 键盘 Alt+↑/↓ 调序导致 DOM 节点移动后恢复焦点并滚入可视区
  useEffect(() => {
    const target = pendingFocusRef.current;
    const container = scrollContainerRef.current;
    if (!target || !container) return;
    pendingFocusRef.current = null;
    let focusEl: HTMLElement | null = null;
    if (target.kind === 'bot') {
      for (const el of container.querySelectorAll<HTMLElement>('[data-bot-row]')) {
        if (el.dataset.botRow === target.id) {
          focusEl = el;
          break;
        }
      }
    } else {
      for (const header of container.querySelectorAll<HTMLElement>('[data-group-header]')) {
        if (header.dataset.groupHeader === target.id) {
          focusEl = header.querySelector<HTMLElement>('button');
          break;
        }
      }
    }
    if (focusEl) {
      focusEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      focusEl.focus({ preventScroll: true });
    }
  }, [bots, groups]);

  const startAutoScrollLoop = useCallback(() => {
    if (autoScrollRafRef.current !== null) return;
    const step = (ts: number) => {
      const drag = activeDragRef.current;
      const container = scrollContainerRef.current;
      if (!drag || !container) {
        stopAutoScroll();
        return;
      }
      const prevTs = lastFrameTimeRef.current ?? ts;
      const dtSec = Math.min(0.05, Math.max(0, (ts - prevTs) / 1000));
      lastFrameTimeRef.current = ts;

      const rect = container.getBoundingClientRect();
      const pointerY = lastPointerRef.current.y;
      let velocity = 0;
      if (pointerY < rect.top + AUTO_SCROLL_EDGE_PX) {
        const ratio = Math.min(1.5, Math.max(0, (rect.top + AUTO_SCROLL_EDGE_PX - pointerY) / AUTO_SCROLL_EDGE_PX));
        velocity = -AUTO_SCROLL_MAX_PX_PER_SEC * ratio;
      } else if (pointerY > rect.bottom - AUTO_SCROLL_EDGE_PX) {
        const ratio = Math.min(
          1.5,
          Math.max(0, (pointerY - (rect.bottom - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX),
        );
        velocity = AUTO_SCROLL_MAX_PX_PER_SEC * ratio;
      }

      if (velocity !== 0 && dtSec > 0) {
        const prevScrollTop = container.scrollTop;
        container.scrollTop += velocity * dtSec;
        if (container.scrollTop !== prevScrollTop) {
          updateDropPreview(lastPointerRef.current.x, lastPointerRef.current.y);
        }
      }
      autoScrollRafRef.current = requestAnimationFrame(step);
    };
    autoScrollRafRef.current = requestAnimationFrame(step);
  }, [stopAutoScroll, updateDropPreview]);

  const cleanupDragSession = useCallback(() => {
    if (pendingRef.current?.timer) {
      clearTimeout(pendingRef.current.timer);
    }
    pendingRef.current = null;
    activeDragRef.current = null;
    dropPreviewRef.current = null;
    setActiveDrag(null);
    setDropPreview(null);
    clearHoverExpand();
    stopAutoScroll();
    setBodyDraggingClass(false);
  }, [clearHoverExpand, setBodyDraggingClass, stopAutoScroll]);

  const commitActiveDrag = useCallback(() => {
    const drag = activeDragRef.current;
    const preview = dropPreviewRef.current;
    cleanupDragSession();
    if (!drag || !preview) return;

    const state = latestRef.current;
    if (drag.kind === 'bot' && preview.kind === 'bot' && preview.target) {
      const plan = planBotReorder({
        bots: state.bots,
        groups: state.groups,
        botId: drag.bot.id,
        target: preview.target,
      });
      if (plan.ok && plan.changed) {
        const targetLabel =
          preview.target.section === 'pinned'
            ? '置顶区'
            : preview.target.section === 'ungrouped'
              ? '全部智能体'
              : `分组「${state.groups.find((g) => g.id === (preview.target as { groupId: string }).groupId)?.name ?? ''}」`;
        setAnnouncement(`已将「${drag.bot.name}」移至${targetLabel}第 ${plan.insertIndex + 1} 位`);
        void state.onReorderBots?.(plan.payload, plan.nextBots);
      }
      return;
    }

    if (drag.kind === 'group' && preview.kind === 'group' && preview.targetIndex !== null) {
      const plan = planGroupReorder({
        groups: state.groups,
        groupId: drag.group.id,
        targetIndex: preview.targetIndex,
      });
      if (plan.ok && plan.changed) {
        setAnnouncement(`已将分组「${drag.group.name}」移至第 ${plan.insertIndex + 1} 位`);
        void state.onReorderGroups?.(plan.payload, plan.nextGroups);
      }
    }
  }, [cleanupDragSession]);

  const activatePendingDrag = useCallback(
    (pending: PendingDrag, x: number, y: number) => {
      const containerRight = scrollContainerRef.current?.getBoundingClientRect().right;
      if (pending.kind === 'bot' && pending.bot) {
        const drag: ActiveSidebarDrag = {
          kind: 'bot',
          bot: pending.bot,
          isPinned: pending.isPinned,
          sourceGroupId: pending.sourceGroupId,
          pointerId: pending.pointerId,
          pointerX: x,
          pointerY: y,
          width: pending.width,
          containerRight,
        };
        activeDragRef.current = drag;
        setActiveDrag(drag);
      } else if (pending.kind === 'group' && pending.group) {
        const drag: ActiveSidebarDrag = {
          kind: 'group',
          group: pending.group,
          isPinned: pending.isPinned,
          pointerId: pending.pointerId,
          pointerX: x,
          pointerY: y,
          width: pending.width,
          containerRight,
        };
        activeDragRef.current = drag;
        setActiveDrag(drag);
      } else {
        return;
      }

      pendingRef.current = null;
      lastPointerRef.current = { x, y };
      setBodyDraggingClass(true);
      updateDropPreview(x, y);
      startAutoScrollLoop();
    },
    [setBodyDraggingClass, startAutoScrollLoop, updateDropPreview],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handlePointerMove = (e: PointerEvent) => {
      const drag = activeDragRef.current;
      const pending = pendingRef.current;
      if (drag) {
        if (e.pointerId !== drag.pointerId) return;
        // 鼠标按键在浏览器窗口外松开且未收到 pointerup 时立即收口
        if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
          cleanupDragSession();
          return;
        }
        lastPointerRef.current = { x: e.clientX, y: e.clientY };
        const updated: ActiveSidebarDrag = { ...drag, pointerX: e.clientX, pointerY: e.clientY };
        activeDragRef.current = updated;
        setActiveDrag(updated);
        updateDropPreview(e.clientX, e.clientY);
        return;
      }

      if (!pending || e.pointerId !== pending.pointerId) return;
      if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
        cleanupDragSession();
        return;
      }
      const dist = Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY);
      if (pending.pointerType === 'touch') {
        if (dist > TOUCH_CANCEL_SCROLL_PX) {
          cleanupDragSession();
        }
        return;
      }
      if (dist >= MOUSE_DRAG_THRESHOLD_PX) {
        activatePendingDrag(pending, e.clientX, e.clientY);
      }
    };

    const handlePointerUp = (e: PointerEvent) => {
      if (cancelledPointerIdRef.current === e.pointerId) {
        cancelledPointerIdRef.current = null;
        suppressNextWindowClick();
        return;
      }
      const drag = activeDragRef.current;
      const pending = pendingRef.current;
      if (drag) {
        if (e.pointerId !== drag.pointerId) return;
        suppressNextWindowClick();
        commitActiveDrag();
      } else if (pending && e.pointerId === pending.pointerId) {
        cleanupDragSession();
      }
    };

    const handlePointerCancel = (e: PointerEvent) => {
      if (cancelledPointerIdRef.current === e.pointerId) {
        cancelledPointerIdRef.current = null;
        return;
      }
      const drag = activeDragRef.current;
      const pending = pendingRef.current;
      if (drag && e.pointerId !== drag.pointerId) return;
      if (!drag && pending && e.pointerId !== pending.pointerId) return;
      cleanupDragSession();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && activeDragRef.current) {
        e.preventDefault();
        cancelledPointerIdRef.current = activeDragRef.current.pointerId;
        cleanupDragSession();
        setAnnouncement('已取消拖拽排序');
      }
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (activeDragRef.current && e.cancelable) {
        e.preventDefault();
      }
    };

    const handleBlur = () => {
      cancelledPointerIdRef.current = null;
      if (activeDragRef.current || pendingRef.current) {
        cleanupDragSession();
      }
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('touchmove', handleTouchMove, { passive: false });
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('touchmove', handleTouchMove);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('blur', handleBlur);
    };
  }, [
    activatePendingDrag,
    cleanupDragSession,
    commitActiveDrag,
    suppressNextWindowClick,
    updateDropPreview,
  ]);

  useEffect(() => {
    if (!enabled && (activeDragRef.current || pendingRef.current)) {
      cleanupDragSession();
    }
  }, [enabled, cleanupDragSession]);

  useEffect(() => {
    return () => {
      cleanupDragSession();
      if (clickSuppressCleanupRef.current) {
        clickSuppressCleanupRef.current();
      }
    };
  }, [cleanupDragSession]);

  const startBotDrag = useCallback(
    (bot: BotConfig, e: React.PointerEvent<HTMLElement>) => {
      const state = latestRef.current;
      if (!state.enabled || !state.onReorderBots) return;
      if (e.pointerType !== 'touch' && e.button !== 0) return;
      if (activeDragRef.current || pendingRef.current) return;
      if (isInteractiveNestedTarget(e.target, 'bot')) return;
      cancelledPointerIdRef.current = null;

      const rect = e.currentTarget.getBoundingClientRect();
      const pending: PendingDrag = {
        kind: 'bot',
        id: bot.id,
        bot,
        isPinned: bot.pinned === true,
        sourceGroupId: resolveBotGroupId(bot, state.groups),
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        startX: e.clientX,
        startY: e.clientY,
        width: rect.width,
      };
      if (e.pointerType === 'touch') {
        pending.timer = setTimeout(() => {
          if (pendingRef.current === pending && !activeDragRef.current) {
            activatePendingDrag(pending, pending.startX, pending.startY);
          }
        }, TOUCH_LONG_PRESS_MS);
      }
      pendingRef.current = pending;
      lastPointerRef.current = { x: e.clientX, y: e.clientY };
    },
    [activatePendingDrag],
  );

  const startGroupDrag = useCallback(
    (group: BotGroup, e: React.PointerEvent<HTMLElement>) => {
      const state = latestRef.current;
      if (!state.enabled || !state.onReorderGroups) return;
      if (e.pointerType !== 'touch' && e.button !== 0) return;
      if (activeDragRef.current || pendingRef.current) return;
      if (isInteractiveNestedTarget(e.target, 'group')) return;
      cancelledPointerIdRef.current = null;

      const rect = e.currentTarget.getBoundingClientRect();
      const pending: PendingDrag = {
        kind: 'group',
        id: group.id,
        group,
        isPinned: group.pinned === true,
        sourceGroupId: null,
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        startX: e.clientX,
        startY: e.clientY,
        width: rect.width,
      };
      if (e.pointerType === 'touch') {
        pending.timer = setTimeout(() => {
          if (pendingRef.current === pending && !activeDragRef.current) {
            activatePendingDrag(pending, pending.startX, pending.startY);
          }
        }, TOUCH_LONG_PRESS_MS);
      }
      pendingRef.current = pending;
      lastPointerRef.current = { x: e.clientX, y: e.clientY };
    },
    [activatePendingDrag],
  );

  const handleBotKeyDown = useCallback((bot: BotConfig, e: React.KeyboardEvent<HTMLElement>) => {
    if (!latestRef.current.enabled || !latestRef.current.onReorderBots) return;
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    e.stopPropagation();

    const state = latestRef.current;
    const delta = e.key === 'ArrowUp' ? -1 : 1;
    let list: readonly BotConfig[];
    let buildTarget: (index: number) => BotDropTarget;
    if (bot.pinned) {
      list = state.pinnedBots;
      buildTarget = (index) => ({ section: 'pinned', index });
    } else if (bot.group) {
      const resolvedId = resolveBotGroupId(bot, state.groups);
      if (!resolvedId) return;
      list = state.groupMap.get(resolvedId) || [];
      buildTarget = (index) => ({ section: 'group', groupId: resolvedId, index });
    } else {
      list = state.ungroupedBots;
      buildTarget = (index) => ({ section: 'ungrouped', index });
    }

    const oldIdx = list.findIndex((item) => item.id === bot.id);
    if (oldIdx === -1) return;
    const nextIdx = oldIdx + delta;
    if (nextIdx < 0 || nextIdx >= list.length) return;
    const rawTargetIndex = delta > 0 ? nextIdx + 1 : nextIdx;
    const target = buildTarget(rawTargetIndex);
    const plan = planBotReorder({
      bots: state.bots,
      groups: state.groups,
      botId: bot.id,
      target,
    });
    if (plan.ok && plan.changed) {
      pendingFocusRef.current = { kind: 'bot', id: bot.id };
      setAnnouncement(`已将「${bot.name}」移至第 ${plan.insertIndex + 1} 位`);
      void state.onReorderBots?.(plan.payload, plan.nextBots);
    }
  }, []);

  const handleGroupKeyDown = useCallback((group: BotGroup, e: React.KeyboardEvent<HTMLElement>) => {
    if (!latestRef.current.enabled || !latestRef.current.onReorderGroups) return;
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    e.stopPropagation();

    const state = latestRef.current;
    const isPinned = group.pinned === true;
    const partition = sortSidebarGroups([...state.groups]).filter((g) => (g.pinned === true) === isPinned);
    const oldIdx = partition.findIndex((g) => g.id === group.id);
    if (oldIdx === -1) return;
    const delta = e.key === 'ArrowUp' ? -1 : 1;
    const nextIdx = oldIdx + delta;
    if (nextIdx < 0 || nextIdx >= partition.length) return;
    const rawTargetIndex = delta > 0 ? nextIdx + 1 : nextIdx;
    const plan = planGroupReorder({
      groups: state.groups,
      groupId: group.id,
      targetIndex: rawTargetIndex,
    });
    if (plan.ok && plan.changed) {
      pendingFocusRef.current = { kind: 'group', id: group.id };
      setAnnouncement(`已将分组「${group.name}」移至第 ${plan.insertIndex + 1} 位`);
      void state.onReorderGroups?.(plan.payload, plan.nextGroups);
    }
  }, []);

  return {
    scrollContainerRef,
    activeDrag,
    dropPreview,
    announcement,
    startBotDrag,
    startGroupDrag,
    handleBotKeyDown,
    handleGroupKeyDown,
  };
}
