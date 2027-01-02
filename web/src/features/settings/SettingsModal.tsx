import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronLeft, X } from 'lucide-react';
import { useKeyedSlotEntries } from '../../plugins';
import type { BotConfig, BotTemplateSummary } from '../../types';
import { useI18n } from '../../lib/i18n';
import { DIALOG_EXIT_MS, usePresence } from '../../lib/usePresence';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { ThemeSwitcher } from '../../ui/ThemeSwitcher';
import { TABS, TAB_GROUPS, TABS_WITHOUT_FOOTER, type TabId } from './modal/tabs';
import { buildSettingsNavGroups, findGroupIdForEntry, getSettingsCopy, normalizePluginTab, type SettingsNavEntry } from './modal/settingsNavigation';
import { MobileSettingsHome, MobileSettingsSwitcher } from './modal/MobileSettingsHome';
import { useSettingsForm } from './modal/useSettingsForm';
import { SettingsTabContent } from './modal/SettingsTabContent';
import { SettingsFooter } from './modal/SettingsFooter';

interface SettingsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: TabId;
  /** 用来给「模型窗口」提示挑一个模型；缺省则只显示阈值本身。 */
  activeBot?: BotConfig | null;
  /** 过渡期保留：只在 `/api/bots` 取不到时兜底。 */
  allBots?: BotConfig[];
  /** 模板列表（`bootstrap.templates`）：由 App 传下来，删/改名后由 `onTemplatesChanged` 重拉。 */
  templates?: BotTemplateSummary[];
  onTemplatesChanged?: () => void | Promise<void>;
  /** 厂商凭证/模型变动后触发全局刷新模型列表。 */
  onProvidersChanged?: () => void | Promise<void>;
  /** 「用此模板建 Bot」：关掉设置、打开建 Bot 弹窗并预选模板（上一级负责）。 */
  onUseTemplate?: (template: BotTemplateSummary) => void;
  /** 页签变了（W-f PR3）：App 用它把当前页签写进 store → hash。 */
  onTabChange?: (tab: TabId) => void;
}

function initialGroupIdFor(initialTab?: TabId): string | null {
  if (!initialTab || initialTab === 'general') return null;
  return TAB_GROUPS.find((group) => group.tabIds.includes(initialTab))?.id ?? null;
}

