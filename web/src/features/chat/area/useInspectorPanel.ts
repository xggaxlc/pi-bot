import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ScheduledTask } from '../../../types';
import { resolveInitialInspectorOpen } from '../../../lib/inspectorDefault';

/** 工作台上「定时任务」折叠分组的 DOM id（`RightTaskPanel` 里那个）。 */
export const INSPECTOR_SCHEDULES_SECTION_ID = 'inspector-scheduled-tasks';
/** 首次滚动前的等待：让面板先把这一帧画出来。 */
const SCROLL_INITIAL_DELAY_MS = 60;
/** 目标还没挂上（chunk 还在路上）时的重试间隔。 */
const SCROLL_RETRY_DELAY_MS = 60;
/** 重试上限（60ms × 40 ≈ 2.4s）：用尽就安静放弃，别无限轮询。 */
const SCROLL_MAX_ATTEMPTS = 40;

/** 滚动只需要 `scrollIntoView`：测试里可以喂个假元素（本仓库没有 jsdom）。 */
export interface ScrollTargetLike {
  scrollIntoView?: (options?: ScrollIntoViewOptions) => void;
}

export interface ScrollToInspectorSectionOptions {
  targetId?: string;
  initialDelayMs?: number;
  retryDelayMs?: number;
  maxAttempts?: number;
  getElement?: (id: string) => ScrollTargetLike | null;
}

export interface InspectorScroller {
  /** 滚上了 `true`；重试用尽或被取消 `false`。**不会 reject**。 */
  promise: Promise<boolean>;
  cancel: () => void;
}

/**
 * 滚到工作台的「定时任务」分组，**等它挂载**（D221）。
 *
 * 原来的写法是「60ms 后 `getElementById` 一把」：首次点「查看当前 Bot 的定时任务」时 `RightTaskPanel`
 * 还是懒加载 chunk，元素根本不在 DOM 里 → 静默不滚（面板开了，但没停在他点的地方）。现在有元素就滚，
 * 没有就按 `retryDelayMs` 重试，最多 `maxAttempts` 次；**用尽仍没有就放弃且不抛错** —— chunk 真挂了由挂载点
 * 那层 `ErrorBoundary` 兜底（D221），这里不抢戏。
 */
export function scrollToInspectorSection(options: ScrollToInspectorSectionOptions = {}): InspectorScroller {
  const targetId = options.targetId ?? INSPECTOR_SCHEDULES_SECTION_ID;
  const initialDelayMs = options.initialDelayMs ?? SCROLL_INITIAL_DELAY_MS;
  const retryDelayMs = options.retryDelayMs ?? SCROLL_RETRY_DELAY_MS;
  const maxAttempts = options.maxAttempts ?? SCROLL_MAX_ATTEMPTS;
  const getElement = options.getElement ?? ((id: string) => document.getElementById(id));

  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;
  let settled = false;
  let resolvePromise: (found: boolean) => void = () => {};
  const promise = new Promise<boolean>((resolve) => {
    resolvePromise = resolve;
  });

  const settle = (found: boolean) => {
    if (settled) return;
    settled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    resolvePromise(found);
  };

  const attempt = () => {
    timer = null;
    if (settled) return;
    attempts += 1;

    let element: ScrollTargetLike | null = null;
    try {
      element = getElement(targetId);
    } catch {
      element = null; // 查不到就当没挂上，别让取元素本身炸掉整个面板
    }

    if (element) {
      try {
        element.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      } catch {
        // 老浏览器不认 `smooth` 之类：滚不动就算了，不往上抛
      }
      settle(true);
      return;
    }

    if (attempts >= maxAttempts) {
      settle(false);
      return;
    }
    timer = setTimeout(attempt, retryDelayMs);
  };

  timer = setTimeout(attempt, initialDelayMs);

  return { promise, cancel: () => settle(false) };
}

const inspectorPanelListeners = new Set<() => void>();
let sharedRightPanelOpen: boolean | undefined;

function readInitialRightPanelOpen(): boolean {
  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : undefined;
  try {
    return resolveInitialInspectorOpen(localStorage.getItem('pi-right-inspector-open'), viewportWidth);
  } catch {
    return resolveInitialInspectorOpen(null, viewportWidth);
  }
}

export function getRightPanelOpen(): boolean {
  if (sharedRightPanelOpen === undefined) {
    sharedRightPanelOpen = readInitialRightPanelOpen();
  }
  return sharedRightPanelOpen;
}

export function setRightPanelOpenShared(next: boolean): void {
  sharedRightPanelOpen = next;
  try {
    localStorage.setItem('pi-right-inspector-open', String(next));
  } catch {
    // ignore
  }
  for (const listener of inspectorPanelListeners) listener();
}

export function toggleRightPanelOpenShared(): void {
  setRightPanelOpenShared(!getRightPanelOpen());
}

export function useRightPanelOpen(): boolean {
  return useSyncExternalStore(
    (listener) => {
      inspectorPanelListeners.add(listener);
      return () => {
        inspectorPanelListeners.delete(listener);
      };
    },
    getRightPanelOpen,
    () => false,
  );
}

/**
 * 右侧工作台面板开关与定时任务弹窗的目标状态管理。
 * PC 端默认展开、移动端默认收起，用户手动开关过按 `localStorage` 记忆。
 */
export function useInspectorPanel(focusSchedulesSeq: number) {
  const rightPanelOpen = useRightPanelOpen();
  const updateRightPanelOpen = useCallback((next: boolean) => {
    setRightPanelOpenShared(next);
  }, []);

  const [scheduleModalOpen, setScheduleModalOpen] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState<ScheduledTask | null>(null);
  const [detailScheduleId, setDetailScheduleId] = useState<string | null>(null);
  const [runsDialogTarget, setRunsDialogTarget] = useState<{ scheduleId: string; runId?: string | null } | null>(null);
  const scrollerRef = useRef<InspectorScroller | null>(null);

  useEffect(() => {
    return () => {
      // 面板卸载 / 换 Bot 时停掉还在重试的滚动（否则它会一直攥着闭包里的旧回调）。
      scrollerRef.current?.cancel();
      scrollerRef.current = null;
    };
  }, []);

  const openSchedulesInspector = useCallback(() => {
    try {
      localStorage.setItem('pi-inspector-section-scheduled-tasks', 'true');
      localStorage.setItem('pi-inspector-section-v2-scheduled-tasks', 'true');
    } catch {
      // ignore
    }
    updateRightPanelOpen(true);
    scrollerRef.current?.cancel();
    scrollerRef.current = scrollToInspectorSection();
  }, [updateRightPanelOpen]);

  useEffect(() => {
    if (focusSchedulesSeq > 0) {
      openSchedulesInspector();
    }
  }, [focusSchedulesSeq, openSchedulesInspector]);

  return {
    rightPanelOpen,
    updateRightPanelOpen,
    scheduleModalOpen,
    setScheduleModalOpen,
    editingSchedule,
    setEditingSchedule,
    detailScheduleId,
    setDetailScheduleId,
    runsDialogTarget,
    setRunsDialogTarget,
    openSchedulesInspector,
  };
}
