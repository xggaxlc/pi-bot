import { useCallback, useEffect, useRef, useState } from 'react';
import type { ScheduledTask } from '../../../types';
import { resolveInitialInspectorOpen } from '../../../lib/inspectorDefault';

/**
 * 右侧工作台面板开关与定时任务弹窗的目标状态管理。
 * 检查器默认收起（首屏不挂载与下载），用户手动开关过按 `localStorage` 记忆。
 */
export function useInspectorPanel(focusSchedulesSeq: number) {
  const [rightPanelOpen, setRightPanelOpen] = useState<boolean>(() => {
    try {
      return resolveInitialInspectorOpen(localStorage.getItem('pi-right-inspector-open'));
    } catch {
      return resolveInitialInspectorOpen(null);
    }
  });
  const updateRightPanelOpen = useCallback((next: boolean) => {
    setRightPanelOpen(next);
    try {
      localStorage.setItem('pi-right-inspector-open', String(next));
    } catch {
      // ignore
    }
  }, []);

  const [scheduleModalOpen, setScheduleModalOpen] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState<ScheduledTask | null>(null);
  const [runsDialogTarget, setRunsDialogTarget] = useState<{ scheduleId: string; runId?: string | null } | null>(null);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    };
  }, []);

  const openSchedulesInspector = useCallback(() => {
    try {
      localStorage.setItem('pi-inspector-section-scheduled-tasks', 'true');
    } catch {
      // ignore
    }
    updateRightPanelOpen(true);
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = setTimeout(() => {
      document.getElementById('inspector-scheduled-tasks')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      scrollTimerRef.current = null;
    }, 60);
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
    runsDialogTarget,
    setRunsDialogTarget,
    openSchedulesInspector,
  };
}