function groupIdContainingTab(tabId: TabId): string {
  return TAB_GROUPS.find((group) => group.tabIds.includes(tabId))?.id ?? TAB_GROUPS[0].id;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  onOpenChange,
  initialTab,
  activeBot,
  allBots,
  templates = [],
  onTemplatesChanged,
  onProvidersChanged,
  onUseTemplate,
  onTabChange,
}) => {
  const { t, locale } = useI18n();
  const copy = getSettingsCopy(locale);
  const { present, visible } = usePresence(open, DIALOG_EXIT_MS);
  const form = useSettingsForm({ open, initialTab, activeBot, allBots, onTabChange });
  const { tab, setTab } = form;
  const pluginTabs = useKeyedSlotEntries('app.settings.tab');
  const [activePluginTabId, setActivePluginTabId] = React.useState<string | null>(null);
  /** 手机端两级导航：null = 第一屏一级分组列表；非 null = 某分组的详情页（桌面端始终忽略该状态）。 */
  const [mobileGroupId, setMobileGroupId] = React.useState<string | null>(() =>
    initialGroupIdFor(initialTab),
  );
  const [mobileNavDir, setMobileNavDir] = React.useState<'none' | 'push' | 'pop'>('none');

  const prevOpenRef = React.useRef(false);
  React.useEffect(() => {
    // 只在「关闭 → 打开」边沿初始化手机一级分组；open 期间的 tab 变化绝不能把详情页弹回列表。
    if (open && !prevOpenRef.current) {
      setMobileGroupId(initialGroupIdFor(initialTab));
      setMobileNavDir('none');
      setActivePluginTabId(null);
    } else if (!open) {
      setActivePluginTabId(null);
    }
    prevOpenRef.current = open;
  }, [open, initialTab]);

  const prevInitialTabRef = React.useRef<TabId | undefined>(initialTab);
  const pendingLocalTabsRef = React.useRef<Set<TabId>>(new Set());
  React.useEffect(() => {
    if (!open || initialTab === prevInitialTabRef.current) {
      prevInitialTabRef.current = initialTab;
      return;
    }
    prevInitialTabRef.current = initialTab;
    if (!initialTab) return;
    // 本地点击 setTab 后回写到路由的 initialTab 变化是回声（可能乱序到达），忽略且绝不弹回列表。
    if (pendingLocalTabsRef.current.has(initialTab)) {
      pendingLocalTabsRef.current.delete(initialTab);
      if (initialTab === tab) pendingLocalTabsRef.current.clear();
      return;
    }
    if (initialTab === tab) return;
    // 外部路由/命令面板主动指定了另一个 tab：切到它所属分组详情并显示该页（不退回一级列表）。
    pendingLocalTabsRef.current.clear();
    setActivePluginTabId(null);
    setMobileGroupId(groupIdContainingTab(initialTab));
    setTab(initialTab);
  }, [open, initialTab, tab, setTab]);

  const normalizedPlugins = React.useMemo(
    () => pluginTabs.map((item) => normalizePluginTab(item, TAB_GROUPS[0].icon, locale)),
    [pluginTabs, locale],
  );
  const navGroups = React.useMemo(
    () =>
      buildSettingsNavGroups({
        groups: TAB_GROUPS,
        tabs: TABS,
        plugins: normalizedPlugins,
        dirtyTabs: form.dirtyTabs,
        t,
        locale,
      }),
    [normalizedPlugins, form.dirtyTabs, t, locale],
  );

  const activePluginTab = activePluginTabId
    ? pluginTabs.find((item) => item.key === activePluginTabId) ?? null
    : null;

  const selectEntry = React.useCallback(
    (entry: SettingsNavEntry) => {
      const nextGroupId = findGroupIdForEntry(navGroups, entry);
      if (entry.kind === 'plugin' && entry.pluginKey) {
        setActivePluginTabId(entry.pluginKey);
        if (nextGroupId) setMobileGroupId(nextGroupId);
      } else if (entry.tabId) {
        pendingLocalTabsRef.current.add(entry.tabId);
        setActivePluginTabId(null);
        setMobileGroupId(nextGroupId ?? groupIdContainingTab(entry.tabId));
        setTab(entry.tabId);
      }
    },
    [navGroups, setTab],
  );

  const selectByKey = React.useCallback(
    (key: string) => {
      for (const group of navGroups) {
        const found = group.entries.find((entry) => entry.key === key);
        if (found) {
          selectEntry(found);
          return;
        }
      }
    },
    [navGroups, selectEntry],
  );

  const activeKey = activePluginTab ? `plugin:${activePluginTab.key ?? activePluginTab.id}` : tab;
  const activeTabMeta = TABS.find((item) => item.id === tab);
  const activeEntry =
    navGroups.flatMap((g) => g.entries).find((entry) => entry.key === activeKey) ?? null;
  const activeTabLabel =
    activeEntry?.label ??
    (activePluginTab
      ? normalizePluginTab(activePluginTab, TAB_GROUPS[0].icon, locale).label
      : activeTabMeta
        ? t(activeTabMeta.labelKey)
        : t('settings.title'));

  const mobileGroup =
    (mobileGroupId ? navGroups.find((g) => g.id === mobileGroupId) : null) ??
    navGroups.find((g) => g.entries.some((entry) => entry.key === activeKey)) ??
    navGroups[0];
  const mobileActiveEntry =
    (mobileGroupId ? mobileGroup.entries.find((entry) => entry.key === activeKey) : null) ??
    mobileGroup.entries.find((entry) => entry.key === activeKey) ??
    mobileGroup.entries[0] ??
    null;
  const mobileActiveKey = mobileActiveEntry?.key ?? activeKey;
  const mobileActiveLabel = mobileActiveEntry?.label ?? activeTabLabel;

  const tabById = new Map(TABS.map((item) => [item.id, item]));
  const currentTabDirty = !activePluginTab && form.dirtyTabs.has(tab);
  // 即时自管 / 只读页（TABS_WITHOUT_FOOTER）不混用全局 form 底栏；插件面板自行管理保存。
  const isFooterTab = !activePluginTab && !TABS_WITHOUT_FOOTER.has(tab);
  const showFooter =
    isFooterTab &&
    (form.dirty || form.saving || form.saved || Boolean(form.error) || Boolean(form.retentionConfirm));
  const otherDirtyTabLabels = [...form.dirtyTabs]
    .filter((id) => activePluginTab !== null || id !== tab)
    .map((id) => {
      const meta = tabById.get(id);
      return meta ? t(meta.labelKey) : id;
    });

  if (!present) return null;

  return (
    <Dialog.Root open={visible} onOpenChange={onOpenChange}>
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          forceMount
          className="fixed inset-0 bg-black/40 backdrop-blur-sm z-50 data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
        />
        <Dialog.Content
          forceMount
          data-mobile-fullscreen="true"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            if (form.handoffRef.current) {
              form.handoffRef.current = false;
              event.preventDefault();
            }
          }}
          className="fixed inset-0 sm:inset-auto sm:top-1/2 sm:left-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2 w-full h-[100dvh] sm:w-[min(96vw,1080px)] sm:h-[min(92dvh,840px)] bg-[var(--bg-surface)] text-[var(--text-primary)] sm:rounded-[var(--radius-xl)] shadow-[var(--shadow-lg)] z-50 flex flex-col sm:flex-row overflow-hidden sm:border sm:border-[var(--border-subtle)] outline-none overscroll-contain data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none max-sm:data-[state=open]:animate-sheet-bottom max-sm:data-[state=closed]:animate-sheet-bottom-out"
        >
          <Dialog.Title className="sr-only">{t('settings.title')}</Dialog.Title>
          <Dialog.Description className="sr-only">{t('settings.desc')}</Dialog.Description>

          {/* 桌面端左侧分类侧栏（手机端隐藏，改用 MobileSettingsHome 两级页面流） */}
          <div className="hidden sm:w-[224px] sm:flex sm:flex-col sm:border-r sm:border-[var(--border-subtle)] sm:bg-[var(--bg-sidebar,var(--bg-surface))] flex-shrink-0">
            <div className="flex items-center justify-between h-12 px-4 border-b border-[var(--border-subtle)] flex-shrink-0">
              <span className="text-[13.5px] font-semibold text-[var(--text-primary)] tracking-tight leading-none">
                {t('settings.title')}
              </span>
            </div>
            <nav
              aria-label={t('settings.tabs.desktopNavAria')}
              className="flex-1 min-h-0 flex flex-col py-2.5 px-2.5 overflow-y-auto space-y-2 select-none"
            >
              {navGroups.map((group) => (
                <div key={group.id} className="space-y-0.5">
                  <div className="px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--text-muted)]">
                    {group.title}
                  </div>
                  {group.entries.map((entry) => {
                    const Icon = entry.icon;
                    const active = entry.key === activeKey;
                    return (
                      <button
                        key={entry.key}
                        type="button"
                        data-testid={`settings-nav-${entry.key}`}
                        aria-current={active ? 'page' : undefined}
                        onClick={() => selectEntry(entry)}
                        className={`w-full flex items-center gap-2.5 px-2.5 py-1 rounded-[var(--radius-md)] text-[12px] font-medium text-left transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)] ${
                          active
                            ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-[var(--shadow-xs)] border border-[var(--border-subtle)]'
                            : 'border border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <Icon
                          className={`w-3.5 h-3.5 shrink-0 ${
                            active ? 'text-[var(--accent-brand)]' : 'text-[var(--text-muted)]'
                          }`}
                        />
                        <span className="truncate flex-1">{entry.label}</span>
                        {entry.tabId && form.dirtyTabs.has(entry.tabId) && (
                          <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" aria-hidden="true" />
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
            </nav>
            <div className="px-3 py-2.5 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2">
              <ThemeSwitcher size="xs" />
            </div>
          </div>

          {/* 手机端第一屏：一级分组列表 */}
          {mobileGroupId === null && (
            <div
              className={`sm:hidden flex-1 min-h-0 flex flex-col ${
                mobileNavDir === 'pop' ? 'max-sm:animate-view-pop' : ''
              }`}
            >
              <MobileSettingsHome
                title={t('settings.title')}
                groups={navGroups}
                onClose={() => onOpenChange(false)}
                onOpenGroup={(group) => {
                  setMobileNavDir('push');
                  setMobileGroupId(group.id);
                  const target =
                    group.entries.find((entry) => entry.key === activeKey) ?? group.entries[0];
                  if (target && target.key !== activeKey) selectEntry(target);
                }}
              />
            </div>
          )}

          {/* 详情内容区：桌面始终显示；手机仅在进入分组详情后显示 */}
          <div
            className={`relative flex-1 min-w-0 min-h-0 flex-col bg-[var(--bg-surface)] ${
              mobileGroupId === null
                ? 'hidden sm:flex'
                : `flex ${mobileNavDir === 'push' ? 'max-sm:animate-view-push' : ''}`
            }`}
          >
            {/* 手机端详情页顶栏：‹ 返回 + 当前页标题 + 关闭 */}
            <div className="sm:hidden flex items-center justify-between h-12 px-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex-shrink-0">
              <button
                type="button"
                onClick={() => {
                  pendingLocalTabsRef.current.clear();
                  setMobileNavDir('pop');
                  setMobileGroupId(null);
                }}
                className="inline-flex items-center gap-0.5 h-8 pl-1 pr-2.5 rounded-[var(--radius-sm)] text-[13px] font-medium text-[var(--accent-brand)] hover:bg-[var(--bg-hover)] active:scale-[0.98] transition-all duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)]"
                aria-label={copy.backAria}
              >
                <ChevronLeft className="w-4 h-4" />
                <span>{copy.back}</span>
              </button>
              <span className="text-[14px] font-semibold text-[var(--text-primary)] truncate px-2">
                {mobileGroupId === null ? t('settings.title') : mobileActiveLabel}
              </span>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="rounded-[var(--radius-sm)] p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                  aria-label={t('settings.closeAria')}
                >
                  <X className="w-4 h-4" />
                </button>
              </Dialog.Close>
            </div>

            {/* 手机端详情页内同级页切换（≤4 分段控件，>4 网格，不横滚） */}
            {mobileGroup && mobileGroupId !== null && (
              <MobileSettingsSwitcher
                label={t('settings.tabs.navAria')}
                group={mobileGroup}
                activeKey={mobileActiveKey}
                onSelectEntry={selectByKey}
              />
            )}

            {/* 桌面端右侧顶栏 h-12 对齐 */}
            <div className="hidden sm:flex items-center justify-between h-12 px-7 border-b border-[var(--border-subtle)] flex-shrink-0">
              <span className="text-[13px] font-semibold text-[var(--text-primary)] truncate">
                {activeTabLabel}
              </span>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="rounded-[var(--radius-sm)] p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                  aria-label={t('settings.closeAria')}
                >
                  <X className="w-4 h-4" />
                </button>
              </Dialog.Close>
            </div>

            <div
              role="region"
              aria-label={activeTabLabel}
              className={`flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-7 py-5 text-[13px] ${
                showFooter ? 'pb-24' : ''
              }`}
            >
              <div className="max-w-3xl mx-auto">
                <ErrorBoundary key={activePluginTab ? `plugin:${activePluginTab.key}` : tab} title={t('settings.tabErrorTitle', { tab: activeTabLabel })}>
                  <div key={activePluginTab ? `plugin:${activePluginTab.key}` : tab} className="animate-in fade-in">
                    <SettingsTabContent
                      form={form}
                      activeBot={activeBot}
                      activePluginTabId={activePluginTab?.key ?? null}
                      templates={templates}
                      onTemplatesChanged={onTemplatesChanged}
                      onProvidersChanged={onProvidersChanged}
                      onUseTemplate={onUseTemplate}
                    />
                  </div>
                </ErrorBoundary>
              </div>
            </div>

            <div className={mobileGroupId === null ? 'hidden sm:block' : ''}>
              {showFooter && (
                <SettingsFooter
                  retentionConfirm={form.retentionConfirm}
                  error={form.error}
                  saved={form.saved}
                  saving={form.saving}
                  disabled={form.saving || form.loading || Boolean(form.loadError)}
                  dirty={form.dirty}
                  dirtyCount={form.dirtyCount}
                  currentTabDirty={currentTabDirty}
                  otherDirtyTabLabels={otherDirtyTabLabels}
                  onSave={(confirm) => void form.handleSave(confirm)}
                  onReset={form.resetDrafts}
                />
              )}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
