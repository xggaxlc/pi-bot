import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useI18n } from '../../lib/i18n';
import { EDIT_BOT_TABS, type EditBotTab } from './useEditBotForm';
import { computeVisiblePluginTabCount } from './tabOverflow';

/** 插件页签渲染所需的最小视图数据（标签已按当前语言解析）。 */
export interface EditBotPluginTabView {
  id: string;
  label: string;
  shortLabel: string;
  icon?: React.ComponentType<{ className?: string }>;
}

export interface EditBotTabBarProps {
  activeCoreTab: EditBotTab;
  activePluginTabId: string | null;
  pluginTabs: readonly EditBotPluginTabView[];
  /** 安全页签的私有技能数量徽标；0 不显示（会影响该页签的测量宽度）。 */
  securityPrivateSkillCount?: number;
  /** 切换 Bot 时重新测量（插件页签集合可能变）。 */
  botId?: string | null;
  onSelectCoreTab: (tab: EditBotTab) => void;
  onSelectPluginTab: (id: string) => void;
}

/** 与 Tailwind `sm` 断点一致：桌面端才启用「更多」收纳，窄屏退化为横向滚动。 */
const DESKTOP_MEDIA_QUERY = '(min-width: 640px)';
/** 兜底间距，对应 `sm:gap-1`（0.25rem = 4px）；能读 computedStyle 时以实际值为准。 */
const DEFAULT_TAB_GAP_PX = 4;
const OVERFLOW_MENU_ID = 'edit-bot-overflow-menu';

/** SSR 不跑 useLayoutEffect；浏览器里用 layout effect，测量在绘制前完成，避免页签闪一下。 */
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? React.useLayoutEffect : React.useEffect;

const TAB_BASE_CLASS =
  'flex-none inline-flex items-center justify-center gap-1 min-h-8 sm:min-h-7 px-1 sm:px-2 py-1 rounded-[calc(var(--radius-md)-2px)] text-[11px] sm:text-xs font-medium whitespace-nowrap transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)]';
const TAB_SELECTED_CLASS =
  'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]';
const TAB_IDLE_CLASS =
  'text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-transparent';
/** 「更多」触发器的标签上限：激活被收纳的长名页签时截断，避免把可见页签挤到滚动。测量行必须用同一个类。 */
const TRIGGER_LABEL_CLASS = 'min-w-0 max-w-[9rem] truncate';
const MENU_ITEM_BASE_CLASS =
  'w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] text-left text-xs whitespace-nowrap cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)]';
const MENU_ITEM_SELECTED_CLASS = 'bg-[var(--bg-elevated)] text-[var(--text-primary)]';
const MENU_ITEM_IDLE_CLASS =
  'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]';

function elementWidth(element: Element | null | undefined): number {
  if (!element) return 0;
  if (typeof element.getBoundingClientRect === 'function') {
    const rect = element.getBoundingClientRect();
    if (rect && Number.isFinite(rect.width) && rect.width > 0) return rect.width;
  }
  const clientWidth = (element as HTMLElement).clientWidth;
  return typeof clientWidth === 'number' && Number.isFinite(clientWidth) ? clientWidth : 0;
}

function readTabGap(element: Element | null | undefined): number {
  if (!element || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return DEFAULT_TAB_GAP_PX;
  }
  try {
    const style = window.getComputedStyle(element) as CSSStyleDeclaration & { columnGap?: string; gap?: string };
    const parsed = Number.parseFloat(style.columnGap || style.gap || '');
    return Number.isFinite(parsed) ? parsed : DEFAULT_TAB_GAP_PX;
  } catch {
    return DEFAULT_TAB_GAP_PX;
  }
}

/**
 * 首屏（SSR / 水合前）返回 false：保证与 SSR 输出一致。
 * 客户端在 layout effect 里同步读 matchMedia，并在首次绘制前切到桌面模式（桌面端不闪一帧全量页签）。
 */
function useDesktopBreakpoint(): boolean {
  const [desktop, setDesktop] = useState(false);
  useIsomorphicLayoutEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      setDesktop(true);
      return undefined;
    }
    let query: MediaQueryList;
    try {
      query = window.matchMedia(DESKTOP_MEDIA_QUERY);
    } catch {
      setDesktop(true);
      return undefined;
    }
    const update = () => setDesktop(Boolean(query.matches));
    update();
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', update);
      return () => query.removeEventListener('change', update);
    }
    if (typeof query.addListener === 'function') {
      query.addListener(update);
      return () => query.removeListener?.(update);
    }
    return undefined;
  }, []);
  return desktop;
}

