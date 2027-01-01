import { useCallback, useEffect, useState } from 'react';
import { store } from '../../store/state';
import { setMobileMenuOpen } from '../../app/appStore';
import {
  pruneRecentVisits,
  readRecentVisits,
  readSidebarViewMode,
  recordRecentVisit,
  writeSidebarViewMode,
  type SidebarViewMode,
} from './sidebarActivity';

export const SIDEBAR_COLLAPSE_STORAGE_KEY = 'pibot:sidebar-collapsed';

export function readSidebarDesktopCollapsed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeSidebarDesktopCollapsed(collapsed: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SIDEBAR_COLLAPSE_STORAGE_KEY, collapsed ? '1' : '0');
  } catch {
    // Ignore storage errors
  }
}

/**
 * 侧栏外壳持久化状态（桌面折叠、视图模式、最近访问时间戳、移动端视口判断），
 * 由 `App.tsx` 持有并通过 props 下发给 `Sidebar` 与 `CommandPalette`。
 */
export function useSidebarShellState(botIds: readonly string[]) {
  const [sidebarDesktopCollapsed, setSidebarDesktopCollapsed] = useState<boolean>(readSidebarDesktopCollapsed);
  const [sidebarViewMode, setSidebarViewMode] = useState<SidebarViewMode>(() =>
    typeof window !== 'undefined' ? readSidebarViewMode() : 'all',
  );
  const [recentVisits, setRecentVisits] = useState<Record<string, number>>(() =>
    typeof window !== 'undefined' ? readRecentVisits() : {},
  );
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false,
  );

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const syncViewport = () => setIsMobileViewport(window.innerWidth < 768);
    syncViewport();
    window.addEventListener('resize', syncViewport);
    return () => window.removeEventListener('resize', syncViewport);
  }, []);

  const botIdsKey = botIds.join('\u0000');
  useEffect(() => {
    if (botIds.length === 0) return;
    setRecentVisits((prev) => pruneRecentVisits(botIds as string[], prev));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- prune only when bot id membership changes
  }, [botIdsKey]);

  const handleRecordRecentVisit = useCallback((botId: string) => {
    setRecentVisits((prev) => recordRecentVisit(botId, Date.now(), prev));
  }, []);

  const handleToggleDesktopSidebar = useCallback(() => {
    setSidebarDesktopCollapsed((prev) => {
      const next = !prev;
      writeSidebarDesktopCollapsed(next);
      return next;
    });
  }, []);

  const handleToggleSidebar = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
      setMobileMenuOpen(!store.get().ui.mobileMenuOpen);
      return;
    }
    handleToggleDesktopSidebar();
  }, [handleToggleDesktopSidebar]);

  const handleChangeSidebarViewMode = useCallback((mode: SidebarViewMode) => {
    setSidebarViewMode(mode);
    writeSidebarViewMode(mode);
  }, []);

  const handleToggleSidebarViewMode = useCallback(() => {
    setSidebarViewMode((prev) => {
      const next: SidebarViewMode = prev === 'activity' ? 'all' : 'activity';
      writeSidebarViewMode(next);
      return next;
    });
  }, []);

  return {
    sidebarDesktopCollapsed,
    sidebarViewMode,
    recentVisits,
    isMobileViewport,
    handleRecordRecentVisit,
    handleToggleDesktopSidebar,
    handleToggleSidebar,
    handleChangeSidebarViewMode,
    handleToggleSidebarViewMode,
  };
}
