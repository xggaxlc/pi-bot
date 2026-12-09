import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../../../lib/i18n';
import type { BotConfig, BotGroup } from '../../../types';
import {
  planBotReorder,
  planGroupReorder,
  resolveBotGroupId,
  sortSidebarGroups,
  type BotDropTarget,
} from '../sidebarHelpers';
import { evaluateSidebarDropPreview } from './evaluate.js';
import { captureLayoutSnapshot } from './snapshot.js';
import type { ActiveSidebarDrag, DropPreview, UseSidebarDragOptions } from './types.js';

const MOUSE_DRAG_THRESHOLD_PX = 5;
const TOUCH_CANCEL_SCROLL_PX = 8;
const TOUCH_LONG_PRESS_MS = 220;
const COLLAPSED_GROUP_EXPAND_DELAY_MS = 400;
const AUTO_SCROLL_EDGE_PX = 44;
const AUTO_SCROLL_MAX_PX_PER_SEC = 480;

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
            ? t('sidebar.drag.pinnedLabel')
            : preview.target.section === 'ungrouped'
              ? t('sidebar.drag.allBotsLabel')
              : t('sidebar.drag.groupLabel', { name: state.groups.find((g) => g.id === (preview.target as { groupId: string }).groupId)?.name ?? '' });
        setAnnouncement(t('sidebar.drag.announcedBotTo', { bot: drag.bot.name, target: targetLabel, pos: plan.insertIndex + 1 }));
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
        setAnnouncement(t('sidebar.drag.announcedGroup', { group: drag.group.name, pos: plan.insertIndex + 1 }));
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
        setAnnouncement(t('sidebar.drag.announcedCancelled'));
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
      setAnnouncement(t('sidebar.drag.announcedBotPos', { bot: bot.name, pos: plan.insertIndex + 1 }));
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
      setAnnouncement(t('sidebar.drag.announcedGroup', { group: group.name, pos: plan.insertIndex + 1 }));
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