export const EditBotTabBar: React.FC<EditBotTabBarProps> = ({
  activeCoreTab,
  activePluginTabId,
  pluginTabs,
  securityPrivateSkillCount = 0,
  botId = null,
  onSelectCoreTab,
  onSelectPluginTab,
}) => {
  const { t, locale } = useI18n();
  const isDesktop = useDesktopBreakpoint();
  const rootRef = useRef<HTMLDivElement | null>(null);
  // 测量容器 = 外层 flex 行（tablist + 触发器），宽度口径与旧版整条 tablist 相同。
  const rowRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const measureRowRef = useRef<HTMLDivElement | null>(null);
  const coreTabRefs = useRef<Partial<Record<EditBotTab, HTMLButtonElement | null>>>({});
  const pluginTabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const menuItemRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const measureCoreRefs = useRef<Record<string, HTMLSpanElement | null>>({});
  const measurePluginRefs = useRef<Record<string, HTMLSpanElement | null>>({});
  const measureTriggerRef = useRef<HTMLSpanElement | null>(null);
  const [visiblePluginCount, setVisiblePluginCount] = useState<number | null>(null);
  const [overflowOpen, setOverflowOpen] = useState(false);

  const closeOverflowMenu = () => {
    setOverflowOpen(false);
    triggerRef.current?.focus();
  };

  const activePluginId =
    activePluginTabId && pluginTabs.some((tab) => tab.id === activePluginTabId) ? activePluginTabId : null;
  const resolvedVisibleCount =
    visiblePluginCount === null
      ? pluginTabs.length
      : Math.min(Math.max(visiblePluginCount, 0), pluginTabs.length);
  // 窄屏不做收纳：全部页签留在横向滚动条里。
  const visibleCount = isDesktop ? resolvedVisibleCount : pluginTabs.length;
  const overflowTabs = pluginTabs.slice(visibleCount);
  const hasOverflow = isDesktop && overflowTabs.length > 0;
  const activeOverflowTab = hasOverflow && activePluginId
    ? overflowTabs.find((tab) => tab.id === activePluginId) ?? null
    : null;
  const ActiveOverflowIcon = activeOverflowTab?.icon;
  const overflowTriggerLabel = activeOverflowTab ? activeOverflowTab.label : t('dialogs.editBot.more');

  // 插件页签的 id 与可见文字都算测量依赖：增减页签、切换语言都要重新量宽。
  const pluginSignature = pluginTabs
    .map((tab) => `${tab.id}\u0000${tab.label}\u0000${tab.shortLabel}\u0000${tab.icon ? '1' : '0'}`)
    .join('\u0001');

  useIsomorphicLayoutEffect(() => {
    if (!isDesktop) {
      setVisiblePluginCount(null);
      return undefined;
    }
    const applyMeasurement = () => {
      const container = rowRef.current;
      if (!container) {
        // 量不到容器（测试 / 隐藏）：保持全部显示。
        setVisiblePluginCount(null);
        return;
      }
      const next = computeVisiblePluginTabCount({
        containerWidth: elementWidth(container),
        coreWidths: EDIT_BOT_TABS.map((item) => elementWidth(measureCoreRefs.current[item.id])),
        pluginWidths: pluginTabs.map((tab) => elementWidth(measurePluginRefs.current[tab.id])),
        triggerWidth: elementWidth(measureTriggerRef.current),
        gap: readTabGap(container),
      });
      setVisiblePluginCount((prev) => (prev === next ? prev : next));
    };
    applyMeasurement();
    if (typeof ResizeObserver !== 'undefined' && rowRef.current) {
      const observer = new ResizeObserver(() => applyMeasurement());
      observer.observe(rowRef.current);
      if (measureRowRef.current) observer.observe(measureRowRef.current);
      return () => observer.disconnect();
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', applyMeasurement);
      return () => window.removeEventListener('resize', applyMeasurement);
    }
    return undefined;
  }, [
    isDesktop,
    locale,
    botId,
    pluginSignature,
    securityPrivateSkillCount,
    activePluginId,
    activeOverflowTab?.id,
    activeOverflowTab?.label,
  ]);

  // 溢出消失（窗口变大 / 插件页签减少）时收掉残留菜单。
  useEffect(() => {
    if (!hasOverflow && overflowOpen) setOverflowOpen(false);
  }, [hasOverflow, overflowOpen]);

  // 打开菜单后把焦点落到第一项，键盘/读屏都不会停在已展开的触发器上。
  const firstOverflowId = overflowTabs[0]?.id ?? null;
  useEffect(() => {
    if (!hasOverflow || !overflowOpen || !firstOverflowId) return;
    menuItemRefs.current[firstOverflowId]?.focus();
  }, [hasOverflow, overflowOpen, firstOverflowId]);

  // 点击菜单外部收起并把焦点还给触发器。
  useEffect(() => {
    if (!hasOverflow || !overflowOpen) return undefined;
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
    const handlePointerDown = (event: Event) => {
      const target = (event as { target?: unknown }).target;
      const root = rootRef.current;
      if (root && target != null && typeof root.contains === 'function' && root.contains(target as Node)) return;
      setOverflowOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => document.removeEventListener('pointerdown', handlePointerDown, true);
  }, [hasOverflow, overflowOpen]);

  // 溢出菜单打开期间在 window 上用 capture 拦截 Escape：Radix Dialog 的 DismissableLayer
  // 在 document capture 监听 keydown（早于 React 合成事件），组件里的 stopPropagation 拦不住，
  // 会把整个编辑弹窗关掉。window capture 先于 document capture，拦下后只收起菜单并还焦点给触发器。
  useEffect(() => {
    if (!hasOverflow || !overflowOpen) return undefined;
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
    const handleKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closeOverflowMenu();
    };
    window.addEventListener('keydown', handleKeyDownCapture, true);
    return () => window.removeEventListener('keydown', handleKeyDownCapture, true);
  }, [hasOverflow, overflowOpen]);

  const tabStopCount = EDIT_BOT_TABS.length + visibleCount + (hasOverflow ? 1 : 0);
  const focusOverflowTrigger = () => {
    triggerRef.current?.focus();
  };
  const handleTabBarKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    if (tabStopCount === 0) return;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % tabStopCount;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + tabStopCount) % tabStopCount;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = tabStopCount - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    if (nextIndex < EDIT_BOT_TABS.length) {
      const nextTab = EDIT_BOT_TABS[nextIndex]!.id;
      onSelectCoreTab(nextTab);
      coreTabRefs.current[nextTab]?.focus();
      return;
    }
    if (nextIndex < EDIT_BOT_TABS.length + visibleCount) {
      const pluginTab = pluginTabs[nextIndex - EDIT_BOT_TABS.length];
      if (!pluginTab) return;
      onSelectPluginTab(pluginTab.id);
      pluginTabRefs.current[pluginTab.id]?.focus();
      return;
    }
    focusOverflowTrigger();
  };

  const handleRootKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && overflowOpen) {
      event.preventDefault();
      event.stopPropagation();
      closeOverflowMenu();
      return;
    }
    if (event.key === 'Tab' && overflowOpen) setOverflowOpen(false);
  };

  const handleTriggerClick = () => {
    setOverflowOpen((open) => !open);
  };

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Escape' && overflowOpen) {
      event.preventDefault();
      event.stopPropagation();
      closeOverflowMenu();
      return;
    }
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      if (!overflowOpen) setOverflowOpen(true);
      return;
    }
    handleTabBarKeyDown(event, EDIT_BOT_TABS.length + visibleCount);
  };

  const focusMenuItem = (index: number) => {
    if (overflowTabs.length === 0) return;
    const normalized = ((index % overflowTabs.length) + overflowTabs.length) % overflowTabs.length;
    const next = overflowTabs[normalized];
    if (next) menuItemRefs.current[next.id]?.focus();
  };

  const handleMenuItemKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeOverflowMenu();
      return;
    }
    let nextIndex: number | null = null;
    if (event.key === 'ArrowDown') nextIndex = index + 1;
    else if (event.key === 'ArrowUp') nextIndex = index - 1;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = overflowTabs.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    event.stopPropagation();
    focusMenuItem(nextIndex);
  };

  const securityBadgeVisible = securityPrivateSkillCount > 0;

  return (
    <div ref={rootRef} data-edit-bot-tabs-root="true" className="relative" onKeyDown={handleRootKeyDown}>
      <div className="px-1 py-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]">
        <div ref={rowRef} data-edit-bot-tab-row="true" className="flex items-center gap-0.5 sm:gap-1 min-w-0">
          <div
            role="tablist"
            aria-label={t('dialogs.editBot.tabsAria')}
            className="flex-1 min-w-0 flex items-center gap-0.5 sm:gap-1 overflow-x-auto"
          >
            {EDIT_BOT_TABS.map((item, idx) => {
              const Icon = item.icon;
              const selected = !activePluginId && activeCoreTab === item.id;
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    coreTabRefs.current[item.id] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`edit-bot-tab-${item.id}`}
                  aria-selected={selected}
                  aria-controls={`edit-bot-panel-${item.id}`}
                  tabIndex={selected ? 0 : -1}
                  data-edit-bot-tab-control="core"
                  onClick={() => {
                    setOverflowOpen(false);
                    onSelectCoreTab(item.id);
                  }}
                  onKeyDown={(e) => handleTabBarKeyDown(e, idx)}
                  className={`${TAB_BASE_CLASS} ${selected ? TAB_SELECTED_CLASS : TAB_IDLE_CLASS}`}
                >
                  <Icon className="hidden sm:inline-block w-3.5 h-3.5 shrink-0" />
                  <span className="sm:hidden">{t(item.shortLabelKey)}</span>
                  <span className="hidden sm:inline">{t(item.labelKey)}</span>
                  {item.id === 'security' && securityBadgeVisible && (
                    <span className="hidden sm:inline-flex items-center justify-center rounded-full bg-[var(--bg-surface-2)] px-1.5 py-0 text-[10px] font-mono text-[var(--text-secondary)]">
                      {securityPrivateSkillCount}
                    </span>
                  )}
                </button>
              );
            })}
            {pluginTabs.slice(0, visibleCount).map((tab, idx) => {
              const Icon = tab.icon;
              const selected = activePluginId === tab.id;
              return (
                <button
                  key={`plugin-${tab.id}`}
                  ref={(el) => {
                    pluginTabRefs.current[tab.id] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`edit-bot-tab-plugin-${tab.id}`}
                  aria-selected={selected}
                  aria-controls={`edit-bot-panel-plugin-${tab.id}`}
                  tabIndex={selected ? 0 : -1}
                  data-edit-bot-tab-control="plugin"
                  onClick={() => {
                    setOverflowOpen(false);
                    onSelectPluginTab(tab.id);
                  }}
                  onKeyDown={(e) => handleTabBarKeyDown(e, EDIT_BOT_TABS.length + idx)}
                  className={`${TAB_BASE_CLASS} ${selected ? TAB_SELECTED_CLASS : TAB_IDLE_CLASS}`}
                >
                  {Icon && <Icon className="hidden sm:inline-block w-3.5 h-3.5 shrink-0" />}
                  <span className="sm:hidden">{tab.shortLabel}</span>
                  <span className="hidden sm:inline">{tab.label}</span>
                </button>
              );
            })}
          </div>
          {hasOverflow && (
            <button
              ref={triggerRef}
              type="button"
              id="edit-bot-tab-overflow"
              aria-haspopup="menu"
              aria-expanded={overflowOpen}
              {...(activeOverflowTab
                ? { 'aria-label': t('dialogs.editBot.moreActiveAria', { label: activeOverflowTab.label }) }
                : {})}
              {...(overflowOpen ? { 'aria-controls': OVERFLOW_MENU_ID } : {})}
              data-active={activeOverflowTab ? 'true' : undefined}
              data-edit-bot-tab-control="overflow"
              tabIndex={activeOverflowTab ? 0 : -1}
              onClick={handleTriggerClick}
              onKeyDown={handleTriggerKeyDown}
              className={`${TAB_BASE_CLASS} ${activeOverflowTab ? TAB_SELECTED_CLASS : TAB_IDLE_CLASS}`}
            >
              {ActiveOverflowIcon && <ActiveOverflowIcon className="w-3.5 h-3.5 shrink-0" />}
              <span
                id={
                  activeOverflowTab && !overflowOpen
                    ? `edit-bot-tab-plugin-${activeOverflowTab.id}`
                    : undefined
                }
                className={TRIGGER_LABEL_CLASS}
              >
                {overflowTriggerLabel}
              </span>
              <ChevronDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {hasOverflow && overflowOpen && (
        <div
          id={OVERFLOW_MENU_ID}
          role="menu"
          aria-label={t('dialogs.editBot.moreTabsAria')}
          className="absolute right-0 top-[calc(100%+4px)] z-50 min-w-[10rem] max-w-[18rem] max-h-[min(60vh,20rem)] overflow-y-auto p-1 flex flex-col gap-0.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-[var(--shadow-lg)]"
        >
          {overflowTabs.map((tab, index) => {
            const Icon = tab.icon;
            const selected = activePluginId === tab.id;
            return (
              <button
                key={`overflow-${tab.id}`}
                ref={(el) => {
                  menuItemRefs.current[tab.id] = el;
                }}
                type="button"
                role="menuitem"
                id={`edit-bot-tab-plugin-${tab.id}`}
                tabIndex={-1}
                data-edit-bot-tab-control="menuitem"
                onClick={() => {
                  onSelectPluginTab(tab.id);
                  closeOverflowMenu();
                }}
                onKeyDown={(e) => handleMenuItemKeyDown(e, index)}
                className={`${MENU_ITEM_BASE_CLASS} ${selected ? MENU_ITEM_SELECTED_CLASS : MENU_ITEM_IDLE_CLASS}`}
              >
                {Icon && <Icon className="w-3.5 h-3.5 shrink-0" />}
                <span className="min-w-0 flex-1 truncate">{tab.label}</span>
              </button>
            );
          })}
        </div>
      )}

      {isDesktop && (
        <div
          ref={measureRowRef}
          aria-hidden="true"
          data-edit-bot-tab-measure-row="true"
          className="pointer-events-none invisible absolute left-0 top-0 -z-10 flex h-0 items-center gap-0 overflow-hidden whitespace-nowrap"
        >
          {EDIT_BOT_TABS.map((item) => {
            const Icon = item.icon;
            return (
              <span
                key={`measure-core-${item.id}`}
                ref={(el) => {
                  measureCoreRefs.current[item.id] = el;
                }}
                data-edit-bot-tab-measure="core"
                data-edit-bot-measure-id={item.id}
                className={`${TAB_BASE_CLASS} ${TAB_IDLE_CLASS}`}
              >
                <Icon className="hidden sm:inline-block w-3.5 h-3.5 shrink-0" />
                <span className="sm:hidden">{t(item.shortLabelKey)}</span>
                <span className="hidden sm:inline">{t(item.labelKey)}</span>
                {item.id === 'security' && securityBadgeVisible && (
                  <span className="hidden sm:inline-flex items-center justify-center rounded-full bg-[var(--bg-surface-2)] px-1.5 py-0 text-[10px] font-mono text-[var(--text-secondary)]">
                    {securityPrivateSkillCount}
                  </span>
                )}
              </span>
            );
          })}
          {pluginTabs.map((tab) => {
            const Icon = tab.icon;
            return (
              <span
                key={`measure-plugin-${tab.id}`}
                ref={(el) => {
                  measurePluginRefs.current[tab.id] = el;
                }}
                data-edit-bot-tab-measure="plugin"
                data-edit-bot-measure-id={tab.id}
                className={`${TAB_BASE_CLASS} ${TAB_IDLE_CLASS}`}
              >
                {Icon && <Icon className="hidden sm:inline-block w-3.5 h-3.5 shrink-0" />}
                <span className="sm:hidden">{tab.shortLabel}</span>
                <span className="hidden sm:inline">{tab.label}</span>
              </span>
            );
          })}
          <span
            ref={measureTriggerRef}
            data-edit-bot-tab-measure="trigger"
            className={`${TAB_BASE_CLASS} ${TAB_IDLE_CLASS}`}
          >
            {ActiveOverflowIcon && <ActiveOverflowIcon className="w-3.5 h-3.5 shrink-0" />}
            <span className={TRIGGER_LABEL_CLASS}>{overflowTriggerLabel}</span>
            <ChevronDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          </span>
        </div>
      )}
    </div>
  );
};
